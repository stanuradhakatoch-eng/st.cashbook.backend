// Report email delivery, behind one small interface so the provider can change
// without touching the report code:
//
//   send({ to, subject, text, html, attachments }) → { messageId }
//   throws MailError { code, permanent }
//
// Providers (REPORT_EMAIL_PROVIDER):
//   smtp (default)  the app's existing Nodemailer SMTP connection (SMTP_* env),
//                   the same one that sends login OTPs.
//   test            automated tests only (NODE_ENV=test): writes each message to
//                   REPORT_EMAIL_TEST_OUTBOX (a folder) instead of sending it, and
//                   can simulate failures from REPORT_EMAIL_TEST_CONTROL (a JSON file:
//                   { "fail": { "<address or *>": "perm" | "temp" } }).
//
// Credentials stay in environment variables on the server: never in the
// database, the browser or a log line.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

class MailError extends Error {
  constructor(code, permanent) { super(code); this.name = 'MailError'; this.code = code; this.permanent = permanent; }
}

function provider() {
  const p = (process.env.REPORT_EMAIL_PROVIDER || 'smtp').toLowerCase();
  if (p === 'test' && process.env.NODE_ENV !== 'test') return 'disabled'; // never in a real run
  return p === 'test' ? 'test' : p === 'smtp' ? 'smtp' : 'disabled';
}

function configured() {
  const p = provider();
  if (p === 'test') return true;
  if (p === 'smtp') return !!(process.env.SMTP_USER && process.env.SMTP_PASS);
  return false;
}

// SMTP outcome → our code. 5xx: the server refused this recipient for good.
// Everything else (4xx, connection, timeout) may work later: retry.
function classify(err) {
  const rc = Number(err?.responseCode);
  if (err?.code === 'EAUTH') return new MailError('EMAIL_AUTH_FAILED', false);
  if (err?.code === 'EENVELOPE' || (rc >= 500 && rc < 600)) return new MailError('RECIPIENT_REJECTED', true);
  if (rc >= 400 && rc < 500) return new MailError('EMAIL_TEMPORARY_FAILURE', false);
  return new MailError('EMAIL_UNAVAILABLE', false);
}

function testSend(msg) {
  let fail = {};
  try { fail = JSON.parse(fs.readFileSync(process.env.REPORT_EMAIL_TEST_CONTROL, 'utf8')).fail || {}; } catch { /* no control file */ }
  const mode = fail[msg.to] || fail['*'];
  if (mode === 'perm') throw new MailError('RECIPIENT_REJECTED', true);
  if (mode === 'temp') throw new MailError('EMAIL_UNAVAILABLE', false);
  const dir = process.env.REPORT_EMAIL_TEST_OUTBOX;
  const messageId = `<test-${crypto.randomUUID()}@cashbook.test>`;
  if (dir) {
    fs.mkdirSync(dir, { recursive: true });
    const record = {
      messageId, to: msg.to, subject: msg.subject, text: msg.text, html: msg.html,
      attachments: (msg.attachments || []).map((a) => ({ filename: a.filename, contentType: a.contentType, base64: a.content.toString('base64') })),
    };
    fs.writeFileSync(path.join(dir, `${Date.now()}-${crypto.randomBytes(4).toString('hex')}.json`), JSON.stringify(record));
  }
  return { messageId };
}

async function send(msg) {
  const p = provider();
  if (!configured()) throw new MailError('EMAIL_NOT_CONFIGURED', false);
  if (p === 'test') return testSend(msg);
  const { getTransporter } = require('../emailService');
  const from = process.env.SMTP_FROM || process.env.SMTP_USER;
  try {
    const info = await getTransporter().sendMail({
      from: `"CashBook Reports" <${from}>`, to: msg.to, subject: msg.subject, text: msg.text, html: msg.html,
      attachments: msg.attachments, headers: { 'X-Auto-Response-Suppress': 'All' },
    });
    if (info.rejected?.length) throw Object.assign(new Error('rejected'), { code: 'EENVELOPE' });
    return { messageId: info.messageId };
  } catch (err) {
    throw err instanceof MailError ? err : classify(err);
  }
}

module.exports = { send, configured, provider, MailError, classify };
