// Safe image upload for business logos (no packages beyond the existing multer).
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const multer = require('multer');

const UPLOAD_DIR = path.resolve(process.env.UPLOAD_DIR || path.join(__dirname, '..', 'uploads'));

// Allowed types, identified by their first bytes, never by the client's name.
const SIGNATURES = [
  { ext: 'jpg',  mime: 'image/jpeg', test: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  { ext: 'png',  mime: 'image/png',  test: (b) => b.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) },
  { ext: 'webp', mime: 'image/webp', test: (b) => b.slice(0, 4).toString('latin1') === 'RIFF' && b.slice(8, 12).toString('latin1') === 'WEBP' },
];
const ALLOWED_MIME = new Set(SIGNATURES.map((s) => s.mime));

const detectType = (buf) => SIGNATURES.find((s) => buf.length >= 12 && s.test(buf)) || null;

// Multer keeps the file in memory (max 2 MB), so nothing reaches the disk until
// the content has been checked.
const logoUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 2 * 1024 * 1024, files: 1, fields: 5 },
  fileFilter: (req, file, cb) => cb(null, ALLOWED_MIME.has(file.mimetype)),
}).single('logo');

// Express middleware wrapper that turns multer errors into 400 responses.
function acceptLogo(req, res, next) {
  logoUpload(req, res, (err) => {
    if (!err) return next();
    const msg = err.code === 'LIMIT_FILE_SIZE' ? 'Logo must be 2 MB or smaller' : 'Invalid upload';
    return res.status(400).json({ error: msg });
  });
}

// Writes a checked image to /uploads under a random name. Returns the public path or null.
function saveImage(file, prefix) {
  if (!file?.buffer) return null;
  const type = detectType(file.buffer);
  if (!type) return null;
  const name = `${prefix}-${Date.now()}-${crypto.randomBytes(8).toString('hex')}.${type.ext}`;
  fs.mkdirSync(UPLOAD_DIR, { recursive: true });
  fs.writeFileSync(path.join(UPLOAD_DIR, name), file.buffer, { flag: 'wx' });
  return `/uploads/${name}`;
}

module.exports = { UPLOAD_DIR, acceptLogo, saveImage, detectType };
