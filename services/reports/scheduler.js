// Automatic daily reports. Every minute (REPORT_SCHEDULER_INTERVAL_MS):
//   1. create today's run for each business whose report time has passed
//      (in the business's own timezone), and
//   2. send the runs that are due: new ones, retries, and runs a stopped server
//      left half-done (their lease has run out).
//
// All state is in PostgreSQL (report_settings, report_runs), so a restart loses
// nothing and catches up the same day. The UNIQUE run key and the lease make it
// safe to run several backend instances: each report is created once and sent
// by one server. Missed days are not sent later (no back-filling).
//
// REPORT_SCHEDULER=off turns it off on this server (for example on extra
// instances, or while testing).
const service = require('./service');

let timer = null;
let busy = false;

async function tick(now = new Date()) {
  if (busy) return { skipped: true }; // a slow tick never overlaps the next one
  busy = true;
  try {
    const created = await service.createDueRuns(now);
    const processed = await service.processDueRuns();
    return { created, processed };
  } catch (err) {
    console.error('[reports] scheduler tick failed:', err.message);
    return { error: true };
  } finally {
    busy = false;
  }
}

function start() {
  if (String(process.env.REPORT_SCHEDULER || 'on').toLowerCase() === 'off') {
    console.log('[reports] Daily report scheduler: off (REPORT_SCHEDULER=off)');
    return;
  }
  const every = Math.max(1000, parseInt(process.env.REPORT_SCHEDULER_INTERVAL_MS, 10) || 60000);
  timer = setInterval(() => { tick(); }, every);
  timer.unref();
  setTimeout(() => { tick(); }, Math.min(every, 5000)).unref(); // catch up soon after a restart
  console.log(`[reports] Daily report scheduler: on (every ${Math.round(every / 1000)}s)`);
}

function stop() { if (timer) clearInterval(timer); timer = null; }

module.exports = { start, stop, tick };
