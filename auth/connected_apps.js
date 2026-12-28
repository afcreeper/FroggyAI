// FroggyAI Connected Apps authorization service.
// OAuth-style authorization-code flow with PKCE S256, exact redirect allowlists,
// hashed one-time codes/access tokens, short-lived access tokens, and revocation.
import { authenticateRequest, ensureAuthSchema, sha256Hex, corsHeaders, verifyCsrfOrigin } from "./service.js";

const REQUEST_TTL_MS = 10 * 60 * 1000;
const CODE_TTL_MS = 2 * 60 * 1000;
const ACCESS_TTL_MS = 60 * 60 * 1000;
const SCOPES = new Set(["chats:read", "chats:write", "github:read", "github:write"]);

function stateSecret(env) { return String(env.CONNECTED_APPS_STATE_SECRET || env.AUTH_STATE_SECRET || env.GITHUB_WEBHOOK_SECRET || ""); }
function constantTimeEqual(a, b) {
  const left = String(a || ""), right = String(b || "");
  if (left.length !== right.length) return false;
  let diff = 0;
  for (let i = 0; i < left.length; i++) diff |= left.charCodeAt(i) ^ right.charCodeAt(i);
  return diff === 0;
}
function base64url(bytes) {
  let binary = ""; for (const b of new Uint8Array(bytes)) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}
async function signRequestState(env, payload) {
  const secret = stateSecret(env); if (!secret) throw new Error("CONNECTED_APPS_STATE_SECRET or GITHUB_WEBHOOK_SECRET is required.");
  const encoded = base64url(new TextEncoder().encode(JSON.stringify(payload)));
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const signature = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(encoded));
  return encoded + "." + base64url(signature);
}
async function verifyRequestState(env, signedState, expectedUserId, expectedRequestId) {
  const secret = stateSecret(env);
  if (!secret || typeof signedState !== "string") return null;
  const parts = signedState.split("."); if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const signature = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(parts[0]));
  if (!constantTimeEqual(base64url(signature), parts[1])) return null;
  try {
    const padded = parts[0].replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - parts[0].length % 4) % 4);
    const payload = JSON.parse(atob(padded));
    if (!Number.isFinite(payload.ts) || Date.now() - payload.ts > REQUEST_TTL_MS || payload.ts > Date.now() + 30000) return null;
    if (payload.userId !== expectedUserId || payload.nonce !== expectedRequestId) return null;
    return payload;
  } catch { return null; }
}

function json(data, status, request, env, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...corsHeaders(request, env), ...headers },
  });
}
function randomToken(bytes = 32) {
  const value = new Uint8Array(bytes);
  crypto.getRandomValues(value);
  return Array.from(value, (b) => String.fromCharCode(b)).join("");
}
function b64url(bytes) {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}
function token() {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return b64url(bytes);
}
function id(prefix) { return prefix + "_" + token().slice(0, 22); }
function clientsFromEnv(env) {
  try {
    const parsed = JSON.parse(env.CONNECTED_APPS_CLIENTS || "[]");
    return Array.isArray(parsed) ? parsed.filter((c) =>
      c && typeof c.client_id === "string" && typeof c.name === "string" &&
      Array.isArray(c.redirect_uris) && c.redirect_uris.length &&
      c.redirect_uris.every((u) => typeof u === "string" && /^https:\/\//i.test(u))
    ) : [];
  } catch { return []; }
}
async function schema(db) {
  await ensureAuthSchema(db);
  const statements = [
    `CREATE TABLE IF NOT EXISTS connected_app_requests (
      id TEXT PRIMARY KEY, client_id TEXT NOT NULL, app_name TEXT NOT NULL,
      redirect_uri TEXT NOT NULL, state TEXT NOT NULL, client_state TEXT, code_challenge TEXT NOT NULL,
      scopes_json TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending',
      user_id TEXT, expires_at TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      decided_at TEXT
    )`,
    `CREATE INDEX IF NOT EXISTS idx_connected_requests_pending ON connected_app_requests(status, expires_at)`,
    `CREATE TABLE IF NOT EXISTS connected_app_codes (
      code_hash TEXT PRIMARY KEY, request_id TEXT NOT NULL, client_id TEXT NOT NULL,
      user_id TEXT NOT NULL, redirect_uri TEXT NOT NULL, code_challenge TEXT NOT NULL,
      expires_at TEXT NOT NULL, used_at TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    )`,
    `CREATE TABLE IF NOT EXISTS connected_app_grants (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL, client_id TEXT NOT NULL,
      app_name TEXT NOT NULL, scopes_json TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE,
      expires_at TEXT NOT NULL, revoked_at TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      last_used_at TEXT
    )`,
    `CREATE INDEX IF NOT EXISTS idx_connected_grants_user ON connected_app_grants(user_id, revoked_at)`,
    `CREATE TABLE IF NOT EXISTS connected_app_audit (
      id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL, client_id TEXT NOT NULL,
      app_name TEXT NOT NULL, event TEXT NOT NULL, scopes_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    )`,
  ];
  await db.batch(statements.map((sql) => db.prepare(sql)));
  const columns = await db.prepare("PRAGMA table_info(connected_app_requests)").all();
  if (!(columns.results || []).some((column) => column.name === "client_state")) {
    await db.prepare("ALTER TABLE connected_app_requests ADD COLUMN client_state TEXT").run();
  }
}
async function enforceRateLimit(db, bucket, limit, windowMs) {
  const now = Date.now();
  const hash = await sha256Hex(bucket);
  const row = await db.prepare(`INSERT INTO auth_rate_limits(bucket_key,count,window_start_ms,expires_at_ms)
    VALUES(?,1,?,?) ON CONFLICT(bucket_key) DO UPDATE SET
    count=CASE WHEN auth_rate_limits.expires_at_ms<=? THEN 1 ELSE auth_rate_limits.count+1 END,
    window_start_ms=CASE WHEN auth_rate_limits.expires_at_ms<=? THEN ? ELSE auth_rate_limits.window_start_ms END,
    expires_at_ms=CASE WHEN auth_rate_limits.expires_at_ms<=? THEN ? ELSE auth_rate_limits.expires_at_ms END
    RETURNING count,expires_at_ms`).bind(hash,now,now+windowMs,now,now,now,now,now+windowMs).first();
  return Number(row?.count || 1) <= limit;
}
async function audit(db, userId, clientId, appName, event, scopes = []) {
  await db.prepare("INSERT INTO connected_app_audit(user_id,client_id,app_name,event,scopes_json) VALUES(?,?,?,?,?)")
    .bind(userId, clientId, appName, event, JSON.stringify(scopes)).run();
}
function parseScopes(value) {
  if (Array.isArray(value)) return [...new Set(value.map(String))];
  return [...new Set(String(value || "").split(/[\s,]+/).filter(Boolean))];
}
function safeRedirect(client, redirectUri) {
  return client.redirect_uris.includes(redirectUri);
}
async function authenticateAccessToken(request, env) {
  const header = request.headers.get("authorization") || "";
  const match = header.match(/^Bearer\s+([A-Za-z0-9_-]{30,})$/i);
  if (!match || !env.DB) return null;
  const hash = await sha256Hex(match[1]);
  const row = await env.DB.prepare(
    `SELECT g.*,u.id AS owner_id,u.email,u.display_name,u.avatar_url,u.role,u.email_verified,u.created_at,u.last_login_at,u.status
     FROM connected_app_grants g JOIN users u ON u.id=g.user_id
     WHERE g.token_hash=? AND g.revoked_at IS NULL LIMIT 1`
  ).bind(hash).first();
  if (!row || row.status !== "active" || Date.parse(row.expires_at) <= Date.now()) return null;
  const scopes = JSON.parse(row.scopes_json || "[]");
  await env.DB.prepare("UPDATE connected_app_grants SET last_used_at=CURRENT_TIMESTAMP WHERE id=?").bind(row.id).run();
  return { row, scopes };
}
export async function authenticateConnectedAppToken(request, env) {
  if (!env?.DB) return null;
  return authenticateAccessToken(request, env);
}

export async function handleConnectedAppsRequest(request, env, url) {
  if (!env?.DB) return json({ error: "Connected Apps storage is unavailable." }, 503, request, env);
  await schema(env.DB);
  const path = url.pathname;
  const method = request.method.toUpperCase();

  // Public OAuth client registration/authorization request. Account IDs are never credentials.
  if (path === "/api/connections/requests" && method === "POST") {
    const ip = request.headers.get("cf-connecting-ip") || "unknown";
    if (!(await enforceRateLimit(env.DB, "connected-request:" + ip, 20, 15 * 60 * 1000))) return json({ error: "Too many app authorization requests. Try again later." }, 429, request, env);
    const ownerAuth = await authenticateRequest(request, env);
    if (!ownerAuth.ok) return ownerAuth.response;
    if (ownerAuth.mode !== "user" || !ownerAuth.user?.id) return json({ error: "Sign in with a personal FroggyAI account to start this authorization." }, 403, request, env);
    const csrf = verifyCsrfOrigin(request, env); if (!csrf.ok) return csrf.response;
    if (!stateSecret(env)) return json({ error: "Connected Apps state signing secret is not configured." }, 503, request, env);
    const body = await request.json().catch(() => ({}));
    const client = clientsFromEnv(env).find((c) => c.client_id === String(body.client_id || ""));
    const redirectUri = String(body.redirect_uri || "");
    const state = String(body.state || "");
    const challenge = String(body.code_challenge || "");
    const scopes = parseScopes(body.scope || body.scopes);
    if (!client || !safeRedirect(client, redirectUri)) return json({ error: "Unknown app or unregistered callback URL." }, 400, request, env);
    if (state.length < 16 || state.length > 512 || !/^[A-Za-z0-9_-]{43}$/.test(challenge)) return json({ error: "Valid state and PKCE S256 challenge are required." }, 400, request, env);
    if (!scopes.length || scopes.some((s) => !SCOPES.has(s)) || (client.allowed_scopes && scopes.some((s) => !client.allowed_scopes.includes(s)))) {
      return json({ error: "The requested permissions are not allowed for this app." }, 400, request, env);
    }
    const requestId = id("car");
    const expiresAt = new Date(Date.now() + REQUEST_TTL_MS).toISOString();
    const signedState = await signRequestState(env, { ts: Date.now(), nonce: requestId, userId: ownerAuth.user.id });
    await env.DB.prepare(
      "INSERT INTO connected_app_requests(id,client_id,app_name,redirect_uri,state,client_state,code_challenge,scopes_json,user_id,expires_at) VALUES(?,?,?,?,?,?,?,?,?,?)"
    ).bind(requestId, client.client_id, client.name.slice(0,80), redirectUri, signedState, state, challenge, JSON.stringify(scopes), ownerAuth.user.id, expiresAt).run();
    return json({ ok: true, request_id: requestId, approval_url: (env.FROGGY_APP_URL || "https://froggyai.pages.dev") + "/?settings=connected-apps", expires_at: expiresAt }, 201, request, env);
  }

  // Authorization-code exchange. Codes are single-use and PKCE-bound.
  if (path === "/api/connections/token" && method === "POST") {
    const ip = request.headers.get("cf-connecting-ip") || "unknown";
    if (!(await enforceRateLimit(env.DB, "connected-token:" + ip, 30, 15 * 60 * 1000))) return json({ error: "Too many token requests. Try again later." }, 429, request, env);
    const body = await request.json().catch(() => ({}));
    const client = clientsFromEnv(env).find((c) => c.client_id === String(body.client_id || ""));
    const code = String(body.code || "");
    const verifier = String(body.code_verifier || "");
    const redirectUri = String(body.redirect_uri || "");
    if (!client || !safeRedirect(client, redirectUri) || verifier.length < 43 || verifier.length > 128 || !/^[A-Za-z0-9._~-]+$/.test(verifier)) {
      return json({ error: "Invalid token request." }, 400, request, env);
    }
    const codeHash = await sha256Hex(code);
    const row = await env.DB.prepare("SELECT * FROM connected_app_codes WHERE code_hash=? AND client_id=? AND redirect_uri=? LIMIT 1")
      .bind(codeHash, client.client_id, redirectUri).first();
    if (!row || row.used_at || Date.parse(row.expires_at) <= Date.now()) return json({ error: "Authorization code is invalid, expired, or already used." }, 400, request, env);
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
    if (!constantTimeEqual(b64url(digest), row.code_challenge)) return json({ error: "PKCE verification failed." }, 400, request, env);
    const claimed = await env.DB.prepare("UPDATE connected_app_codes SET used_at=CURRENT_TIMESTAMP WHERE code_hash=? AND used_at IS NULL")
      .bind(codeHash).run();
    if (!claimed?.meta?.changes) return json({ error: "Authorization code has already been used." }, 400, request, env);
    const accessToken = token();
    const grantId = id("cag");
    const grantExpiry = new Date(Date.now() + ACCESS_TTL_MS).toISOString();
    const requestRow = await env.DB.prepare("SELECT scopes_json,app_name FROM connected_app_requests WHERE id=? AND user_id=? AND status='approved'").bind(row.request_id, row.user_id).first();
    if (!requestRow) return json({ error: "Authorization request ownership could not be verified." }, 401, request, env);
    const scopes = JSON.parse(requestRow.scopes_json || "[]");
    await env.DB.prepare("INSERT INTO connected_app_grants(id,user_id,client_id,app_name,scopes_json,token_hash,expires_at) VALUES(?,?,?,?,?,?,?)")
      .bind(grantId, row.user_id, client.client_id, client.name, JSON.stringify(scopes), await sha256Hex(accessToken), grantExpiry).run();
    await audit(env.DB, row.user_id, client.client_id, client.name, "token_issued", scopes);
    return json({ access_token: accessToken, token_type: "Bearer", expires_in: Math.floor(ACCESS_TTL_MS / 1000), scope: scopes.join(" ") }, 200, request, env);
  }

  // Resource endpoints use only Connected Apps bearer tokens, never browser session tokens.
  if (path.startsWith("/api/connections/v1/")) {
    const auth = await authenticateAccessToken(request, env);
    if (!auth) return json({ error: "Invalid or revoked Connected Apps token." }, 401, request, env, { "www-authenticate": "Bearer" });
    const scopes = new Set(auth.scopes);
    if (path === "/api/connections/v1/me" && method === "GET") {
      if (!scopes.has("chats:read")) return json({ error: "Permission required: chats:read." }, 403, request, env);
      return json({ id: auth.row.owner_id, email: auth.row.email, displayName: auth.row.display_name }, 200, request, env);
    }
    if (path === "/api/connections/v1/conversations" && method === "GET") {
      if (!scopes.has("chats:read")) return json({ error: "Permission required: chats:read." }, 403, request, env);
      const { results = [] } = await env.DB.prepare("SELECT id,title,created_at,updated_at FROM user_chats WHERE user_id=? ORDER BY updated_at DESC LIMIT 100")
        .bind(auth.row.user_id).all();
      return json({ conversations: results }, 200, request, env);
    }
    const detail = path.match(/^\/api\/connections\/v1\/conversations\/([A-Za-z0-9_-]+)$/);
    if (detail && method === "GET") {
      if (!scopes.has("chats:read")) return json({ error: "Permission required: chats:read." }, 403, request, env);
      const chat = await env.DB.prepare("SELECT id,title,messages_json,created_at,updated_at FROM user_chats WHERE id=? AND user_id=? LIMIT 1")
        .bind(detail[1], auth.row.user_id).first();
      if (!chat) return json({ error: "Conversation not found." }, 404, request, env);
      let messages = [];
      try { messages = JSON.parse(chat.messages_json || "[]"); } catch { messages = []; }
      return json({ conversation: { id:chat.id,title:chat.title,messages:Array.isArray(messages) ? messages.slice(-200) : [],createdAt:chat.created_at,updatedAt:chat.updated_at } }, 200, request, env);
    }
    if (path === "/api/connections/v1/conversations" && method === "POST") {
      if (!scopes.has("chats:write")) return json({ error: "Permission required: chats:write." }, 403, request, env);
      const body = await request.json().catch(() => ({}));
      const title = String(body.title || "New chat").trim().slice(0, 120) || "New chat";
      const chatId = id("chat");
      await env.DB.prepare("INSERT INTO user_chats(id,user_id,title,messages_json) VALUES(?,?,?,'[]')").bind(chatId, auth.row.user_id, title).run();
      return json({ ok: true, conversation: { id: chatId, title } }, 201, request, env);
    }
    const rename = path.match(/^\/api\/connections\/v1\/conversations\/([A-Za-z0-9_-]+)$/);
    if (rename && method === "PATCH") {
      if (!scopes.has("chats:write")) return json({ error: "Permission required: chats:write." }, 403, request, env);
      const body = await request.json().catch(() => ({}));
      const title = String(body.title || "").trim().slice(0, 120);
      if (!title) return json({ error: "A conversation title is required." }, 400, request, env);
      const result = await env.DB.prepare("UPDATE user_chats SET title=?,updated_at=CURRENT_TIMESTAMP WHERE id=? AND user_id=?")
        .bind(title, rename[1], auth.row.user_id).run();
      if (!result?.meta?.changes) return json({ error: "Conversation not found." }, 404, request, env);
      return json({ ok: true }, 200, request, env);
    }
    return json({ error: "Connected Apps endpoint not found." }, 404, request, env);
  }

  // The remaining routes require a signed-in account owner.
  const auth = await authenticateRequest(request, env);
  if (!auth.ok) return auth.response;
  if (auth.mode !== "user") return json({ error: "Sign in to manage Connected Apps." }, 403, request, env);
  if (method !== "GET" && method !== "HEAD") { const csrf = verifyCsrfOrigin(request, env); if (!csrf.ok) return csrf.response; }

  if (path === "/api/connections/requests/pending" && method === "GET") {
    const { results = [] } = await env.DB.prepare(
      "SELECT id,client_id,app_name,scopes_json,expires_at,created_at FROM connected_app_requests WHERE user_id=? AND status='pending' AND expires_at>? ORDER BY created_at DESC LIMIT 50"
    ).bind(auth.user.id, new Date().toISOString()).all();
    return json({ accountEmail: auth.user.email || "", requests: results.map((r) => ({ id:r.id, clientId:r.client_id, appName:r.app_name, scopes:JSON.parse(r.scopes_json), expiresAt:r.expires_at, createdAt:r.created_at })) }, 200, request, env);
  }
  const decision = path.match(/^\/api\/connections\/requests\/([A-Za-z0-9_-]+)\/decision$/);
  if (decision && method === "POST") {
    const body = await request.json().catch(() => ({}));
    const choice = String(body.decision || "");
    if (!["approve_read","approve_read_write","deny"].includes(choice)) return json({ error: "Choose Read, Read & Write, or Deny." }, 400, request, env);
    const req = await env.DB.prepare("SELECT * FROM connected_app_requests WHERE id=? AND user_id=? AND status='pending' LIMIT 1").bind(decision[1], auth.user.id).first();
    if (!req || Date.parse(req.expires_at) <= Date.now()) return json({ error: "This permission request has expired or was already handled." }, 404, request, env);
    const signedPayload = await verifyRequestState(env, req.state, auth.user.id, req.id);
    if (!signedPayload || req.user_id !== auth.user.id || !req.client_state) return json({ error: "This authorization request is not bound to your signed-in account or has invalid state." }, 403, request, env);
    const requested = JSON.parse(req.scopes_json);
    const allowed = choice === "approve_read" ? ["chats:read","github:read"] : choice === "approve_read_write" ? ["chats:read","chats:write","github:read","github:write"] : [];
    const granted = requested.filter((s) => allowed.includes(s));
    const status = choice === "deny" ? "denied" : "approved";
    const update = await env.DB.prepare("UPDATE connected_app_requests SET status=?,decided_at=CURRENT_TIMESTAMP WHERE id=? AND user_id=? AND status='pending'")
      .bind(status, req.id, auth.user.id).run();
    if (!update?.meta?.changes) return json({ error: "This request has already been handled." }, 409, request, env);
    if (choice === "deny" || !granted.length) {
      await audit(env.DB, auth.user.id, req.client_id, req.app_name, "access_denied", []);
      const target = new URL(req.redirect_uri); target.searchParams.set("error","access_denied"); target.searchParams.set("state",req.client_state);
      return json({ ok:true, decision:"denied", redirect_url:target.toString() }, 200, request, env);
    }
    const authCode = token();
    const codeExpiry = new Date(Date.now() + CODE_TTL_MS).toISOString();
    await env.DB.prepare("INSERT INTO connected_app_codes(code_hash,request_id,client_id,user_id,redirect_uri,code_challenge,expires_at) VALUES(?,?,?,?,?,?,?)")
      .bind(await sha256Hex(authCode), req.id, req.client_id, auth.user.id, req.redirect_uri, req.code_challenge, codeExpiry).run();
    await env.DB.prepare("UPDATE connected_app_requests SET scopes_json=? WHERE id=?").bind(JSON.stringify(granted),req.id).run();
    await audit(env.DB, auth.user.id, req.client_id, req.app_name, "access_approved", granted);
    const target = new URL(req.redirect_uri); target.searchParams.set("code",authCode); target.searchParams.set("state",req.client_state);
    return json({ ok:true, decision:"approved", redirect_url:target.toString(), scopes:granted }, 200, request, env);
  }
  if (path === "/api/connections/apps" && method === "GET") {
    const { results = [] } = await env.DB.prepare("SELECT id,client_id,app_name,scopes_json,created_at,expires_at,last_used_at,revoked_at FROM connected_app_grants WHERE user_id=? ORDER BY created_at DESC LIMIT 100")
      .bind(auth.user.id).all();
    return json({ apps:results.map((r)=>({id:r.id,clientId:r.client_id,appName:r.app_name,scopes:JSON.parse(r.scopes_json),createdAt:r.created_at,expiresAt:r.expires_at,lastUsedAt:r.last_used_at,revoked:Boolean(r.revoked_at)||Date.parse(r.expires_at)<=Date.now()})) },200,request,env);
  }
  const revoke = path.match(/^\/api\/connections\/apps\/([A-Za-z0-9_-]+)$/);
  if (revoke && method === "DELETE") {
    const grant = await env.DB.prepare("SELECT client_id,app_name,scopes_json FROM connected_app_grants WHERE id=? AND user_id=? AND revoked_at IS NULL").bind(revoke[1],auth.user.id).first();
    if (!grant) return json({error:"Connected app not found."},404,request,env);
    await env.DB.prepare("UPDATE connected_app_grants SET revoked_at=CURRENT_TIMESTAMP WHERE id=? AND user_id=? AND revoked_at IS NULL").bind(revoke[1],auth.user.id).run();
    await audit(env.DB,auth.user.id,grant.client_id,grant.app_name,"access_revoked",JSON.parse(grant.scopes_json));
    return json({ok:true,revoked:true},200,request,env);
  }
  if (path === "/api/connections/history" && method === "GET") {
    const { results=[] } = await env.DB.prepare("SELECT app_name,event,scopes_json,created_at FROM connected_app_audit WHERE user_id=? ORDER BY id DESC LIMIT 100").bind(auth.user.id).all();
    return json({history:results.map((r)=>({appName:r.app_name,event:r.event,scopes:JSON.parse(r.scopes_json),createdAt:r.created_at}))},200,request,env);
  }
  return json({error:"Connected Apps endpoint not found."},404,request,env);
}
