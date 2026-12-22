const express = require('express');
const router = express.Router({ mergeParams: true });
const db = require('../db');
const auth = require('../middleware/authMiddleware');
const { requireBook } = require('../middleware/authorize');
const { validateEntry } = require('../utils/validateEntry');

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

// GET /api/businesses/:businessId/cashbooks/:bookId/transactions
router.get('/', auth, requireBook('read'), async (req, res) => {
  try {
    const { rows } = await db.query(
      `SELECT t.*, u.name AS created_by_name
       FROM transactions t
       LEFT JOIN users u ON u.id = t.created_by
       WHERE t.book_id = $1
       ORDER BY t.date DESC, t.created_at DESC`,
      [req.book.id]
    );
    const transactions = rows.map((t) => ({ ...t, customFields: parseCustom(t) }));
    res.json({ transactions, my_role: req.book.role });
  } catch (err) {
    console.error('[transactions GET]', err.message);
    res.status(500).json({ error: 'Failed to fetch transactions' });
  }
});

// POST /api/businesses/:businessId/cashbooks/:bookId/transactions/upload
// Disabled: attachments are temporarily turned off. No file is read or stored.
router.post('/upload', auth, requireBook('write'), (req, res) => {
  res.status(410).json(ATTACHMENTS_DISABLED);
});

// POST /api/businesses/:businessId/cashbooks/:bookId/transactions
router.post('/', auth, requireBook('write'), async (req, res) => {
  const { value: e, error } = validateEntry(req.body);
  if (error) return res.status(400).json({ error });

  const userId = req.user.userId;
  const id = makeId();
  try {
    // New entries never carry attachments while the feature is disabled.
    const { rows } = await db.query(
      `INSERT INTO transactions (id, book_id, type, amount, date, party, remarks, category, payment_mode, attachments, custom_fields, created_by, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12, COALESCE($13, NOW())) RETURNING *`,
      [id, req.book.id, e.type, e.amount, e.date, e.party, e.remarks, e.category, e.payment_mode, null,
        e.customFields ? JSON.stringify(e.customFields) : null, userId, e.created_at]
    );
    const txn = rows[0];
    const userRow = await db.query('SELECT name FROM users WHERE id = $1', [userId]);
    res.status(201).json({ transaction: { ...txn, customFields: parseCustom(txn), created_by_name: userRow.rows[0]?.name || null } });
  } catch (err) {
    console.error('[transactions POST]', err.message);
    res.status(500).json({ error: 'Failed to add transaction' });
  }
});

// PATCH /api/businesses/:businessId/cashbooks/:bookId/transactions/:txnId
router.patch('/:txnId', auth, requireBook('write'), async (req, res) => {
  const { value: e, error } = validateEntry(req.body);
  if (error) return res.status(400).json({ error });

  try {
    const { rows: current } = await db.query(
      'SELECT attachments FROM transactions WHERE id = $1 AND book_id = $2', [req.params.txnId, req.book.id]
    );
    if (!current.length) return res.status(404).json({ error: 'Transaction not found' });
    const attachments = keepExistingAttachments(current[0].attachments,
      Object.prototype.hasOwnProperty.call(req.body, 'attachments') ? req.body.attachments : undefined);

    const { rows } = await db.query(
      `UPDATE transactions SET type=$1, amount=$2, date=$3, party=$4, remarks=$5, category=$6, payment_mode=$7, attachments=$8, custom_fields=$9, created_at=COALESCE($10, created_at)
       WHERE id=$11 AND book_id=$12 RETURNING *`,
      [e.type, e.amount, e.date, e.party, e.remarks, e.category, e.payment_mode, attachments,
        e.customFields ? JSON.stringify(e.customFields) : null, e.created_at, req.params.txnId, req.book.id]
    );
    if (rows.length === 0) return res.status(404).json({ error: 'Transaction not found' });
    const txn = rows[0];
    res.json({ transaction: { ...txn, customFields: parseCustom(txn) } });
  } catch (err) {
    console.error('[transactions PATCH]', err.message);
    res.status(500).json({ error: 'Failed to update transaction' });
  }
});

// DELETE /api/businesses/:businessId/cashbooks/:bookId/transactions/:txnId
router.delete('/:txnId', auth, requireBook('write'), async (req, res) => {
  try {
    await db.query('DELETE FROM transactions WHERE id = $1 AND book_id = $2', [req.params.txnId, req.book.id]);
    res.json({ success: true });
  } catch (err) {
    console.error('[transactions DELETE]', err.message);
    res.status(500).json({ error: 'Failed to delete transaction' });
  }
});

// GET /api/businesses/:businessId/cashbooks/:bookId/transactions/sample-csv
// Download a sample CSV template for bulk import
router.get('/sample-csv', auth, requireBook('read'), (req, res) => {
  const header = 'Date,Time,Remark,Party,Category,Mode,Cash In,Cash Out';
  const row1 = '2024-04-11,10:05 PM,Cash at 67-FM office,AS,General,Cash,,250000';
  const row2 = '2024-06-20,02:48 PM,To Arsh Cash for FM,AS,General,Cash,,450000';
  const row3 = '2024-11-04,11:42 AM,Payment received,,Travel,UPI,85000,';
  const csv = [header, row1, row2, row3].join('\r\n');

  res.setHeader('Content-Type', 'text/csv');
  res.setHeader('Content-Disposition', 'attachment; filename="cashbook_sample_import.csv"');
  res.send(csv);
});

// POST /api/businesses/:businessId/cashbooks/:bookId/transactions/bulk
// Bulk import transactions from CSV/Excel
router.post('/bulk', auth, requireBook('write'), async (req, res) => {
  const userId = req.user.userId;
  const { entries } = req.body || {};

  if (!entries || !Array.isArray(entries) || entries.length === 0)
    return res.status(400).json({ error: 'entries array is required' });
  if (entries.length > 500)
    return res.status(400).json({ error: 'Maximum 500 entries allowed per import' });

  const results = { imported: 0, failed: 0, errors: [] };

  for (let i = 0; i < entries.length; i++) {
    const { value: e, error } = validateEntry(entries[i]);
    if (error) {
      results.failed++;
      results.errors.push({ row: i + 1, error });
      continue;
    }
    try {
      await db.query(
        `INSERT INTO transactions (id, book_id, type, amount, date, party, remarks, category, payment_mode, created_by, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10, COALESCE($11, NOW()))`,
        [makeId(), req.book.id, e.type, e.amount, e.date, e.party, e.remarks, e.category, e.payment_mode, userId, e.created_at]
      );
      results.imported++;
    } catch (err) {
      console.error('[transactions bulk] row', i + 1, err.message);
      results.failed++;
      results.errors.push({ row: i + 1, error: 'Could not save this row' });
    }
  }

  res.json(results);
});

module.exports = router;
