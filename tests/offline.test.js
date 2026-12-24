// Phase 4 backend tests: offline-queue key endpoint, idempotent PostgreSQL
// create, conflict-checked edits, and the rules a queued (replayed) request
// must still pass.
//
//   npm test   or   npm run test:offline
//
// Like the security tests it uses a throw-away LOCAL PostgreSQL database
// (cashbook_offline_test), made-up users and ports 3980-3983, and drops the
// database afterwards. Secrets are random per run.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const crypto = require('node:crypto');
const { Client } = require('pg');
const jwt = require('jsonwebtoken');

const ROOT = path.join(__dirname, '..');
const DOTENV = fs.existsSync(path.join(ROOT, '.env')) ? require('dotenv').parse(fs.readFileSync(path.join(ROOT, '.env'))) : {};
const BASE_URL = process.env.TEST_DATABASE_ADMIN_URL || DOTENV.DATABASE_URL;
const TEST_DB = 'cashbook_offline_test';
const SECRET = crypto.randomBytes(32).toString('hex');
const OFFLINE_SECRET = crypto.randomBytes(32).toString('base64');
const OLD_SECRET = crypto.randomBytes(32).toString('base64');
const ENC_KEY = crypto.randomBytes(32).toString('base64');

if (!BASE_URL || !/@(localhost|127\.0\.0\.1)(:\d+)?\//.test(BASE_URL)) {
  throw new Error('Tests need a LOCAL PostgreSQL in DATABASE_URL (or TEST_DATABASE_ADMIN_URL). Refusing to run against a remote server.');
}
const dbUrl = (name) => { const u = new URL(BASE_URL); u.pathname = '/' + name; return u.toString(); };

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
      ...process.env, PORT: String(port), NODE_ENV: 'test', DATABASE_URL: dbUrl(TEST_DB), JWT_SECRET: SECRET,
      SMTP_USER: '', SMTP_PASS: '', TWILIO_ACCOUNT_SID: '', CORS_ORIGINS: 'http://allowed.test', TRANSACTION_STORE: 'postgres',
      CASHBOOK_ENCRYPTION_KEY: ENC_KEY, CASHBOOK_OFFLINE_KEY_SECRET: OFFLINE_SECRET, CASHBOOK_OFFLINE_KEY_ID: 'o2',
      CASHBOOK_OFFLINE_PREVIOUS_SECRETS: `o1:${OLD_SECRET}`,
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

async function call(srv, method, url, { token, body, headers = {} } = {}) {
  const h = { ...headers };
  if (token) h.Authorization = `Bearer ${token}`;
  if (body !== undefined) h['Content-Type'] = 'application/json';
  const res = await fetch(srv.url + url, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not json */ }
  return { status: res.status, json, text, headers: res.headers };
}
const sign = (userId) => jwt.sign({ userId }, SECRET, { expiresIn: '1h', jwtid: crypto.randomUUID() });

let api, db;
const T = {};
const TX = '/api/businesses/biz_a/cashbooks/book_a1/transactions';
const DEV = 'dev_' + 'a'.repeat(20);
const entry = (o = {}) => ({ type: 'IN', amount: 250, date: '2026-12-20', remarks: 'dummy offline entry', ...o });

before(async () => {
  const admin = new Client({ connectionString: BASE_URL });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${TEST_DB}`);
  await admin.query(`CREATE DATABASE ${TEST_DB}`);
  await admin.end();
  api = await startServer(3980);
  assert.equal(api.exited, null, api.log);
  db = new Client({ connectionString: dbUrl(TEST_DB) });
  await db.connect();
  for (const u of ['a', 'b', 'viewer', 'op', 'revoked']) {
    await db.query('INSERT INTO users (id, name, email) VALUES ($1,$2,$3)', [`u_${u}`, `User ${u}`, `${u}@test.local`]);
    T[u] = sign(`u_${u}`);
  }
  await db.query("INSERT INTO businesses (id, user_id, name) VALUES ('biz_a','u_a','Biz A'), ('biz_b','u_b','Biz B')");
  await db.query("INSERT INTO cashbooks (id, business_id, name) VALUES ('book_a1','biz_a','Book A1'), ('book_b1','biz_b','Book B1')");
  for (const [u, role, status] of [['viewer', 'Viewer', 'Accepted'], ['op', 'Data Operator', 'Accepted'], ['revoked', 'Data Operator', 'Revoked']]) {
    await db.query('INSERT INTO book_members (id, book_id, user_id, name, role, invite_status) VALUES ($1,$2,$3,$4,$5,$6)', [`bkm_${u}`, 'book_a1', `u_${u}`, u, role, status]);
  }
});

after(async () => {
  for (const s of servers) if (s.exited === null) s.child.kill();
  await new Promise((r) => setTimeout(r, 500));
  if (db) await db.end().catch(() => {});
  const admin = new Client({ connectionString: BASE_URL });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${TEST_DB} WITH (FORCE)`).catch(() => admin.query(`DROP DATABASE IF EXISTS ${TEST_DB}`));
  await admin.end();
});

const countRows = async (where = "remarks LIKE 'dummy%'") => Number((await db.query(`SELECT COUNT(*) FROM transactions WHERE ${where}`)).rows[0].count);

// ── offline key endpoint ─────────────────────────────────────────────

test('offline key: needs login', async () => {
  const r = await call(api, 'POST', '/api/offline/key', { body: { deviceId: DEV } });
  assert.equal(r.status, 401);
});

test('offline key: rejects bad device IDs and key ID lists', async () => {
  for (const deviceId of [undefined, '', 'short', 'x'.repeat(65), 'has space in it 1234', 'a/b/c/d/e/f/g/h/i/j']) {
    const r = await call(api, 'POST', '/api/offline/key', { token: T.a, body: { deviceId } });
    assert.equal(r.status, 400, String(deviceId));
  }
  const bad = await call(api, 'POST', '/api/offline/key', { token: T.a, body: { deviceId: DEV, keyIds: ['ok', '../x'] } });
  assert.equal(bad.status, 400);
});

test('offline key: 32-byte key, never cached, same for the same user and device', async () => {
  const r1 = await call(api, 'POST', '/api/offline/key', { token: T.a, body: { deviceId: DEV } });
  assert.equal(r1.status, 200, r1.text);
  assert.equal(r1.headers.get('cache-control'), 'no-store');
  assert.equal(r1.json.current, 'o2');
  assert.equal(r1.json.keys.length, 1);
  assert.equal(Buffer.from(r1.json.keys[0].key, 'base64').length, 32);
  const r2 = await call(api, 'POST', '/api/offline/key', { token: sign('u_a'), body: { deviceId: DEV } });
  assert.equal(r2.json.keys[0].key, r1.json.keys[0].key, 'stable across logins, so the queue survives a restart');
});

test('offline key: differs per user and per device; is not the Phase 3 key', async () => {
  const get = async (tok, dev) => (await call(api, 'POST', '/api/offline/key', { token: tok, body: { deviceId: dev } })).json.keys[0].key;
  const a = await get(T.a, DEV);
  const b = await get(T.b, DEV);
  const a2 = await get(T.a, 'dev_' + 'b'.repeat(20));
  assert.notEqual(a, b, 'another user on the same browser gets a different key');
  assert.notEqual(a, a2, 'another device gets a different key');
  for (const k of [a, b, a2]) { assert.notEqual(k, ENC_KEY); assert.notEqual(k, OFFLINE_SECRET); }
});

test('offline key: old key IDs are served for queued entries after a rotation; unknown IDs ignored', async () => {
  const r = await call(api, 'POST', '/api/offline/key', { token: T.a, body: { deviceId: DEV, keyIds: ['o1', 'zz9'] } });
  assert.equal(r.status, 200);
  assert.deepEqual(r.json.keys.map((k) => k.id), ['o2', 'o1']);
  assert.notEqual(r.json.keys[0].key, r.json.keys[1].key);
});

test('offline key: keys never appear in the server log', async () => {
  const r = await call(api, 'POST', '/api/offline/key', { token: T.a, body: { deviceId: DEV } });
  assert.ok(!api.log.includes(r.json.keys[0].key));
  assert.ok(!api.log.includes(OFFLINE_SECRET));
});

test('offline key: without a valid secret the endpoint says 503 and the rest of the API keeps working', async () => {
  const s = await startServer(3981, { CASHBOOK_OFFLINE_KEY_SECRET: '' });
  const r = await call(s, 'POST', '/api/offline/key', { token: T.a, body: { deviceId: DEV } });
  assert.equal(r.status, 503);
  assert.equal(r.json.code, 'OFFLINE_UNAVAILABLE');
  const list = await call(s, 'GET', TX, { token: T.a });
  assert.equal(list.status, 200);
  // Reusing the Phase 3 key as the offline secret is refused.
  const same = await startServer(3982, { CASHBOOK_OFFLINE_KEY_SECRET: ENC_KEY });
  const r2 = await call(same, 'POST', '/api/offline/key', { token: T.a, body: { deviceId: DEV } });
  assert.equal(r2.status, 503);
  assert.match(same.log, /must not be the same as CASHBOOK_ENCRYPTION_KEY/);
  assert.ok(!same.log.includes(ENC_KEY));
});

// ── idempotent create (PostgreSQL) ────────────────────────────────────

test('create: same Idempotency-Key twice stores one entry and replays it', async () => {
  const key = 'op-' + crypto.randomUUID();
  const r1 = await call(api, 'POST', TX, { token: T.a, body: entry({ remarks: 'dummy replay' }), headers: { 'Idempotency-Key': key } });
  assert.equal(r1.status, 201, r1.text);
  const r2 = await call(api, 'POST', TX, { token: T.a, body: entry({ remarks: 'dummy replay' }), headers: { 'Idempotency-Key': key } });
  assert.equal(r2.status, 200, r2.text);
  assert.equal(r2.json.replayed, true);
  assert.equal(r2.json.transaction.id, r1.json.transaction.id);
  assert.equal(await countRows("remarks = 'dummy replay'"), 1);
});

test('create: 8 parallel requests with one key (double click, retry storm) store one entry', async () => {
  const key = 'op-' + crypto.randomUUID();
  const rs = await Promise.all(Array.from({ length: 8 }, () => call(api, 'POST', TX, { token: T.a, body: entry({ remarks: 'dummy parallel' }), headers: { 'Idempotency-Key': key } })));
  assert.ok(rs.every((r) => r.status === 201 || r.status === 200), rs.map((r) => r.status).join());
  assert.equal(rs.filter((r) => r.status === 201).length, 1);
  assert.equal(new Set(rs.map((r) => r.json.transaction.id)).size, 1);
  assert.equal(await countRows("remarks = 'dummy parallel'"), 1);
});

test('create: same key with different values is refused, different keys store two entries', async () => {
  const key = 'op-' + crypto.randomUUID();
  await call(api, 'POST', TX, { token: T.a, body: entry({ remarks: 'dummy k1' }), headers: { 'Idempotency-Key': key } });
  const clash = await call(api, 'POST', TX, { token: T.a, body: entry({ remarks: 'dummy k1', amount: 999 }), headers: { 'Idempotency-Key': key } });
  assert.equal(clash.status, 409);
  assert.equal(clash.json.code, 'IDEMPOTENCY_CONFLICT');
  await call(api, 'POST', TX, { token: T.a, body: entry({ remarks: 'dummy k1' }), headers: { 'Idempotency-Key': 'op-' + crypto.randomUUID() } });
  assert.equal(await countRows("remarks = 'dummy k1'"), 2);
});

test('create: one key in two books, or from two users, makes separate entries (keys are scoped)', async () => {
  await db.query("INSERT INTO cashbooks (id, business_id, name) VALUES ('book_a2','biz_a','Book A2') ON CONFLICT DO NOTHING");
  const key = 'op-' + crypto.randomUUID();
  const r1 = await call(api, 'POST', TX, { token: T.a, body: entry({ remarks: 'dummy scope' }), headers: { 'Idempotency-Key': key } });
  const r2 = await call(api, 'POST', '/api/businesses/biz_a/cashbooks/book_a2/transactions', { token: T.a, body: entry({ remarks: 'dummy scope' }), headers: { 'Idempotency-Key': key } });
  const r3 = await call(api, 'POST', TX, { token: T.op, body: entry({ remarks: 'dummy scope' }), headers: { 'Idempotency-Key': key } });
  assert.deepEqual([r1.status, r2.status, r3.status], [201, 201, 201]);
  assert.equal(new Set([r1.json.transaction.id, r2.json.transaction.id, r3.json.transaction.id]).size, 3);
});

test('create without a key still works (old clients)', async () => {
  const r = await call(api, 'POST', TX, { token: T.a, body: entry({ remarks: 'dummy nokey' }) });
  assert.equal(r.status, 201);
  assert.match(r.json.transaction.id, /^txn_/);
});

// ── replayed requests still pass every permission check ────────────────

test('queued requests: viewer, revoked member and other business are refused, nothing stored', async () => {
  const before = await countRows();
  const key = 'op-' + crypto.randomUUID();
  for (const tok of [T.viewer, T.revoked, T.b]) {
    const r = await call(api, 'POST', TX, { token: tok, body: entry({ remarks: 'dummy forbidden' }), headers: { 'Idempotency-Key': key } });
    assert.ok([403, 404].includes(r.status), `${r.status} ${r.text}`);
  }
  const cross = await call(api, 'POST', '/api/businesses/biz_b/cashbooks/book_b1/transactions', { token: T.a, body: entry({ remarks: 'dummy forbidden' }), headers: { 'Idempotency-Key': key } });
  assert.ok([403, 404].includes(cross.status));
  assert.equal(await countRows(), before);
});

test('queued requests: a replayed key cannot read another user\'s entry', async () => {
  const key = 'op-' + crypto.randomUUID();
  const mine = await call(api, 'POST', TX, { token: T.a, body: entry({ remarks: 'dummy private' }), headers: { 'Idempotency-Key': key } });
  const theirs = await call(api, 'POST', TX, { token: T.op, body: entry({ remarks: 'dummy private' }), headers: { 'Idempotency-Key': key } });
  assert.equal(theirs.status, 201, 'a new entry for u_op, not u_a\'s entry');
  assert.notEqual(theirs.json.transaction.id, mine.json.transaction.id);
});

// ── conflict-checked edits (PostgreSQL) ─────────────────────────────────

test('edit with expected values: applies when unchanged, 409 VERSION_CONFLICT when stale', async () => {
  const c = await call(api, 'POST', TX, { token: T.a, body: entry({ remarks: 'dummy cas', amount: 100 }), headers: { 'Idempotency-Key': 'op-' + crypto.randomUUID() } });
  const id = c.json.transaction.id;
  const base = entry({ remarks: 'dummy cas', amount: 100 });
  // Device 1 edits (based on what it saw) → ok.
  const ok = await call(api, 'PATCH', `${TX}/${id}`, { token: T.a, body: { ...entry({ remarks: 'dummy cas', amount: 150 }), expected: base } });
  assert.equal(ok.status, 200, ok.text);
  // Device 2 edits from the same old view → conflict, nothing changed.
  const stale = await call(api, 'PATCH', `${TX}/${id}`, { token: T.a, body: { ...entry({ remarks: 'dummy cas', amount: 900 }), expected: base } });
  assert.equal(stale.status, 409);
  assert.equal(stale.json.code, 'VERSION_CONFLICT');
  const row = (await db.query('SELECT amount FROM transactions WHERE id = $1', [id])).rows[0];
  assert.equal(Number(row.amount), 150, 'the newer amount is never silently overwritten');
});

test('edit: expected values with nulls and custom fields compare correctly', async () => {
  const body = entry({ remarks: null, party: 'P1', customFields: { Ref: 'A-1' } });
  const c = await call(api, 'POST', TX, { token: T.a, body: { ...body, remarks: 'dummy nulls' }, headers: { 'Idempotency-Key': 'op-' + crypto.randomUUID() } });
  const id = c.json.transaction.id;
  const seen = { ...body, remarks: 'dummy nulls' };
  const r = await call(api, 'PATCH', `${TX}/${id}`, { token: T.a, body: { ...seen, amount: 300, expected: seen } });
  assert.equal(r.status, 200, r.text);
  const bad = await call(api, 'PATCH', `${TX}/${id}`, { token: T.a, body: { ...seen, expected: { ...seen, customFields: { Ref: 'B-2' } } } });
  assert.equal(bad.status, 409);
});

test('edit: invalid expected values are rejected; without expected the old behaviour stays', async () => {
  const c = await call(api, 'POST', TX, { token: T.a, body: entry({ remarks: 'dummy plain' }) });
  const id = c.json.transaction.id;
  const bad = await call(api, 'PATCH', `${TX}/${id}`, { token: T.a, body: { ...entry(), expected: { type: 'X' } } });
  assert.equal(bad.status, 400);
  const plain = await call(api, 'PATCH', `${TX}/${id}`, { token: T.a, body: entry({ remarks: 'dummy plain', amount: 77 }) });
  assert.equal(plain.status, 200);
  const missing = await call(api, 'PATCH', `${TX}/txn_does_not_exist`, { token: T.a, body: { ...entry(), expected: entry() } });
  assert.equal(missing.status, 404, 'a missing entry is reported, never silently re-created');
});

test('delete is safe to repeat (a lost response is retried)', async () => {
  const c = await call(api, 'POST', TX, { token: T.a, body: entry({ remarks: 'dummy del' }) });
  const id = c.json.transaction.id;
  assert.equal((await call(api, 'DELETE', `${TX}/${id}`, { token: T.a })).status, 200);
  assert.equal((await call(api, 'DELETE', `${TX}/${id}`, { token: T.a })).status, 200);
  assert.equal(await countRows(`id = '${id}'`), 0);
});
