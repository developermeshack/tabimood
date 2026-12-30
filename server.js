// TabiMood server: serves the app, passes on locked messages, and looks up new titles. No dependencies.
import http from 'node:http';
import { readFile, writeFile, rename, mkdir } from 'node:fs/promises';
import { createHash, timingSafeEqual } from 'node:crypto';
import path from 'node:path';

const PORT = process.env.PORT || 3000;
const DATA = process.env.DATA_DIR || './data';
const PUB = path.join(import.meta.dirname, 'docs');
const { TMDB_KEY, YOUTUBE_KEY, REGION = 'KE' } = process.env;
const DAY = 864e5, KEEP = 30 * DAY, MAX_BOX = 500;

// users: id -> hash of their private token. boxes: id -> locked messages waiting for them.
let db = { users: {}, boxes: {} };
await mkdir(DATA, { recursive: true });
const FILE = path.join(DATA, 'relay.json');
try { db = JSON.parse(await readFile(FILE, 'utf8')); } catch (e) { if (e.code !== 'ENOENT') throw e; }
// ponytail: one JSON file is fine for hundreds of people; move to Postgres or Redis before thousands.
let chain = Promise.resolve();
const save = () => (chain = chain.catch(() => {}).then(async () => { await writeFile(FILE + '.tmp', JSON.stringify(db)); await rename(FILE + '.tmp', FILE); }));

const sha = s => createHash('sha256').update(s).digest('hex');
const own = (o, k) => (Object.hasOwn(o, k) ? o[k] : undefined);
const addr = pub => sha('addr|' + pub).slice(0, 40);
const isPub = p => typeof p === 'string' && /^[\w-]{87}$/.test(p);
const isTok = t => typeof t === 'string' && /^[\w-]{43}$/.test(t);
const fail = (code, msg) => Object.assign(new Error(msg), { code });
const auth = (id, token) => {
  const h = own(db.users, id);
  if (!h || !isTok(token) || !timingSafeEqual(Buffer.from(h), Buffer.from(sha(token)))) throw fail(401, 'not you');
};

const hits = new Map();
setInterval(() => hits.clear(), 60000).unref();
const limit = (k, n) => { const c = (hits.get(k) || 0) + 1; hits.set(k, c); if (c > n) throw fail(429, 'slow down'); };

const cache = new Map();
async function titles(src) {
  const c = cache.get(src);
  if (c && Date.now() - c.at < DAY / 4) return c.items;
  const day = d => new Date(d).toISOString().slice(0, 10), y = Date.now() - 365 * DAY;
  let items = [];
  const j = async u => { const r = await fetch(u, { signal: AbortSignal.timeout(8000) }); if (!r.ok) throw fail(502, 'title service ' + r.status); return r.json(); };
  if (src === 'netflix' && TMDB_KEY) {
    const q = new URLSearchParams({ api_key: TMDB_KEY, with_genres: '10749', with_watch_providers: '8', watch_region: REGION, sort_by: 'primary_release_date.desc', 'primary_release_date.gte': day(y), 'primary_release_date.lte': day(Date.now()), include_adult: 'false' });
    const r = await j('https://api.themoviedb.org/3/discover/movie?' + q);
    items = r.results.slice(0, 12).map(m => ({ title: m.title, note: m.release_date, url: 'https://www.netflix.com/search?q=' + encodeURIComponent(m.title) }));
  }
  if (src === 'youtube' && YOUTUBE_KEY) {
    const q = new URLSearchParams({ key: YOUTUBE_KEY, part: 'snippet', type: 'video', videoDuration: 'long', maxResults: '12', regionCode: REGION, safeSearch: 'moderate', publishedAfter: new Date(y).toISOString(), q: 'official romantic full movie' });
    const r = await j('https://www.googleapis.com/youtube/v3/search?' + q);
    const plain = s => s.replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, '&');
    items = r.items.map(v => ({ title: plain(v.snippet.title), note: 'Channel: ' + plain(v.snippet.channelTitle), url: 'https://www.youtube.com/watch?v=' + v.id.videoId }));
  }
  cache.set(src, { at: Date.now(), items });
  return items;
}

const routes = {
  'GET /api/ping': () => ({ tabimood: true }),
  'GET /api/new': async (_, url) => ({ items: await titles(url.searchParams.get('src')) }),
  'POST /api/register': async b => {
    if (!isPub(b.pub) || !isTok(b.token)) throw fail(400, 'bad key');
    const id = addr(b.pub);
    if (own(db.users, id)) auth(id, b.token); else { db.users[id] = sha(b.token); await save(); }
    return { ok: true };
  },
  'POST /api/send': async b => {
    const e = b.env;
    if (!e || e.v !== 1 || !isPub(e.f) || !Number.isFinite(e.ts) || !['id', 'to', 's', 'i', 'c'].every(k => typeof e[k] === 'string' && e[k].length < 40000)) throw fail(400, 'bad message');
    if (!own(db.users, e.to)) throw fail(404, 'nobody at that code');
    limit('box' + e.to, 120);
    const box = (db.boxes[e.to] ||= []);
    if (!box.some(m => m.env.id === e.id)) {
      if (box.length >= MAX_BOX) throw fail(507, 'their inbox is full');
      const { v, id, f, to, ts, s, i, c } = e;
      box.push({ at: Date.now(), env: { v, id, f, to, ts, s, i, c } });
      await save();
    }
    return { ok: true };
  },
  // Messages stay until the phone confirms it has them, then they are deleted here.
  'POST /api/inbox': async b => {
    auth(b.id, b.token);
    const old = own(db.boxes, b.id) || [], ack = new Set(Array.isArray(b.ack) ? b.ack : []);
    const box = old.filter(m => !ack.has(m.env.id) && Date.now() - m.at < KEEP);
    if (box.length !== old.length) { if (box.length) db.boxes[b.id] = box; else delete db.boxes[b.id]; await save(); }
    return { items: box.map(m => m.env) };
  },
};

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.png': 'image/png' };
const HEAD = {
  'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'x-frame-options': 'DENY',
  'strict-transport-security': 'max-age=31536000',
  'content-security-policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data:; connect-src 'self' https://fonts.googleapis.com https://fonts.gstatic.com; frame-ancestors 'none'; base-uri 'none'",
};
const body = req => new Promise((ok, no) => {
  let n = 0; const parts = [];
  req.on('data', d => { n += d.length; if (n > 100000) { no(fail(413, 'too big')); req.destroy(); } else parts.push(d); });
  req.on('end', () => { try { const j = JSON.parse(Buffer.concat(parts)); if (!j || typeof j !== 'object') throw 0; ok(j); } catch { no(fail(400, 'bad json')); } });
  req.on('error', no);
});

http.createServer(async (req, res) => {
  const send = (code, o) => { res.writeHead(code, { ...HEAD, 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(o)); };
  try {
    const url = new URL(req.url, 'http://x');
    if (url.pathname.startsWith('/api/')) {
      limit(req.socket.remoteAddress, process.env.BEHIND_PROXY ? 6000 : 300); // behind a proxy every caller shares one address
      const f = routes[req.method + ' ' + url.pathname];
      if (!f) throw fail(404, 'no such page');
      return send(200, await f(req.method === 'POST' ? await body(req) : null, url));
    }
    const file = path.join(PUB, url.pathname === '/' ? 'index.html' : path.normalize(decodeURIComponent(url.pathname)));
    if (!file.startsWith(PUB + path.sep)) throw fail(404, 'not found');
    const data = await readFile(file).catch(() => { throw fail(404, 'not found'); });
    res.writeHead(200, { ...HEAD, 'content-type': TYPES[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-cache' });
    res.end(data);
  } catch (e) {
    if (!Number.isInteger(e.code)) console.error(e);
    if (!res.headersSent) send(Number.isInteger(e.code) ? e.code : 500, { error: Number.isInteger(e.code) ? e.message : 'server error' });
  }
}).listen(PORT, () => console.log('TabiMood is on http://localhost:' + PORT));
