require('dotenv').config({ quiet: true });
require('./utils/asyncErrors'); // must run before any router is created

const express      = require('express');
const cors         = require('cors');
const cookieParser = require('cookie-parser');
const { execSync } = require('child_process');
const { IS_PROD, ALLOWED_ORIGINS } = require('./config/security'); // throws if JWT_SECRET is missing/weak
const { syncAll }  = require('./models');
const { verifyConnection } = require('./services/emailService');

const app  = express();
const PORT = process.env.PORT || 3001;

// Behind Render's proxy the client IP is in X-Forwarded-For (used by rate limits).
const TRUST_PROXY = process.env.TRUST_PROXY ?? (IS_PROD ? '1' : '');
if (TRUST_PROXY !== '') app.set('trust proxy', /^\d+$/.test(TRUST_PROXY) ? Number(TRUST_PROXY) : TRUST_PROXY);
app.disable('x-powered-by');

// ── CORS: explicit allowlist only ─────────────────────────────
// Add origins with CORS_ORIGINS=https://foo.com,https://bar.com (no wildcards).
// Browser requests from any other origin are refused before reaching a route,
// which also blocks cross-site form posts (CSRF).
app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (!origin || ALLOWED_ORIGINS.has(origin)) return next();
  return res.status(403).json({ error: 'Origin not allowed' });
});
app.use(cors({
  origin: (origin, cb) => cb(null, origin || false), credentials: true,
  // Report downloads: the file name and the "incomplete report" flags.
  exposedHeaders: ['Content-Disposition', 'X-Report-Unreadable', 'X-Report-Details-Omitted'],
}));

// ── Security headers ──────────────────────────────────────────
app.use((req, res, next) => {
  res.set({
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'same-origin',
  });
  if (req.path.startsWith('/api/')) res.set('Cache-Control', 'no-store'); // financial data: never cached
  next();
});

app.use(cookieParser());
app.use(express.json({ limit: '1mb' }));

// Request log without tokens or query strings
app.use((req, res, next) => {
  const p = req.path.replace(/^(\/api\/invitations\/)[^/]+/, '$1<token>');
  console.log(`[${new Date().toISOString()}] ${req.method} ${p}`);
  next();
});

// ── Routes ────────────────────────────────────────────────────
app.use('/uploads', require('./routes/files')); // login + permission required (was public)
app.use('/api/auth',       require('./routes/auth'));
app.use('/api/businesses', require('./routes/businesses'));
app.use('/api/businesses/:businessId/cashbooks',                              require('./routes/cashbooks'));
app.use('/api/businesses/:businessId/cashbooks/:bookId/transactions',         require('./routes/transactions'));
app.use('/api/transactions', require('./routes/transactions').flat); // same handlers, ?businessId=&bookId=
app.use('/api/businesses/:businessId/cashbooks/:bookId/parties',              require('./routes/parties'));
app.use('/api/businesses/:businessId/cashbooks/:bookId/members',              require('./routes/members'));
app.use('/api/businesses/:businessId/cashbooks/:bookId/invitations',          require('./routes/bookInvitations'));
app.use('/api/invitations', require('./routes/invitations'));
app.use('/api/users',      require('./routes/users'));
app.use('/api/offline',    require('./routes/offline')); // Phase 4: key for the browser's encrypted offline queue
app.use('/api/businesses/:businessId/team', require('./routes/businessTeam'));
app.use('/api/businesses/:businessId/reports', require('./routes/reports')); // Phase 5: daily reports

// ── Health check ──────────────────────────────────────────────
app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', time: new Date().toISOString(), version: '1.0.0' });
});

// ── 404 / Error handlers ──────────────────────────────────────
app.use((req, res) => res.status(404).json({ error: `${req.method} ${req.path} not found` }));
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Invalid JSON body' });
  if (err.type === 'entity.too.large')    return res.status(413).json({ error: 'Request body too large' });
  console.error('[Error]', req.method, req.path, '-', err.message);
  if (res.headersSent) return;
  res.status(500).json({ error: 'Internal server error' }); // never send stack traces to clients
});

// Safety net: log instead of letting one stray rejection stop the server.
process.on('unhandledRejection', (reason) => {
  console.error('[unhandledRejection]', reason instanceof Error ? reason.message : reason);
});

// ── Startup: sync DB models first, then listen ────────────────
async function start() {
  try {
    await syncAll();           // create tables + seed roles
  } catch (err) {
    console.error('[startup] DB sync failed:', err.message);
    process.exit(1);
  }

  // Google Sheets check — best-effort, never blocks startup. Transaction
  // routes answer 503 until the spreadsheet is reachable.
  const sheetsCfg = require('./services/sheets/client').config();
  console.log(`[startup] Transaction storage: ${sheetsCfg.store}`);
  if (sheetsCfg.useSheets) {
    if (!sheetsCfg.ok) console.warn('[startup] Google Sheets is not configured:', sheetsCfg.problems.join('; '));
    else require('./services/sheets/transactionRepo').ensureReady()
      .then(() => console.log('[startup] Google Sheets ready (sheet:', sheetsCfg.sheetName + ')'))
      .catch((e) => console.warn('[startup] Google Sheets not ready (non-fatal):', e.kind));
  }

  // SMTP verify — best-effort, never blocks server startup
  require('./services/reports/scheduler').start(); // Phase 5: automatic daily reports

  verifyConnection().catch(err =>
    console.warn('[startup] SMTP check failed (non-fatal):', err.message)
  );

  const server = app.listen(PORT, '0.0.0.0', () => {
    console.log(`\n[server] CashBook API → http://0.0.0.0:${PORT}`);
    console.log(`[server] Health     → http://0.0.0.0:${PORT}/api/health\n`);
  });

  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE' && !IS_PROD) {
      console.warn(`[server] Port ${PORT} in use — killing existing process...`);
      try {
        const out    = execSync(`netstat -ano | findstr :${PORT} | findstr LISTENING`, { encoding: 'utf8' });
        const oldPid = out.trim().split(/\s+/).pop();
        if (oldPid && !isNaN(oldPid)) {
          execSync(`taskkill /F /PID ${oldPid}`);
          console.log(`[server] Killed PID ${oldPid}. Retrying in 1s...`);
          setTimeout(() => server.listen(PORT), 1000);
        }
      } catch {
        console.error(`[server] Could not free port ${PORT}. Close it manually.`);
        process.exit(1);
      }
    } else {
      throw err;
    }
  });
}

if (require.main === module) start();

module.exports = { app, start };
