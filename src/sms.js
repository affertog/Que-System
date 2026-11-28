// Durable SMS outbox + background sender with retries.
// Messages are inserted inside the same DB transaction as the queue change, so an SMS is
// never lost if the app restarts, and is never sent for a change that rolled back.
const { pool } = require('./db');

const SID = process.env.TWILIO_ACCOUNT_SID;
const API_KEY = process.env.TWILIO_API_KEY_SID;         // optional (recommended): API key instead of auth token
const API_SECRET = process.env.TWILIO_API_KEY_SECRET;
const AUTH_TOKEN = process.env.TWILIO_AUTH_TOKEN;
const MSG_SERVICE = process.env.TWILIO_MESSAGING_SERVICE_SID;
const FROM = process.env.TWILIO_FROM;                     // phone number or alphanumeric sender ID
const DRY_RUN = process.env.SMS_DRY_RUN === 'true' || !SID || !(AUTH_TOKEN || (API_KEY && API_SECRET)) || !(MSG_SERVICE || FROM);
const MAX_PER_SECOND = parseFloat(process.env.SMS_MAX_PER_SECOND || '10');
const MAX_ATTEMPTS = parseInt(process.env.SMS_MAX_ATTEMPTS || '6', 10);
const BATCH = 10;

if (DRY_RUN) console.warn('[sms] DRY RUN: Twilio not configured (or SMS_DRY_RUN=true). Messages are logged, not sent.');

async function enqueue(client, toPhone, body, { kind = 'info', priority = 5 } = {}) {
  await client.query(
    'INSERT INTO sms_outbox (to_phone, body, kind, priority) VALUES ($1,$2,$3,$4)',
    [toPhone, body, kind, priority],
  );
  await client.query("SELECT pg_notify('sms_new', '')");
}

async function sendViaTwilio(to, body) {
  if (DRY_RUN) {
    console.log(`[sms:dry-run] to=${to} :: ${body}`);
    return { ok: true, id: 'dry-run' };
  }
  const user = API_KEY || SID;
  const pass = API_KEY ? API_SECRET : AUTH_TOKEN;
  const form = new URLSearchParams({ To: to, Body: body });
  if (MSG_SERVICE) form.set('MessagingServiceSid', MSG_SERVICE); else form.set('From', FROM);
  let res;
  try {
    res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${SID}/Messages.json`, {
      method: 'POST',
      headers: {
        Authorization: 'Basic ' + Buffer.from(`${user}:${pass}`).toString('base64'),
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: form,
      signal: AbortSignal.timeout(15000),
    });
  } catch (e) {
    return { ok: false, retry: true, error: `network: ${e.message}` };
  }
  const data = await res.json().catch(() => ({}));
  if (res.ok) return { ok: true, id: data.sid };
  const error = `${res.status} ${data.code || ''} ${data.message || ''}`.trim();
  // 429 and 5xx are transient. 4xx (bad number, unverified trial number, etc.) are permanent.
  return { ok: false, retry: res.status === 429 || res.status >= 500, error };
}

let running = false;
let wake = null;
let stopRequested = false;

async function claimBatch(limit) {
  const { rows } = await pool.query(
    `UPDATE sms_outbox SET status='sending', attempts = attempts + 1, next_attempt_at = now()
       WHERE id IN (
         SELECT id FROM sms_outbox
          WHERE status='pending' AND next_attempt_at <= now()
          ORDER BY priority, next_attempt_at, id
          LIMIT $1 FOR UPDATE SKIP LOCKED)
     RETURNING id, to_phone, body, attempts`,
    [limit],
  );
  return rows;
}

async function processOne(m) {
  const r = await sendViaTwilio(m.to_phone, m.body);
  if (r.ok) {
    await pool.query("UPDATE sms_outbox SET status='sent', sent_at=now(), provider_id=$2, last_error=NULL WHERE id=$1", [m.id, r.id]);
  } else if (r.retry && m.attempts < MAX_ATTEMPTS) {
    const delayS = Math.min(300, 5 * 2 ** (m.attempts - 1)) + Math.random() * 3;
    await pool.query(
      "UPDATE sms_outbox SET status='pending', last_error=$2, next_attempt_at = now() + ($3 || ' seconds')::interval WHERE id=$1",
      [m.id, r.error, delayS.toFixed(1)],
    );
    console.warn(`[sms] retry #${m.attempts} in ${delayS.toFixed(0)}s for ${m.id}: ${r.error}`);
  } else {
    await pool.query("UPDATE sms_outbox SET status='failed', last_error=$2 WHERE id=$1", [m.id, r.error]);
    console.error(`[sms] FAILED ${m.id} to ${m.to_phone}: ${r.error}`);
  }
}

async function recoverStuck() {
  // Anything stuck in 'sending' (instance crashed mid-send) goes back to pending.
  await pool.query("UPDATE sms_outbox SET status='pending' WHERE status='sending' AND next_attempt_at < now() - interval '2 minutes'");
}

async function loop() {
  const minGapMs = 1000 / MAX_PER_SECOND;
  let lastRecover = 0;
  while (!stopRequested) {
    if (Date.now() - lastRecover > 60000) {
      lastRecover = Date.now();
      await recoverStuck().catch((e) => console.error('[sms] recover error', e.message));
    }
    let batch = [];
    try {
      batch = await claimBatch(BATCH);
    } catch (e) {
      console.error('[sms] claim error', e.message);
    }
    if (batch.length === 0) {
      await new Promise((r) => { wake = r; setTimeout(r, 2000); });
      wake = null;
      continue;
    }
    // Fire sends spaced to respect MAX_PER_SECOND, without waiting on each HTTP round-trip.
    const jobs = [];
    for (const m of batch) {
      jobs.push(processOne(m).catch((e) => console.error('[sms] process error', e.message)));
      await new Promise((r) => setTimeout(r, minGapMs));
    }
    await Promise.all(jobs);
  }
}

async function start() {
  if (running) return;
  running = true;
  loop();
}

function poke() { if (wake) wake(); }
function stop() { stopRequested = true; poke(); }

async function stats() {
  const { rows } = await pool.query("SELECT status, count(*)::int AS n FROM sms_outbox GROUP BY status");
  const out = { pending: 0, sending: 0, sent: 0, failed: 0, dryRun: DRY_RUN };
  rows.forEach((r) => { out[r.status] = r.n; });
  const f = await pool.query("SELECT id, to_phone, last_error, created_at FROM sms_outbox WHERE status='failed' ORDER BY id DESC LIMIT 20");
  out.recentFailures = f.rows;
  return out;
}

async function retryFailed() {
  const r = await pool.query("UPDATE sms_outbox SET status='pending', attempts=0, next_attempt_at=now() WHERE status='failed'");
  poke();
  return r.rowCount;
}

module.exports = { enqueue, start, stop, poke, stats, retryFailed, DRY_RUN };
