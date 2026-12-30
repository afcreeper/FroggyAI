-- Durable cross-process atomic CAS backing store for daily JSONL logs archives.
-- Single-statement conditional UPDATE on version_sha serializes concurrent
-- writers across independent processes without relying on GitHub Contents API SHA.
CREATE TABLE IF NOT EXISTS company_log_archives (
  log_path TEXT PRIMARY KEY,
  content TEXT NOT NULL,
  version_sha TEXT NOT NULL,
  byte_length INTEGER NOT NULL CHECK (byte_length >= 0),
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS company_log_archive_events (
  log_path TEXT NOT NULL,
  event_id TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (log_path, event_id),
  FOREIGN KEY (log_path) REFERENCES company_log_archives(log_path) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_company_log_archives_updated
  ON company_log_archives(updated_at);
