const http = require('http');
const path = require('path');
const express = require('express');
const db = require('./db');
const auth = require('./auth');
const queue = require('./queue');
const sms = require('./sms');
const realtime = require('./realtime');
const { normalizePhone } = require('./phone');
const { DEMO, DEMO_PIN } = require('./demo');

const PORT = parseInt(process.env.PORT || '3000', 10);
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;
const COUNTER_PASSWORD = process.env.COUNTER_PASSWORD;
const EVENT_NAME = process.env.EVENT_NAME || 'Job Fair';
const LOGO_URL = process.env.LOGO_URL || '';

const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use(express.json({ limit: '200kb' }));

const wrap = (fn) => (req, res) => Promise.resolve(fn(req, res)).catch((e) => {
  if (e instanceof queue.UserError) return res.status(e.status).json({ error: e.message });
  console.error(e);
  res.status(500).json({ error: 'Something went wrong. Please try again.' });
});

// ------------------------------------------------------------------ pages
const page = (file) => (req, res) => res.sendFile(path.join(__dirname, '..', 'public', file));
app.get('/', page('index.html'));
app.get('/login', page('login.html'));
app.get('/kiosk', page('kiosk.html'));
app.get('/admin', page('admin.html'));
app.get('/console/:slug', page('console.html'));
app.get('/display', page('board.html'));
app.get('/screens', page('screens.html'));
app.get('/display/:slug', page('display.html'));
app.get('/t/:token', page('ticket.html'));
app.use('/static', express.static(path.join(__dirname, '..', 'public'), { maxAge: '5m' }));

app.get('/healthz', wrap(async (req, res) => {
  await db.pool.query('SELECT 1');
  res.json({ ok: true, ws: realtime.connectionCount() });
}));
app.get('/api/config', (req, res) => res.json({ eventName: EVENT_NAME, logoUrl: LOGO_URL, smsDryRun: sms.DRY_RUN, whatsapp: sms.WA_READY }));

// Twilio delivery receipts (WhatsApp failed -> SMS fallback). Signature-checked.
app.post('/twilio/status', express.urlencoded({ extended: false, limit: '20kb' }), wrap(async (req, res) => {
  if (!sms.validSignature(req.get('X-Twilio-Signature'), req.body || {})) return res.status(403).end();
  await sms.handleStatusCallback(req.body);
  res.status(204).end();
}));

// ------------------------------------------------------------------ auth
app.post('/api/login', wrap(async (req, res) => {
  const { role, password, slug, pin } = req.body || {};
  const key = `${req.ip}:${role}:${slug || ''}`;
  if (auth.tooManyFailures(key)) return res.status(429).json({ error: 'Too many attempts. Wait 10 minutes.' });
  if (role === 'admin' || role === 'counter') {
    const want = role === 'admin' ? ADMIN_PASSWORD : COUNTER_PASSWORD;
    // Admin password also unlocks the counter.
    const ok = (want && auth.safeEqual(password || '', want)) || (role === 'counter' && ADMIN_PASSWORD && auth.safeEqual(password || '', ADMIN_PASSWORD));
    if (!ok) { auth.noteFailure(key); return res.status(401).json({ error: 'Wrong password.' }); }
    auth.setSession(res, { role });
    return res.json({ ok: true, role });
  }
  if (role === 'exhibitor') {
    const r = await db.pool.query('SELECT id, pin_hash FROM exhibitors WHERE slug=$1 AND active', [String(slug || '')]);
    const ex = r.rows[0];
    if (!ex || !auth.checkPin(pin || '', ex.pin_hash)) { auth.noteFailure(key); return res.status(401).json({ error: 'Wrong PIN.' }); }
    auth.setSession(res, { role: 'exhibitor', exhibitorId: ex.id });
    return res.json({ ok: true, role: 'exhibitor' });
  }
  res.status(400).json({ error: 'Unknown role' });
}));
app.post('/api/logout', (req, res) => { auth.clearSession(res); res.json({ ok: true }); });
app.get('/api/me', (req, res) => res.json(auth.getSession(req) || {}));

// ------------------------------------------------------------------ public (numbers only, no names)
app.get('/api/public/exhibitors', (req, res) => res.json(realtime.getSummary()));
app.get('/api/public/exhibitor/:slug', (req, res) => {
  const s = realtime.getSummary().find((x) => x.slug === req.params.slug);
  if (!s) return res.status(404).json({ error: 'Not found' });
  res.json(realtime.getSnapshot(s.id));
});

// ------------------------------------------------------------------ counter registration
app.post('/api/register', auth.requireRole('counter'), wrap(async (req, res) => {
  const phone = normalizePhone(req.body.phone);
  if (!phone) throw new queue.UserError('That phone number does not look like a valid mobile number. Singapore numbers can be typed as 8 digits; others need the country code, e.g. +60 12 345 6789.');
  res.json(await queue.register({ name: req.body.name, phone, exhibitorIds: req.body.exhibitorIds }));
}));
app.post('/api/phone-check', auth.requireRole('counter'), (req, res) => {
  const phone = normalizePhone(req.body.phone);
  res.json({ valid: !!phone, phone });
});

// ------------------------------------------------------------------ attendee self-service
app.get('/api/ticket/:token', wrap(async (req, res) => {
  const t = await queue.ticketState(req.params.token);
  if (!t) return res.status(404).json({ error: 'Ticket not found' });
  res.json(t);
}));
app.post('/api/ticket/:token/leave', wrap(async (req, res) => {
  res.json(await queue.leaveQueue(req.params.token, parseInt(req.body.exhibitorId, 10)));
}));

// ------------------------------------------------------------------ exhibitor console
function exhibitorAuth(req, res, next) {
  const s = auth.getSession(req);
  const id = parseInt(req.params.id, 10);
  if (s && (s.role === 'admin' || (s.role === 'exhibitor' && s.exhibitorId === id))) { req.exhibitorId = id; return next(); }
  res.status(401).json({ error: 'Not signed in' });
}
app.get('/api/exhibitor-by-slug/:slug', wrap(async (req, res) => {
  const r = await db.pool.query('SELECT id, name, booth, slug FROM exhibitors WHERE slug=$1 AND active', [req.params.slug]);
  if (!r.rows[0]) return res.status(404).json({ error: 'Not found' });
  res.json(r.rows[0]);
}));
app.get('/api/console/:id/state', exhibitorAuth, wrap(async (req, res) => res.json(await queue.consoleState(req.exhibitorId))));
const actions = {
  'call-next': (id) => queue.callNext(id),
  recall: (id) => queue.recall(id),
  start: (id) => queue.startSession(id),
  end: (id) => queue.endSession(id),
  missed: (id) => queue.markMissed(id),
  'put-back': (id) => queue.putBack(id),
  requeue: (id, body) => queue.requeue(id, parseInt(body.entryId, 10)),
};
app.post('/api/console/:id/:action', exhibitorAuth, wrap(async (req, res) => {
  const fn = actions[req.params.action];
  if (!fn) return res.status(404).json({ error: 'Unknown action' });
  res.json(await fn(req.exhibitorId, req.body || {}));
}));

// ------------------------------------------------------------------ admin
const admin = auth.requireRole('admin');
const slugify = (s) => String(s).toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'exhibitor';

// Description: one or two sentences. Jobs: an array or a list split by commas, semicolons or new lines.
const cleanDescription = (d) => String(d || '').replace(/\s+/g, ' ').trim().slice(0, 300);
const cleanJobs = (j) => (Array.isArray(j) ? j : String(j || '').split(/[,;\n]/))
  .map((x) => String(x).replace(/\s+/g, ' ').trim().slice(0, 60)).filter(Boolean).slice(0, 12);

async function createExhibitor(c, { name, booth, pin, description, jobs }) {
  name = String(name || '').trim(); booth = String(booth || '').trim(); pin = String(pin || '').trim();
  if (!name) throw new queue.UserError('Name is required.');
  if (!/^\d{4,8}$/.test(pin)) throw new queue.UserError(`PIN for ${name} must be 4 to 8 digits.`);
  let slug = slugify(name);
  const taken = await c.query("SELECT slug FROM exhibitors WHERE slug = $1 OR slug LIKE $1 || '-%'", [slug]);
  if (taken.rows.some((r) => r.slug === slug)) {
    let i = 2; while (taken.rows.some((r) => r.slug === `${slug}-${i}`)) i++;
    slug = `${slug}-${i}`;
  }
  const r = await c.query('INSERT INTO exhibitors (name, booth, slug, pin_hash, description, jobs) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id, slug',
    [name, booth, slug, auth.hashPin(pin), cleanDescription(description), cleanJobs(jobs)]);
  await queue.notifyExhibitor(c, r.rows[0].id);
  return r.rows[0];
}

app.get('/api/admin/exhibitors', admin, wrap(async (req, res) => {
  const r = await db.pool.query(
    `SELECT e.id, e.name, e.booth, e.slug, e.active, e.paused, e.description, e.jobs,
            count(*) FILTER (WHERE q.status='waiting')::int AS waiting,
            count(*) FILTER (WHERE q.status='done')::int AS served,
            count(*) FILTER (WHERE q.status='missed')::int AS missed
       FROM exhibitors e LEFT JOIN queue_entries q ON q.exhibitor_id=e.id
      GROUP BY e.id ORDER BY e.active DESC, e.name`);
  res.json(r.rows);
}));
app.post('/api/admin/exhibitors', admin, wrap(async (req, res) => {
  res.json(await db.tx((c) => createExhibitor(c, req.body || {})));
}));
// Bulk import: one exhibitor per line, "Name, Booth, PIN | Description | Job 1; Job 2".
// The description and jobs parts are optional.
app.post('/api/admin/exhibitors/import', admin, wrap(async (req, res) => {
  const lines = String(req.body.csv || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const out = await db.tx(async (c) => {
    const made = [];
    for (const line of lines) {
      const [main, description = '', jobs = ''] = line.split('|');
      const parts = main.split(',').map((p) => p.trim());
      if (parts.length < 3) throw new queue.UserError(`Line "${line}" needs Name, Booth, PIN.`);
      const pin = parts.pop(); const booth = parts.pop(); const name = parts.join(', ');
      made.push(await createExhibitor(c, { name, booth, pin, description, jobs: jobs.split(';') }));
    }
    return made;
  });
  res.json({ created: out.length });
}));
app.patch('/api/admin/exhibitors/:id', admin, wrap(async (req, res) => {
  const id = parseInt(req.params.id, 10);
  const b = req.body || {};
  await db.tx(async (c) => {
    if (b.name !== undefined) await c.query('UPDATE exhibitors SET name=$2 WHERE id=$1', [id, String(b.name).trim()]);
    if (b.booth !== undefined) await c.query('UPDATE exhibitors SET booth=$2 WHERE id=$1', [id, String(b.booth).trim()]);
    if (b.description !== undefined) await c.query('UPDATE exhibitors SET description=$2 WHERE id=$1', [id, cleanDescription(b.description)]);
    if (b.jobs !== undefined) await c.query('UPDATE exhibitors SET jobs=$2 WHERE id=$1', [id, cleanJobs(b.jobs)]);
    if (b.paused !== undefined) await c.query('UPDATE exhibitors SET paused=$2 WHERE id=$1', [id, !!b.paused]);
    if (b.active !== undefined) await c.query('UPDATE exhibitors SET active=$2 WHERE id=$1', [id, !!b.active]);
    if (b.pin !== undefined) {
      if (!/^\d{4,8}$/.test(String(b.pin))) throw new queue.UserError('PIN must be 4 to 8 digits.');
      await c.query('UPDATE exhibitors SET pin_hash=$2 WHERE id=$1', [id, auth.hashPin(b.pin)]);
    }
    await queue.notifyExhibitor(c, id);
  });
  res.json({ ok: true });
}));
app.get('/api/admin/stats', admin, wrap(async (req, res) => {
  const [a, q] = await Promise.all([
    db.pool.query('SELECT count(*)::int AS attendees FROM attendees'),
    db.pool.query('SELECT status, count(*)::int AS n FROM queue_entries GROUP BY status'),
  ]);
  const entries = {}; q.rows.forEach((r) => { entries[r.status] = r.n; });
  res.json({ attendees: a.rows[0].attendees, entries, sms: await sms.stats(), connections: realtime.connectionCount() });
}));
async function seedDemo(c) {
  let made = 0;
  for (const [name, booth, description, jobs] of DEMO) {
    const exists = await c.query('SELECT id FROM exhibitors WHERE name=$1', [name]);
    if (!exists.rows[0]) { await createExhibitor(c, { name, booth, pin: DEMO_PIN, description, jobs }); made++; }
  }
  await fillDemoDetails(c);
  return made;
}
// Demo exhibitors added before descriptions existed: fill in only what is still blank.
async function fillDemoDetails(c) {
  for (const [name, , description, jobs] of DEMO) {
    const r = await c.query(
      `UPDATE exhibitors SET description = CASE WHEN description = '' THEN $2 ELSE description END,
              jobs = CASE WHEN cardinality(jobs) = 0 THEN $3 ELSE jobs END
        WHERE name = $1 AND (description = '' OR cardinality(jobs) = 0) RETURNING id`, [name, description, jobs]);
    for (const row of r.rows) await queue.notifyExhibitor(c, row.id);
  }
}
app.post('/api/admin/demo-seed', admin, wrap(async (req, res) => res.json({ created: await db.tx(seedDemo), pin: DEMO_PIN })));
app.post('/api/admin/sms/retry', admin, wrap(async (req, res) => res.json({ retried: await sms.retryFailed() })));
app.post('/api/admin/reset', admin, wrap(async (req, res) => {
  if (req.body.confirm !== 'RESET') throw new queue.UserError('Type RESET to confirm.');
  await db.tx(async (c) => {
    await c.query('TRUNCATE queue_entries, attendees');
    await c.query("DELETE FROM sms_outbox WHERE status IN ('pending','failed')");
    await c.query('ALTER SEQUENCE ticket_seq RESTART WITH 1');
    await c.query("SELECT pg_notify('qreset', '')");
  });
  res.json({ ok: true });
}));

// ------------------------------------------------------------------ boot
async function main() {
  if (!ADMIN_PASSWORD) console.warn('[boot] ADMIN_PASSWORD is not set: the admin page is locked until you set it.');
  await db.migrate();
  if (process.env.SEED_DEMO === 'true') {
    const n = await db.pool.query('SELECT count(*)::int AS n FROM exhibitors');
    if (n.rows[0].n === 0) console.log(`[boot] added ${await db.tx(seedDemo)} demo exhibitors (PIN ${DEMO_PIN})`);
  }
  await db.tx(fillDemoDetails); // backfills descriptions for demo exhibitors made earlier
  const server = http.createServer(app);
  server.keepAliveTimeout = 65000;
  await realtime.start(server);
  if (process.env.SMS_WORKER !== 'off') await sms.start();
  server.listen(PORT, () => console.log(`[boot] listening on :${PORT}`));
  const shutdown = () => {
    console.log('[boot] shutting down');
    sms.stop();
    server.close(() => db.pool.end().then(() => process.exit(0)));
    setTimeout(() => process.exit(0), 8000).unref();
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

if (require.main === module) main().catch((e) => { console.error(e); process.exit(1); });
module.exports = { app, main };
