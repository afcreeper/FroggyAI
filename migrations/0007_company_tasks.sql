-- Durable agent task queue. Tasks are scoped to an approved workday and
-- may be reclaimed after a worker lease expires.
CREATE TABLE IF NOT EXISTS company_tasks (
  task_id TEXT PRIMARY KEY,
  workday_id TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  priority INTEGER NOT NULL DEFAULT 3 CHECK (priority BETWEEN 1 AND 5),
  assigned_agent_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'running', 'completed', 'failed', 'cancelled')),
  idempotency_key TEXT NOT NULL,
  attempt_count INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 3 CHECK (max_attempts BETWEEN 1 AND 10),
  lease_owner TEXT,
  lease_until TEXT,
  result_summary TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  started_at TEXT,
  completed_at TEXT,
  FOREIGN KEY (workday_id) REFERENCES company_workdays(workday_id) ON DELETE CASCADE,
  UNIQUE (workday_id, idempotency_key)
);

CREATE TABLE IF NOT EXISTS company_task_dependencies (
  task_id TEXT NOT NULL,
  depends_on_task_id TEXT NOT NULL,
  PRIMARY KEY (task_id, depends_on_task_id),
  FOREIGN KEY (task_id) REFERENCES company_tasks(task_id) ON DELETE CASCADE,
  FOREIGN KEY (depends_on_task_id) REFERENCES company_tasks(task_id) ON DELETE CASCADE,
  CHECK (task_id <> depends_on_task_id)
);

CREATE INDEX IF NOT EXISTS idx_company_tasks_claim
  ON company_tasks(workday_id, status, priority, created_at, lease_until);
CREATE INDEX IF NOT EXISTS idx_company_task_dependencies_parent
  ON company_task_dependencies(depends_on_task_id);
