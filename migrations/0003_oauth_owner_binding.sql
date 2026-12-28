-- FroggyAI Connected Apps and GitHub OAuth owner binding.
-- Apply this migration before deploying the owner-bound authorization handlers.
-- Existing unbound requests/states retain NULL/empty owners and are rejected; users
-- must restart those authorization flows.

ALTER TABLE connected_app_requests ADD COLUMN client_state TEXT;

ALTER TABLE github_oauth_states
  ADD COLUMN user_id TEXT NOT NULL DEFAULT '';
