-- Role-based access control table for The Pond Company Console.
-- Links strictly to FroggyAI's existing users table (migration 0002) without
-- altering chatbot auth tables or granting self-service role escalation.
CREATE TABLE IF NOT EXISTS company_console_roles (
  user_id TEXT PRIMARY KEY,
  role TEXT NOT NULL CHECK (role IN ('viewer', 'operator', 'admin')),
  granted_by TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_company_console_roles_role
  ON company_console_roles(role);
