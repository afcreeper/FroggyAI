-- Durable break scheduling, agent checkpointing, sequential pause/resume,
-- and break-time tracking for The Pond workdays.
-- Keeps company_agents.status intact ('idle' | 'active') without rebuilding tables.

CREATE TABLE IF NOT EXISTS company_workday_breaks (
  break_id TEXT PRIMARY KEY,
  workday_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('scheduled', 'entering', 'active', 'resuming', 'completed', 'cancelled')),
  scheduled_start_at TEXT NOT NULL,
  scheduled_end_at TEXT,
  started_at TEXT,
  resume_started_at TEXT,
  ended_at TEXT,
  duration_ms INTEGER NOT NULL DEFAULT 0 CHECK (duration_ms >= 0),
  reason TEXT NOT NULL DEFAULT '',
  announced_by TEXT NOT NULL DEFAULT 'Tod',
  version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (workday_id) REFERENCES company_workdays(workday_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_company_workday_breaks_workday
  ON company_workday_breaks(workday_id, scheduled_start_at);

-- Enforce at most one open (entering/active/resuming) break per workday atomically in SQL.
CREATE UNIQUE INDEX IF NOT EXISTS idx_company_workday_breaks_one_open
  ON company_workday_breaks(workday_id)
  WHERE status IN ('entering', 'active', 'resuming');

CREATE TABLE IF NOT EXISTS company_agent_break_states (
  break_id TEXT NOT NULL,
  workday_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  sequence INTEGER NOT NULL CHECK (sequence BETWEEN 1 AND 15),
  status TEXT NOT NULL CHECK (status IN ('active', 'checkpointed', 'on_break', 'resumed')),
  checkpoint_json TEXT NOT NULL DEFAULT '{}',
  checkpointed_at TEXT,
  entered_break_at TEXT,
  resumed_at TEXT,
  PRIMARY KEY (break_id, agent_id),
  UNIQUE (break_id, sequence),
  FOREIGN KEY (break_id) REFERENCES company_workday_breaks(break_id) ON DELETE CASCADE,
  FOREIGN KEY (workday_id) REFERENCES company_workdays(workday_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_company_agent_break_states_seq
  ON company_agent_break_states(break_id, sequence);
