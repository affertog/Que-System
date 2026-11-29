// Durable message outbox + background sender.
// Every message tries WhatsApp first (approved templates via Twilio), and falls back to SMS when:
//   - WhatsApp is not configured, or no template is set for that message type,
//   - the number is known to have no WhatsApp account,
//   - Twilio rejects the WhatsApp send, or the status callback reports failed/undelivered
//     (63024 = number is not on WhatsApp),
//   - WhatsApp has not confirmed delivery within WHATSAPP_FALLBACK_SECONDS.
// Messages are inserted in the same DB transaction as the queue change, so nothing is lost on restart.
const crypto = require('crypto');
const { pool } = require('./db');

const env = process.env;
const SID = env.TWILIO_ACCOUNT_SID;
const API_KEY = env.TWILIO_API_KEY_SID;
const API_SECRET = env.TWILIO_API_KEY_SECRET;
const AUTH_TOKEN = env.TWILIO_AUTH_TOKEN;
const MSG_SERVICE = env.TWILIO_MESSAGING_SERVICE_SID;
const SMS_FROM = env.TWILIO_FROM;
const WA_FROM = env.TWILIO_WHATSAPP_FROM ? (env.TWILIO_WHATSAPP_FROM.startsWith('whatsapp:') ? env.TWILIO_WHATSAPP_FROM : `whatsapp:${env.TWILIO_WHATSAPP_FROM}`) : null;
const WA_TEMPLATES = {
  confirm: env.TWILIO_WA_TEMPLATE_CONFIRM,
  called: env.TWILIO_WA_TEMPLATE_CALLED,
  recall: env.TWILIO_WA_TEMPLATE_RECALL,
  almost: env.TWILIO_WA_TEMPLATE_ALMOST,
};
const PUBLIC_URL = (env.PUBLIC_URL || (env.RAILWAY_PUBLIC_DOMAIN ? `https://${env.RAILWAY_PUBLIC_DOMAIN}` : '')).replace(/\/$/, '');
const HAS_CREDS = !!(SID && (AUTH_TOKEN || (API_KEY && API_SECRET)));
const SMS_READY = HAS_CREDS && !!(MSG_SERVICE || SMS_FROM);
const WA_READY = HAS_CREDS && !!WA_FROM;
const DRY_RUN = env.SMS_DRY_RUN === 'true' || !HAS_CREDS || !(SMS_READY || WA_READY);
const MAX_PER_SECOND = parseFloat(env.SMS_MAX_PER_SECOND || '10');
const MAX_ATTEMPTS = parseInt(env.SMS_MAX_ATTEMPTS || '6', 10);
const WA_FALLBACK_S = parseInt(env.WHATSAPP_FALLBACK_SECONDS || '90', 10);
const BATCH = 10;
const NO_WHATSAPP_CODES = new Set(['63024', '63003']);

if (DRY_RUN) console.warn('[msg] TEST MODE: Twilio not configured (or SMS_DRY_RUN=true). Messages are logged, not sent.');
else console.log(`[msg] WhatsApp ${WA_READY ? 'on' : 'off'}, SMS ${SMS_READY ? 'on' : 'off'}`);
if (WA_READY && !AUTH_TOKEN) console.warn('[msg] TWILIO_AUTH_TOKEN not set: WhatsApp status callbacks cannot be verified, so fallback relies on the timer only.');

/**
 * Queue a message. `body` is the plain text (used for SMS and logs).
 * `wa` = { template: 'confirm'|'called'|'recall'|'almost', vars: {1:'..',2:'..'} } for the WhatsApp template.
 */
async function enqueue(client, toPhone, body, { kind = 'info', priority = 5, wa = null } = {}) {
  await client.query(
    'INSERT INTO sms_outbox (to_phone, body, kind, priority, channel, wa_template, wa_vars) VALUES ($1,$2,$3,$4,$5,$6,$7)',
    [toPhone, body, kind, priority, wa ? 'auto' : 'sms', wa ? wa.template : null, wa ? JSON.stringify(wa.vars) : null],
  );
  await client.query("SELECT pg_notify('sms_new', '')");
}

// Whether a message of this template type should be queued at all. With WhatsApp on, wait for its
// template, so a new message type doesn't go to everyone by SMS while Meta is still reviewing it.
// Numbers without WhatsApp still get the SMS once the template is set.
function canSend(template) {
  if (DRY_RUN) return true;
  return WA_READY ? !!WA_TEMPLATES[template] : SMS_READY;
}

async function twilioPost(form) {
  const user = API_KEY || SID;
  const pass = API_KEY ? API_SECRET : AUTH_TOKEN;
  let res;
  try {
    res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${SID}/Messages.json`, {
      method: 'POST',
      headers: { Authorization: 'Basic ' + Buffer.from(`${user}:${pass}`).toString('base64'), 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(form),
      signal: AbortSignal.timeout(15000),
    });
  } catch (e) {
    return { ok: false, retry: true, error: `network: ${e.message}` };
  }
  const data = await res.json().catch(() => ({}));
  if (res.ok) return { ok: true, id: data.sid };
  return { ok: false, retry: res.status === 429 || res.status >= 500, code: String(data.code || ''), error: `${res.status} ${data.code || ''} ${data.message || ''}`.trim() };
}

function sendSms(to, body) {
  if (DRY_RUN || !SMS_READY) {
    if (!DRY_RUN) return Promise.resolve({ ok: false, retry: false, error: 'SMS not configured (set TWILIO_FROM or TWILIO_MESSAGING_SERVICE_SID)' });
    console.log(`[sms:test] to=${to} :: ${body}`);
    return Promise.resolve({ ok: true, id: 'test-sms' });
  }
  const form = { To: to, Body: body };
  if (MSG_SERVICE) form.MessagingServiceSid = MSG_SERVICE; else form.From = SMS_FROM;
  return twilioPost(form);
}

function sendWhatsApp(to, template, vars) {
  const form = { To: `whatsapp:${to}`, From: WA_FROM, ContentSid: WA_TEMPLATES[template], ContentVariables: JSON.stringify(vars || {}) };
  if (PUBLIC_URL) form.StatusCallback = `${PUBLIC_URL}/twilio/status`;
  return twilioPost(form);
}

async function knownNoWhatsApp(phone) {
  const r = await pool.query('SELECT whatsapp FROM phone_channels WHERE phone=$1', [phone]);
  return r.rows[0] && r.rows[0].whatsapp === false;
}
async function rememberWhatsApp(phone, has) {
  await pool.query(
    `INSERT INTO phone_channels (phone, whatsapp) VALUES ($1,$2)
     ON CONFLICT (phone) DO UPDATE SET whatsapp=EXCLUDED.whatsapp, updated_at=now()`, [phone, has]);
}

// Insert an SMS copy of a WhatsApp message (once).
async function fallbackToSms(id, reason) {
  const r = await pool.query(
    `UPDATE sms_outbox SET fallback_sent=true, last_error=COALESCE($2, last_error)
      WHERE id=$1 AND NOT fallback_sent RETURNING to_phone, body, kind, priority`, [id, reason]);
  if (!r.rows[0]) return;
  const m = r.rows[0];
  await pool.query(
    "INSERT INTO sms_outbox (to_phone, body, kind, priority, channel, parent_id) VALUES ($1,$2,$3,$4,'sms',$5)",
    [m.to_phone, m.body, m.kind, m.priority, id]);
  console.log(`[msg] WhatsApp ${id} -> SMS fallback (${reason})`);
  poke();
}

function waEligible(m) {
  return m.channel !== 'sms' && WA_READY && m.wa_template && WA_TEMPLATES[m.wa_template];
}

async function processOne(m) {
  let r, channel = 'sms';
  if (waEligible(m) && !(await knownNoWhatsApp(m.to_phone))) {
    channel = 'whatsapp';
    r = DRY_RUN ? (console.log(`[wa:test] to=${m.to_phone} template=${m.wa_template} ${JSON.stringify(m.wa_vars)}`), { ok: true, id: 'test-wa' })
      : await sendWhatsApp(m.to_phone, m.wa_template, m.wa_vars);
    if (!r.ok && !r.retry) {
      // Rejected outright (e.g. not a WhatsApp number, template problem): go straight to SMS.
      if (NO_WHATSAPP_CODES.has(r.code)) await rememberWhatsApp(m.to_phone, false);
      console.warn(`[msg] WhatsApp rejected for ${m.id}: ${r.error}; using SMS`);
      channel = 'sms';
      r = await sendSms(m.to_phone, m.body);
    }
  } else {
    r = await sendSms(m.to_phone, m.body);
  }

  if (r.ok) {
    await pool.query(
      "UPDATE sms_outbox SET status='sent', sent_at=now(), provider_id=$2, channel=$3, delivery_status='accepted', last_error=NULL WHERE id=$1",
      [m.id, r.id, channel]);
  } else if (r.retry && m.attempts < MAX_ATTEMPTS) {
    const delayS = Math.min(300, 5 * 2 ** (m.attempts - 1)) + Math.random() * 3;
    await pool.query(
      "UPDATE sms_outbox SET status='pending', last_error=$2, next_attempt_at = now() + ($3 || ' seconds')::interval WHERE id=$1",
      [m.id, r.error, delayS.toFixed(1)]);
    console.warn(`[msg] retry #${m.attempts} in ${delayS.toFixed(0)}s for ${m.id}: ${r.error}`);
  } else {
    await pool.query("UPDATE sms_outbox SET status='failed', channel=$3, last_error=$2 WHERE id=$1", [m.id, r.error, channel]);
    console.error(`[msg] FAILED ${m.id} to ${m.to_phone}: ${r.error}`);
  }
}

// ---------------------------------------------------------------- status callbacks from Twilio

function validSignature(signature, params) {
  if (!AUTH_TOKEN || !PUBLIC_URL || !signature) return false;
  const url = `${PUBLIC_URL}/twilio/status`;
  const data = Object.keys(params).sort().reduce((acc, k) => acc + k + params[k], url);
  const expected = crypto.createHmac('sha1', AUTH_TOKEN).update(Buffer.from(data, 'utf-8')).digest('base64');
  const a = Buffer.from(expected), b = Buffer.from(String(signature));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

async function handleStatusCallback(params) {
  const sid = params.MessageSid, status = params.MessageStatus, code = params.ErrorCode ? String(params.ErrorCode) : '';
  if (!sid || !status) return;
  const r = await pool.query(
    'UPDATE sms_outbox SET delivery_status=$2 WHERE provider_id=$1 RETURNING id, to_phone, channel, fallback_sent', [sid, status]);
  const m = r.rows[0];
  if (!m || m.channel !== 'whatsapp') return;
  if (status === 'delivered' || status === 'read') await rememberWhatsApp(m.to_phone, true);
  if (status === 'failed' || status === 'undelivered') {
    if (NO_WHATSAPP_CODES.has(code)) await rememberWhatsApp(m.to_phone, false);
    await fallbackToSms(m.id, `WhatsApp ${status}${code ? ' ' + code : ''}`);
  }
}

// WhatsApp sent but never confirmed delivered: send the SMS too, so nobody misses their turn.
async function sweepUndelivered() {
  if (!WA_READY || WA_FALLBACK_S <= 0) return;
  const r = await pool.query(
    `SELECT id FROM sms_outbox
      WHERE channel='whatsapp' AND status='sent' AND NOT fallback_sent
        AND COALESCE(delivery_status,'') NOT IN ('delivered','read')
        AND sent_at < now() - ($1 || ' seconds')::interval
      LIMIT 50`, [String(WA_FALLBACK_S)]);
  for (const row of r.rows) await fallbackToSms(row.id, `no WhatsApp delivery receipt after ${WA_FALLBACK_S}s`);
}

// ---------------------------------------------------------------- worker loop

let running = false, wake = null, stopRequested = false;

async function claimBatch(limit) {
  const { rows } = await pool.query(
    `UPDATE sms_outbox SET status='sending', attempts = attempts + 1, next_attempt_at = now()
       WHERE id IN (
         SELECT id FROM sms_outbox
          WHERE status='pending' AND next_attempt_at <= now()
          ORDER BY priority, next_attempt_at, id
          LIMIT $1 FOR UPDATE SKIP LOCKED)
     RETURNING id, to_phone, body, attempts, channel, wa_template, wa_vars`,
    [limit]);
  return rows;
}

async function recoverStuck() {
  await pool.query("UPDATE sms_outbox SET status='pending' WHERE status='sending' AND next_attempt_at < now() - interval '2 minutes'");
}

async function loop() {
  const minGapMs = 1000 / MAX_PER_SECOND;
  let lastRecover = 0, lastSweep = 0;
  while (!stopRequested) {
    if (Date.now() - lastRecover > 60000) { lastRecover = Date.now(); await recoverStuck().catch((e) => console.error('[msg] recover', e.message)); }
    if (Date.now() - lastSweep > 10000) { lastSweep = Date.now(); await sweepUndelivered().catch((e) => console.error('[msg] sweep', e.message)); }
    let batch = [];
    try { batch = await claimBatch(BATCH); } catch (e) { console.error('[msg] claim error', e.message); }
    if (batch.length === 0) {
      await new Promise((r) => { wake = r; setTimeout(r, 2000); });
      wake = null;
      continue;
    }
    const jobs = [];
    for (const m of batch) {
      jobs.push(processOne(m).catch((e) => console.error('[msg] process error', e.message)));
      await new Promise((r) => setTimeout(r, minGapMs));
    }
    await Promise.all(jobs);
  }
}

async function start() { if (running) return; running = true; loop(); }
function poke() { if (wake) wake(); }
function stop() { stopRequested = true; poke(); }

async function stats() {
  const { rows } = await pool.query("SELECT status, count(*)::int AS n FROM sms_outbox GROUP BY status");
  const out = { pending: 0, sending: 0, sent: 0, failed: 0, dryRun: DRY_RUN, whatsapp: WA_READY, smsReady: SMS_READY };
  rows.forEach((r) => { out[r.status] = r.n; });
  const ch = await pool.query("SELECT channel, count(*)::int AS n FROM sms_outbox WHERE status='sent' GROUP BY channel");
  out.byChannel = Object.fromEntries(ch.rows.map((r) => [r.channel, r.n]));
  const fb = await pool.query('SELECT count(*)::int AS n FROM sms_outbox WHERE fallback_sent');
  out.fallbacks = fb.rows[0].n;
  const f = await pool.query("SELECT id, to_phone, channel, last_error, created_at FROM sms_outbox WHERE status='failed' ORDER BY id DESC LIMIT 20");
  out.recentFailures = f.rows;
  return out;
}

async function retryFailed() {
  const r = await pool.query("UPDATE sms_outbox SET status='pending', attempts=0, next_attempt_at=now() WHERE status='failed'");
  poke();
  return r.rowCount;
}

module.exports = {
  enqueue, start, stop, poke, stats, retryFailed, handleStatusCallback, validSignature, sweepUndelivered,
  canSend, DRY_RUN, WA_READY, SMS_READY,
  _test: { processOne, fallbackToSms },
};
