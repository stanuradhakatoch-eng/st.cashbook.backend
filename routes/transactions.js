// Transactions API.
//
// Storage (TRANSACTION_STORE):
//   postgres (default) – unchanged behaviour, everything in PostgreSQL.
//   sheets             – new entries are stored only in Google Sheets (IDs gs_…).
//                        Entries created before the switch stay in PostgreSQL
//                        until the Phase 6 migration; they are still listed,
//                        edited and deleted there. Lists merge both.
//
// Every route checks login and book permission first (requireBook), whatever
// the storage. Users can never choose the spreadsheet, worksheet or range.
const express = require('express');
const db = require('../db');
const auth = require('../middleware/authMiddleware');
const { requireBook } = require('../middleware/authorize');
const { validateEntry } = require('../utils/validateEntry');
const sheets = require('../services/sheets/client');
const repo = require('../services/sheets/transactionRepo');
const { SheetsError } = require('../services/sheets/errors');

const router = express.Router({ mergeParams: true });
const useSheets = () => sheets.config().useSheets;

function makeId() {
  return 'txn_' + Date.now() + Math.random().toString(36).slice(2, 6);
}

const parseCustom = (t) => {
  if (!t.custom_fields) return {};
  try { return JSON.parse(t.custom_fields); } catch { return {}; }
};

const parseAttachments = (value) => {
  if (!value) return [];
  try { const a = JSON.parse(value); return Array.isArray(a) ? a : []; } catch { return []; }
};

// Bill attachments are temporarily disabled. Existing references are kept and
// can only be removed, never added: the stored list is filtered to the paths
// the client still sends.
function keepExistingAttachments(stored, requested) {
  const existing = parseAttachments(stored);
  if (requested === undefined) return existing.length ? JSON.stringify(existing) : null;
  const wanted = Array.isArray(requested) ? requested
    : typeof requested === 'string' ? parseAttachments(requested) : [];
  const kept = existing.filter((url) => wanted.includes(url));
  return kept.length ? JSON.stringify(kept) : null;
}

const ATTACHMENTS_DISABLED = { error: 'Bill attachments are temporarily disabled.' };
const TXN_ID_RE = /^[A-Za-z0-9_-]{1,80}$/;
const IDEM_KEY_RE = /^[A-Za-z0-9_.:-]{8,128}$/;
const isSheetId = (id) => id.startsWith('gs_');

// Idempotency-Key header: optional, but when present it must be well formed.
function readIdempotencyKey(req) {
  const key = req.get('Idempotency-Key');
  if (key === undefined) return { key: null };
  if (!IDEM_KEY_RE.test(key)) return { error: 'Idempotency-Key must be 8-128 letters, digits or - _ . :' };
  return { key };
}

// Optional optimistic-concurrency check for edits: body.version or If-Match.
function readExpectedVersion(req) {
  const raw = req.body?.version ?? req.get('If-Match')?.replace(/"/g, '');
  if (raw === undefined || raw === null || raw === '') return {};
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) return { error: 'version must be a positive whole number' };
  return { version: n };
}

// Storage failures → friendly response. Internal details stay in the logs.
function storeError(res, err, fallback) {
  if (err?.code === 'CONFLICT') return res.status(409).json({ error: err.message, code: err.conflict });
  if (err instanceof SheetsError) {
    if (err.kind === 'rate_limit') res.set('Retry-After', String(Math.ceil((err.retryAfterMs || 10000) / 1000)));
    const code = err.kind === 'rate_limit' ? 'RATE_LIMITED' : err.kind === 'uncertain' ? 'WRITE_UNCERTAIN' : 'STORAGE_UNAVAILABLE';
    return res.status(err.httpStatus).json({ error: err.userMessage, code });
  }
  return res.status(500).json({ error: fallback });
}

async function userNames(ids) {
  const unique = [...new Set(ids.filter(Boolean))];
  if (!unique.length) return new Map();
  const params = unique.map((_, i) => `$${i + 1}`).join(',');
  const { rows } = await db.query(`SELECT id, name FROM users WHERE id IN (${params})`, unique);
  return new Map(rows.map((r) => [r.id, r.name]));
}

// Sheet transaction → the same shape the API has always returned.
function present(t, names) {
  const { request_hash: _h, status: _s, deleted_at: _da, deleted_by: _db, ...rest } = t;
  return { ...rest, customFields: parseCustom(t), created_by_name: names?.get(t.created_by) ?? null, storage: 'sheets' };
}

const timeOf = (v) => { const n = new Date(v).getTime(); return Number.isNaN(n) ? 0 : n; };
const newestFirst = (a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : timeOf(b.created_at) - timeOf(a.created_at));
const dateText = (d) => (d instanceof Date ? d.toISOString().slice(0, 10) : d);

// ── handlers ─────────────────────────────────────────────────────────

async function list(req, res) {
  let limit = null; let offset = 0;
  if (req.query.limit !== undefined) {
    limit = Number(req.query.limit);
    offset = Number(req.query.offset ?? 0);
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000 || !Number.isInteger(offset) || offset < 0) {
      return res.status(400).json({ error: 'limit must be 1-1000 and offset 0 or more' });
    }
  }
  try {
    const { rows } = await db.query(
      `SELECT t.*, u.name AS created_by_name
       FROM transactions t
       LEFT JOIN users u ON u.id = t.created_by
       WHERE t.book_id = $1
       ORDER BY t.date DESC, t.created_at DESC`,
      [req.book.id]
    );
    let transactions = rows.map((t) => ({ ...t, customFields: parseCustom(t) }));
    if (useSheets()) {
      const fromSheet = await repo.listBook(req.book.id);
      const names = await userNames(fromSheet.map((t) => t.created_by));
      transactions = transactions.map((t) => ({ ...t, date: dateText(t.date), storage: 'postgres' }))
        .concat(fromSheet.map((t) => present(t, names)))
        .sort(newestFirst);
    }
    const total = transactions.length;
    if (limit !== null) transactions = transactions.slice(offset, offset + limit);
    res.json({
      transactions, my_role: req.book.role,
      ...(limit !== null ? { total, next_offset: offset + transactions.length < total ? offset + transactions.length : null } : {}),
    });
  } catch (err) {
    console.error('[transactions GET]', err.message);
    storeError(res, err, 'Failed to fetch transactions');
  }
}

async function create(req, res) {
  const { value: e, error } = validateEntry(req.body);
  if (error) return res.status(400).json({ error });
  const { key, error: keyError } = readIdempotencyKey(req);
  if (keyError) return res.status(400).json({ error: keyError });

  const userId = req.user.userId;
  try {
    if (useSheets()) {
      const { txn, replayed } = await repo.create({
        bookId: req.book.id, businessId: req.book.businessId, userId, entry: e, idempotencyKey: key,
      });
      const names = await userNames([txn.created_by]);
      return res.status(replayed ? 200 : 201).json({ transaction: present(txn, names), ...(replayed ? { replayed: true } : {}) });
    }
    // New entries never carry attachments while the feature is disabled.
    const { rows } = await db.query(
      `INSERT INTO transactions (id, book_id, type, amount, date, party, remarks, category, payment_mode, attachments, custom_fields, created_by, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12, COALESCE($13, NOW())) RETURNING *`,
      [makeId(), req.book.id, e.type, e.amount, e.date, e.party, e.remarks, e.category, e.payment_mode, null,
        e.customFields ? JSON.stringify(e.customFields) : null, userId, e.created_at]
    );
    const txn = rows[0];
    const userRow = await db.query('SELECT name FROM users WHERE id = $1', [userId]);
    res.status(201).json({ transaction: { ...txn, customFields: parseCustom(txn), created_by_name: userRow.rows[0]?.name || null } });
  } catch (err) {
    console.error('[transactions POST]', err.message);
    storeError(res, err, 'Failed to add transaction');
  }
}

async function update(req, res) {
  const { txnId } = req.params;
  if (!TXN_ID_RE.test(txnId)) return res.status(400).json({ error: 'Invalid transaction ID' });
  const { value: e, error } = validateEntry(req.body);
  if (error) return res.status(400).json({ error });
  const { version, error: versionError } = readExpectedVersion(req);
  if (versionError) return res.status(400).json({ error: versionError });
  const attachmentsSent = Object.prototype.hasOwnProperty.call(req.body, 'attachments');

  try {
    if (useSheets() && isSheetId(txnId)) {
      const txn = await repo.update({
        id: txnId, bookId: req.book.id, userId: req.user.userId, expectedVersion: version,
        change: (cur) => ({
          type: e.type, amount: e.amount, date: e.date, party: e.party, remarks: e.remarks,
          category: e.category, payment_mode: e.payment_mode,
          custom_fields: e.customFields ? JSON.stringify(e.customFields) : null,
          attachments: keepExistingAttachments(cur.attachments, attachmentsSent ? req.body.attachments : undefined),
          created_at: e.created_at ? new Date(e.created_at).toISOString() : cur.created_at,
        }),
      });
      if (!txn) return res.status(404).json({ error: 'Transaction not found' });
      const names = await userNames([txn.created_by]);
      return res.json({ transaction: present(txn, names) });
    }

    const { rows: current } = await db.query(
      'SELECT attachments FROM transactions WHERE id = $1 AND book_id = $2', [txnId, req.book.id]
    );
    if (!current.length) return res.status(404).json({ error: 'Transaction not found' });
    const attachments = keepExistingAttachments(current[0].attachments, attachmentsSent ? req.body.attachments : undefined);

    const { rows } = await db.query(
      `UPDATE transactions SET type=$1, amount=$2, date=$3, party=$4, remarks=$5, category=$6, payment_mode=$7, attachments=$8, custom_fields=$9, created_at=COALESCE($10, created_at)
       WHERE id=$11 AND book_id=$12 RETURNING *`,
      [e.type, e.amount, e.date, e.party, e.remarks, e.category, e.payment_mode, attachments,
        e.customFields ? JSON.stringify(e.customFields) : null, e.created_at, txnId, req.book.id]
    );
    if (rows.length === 0) return res.status(404).json({ error: 'Transaction not found' });
    const txn = rows[0];
    res.json({ transaction: { ...txn, customFields: parseCustom(txn) } });
  } catch (err) {
    console.error('[transactions PATCH]', err.message);
    storeError(res, err, 'Failed to update transaction');
  }
}

async function remove(req, res) {
  const { txnId } = req.params;
  if (!TXN_ID_RE.test(txnId)) return res.status(400).json({ error: 'Invalid transaction ID' });
  try {
    if (useSheets() && isSheetId(txnId)) {
      // Soft delete: the row stays in the sheet for audit, marked deleted.
      const done = await repo.softDelete({ id: txnId, bookId: req.book.id, userId: req.user.userId });
      if (!done) return res.status(404).json({ error: 'Transaction not found' });
      return res.json({ success: true });
    }
    await db.query('DELETE FROM transactions WHERE id = $1 AND book_id = $2', [txnId, req.book.id]);
    res.json({ success: true });
  } catch (err) {
    console.error('[transactions DELETE]', err.message);
    storeError(res, err, 'Failed to delete transaction');
  }
}

function sampleCsv(req, res) {
  const header = 'Date,Time,Remark,Party,Category,Mode,Cash In,Cash Out';
  const row1 = '2024-04-11,10:05 PM,Cash at 67-FM office,AS,General,Cash,,250000';
  const row2 = '2024-06-20,02:48 PM,To Arsh Cash for FM,AS,General,Cash,,450000';
  const row3 = '2024-11-04,11:42 AM,Payment received,,Travel,UPI,85000,';
  const csv = [header, row1, row2, row3].join('\r\n');

  res.setHeader('Content-Type', 'text/csv');
  res.setHeader('Content-Disposition', 'attachment; filename="cashbook_sample_import.csv"');
  res.send(csv);
}

async function bulk(req, res) {
  const userId = req.user.userId;
  const { entries } = req.body || {};

  if (!entries || !Array.isArray(entries) || entries.length === 0)
    return res.status(400).json({ error: 'entries array is required' });
  if (entries.length > 500)
    return res.status(400).json({ error: 'Maximum 500 entries allowed per import' });
  const { key, error: keyError } = readIdempotencyKey(req);
  if (keyError) return res.status(400).json({ error: keyError });

  const results = { imported: 0, failed: 0, errors: [] };
  const valid = [];
  entries.forEach((raw, i) => {
    const { value: e, error } = validateEntry(raw);
    if (error) { results.failed++; results.errors.push({ row: i + 1, error }); }
    else valid.push({ index: i, entry: e });
  });

  if (useSheets()) {
    try {
      if (valid.length) {
        const out = await repo.createMany({
          bookId: req.book.id, businessId: req.book.businessId, userId, entries: valid, idempotencyKey: key,
        });
        results.imported = out.created.length + out.replayed;
        if (out.replayed) results.already_imported = out.replayed;
        for (const index of out.conflicts) {
          results.failed++;
          results.errors.push({ row: index + 1, error: 'This import was already used with different data' });
        }
        results.errors.sort((a, b) => a.row - b.row);
      }
      return res.json(results);
    } catch (err) {
      console.error('[transactions bulk]', err.message);
      return storeError(res, err, 'Failed to import entries');
    }
  }

  for (const { index, entry: e } of valid) {
    try {
      await db.query(
        `INSERT INTO transactions (id, book_id, type, amount, date, party, remarks, category, payment_mode, created_by, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10, COALESCE($11, NOW()))`,
        [makeId(), req.book.id, e.type, e.amount, e.date, e.party, e.remarks, e.category, e.payment_mode, userId, e.created_at]
      );
      results.imported++;
    } catch (err) {
      console.error('[transactions bulk] row', index + 1, err.message);
      results.failed++;
      results.errors.push({ row: index + 1, error: 'Could not save this row' });
    }
  }
  results.errors.sort((a, b) => a.row - b.row);
  res.json(results);
}

// ── /api/businesses/:businessId/cashbooks/:bookId/transactions (existing) ──
router.get('/', auth, requireBook('read'), list);
// Disabled: attachments are temporarily turned off. No file is read or stored.
router.post('/upload', auth, requireBook('write'), (req, res) => res.status(410).json(ATTACHMENTS_DISABLED));
router.post('/', auth, requireBook('write'), create);
router.get('/sample-csv', auth, requireBook('read'), sampleCsv);
router.post('/bulk', auth, requireBook('write'), bulk);
router.patch('/:txnId', auth, requireBook('write'), update);
router.put('/:txnId', auth, requireBook('write'), update);
router.delete('/:txnId', auth, requireBook('write'), remove);

// ── /api/transactions?businessId=…&bookId=… (same handlers) ──────────
const SAFE_ID = /^[A-Za-z0-9_-]{1,80}$/;
function bookTarget(req, res, next) {
  const businessId = req.query.businessId ?? req.body?.businessId;
  const bookId = req.query.bookId ?? req.body?.bookId;
  if (typeof businessId !== 'string' || typeof bookId !== 'string' || !SAFE_ID.test(businessId) || !SAFE_ID.test(bookId)) {
    return res.status(400).json({ error: 'businessId and bookId are required' });
  }
  req.bookTarget = { businessId, bookId };
  next();
}
const flat = express.Router();
flat.get('/', auth, bookTarget, requireBook('read'), list);
flat.post('/', auth, bookTarget, requireBook('write'), create);
flat.put('/:txnId', auth, bookTarget, requireBook('write'), update);
flat.patch('/:txnId', auth, bookTarget, requireBook('write'), update);
flat.delete('/:txnId', auth, bookTarget, requireBook('write'), remove);

module.exports = router;
module.exports.flat = flat;
