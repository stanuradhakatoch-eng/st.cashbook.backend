// Serves /uploads/<file> only to logged-in users who may see it. Replaces the
// old public express.static. Stored URLs keep working (same path).
//   bill-<bookId>-...      → anyone who can read that book (accepted members)
//   business-<bizId>-...   → anyone with access to that business
// Login comes from the httpOnly cookie (works for <img>/<iframe>) or a Bearer header.
const express = require('express');
const fs = require('fs');
const path = require('path');
const router = express.Router();
const db = require('../db');
const auth = require('../middleware/authMiddleware');
const { getBookAccess, allows, hasBusinessAccess } = require('../middleware/authorize');
const { UPLOAD_DIR } = require('../utils/upload');

const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,200}$/;
const INLINE_TYPES = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif', pdf: 'application/pdf' };

async function canSeeFile(userId, name) {
  const bill = name.match(/^bill-(.+)-\d{10,}-[A-Za-z0-9]+\.[A-Za-z0-9]+$/);
  if (bill) {
    const { rows } = await db.query('SELECT business_id FROM cashbooks WHERE id = $1', [bill[1]]);
    if (!rows[0]) return false;
    return allows(await getBookAccess(userId, rows[0].business_id, bill[1]), 'read');
  }
  const logo = name.match(/^business-(.+)-\d{10,}(-[a-f0-9]+)?\.[A-Za-z0-9]+$/);
  if (logo) return hasBusinessAccess(userId, logo[1]);
  return false;
}

router.get('/:name', auth, async (req, res) => {
  const { name } = req.params;
  if (!SAFE_NAME.test(name) || name.includes('..')) return res.status(400).json({ error: 'Invalid file name' });

  if (!(await canSeeFile(req.user.userId, name))) return res.status(404).json({ error: 'File not found' });

  const file = path.join(UPLOAD_DIR, name);
  if (path.dirname(file) !== UPLOAD_DIR || !fs.existsSync(file)) return res.status(404).json({ error: 'File not found' });

  const ext = name.split('.').pop().toLowerCase();
  const type = INLINE_TYPES[ext];
  res.set({
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'private, max-age=300',
    // Even if a file contains HTML or script, it cannot run as this site.
    'Content-Security-Policy': "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox",
  });
  if (type) {
    res.type(type);
    if (type === 'application/pdf') res.removeHeader('Content-Security-Policy'); // PDF viewer needs it off
  } else {
    res.type('application/octet-stream');
    res.attachment(name);
  }
  res.sendFile(file);
});

module.exports = router;
