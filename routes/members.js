const express = require('express');
const router = express.Router({ mergeParams: true });
const db = require('../db');
const auth = require('../middleware/authMiddleware');
const { User, BusinessMember } = require('../models');
const { requireBook, BOOK_ROLES } = require('../middleware/authorize');

function makeId() {
  return 'mbr_' + Date.now() + Math.random().toString(36).slice(2, 6);
}

const tooLong = (v, n) => v !== undefined && v !== null && String(v).length > n;

// GET /api/businesses/:businessId/cashbooks/:bookId/members
router.get('/', auth, requireBook('read'), async (req, res) => {
  const bookId = req.book.id;
  try {
    const ownerId = req.book.ownerId;
    const ownerUser = ownerId ? await User.findById(ownerId) : null;

    const primaryAdmin = {
      id: `primary_${ownerId}`,
      book_id: bookId,
      user_id: ownerId,
      name: ownerUser?.name || 'You',
      mobile: ownerUser?.mobile || '',
      email: ownerUser?.email || '',
      employee_id: ownerUser?.employee_id || null,
      role: 'Primary Admin',
      is_owner: true,
      created_at: null,
    };

    const { rows } = await db.query(
      `SELECT bm.*,
              COALESCE(u.name, bm.name)   AS name,
              COALESCE(u.mobile, bm.mobile) AS mobile,
              COALESCE(u.email, bm.email)  AS email
       FROM book_members bm
       LEFT JOIN users u ON u.id = bm.user_id
       WHERE bm.book_id = $1
       ORDER BY bm.created_at ASC`,
      [bookId]
    );

    const filteredRows = rows.filter((r) => r.user_id !== ownerId);
    res.json({ members: [primaryAdmin, ...filteredRows] });
  } catch (err) {
    console.error('[members GET]', err.message);
    res.status(500).json({ error: 'Failed to fetch members' });
  }
});

// POST /api/businesses/:businessId/cashbooks/:bookId/members — owner or Book Admin.
// requireBook has already checked that the book belongs to :businessId.
router.post('/', auth, requireBook('admin'), async (req, res) => {
  const { businessId } = req.params;
  const bookId = req.book.id;
  const userId = req.user.userId;

  const { user_id, name, mobile, email, role } = req.body || {};
  if (!name || !role) return res.status(400).json({ error: 'name and role are required' });
  if (!BOOK_ROLES.includes(role)) return res.status(400).json({ error: `role must be one of: ${BOOK_ROLES.join(', ')}` });
  if (tooLong(name, 200) || tooLong(mobile, 20) || tooLong(email, 254))
    return res.status(400).json({ error: 'Member details are too long' });

  const ownerId = req.book.ownerId;
  if (user_id && user_id === ownerId)
    return res.status(400).json({ error: 'Book owner is already the Primary Admin' });

  let finalUserId = null;
  if (user_id) {
    const u = await User.findById(user_id);
    if (!u) return res.status(400).json({ error: 'User not found' });
    finalUserId = u.id;
  } else {
    if (email) {
      const u = await User.findByEmail(String(email).toLowerCase().trim());
      if (u) finalUserId = u.id;
    }
    if (!finalUserId && mobile) {
      const u = await User.findByMobile(mobile);
      if (u) finalUserId = u.id;
    }
  }
  if (finalUserId === ownerId)
    return res.status(400).json({ error: 'Book owner is already the Primary Admin' });

  const id = makeId();
  try {
    // Add to business_members if not already present
    if (finalUserId) {
      const { rows: existing } = await db.query(
        'SELECT id FROM business_members WHERE business_id = $1 AND user_id = $2',
        [businessId, finalUserId]
      );
      if (existing.length === 0) {
        await BusinessMember.create({
          business_id: businessId, user_id: finalUserId, name,
          mobile: mobile || null, email: email || null,
          role: 'Employee', invite_status: 'Accepted', invited_by: userId,
        });
      }
    } else if (email || mobile) {
      const q = email ? 'email = $2' : 'mobile = $2';
      const { rows: existing } = await db.query(
        `SELECT id FROM business_members WHERE business_id = $1 AND ${q}`,
        [businessId, email || mobile]
      );
      if (existing.length === 0) {
        await BusinessMember.create({
          business_id: businessId, user_id: null, name,
          mobile: mobile || null, email: email || null,
          role: 'Employee', invite_status: 'Accepted', invited_by: userId,
        });
      }
    }

    const { rows } = await db.query(
      `INSERT INTO book_members (id, book_id, user_id, name, mobile, email, role, invite_status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,'Accepted') RETURNING *`,
      [id, bookId, finalUserId, name, mobile || null, email || null, role]
    );

    res.status(201).json({ member: rows[0] });
  } catch (err) {
    if (err.message?.includes('UNIQUE') || err.code === '23505') return res.status(409).json({ error: 'Member already in this book' });
    console.error('[members POST]', err.message);
    res.status(500).json({ error: 'Failed to add member' });
  }
});

// PATCH /api/businesses/:businessId/cashbooks/:bookId/members/:memberId — owner only
router.patch('/:memberId', auth, requireBook('owner'), async (req, res) => {
  const { role } = req.body || {};
  if (!role) return res.status(400).json({ error: 'role is required' });
  if (!BOOK_ROLES.includes(role)) return res.status(400).json({ error: `role must be one of: ${BOOK_ROLES.join(', ')}` });

  try {
    const { rows } = await db.query(
      'UPDATE book_members SET role=$1 WHERE id=$2 AND book_id=$3 RETURNING *',
      [role, req.params.memberId, req.book.id]
    );
    if (rows.length === 0) return res.status(404).json({ error: 'Member not found' });
    res.json({ member: rows[0] });
  } catch (err) {
    console.error('[members PATCH]', err.message);
    res.status(500).json({ error: 'Failed to update role' });
  }
});

// DELETE /api/businesses/:businessId/cashbooks/:bookId/members/:memberId — owner only
router.delete('/:memberId', auth, requireBook('owner'), async (req, res) => {
  try {
    await db.query('DELETE FROM book_members WHERE id=$1 AND book_id=$2', [req.params.memberId, req.book.id]);
    res.json({ success: true });
  } catch (err) {
    console.error('[members DELETE]', err.message);
    res.status(500).json({ error: 'Failed to remove member' });
  }
});

module.exports = router;
