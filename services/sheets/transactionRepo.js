// Transaction repository on Google Sheets.
//
// Consistency model (Google Sheets has no unique constraints or transactions):
//
// 1. One writer queue. Every write, and every worksheet read that refreshes
//    the shared view, runs one at a time through `exclusive`. Within this
//    process that makes "check, then write" safe. It does NOT coordinate
//    several backend instances: run a single instance (see docs).
// 2. Stable IDs. A transaction's ID comes from the client's Idempotency-Key
//    (hash of user + book + key). Repeating a request with the same key finds
//    the same ID already in the sheet and returns it instead of appending.
//    Because the sheet itself is the record, this survives restarts.
// 3. Uncertain writes. If an append times out or the connection drops, the
//    rows may or may not have been written. The ID column is read again
//    before anything is retried; only missing rows are appended.
// 4. Rows are found by ID, never trusted by number: the target row is re-read
//    and its ID checked right before it is overwritten. The app never deletes
//    rows (soft delete), so row numbers only move if a person edits the sheet.
// 5. Shared read. One worksheet read is shared by all requests for at most
//    SHEETS_READ_TTL_MS (memory only, never stored), and is updated in place
//    after every confirmed write.
const crypto = require('node:crypto');
const client = require('./client');
const { SheetsError, classify, UNCERTAIN_WRITE } = require('./errors');
const { COLUMNS, LAST_COL, LEGACY_V1_COLUMNS, parseRow, toRow, trimRow } = require('./schema');

const DATA_RANGE = `A2:${LAST_COL}`;
const MAX_APPEND_ATTEMPTS = 3;
const UPDATE_CHUNK = 200; // ranges per batchUpdate call

// ── writer queue ───────────────────────────────────────────────────
let tail = Promise.resolve();
function exclusive(fn) {
  const run = tail.then(fn, fn);
  tail = run.catch(() => {});
  return run;
}

// ── readiness: spreadsheet reachable, worksheet present, header correct ─
let ready = null;          // { ok: true } once verified
let lastFailure = null;    // { err, at }
const FAILURE_HOLD_MS = 15000;

async function verifyStructure() {
  const cfg = client.config();
  const meta = await client.getMeta();
  const sheet = (meta.sheets || []).find((s) => s.properties?.title === cfg.sheetName);
  if (!sheet) throw new SheetsError('sheet_missing', 'worksheet not found');
  const header = trimRow((await client.getValues('A1:ZZ1'))[0] || []);
  if (header.length === 0) throw new SheetsError('header_mismatch', 'worksheet has no header; run npm run sheets:setup');
  const same = COLUMNS.every((c, i) => String(header[i] ?? '').trim() === c) && header.length === COLUMNS.length;
  const legacy = LEGACY_V1_COLUMNS.every((c, i) => String(header[i] ?? '').trim() === c);
  if (legacy) throw new SheetsError('header_mismatch', 'worksheet uses the old plain-text (v1) layout; run npm run sheets:setup');
  if (!same) throw new SheetsError('header_mismatch', 'worksheet header does not match the expected columns');
  return { title: meta.properties?.title, sheetId: sheet.properties.sheetId };
}

async function ensureReady() {
  if (ready) return;
  const cfg = client.config();
  if (!cfg.useSheets) throw new SheetsError('config', 'TRANSACTION_STORE is not "sheets"');
  if (!cfg.ok) throw new SheetsError('config', cfg.problems.join('; '));
  if (lastFailure && Date.now() - lastFailure.at < FAILURE_HOLD_MS) throw lastFailure.err;
  try {
    await verifyStructure();
    ready = { ok: true };
    lastFailure = null;
    client.log('info', 'ready', { spreadsheet: cfg.masked.spreadsheetId, sheet: cfg.sheetName });
  } catch (raw) {
    const err = classify(raw);
    lastFailure = { err, at: Date.now() };
    client.log('error', 'not_ready', { kind: err.kind, detail: err.message.replace(/^sheets \w+: ?/, '') });
    throw err;
  }
}

// Errors that mean the setup is broken, not just a bad moment.
const SETUP_KINDS = new Set(['auth', 'permission', 'not_found', 'sheet_missing', 'header_mismatch', 'config']);
function noteFailure(err) {
  if (SETUP_KINDS.has(err.kind)) { ready = null; lastFailure = { err, at: Date.now() }; }
}

// ── shared worksheet view ──────────────────────────────────────────
let snap = null; // { rows: [{ row, txn }], byId: Map, fetchedAt, invalid, unreadable: Map(bookId → [{ id, row }]) }
let lastUnreadableLog = '';

function buildSnapshot(values) {
  const rows = [];
  const byId = new Map();
  const unreadable = new Map();
  const unreadableById = new Map(); // id → book_id (plain cell)
  const reasons = {};
  let invalid = 0;
  let dupes = 0;
  values.forEach((vals, i) => {
    const parsed = parseRow(vals);
    if (parsed.empty) return;
    if (parsed.invalid) { invalid++; return; }
    if (parsed.unreadable) {
      // Never shown as an entry, never silently dropped: counted per book and
      // reported to users of that book and in the server log.
      if (!unreadable.has(parsed.bookId)) unreadable.set(parsed.bookId, []);
      unreadable.get(parsed.bookId).push({ id: parsed.id, row: i + 2 });
      if (!unreadableById.has(parsed.id)) unreadableById.set(parsed.id, parsed.bookId);
      reasons[parsed.reason] = (reasons[parsed.reason] || 0) + 1;
      return;
    }
    const entry = { row: i + 2, txn: parsed.txn };
    if (byId.has(entry.txn.id)) { dupes++; return; } // first row with an ID wins
    byId.set(entry.txn.id, entry);
    rows.push(entry);
  });
  if (invalid || dupes) client.log('warn', 'rows_skipped', { invalid, duplicateIds: dupes });
  const total = [...unreadable.values()].reduce((n, l) => n + l.length, 0);
  const signature = JSON.stringify(reasons);
  if (total && signature !== lastUnreadableLog) {
    // IDs and row numbers only: never cell contents.
    const sample = [...unreadable.values()].flat().slice(0, 20);
    client.log('error', 'rows_unreadable', { count: total, reasons, sample });
  }
  lastUnreadableLog = total ? signature : '';
  return { rows, byId, unreadable, unreadableById, fetchedAt: Date.now(), invalid, lastRow: values.length + 1 };
}

async function readAll() {
  const values = await client.getValues(DATA_RANGE);
  snap = buildSnapshot(values);
  return snap;
}

// Inside the queue only.
async function view({ fresh = false } = {}) {
  const ttl = client.config().readTtlMs;
  if (!fresh && snap && ttl > 0 && Date.now() - snap.fetchedAt < ttl) return snap;
  return readAll();
}

function install(row, txn) {
  if (!snap) return;
  const existing = snap.byId.get(txn.id);
  if (existing) { existing.txn = txn; existing.row = row; return; }
  const entry = { row, txn };
  snap.byId.set(txn.id, entry);
  snap.rows.push(entry);
  snap.lastRow = Math.max(snap.lastRow || 1, row);
}

function invalidate() { snap = null; }

// Read-only access for request handlers. Concurrent callers share one read.
async function withView(fn) {
  await ensureReady();
  try {
    return await exclusive(async () => fn(await view()));
  } catch (raw) {
    const err = classify(raw);
    noteFailure(err);
    throw err;
  }
}

// ── helpers ────────────────────────────────────────────────────────
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
const nowIso = () => new Date().toISOString();

function deriveId(userId, bookId, key) {
  if (!key) return 'gs_' + crypto.randomBytes(16).toString('hex');
  return 'gs_' + sha256(`${userId}\n${bookId}\n${key}`).slice(0, 32);
}

function requestHash(bookId, e) {
  return sha256(JSON.stringify([bookId, e.type, e.amount, e.date, e.party ?? null, e.remarks ?? null,
    e.category ?? null, e.payment_mode ?? null, e.customFields ?? null, e.created_at ?? null]));
}

const isoOrNow = (v) => {
  if (!v) return nowIso();
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? nowIso() : d.toISOString();
};

function rowFromRange(updatedRange) {
  const m = /!A(\d+)(?::|$)/.exec(updatedRange || '');
  return m ? parseInt(m[1], 10) : null;
}

async function idColumn() {
  const values = await client.getValues(`A2:A`);
  const map = new Map();
  values.forEach((v, i) => { const id = v?.[0]; if (id && !map.has(String(id))) map.set(String(id), i + 2); });
  return map;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Append rows whose IDs are not in the sheet yet. On an uncertain failure,
// read the ID column to see which rows arrived, and only retry the rest.
async function appendConfirmed(items) {
  let pending = items;
  const placed = new Map(); // id -> row
  // Encrypt first: a key problem must fail before anything is sent.
  const encrypted = new Map(items.map((it) => [it.txn.id, toRow(it.txn)]));
  for (let attempt = 1; pending.length; attempt++) {
    try {
      const res = await client.append(`A1:${LAST_COL}`, pending.map((it) => encrypted.get(it.txn.id)));
      const first = rowFromRange(res?.updates?.updatedRange);
      if (first && res?.updates?.updatedRows === pending.length) {
        pending.forEach((it, i) => placed.set(it.txn.id, first + i));
      } else {
        // Written, but the response did not say where: look the rows up.
        const ids = await idColumn();
        pending.forEach((it) => placed.set(it.txn.id, ids.get(it.txn.id) || null));
      }
      return placed;
    } catch (raw) {
      const err = classify(raw);
      if (!UNCERTAIN_WRITE.has(err.kind)) throw err; // definite failure: nothing was written
      client.log('warn', 'uncertain_append', { kind: err.kind, rows: pending.length, attempt });
      let ids;
      try { ids = await idColumn(); }
      catch (verifyRaw) {
        invalidate();
        throw new SheetsError('uncertain', `could not verify append (${classify(verifyRaw).kind})`);
      }
      const landed = pending.filter((it) => ids.has(it.txn.id));
      landed.forEach((it) => placed.set(it.txn.id, ids.get(it.txn.id)));
      pending = pending.filter((it) => !ids.has(it.txn.id));
      if (landed.length) client.log('info', 'uncertain_append_confirmed', { rows: landed.length });
      if (!pending.length) return placed;
      if (attempt >= MAX_APPEND_ATTEMPTS) {
        invalidate();
        throw new SheetsError('uncertain', 'append not confirmed after retries');
      }
      await sleep(500 * 2 ** attempt);
    }
  }
  return placed;
}

const UNREADABLE_MSG = 'This entry could not be read securely and cannot be changed. Please contact support.';

// Re-read one row and make sure it is still the transaction we expect.
// An unreadable row of the SAME book → ENTRY_UNREADABLE (409); of another book → not found.
async function lockRow(id, bookId) {
  let entry = snap?.byId.get(id);
  for (let pass = 0; pass < 2; pass++) {
    if (!entry) {
      await view({ fresh: true });
      entry = snap.byId.get(id);
      if (!entry) {
        if (snap.unreadableById?.get(id) === bookId) throw conflict('ENTRY_UNREADABLE', UNREADABLE_MSG);
        return null;
      }
    }
    const [vals] = await client.getValues(`A${entry.row}:${LAST_COL}${entry.row}`);
    const parsed = parseRow(vals || []);
    if (parsed.txn && parsed.txn.id === id) return { row: entry.row, txn: parsed.txn };
    if (parsed.unreadable && parsed.id === id) {
      invalidate();
      if (parsed.bookId === bookId) throw conflict('ENTRY_UNREADABLE', UNREADABLE_MSG);
      return null;
    }
    entry = null; // the row moved (someone edited the sheet): find it again
  }
  return null;
}

async function writeRow(row, txn) {
  const values = [toRow(txn)]; // encrypt before sending
  try {
    await client.batchUpdate([{ range: `A${row}:${LAST_COL}${row}`, values }]);
  } catch (raw) {
    const err = classify(raw);
    if (!UNCERTAIN_WRITE.has(err.kind)) throw err;
    // Overwrites are repeatable; check whether the last one landed.
    try {
      const [vals] = await client.getValues(`A${row}:${LAST_COL}${row}`);
      const back = parseRow(vals || []).txn;
      if (back && back.id === txn.id && back.version === txn.version) return;
    } catch { /* fall through */ }
    invalidate();
    throw new SheetsError('uncertain', 'update not confirmed');
  }
}

async function mutate(fn) {
  await ensureReady();
  try {
    return await exclusive(fn);
  } catch (raw) {
    const err = raw?.code === 'CONFLICT' || raw?.code === 'NOT_FOUND' ? raw : classify(raw);
    if (err instanceof SheetsError) noteFailure(err);
    throw err;
  }
}

const conflict = (code, message) => Object.assign(new Error(message), { code: 'CONFLICT', conflict: code });

// ── public API ─────────────────────────────────────────────────────

const unreadableIn = (v, bookId) => v.unreadable?.get(bookId)?.length || 0;

// Active transactions of one book, plus how many of its rows could not be
// decrypted (those are never returned as entries).
const listBook = (bookId) => withView((v) => ({
  transactions: v.rows.filter((r) => r.txn.book_id === bookId && r.txn.status === 'active').map((r) => r.txn),
  unreadable: unreadableIn(v, bookId),
}));

// Active transactions of several books from ONE shared read (daily reports):
// { bookId: { transactions, unreadable } }.
const listBooks = (bookIds) => withView((v) => {
  const out = Object.fromEntries(bookIds.map((b) => [b, { transactions: [], unreadable: unreadableIn(v, b) }]));
  for (const { txn } of v.rows) {
    if (txn.status === 'active' && out[txn.book_id]) out[txn.book_id].transactions.push(txn);
  }
  return out;
});

// { bookId: { count, net } } for the given books.
const statsByBook = (bookIds) => withView((v) => {
  const want = new Set(bookIds);
  const out = Object.fromEntries(bookIds.map((b) => [b, { count: 0, net: 0, unreadable: unreadableIn(v, b) }]));
  for (const { txn } of v.rows) {
    if (txn.status !== 'active' || !want.has(txn.book_id)) continue;
    const s = out[txn.book_id];
    s.count++;
    s.net += txn.type === 'IN' ? txn.amount : -txn.amount;
  }
  for (const s of Object.values(out)) s.net = Math.round(s.net * 100) / 100;
  return out;
});

// Totals across books, optionally within a date range.
const totals = (bookIds, { from, to } = {}) => withView((v) => {
  const want = new Set(bookIds);
  let cashIn = 0; let cashOut = 0;
  for (const { txn } of v.rows) {
    if (txn.status !== 'active' || !want.has(txn.book_id)) continue;
    if (from && txn.date < from) continue;
    if (to && txn.date > to) continue;
    if (txn.type === 'IN') cashIn += txn.amount; else cashOut += txn.amount;
  }
  const unreadable = bookIds.reduce((n, b) => n + unreadableIn(v, b), 0);
  return { cashIn, cashOut, unreadable };
});

// Create one transaction. Returns { txn, replayed }.
function create({ bookId, businessId, userId, entry, idempotencyKey }) {
  return mutate(async () => {
    const id = deriveId(userId, bookId, idempotencyKey);
    const hash = requestHash(bookId, entry);
    const current = await view();
    const existing = current.byId.get(id);
    if (existing) {
      if (existing.txn.request_hash === hash) return { txn: existing.txn, replayed: true };
      throw conflict('IDEMPOTENCY_CONFLICT', 'This request was already used for a different entry.');
    }
    const at = nowIso();
    const txn = {
      id, business_id: businessId, book_id: bookId, type: entry.type, amount: entry.amount, date: entry.date,
      party: entry.party, remarks: entry.remarks, category: entry.category, payment_mode: entry.payment_mode,
      attachments: null, custom_fields: entry.customFields ? JSON.stringify(entry.customFields) : null,
      created_by: userId, created_at: isoOrNow(entry.created_at), updated_at: at, updated_by: userId,
      version: 1, status: 'active', deleted_at: null, deleted_by: null, request_hash: hash,
    };
    const placed = await appendConfirmed([{ txn }]);
    const row = placed.get(id);
    if (row) install(row, txn); else invalidate();
    return { txn, replayed: false };
  });
}

// Create many (import). Returns { created: [txn], replayed, conflicts: [index] }.
function createMany({ bookId, businessId, userId, entries, idempotencyKey }) {
  return mutate(async () => {
    const current = await view();
    const at = nowIso();
    const fresh = [];
    const result = { created: [], replayed: 0, conflicts: [] };
    entries.forEach(({ index, entry }) => {
      const id = deriveId(userId, bookId, idempotencyKey ? `${idempotencyKey}:${index}` : null);
      const hash = requestHash(bookId, entry);
      const existing = current.byId.get(id);
      if (existing) {
        if (existing.txn.request_hash === hash) result.replayed++;
        else result.conflicts.push(index);
        return;
      }
      fresh.push({
        index,
        txn: {
          id, business_id: businessId, book_id: bookId, type: entry.type, amount: entry.amount, date: entry.date,
          party: entry.party, remarks: entry.remarks, category: entry.category, payment_mode: entry.payment_mode,
          attachments: null, custom_fields: null, created_by: userId, created_at: isoOrNow(entry.created_at),
          updated_at: at, updated_by: userId, version: 1, status: 'active', deleted_at: null, deleted_by: null,
          request_hash: hash,
        },
      });
    });
    if (fresh.length) {
      const placed = await appendConfirmed(fresh);
      let missing = false;
      for (const it of fresh) {
        const row = placed.get(it.txn.id);
        if (row) install(row, it.txn); else missing = true;
        result.created.push(it.txn);
      }
      if (missing) invalidate();
    }
    return result;
  });
}

// Update the editable fields of one transaction. `change(current)` returns the
// new field values. Returns the updated txn, or null if not found.
function update({ id, bookId, userId, expectedVersion, change }) {
  return mutate(async () => {
    await view();
    const locked = await lockRow(id, bookId);
    if (!locked || locked.txn.book_id !== bookId || locked.txn.status !== 'active') return null;
    const cur = locked.txn;
    if (expectedVersion !== undefined && expectedVersion !== cur.version) {
      throw conflict('VERSION_CONFLICT', 'This entry was changed by someone else. Refresh and try again.');
    }
    const next = {
      ...cur, ...change(cur),
      // immutable
      id: cur.id, book_id: cur.book_id, business_id: cur.business_id, created_by: cur.created_by,
      request_hash: cur.request_hash, status: 'active',
      updated_at: nowIso(), updated_by: userId, version: cur.version + 1,
    };
    await writeRow(locked.row, next);
    install(locked.row, next);
    return next;
  });
}

// Soft delete: the row stays in the sheet, marked deleted.
function softDelete({ id, bookId, userId }) {
  return mutate(async () => {
    await view();
    const locked = await lockRow(id, bookId);
    if (!locked || locked.txn.book_id !== bookId || locked.txn.status !== 'active') return false;
    const at = nowIso();
    const next = { ...locked.txn, status: 'deleted', deleted_at: at, deleted_by: userId, updated_at: at, updated_by: userId, version: locked.txn.version + 1 };
    await writeRow(locked.row, next);
    install(locked.row, next);
    return true;
  });
}

// Change many rows of some books at once (category rename, book move, book
// delete). Reads the whole worksheet fresh so row numbers are exact, then
// overwrites only the changed rows. Re-running it is harmless.
function updateBooks({ bookIds, userId, change, includeDeleted = false }) {
  return mutate(async () => {
    const current = await view({ fresh: true });
    const want = new Set(bookIds);
    const at = nowIso();
    const changed = [];
    const skipped = bookIds.reduce((n, b) => n + unreadableIn(current, b), 0);
    if (skipped) client.log('warn', 'bulk_change_skipped_unreadable', { rows: skipped });
    for (const { row, txn } of current.rows) {
      if (!want.has(txn.book_id) || (!includeDeleted && txn.status !== 'active')) continue;
      const fields = change(txn);
      if (!fields) continue;
      changed.push({ row, txn: { ...txn, ...fields, updated_at: at, updated_by: userId, version: txn.version + 1 } });
    }
    for (let i = 0; i < changed.length; i += UPDATE_CHUNK) {
      const chunk = changed.slice(i, i + UPDATE_CHUNK);
      try {
        await client.batchUpdate(chunk.map((c) => ({ range: `A${c.row}:${LAST_COL}${c.row}`, values: [toRow(c.txn)] })));
      } catch (raw) {
        invalidate();
        throw classify(raw);
      }
      chunk.forEach((c) => install(c.row, c.txn));
    }
    return changed.length;
  });
}

// Health for scripts and tests (no details for users).
async function status() {
  try { await ensureReady(); return { ok: true }; }
  catch (e) { return { ok: false, kind: classify(e).kind }; }
}

// Tests only.
function _resetForTests() { ready = null; lastFailure = null; snap = null; tail = Promise.resolve(); }

module.exports = {
  listBook, listBooks, statsByBook, totals, create, createMany, update, softDelete, updateBooks,
  ensureReady, status, verifyStructure, deriveId, _resetForTests,
};
