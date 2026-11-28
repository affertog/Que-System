// Run: DATABASE_URL=postgres://postgres:postgres@localhost:5432/jobfair_test node --test test/
process.env.SMS_DRY_RUN = 'true';
const test = require('node:test');
const assert = require('node:assert');
const db = require('../src/db');
const queue = require('../src/queue');
const auth = require('../src/auth');

async function fresh(nEx) {
  await db.pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await db.migrate();
  const ids = [];
  for (let i = 1; i <= nEx; i++) {
    const r = await db.pool.query('INSERT INTO exhibitors (name, booth, slug, pin_hash) VALUES ($1,$2,$3,$4) RETURNING id',
      [`Exhibitor ${i}`, `B${i}`, `ex-${i}`, auth.hashPin('1234')]);
    ids.push(r.rows[0].id);
  }
  return ids;
}
const phone = (i) => '+659' + String(1000000 + i).slice(-7);

test.after(() => db.pool.end());

test('registration, SMS outbox, and merging a repeat phone', async () => {
  const [e1, e2, e3] = await fresh(3);
  const a = await queue.register({ name: 'Alice', phone: phone(1), exhibitorIds: [e1, e2] });
  const b = await queue.register({ name: 'Bob', phone: phone(2), exhibitorIds: [e1] });
  assert.equal(a.ticket, '0001'); assert.equal(b.ticket, '0002');
  assert.equal(b.queues[0].ahead, 1);
  const again = await queue.register({ name: 'Alice T', phone: phone(1), exhibitorIds: [e2, e3] });
  assert.equal(again.ticket, '0001'); assert.equal(again.existing, true); assert.equal(again.added, 1);
  assert.equal(again.queues.length, 3);
  const n = await db.pool.query("SELECT count(*)::int n FROM sms_outbox WHERE kind='confirm'");
  assert.equal(n.rows[0].n, 3);
  const t = await db.pool.query("SELECT last_value FROM ticket_seq");
  assert.equal(Number(t.rows[0].last_value), 2, 'repeat registration must not burn a ticket number');
});

test('person with one exhibitor is skipped (not removed) at another', async () => {
  const [e1, e2] = await fresh(2);
  await queue.register({ name: 'A', phone: phone(1), exhibitorIds: [e1, e2] });
  await queue.register({ name: 'B', phone: phone(2), exhibitorIds: [e2] });
  assert.equal((await queue.callNext(e1)).ticket, '0001');
  assert.equal((await queue.callNext(e2)).ticket, '0002', 'A is busy at e1 so e2 calls B');
  const snap = await queue.exhibitorSnapshot(e2);
  assert.deepEqual(snap.waiting, [{ t: '0001', busy: true }]);
  await queue.startSession(e2); await queue.endSession(e2);
  await assert.rejects(queue.callNext(e2), /with another exhibitor/);
  await queue.startSession(e1); await queue.endSession(e1);
  assert.equal((await queue.callNext(e2)).ticket, '0001', 'A keeps their place and is called once free');
  const called = await db.pool.query("SELECT count(*)::int n FROM sms_outbox WHERE kind='called'");
  assert.equal(called.rows[0].n, 3);
});

test('missed, recall, re-queue to front, put back, leave', async () => {
  const [e1] = await fresh(1);
  const a = await queue.register({ name: 'A', phone: phone(1), exhibitorIds: [e1] });
  await queue.register({ name: 'B', phone: phone(2), exhibitorIds: [e1] });
  await queue.register({ name: 'C', phone: phone(3), exhibitorIds: [e1] });
  await queue.callNext(e1);
  assert.equal((await queue.recall(e1)).callCount, 2);
  await assert.rejects(queue.callNext(e1), /still being called/);
  await queue.markMissed(e1);
  let s = await queue.exhibitorSnapshot(e1);
  assert.deepEqual(s.missed, ['0001']);
  const cs = await queue.consoleState(e1);
  await queue.requeue(e1, cs.missed[0].id);
  s = await queue.exhibitorSnapshot(e1);
  assert.deepEqual(s.waiting.map((w) => w.t), ['0001', '0002', '0003']);
  await queue.callNext(e1); await queue.putBack(e1);
  s = await queue.exhibitorSnapshot(e1);
  assert.deepEqual(s.waiting.map((w) => w.t), ['0001', '0002', '0003']);
  await queue.leaveQueue(a.token, e1);
  assert.equal((await queue.callNext(e1)).ticket, '0002');
});

test('load: 2000 attendees, 50 exhibitors calling concurrently, nobody double-called', async () => {
  const ex = await fresh(50);
  const N = 2000, PER = 3;
  let t0 = Date.now();
  // Register in parallel batches like several counters at once.
  const jobs = [];
  for (let i = 0; i < N; i++) {
    const pick = new Set(); while (pick.size < PER) pick.add(ex[Math.floor(Math.random() * ex.length)]);
    jobs.push(() => queue.register({ name: 'P' + i, phone: phone(i), exhibitorIds: [...pick] }));
  }
  for (let i = 0; i < jobs.length; i += 20) await Promise.all(jobs.slice(i, i + 20).map((j) => j()));
  const regMs = Date.now() - t0;

  // Watchdog: invariant must hold at every moment (DB constraint is the real guarantee; this double-checks).
  let violations = 0, stop = false;
  const watch = (async () => {
    while (!stop) {
      const r = await db.pool.query("SELECT attendee_id FROM queue_entries WHERE status IN ('called','serving') GROUP BY attendee_id HAVING count(*) > 1");
      violations += r.rowCount;
      await new Promise((r2) => setTimeout(r2, 20));
    }
  })();

  t0 = Date.now();
  let calls = 0, unexpected = [];
  await Promise.all(ex.map(async (id) => {
    let idle = 0;
    while (idle < 40) {
      try {
        await queue.callNext(id); calls++; idle = 0;
        await queue.startSession(id);
        await queue.endSession(id);
      } catch (e) {
        if (e.status !== 409) unexpected.push(e.message);
        idle++; await new Promise((r) => setTimeout(r, 15));
      }
    }
  }));
  stop = true; await watch;
  const runMs = Date.now() - t0;
  const left = await db.pool.query("SELECT status, count(*)::int n FROM queue_entries GROUP BY status");
  console.log(`  registered ${N} in ${regMs}ms; ${calls} calls in ${runMs}ms; statuses:`, left.rows);
  assert.deepEqual(unexpected, []);
  assert.equal(violations, 0);
  assert.equal(calls, N * PER);
  assert.deepEqual(left.rows, [{ status: 'done', n: N * PER }]);
});
