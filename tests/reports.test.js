// Phase 5 tests: daily report figures, PDF, Excel, email, scheduler, security.
//
//   npm test   or   npm run test:reports
//
// Part 1 needs nothing (pure functions). Part 2 starts real backend servers on
// a throw-away LOCAL PostgreSQL database (cashbook_reports_test, dropped
// afterwards), the fake Google Sheets API (tests/fakeSheets.js) and the "test"
// email provider, which writes messages to a temporary folder instead of
// sending them. No Google account, no SMTP server, dummy data only.
// Ports 3990-3993.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn, execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const crypto = require('node:crypto');
const { Client } = require('pg');
const jwt = require('jsonwebtoken');
const ExcelJS = require('exceljs');
const { createFakeSheets } = require('./fakeSheets');

const ENC_KEY = crypto.randomBytes(32).toString('base64');
const { COLUMNS, COL } = require('../services/sheets/schema');
const calc = require('../services/reports/calc');
const time = require('../services/reports/time');
const { renderPdf, cleanText } = require('../services/reports/pdf');
const { renderExcel } = require('../services/reports/excel');
const mailer = require('../services/reports/mailer');

const ROOT = path.join(__dirname, '..');
const DOTENV = fs.existsSync(path.join(ROOT, '.env')) ? require('dotenv').parse(fs.readFileSync(path.join(ROOT, '.env'))) : {};
const BASE_URL = process.env.TEST_DATABASE_ADMIN_URL || DOTENV.DATABASE_URL;
const TEST_DB = 'cashbook_reports_test';
const SECRET = crypto.randomBytes(32).toString('hex');
const SHEET = 'Transactions';
const WORK = fs.mkdtempSync(path.join(os.tmpdir(), 'cashbook-reports-test-'));
const OUTBOX = path.join(WORK, 'outbox');
const CONTROL = path.join(WORK, 'control.json');
const PDFTOTEXT = [process.env.PDFTOTEXT, 'C:/Program Files/Git/ucrt64/bin/pdftotext.exe', '/usr/bin/pdftotext'].find((p) => p && fs.existsSync(p));

if (!BASE_URL || !/@(localhost|127\.0\.0\.1)(:\d+)?\//.test(BASE_URL)) {
  throw new Error('Tests need a LOCAL PostgreSQL in DATABASE_URL (or TEST_DATABASE_ADMIN_URL). Refusing to run against a remote server.');
}
const dbUrl = (name) => { const u = new URL(BASE_URL); u.pathname = '/' + name; return u.toString(); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ════════════════ Part 1: pure functions ════════════════

const E = (over) => ({ id: crypto.randomUUID(), type: 'IN', amount: 10, date: '2026-12-24', created_at: '2026-12-24T05:00:00.000Z', ...over });

test('calc: income, expense, net, opening and closing per book and in total', () => {
  const r = calc.buildDaily({ date: '2026-12-24', books: [
    { id: 'b1', name: 'One', entries: [
      E({ type: 'IN', amount: 1000, date: '2026-12-23' }), E({ type: 'OUT', amount: 40, date: '2026-12-01' }),
      E({ type: 'IN', amount: 0.1 }), E({ type: 'IN', amount: 0.2 }), E({ type: 'OUT', amount: 250.75 }),
      E({ type: 'IN', amount: 500, date: '2026-12-25' }), // after the day: not counted
    ] },
    { id: 'b2', name: 'Two', entries: [E({ type: 'OUT', amount: 99.99 })] },
  ] });
  const [one, two] = r.books;
  assert.deepEqual([one.opening, one.cashIn, one.cashOut, one.net, one.closing, one.count], [96000, 30, 25075, -25045, 70955, 3]);
  assert.deepEqual([two.opening, two.cashIn, two.cashOut, two.closing, two.count], [0, 0, 9999, -9999, 1]);
  assert.deepEqual(r.totals, { opening: 96000, cashIn: 30, cashOut: 35074, net: -35044, closing: 60956, count: 4, unreadable: 0, invalid: 0 });
  assert.equal(calc.toRupees(r).totals.cashIn, 0.3, '0.1 + 0.2 is exactly 0.30 (paise, no float drift)');
});

test('calc: running balance is oldest first, entries counted once, invalid data excluded and counted', () => {
  const dup = E({ id: 'same', amount: 5 });
  const r = calc.buildDaily({ date: '2026-12-24', books: [{ id: 'b', name: 'B', unreadable: 2, entries: [
    E({ amount: 30, created_at: '2026-12-24T09:00:00Z', remarks: 'late' }),
    E({ amount: 10, created_at: '2026-12-24T08:00:00Z', remarks: 'early' }),
    dup, { ...dup }, // same entry twice: counted once
    E({ type: 'BAD' }), E({ amount: 'abc' }), E({ amount: -5 }), E({ date: '24-12-2026' }),
  ] }] });
  assert.deepEqual(r.entries.map((e) => e.balance), [500, 1500, 4500]);
  assert.deepEqual(r.entries.map((e) => e.remark), ['', 'early', 'late']);
  assert.equal(r.totals.count, 3);
  assert.equal(r.totals.invalid, 4);
  assert.equal(r.totals.unreadable, 2);
});

test('calc: payment-mode and category summaries; empty day; money formatting', () => {
  const r = calc.buildDaily({ date: '2026-12-24', books: [{ id: 'b', name: 'B', entries: [
    E({ payment_mode: 'Cash', category: 'Food', amount: 1 }), E({ payment_mode: 'Cash', type: 'OUT', amount: 3 }), E({ payment_mode: null, amount: 2 }),
  ] }] });
  assert.deepEqual(r.byMode.map((m) => [m.name, m.count, m.cashIn, m.cashOut, m.net]), [['Cash', 2, 100, 300, -200], ['No Payment Mode', 1, 200, 0, 200]]);
  assert.deepEqual(r.byCategory.map((c) => c.name), ['Food', 'No Category']);
  const empty = calc.buildDaily({ date: '2026-12-24', books: [{ id: 'b', name: 'B', entries: [] }] });
  assert.deepEqual(empty.totals, { opening: 0, cashIn: 0, cashOut: 0, net: 0, closing: 0, count: 0, unreadable: 0, invalid: 0 });
  assert.equal(calc.formatMoney(12345678950), '12,34,56,789.50');
  assert.equal(calc.formatMoney(-150), '-1.50');
  assert.equal(calc.formatMoney(0), '0.00');
});

test('time: business timezone, daylight saving, date validation', () => {
  const at = new Date('2026-12-24T20:00:00Z');
  assert.deepEqual(time.localParts(at, 'Asia/Kolkata'), { date: '2026-12-25', time: '01:30' });
  assert.deepEqual(time.localParts(at, 'America/Los_Angeles'), { date: '2026-12-24', time: '12:00' });
  // New York, 8 Mar 2026: clocks jump 02:00 → 03:00.
  assert.equal(time.localParts(new Date('2026-03-08T06:30:00Z'), 'America/New_York').time, '01:30');
  assert.equal(time.localParts(new Date('2026-03-08T07:30:00Z'), 'America/New_York').time, '03:30');
  assert.ok(time.isValidDate('2028-02-29'));
  for (const bad of ['2026-02-30', '2026-13-01', '24-12-2026', '', null, '2026-12-24T00:00']) assert.equal(time.isValidDate(bad), false, String(bad));
  assert.ok(time.isValidTimezone('Asia/Kolkata'));
  assert.equal(time.isValidTimezone('Mars/Base'), false);
  assert.ok(time.isValidTime('21:00'));
  assert.equal(time.isValidTime('24:00'), false);
});

const sampleReport = (n = 3, over = {}) => {
  const entries = Array.from({ length: n }, (_, i) => E({
    type: i % 3 ? 'OUT' : 'IN', amount: (i % 7) + 1.5, created_at: new Date(Date.UTC(2026, 11, 24, 4, i % 60, i % 59)).toISOString(),
    remarks: i === 1 ? '=HYPERLINK("http://evil.test","x")' : i % 5 ? `dummy remark ${i}` : 'A long dummy remark that wraps over more than one line in the remark column of the entries table',
    party: `Dummy Party ${i % 4}`, category: i % 2 ? 'Food' : null, payment_mode: i % 2 ? 'Cash' : 'Online', created_by_name: 'Tester',
  }));
  return { ...calc.buildDaily({ date: '2026-12-24', books: [{ id: 'b1', name: 'Dummy Book', entries }] }),
    business: { id: 'biz', name: 'Dummy Traders' }, timezone: 'Asia/Kolkata', generatedAt: '2026-12-24T15:30:00.000Z', includeDetails: true, ...over };
};
const pdfPages = (buf) => (buf.toString('latin1').match(/\/Type \/Page[^s]/g) || []).length;
const pdfText = (buf) => {
  if (!PDFTOTEXT) return null;
  const f = path.join(WORK, `p-${crypto.randomBytes(4).toString('hex')}.pdf`);
  fs.writeFileSync(f, buf);
  try { return execFileSync(PDFTOTEXT, ['-layout', f, '-'], { encoding: 'utf8' }); } finally { fs.rmSync(f, { force: true }); }
};

test('pdf: valid file, summary, multi-page with header repeated, page numbers, unsupported letters', async () => {
  const one = await renderPdf(sampleReport(3));
  assert.equal(one.subarray(0, 5).toString(), '%PDF-');
  assert.match(one.subarray(-8).toString(), /%%EOF/);
  assert.equal(pdfPages(one), 1);
  const big = await renderPdf(sampleReport(400));
  const pages = pdfPages(big);
  assert.ok(pages >= 5, `400 entries → several pages (got ${pages})`);
  const txt = pdfText(big);
  if (txt) {
    assert.match(txt, /Dummy Traders/);
    assert.match(txt, /Daily Report - 24 Dec 2026/);
    assert.match(txt, new RegExp(`Page ${pages} of ${pages}`));
    const headers = txt.split('\f').filter((p) => /Cash In\s+Cash Out\s+Balance\s+Entry By/.test(p)).length;
    assert.ok(headers >= pages - 1, `entry table header on every entry page (${headers}/${pages})`);
    assert.match(txt, /Confidential/);
  }
  assert.equal(cleanText(false)('हिंदी ₹ café'), '????? ? café');
  assert.equal(cleanText(true)('हिंदी ₹'), 'हिंदी ₹');
});

test('excel: sheets, headers, number formats, totals match, frozen header, filter, no formulas', async () => {
  const report = sampleReport(25);
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(await renderExcel(report));
  assert.deepEqual(wb.worksheets.map((w) => w.name), ['Daily Summary', 'Transactions']);
  const s = wb.getWorksheet('Daily Summary');
  const val = (label) => { let v; s.eachRow((r) => { if (r.getCell(1).value === label) v = r.getCell(2); }); return v; };
  assert.equal(val('Total cash in').value, calc.rupees(report.totals.cashIn));
  assert.equal(val('Total cash out').value, calc.rupees(report.totals.cashOut));
  assert.equal(val('Closing balance').value, calc.rupees(report.totals.closing));
  assert.match(val('Closing balance').numFmt, /#,##0\.00/);
  assert.equal(val('Entries').value, 25);
  const t = wb.getWorksheet('Transactions');
  assert.deepEqual(t.getRow(1).values.slice(1), ['Date', 'Time', 'Book', 'Remark', 'Party', 'Category', 'Payment Mode', 'Cash In', 'Cash Out', 'Balance', 'Entry By']);
  assert.ok(t.getRow(1).font.bold);
  assert.equal(t.views[0].state, 'frozen');
  assert.ok(t.autoFilter);
  assert.equal(t.rowCount, 26);
  let sumIn = 0; let sumOut = 0; let formulas = 0;
  t.eachRow((r, i) => {
    r.eachCell((c) => { if (c.type === ExcelJS.ValueType.Formula) formulas++; });
    if (i > 1) { sumIn += Math.round((r.getCell(8).value || 0) * 100); sumOut += Math.round((r.getCell(9).value || 0) * 100); }
  });
  assert.equal(formulas, 0, 'no formulas anywhere');
  assert.equal(sumIn, report.totals.cashIn);
  assert.equal(sumOut, report.totals.cashOut);
  assert.equal(t.getRow(3).getCell(4).value, '=HYPERLINK("http://evil.test","x")', 'remark kept as plain text');
  assert.ok(t.getRow(2).getCell(1).value instanceof Date);
  assert.match(t.getRow(2).getCell(8).numFmt || t.getColumn(8).numFmt || '', /#,##0\.00/);
  const summaryOnly = new ExcelJS.Workbook();
  await summaryOnly.xlsx.load(await renderExcel(sampleReport(5, { includeDetails: false })));
  assert.deepEqual(summaryOnly.worksheets.map((w) => w.name), ['Daily Summary']);
});

test('email: SMTP outcomes are classified; test provider refuses to run outside tests', () => {
  assert.deepEqual(['RECIPIENT_REJECTED', true], [mailer.classify({ responseCode: 550 }).code, mailer.classify({ responseCode: 550 }).permanent]);
  assert.equal(mailer.classify({ responseCode: 451 }).permanent, false);
  assert.equal(mailer.classify({ code: 'ETIMEDOUT' }).code, 'EMAIL_UNAVAILABLE');
  assert.equal(mailer.classify({ code: 'EAUTH' }).code, 'EMAIL_AUTH_FAILED');
  const saved = { p: process.env.REPORT_EMAIL_PROVIDER, n: process.env.NODE_ENV };
  process.env.REPORT_EMAIL_PROVIDER = 'test'; process.env.NODE_ENV = 'production';
  assert.equal(mailer.provider(), 'disabled');
  process.env.NODE_ENV = 'test';
  assert.equal(mailer.provider(), 'test');
  process.env.REPORT_EMAIL_PROVIDER = saved.p ?? ''; process.env.NODE_ENV = saved.n ?? '';
});

// ════════════════ Part 2: the running backend ════════════════

const portFree = (port) => new Promise((resolve) => {
  const s = net.connect(port, '127.0.0.1');
  s.once('connect', () => { s.destroy(); resolve(false); });
  s.once('error', () => resolve(true));
});
const NO_GOOGLE = { GOOGLE_SERVICE_ACCOUNT_EMAIL: '', GOOGLE_PRIVATE_KEY: '', GOOGLE_SERVICE_ACCOUNT_KEY_FILE: '', GOOGLE_CLIENT_ID: '', GOOGLE_CLIENT_SECRET: '', GOOGLE_REFRESH_TOKEN: '', GOOGLE_SHEETS_AUTH: '' };
const servers = [];
let fake; let fakeUrl; let db; let api;
const T = {};

async function startServer(port, env = {}) {
  assert.ok(await portFree(port), `port ${port} must be free`);
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: {
      ...process.env, ...NO_GOOGLE, PORT: String(port), NODE_ENV: 'test', DATABASE_URL: dbUrl(TEST_DB), JWT_SECRET: SECRET,
      SMTP_USER: '', SMTP_PASS: '', TWILIO_ACCOUNT_SID: '', TRUST_PROXY: '1',
      TRANSACTION_STORE: 'sheets', GOOGLE_SHEET_NAME: SHEET, GOOGLE_SHEETS_TEST_ROOT_URL: fakeUrl, GOOGLE_SPREADSHEET_ID: fake.spreadsheetId,
      CASHBOOK_ENCRYPTION_KEY: ENC_KEY, CASHBOOK_ENCRYPTION_KEY_ID: 'k1', CASHBOOK_ENCRYPTION_PREVIOUS_KEYS: '',
      GOOGLE_SHEETS_TIMEOUT_MS: '1000', GOOGLE_SHEETS_MAX_RETRIES: '1', SHEETS_READ_TTL_MS: '300',
      REPORT_EMAIL_PROVIDER: 'test', REPORT_EMAIL_TEST_OUTBOX: OUTBOX, REPORT_EMAIL_TEST_CONTROL: CONTROL,
      REPORT_SCHEDULER: 'off', REPORT_RETRY_DELAYS_MS: '800', REPORT_SCHEDULER_INTERVAL_MS: '400',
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
    if (srv.exited !== null) throw new Error('server exited:\n' + srv.log);
    try { if ((await fetch(srv.url + '/api/health')).ok) return srv; } catch { /* not up yet */ }
    await sleep(200);
  }
  throw new Error('server did not start:\n' + srv.log);
}
const stopServer = async (srv) => {
  if (srv.exited !== null) return;
  const done = new Promise((r) => srv.child.once('exit', r));
  srv.child.kill();
  await done;
};

let ip = 1;
async function call(srv, method, url, { token, body, headers = {}, raw = false } = {}) {
  const h = { 'X-Forwarded-For': `10.9.${Math.floor(ip / 250)}.${(ip++ % 250) + 1}`, ...headers };
  if (token) h.Authorization = `Bearer ${token}`;
  if (body !== undefined) h['Content-Type'] = 'application/json';
  const res = await fetch(srv.url + url, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
  if (raw) return { status: res.status, headers: res.headers, buf: Buffer.from(await res.arrayBuffer()) };
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not json */ }
  return { status: res.status, json, text, headers: res.headers };
}
const sign = (userId) => jwt.sign({ userId }, SECRET, { expiresIn: '1h', algorithm: 'HS256', jwtid: crypto.randomUUID() });
const R = (biz = 'biz_a') => `/api/businesses/${biz}/reports`;
const add = (book, e, who = 'a', biz = 'biz_a') => call(api, 'POST', `/api/businesses/${biz}/cashbooks/${book}/transactions`, {
  token: T[who], body: { party: null, remarks: null, category: null, payment_mode: 'Cash', ...e }, headers: { 'Idempotency-Key': 'k-' + crypto.randomBytes(8).toString('hex') },
});
const outbox = () => (fs.existsSync(OUTBOX) ? fs.readdirSync(OUTBOX).sort().map((f) => JSON.parse(fs.readFileSync(path.join(OUTBOX, f), 'utf8'))) : []);
const clearOutbox = () => fs.rmSync(OUTBOX, { recursive: true, force: true });
const control = (fail) => fs.writeFileSync(CONTROL, JSON.stringify({ fail }));
const waitFor = async (fn, ms = 8000) => { const end = Date.now() + ms; let v; while (Date.now() < end) { v = await fn(); if (v) return v; await sleep(150); } return v; };
const runs = async (where = "kind IN ('scheduled','manual')") => (await db.query(`SELECT * FROM report_runs WHERE ${where} ORDER BY created_at`)).rows;
const sendKey = () => 's-' + crypto.randomBytes(8).toString('hex');

before(async () => {
  const admin = new Client({ connectionString: BASE_URL });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${TEST_DB}`);
  await admin.query(`CREATE DATABASE ${TEST_DB}`);
  await admin.end();
  fake = createFakeSheets();
  fakeUrl = await fake.listen();
  fake.addSheet(SHEET, [COLUMNS.slice()]);
  control({});
  api = await startServer(3990);

  db = new Client({ connectionString: dbUrl(TEST_DB) });
  await db.connect();
  for (const [i, u] of ['a', 'b', 'c', 'viewer', 'team', 'teamnb', 'outsider', 'noaccess'].entries()) {
    await db.query('INSERT INTO users (id, name, email, mobile) VALUES ($1,$2,$3,$4)', [`u_${u}`, `User ${u}`, `${u}@test.local`, `+9100000002${i}`]);
    T[u] = sign(`u_${u}`);
  }
  await db.query("INSERT INTO businesses (id, user_id, name, email) VALUES ('biz_a','u_a','Dummy Traders <A>','office@biz-a.test'), ('biz_b','u_b','Biz B',NULL), ('biz_c','u_c','Biz C',NULL)");
  await db.query("INSERT INTO cashbooks (id, business_id, name) VALUES ('book_a1','biz_a','Main Book'), ('book_a2','biz_a','Second Book'), ('book_b1','biz_b','Book B1'), ('book_c1','biz_c','Big Book')");
  await db.query("INSERT INTO book_members (id, book_id, user_id, name, role, invite_status) VALUES ('bkm_v','book_a1','u_viewer','viewer','Viewer','Accepted'), ('bkm_t','book_a2','u_team','team','Viewer','Accepted')");
  await db.query(`INSERT INTO business_members (id, business_id, user_id, name, email, role, invite_status) VALUES
    ('bm_team','biz_a','u_team','Team','team@test.local','Employee','Accepted'),
    ('bm_teamnb','biz_a','u_teamnb','Team no books','teamnb@test.local','Employee','Accepted'),
    ('bm_pending','biz_a','u_noaccess','Pending','noaccess@test.local','Employee','Pending')`);
  // Entry from before the switch to Sheets: still in PostgreSQL, still counted.
  await db.query("INSERT INTO transactions (id, book_id, type, amount, date, created_by) VALUES ('txn_legacy1','book_a1','OUT',40,'2026-12-01','u_a')");

  for (const [book, e, who, biz] of [
    ['book_a1', { type: 'IN', amount: 1000, date: '2026-12-23' }],
    ['book_a1', { type: 'IN', amount: 0.1, date: '2026-12-24', remarks: '=1+1', party: 'Dummy Party', category: 'Food' }],
    ['book_a1', { type: 'IN', amount: 0.2, date: '2026-12-24', payment_mode: 'Online' }],
    ['book_a1', { type: 'OUT', amount: 250.75, date: '2026-12-24', category: 'Food', remarks: 'dummy secret remark' }],
    ['book_a2', { type: 'OUT', amount: 99.99, date: '2026-12-24', payment_mode: 'Online' }],
    ['book_a2', { type: 'IN', amount: 500, date: '2026-12-25' }],
    ['book_b1', { type: 'IN', amount: 7777, date: '2026-12-24', remarks: 'other business' }, 'b', 'biz_b'],
  ]) {
    const r = await add(book, e, who, biz);
    assert.equal(r.status, 201, r.text);
  }
  await sleep(350);
});

after(async () => {
  for (const s of servers) if (s.exited === null) s.child.kill();
  await sleep(400);
  if (fake) await fake.close();
  if (db) await db.end().catch(() => {});
  const admin = new Client({ connectionString: BASE_URL });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${TEST_DB} WITH (FORCE)`).catch(() => admin.query(`DROP DATABASE IF EXISTS ${TEST_DB}`));
  await admin.end();
  fs.rmSync(WORK, { recursive: true, force: true });
});

test('tables: report_settings and report_runs exist; no transaction data columns', async () => {
  const { rows } = await db.query("SELECT table_name, column_name FROM information_schema.columns WHERE table_name IN ('report_settings','report_runs')");
  const cols = rows.map((r) => r.column_name);
  assert.ok(cols.includes('idempotency_key') && cols.includes('recipients'));
  for (const c of ['amount', 'remarks', 'party', 'payload']) assert.ok(!cols.includes(c), `no ${c} column`);
});

test('summary: figures from Google Sheets (decrypted) + legacy PostgreSQL, matching the rules', async () => {
  const r = await call(api, 'GET', `${R()}/daily?date=2026-12-24`, { token: T.a });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.scope, 'all_books');
  assert.deepEqual(r.json.totals, { opening: 960, cashIn: 0.3, cashOut: 350.74, net: -350.44, closing: 609.56, count: 4, unreadable: 0, invalid: 0 });
  const [a1, a2] = r.json.books;
  assert.deepEqual([a1.name, a1.opening, a1.closing, a1.count], ['Main Book', 960, 709.55, 3]);
  assert.deepEqual([a2.name, a2.opening, a2.closing, a2.count], ['Second Book', 0, -99.99, 1]);
  assert.deepEqual(r.json.byMode.map((m) => [m.name, m.count, m.cashIn, m.cashOut]), [['Cash', 2, 0.1, 250.75], ['Online', 2, 0.2, 99.99]]);
  assert.ok(!JSON.stringify(r.json).includes('7777'), 'nothing from another business');
  const sheetText = JSON.stringify(fake.sheet(SHEET).rows);
  assert.ok(!sheetText.includes('dummy secret remark') && !sheetText.includes('250.75'), 'the sheet itself holds no plain values');
});

test('access: viewer sees only their book; others are refused; no login → 401', async () => {
  const v = await call(api, 'GET', `${R()}/daily?date=2026-12-24`, { token: T.viewer });
  assert.equal(v.status, 200, v.text);
  assert.equal(v.json.scope, 'my_books');
  assert.deepEqual(v.json.books.map((b) => b.name), ['Main Book']);
  assert.equal(v.json.totals.closing, 709.55);
  const team = await call(api, 'GET', `${R()}/daily?date=2026-12-24`, { token: T.teamnb });
  assert.equal(team.status, 403, 'team member without book access');
  assert.equal(team.json.code, 'NO_BOOKS');
  const tb = await call(api, 'GET', `${R()}/daily?date=2026-12-24`, { token: T.team });
  assert.deepEqual(tb.json.books.map((b) => b.name), ['Second Book'], 'team member: only their book');
  for (const who of ['b', 'outsider', 'noaccess']) assert.equal((await call(api, 'GET', `${R()}/daily?date=2026-12-24`, { token: T[who] })).status, 403, who);
  assert.equal((await call(api, 'GET', `${R()}/daily?date=2026-12-24`)).status, 401);
  assert.equal((await call(api, 'GET', `${R('biz_none')}/daily?date=2026-12-24`, { token: T.a })).status, 404);
  for (const url of ['/daily/pdf?date=2026-12-24', '/daily/excel?date=2026-12-24']) {
    assert.equal((await call(api, 'GET', R() + url, { token: T.b })).status, 403);
    assert.equal((await call(api, 'GET', R() + url)).status, 401);
  }
  for (const [m, url] of [['GET', '/history'], ['GET', '/settings'], ['PUT', '/settings'], ['POST', '/daily/send']]) {
    for (const who of ['viewer', 'team', 'b']) {
      const res = await call(api, m, R() + url, { token: T[who], body: m === 'GET' ? undefined : { enabled: false }, headers: { 'Idempotency-Key': sendKey() } });
      assert.equal(res.status, 403, `${who} ${m} ${url}`);
    }
  }
});

test('dates: invalid or out-of-range dates are rejected', async () => {
  for (const d of ['2026-02-30', 'abc', '', '2026-12-24T00:00', '3026-01-01', '1900-01-01']) {
    const r = await call(api, 'GET', `${R()}/daily?date=${encodeURIComponent(d)}`, { token: T.a });
    assert.equal(r.status, 400, d);
    assert.equal(r.json.code, 'INVALID_DATE');
  }
});

test('downloads: PDF and Excel for the right books, recorded in history, no temporary files', async () => {
  const tmpBefore = fs.readdirSync(os.tmpdir()).filter((f) => /Cashbook_Daily/i.test(f)).length;
  const uploadsBefore = fs.existsSync(path.join(ROOT, 'uploads')) ? fs.readdirSync(path.join(ROOT, 'uploads')).length : 0;
  const pdf = await call(api, 'GET', `${R()}/daily/pdf?date=2026-12-24`, { token: T.a, raw: true });
  assert.equal(pdf.status, 200);
  assert.equal(pdf.headers.get('content-type'), 'application/pdf');
  assert.match(pdf.headers.get('content-disposition'), /attachment; filename="Cashbook_Daily_Report_Dummy_Traders_A_2026-12-24\.pdf"/);
  assert.equal(pdf.headers.get('cache-control'), 'no-store');
  assert.equal(pdf.buf.subarray(0, 5).toString(), '%PDF-');
  const txt = pdfText(pdf.buf);
  if (txt) {
    for (const s of ['Dummy Traders <A>', 'Daily Report - 24 Dec 2026', '960.00', '609.56', '350.74', 'Main Book', 'Second Book', 'dummy secret remark']) assert.ok(txt.includes(s), `PDF shows ${s}`);
    assert.ok(!txt.includes('7777'));
  }
  const vx = await call(api, 'GET', `${R()}/daily/excel?date=2026-12-24`, { token: T.viewer, raw: true });
  assert.equal(vx.status, 200);
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(vx.buf);
  const t = wb.getWorksheet('Transactions');
  assert.equal(t.rowCount, 4, 'viewer: 3 entries of their book only');
  const books = new Set(); t.eachRow((r, i) => { if (i > 1) books.add(r.getCell(3).value); });
  assert.deepEqual([...books], ['Main Book']);
  let remark; t.eachRow((r) => { if (r.getCell(4).value === '=1+1') remark = r.getCell(4); });
  assert.ok(remark && remark.type !== ExcelJS.ValueType.Formula, '"=1+1" stays text');
  const summaryOnly = await call(api, 'GET', `${R()}/daily/excel?date=2026-12-24&details=0`, { token: T.a, raw: true });
  const wb2 = new ExcelJS.Workbook(); await wb2.xlsx.load(summaryOnly.buf);
  assert.deepEqual(wb2.worksheets.map((w) => w.name), ['Daily Summary']);
  const h = await call(api, 'GET', `${R()}/history`, { token: T.a });
  assert.ok(h.json.runs.filter((r) => r.kind === 'download').length >= 3);
  assert.ok(h.json.runs.every((r) => !('totals' in r) && !JSON.stringify(r).includes('609')), 'history holds no figures');
  assert.equal(fs.readdirSync(os.tmpdir()).filter((f) => /Cashbook_Daily/i.test(f)).length, tmpBefore, 'nothing in the temp folder');
  assert.equal(fs.existsSync(path.join(ROOT, 'uploads')) ? fs.readdirSync(path.join(ROOT, 'uploads')).length : 0, uploadsBefore, 'nothing in uploads');
});

test('large report: 600 entries → multi-page PDF, full Excel, one Sheets read', async () => {
  for (let i = 0; i < 2; i++) {
    const entries = Array.from({ length: 300 }, (_, j) => ({ type: j % 2 ? 'OUT' : 'IN', amount: 1 + (j % 9), date: '2026-12-22', remarks: `dummy bulk ${i}-${j}`, payment_mode: 'Cash' }));
    const r = await call(api, 'POST', '/api/businesses/biz_c/cashbooks/book_c1/transactions/bulk', { token: T.c, body: { entries }, headers: { 'Idempotency-Key': 'bulk-' + crypto.randomBytes(6).toString('hex') } });
    assert.equal(r.status, 200, r.text);
  }
  await sleep(350);
  const readsBefore = fake.calls.filter((c) => c.op === 'get').length;
  const t0 = Date.now();
  const pdf = await call(api, 'GET', `${R('biz_c')}/daily/pdf?date=2026-12-22`, { token: T.c, raw: true });
  const ms = Date.now() - t0;
  assert.equal(pdf.status, 200);
  assert.equal(fake.calls.filter((c) => c.op === 'get').length - readsBefore, 1, 'one worksheet read for the whole report');
  assert.ok(pdfPages(pdf.buf) >= 10, `pages: ${pdfPages(pdf.buf)}`);
  const x = await call(api, 'GET', `${R('biz_c')}/daily/excel?date=2026-12-22`, { token: T.c, raw: true });
  const wb = new ExcelJS.Workbook(); await wb.xlsx.load(x.buf);
  assert.equal(wb.getWorksheet('Transactions').rowCount, 601);
  console.log(`# 600-entry PDF built in ${ms} ms, ${pdf.buf.length} bytes; Excel ${x.buf.length} bytes`);
});

test('settings: validation, team-only recipients, owner only', async () => {
  const g = await call(api, 'GET', `${R()}/settings`, { token: T.a });
  assert.equal(g.status, 200);
  assert.deepEqual(g.json.settings, { enabled: false, reportTime: '21:00', timezone: 'Asia/Kolkata', format: 'pdf', recipients: [], includeDetails: true, updatedAt: null });
  assert.deepEqual(g.json.allowedRecipients.map((r) => [r.email, r.source]).sort(), [['a@test.local', 'owner'], ['office@biz-a.test', 'business'], ['team@test.local', 'team']]);
  assert.ok(g.json.allowedRecipients.every((r) => !('userId' in r)), 'no internal IDs in the answer');
  assert.equal(g.json.emailConfigured, true);
  const bad = async (body, code) => {
    const r = await call(api, 'PUT', `${R()}/settings`, { token: T.a, body });
    assert.equal(r.status, 400, JSON.stringify(body));
    if (code) assert.equal(r.json.code, code);
  };
  await bad({ recipients: ['outsider@test.local'] }, 'RECIPIENT_NOT_ALLOWED');
  await bad({ recipients: ['b@test.local'] }, 'RECIPIENT_NOT_ALLOWED'); // owner of another business
  await bad({ recipients: ['noaccess@test.local'] }, 'RECIPIENT_NOT_ALLOWED'); // invite still pending
  await bad({ recipients: ['teamnb@test.local'] }, 'RECIPIENT_NOT_ALLOWED'); // team member who can't open any book
  await bad({ recipients: ['not-an-email'] }, 'INVALID_RECIPIENT');
  await bad({ recipients: ['a@test.local\r\nBcc: x@evil.test'] }, 'INVALID_RECIPIENT');
  await bad({ recipients: Array.from({ length: 21 }, (_, i) => `x${i}@test.local`) });
  await bad({ reportTime: '25:00' }); await bad({ reportTime: '9pm' });
  await bad({ timezone: 'Mars/Base' }); await bad({ format: 'docx' }); await bad({ enabled: 'yes' });
  await bad({ enabled: true, recipients: [] }, 'NO_RECIPIENTS');
  const ok = await call(api, 'PUT', `${R()}/settings`, { token: T.a, body: { recipients: ['A@Test.Local', 'team@test.local', 'team@test.local'], format: 'both', reportTime: '20:30', timezone: 'Asia/Kolkata' } });
  assert.equal(ok.status, 200, ok.text);
  assert.deepEqual(ok.json.settings.recipients, ['a@test.local', 'team@test.local']);
  assert.equal(ok.json.settings.format, 'both');
});

test('manual send: correct subject and attachments, one message per recipient, no duplicates', async () => {
  clearOutbox(); control({});
  assert.equal((await call(api, 'POST', `${R()}/daily/send`, { token: T.a, body: { date: '2026-12-24' } })).status, 400, 'Idempotency-Key required');
  const key = sendKey();
  const r = await call(api, 'POST', `${R()}/daily/send`, { token: T.a, body: { date: '2026-12-24' }, headers: { 'Idempotency-Key': key } });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.run.emailStatus, 'sent');
  assert.equal(r.json.run.sentCount, 2);
  const mail = outbox();
  assert.deepEqual(mail.map((m) => m.to).sort(), ['a@test.local', 'team@test.local']);
  for (const m of mail) {
    assert.equal(m.subject, 'Cashbook Daily Report – Dummy Traders <A> – 24 Dec 2026');
    assert.deepEqual(m.attachments.map((a) => a.contentType), ['application/pdf', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet']);
    assert.equal(Buffer.from(m.attachments[0].base64, 'base64').subarray(0, 5).toString(), '%PDF-');
    assert.ok(m.html.includes('Dummy Traders &lt;A&gt;') && !m.html.includes('<A>'), 'business name escaped in HTML');
    const wb = new ExcelJS.Workbook(); await wb.xlsx.load(Buffer.from(m.attachments[1].base64, 'base64'));
    const booksIn = new Set(); wb.getWorksheet('Transactions').eachRow((r, i) => { if (i > 1) booksIn.add(r.getCell(3).value); });
    if (m.to === 'a@test.local') {
      assert.match(m.text, /Closing balance: 609\.56/);
      assert.deepEqual([...booksIn].sort(), ['Main Book', 'Second Book'], 'owner: all books');
    } else {
      assert.match(m.text, /Closing balance: -99\.99/);
      assert.deepEqual([...booksIn], ['Second Book'], 'team member: only the book they can open');
      const txt = pdfText(Buffer.from(m.attachments[0].base64, 'base64'));
      if (txt) assert.ok(!txt.includes('Main Book') && !txt.includes('dummy secret remark'), 'nothing from books they cannot open');
    }
  }
  // Double click / retried request: same key → same result, no new email.
  const again = await call(api, 'POST', `${R()}/daily/send`, { token: T.a, body: { date: '2026-12-24' }, headers: { 'Idempotency-Key': key } });
  assert.equal(again.status, 200);
  assert.equal(again.json.replayed, true);
  const [x, y] = await Promise.all([1, 2].map(() => call(api, 'POST', `${R()}/daily/send`, { token: T.a, body: { date: '2026-12-24' }, headers: { 'Idempotency-Key': key } })));
  assert.ok(x.json.replayed && y.json.replayed);
  assert.equal(outbox().length, 2, 'still only 2 emails');
  const conflict = await call(api, 'POST', `${R()}/daily/send`, { token: T.a, body: { date: '2026-12-23' }, headers: { 'Idempotency-Key': key } });
  assert.equal(conflict.status, 409);
  // Only PDF, one chosen recipient.
  clearOutbox();
  const one = await call(api, 'POST', `${R()}/daily/send`, { token: T.a, body: { date: '2026-12-24', format: 'pdf', recipients: ['team@test.local'] }, headers: { 'Idempotency-Key': sendKey() } });
  assert.equal(one.status, 200);
  assert.deepEqual(outbox().map((m) => [m.to, m.attachments.length, m.attachments[0].filename]), [['team@test.local', 1, 'Cashbook_Daily_Report_Dummy_Traders_A_2026-12-24.pdf']]);
  const out = await call(api, 'POST', `${R()}/daily/send`, { token: T.a, body: { date: '2026-12-24', recipients: ['outsider@test.local'] }, headers: { 'Idempotency-Key': sendKey() } });
  assert.equal(out.status, 400);
  assert.equal(out.json.code, 'RECIPIENT_NOT_ALLOWED');
});

test('manual send: one bad address does not block the others; temporary failure is retried later', async () => {
  clearOutbox(); control({ 'team@test.local': 'perm' });
  const p = await call(api, 'POST', `${R()}/daily/send`, { token: T.a, body: { date: '2026-12-24', format: 'pdf' }, headers: { 'Idempotency-Key': sendKey() } });
  assert.equal(p.status, 207);
  assert.equal(p.json.run.emailStatus, 'partial');
  assert.deepEqual(p.json.run.deliveries.map((d) => [d.to, d.status, d.code]), [['a@test.local', 'sent', null], ['team@test.local', 'rejected', 'RECIPIENT_REJECTED']]);
  assert.deepEqual(outbox().map((m) => m.to), ['a@test.local']);
  clearOutbox(); control({ '*': 'temp' });
  const t = await call(api, 'POST', `${R()}/daily/send`, { token: T.a, body: { date: '2026-12-24', format: 'pdf' }, headers: { 'Idempotency-Key': sendKey() } });
  assert.equal(t.status, 202);
  assert.equal(t.json.run.emailStatus, 'retry_wait');
  assert.ok(t.json.run.nextAttemptAt);
  assert.equal(outbox().length, 0);
  control({});
  // The scheduler (not running on this server) retries it: tested below.
  await db.query("UPDATE report_runs SET email_status = 'failed', next_attempt_at = NULL WHERE id = $1", [t.json.run.id]);
});

test('Sheets outage: report requests fail safely with a clear message', async () => {
  fake.fail({ op: '*', mode: 503, times: 20 });
  await sleep(350);
  const r = await call(api, 'GET', `${R()}/daily?date=2026-12-24`, { token: T.a });
  assert.equal(r.status, 503);
  assert.equal(r.json.code, 'STORAGE_UNAVAILABLE');
  assert.ok(!/stack|Error:|at /.test(r.text));
  fake.clearFaults?.();
  await sleep(1200);
});

test('scheduler: one report per business and day, in its timezone; survives restarts', async () => {
  fake.clearFaults?.();
  clearOutbox(); control({});
  await db.query("DELETE FROM report_runs WHERE kind = 'scheduled'"); // manual runs are all finished by now
  const tz = 'Pacific/Kiritimati'; // UTC+14: its "today" is often not the server's
  const s = await call(api, 'PUT', `${R()}/settings`, { token: T.a, body: { enabled: true, reportTime: '00:00', timezone: tz, format: 'both' } });
  assert.equal(s.status, 200, s.text);
  // Turned on after today's time: starts tomorrow, no surprise email now.
  const s1 = await startServer(3991, { REPORT_SCHEDULER: 'on' });
  await sleep(1500);
  assert.equal((await runs("kind = 'scheduled'")).length, 0);
  await db.query("UPDATE report_settings SET last_scheduled_date = NULL WHERE business_id = 'biz_a'");
  const done = await waitFor(async () => { const r = await runs("kind = 'scheduled'"); return r[0]?.email_status === 'sent' && r; });
  assert.ok(done, 'scheduled run sent');
  assert.equal(done.length, 1);
  assert.equal(done[0].report_date, time.localParts(new Date(), tz).date);
  assert.equal(done[0].idempotency_key, `scheduled:biz_a:${done[0].report_date}`);
  assert.deepEqual(outbox().map((m) => m.to).sort(), ['a@test.local', 'team@test.local']);
  assert.ok(outbox().every((m) => m.attachments.length === 2));
  // Restart: nothing is sent twice.
  await stopServer(s1);
  const s1b = await startServer(3991, { REPORT_SCHEDULER: 'on' });
  await sleep(1500);
  assert.equal((await runs("kind = 'scheduled'")).length, 1);
  assert.equal(outbox().length, 2);
  await stopServer(s1b);
});

test('scheduler: two backend instances at once still send each report once', async () => {
  clearOutbox();
  await db.query("DELETE FROM report_runs WHERE kind = 'scheduled'");
  await db.query("UPDATE report_settings SET last_scheduled_date = NULL WHERE business_id = 'biz_a'");
  const [x, y] = await Promise.all([startServer(3991, { REPORT_SCHEDULER: 'on' }), startServer(3992, { REPORT_SCHEDULER: 'on' })]);
  await waitFor(async () => (await runs("kind = 'scheduled'"))[0]?.email_status === 'sent');
  await sleep(1500);
  assert.equal((await runs("kind = 'scheduled'")).length, 1);
  assert.deepEqual(outbox().map((m) => m.to).sort(), ['a@test.local', 'team@test.local'], 'exactly one email per recipient');
  await Promise.all([stopServer(x), stopServer(y)]);
});

test('scheduler: temporary failure is retried, crash mid-send resumes, removed recipients are skipped', async () => {
  clearOutbox(); control({ '*': 'temp' });
  await db.query("DELETE FROM report_runs WHERE kind = 'scheduled'");
  await db.query("UPDATE report_settings SET last_scheduled_date = NULL WHERE business_id = 'biz_a'");
  const s = await startServer(3991, { REPORT_SCHEDULER: 'on' });
  const waiting = await waitFor(async () => { const r = (await runs("kind = 'scheduled'"))[0]; return r?.email_status === 'retry_wait' && r; });
  assert.ok(waiting, 'waiting for retry');
  assert.equal(outbox().length, 0);
  control({});
  const sent = await waitFor(async () => { const r = (await runs("kind = 'scheduled'"))[0]; return r?.email_status === 'sent' && r; });
  assert.ok(sent, 'sent on retry');
  assert.ok(Number(sent.attempts) >= 2);
  assert.equal(outbox().length, 2);

  // A server stopped half-way: owner already got it, team did not; lease expired.
  clearOutbox();
  const past = new Date(Date.now() - 60000).toISOString();
  await db.query(
    `INSERT INTO report_runs (id, business_id, report_date, kind, idempotency_key, format, email_status, recipient_count, deliveries, attempts, locked_until, locked_by, created_at, updated_at)
     VALUES ('rpt_crash','biz_a','2026-12-24','scheduled','scheduled:biz_a:2026-12-24','pdf','sending',3,$1,1,$2,'dead-server',$2,$2)`,
    [JSON.stringify([{ to: 'a@test.local', status: 'sent' }, { to: 'team@test.local', status: 'pending' }, { to: 'outsider@test.local', status: 'pending' }]), past]
  );
  const resumed = await waitFor(async () => { const r = (await runs("id = 'rpt_crash'"))[0]; return ['sent', 'partial'].includes(r?.email_status) && r; });
  assert.ok(resumed, 'resumed');
  assert.deepEqual(outbox().map((m) => m.to), ['team@test.local'], 'only the recipient still missing; never the outsider');
  assert.deepEqual(JSON.parse(resumed.deliveries).map((d) => d.status), ['sent', 'sent', 'not_allowed']);
  assert.equal(resumed.email_status, 'partial');
  await stopServer(s);
});

test('history: owner sees generation and delivery status without figures', async () => {
  const h = await call(api, 'GET', `${R()}/history?limit=100`, { token: T.a });
  assert.equal(h.status, 200);
  const kinds = new Set(h.json.runs.map((r) => r.kind));
  assert.ok(kinds.has('download') && kinds.has('manual') && kinds.has('scheduled'));
  const sched = h.json.runs.find((r) => r.id === 'rpt_crash');
  assert.equal(sched.emailStatus, 'partial');
  assert.equal(sched.generationStatus, 'generated');
});

test('unreadable rows: a tampered Sheet row is never counted, and the report says so', async () => {
  const r = await add('book_a2', { type: 'IN', amount: 5000, date: '2026-12-24' });
  assert.equal(r.status, 201);
  const row = fake.sheet(SHEET).rows.find((x) => x[0] === r.json.transaction.id);
  const p = row[COL.payload];
  row[COL.payload] = p.slice(0, -6) + (p.slice(-6, -5) === 'A' ? 'B' : 'A') + p.slice(-5);
  await sleep(400);
  const s = await call(api, 'GET', `${R()}/daily?date=2026-12-24`, { token: T.a });
  assert.equal(s.status, 200);
  assert.equal(s.json.totals.cashIn, 0.3, 'the 5000 is not included');
  assert.equal(s.json.totals.unreadable, 1);
  const pdf = await call(api, 'GET', `${R()}/daily/pdf?date=2026-12-24`, { token: T.a, raw: true });
  assert.equal(pdf.headers.get('x-report-unreadable'), '1');
  const txt = pdfText(pdf.buf);
  if (txt) assert.match(txt, /1 entry could not be read securely and are NOT included/);
});

test('postgres mode: reports work the same from PostgreSQL', async () => {
  const pg = await startServer(3993, { TRANSACTION_STORE: 'postgres' });
  const r = await call(pg, 'GET', `${R()}/daily?date=2026-12-01`, { token: T.a });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual([r.json.totals.cashOut, r.json.totals.count, r.json.totals.closing], [40, 1, -40]);
  await stopServer(pg);
});

test('logs: no amounts, remarks, party names, full emails or keys in any server log', async () => {
  const logs = servers.map((s) => s.log).join('\n');
  assert.match(logs, /"event":"report\.email"/);
  for (const secret of ['dummy secret remark', 'Dummy Party', '250.75', '609.56', '7777', 'team@test.local', 'a@test.local', 'office@biz-a.test', ENC_KEY]) {
    assert.ok(!logs.includes(secret), `log must not contain ${secret}`);
  }
});
