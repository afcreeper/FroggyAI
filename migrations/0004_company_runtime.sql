-- Durable state for The Pond's Render-hosted Company runtime.
CREATE TABLE IF NOT EXISTS company_workdays (
  workday_id TEXT PRIMARY KEY,
  decision TEXT NOT NULL CHECK (decision IN ('approved', 'denied')),
  reason TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL CHECK (status IN ('denied', 'waking', 'active', 'shutdown')),
  started_at TEXT,
  version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS company_agents (
  workday_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  name TEXT NOT NULL,
  role TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('idle', 'active')),
  sequence INTEGER NOT NULL,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (workday_id, agent_id),
  UNIQUE (workday_id, sequence),
  FOREIGN KEY (workday_id) REFERENCES company_workdays(workday_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS company_events (
  event_id TEXT PRIMARY KEY,
  workday_id TEXT NOT NULL,
  type TEXT NOT NULL,
  speaker TEXT,
  message TEXT,
  payload_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (workday_id) REFERENCES company_workdays(workday_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_company_agents_workday_sequence
  ON company_agents(workday_id, sequence);
CREATE INDEX IF NOT EXISTS idx_company_events_workday_created
  ON company_events(workday_id, created_at);
