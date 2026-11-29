const crypto = require('crypto');
const { pool, tx } = require('./db');
const sms = require('./sms');

const EVENT_NAME = process.env.EVENT_NAME || 'Job Fair';
const PUBLIC_URL = (process.env.PUBLIC_URL || (process.env.RAILWAY_PUBLIC_DOMAIN ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}` : '')).replace(/\/$/, '');
const TICKET_DIGITS = parseInt(process.env.TICKET_DIGITS || '4', 10);
const ACTIVE = "('called','serving')";

class UserError extends Error {
  constructor(msg, status = 400) { super(msg); this.status = status; }
}

const fmt = (n) => String(n).padStart(TICKET_DIGITS, '0');
const boothLabel = (e) => (e.booth ? `${e.name} (Booth ${e.booth})` : e.name);

// Tell every instance which exhibitors' views changed. Delivered on COMMIT only.
async function notifyExhibitor(c, exhibitorId) {
  await c.query("SELECT pg_notify('qchg', $1)", [String(exhibitorId)]);
}
// A person's state affects the "busy elsewhere" flag in every queue they are in.
async function notifyAttendee(c, attendeeId) {
  await c.query("SELECT pg_notify('qchg', exhibitor_id::text) FROM queue_entries WHERE attendee_id=$1", [attendeeId]);
}

// ---------------------------------------------------------------- registration

async function register({ name, phone, exhibitorIds }) {
  name = String(name || '').trim().replace(/\s+/g, ' ').slice(0, 60);
  if (!name) throw new UserError('Please enter a name.');
  const ids = [...new Set((exhibitorIds || []).map((x) => parseInt(x, 10)).filter(Number.isFinite))];
  if (ids.length === 0) throw new UserError('Please choose at least one exhibitor.');

  return tx(async (c) => {
    const ex = await c.query('SELECT id, name, booth, paused FROM exhibitors WHERE active AND id = ANY($1)', [ids]);
    if (ex.rows.length !== ids.length) throw new UserError('One of the selected exhibitors is no longer available. Please refresh.');
    const paused = ex.rows.filter((e) => e.paused);
    if (paused.length) throw new UserError(`${paused.map((e) => e.name).join(', ')} has closed its queue.`);

    // One ticket number per phone. Registering again adds exhibitors to the same ticket.
    let att = await c.query(
      `UPDATE attendees SET name=$1 WHERE phone=$2
       RETURNING id, ticket_no, name, phone, token, false AS created`, [name, phone]);
    if (!att.rows[0]) att = await c.query(
      `INSERT INTO attendees (ticket_no, name, phone, token)
       VALUES (nextval('ticket_seq'), $1, $2, $3)
       ON CONFLICT (phone) DO UPDATE SET name = EXCLUDED.name
       RETURNING id, ticket_no, name, phone, token, (xmax = 0) AS created`,
      [name, phone, crypto.randomBytes(9).toString('base64url')],
    );
    const a = att.rows[0];

    // Join each queue at the back. Re-joining after done/missed/cancelled is allowed;
    // an existing waiting/called/serving entry is left untouched.
    const joined = await c.query(
      `INSERT INTO queue_entries (attendee_id, exhibitor_id)
       SELECT $1, unnest($2::int[])
       ON CONFLICT (attendee_id, exhibitor_id) DO UPDATE
         SET status='waiting', position=nextval('queue_pos_seq'), call_count=0,
             called_at=NULL, started_at=NULL, ended_at=NULL, missed_at=NULL, near_notified_at=NULL, created_at=now()
         WHERE queue_entries.status IN ('done','missed','cancelled')
       RETURNING exhibitor_id`,
      [a.id, ids],
    );
    const newIds = new Set(joined.rows.map((r) => r.exhibitor_id));

    // Current picture of all this person's active queues, for the SMS and the screen.
    const mine = await c.query(
      `SELECT e.id, e.name, e.booth, q.status,
              (SELECT count(*)::int FROM queue_entries w
                WHERE w.exhibitor_id=q.exhibitor_id AND w.status='waiting' AND w.position < q.position) AS ahead
         FROM queue_entries q JOIN exhibitors e ON e.id=q.exhibitor_id
        WHERE q.attendee_id=$1 AND q.status IN ('waiting','called','serving')
        ORDER BY e.name`,
      [a.id],
    );
    const queues = mine.rows.map((r) => ({ ...r, isNew: newIds.has(r.id) }));
    // The confirmation already says "1 ahead" (or "0 ahead"), so don't send the "almost your turn" message as well.
    const nearIds = queues.filter((q) => q.isNew && q.status === 'waiting' && q.ahead <= 1).map((q) => q.id);
    if (nearIds.length) {
      await c.query('UPDATE queue_entries SET near_notified_at=now() WHERE attendee_id=$1 AND exhibitor_id = ANY($2)', [a.id, nearIds]);
    }

    const lines = queues.map((q) => `- ${boothLabel(q)}: ${q.status === 'waiting' ? `${q.ahead} ahead` : 'your turn'}`).join('\n');
    const link = PUBLIC_URL ? `\nTrack live: ${PUBLIC_URL}/t/${a.token}` : '';
    const intro = a.created ? `Hi ${a.name}, your ${EVENT_NAME} queue number is ${fmt(a.ticket_no)}.` : `Hi ${a.name}, queue number ${fmt(a.ticket_no)} updated.`;
    const waQueues = queues.map((q) => `${boothLabel(q)}: ${q.status === 'waiting' ? `${q.ahead} ahead` : 'your turn'}`).join('; ');
    await sms.enqueue(c, a.phone, `${intro}\nQueues:\n${lines}\nWe will message you when it is your turn.${link}`, {
      kind: 'confirm', priority: 5,
      wa: { template: 'confirm', vars: { 1: a.name, 2: EVENT_NAME, 3: fmt(a.ticket_no), 4: waQueues, 5: PUBLIC_URL ? `${PUBLIC_URL}/t/${a.token}` : 'ask at the registration counter' } },
    });

    await notifyAttendee(c, a.id);
    return { ticket: fmt(a.ticket_no), ticketNo: a.ticket_no, name: a.name, token: a.token, existing: !a.created, queues, added: newIds.size };
  });
}

// ---------------------------------------------------------------- exhibitor actions

async function lockExhibitor(c, exhibitorId) {
  const r = await c.query('SELECT id, name, booth FROM exhibitors WHERE id=$1 AND active FOR UPDATE', [exhibitorId]);
  if (!r.rows[0]) throw new UserError('Exhibitor not found', 404);
  return r.rows[0];
}

async function activeEntry(c, exhibitorId) {
  const r = await c.query(
    `SELECT q.*, a.ticket_no, a.name, a.phone FROM queue_entries q JOIN attendees a ON a.id=q.attendee_id
      WHERE q.exhibitor_id=$1 AND q.status IN ${ACTIVE}`,
    [exhibitorId],
  );
  return r.rows[0] || null;
}

/**
 * "Almost your turn": message each waiting person who now has exactly 1 person ahead of them at
 * this exhibitor, once per time in line. People currently called or served at another booth are
 * skipped for now and get it when they are free (see notifyAlmostForAttendee). Does nothing until
 * the message can actually be delivered (template set, SMS set up, or test mode).
 */
async function notifyAlmost(c, exhibitorId) {
  if (!sms.canSend('almost')) return;
  const r = await c.query(
    `WITH w AS (
       SELECT q.id, q.attendee_id, q.near_notified_at, row_number() OVER (ORDER BY q.position) - 1 AS ahead
         FROM queue_entries q WHERE q.exhibitor_id=$1 AND q.status='waiting')
     UPDATE queue_entries q SET near_notified_at=now()
       FROM w, attendees a
      WHERE q.id=w.id AND a.id=w.attendee_id AND w.ahead=1 AND w.near_notified_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM queue_entries o WHERE o.attendee_id=w.attendee_id AND o.status IN ${ACTIVE})
      RETURNING a.ticket_no, a.phone`,
    [exhibitorId],
  );
  if (!r.rows.length) return;
  const ex = (await c.query('SELECT name, booth FROM exhibitors WHERE id=$1', [exhibitorId])).rows[0];
  for (const p of r.rows) {
    await sms.enqueue(c, p.phone, almostSms(ex, p), { kind: 'almost', priority: 2, wa: { template: 'almost', vars: { 1: fmt(p.ticket_no), 2: boothLabel(ex) } } });
  }
}

// A person just became free: check the queues they are waiting in.
async function notifyAlmostForAttendee(c, attendeeId) {
  const r = await c.query("SELECT exhibitor_id FROM queue_entries WHERE attendee_id=$1 AND status='waiting'", [attendeeId]);
  for (const row of r.rows) await notifyAlmost(c, row.exhibitor_id);
}

function almostSms(ex, entry) {
  return `${fmt(entry.ticket_no)}: There is 1 person ahead of you at ${boothLabel(ex)}. Please make your way to the booth now.`;
}

function calledSms(ex, entry, again) {
  const prefix = again ? `REMINDER ${fmt(entry.ticket_no)}` : `${fmt(entry.ticket_no)}`;
  return `${prefix}: It's your turn at ${boothLabel(ex)}. Please proceed to the booth now.`;
}

/**
 * Call the next eligible person. Skips (without removing) anyone currently called or being
 * served by another exhibitor. Safe under concurrency:
 *  - the exhibitor row lock stops one console double-calling,
 *  - the partial unique index qe_one_active_per_attendee guarantees two exhibitors can never
 *    call the same person at once; the loser of that race just moves to the next candidate.
 */
async function callNext(exhibitorId) {
  return tx(async (c) => {
    const ex = await lockExhibitor(c, exhibitorId);
    const cur = await activeEntry(c, exhibitorId);
    if (cur) throw new UserError(cur.status === 'called'
      ? `Number ${fmt(cur.ticket_no)} is still being called. Start, call again, or mark missed first.`
      : `You are still in a session with ${fmt(cur.ticket_no)}. End it first.`, 409);

    for (let round = 0; round < 5; round++) {
      const cand = await c.query(
        `SELECT q.id, q.attendee_id FROM queue_entries q
          WHERE q.exhibitor_id=$1 AND q.status='waiting'
            AND NOT EXISTS (SELECT 1 FROM queue_entries o WHERE o.attendee_id=q.attendee_id AND o.status IN ${ACTIVE})
          ORDER BY q.position LIMIT 10`,
        [exhibitorId],
      );
      if (cand.rows.length === 0) break;
      for (const row of cand.rows) {
        await c.query('SAVEPOINT pick');
        try {
          const u = await c.query(
            `UPDATE queue_entries SET status='called', call_count=1, called_at=now()
              WHERE id=$1 AND status='waiting' RETURNING id`,
            [row.id],
          );
          if (u.rowCount === 0) { await c.query('RELEASE SAVEPOINT pick'); continue; }
          await c.query('RELEASE SAVEPOINT pick');
        } catch (e) {
          await c.query('ROLLBACK TO SAVEPOINT pick');
          if (e.code === '23505') continue; // grabbed by another exhibitor a moment ago
          throw e;
        }
        const entry = await activeEntry(c, exhibitorId);
        await sms.enqueue(c, entry.phone, calledSms(ex, entry, false), { kind: 'called', priority: 1, wa: { template: 'called', vars: { 1: fmt(entry.ticket_no), 2: boothLabel(ex) } } });
        await notifyAlmost(c, exhibitorId);
        await notifyAttendee(c, entry.attendee_id);
        return { ticket: fmt(entry.ticket_no), name: entry.name };
      }
    }
    const waiting = await c.query("SELECT count(*)::int AS n FROM queue_entries WHERE exhibitor_id=$1 AND status='waiting'", [exhibitorId]);
    throw new UserError(waiting.rows[0].n > 0
      ? `Everyone waiting (${waiting.rows[0].n}) is with another exhibitor right now. Try again shortly.`
      : 'Nobody is waiting.', 409);
  });
}

async function recall(exhibitorId) {
  return tx(async (c) => {
    const ex = await lockExhibitor(c, exhibitorId);
    const cur = await activeEntry(c, exhibitorId);
    if (!cur || cur.status !== 'called') throw new UserError('Nobody is being called.', 409);
    await c.query('UPDATE queue_entries SET call_count=call_count+1, called_at=now() WHERE id=$1', [cur.id]);
    await sms.enqueue(c, cur.phone, calledSms(ex, cur, true), { kind: 'called', priority: 1, wa: { template: 'recall', vars: { 1: fmt(cur.ticket_no), 2: boothLabel(ex) } } });
    await notifyExhibitor(c, exhibitorId);
    return { ticket: fmt(cur.ticket_no), callCount: cur.call_count + 1 };
  });
}

async function startSession(exhibitorId) {
  return tx(async (c) => {
    await lockExhibitor(c, exhibitorId);
    const cur = await activeEntry(c, exhibitorId);
    if (!cur || cur.status !== 'called') throw new UserError('Nobody is being called.', 409);
    await c.query("UPDATE queue_entries SET status='serving', started_at=now() WHERE id=$1", [cur.id]);
    await notifyAttendee(c, cur.attendee_id);
    return { ticket: fmt(cur.ticket_no) };
  });
}

async function endSession(exhibitorId) {
  return tx(async (c) => {
    await lockExhibitor(c, exhibitorId);
    const cur = await activeEntry(c, exhibitorId);
    if (!cur || cur.status !== 'serving') throw new UserError('No session in progress.', 409);
    await c.query("UPDATE queue_entries SET status='done', ended_at=now() WHERE id=$1", [cur.id]);
    await notifyAlmostForAttendee(c, cur.attendee_id);
    await notifyAttendee(c, cur.attendee_id);
    return { ticket: fmt(cur.ticket_no) };
  });
}

async function markMissed(exhibitorId) {
  return tx(async (c) => {
    await lockExhibitor(c, exhibitorId);
    const cur = await activeEntry(c, exhibitorId);
    if (!cur || cur.status !== 'called') throw new UserError('Nobody is being called.', 409);
    await c.query("UPDATE queue_entries SET status='missed', missed_at=now() WHERE id=$1", [cur.id]);
    await notifyAlmostForAttendee(c, cur.attendee_id);
    await notifyAttendee(c, cur.attendee_id);
    return { ticket: fmt(cur.ticket_no) };
  });
}

// Put a missed number back at the FRONT of the queue (they turned up late).
async function requeue(exhibitorId, entryId) {
  return tx(async (c) => {
    await lockExhibitor(c, exhibitorId);
    const r = await c.query(
      `UPDATE queue_entries q SET status='waiting', missed_at=NULL, called_at=NULL, call_count=0, near_notified_at=NULL,
              position = COALESCE((SELECT min(position) FROM queue_entries w WHERE w.exhibitor_id=$1 AND w.status='waiting'),
                                  nextval('queue_pos_seq')) - 1
        WHERE q.id=$2 AND q.exhibitor_id=$1 AND q.status='missed'
        RETURNING attendee_id`,
      [exhibitorId, entryId],
    );
    if (!r.rows[0]) throw new UserError('That number is not in the missed list.', 404);
    await notifyAttendee(c, r.rows[0].attendee_id);
    return { ok: true };
  });
}

// Called by mistake: put the person back at the front without counting it as a call.
async function putBack(exhibitorId) {
  return tx(async (c) => {
    await lockExhibitor(c, exhibitorId);
    const cur = await activeEntry(c, exhibitorId);
    if (!cur || cur.status !== 'called') throw new UserError('Nobody is being called.', 409);
    await c.query(
      `UPDATE queue_entries SET status='waiting', called_at=NULL, call_count=0, near_notified_at=NULL,
              position = COALESCE((SELECT min(position) FROM queue_entries w WHERE w.exhibitor_id=$1 AND w.status='waiting'), nextval('queue_pos_seq')) - 1
        WHERE id=$2`,
      [exhibitorId, cur.id],
    );
    await notifyAttendee(c, cur.attendee_id);
    return { ticket: fmt(cur.ticket_no) };
  });
}

// Attendee leaves a queue from their status page.
async function leaveQueue(token, exhibitorId) {
  return tx(async (c) => {
    const r = await c.query(
      `UPDATE queue_entries q SET status='cancelled'
         FROM attendees a
        WHERE a.id=q.attendee_id AND a.token=$1 AND q.exhibitor_id=$2 AND q.status IN ('waiting','called')
        RETURNING q.attendee_id`,
      [token, exhibitorId],
    );
    if (!r.rows[0]) throw new UserError('Not in that queue.', 404);
    await notifyAlmost(c, exhibitorId);
    await notifyAttendee(c, r.rows[0].attendee_id);
    return { ok: true };
  });
}

// ---------------------------------------------------------------- read models

async function exhibitorSnapshot(exhibitorId) {
  const exR = await pool.query('SELECT id, name, booth, slug, paused, active, description, jobs FROM exhibitors WHERE id=$1', [exhibitorId]);
  const ex = exR.rows[0];
  if (!ex || !ex.active) return null;
  const [cur, waiting, missed, stats] = await Promise.all([
    pool.query(
      `SELECT a.ticket_no, q.status, q.call_count, q.called_at, q.started_at FROM queue_entries q JOIN attendees a ON a.id=q.attendee_id
        WHERE q.exhibitor_id=$1 AND q.status IN ${ACTIVE}`, [exhibitorId]),
    pool.query(
      `SELECT a.ticket_no,
              EXISTS (SELECT 1 FROM queue_entries o WHERE o.attendee_id=q.attendee_id AND o.status IN ${ACTIVE}) AS busy
         FROM queue_entries q JOIN attendees a ON a.id=q.attendee_id
        WHERE q.exhibitor_id=$1 AND q.status='waiting' ORDER BY q.position`, [exhibitorId]),
    pool.query(
      `SELECT a.ticket_no FROM queue_entries q JOIN attendees a ON a.id=q.attendee_id
        WHERE q.exhibitor_id=$1 AND q.status='missed' ORDER BY q.missed_at DESC LIMIT 12`, [exhibitorId]),
    pool.query(
      `SELECT count(*)::int AS served,
              (SELECT avg(EXTRACT(EPOCH FROM (ended_at - called_at))) FROM
                 (SELECT ended_at, called_at FROM queue_entries WHERE exhibitor_id=$1 AND status='done'
                   ORDER BY ended_at DESC LIMIT 15) t) AS avg_s
         FROM queue_entries WHERE exhibitor_id=$1 AND status='done'`, [exhibitorId]),
  ]);
  const c = cur.rows[0];
  const avgMins = stats.rows[0].avg_s ? Math.max(1, Math.round(stats.rows[0].avg_s / 60)) : null;
  return {
    id: ex.id, name: ex.name, booth: ex.booth, slug: ex.slug, paused: ex.paused, description: ex.description, jobs: ex.jobs,
    current: c ? { ticket: fmt(c.ticket_no), status: c.status, callCount: c.call_count, calledAt: c.called_at, startedAt: c.started_at } : null,
    waiting: waiting.rows.map((w) => ({ t: fmt(w.ticket_no), busy: w.busy })),
    missed: missed.rows.map((m) => fmt(m.ticket_no)),
    served: stats.rows[0].served,
    avgMins,
  };
}

async function consoleState(exhibitorId) {
  const [cur, waiting, missed] = await Promise.all([
    pool.query(
      `SELECT q.id, a.ticket_no, a.name, a.phone, q.status, q.call_count, q.called_at, q.started_at
         FROM queue_entries q JOIN attendees a ON a.id=q.attendee_id
        WHERE q.exhibitor_id=$1 AND q.status IN ${ACTIVE}`, [exhibitorId]),
    pool.query(
      `SELECT q.id, a.ticket_no, a.name, q.created_at,
              (SELECT e.name FROM queue_entries o JOIN exhibitors e ON e.id=o.exhibitor_id
                WHERE o.attendee_id=q.attendee_id AND o.status IN ${ACTIVE} LIMIT 1) AS busy_at
         FROM queue_entries q JOIN attendees a ON a.id=q.attendee_id
        WHERE q.exhibitor_id=$1 AND q.status='waiting' ORDER BY q.position LIMIT 50`, [exhibitorId]),
    pool.query(
      `SELECT q.id, a.ticket_no, a.name, q.missed_at, q.call_count
         FROM queue_entries q JOIN attendees a ON a.id=q.attendee_id
        WHERE q.exhibitor_id=$1 AND q.status='missed' ORDER BY q.missed_at DESC LIMIT 50`, [exhibitorId]),
  ]);
  const c = cur.rows[0];
  const mask = (p) => p.replace(/^(\+\d{2})\d+(\d{3})$/, '$1•••$2');
  return {
    current: c ? { ticket: fmt(c.ticket_no), name: c.name, phone: mask(c.phone), status: c.status, callCount: c.call_count, calledAt: c.called_at, startedAt: c.started_at } : null,
    waiting: waiting.rows.map((w) => ({ id: w.id, ticket: fmt(w.ticket_no), name: w.name, busyAt: w.busy_at, since: w.created_at })),
    missed: missed.rows.map((m) => ({ id: m.id, ticket: fmt(m.ticket_no), name: m.name, at: m.missed_at, callCount: m.call_count })),
  };
}

async function ticketState(token) {
  const a = await pool.query('SELECT id, ticket_no, name FROM attendees WHERE token=$1', [token]);
  if (!a.rows[0]) return null;
  const q = await pool.query(
    `SELECT e.id, e.name, e.booth, q.status,
            CASE WHEN q.status='waiting' THEN
              (SELECT count(*)::int FROM queue_entries w WHERE w.exhibitor_id=q.exhibitor_id AND w.status='waiting' AND w.position < q.position)
            END AS ahead
       FROM queue_entries q JOIN exhibitors e ON e.id=q.exhibitor_id
      WHERE q.attendee_id=$1 ORDER BY e.name`, [a.rows[0].id]);
  return { ticket: fmt(a.rows[0].ticket_no), name: a.rows[0].name, queues: q.rows };
}

module.exports = {
  UserError, fmt, register, callNext, recall, startSession, endSession, markMissed, requeue, putBack,
  leaveQueue, exhibitorSnapshot, consoleState, ticketState, notifyExhibitor,
};
