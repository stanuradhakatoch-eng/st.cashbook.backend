const express = require('express');
const router = express.Router();
const db = require('../db');
const auth = require('../middleware/authMiddleware');
const { BookInvitation, User } = require('../models');
const { hashToken } = require('./bookInvitations');
const { parseDbTime } = require('../utils/time');

const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

function makeMemberId() {
  return 'mbr_' + Date.now() + Math.random().toString(36).slice(2, 6);
}
function makeBizMemberId() {
  return 'bizm_' + Date.now() + Math.random().toString(36).slice(2, 6);
}

const digits = (m) => String(m || '').replace(/\D/g, '').slice(-10);

// The logged-in user must be the person the invitation was sent to.
function isInvitee(user, invitation) {
  if (invitation.email && user.email && invitation.email.toLowerCase() === user.email.toLowerCase()) return true;
  if (invitation.mobile && user.mobile && digits(invitation.mobile) === digits(user.mobile)) return true;
  return false;
}

// POST /api/invitations/:token/accept — requires login (previously public)
router.post('/:token/accept', auth, async (req, res) => {
  const invitation = await BookInvitation.findByToken(hashToken(req.params.token));
  if (!invitation) return res.status(404).json({ error: 'Invitation not found' });
  if (invitation.status !== 'pending') return res.status(400).json({ error: 'Invitation is no longer pending' });

  const created = parseDbTime(invitation.created_at);
  if (!created || Date.now() - created.getTime() > INVITE_TTL_MS) {
    await db.query('UPDATE book_invitations SET status = $1 WHERE id = $2', ['expired', invitation.id]);
    return res.status(410).json({ error: 'Invitation has expired' });
  }

  const user = await User.findById(req.user.userId);
  if (!user) return res.status(401).json({ error: 'Unauthorized' });
  if (!isInvitee(user, invitation)) return res.status(403).json({ error: 'This invitation was sent to a different account' });

  const { rows: cbRows } = await db.query('SELECT business_id FROM cashbooks WHERE id = $1', [invitation.book_id]);
  if (cbRows.length === 0) return res.status(404).json({ error: 'Cashbook not found' });
  const businessId = cbRows[0].business_id;

  const name = user.name || invitation.name;
  const { rows: bmRows } = await db.query('SELECT id FROM business_members WHERE business_id = $1 AND user_id = $2', [businessId, user.id]);
  if (bmRows.length === 0) {
    await db.query(
      `INSERT INTO business_members (id, business_id, user_id, role, name, mobile, email, invite_status) VALUES ($1, $2, $3, 'Employee', $4, $5, $6, 'Accepted')`,
      [makeBizMemberId(), businessId, user.id, name, user.mobile || invitation.mobile, user.email || invitation.email]
    );
  } else {
    await db.query("UPDATE business_members SET invite_status = 'Accepted' WHERE id = $1 AND invite_status = 'Pending'", [bmRows[0].id]);
  }

  const { rows: bookMRows } = await db.query('SELECT id FROM book_members WHERE book_id = $1 AND user_id = $2', [invitation.book_id, user.id]);
  if (bookMRows.length === 0) {
    await db.query(
      `INSERT INTO book_members (id, book_id, user_id, name, mobile, email, role, invite_status) VALUES ($1, $2, $3, $4, $5, $6, $7, 'Accepted')`,
      [makeMemberId(), invitation.book_id, user.id, name, user.mobile || invitation.mobile, user.email || invitation.email, invitation.role]
    );
  } else {
    await db.query("UPDATE book_members SET invite_status = 'Accepted' WHERE id = $1 AND invite_status = 'Pending'", [bookMRows[0].id]);
  }

  await db.query('UPDATE book_invitations SET status = $1 WHERE id = $2', ['accepted', invitation.id]);
  res.json({ success: true, message: 'Invitation accepted successfully' });
});

module.exports = router;
