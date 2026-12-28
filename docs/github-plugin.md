# FroggyAI GitHub Plugin — Setup & Reference

FroggyAI's GitHub Plugin uses a **GitHub App** with fine-grained repository permissions, short-lived installation access tokens, and a server-side granular permission engine (**Allow / Ask / Deny** per action, AI agent, and repository).

No personal access tokens (PATs) are ever requested in chat, and private keys / installation tokens are never returned to frontend code or AI agents.

## 1. Create a GitHub App

1. Go to **GitHub → Settings → Developer settings → GitHub Apps → New GitHub App**.
2. Set:
   - **GitHub App name**: e.g. `FroggyAI-Plugin` (note the URL **slug**).
   - **Homepage URL**: `https://froggyai.pages.dev/`
   - **Callback URL**: `https://froggyai.pages.dev/api/plugins/github/callback`
     *(Proxied from Cloudflare Pages to the Worker by [web/functions/api/[[path]].js](file:///home/antigravity/afcreeper/FroggyAI/web/functions/api/%5B%5Bpath%5D%5D.js).)*
   - **Setup URL** *(optional)*: `https://froggyai.pages.dev/api/plugins/github/callback`
   - **Request user authorization (OAuth) during installation**: **Optional**. The existing GitHub App installation flow (RS256 App JWT + short-lived installation tokens) already powers all 18 tools without user OAuth. Only enable this if you also set `GITHUB_CLIENT_ID` and `GITHUB_CLIENT_SECRET`.
   - **Webhook**: Leave **Active** unchecked unless you add a webhook endpoint and configure `GITHUB_WEBHOOK_SECRET`.
3. Enable only the **Repository permissions** you want as the hard maximum boundary:
   - **Contents**: Read & write (for files, commits, branches)
   - **Pull requests**: Read & write
   - **Issues**: Read & write
   - **Metadata**: Read-only (required by GitHub)
   - **Administration**: Read & write *(only if you want admin actions to be possible; plugin defaults deny all admin & destructive actions)*
   - **Secrets / Actions**: leave **No access** unless explicitly needed.
4. Generate a **Private key** (`.pem`).
5. Note the **App ID** and **App slug**.

## 2. Convert the Private Key to PKCS#8

Cloudflare Workers Web Crypto (`crypto.subtle.importKey("pkcs8", ...)`) requires **PKCS#8 PEM** (`-----BEGIN PRIVATE KEY-----`). GitHub downloads PKCS#1 (`-----BEGIN RSA PRIVATE KEY-----`). Convert it once locally:

```bash
openssl pkcs8 -topk8 -inform PEM -outform PEM -nocrypt \
  -in froggyai-github-app.pem \
  -out froggyai-github-app-pkcs8.pem
```

## 3. Configure Cloudflare Worker Secrets

Set these secrets on your Worker (never commit them to git):

- `GITHUB_APP_ID`: Numeric GitHub App ID
- `GITHUB_APP_PRIVATE_KEY`: Contents of `froggyai-github-app-pkcs8.pem`
- `GITHUB_APP_SLUG`: GitHub App slug (used to build the install URL)
- `GITHUB_WEBHOOK_SECRET` *(optional)*: Dedicated HMAC secret for signing callback `state` tokens (falls back to `APP_PASSWORD` if unset)
- `GITHUB_CLIENT_ID` *(optional)*: Only needed if **Request user authorization (OAuth) during installation** is enabled
- `GITHUB_CLIENT_SECRET` *(optional)*: Only needed if **Request user authorization (OAuth) during installation** is enabled
- `WORKSPACE_OWNER_EMAIL`: Email address of the personal-workspace owner. This account is allowed to manage plugins even if its database role is not `owner`; admin role alone does not grant access.

The GitHub Plugin Manager is restricted to the `afcreeper/FroggyAI` repository. Other repositories are rejected when connecting an installation, updating selected repositories, or invoking a repository-scoped tool.
- `FROGGY_APP_URL` *(optional)*: Frontend origin for callback redirects (defaults to `https://froggyai.pages.dev`)

Example with `wrangler`:

```bash
npx wrangler secret put GITHUB_APP_ID
npx wrangler secret put GITHUB_APP_PRIVATE_KEY
npx wrangler secret put GITHUB_APP_SLUG
```

## 4. Apply the D1 Migration

Run [0001_github_plugin.sql](file:///home/antigravity/afcreeper/FroggyAI/migrations/0001_github_plugin.sql) against your FroggyAI D1 database:

```bash
npx wrangler d1 execute <YOUR_DB_NAME> --remote --file=./migrations/0001_github_plugin.sql
```

*(The Worker also runs idempotent `CREATE TABLE IF NOT EXISTS` initialization on first plugin request, so local/dev databases work seamlessly.)*

## 5. Architecture Overview

- [plugins/manager.js](file:///home/antigravity/afcreeper/FroggyAI/plugins/manager.js): Reusable Plugin Manager registry (`registerPlugin`, `listPlugins`, `setPluginEnabled`, `invokePluginTool`).
- [plugins/github/permissions.js](file:///home/antigravity/afcreeper/FroggyAI/plugins/github/permissions.js): 7 categories, 53 individual actions, agent profiles (`iris`, `coding`, `reviewer`, `default`), precedence resolver, and bulk presets.
- [plugins/github/client.js](file:///home/antigravity/afcreeper/FroggyAI/plugins/github/client.js): RS256 App JWT signing, HMAC install state, optional server-side OAuth code exchange, in-memory installation token cache scoped to selected repositories, token revocation, and secret redaction.
- [plugins/github/tools.js](file:///home/antigravity/afcreeper/FroggyAI/plugins/github/tools.js): 18 individual GitHub plugin tools with input validation, diff/change preview builders, and prompt-injection untrusted-data tagging.
- [plugins/github/api.js](file:///home/antigravity/afcreeper/FroggyAI/plugins/github/api.js): HTTP handlers for `/api/plugins/*`, `GET /api/plugins/github/callback` (single-use CSRF/replay-protected state validation), single-use approval workflow, and audit logging.
- [github-plugin-client.js](file:///home/antigravity/afcreeper/FroggyAI/github-plugin-client.js): Portable UMD client for web and non-web FroggyAI clients.

## 6. Permission Precedence

For every tool invocation, the server resolves the decision in strict order:

1. **Plugin enabled check** (must be enabled in Plugin Manager)
2. **Repository selection boundary** (must be in the user's selected repositories)
3. **GitHub App maximum boundary** (if the App installation lacks the required GitHub permission, effective decision is forced to `deny`)
4. **Explicit override**: `agent_repo` → `repo` → `agent` → `default`
5. **Agent profile default** (`iris` is read-only by default)
6. **Action catalog default**

## 7. API Endpoints

All endpoints require `X-App-Password`, **except** `GET /api/plugins/github/callback`, which is authenticated by a signed, single-use, 15-minute HMAC `state` nonce stored in D1 (`github_oauth_states`):

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/api/plugins` | List registered plugins and enabled state |
| `PATCH` | `/api/plugins/:id` | Enable or disable a plugin |
| `GET` | `/api/plugins/github/status` | App config, connection, and selected repos (no secrets) |
| `GET` | `/api/plugins/github/connect` | Signed GitHub App installation URL (issues single-use `state`) |
| `GET` | `/api/plugins/github/installations` | List verified GitHub App installations (for recovery/sync) |
| `GET` | `/api/plugins/github/callback` | Browser callback for installation completion & optional OAuth code exchange |
| `POST` | `/api/plugins/github/connection` | Bind installation ID and sync repos/permissions |
| `PUT` | `/api/plugins/github/repositories` | Update allowed repository subset |
| `POST` | `/api/plugins/github/disconnect` | Revoke installation token and disconnect |
| `GET` | `/api/plugins/github/permissions` | Catalog, agents, saved rules, and effective decisions |
| `PUT` | `/api/plugins/github/permissions` | Save individual rules or apply a bulk preset |
| `GET` | `/api/plugins/github/tools` | List all 18 GitHub plugin tools and required actions |
| `POST` | `/api/plugins/github/tools/invoke` | Invoke a tool with server-side permission enforcement |
| `GET` | `/api/plugins/github/approvals` | List pending/resolved approval requests |
| `POST` | `/api/plugins/github/approvals/:id/approve` | Execute a single pending approval once |
| `POST` | `/api/plugins/github/approvals/:id/deny` | Deny a pending approval (never calls GitHub) |
| `GET` | `/api/plugins/github/audit` | View redacted audit log (`?limit=1..200`, default `100`) |

## 8. Integration Scope & Known Limitations

- **Chat-to-plugin tool calling:** Prefix a request with `/github` to let the chat model use the connected GitHub App for `afcreeper/FroggyAI`. The chat bridge exposes repository metadata, file listing/reading/search, branch listing, commit inspection, branch comparison, and the non-destructive write tools `github_create_branch`, `github_create_file`, and `github_update_file`. Write tools still pass through the plugin-enabled check, selected-repository boundary, GitHub App permission boundary, and granular Allow / Ask / Deny policy. Their default decision is **Ask**: the bridge queues a preview for owner review and does not perform the write until it is approved in **GitHub Plugin Manager → Approvals**. The chat bridge is owner-only and forces the repository name to `afcreeper/FroggyAI`. Delete, branch-delete, merge, secrets, and administration actions remain unavailable in chat.
- **Cross-isolate token revocation:** On `POST /api/plugins/github/disconnect`, D1 immediately sets `status = 'disconnected'`, which blocks all tool executions and approvals across every Worker isolate right away. Deleting the cached token on GitHub (`DELETE /installation/token`) applies to tokens held in the handling isolate's memory; any warm token in another isolate expires naturally (up to 1 hour) and is evicted on reconnect via timestamp checks.
- **Repository pagination:** Installation repository listings paginate automatically (`per_page=100`, up to 10 pages / 1,000 repositories).
- **Callback OAuth warning:** If `code` and `installation_id` both arrive on `GET /api/plugins/github/callback` without `GITHUB_CLIENT_ID`/`GITHUB_CLIENT_SECRET` configured, the callback binds the installation and returns an explicit `oauthWarning` field instead of claiming user OAuth succeeded.
