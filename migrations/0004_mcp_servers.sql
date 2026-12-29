-- FroggyAI Custom MCP Servers Registry D1 Migration
-- Stores ONLY non-secret MCP server connection metadata.
-- Bearer tokens or API keys must be supplied via Worker environment variables
-- referenced by `auth_env_var` (never stored in plaintext in D1).

CREATE TABLE IF NOT EXISTS mcp_servers (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  endpoint_url TEXT NOT NULL,
  icon_key TEXT NOT NULL DEFAULT '',
  icon_url TEXT NOT NULL DEFAULT '',
  auth_header TEXT NOT NULL DEFAULT 'Authorization',
  auth_prefix TEXT NOT NULL DEFAULT 'Bearer ',
  auth_env_var TEXT NOT NULL DEFAULT '',
  permission_mode TEXT NOT NULL DEFAULT 'allow' CHECK (permission_mode IN ('allow', 'ask', 'deny')),
  enabled INTEGER NOT NULL DEFAULT 1,
  owner_id TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_mcp_servers_enabled_updated
  ON mcp_servers (enabled, updated_at DESC);
