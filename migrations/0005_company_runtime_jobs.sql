-- Durable review queue consumed by the Render Company background worker.
CREATE TABLE IF NOT EXISTS company_runtime_jobs (
  job_id TEXT PRIMARY KEY,
  workday_id TEXT NOT NULL,
  job_type TEXT NOT NULL CHECK (job_type IN ('shutdown_review')),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'running', 'completed')),
  run_at TEXT NOT NULL,
  lease_until TEXT,
  worker_id TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (workday_id) REFERENCES company_workdays(workday_id) ON DELETE CASCADE,
  UNIQUE (workday_id, job_type)
);
CREATE INDEX IF NOT EXISTS idx_company_runtime_jobs_due
  ON company_runtime_jobs(status, run_at, lease_until);
