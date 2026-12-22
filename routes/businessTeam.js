const express = require('express');
const router  = express.Router({ mergeParams: true });
const auth    = require('../middleware/authMiddleware');
const db      = require('../db');
const { BusinessMember, User, BookMember } = require('../models');
const { requireBusinessOwner, bookInBusiness, BOOK_ROLES, BUSINESS_ROLES } = require('../middleware/authorize');

// Every route here is for the business owner only.
const owner = [auth, requireBusinessOwner()];

const tooLong = (v, n) => v !== undefined && v !== null && String(v).length > n;
// Optional text field: undefined, null or a string.
const isOptText = (...vals) => vals.every((v) => v === undefined || v === null || typeof v === 'string');

/**
 * Resolve a memberId that must belong to THIS business, to
 * { userId, memberName, memberEmail, memberMobile, isOwner, member }.
 * Returns null for unknown ids and for members of other businesses.
 * For invited-but-not-yet-registered members (user_id = null), we try to
 * look them up by email so we can still operate on their book memberships.
 */
async function resolveMember(memberId, biz) {
  if (memberId.startsWith('owner_')) {
    if (memberId !== `owner_${biz.user_id}`) return null;
    const ownerUser = await User.findById(biz.user_id);
    return { userId: biz.user_id, memberName: ownerUser?.name || 'Owner', memberEmail: ownerUser?.email || '', memberMobile: '', isOwner: true };
  }
  const member = await BusinessMember.findById(memberId);
  if (!member || member.business_id !== biz.id) return null;

  let userId = member.user_id || null;
  const memberEmail = member.email || '';
  if (!userId && memberEmail) {
    const userByEmail = await User.findByEmail(memberEmail);
    if (userByEmail) {
      userId = userByEmail.id;
      await BusinessMember.update(memberId, { user_id: userId }).catch(() => {});
    }
  }
  return { userId, memberName: member.name, memberEmail, memberMobile: member.mobile || '', isOwner: false, member };
}

// reports_to must point inside this business. The Team page sends a member
// id ("owner_<userId>" or a business_members id); a user id is accepted too.
async function validReportsTo(value, biz) {
  if (value === null || value === '') return true;
  if (typeof value !== 'string') return false;
  if (value === `owner_${biz.user_id}` || value === biz.user_id) return true;
  const byId = await BusinessMember.findById(value);
  if (byId) return byId.business_id === biz.id;
  return !!(await BusinessMember.findOne({ business_id: biz.id, user_id: value }));
}

// GET / — list all members (owner is always first as Primary Admin)
router.get('/', ...owner, async (req, res) => {
  const biz = req.business;
  const ownerUser = await User.findById(biz.user_id);
  const dbMembers = await BusinessMember.findByBusiness(biz.id);

  const ownerEntry = {
    id:            `owner_${biz.user_id}`,
    business_id:   biz.id,
    user_id:       biz.user_id,
    name:          ownerUser?.name || 'Owner',
    mobile:        ownerUser?.mobile || null,
    email:         ownerUser?.email || null,
    employee_id:   ownerUser?.employee_id || null,
    role:          'Primary Admin',
    invite_status: 'Accepted',
    reports_to:    null,
    is_owner:      true,
    created_at:    biz.created_at,
  };

  res.json({ members: [ownerEntry, ...dbMembers] });
});

// POST / — add member
router.post('/', ...owner, async (req, res) => {
  const { name, mobile, email, role, user_id, employee_id } = req.body || {};
  if (!isOptText(name, mobile, email, role, user_id, employee_id)) return res.status(400).json({ error: 'Invalid member details' });
  if (!name?.trim() && !mobile && !email) return res.status(400).json({ error: 'name or email required' });
  if (role !== undefined && role !== null && !BUSINESS_ROLES.includes(role))
    return res.status(400).json({ error: `role must be one of: ${BUSINESS_ROLES.join(', ')}` });
  if (tooLong(name, 200) || tooLong(mobile, 20) || tooLong(email, 254) || tooLong(employee_id, 50))
    return res.status(400).json({ error: 'Member details are too long' });

  const biz = req.business;
  if (user_id && !(await User.findById(user_id))) return res.status(400).json({ error: 'User not found' });

  const ownerUser = await User.findById(biz.user_id);
  if (ownerUser) {
    if (
      (user_id && ownerUser.id === user_id) ||
      (mobile && ownerUser.mobile === mobile) ||
      (email && ownerUser.email && ownerUser.email.toLowerCase() === email.toLowerCase().trim())
    ) {
      return res.status(400).json({ error: 'User is already the owner of this business.' });
    }
  }

  let existing = null;
  if (user_id) existing = await BusinessMember.findOne({ business_id: biz.id, user_id });
  if (!existing && mobile) existing = await BusinessMember.findOne({ business_id: biz.id, mobile });
  if (!existing && email) existing = await BusinessMember.findOne({ business_id: biz.id, email: email.toLowerCase().trim() });
  if (existing) {
    const statusText = existing.invite_status === 'Pending' ? 'already invited' : 'already a member';
    return res.status(400).json({ error: `User is ${statusText} in this business.` });
  }

  const member = await BusinessMember.create({
    business_id:   biz.id,
    user_id:       user_id || null,
    name:          name?.trim() || email || mobile,
    mobile:        mobile || null,
    email:         email  ? email.toLowerCase().trim() : null,
    role:          role   || 'Employee',
    employee_id:   employee_id || null,
    invite_status: 'Accepted',
    invited_by:    req.user.userId,
  });
  res.status(201).json({ member });
});

// PATCH /:id — update role / employee_id / reports_to (members of THIS business only)
router.patch('/:id', ...owner, async (req, res) => {
  const { role, employee_id, reports_to } = req.body || {};
  const biz = req.business;
  if (!isOptText(role, employee_id, reports_to)) return res.status(400).json({ error: 'Invalid member details' });
  if (tooLong(employee_id, 50)) return res.status(400).json({ error: 'Employee ID is too long' });

  if (req.params.id.startsWith('owner_')) {
    if (req.params.id !== `owner_${biz.user_id}`) return res.status(404).json({ error: 'Member not found' });
    if (employee_id !== undefined) await User.update(biz.user_id, { employee_id: employee_id || null });
    const ownerUser = await User.findById(biz.user_id);
    return res.json({ member: {
      id:            `owner_${biz.user_id}`,
      business_id:   biz.id,
      user_id:       biz.user_id,
      name:          ownerUser?.name || 'Owner',
      mobile:        ownerUser?.mobile || null,
      email:         ownerUser?.email || null,
      employee_id:   ownerUser?.employee_id || null,
      role:          'Primary Admin',
      invite_status: 'Accepted',
      reports_to:    null,
      is_owner:      true,
    } });
  }

  const current = await BusinessMember.findById(req.params.id);
  if (!current || current.business_id !== biz.id) return res.status(404).json({ error: 'Member not found' });

  const updates = {};
  if (role !== undefined) {
    if (!BUSINESS_ROLES.includes(role)) return res.status(400).json({ error: `role must be one of: ${BUSINESS_ROLES.join(', ')}` });
    updates.role = role;
  }
  if (employee_id !== undefined) updates.employee_id = employee_id;
  if (reports_to !== undefined) {
    if (!(await validReportsTo(reports_to, biz))) return res.status(400).json({ error: 'reports_to must be a member of this business' });
    updates.reports_to = reports_to || null;
  }
  const member = await BusinessMember.update(current.id, updates);
  res.json({ member });
});

// DELETE /:id — remove from business. Their book memberships in this business
// are removed too, so a removed team member can no longer open its books.
router.delete('/:id', ...owner, async (req, res) => {
  const biz = req.business;
  const current = await BusinessMember.findById(req.params.id);
  if (!current || current.business_id !== biz.id) return res.status(404).json({ error: 'Member not found' });

  const conditions = [];
  const params = [biz.id];
  if (current.user_id) { params.push(current.user_id); conditions.push(`user_id = $${params.length}`); }
  if (current.email)   { params.push(current.email);   conditions.push(`email = $${params.length}`); }
  if (current.mobile)  { params.push(current.mobile);  conditions.push(`mobile = $${params.length}`); }
  if (conditions.length) {
    await db.query(
      `DELETE FROM book_members
        WHERE book_id IN (SELECT id FROM cashbooks WHERE business_id = $1)
          AND (${conditions.join(' OR ')})`,
      params
    );
  }
  await BusinessMember.delete(current.id);
  res.json({ success: true });
});

// GET /:memberId/books — list all cashbooks this member belongs to in this business
router.get('/:memberId/books', ...owner, async (req, res) => {
  const { businessId } = req.params;
  const resolved = await resolveMember(req.params.memberId, req.business);
  if (!resolved) return res.status(404).json({ error: 'Member not found' });
  const { userId, memberEmail } = resolved;

  if (userId) {
    const rows = await BookMember.findByUser(userId, businessId);
    return res.json({ books: rows.map((r) => ({ bookId: r.bookId, bookName: r.bookName, role: r.role })) });
  }

  if (memberEmail) {
    const { rows } = await BookMember.query(
      `SELECT bm.id, bm.book_id AS "bookId", c.name AS "bookName", bm.role
       FROM book_members bm
       JOIN cashbooks c ON c.id = bm.book_id
       WHERE bm.email = $1 AND c.business_id = $2
       ORDER BY bm.created_at ASC`,
      [memberEmail, businessId]
    );
    return res.json({ books: rows.map((r) => ({ bookId: r.bookId, bookName: r.bookName, role: r.role })) });
  }

  res.json({ books: [] });
});

// POST /:memberId/books — add this member to a cashbook with a role
router.post('/:memberId/books', ...owner, async (req, res) => {
  const { bookId, role } = req.body || {};
  if (!bookId || typeof bookId !== 'string') return res.status(400).json({ error: 'bookId is required' });
  const bookRole = role || 'Data Operator';
  if (!BOOK_ROLES.includes(bookRole)) return res.status(400).json({ error: `role must be one of: ${BOOK_ROLES.join(', ')}` });

  const book = await bookInBusiness(bookId, req.business.id);
  if (!book) return res.status(404).json({ error: 'Cashbook not found in this business' });

  const resolved = await resolveMember(req.params.memberId, req.business);
  if (!resolved) return res.status(404).json({ error: 'Member not found' });
  if (resolved.isOwner) return res.status(400).json({ error: 'The owner already has full access to every book' });
  const { userId, memberName, memberEmail, memberMobile } = resolved;

  let existing = null;
  if (userId) {
    existing = await BookMember.findOne({ book_id: bookId, user_id: userId });
  } else if (memberEmail) {
    existing = (await BookMember.query('SELECT * FROM book_members WHERE book_id = $1 AND email = $2 LIMIT 1', [bookId, memberEmail])).rows[0];
  } else if (memberMobile) {
    existing = (await BookMember.query('SELECT * FROM book_members WHERE book_id = $1 AND mobile = $2 LIMIT 1', [bookId, memberMobile])).rows[0];
  }
  if (existing) {
    await BookMember.update(existing.id, { role: bookRole });
    return res.json({ bookId, bookName: book.name, role: bookRole });
  }

  await BookMember.create({
    book_id: bookId,
    user_id: userId || null,
    name:    memberName,
    mobile:  memberMobile || null,
    email:   memberEmail || null,
    role:    bookRole,
    invite_status: 'Accepted',
    invited_by:    req.user.userId,
  });

  res.status(201).json({ bookId, bookName: book.name, role: bookRole });
});

// Helper: find a book_member row for a resolved member
async function findBookMemberRow(bookId, userId, memberEmail) {
  if (userId) {
    const row = await BookMember.findOne({ book_id: bookId, user_id: userId });
    if (row) return row;
  }
  if (memberEmail) {
    const { rows } = await BookMember.query(
      'SELECT * FROM book_members WHERE book_id = $1 AND email = $2 LIMIT 1',
      [bookId, memberEmail]
    );
    if (rows[0]) return rows[0];
  }
  return null;
}

// PATCH /:memberId/books/:bookId — change member's role in a specific book
router.patch('/:memberId/books/:bookId', ...owner, async (req, res) => {
  const { role } = req.body || {};
  if (!role) return res.status(400).json({ error: 'role is required' });
  if (!BOOK_ROLES.includes(role)) return res.status(400).json({ error: `role must be one of: ${BOOK_ROLES.join(', ')}` });

  if (!(await bookInBusiness(req.params.bookId, req.business.id))) return res.status(404).json({ error: 'Cashbook not found in this business' });
  const resolved = await resolveMember(req.params.memberId, req.business);
  if (!resolved) return res.status(404).json({ error: 'Member not found' });
  const existing = await findBookMemberRow(req.params.bookId, resolved.userId, resolved.memberEmail);
  if (!existing) return res.status(404).json({ error: 'Book member not found' });
  const updated = await BookMember.update(existing.id, { role });
  res.json({ success: true, role: updated.role });
});

// DELETE /:memberId/books/:bookId — remove member from a specific book
router.delete('/:memberId/books/:bookId', ...owner, async (req, res) => {
  if (!(await bookInBusiness(req.params.bookId, req.business.id))) return res.status(404).json({ error: 'Cashbook not found in this business' });
  const resolved = await resolveMember(req.params.memberId, req.business);
  if (!resolved) return res.status(404).json({ error: 'Member not found' });
  const existing = await findBookMemberRow(req.params.bookId, resolved.userId, resolved.memberEmail);
  if (!existing) return res.status(404).json({ error: 'Book member not found' });
  await BookMember.delete(existing.id);
  res.json({ success: true });
});

module.exports = router;
