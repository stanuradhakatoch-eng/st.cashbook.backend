// Central security settings. Read once at startup; the server refuses to start
// when a required secret is missing or weak.
require('dotenv').config({ quiet: true });

const IS_PROD = process.env.NODE_ENV === 'production';

function loadJwtSecret() {
  const secret = process.env.JWT_SECRET || '';
  if (secret.length < 32) {
    // Fail closed: never fall back to a built-in secret.
    throw new Error('JWT_SECRET is missing or shorter than 32 characters. Set a long random value in .env.');
  }
  return secret;
}

const JWT_SECRET = loadJwtSecret();
const JWT_EXPIRY = process.env.JWT_EXPIRY || '7d';
const COOKIE_MAX_AGE = 7 * 24 * 60 * 60 * 1000;

// Demo OTPs (returned in the response / printed to the console) are a local
// development aid only. Never in production, and only when explicitly enabled.
const DEMO_OTP_ALLOWED = !IS_PROD && process.env.ALLOW_DEMO_OTP === 'true';

// SameSite: production defaults to 'none' (frontend and API may be on different
// sites). If the frontend reaches the API through its own domain, set
// COOKIE_SAMESITE=lax for stronger CSRF protection.
const SAME_SITE = (process.env.COOKIE_SAMESITE || (IS_PROD ? 'none' : 'lax')).toLowerCase();
const COOKIE_OPTS = {
  httpOnly: true,
  sameSite: SAME_SITE,
  secure: IS_PROD || SAME_SITE === 'none', // browsers require Secure with SameSite=None
  path: '/',
};

const DEV_ORIGINS = [
  'http://localhost:5173',
  'http://localhost:4173',
  'http://localhost:8081',
  'http://localhost:8082',
  'http://localhost:8083',
  'http://localhost:19006',
];
const PROD_ORIGINS = [
  'https://cashbook-mykd.onrender.com',
  'https://cashbook-ejj2.onrender.com',
  'https://cashbook-app-83p6.onrender.com',
];
const ENV_ORIGINS = (process.env.CORS_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean);
const ALLOWED_ORIGINS = new Set([...PROD_ORIGINS, ...ENV_ORIGINS, ...(IS_PROD ? [] : DEV_ORIGINS)]);

const smsConfigured = () => {
  const sid = process.env.TWILIO_ACCOUNT_SID;
  return !!(sid && sid !== 'your_twilio_account_sid_here' && process.env.TWILIO_AUTH_TOKEN && process.env.TWILIO_VERIFY_SERVICE_SID);
};
const emailConfigured = () => !!(process.env.SMTP_USER && process.env.SMTP_PASS);

module.exports = {
  IS_PROD, JWT_SECRET, JWT_EXPIRY, COOKIE_MAX_AGE, COOKIE_OPTS,
  DEMO_OTP_ALLOWED, ALLOWED_ORIGINS, smsConfigured, emailConfigured,
};
