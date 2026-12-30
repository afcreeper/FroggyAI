-- Add durable retry scheduling to agent tasks.
-- NULL means the task is immediately eligible (including tasks created before this migration).
ALTER TABLE company_tasks ADD COLUMN next_attempt_at TEXT;
CREATE INDEX IF NOT EXISTS idx_company_tasks_retry_ready
  ON company_tasks(status, next_attempt_at, priority, created_at);
