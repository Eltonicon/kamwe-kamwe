'use strict';
// Kamwe Kamwe Hotel & Spa: one small server that serves both apps (guest and admin)
// and the data API. Data is kept in a Turso database so it survives restarts.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { createClient } = require('@libsql/client');

const PORT = process.env.PORT || 3000;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;
const TOKEN_SECRET = process.env.TOKEN_SECRET || crypto.randomBytes(32).toString('hex');
const ALLOWED_ORIGIN = process.env.ALLOWED_ORIGIN || '';   // only needed if the app is hosted on a different address
const DB_URL = process.env.TURSO_DATABASE_URL || '';
const PUBLIC_DIR = path.join(__dirname, 'public');

const MAX_BODY = 300 * 1024;               // largest single document
const MAX_TOTAL_BYTES = 60 * 1024 * 1024;  // everything stored together
const MAX_DOCS = 20000;
const GUEST_LIMIT = 40 * 1024 * 1024;      // keeps the rest of the space for the hotel
const TOKEN_HOURS = 12;

if (!ADMIN_PASSWORD || ADMIN_PASSWORD.length < 8) {
  console.error('Set ADMIN_PASSWORD (at least 8 characters) before starting.');
  process.exit(1);
}
if (process.env.RENDER && !DB_URL) {
  console.error('TURSO_DATABASE_URL is not set. Without it, your data would be lost on every restart.');
  process.exit(1);
}
if (!process.env.TOKEN_SECRET) console.warn('TOKEN_SECRET is not set: administrators must sign in again after every restart.');

const db = createClient({ url: DB_URL || 'file:data.db', authToken: process.env.TURSO_AUTH_TOKEN || undefined });

// ---------- storage: everything is read from memory, every change is saved to the database ----------
const docs = new Map();
const sizes = new Map();
let totalBytes = 0;

function remember(p, body, len) { totalBytes += len - (sizes.get(p) || 0); sizes.set(p, len); docs.set(p, body); }
function forget(p) { totalBytes -= sizes.get(p) || 0; sizes.delete(p); docs.delete(p); }

async function loadAll() {
  await db.execute('CREATE TABLE IF NOT EXISTS docs (path TEXT PRIMARY KEY, data TEXT NOT NULL)');
  const r = await db.execute('SELECT path, data FROM docs');
  for (const row of r.rows) {
    const text = String(row.data);
    try { remember(String(row.path), JSON.parse(text), text.length); } catch (e) { /* skip a damaged row */ }
  }
  console.log('Loaded ' + docs.size + ' saved items.');
}
async function putDoc(p, body) {
  const text = JSON.stringify(body);
  if (!docs.has(p) && docs.size >= MAX_DOCS) throw new Error('full');
  if (totalBytes - (sizes.get(p) || 0) + text.length > MAX_TOTAL_BYTES) throw new Error('full');
  await db.execute({
    sql: 'INSERT INTO docs (path, data) VALUES (?, ?) ON CONFLICT(path) DO UPDATE SET data = excluded.data',
    args: [p, text]
  });
  remember(p, body, text.length);
}
async function deleteDoc(p) {
  await db.execute({ sql: 'DELETE FROM docs WHERE path = ?', args: [p] });
  forget(p);
}

// ---------- helpers ----------
const SEG = '[A-Za-z0-9_\\-.~:@+]+';
const PATH_RE = new RegExp('^' + SEG + '(/' + SEG + '){0,14}$');
const GUEST_RE = /^[A-Za-z0-9]{8,64}$/;

function sign(text) { return crypto.createHmac('sha256', TOKEN_SECRET).update(text).digest('hex'); }
function makeToken() { const exp = Date.now() + TOKEN_HOURS * 3600 * 1000; return exp + '.' + sign('admin|' + exp); }
function safeEqual(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}
function whoIs(req) {
  const out = { admin: false, guest: null };
  const g = req.headers['x-guest-id'];
  if (typeof g === 'string' && GUEST_RE.test(g)) out.guest = g;
  const m = /^Bearer (\d+)\.([a-f0-9]{64})$/.exec(req.headers.authorization || '');
  if (m && Number(m[1]) > Date.now() && safeEqual(m[2], sign('admin|' + m[1]))) out.admin = true;
  return out;
}
function clientIp(req) {
  // Behind Render every visitor reaches us through a proxy, so read the visitor's address from the header it adds.
  const forwarded = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return forwarded || req.socket.remoteAddress || 'x';
}

// ---------- who may read and write what ----------
function allowed(op, segs, who) {
  const root = segs[0];
  if (root === 'settings') return op === 'read' ? true : who.admin;
  if (root === 'requests' || root === 'locations') {
    if (who.admin) return true;
    return segs.length === 2 && !!who.guest && segs[1] === who.guest;
  }
  if (root === 'data' && segs[1] === 'users') return !!who.guest && segs[2] === who.guest;
  return false;
}

// ---------- orders: one change at a time, so nothing is overwritten ----------
let queue = Promise.resolve();
function changeItems(guest, b, admin) {
  const job = queue.then(async () => {
    const p = 'requests/' + guest;
    let items = ((docs.get(p) || {}).items || []).slice();
    if (b && Array.isArray(b.add)) {
      if (!b.add.length || b.add.length > 30 || items.length + b.add.length > 200 || !b.add.every(x => x && typeof x.t === 'string' && x.t.length <= 400)) return 400;
      for (const x of b.add) items.push({ t: x.t, who: String(x.who || '').slice(0, 100), at: new Date().toISOString(), status: 'New', done: false });
    } else {
      if (!admin) return 403;
      const x = b && items[b.i];
      if (!x || x.at !== b.at || x.t !== b.t) return 409;
      if (b.remove) items.splice(b.i, 1);
      else if (['New', 'In progress', 'Done', 'Cancelled'].includes(b.status)) items[b.i] = { ...x, status: b.status };
      else return 400;
    }
    await putDoc(p, { items });
    return 200;
  });
  queue = job.catch(() => {});
  return job;
}

// ---------- simple rate limits ----------
const hits = new Map();
function recent(key, windowMs) {
  const now = Date.now();
  const list = (hits.get(key) || []).filter(t => now - t < windowMs);
  hits.set(key, list);
  return list;
}
function record(key) { (hits.get(key) || (hits.set(key, []), hits.get(key))).push(Date.now()); }
setInterval(() => { for (const k of hits.keys()) if (!recent(k, 120000).length) hits.delete(k); }, 10 * 60 * 1000).unref();

// ---------- responses ----------
function send(res, status, body) {
  const headers = {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff'
  };
  if (ALLOWED_ORIGIN) {
    headers['Access-Control-Allow-Origin'] = ALLOWED_ORIGIN;
    headers['Access-Control-Allow-Headers'] = 'Content-Type, Authorization, X-Guest-Id';
    headers['Access-Control-Allow-Methods'] = 'GET, PUT, DELETE, POST, OPTIONS';
    headers['Vary'] = 'Origin';
  }
  res.writeHead(status, headers);
  res.end(status === 204 ? undefined : JSON.stringify(body));
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0, tooBig = false; const chunks = [];
    req.on('data', c => { size += c.length; if (size > MAX_BODY) { if (!tooBig) { tooBig = true; chunks.length = 0; reject(new Error('too big')); } } else if (!tooBig) chunks.push(c); });
    req.on('end', () => { if (tooBig) return; try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null')); } catch (e) { reject(new Error('bad json')); } });
    req.on('error', reject);
  });
}

// ---------- serving the two apps ----------
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.png': 'image/png',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.svg': 'image/svg+xml', '.ico': 'image/x-icon'
};
function serveFile(req, res, pathname) {
  let rel;
  try { rel = decodeURIComponent(pathname); } catch (e) { res.writeHead(400); return res.end('Bad request'); }
  if (rel.endsWith('/')) rel += 'index.html';
  const full = path.join(PUBLIC_DIR, path.normalize(rel));
  if (!full.startsWith(PUBLIC_DIR + path.sep) || path.basename(full).startsWith('.')) { res.writeHead(404); return res.end('Not found'); }
  fs.readFile(full, (err, data) => {
    if (err) { res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('Not found'); }
    const ext = path.extname(full).toLowerCase();
    res.writeHead(200, {
      'Content-Type': TYPES[ext] || 'application/octet-stream',
      'Cache-Control': pathname.startsWith('/icons/') ? 'public, max-age=86400' : 'no-cache',
      'X-Content-Type-Options': 'nosniff'
    });
    res.end(req.method === 'HEAD' ? undefined : data);
  });
}

// ---------- server ----------
const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x');
    if (req.method === 'OPTIONS') return send(res, 204, {});

    if (!url.pathname.startsWith('/api/')) {
      if (url.pathname === '/healthz') { res.writeHead(200, { 'Content-Type': 'text/plain' }); return res.end('ok'); }
      if (req.method === 'GET' || req.method === 'HEAD') return serveFile(req, res, url.pathname);
      return send(res, 404, { error: 'Not found' });
    }

    const who = whoIs(req);
    const ip = clientIp(req);

    if (url.pathname === '/api/login' && req.method === 'POST') {
      if (recent('login:' + ip, 60000).length >= 5) return send(res, 429, { error: 'Too many attempts. Wait a minute.' });
      if (recent('login:all', 60000).length >= 50) return send(res, 429, { error: 'Too many attempts. Wait a minute.' });
      record('login:' + ip); record('login:all');   // counted before anything else, so parallel tries cannot slip through
      const body = await readBody(req);
      if (!body || typeof body.password !== 'string' || !safeEqual(body.password, ADMIN_PASSWORD)) {
        return send(res, 401, { error: 'Wrong password' });
      }
      return send(res, 200, { token: makeToken() });
    }

    if (url.pathname === '/api/me' && req.method === 'GET') return send(res, 200, { isOwner: who.admin });

    if (url.pathname === '/api/items' && req.method === 'POST') {
      const guest = url.searchParams.get('guest') || '';
      if (!GUEST_RE.test(guest) || !(who.admin || who.guest === guest)) return send(res, 403, { error: 'Not allowed' });
      if (!who.admin) {
        if (recent('write:' + ip, 60000).length >= 120 || totalBytes > GUEST_LIMIT) return send(res, 429, { error: 'Too many changes.' });
        record('write:' + ip);
      }
      const status = await changeItems(guest, await readBody(req), who.admin);
      return send(res, status, { ok: status === 200 });
    }

    if (url.pathname === '/api/doc' || url.pathname === '/api/col') {
      const p = url.searchParams.get('path') || '';
      if (!PATH_RE.test(p)) return send(res, 400, { error: 'Bad path' });
      const segs = p.split('/');
      const isDoc = url.pathname === '/api/doc';
      if (isDoc !== (segs.length % 2 === 0)) return send(res, 400, { error: 'Path does not match' });

      if (req.method === 'GET') {
        if (!allowed('read', segs, who)) return send(res, 403, { error: 'Not allowed' });
        if (isDoc) return docs.has(p) ? send(res, 200, docs.get(p)) : send(res, 404, { error: 'Not found' });
        const prefix = p + '/', rows = [];
        for (const [k, v] of docs) {
          if (k.startsWith(prefix) && !k.slice(prefix.length).includes('/')) rows.push({ id: k.slice(prefix.length), data: v });
        }
        // Unchanged lists (dishes with photos are large) are not sent again: the phone reuses its copy.
        const text = JSON.stringify(rows), tag = '"' + crypto.createHash('sha1').update(text).digest('base64') + '"';
        const headers = { 'Content-Type': 'application/json', 'Cache-Control': 'private, no-cache', 'ETag': tag, 'Vary': 'Origin, Authorization, X-Guest-Id', 'X-Content-Type-Options': 'nosniff' };
        if (ALLOWED_ORIGIN) headers['Access-Control-Allow-Origin'] = ALLOWED_ORIGIN;
        if (String(req.headers['if-none-match'] || '').replace(/^W\//, '') === tag) { res.writeHead(304, headers); return res.end(); }
        res.writeHead(200, headers);
        return res.end(text);
      }
      if (isDoc && (req.method === 'PUT' || req.method === 'DELETE')) {
        if (!allowed('write', segs, who)) return send(res, 403, { error: 'Not allowed' });
        if (!who.admin) {
          if (recent('write:' + ip, 60000).length >= 120) return send(res, 429, { error: 'Too many changes. Wait a minute.' });
          record('write:' + ip);
          // Guests may only save their own location and profile; orders go through /api/items.
          if (segs[0] === 'requests' || (segs[0] === 'data' && p !== 'data/users/' + who.guest + '/profile')) return send(res, 403, { error: 'Not allowed' });
        }
        if (req.method === 'DELETE') { await deleteDoc(p); return send(res, 200, { deleted: true }); }
        const body = await readBody(req);
        if (body === null || typeof body !== 'object' || Array.isArray(body)) return send(res, 400, { error: 'Send a JSON object' });
        if (!who.admin && (JSON.stringify(body).length > 2000 || totalBytes > GUEST_LIMIT)) return send(res, 413, { error: 'Too big' });
        await putDoc(p, body);
        return send(res, 200, body);
      }
    }
    send(res, 404, { error: 'Not found' });
  } catch (e) {
    if (e.message === 'too big') return send(res, 413, { error: 'Too big' });
    if (e.message === 'bad json') return send(res, 400, { error: 'Bad JSON' });
    if (e.message === 'full') return send(res, 507, { error: 'Storage is full' });
    console.error(e);
    send(res, 500, { error: 'Server error' });
  }
});

loadAll()
  .then(() => server.listen(PORT, () => console.log('Kamwe Kamwe is running on port ' + PORT)))
  .catch(err => { console.error('Could not start the database:', err); process.exit(1); });
