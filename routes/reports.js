// Daily reports API (Phase 5). Mounted at /api/businesses/:businessId/reports.
//
//   GET  /daily?date=YYYY-MM-DD          summary (JSON)           any member: only books they can read
//   GET  /daily/pdf?date=…&details=0|1   download PDF             any member: only books they can read
//   GET  /daily/excel?date=…&details=0|1 download Excel (.xlsx)   any member: only books they can read
//   POST /daily/send  { date, format?, recipients? }  + Idempotency-Key header   owner
//   GET  /history                        report history           owner
//   GET  /settings                       settings + allowed recipients            owner
//   PUT  /settings  { enabled, reportTime, timezone, format, recipients, includeDetails }   owner
//
// "Owner" is the business's Primary Admin, the same rule as every other
// business setting in the app. Report data is decrypted only here on the
// server, never logged, and files are never written to disk.
const express = require('express');
const auth = require('../middleware/authMiddleware');
const { getBusiness, hasBusinessAccess, requireBusinessOwner } = require('../middleware/authorize');
const reports = require('../services/reports/service');
const mailer = require('../services/reports/mailer');
const { createLimiter, limit } = require('../utils/rateLimit');
const { audit } = require('../utils/audit');
const { SheetsError } = require('../services/sheets/errors');

const router = express.Router({ mergeParams: true });
const IDEM_KEY_RE = /^[A-Za-z0-9_.:-]{8,128}$/;
const perUser = createLimiter({ windowMs: 10 * 60 * 1000, max: 60 });
const sendsPerBusiness = createLimiter({ windowMs: 60 * 60 * 1000, max: 20 });

// Any member of the business (owner, accepted team or book member).
async function member(req, res, next) {
  const biz = await getBusiness(req.params.businessId);
  if (!biz) return res.status(404).json({ error: 'Business not found' });
  if (!(await hasBusinessAccess(req.user.userId, biz.id))) return res.status(403).json({ error: 'Access denied' });
  req.business = biz;
  next();
}
const owner = requireBusinessOwner('businessId');

function fail(res, err, fallback) {
  if (err instanceof reports.ReportError) return res.status(err.status).json({ error: err.message, code: err.code });
  if (err instanceof SheetsError) {
    if (err.kind === 'rate_limit') res.set('Retry-After', String(Math.ceil((err.retryAfterMs || 10000) / 1000)));
    return res.status(err.httpStatus).json({ error: err.userMessage, code: err.kind === 'rate_limit' ? 'RATE_LIMITED' : 'STORAGE_UNAVAILABLE' });
  }
  console.error('[reports]', fallback, '-', err?.message);
  return res.status(500).json({ error: fallback });
}

// Builds the report for the books this user may read.
async function reportFor(req, { details = true } = {}) {
  const settings = await reports.getSettings(req.business.id);
  const date = String(req.query.date || '');
  reports.checkDate(date, settings.timezone);
  const books = await reports.readableBooks(req.user.userId, req.business);
  if (!books.length) throw new reports.ReportError(403, 'NO_BOOKS', 'You do not have access to any book in this business');
  return reports.buildReport({ business: req.business, books, date, timezone: settings.timezone, includeDetails: details });
}

const userLimit = limit(perUser, (req) => `reports:${req.user.userId}`);

router.get('/daily', auth, userLimit, member, async (req, res) => {
  try {
    const r = await reportFor(req, { details: false });
    const { toRupees } = require('../services/reports/calc');
    res.json({
      business: { id: req.business.id, name: req.business.name }, timezone: r.timezone, generatedAt: r.generatedAt,
      ...toRupees(r), entryCount: r.totals.count,
      // Books are shown to the owner as all books, to others as their own books only.
      scope: req.business.user_id === req.user.userId ? 'all_books' : 'my_books',
    });
  } catch (err) { fail(res, err, 'Could not build the report'); }
});

for (const kind of ['pdf', 'excel']) {
  router.get(`/daily/${kind}`, auth, userLimit, member, async (req, res) => {
    try {
      const r = await reportFor(req, { details: req.query.details !== '0' });
      const file = await reports.renderFile(r, kind);
      await reports.recordDownload({ business: req.business, date: r.date, format: kind, userId: req.user.userId, entryCount: r.totals.count });
      audit('report.download', { ok: true, user: req.user.userId, business: req.business.id, count: r.totals.count, code: kind });
      res.set({
        'Content-Type': file.contentType,
        'Content-Disposition': `attachment; filename="${file.filename}"`,
        'Content-Length': String(file.content.length),
        'Cache-Control': 'no-store',
        ...(file.trimmed ? { 'X-Report-Details-Omitted': '1' } : {}),
        ...(r.totals.unreadable ? { 'X-Report-Unreadable': String(r.totals.unreadable) } : {}),
      });
      res.send(file.content);
    } catch (err) { fail(res, err, 'Could not build the report'); }
  });
}

router.post('/daily/send', auth, owner,
  limit(sendsPerBusiness, (req) => `report-send:${req.params.businessId}`, 'Too many report emails. Please try again later.'),
  async (req, res) => {
    const key = req.get('Idempotency-Key');
    if (!key || !IDEM_KEY_RE.test(key)) return res.status(400).json({ error: 'Idempotency-Key header is required (8-128 letters, digits or - _ . :)' });
    const { date, format, recipients } = req.body || {};
    try {
      const { run, replayed } = await reports.sendNow({ business: req.business, date: String(date || ''), format, recipients, userId: req.user.userId, key });
      const status = run.emailStatus === 'sent' ? 200 : run.emailStatus === 'partial' ? 207 : ['retry_wait', 'sending', 'pending'].includes(run.emailStatus) ? 202 : 502;
      res.status(replayed ? 200 : status).json({ run, ...(replayed ? { replayed: true } : {}) });
    } catch (err) { fail(res, err, 'Could not send the report'); }
  });

router.get('/history', auth, owner, async (req, res) => {
  try {
    const n = Math.min(Math.max(parseInt(req.query.limit, 10) || 50, 1), 200);
    res.json({ runs: await reports.history(req.business.id, n) });
  } catch (err) { fail(res, err, 'Could not load the report history'); }
});

router.get('/settings', auth, owner, async (req, res) => {
  try {
    res.json({
      settings: await reports.getSettings(req.business.id),
      allowedRecipients: (await reports.allowedRecipients(req.business.id)).map(({ email, name, source }) => ({ email, name, source })),
      emailConfigured: mailer.configured(),
      schedulerOn: String(process.env.REPORT_SCHEDULER || 'on').toLowerCase() !== 'off',
    });
  } catch (err) { fail(res, err, 'Could not load report settings'); }
});

router.put('/settings', auth, owner, async (req, res) => {
  try {
    res.json({ settings: await reports.saveSettings(req.business.id, req.body, req.user.userId) });
  } catch (err) { fail(res, err, 'Could not save report settings'); }
});

module.exports = router;
