-- Canonical durable audit events for The Pond.
-- event_id is the idempotency boundary: concurrent inserts serialize at the
-- database uniqueness constraint, not in a process-local queue.
CREATE TABLE IF NOT EXISTS company_audit_events (
  event_id TEXT PRIMARY KEY,
  workday_id TEXT,
  event_type TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  event_date TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_company_audit_events_workday_created
  ON company_audit_events(workday_id, created_at);
CREATE INDEX IF NOT EXISTS idx_company_audit_events_date_created
  ON company_audit_events(event_date, created_at);
