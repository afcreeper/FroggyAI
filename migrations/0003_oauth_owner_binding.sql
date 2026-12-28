-- FroggyAI Connected Apps and GitHub OAuth owner binding.
-- The Connected Apps tables are created by auth/connected_apps.js at runtime;
-- that initializer also adds client_state when upgrading an existing table.
-- This migration adds the missing owner column to the pre-existing GitHub OAuth
-- state table. Legacy rows receive an empty owner and are rejected by callbacks.

ALTER TABLE github_oauth_states
  ADD COLUMN user_id TEXT NOT NULL DEFAULT '';
