// Phase 1 security regression tests.
//
//   npm test            (from st.cashbook.backend)
//
// Uses Node's built-in test runner — no extra packages. It creates a
// throw-away PostgreSQL database (cashbook_security_test) on the LOCAL server
// named in .env, starts the API on ports 3950-3953 against it with made-up
// users, and drops the database afterwards. It never reads or writes the real
// database's tables, and uploads go to a temporary folder.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const crypto = require('node:crypto');
const { Client } = require('pg');
const jwt = require('jsonwebtoken');

const ROOT = path.join(__dirname, '..');
const DOTENV = fs.existsSync(path.join(ROOT, '.env')) ? require('dotenv').parse(fs.readFileSync(path.join(ROOT, '.env'))) : {};
const BASE_URL = process.env.TEST_DATABASE_ADMIN_URL || DOTENV.DATABASE_URL;
const TEST_DB = 'cashbook_security_test';
const SECRET = crypto.randomBytes(32).toString('hex');
const UPLOADS = fs.mkdtempSync(path.join(os.tmpdir(), 'cashbook-sec-uploads-'));
const ALLOWED_ORIGIN = 'http://allowed.test';

if (!BASE_URL || !/@(localhost|127\.0\.0\.1)(:\d+)?\//.test(BASE_URL)) {
  throw new Error('Tests need a LOCAL PostgreSQL in DATABASE_URL (or TEST_DATABASE_ADMIN_URL). Refusing to run against a remote server.');
}
const dbUrl = (name) => { const u = new URL(BASE_URL); u.pathname = '/' + name; return u.toString(); };

// ── helpers ────────────────────────────────────────────────
const portFree = (port) => new Promise((resolve) => {
  const s = net.connect(port, '127.0.0.1');
  s.once('connect', () => { s.destroy(); resolve(false); });
  s.once('error', () => resolve(true));
});

const servers = [];
async function startServer(port, env = {}) {
  assert.ok(await portFree(port), `port ${port} must be free`);
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(port), NODE_ENV: 'test', DATABASE_URL: dbUrl(TEST_DB), JWT_SECRET: SECRET,
      ALLOW_DEMO_OTP: 'true', SMTP_USER: '', SMTP_PASS: '', TWILIO_ACCOUNT_SID: '', TWILIO_AUTH_TOKEN: '',
      TWILIO_VERIFY_SERVICE_SID: '', UPLOAD_DIR: UPLOADS, CORS_ORIGINS: ALLOWED_ORIGIN, TRUST_PROXY: '1',
      COOKIE_SAMESITE: '', JWT_EXPIRY: '7d',
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const srv = { url: `http://127.0.0.1:${port}`, log: '', child, exited: null };
  child.stdout.on('data', (d) => { srv.log += d; });
  child.stderr.on('data', (d) => { srv.log += d; });
  child.on('exit', (code) => { srv.exited = code; });
  servers.push(srv);
  for (let i = 0; i < 100; i++) {
    if (srv.exited !== null) return srv;
    try { if ((await fetch(srv.url + '/api/health')).ok) return srv; } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error('server did not start:\n' + srv.log);
}

let ipCounter = 1;
const freshIp = () => `10.9.${Math.floor(ipCounter / 250)}.${(ipCounter++ % 250) + 1}`;

async function call(srv, method, url, { token, body, headers = {}, ip, form } = {}) {
  const h = { 'X-Forwarded-For': ip || freshIp(), ...headers };
  if (token) h.Authorization = `Bearer ${token}`;
  let payload;
  if (form) payload = form;
  else if (body !== undefined) { h['Content-Type'] = 'application/json'; payload = typeof body === 'string' ? body : JSON.stringify(body); }
  const res = await fetch(srv.url + url, { method, headers: h, body: payload });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not json */ }
  return { status: res.status, json, text, headers: res.headers };
}

const sign = (userId, opts = {}) => jwt.sign({ userId }, SECRET, { expiresIn: '1h', algorithm: 'HS256', jwtid: crypto.randomUUID(), ...opts });
const noStack = (r) => assert.ok(!/\bat .+\(.+:\d+:\d+\)|node_modules|\.js:\d+/.test(r.text), 'response must not contain a stack trace: ' + r.text);

// ── fixtures ───────────────────────────────────────────────
let api, db;
const T = {}; // tokens
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32)]);
const BILL = 'bill-book_a1-1784130604037-abcde.png';

before(async () => {
  const admin = new Client({ connectionString: BASE_URL });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${TEST_DB}`);
  await admin.query(`CREATE DATABASE ${TEST_DB}`);
  await admin.end();

  api = await startServer(3950);
  assert.equal(api.exited, null, api.log);

  db = new Client({ connectionString: dbUrl(TEST_DB) });
  await db.connect();
  const users = ['a', 'b', 'viewer', 'op', 'badmin', 'pending', 'revoked', 'invitee', 'other'];
  for (const u of users) {
    await db.query('INSERT INTO users (id, name, email, mobile) VALUES ($1,$2,$3,$4)', [`u_${u}`, `User ${u}`, `${u}@test.local`, `+9100000000${users.indexOf(u)}`]);
    T[u] = sign(`u_${u}`);
  }
  await db.query("INSERT INTO businesses (id, user_id, name) VALUES ('biz_a','u_a','Biz A'), ('biz_b','u_b','Biz B')");
  await db.query("INSERT INTO cashbooks (id, business_id, name) VALUES ('book_a1','biz_a','Book A1'), ('book_b1','biz_b','Book B1')");
  const bm = [['viewer', 'Viewer', 'Accepted'], ['op', 'Data Operator', 'Accepted'], ['badmin', 'Book Admin', 'Accepted'],
    ['pending', 'Data Operator', 'Pending'], ['revoked', 'Data Operator', 'Revoked']];
  for (const [u, role, status] of bm) {
    await db.query('INSERT INTO book_members (id, book_id, user_id, name, role, invite_status) VALUES ($1,$2,$3,$4,$5,$6)', [`bkm_${u}`, 'book_a1', `u_${u}`, u, role, status]);
  }
  await db.query("INSERT INTO business_members (id, business_id, user_id, name, role, invite_status) VALUES ('tm_a1','biz_a','u_viewer','viewer','Employee','Accepted'), ('tm_b1','biz_b','u_other','other','Employee','Accepted')");
  await db.query("INSERT INTO categories (id, book_id, name) VALUES ('cat_a1','book_a1','Food')");
  await db.query("INSERT INTO payment_modes (id, book_id, name) VALUES ('pm_a1','book_a1','Cash')");
  await db.query("INSERT INTO transactions (id, book_id, type, amount, date, attachments) VALUES ('txn_a1','book_a1','IN',100,'2026-12-01',$1)", [JSON.stringify([`/uploads/${BILL}`])]);
  fs.writeFileSync(path.join(UPLOADS, BILL), PNG);
});

after(async () => {
  for (const s of servers) if (s.exited === null) s.child.kill();
  await new Promise((r) => setTimeout(r, 500));
  if (db) await db.end().catch(() => {});
  const admin = new Client({ connectionString: BASE_URL });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${TEST_DB} WITH (FORCE)`).catch(() => admin.query(`DROP DATABASE IF EXISTS ${TEST_DB}`));
  await admin.end();
  fs.rmSync(UPLOADS, { recursive: true, force: true });
});

const TX = '/api/businesses/biz_a/cashbooks/book_a1/transactions';
const sendOtp = (body, ip) => call(api, 'POST', '/api/auth/send-otp', { body, ip });
const verifyOtp = (body, ip) => call(api, 'POST', '/api/auth/verify-otp', { body, ip });

// ── 1. API error handling / crash resistance ───────────────
test('verify-otp with an empty body returns 400 and the server keeps running', async () => {
  for (const body of [{}, { otp: null }, { mobile: 'x' }, { email: 'a@b.co' }, '[]', 'null']) {
    const r = await verifyOtp(body);
    assert.equal(r.status, 400, JSON.stringify(body));
  }
  assert.equal((await call(api, 'GET', '/api/health')).status, 200);
  assert.equal(api.exited, null);
});

test('invalid JSON → 400, oversized body → 413, unknown route → 404, no stack traces', async () => {
  const bad = await call(api, 'POST', '/api/auth/send-otp', { body: '{"email":', headers: {} });
  assert.equal(bad.status, 400); noStack(bad);
  const big = await call(api, 'POST', TX, { token: T.a, body: JSON.stringify({ remarks: 'x'.repeat(1_100_000) }) });
  assert.equal(big.status, 413); noStack(big);
  assert.equal((await call(api, 'GET', '/api/nope')).status, 404);
});

test('every route survives empty or junk input without crashing the server', async () => {
  const routes = [
    ['POST', '/api/businesses'], ['PATCH', '/api/businesses/biz_a'], ['POST', '/api/businesses/biz_a/cashbooks'],
    ['PATCH', '/api/businesses/biz_a/cashbooks/book_a1'], ['POST', '/api/businesses/biz_a/cashbooks/book_a1/duplicate'],
    ['POST', '/api/businesses/biz_a/cashbooks/book_a1/move'], ['POST', TX], ['PATCH', `${TX}/txn_a1`], ['POST', `${TX}/bulk`],
    ['POST', '/api/businesses/biz_a/cashbooks/book_a1/parties'], ['POST', '/api/businesses/biz_a/cashbooks/book_a1/members'],
    ['PATCH', '/api/businesses/biz_a/cashbooks/book_a1/members/x'], ['POST', '/api/businesses/biz_a/team'],
    ['PATCH', '/api/businesses/biz_a/team/x'], ['POST', '/api/businesses/biz_a/team/x/books'],
    ['POST', '/api/businesses/biz_a/cashbooks/book_a1/categories'], ['PATCH', '/api/businesses/biz_a/cashbooks/book_a1/categories/x'],
    ['POST', '/api/businesses/biz_a/cashbooks/book_a1/invitations'], ['POST', '/api/invitations/x/accept'],
    ['PATCH', '/api/auth/me'], ['GET', '/api/users/lookup?email=a&email=b&mobile[x]=1'],
    ['GET', '/api/businesses/biz_a/cashbooks/summary?from[]=1&to=bad'],
  ];
  for (const [m, u] of routes) {
    for (const body of [{}, { name: { x: 1 }, role: ['x'], amount: {}, entries: 'x', settings: 5 }]) {
      const r = await call(api, m, u, { token: T.a, body: m === 'GET' ? undefined : body });
      assert.ok(r.status < 500, `${m} ${u} → ${r.status} ${r.text}`);
      noStack(r);
    }
  }
  assert.equal(api.exited, null, 'server must still be running');
});

// ── 2. OTP ─────────────────────────────────────────────────
test('OTP login works, is single-use, and sets an httpOnly cookie', async () => {
  const s = await sendOtp({ email: 'otp1@test.local' });
  assert.equal(s.status, 200);
  assert.match(s.json._demo_otp, /^\d{6}$/, 'dev flag returns a demo OTP');
  const v = await verifyOtp({ email: 'otp1@test.local', otp: s.json._demo_otp });
  assert.equal(v.status, 200);
  const cookie = v.headers.get('set-cookie') || '';
  assert.match(cookie, /cashbook_token=/); assert.match(cookie, /HttpOnly/i); assert.match(cookie, /SameSite=Lax/i);
  assert.equal((await call(api, 'GET', '/api/auth/me', { token: v.json.token })).status, 200);
  const again = await verifyOtp({ email: 'otp1@test.local', otp: s.json._demo_otp });
  assert.equal(again.status, 400, 'a used OTP must not work twice');
});

test('OTP brute force: 5 wrong codes delete the OTP; the right code no longer works', async () => {
  const email = 'brute@test.local';
  const { json } = await sendOtp({ email });
  const wrong = json._demo_otp === '111111' ? '222222' : '111111';
  for (let i = 1; i <= 4; i++) assert.equal((await verifyOtp({ email, otp: wrong })).status, 400, `attempt ${i}`);
  const fifth = await verifyOtp({ email, otp: wrong });
  assert.equal(fifth.status, 429);
  assert.match(fifth.json.error, /request a new OTP/i);
  assert.equal((await verifyOtp({ email, otp: json._demo_otp })).status, 400, 'correct code after lockout is rejected');
});

test('OTP format is checked before anything else', async () => {
  for (const otp of ['abc', '12345', '1234567', '12 456', { a: 1 }]) {
    assert.equal((await verifyOtp({ email: 'fmt@test.local', otp })).status, 400);
  }
});

test('OTP sending is rate limited per recipient and per IP', async () => {
  const email = 'rate@test.local';
  for (let i = 0; i < 5; i++) assert.equal((await sendOtp({ email })).status, 200);
  assert.equal((await sendOtp({ email })).status, 429, '6th OTP to one recipient within a minute');

  const ip = freshIp();
  for (let i = 0; i < 10; i++) assert.equal((await sendOtp({ email: `ip${i}@test.local` }, ip)).status, 200);
  const blocked = await sendOtp({ email: 'ip10@test.local' }, ip);
  assert.equal(blocked.status, 429, '11th OTP from one IP within 10 minutes');
  assert.ok(blocked.headers.get('retry-after'));
});

test('OTP verification is rate limited per IP', async () => {
  const ip = freshIp();
  for (let i = 0; i < 20; i++) assert.equal((await verifyOtp({ email: `v${i}@test.local`, otp: '123456' }, ip)).status, 400);
  assert.equal((await verifyOtp({ email: 'v20@test.local', otp: '123456' }, ip)).status, 429);
});

test('logs never contain a full email address of an OTP request', async () => {
  await sendOtp({ email: 'logcheck@test.local' });
  await new Promise((r) => setTimeout(r, 200));
  assert.ok(!api.log.includes('logcheck@test.local'), 'full address found in log');
  assert.ok(api.log.includes('l***@test.local'), 'masked address expected in log');
});

test('OTP store: expiry after 5 minutes and single use (unit)', (t) => {
  process.env.JWT_SECRET = SECRET;
  const store = require('../data/store');
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  store.saveOtp('unit@test.local', '123456');
  now += 5 * 60 * 1000 + 1;
  assert.equal(store.verifyOtp('unit@test.local', '123456').valid, false, 'expired');
  store.saveOtp('unit@test.local', '654321');
  assert.equal(store.verifyOtp('unit@test.local', '654321').valid, true);
  assert.equal(store.verifyOtp('unit@test.local', '654321').valid, false, 'single use');
  const codes = new Set(Array.from({ length: 200 }, () => store.generateOtp()));
  for (const c of codes) assert.match(c, /^\d{6}$/);
  assert.ok(codes.size > 150, 'codes look random');
});

test('production mode: no demo OTP ever, missing services fail safely, nothing leaks to logs', async () => {
  const prod = await startServer(3951, {
    NODE_ENV: 'production', ALLOW_DEMO_OTP: 'true', SMTP_USER: 'sender@test.local', SMTP_PASS: 'x',
    SMTP_HOST: '127.0.0.1', SMTP_PORT: '9', COOKIE_SAMESITE: '',
  });
  const sms = await call(prod, 'POST', '/api/auth/send-otp', { body: { mobile: '9876543210' } });
  assert.equal(sms.status, 503);
  assert.equal(sms.json._demo_otp, undefined);
  const mail = await call(prod, 'POST', '/api/auth/send-otp', { body: { email: 'prod@test.local' } });
  assert.equal(mail.status, 502, 'SMTP unreachable → generic 502');
  assert.equal(mail.json._demo_otp, undefined);
  assert.ok(!/connect|ECONNREFUSED|127\.0\.0\.1/.test(mail.json.error), 'no internal details in the error');
  await new Promise((r) => setTimeout(r, 300));
  assert.ok(!/(?<!\d)\d{6}(?!\d)/.test(prod.log.replace(/\d{4}-\d{2}-\d{2}T[\d:.]+Z/g, '')), 'no 6-digit code in production logs');
  const devOrigin = await call(prod, 'GET', '/api/health', { headers: { Origin: 'http://localhost:5173' } });
  assert.equal(devOrigin.status, 403, 'localhost origins are not allowed in production');
});

// ── 3. JWT ─────────────────────────────────────────────────
test('JWT: expired, wrongly signed, old fallback secret and alg=none tokens are rejected', async () => {
  const me = (token) => call(api, 'GET', '/api/auth/me', { token });
  assert.equal((await me(T.a)).status, 200);
  assert.equal((await me(jwt.sign({ userId: 'u_a' }, SECRET, { expiresIn: -10 }))).status, 401, 'expired');
  assert.equal((await me(jwt.sign({ userId: 'u_a' }, 'cashbook_dev_secret_key_2024'))).status, 401, 'old fallback secret');
  assert.equal((await me(jwt.sign({ userId: 'u_a' }, crypto.randomBytes(32).toString('hex')))).status, 401, 'other secret');
  const none = `${Buffer.from('{"alg":"none","typ":"JWT"}').toString('base64url')}.${Buffer.from('{"userId":"u_a"}').toString('base64url')}.`;
  assert.equal((await me(none)).status, 401, 'alg none');
  assert.equal((await me(jwt.sign({ userId: 'u_a' }, SECRET, { algorithm: 'HS512' }))).status, 401, 'other algorithm');
});

test('JWT: logout revokes the token', async () => {
  const token = sign('u_a');
  assert.equal((await call(api, 'GET', '/api/auth/me', { token })).status, 200);
  assert.equal((await call(api, 'POST', '/api/auth/logout', { token })).status, 200);
  assert.equal((await call(api, 'GET', '/api/auth/me', { token })).status, 401);
});

test('server refuses to start without a strong JWT_SECRET', async () => {
  for (const [port, value] of [[3952, ''], [3953, 'short-secret']]) {
    const s = await startServer(port, { JWT_SECRET: value });
    for (let i = 0; i < 50 && s.exited === null; i++) await new Promise((r) => setTimeout(r, 100));
    assert.notEqual(s.exited, null, 'process must exit');
    assert.notEqual(s.exited, 0);
    assert.match(s.log, /JWT_SECRET/);
  }
});

// ── 4. CORS ────────────────────────────────────────────────
test('CORS: only allowlisted origins; other origins are refused before any route runs', async () => {
  const evil = await call(api, 'GET', '/api/health', { headers: { Origin: 'https://evil.onrender.com' } });
  assert.equal(evil.status, 403);
  assert.equal(evil.headers.get('access-control-allow-origin'), null);
  const pre = await call(api, 'OPTIONS', '/api/businesses', { headers: { Origin: 'https://evil.onrender.com', 'Access-Control-Request-Method': 'POST' } });
  assert.equal(pre.status, 403);
  // a cross-site form post is refused too, and nothing is created
  const before = (await db.query('SELECT COUNT(*)::int c FROM businesses')).rows[0].c;
  const form = await call(api, 'POST', '/api/businesses', { token: T.a, body: 'name=Evil', headers: { Origin: 'https://evil.example', 'Content-Type': 'application/x-www-form-urlencoded' } });
  assert.equal(form.status, 403);
  assert.equal((await db.query('SELECT COUNT(*)::int c FROM businesses')).rows[0].c, before);
  const ok = await call(api, 'GET', '/api/health', { headers: { Origin: ALLOWED_ORIGIN } });
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get('access-control-allow-origin'), ALLOWED_ORIGIN);
  assert.equal(ok.headers.get('access-control-allow-credentials'), 'true');
  assert.equal(ok.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(ok.headers.get('cache-control'), 'no-store');
});

// ── 5. Unauthorized and cross-business access ──────────────
test('no token → 401 on protected routes', async () => {
  for (const u of ['/api/businesses', TX, '/api/businesses/biz_a/team', `/uploads/${BILL}`, '/api/users/lookup?email=a@test.local']) {
    assert.equal((await call(api, 'GET', u)).status, 401, u);
  }
});

test('cross-business: B cannot read or change anything in A\'s books', async () => {
  const b = T.b;
  const urls = [
    ['GET', TX], ['POST', TX, { type: 'IN', amount: 5, date: '2026-12-01' }], ['DELETE', `${TX}/txn_a1`],
    ['GET', '/api/businesses/biz_a/cashbooks/book_a1/parties'], ['GET', '/api/businesses/biz_a/cashbooks/book_a1/members'],
    ['GET', '/api/businesses/biz_a/cashbooks/book_a1/settings'],
    ['POST', '/api/businesses/biz_a/cashbooks/book_a1/categories', { name: 'Hack' }],
    ['PATCH', '/api/businesses/biz_a/cashbooks/book_a1/categories/cat_a1', { name: 'Hacked' }],
    ['DELETE', '/api/businesses/biz_a/cashbooks/book_a1/categories/cat_a1'],
    ['PATCH', '/api/businesses/biz_a/cashbooks/book_a1/payment-modes/pm_a1', { name: 'Hacked' }],
    ['DELETE', '/api/businesses/biz_a/cashbooks/book_a1/payment-modes/pm_a1'],
    ['GET', '/api/businesses/biz_a/team'], ['PATCH', '/api/businesses/biz_a/cashbooks/book_a1', { name: 'x' }],
    ['DELETE', '/api/businesses/biz_a/cashbooks/book_a1'],
  ];
  for (const [m, u, body] of urls) {
    const r = await call(api, m, u, { token: b, body });
    assert.ok([403, 404].includes(r.status), `${m} ${u} → ${r.status}`);
  }
  // B puts its own business in the URL with A's book id → 404 (book is not in biz_b)
  for (const u of ['/api/businesses/biz_b/cashbooks/book_a1/transactions', '/api/businesses/biz_b/cashbooks/book_a1/settings',
    '/api/businesses/biz_b/cashbooks/book_a1/categories/cat_a1']) {
    const r = await call(api, u.endsWith('cat_a1') ? 'PATCH' : 'GET', u, { token: b, body: u.endsWith('cat_a1') ? { name: 'Hacked' } : undefined });
    assert.equal(r.status, 404, u);
  }
  const cat = (await db.query("SELECT name FROM categories WHERE id = 'cat_a1'")).rows[0];
  assert.equal(cat.name, 'Food', 'A\'s category is unchanged');
  assert.equal((await db.query("SELECT COUNT(*)::int c FROM transactions WHERE id = 'txn_a1'")).rows[0].c, 1);
});

test('cross-business team: B cannot edit or remove A\'s team members or book roles', async () => {
  const b = T.b;
  assert.equal((await call(api, 'PATCH', '/api/businesses/biz_b/team/tm_a1', { token: b, body: { role: 'Admin' } })).status, 404);
  assert.equal((await call(api, 'DELETE', '/api/businesses/biz_b/team/tm_a1', { token: b })).status, 404);
  assert.equal((await call(api, 'GET', '/api/businesses/biz_b/team/tm_a1/books', { token: b })).status, 404);
  assert.equal((await call(api, 'PATCH', '/api/businesses/biz_b/team/owner_u_a', { token: b, body: { employee_id: 'X' } })).status, 404);
  assert.equal((await call(api, 'PATCH', '/api/businesses/biz_b/team/tm_b1/books/book_a1', { token: b, body: { role: 'Book Admin' } })).status, 404);
  assert.equal((await call(api, 'DELETE', '/api/businesses/biz_b/team/tm_b1/books/book_a1', { token: b })).status, 404);
  assert.equal((await call(api, 'POST', '/api/businesses/biz_b/team/tm_b1/books', { token: b, body: { bookId: 'book_a1', role: 'Book Admin' } })).status, 404);
  assert.equal((await call(api, 'PATCH', '/api/businesses/biz_b/team/tm_b1', { token: b, body: { reports_to: 'tm_a1' } })).status, 400);
  const tm = (await db.query("SELECT role FROM business_members WHERE id = 'tm_a1'")).rows[0];
  assert.equal(tm.role, 'Employee');
  const viewer = (await db.query("SELECT role FROM book_members WHERE id = 'bkm_viewer'")).rows[0];
  assert.equal(viewer.role, 'Viewer');
});

test('a Book Admin cannot add members into another business\'s team', async () => {
  const before = (await db.query("SELECT COUNT(*)::int c FROM business_members WHERE business_id = 'biz_b'")).rows[0].c;
  const r = await call(api, 'POST', '/api/businesses/biz_b/cashbooks/book_a1/members', { token: T.badmin, body: { name: 'Intruder', email: 'in@test.local', role: 'Viewer' } });
  assert.equal(r.status, 404);
  assert.equal((await db.query("SELECT COUNT(*)::int c FROM business_members WHERE business_id = 'biz_b'")).rows[0].c, before);
});

// ── 6. Roles, pending and revoked members ──────────────────
test('roles: Viewer reads only; Data Operator adds; Book Admin manages categories', async () => {
  const entry = { type: 'IN', amount: 10, date: '2026-12-02' };
  assert.equal((await call(api, 'GET', TX, { token: T.viewer })).status, 200);
  assert.equal((await call(api, 'POST', TX, { token: T.viewer, body: entry })).status, 403);
  assert.equal((await call(api, 'POST', '/api/businesses/biz_a/cashbooks/book_a1/categories', { token: T.viewer, body: { name: 'V' } })).status, 403);

  assert.equal((await call(api, 'POST', TX, { token: T.op, body: entry })).status, 201);
  assert.equal((await call(api, 'POST', '/api/businesses/biz_a/cashbooks/book_a1/categories', { token: T.op, body: { name: 'Travel' } })).status, 201);
  assert.equal((await call(api, 'PATCH', '/api/businesses/biz_a/cashbooks/book_a1/categories/cat_a1', { token: T.op, body: { name: 'X' } })).status, 403);
  assert.equal((await call(api, 'DELETE', '/api/businesses/biz_a/cashbooks/book_a1/categories/cat_a1', { token: T.op })).status, 403);

  assert.equal((await call(api, 'PATCH', '/api/businesses/biz_a/cashbooks/book_a1/payment-modes/pm_a1', { token: T.badmin, body: { name: 'Cash Box' } })).status, 200);
  assert.equal((await call(api, 'PATCH', '/api/businesses/biz_a/cashbooks/book_a1/members/bkm_viewer', { token: T.badmin, body: { role: 'Book Admin' } })).status, 403, 'only the owner changes roles');
  assert.equal((await call(api, 'PATCH', '/api/businesses/biz_a/cashbooks/book_a1/members/bkm_viewer', { token: T.a, body: { role: 'Owner' } })).status, 400, 'unknown role');
});

test('pending member: sees the invite, has no book access until accepting', async () => {
  const list = await call(api, 'GET', '/api/businesses/biz_a/cashbooks', { token: T.pending });
  assert.equal(list.status, 200);
  assert.ok(list.json.cashbooks.some((c) => c.id === 'book_a1' && c.my_invite_status === 'Pending'));
  assert.equal((await call(api, 'GET', TX, { token: T.pending })).status, 403);
  assert.equal((await call(api, 'POST', TX, { token: T.pending, body: { type: 'IN', amount: 1, date: '2026-12-01' } })).status, 403);
  assert.equal((await call(api, 'POST', '/api/businesses/biz_b/cashbooks/book_a1/accept-invite', { token: T.pending })).status, 404, 'accept must match the business');
  assert.equal((await call(api, 'POST', '/api/businesses/biz_a/cashbooks/book_a1/accept-invite', { token: T.pending })).status, 200);
  assert.equal((await call(api, 'GET', TX, { token: T.pending })).status, 200);
});

test('revoked member: no access at all', async () => {
  for (const [m, u] of [['GET', TX], ['GET', '/api/businesses/biz_a/cashbooks/book_a1/parties'], ['GET', '/api/businesses/biz_a/cashbooks/book_a1/settings'], ['GET', `/uploads/${BILL}`]]) {
    assert.ok([403, 404].includes((await call(api, m, u, { token: T.revoked })).status), u);
  }
});

test('removing someone from the business team also removes their book access', async () => {
  await db.query("INSERT INTO business_members (id, business_id, user_id, name, role, invite_status) VALUES ('tm_op','biz_a','u_op','op','Employee','Accepted')");
  assert.equal((await call(api, 'DELETE', '/api/businesses/biz_a/team/tm_op', { token: T.a })).status, 200);
  assert.equal((await call(api, 'GET', TX, { token: T.op })).status, 403);
  await db.query("INSERT INTO book_members (id, book_id, user_id, name, role, invite_status) VALUES ('bkm_op','book_a1','u_op','op','Data Operator','Accepted') ON CONFLICT DO NOTHING");
});

// ── 7. Invitations ─────────────────────────────────────────
test('invitations: random token stored hashed, login required, invitee only, single use, 7-day expiry', async () => {
  const usersBefore = (await db.query('SELECT COUNT(*)::int c FROM users')).rows[0].c;
  const INV = '/api/businesses/biz_a/cashbooks/book_a1/invitations';
  const created = await call(api, 'POST', INV, { token: T.a, body: { name: 'Inv', email: 'invitee@test.local', role: 'Viewer' } });
  assert.equal(created.status, 201);
  const token = created.json.invitation.token;
  assert.ok(token.length >= 43, 'at least 256 bits');
  const stored = (await db.query('SELECT token FROM book_invitations WHERE id = $1', [created.json.invitation.id])).rows[0].token;
  assert.notEqual(stored, token, 'only a hash is stored');
  const list = await call(api, 'GET', INV, { token: T.a });
  assert.ok(list.json.invitations.every((i) => i.token === undefined), 'tokens are not listed');
  assert.equal((await call(api, 'GET', INV, { token: T.viewer })).status, 403);

  assert.equal((await call(api, 'POST', `/api/invitations/${token}/accept`)).status, 401, 'login required');
  assert.equal((await call(api, 'POST', `/api/invitations/${token}/accept`, { token: T.other })).status, 403, 'other account');
  assert.equal((await call(api, 'POST', `/api/invitations/${stored}/accept`, { token: T.invitee })).status, 404, 'the stored hash is not a usable token');
  assert.equal((await call(api, 'POST', `/api/invitations/${token}/accept`, { token: T.invitee })).status, 200);
  assert.equal((await call(api, 'POST', `/api/invitations/${token}/accept`, { token: T.invitee })).status, 400, 'single use');
  assert.equal((await call(api, 'GET', TX, { token: T.invitee })).status, 200, 'accepted invitee can read');

  const old = await call(api, 'POST', INV, { token: T.a, body: { name: 'Old', email: 'other@test.local', role: 'Viewer' } });
  await db.query("UPDATE book_invitations SET created_at = (now() - interval '8 days')::text WHERE id = $1", [old.json.invitation.id]);
  assert.equal((await call(api, 'POST', `/api/invitations/${old.json.invitation.token}/accept`, { token: T.other })).status, 410);
  assert.equal((await db.query('SELECT COUNT(*)::int c FROM users')).rows[0].c, usersBefore, 'no shell accounts created');
});

// ── 8. Files ───────────────────────────────────────────────
test('attachment upload endpoint is disabled and nothing is written', async () => {
  const before = fs.readdirSync(UPLOADS).length;
  const form = new FormData();
  form.append('attachments', new Blob([PNG], { type: 'image/png' }), 'x.png');
  const r = await call(api, 'POST', `${TX}/upload`, { token: T.a, form });
  assert.equal(r.status, 410);
  const other = await call(api, 'POST', `${TX}/upload`, { token: T.b, form });
  assert.ok([403, 404].includes(other.status));
  assert.equal(fs.readdirSync(UPLOADS).length, before);
});

test('existing attachments: kept, removable, but no new paths can be added', async () => {
  const create = await call(api, 'POST', TX, { token: T.a, body: { type: 'IN', amount: 5, date: '2026-12-01', attachments: ['/uploads/evil.html'] } });
  assert.equal(create.status, 201);
  assert.equal(create.json.transaction.attachments, null);
  const keep = `/uploads/${BILL}`;
  const base = { type: 'IN', amount: 100, date: '2026-12-01' };
  let r = await call(api, 'PATCH', `${TX}/txn_a1`, { token: T.a, body: { ...base, attachments: [keep, '/uploads/evil.html'] } });
  assert.equal(r.status, 200);
  assert.deepEqual(JSON.parse(r.json.transaction.attachments), [keep]);
  r = await call(api, 'PATCH', `${TX}/txn_a1`, { token: T.a, body: { ...base, attachments: null } });
  assert.equal(r.json.transaction.attachments, null, 'removal works');
});

test('uploaded files need login and access to the book; unsafe names are refused', async () => {
  assert.equal((await call(api, 'GET', `/uploads/${BILL}`)).status, 401);
  assert.equal((await call(api, 'GET', `/uploads/${BILL}`, { token: T.b })).status, 404);
  const ok = await call(api, 'GET', `/uploads/${BILL}`, { token: T.viewer });
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get('content-type'), 'image/png');
  assert.equal(ok.headers.get('x-content-type-options'), 'nosniff');
  for (const bad of ['..%2F.env', '%2e%2e%2fserver.js', '.env', 'a%5C..%5Cserver.js']) {
    const r = await call(api, 'GET', `/uploads/${bad}`, { token: T.a });
    assert.ok([400, 404].includes(r.status), bad);
    assert.ok(!r.text.includes('JWT_SECRET') && !r.text.includes('require('), 'no file contents leaked');
  }
});

test('logo upload: owner only, images checked by content and size, served only to members', async () => {
  const URL_ = '/api/businesses/biz_a/upload-logo';
  const up = (token, blob, name) => { const f = new FormData(); f.append('logo', blob, name); return call(api, 'POST', URL_, { token, form: f }); };
  const before = fs.readdirSync(UPLOADS).length;
  assert.equal((await up(T.b, new Blob([PNG], { type: 'image/png' }), 'a.png')).status, 403);
  assert.equal((await up(T.a, new Blob(['<script>alert(1)</script>'], { type: 'image/png' }), 'a.png')).status, 400, 'HTML disguised as PNG');
  assert.equal((await up(T.a, new Blob(['<svg onload="alert(1)"/>'], { type: 'image/svg+xml' }), 'a.svg')).status, 400, 'SVG');
  assert.equal((await up(T.a, new Blob([Buffer.concat([PNG, Buffer.alloc(3 * 1024 * 1024)])], { type: 'image/png' }), 'big.png')).status, 400, 'over 2 MB');
  assert.equal(fs.readdirSync(UPLOADS).length, before, 'rejected uploads write nothing');

  const good = await up(T.a, new Blob([PNG], { type: 'image/png' }), 'logo.html');
  assert.equal(good.status, 200);
  const logo = good.json.business.logo;
  assert.match(logo, /^\/uploads\/business-biz_a-\d+-[a-f0-9]{16}\.png$/, 'random name, extension from content');
  assert.equal((await call(api, 'GET', logo, { token: T.viewer })).status, 200, 'team member sees the logo');
  assert.equal((await call(api, 'GET', logo, { token: T.b })).status, 404);
  assert.equal((await call(api, 'PATCH', '/api/businesses/biz_a', { token: T.a, body: { logo: 'https://evil.example/x.png' } })).status, 400);
});

// ── 9. Transaction validation ──────────────────────────────
test('invalid amounts, dates and types are rejected on add, edit and import', async () => {
  const base = { type: 'OUT', amount: 10, date: '2026-12-01' };
  const bad = [
    { amount: 'abc' }, { amount: 'NaN' }, { amount: 'Infinity' }, { amount: -1 }, { amount: 0 }, { amount: '-5' },
    { amount: 1e40 }, { amount: 1.555 }, { amount: '12abc' }, { amount: '' }, { amount: null }, { amount: [5] }, { amount: { v: 5 } },
    { date: '2026-02-30' }, { date: 'hello' }, { date: '' }, { date: '1800-01-01' }, { type: 'X' }, { type: 'in' },
    { created_at: 'not a date' }, { remarks: 'x'.repeat(1001) }, { customFields: 'x' }, { party: { a: 1 } },
  ];
  for (const b of bad) {
    const body = { ...base, ...b };
    assert.equal((await call(api, 'POST', TX, { token: T.a, body })).status, 400, `POST ${JSON.stringify(b)}`);
    assert.equal((await call(api, 'PATCH', `${TX}/txn_a1`, { token: T.a, body })).status, 400, `PATCH ${JSON.stringify(b)}`);
  }
  const count = (await db.query("SELECT COUNT(*)::int c FROM transactions WHERE amount::text IN ('NaN','Infinity') OR amount <= 0")).rows[0].c;
  assert.equal(count, 0, 'no NaN, infinite or non-positive amounts stored');

  for (const amount of ['1500.50', 1500.5, 0.1 + 0.2, '7']) {
    const r = await call(api, 'POST', TX, { token: T.a, body: { ...base, amount } });
    assert.equal(r.status, 201, String(amount));
  }
  const bulk = await call(api, 'POST', `${TX}/bulk`, { token: T.a, body: { entries: [base, { ...base, amount: 'abc' }, { ...base, date: '2026-13-01' }, base] } });
  assert.equal(bulk.status, 200);
  assert.equal(bulk.json.imported, 2);
  assert.equal(bulk.json.failed, 2);
  assert.deepEqual(bulk.json.errors.map((e) => e.row), [2, 3]);
});

// ── 10. Normal use still works (regression) ────────────────
test('regression: owner flows for books, entries, parties, members and team', async () => {
  const a = T.a;
  const book = await call(api, 'POST', '/api/businesses/biz_a/cashbooks', { token: a, body: { name: 'Regression Book' } });
  assert.equal(book.status, 201);
  const id = book.json.cashbook.id;
  const base = `/api/businesses/biz_a/cashbooks/${id}`;
  assert.equal((await call(api, 'PATCH', base, { token: a, body: { name: 'Regression Book 2' } })).status, 200);
  const t = await call(api, 'POST', `${base}/transactions`, { token: a, body: { type: 'IN', amount: 250.75, date: '2026-12-03', remarks: 'ok', customFields: { Ref: 'A1' } } });
  assert.equal(t.status, 201);
  assert.equal(Number(t.json.transaction.amount), 250.75);
  assert.equal((await call(api, 'PATCH', `${base}/transactions/${t.json.transaction.id}`, { token: a, body: { type: 'OUT', amount: 20, date: '2026-12-03' } })).status, 200);
  const list = await call(api, 'GET', `${base}/transactions`, { token: a });
  assert.equal(list.json.my_role, 'Primary Admin');
  assert.equal(list.json.transactions.length, 1);
  assert.equal((await call(api, 'DELETE', `${base}/transactions/${t.json.transaction.id}`, { token: a })).status, 200);
  assert.equal((await call(api, 'POST', `${base}/parties`, { token: a, body: { name: 'Shop', partyType: 'Supplier' } })).status, 201);
  assert.equal((await call(api, 'POST', `${base}/members`, { token: a, body: { name: 'Viewer', email: 'viewer@test.local', role: 'Viewer' } })).status, 201);
  assert.equal((await call(api, 'GET', `${base}/members`, { token: T.viewer })).status, 200);
  assert.equal((await call(api, 'POST', `${base}/categories`, { token: a, body: { name: 'Rent' } })).status, 201);
  assert.equal((await call(api, 'GET', '/api/businesses/biz_a/cashbooks/summary', { token: a })).status, 200);
  const dup = await call(api, 'POST', `${base}/duplicate`, { token: a, body: { name: 'Copy', settings: { members: true, categories: true } } });
  assert.equal(dup.status, 201);
  const team = await call(api, 'POST', '/api/businesses/biz_a/team', { token: a, body: { name: 'New Person', email: 'new@test.local', role: 'Manager' } });
  assert.equal(team.status, 201);
  const mid = team.json.member.id;
  assert.equal((await call(api, 'PATCH', `/api/businesses/biz_a/team/${mid}`, { token: a, body: { role: 'Admin', reports_to: 'u_a' } })).status, 200);
  // Note: the Team page sends member ids (e.g. "owner_u_a"), which the reports_to
  // foreign key (→ users.id) rejects — a pre-existing defect, see SECURITY_FIXES.md.
  assert.equal((await call(api, 'POST', `/api/businesses/biz_a/team/${mid}/books`, { token: a, body: { bookId: id, role: 'Data Operator' } })).status, 201);
  assert.equal((await call(api, 'PATCH', `/api/businesses/biz_a/team/${mid}/books/${id}`, { token: a, body: { role: 'Viewer' } })).status, 200);
  assert.equal((await call(api, 'GET', `/api/businesses/biz_a/team/${mid}/books`, { token: a })).json.books.length, 1);
  assert.equal((await call(api, 'DELETE', `/api/businesses/biz_a/team/${mid}/books/${id}`, { token: a })).status, 200);
  assert.equal((await call(api, 'GET', '/api/users/lookup?email=viewer@test.local', { token: a })).json.found, true);
  assert.equal((await call(api, 'GET', `${base}/transactions/sample-csv`, { token: a })).status, 200);
  assert.equal((await call(api, 'DELETE', base, { token: a })).status, 200);
});

// ── 11. Database errors return a generic 500 and do not stop the server ──
test('a database error returns a generic 500 without details, and the server keeps running', async () => {
  await db.query('DROP TABLE parties CASCADE');
  const r = await call(api, 'GET', '/api/businesses/biz_a/cashbooks/book_a1/parties', { token: T.a });
  assert.equal(r.status, 500);
  assert.deepEqual(Object.keys(r.json), ['error']);
  assert.ok(!/relation|does not exist|SQL|column|syntax/i.test(r.json.error), r.json.error);
  noStack(r);
  const team = await call(api, 'GET', '/api/businesses/biz_a/team', { token: T.a });
  assert.ok(team.status === 200 || team.status === 500);
  assert.equal((await call(api, 'GET', '/api/health')).status, 200);
  assert.equal(api.exited, null);
});
