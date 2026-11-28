// WhatsApp-first delivery with SMS fallback. Twilio is mocked via global fetch.
Object.assign(process.env, {
  TWILIO_ACCOUNT_SID: 'ACtest', TWILIO_AUTH_TOKEN: 'secret', TWILIO_FROM: '+6500000000',
  TWILIO_WHATSAPP_FROM: '+6511111111', TWILIO_WA_TEMPLATE_CONFIRM: 'HXconfirm', TWILIO_WA_TEMPLATE_CALLED: 'HXcalled',
  TWILIO_WA_TEMPLATE_RECALL: 'HXrecall', PUBLIC_URL: 'https://q.example.com', WHATSAPP_FALLBACK_SECONDS: '60',
});
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const db = require('../src/db');
const sms = require('../src/sms');

const sent = [];
let nextWa = { ok: true };
let n = 0;
global.fetch = async (url, opts) => {
  const p = Object.fromEntries(new URLSearchParams(opts.body));
  const isWa = p.To.startsWith('whatsapp:');
  sent.push({ ...p, channel: isWa ? 'whatsapp' : 'sms' });
  if (isWa && !nextWa.ok) return { ok: false, status: 400, json: async () => ({ code: nextWa.code, message: 'nope' }) };
  return { ok: true, status: 201, json: async () => ({ sid: 'SM' + (++n) }) };
};

async function fresh() {
  await db.pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await db.migrate();
  sent.length = 0; nextWa = { ok: true };
}
async function queueAndSend(phone, template = 'called') {
  const c = await db.pool.connect();
  try { await sms.enqueue(c, phone, 'plain text', { kind: 'called', priority: 1, wa: { template, vars: { 1: '0001', 2: 'Acme' } } }); } finally { c.release(); }
  const { rows } = await db.pool.query("UPDATE sms_outbox SET status='sending', attempts=1 WHERE status='pending' RETURNING *");
  for (const m of rows) await sms._test.processOne(m);
}
async function drainSms() {
  const { rows } = await db.pool.query("UPDATE sms_outbox SET status='sending', attempts=1 WHERE status='pending' RETURNING *");
  for (const m of rows) await sms._test.processOne(m);
}
test.after(() => db.pool.end());

test('WhatsApp first, SMS when the callback says the number is not on WhatsApp', async () => {
  await fresh();
  await queueAndSend('+6591111111');
  assert.equal(sent.length, 1); assert.equal(sent[0].channel, 'whatsapp');
  assert.equal(sent[0].ContentSid, 'HXcalled'); assert.equal(sent[0].StatusCallback, 'https://q.example.com/twilio/status');
  await sms.handleStatusCallback({ MessageSid: 'SM1', MessageStatus: 'undelivered', ErrorCode: '63024' });
  await sms.handleStatusCallback({ MessageSid: 'SM1', MessageStatus: 'failed', ErrorCode: '63024' }); // duplicate callback
  await drainSms();
  assert.equal(sent.length, 2, 'exactly one SMS fallback'); assert.equal(sent[1].channel, 'sms'); assert.equal(sent[1].Body, 'plain text');
  // Next message to that number skips WhatsApp entirely.
  await queueAndSend('+6591111111');
  assert.equal(sent[2].channel, 'sms');
});

test('delivered WhatsApp does not fall back', async () => {
  await fresh();
  await queueAndSend('+6592222222');
  await sms.handleStatusCallback({ MessageSid: 'SM' + n, MessageStatus: 'delivered' });
  await db.pool.query("UPDATE sms_outbox SET sent_at = now() - interval '5 minutes'");
  await sms.sweepUndelivered(); await drainSms();
  assert.equal(sent.length, 1);
});

test('WhatsApp rejected immediately goes straight to SMS', async () => {
  await fresh();
  nextWa = { ok: false, code: 63024 };
  await queueAndSend('+6593333333');
  assert.deepEqual(sent.map((s) => s.channel), ['whatsapp', 'sms']);
  const r = await db.pool.query('SELECT channel, status FROM sms_outbox');
  assert.deepEqual(r.rows, [{ channel: 'sms', status: 'sent' }]);
});

test('no delivery receipt within the time limit sends the SMS too', async () => {
  await fresh();
  await queueAndSend('+6594444444');
  await sms.sweepUndelivered(); await drainSms();
  assert.equal(sent.length, 1, 'not yet');
  await db.pool.query("UPDATE sms_outbox SET sent_at = now() - interval '2 minutes'");
  await sms.sweepUndelivered(); await drainSms();
  assert.deepEqual(sent.map((s) => s.channel), ['whatsapp', 'sms']);
});

test('status callback signature check', () => {
  const params = { MessageSid: 'SM1', MessageStatus: 'failed' };
  const data = 'https://q.example.com/twilio/status' + 'MessageSidSM1MessageStatusfailed';
  const sig = crypto.createHmac('sha1', 'secret').update(data).digest('base64');
  assert.equal(sms.validSignature(sig, params), true);
  assert.equal(sms.validSignature('bogus', params), false);
});
