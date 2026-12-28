# Connected Apps and GitHub OAuth security audit

**Branch:** `main`  
**Scope:** Connected Apps authorization and GitHub installation OAuth state. No deployment performed. Apply `migrations/0003_oauth_owner_binding.sql` to D1 before deploying these changes.

## Findings and changes

### 1. Connected Apps pending requests were globally visible

**Finding:** `GET /api/connections/requests/pending` selected every unexpired pending request. The query did not filter by the signed-in account.

**Change:** The SQL now filters by `user_id = ?` using `auth.user.id`. Filtering occurs in SQL, not after retrieval.

### 2. Connected Apps approvals were not bound to the initiating account

**Finding:** The request-creation endpoint was public and inserted pending rows without `user_id`. The decision query selected by request ID only, and the decision update assigned the current approver's user ID. A different signed-in account could therefore approve the request.

**Change:** Request creation now requires a personal authenticated FroggyAI session and stores that session's user ID immediately. The decision SELECT and UPDATE both include the same user ID. Legacy shared-password authentication is rejected for this flow. Existing pending rows with a NULL owner are invisible to users and cannot pass the new state/owner validation; restart those flows.

### 3. Connected Apps state was client-supplied and unsigned

**Finding:** The original `state` value was stored and echoed without server-side signature verification.

**Change:** The original client state is now stored separately as `client_state`. FroggyAI creates an HMAC-SHA256-signed state payload bound to the request ID and owner ID. Verification uses a constant-time signature comparison and checks the 10-minute request lifetime, owner ID, and request nonce. The schema initializer adds the `client_state` column to existing D1 databases. Configure `CONNECTED_APPS_STATE_SECRET` (recommended) or use the existing `GITHUB_WEBHOOK_SECRET`; this flow fails closed if neither is set. The legacy shared `APP_PASSWORD` is deliberately not used as the Connected Apps signing key.

### 4. PKCE and code exchange ownership

**Finding:** PKCE S256 was already required, but its challenge comparison used a normal string comparison. The code exchange also loaded request scopes by request ID without verifying that the request belonged to the code's user or was approved.

**Change:** PKCE comparison is now constant-time. Token exchange loads only an approved request whose `user_id` matches the authorization-code row. Resource access tokens remain hashed at rest, expire after one hour, and are rejected when expired or revoked. There is no refresh-token flow; clients must reauthorize after expiry.

### 5. GitHub installation OAuth state was not session-bound

**Finding:** `github_oauth_states` stored a nonce and expiry but no owner ID. The HMAC payload also omitted the initiating user. The callback validated signature and single-use status, but not the browser session that initiated the flow.

**Change:** The state row and signed payload now include the initiating user ID. The connect route stores the authenticated owner's ID. The callback requires a personal signed-in session and checks that the session user matches both the signed payload and database row before consuming the nonce. Existing rows receive an empty owner ID through a safe additive schema update and are rejected rather than trusted. The Connected Apps consent UI also displays the email address of the signed-in account being authorized.

### 6. Schema review

- `connected_app_requests` already had a nullable `user_id` column; the bug was that request creation left it NULL. New requests populate it.
- `connected_app_codes`, `connected_app_grants`, and `connected_app_audit` already have non-null `user_id` columns.
- `github_oauth_states` did **not** have `user_id`; migration `0003_oauth_owner_binding.sql` adds it, the runtime initializer has a guarded compatibility check, and new table definitions require it.
- Migration `0003_oauth_owner_binding.sql` also adds `client_state` to existing `connected_app_requests` tables; fresh schemas declare it directly.
- `auth_oauth_states` is the separate Google sign-in CSRF state table, not the Connected Apps or GitHub installation state table. It was not changed in this scoped audit.

## Regression checks

A source-level regression suite was added at `tests/test_connected_apps_security.mjs`. It checks SQL owner filters, session binding, HMAC/constant-time state verification, PKCE, token exchange ownership, and GitHub callback session binding. The existing `tests/test_github_plugin.mjs` mock was updated for owner-bound state rows, and a cross-account callback rejection test was added.

Run locally with:

```sh
node --test tests/test_connected_apps_security.mjs
```

## Manual two-account verification

1. Sign in as account A and start a Connected Apps authorization request.
2. Sign out and sign in as account B.
3. Confirm B's pending list does not contain A's request.
4. Submit A's request ID to B's decision endpoint; it must return 404 (not found for B) and must not issue a code.
5. Repeat the decision with no session; it must return 401.
6. Sign back in as A and approve the request; only A should receive the authorization code/grant.
7. For GitHub installation, start `/api/plugins/github/connect` as A, then complete the callback while signed in as B; it must be rejected. Complete it as A; the signed, unexpired, unused state should be accepted once only.
8. Exchange a valid Connected Apps code with the wrong PKCE verifier; exchange must fail. Replay a successfully exchanged code; it must fail.

## Limitations / not performed

- No production deployment or D1 mutation was performed from this audit.
- The two-account Connected Apps integration scenario requires a staging D1 database and real authenticated browser sessions; it is documented but not executed here. The GitHub callback test suite now simulates a second account and asserts that its callback is rejected.
- Existing one-hour access tokens have no refresh-token rotation mechanism; reauthorization is required after expiry.
- This audit did not add MCP account tools, change the public stateless MCP endpoint, alter web_fetch, or refactor the general authentication service.
