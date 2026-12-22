const jwt = require('jsonwebtoken');
const { JWT_SECRET } = require('../config/security');

// Tokens revoked at logout, kept until they would expire anyway. In memory:
// a restart forgets them (real revocation needs a database table — later phase).
const revoked = new Map(); // jti -> exp (seconds)
const sweep = setInterval(() => {
  const now = Date.now() / 1000;
  for (const [jti, exp] of revoked) if (exp <= now) revoked.delete(jti);
}, 10 * 60 * 1000);
sweep.unref();

function tokenFromRequest(req) {
  // Prefer the httpOnly cookie; fall back to a Bearer header for API clients (mobile app)
  return req.cookies?.cashbook_token
    || (req.headers.authorization?.startsWith('Bearer ') ? req.headers.authorization.slice(7) : null);
}

function revokeToken(payload) {
  if (payload?.jti && payload.exp) revoked.set(payload.jti, payload.exp);
}

function authMiddleware(req, res, next) {
  const token = tokenFromRequest(req);
  if (!token) return res.status(401).json({ error: 'Unauthorized — token missing' });

  try {
    const payload = jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'] });
    if (payload.jti && revoked.has(payload.jti)) throw new Error('revoked');
    if (!payload.userId) throw new Error('bad payload');
    req.user = payload;
    next();
  } catch {
    return res.status(401).json({ error: 'Unauthorized — invalid or expired token' });
  }
}

module.exports = authMiddleware;
module.exports.tokenFromRequest = tokenFromRequest;
module.exports.revokeToken = revokeToken;
