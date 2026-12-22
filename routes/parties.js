const express = require('express');
const router = express.Router({ mergeParams: true });
const db = require('../db');
const auth = require('../middleware/authMiddleware');
const { requireBook } = require('../middleware/authorize');

function makeId() {
  return 'party_' + Date.now() + Math.random().toString(36).slice(2, 6);
}

const PARTY_TYPES = ['Customer', 'Supplier', 'Staff', 'Other'];
const tooLong = (v, n) => v !== undefined && v !== null && String(v).length > n;

// GET /api/businesses/:businessId/cashbooks/:bookId/parties
router.get('/', auth, requireBook('read'), async (req, res) => {
  try {
    const { rows } = await db.query(
      'SELECT * FROM parties WHERE book_id = $1 ORDER BY name ASC',
      [req.book.id]
    );
    res.json({ parties: rows });
  } catch (err) {
    console.error('[parties GET]', err.message);
    res.status(500).json({ error: 'Failed to fetch parties' });
  }
});

// POST /api/businesses/:businessId/cashbooks/:bookId/parties  (book owner only, as before)
router.post('/', auth, requireBook('owner'), async (req, res) => {
  const { name, mobile, email, partyType } = req.body || {};
  if (typeof name !== 'string' || !name.trim()) return res.status(400).json({ error: 'Party name required' });
  if (tooLong(name, 200) || tooLong(mobile, 20) || tooLong(email, 254))
    return res.status(400).json({ error: 'Party details are too long' });
  const type = PARTY_TYPES.includes(partyType) ? partyType : 'Customer';

  const id = makeId();
  try {
    const { rows } = await db.query(
      'INSERT INTO parties (id, book_id, name, mobile, email, party_type) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *',
      [id, req.book.id, name.trim(), mobile || null, email || null, type]
    );
    res.status(201).json({ party: rows[0] });
  } catch (err) {
    console.error('[parties POST]', err.message);
    res.status(500).json({ error: 'Failed to add party' });
  }
});

// DELETE /api/businesses/:businessId/cashbooks/:bookId/parties/:partyId
router.delete('/:partyId', auth, requireBook('owner'), async (req, res) => {
  try {
    await db.query('DELETE FROM parties WHERE id = $1 AND book_id = $2', [req.params.partyId, req.book.id]);
    res.json({ success: true });
  } catch (err) {
    console.error('[parties DELETE]', err.message);
    res.status(500).json({ error: 'Failed to delete party' });
  }
});

module.exports = router;
