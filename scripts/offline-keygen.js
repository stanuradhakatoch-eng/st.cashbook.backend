// Create a CASHBOOK_OFFLINE_KEY_SECRET (32 random bytes, base64) for the
// browser's encrypted offline queue (Phase 4).
//
//   npm run offline:keygen             print a new secret (for a secret store, e.g. Render → Environment)
//   npm run offline:keygen -- --save   add a new secret to this backend's .env, without printing it
//
// It must be DIFFERENT from CASHBOOK_ENCRYPTION_KEY (the server refuses to use
// the same value). --save never replaces an existing secret: entries waiting in
// browsers would become unreadable. To rotate, see PHASE_4_OFFLINE.md.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const secret = crypto.randomBytes(32).toString('base64');
if (!process.argv.includes('--save')) {
  console.log(secret);
  process.exit(0);
}
const file = path.resolve(__dirname, '..', '.env');
const old = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
if (/^CASHBOOK_OFFLINE_KEY_SECRET=\S+/m.test(old)) {
  console.log('CASHBOOK_OFFLINE_KEY_SECRET is already set in .env. Nothing changed.');
  process.exit(1);
}
const eol = old.includes('\r\n') ? '\r\n' : '\n';
const lines = ['# Phase 4: secret for the per-user keys of the browser offline queue. Not the Phase 3 key. Never commit or share.',
  `CASHBOOK_OFFLINE_KEY_SECRET=${secret}`, 'CASHBOOK_OFFLINE_KEY_ID=o1'];
const body = old.replace(/^CASHBOOK_OFFLINE_KEY_SECRET=\s*$/m, '').replace(/^CASHBOOK_OFFLINE_KEY_ID=.*$/m, '');
fs.writeFileSync(file, body + (body && !body.endsWith('\n') ? eol : '') + lines.join(eol) + eol, { mode: 0o600 });
console.log('Added CASHBOOK_OFFLINE_KEY_SECRET (key ID o1) to .env. The secret was not printed.');
