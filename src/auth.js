const crypto = require('crypto');

let SECRET = process.env.SESSION_SECRET;
if (!SECRET) {
  SECRET = crypto.randomBytes(32).toString('hex');
  console.warn('[auth] SESSION_SECRET not set: using a random one. Logins reset on restart and break across replicas.');
}
const COOKIE = 'jfq_sess';
const MAX_AGE_S = 60 * 60 * 18; // one fair day

function sign(payload) {
  const body = Buffer.from(JSON.stringify({ ...payload, exp: Date.now() + MAX_AGE_S * 1000 })).toString('base64url');
  const mac = crypto.createHmac('sha256', SECRET).update(body).digest('base64url');
  return `${body}.${mac}`;
}

function verify(token) {
  if (!token || typeof token !== 'string') return null;
  const [body, mac] = token.split('.');
  if (!body || !mac) return null;
  const expect = crypto.createHmac('sha256', SECRET).update(body).digest('base64url');
  const a = Buffer.from(mac), b = Buffer.from(expect);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const p = JSON.parse(Buffer.from(body, 'base64url').toString());
    if (p.exp < Date.now()) return null;
    return p;
  } catch { return null; }
}

function parseCookies(header) {
  const out = {};
  (header || '').split(';').forEach((part) => {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  });
  return out;
}

function getSession(req) {
  return verify(parseCookies(req.headers.cookie)[COOKIE]);
}

function setSession(res, payload) {
  const secure = process.env.NODE_ENV === 'production' ? '; Secure' : '';
  res.setHeader('Set-Cookie', `${COOKIE}=${sign(payload)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${MAX_AGE_S}${secure}`);
}

function clearSession(res) {
  res.setHeader('Set-Cookie', `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
}

function hashPin(pin) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(pin), salt, 32).toString('hex');
  return `${salt}:${hash}`;
}

function checkPin(pin, stored) {
  const [salt, hash] = String(stored || '').split(':');
  if (!salt || !hash) return false;
  const got = crypto.scryptSync(String(pin), salt, 32);
  const want = Buffer.from(hash, 'hex');
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}

function safeEqual(a, b) {
  const x = crypto.createHash('sha256').update(String(a)).digest();
  const y = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(x, y);
}

// Tiny in-memory brute-force limiter: 10 failures per key per 10 minutes.
const failures = new Map();
function tooManyFailures(key) {
  const f = failures.get(key);
  if (!f) return false;
  if (Date.now() - f.first > 10 * 60 * 1000) { failures.delete(key); return false; }
  return f.count >= 10;
}
function noteFailure(key) {
  const f = failures.get(key);
  if (!f || Date.now() - f.first > 10 * 60 * 1000) failures.set(key, { first: Date.now(), count: 1 });
  else f.count++;
}

// Middleware factories
function requireRole(...roles) {
  return (req, res, next) => {
    const s = getSession(req);
    if (s && (s.role === 'admin' || roles.includes(s.role))) { req.session = s; return next(); }
    res.status(401).json({ error: 'Not signed in' });
  };
}

module.exports = {
  getSession, setSession, clearSession, hashPin, checkPin, safeEqual,
  tooManyFailures, noteFailure, requireRole,
};
