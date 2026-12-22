const express = require('express');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const router = express.Router();
const store = require('../data/store');
const authMiddleware = require('../middleware/authMiddleware');
const { revokeToken, tokenFromRequest } = require('../middleware/authMiddleware');
const { sendOtpEmail } = require('../services/emailService');
const { sendOtpSms, verifyOtpSms } = require('../services/smsService');
const { User } = require('../models');
const {
  JWT_SECRET, JWT_EXPIRY, COOKIE_MAX_AGE, COOKIE_OPTS, DEMO_OTP_ALLOWED, smsConfigured, emailConfigured,
} = require('../config/security');
const { createLimiter, limit } = require('../utils/rateLimit');
const { maskRecipient } = require('../utils/mask');

function setAuthCookie(res, token) {
  res.cookie('cashbook_token', token, { ...COOKIE_OPTS, maxAge: COOKIE_MAX_AGE });
}

function signToken(user) {
  return jwt.sign(
    { userId: user.id, mobile: user.mobile, email: user.email },
    JWT_SECRET,
    { expiresIn: JWT_EXPIRY, algorithm: 'HS256', jwtid: crypto.randomUUID() }
  );
}

// ── Rate limits (in memory) ──────────────────────────────
const MIN = 60 * 1000;
const sendPerRecipient     = createLimiter({ windowMs: MIN,      max: 5 });
const sendPerRecipientHour = createLimiter({ windowMs: 60 * MIN, max: 20 });
const sendPerIp            = createLimiter({ windowMs: 10 * MIN, max: 10 });
const verifyPerIp          = createLimiter({ windowMs: 10 * MIN, max: 20 });
const verifyPerRecipient   = createLimiter({ windowMs: 60 * MIN, max: 30 });

const ipKey = (req) => req.ip || 'unknown';

function normalizeMobile(mobile) {
  let m = String(mobile).replace(/\s/g, '');
  if (m.length === 10) m = '+91' + m;
  else if (!m.startsWith('+')) m = '+' + m;
  return m;
}

const isValidMobile = (m) => /^\+?[0-9]{10,13}$/.test(m);
const isValidEmail  = (e) => typeof e === 'string' && e.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e);
const isOtpFormat   = (o) => /^\d{6}$/.test(o);

// Reads { mobile | email } from a body. Returns { key, type } or { error }.
function readIdentity(body) {
  const { mobile, email } = body || {};
  if (mobile !== undefined && mobile !== null && mobile !== '') {
    if (typeof mobile !== 'string' && typeof mobile !== 'number') return { error: 'Invalid mobile number format' };
    const key = normalizeMobile(mobile);
    if (!isValidMobile(key)) return { error: 'Invalid mobile number format' };
    return { key, type: 'mobile' };
  }
  if (email !== undefined && email !== null && email !== '') {
    const key = String(email).trim().toLowerCase();
    if (!isValidEmail(key)) return { error: 'Invalid email address format' };
    return { key, type: 'email' };
  }
  return { error: 'mobile or email required' };
}

function tooMany(res, retryAfter, message) {
  res.set('Retry-After', String(retryAfter));
  return res.status(429).json({ error: message });
}

// ─────────────────────────────────────────────────────────
// POST /api/auth/send-otp
// ─────────────────────────────────────────────────────────
router.post('/send-otp', limit(sendPerIp, ipKey, 'Too many OTP requests from this network. Try again later.'), async (req, res) => {
  const id = readIdentity(req.body);
  if (id.error) return res.status(400).json({ error: id.error });
  const { key, type } = id;
  const isMobile = type === 'mobile';

  const perMin = sendPerRecipient.hit(key);
  if (!perMin.allowed) return tooMany(res, perMin.retryAfter, 'Too many OTP requests. Try again in 1 minute.');
  const perHour = sendPerRecipientHour.hit(key);
  if (!perHour.allowed) return tooMany(res, perHour.retryAfter, 'Too many OTP requests. Try again later.');

  const serviceReady = isMobile ? smsConfigured() : emailConfigured();

  // No delivery service: only a flagged local dev setup may use a demo OTP.
  if (!serviceReady) {
    if (!DEMO_OTP_ALLOWED) {
      console.warn(`[OTP] ${isMobile ? 'SMS' : 'Email'} service not configured — OTP not sent to ${maskRecipient(key)}`);
      return res.status(503).json({ error: `${isMobile ? 'SMS' : 'Email'} login is not available right now. Please try another method or try again later.` });
    }
    const otp = store.generateOtp();
    store.saveOtp(key, otp);
    console.log(`[DEV OTP] ${maskRecipient(key)} → ${otp}  (ALLOW_DEMO_OTP is on — never enable in production)`);
    return res.json({
      success: true, type,
      message: `OTP generated (no ${isMobile ? 'SMS' : 'email'} service — development mode)`,
      _demo_otp: otp,
    });
  }

  try {
    if (isMobile) {
      store.deleteOtp(key); // Twilio Verify owns the code from here on
      await sendOtpSms({ to: key });
    } else {
      const otp = store.generateOtp();
      store.saveOtp(key, otp);
      try {
        await sendOtpEmail({ to: key, otp });
      } catch (err) {
        store.deleteOtp(key);
        throw err;
      }
    }
    console.log(`[OTP] sent to ${maskRecipient(key)} via ${isMobile ? 'SMS' : 'email'}`);
    return res.json({
      success: true, type,
      message: isMobile ? `OTP sent to ${key}` : `OTP sent to ${key}. Check your inbox.`,
    });
  } catch (err) {
    console.error(`[OTP] ${isMobile ? 'SMS' : 'email'} send failed for ${maskRecipient(key)}:`, err.message);
    return res.status(502).json({ error: `Could not send the OTP by ${isMobile ? 'SMS' : 'email'}. Please try again.` });
  }
});

// Checks a code for a recipient: the local store (email, dev demo codes) or
// Twilio Verify (mobile). Returns { valid, reason, status }.
async function checkOtp(key, type, code) {
  const perKey = verifyPerRecipient.hit(key);
  if (!perKey.allowed) return { valid: false, status: 429, reason: 'Too many attempts. Please try again later.' };

  if (type === 'email' || store.hasOtp(key)) {
    const r = store.verifyOtp(key, code);
    return { valid: r.valid, reason: r.reason, status: r.locked ? 429 : 400 };
  }
  if (!smsConfigured()) return { valid: false, status: 400, reason: 'OTP not found or already used. Please request a new OTP.' };
  try {
    const ok = await verifyOtpSms({ to: key, code });
    return { valid: ok, status: 400, reason: ok ? undefined : 'Invalid OTP' };
  } catch (err) {
    console.error('[OTP] SMS verification error:', err.message);
    return { valid: false, status: 502, reason: 'Verification service error. Please try again.' };
  }
}

// ─────────────────────────────────────────────────────────
// POST /api/auth/verify-otp
// ─────────────────────────────────────────────────────────
router.post('/verify-otp', limit(verifyPerIp, ipKey, 'Too many verification attempts. Try again later.'), async (req, res) => {
  const id = readIdentity(req.body);
  const code = req.body?.otp === undefined || req.body?.otp === null ? '' : String(req.body.otp).trim();
  if (id.error || !code) return res.status(400).json({ error: 'mobile/email and otp are required' });
  if (!isOtpFormat(code)) return res.status(400).json({ error: 'Invalid OTP' });

  const result = await checkOtp(id.key, id.type, code);
  if (!result.valid) return res.status(result.status).json({ error: result.reason });

  try {
    const user = await store.findOrCreateUser(id.key, id.type);
    const token = signToken(user);
    setAuthCookie(res, token);
    return res.json({
      success: true,
      // Kept for API clients (mobile app) that send a Bearer header. The web
      // app ignores it and relies on the httpOnly cookie.
      token,
      user: { id: user.id, name: user.name, mobile: user.mobile, email: user.email },
    });
  } catch (err) {
    console.error('[verify-otp] DB error:', err.message);
    return res.status(500).json({ error: 'Login failed. Please try again.' });
  }
});

// ─────────────────────────────────────────────────────────
// GET /api/auth/me
// ─────────────────────────────────────────────────────────
router.get('/me', authMiddleware, async (req, res) => {
  try {
    const user = await store.findUserById(req.user.userId);
    if (!user) return res.status(404).json({ error: 'User not found' });
    return res.json({ user: { id: user.id, name: user.name, mobile: user.mobile, email: user.email } });
  } catch (err) {
    console.error('[GET /me] DB error:', err.message);
    return res.status(500).json({ error: 'Failed to fetch user' });
  }
});

// ─────────────────────────────────────────────────────────
// PATCH /api/auth/me — update name / email / mobile (OTP needed to change contact details)
// ─────────────────────────────────────────────────────────
router.patch('/me', authMiddleware, async (req, res) => {
  const { name, email, mobile, otpMobile, otpEmail } = req.body || {};
  const userId = req.user.userId;

  if (name !== undefined && name !== null && String(name).length > 100)
    return res.status(400).json({ error: 'Name is too long.' });

  try {
    const currentUser = await User.findById(userId);
    if (!currentUser) return res.status(404).json({ error: 'User not found' });

    const mobileStr = mobile !== undefined && mobile !== null && mobile !== '' ? normalizeMobile(mobile) : null;
    const emailStr  = email !== undefined && email !== null && email !== '' ? String(email).trim().toLowerCase() : null;
    const mobileChanged = mobileStr !== null && mobileStr !== (currentUser.mobile || '') && String(mobile).trim() !== (currentUser.mobile || '');
    const emailChanged  = emailStr !== null && emailStr !== (currentUser.email || '').toLowerCase();

    if (mobileChanged && !isValidMobile(mobileStr)) return res.status(400).json({ error: 'Invalid mobile number format' });
    if (emailChanged && !isValidEmail(emailStr))   return res.status(400).json({ error: 'Invalid email address format' });

    if (mobileChanged) {
      const existing = await User.findOne({ mobile: mobileStr });
      if (existing && existing.id !== userId)
        return res.status(409).json({ error: 'This mobile number is already linked to another account.' });
    }
    if (emailChanged) {
      const existing = await User.findOne({ email: emailStr });
      if (existing && existing.id !== userId)
        return res.status(409).json({ error: 'This email is already linked to another account.' });
    }

    if (mobileChanged) {
      if (!otpMobile) return res.status(400).json({ error: 'OTP is required to change mobile number.' });
      const r = await checkOtp(mobileStr, 'mobile', String(otpMobile).trim());
      if (!r.valid) return res.status(r.status).json({ error: `Mobile OTP error: ${r.reason}` });
    }
    if (emailChanged) {
      if (!otpEmail) return res.status(400).json({ error: 'OTP is required to change email.' });
      const r = await checkOtp(emailStr, 'email', String(otpEmail).trim());
      if (!r.valid) return res.status(r.status).json({ error: `Email OTP error: ${r.reason}` });
    }

    const fields = {};
    if (name !== undefined && name !== null && String(name).trim() !== (currentUser.name || '')) fields.name = String(name).trim();
    if (emailChanged)  fields.email  = emailStr;
    if (mobileChanged) fields.mobile = mobileStr;

    if (!Object.keys(fields).length) {
      return res.json({ success: true, user: { id: currentUser.id, name: currentUser.name, mobile: currentUser.mobile, email: currentUser.email } });
    }

    const updated = await User.updateProfile(userId, fields);
    if (!updated) return res.status(404).json({ error: 'User not found' });
    return res.json({ success: true, user: { id: updated.id, name: updated.name, mobile: updated.mobile, email: updated.email } });
  } catch (err) {
    console.error('[PATCH /me] error:', err.message);
    if (err.message?.includes('UNIQUE') || err.code === '23505') {
      const field = err.message?.includes('mobile') ? 'mobile number' : 'email';
      return res.status(409).json({ error: `This ${field} is already in use by another account.` });
    }
    return res.status(500).json({ error: 'Failed to update profile.' });
  }
});

// ─────────────────────────────────────────────────────────
// POST /api/auth/logout — clears the cookie and revokes the token (in memory)
// ─────────────────────────────────────────────────────────
router.post('/logout', (req, res) => {
  const token = tokenFromRequest(req);
  if (token) {
    try {
      const payload = jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'] });
      revokeToken(payload);
    } catch { /* already invalid */ }
  }
  res.clearCookie('cashbook_token', COOKIE_OPTS);
  return res.json({ success: true });
});

module.exports = router;
