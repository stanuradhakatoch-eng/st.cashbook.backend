// Create a CASHBOOK_ENCRYPTION_KEY (32 random bytes, base64).
//
//   npm run encryption:keygen             print a new key (for a secret store, e.g. Render → Environment)
//   npm run encryption:keygen -- --save   add a new key to this backend's .env, without printing it
//
// --save never replaces an existing key: entries encrypted with it would become
// unreadable. To rotate, see PHASE_3_ENCRYPTION.md (keys are versioned).
// Use a different key for local development and production.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const key = crypto.randomBytes(32).toString('base64');
if (!process.argv.includes('--save')) {
  console.log(key);
  process.exit(0);
}
const file = path.resolve(__dirname, '..', '.env');
const old = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
if (/^CASHBOOK_ENCRYPTION_KEY=\S+/m.test(old)) {
  console.log('CASHBOOK_ENCRYPTION_KEY is already set in .env. Nothing changed (replacing it would make saved entries unreadable).');
  process.exit(1);
}
const eol = old.includes('\r\n') ? '\r\n' : '\n';
const lines = ['# Phase 3: AES-256-GCM key for transaction data in Google Sheets. Never commit or share. Back it up in a password manager.',
  `CASHBOOK_ENCRYPTION_KEY=${key}`, 'CASHBOOK_ENCRYPTION_KEY_ID=k1'];
const body = old.replace(/^CASHBOOK_ENCRYPTION_KEY=\s*$/m, '').replace(/^CASHBOOK_ENCRYPTION_KEY_ID=.*$/m, '');
fs.writeFileSync(file, body + (body && !body.endsWith('\n') ? eol : '') + lines.join(eol) + eol, { mode: 0o600 });
console.log('Added CASHBOOK_ENCRYPTION_KEY (key ID k1) to .env. The key was not printed.');
console.log('Back up this key safely: without it, entries saved in Google Sheets cannot be read.');
