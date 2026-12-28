const Model = require('./Model');

// Report history and job state (Phase 5): what was generated or emailed, when,
// and whether it worked. Never amounts, remarks or other transaction data.
//
// idempotency_key is UNIQUE, which is what stops duplicates:
//   scheduled:<businessId>:<YYYY-MM-DD>   one automatic report per business and day
//   send:<businessId>:<userId>:<key>      one manual send per Idempotency-Key
//   download:<random>                     downloads, history only
// locked_until/locked_by is a lease: a server takes a run only when no other
// server holds it, so two backend instances never send the same report.
class ReportRun extends Model {
  static tableName = 'report_runs';

  static columns = {
    id:                'TEXT PRIMARY KEY',
    business_id:       'TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE',
    report_date:       'TEXT NOT NULL',
    kind:              "TEXT NOT NULL CHECK (kind IN ('scheduled','manual','download'))",
    idempotency_key:   'TEXT NOT NULL',
    format:            'TEXT NOT NULL',
    generation_status: "TEXT NOT NULL DEFAULT 'pending'",  // pending | generating | generated | failed
    email_status:      "TEXT NOT NULL DEFAULT 'none'",     // none | pending | sending | sent | partial | failed
    recipient_count:   'INTEGER NOT NULL DEFAULT 0',
    sent_count:        'INTEGER NOT NULL DEFAULT 0',
    deliveries:        "TEXT NOT NULL DEFAULT '[]'",       // [{ to, status, code }]
    entry_count:       'INTEGER',
    attempts:          'INTEGER NOT NULL DEFAULT 0',
    next_attempt_at:   'TEXT',
    locked_until:      'TEXT',
    locked_by:         'TEXT',
    failure_code:      'TEXT',
    requested_by:      'TEXT REFERENCES users(id) ON DELETE SET NULL',
    generated_at:      'TEXT',
    sent_at:           'TEXT',
    created_at:        'TEXT DEFAULT (CURRENT_TIMESTAMP)',
    updated_at:        'TEXT DEFAULT (CURRENT_TIMESTAMP)',
  };

  static get indexes() {
    return [
      'CREATE UNIQUE INDEX IF NOT EXISTS idx_report_runs_key ON report_runs(idempotency_key)',
      'CREATE INDEX IF NOT EXISTS idx_report_runs_business ON report_runs(business_id, created_at)',
    ];
  }
}

module.exports = ReportRun;
