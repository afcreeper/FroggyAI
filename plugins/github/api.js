// GitHub Plugin registration, D1 persistence, permission enforcement, and audit logging.
// audit logging, and HTTP API routes for FroggyAI's Plugin Manager.

import {
  ACTION_BY_ID,
  BUILTIN_AGENTS,
  GITHUB_ACTIONS,
  PERMISSION_CATEGORIES,
  VALID_DECISIONS,
  VALID_SCOPES,
  buildPresetRules,
  resolvePermissionDecision,
} from "./permissions.js";
import {
  clearInstallationTokenCache,
  exchangeOAuthCode,
  githubApiRequest,
  githubAppRequest,
  isGithubAppConfigured,
  isGithubOAuthConfigured,
  redactSecrets,
  revokeInstallationToken,
  signInstallState,
  verifyInstallState,
} from "./client.js";
import { GITHUB_TOOLS, TOOL_BY_NAME } from "./tools.js";
import {
  isPluginEnabled,
  listPlugins,
  registerPlugin,
  setPluginEnabled,
} from "../manager.js";
import { authenticateRequest, corsHeaders } from "../../auth/service.js";

const APPROVAL_TTL_MS = 30 * 60 * 1000;
const ALLOWED_REPOS = new Set(["afcreeper/froggyai"]);

function isAllowedRepo(repoFullName) {
  return ALLOWED_REPOS.has(String(repoFullName || "").trim().toLowerCase());
}

function buildJsonResponse(data, status = 200, request = null, env = null) {
  return new Response(JSON.stringify(redactSecrets(data)), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...corsHeaders(request, env),
    },
  });
}

const SCHEMA_INIT_PROMISES = new WeakMap();
const OAUTH_STATE_CLEANUP_LIMIT = 100;
const OAUTH_STATE_CLEANUP_GRACE_MS = 60 * 1000;

const GITHUB_SCHEMA_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS plugins (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    enabled INTEGER NOT NULL DEFAULT 1,
    config_json TEXT NOT NULL DEFAULT '{}',
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`,
  `CREATE TABLE IF NOT EXISTS github_connections (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    installation_id TEXT NOT NULL UNIQUE,
    account_login TEXT NOT NULL,
    account_type TEXT NOT NULL DEFAULT 'User',
    app_slug TEXT NOT NULL DEFAULT '',
    selected_repos_json TEXT NOT NULL DEFAULT '[]',
    granted_permissions_json TEXT NOT NULL DEFAULT '{}',
    status TEXT NOT NULL DEFAULT 'connected' CHECK (status IN ('connected', 'disconnected', 'revoked')),
    connected_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    disconnected_at TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS idx_github_connections_status_updated
    ON github_connections (status, updated_at DESC)`,
  `CREATE TABLE IF NOT EXISTS github_permissions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    scope_type TEXT NOT NULL CHECK (scope_type IN ('default', 'agent', 'repo', 'agent_repo')),
    agent_id TEXT NOT NULL DEFAULT '',
    repo_full_name TEXT NOT NULL DEFAULT '',
    action_id TEXT NOT NULL,
    decision TEXT NOT NULL CHECK (decision IN ('allow', 'ask', 'deny')),
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (scope_type, agent_id, repo_full_name, action_id)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_github_permissions_lookup
    ON github_permissions (scope_type, agent_id, repo_full_name, action_id)`,
  `CREATE TABLE IF NOT EXISTS github_approvals (
    id TEXT PRIMARY KEY,
    agent_id TEXT NOT NULL,
    action_id TEXT NOT NULL,
    tool_name TEXT NOT NULL,
    repo_full_name TEXT NOT NULL DEFAULT '',
    resource_summary TEXT NOT NULL DEFAULT '',
    params_json TEXT NOT NULL,
    diff_preview TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'denied', 'executed', 'failed', 'expired')),
    result_json TEXT,
    error_message TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    resolved_at TEXT,
    expires_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_github_approvals_status
    ON github_approvals (status, created_at DESC)`,
  `CREATE TABLE IF NOT EXISTS github_audit_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    event_type TEXT NOT NULL,
    agent_id TEXT NOT NULL DEFAULT '',
    action_id TEXT NOT NULL DEFAULT '',
    tool_name TEXT NOT NULL DEFAULT '',
    repo_full_name TEXT NOT NULL DEFAULT '',
    decision TEXT NOT NULL DEFAULT '',
    approval_id TEXT,
    status TEXT NOT NULL DEFAULT 'ok',
    summary TEXT NOT NULL DEFAULT '',
    details_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`,
  `CREATE INDEX IF NOT EXISTS idx_github_audit_created_id
    ON github_audit_log (created_at DESC, id DESC)`,
  `CREATE TABLE IF NOT EXISTS github_oauth_states (
    nonce TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    used_at TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`,
  `CREATE INDEX IF NOT EXISTS idx_github_oauth_states_expires
    ON github_oauth_states (expires_at)`,
];

export async function ensureGithubSchema(db) {
  if (!db) return;
  const existing = SCHEMA_INIT_PROMISES.get(db);
  if (existing) return existing;

  const initPromise = (async () => {
    if (typeof db.batch === "function") {
      await db.batch(GITHUB_SCHEMA_STATEMENTS.map((sql) => db.prepare(sql)));
    } else {
      for (const sql of GITHUB_SCHEMA_STATEMENTS) {
        await db.prepare(sql).run();
      }
    }
    const stateColumns = await db.prepare("PRAGMA table_info(github_oauth_states)").all();
    if (!(stateColumns.results || []).some((column) => column.name === "user_id")) {
      // Existing unbound states receive an empty owner and are rejected by callback validation.
      await db.prepare("ALTER TABLE github_oauth_states ADD COLUMN user_id TEXT NOT NULL DEFAULT ''").run();
    }
  })();

  SCHEMA_INIT_PROMISES.set(db, initPromise);
  try {
    await initPromise;
  } catch (err) {
    // Allow subsequent requests to retry if initialization failed.
    if (SCHEMA_INIT_PROMISES.get(db) === initPromise) {
      SCHEMA_INIT_PROMISES.delete(db);
    }
    throw err;
  }
}

export async function cleanupExpiredOAuthStates(db, options = {}) {
  if (!db) return { deleted: 0 };
  await ensureGithubSchema(db);
  const nowMs = typeof options.nowMs === "number" ? options.nowMs : Date.now();
  const graceMs = typeof options.graceMs === "number" ? Math.max(0, options.graceMs) : OAUTH_STATE_CLEANUP_GRACE_MS;
  const limit = Math.max(1, Math.min(500, Math.floor(Number(options.limit) || OAUTH_STATE_CLEANUP_LIMIT)));
  const cutoffIso = new Date(nowMs - graceMs).toISOString();
  const res = await db
    .prepare(
      `DELETE FROM github_oauth_states
       WHERE nonce IN (
         SELECT nonce FROM github_oauth_states
         WHERE expires_at < ?
         ORDER BY expires_at ASC
         LIMIT ?
       )`
    )
    .bind(cutoffIso, limit)
    .run();
  return { deleted: Number(res?.meta?.changes || 0), cutoffIso };
}

function parseJsonSafe(raw, fallback) {
  try {
    return raw ? JSON.parse(raw) : fallback;
  } catch (_e) {
    return fallback;
  }
}

async function getActiveConnection(db) {
  if (!db) return null;
  await ensureGithubSchema(db);
  const row = await db
    .prepare("SELECT * FROM github_connections WHERE status = 'connected' ORDER BY updated_at DESC LIMIT 1")
    .first();
  if (!row) return null;
  return {
    installation_id: String(row.installation_id),
    account_login: row.account_login,
    account_type: row.account_type || "User",
    app_slug: row.app_slug || "",
    selected_repos: parseJsonSafe(row.selected_repos_json, []),
    granted_permissions: parseJsonSafe(row.granted_permissions_json, {}),
    status: row.status,
    connected_at: row.connected_at,
    updated_at: row.updated_at,
  };
}

async function loadPermissionRules(db) {
  if (!db) return [];
  await ensureGithubSchema(db);
  const { results = [] } = await db
    .prepare("SELECT scope_type, agent_id, repo_full_name, action_id, decision FROM github_permissions")
    .all();
  return results;
}

async function recordAudit(db, entry) {
  if (!db) return;
  try {
    await ensureGithubSchema(db);
    await db
      .prepare(
        `INSERT INTO github_audit_log
          (event_type, agent_id, action_id, tool_name, repo_full_name, decision, approval_id, status, summary, details_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(
        String(entry.event_type || "event"),
        String(entry.agent_id || ""),
        String(entry.action_id || ""),
        String(entry.tool_name || ""),
        String(entry.repo_full_name || ""),
        String(entry.decision || ""),
        entry.approval_id || null,
        String(entry.status || "ok"),
        redactSecrets(String(entry.summary || "").slice(0, 500)),
        JSON.stringify(redactSecrets(entry.details || {}))
      )
      .run();
  } catch (_e) {
    // Audit write errors must not leak secrets.
  }
}

function makeApprovalId() {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  return "apr_" + Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

export async function invokeGithubTool(env, { toolName, agentId = "default", params = {} }) {
  const tool = TOOL_BY_NAME[String(toolName || "")];
  if (!tool) {
    return { ok: false, status: 404, error: `Unknown GitHub tool: ${toolName}` };
  }
  if (!env.DB) {
    return { ok: false, status: 503, error: "D1 database binding (DB) is required for GitHub plugin permissions." };
  }

  const enabled = await isPluginEnabled(env, "github");
  if (!enabled) {
    return { ok: false, status: 403, error: "GitHub plugin is disabled." };
  }

  const connection = await getActiveConnection(env.DB);
  if (!connection) {
    await recordAudit(env.DB, {
      event_type: "tool_blocked",
      agent_id: agentId,
      action_id: tool.requiredAction,
      tool_name: tool.name,
      decision: "deny",
      status: "not_connected",
      summary: "GitHub App is not connected.",
    });
    return { ok: false, status: 503, error: "GitHub is not connected. Connect a GitHub App installation first." };
  }

  let cleanParams;
  try {
    cleanParams = tool.validate(params || {});
  } catch (err) {
    return { ok: false, status: 400, error: err.message || "Invalid tool parameters." };
  }

  const repoFullName = tool.getRepo(cleanParams);
  if (repoFullName && !isAllowedRepo(repoFullName)) {
    await recordAudit(env.DB, {
      event_type: "tool_denied",
      agent_id: agentId,
      action_id: tool.requiredAction,
      tool_name: tool.name,
      repo_full_name: repoFullName,
      decision: "deny",
      status: "denied",
      summary: `Repository is outside the FroggyAI allowlist: ${repoFullName}`,
      details: { allowedRepos: Array.from(ALLOWED_REPOS) },
    });
    return { ok: false, status: 403, error: "Repository is not in the FroggyAI allowlist.", decision: "deny" };
  }
  const rules = await loadPermissionRules(env.DB);
  const policy = resolvePermissionDecision({
    actionId: tool.requiredAction,
    agentId,
    repoFullName,
    rules,
    grantedPermissions: connection.granted_permissions,
    selectedRepos: connection.selected_repos,
    enforceGithubBoundary: true,
  });

  if (policy.decision === "deny") {
    await recordAudit(env.DB, {
      event_type: "tool_denied",
      agent_id: agentId,
      action_id: tool.requiredAction,
      tool_name: tool.name,
      repo_full_name: repoFullName,
      decision: "deny",
      status: "denied",
      summary: policy.reason,
      details: { source: policy.source, cappedByGithub: policy.cappedByGithub },
    });
    return {
      ok: false,
      status: 403,
      error: policy.reason,
      decision: "deny",
      source: policy.source,
      actionId: tool.requiredAction,
      cappedByGithub: policy.cappedByGithub,
    };
  }

  if (policy.decision === "ask") {
    const approvalId = makeApprovalId();
    const expiresAt = new Date(Date.now() + APPROVAL_TTL_MS).toISOString();
    const preview = tool.buildPreview(cleanParams);
    const resourceSummary = repoFullName
      ? `${repoFullName}${cleanParams.path ? "/" + cleanParams.path : cleanParams.number ? " #" + cleanParams.number : ""}`
      : "GitHub installation";

    await env.DB.prepare(
      `INSERT INTO github_approvals
        (id, agent_id, action_id, tool_name, repo_full_name, resource_summary, params_json, diff_preview, status, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`
    )
      .bind(
        approvalId,
        String(agentId || "default"),
        tool.requiredAction,
        tool.name,
        repoFullName,
        resourceSummary,
        JSON.stringify(cleanParams),
        preview,
        expiresAt
      )
      .run();

    await recordAudit(env.DB, {
      event_type: "approval_requested",
      agent_id: agentId,
      action_id: tool.requiredAction,
      tool_name: tool.name,
      repo_full_name: repoFullName,
      decision: "ask",
      approval_id: approvalId,
      status: "pending",
      summary: `Waiting for user approval: ${tool.name} on ${resourceSummary}`,
    });

    return {
      ok: true,
      status: 202,
      approvalRequired: true,
      decision: "ask",
      approval: {
        id: approvalId,
        agentId: String(agentId || "default"),
        actionId: tool.requiredAction,
        toolName: tool.name,
        repo: repoFullName,
        resource: resourceSummary,
        diffPreview: preview,
        status: "pending",
        expiresAt,
      },
    };
  }

  // decision === "allow" -> execute against real GitHub API
  try {
    const result = await tool.execute(
      { env, installationId: connection.installation_id, selectedRepos: connection.selected_repos },
      cleanParams
    );
    await recordAudit(env.DB, {
      event_type: "tool_executed",
      agent_id: agentId,
      action_id: tool.requiredAction,
      tool_name: tool.name,
      repo_full_name: repoFullName,
      decision: "allow",
      status: "ok",
      summary: `Executed ${tool.name}${repoFullName ? " on " + repoFullName : ""}`,
    });
    return {
      ok: true,
      status: 200,
      decision: "allow",
      toolName: tool.name,
      actionId: tool.requiredAction,
      result,
    };
  } catch (err) {
    await recordAudit(env.DB, {
      event_type: "tool_failed",
      agent_id: agentId,
      action_id: tool.requiredAction,
      tool_name: tool.name,
      repo_full_name: repoFullName,
      decision: "allow",
      status: "error",
      summary: err.message || "GitHub API execution failed.",
    });
    return {
      ok: false,
      status: err.status === 404 ? 404 : err.status === 403 ? 403 : 502,
      error: redactSecrets(err.message || "GitHub API request failed."),
    };
  }
}

async function fetchAllInstallationRepos(env, installationId, maxPages = 10) {
  const repos = [];
  const seen = new Set();
  for (let page = 1; page <= maxPages; page++) {
    const resp = await githubApiRequest(
      env,
      installationId,
      null,
      `/installation/repositories?per_page=100&page=${page}`
    );
    const items = Array.isArray(resp?.repositories) ? resp.repositories : [];
    for (const r of items) {
      const name = String(r?.full_name || "").trim();
      if (!name) continue;
      const key = name.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        repos.push(name);
      }
    }
    if (items.length < 100) break;
    if (typeof resp?.total_count === "number" && repos.length >= resp.total_count) break;
  }
  return repos;
}

export async function getGithubPluginStatus(env, options = {}) {
  const configured = isGithubAppConfigured(env);
  const connection = env.DB ? await getActiveConnection(env.DB) : null;
  let pendingApprovals = 0;
  if (env.DB) {
    const row = await env.DB.prepare("SELECT COUNT(*) AS cnt FROM github_approvals WHERE status = 'pending'").first();
    pendingApprovals = Number(row?.cnt || 0);
  }
  let availableRepos = [];
  let availableReposError = null;
  if (connection && options.includeAvailableRepos !== false) {
    if (Array.isArray(options.availableRepos)) {
      availableRepos = options.availableRepos;
    } else if (configured) {
      try {
        availableRepos = await fetchAllInstallationRepos(env, connection.installation_id);
      } catch (err) {
        availableReposError = redactSecrets(err.message || "Could not load available repositories from GitHub.");
      }
    }
  }
  return {
    appConfigured: configured,
    appSlug: env.GITHUB_APP_SLUG || connection?.app_slug || "",
    connected: Boolean(connection),
    connection: connection
      ? {
          installationId: connection.installation_id,
          accountLogin: connection.account_login,
          accountType: connection.account_type,
          selectedRepos: connection.selected_repos,
          availableRepos,
          ...(availableReposError ? { availableReposError } : {}),
          grantedPermissions: connection.granted_permissions,
          connectedAt: connection.connected_at,
        }
      : null,
    pendingApprovals,
    actionCount: GITHUB_ACTIONS.length,
    toolCount: GITHUB_TOOLS.length,
  };
}

async function consumeOAuthState(env, stateToken, expectedUserId) {
  const stateSecret = env.GITHUB_WEBHOOK_SECRET || env.APP_PASSWORD;
  if (!stateSecret) {
    return { ok: false, status: 503, error: "State signing secret is not configured." };
  }
  const verified = await verifyInstallState(stateSecret, String(stateToken || ""));
  if (!verified || !verified.nonce || verified.userId !== expectedUserId) {
    return { ok: false, status: 400, error: "Invalid or expired GitHub authorization state token." };
  }
  if (!env.DB) {
    return { ok: false, status: 503, error: "D1 database binding (DB) is missing." };
  }
  await ensureGithubSchema(env.DB);
  const nonce = String(verified.nonce);
  const row = await env.DB.prepare(
    "SELECT nonce, user_id, expires_at, used_at FROM github_oauth_states WHERE nonce = ? AND user_id = ? LIMIT 1"
  )
    .bind(nonce, expectedUserId)
    .first();
  if (!row) {
    return { ok: false, status: 400, error: "Unknown or unrecognized GitHub authorization state." };
  }
  if (row.used_at) {
    return { ok: false, status: 400, error: "GitHub authorization state has already been used (replay rejected)." };
  }
  if (row.expires_at && Date.parse(row.expires_at) < Date.now()) {
    return { ok: false, status: 400, error: "GitHub authorization state has expired." };
  }
  const updated = await env.DB.prepare(
    "UPDATE github_oauth_states SET used_at = CURRENT_TIMESTAMP WHERE nonce = ? AND user_id = ? AND used_at IS NULL"
  )
    .bind(nonce, expectedUserId)
    .run();
  if (!updated?.meta?.changes) {
    return { ok: false, status: 400, error: "GitHub authorization state has already been used." };
  }
  return { ok: true, payload: verified };
}

async function bindInstallationConnection(env, installationId, selectedReposOverride = null) {
  const inst = await githubAppRequest(env, `/app/installations/${encodeURIComponent(installationId)}`);
  const accessibleRepos = await fetchAllInstallationRepos(env, installationId);
  const accessibleByLower = new Map(accessibleRepos.map((r) => [r.toLowerCase(), r]));

  await ensureGithubSchema(env.DB);
  let requestedRepos;
  if (Array.isArray(selectedReposOverride)) {
    requestedRepos = Array.from(
      new Set(
        selectedReposOverride
          .map((r) => accessibleByLower.get(String(r || "").trim().toLowerCase()))
          .filter(Boolean)
      )
    );
  } else {
    // Preserve any existing restricted repository selection on reconnect/callback.
    const existing = await env.DB.prepare(
      "SELECT selected_repos_json FROM github_connections WHERE installation_id = ? LIMIT 1"
    )
      .bind(String(installationId))
      .first();
    if (existing) {
      const prior = parseJsonSafe(existing.selected_repos_json, null);
      requestedRepos = Array.isArray(prior)
        ? Array.from(
            new Set(
              prior
                .map((r) => accessibleByLower.get(String(r || "").trim().toLowerCase()))
                .filter(Boolean)
            )
          )
        : accessibleRepos;
    } else {
      requestedRepos = accessibleRepos;
    }
  }

  const disallowedRepos = requestedRepos.filter((repo) => !isAllowedRepo(repo));
  if (disallowedRepos.length) {
    const err = new Error(`GitHub installation includes repositories outside the allowlist: ${disallowedRepos.join(", ")}`);
    err.status = 403;
    throw err;
  }

  await env.DB.prepare(
    `INSERT INTO github_connections
      (installation_id, account_login, account_type, app_slug, selected_repos_json, granted_permissions_json, status, connected_at, updated_at, disconnected_at)
     VALUES (?, ?, ?, ?, ?, ?, 'connected', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, NULL)
     ON CONFLICT(installation_id) DO UPDATE SET
      account_login = excluded.account_login,
      account_type = excluded.account_type,
      app_slug = excluded.app_slug,
      selected_repos_json = excluded.selected_repos_json,
      granted_permissions_json = excluded.granted_permissions_json,
      status = 'connected',
      updated_at = CURRENT_TIMESTAMP,
      disconnected_at = NULL`
  )
    .bind(
      String(installationId),
      String(inst?.account?.login || ""),
      String(inst?.account?.type || "User"),
      String(inst?.app_slug || env.GITHUB_APP_SLUG || ""),
      JSON.stringify(requestedRepos),
      JSON.stringify(inst?.permissions || {})
    )
    .run();
  clearInstallationTokenCache(installationId);

  await recordAudit(env.DB, {
    event_type: "github_connected",
    status: "ok",
    summary: `Connected GitHub App installation ${installationId} (${inst?.account?.login || "unknown"}) with ${requestedRepos.length} repositories.`,
  });

  return {
    installationId: String(installationId),
    accountLogin: String(inst?.account?.login || ""),
    accessibleRepos,
    selectedRepos: requestedRepos,
  };
}

function sanitizeCallbackError(raw) {
  return redactSecrets(String(raw || "GitHub callback failed."))
    .replace(/[\u0000-\u001F\u007F]+/g, " ")
    .trim()
    .slice(0, 240);
}

function buildCallbackResponse(request, payload, status, appOrigin, env = null) {
  const accept = String(request.headers.get("accept") || "");
  if (accept.includes("text/html") && appOrigin) {
    const target = new URL("/", appOrigin);
    target.searchParams.set("plugin", "github");
    if (payload.ok && payload.connected) {
      target.searchParams.set("connected", "1");
    } else if (payload.ok) {
      target.searchParams.set("authorized", "1");
    } else {
      target.searchParams.set("error", sanitizeCallbackError(payload.error));
    }
    return Response.redirect(target.toString(), 302);
  }
  return buildJsonResponse(payload, status, request, env);
}

// Public browser redirect handler for GitHub App installation & optional OAuth user authorization.
// Validates signed single-use state (CSRF + replay protection) and never leaks secrets or tokens.
export async function handleGithubCallback(request, env, url) {
  const callbackResponse = (req, payload, status, origin) =>
    buildCallbackResponse(req, payload, status, origin, env);
  const sessionAuth = await authenticateRequest(request, env);
  if (!sessionAuth.ok) return sessionAuth.response;
  if (sessionAuth.mode !== "user" || !sessionAuth.user?.id) {
    return buildJsonResponse({ ok: false, error: "Sign in to the same FroggyAI account that started GitHub authorization." }, 401, request, env);
  }
  const appOrigin = String(env.FROGGY_APP_URL || "https://froggyai.pages.dev").replace(/\/$/, "");
  const oauthError = url.searchParams.get("error");
  if (oauthError) {
    const desc = sanitizeCallbackError(url.searchParams.get("error_description") || oauthError);
    if (env.DB) {
      await recordAudit(env.DB, {
        event_type: "github_callback_error",
        status: "error",
        summary: `GitHub authorization error: ${desc}`,
      });
    }
    return callbackResponse(request, { ok: false, error: desc }, 400, appOrigin);
  }

  const stateParam = url.searchParams.get("state") || "";
  if (!stateParam) {
    const msg = "Missing GitHub authorization state parameter.";
    if (env.DB) {
      await recordAudit(env.DB, {
        event_type: "github_callback_rejected",
        status: "error",
        summary: msg,
      });
    }
    return callbackResponse(request, { ok: false, error: msg }, 400, appOrigin);
  }
  const stateCheck = await consumeOAuthState(env, stateParam, sessionAuth.user.id);
  if (!stateCheck.ok) {
    if (env.DB) {
      await recordAudit(env.DB, {
        event_type: "github_callback_rejected",
        status: "error",
        summary: stateCheck.error,
      });
    }
    return callbackResponse(request, { ok: false, error: stateCheck.error }, stateCheck.status || 400, appOrigin);
  }

  const code = url.searchParams.get("code") || "";
  const installationId = String(url.searchParams.get("installation_id") || "").trim();
  let oauthVerified = false;
  let oauthWarning = null;

  if (code) {
    if (!isGithubOAuthConfigured(env)) {
      if (!installationId) {
        const msg = "GITHUB_CLIENT_ID and GITHUB_CLIENT_SECRET are required to exchange OAuth codes.";
        if (env.DB) {
          await recordAudit(env.DB, {
            event_type: "github_callback_failed",
            status: "error",
            summary: msg,
          });
        }
        return callbackResponse(request, { ok: false, error: msg }, 503, appOrigin);
      }
      oauthWarning = "OAuth code was not exchanged because GITHUB_CLIENT_ID/GITHUB_CLIENT_SECRET are not configured; connected via installation_id only.";
    } else {
      try {
        const redirectUri = `${appOrigin}/api/plugins/github/callback`;
        const exchanged = await exchangeOAuthCode(env, code, redirectUri);
        // Never persist or return exchanged.accessToken; keep strictly server-side.
        oauthVerified = Boolean(exchanged.accessToken);
        if (env.DB) {
          await recordAudit(env.DB, {
            event_type: "github_oauth_verified",
            status: "ok",
            summary: "Verified GitHub user authorization code server-side.",
          });
        }
      } catch (err) {
        const msg = redactSecrets(err.message || "GitHub OAuth code exchange failed.");
        if (env.DB) {
          await recordAudit(env.DB, {
            event_type: "github_oauth_failed",
            status: "error",
            summary: msg,
          });
        }
        return callbackResponse(request, { ok: false, error: msg }, err.status || 502, appOrigin);
      }
    }
  }

  if (installationId) {
    if (!/^\d+$/.test(installationId)) {
      const msg = "Invalid numeric GitHub installation_id.";
      if (env.DB) {
        await recordAudit(env.DB, {
          event_type: "github_callback_rejected",
          status: "error",
          summary: msg,
        });
      }
      return callbackResponse(request, { ok: false, error: msg }, 400, appOrigin);
    }
    if (!isGithubAppConfigured(env)) {
      const msg = "GITHUB_APP_ID and GITHUB_APP_PRIVATE_KEY must be configured in Cloudflare secrets.";
      if (env.DB) {
        await recordAudit(env.DB, {
          event_type: "github_callback_failed",
          status: "error",
          summary: msg,
        });
      }
      return callbackResponse(request, { ok: false, error: msg }, 503, appOrigin);
    }
    try {
      const bound = await bindInstallationConnection(env, installationId, null);
      return callbackResponse(
        request,
        {
          ok: true,
          connected: true,
          installationId: bound.installationId,
          accountLogin: bound.accountLogin,
          selectedRepos: bound.selectedRepos,
          oauthVerified,
          ...(oauthWarning ? { oauthWarning } : {}),
        },
        200,
        appOrigin
      );
    } catch (err) {
      const msg = redactSecrets(err.message || "Could not verify GitHub installation.");
      if (env.DB) {
        await recordAudit(env.DB, {
          event_type: "github_callback_failed",
          status: "error",
          summary: `Failed to bind installation ${installationId}: ${msg}`,
        });
      }
      return callbackResponse(request, { ok: false, error: msg }, err.status || 502, appOrigin);
    }
  }

  if (oauthVerified) {
    return callbackResponse(request, { ok: true, connected: false, oauthVerified: true }, 200, appOrigin);
  }
  const missingMsg = "Callback did not include an installation_id or authorization code.";
  if (env.DB) {
    await recordAudit(env.DB, {
      event_type: "github_callback_rejected",
      status: "error",
      summary: missingMsg,
    });
  }
  return callbackResponse(request, { ok: false, error: missingMsg }, 400, appOrigin);
}

// Register GitHub inside FroggyAI's generic Plugin Manager.
export const GITHUB_PLUGIN = registerPlugin({
  id: "github",
  name: "GitHub",
  description: "Connect repositories via a GitHub App with granular Allow / Deny permissions per agent, repo, and action. Permitted writes execute without manual approval.",
  version: "1.0.0",
  defaultEnabled: true,
  tools: GITHUB_TOOLS,
  getStatus: getGithubPluginStatus,
  invokeTool: invokeGithubTool,
});

export async function handlePluginsRequest(request, env, url, auth = null) {
  const jsonResponse = (data, status = 200) => buildJsonResponse(data, status, request, env);
  if (auth && auth.mode === "user") {
    const role = String(auth.user?.role || "").toLowerCase();
    const configuredOwnerEmail = String(env?.WORKSPACE_OWNER_EMAIL || "").trim().toLowerCase();
    const authenticatedEmail = String(auth.user?.email || "").trim().toLowerCase();
    const isConfiguredWorkspaceOwner = Boolean(
      configuredOwnerEmail && authenticatedEmail && authenticatedEmail === configuredOwnerEmail
    );
    // Only the owner role or the explicitly configured owner email may manage plugins.
    // Admin role alone and additional user allowlists do not grant access.
    if (role !== "owner" && !isConfiguredWorkspaceOwner) {
      return jsonResponse({
        error: "Forbidden: GitHub Plugin Manager requires workspace owner access. Configure WORKSPACE_OWNER_EMAIL with the owner's account email.",
      }, 403);
    }
  }
  const path = url.pathname;

  // --- Generic Plugin Manager routes ---
  if (path === "/api/plugins" && request.method === "GET") {
    const plugins = await listPlugins(env, { includeAvailableRepos: false });
    return jsonResponse({ plugins });
  }

  const toggleMatch = path.match(/^\/api\/plugins\/([a-z0-9_-]+)$/i);
  if (toggleMatch && request.method === "PATCH") {
    const data = await request.json().catch(() => ({}));
    if (typeof data.enabled !== "boolean") {
      return jsonResponse({ error: "Provide boolean `enabled`." }, 400);
    }
    try {
      const updated = await setPluginEnabled(env, toggleMatch[1], data.enabled);
      if (toggleMatch[1] === "github") {
        await recordAudit(env.DB, {
          event_type: "plugin_toggled",
          status: "ok",
          summary: `GitHub plugin ${data.enabled ? "enabled" : "disabled"}.`,
        });
      }
      return jsonResponse({ plugin: updated });
    } catch (err) {
      return jsonResponse({ error: err.message }, 404);
    }
  }

  // --- GitHub Plugin routes ---
  if (!path.startsWith("/api/plugins/github/")) {
    return jsonResponse({ error: "Plugin API route not found." }, 404);
  }

  if (path === "/api/plugins/github/status" && request.method === "GET") {
    return jsonResponse(await getGithubPluginStatus(env));
  }

  if (path === "/api/plugins/github/connect" && request.method === "GET") {
    if (!env.DB) {
      return jsonResponse({ error: "D1 database binding (DB) is missing." }, 503);
    }
    if (!env.GITHUB_APP_SLUG) {
      return jsonResponse({ error: "GITHUB_APP_SLUG is not configured in Worker secrets/variables." }, 503);
    }
    const stateSecret = env.GITHUB_WEBHOOK_SECRET || env.APP_PASSWORD;
    if (!stateSecret) {
      return jsonResponse({ error: "APP_PASSWORD or GITHUB_WEBHOOK_SECRET must be configured to sign GitHub state." }, 503);
    }
    if (!auth || auth.mode !== "user" || !auth.user?.id) return jsonResponse({ error: "Sign in with a personal account to connect GitHub." }, 403);
    const now = Date.now();
    const nonce = makeApprovalId();
    const expiresAt = new Date(now + 15 * 60 * 1000).toISOString();
    await ensureGithubSchema(env.DB);
    await cleanupExpiredOAuthStates(env.DB).catch(() => {});
    await env.DB.prepare(
      "INSERT INTO github_oauth_states (nonce, user_id, expires_at) VALUES (?, ?, ?)"
    )
      .bind(nonce, auth.user.id, expiresAt)
      .run();
    const state = await signInstallState(stateSecret, { ts: now, nonce, userId: auth.user.id });
    const installUrl = `https://github.com/apps/${encodeURIComponent(env.GITHUB_APP_SLUG)}/installations/new?state=${encodeURIComponent(state)}`;
    return jsonResponse({ installUrl, state, expiresAt });
  }

  if (path === "/api/plugins/github/installations" && request.method === "GET") {
    if (!isGithubAppConfigured(env)) {
      return jsonResponse({ error: "GITHUB_APP_ID and GITHUB_APP_PRIVATE_KEY must be configured in Cloudflare secrets." }, 503);
    }
    try {
      const raw = await githubAppRequest(env, "/app/installations?per_page=100");
      const items = Array.isArray(raw) ? raw : [];
      const installations = items
        .filter((inst) => inst && inst.id !== undefined && inst.id !== null)
        .map((inst) => ({
          installationId: String(inst.id),
          accountLogin: String(inst.account?.login || ""),
          accountType: String(inst.account?.type || "User"),
          appSlug: String(inst.app_slug || env.GITHUB_APP_SLUG || ""),
          repositorySelection: String(inst.repository_selection || "selected"),
          suspended: Boolean(inst.suspended_at),
          permissions: inst.permissions || {},
        }));
      return jsonResponse({ installations });
    } catch (err) {
      return jsonResponse({ error: redactSecrets(err.message || "Could not list GitHub App installations.") }, err.status || 502);
    }
  }

  if (path === "/api/plugins/github/connection" && request.method === "POST") {
    if (!env.DB) return jsonResponse({ error: "D1 database binding (DB) is missing." }, 503);
    const data = await request.json().catch(() => ({}));
    const installationId = String(data.installationId || data.installation_id || "").trim();
    if (!/^\d+$/.test(installationId)) {
      return jsonResponse({ error: "Provide a valid numeric GitHub installationId." }, 400);
    }
    if (Object.prototype.hasOwnProperty.call(data, "state")) {
      if (typeof data.state !== "string" || !data.state.trim()) {
        return jsonResponse({ error: "Provide a valid non-empty GitHub state token." }, 400);
      }
      const stateCheck = await consumeOAuthState(env, data.state);
      if (!stateCheck.ok) {
        return jsonResponse({ error: stateCheck.error }, stateCheck.status || 400);
      }
    }
    if (!isGithubAppConfigured(env)) {
      return jsonResponse({ error: "GITHUB_APP_ID and GITHUB_APP_PRIVATE_KEY must be configured in Cloudflare secrets." }, 503);
    }

    try {
      const bound = await bindInstallationConnection(
        env,
        installationId,
        Array.isArray(data.selectedRepos) ? data.selectedRepos : null
      );
      return jsonResponse({
        connected: true,
        status: await getGithubPluginStatus(env, { availableRepos: bound.accessibleRepos }),
        accessibleRepos: bound.accessibleRepos,
      });
    } catch (err) {
      if (err.status === 403) {
        await recordAudit(env.DB, {
          event_type: "repository_selection_denied",
          decision: "deny",
          status: "denied",
          summary: redactSecrets(err.message || "Repository selection is outside the allowlist."),
        });
      }
      return jsonResponse({ error: redactSecrets(err.message || "Could not verify GitHub installation.") }, err.status || 502);
    }
  }

  if (path === "/api/plugins/github/repositories" && request.method === "PUT") {
    if (!env.DB) return jsonResponse({ error: "D1 database binding (DB) is missing." }, 503);
    const connection = await getActiveConnection(env.DB);
    if (!connection) return jsonResponse({ error: "GitHub is not connected." }, 400);
    const data = await request.json().catch(() => ({}));
    if (!Array.isArray(data.selectedRepos)) {
      return jsonResponse({ error: "Provide `selectedRepos` array of owner/repo strings." }, 400);
    }
    try {
      const accessibleList = await fetchAllInstallationRepos(env, connection.installation_id);
      const accessible = new Set(accessibleList.map((r) => String(r).toLowerCase()));
      const clean = Array.from(new Set(data.selectedRepos.map((r) => String(r || "").trim())));
      const disallowed = clean.filter((repo) => !isAllowedRepo(repo));
      if (disallowed.length) {
        await recordAudit(env.DB, {
          event_type: "repository_selection_denied",
          decision: "deny",
          status: "denied",
          summary: `Rejected repositories outside the FroggyAI allowlist: ${disallowed.join(", ")}`,
          details: { allowedRepos: Array.from(ALLOWED_REPOS) },
        });
        return jsonResponse({ error: "Only afcreeper/FroggyAI may be selected for the GitHub plugin." }, 403);
      }
      const invalid = clean.filter((r) => !accessible.has(r.toLowerCase()));
      if (invalid.length) {
        await recordAudit(env.DB, {
          event_type: "repository_selection_denied",
          decision: "deny",
          status: "denied",
          summary: `Rejected inaccessible repositories: ${invalid.join(", ")}`,
        });
        return jsonResponse({ error: `Unauthorized repository selection: ${invalid.join(", ")}` }, 403);
      }
      await env.DB.prepare(
        "UPDATE github_connections SET selected_repos_json = ?, updated_at = CURRENT_TIMESTAMP WHERE installation_id = ?"
      )
        .bind(JSON.stringify(clean), connection.installation_id)
        .run();
      clearInstallationTokenCache(connection.installation_id);
      await recordAudit(env.DB, {
        event_type: "repos_updated",
        status: "ok",
        summary: `Updated selected repositories (${clean.length} enabled).`,
      });
      return jsonResponse({ selectedRepos: clean });
    } catch (err) {
      return jsonResponse({ error: redactSecrets(err.message || "Could not update repositories.") }, err.status || 502);
    }
  }

  if (path === "/api/plugins/github/disconnect" && request.method === "POST") {
    if (!env.DB) return jsonResponse({ error: "D1 database binding (DB) is missing." }, 503);
    const connection = await getActiveConnection(env.DB);
    if (!connection) return jsonResponse({ disconnected: true, localCacheCleared: 0, remoteRevokedCount: 0 });
    const revokeResult = await revokeInstallationToken(env, connection.installation_id);
    await env.DB.prepare(
      "UPDATE github_connections SET status = 'disconnected', disconnected_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE installation_id = ?"
    )
      .bind(connection.installation_id)
      .run();
    await recordAudit(env.DB, {
      event_type: "github_disconnected",
      status: "ok",
      summary: `Disconnected GitHub App installation ${connection.installation_id} (cleared ${revokeResult.clearedEntries} cached token(s), revoked ${revokeResult.revokedCount} on GitHub).`,
    });
    return jsonResponse({
      disconnected: true,
      localCacheCleared: revokeResult.clearedEntries,
      remoteRevokedCount: revokeResult.revokedCount,
      crossIsolateNote: "All Worker isolates immediately block calls via D1 disconnected status; cached tokens in other warm isolates expire naturally.",
    });
  }

  if (path === "/api/plugins/github/permissions" && request.method === "GET") {
    const agentId = String(url.searchParams.get("agent") || url.searchParams.get("agentId") || "default").toLowerCase();
    const repo = String(url.searchParams.get("repo") || "").trim();
    const connection = env.DB ? await getActiveConnection(env.DB) : null;
    const rules = env.DB ? await loadPermissionRules(env.DB) : [];

    const resolved = GITHUB_ACTIONS.map((action) => {
      const effective = resolvePermissionDecision({
        actionId: action.id,
        agentId,
        repoFullName: repo,
        rules,
        grantedPermissions: connection ? connection.granted_permissions : null,
        selectedRepos: connection ? connection.selected_repos : null,
        enforceGithubBoundary: Boolean(connection),
      });
      const configured = resolvePermissionDecision({
        actionId: action.id,
        agentId,
        repoFullName: repo,
        rules,
        enforceGithubBoundary: false,
      });
      return {
        ...action,
        configuredDecision: configured.decision,
        configuredSource: configured.source,
        effectiveDecision: effective.decision,
        effectiveSource: effective.source,
        cappedByGithub: effective.cappedByGithub,
        reason: effective.reason,
      };
    });

    return jsonResponse({
      agent: agentId,
      repo,
      categories: PERMISSION_CATEGORIES,
      agents: BUILTIN_AGENTS,
      actions: resolved,
      selectedRepos: connection ? connection.selected_repos : [],
      grantedPermissions: connection ? connection.granted_permissions : {},
    });
  }

  if (path === "/api/plugins/github/permissions" && request.method === "PUT") {
    if (!env.DB) return jsonResponse({ error: "D1 database binding (DB) is missing." }, 503);
    const data = await request.json().catch(() => ({}));
    const scopeType = String(data.scopeType || "default").toLowerCase();
    if (!VALID_SCOPES.has(scopeType)) {
      return jsonResponse({ error: "Invalid scopeType. Expected default, agent, repo, or agent_repo." }, 400);
    }
    const agentId = scopeType === "agent" || scopeType === "agent_repo" ? String(data.agentId || "").trim().toLowerCase() : "";
    const repoFullName = scopeType === "repo" || scopeType === "agent_repo" ? String(data.repoFullName || "").trim() : "";
    if ((scopeType === "agent" || scopeType === "agent_repo") && !agentId) {
      return jsonResponse({ error: "agentId is required for agent-scoped permissions." }, 400);
    }
    if ((scopeType === "repo" || scopeType === "agent_repo") && !repoFullName) {
      return jsonResponse({ error: "repoFullName is required for repo-scoped permissions." }, 400);
    }

    let updates = [];
    if (data.preset) {
      try {
        updates = buildPresetRules(String(data.preset));
      } catch (err) {
        return jsonResponse({ error: err.message }, 400);
      }
    } else if (Array.isArray(data.rules)) {
      updates = data.rules;
    } else {
      return jsonResponse({ error: "Provide either `preset` or `rules` array." }, 400);
    }

    // Validate the entire payload BEFORE writing anything to D1 (prevents partial writes).
    const validatedRules = [];
    for (const rule of updates) {
      if (!rule || typeof rule !== "object") {
        return jsonResponse({ error: "Each permission rule must be an object." }, 400);
      }
      const actionId = String(rule.action_id || rule.actionId || "");
      const decision = String(rule.decision || "").toLowerCase();
      if (!ACTION_BY_ID[actionId]) {
        return jsonResponse({ error: `Unknown action_id: ${actionId}` }, 400);
      }
      if (!VALID_DECISIONS.has(decision)) {
        return jsonResponse({ error: `Invalid decision "${decision}" for ${actionId}.` }, 400);
      }
      validatedRules.push({ actionId, decision });
    }

    await ensureGithubSchema(env.DB);
    if (validatedRules.length) {
      const upsertSql = `INSERT INTO github_permissions (scope_type, agent_id, repo_full_name, action_id, decision, updated_at)
         VALUES (?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
         ON CONFLICT(scope_type, agent_id, repo_full_name, action_id)
         DO UPDATE SET decision = excluded.decision, updated_at = CURRENT_TIMESTAMP`;
      const stmts = validatedRules.map((r) =>
        env.DB.prepare(upsertSql).bind(scopeType, agentId, repoFullName, r.actionId, r.decision)
      );
      if (typeof env.DB.batch === "function") {
        await env.DB.batch(stmts);
      } else {
        for (const stmt of stmts) {
          await stmt.run();
        }
      }
    }

    await recordAudit(env.DB, {
      event_type: "permissions_updated",
      agent_id: agentId,
      repo_full_name: repoFullName,
      status: "ok",
      summary: data.preset
        ? `Applied preset "${data.preset}" (${updates.length} actions) on scope ${scopeType}.`
        : `Updated ${updates.length} permission rule(s) on scope ${scopeType}.`,
    });

    return jsonResponse({ updated: updates.length, scopeType, agentId, repoFullName });
  }

  if (path === "/api/plugins/github/tools" && request.method === "GET") {
    const agentId = String(url.searchParams.get("agent") || url.searchParams.get("agentId") || "default").toLowerCase();
    const repo = String(url.searchParams.get("repo") || "").trim();
    const connection = env.DB ? await getActiveConnection(env.DB) : null;
    const rules = env.DB ? await loadPermissionRules(env.DB) : [];
    const tools = GITHUB_TOOLS.map((t) => {
      const policy = resolvePermissionDecision({
        actionId: t.requiredAction,
        agentId,
        repoFullName: repo,
        rules,
        grantedPermissions: connection ? connection.granted_permissions : null,
        selectedRepos: connection ? connection.selected_repos : null,
        enforceGithubBoundary: Boolean(connection),
      });
      return {
        name: t.name,
        description: t.description,
        requiredAction: t.requiredAction,
        decision: policy.decision,
        cappedByGithub: policy.cappedByGithub,
      };
    });
    return jsonResponse({ tools });
  }

  if (path === "/api/plugins/github/tools/invoke" && request.method === "POST") {
    const data = await request.json().catch(() => ({}));
    const result = await invokeGithubTool(env, {
      toolName: data.toolName || data.tool,
      agentId: data.agentId || data.agent || "default",
      params: data.params || {},
    });
    return jsonResponse(result, result.status || (result.ok ? 200 : 400));
  }

  if (path === "/api/plugins/github/approvals" || /^\/api\/plugins\/github\/approvals\//.test(path)) {
    return jsonResponse({ error: "Manual approvals are disabled. Permitted actions execute automatically; explicit Deny rules remain enforced." }, 410);
  }

  if (path === "/api/plugins/github/approvals" && request.method === "GET") {
    if (!env.DB) return jsonResponse({ approvals: [] });
    await ensureGithubSchema(env.DB);
    const statusFilter = url.searchParams.get("status") || "";
    const stmt = statusFilter
      ? env.DB.prepare("SELECT * FROM github_approvals WHERE status = ? ORDER BY created_at DESC LIMIT 50").bind(statusFilter)
      : env.DB.prepare("SELECT * FROM github_approvals ORDER BY created_at DESC LIMIT 50");
    const { results = [] } = await stmt.all();
    return jsonResponse({
      approvals: results.map((r) => ({
        id: r.id,
        agentId: r.agent_id,
        actionId: r.action_id,
        toolName: r.tool_name,
        repo: r.repo_full_name,
        resource: r.resource_summary,
        diffPreview: r.diff_preview,
        status: r.status,
        result: parseJsonSafe(r.result_json, null),
        error: r.error_message || null,
        createdAt: r.created_at,
        resolvedAt: r.resolved_at,
        expiresAt: r.expires_at,
      })),
    });
  }

  const approveMatch = path.match(/^\/api\/plugins\/github\/approvals\/([a-z0-9_]+)\/(approve|deny)$/i);
  if (approveMatch && request.method === "POST") {
    if (!env.DB) return jsonResponse({ error: "D1 database binding (DB) is missing." }, 503);
    await ensureGithubSchema(env.DB);
    const approvalId = approveMatch[1];
    const verb = approveMatch[2].toLowerCase();

    const row = await env.DB.prepare("SELECT * FROM github_approvals WHERE id = ? LIMIT 1").bind(approvalId).first();
    if (!row) return jsonResponse({ error: "Approval request not found." }, 404);
    if (row.status !== "pending") {
      return jsonResponse({ error: `Approval is already ${row.status}.` }, 409);
    }
    if (row.expires_at && Date.parse(row.expires_at) < Date.now()) {
      const exp = await env.DB.prepare(
        "UPDATE github_approvals SET status = 'expired', resolved_at = CURRENT_TIMESTAMP WHERE id = ? AND status = 'pending'"
      )
        .bind(approvalId)
        .run();
      if (exp?.meta?.changes !== 1) {
        const latest = await env.DB.prepare("SELECT status FROM github_approvals WHERE id = ? LIMIT 1")
          .bind(approvalId)
          .first();
        return jsonResponse({ error: `Approval is already ${latest?.status || "resolved"}.` }, 409);
      }
      return jsonResponse({ error: "Approval request has expired." }, 410);
    }

    if (verb === "deny") {
      const denied = await env.DB.prepare(
        "UPDATE github_approvals SET status = 'denied', resolved_at = CURRENT_TIMESTAMP WHERE id = ? AND status = 'pending'"
      )
        .bind(approvalId)
        .run();
      if (denied?.meta?.changes !== 1) {
        const latest = await env.DB.prepare("SELECT status FROM github_approvals WHERE id = ? LIMIT 1")
          .bind(approvalId)
          .first();
        return jsonResponse({ error: `Approval is already ${latest?.status || "resolved"}.` }, 409);
      }
      await recordAudit(env.DB, {
        event_type: "approval_denied",
        agent_id: row.agent_id,
        action_id: row.action_id,
        tool_name: row.tool_name,
        repo_full_name: row.repo_full_name,
        decision: "deny",
        approval_id: approvalId,
        status: "denied",
        summary: `User denied ${row.tool_name} on ${row.resource_summary}.`,
      });
      return jsonResponse({ id: approvalId, status: "denied" });
    }

    // verb === "approve": re-verify plugin enabled state, connection, tool, and GitHub boundary.
    if (!(await isPluginEnabled(env, "github"))) {
      return jsonResponse({ error: "GitHub plugin is currently disabled." }, 403);
    }
    const connection = await getActiveConnection(env.DB);
    if (!connection) {
      return jsonResponse({ error: "GitHub is no longer connected." }, 503);
    }
    const tool = TOOL_BY_NAME[row.tool_name];
    if (!tool) {
      return jsonResponse({ error: `Tool "${row.tool_name}" no longer exists.` }, 404);
    }
    const rules = await loadPermissionRules(env.DB);
    const recheck = resolvePermissionDecision({
      actionId: row.action_id,
      agentId: row.agent_id,
      repoFullName: row.repo_full_name,
      rules,
      grantedPermissions: connection.granted_permissions,
      selectedRepos: connection.selected_repos,
      enforceGithubBoundary: true,
    });
    if (recheck.decision === "deny") {
      const denied = await env.DB.prepare(
        "UPDATE github_approvals SET status = 'denied', error_message = ?, resolved_at = CURRENT_TIMESTAMP WHERE id = ? AND status = 'pending'"
      )
        .bind(recheck.reason, approvalId)
        .run();
      if (denied?.meta?.changes !== 1) {
        const latest = await env.DB.prepare("SELECT status FROM github_approvals WHERE id = ? LIMIT 1")
          .bind(approvalId)
          .first();
        return jsonResponse({ error: `Approval is already ${latest?.status || "resolved"}.` }, 409);
      }
      await recordAudit(env.DB, {
        event_type: "approval_denied",
        agent_id: row.agent_id,
        action_id: row.action_id,
        tool_name: row.tool_name,
        repo_full_name: row.repo_full_name,
        decision: "deny",
        approval_id: approvalId,
        status: "denied",
        summary: `Blocked approved execution of ${row.tool_name}: ${recheck.reason}`,
      });
      return jsonResponse({ error: `Cannot execute: ${recheck.reason}` }, 403);
    }

    // Atomically claim the approval row (pending -> approved) so concurrent requests cannot execute twice.
    const claim = await env.DB.prepare(
      "UPDATE github_approvals SET status = 'approved' WHERE id = ? AND status = 'pending'"
    )
      .bind(approvalId)
      .run();
    if (claim?.meta?.changes !== 1) {
      const latest = await env.DB.prepare("SELECT status FROM github_approvals WHERE id = ? LIMIT 1")
        .bind(approvalId)
        .first();
      return jsonResponse({ error: `Approval is already ${latest?.status || "claimed"}.` }, 409);
    }

    // Re-check plugin enabled state immediately before calling the GitHub API.
    if (!(await isPluginEnabled(env, "github"))) {
      const msg = "GitHub plugin is currently disabled.";
      await env.DB.prepare(
        "UPDATE github_approvals SET status = 'denied', error_message = ?, resolved_at = CURRENT_TIMESTAMP WHERE id = ? AND status = 'approved'"
      )
        .bind(msg, approvalId)
        .run();
      await recordAudit(env.DB, {
        event_type: "approval_denied",
        agent_id: row.agent_id,
        action_id: row.action_id,
        tool_name: row.tool_name,
        repo_full_name: row.repo_full_name,
        decision: "deny",
        approval_id: approvalId,
        status: "denied",
        summary: `Blocked approved execution of ${row.tool_name}: ${msg}`,
      });
      return jsonResponse({ id: approvalId, status: "denied", error: msg }, 403);
    }

    const params = parseJsonSafe(row.params_json, {});
    try {
      const result = await tool.execute(
        { env, installationId: connection.installation_id, selectedRepos: connection.selected_repos },
        params
      );
      await env.DB.prepare(
        "UPDATE github_approvals SET status = 'executed', result_json = ?, resolved_at = CURRENT_TIMESTAMP WHERE id = ? AND status = 'approved'"
      )
        .bind(JSON.stringify(redactSecrets(result)), approvalId)
        .run();
      await recordAudit(env.DB, {
        event_type: "approval_executed",
        agent_id: row.agent_id,
        action_id: row.action_id,
        tool_name: row.tool_name,
        repo_full_name: row.repo_full_name,
        decision: "allow_once",
        approval_id: approvalId,
        status: "ok",
        summary: `Approved and executed ${row.tool_name} on ${row.resource_summary}.`,
      });
      return jsonResponse({ id: approvalId, status: "executed", result });
    } catch (err) {
      const msg = redactSecrets(err.message || "GitHub API execution failed.");
      await env.DB.prepare(
        "UPDATE github_approvals SET status = 'failed', error_message = ?, resolved_at = CURRENT_TIMESTAMP WHERE id = ? AND status = 'approved'"
      )
        .bind(msg, approvalId)
        .run();
      await recordAudit(env.DB, {
        event_type: "approval_failed",
        agent_id: row.agent_id,
        action_id: row.action_id,
        tool_name: row.tool_name,
        repo_full_name: row.repo_full_name,
        decision: "allow_once",
        approval_id: approvalId,
        status: "error",
        summary: `Approved execution failed for ${row.tool_name}: ${msg}`,
      });
      return jsonResponse({ id: approvalId, status: "failed", error: msg }, 502);
    }
  }

  if (path === "/api/plugins/github/audit" && request.method === "GET") {
    if (!env.DB) return jsonResponse({ entries: [] });
    await ensureGithubSchema(env.DB);
    const rawLimit = Number(url.searchParams.get("limit"));
    const limit = Number.isFinite(rawLimit) && rawLimit > 0
      ? Math.max(1, Math.min(200, Math.floor(rawLimit)))
      : 100;
    const { results = [] } = await env.DB.prepare(
      "SELECT * FROM github_audit_log ORDER BY created_at DESC, id DESC LIMIT ?"
    )
      .bind(limit)
      .all();
    return jsonResponse({
      limit,
      entries: results.map((r) => ({
        id: r.id,
        eventType: r.event_type,
        agentId: r.agent_id,
        actionId: r.action_id,
        toolName: r.tool_name,
        repo: r.repo_full_name,
        decision: r.decision,
        approvalId: r.approval_id,
        status: r.status,
        summary: r.summary,
        createdAt: r.created_at,
      })),
    });
  }

  return jsonResponse({ error: "GitHub plugin API route not found." }, 404);
}
