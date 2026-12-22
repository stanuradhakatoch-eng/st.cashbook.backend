const express = require('express');
const crypto = require('crypto');
const router = express.Router({ mergeParams: true });
const db = require('../db');
const auth = require('../middleware/authMiddleware');
const { BookInvitation } = require('../models');
const { requireBook, BOOK_ROLES } = require('../middleware/authorize');

// 256-bit random token. Only its SHA-256 hash is stored (in the existing
// `token` column), so a database leak does not reveal usable invitation links.
const newToken = () => crypto.randomBytes(32).toString('base64url');
const hashToken = (t) => crypto.createHash('sha256').update(String(t)).digest('hex');

function makeId() {
  return 'inv_' + Date.now() + Math.random().toString(36).slice(2, 6);
}

const withoutToken = ({ token, ...rest }) => rest; // eslint-disable-line no-unused-vars

// GET /api/businesses/:businessId/cashbooks/:bookId/invitations — owner or Book Admin
router.get('/', auth, requireBook('admin'), async (req, res) => {
  try {
    const invitations = await BookInvitation.findByBook(req.book.id);
    res.json({ invitations: invitations.map(withoutToken) });
  } catch (err) {
    console.error('[invitations GET]', err.message);
    res.status(500).json({ error: 'Failed to fetch invitations' });
  }
});

// POST /api/businesses/:businessId/cashbooks/:bookId/invitations — owner or Book Admin.
// The plain token is returned once, in this response only.
router.post('/', auth, requireBook('admin'), async (req, res) => {
  const { name, mobile, email, role } = req.body || {};
  if (!name || !role) return res.status(400).json({ error: 'name and role are required' });
  if (!BOOK_ROLES.includes(role)) return res.status(400).json({ error: `role must be one of: ${BOOK_ROLES.join(', ')}` });
  if (!mobile && !email) return res.status(400).json({ error: 'mobile or email is required' });

  const token = newToken();
  try {
    const { rows } = await db.query(
      `INSERT INTO book_invitations (id, book_id, token, mobile, email, name, role, status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,'pending') RETURNING *`,
      [makeId(), req.book.id, hashToken(token), mobile || null, email ? String(email).toLowerCase().trim() : null, name, role]
    );
    res.status(201).json({ invitation: { ...rows[0], token } });
  } catch (err) {
    console.error('[invitations POST]', err.message);
    res.status(500).json({ error: 'Failed to create invitation' });
  }
});

module.exports = router;
module.exports.hashToken = hashToken;
