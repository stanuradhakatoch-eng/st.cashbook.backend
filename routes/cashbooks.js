const express = require('express');
const router = express.Router({ mergeParams: true });
const db = require('../db');
const auth = require('../middleware/authMiddleware');
const { BookMember, BusinessMember, Category, PaymentMode, Party } = require('../models');
const { requireBook, requireBusinessOwner } = require('../middleware/authorize');
const sheets = require('../services/sheets/client');
const repo = require('../services/sheets/transactionRepo');
const { SheetsError } = require('../services/sheets/errors');

// With TRANSACTION_STORE=sheets, new entries live in Google Sheets and older
// ones in PostgreSQL, so totals add both. Changes that touch a book's entries
// (rename a category, delete a book) update the sheet first: if Google is
// unreachable nothing is changed and the user is asked to try again.
const sheetsOn = () => sheets.config().useSheets;
function storageError(res, err, fallback) {
  if (err instanceof SheetsError) {
    if (err.kind === 'rate_limit') res.set('Retry-After', String(Math.ceil((err.retryAfterMs || 10000) / 1000)));
    return res.status(err.httpStatus).json({ error: err.userMessage, code: err.kind === 'rate_limit' ? 'RATE_LIMITED' : 'STORAGE_UNAVAILABLE' });
  }
  return res.status(500).json({ error: fallback });
}

const ownerOnly = requireBusinessOwner();
const nameError = (name, label) => {
  if (typeof name !== 'string' || !name.trim()) return `${label} required`;
  if (name.trim().length > 100) return `${label} is too long (max 100 characters)`;
  return null;
};

// Signed sum of a book's entries. Cast because `amount` is single precision in
// Postgres and would lose accuracy on large totals.
const NET_BALANCE_SQL = `(SELECT COALESCE(SUM(CAST(CASE WHEN t.type = 'IN' THEN t.amount ELSE -t.amount END AS DOUBLE PRECISION)), 0)
            FROM transactions t WHERE t.book_id = c.id) AS net_balance`;

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const isDate = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s);

async function findBook(businessId, bookId) {
  const { rows } = await db.query(
    'SELECT * FROM cashbooks WHERE id = $1 AND business_id = $2',
    [bookId, businessId]
  );
  return rows[0] || null;
}

async function bookNameTaken(businessId, name) {
  const { rows } = await db.query(
    'SELECT id FROM cashbooks WHERE business_id = $1 AND LOWER(name) = LOWER($2) LIMIT 1',
    [businessId, name]
  );
  return rows.length > 0;
}

function makeId() {
  return 'book_' + Date.now() + Math.random().toString(36).slice(2, 6);
}

// verify business belongs to user
async function ownsBusiness(userId, businessId) {
  const { rows } = await db.query(
    'SELECT id FROM businesses WHERE id = $1 AND user_id = $2',
    [businessId, userId]
  );
  return rows.length > 0;
}

async function hasAnyAccess(userId, businessId) {
  const { rows } = await db.query(
    `SELECT 1 FROM business_members
     WHERE business_id = $1 AND user_id = $2 AND invite_status != 'Revoked'
     UNION ALL
     SELECT 1 FROM book_members bk
     JOIN cashbooks c ON c.id = bk.book_id
     WHERE c.business_id = $1 AND bk.user_id = $2
     LIMIT 1`,
    [businessId, userId]
  );
  return rows.length > 0;
}

// GET /api/businesses/:businessId/cashbooks
router.get('/', auth, async (req, res) => {
  const { businessId } = req.params;
  const userId = req.user.userId;
  const isOwner = await ownsBusiness(userId, businessId);

  if (!isOwner && !await hasAnyAccess(userId, businessId))
    return res.status(403).json({ error: 'Access denied' });

  try {
    let rows;
    if (isOwner) {
      const result = await db.query(
        `SELECT c.*,
           (SELECT COUNT(*) FROM transactions t WHERE t.book_id = c.id) AS transaction_count,
           ${NET_BALANCE_SQL},
           (SELECT COUNT(*) FROM book_members bm WHERE bm.book_id = c.id) + 1 AS member_count
         FROM cashbooks c WHERE c.business_id = $1 ORDER BY c.created_at ASC`,
        [businessId]
      );
      rows = result.rows;
    } else {
      const result = await db.query(
        `SELECT c.*,
           (SELECT COUNT(*) FROM transactions t WHERE t.book_id = c.id) AS transaction_count,
           ${NET_BALANCE_SQL},
           (SELECT COUNT(*) FROM book_members bm2 WHERE bm2.book_id = c.id) + 1 AS member_count,
           bm.invite_status AS my_invite_status,
           u.name AS invited_by_name
         FROM cashbooks c
         JOIN book_members bm ON bm.book_id = c.id AND bm.user_id = $1
         LEFT JOIN users u ON u.id = bm.invited_by
         WHERE c.business_id = $2 AND bm.invite_status != 'Revoked'
         ORDER BY c.created_at ASC`,
        [userId, businessId]
      );
      rows = result.rows;
    }
    let cashbooks = rows.map((b) => ({ ...b, net_balance: round2(b.net_balance) }));
    if (sheetsOn() && cashbooks.length) {
      try {
        const stats = await repo.statsByBook(cashbooks.map((b) => b.id));
        cashbooks = cashbooks.map((b) => {
          const s = stats[b.id] || {};
          // A book with entries that could not be decrypted gets no balance
          // rather than a wrong one.
          if (s.unreadable) return { ...b, net_balance: null, balance_unavailable: true, unreadable_entries: s.unreadable };
          return {
            ...b,
            transaction_count: String(Number(b.transaction_count || 0) + (s.count || 0)),
            net_balance: round2(b.net_balance + (s.net || 0)),
          };
        });
      } catch (e) {
        // The list still opens; balances show as unavailable.
        console.warn('[cashbooks GET] sheet totals unavailable:', e.kind || e.message);
        cashbooks = cashbooks.map((b) => ({ ...b, net_balance: null, balance_unavailable: true }));
      }
    }
    res.json({ cashbooks });
  } catch (err) {
    console.error('[cashbooks GET]', err.message);
    res.status(500).json({ error: 'Failed to fetch cashbooks' });
  }
});

// GET /api/businesses/:businessId/cashbooks/summary?from=YYYY-MM-DD&to=YYYY-MM-DD
// Cash in / cash out / net across every book the user can see. Both dates are optional.
router.get('/summary', auth, async (req, res) => {
  const { businessId } = req.params;
  const { from, to } = req.query;
  const userId = req.user.userId;

  if ((from && !isDate(from)) || (to && !isDate(to)))
    return res.status(400).json({ error: 'from and to must be YYYY-MM-DD' });

  try {
    const isOwner = await ownsBusiness(userId, businessId);
    if (!isOwner && !await hasAnyAccess(userId, businessId))
      return res.status(403).json({ error: 'Access denied' });

    const params = [businessId];
    let where = 'c.business_id = $1';
    if (!isOwner) {
      params.push(userId);
      where += ` AND EXISTS (SELECT 1 FROM book_members bm WHERE bm.book_id = c.id
                  AND bm.user_id = $${params.length} AND bm.invite_status = 'Accepted')`;
    }
    if (from) { params.push(from); where += ` AND t.date >= $${params.length}`; }
    if (to)   { params.push(to);   where += ` AND t.date <= $${params.length}`; }

    const { rows } = await db.query(
      `SELECT
         COALESCE(SUM(CAST(CASE WHEN t.type = 'IN'  THEN t.amount ELSE 0 END AS DOUBLE PRECISION)), 0) AS total_in,
         COALESCE(SUM(CAST(CASE WHEN t.type = 'OUT' THEN t.amount ELSE 0 END AS DOUBLE PRECISION)), 0) AS total_out
       FROM transactions t
       JOIN cashbooks c ON c.id = t.book_id
       WHERE ${where}`,
      params
    );
    let unreadableTotal = 0;
    let cashIn = Number(rows[0]?.total_in) || 0;
    let cashOut = Number(rows[0]?.total_out) || 0;
    if (sheetsOn()) {
      const { rows: books } = await db.query(
        isOwner ? 'SELECT c.id FROM cashbooks c WHERE c.business_id = $1'
          : `SELECT c.id FROM cashbooks c WHERE c.business_id = $1 AND EXISTS (SELECT 1 FROM book_members bm
              WHERE bm.book_id = c.id AND bm.user_id = $2 AND bm.invite_status = 'Accepted')`,
        isOwner ? [businessId] : [businessId, userId]
      );
      if (books.length) {
        const t = await repo.totals(books.map((b) => b.id), { from, to });
        cashIn += t.cashIn; cashOut += t.cashOut;
        unreadableTotal = t.unreadable || 0;
      }
    }
    cashIn = round2(cashIn);
    cashOut = round2(cashOut);
    res.json({
      cashIn, cashOut, netBalance: round2(cashIn - cashOut),
      ...(unreadableTotal ? { incomplete: true, unreadable_entries: unreadableTotal } : {}),
    });
  } catch (err) {
    console.error('[cashbooks summary GET]', err.message);
    storageError(res, err, 'Failed to fetch summary');
  }
});

// POST /api/businesses/:businessId/cashbooks
router.post('/', auth, ownerOnly, async (req, res) => {
  const { businessId } = req.params;
  const { name } = req.body || {};
  const bad = nameError(name, 'Book name');
  if (bad) return res.status(400).json({ error: bad });

  const id = makeId();
  try {
    const { rows } = await db.query(
      'INSERT INTO cashbooks (id, business_id, name) VALUES ($1, $2, $3) RETURNING *',
      [id, businessId, name.trim()]
    );
    res.status(201).json({ cashbook: { ...rows[0], transaction_count: '0' } });
  } catch (err) {
    console.error('[cashbooks POST]', err.message);
    res.status(500).json({ error: 'Failed to create cashbook' });
  }
});

// PATCH /api/businesses/:businessId/cashbooks/:bookId — rename
router.patch('/:bookId', auth, ownerOnly, async (req, res) => {
  const { businessId, bookId } = req.params;
  const { name } = req.body || {};
  const bad = nameError(name, 'Name');
  if (bad) return res.status(400).json({ error: bad });

  try {
    const { rows } = await db.query(
      'UPDATE cashbooks SET name = $1 WHERE id = $2 AND business_id = $3 RETURNING *',
      [name.trim(), bookId, businessId]
    );
    if (!rows.length) return res.status(404).json({ error: 'Cashbook not found' });
    res.json({ cashbook: rows[0] });
  } catch (err) {
    console.error('[cashbooks PATCH]', err.message);
    res.status(500).json({ error: 'Failed to rename cashbook' });
  }
});

// POST /api/businesses/:businessId/cashbooks/:bookId/duplicate
// New book with the chosen settings of an existing one. Entries are not copied.
router.post('/:bookId/duplicate', auth, ownerOnly, async (req, res) => {
  const { businessId, bookId } = req.params;
  const { members, categories, paymentModes, party } = req.body?.settings || {};
  const bad = nameError(req.body?.name, 'Book name');
  if (bad) return res.status(400).json({ error: bad });
  const name = req.body.name.trim();

  let newId = null;
  try {
    if (!await findBook(businessId, bookId))
      return res.status(404).json({ error: 'Cashbook not found' });
    if (await bookNameTaken(businessId, name))
      return res.status(409).json({ error: 'A book with this name already exists.' });

    const id = makeId();
    const { rows } = await db.query(
      'INSERT INTO cashbooks (id, business_id, name) VALUES ($1, $2, $3) RETURNING *',
      [id, businessId, name]
    );
    newId = id;

    const sources = [
      [members, BookMember], [categories, Category], [paymentModes, PaymentMode], [party, Party],
    ];
    let memberCount = 1;
    for (const [enabled, Model] of sources) {
      if (!enabled) continue;
      for (const row of await Model.findByBook(bookId)) {
        const { id: _id, book_id: _bookId, ...fields } = row;
        await Model.create({ ...fields, book_id: newId });
        if (Model === BookMember) memberCount++;
      }
    }

    res.status(201).json({
      cashbook: { ...rows[0], transaction_count: 0, net_balance: 0, member_count: memberCount },
    });
  } catch (err) {
    console.error('[cashbooks duplicate POST]', err.message);
    // Don't leave a half-copied book behind (copied rows cascade)
    if (newId) await db.query('DELETE FROM cashbooks WHERE id = $1', [newId]).catch(() => {});
    res.status(500).json({ error: 'Failed to duplicate cashbook' });
  }
});

// POST /api/businesses/:businessId/cashbooks/:bookId/move
// Move a book, with its entries and members, to another business the user owns.
router.post('/:bookId/move', auth, ownerOnly, async (req, res) => {
  const { businessId, bookId } = req.params;
  const { targetBusinessId } = req.body || {};
  const userId = req.user.userId;
  if (!targetBusinessId || targetBusinessId === businessId)
    return res.status(400).json({ error: 'Choose a different business' });

  try {
    if (!await ownsBusiness(userId, businessId) || !await ownsBusiness(userId, targetBusinessId))
      return res.status(403).json({ error: 'Access denied' });
    const book = await findBook(businessId, bookId);
    if (!book) return res.status(404).json({ error: 'Cashbook not found' });
    if (await bookNameTaken(targetBusinessId, book.name))
      return res.status(409).json({ error: `That business already has a book named "${book.name}".` });

    await db.query(
      'UPDATE cashbooks SET business_id = $1 WHERE id = $2 AND business_id = $3',
      [targetBusinessId, bookId, businessId]
    );

    if (sheetsOn()) {
      // Sheet rows are found by book_id, so this is bookkeeping only: the move
      // is already effective. Logged and skipped if Google is unreachable.
      repo.updateBooks({ bookIds: [bookId], userId, includeDeleted: true, change: (t) => (t.business_id === targetBusinessId ? null : { business_id: targetBusinessId }) })
        .catch((e) => console.warn('[cashbooks move POST] sheet business_id not updated:', e.kind || e.message));
    }

    // Book members keep access, so list them in the target business team too.
    // Non-fatal: the move itself is already done.
    try {
      for (const m of await BookMember.findByBook(bookId)) {
        const match = m.user_id ? { user_id: m.user_id }
          : m.email ? { email: m.email }
          : m.mobile ? { mobile: m.mobile } : null;
        if (!match || m.user_id === userId) continue;
        if (await BusinessMember.findOne({ business_id: targetBusinessId, ...match })) continue;
        await BusinessMember.create({
          business_id: targetBusinessId, user_id: m.user_id, name: m.name,
          mobile: m.mobile, email: m.email, role: 'Employee',
          invite_status: m.invite_status, invited_by: userId,
        });
      }
    } catch (e) {
      console.warn('[cashbooks move POST] business-team sync skipped:', e.message);
    }

    res.json({ success: true });
  } catch (err) {
    console.error('[cashbooks move POST]', err.message);
    res.status(500).json({ error: 'Failed to move cashbook' });
  }
});

// DELETE /api/businesses/:businessId/cashbooks/:bookId
router.delete('/:bookId', auth, ownerOnly, async (req, res) => {
  const { businessId, bookId } = req.params;

  try {
    if (sheetsOn() && await findBook(businessId, bookId)) {
      // Keep the rows for audit, marked deleted, before the book goes away.
      const at = new Date().toISOString();
      await repo.updateBooks({ bookIds: [bookId], userId: req.user.userId, change: () => ({ status: 'deleted', deleted_at: at, deleted_by: req.user.userId }) });
    }
    await db.query('DELETE FROM cashbooks WHERE id = $1 AND business_id = $2', [bookId, businessId]);
    res.json({ success: true });
  } catch (err) {
    console.error('[cashbooks DELETE]', err.message);
    storageError(res, err, 'Failed to delete cashbook');
  }
});

// POST /api/businesses/:businessId/cashbooks/:bookId/accept-invite
router.post('/:bookId/accept-invite', auth, async (req, res) => {
  const { businessId, bookId } = req.params;
  const userId = req.user.userId;

  try {
    const { rows } = await db.query(
      `UPDATE book_members 
       SET invite_status = 'Accepted' 
       WHERE book_id = $1 AND user_id = $2 AND invite_status = 'Pending'
         AND book_id IN (SELECT id FROM cashbooks WHERE business_id = $3)
       RETURNING *`,
      [bookId, userId, businessId]
    );

    if (rows.length === 0) {
      return res.status(404).json({ error: 'Invite not found or already accepted' });
    }

    res.json({ success: true, member: rows[0] });
  } catch (err) {
    console.error('[cashbooks accept invite POST]', err.message);
    res.status(500).json({ error: 'Failed to accept invite' });
  }
});

// GET /api/businesses/:businessId/cashbooks/:bookId/settings
router.get('/:bookId/settings', auth, requireBook('read'), async (req, res) => {
  const bookId = req.book.id;
  try {
    const { rows: categories } = await db.query('SELECT * FROM categories WHERE book_id = $1 ORDER BY created_at ASC', [bookId]);
    const { rows: paymentModes } = await db.query('SELECT * FROM payment_modes WHERE book_id = $1 ORDER BY created_at ASC', [bookId]);
    res.json({ categories, paymentModes });
  } catch (err) {
    console.error('[cashbooks settings GET]', err.message);
    res.status(500).json({ error: 'Failed to fetch settings' });
  }
});

// POST /api/businesses/:businessId/cashbooks/:bookId/categories
// Adding is allowed to anyone who can add entries (the entry form adds categories inline).
router.post('/:bookId/categories', auth, requireBook('write'), async (req, res) => {
  const bookId = req.book.id;
  const { name } = req.body || {};
  const bad = nameError(name, 'Category name');
  if (bad) return res.status(400).json({ error: bad });

  const id = 'cat_' + Date.now() + Math.random().toString(36).slice(2, 6);
  try {
    const { rows } = await db.query(
      'INSERT INTO categories (id, book_id, name) VALUES ($1, $2, $3) RETURNING *',
      [id, bookId, name.trim()]
    );
    res.status(201).json({ category: rows[0] });
  } catch (err) {
    console.error('[cashbooks category POST]', err.message);
    res.status(500).json({ error: 'Failed to create category' });
  }
});

// POST /api/businesses/:businessId/cashbooks/:bookId/payment-modes
router.post('/:bookId/payment-modes', auth, requireBook('write'), async (req, res) => {
  const bookId = req.book.id;
  const { name } = req.body || {};
  const bad = nameError(name, 'Payment mode name');
  if (bad) return res.status(400).json({ error: bad });

  const id = 'pm_' + Date.now() + Math.random().toString(36).slice(2, 6);
  try {
    const { rows } = await db.query(
      'INSERT INTO payment_modes (id, book_id, name) VALUES ($1, $2, $3) RETURNING *',
      [id, bookId, name.trim()]
    );
    res.status(201).json({ paymentMode: rows[0] });
  } catch (err) {
    console.error('[cashbooks paymentMode POST]', err.message);
    res.status(500).json({ error: 'Failed to create payment mode' });
  }
});

// PATCH /api/businesses/:businessId/cashbooks/:bookId/categories/:id
// Rename / delete: owner or Book Admin only.
router.patch('/:bookId/categories/:id', auth, requireBook('admin'), async (req, res) => {
  const { id } = req.params;
  const bookId = req.book.id;
  const { name } = req.body || {};
  const bad = nameError(name, 'Category name');
  if (bad) return res.status(400).json({ error: bad });

  try {
    const { rows: catRows } = await db.query('SELECT name FROM categories WHERE id = $1 AND book_id = $2', [id, bookId]);
    if (catRows.length === 0) return res.status(404).json({ error: 'Category not found' });
    const oldName = catRows[0].name;
    const newName = name.trim();

    if (sheetsOn() && oldName !== newName) {
      await repo.updateBooks({ bookIds: [bookId], userId: req.user.userId, change: (t) => (t.category === oldName ? { category: newName } : null) });
    }

    const { rows } = await db.query(
      'UPDATE categories SET name = $1 WHERE id = $2 AND book_id = $3 RETURNING *',
      [newName, id, bookId]
    );

    await db.query(
      'UPDATE transactions SET category = $1 WHERE book_id = $2 AND category = $3',
      [newName, bookId, oldName]
    );

    res.json({ category: rows[0] });
  } catch (err) {
    console.error('[cashbooks category PATCH]', err.message);
    storageError(res, err, 'Failed to rename category');
  }
});

// DELETE /api/businesses/:businessId/cashbooks/:bookId/categories/:id
router.delete('/:bookId/categories/:id', auth, requireBook('admin'), async (req, res) => {
  const { id } = req.params;
  const bookId = req.book.id;
  try {
    await db.query('DELETE FROM categories WHERE id = $1 AND book_id = $2', [id, bookId]);
    res.json({ success: true });
  } catch (err) {
    console.error('[cashbooks category DELETE]', err.message);
    res.status(500).json({ error: 'Failed to delete category' });
  }
});

// PATCH /api/businesses/:businessId/cashbooks/:bookId/payment-modes/:id
router.patch('/:bookId/payment-modes/:id', auth, requireBook('admin'), async (req, res) => {
  const { id } = req.params;
  const bookId = req.book.id;
  const { name } = req.body || {};
  const bad = nameError(name, 'Payment mode name');
  if (bad) return res.status(400).json({ error: bad });

  try {
    const { rows: pmRows } = await db.query('SELECT name FROM payment_modes WHERE id = $1 AND book_id = $2', [id, bookId]);
    if (pmRows.length === 0) return res.status(404).json({ error: 'Payment mode not found' });
    const oldName = pmRows[0].name;
    const newName = name.trim();

    if (sheetsOn() && oldName !== newName) {
      await repo.updateBooks({ bookIds: [bookId], userId: req.user.userId, change: (t) => (t.payment_mode === oldName ? { payment_mode: newName } : null) });
    }

    const { rows } = await db.query(
      'UPDATE payment_modes SET name = $1 WHERE id = $2 AND book_id = $3 RETURNING *',
      [newName, id, bookId]
    );

    await db.query(
      'UPDATE transactions SET payment_mode = $1 WHERE book_id = $2 AND payment_mode = $3',
      [newName, bookId, oldName]
    );

    res.json({ paymentMode: rows[0] });
  } catch (err) {
    console.error('[cashbooks paymentMode PATCH]', err.message);
    storageError(res, err, 'Failed to rename payment mode');
  }
});

// DELETE /api/businesses/:businessId/cashbooks/:bookId/payment-modes/:id
router.delete('/:bookId/payment-modes/:id', auth, requireBook('admin'), async (req, res) => {
  const { id } = req.params;
  const bookId = req.book.id;
  try {
    await db.query('DELETE FROM payment_modes WHERE id = $1 AND book_id = $2', [id, bookId]);
    res.json({ success: true });
  } catch (err) {
    console.error('[cashbooks paymentMode DELETE]', err.message);
    res.status(500).json({ error: 'Failed to delete payment mode' });
  }
});

module.exports = router;
