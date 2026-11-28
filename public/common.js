// Shared helpers for all pages.
async function api(path, opts = {}) {
  const res = await fetch(path, {
    method: opts.method || (opts.body ? 'POST' : 'GET'),
    headers: opts.body ? { 'Content-Type': 'application/json' } : {},
    body: opts.body ? JSON.stringify(opts.body) : undefined,
    credentials: 'same-origin',
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) { const e = new Error(data.error || `Error ${res.status}`); e.status = res.status; throw e; }
  return data;
}

function toast(msg, kind) {
  const t = document.createElement('div');
  t.className = 'toast' + (kind ? ' ' + kind : '');
  t.textContent = msg;
  document.body.appendChild(t);
  setTimeout(() => t.remove(), kind === 'bad' ? 5000 : 2500);
}

function esc(s) { return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }

// Live connection with auto-reconnect and resubscribe. onMsg(msg) for each server push.
function live(channels, onMsg) {
  let ws, tries = 0;
  const badge = document.createElement('div');
  badge.className = 'conn'; badge.textContent = 'Reconnecting…';
  if (document.body) document.body.appendChild(badge);
  else document.addEventListener('DOMContentLoaded', () => document.body.appendChild(badge));
  const state = { channels: [...channels] };
  function connect() {
    ws = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws');
    ws.onopen = () => { tries = 0; badge.classList.remove('show'); ws.send(JSON.stringify({ sub: state.channels })); };
    ws.onmessage = (e) => { try { onMsg(JSON.parse(e.data)); } catch (err) { console.error(err); } };
    ws.onclose = () => {
      badge.classList.add('show');
      const delay = Math.min(10000, 500 * 2 ** tries++) + Math.random() * 500;
      setTimeout(connect, delay);
    };
  }
  connect();
  return {
    add(ch) { if (!state.channels.includes(ch)) { state.channels.push(ch); if (ws.readyState === 1) ws.send(JSON.stringify({ sub: [ch] })); } },
  };
}

function minsSince(ts) { return ts ? Math.max(0, Math.floor((Date.now() - new Date(ts).getTime()) / 60000)) : 0; }
function waitText(n, avg) {
  if (n === 0) return 'No wait';
  return avg ? `${n} ahead · ~${n * avg} min` : `${n} ahead`;
}

// Fill the header brand (event name + optional logo) on every page that has one.
(function brand() {
  api('/api/config').then((c) => {
    window.APP_CONFIG = c;
    document.querySelectorAll('[data-event]').forEach((el) => { el.textContent = c.eventName + (el.dataset.event ? ' · ' + el.dataset.event : ''); });
    if (c.logoUrl) document.querySelectorAll('.brand .mark').forEach((m) => { m.classList.add('logo'); m.innerHTML = `<img src="${esc(c.logoUrl)}" alt="">`; });
  }).catch(() => {});
})();
