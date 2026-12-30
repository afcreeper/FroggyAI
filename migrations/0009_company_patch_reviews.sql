-- Persistent patch proposal, review, test-verification, and promotion records for The Pond.
-- Status transitions, separation of duties, and audit references are enforced server-side.
CREATE TABLE IF NOT EXISTS company_patch_proposals (
  proposal_id TEXT PRIMARY KEY,
  workday_id TEXT NOT NULL,
  task_id TEXT,
  agent_id TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '',
  primary_path TEXT NOT NULL,
  affected_paths_json TEXT NOT NULL,
  changes_json TEXT NOT NULL,
  combined_sha256 TEXT NOT NULL,
  byte_length INTEGER NOT NULL CHECK (byte_length >= 0),
  security_sensitive INTEGER NOT NULL DEFAULT 0 CHECK (security_sensitive IN (0, 1)),
  status TEXT NOT NULL DEFAULT 'proposed'
    CHECK (status IN (
      'proposed', 'pending_review', 'approved', 'verified',
      'promoted', 'rejected', 'changes_requested', 'cancelled', 'failed'
    )),
  security_review_status TEXT NOT NULL DEFAULT 'not_required'
    CHECK (security_review_status IN ('not_required', 'pending', 'approved', 'rejected', 'changes_requested')),
  qa_review_status TEXT NOT NULL DEFAULT 'pending'
    CHECK (qa_review_status IN ('pending', 'approved', 'rejected', 'changes_requested')),
  promotion_status TEXT NOT NULL DEFAULT 'not_promoted'
    CHECK (promotion_status IN ('not_promoted', 'authorized', 'promoted', 'failed')),
  promotion_authorized_by TEXT,
  promotion_authorized_at TEXT,
  promotion_result_json TEXT,
  promoted_at TEXT,
  assigned_reviewers_json TEXT NOT NULL DEFAULT '[]',
  audit_refs_json TEXT NOT NULL DEFAULT '[]',
  idempotency_key TEXT,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (workday_id) REFERENCES company_workdays(workday_id) ON DELETE CASCADE,
  FOREIGN KEY (task_id) REFERENCES company_tasks(task_id) ON DELETE SET NULL,
  UNIQUE (workday_id, idempotency_key)
);

CREATE TABLE IF NOT EXISTS company_patch_reviews (
  review_id TEXT PRIMARY KEY,
  proposal_id TEXT NOT NULL,
  reviewer_id TEXT NOT NULL,
  reviewer_role TEXT NOT NULL,
  decision TEXT NOT NULL CHECK (decision IN ('approved', 'rejected', 'changes_requested')),
  note TEXT NOT NULL DEFAULT '',
  proposal_version INTEGER NOT NULL CHECK (proposal_version >= 1),
  idempotency_key TEXT NOT NULL,
  audit_event_id TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (proposal_id) REFERENCES company_patch_proposals(proposal_id) ON DELETE CASCADE,
  UNIQUE (proposal_id, idempotency_key),
  UNIQUE (proposal_id, reviewer_id, decision)
);

CREATE TABLE IF NOT EXISTS company_patch_test_runs (
  test_run_id TEXT PRIMARY KEY,
  proposal_id TEXT NOT NULL,
  runner_id TEXT NOT NULL,
  runner_role TEXT NOT NULL,
  passed INTEGER NOT NULL CHECK (passed IN (0, 1)),
  summary TEXT NOT NULL DEFAULT '',
  workspace TEXT,
  command TEXT,
  proposal_sha256 TEXT NOT NULL,
  proposal_version INTEGER NOT NULL CHECK (proposal_version >= 1),
  idempotency_key TEXT NOT NULL,
  audit_event_id TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (proposal_id) REFERENCES company_patch_proposals(proposal_id) ON DELETE CASCADE,
  UNIQUE (proposal_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_company_patch_proposals_workday_status
  ON company_patch_proposals(workday_id, status, created_at);
CREATE INDEX IF NOT EXISTS idx_company_patch_proposals_agent_path
  ON company_patch_proposals(agent_id, primary_path, created_at);
CREATE INDEX IF NOT EXISTS idx_company_patch_proposals_task
  ON company_patch_proposals(task_id);
CREATE INDEX IF NOT EXISTS idx_company_patch_reviews_proposal
  ON company_patch_reviews(proposal_id, created_at);
CREATE INDEX IF NOT EXISTS idx_company_patch_test_runs_proposal
  ON company_patch_test_runs(proposal_id, created_at);
