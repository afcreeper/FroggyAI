-- FroggyAI Plugin Manager & GitHub Plugin D1 Migration
-- Apply with: wrangler d1 execute froggyai-memory --file=migrations/0001_github_plugin.sql
-- (or via `cf` D1 execute once configured).

CREATE TABLE IF NOT EXISTS plugins (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  enabled INTEGER NOT NULL DEFAULT 1,
  config_json TEXT NOT NULL DEFAULT '{}',
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- Stores ONLY non-secret GitHub App installation metadata.
-- Access tokens and private keys are NEVER persisted in D1.
CREATE TABLE IF NOT EXISTS github_connections (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  installation_id TEXT NOT NULL UNIQUE,
  account_login TEXT NOT NULL,
  account_type TEXT NOT NULL DEFAULT 'User',
  app_slug TEXT NOT NULL DEFAULT '',
  selected_repos_json TEXT NOT NULL DEFAULT '[]',
  granted_permissions_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'connected' CHECK (status IN ('connected', 'disconnected', 'revoked')),
  connected_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  disconnected_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_github_connections_status_updated
  ON github_connections (status, updated_at DESC);

CREATE TABLE IF NOT EXISTS github_permissions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  scope_type TEXT NOT NULL CHECK (scope_type IN ('default', 'agent', 'repo', 'agent_repo')),
  agent_id TEXT NOT NULL DEFAULT '',
  repo_full_name TEXT NOT NULL DEFAULT '',
  action_id TEXT NOT NULL,
  decision TEXT NOT NULL CHECK (decision IN ('allow', 'ask', 'deny')),
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (scope_type, agent_id, repo_full_name, action_id)
);

CREATE INDEX IF NOT EXISTS idx_github_permissions_lookup
  ON github_permissions (scope_type, agent_id, repo_full_name, action_id);

CREATE TABLE IF NOT EXISTS github_approvals (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL,
  action_id TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  repo_full_name TEXT NOT NULL DEFAULT '',
  resource_summary TEXT NOT NULL DEFAULT '',
  params_json TEXT NOT NULL,
  diff_preview TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'denied', 'executed', 'failed', 'expired')),
  result_json TEXT,
  error_message TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  resolved_at TEXT,
  expires_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_github_approvals_status
  ON github_approvals (status, created_at DESC);

CREATE TABLE IF NOT EXISTS github_audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  event_type TEXT NOT NULL,
  agent_id TEXT NOT NULL DEFAULT '',
  action_id TEXT NOT NULL DEFAULT '',
  tool_name TEXT NOT NULL DEFAULT '',
  repo_full_name TEXT NOT NULL DEFAULT '',
  decision TEXT NOT NULL DEFAULT '',
  approval_id TEXT,
  status TEXT NOT NULL DEFAULT 'ok',
  summary TEXT NOT NULL DEFAULT '',
  details_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_github_audit_created_id
  ON github_audit_log (created_at DESC, id DESC);

-- Tracks issued OAuth/installation state nonces so each callback state is single-use.
CREATE TABLE IF NOT EXISTS github_oauth_states (
  nonce TEXT PRIMARY KEY,
  expires_at TEXT NOT NULL,
  used_at TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_github_oauth_states_expires
  ON github_oauth_states (expires_at);

