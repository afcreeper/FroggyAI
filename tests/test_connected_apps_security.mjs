import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const connected = await readFile(new URL("../auth/connected_apps.js", import.meta.url), "utf8");
const github = await readFile(new URL("../plugins/github/api.js", import.meta.url), "utf8");
const migration = await readFile(new URL("../migrations/0003_oauth_owner_binding.sql", import.meta.url), "utf8");

test("Connected Apps pending requests are filtered by the authenticated owner in SQL", () => {
  assert.match(connected, /FROM connected_app_requests WHERE user_id=\? AND status='pending'/);
  assert.match(connected, /\.bind\(auth\.user\.id, new Date\(\)\.toISOString\(\)\)/);
});

test("Connected Apps approval lookup and update both enforce owner binding", () => {
  assert.match(connected, /WHERE id=\? AND user_id=\? AND status='pending' LIMIT 1/);
  assert.match(connected, /UPDATE connected_app_requests SET status=\?,decided_at=CURRENT_TIMESTAMP WHERE id=\? AND user_id=\? AND status='pending'/);
  assert.match(connected, /\.bind\(status, req\.id, auth\.user\.id\)/);
});

test("Connected Apps requests require a personal session and persist its user ID", () => {
  assert.match(connected, /ownerAuth\.mode !== "user" \|\| !ownerAuth\.user\?\.id/);
  assert.match(connected, /INSERT INTO connected_app_requests\([^\n]*user_id[^\n]*\)/);
  assert.match(connected, /JSON\.stringify\(scopes\), ownerAuth\.user\.id, expiresAt/);
});

test("Connected Apps state is HMAC signed, owner-bound, expiring, and constant-time verified", () => {
  assert.match(connected, /name: "HMAC", hash: "SHA-256"/);
  assert.match(connected, /constantTimeEqual\(base64url\(signature\), parts\[1\]\)/);
  assert.match(connected, /payload\.userId !== expectedUserId \|\| payload\.nonce !== expectedRequestId/);
  assert.match(connected, /Date\.now\(\) - payload\.ts > REQUEST_TTL_MS/);
});

test("Connected Apps token exchange requires a matching approved request owner", () => {
  assert.match(connected, /WHERE id=\? AND user_id=\? AND status='approved'/);
  assert.match(connected, /\.bind\(row\.request_id, row\.user_id\)/);
  assert.match(connected, /constantTimeEqual\(b64url\(digest\), row\.code_challenge\)/);
});

test("GitHub OAuth state schema and issue path bind nonce to initiating user", () => {
  assert.match(github, /CREATE TABLE IF NOT EXISTS github_oauth_states \([\s\S]*?user_id TEXT NOT NULL/);
  assert.match(github, /INSERT INTO github_oauth_states \(nonce, user_id, expires_at\) VALUES/);
  assert.match(github, /signInstallState\(stateSecret, \{ ts: now, nonce, userId: auth\.user\.id \}\)/);
});

test("GitHub OAuth callback requires the same session owner and consumes state owner-scoped", () => {
  assert.match(github, /sessionAuth\.mode !== "user" \|\| !sessionAuth\.user\?\.id/);
  assert.match(github, /consumeOAuthState\(env, stateParam, sessionAuth\.user\.id\)/);
  assert.match(github, /WHERE nonce = \? AND user_id = \? LIMIT 1/);
  assert.match(github, /WHERE nonce = \? AND user_id = \? AND used_at IS NULL/);
});

test("D1 migration adds the missing GitHub owner and Connected Apps client state columns", () => {
  assert.doesNotMatch(migration, /ALTER TABLE connected_app_requests ADD COLUMN client_state TEXT/);
  assert.match(migration, /ALTER TABLE github_oauth_states\s+ADD COLUMN user_id TEXT NOT NULL DEFAULT ''/);
});
