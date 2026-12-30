import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { createHash, createHmac } from 'node:crypto';

const B = 'http://localhost:3987', KEY = 'sk_test_x', ADMIN = 'owner-password-1';
const tx = {}, mails = [];
const mock = http.createServer(async (q, r) => {
  let b = ''; for await (const d of q) b += d;
  const j = b && JSON.parse(b), out = d => r.end(JSON.stringify({ status: true, data: d }));
  if (q.url === '/transaction/initialize') { tx[j.reference] = { status: 'pending', amount: j.amount, currency: j.currency }; return out({ authorization_url: 'https://pay.example/' + j.reference }); }
  if (q.url.startsWith('/transaction/verify/')) return out(tx[q.url.split('/').pop()]);
  mails.push(j); out({});
});
const client = () => { let ck = ''; return async (p, b, h = {}) => {
  const r = await fetch(B + '/api/' + p, { method: b ? 'POST' : 'GET', headers: { 'content-type': 'application/json', cookie: ck, ...h }, body: b && (typeof b === 'string' ? b : JSON.stringify(b)) });
  const c = r.headers.get('set-cookie'); if (c) ck = c.split(';')[0];
  return { s: r.status, ...(await r.json()) };
}; };

test('TabiMood server', async t => {
  await new Promise(r => mock.listen(3988, r));
  const p = spawn('node', ['server.js'], { env: { ...process.env, PORT: 3987, DATABASE_URL: 'memory://', PAYSTACK_SECRET_KEY: KEY, PAYSTACK_API: 'http://localhost:3988', RESEND_API: 'http://localhost:3988', RESEND_API_KEY: 'x', MAIL_FROM: 'a@b.co', ADMIN_PASSWORD: ADMIN }, stdio: ['ignore', 'pipe', 'ignore'] });
  t.after(() => { p.kill(); mock.close(); });
  await new Promise(r => p.stdout.once('data', r));
  const a = client(), b = client(), x = client();
  const hook = (ref, key = KEY) => { const body = JSON.stringify({ event: 'charge.success', data: { reference: ref } }); return x('paystack', body, { 'x-paystack-signature': createHmac('sha512', key).update(body).digest('hex') }); };

  await t.test('accounts', async () => {
    assert.equal((await a('signup', { email: 'A@x.co', password: 'short', adult: true })).s, 400);
    assert.equal((await a('signup', { email: 'A@x.co', password: 'password1' })).s, 400);
    assert.equal((await a('signup', { email: 'A@x.co', password: 'password1', adult: true })).s, 200);
    assert.equal((await x('signup', { email: 'a@x.co', password: 'password2', adult: true })).s, 409);
    assert.equal((await x('login', { email: 'a@x.co', password: 'password2' })).s, 401);
    assert.equal((await a('me')).account.premium, false);
    assert.equal((await b('signup', { email: 'b@x.co', password: 'password1', adult: true })).s, 200);
    assert.equal((await a('logout', {}, { 'sec-fetch-site': 'cross-site' })).s, 403);
  });
  await t.test('payment only counts when Paystack confirms the right amount, once', async () => {
    const { url } = await a('pay', { plan: 'month' }), ref = url.split('/').pop();
    assert.equal(tx[ref].amount, 29900);
    assert.equal((await hook(ref)).s, 200);
    assert.equal((await a('me')).account.premium, false);
    tx[ref] = { status: 'success', amount: 100, currency: 'KES' };
    assert.equal((await a('pay/check', { reference: ref })).status, 'mismatch');
    assert.equal((await b('pay/check', { reference: ref })).s, 404);
    tx[ref].amount = 29900;
    assert.equal((await hook(ref, 'wrong')).s, 401);
    assert.equal((await a('me')).account.premium, false);
    await Promise.all([hook(ref), hook(ref), a('pay/check', { reference: ref })]);
    const m = (await a('me')).account, days = (new Date(m.until) - Date.now()) / 864e5;
    assert.ok(m.premium && days > 29.9 && days < 30.1, String(days));
  });
  await t.test('one plan covers one partner', async () => {
    const code = (await a('me')).account.invite, c = client();
    assert.equal((await a('partner', { code })).s, 400);
    assert.equal((await b('partner', { code })).s, 200);
    assert.equal((await b('me')).account.premium, true);
    await c('signup', { email: 'c@x.co', password: 'password1', adult: true });
    assert.equal((await c('partner', { code })).s, 409);
    await a('partner', { code: null });
    assert.equal((await b('me')).account.premium, false);
  });
  await t.test('password reset works once and signs out old sessions', async () => {
    await x('forgot', { email: 'b@x.co' }); assert.equal((await x('forgot', { email: 'nobody@x.co' })).s, 200);
    assert.equal(mails.length, 1);
    const tok = /reset=([\w-]+)/.exec(mails[0].text)[1], n = client();
    assert.equal((await n('reset', { token: tok, password: 'password9' })).s, 200);
    assert.equal((await n('reset', { token: tok, password: 'password8' })).s, 400);
    assert.equal((await b('me')).account, null);
    assert.equal((await b('login', { email: 'b@x.co', password: 'password9' })).s, 200);
  });
  await t.test('owner page needs the password', async () => {
    assert.equal((await x('admin', { password: 'nope' })).s, 401);
    const r = await x('admin', { password: ADMIN, grant: 'c@x.co' });
    assert.equal(r.totals.accounts, 3); assert.equal(r.totals.revenue, 299); assert.equal(r.totals.premium, 2);
    assert.ok(!JSON.stringify(r).includes('pass'));
  });
  await t.test('deleting an account', async () => {
    assert.equal((await b('delete-account', { password: 'bad' })).s, 401);
    assert.equal((await b('delete-account', { password: 'password9' })).s, 200);
    assert.equal((await b('login', { email: 'b@x.co', password: 'password9' })).s, 401);
  });
  await t.test('message delivery', async () => {
    const pub = 'A'.repeat(87), token = 'b'.repeat(43), id = createHash('sha256').update('addr|' + pub).digest('hex').slice(0, 40);
    assert.equal((await x('register', { pub, token })).s, 200);
    assert.equal((await x('register', { pub, token })).s, 200);
    assert.equal((await x('register', { pub, token: 'c'.repeat(43) })).s, 401);
    const env = { v: 1, id: 'm1', f: pub, to: id, ts: 1, s: 'x', i: 'x', c: 'x' };
    assert.equal((await x('send', { env })).s, 200); await x('send', { env });
    assert.equal((await x('send', { env: { ...env, to: 'zz' } })).s, 404);
    assert.equal((await x('inbox', { id, token: 'c'.repeat(43) })).s, 401);
    assert.deepEqual((await x('inbox', { id, token })).items, [env]);
    assert.equal((await x('inbox', { id, token, ack: ['m1'] })).items.length, 0);
    assert.equal((await fetch(B + '/..%2fserver.js')).status, 404);
  });
});
