// TabiMood server: the app, accounts, payments, the owner page, and delivery of locked messages.
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { createHash, createHmac, randomBytes, scrypt as scryptCb, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import path from 'node:path';
import db from './db.js';

const scrypt = promisify(scryptCb);
const PORT = process.env.PORT || 3000, PUB = path.join(import.meta.dirname, 'docs'), DAY = 864e5;
const { TMDB_KEY, YOUTUBE_KEY, REGION = 'KE', PAYSTACK_SECRET_KEY, ADMIN_PASSWORD, RESEND_API_KEY, MAIL_FROM } = process.env;
const BASE = (process.env.BASE_URL || process.env.RENDER_EXTERNAL_URL || 'http://localhost:' + PORT).replace(/\/$/, '');
const PAYSTACK = process.env.PAYSTACK_API || 'https://api.paystack.co', RESEND = process.env.RESEND_API || 'https://api.resend.com';
const PLANS = { // prices in Kenyan shillings; change them here
  month: { name: '1 month', price: Number(process.env.PRICE_MONTH || 299), days: 30 },
  year: { name: '1 year', price: Number(process.env.PRICE_YEAR || 2499), days: 365 },
};

const sha = s => createHash('sha256').update(s).digest('hex');
const token = () => randomBytes(32).toString('base64url');
const same = (a, b) => timingSafeEqual(Buffer.from(sha(a)), Buffer.from(sha(b)));
const fail = (code, msg) => Object.assign(new Error(msg), { http: code });
const one = async (q, p) => (await db.query(q, p)).rows[0];

const hits = new Map(); // key -> { n, until }
setInterval(() => { for (const [k, v] of hits) if (v.until < Date.now()) hits.delete(k); }, 60000).unref();
function limit(k, n, ms = 60000) {
  let h = hits.get(k);
  if (!h || h.until < Date.now()) hits.set(k, h = { n: 0, until: Date.now() + ms });
  if (++h.n > n) throw fail(429, 'Too many tries. Wait a little and try again.');
}

/* ---------- accounts ---------- */
const hashPass = async p => { const s = randomBytes(16); return s.toString('hex') + ':' + (await scrypt(p, s, 32)).toString('hex'); };
const checkPass = async (p, h) => { const [s, k] = h.split(':'); return timingSafeEqual(await scrypt(p, Buffer.from(s, 'hex'), 32), Buffer.from(k, 'hex')); };
const DUMMY = await hashPass(token());
const cleanEmail = e => { e = String(e || '').trim().toLowerCase(); if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e) || e.length > 200) throw fail(400, 'Enter a valid email address.'); return e; };
const cleanPass = p => { if (typeof p !== 'string' || p.length < 8 || p.length > 200) throw fail(400, 'Use a password with at least 8 characters.'); return p; };
const cookie = (v, age) => `tm=${v}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${age}${BASE.startsWith('https') ? '; Secure' : ''}`;
async function startSession(ctx, id) {
  const t = token();
  await db.query(`insert into sessions values ($1, $2, now() + interval '60 days')`, [sha(t), id]);
  ctx.cookie = cookie(t, 60 * 86400);
}
const sessionOf = req => /(?:^|;\s*)tm=([\w-]{43})/.exec(req.headers.cookie || '')?.[1];
async function account(req, must = true) {
  const t = sessionOf(req);
  const a = t && await one(`select a.*, p.plan_until as partner_until, p.email as partner_email,
      (select c.email from accounts c where c.partner_of = a.id) as linked_email
    from sessions s join accounts a on a.id = s.account_id left join accounts p on p.id = a.partner_of
    where s.token = $1 and s.expires > now()`, [sha(t)]);
  if (!a && must) throw fail(401, 'Please sign in again.');
  return a || null;
}
const later = d => d && new Date(d) > new Date();
const view = a => a && { email: a.email, premium: !!(later(a.plan_until) || later(a.partner_until)), until: later(a.plan_until) ? a.plan_until : later(a.partner_until) ? a.partner_until : null, invite: a.invite, via: a.partner_email || null, linked: a.linked_email || null };

async function mail(to, subject, text) {
  const r = await fetch(RESEND + '/emails', { method: 'POST', signal: AbortSignal.timeout(8000), headers: { authorization: 'Bearer ' + RESEND_API_KEY, 'content-type': 'application/json' }, body: JSON.stringify({ from: MAIL_FROM, to, subject, text }) });
  if (!r.ok) throw new Error('email service ' + r.status);
}

/* ---------- payments ---------- */
async function paystack(p, body) {
  const r = await fetch(PAYSTACK + p, { method: body ? 'POST' : 'GET', signal: AbortSignal.timeout(15000), headers: { authorization: 'Bearer ' + PAYSTACK_SECRET_KEY, 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.status) { console.error('paystack', r.status, j.message); throw fail(502, 'The payment service did not answer. You have not been charged by us. Try again.'); }
  return j.data;
}
// Always asks Paystack directly, and can only succeed once per reference.
async function settle(reference) {
  const p = await one('select * from payments where reference = $1', [reference]);
  if (!p) return null;
  if (p.status === 'paid') return 'paid';
  const d = await paystack('/transaction/verify/' + encodeURIComponent(reference));
  if (d.status !== 'success') return d.status === 'failed' || d.status === 'abandoned' ? d.status : 'pending';
  if (d.amount !== p.amount * 100 || d.currency !== p.currency) { console.error('payment mismatch', reference); return 'mismatch'; }
  await db.query(`with paid as (update payments set status = 'paid', paid_at = now() where reference = $1 and status <> 'paid' returning account_id, days)
    update accounts a set plan_until = greatest(coalesce(a.plan_until, now()), now()) + paid.days * interval '1 day' from paid where a.id = paid.account_id`, [reference]);
  return 'paid';
}

/* ---------- messages ---------- */
const addr = pub => sha('addr|' + pub).slice(0, 40);
const isPub = p => typeof p === 'string' && /^[\w-]{87}$/.test(p);
const isTok = t => typeof t === 'string' && /^[\w-]{43}$/.test(t);
async function relayAuth(id, t) {
  const u = typeof id === 'string' && isTok(t) && await one('select token from relay_users where id = $1', [id]);
  if (!u || !same(u.token, sha(t))) throw fail(401, 'not you');
}

/* ---------- new titles ---------- */
const cache = new Map();
async function titles(src) {
  const c = cache.get(src);
  if (c && Date.now() - c.at < DAY / 4) return c.items;
  const day = d => new Date(d).toISOString().slice(0, 10), y = Date.now() - 365 * DAY;
  let items = [];
  const j = async u => { const r = await fetch(u, { signal: AbortSignal.timeout(8000) }); if (!r.ok) throw fail(502, 'title service ' + r.status); return r.json(); };
  if (src === 'netflix' && TMDB_KEY) {
    const q = new URLSearchParams({ api_key: TMDB_KEY, with_genres: '10749', with_watch_providers: '8', watch_region: REGION, sort_by: 'primary_release_date.desc', 'primary_release_date.gte': day(y), 'primary_release_date.lte': day(Date.now()), include_adult: 'false' });
    items = (await j('https://api.themoviedb.org/3/discover/movie?' + q)).results.slice(0, 12).map(m => ({ title: m.title, note: m.release_date, url: 'https://www.netflix.com/search?q=' + encodeURIComponent(m.title) }));
  }
  if (src === 'youtube' && YOUTUBE_KEY) {
    const q = new URLSearchParams({ key: YOUTUBE_KEY, part: 'snippet', type: 'video', videoDuration: 'long', maxResults: '12', regionCode: REGION, safeSearch: 'moderate', publishedAfter: new Date(y).toISOString(), q: 'official romantic full movie' });
    const plain = s => s.replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, '&');
    items = (await j('https://www.googleapis.com/youtube/v3/search?' + q)).items.map(v => ({ title: plain(v.snippet.title), note: 'Channel: ' + plain(v.snippet.channelTitle), url: 'https://www.youtube.com/watch?v=' + v.id.videoId }));
  }
  cache.set(src, { at: Date.now(), items });
  return items;
}

const routes = {
  'GET /api/ping': () => ({ tabimood: true, pay: !!PAYSTACK_SECRET_KEY, mail: !!(RESEND_API_KEY && MAIL_FROM), plans: Object.entries(PLANS).map(([id, p]) => ({ id, name: p.name, price: p.price })) }),
  'GET /api/new': async c => ({ items: await titles(c.url.searchParams.get('src')) }),

  'POST /api/signup': async c => {
    limit('su' + c.ip, 10, 36e5);
    const email = cleanEmail(c.body.email), pass = cleanPass(c.body.password);
    if (c.body.adult !== true) throw fail(400, 'You must be 18 or over to have an account.');
    const a = await one('insert into accounts (email, pass, invite) values ($1, $2, $3) on conflict (email) do nothing returning id', [email, await hashPass(pass), randomBytes(5).toString('hex').toUpperCase()]);
    if (!a) throw fail(409, 'That email already has an account. Sign in instead.');
    await startSession(c, a.id);
    return { ok: true };
  },
  'POST /api/login': async c => {
    const email = cleanEmail(c.body.email);
    limit('li' + c.ip, 30, 9e5); limit('le' + email, 10, 9e5);
    const a = await one('select id, pass from accounts where email = $1', [email]);
    const ok = await checkPass(String(c.body.password || '').slice(0, 200), a?.pass || DUMMY);
    if (!a || !ok) throw fail(401, 'That email and password do not match.');
    await startSession(c, a.id);
    return { ok: true };
  },
  'POST /api/logout': async c => { const t = sessionOf(c.req); if (t) await db.query('delete from sessions where token = $1', [sha(t)]); c.cookie = cookie('', 0); return { ok: true }; },
  'GET /api/me': async c => { const a = await account(c.req, false); if (a) await db.query('update accounts set last_seen = now() where id = $1', [a.id]); return { account: view(a) }; },
  'POST /api/forgot': async c => {
    const email = cleanEmail(c.body.email);
    limit('fo' + c.ip, 10, 36e5); limit('fe' + email, 3, 36e5);
    if (!RESEND_API_KEY || !MAIL_FROM) throw fail(503, 'Password reset by email is not switched on yet.');
    const a = await one('select id from accounts where email = $1', [email]);
    if (a) {
      const t = token();
      await db.query(`insert into resets values ($1, $2, now() + interval '1 hour')`, [sha(t), a.id]);
      await mail(email, 'Reset your TabiMood password', `Open this link within one hour to choose a new password:\n\n${BASE}/?reset=${t}#account\n\nIf you did not ask for this, ignore this email.`);
    }
    return { ok: true };
  },
  'POST /api/reset': async c => {
    limit('re' + c.ip, 10, 36e5);
    const pass = await hashPass(cleanPass(c.body.password));
    const r = await one('delete from resets where token = $1 and expires > now() returning account_id', [sha(String(c.body.token || ''))]);
    if (!r) throw fail(400, 'That link has expired. Ask for a new one.');
    await db.query('update accounts set pass = $1 where id = $2', [pass, r.account_id]);
    await db.query('delete from sessions where account_id = $1', [r.account_id]);
    await startSession(c, r.account_id);
    return { ok: true };
  },
  'POST /api/partner': async c => {
    const a = await account(c.req);
    limit('pa' + a.id, 10, 36e5);
    if (c.body.code === null) { await db.query('update accounts set partner_of = null where id = $1 or partner_of = $1', [a.id]); return { ok: true }; }
    const p = await one('select id from accounts where invite = $1', [String(c.body.code || '').trim().toUpperCase()]);
    if (!p || p.id === a.id) throw fail(400, 'That partner code is not right.');
    try { await db.query('update accounts set partner_of = $1 where id = $2', [p.id, a.id]); }
    catch (e) { if (e.code === '23505') throw fail(409, 'That person already shares their plan with someone.'); throw e; }
    return { ok: true };
  },
  'POST /api/delete-account': async c => {
    const a = await account(c.req);
    limit('de' + a.id, 10, 36e5);
    if (!await checkPass(String(c.body.password || '').slice(0, 200), a.pass)) throw fail(401, 'That password is not right.');
    await db.query('delete from accounts where id = $1', [a.id]);
    c.cookie = cookie('', 0);
    return { ok: true };
  },

  'POST /api/pay': async c => {
    if (!PAYSTACK_SECRET_KEY) throw fail(503, 'Payments are not open yet.');
    const a = await account(c.req), id = c.body.plan, p = Object.hasOwn(PLANS, id) ? PLANS[id] : null;
    if (!p) throw fail(400, 'Choose a plan.');
    limit('py' + a.id, 10, 36e5);
    const reference = 'tm_' + randomBytes(12).toString('hex');
    await db.query(`insert into payments (reference, account_id, plan, amount, currency, days) values ($1, $2, $3, $4, 'KES', $5)`, [reference, a.id, id, p.price, p.days]);
    const d = await paystack('/transaction/initialize', { email: a.email, amount: p.price * 100, currency: 'KES', reference, callback_url: BASE + '/?paid=1#account', channels: ['mobile_money', 'card'] });
    return { url: d.authorization_url };
  },
  'POST /api/pay/check': async c => {
    const a = await account(c.req);
    limit('pc' + a.id, 60, 9e5);
    const p = await one('select reference from payments where reference = $1 and account_id = $2', [String(c.body.reference || ''), a.id]);
    if (!p) throw fail(404, 'We could not find that payment.');
    return { status: await settle(p.reference) };
  },
  'POST /api/paystack': async c => { // called by Paystack, signed with the secret key
    const sig = String(c.req.headers['x-paystack-signature'] || '');
    if (!PAYSTACK_SECRET_KEY || !same(sig, createHmac('sha512', PAYSTACK_SECRET_KEY).update(c.raw).digest('hex'))) throw fail(401, 'bad signature');
    if (c.body.event === 'charge.success') await settle(String(c.body.data?.reference || ''));
    return { ok: true };
  },

  'POST /api/admin': async c => {
    limit('ad' + c.ip, 20, 9e5);
    if (!ADMIN_PASSWORD || ADMIN_PASSWORD.length < 12) throw fail(503, 'Set ADMIN_PASSWORD (12 or more characters) in Render first.');
    if (!same(String(c.body.password || ''), ADMIN_PASSWORD)) throw fail(401, 'Wrong password.');
    if (c.body.grant) {
      const r = await one(`update accounts set plan_until = greatest(coalesce(plan_until, now()), now()) + interval '30 days' where email = $1 returning email`, [cleanEmail(c.body.grant)]);
      if (!r) throw fail(404, 'No account has that email.');
    }
    const totals = await one(`select (select count(*)::int from accounts) as accounts,
      (select count(*)::int from accounts where created_at > now() - interval '7 days') as new_week,
      (select count(*)::int from accounts where last_seen > now() - interval '7 days') as active_week,
      (select count(*)::int from accounts where plan_until > now()) as premium,
      (select coalesce(sum(amount), 0)::int from payments where status = 'paid') as revenue,
      (select coalesce(sum(amount), 0)::int from payments where status = 'paid' and paid_at > now() - interval '30 days') as revenue_month,
      (select count(*)::int from relay_users) as message_users, (select count(*)::int from relay_messages) as messages_waiting`);
    const { rows: accounts } = await db.query('select email, created_at, last_seen, plan_until from accounts order by created_at desc limit 100');
    const { rows: payments } = await db.query('select p.reference, a.email, p.plan, p.amount, p.status, p.created_at from payments p left join accounts a on a.id = p.account_id order by p.created_at desc limit 100');
    return { totals, accounts, payments, setup: { payments: !!PAYSTACK_SECRET_KEY, email: !!(RESEND_API_KEY && MAIL_FROM), netflix: !!TMDB_KEY, youtube: !!YOUTUBE_KEY } };
  },

  'POST /api/register': async c => {
    const b = c.body;
    if (!isPub(b.pub) || !isTok(b.token)) throw fail(400, 'bad key');
    limit('rg' + c.ip, 60, 36e5);
    const id = addr(b.pub);
    if (!await one('insert into relay_users (id, token) values ($1, $2) on conflict do nothing returning id', [id, sha(b.token)])) await relayAuth(id, b.token);
    return { ok: true };
  },
  'POST /api/send': async c => {
    const e = c.body.env;
    if (!e || e.v !== 1 || !isPub(e.f) || !Number.isFinite(e.ts) || !['id', 'to', 's', 'i', 'c'].every(k => typeof e[k] === 'string' && e[k].length < 40000)) throw fail(400, 'bad message');
    limit('box' + e.to, 120);
    const box = await one('select (select count(*)::int from relay_messages where to_id = u.id) as n from relay_users u where id = $1', [e.to]);
    if (!box) throw fail(404, 'nobody at that code');
    if (box.n >= 500) throw fail(507, 'their inbox is full');
    const { v, id, f, to, ts, s, i, c: ct } = e;
    await db.query('insert into relay_messages (to_id, id, env) values ($1, $2, $3) on conflict do nothing', [to, id, JSON.stringify({ v, id, f, to, ts, s, i, c: ct })]);
    return { ok: true };
  },
  // Messages stay until the phone confirms it has them, then they are deleted here.
  'POST /api/inbox': async c => {
    const { id, token: t, ack } = c.body;
    await relayAuth(id, t);
    if (Array.isArray(ack) && ack.length) await db.query('delete from relay_messages where to_id = $1 and id = any($2::text[])', [id, ack.slice(0, 500).map(String)]);
    return { items: (await db.query('select env from relay_messages where to_id = $1 order by at limit 100', [id])).rows.map(r => r.env) };
  },
};

const tidy = () => Promise.all([`delete from relay_messages where at < now() - interval '30 days'`, 'delete from sessions where expires < now()', 'delete from resets where expires < now()'].map(q => db.query(q))).catch(e => console.error('tidy', e.message));
tidy(); setInterval(tidy, DAY / 4).unref();

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.png': 'image/png' };
const HEAD = {
  'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'x-frame-options': 'DENY', 'strict-transport-security': 'max-age=31536000',
  'content-security-policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data:; connect-src 'self' https://fonts.googleapis.com https://fonts.gstatic.com; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
};
const readBody = req => new Promise((ok, no) => {
  let n = 0; const parts = [];
  req.on('data', d => { n += d.length; if (n > 100000) { no(fail(413, 'too big')); req.destroy(); } else parts.push(d); });
  req.on('end', () => ok(Buffer.concat(parts))); req.on('error', no);
});

http.createServer(async (req, res) => {
  const send = (code, o, extra) => { res.writeHead(code, { ...HEAD, ...extra, 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(o)); };
  try {
    const url = new URL(req.url, 'http://x');
    if (url.pathname.startsWith('/api/')) {
      const ip = (process.env.BEHIND_PROXY && req.headers['cf-connecting-ip']) || req.socket.remoteAddress;
      limit('ip' + ip, 300);
      const f = routes[req.method + ' ' + url.pathname];
      if (!f) throw fail(404, 'no such page');
      const c = { req, url, ip, body: null };
      if (req.method === 'POST') {
        if (req.headers['sec-fetch-site'] && req.headers['sec-fetch-site'] !== 'same-origin') throw fail(403, 'wrong site');
        if (!/^application\/json/.test(req.headers['content-type'] || '')) throw fail(415, 'json only');
        c.raw = await readBody(req);
        try { c.body = JSON.parse(c.raw); } catch { /* handled below */ }
        if (!c.body || typeof c.body !== 'object') throw fail(400, 'bad json');
      }
      const out = await f(c);
      return send(200, out, c.cookie ? { 'set-cookie': c.cookie } : {});
    }
    let file; try { file = decodeURIComponent(url.pathname); } catch { throw fail(404, 'not found'); }
    file = path.join(PUB, file === '/' ? 'index.html' : file === '/admin' ? 'admin.html' : path.normalize(file));
    if (!file.startsWith(PUB + path.sep)) throw fail(404, 'not found');
    const data = await readFile(file).catch(() => { throw fail(404, 'not found'); });
    res.writeHead(200, { ...HEAD, 'content-type': TYPES[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-cache' });
    res.end(data);
  } catch (e) {
    if (!e.http) console.error(e);
    if (!res.headersSent) send(e.http || 500, { error: e.http ? e.message : 'Something went wrong on our side. Try again.' });
  }
}).listen(PORT, () => console.log('TabiMood is on ' + BASE));
