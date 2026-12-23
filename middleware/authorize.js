// Shared authorization checks. Every check is scoped by BOTH the business and
// the book in the URL, and book membership counts only once it is Accepted
// (Pending or Revoked members get no access to book data).
const db = require('../db');

const BOOK_ROLES = ['Book Admin', 'Data Operator', 'Viewer'];
const BUSINESS_ROLES = ['Admin', 'Manager', 'Employee', 'Staff'];

const WRITE_ROLES = new Set(['Book Admin', 'Data Operator']);

// Returns { id, name, businessId, ownerId, isOwner, role } or null when the
// book does not exist in that business. role is null for non-members.
async function getBookAccess(userId, businessId, bookId) {
  if (!userId || !businessId || !bookId) return null;
  const { rows } = await db.query(
    `SELECT c.id, c.name, c.business_id, b.user_id AS owner_id,
            (SELECT bm.role FROM book_members bm
              WHERE bm.user_id = $1 AND bm.book_id = c.id AND bm.invite_status = 'Accepted'
              LIMIT 1) AS member_role
       FROM cashbooks c
       JOIN businesses b ON b.id = c.business_id
      WHERE c.id = $2 AND c.business_id = $3`,
    [userId, bookId, businessId]
  );
  const r = rows[0];
  if (!r) return null;
  const isOwner = r.owner_id === userId;
  return {
    id: r.id, name: r.name, businessId: r.business_id, ownerId: r.owner_id, isOwner,
    role: isOwner ? 'Primary Admin' : r.member_role || null,
  };
}

function allows(access, level) {
  if (!access) return false;
  if (access.isOwner) return true;
  switch (level) {
    case 'read':  return !!access.role;
    case 'write': return WRITE_ROLES.has(access.role);
    case 'admin': return access.role === 'Book Admin';
    default:      return false; // 'owner'
  }
}

// Middleware: requireBook('read' | 'write' | 'admin' | 'owner').
// Sets req.book. 404 when the book is not in this business, 403 when the user
// has no (or not enough) access.
function requireBook(level) {
  return async (req, res, next) => {
    // req.bookTarget is set only by the /api/transactions routes, which take
    // the business and book from the query string after validating them.
    const { businessId, bookId } = req.bookTarget || req.params;
    const access = await getBookAccess(req.user.userId, businessId, bookId);
    if (!access) return res.status(404).json({ error: 'Cashbook not found' });
    if (!allows(access, level)) return res.status(403).json({ error: 'Access denied' });
    req.book = access;
    next();
  };
}

async function getBusiness(businessId) {
  const { rows } = await db.query('SELECT * FROM businesses WHERE id = $1', [businessId]);
  return rows[0] || null;
}

// Middleware: only the owner (Primary Admin) of :businessId. Sets req.business.
function requireBusinessOwner(param = 'businessId') {
  return async (req, res, next) => {
    const biz = await getBusiness(req.params[param]);
    if (!biz) return res.status(404).json({ error: 'Business not found' });
    if (biz.user_id !== req.user.userId) return res.status(403).json({ error: 'Access denied' });
    req.business = biz;
    next();
  };
}

// Is the book part of the business? (For routes that take a bookId in the body.)
async function bookInBusiness(bookId, businessId) {
  const { rows } = await db.query(
    'SELECT id, name FROM cashbooks WHERE id = $1 AND business_id = $2', [bookId, businessId]
  );
  return rows[0] || null;
}

// Any access to a business: owner, an active team member, or an accepted book member.
async function hasBusinessAccess(userId, businessId) {
  const biz = await getBusiness(businessId);
  if (!biz) return false;
  if (biz.user_id === userId) return true;
  const { rows } = await db.query(
    `SELECT 1 FROM business_members
      WHERE business_id = $1 AND user_id = $2 AND invite_status = 'Accepted'
     UNION ALL
     SELECT 1 FROM book_members bk
       JOIN cashbooks c ON c.id = bk.book_id
      WHERE c.business_id = $3 AND bk.user_id = $4 AND bk.invite_status = 'Accepted'
     LIMIT 1`,
    [businessId, userId, businessId, userId]
  );
  return rows.length > 0;
}

module.exports = {
  BOOK_ROLES, BUSINESS_ROLES, getBookAccess, allows, requireBook, requireBusinessOwner,
  bookInBusiness, hasBusinessAccess, getBusiness,
};
