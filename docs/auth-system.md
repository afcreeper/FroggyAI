# FroggyAI Authentication System — Setup & Migration Guide

FroggyAI supports per-user authentication with **Google OAuth 2.0**, **email & password** registration/login, **email verification**, **password reset**, **HttpOnly secure sessions**, **rate limiting**, and **cross-user data isolation**, while keeping a safe backward-compatible transition path for the legacy shared `APP_PASSWORD`.

## 1. Apply the D1 Migration

Run [0002_auth_system.sql](file:///home/antigravity/afcreeper/FroggyAI/migrations/0002_auth_system.sql) against your existing D1 database (`froggyai-memory`):

```bash
npx wrangler d1 execute froggyai-memory --remote --file=./migrations/0002_auth_system.sql
```

This migration is **strictly additive**: it creates `users`, `user_sessions`, `email_verification_tokens`, `password_reset_tokens`, `oauth_accounts`, `auth_oauth_states`, `auth_rate_limits`, `user_memories`, and `user_chats`. It **never** modifies or deletes the existing `memories` table or any GitHub Plugin Manager tables.

## 2. Configure Google OAuth 2.0

1. Go to **Google Cloud Console → APIs & Services → Credentials**.
2. Configure the **OAuth consent screen** (External or Internal), adding scopes `openid`, `email`, and `profile`.
3. Click **Create Credentials → OAuth client ID → Web application**.
4. Add:
   - **Authorized JavaScript origins**:
     - `https://froggyai.pages.dev`
   - **Authorized redirect URIs**:
     - `https://froggyai.pages.dev/api/auth/google/callback`
5. Save the generated **Client ID** and **Client Secret** as Cloudflare Worker secrets (never commit them):

```bash
npx wrangler secret put GOOGLE_CLIENT_ID
npx wrangler secret put GOOGLE_CLIENT_SECRET
npx wrangler secret put AUTH_STATE_SECRET
```

Optional variable:
- `FROGGY_APP_URL` — defaults to `https://froggyai.pages.dev`.

Google ID tokens returned during callback are verified server-side against Google's JWKS (`https://www.googleapis.com/oauth2/v3/certs`), checking RS256 signature, `iss`, `aud`, `exp`, and `email_verified`.

## 3. Configure Email Delivery

Email verification and password reset use one of three providers (checked in order):

### Option A: Resend (Recommended)
```bash
npx wrangler secret put RESEND_API_KEY
npx wrangler secret put AUTH_EMAIL_FROM   # e.g. "FroggyAI <noreply@yourdomain.com>"
```

### Option B: Mailgun
```bash
npx wrangler secret put MAILGUN_API_KEY
npx wrangler secret put MAILGUN_DOMAIN
npx wrangler secret put AUTH_EMAIL_FROM
```

### Option C: Generic Webhook
```bash
npx wrangler secret put AUTH_EMAIL_WEBHOOK_URL
npx wrangler secret put AUTH_EMAIL_WEBHOOK_SECRET  # optional
```

If no email provider is configured, accounts can still register and log in; verification/reset tokens are never leaked in HTTP responses or logs, and the API reports `emailConfigured: false`.

## 4. Safe Migration from Legacy `APP_PASSWORD`

1. Keep `APP_PASSWORD` configured in Worker secrets during transition so the workspace owner is never locked out.
2. Existing users can continue clicking **Use workspace password** on the login screen (or sending `X-App-Password`) to access the legacy `memories` table untouched.
3. Once you create your personal account (via Google or email/password), all new chats (`user_chats`) and memories (`user_memories`) are strictly isolated to your `user_id`.
4. To migrate old notes from `memories` to your account, export them from legacy mode and re-save them under your user account.
5. After confirming everything works on your account, you can optionally remove `APP_PASSWORD` to disable legacy shared-password access.

## 5. Native Clients (Mobile / Desktop)

Browser sessions automatically use `HttpOnly; Secure; SameSite=Lax` cookies (`froggy_session`). Native mobile/desktop clients can opt in to Bearer tokens using `X-Auth-Client: native` and [auth-client.js](file:///home/antigravity/afcreeper/FroggyAI/auth-client.js):

```js
const auth = new FroggyAuthClient({
  baseUrl: "https://froggyai.pratheepraj263.workers.dev",
  clientType: "native",
});
await auth.login("you@example.com", "strong-password");
// auth.sessionToken is now sent as Authorization: Bearer <token>
```

## 6. Security Properties

- **Password hashing**: PBKDF2-SHA256 with 100,000 iterations (Cloudflare Workers Web Crypto maximum), 16-byte random salt per user, constant-time comparison.
- **Opaque hashed tokens**: Session, email verification, and password reset tokens are 32-byte random values; only their `SHA-256` hex digests are stored in D1.
- **Single-use enforcement**: Email verification, password reset, and Google OAuth state tokens are claimed atomically (`UPDATE ... WHERE used_at IS NULL`).
- **Rate limiting**: Persistent D1 buckets (`auth_rate_limits`) enforce limits on registration, login, forgot-password, and resend-verification endpoints across isolates.
- **Session revocation**: Password reset revokes all active sessions; password change revokes all other sessions; logout revokes the current session immediately.
- **Cross-user isolation**: All `/api/memories`, `/api/chats`, and `/api/chat` queries filter strictly by `auth.user.id` for user-authenticated requests.
