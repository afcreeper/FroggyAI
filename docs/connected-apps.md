# FroggyAI Connected Apps

Connected Apps uses a server-side allowlist and an OAuth-style authorization-code flow with PKCE (S256). An Account ID is an identifier only; it never grants access. Every authorization decision is made by the owner while signed in to FroggyAI.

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
2. POST `/api/connections/requests` with `client_id`, exact `redirect_uri`, `state`, `code_challenge`, and requested `scope` (space-separated or array).
3. Send the user to the returned `approval_url`. The user must sign in to FroggyAI and choose Allow Read, Allow Read & Write, or Deny in Settings → Connected Apps.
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

Tokens and authorization codes are stored as SHA-256 hashes. Authorization codes are short-lived and single-use, redirect URIs are exact-match allowlisted, PKCE is mandatory, and grants are scoped to the owner who approved them. Keep the Worker and D1 database private and protected. Review this implementation and test it in a staging environment before enabling a real client.
