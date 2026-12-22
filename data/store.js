// OTP store only — user persistence is handled by models/User.js
const crypto = require('crypto');
const { User } = require('../models');

const OTP_TTL_MS = 5 * 60 * 1000;
const MAX_ATTEMPTS = 5;

// Only an HMAC of each code is kept, under a key that exists only in memory.
const HMAC_KEY = crypto.randomBytes(32);
const digest = (otp) => crypto.createHmac('sha256', HMAC_KEY).update(String(otp)).digest();

const otpStore = new Map(); // key -> { hash, expiresAt, attempts }

const cleanup = setInterval(() => {
  const now = Date.now();
  for (const [k, v] of otpStore) if (v.expiresAt <= now) otpStore.delete(k);
}, 60_000);
cleanup.unref();

function generateOtp() {
  return String(crypto.randomInt(100000, 1000000));
}

module.exports = {
  MAX_ATTEMPTS,
  generateOtp,

  // ── OTP ───────────────────────────────────────────────────
  // A new code replaces any earlier one for the same recipient.
  saveOtp(key, otp) {
    otpStore.set(key, { hash: digest(otp), expiresAt: Date.now() + OTP_TTL_MS, attempts: 0 });
  },

  hasOtp(key) {
    const record = otpStore.get(key);
    return !!record && record.expiresAt > Date.now();
  },

  deleteOtp(key) {
    otpStore.delete(key);
  },

  // Single use: a correct code is deleted. After MAX_ATTEMPTS wrong codes the
  // OTP is deleted too, and a new one must be requested.
  verifyOtp(key, inputOtp) {
    const record = otpStore.get(key);
    if (!record) return { valid: false, reason: 'OTP not found or already used. Please request a new OTP.' };
    if (Date.now() > record.expiresAt) {
      otpStore.delete(key);
      return { valid: false, reason: 'OTP expired. Please request a new OTP.' };
    }
    const ok = crypto.timingSafeEqual(record.hash, digest(String(inputOtp)));
    if (!ok) {
      record.attempts++;
      if (record.attempts >= MAX_ATTEMPTS) {
        otpStore.delete(key);
        return { valid: false, locked: true, reason: 'Too many incorrect attempts. Please request a new OTP.' };
      }
      return { valid: false, reason: 'Invalid OTP' };
    }
    otpStore.delete(key);
    return { valid: true };
  },

  // ── User helpers (delegated to User model) ────────────────
  findOrCreateUser: (key, type) => User.findOrCreate(key, type),
  findUserById:     (id)        => User.findById(id),
  updateUser:       (id, fields) => User.updateProfile(id, fields),
};
