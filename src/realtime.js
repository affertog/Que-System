// WebSocket fan-out. Every app instance LISTENs on Postgres, so this works with several
// Railway replicas: a change made on one instance reaches screens connected to any other.
const { WebSocketServer } = require('ws');
const { Client } = require('pg');
const { pool, connectionString } = require('./db');
const queue = require('./queue');
const sms = require('./sms');

const snapshots = new Map();     // exhibitorId -> public snapshot
const subs = new Map();          // channel -> Set<ws>
const pendingRebuild = new Set();
let rebuildTimer = null;
let summaryTimer = null;
let summaryCache = null;
let wss;

function summary() {
  return [...snapshots.values()]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((s) => ({
      id: s.id, name: s.name, booth: s.booth, slug: s.slug, paused: s.paused,
      description: s.description, jobs: s.jobs,
      waiting: s.waiting.length, avgMins: s.avgMins, served: s.served,
      current: s.current ? { ticket: s.current.ticket, status: s.current.status } : null,
      // Next numbers to be called: people already at another booth are skipped for now.
      next: s.waiting.filter((w) => !w.busy).slice(0, 3).map((w) => w.t),
    }));
}

function send(ws, msg) {
  if (ws.readyState === 1 && ws.bufferedAmount < 1e6) ws.send(msg);
}
function publish(channel, payload) {
  const set = subs.get(channel);
  if (!set || set.size === 0) return;
  const msg = JSON.stringify(payload);
  for (const ws of set) send(ws, msg);
}

async function rebuild(ids) {
  await Promise.all(ids.map(async (id) => {
    try {
      const snap = await queue.exhibitorSnapshot(id);
      if (snap) snapshots.set(id, snap); else snapshots.delete(id);
      publish(`exh:${id}`, { type: 'exh', id, data: snap });
    } catch (e) { console.error('[rt] rebuild', id, e.message); }
  }));
  clearTimeout(summaryTimer);
  summaryTimer = setTimeout(() => {
    summaryCache = summary();
    publish('summary', { type: 'summary', data: summaryCache });
  }, 150);
}

function scheduleRebuild(id) {
  pendingRebuild.add(id);
  if (rebuildTimer) return;
  // Coalesce bursts (e.g. a registration touching 5 queues) into one rebuild per exhibitor.
  rebuildTimer = setTimeout(() => {
    rebuildTimer = null;
    const ids = [...pendingRebuild];
    pendingRebuild.clear();
    rebuild(ids);
  }, 80);
}

async function rebuildAll() {
  const { rows } = await pool.query('SELECT id FROM exhibitors');
  const ids = rows.map((r) => r.id);
  for (const id of snapshots.keys()) if (!ids.includes(id)) snapshots.delete(id);
  await rebuild(ids);
}

let listener;
async function listen() {
  listener = new Client({ connectionString });
  listener.on('notification', (n) => {
    if (n.channel === 'qchg') scheduleRebuild(parseInt(n.payload, 10));
    else if (n.channel === 'qreset') rebuildAll();
    else if (n.channel === 'sms_new') sms.poke();
  });
  listener.on('error', (e) => {
    console.error('[rt] listener error, reconnecting', e.message);
    setTimeout(reconnect, 2000);
  });
  await listener.connect();
  await listener.query('LISTEN qchg');
  await listener.query('LISTEN qreset');
  await listener.query('LISTEN sms_new');
}
async function reconnect() {
  try { await listener.end(); } catch {}
  try { await listen(); await rebuildAll(); } catch (e) {
    console.error('[rt] reconnect failed', e.message);
    setTimeout(reconnect, 5000);
  }
}

function subscribe(ws, channel) {
  if (!/^(summary|exh:\d+)$/.test(channel)) return;
  if (!subs.has(channel)) subs.set(channel, new Set());
  subs.get(channel).add(ws);
  ws.channels.add(channel);
  if (channel === 'summary') send(ws, JSON.stringify({ type: 'summary', data: summaryCache || summary() }));
  else {
    const id = parseInt(channel.slice(4), 10);
    send(ws, JSON.stringify({ type: 'exh', id, data: snapshots.get(id) || null }));
  }
}

function attach(server) {
  wss = new WebSocketServer({ server, path: '/ws', maxPayload: 4096 });
  wss.on('connection', (ws) => {
    ws.channels = new Set();
    ws.isAlive = true;
    ws.on('pong', () => { ws.isAlive = true; });
    ws.on('message', (raw) => {
      let m; try { m = JSON.parse(raw); } catch { return; }
      if (Array.isArray(m.sub)) m.sub.slice(0, 60).forEach((ch) => subscribe(ws, String(ch)));
    });
    ws.on('close', () => { for (const ch of ws.channels) subs.get(ch)?.delete(ws); });
  });
  // Heartbeat drops dead connections (TVs that lost Wi-Fi, phones that slept).
  setInterval(() => {
    for (const ws of wss.clients) {
      if (!ws.isAlive) { ws.terminate(); continue; }
      ws.isAlive = false;
      ws.ping();
    }
  }, 30000).unref();
}

async function start(server) {
  await listen();
  await rebuildAll();
  attach(server);
  // Safety net: full refresh every 60s in case a notification was ever missed.
  setInterval(() => rebuildAll().catch(() => {}), 60000).unref();
}

const getSnapshot = (id) => snapshots.get(id) || null;
const getSummary = () => summaryCache || summary();
const connectionCount = () => (wss ? wss.clients.size : 0);

module.exports = { start, getSnapshot, getSummary, rebuildAll, connectionCount };
