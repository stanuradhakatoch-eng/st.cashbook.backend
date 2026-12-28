// Daily reports (Phase 5): settings, report building, history and email sends.
//
// PostgreSQL holds only settings and history (report_settings, report_runs).
// Transaction data is read from the store (services/reports/source.js), used in
// memory, and never saved anywhere else. Files are built in memory and never
// written to disk, so there are no temporary files to protect or clean up.
const crypto = require('node:crypto');
const db = require('../../db');
const { getBusiness } = require('../../middleware/authorize');
const { loadBooks } = require('./source');
const { buildDaily, formatMoney } = require('./calc');
const { renderPdf } = require('./pdf');
const { renderExcel } = require('./excel');
const mailer = require('./mailer');
const time = require('./time');
const { audit } = require('../../utils/audit');
const { maskEmail } = require('../../utils/mask');

const FORMATS = ['pdf', 'excel', 'both'];
const MAX_RECIPIENTS = 20;
const EMAIL_RE = /^[^\s@<>(),;:"\\[\]]{1,64}@[A-Za-z0-9.-]{1,253}\.[A-Za-z]{2,}$/;
const LEASE_MS = 10 * 60 * 1000;
const INSTANCE = `${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
const envInt = (name, def) => { const n = parseInt(process.env[name], 10); return Number.isFinite(n) && n > 0 ? n : def; };
const PDF_MAX_ROWS = () => envInt('REPORT_PDF_MAX_ENTRIES', 5000);
const EXCEL_MAX_ROWS = () => envInt('REPORT_EXCEL_MAX_ENTRIES', 50000);
const MAX_ATTEMPTS = () => envInt('REPORT_MAX_ATTEMPTS', 5);
// Minutes between automatic retries of a failed send (last value repeats).
const retryDelays = () => (process.env.REPORT_RETRY_DELAYS_MS || '300000,900000,1800000,3600000').split(',').map(Number).filter((n) => n > 0);

const nowIso = () => new Date().toISOString();
const newId = () => 'rpt_' + crypto.randomUUID().replace(/-/g, '');
const defaultTimezone = () => (time.isValidTimezone(process.env.REPORT_DEFAULT_TIMEZONE) ? process.env.REPORT_DEFAULT_TIMEZONE : 'Asia/Kolkata');

class ReportError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}

// ── access ───────────────────────────────────────────────────────────

// The books a user may see in this business: all of them for the owner,
// otherwise only books where they are an Accepted member (the same rule as the
// book pages). A business member without book access gets none.
async function readableBooks(userId, business) {
  if (business.user_id === userId) {
    const { rows } = await db.query('SELECT id, name FROM cashbooks WHERE business_id = $1 ORDER BY created_at ASC, name ASC', [business.id]);
    return rows;
  }
  const { rows } = await db.query(
    `SELECT c.id, c.name FROM cashbooks c
       JOIN book_members bm ON bm.book_id = c.id
      WHERE c.business_id = $1 AND bm.user_id = $2 AND bm.invite_status = 'Accepted'
      GROUP BY c.id, c.name, c.created_at
      ORDER BY c.created_at ASC, c.name ASC`,
    [business.id, userId]
  );
  return rows;
}

// ── settings ─────────────────────────────────────────────────────────

const parseList = (s) => { try { const v = JSON.parse(s || '[]'); return Array.isArray(v) ? v : []; } catch { return []; } };

function presentSettings(row) {
  return {
    enabled: !!(row && Number(row.enabled)),
    reportTime: row?.report_time || '21:00',
    timezone: row?.timezone || defaultTimezone(),
    format: row?.format || 'pdf',
    recipients: parseList(row?.recipients),
    includeDetails: row ? !!Number(row.include_details) : true,
    updatedAt: row?.updated_at || null,
  };
}

async function settingsRow(businessId) {
  const { rows } = await db.query('SELECT * FROM report_settings WHERE business_id = $1', [businessId]);
  return rows[0] || null;
}

const getSettings = async (businessId) => presentSettings(await settingsRow(businessId));

const normEmail = (e) => String(e || '').trim().toLowerCase();
const validEmail = (e) => e.length <= 254 && EMAIL_RE.test(e);

// Who may receive this business's report: the owner, the business email, and
// Accepted team members who can open at least one book (their login email,
// which they proved with an OTP). Each recipient gets only what they may see:
// the owner and the business email all books, a team member only their books.
async function allowedRecipients(businessId) {
  const out = new Map();
  const add = (email, name, source, userId = null) => {
    const e = normEmail(email);
    if (e && validEmail(e) && !out.has(e)) out.set(e, { email: e, name: name || '', source, userId });
  };
  const { rows: own } = await db.query(
    'SELECT b.email AS business_email, b.name AS business_name, u.email, u.name FROM businesses b JOIN users u ON u.id = b.user_id WHERE b.id = $1',
    [businessId]
  );
  if (own[0]) { add(own[0].email, own[0].name, 'owner'); add(own[0].business_email, own[0].business_name, 'business'); }
  const { rows: team } = await db.query(
    `SELECT u.id, u.email, COALESCE(u.name, bm.name) AS name FROM business_members bm
       JOIN users u ON u.id = bm.user_id
      WHERE bm.business_id = $1 AND bm.invite_status = 'Accepted'
        AND EXISTS (SELECT 1 FROM book_members bk JOIN cashbooks c ON c.id = bk.book_id
                     WHERE c.business_id = $2 AND bk.user_id = u.id AND bk.invite_status = 'Accepted')`,
    [businessId, businessId]
  );
  for (const t of team) add(t.email, t.name, 'team', t.id);
  return [...out.values()];
}

// The book IDs a recipient may see (same rule as readableBooks).
async function recipientBooks(recipient, business, allBooks) {
  if (recipient.source !== 'team') return allBooks.map((b) => b.id);
  return (await readableBooks(recipient.userId, business)).map((b) => b.id);
}

// Checks and stores the settings. Throws ReportError(400) with a clear message.
async function saveSettings(businessId, input, userId) {
  const cur = await getSettings(businessId);
  const next = { ...cur };
  const b = input || {};
  if (b.enabled !== undefined) { if (typeof b.enabled !== 'boolean') throw new ReportError(400, 'INVALID', 'enabled must be true or false'); next.enabled = b.enabled; }
  if (b.includeDetails !== undefined) { if (typeof b.includeDetails !== 'boolean') throw new ReportError(400, 'INVALID', 'includeDetails must be true or false'); next.includeDetails = b.includeDetails; }
  if (b.reportTime !== undefined) { if (!time.isValidTime(b.reportTime)) throw new ReportError(400, 'INVALID', 'Report time must be HH:MM (24-hour), for example 21:00'); next.reportTime = b.reportTime; }
  if (b.timezone !== undefined) { if (!time.isValidTimezone(b.timezone)) throw new ReportError(400, 'INVALID', 'Unknown timezone'); next.timezone = b.timezone; }
  if (b.format !== undefined) { if (!FORMATS.includes(b.format)) throw new ReportError(400, 'INVALID', 'Format must be pdf, excel or both'); next.format = b.format; }
  if (b.recipients !== undefined) {
    if (!Array.isArray(b.recipients) || b.recipients.length > MAX_RECIPIENTS) throw new ReportError(400, 'INVALID', `Recipients must be a list of up to ${MAX_RECIPIENTS} email addresses`);
    const list = [...new Set(b.recipients.map(normEmail))];
    const bad = list.find((e) => !validEmail(e));
    if (bad !== undefined) throw new ReportError(400, 'INVALID_RECIPIENT', 'One of the email addresses is not valid');
    const allowed = new Set((await allowedRecipients(businessId)).map((r) => r.email));
    if (list.some((e) => !allowed.has(e))) {
      throw new ReportError(400, 'RECIPIENT_NOT_ALLOWED', 'Reports can only be sent to the business owner, the business email or accepted team members');
    }
    next.recipients = list;
  }
  if (next.enabled && !next.recipients.length) throw new ReportError(400, 'NO_RECIPIENTS', 'Add at least one recipient to turn on automatic reports');

  // Turned on (or time moved) after today's time has passed: start tomorrow,
  // instead of sending a surprise report right away.
  const local = time.localParts(new Date(), next.timezone);
  const startTomorrow = next.enabled && local.time >= next.reportTime && (!cur.enabled || cur.reportTime !== next.reportTime || cur.timezone !== next.timezone);
  const now = nowIso();
  await db.query(
    `INSERT INTO report_settings (business_id, enabled, report_time, timezone, format, recipients, include_details, last_scheduled_date, updated_by, created_at, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$10)
     ON CONFLICT (business_id) DO UPDATE SET
       enabled = EXCLUDED.enabled, report_time = EXCLUDED.report_time, timezone = EXCLUDED.timezone, format = EXCLUDED.format,
       recipients = EXCLUDED.recipients, include_details = EXCLUDED.include_details, updated_by = EXCLUDED.updated_by, updated_at = EXCLUDED.updated_at,
       last_scheduled_date = CASE WHEN $11 THEN EXCLUDED.last_scheduled_date ELSE report_settings.last_scheduled_date END`,
    [businessId, next.enabled ? 1 : 0, next.reportTime, next.timezone, next.format, JSON.stringify(next.recipients), next.includeDetails ? 1 : 0,
      startTomorrow ? local.date : null, userId, now, startTomorrow]
  );
  audit('report.settings', { ok: true, user: userId, business: businessId, count: next.recipients.length, code: next.enabled ? 'enabled' : 'disabled' });
  return getSettings(businessId);
}

// ── building a report ────────────────────────────────────────────────

function checkDate(date, timezone) {
  if (!time.isValidDate(date)) throw new ReportError(400, 'INVALID_DATE', 'Date must be a real date in YYYY-MM-DD form');
  const today = time.localParts(new Date(), timezone).date;
  const ahead = time.daysBetween(today, date);
  if (ahead > 366 || ahead < -366 * 20) throw new ReportError(400, 'INVALID_DATE', 'Date is out of range');
}

// Everything the PDF, Excel, email and preview need. Figures in paise.
async function buildReport({ business, books, date, timezone, includeDetails }) {
  const data = await loadBooks(books); // Google Sheets / PostgreSQL; never IndexedDB
  return assemble({ business, data, date, timezone, includeDetails });
}

// data: output of loadBooks (already read), possibly a subset of books.
function assemble({ business, data, date, timezone, includeDetails }) {
  const report = buildDaily({ date, books: data });
  return { ...report, business: { id: business.id, name: business.name, logo: business.logo }, timezone, generatedAt: nowIso(), includeDetails: !!includeDetails };
}

// Too many rows for a readable file: keep the summary, drop the entry table.
function limitDetails(report, max) {
  if (!report.includeDetails || report.entries.length <= max) return { report, trimmed: false };
  return { report: { ...report, includeDetails: false }, trimmed: true };
}

const safeName = (s) => String(s || 'Business').replace(/[^A-Za-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40) || 'Business';
const fileName = (report, ext) => `Cashbook_Daily_Report_${safeName(report.business.name)}_${report.date}.${ext}`;

async function renderFile(report, kind) {
  if (kind === 'pdf') {
    const { report: r, trimmed } = limitDetails(report, PDF_MAX_ROWS());
    return { filename: fileName(report, 'pdf'), contentType: 'application/pdf', content: await renderPdf(r), trimmed };
  }
  const { report: r, trimmed } = limitDetails(report, EXCEL_MAX_ROWS());
  return { filename: fileName(report, 'xlsx'), contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', content: await renderExcel(r), trimmed };
}

// ── history ──────────────────────────────────────────────────────────

async function insertRun(run) {
  const now = nowIso();
  const row = {
    id: newId(), generation_status: 'pending', email_status: 'none', recipient_count: 0, sent_count: 0, deliveries: '[]',
    attempts: 0, created_at: now, updated_at: now, ...run,
  };
  const keys = Object.keys(row);
  const { rows } = await db.query(
    `INSERT INTO report_runs (${keys.join(', ')}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(', ')})
     ON CONFLICT (idempotency_key) DO NOTHING RETURNING *`,
    Object.values(row)
  );
  if (rows[0]) return { run: rows[0], created: true };
  const { rows: found } = await db.query('SELECT * FROM report_runs WHERE idempotency_key = $1', [run.idempotency_key]);
  return { run: found[0], created: false };
}

async function updateRun(id, fields) {
  const keys = Object.keys(fields);
  const { rows } = await db.query(
    `UPDATE report_runs SET ${keys.map((k, i) => `${k} = $${i + 2}`).join(', ')}, updated_at = $${keys.length + 2} WHERE id = $1 RETURNING *`,
    [id, ...Object.values(fields), nowIso()]
  );
  return rows[0];
}

// Downloads are kept in the history too (who, when, which date: no figures).
function recordDownload({ business, date, format, userId, entryCount }) {
  const now = nowIso();
  return insertRun({
    business_id: business.id, report_date: date, kind: 'download', idempotency_key: `download:${crypto.randomUUID()}`, format,
    generation_status: 'generated', generated_at: now, entry_count: entryCount, requested_by: userId,
  }).catch((e) => console.warn('[reports] could not record download:', e.message));
}

function presentRun(r, names) {
  return {
    id: r.id, reportDate: r.report_date, kind: r.kind, format: r.format,
    generationStatus: r.generation_status, emailStatus: r.email_status,
    recipientCount: Number(r.recipient_count) || 0, sentCount: Number(r.sent_count) || 0,
    deliveries: parseList(r.deliveries).map((d) => ({ to: d.to, status: d.status, code: d.code || null })),
    entryCount: r.entry_count === null || r.entry_count === undefined ? null : Number(r.entry_count),
    attempts: Number(r.attempts) || 0, failureCode: r.failure_code || null,
    requestedBy: names?.get(r.requested_by) || null,
    generatedAt: r.generated_at || null, sentAt: r.sent_at || null, createdAt: r.created_at, nextAttemptAt: r.next_attempt_at || null,
  };
}

async function history(businessId, limit = 50) {
  const { rows } = await db.query('SELECT * FROM report_runs WHERE business_id = $1 ORDER BY created_at DESC LIMIT $2', [businessId, limit]);
  const ids = [...new Set(rows.map((r) => r.requested_by).filter(Boolean))];
  let names = new Map();
  if (ids.length) {
    const { rows: u } = await db.query(`SELECT id, name FROM users WHERE id IN (${ids.map((_, i) => `$${i + 1}`).join(',')})`, ids);
    names = new Map(u.map((x) => [x.id, x.name]));
  }
  return rows.map((r) => presentRun(r, names));
}

// ── email runs (manual and scheduled) ────────────────────────────────

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const oneLine = (s) => String(s ?? '').replace(/[\r\n\t]+/g, ' ').trim();

function emailContent(report, files) {
  const name = oneLine(report.business.name);
  const day = time.formatDate(report.date);
  const t = report.totals;
  const lines = [
    ['Opening balance', formatMoney(t.opening)], ['Total cash in', formatMoney(t.cashIn)], ['Total cash out', formatMoney(t.cashOut)],
    ['Net for the day', formatMoney(t.net)], ['Closing balance', formatMoney(t.closing)], ['Entries', String(t.count)],
  ];
  const notes = [];
  if (t.unreadable) notes.push(`${t.unreadable} entries could not be read securely and are NOT included.`);
  if (t.invalid) notes.push(`${t.invalid} entries have invalid data and are NOT included.`);
  if (files.some((f) => f.trimmed)) notes.push('There were too many entries to list in an attachment; that attachment shows the summary only.');
  const subject = `Cashbook Daily Report – ${name} – ${day}`;
  const text = [
    `Cashbook Daily Report`, `${name} – ${day}`, '',
    ...lines.map(([k, v]) => `${k}: ${v}`), '', ...notes, notes.length ? '' : null,
    `Attached: ${files.map((f) => f.filename).join(', ')}`, '',
    'Confidential: this report is for authorised members of this business only. If you received it by mistake, please delete it.',
  ].filter((l) => l !== null).join('\n');
  const html = `<!DOCTYPE html><html><body style="margin:0;padding:24px;background:#F3F4F6;font-family:Segoe UI,Roboto,Arial,sans-serif;color:#111827">
<table width="100%" cellpadding="0" cellspacing="0"><tr><td align="center">
<table width="520" cellpadding="0" cellspacing="0" style="background:#fff;border-radius:12px;overflow:hidden">
<tr><td style="background:#2563EB;color:#fff;padding:20px 28px"><div style="font-size:18px;font-weight:700">Cashbook Daily Report</div><div style="font-size:13px;opacity:.9">${esc(name)} – ${esc(day)}</div></td></tr>
<tr><td style="padding:20px 28px"><table width="100%" cellpadding="6" cellspacing="0" style="font-size:14px;border-collapse:collapse">
${lines.map(([k, v]) => `<tr><td style="border-bottom:1px solid #E5E7EB;color:#6B7280">${esc(k)}</td><td align="right" style="border-bottom:1px solid #E5E7EB;font-weight:600">${esc(v)}</td></tr>`).join('')}
</table>
${notes.map((n) => `<p style="color:#DC2626;font-size:13px;font-weight:600">${esc(n)}</p>`).join('')}
<p style="font-size:13px;color:#374151">Attached: ${files.map((f) => esc(f.filename)).join(', ')}</p>
<p style="font-size:12px;color:#9CA3AF">Confidential: this report is for authorised members of this business only. If you received it by mistake, please delete it.</p>
</td></tr></table></td></tr></table></body></html>`;
  return { subject, text, html };
}

// Takes the run if no other server holds it and it still has work to do.
async function claim(runId) {
  const now = nowIso();
  const { rows } = await db.query(
    `UPDATE report_runs SET locked_until = $2, locked_by = $3, attempts = attempts + 1, updated_at = $4
      WHERE id = $1 AND email_status IN ('pending','sending','retry_wait')
        AND (locked_until IS NULL OR locked_until < $4)
        AND (next_attempt_at IS NULL OR next_attempt_at <= $4)
      RETURNING *`,
    [runId, new Date(Date.now() + LEASE_MS).toISOString(), INSTANCE, now]
  );
  return rows[0] || null;
}

// While we work, keep the lease (only if it is still ours).
const renew = (runId, fields) => db.query(
  `UPDATE report_runs SET deliveries = $3, sent_count = $4, sent_at = COALESCE(sent_at, $5), locked_until = $6, updated_at = $7
    WHERE id = $1 AND locked_by = $2`,
  [runId, INSTANCE, JSON.stringify(fields.deliveries), fields.sentCount, fields.sentAt, new Date(Date.now() + LEASE_MS).toISOString(), nowIso()]
);

function retryAt(attempts) {
  const d = retryDelays();
  return new Date(Date.now() + d[Math.min(attempts - 1, d.length - 1)]).toISOString();
}

// Builds the report and emails it to every recipient not yet done. Each
// recipient is a separate message, so one bad address doesn't block others and
// a retry sends only to those still missing. Never resends to a recipient
// already marked sent.
async function processRun(claimed) {
  const run = claimed;
  const deliveries = parseList(run.deliveries);
  const finish = async (fields) => {
    const done = await updateRun(run.id, { ...fields, locked_until: null, locked_by: null });
    audit('report.email', {
      ok: done.email_status === 'sent', user: run.requested_by, business: run.business_id,
      count: Number(done.sent_count) || 0, code: done.failure_code || done.email_status,
    });
    return done;
  };
  const retryOrFail = (code, extra = {}) => (Number(run.attempts) < MAX_ATTEMPTS()
    ? finish({ email_status: 'retry_wait', next_attempt_at: retryAt(Number(run.attempts)), failure_code: code, ...extra })
    : finish({ email_status: 'failed', next_attempt_at: null, failure_code: code, ...extra }));

  await updateRun(run.id, { email_status: 'sending', generation_status: 'generating' });

  const business = await getBusiness(run.business_id);
  if (!business) return finish({ email_status: 'failed', generation_status: 'failed', failure_code: 'BUSINESS_NOT_FOUND' });
  if (!mailer.configured()) return retryOrFail('EMAIL_NOT_CONFIGURED', { generation_status: 'pending' });

  const settings = await getSettings(business.id);
  const allowed = new Map((await allowedRecipients(business.id)).map((r) => [r.email, r]));
  const todo = deliveries.filter((d) => !['sent', 'rejected', 'not_allowed'].includes(d.status));
  // One report per set of books: everyone receives only the books they may see.
  const byScope = new Map(); // "bookId,bookId" → { content, attachments }
  const scopeOf = new Map(); // email → scope key
  let fullCount = null;
  try {
    const { rows: books } = await db.query('SELECT id, name FROM cashbooks WHERE business_id = $1 ORDER BY created_at ASC, name ASC', [business.id]);
    const data = await loadBooks(books); // one read for every recipient
    const opts = { business, date: run.report_date, timezone: settings.timezone, includeDetails: settings.includeDetails };
    fullCount = assemble({ ...opts, data }).totals.count;
    for (const d of todo) {
      const r = allowed.get(d.to);
      if (!r) continue; // removed from the team since: skipped below
      const ids = await recipientBooks(r, business, books);
      if (!ids.length) continue;
      const key = ids.join(',');
      scopeOf.set(d.to, key);
      if (byScope.has(key)) continue;
      const want = new Set(ids);
      const report = assemble({ ...opts, data: data.filter((b) => want.has(b.id)) });
      const files = [];
      for (const k of (run.format === 'both' ? ['pdf', 'excel'] : [run.format])) files.push(await renderFile(report, k));
      byScope.set(key, { content: emailContent(report, files), attachments: files.map((f) => ({ filename: f.filename, contentType: f.contentType, content: f.content })) });
    }
  } catch (err) {
    const code = err?.name === 'SheetsError' ? `storage_${err.kind}` : 'GENERATION_FAILED';
    if (err?.name !== 'SheetsError') console.error('[reports] generation failed:', err?.message);
    return retryOrFail(code, { generation_status: 'failed' });
  }
  await updateRun(run.id, { generation_status: 'generated', generated_at: nowIso(), entry_count: fullCount });

  let sentAt = run.sent_at || null;
  for (const d of todo) {
    const scope = byScope.get(scopeOf.get(d.to));
    if (!scope) { d.status = 'not_allowed'; d.code = 'RECIPIENT_NOT_ALLOWED'; continue; } // removed from the team, or no book left
    try {
      await mailer.send({ to: d.to, ...scope.content, attachments: scope.attachments });
      d.status = 'sent'; d.code = null; sentAt = sentAt || nowIso();
    } catch (err) {
      d.status = err.permanent ? 'rejected' : 'failed';
      d.code = err.code || 'EMAIL_UNAVAILABLE';
      console.warn(`[reports] email to ${maskEmail(d.to)} failed: ${d.code}`);
    }
    await renew(run.id, { deliveries, sentCount: deliveries.filter((x) => x.status === 'sent').length, sentAt });
  }

  const sent = deliveries.filter((x) => x.status === 'sent').length;
  const retryable = deliveries.filter((x) => x.status === 'failed');
  const problem = deliveries.find((x) => x.status !== 'sent');
  const common = { deliveries: JSON.stringify(deliveries), sent_count: sent, sent_at: sentAt, failure_code: problem?.code || null };
  if (retryable.length) return retryOrFail(retryable[0].code, common);
  return finish({ ...common, email_status: sent === deliveries.length ? 'sent' : sent ? 'partial' : 'failed', next_attempt_at: null });
}

// Manual "Send now". The Idempotency-Key makes a double click or a retried
// request return the first send instead of emailing again.
async function sendNow({ business, date, format, recipients, userId, key }) {
  const settings = await getSettings(business.id);
  checkDate(date, settings.timezone);
  const fmt = format || settings.format;
  if (!FORMATS.includes(fmt)) throw new ReportError(400, 'INVALID', 'Format must be pdf, excel or both');
  const list = recipients === undefined ? settings.recipients : recipients;
  if (!Array.isArray(list) || !list.length || list.length > MAX_RECIPIENTS) throw new ReportError(400, 'NO_RECIPIENTS', 'Choose at least one recipient (up to 20)');
  const to = [...new Set(list.map(normEmail))];
  if (to.some((e) => !validEmail(e))) throw new ReportError(400, 'INVALID_RECIPIENT', 'One of the email addresses is not valid');
  const allowed = new Set((await allowedRecipients(business.id)).map((r) => r.email));
  if (to.some((e) => !allowed.has(e))) throw new ReportError(400, 'RECIPIENT_NOT_ALLOWED', 'Reports can only be sent to the business owner, the business email or accepted team members');
  if (!mailer.configured()) throw new ReportError(503, 'EMAIL_NOT_CONFIGURED', 'Email is not set up on the server yet');

  const idem = `send:${business.id}:${userId}:${key}`;
  const { run, created } = await insertRun({
    business_id: business.id, report_date: date, kind: 'manual', idempotency_key: idem, format: fmt,
    email_status: 'pending', recipient_count: to.length, deliveries: JSON.stringify(to.map((e) => ({ to: e, status: 'pending' }))), requested_by: userId,
  });
  if (!created) {
    const same = run.report_date === date && run.format === fmt && JSON.stringify(parseList(run.deliveries).map((d) => d.to)) === JSON.stringify(to);
    if (!same) throw new ReportError(409, 'IDEMPOTENCY_CONFLICT', 'This send was already used for a different report. Please try again.');
    return { run: presentRun(run), replayed: true };
  }
  const claimed = await claim(run.id);
  const done = claimed ? await processRun(claimed) : run;
  return { run: presentRun(done), replayed: false };
}

// ── scheduler work (services/reports/scheduler.js calls these) ───────

// Creates today's scheduled run for every business whose time has come. The
// UNIQUE key scheduled:<business>:<date> means only one run per business and
// day can ever exist, however many servers run this at the same moment.
async function createDueRuns(now = new Date()) {
  const { rows } = await db.query('SELECT * FROM report_settings WHERE enabled = 1');
  let created = 0;
  for (const s of rows) {
    if (!time.isValidTimezone(s.timezone)) continue;
    const local = time.localParts(now, s.timezone);
    if (local.time < s.report_time) continue;
    if (s.last_scheduled_date && s.last_scheduled_date >= local.date) continue;
    const to = parseList(s.recipients);
    if (to.length) {
      const r = await insertRun({
        business_id: s.business_id, report_date: local.date, kind: 'scheduled', idempotency_key: `scheduled:${s.business_id}:${local.date}`,
        format: s.format, email_status: 'pending', recipient_count: to.length, deliveries: JSON.stringify(to.map((e) => ({ to: e, status: 'pending' }))),
      });
      if (r.created) created++;
    }
    await db.query(
      'UPDATE report_settings SET last_scheduled_date = $2 WHERE business_id = $1 AND (last_scheduled_date IS NULL OR last_scheduled_date < $2)',
      [s.business_id, local.date]
    );
  }
  return created;
}

// Runs that are due (new, waiting for a retry, or left half-done by a server
// that stopped), automatic or manual. Each is claimed first, so only one server works on it.
async function processDueRuns(limit = 10) {
  const now = nowIso();
  const { rows } = await db.query(
    `SELECT id FROM report_runs
      WHERE kind IN ('scheduled','manual') AND email_status IN ('pending','sending','retry_wait')
        AND (locked_until IS NULL OR locked_until < $1)
        AND (next_attempt_at IS NULL OR next_attempt_at <= $1)
      ORDER BY created_at ASC LIMIT $2`,
    [now, limit]
  );
  let processed = 0;
  for (const { id } of rows) {
    const claimed = await claim(id);
    if (!claimed) continue; // another server took it
    try { await processRun(claimed); processed++; } catch (err) {
      console.error('[reports] run failed:', err.message);
      await updateRun(id, { email_status: 'retry_wait', next_attempt_at: retryAt(Number(claimed.attempts)), locked_until: null, locked_by: null, failure_code: 'INTERNAL' }).catch(() => {});
    }
  }
  return processed;
}

module.exports = {
  ReportError, readableBooks, getSettings, saveSettings, allowedRecipients, checkDate, buildReport, renderFile,
  recordDownload, history, sendNow, createDueRuns, processDueRuns, presentRun, emailContent, FORMATS, INSTANCE,
};
