// Phase 2 – Google Sheets transaction storage tests.
//
//   npm run test:sheets      (from st.cashbook.backend; `npm test` runs all suites)
//
// No Google account or internet access is used: the API runs against
// tests/fakeSheets.js, a local imitation of the Sheets v4 REST API that can
// inject failures. A throw-away PostgreSQL database (cashbook_sheets_test) on
// the LOCAL server in .env holds made-up users and books and is dropped
// afterwards. All transactions are dummy data. Real customer data and the
// real spreadsheet are never touched.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const crypto = require('node:crypto');
const { Client } = require('pg');
const jwt = require('jsonwebtoken');
const { createFakeSheets } = require('./fakeSheets');
// Phase 3: rows are encrypted. One random key per test run, shared with the servers.
const ENC_KEY = crypto.randomBytes(32).toString('base64');
process.env.CASHBOOK_ENCRYPTION_KEY = ENC_KEY;
process.env.CASHBOOK_ENCRYPTION_KEY_ID = 'k1';
process.env.CASHBOOK_ENCRYPTION_PREVIOUS_KEYS = '';
require('../services/crypto/encryption').reload(process.env);
const { COLUMNS, COL, toRow, parseRow } = require('../services/sheets/schema');

const ROOT = path.join(__dirname, '..');
const DOTENV = fs.existsSync(path.join(ROOT, '.env')) ? require('dotenv').parse(fs.readFileSync(path.join(ROOT, '.env'))) : {};
const BASE_URL = process.env.TEST_DATABASE_ADMIN_URL || DOTENV.DATABASE_URL;
const TEST_DB = 'cashbook_sheets_test';
const SECRET = crypto.randomBytes(32).toString('hex');
const SHEET = 'Transactions';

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
const fakes = [];
const NO_GOOGLE = { GOOGLE_SERVICE_ACCOUNT_EMAIL: '', GOOGLE_PRIVATE_KEY: '', GOOGLE_SERVICE_ACCOUNT_KEY_FILE: '', GOOGLE_SHEETS_TEST_ROOT_URL: '', GOOGLE_CLIENT_ID: '', GOOGLE_CLIENT_SECRET: '', GOOGLE_REFRESH_TOKEN: '', GOOGLE_SHEETS_AUTH: '' };

async function startServer(port, env = {}) {
  assert.ok(await portFree(port), `port ${port} must be free`);
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: {
      ...process.env, ...NO_GOOGLE,
      PORT: String(port), NODE_ENV: 'test', DATABASE_URL: dbUrl(TEST_DB), JWT_SECRET: SECRET,
      ALLOW_DEMO_OTP: 'true', SMTP_USER: '', SMTP_PASS: '', TWILIO_ACCOUNT_SID: '', TRUST_PROXY: '1',
      TRANSACTION_STORE: 'sheets', GOOGLE_SHEET_NAME: SHEET,
      CASHBOOK_ENCRYPTION_KEY: ENC_KEY, CASHBOOK_ENCRYPTION_KEY_ID: 'k1', CASHBOOK_ENCRYPTION_PREVIOUS_KEYS: '',
      GOOGLE_SHEETS_TIMEOUT_MS: '1000', GOOGLE_SHEETS_MAX_RETRIES: '2', SHEETS_READ_TTL_MS: '1000',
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
const stopServer = async (srv) => {
  if (srv.exited !== null) return;
  const done = new Promise((r) => srv.child.once('exit', r));
  srv.child.kill();
  await done;
};

async function newFake(setup) {
  const fake = createFakeSheets();
  const url = await fake.listen();
  fakes.push(fake);
  if (setup) setup(fake);
  return { fake, url };
}

let ipCounter = 1;
const freshIp = () => `10.8.${Math.floor(ipCounter / 250)}.${(ipCounter++ % 250) + 1}`;

async function call(srv, method, url, { token, body, headers = {} } = {}) {
  const h = { 'X-Forwarded-For': freshIp(), ...headers };
  if (token) h.Authorization = `Bearer ${token}`;
  let payload;
  if (body !== undefined) { h['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
  const res = await fetch(srv.url + url, { method, headers: h, body: payload });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not json */ }
  return { status: res.status, json, text, headers: res.headers };
}

const sign = (userId) => jwt.sign({ userId }, SECRET, { expiresIn: '1h', algorithm: 'HS256', jwtid: crypto.randomUUID() });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const key = () => 'k-' + crypto.randomBytes(8).toString('hex');
const entry = (over = {}) => ({ type: 'IN', amount: 100, date: '2026-12-20', party: 'Dummy Party', remarks: 'dummy', category: null, payment_mode: 'Cash', ...over });
const GENERIC = /^(Transaction storage|Too many requests|Could not reach|We could not confirm)/;

// ── fixtures ───────────────────────────────────────────────
let api; let fake; let fakeUrl; let db;
const T = {};
const TX = (biz = 'biz_a', book = 'book_a1') => `/api/businesses/${biz}/cashbooks/${book}/transactions`;
const dataRows = () => fake.sheet(SHEET).rows.slice(1).filter((r) => r && r[0]);
const rowOf = (id) => dataRows().find((r) => r[0] === id);
// Decrypted view of a sheet row (what the backend sees).
const plainOf = (id) => { const p = parseRow(rowOf(id)); assert.ok(p.txn, `row ${id} decrypts`); return p.txn; };
const post = (body, k, who = 'a', url = TX()) => call(api, 'POST', url, { token: T[who], body, headers: k ? { 'Idempotency-Key': k } : {} });

before(async () => {
  const admin = new Client({ connectionString: BASE_URL });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${TEST_DB}`);
  await admin.query(`CREATE DATABASE ${TEST_DB}`);
  await admin.end();

  ({ fake, url: fakeUrl } = await newFake((f) => f.addSheet(SHEET, [COLUMNS.slice()])));
  api = await startServer(3960, { GOOGLE_SHEETS_TEST_ROOT_URL: fakeUrl, GOOGLE_SPREADSHEET_ID: fake.spreadsheetId });
  assert.equal(api.exited, null, api.log);

  db = new Client({ connectionString: dbUrl(TEST_DB) });
  await db.connect();
  const users = ['a', 'b', 'viewer', 'op', 'pending', 'revoked'];
  for (const [i, u] of users.entries()) {
    await db.query('INSERT INTO users (id, name, email, mobile) VALUES ($1,$2,$3,$4)', [`u_${u}`, `User ${u}`, `${u}@test.local`, `+9100000001${i}`]);
    T[u] = sign(`u_${u}`);
  }
  await db.query("INSERT INTO businesses (id, user_id, name) VALUES ('biz_a','u_a','Biz A'), ('biz_b','u_b','Biz B')");
  await db.query("INSERT INTO cashbooks (id, business_id, name) VALUES ('book_a1','biz_a','Book A1'), ('book_a2','biz_a','Book A2'), ('book_a3','biz_a','Book A3'), ('book_b1','biz_b','Book B1')");
  for (const [u, role, status] of [['viewer', 'Viewer', 'Accepted'], ['op', 'Data Operator', 'Accepted'], ['pending', 'Data Operator', 'Pending'], ['revoked', 'Data Operator', 'Revoked']]) {
    await db.query('INSERT INTO book_members (id, book_id, user_id, name, role, invite_status) VALUES ($1,$2,$3,$4,$5,$6)', [`bkm_${u}`, 'book_a1', `u_${u}`, u, role, status]);
  }
  await db.query("INSERT INTO categories (id, book_id, name) VALUES ('cat_a1','book_a1','Food')");
  // One entry created before the switch to Sheets: stays in PostgreSQL.
  await db.query("INSERT INTO transactions (id, book_id, type, amount, date, created_by) VALUES ('txn_legacy1','book_a1','OUT',40,'2026-12-01','u_a')");
});

after(async () => {
  for (const s of servers) if (s.exited === null) s.child.kill();
  await sleep(500);
  for (const f of fakes) await f.close();
  if (db) await db.end().catch(() => {});
  const admin = new Client({ connectionString: BASE_URL });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${TEST_DB} WITH (FORCE)`).catch(() => admin.query(`DROP DATABASE IF EXISTS ${TEST_DB}`));
  await admin.end();
});

// ── Configuration and connection ───────────────────────────

test('config: authenticates and verifies the spreadsheet, worksheet and header at startup', async () => {
  await sleep(300);
  assert.match(api.log, /Transaction storage: sheets/);
  assert.match(api.log, /"event":"ready"/);
  assert.match(api.log, /Google Sheets ready/);
  assert.ok(fake.calls.some((c) => c.op === 'meta'), 'spreadsheet metadata was read');
  assert.ok(!api.log.includes(fake.spreadsheetId), 'full spreadsheet ID never logged');
});

async function failingServer(port, env, label) {
  const srv = await startServer(port, env);
  assert.equal(srv.exited, null, `${label}: server must start\n${srv.log}`);
  const list = await call(srv, 'GET', TX(), { token: T.a });
  assert.equal(list.status, 503, `${label}: list → 503`);
  assert.match(list.json.error, GENERIC, `${label}: friendly message`);
  assert.equal(list.json.code, 'STORAGE_UNAVAILABLE');
  const add = await call(srv, 'POST', TX(), { token: T.a, body: entry(), headers: { 'Idempotency-Key': key() } });
  assert.equal(add.status, 503, `${label}: create → 503`);
  for (const r of [list, add]) assert.ok(!/fake error|PEM|private|stack|\.js:\d+|googleapis/i.test(r.text), `${label}: no internals: ${r.text}`);
  // Unrelated functionality keeps working
  assert.equal((await call(srv, 'GET', '/api/health')).status, 200);
  assert.equal((await call(srv, 'GET', '/api/businesses', { token: T.a })).status, 200, `${label}: businesses still work`);
  const books = await call(srv, 'GET', '/api/businesses/biz_a/cashbooks', { token: T.a });
  assert.equal(books.status, 200, `${label}: book list still opens`);
  assert.ok(books.json.cashbooks.every((b) => b.balance_unavailable === true && b.net_balance === null));
  assert.equal(srv.exited, null, `${label}: server still running`);
  await stopServer(srv);
  return srv;
}

test('config: missing credentials → server starts, transactions answer 503, everything else works', async () => {
  const srv = await failingServer(3962, { GOOGLE_SPREADSHEET_ID: 'TEST_SPREADSHEET_0123456789abcdef' }, 'missing credentials');
  assert.match(srv.log, /not configured: .*GOOGLE_SERVICE_ACCOUNT_EMAIL is not set.*GOOGLE_PRIVATE_KEY/);
});

test('config: invalid private key is detected before contacting Google', async () => {
  const srv = await failingServer(3963, {
    GOOGLE_SPREADSHEET_ID: 'TEST_SPREADSHEET_0123456789abcdef',
    GOOGLE_SERVICE_ACCOUNT_EMAIL: 'cashbook@test-project.iam.gserviceaccount.com',
    GOOGLE_PRIVATE_KEY: '-----BEGIN PRIVATE KEY-----\\nnot-a-real-key\\n-----END PRIVATE KEY-----',
  }, 'invalid key');
  assert.match(srv.log, /not a valid PEM key/);
  assert.ok(!srv.log.includes('not-a-real-key'), 'key material never logged');
});

test('config: invalid / unshared spreadsheet ID → 503 and "not_found" in the server log only', async () => {
  const { url } = await newFake((f) => f.addSheet(SHEET, [COLUMNS.slice()]));
  const srv = await failingServer(3964, { GOOGLE_SHEETS_TEST_ROOT_URL: url, GOOGLE_SPREADSHEET_ID: 'SOME_OTHER_SPREADSHEET_ID_0123456789' }, 'wrong id');
  assert.match(srv.log, /"kind":"not_found"/);
});

test('config: permission denied (spreadsheet not shared with the service account) → 503', async () => {
  const { fake: f, url } = await newFake((x) => x.addSheet(SHEET, [COLUMNS.slice()]));
  f.fail({ op: 'meta', mode: 403, times: 100 });
  const srv = await failingServer(3965, { GOOGLE_SHEETS_TEST_ROOT_URL: url, GOOGLE_SPREADSHEET_ID: f.spreadsheetId }, 'permission');
  assert.match(srv.log, /"kind":"permission"/);
});

test('config: credentials rejected by Google (401) → 503', async () => {
  const { fake: f, url } = await newFake((x) => x.addSheet(SHEET, [COLUMNS.slice()]));
  f.fail({ op: 'meta', mode: 401, times: 100 });
  const srv = await failingServer(3966, { GOOGLE_SHEETS_TEST_ROOT_URL: url, GOOGLE_SPREADSHEET_ID: f.spreadsheetId }, 'auth');
  assert.match(srv.log, /"kind":"auth"/);
});

test('config: worksheet missing, or header different → 503, nothing written', async () => {
  const { fake: f, url } = await newFake((x) => { x.addSheet('Other', [['x']]); x.addSheet('Wrong', [['a', 'b', 'c']]); });
  let srv = await failingServer(3967, { GOOGLE_SHEETS_TEST_ROOT_URL: url, GOOGLE_SPREADSHEET_ID: f.spreadsheetId, GOOGLE_SHEET_NAME: 'Missing' }, 'sheet missing');
  assert.match(srv.log, /"kind":"sheet_missing"/);
  srv = await failingServer(3968, { GOOGLE_SHEETS_TEST_ROOT_URL: url, GOOGLE_SPREADSHEET_ID: f.spreadsheetId, GOOGLE_SHEET_NAME: 'Wrong' }, 'header mismatch');
  assert.match(srv.log, /"kind":"header_mismatch"/);
  assert.deepEqual(f.sheet('Wrong').rows, [['a', 'b', 'c']], 'existing data untouched');
  assert.ok(!f.calls.some((c) => c.op === 'append' || c.op === 'batchUpdate'), 'no writes');
});

// ── CRUD ───────────────────────────────────────────────────

test('read: empty worksheet → empty list; legacy PostgreSQL entries are still listed', async () => {
  const empty = await call(api, 'GET', TX('biz_a', 'book_a2'), { token: T.a });
  assert.equal(empty.status, 200);
  assert.deepEqual(empty.json.transactions, []);
  const a1 = await call(api, 'GET', TX(), { token: T.a });
  assert.equal(a1.status, 200);
  assert.deepEqual(a1.json.transactions.map((t) => t.id), ['txn_legacy1']);
  assert.equal(a1.json.transactions[0].storage, 'postgres');
  assert.equal(a1.json.my_role, 'Primary Admin');
});

let created;
test('create: dummy transaction is written to the sheet and returned', async () => {
  const k = key();
  const r = await post(entry({ amount: '1500.50', remarks: 'dummy create', category: 'Food', customFields: { Ref: 'A-1' } }), k);
  assert.equal(r.status, 201, r.text);
  created = r.json.transaction;
  assert.match(created.id, /^gs_[0-9a-f]{32}$/);
  assert.equal(created.amount, 1500.5);
  assert.equal(created.book_id, 'book_a1');
  assert.equal(created.business_id, 'biz_a');
  assert.equal(created.storage, 'sheets');
  assert.equal(created.created_by, 'u_a');
  assert.equal(created.created_by_name, 'User a');
  assert.equal(created.version, 1);
  assert.deepEqual(created.customFields, { Ref: 'A-1' });
  assert.equal(created.request_hash, undefined, 'internal fields not returned');
  const row = rowOf(created.id);
  assert.ok(row, 'row is in the sheet');
  assert.equal(row[COL.book_id], 'book_a1');
  assert.equal(row[COL.status], 'active');
  assert.equal(plainOf(created.id).amount, 1500.5);
  assert.ok(!row.some((c) => String(c) === '1500.5'), 'amount not stored in plain text');
});

test('read: list merges sheet and PostgreSQL entries, newest first', async () => {
  const r = await call(api, 'GET', TX(), { token: T.a });
  assert.equal(r.status, 200);
  assert.deepEqual(r.json.transactions.map((t) => t.id), [created.id, 'txn_legacy1']);
  const paged = await call(api, 'GET', TX() + '?limit=1&offset=0', { token: T.a });
  assert.equal(paged.json.transactions.length, 1);
  assert.equal(paged.json.total, 2);
  assert.equal(paged.json.next_offset, 1);
  assert.equal((await call(api, 'GET', TX() + '?limit=0', { token: T.a })).status, 400);
});

test('update: PUT and PATCH change the same row, keep immutable fields, bump version and updated_at', async () => {
  const before = dataRows().length;
  await sleep(5);
  const put = await call(api, 'PUT', `${TX()}/${created.id}`, { token: T.op, body: { ...entry({ amount: 250, remarks: 'edited' }), created_by: 'u_b', book_id: 'book_b1', id: 'gs_x' } });
  assert.equal(put.status, 200, put.text);
  const t = put.json.transaction;
  assert.equal(t.id, created.id);
  assert.equal(t.amount, 250);
  assert.equal(t.remarks, 'edited');
  assert.equal(t.created_by, 'u_a', 'created_by is immutable');
  assert.equal(t.book_id, 'book_a1', 'book_id is immutable');
  assert.equal(t.updated_by, 'u_op');
  assert.equal(t.version, 2);
  assert.ok(t.updated_at > created.updated_at);
  assert.equal(t.created_at, created.created_at);
  const patch = await call(api, 'PATCH', `${TX()}/${created.id}`, { token: T.a, body: { ...entry({ amount: 300 }), version: 2 } });
  assert.equal(patch.status, 200, patch.text);
  assert.equal(patch.json.transaction.version, 3);
  assert.equal(dataRows().length, before, 'no row was added');
  assert.equal(plainOf(created.id).amount, 300);
});

test('update: stale version → 409, nothing changed', async () => {
  const r = await call(api, 'PATCH', `${TX()}/${created.id}`, { token: T.a, body: { ...entry({ amount: 999 }), version: 1 } });
  assert.equal(r.status, 409);
  assert.equal(r.json.code, 'VERSION_CONFLICT');
  assert.equal(plainOf(created.id).amount, 300);
  const viaHeader = await call(api, 'PATCH', `${TX()}/${created.id}`, { token: T.a, body: entry({ amount: 999 }), headers: { 'If-Match': '"2"' } });
  assert.equal(viaHeader.status, 409);
});

test('update/delete: non-existing or invalid IDs → 404 / 400', async () => {
  const missing = 'gs_' + '0'.repeat(32);
  assert.equal((await call(api, 'PATCH', `${TX()}/${missing}`, { token: T.a, body: entry() })).status, 404);
  assert.equal((await call(api, 'PUT', `${TX()}/${missing}`, { token: T.a, body: entry() })).status, 404);
  assert.equal((await call(api, 'DELETE', `${TX()}/${missing}`, { token: T.a })).status, 404);
  for (const bad of ['a%20b', 'x'.repeat(81), 'gs_%27%21A1']) {
    assert.equal((await call(api, 'PATCH', `${TX()}/${bad}`, { token: T.a, body: entry() })).status, 400, bad);
    assert.equal((await call(api, 'DELETE', `${TX()}/${bad}`, { token: T.a })).status, 400, bad);
  }
});

test('legacy PostgreSQL entries can still be edited in Sheets mode', async () => {
  const r = await call(api, 'PATCH', `${TX()}/txn_legacy1`, { token: T.a, body: entry({ type: 'OUT', amount: 45 }) });
  assert.equal(r.status, 200, r.text);
  const { rows } = await db.query("SELECT amount FROM transactions WHERE id='txn_legacy1'");
  assert.equal(Number(rows[0].amount), 45);
  assert.equal(rowOf('txn_legacy1'), undefined, 'not copied to the sheet (migration is Phase 6)');
});

test('delete: soft delete keeps the row (status=deleted); it disappears from lists', async () => {
  const r0 = await post(entry({ remarks: 'to delete' }), key());
  const id = r0.json.transaction.id;
  const before = dataRows().length;
  const del = await call(api, 'DELETE', `${TX()}/${id}`, { token: T.op });
  assert.equal(del.status, 200);
  assert.deepEqual(del.json, { success: true });
  const row = rowOf(id);
  assert.equal(row[COL.status], 'deleted');
  assert.equal(plainOf(id).deleted_by, 'u_op');
  assert.ok(row[COL.deleted_at], 'deleted_at set');
  assert.equal(dataRows().length, before, 'row kept for audit');
  const list = await call(api, 'GET', TX(), { token: T.a });
  assert.ok(!list.json.transactions.some((t) => t.id === id));
  assert.equal((await call(api, 'DELETE', `${TX()}/${id}`, { token: T.a })).status, 404, 'second delete → 404');
  assert.equal((await call(api, 'PATCH', `${TX()}/${id}`, { token: T.a, body: entry() })).status, 404, 'deleted entries cannot be edited');
});

test('rows moved by hand in the sheet: the right row is still found by ID; other rows untouched', async () => {
  const id = (await post(entry({ remarks: 'move me' }), key())).json.transaction.id;
  const rows = fake.sheet(SHEET).rows;
  rows.splice(1, 0, ['note typed by a person']); // someone inserts a row at the top
  const r = await call(api, 'PATCH', `${TX()}/${id}`, { token: T.a, body: entry({ amount: 77, remarks: 'moved ok' }) });
  assert.equal(r.status, 200, r.text);
  assert.equal(plainOf(id).amount, 77);
  assert.deepEqual(rows[1], ['note typed by a person'], 'inserted row untouched');
});

test('invalid or corrupted sheet rows are never shown as entries, and are reported', async () => {
  const rows = fake.sheet(SHEET).rows;
  const start = rows.length;
  rows.push(['gs_corrupt', 'biz_a', 'book_a1', 'SIDEWAYS', 'abc', 'not-a-date']);
  rows.push(['', '', '', '', '']);
  rows.push(['not an id!', 'x']);
  await sleep(1100);
  const r = await call(api, 'GET', TX(), { token: T.a });
  assert.equal(r.status, 200);
  assert.ok(!r.json.transactions.some((t) => t.id === 'gs_corrupt'));
  assert.equal(r.json.unreadable_entries, 1, 'the book reports one unreadable entry');
  assert.match(api.log, /"event":"rows_unreadable"/);
  assert.match(api.log, /"event":"rows_skipped"/);
  const books = await call(api, 'GET', '/api/businesses/biz_a/cashbooks', { token: T.a });
  const a1 = books.json.cashbooks.find((b) => b.id === 'book_a1');
  assert.equal(a1.balance_unavailable, true, 'no wrong balance while an entry is unreadable');
  assert.equal(a1.unreadable_entries, 1);
  rows.splice(start, 3);
  await sleep(1100);
  assert.equal((await call(api, 'GET', TX(), { token: T.a })).json.unreadable_entries, undefined);
});

test('bulk import goes to the sheet in one write; repeating it with the same key adds nothing', async () => {
  const k = key();
  const entries = [entry({ remarks: 'imp 1' }), { type: 'XX', amount: 1, date: '2026-12-01' }, entry({ type: 'OUT', amount: 20, remarks: 'imp 3' })];
  fake.resetCalls();
  const r = await call(api, 'POST', TX('biz_a', 'book_a3') + '/bulk', { token: T.a, body: { entries }, headers: { 'Idempotency-Key': k } });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.imported, 2);
  assert.equal(r.json.failed, 1);
  assert.equal(r.json.errors[0].row, 2);
  assert.equal(fake.calls.filter((c) => c.op === 'append').length, 1, 'one append for the whole import');
  const before = dataRows().length;
  const again = await call(api, 'POST', TX('biz_a', 'book_a3') + '/bulk', { token: T.a, body: { entries }, headers: { 'Idempotency-Key': k } });
  assert.equal(again.json.imported, 2);
  assert.equal(again.json.already_imported, 2);
  assert.equal(dataRows().length, before, 'no duplicate rows');
});

test('book list and summary include sheet entries', async () => {
  const books = await call(api, 'GET', '/api/businesses/biz_a/cashbooks', { token: T.a });
  assert.equal(books.status, 200);
  const a3 = books.json.cashbooks.find((b) => b.id === 'book_a3');
  assert.equal(a3.net_balance, 80);
  assert.equal(a3.transaction_count, '2');
  const sum = await call(api, 'GET', '/api/businesses/biz_a/cashbooks/summary?from=2026-12-01&to=2026-12-31', { token: T.a });
  assert.equal(sum.status, 200);
  const list = await call(api, 'GET', TX(), { token: T.a });
  const a1In = list.json.transactions.filter((t) => t.type === 'IN').reduce((s, t) => s + t.amount, 0);
  const a1Out = list.json.transactions.filter((t) => t.type === 'OUT').reduce((s, t) => s + t.amount, 0);
  assert.equal(sum.json.cashIn, Math.round((a1In + 100) * 100) / 100);
  assert.equal(sum.json.cashOut, Math.round((a1Out + 20) * 100) / 100);
});

test('renaming a category updates the sheet entries that use it', async () => {
  const id = (await post(entry({ category: 'Food', remarks: 'cat' }), key())).json.transaction.id;
  const other = (await post(entry({ category: 'Fuel', remarks: 'cat other' }), key())).json.transaction.id;
  const r = await call(api, 'PATCH', '/api/businesses/biz_a/cashbooks/book_a1/categories/cat_a1', { token: T.a, body: { name: 'Meals' } });
  assert.equal(r.status, 200, r.text);
  assert.equal(plainOf(id).category, 'Meals');
  assert.equal(plainOf(other).category, 'Fuel', 'other entries keep their own category');
});

test('deleting a book marks its sheet entries deleted (kept for audit)', async () => {
  const id = (await post(entry({ remarks: 'in a2' }), key(), 'a', TX('biz_a', 'book_a2'))).json.transaction.id;
  const r = await call(api, 'DELETE', '/api/businesses/biz_a/cashbooks/book_a2', { token: T.a });
  assert.equal(r.status, 200, r.text);
  assert.equal(rowOf(id)[COL.status], 'deleted');
  const { rows } = await db.query("SELECT id FROM cashbooks WHERE id='book_a2'");
  assert.equal(rows.length, 0);
});

// ── Duplicate prevention ───────────────────────────────────

test('repeated save with the same Idempotency-Key returns the same entry, no second row', async () => {
  const k = key();
  const first = await post(entry({ remarks: 'repeat' }), k);
  const second = await post(entry({ remarks: 'repeat' }), k);
  assert.equal(first.status, 201);
  assert.equal(second.status, 200);
  assert.equal(second.json.replayed, true);
  assert.equal(second.json.transaction.id, first.json.transaction.id);
  assert.equal(dataRows().filter((r) => r[0] === first.json.transaction.id).length, 1);
});

test('double-click Save (two simultaneous requests, same key) → exactly one row', async () => {
  const k = key();
  const [a, b] = await Promise.all([post(entry({ remarks: 'dbl' }), k), post(entry({ remarks: 'dbl' }), k)]);
  assert.deepEqual([a.status, b.status].sort(), [200, 201]);
  assert.equal(a.json.transaction.id, b.json.transaction.id);
  assert.equal(dataRows().filter((r) => r[0] === a.json.transaction.id).length, 1);
});

test('10 concurrent requests with the same key → 1 row; with different keys → 10 rows', async () => {
  const k = key();
  const before = dataRows().length;
  const same = await Promise.all(Array.from({ length: 10 }, () => post(entry({ remarks: 'conc same' }), k)));
  assert.equal(same.filter((r) => r.status === 201).length, 1);
  assert.equal(same.filter((r) => r.status === 200).length, 9);
  assert.equal(new Set(same.map((r) => r.json.transaction.id)).size, 1);
  assert.equal(dataRows().length, before + 1);
  const diff = await Promise.all(Array.from({ length: 10 }, (_, i) => post(entry({ remarks: `conc ${i}` }), key())));
  assert.ok(diff.every((r) => r.status === 201));
  assert.equal(new Set(diff.map((r) => r.json.transaction.id)).size, 10);
  assert.equal(dataRows().length, before + 11);
});

test('same key with different data → 409; another user or book with the same key → separate entries', async () => {
  const k = key();
  assert.equal((await post(entry({ amount: 10 }), k)).status, 201);
  const clash = await post(entry({ amount: 11 }), k);
  assert.equal(clash.status, 409);
  assert.equal(clash.json.code, 'IDEMPOTENCY_CONFLICT');
  const otherUser = await post(entry({ amount: 11 }), k, 'op');
  assert.equal(otherUser.status, 201, 'keys are scoped per user and book');
  assert.equal((await post(entry(), 'bad key!')).status, 400, 'malformed key rejected');
  assert.equal((await post(entry(), 'short')).status, 400);
});

test('network timeout AFTER Google saved the row → verified, reported as saved, no duplicate', async () => {
  fake.clearFaults();
  const k = key();
  const before = dataRows().length;
  fake.fail({ op: 'append', mode: 'applyThenTimeout' });
  const r = await post(entry({ remarks: 'timeout after write' }), k);
  assert.equal(r.status, 201, r.text);
  assert.equal(dataRows().length, before + 1);
  assert.match(api.log, /"event":"uncertain_append_confirmed"/);
});

test('connection drop before the row was saved → retried once, saved once', async () => {
  fake.clearFaults();
  const before = dataRows().length;
  fake.fail({ op: 'append', mode: 'reset' });
  const r = await post(entry({ remarks: 'reset before write' }), key());
  assert.equal(r.status, 201, r.text);
  assert.equal(dataRows().length, before + 1);
});

test('uncertain write that cannot be verified → 503 WRITE_UNCERTAIN; retry with the same key saves once', async () => {
  fake.clearFaults();
  const k = key();
  const before = dataRows().length;
  await call(api, 'GET', TX(), { token: T.a }); // fresh shared read, so the faults below hit the write path
  fake.fail({ op: 'append', mode: 'applyThenReset' });
  fake.fail({ op: 'get', mode: 'reset', times: 3 });
  const r = await post(entry({ remarks: 'uncertain' }), k);
  assert.equal(r.status, 503, r.text);
  assert.equal(r.json.code, 'WRITE_UNCERTAIN');
  assert.match(r.json.error, /will not be saved twice/);
  fake.clearFaults();
  const retry = await post(entry({ remarks: 'uncertain' }), k);
  assert.equal(retry.status, 200, retry.text);
  assert.equal(retry.json.replayed, true);
  assert.equal(dataRows().length, before + 1, 'exactly one row');
});

test('a rejected append (429) is never retried blindly; a later retry saves once', async () => {
  fake.clearFaults();
  const k = key();
  const before = dataRows().length;
  fake.resetCalls();
  fake.fail({ op: 'append', mode: 429 });
  const r = await post(entry({ remarks: 'rate limited write' }), k);
  assert.equal(r.status, 429);
  assert.equal(r.json.code, 'RATE_LIMITED');
  assert.ok(r.headers.get('retry-after'));
  assert.equal(fake.calls.filter((c) => c.op === 'append').length, 1, 'append attempted once');
  assert.equal(dataRows().length, before);
  assert.equal((await post(entry({ remarks: 'rate limited write' }), k)).status, 201);
  assert.equal(dataRows().length, before + 1);
});

test('backend restart: retrying with the same key after a restart does not duplicate', async () => {
  const k = key();
  const first = await post(entry({ remarks: 'before restart' }), k);
  assert.equal(first.status, 201);
  const before = dataRows().length;
  await stopServer(api);
  api = await startServer(3961, { GOOGLE_SHEETS_TEST_ROOT_URL: fakeUrl, GOOGLE_SPREADSHEET_ID: fake.spreadsheetId });
  const again = await post(entry({ remarks: 'before restart' }), k);
  assert.equal(again.status, 200, again.text);
  assert.equal(again.json.replayed, true);
  assert.equal(again.json.transaction.id, first.json.transaction.id);
  assert.equal(dataRows().length, before);
});

// ── Google API failure handling ────────────────────────────

test('rate limit on a read → retried with backoff, request succeeds', async () => {
  fake.clearFaults();
  await sleep(1100);
  fake.fail({ op: 'get', mode: 429 });
  const r = await call(api, 'GET', TX(), { token: T.a });
  assert.equal(r.status, 200, r.text);
});

test('Google unavailable (503) for longer → friendly 503, server keeps running, recovers afterwards', async () => {
  fake.clearFaults();
  await sleep(1100);
  fake.fail({ op: 'get', mode: 503, times: 10 });
  const r = await call(api, 'GET', TX(), { token: T.a });
  assert.equal(r.status, 503);
  assert.equal(r.json.code, 'STORAGE_UNAVAILABLE');
  assert.match(r.json.error, GENERIC);
  fake.clearFaults();
  assert.equal((await call(api, 'GET', TX(), { token: T.a })).status, 200, 'recovers');
});

test('internet disconnection (connections dropped) → 503 "Could not reach", no crash', async () => {
  fake.clearFaults();
  await sleep(1100);
  fake.fail({ op: '*', mode: 'reset', times: 10 });
  const r = await call(api, 'GET', TX(), { token: T.a });
  assert.equal(r.status, 503);
  assert.match(r.json.error, /Could not reach/);
  fake.clearFaults();
  assert.equal(api.exited, null);
});

test('request timeout → 503 "did not respond in time" within the time limit', async () => {
  fake.clearFaults();
  await sleep(1100);
  fake.fail({ op: 'get', mode: 'timeout', times: 10 });
  const started = Date.now();
  const r = await call(api, 'GET', TX(), { token: T.a });
  assert.equal(r.status, 503);
  assert.match(r.json.error, /did not respond in time/);
  assert.ok(Date.now() - started < 15000, 'bounded by timeout × retries');
  fake.clearFaults();
});

test('book list stays usable when Google is down; balances marked unavailable', async () => {
  fake.clearFaults();
  await sleep(1100);
  fake.fail({ op: 'get', mode: 503, times: 10 });
  const r = await call(api, 'GET', '/api/businesses/biz_a/cashbooks', { token: T.a });
  assert.equal(r.status, 200);
  assert.ok(r.json.cashbooks.every((b) => b.balance_unavailable && b.net_balance === null));
  fake.clearFaults();
});

test('failed rename of a category leaves PostgreSQL unchanged (sheet first)', async () => {
  fake.clearFaults();
  await db.query("INSERT INTO categories (id, book_id, name) VALUES ('cat_a9','book_a1','Travel')");
  await sleep(1100);
  fake.fail({ op: 'get', mode: 503, times: 10 });
  const r = await call(api, 'PATCH', '/api/businesses/biz_a/cashbooks/book_a1/categories/cat_a9', { token: T.a, body: { name: 'Trips' } });
  assert.equal(r.status, 503);
  fake.clearFaults();
  const { rows } = await db.query("SELECT name FROM categories WHERE id='cat_a9'");
  assert.equal(rows[0].name, 'Travel');
});

// ── Security ───────────────────────────────────────────────

test('unauthenticated requests → 401 (nested and /api/transactions routes)', async () => {
  for (const [m, u] of [['GET', TX()], ['POST', TX()], ['PUT', `${TX()}/${created.id}`], ['DELETE', `${TX()}/${created.id}`],
    ['GET', '/api/transactions?businessId=biz_a&bookId=book_a1'], ['POST', '/api/transactions?businessId=biz_a&bookId=book_a1']]) {
    assert.equal((await call(api, m, u, { body: m === 'GET' || m === 'DELETE' ? undefined : entry() })).status, 401, `${m} ${u}`);
  }
});

test('cross-business: B cannot list, create, edit or delete A\'s sheet entries', async () => {
  const rowBefore = JSON.stringify(rowOf(created.id));
  assert.equal((await call(api, 'GET', TX(), { token: T.b })).status, 403);
  assert.equal((await post(entry(), key(), 'b')).status, 403);
  assert.equal((await call(api, 'PATCH', `${TX()}/${created.id}`, { token: T.b, body: entry({ amount: 1 }) })).status, 403);
  assert.equal((await call(api, 'DELETE', `${TX()}/${created.id}`, { token: T.b })).status, 403);
  // B's own book in the URL with A's entry ID
  assert.equal((await call(api, 'PATCH', `${TX('biz_b', 'book_b1')}/${created.id}`, { token: T.b, body: entry({ amount: 1 }) })).status, 404);
  assert.equal((await call(api, 'DELETE', `${TX('biz_b', 'book_b1')}/${created.id}`, { token: T.b })).status, 404);
  // B's business with A's book
  assert.equal((await call(api, 'GET', TX('biz_b', 'book_a1'), { token: T.b })).status, 404);
  const own = await call(api, 'GET', TX('biz_b', 'book_b1'), { token: T.b });
  assert.equal(own.status, 200);
  assert.ok(!own.json.transactions.some((t) => t.book_id !== 'book_b1'), 'only own book entries');
  assert.equal(JSON.stringify(rowOf(created.id)), rowBefore, 'A\'s row unchanged');
});

test('roles: Viewer reads only; Data Operator writes; Pending and Revoked members get nothing', async () => {
  assert.equal((await call(api, 'GET', TX(), { token: T.viewer })).status, 200);
  assert.equal((await post(entry(), key(), 'viewer')).status, 403);
  assert.equal((await call(api, 'DELETE', `${TX()}/${created.id}`, { token: T.viewer })).status, 403);
  assert.equal((await post(entry({ remarks: 'by op' }), key(), 'op')).status, 201);
  for (const who of ['pending', 'revoked']) {
    assert.equal((await call(api, 'GET', TX(), { token: T[who] })).status, 403, who);
    assert.equal((await post(entry(), key(), who)).status, 403, who);
  }
});

test('/api/transactions routes use the same permission checks', async () => {
  const q = '?businessId=biz_a&bookId=book_a1';
  const list = await call(api, 'GET', '/api/transactions' + q, { token: T.a });
  assert.equal(list.status, 200);
  assert.ok(list.json.transactions.some((t) => t.id === created.id));
  const add = await call(api, 'POST', '/api/transactions' + q, { token: T.a, body: entry({ remarks: 'flat' }), headers: { 'Idempotency-Key': key() } });
  assert.equal(add.status, 201);
  const id = add.json.transaction.id;
  assert.equal((await call(api, 'PUT', `/api/transactions/${id}${q}`, { token: T.a, body: entry({ amount: 5 }) })).json.transaction.amount, 5);
  assert.equal((await call(api, 'DELETE', `/api/transactions/${id}${q}`, { token: T.a })).status, 200);
  assert.equal((await call(api, 'GET', '/api/transactions' + q, { token: T.b })).status, 403);
  assert.equal((await call(api, 'GET', '/api/transactions?businessId=biz_b&bookId=book_a1', { token: T.b })).status, 404);
  assert.equal((await call(api, 'GET', '/api/transactions', { token: T.a })).status, 400);
  assert.equal((await call(api, 'GET', '/api/transactions?businessId[]=x&bookId=book_a1', { token: T.a })).status, 400);
});

test('formula injection: text that looks like a formula is stored as plain text (RAW), never evaluated', async () => {
  const evil = { party: '=HYPERLINK("http://evil.test","click")', remarks: '+SUM(A1:A9)', category: '@cmd', payment_mode: '-2+3' };
  const r = await post(entry(evil), key());
  assert.equal(r.status, 201);
  const row = rowOf(r.json.transaction.id);
  const plain = plainOf(r.json.transaction.id);
  assert.equal(plain.party, evil.party);
  assert.equal(plain.remarks, evil.remarks);
  assert.equal(plain.category, evil.category);
  assert.equal(plain.payment_mode, evil.payment_mode);
  assert.ok(row.every((c) => !/^[=+@-]/.test(String(c))), 'no cell starts with a formula character (text is encrypted)');
  assert.deepEqual([...fake.inputOptions], ['RAW'], 'every write used valueInputOption=RAW');
  const back = (await call(api, 'GET', TX(), { token: T.a })).json.transactions.find((t) => t.id === r.json.transaction.id);
  assert.equal(back.party, evil.party);
  assert.ok(!api.log.includes('HYPERLINK'), 'cell values never logged');
});

test('users cannot choose the spreadsheet, worksheet or range', async () => {
  fake.resetCalls();
  await call(api, 'GET', TX() + '?spreadsheetId=EVIL_SPREADSHEET_0123456789&range=Other!A1:Z&sheet=Other', { token: T.a });
  await post({ ...entry(), spreadsheetId: 'EVIL_SPREADSHEET_0123456789', sheetName: 'Other', range: 'Other!A1' }, key());
  await sleep(1100);
  await call(api, 'GET', TX(), { token: T.a });
  assert.ok(fake.calls.length > 0);
  assert.ok(fake.calls.every((c) => c.id === fake.spreadsheetId), 'only the configured spreadsheet');
  assert.ok(fake.calls.every((c) => !c.range || c.range.startsWith(`'${SHEET}'!`)), 'only the configured worksheet');
});

test('invalid transaction data is rejected before anything is written', async () => {
  fake.resetCalls();
  for (const bad of [{ type: 'IN', amount: 'NaN', date: '2026-12-01' }, { type: 'IN', amount: -5, date: '2026-12-01' },
    { type: 'IN', amount: 5, date: '2026-02-30' }, { type: 'X', amount: 5, date: '2026-12-01' }, { type: 'IN', amount: 5, date: '2026-12-01', remarks: 'x'.repeat(1001) }]) {
    assert.equal((await post(bad, key())).status, 400, JSON.stringify(bad).slice(0, 60));
  }
  assert.ok(!fake.calls.some((c) => c.op === 'append'), 'nothing appended');
});

// ── Performance ────────────────────────────────────────────

test('performance: 5,000-row worksheet; 20 simultaneous list requests share one Google read', async () => {
  const rows = fake.sheet(SHEET).rows;
  const now = new Date().toISOString();
  for (let i = 0; i < 5000; i++) {
    rows.push(toRow({ id: `gs_perf${String(i).padStart(27, '0')}`, business_id: 'biz_b', book_id: 'book_b1', type: i % 3 ? 'IN' : 'OUT',
      amount: (i % 500) + 0.25, date: '2026-11-15', party: 'Perf', remarks: `dummy ${i}`, created_by: 'u_b', created_at: now, updated_at: now,
      version: 1, status: 'active' }));
  }
  await sleep(1100);
  fake.resetCalls();
  let t0 = Date.now();
  const one = await call(api, 'GET', TX('biz_b', 'book_b1'), { token: T.b });
  const listMs = Date.now() - t0;
  assert.equal(one.status, 200);
  assert.equal(one.json.transactions.length, 5000);
  await sleep(1100);
  fake.resetCalls();
  t0 = Date.now();
  const many = await Promise.all(Array.from({ length: 20 }, () => call(api, 'GET', TX('biz_b', 'book_b1'), { token: T.b })));
  const manyMs = Date.now() - t0;
  assert.ok(many.every((r) => r.status === 200));
  const reads = fake.calls.filter((c) => c.op === 'get').length;
  assert.ok(reads <= 2, `20 requests used ${reads} Google reads`);
  t0 = Date.now();
  const add = await post(entry({ remarks: 'perf add' }), key(), 'b', TX('biz_b', 'book_b1'));
  const addMs = Date.now() - t0;
  assert.equal(add.status, 201);
  console.log(`# perf: list 5000 rows ${listMs} ms; 20 parallel lists ${manyMs} ms using ${reads} Google read(s); create ${addMs} ms`);
});

// ── Phase 3: encryption ────────────────────────────────────

const SECRET_ENTRY = {
  type: 'IN', amount: 4321.09, date: '2026-12-21', party: 'Secret Party Ltd', remarks: 'Invoice 7788 private',
  category: 'SalaryX', payment_mode: 'BankX', customFields: { GSTIN: '29ABCDE1234F1Z5' },
};

test('phase 3: sensitive values are encrypted in the sheet and decrypted for authorised users', async () => {
  const r = await post(SECRET_ENTRY, key());
  assert.equal(r.status, 201, r.text);
  const row = rowOf(r.json.transaction.id);
  const cells = JSON.stringify(row);
  for (const secret of ['Secret Party', '7788', '4321', 'SalaryX', 'BankX', '29ABCDE', 'u_a', 'GSTIN']) {
    assert.ok(!cells.includes(secret), `"${secret}" must not be visible in the sheet`);
  }
  assert.match(row[COL.payload], /^v1\.k1\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]+$/);
  assert.equal(row.length, COLUMNS.length);
  const back = (await call(api, 'GET', TX(), { token: T.a })).json.transactions.find((t) => t.id === r.json.transaction.id);
  assert.equal(back.amount, 4321.09);
  assert.equal(back.party, 'Secret Party Ltd');
  assert.deepEqual(back.customFields, { GSTIN: '29ABCDE1234F1Z5' });
  assert.equal(back.payload, undefined, 'raw payload is never returned');
  // Update re-encrypts with a fresh IV; still nothing readable.
  const before = row[COL.payload];
  const u = await call(api, 'PATCH', `${TX()}/${back.id}`, { token: T.a, body: { ...SECRET_ENTRY, remarks: 'Updated secret 9911' } });
  assert.equal(u.status, 200, u.text);
  const after = rowOf(back.id);
  assert.notEqual(after[COL.payload], before);
  assert.ok(!JSON.stringify(after).includes('9911'));
  assert.equal(plainOf(back.id).remarks, 'Updated secret 9911');
  // Nothing sensitive in the server log either (audit lines included).
  // Numbers as whole words: random hex IDs in audit lines (gs_…7788…) are not amounts.
  const inLog = (v) => (/^[\d.]+$/.test(v) ? new RegExp(`(^|[^0-9a-f.])${v.replace('.', '\\.')}([^0-9a-f]|$)`).test(api.log) : api.log.includes(v));
  for (const secret of ['Secret Party', '7788', '4321.09', '9911', ENC_KEY]) assert.ok(!inLog(secret), `log must not contain ${secret}`);
});

test('phase 3: audit events for create, update, delete and failures (no amounts or text)', async () => {
  const id = (await post(entry({ remarks: 'audit me' }), key())).json.transaction.id;
  await call(api, 'PATCH', `${TX()}/${id}`, { token: T.a, body: entry({ remarks: 'audit 2' }) });
  await call(api, 'DELETE', `${TX()}/${id}`, { token: T.a });
  await call(api, 'DELETE', `${TX()}/${id}`, { token: T.a }); // second time: not found
  await sleep(200);
  const lines = api.log.split('\n').filter((l) => l.includes('"svc":"audit"')).map((l) => JSON.parse(l.slice(l.indexOf('{'))));
  const mine = lines.filter((l) => l.txn === id);
  assert.deepEqual(mine.map((l) => `${l.event}:${l.ok}`), ['txn.create:true', 'txn.update:true', 'txn.delete:true', 'txn.delete:false']);
  assert.ok(mine.every((l) => l.user === 'u_a' && l.business === 'biz_a' && l.book === 'book_a1' && l.store === 'sheets'));
  assert.equal(mine[3].code, 'NOT_FOUND');
  assert.ok(lines.every((l) => !('amount' in l) && !('remarks' in l) && !('party' in l)));
});

test('phase 3: hand-edited, copied or moved rows are detected, never shown, and cannot be changed', async () => {
  const x = (await post(entry({ remarks: 'row x' }), key())).json.transaction.id;
  const y = (await post(entry({ remarks: 'row y' }), key())).json.transaction.id;
  const rx = rowOf(x); const ry = rowOf(y);
  const saved = { x: rx.slice(), y: ry.slice() };
  const listA1 = async () => (await call(api, 'GET', TX(), { token: T.a })).json;

  // 1. Payload of x copied onto y → y fails authentication.
  ry[COL.payload] = rx[COL.payload];
  await sleep(1100);
  let l = await listA1();
  assert.ok(!l.transactions.some((t) => t.id === y), 'copied row not shown');
  assert.ok(l.transactions.some((t) => t.id === x), 'original still fine');
  assert.equal(l.unreadable_entries, 1);
  const edit = await call(api, 'PATCH', `${TX()}/${y}`, { token: T.a, body: entry({ remarks: 'try' }) });
  assert.equal(edit.status, 409);
  assert.equal(edit.json.code, 'ENTRY_UNREADABLE');
  assert.equal((await call(api, 'DELETE', `${TX()}/${y}`, { token: T.a })).status, 409);
  assert.match(api.log, /"event":"rows_unreadable".*"auth_failed"/);
  ry.splice(0, ry.length, ...saved.y);

  // 2. A plain cell edited by hand (status flipped, version changed) → detected.
  rx[COL.version] = 9;
  await sleep(1100);
  l = await listA1();
  assert.ok(!l.transactions.some((t) => t.id === x));
  assert.equal(l.unreadable_entries, 1);
  rx.splice(0, rx.length, ...saved.x);

  // 3. Row moved to another business's book by editing book_id/business_id → B never sees it.
  rx[COL.book_id] = 'book_b1'; rx[COL.business_id] = 'biz_b';
  await sleep(1100);
  const lb = (await call(api, 'GET', TX('biz_b', 'book_b1'), { token: T.b })).json;
  assert.ok(!lb.transactions.some((t) => t.id === x), 'B cannot read A\'s moved row');
  assert.equal(lb.unreadable_entries, 1);
  rx.splice(0, rx.length, ...saved.x);

  await sleep(1100);
  l = await listA1();
  assert.equal(l.unreadable_entries, undefined, 'all rows readable again');
  assert.ok(l.transactions.some((t) => t.id === x) && l.transactions.some((t) => t.id === y));
});

test('phase 3: summary (report) totals come from decrypted entries; flagged incomplete if one is unreadable', async () => {
  const url = '/api/businesses/biz_a/cashbooks/summary?from=2026-11-01&to=2026-11-30';
  const s0 = (await call(api, 'GET', url, { token: T.a })).json;
  const a = (await post(entry({ type: 'IN', amount: 250.5, date: '2026-11-10' }), key(), 'a', TX('biz_a', 'book_a3'))).json.transaction.id;
  await post(entry({ type: 'OUT', amount: 70.25, date: '2026-11-11' }), key(), 'a', TX('biz_a', 'book_a3'));
  await post(entry({ type: 'IN', amount: 999, date: '2026-10-31' }), key(), 'a', TX('biz_a', 'book_a3')); // outside range
  const s1 = (await call(api, 'GET', url, { token: T.a })).json;
  assert.equal(s1.cashIn, Math.round((s0.cashIn + 250.5) * 100) / 100);
  assert.equal(s1.cashOut, Math.round((s0.cashOut + 70.25) * 100) / 100);
  assert.equal(s1.netBalance, Math.round((s1.cashIn - s1.cashOut) * 100) / 100);
  assert.equal(s1.incomplete, undefined);
  const r = rowOf(a); const saved = r[COL.payload];
  r[COL.payload] = saved.slice(0, -4) + (saved.endsWith('AAAA') ? 'BBBB' : 'AAAA'); // tampered ciphertext
  await sleep(1100);
  const s2 = (await call(api, 'GET', url, { token: T.a })).json;
  assert.equal(s2.incomplete, true, 'never a silently wrong total');
  assert.equal(s2.unreadable_entries, 1);
  r[COL.payload] = saved;
  await sleep(1100);
  assert.equal((await call(api, 'GET', url, { token: T.a })).json.incomplete, undefined);
});

test('phase 3: missing or invalid encryption key → 503, nothing written, key never logged', async () => {
  const before = dataRows().length;
  const missing = await failingServer(3970, { GOOGLE_SHEETS_TEST_ROOT_URL: fakeUrl, GOOGLE_SPREADSHEET_ID: fake.spreadsheetId, CASHBOOK_ENCRYPTION_KEY: '' }, 'missing key');
  assert.match(missing.log, /CASHBOOK_ENCRYPTION_KEY is not set/);
  const shortKey = crypto.randomBytes(16).toString('base64');
  const invalid = await failingServer(3971, { GOOGLE_SHEETS_TEST_ROOT_URL: fakeUrl, GOOGLE_SPREADSHEET_ID: fake.spreadsheetId, CASHBOOK_ENCRYPTION_KEY: shortKey }, 'short key');
  assert.match(invalid.log, /must decode to exactly 32 bytes/);
  assert.ok(!invalid.log.includes(shortKey), 'key never logged');
  const same = await failingServer(3972, { GOOGLE_SHEETS_TEST_ROOT_URL: fakeUrl, GOOGLE_SPREADSHEET_ID: fake.spreadsheetId, CASHBOOK_ENCRYPTION_KEY: ENC_KEY, GOOGLE_CLIENT_SECRET: ENC_KEY }, 'key reused');
  assert.match(same.log, /must not be the same as GOOGLE_CLIENT_SECRET/);
  assert.equal(dataRows().length, before, 'nothing written without a valid key');
});

test('phase 3: wrong key → no entry shown as valid; key rotation keeps old entries readable', async () => {
  const oldId = (await post(entry({ remarks: 'written with k1' }), key())).json.transaction.id;

  // Wrong key: every sheet entry of the book is reported unreadable, none returned.
  const wrong = await startServer(3973, { GOOGLE_SHEETS_TEST_ROOT_URL: fakeUrl, GOOGLE_SPREADSHEET_ID: fake.spreadsheetId, CASHBOOK_ENCRYPTION_KEY: crypto.randomBytes(32).toString('base64') });
  const lw = await call(wrong, 'GET', TX(), { token: T.a });
  assert.equal(lw.status, 200);
  assert.ok(lw.json.transactions.every((t) => t.storage === 'postgres'), 'only PostgreSQL entries; no sheet entry passes as valid');
  assert.ok(lw.json.unreadable_entries > 0);
  assert.equal((await call(wrong, 'PATCH', `${TX()}/${oldId}`, { token: T.a, body: entry() })).json.code, 'ENTRY_UNREADABLE');
  await stopServer(wrong);

  // Rotation: new current key k2, old key k1 kept for reading.
  const k2 = crypto.randomBytes(32).toString('base64');
  const rot = await startServer(3974, {
    GOOGLE_SHEETS_TEST_ROOT_URL: fakeUrl, GOOGLE_SPREADSHEET_ID: fake.spreadsheetId,
    CASHBOOK_ENCRYPTION_KEY: k2, CASHBOOK_ENCRYPTION_KEY_ID: 'k2', CASHBOOK_ENCRYPTION_PREVIOUS_KEYS: `k1:${ENC_KEY}`,
  });
  const lr = await call(rot, 'GET', TX(), { token: T.a });
  assert.equal(lr.status, 200);
  assert.equal(lr.json.unreadable_entries, undefined, 'old k1 entries still readable after rotation');
  assert.ok(lr.json.transactions.some((t) => t.id === oldId));
  const newer = await call(rot, 'POST', TX(), { token: T.a, body: entry({ remarks: 'written with k2' }), headers: { 'Idempotency-Key': key() } });
  assert.equal(newer.status, 201);
  assert.match(rowOf(newer.json.transaction.id)[COL.payload], /^v1\.k2\./, 'new writes use the current key');
  await call(rot, 'PATCH', `${TX()}/${oldId}`, { token: T.a, body: entry({ remarks: 're-encrypted' }) });
  assert.match(rowOf(oldId)[COL.payload], /^v1\.k2\./, 'an edited old entry is re-encrypted with the current key');
  await stopServer(rot);

  // The main server (k1 only) cannot read k2 rows: reported, not shown. Then clean up the k2 rows.
  await sleep(1100);
  const lm = (await call(api, 'GET', TX(), { token: T.a })).json;
  assert.equal(lm.unreadable_entries, 2);
  assert.match(api.log, /"unknown_key"/);
  const rows = fake.sheet(SHEET).rows;
  for (const id of [oldId, newer.json.transaction.id]) rows.splice(rows.findIndex((r) => r[0] === id), 1);
  await sleep(1100);
  assert.equal((await call(api, 'GET', TX(), { token: T.a })).json.unreadable_entries, undefined);
});

test('phase 3: a worksheet with the old plain-text (v1) header is refused, never misread', async () => {
  const { LEGACY_V1_COLUMNS } = require('../services/sheets/schema');
  const { fake: f, url } = await newFake((x) => x.addSheet(SHEET, [LEGACY_V1_COLUMNS.slice(), ['gs_old', 'biz_a', 'book_a1', 'IN', 10, '2026-12-01']]));
  const srv = await failingServer(3975, { GOOGLE_SHEETS_TEST_ROOT_URL: url, GOOGLE_SPREADSHEET_ID: f.spreadsheetId }, 'legacy header');
  assert.match(srv.log, /old plain-text \(v1\) layout/);
});
