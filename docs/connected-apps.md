# FroggyAI Connected Apps

Connected Apps uses a server-side allowlist and an OAuth-style authorization-code flow with PKCE (S256). An Account ID is an identifier only; it never grants access. Starting an authorization request requires an authenticated personal FroggyAI session; the request is bound to that account when created, and only that account can view or decide it. Every authorization decision is made explicitly while signed in to FroggyAI.

Apply `migrations/0003_oauth_owner_binding.sql` to the D1 database before deploying the updated Worker. The Connected Apps tables are created by the runtime schema initializer, which also adds `client_state` if an older table exists; the migration therefore only adds the missing owner column to the pre-existing GitHub OAuth state table. The state-signing key uses `CONNECTED_APPS_STATE_SECRET` when configured, then falls back to the existing `AUTH_STATE_SECRET`; `GITHUB_WEBHOOK_SECRET` is a final compatibility fallback. The deployed FroggyAI Worker already has `AUTH_STATE_SECRET`, so no additional secret is required. Signed authorization state is HMAC-SHA256 protected, bound to the request ID and owner ID, and expires with the 10-minute request window. Do not use the shared legacy `APP_PASSWORD` as the state-signing secret.

## Configure trusted clients

Set the Worker environment variable `CONNECTED_APPS_CLIENTS` to a JSON array. Register only clients you control or have independently verified. Every callback URL must be an exact HTTPS URL; wildcards and callback URL patterns are not supported.

Example (replace all example values before enabling a real integration):

```json
[
  {
    "client_id": "replace-with-the-client-id",
    "name": "Example ChatGPT Connector",
    "redirect_uris": ["https://example.com/oauth/callback"],
    "allowed_scopes": ["chats:read", "chats:write"]
  }
]
```

The client ID is public metadata, not a secret. Do not put client secrets, access tokens, or account credentials in this setting. If a client needs a secret-based confidential-client flow, implement that separately; this implementation is a public PKCE client.

## Supported permissions

- `chats:read`: list the signed-in owner's saved conversations and read an individual conversation's message history.
- `chats:write`: create a conversation and rename an existing conversation owned by the signed-in account.

The current API does **not** grant permission to read message contents, send messages, delete conversations, access memories, change account settings, or manage sessions. The Read & Write consent button grants only the scopes actually requested by the registered client. Access tokens expire after one hour and can be revoked from Settings → Connected Apps.

## Client flow

1. Generate a high-entropy PKCE verifier (43–128 URL-safe characters), its SHA-256 S256 challenge, and a cryptographically random `state` (at least 16 characters).
2. While signed in to the FroggyAI account that should authorize the app, POST `/api/connections/requests` with `client_id`, exact `redirect_uri`, `state`, `code_challenge`, and requested `scope` (space-separated or array). The browser session is required; legacy shared-password authentication is not accepted.
3. Open the returned `approval_url` in the same signed-in account. The pending-request list is filtered in SQL by that account's `user_id`; another account cannot view or approve it. Choose Allow Read, Allow Read & Write, or Deny in Settings → Connected Apps.
4. The approval response navigates to the registered redirect URI with a one-time `code` (or `error=access_denied`) and the original `state`. Validate `state` in the client.
5. POST `/api/connections/token` with `client_id`, `redirect_uri`, `code`, and `code_verifier`. Store the returned access token securely; never expose it in browser logs or URLs.
6. Send the access token as `Authorization: Bearer <token>` to the resource endpoints.

## API

- `GET /api/connections/v1/me`
- `GET /api/connections/v1/conversations` — list conversations; requires `chats:read`
- `GET /api/connections/v1/conversations/:id` — read up to the latest 200 messages from a conversation owned by the approving user; requires `chats:read`
- `POST /api/connections/v1/conversations` with `{"title":"..." }` — requires `chats:write`
- `PATCH /api/connections/v1/conversations/:id` with `{"title":"..." }` — requires `chats:write`
- `GET /api/connections/apps`, `DELETE /api/connections/apps/:grantId`, and `GET /api/connections/history` — owner session only

Tokens and authorization codes are stored as SHA-256 hashes. Authorization codes are short-lived and single-use, redirect URIs are exact-match allowlisted, PKCE is mandatory, and grants are scoped to the owner who initiated and approved the request. Pending rows created before owner binding have no usable client state and cannot be approved; start a fresh request after updating. Keep the Worker and D1 database private and protected. Review this implementation and test it in a staging environment before enabling a real client.
