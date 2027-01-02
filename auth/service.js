// FroggyAI Authentication Service
// Cloudflare Workers + D1 + Web Crypto (zero external dependencies).
// Supports Google OAuth 2.0 (with RS256 ID-token verification), email/password
// auth (PBKDF2-SHA256), email verification, password reset, secure HttpOnly
// cookies for browsers, Bearer tokens for native clients, persistent rate
// limiting, and backward-compatible APP_PASSWORD migration mode.

const SESSION_COOKIE_NAME = "froggy_session";
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const EMAIL_VERIFY_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const PASSWORD_RESET_TTL_MS = 60 * 60 * 1000; // 1 hour
const OAUTH_STATE_TTL_MS = 15 * 60 * 1000; // 15 minutes
const PBKDF2_ITERATIONS = 100000; // Cloudflare Workers Web Crypto maximum
const GOOGLE_CERTS_URL = "https://www.googleapis.com/oauth2/v3/certs";
const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
const GOOGLE_AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

const SCHEMA_INIT_PROMISES = new WeakMap();
let googleJwksCache = { keys: [], expiresAtMs: 0 };

const AUTH_SCHEMA_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    email TEXT NOT NULL UNIQUE COLLATE NOCASE,
    display_name TEXT NOT NULL DEFAULT '',
    avatar_url TEXT NOT NULL DEFAULT '',
    password_hash TEXT,
    role TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('user', 'owner', 'admin')),
    email_verified INTEGER NOT NULL DEFAULT 0 CHECK (email_verified IN (0, 1)),
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    last_login_at TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS idx_users_email ON users (email)`,
  `CREATE TABLE IF NOT EXISTS user_account_ids (\n    user_id TEXT PRIMARY KEY,\n    account_id TEXT NOT NULL UNIQUE CHECK (length(account_id) = 18),\n    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,\n    FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE\n  )`,
  `CREATE TABLE IF NOT EXISTS user_sessions (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    auth_method TEXT NOT NULL DEFAULT 'password' CHECK (auth_method IN ('password', 'google', 'legacy_password')),
    user_agent TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    expires_at TEXT NOT NULL,
    revoked_at TEXT,
    FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
  )`,
  `CREATE INDEX IF NOT EXISTS idx_user_sessions_user ON user_sessions (user_id, revoked_at, expires_at)`,
  `CREATE INDEX IF NOT EXISTS idx_user_sessions_token ON user_sessions (token_hash)`,
  `CREATE TABLE IF NOT EXISTS email_verification_tokens (
    token_hash TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    email TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    used_at TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
  )`,
  `CREATE INDEX IF NOT EXISTS idx_email_verif_user ON email_verification_tokens (user_id, used_at)`,
  `CREATE TABLE IF NOT EXISTS password_reset_tokens (
    token_hash TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    used_at TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
  )`,
  `CREATE INDEX IF NOT EXISTS idx_pwd_reset_user ON password_reset_tokens (user_id, used_at)`,
  `CREATE TABLE IF NOT EXISTS oauth_accounts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id TEXT NOT NULL,
    provider TEXT NOT NULL CHECK (provider IN ('google')),
    provider_account_id TEXT NOT NULL,
    email TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (provider, provider_account_id),
    FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
  )`,
  `CREATE INDEX IF NOT EXISTS idx_oauth_accounts_user ON oauth_accounts (user_id)`,
  `CREATE TABLE IF NOT EXISTS auth_oauth_states (
    nonce TEXT PRIMARY KEY,
    redirect_to TEXT NOT NULL DEFAULT '',
    expires_at TEXT NOT NULL,
    used_at TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`,
  `CREATE INDEX IF NOT EXISTS idx_auth_oauth_states_expires ON auth_oauth_states (expires_at)`,
  `CREATE TABLE IF NOT EXISTS auth_rate_limits (
    bucket_key TEXT PRIMARY KEY,
    count INTEGER NOT NULL DEFAULT 0,
    window_start_ms INTEGER NOT NULL,
    expires_at_ms INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_auth_rate_limits_exp ON auth_rate_limits (expires_at_ms)`,
  `CREATE TABLE IF NOT EXISTS user_memories (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id TEXT NOT NULL,
    content TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
  )`,
  `CREATE INDEX IF NOT EXISTS idx_user_memories_user ON user_memories (user_id, id DESC)`,
  `CREATE TABLE IF NOT EXISTS user_chats (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    title TEXT NOT NULL DEFAULT 'New chat',
    messages_json TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
  )`,
  `CREATE INDEX IF NOT EXISTS idx_user_chats_user ON user_chats (user_id, updated_at DESC)`,
];

export function clearGoogleJwksCache() {
  googleJwksCache = { keys: [], expiresAtMs: 0 };
}

export async function ensureAuthSchema(db) {
  if (!db) return;
  const existing = SCHEMA_INIT_PROMISES.get(db);
  if (existing) return existing;
  const initPromise = (async () => {
    if (typeof db.batch === "function") {
      await db.batch(AUTH_SCHEMA_STATEMENTS.map((sql) => db.prepare(sql)));
    } else {
      for (const sql of AUTH_SCHEMA_STATEMENTS) {
        await db.prepare(sql).run();
      }
    }
  })();
  SCHEMA_INIT_PROMISES.set(db, initPromise);
  try {
    await initPromise;
  } catch (err) {
    if (SCHEMA_INIT_PROMISES.get(db) === initPromise) {
      SCHEMA_INIT_PROMISES.delete(db);
    }
    throw err;
  }
}

export function isGoogleOAuthConfigured(env) {
  return Boolean(env?.GOOGLE_CLIENT_ID && env?.GOOGLE_CLIENT_SECRET);
}

export function isEmailConfigured(env) {
  return Boolean(
    (env?.RESEND_API_KEY && env?.AUTH_EMAIL_FROM) ||
      (env?.MAILGUN_API_KEY && env?.MAILGUN_DOMAIN) ||
      env?.AUTH_EMAIL_WEBHOOK_URL
  );
}

function getAppOrigin(env) {
  return String(env?.FROGGY_APP_URL || "https://froggyai.pages.dev").replace(/\/$/, "");
}

export function getAllowedCorsOrigin(request, env) {
  const origin = request?.headers?.get("origin") || "";
  if (!origin) return "";
  const configured = getAppOrigin(env);
  if (origin === configured) return origin;
  if (/^https:\/\/[a-z0-9-]+\.froggyai\.pages\.dev$/i.test(origin)) return origin;
  if (/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin)) return origin;
  return "";
}

export function isCookieAuthenticatedRequest(request) {
  const authHeader = request?.headers?.get("authorization") || "";
  if (/^Bearer\s+/i.test(authHeader)) return false;
  const cookies = parseCookies(request?.headers?.get("cookie") || "");
  return Boolean(cookies[SESSION_COOKIE_NAME]);
}

export function verifyCsrfOrigin(request, env) {
  const method = String(request?.method || "GET").toUpperCase();
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") {
    return { ok: true };
  }
  const origin = request?.headers?.get("origin") || "";
  if (!origin) return { ok: true };
  if (!getAllowedCorsOrigin(request, env)) {
    return {
      ok: false,
      response: jsonResponse({ error: "Cross-origin request rejected." }, 403, request, env),
    };
  }
  return { ok: true };
}

export function corsHeaders(request, env) {
  const allowedOrigin = getAllowedCorsOrigin(request, env);
  const headers = {
    "access-control-allow-methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
    "access-control-allow-headers": "Content-Type, X-App-Password, Authorization, X-Auth-Client",
    "vary": "Origin",
  };
  if (allowedOrigin) {
    headers["access-control-allow-origin"] = allowedOrigin;
    headers["access-control-allow-credentials"] = "true";
  } else {
    headers["access-control-allow-origin"] = "*";
  }
  return headers;
}

function jsonResponse(data, status = 200, request = null, env = null, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...corsHeaders(request, env),
      ...extraHeaders,
    },
  });
}

function base64UrlEncode(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function base64UrlDecode(str) {
  const clean = String(str || "").replace(/-/g, "+").replace(/_/g, "/");
  const padded = clean + "=".repeat((4 - (clean.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function randomToken(byteLength = 32) {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return base64UrlEncode(bytes);
}

function makeId(prefix) {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  return `${prefix}_${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}`;
}

export async function sha256Hex(value) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(String(value || "")));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

function constantTimeEqual(a, b) {
  const sa = String(a || "");
  const sb = String(b || "");
  if (sa.length !== sb.length) return false;
  let diff = 0;
  for (let i = 0; i < sa.length; i++) diff |= sa.charCodeAt(i) ^ sb.charCodeAt(i);
  return diff === 0;
}

export async function hashPassword(password) {
  const pwd = String(password || "");
  const salt = new Uint8Array(16);
  crypto.getRandomValues(salt);
  const keyMaterial = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(pwd),
    "PBKDF2",
    false,
    ["deriveBits"]
  );
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt, iterations: PBKDF2_ITERATIONS },
    keyMaterial,
    256
  );
  return `pbkdf2_sha256$${PBKDF2_ITERATIONS}$${base64UrlEncode(salt)}$${base64UrlEncode(new Uint8Array(bits))}`;
}

export async function verifyPassword(password, storedHash) {
  if (!password || typeof storedHash !== "string") return false;
  const parts = storedHash.split("$");
  if (parts.length !== 4 || parts[0] !== "pbkdf2_sha256") return false;
  const iterations = Number(parts[1]);
  if (!Number.isFinite(iterations) || iterations < 1000 || iterations > PBKDF2_ITERATIONS) return false;
  try {
    const salt = base64UrlDecode(parts[2]);
    const expectedB64 = parts[3];
    const keyMaterial = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(String(password)),
      "PBKDF2",
      false,
      ["deriveBits"]
    );
    const bits = await crypto.subtle.deriveBits(
      { name: "PBKDF2", hash: "SHA-256", salt, iterations },
      keyMaterial,
      256
    );
    return constantTimeEqual(base64UrlEncode(new Uint8Array(bits)), expectedB64);
  } catch (_e) {
    return false;
  }
}

export function normalizeEmail(raw) {
  return String(raw || "").trim().toLowerCase();
}

export function validateEmail(email) {
  const norm = normalizeEmail(email);
  return Boolean(norm && norm.length <= 254 && EMAIL_RE.test(norm));
}

export function validatePasswordStrength(password) {
  const pwd = String(password || "");
  if (pwd.length < 8) return "Password must be at least 8 characters long.";
  if (pwd.length > 128) return "Password must be 128 characters or fewer.";
  return null;
}

function serializeUser(row) {
  if (!row) return null;
  return {
    id: String(row.id),
    email: String(row.email),
    displayName: String(row.display_name || ""),
    avatarUrl: String(row.avatar_url || ""),
    role: String(row.role || "user"),
    emailVerified: Boolean(row.email_verified),
    hasPassword: Boolean(row.password_hash),
    createdAt: row.created_at || null,
    lastLoginAt: row.last_login_at || null,
  };
}

function parseCookies(cookieHeader) {
  const out = {};
  if (!cookieHeader) return out;
  for (const part of String(cookieHeader).split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    try {
      out[key] = decodeURIComponent(val);
    } catch (_e) {
      out[key] = val;
    }
  }
  return out;
}

function isLocalHttpRequest(request) {
  try {
    const u = new URL(request.url);
    return u.protocol === "http:" && /^(localhost|127\.0\.0\.1)$/.test(u.hostname);
  } catch (_e) {
    return false;
  }
}

export function buildSessionCookie(token, maxAgeSeconds, request) {
  const attrs = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${Math.max(0, Math.floor(maxAgeSeconds))}`,
  ];
  if (!isLocalHttpRequest(request)) attrs.push("Secure");
  return attrs.join("; ");
}

function clearSessionCookie(request) {
  return buildSessionCookie("", 0, request);
}

function extractSessionToken(request) {
  const authHeader = request.headers.get("authorization") || "";
  if (/^Bearer\s+/i.test(authHeader)) {
    const token = authHeader.replace(/^Bearer\s+/i, "").trim();
    if (token) return token;
  }
  const cookies = parseCookies(request.headers.get("cookie") || "");
  return cookies[SESSION_COOKIE_NAME] || "";
}

function isNativeClient(request, body = null) {
  const hdr = String(request?.headers?.get("x-auth-client") || "").toLowerCase();
  return hdr === "native" || hdr === "mobile" || hdr === "desktop" || body?.client === "native";
}

function getClientIp(request) {
  return (
    request.headers.get("cf-connecting-ip") ||
    (request.headers.get("x-forwarded-for") || "").split(",")[0].trim() ||
    "unknown"
  );
}

export async function cleanupExpiredAuthRecords(db, options = {}) {
  if (!db) return { rateLimitsDeleted: 0, oauthStatesDeleted: 0 };
  await ensureAuthSchema(db);
  const nowMs = typeof options.nowMs === "number" ? options.nowMs : Date.now();
  const limit = Math.max(1, Math.min(500, Math.floor(Number(options.limit) || 100)));
  const cutoffIso = new Date(nowMs - 60 * 1000).toISOString();

  const rlRes = await db
    .prepare(
      `DELETE FROM auth_rate_limits
       WHERE bucket_key IN (
         SELECT bucket_key FROM auth_rate_limits
         WHERE expires_at_ms < ?
         ORDER BY expires_at_ms ASC
         LIMIT ?
       )`
    )
    .bind(nowMs, limit)
    .run();

  const stRes = await db
    .prepare(
      `DELETE FROM auth_oauth_states
       WHERE nonce IN (
         SELECT nonce FROM auth_oauth_states
         WHERE expires_at < ?
         ORDER BY expires_at ASC
         LIMIT ?
       )`
    )
    .bind(cutoffIso, limit)
    .run();

  return {
    rateLimitsDeleted: Number(rlRes?.meta?.changes || 0),
    oauthStatesDeleted: Number(stRes?.meta?.changes || 0),
  };
}

async function checkRateLimit(db, bucketKey, maxRequests, windowMs) {
  if (!db) return { allowed: true, retryAfterSec: 0 };
  await ensureAuthSchema(db);
  const now = Date.now();
  const nextExpiry = now + windowMs;
  const key = await sha256Hex(bucketKey);

  // Atomic single-statement upsert prevents concurrent burst bypasses.
  const row = await db
    .prepare(
      `INSERT INTO auth_rate_limits (bucket_key, count, window_start_ms, expires_at_ms)
       VALUES (?, 1, ?, ?)
       ON CONFLICT(bucket_key) DO UPDATE SET
         count = CASE WHEN auth_rate_limits.expires_at_ms <= ? THEN 1 ELSE auth_rate_limits.count + 1 END,
         window_start_ms = CASE WHEN auth_rate_limits.expires_at_ms <= ? THEN ? ELSE auth_rate_limits.window_start_ms END,
         expires_at_ms = CASE WHEN auth_rate_limits.expires_at_ms <= ? THEN ? ELSE auth_rate_limits.expires_at_ms END
       RETURNING count, expires_at_ms`
    )
    .bind(key, now, nextExpiry, now, now, now, now, nextExpiry)
    .first();

  const count = Number(row?.count || 1);
  const expiresAtMs = Number(row?.expires_at_ms || nextExpiry);
  if (count > maxRequests) {
    const retryAfterSec = Math.max(1, Math.ceil((expiresAtMs - now) / 1000));
    return { allowed: false, retryAfterSec };
  }
  return { allowed: true, retryAfterSec: 0 };
}

export async function createSession(db, userId, authMethod, request) {
  await ensureAuthSchema(db);
  const id = makeId("ses");
  const token = randomToken(32);
  const tokenHash = await sha256Hex(token);
  const expiresAt = new Date(Date.now() + SESSION_TTL_MS).toISOString();
  const ua = String(request?.headers?.get("user-agent") || "").slice(0, 200);
  await db
    .prepare(
      `INSERT INTO user_sessions (id, user_id, token_hash, auth_method, user_agent, expires_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    )
    .bind(id, userId, tokenHash, authMethod, ua, expiresAt)
    .run();
  await db
    .prepare("UPDATE users SET last_login_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE id = ?")
    .bind(userId)
    .run();
  return { id, token, expiresAt };
}

async function verifySessionToken(db, token) {
  if (!db || !token) return null;
  await ensureAuthSchema(db);
  const tokenHash = await sha256Hex(token);
  const row = await db
    .prepare(
      `SELECT s.id AS session_id, s.expires_at, s.revoked_at, s.auth_method,
              u.id, u.email, u.display_name, u.avatar_url, u.password_hash,
              u.role, u.email_verified, u.status, u.created_at, u.last_login_at
       FROM user_sessions s
       JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = ?
       LIMIT 1`
    )
    .bind(tokenHash)
    .first();
  if (!row) return null;
  if (row.revoked_at) return null;
  if (row.status !== "active") return null;
  if (row.expires_at && Date.parse(row.expires_at) <= Date.now()) return null;
  return {
    sessionId: String(row.session_id),
    authMethod: String(row.auth_method || "password"),
    user: serializeUser(row),
  };
}

async function verifyLegacyPassword(supplied, env) {
  if (!env?.APP_PASSWORD || !supplied) return false;
  const enc = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(String(env.APP_PASSWORD))),
    crypto.subtle.digest("SHA-256", enc.encode(String(supplied))),
  ]);
  const aa = new Uint8Array(a);
  const bb = new Uint8Array(b);
  let diff = 0;
  for (let i = 0; i < aa.length; i++) diff |= aa[i] ^ bb[i];
  return diff === 0;
}

export async function authenticateRequest(request, env) {
  // 1. Check user session (HttpOnly cookie or Authorization: Bearer token).
  const sessionToken = extractSessionToken(request);
  if (sessionToken && env?.DB) {
    const session = await verifySessionToken(env.DB, sessionToken);
    if (session) {
      if (isCookieAuthenticatedRequest(request)) {
        const csrf = verifyCsrfOrigin(request, env);
        if (!csrf.ok) return csrf;
      }
      return {
        ok: true,
        mode: "user",
        authMethod: session.authMethod,
        sessionId: session.sessionId,
        user: session.user,
      };
    }
  }

  // 2. Fallback to legacy shared APP_PASSWORD for safe migration and existing API clients.
  const suppliedPassword = request.headers.get("x-app-password") || "";
  if (suppliedPassword && env?.APP_PASSWORD) {
    if (await verifyLegacyPassword(suppliedPassword, env)) {
      return {
        ok: true,
        mode: "legacy",
        authMethod: "legacy_password",
        sessionId: null,
        user: {
          id: "legacy_owner",
          email: null,
          displayName: "Workspace Owner",
          avatarUrl: "",
          role: "owner",
          emailVerified: true,
          hasPassword: false,
        },
      };
    }
    if (env?.DB) {
      const ip = getClientIp(request);
      const rl = await checkRateLimit(env.DB, `legacy_hdr:${ip}`, 20, 15 * 60 * 1000);
      if (!rl.allowed) {
        return {
          ok: false,
          response: jsonResponse(
            { error: "Too many failed access password attempts. Please try again later." },
            429,
            request,
            env,
            { "Retry-After": String(rl.retryAfterSec) }
          ),
        };
      }
    }
  }

  // 3. Clear 401/503 if neither auth mechanism succeeded.
  if (!env?.APP_PASSWORD && !env?.DB) {
    return {
      ok: false,
      response: jsonResponse({ error: "Authentication is not configured yet." }, 503, request, env),
    };
  }
  return {
    ok: false,
    response: jsonResponse({ error: "Authentication required. Please sign in." }, 401, request, env),
  };
}

async function createEmailVerificationToken(db, userId, email) {
  await ensureAuthSchema(db);
  const token = randomToken(32);
  const tokenHash = await sha256Hex(token);
  const expiresAt = new Date(Date.now() + EMAIL_VERIFY_TTL_MS).toISOString();
  await db
    .prepare(
      "INSERT INTO email_verification_tokens (token_hash, user_id, email, expires_at) VALUES (?, ?, ?, ?)"
    )
    .bind(tokenHash, userId, email, expiresAt)
    .run();
  return { token, expiresAt };
}

async function createPasswordResetToken(db, userId) {
  await ensureAuthSchema(db);
  const token = randomToken(32);
  const tokenHash = await sha256Hex(token);
  const expiresAt = new Date(Date.now() + PASSWORD_RESET_TTL_MS).toISOString();
  await db
    .prepare(
      "INSERT INTO password_reset_tokens (token_hash, user_id, expires_at) VALUES (?, ?, ?)"
    )
    .bind(tokenHash, userId, expiresAt)
    .run();
  return { token, expiresAt };
}

async function sendAuthEmail(env, { to, subject, text, html }) {
  const fetchFn = env?.__emailFetch || fetch;
  if (env?.RESEND_API_KEY && env?.AUTH_EMAIL_FROM) {
    const res = await fetchFn("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.RESEND_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ from: env.AUTH_EMAIL_FROM, to: [to], subject, text, html }),
    });
    return { sent: res.ok, provider: "resend" };
  }
  if (env?.MAILGUN_API_KEY && env?.MAILGUN_DOMAIN) {
    const from = env.AUTH_EMAIL_FROM || `FroggyAI <noreply@${env.MAILGUN_DOMAIN}>`;
    const form = new URLSearchParams({ from, to, subject, text, ...(html ? { html } : {}) });
    const auth = btoa(`api:${env.MAILGUN_API_KEY}`);
    const res = await fetchFn(`https://api.mailgun.net/v3/${encodeURIComponent(env.MAILGUN_DOMAIN)}/messages`, {
      method: "POST",
      headers: { Authorization: `Basic ${auth}`, "Content-Type": "application/x-www-form-urlencoded" },
      body: form.toString(),
    });
    return { sent: res.ok, provider: "mailgun" };
  }
  if (env?.AUTH_EMAIL_WEBHOOK_URL) {
    const headers = { "Content-Type": "application/json" };
    if (env.AUTH_EMAIL_WEBHOOK_SECRET) headers["X-Webhook-Secret"] = env.AUTH_EMAIL_WEBHOOK_SECRET;
    const res = await fetchFn(env.AUTH_EMAIL_WEBHOOK_URL, {
      method: "POST",
      headers,
      body: JSON.stringify({ to, subject, text, html }),
    });
    return { sent: res.ok, provider: "webhook" };
  }
  return { sent: false, provider: "none" };
}

function getStateSecret(env) {
  return String(env?.AUTH_STATE_SECRET || "").trim();
}

async function signStateToken(secret, payload) {
  const encoded = base64UrlEncode(new TextEncoder().encode(JSON.stringify(payload)));
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(encoded));
  return `${encoded}.${base64UrlEncode(new Uint8Array(sig))}`;
}

async function verifyStateToken(secret, token) {
  if (!secret || typeof token !== "string" || !token.includes(".")) return null;
  const [encoded, sig] = token.split(".");
  if (!encoded || !sig) return null;
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const expectedBuf = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(encoded));
  const expected = base64UrlEncode(new Uint8Array(expectedBuf));
  if (!constantTimeEqual(expected, sig)) return null;
  try {
    const data = JSON.parse(new TextDecoder().decode(base64UrlDecode(encoded)));
    if (!data?.ts || !data?.nonce || Date.now() - Number(data.ts) > OAUTH_STATE_TTL_MS) return null;
    return data;
  } catch (_e) {
    return null;
  }
}

async function fetchGoogleJwks(env, forceRefresh = false) {
  if (!forceRefresh && googleJwksCache.keys.length && googleJwksCache.expiresAtMs > Date.now()) {
    return googleJwksCache.keys;
  }
  const fetchFn = env?.__googleFetch || fetch;
  const res = await fetchFn(GOOGLE_CERTS_URL, { headers: { Accept: "application/json" } });
  if (!res.ok) throw new Error("Failed to fetch Google signing keys.");
  const data = await res.json();
  const keys = Array.isArray(data?.keys) ? data.keys : [];
  googleJwksCache = { keys, expiresAtMs: Date.now() + 60 * 60 * 1000 };
  return keys;
}

export async function verifyGoogleIdToken(idToken, env, options = {}) {
  if (!idToken || typeof idToken !== "string") {
    throw new Error("Missing Google ID token.");
  }
  const parts = idToken.split(".");
  if (parts.length !== 3) {
    throw new Error("Malformed Google ID token.");
  }
  let header;
  let claims;
  try {
    header = JSON.parse(new TextDecoder().decode(base64UrlDecode(parts[0])));
    claims = JSON.parse(new TextDecoder().decode(base64UrlDecode(parts[1])));
  } catch (_e) {
    throw new Error("Invalid Google ID token encoding.");
  }
  if (header?.alg !== "RS256" || !header?.kid) {
    throw new Error("Unsupported Google ID token algorithm.");
  }

  let keys = await fetchGoogleJwks(env, false);
  let jwk = keys.find((k) => k.kid === header.kid && k.kty === "RSA");
  if (!jwk) {
    // Key rotation: force one JWKS refresh on unknown kid before rejecting.
    keys = await fetchGoogleJwks(env, true);
    jwk = keys.find((k) => k.kid === header.kid && k.kty === "RSA");
  }
  if (!jwk) {
    throw new Error("Google signing key not found for ID token.");
  }
  const cryptoKey = await crypto.subtle.importKey(
    "jwk",
    jwk,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["verify"]
  );
  const sigBytes = base64UrlDecode(parts[2]);
  const signingInput = new TextEncoder().encode(`${parts[0]}.${parts[1]}`);
  const validSig = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", cryptoKey, sigBytes, signingInput);
  if (!validSig) {
    throw new Error("Invalid Google ID token signature.");
  }

  const nowSec = Math.floor(Date.now() / 1000);
  if (claims.iss !== "https://accounts.google.com" && claims.iss !== "accounts.google.com") {
    throw new Error("Invalid Google ID token issuer.");
  }
  if (claims.aud !== String(env.GOOGLE_CLIENT_ID || "")) {
    throw new Error("Invalid Google ID token audience.");
  }
  if (!claims.exp || Number(claims.exp) <= nowSec) {
    throw new Error("Google ID token has expired.");
  }
  if (claims.nbf !== undefined && Number(claims.nbf) > nowSec + 60) {
    throw new Error("Google ID token is not yet valid.");
  }
  if (claims.iat !== undefined && Number(claims.iat) > nowSec + 60) {
    throw new Error("Google ID token issued-at time is in the future.");
  }
  if (options.expectedNonce && claims.nonce !== options.expectedNonce) {
    throw new Error("Invalid Google ID token nonce.");
  }
  if (!claims.sub || !claims.email) {
    throw new Error("Google ID token missing required subject or email claim.");
  }
  if (claims.email_verified !== true && claims.email_verified !== "true") {
    throw new Error("Google account email is not verified.");
  }
  return {
    sub: String(claims.sub),
    email: normalizeEmail(claims.email),
    name: String(claims.name || "").slice(0, 100),
    picture: /^https:\/\//i.test(String(claims.picture || "")) ? String(claims.picture) : "",
    emailVerified: true,
  };
}

function redirectToApp(env, params = {}, cookie = null) {
  const target = new URL("/", getAppOrigin(env));
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== "") target.searchParams.set(k, String(v));
  }
  const headers = new Headers({ Location: target.toString(), "cache-control": "no-store" });
  if (cookie) headers.append("Set-Cookie", cookie);
  return new Response(null, { status: 302, headers });
}

export async function handleAuthRequest(request, env, url) {
  const path = url.pathname;
  const method = request.method;

  // --- Public OAuth initiation ---
  if (path === "/api/auth/google" && method === "GET") {
    if (!env?.DB) {
      return jsonResponse({ error: "D1 database binding (DB) is missing." }, 503, request, env);
    }
    if (!isGoogleOAuthConfigured(env)) {
      return jsonResponse({ error: "Google OAuth is not configured on this server yet." }, 503, request, env);
    }
    const secret = getStateSecret(env);
    if (!secret) {
      return jsonResponse({ error: "AUTH_STATE_SECRET must be configured in Cloudflare secrets." }, 503, request, env);
    }
    await ensureAuthSchema(env.DB);
    await cleanupExpiredAuthRecords(env.DB).catch(() => {});
    const nonce = makeId("gstate");
    const ts = Date.now();
    const expiresAt = new Date(ts + OAUTH_STATE_TTL_MS).toISOString();
    await env.DB.prepare(
      "INSERT INTO auth_oauth_states (nonce, redirect_to, expires_at) VALUES (?, ?, ?)"
    )
      .bind(nonce, getAppOrigin(env), expiresAt)
      .run();
    const state = await signStateToken(secret, { ts, nonce });
    const redirectUri = `${getAppOrigin(env)}/api/auth/google/callback`;
    const authUrl = new URL(GOOGLE_AUTH_URL);
    authUrl.searchParams.set("client_id", String(env.GOOGLE_CLIENT_ID));
    authUrl.searchParams.set("redirect_uri", redirectUri);
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("scope", "openid email profile");
    authUrl.searchParams.set("state", state);
    authUrl.searchParams.set("nonce", nonce);
    authUrl.searchParams.set("prompt", "select_account");
    if ((request.headers.get("accept") || "").includes("application/json")) {
      return jsonResponse({ authUrl: authUrl.toString(), state, nonce, expiresAt }, 200, request, env);
    }
    return Response.redirect(authUrl.toString(), 302);
  }

  // --- Public OAuth callback ---
  if (path === "/api/auth/google/callback" && method === "GET") {
    const wantsJson = (request.headers.get("accept") || "").includes("application/json") &&
      !(request.headers.get("accept") || "").includes("text/html");
    const fail = (msg, status = 400) =>
      wantsJson
        ? jsonResponse({ error: msg }, status, request, env)
        : redirectToApp(env, { auth: "error", message: msg });

    const oauthErr = url.searchParams.get("error");
    if (oauthErr) return fail("Google sign-in was cancelled or denied.", 400);
    if (!env?.DB || !isGoogleOAuthConfigured(env)) {
      return fail("Google OAuth is not configured.", 503);
    }
    const secret = getStateSecret(env);
    if (!secret) {
      return fail("AUTH_STATE_SECRET must be configured in Cloudflare secrets.", 503);
    }
    const stateParam = url.searchParams.get("state") || "";
    const verifiedState = await verifyStateToken(secret, stateParam);
    if (!verifiedState) return fail("Invalid or expired Google sign-in state.", 400);

    await ensureAuthSchema(env.DB);
    const stateRow = await env.DB.prepare(
      "SELECT nonce, expires_at, used_at FROM auth_oauth_states WHERE nonce = ? LIMIT 1"
    )
      .bind(String(verifiedState.nonce))
      .first();
    if (!stateRow || stateRow.used_at || Date.parse(stateRow.expires_at) <= Date.now()) {
      return fail("Google sign-in state is invalid, expired, or already used.", 400);
    }
    const used = await env.DB.prepare(
      "UPDATE auth_oauth_states SET used_at = CURRENT_TIMESTAMP WHERE nonce = ? AND used_at IS NULL"
    )
      .bind(String(verifiedState.nonce))
      .run();
    if (!used?.meta?.changes) {
      return fail("Google sign-in state has already been used.", 400);
    }

    const code = url.searchParams.get("code") || "";
    if (!code) return fail("Missing Google authorization code.", 400);

    let profile;
    try {
      const fetchFn = env.__googleFetch || fetch;
      const redirectUri = `${getAppOrigin(env)}/api/auth/google/callback`;
      const tokenResp = await fetchFn(GOOGLE_TOKEN_URL, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
        body: new URLSearchParams({
          code,
          client_id: String(env.GOOGLE_CLIENT_ID),
          client_secret: String(env.GOOGLE_CLIENT_SECRET),
          redirect_uri: redirectUri,
          grant_type: "authorization_code",
        }).toString(),
      });
      const tokenData = await tokenResp.json().catch(() => ({}));
      if (!tokenResp.ok || !tokenData.id_token) {
        return fail("Could not exchange Google authorization code.", 400);
      }
      profile = await verifyGoogleIdToken(tokenData.id_token, env, {
        expectedNonce: String(stateRow.nonce),
      });
    } catch (err) {
      return fail(err.message || "Google identity verification failed.", 401);
    }

    // Find existing linked Google account, or link to existing email user, or create a new user.
    const existingLink = await env.DB.prepare(
      "SELECT user_id FROM oauth_accounts WHERE provider = 'google' AND provider_account_id = ? LIMIT 1"
    )
      .bind(profile.sub)
      .first();

    let userRow = null;
    if (existingLink) {
      userRow = await env.DB.prepare("SELECT * FROM users WHERE id = ? LIMIT 1")
        .bind(existingLink.user_id)
        .first();
    } else {
      userRow = await env.DB.prepare("SELECT * FROM users WHERE email = ? LIMIT 1")
        .bind(profile.email)
        .first();
      if (!userRow) {
        const newId = makeId("usr");
        const displayName = profile.name || profile.email.split("@")[0];
        await env.DB.prepare(
          `INSERT INTO users (id, email, display_name, avatar_url, email_verified, status)
           VALUES (?, ?, ?, ?, 1, 'active')`
        )
          .bind(newId, profile.email, displayName, profile.picture)
          .run();
        userRow = await env.DB.prepare("SELECT * FROM users WHERE id = ? LIMIT 1").bind(newId).first();
      } else if (!userRow.email_verified) {
        // Prevent pre-account takeover: clear untrusted pre-set password and revoke old sessions.
        await env.DB.prepare(
          `UPDATE users
           SET email_verified = 1,
               password_hash = NULL,
               avatar_url = COALESCE(NULLIF(avatar_url, ''), ?),
               updated_at = CURRENT_TIMESTAMP
           WHERE id = ?`
        )
          .bind(profile.picture, userRow.id)
          .run();
        await env.DB.prepare(
          "UPDATE user_sessions SET revoked_at = CURRENT_TIMESTAMP WHERE user_id = ? AND revoked_at IS NULL"
        )
          .bind(userRow.id)
          .run();
        userRow = await env.DB.prepare("SELECT * FROM users WHERE id = ? LIMIT 1").bind(userRow.id).first();
      } else if (profile.picture && !userRow.avatar_url) {
        await env.DB.prepare(
          "UPDATE users SET avatar_url = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?"
        )
          .bind(profile.picture, userRow.id)
          .run();
        userRow = await env.DB.prepare("SELECT * FROM users WHERE id = ? LIMIT 1").bind(userRow.id).first();
      }
      await env.DB.prepare(
        `INSERT INTO oauth_accounts (user_id, provider, provider_account_id, email)
         VALUES (?, 'google', ?, ?)
         ON CONFLICT(provider, provider_account_id) DO NOTHING`
      )
        .bind(userRow.id, profile.sub, profile.email)
        .run();
    }

    if (!userRow || userRow.status !== "active") {
      return fail("This account is disabled.", 403);
    }

    const session = await createSession(env.DB, userRow.id, "google", request);
    const cookie = buildSessionCookie(session.token, SESSION_TTL_MS / 1000, request);
    if (wantsJson) {
      return jsonResponse(
        { ok: true, user: serializeUser(userRow), ...(isNativeClient(request) ? { sessionToken: session.token } : {}) },
        200,
        request,
        env,
        { "Set-Cookie": cookie }
      );
    }
    return redirectToApp(env, { auth: "google", ok: "1" }, cookie);
  }

  // --- Email/password registration ---
  if (path === "/api/auth/register" && method === "POST") {
    if (!env?.DB) return jsonResponse({ error: "D1 database binding (DB) is missing." }, 503, request, env);
    const ip = getClientIp(request);
    const rl = await checkRateLimit(env.DB, `register:${ip}`, 5, 15 * 60 * 1000);
    if (!rl.allowed) {
      return jsonResponse(
        { error: "Too many registration attempts. Please try again later." },
        429,
        request,
        env,
        { "Retry-After": String(rl.retryAfterSec) }
      );
    }
    const body = await request.json().catch(() => ({}));
    const email = normalizeEmail(body.email);
    const password = String(body.password || "");
    const displayName = String(body.displayName || body.name || "").trim().slice(0, 80);
    if (!validateEmail(email)) {
      return jsonResponse({ error: "Enter a valid email address." }, 400, request, env);
    }
    const pwdError = validatePasswordStrength(password);
    if (pwdError) {
      return jsonResponse({ error: pwdError }, 400, request, env);
    }

    await ensureAuthSchema(env.DB);
    const existing = await env.DB.prepare("SELECT id FROM users WHERE email = ? LIMIT 1").bind(email).first();
    if (existing) {
      return jsonResponse({ error: "An account with that email already exists." }, 409, request, env);
    }

    const userId = makeId("usr");
    const passwordHash = await hashPassword(password);
    await env.DB.prepare(
      `INSERT INTO users (id, email, display_name, password_hash, role, email_verified, status)
       VALUES (?, ?, ?, ?, 'user', 0, 'active')`
    )
      .bind(userId, email, displayName || email.split("@")[0], passwordHash)
      .run();

    const verif = await createEmailVerificationToken(env.DB, userId, email);
    const verifyUrl = `${getAppOrigin(env)}/?verify_email=${encodeURIComponent(verif.token)}`;
    const emailResult = await sendAuthEmail(env, {
      to: email,
      subject: "Verify your FroggyAI email",
      text: `Welcome to FroggyAI!\n\nVerify your email by opening:\n${verifyUrl}\n\nThis link expires in 24 hours.`,
    });

    const userRow = await env.DB.prepare("SELECT * FROM users WHERE id = ? LIMIT 1").bind(userId).first();
    const session = await createSession(env.DB, userId, "password", request);
    const cookie = buildSessionCookie(session.token, SESSION_TTL_MS / 1000, request);
    return jsonResponse(
      {
        ok: true,
        user: serializeUser(userRow),
        emailVerificationSent: Boolean(emailResult.sent),
        emailConfigured: isEmailConfigured(env),
        ...(isNativeClient(request, body) ? { sessionToken: session.token } : {}),
      },
      201,
      request,
      env,
      { "Set-Cookie": cookie }
    );
  }

  // --- Guest account creation ---
  if (path === "/api/auth/guest" && method === "POST") {
    if (!env?.DB) return jsonResponse({ error: "D1 database binding (DB) is missing." }, 503, request, env);
    const ip = getClientIp(request);
    const rl = await checkRateLimit(env.DB, `guest:${ip}`, 8, 15 * 60 * 1000);
    if (!rl.allowed) return jsonResponse({ error: "Too many guest sessions requested. Please wait and try again." }, 429, request, env, { "Retry-After": String(rl.retryAfterSec) });
    await ensureAuthSchema(env.DB);
    const userId = makeId("guest");
    const guestEmail = `${userId}+${randomToken(6)}@guest.froggyai.invalid`;
    await env.DB.prepare(`INSERT INTO users (id, email, display_name, role, email_verified, status) VALUES (?, ?, 'Guest', 'user', 0, 'active')`).bind(userId, guestEmail).run();
    const session = await createSession(env.DB, userId, "password", request);
    const cookie = buildSessionCookie(session.token, SESSION_TTL_MS / 1000, request);
    const userRow = await env.DB.prepare("SELECT * FROM users WHERE id = ? LIMIT 1").bind(userId).first();
    return jsonResponse({ ok: true, mode: "guest", user: serializeUser(userRow) }, 201, request, env, { "Set-Cookie": cookie });
  }

  // --- Email/password login ---
  if (path === "/api/auth/login" && method === "POST") {
    if (!env?.DB) return jsonResponse({ error: "D1 database binding (DB) is missing." }, 503, request, env);
    const body = await request.json().catch(() => ({}));
    const email = normalizeEmail(body.email);
    const password = String(body.password || "");
    const ip = getClientIp(request);
    const rl = await checkRateLimit(env.DB, `login:${ip}:${email}`, 10, 15 * 60 * 1000);
    if (!rl.allowed) {
      return jsonResponse(
        { error: "Too many sign-in attempts. Please wait and try again." },
        429,
        request,
        env,
        { "Retry-After": String(rl.retryAfterSec) }
      );
    }
    if (!validateEmail(email) || !password) {
      return jsonResponse({ error: "Enter both your email and password." }, 400, request, env);
    }

    await ensureAuthSchema(env.DB);
    const userRow = await env.DB.prepare("SELECT * FROM users WHERE email = ? LIMIT 1").bind(email).first();
    // Run PBKDF2 even for unknown or passwordless emails to equalize response timing.
    const hashToCheck =
      userRow?.password_hash ||
      `pbkdf2_sha256$${PBKDF2_ITERATIONS}$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA`;
    const valid = await verifyPassword(password, hashToCheck);
    if (!userRow || !userRow.password_hash || !valid) {
      return jsonResponse({ error: "Invalid email or password." }, 401, request, env);
    }
    if (userRow.status !== "active") {
      return jsonResponse({ error: "This account is disabled." }, 403, request, env);
    }

    const session = await createSession(env.DB, userRow.id, "password", request);
    const cookie = buildSessionCookie(session.token, SESSION_TTL_MS / 1000, request);
    return jsonResponse(
      {
        ok: true,
        user: serializeUser(userRow),
        ...(isNativeClient(request, body) ? { sessionToken: session.token } : {}),
      },
      200,
      request,
      env,
      { "Set-Cookie": cookie }
    );
  }

  // --- Legacy APP_PASSWORD unlock check (safe migration path) ---
  if (path === "/api/auth/legacy-unlock" && method === "POST") {
    if (env?.DB) {
      const ip = getClientIp(request);
      const rl = await checkRateLimit(env.DB, `legacy:${ip}`, 10, 15 * 60 * 1000);
      if (!rl.allowed) {
        return jsonResponse(
          { error: "Too many access password attempts. Please wait and try again." },
          429,
          request,
          env,
          { "Retry-After": String(rl.retryAfterSec) }
        );
      }
    }
    const body = await request.json().catch(() => ({}));
    const supplied = String(body.password || request.headers.get("x-app-password") || "");
    if (!env?.APP_PASSWORD) {
      return jsonResponse({ error: "Legacy workspace password is not configured." }, 503, request, env);
    }
    if (!(await verifyLegacyPassword(supplied, env))) {
      return jsonResponse({ error: "Incorrect access password." }, 401, request, env);
    }
    return jsonResponse(
      {
        ok: true,
        mode: "legacy",
        user: { id: "legacy_owner", email: null, displayName: "Workspace Owner", role: "owner", emailVerified: true },
      },
      200,
      request,
      env
    );
  }

  // --- Logout current session ---
  if (path === "/api/auth/logout" && method === "POST") {
    if (isCookieAuthenticatedRequest(request)) {
      const csrf = verifyCsrfOrigin(request, env);
      if (!csrf.ok) return csrf.response;
    }
    const token = extractSessionToken(request);
    if (token && env?.DB) {
      await ensureAuthSchema(env.DB);
      const tokenHash = await sha256Hex(token);
      await env.DB.prepare(
        "UPDATE user_sessions SET revoked_at = CURRENT_TIMESTAMP WHERE token_hash = ? AND revoked_at IS NULL"
      )
        .bind(tokenHash)
        .run();
    }
    return jsonResponse(
      { ok: true },
      200,
      request,
      env,
      { "Set-Cookie": clearSessionCookie(request) }
    );
  }

  // --- Email verification (single-use) ---
  if (path === "/api/auth/verify-email" && method === "POST") {
    if (!env?.DB) return jsonResponse({ error: "D1 database binding (DB) is missing." }, 503, request, env);
    const body = await request.json().catch(() => ({}));
    const token = String(body.token || "").trim();
    if (!token) return jsonResponse({ error: "Verification token is required." }, 400, request, env);

    await ensureAuthSchema(env.DB);
    const tokenHash = await sha256Hex(token);
    const row = await env.DB.prepare(
      "SELECT token_hash, user_id, email, expires_at, used_at FROM email_verification_tokens WHERE token_hash = ? LIMIT 1"
    )
      .bind(tokenHash)
      .first();
    if (!row) return jsonResponse({ error: "Invalid verification token." }, 400, request, env);
    if (row.used_at) return jsonResponse({ error: "This verification link has already been used." }, 400, request, env);
    if (Date.parse(row.expires_at) <= Date.now()) {
      return jsonResponse({ error: "This verification link has expired." }, 400, request, env);
    }

    const claim = await env.DB.prepare(
      "UPDATE email_verification_tokens SET used_at = CURRENT_TIMESTAMP WHERE token_hash = ? AND used_at IS NULL"
    )
      .bind(tokenHash)
      .run();
    if (!claim?.meta?.changes) {
      return jsonResponse({ error: "This verification link has already been used." }, 400, request, env);
    }
    await env.DB.prepare(
      "UPDATE users SET email_verified = 1, updated_at = CURRENT_TIMESTAMP WHERE id = ?"
    )
      .bind(row.user_id)
      .run();
    return jsonResponse({ ok: true, emailVerified: true }, 200, request, env);
  }

  // --- Forgot password (rate-limited, non-enumerating) ---
  if (path === "/api/auth/forgot-password" && method === "POST") {
    if (!env?.DB) return jsonResponse({ error: "D1 database binding (DB) is missing." }, 503, request, env);
    const body = await request.json().catch(() => ({}));
    const email = normalizeEmail(body.email);
    const ip = getClientIp(request);
    const rl = await checkRateLimit(env.DB, `forgot:${ip}:${email}`, 5, 15 * 60 * 1000);
    if (!rl.allowed) {
      return jsonResponse(
        { error: "Too many reset requests. Please try again later." },
        429,
        request,
        env,
        { "Retry-After": String(rl.retryAfterSec) }
      );
    }
    if (!validateEmail(email)) {
      return jsonResponse({ error: "Enter a valid email address." }, 400, request, env);
    }
    await ensureAuthSchema(env.DB);
    const userRow = await env.DB.prepare("SELECT id, email FROM users WHERE email = ? AND status = 'active' LIMIT 1")
      .bind(email)
      .first();
    if (userRow) {
      const reset = await createPasswordResetToken(env.DB, userRow.id);
      const resetUrl = `${getAppOrigin(env)}/?reset_password=${encodeURIComponent(reset.token)}`;
      await sendAuthEmail(env, {
        to: userRow.email,
        subject: "Reset your FroggyAI password",
        text: `Reset your FroggyAI password by opening:\n${resetUrl}\n\nThis link expires in 1 hour. If you did not request this, you can ignore this email.`,
      });
    }
    // Always return the same generic message to prevent email enumeration.
    return jsonResponse(
      {
        ok: true,
        message: "If an account exists for that email, a password reset link has been sent.",
        emailConfigured: isEmailConfigured(env),
      },
      200,
      request,
      env
    );
  }

  // --- Reset password (single-use, revokes all sessions) ---
  if (path === "/api/auth/reset-password" && method === "POST") {
    if (!env?.DB) return jsonResponse({ error: "D1 database binding (DB) is missing." }, 503, request, env);
    const body = await request.json().catch(() => ({}));
    const token = String(body.token || "").trim();
    const newPassword = String(body.password || body.newPassword || "");
    if (!token) return jsonResponse({ error: "Reset token is required." }, 400, request, env);
    const pwdError = validatePasswordStrength(newPassword);
    if (pwdError) return jsonResponse({ error: pwdError }, 400, request, env);

    await ensureAuthSchema(env.DB);
    const tokenHash = await sha256Hex(token);
    const row = await env.DB.prepare(
      "SELECT token_hash, user_id, expires_at, used_at FROM password_reset_tokens WHERE token_hash = ? LIMIT 1"
    )
      .bind(tokenHash)
      .first();
    if (!row) return jsonResponse({ error: "Invalid password reset token." }, 400, request, env);
    if (row.used_at) return jsonResponse({ error: "This password reset link has already been used." }, 400, request, env);
    if (Date.parse(row.expires_at) <= Date.now()) {
      return jsonResponse({ error: "This password reset link has expired." }, 400, request, env);
    }

    const claim = await env.DB.prepare(
      "UPDATE password_reset_tokens SET used_at = CURRENT_TIMESTAMP WHERE token_hash = ? AND used_at IS NULL"
    )
      .bind(tokenHash)
      .run();
    if (!claim?.meta?.changes) {
      return jsonResponse({ error: "This password reset link has already been used." }, 400, request, env);
    }
    const newHash = await hashPassword(newPassword);
    await env.DB.prepare(
      "UPDATE users SET password_hash = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?"
    )
      .bind(newHash, row.user_id)
      .run();
    // Revoke every active session for this user after a password reset.
    await env.DB.prepare(
      "UPDATE user_sessions SET revoked_at = CURRENT_TIMESTAMP WHERE user_id = ? AND revoked_at IS NULL"
    )
      .bind(row.user_id)
      .run();
    return jsonResponse(
      { ok: true, message: "Password updated. Please sign in with your new password." },
      200,
      request,
      env,
      { "Set-Cookie": clearSessionCookie(request) }
    );
  }

  // --- Authenticated user endpoints below ---
  const auth = await authenticateRequest(request, env);
  if (!auth.ok) return auth.response;

  if (path === "/api/auth/account-id" && method === "GET") {
    if (auth.mode !== "user") {
      return jsonResponse({ error: "Sign in with an individual FroggyAI account to view its Account ID." }, 403, request, env);
    }
    await ensureAuthSchema(env.DB);
    let account = await env.DB.prepare("SELECT account_id FROM user_account_ids WHERE user_id = ? LIMIT 1").bind(auth.user.id).first();
    if (!account) {
      const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
      for (let attempt = 0; attempt < 8 && !account; attempt++) {
        const bytes = new Uint8Array(18);
        crypto.getRandomValues(bytes);
        const accountId = Array.from(bytes, (byte) => alphabet[byte % alphabet.length]).join("");
        try {
          await env.DB.prepare("INSERT INTO user_account_ids (user_id, account_id) VALUES (?, ?)").bind(auth.user.id, accountId).run();
          account = { account_id: accountId };
        } catch (_error) {
          account = await env.DB.prepare("SELECT account_id FROM user_account_ids WHERE user_id = ? LIMIT 1").bind(auth.user.id).first();
        }
      }
      if (!account) return jsonResponse({ error: "Could not create an Account ID. Please try again." }, 503, request, env);
    }
    return jsonResponse({ ok: true, accountId: account.account_id, url: new URL(request.url).origin + "/?account-id=" + encodeURIComponent(account.account_id) }, 200, request, env);
  }
  if (path === "/api/auth/me" && method === "GET") {
    return jsonResponse(
      { ok: true, mode: auth.mode, sessionId: auth.sessionId, user: auth.user },
      200,
      request,
      env
    );
  }

  if (auth.mode !== "user") {
    return jsonResponse({ error: "Sign in with a user account to manage profile and sessions." }, 403, request, env);
  }

  if (path === "/api/auth/profile" && method === "PATCH") {
    const body = await request.json().catch(() => ({}));
    const displayName = String(body.displayName || "").trim().slice(0, 80);
    if (!displayName) {
      return jsonResponse({ error: "Display name cannot be empty." }, 400, request, env);
    }
    await env.DB.prepare(
      "UPDATE users SET display_name = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?"
    )
      .bind(displayName, auth.user.id)
      .run();
    const updated = await env.DB.prepare("SELECT * FROM users WHERE id = ? LIMIT 1").bind(auth.user.id).first();
    return jsonResponse({ ok: true, user: serializeUser(updated) }, 200, request, env);
  }

  if (path === "/api/auth/resend-verification" && method === "POST") {
    if (auth.user.emailVerified) {
      return jsonResponse({ ok: true, alreadyVerified: true }, 200, request, env);
    }
    const rl = await checkRateLimit(env.DB, `resend:${auth.user.id}`, 5, 15 * 60 * 1000);
    if (!rl.allowed) {
      return jsonResponse(
        { error: "Too many verification emails requested. Please try again later." },
        429,
        request,
        env,
        { "Retry-After": String(rl.retryAfterSec) }
      );
    }
    const verif = await createEmailVerificationToken(env.DB, auth.user.id, auth.user.email);
    const verifyUrl = `${getAppOrigin(env)}/?verify_email=${encodeURIComponent(verif.token)}`;
    const sent = await sendAuthEmail(env, {
      to: auth.user.email,
      subject: "Verify your FroggyAI email",
      text: `Verify your FroggyAI email:\n${verifyUrl}\n\nThis link expires in 24 hours.`,
    });
    return jsonResponse(
      { ok: true, emailVerificationSent: Boolean(sent.sent), emailConfigured: isEmailConfigured(env) },
      200,
      request,
      env
    );
  }

  if (path === "/api/auth/change-password" && method === "POST") {
    const rl = await checkRateLimit(env.DB, `changepwd:${auth.user.id}`, 5, 15 * 60 * 1000);
    if (!rl.allowed) {
      return jsonResponse(
        { error: "Too many password change attempts. Please wait and try again." },
        429,
        request,
        env,
        { "Retry-After": String(rl.retryAfterSec) }
      );
    }
    const body = await request.json().catch(() => ({}));
    const currentPassword = String(body.currentPassword || "");
    const newPassword = String(body.newPassword || "");
    const pwdError = validatePasswordStrength(newPassword);
    if (pwdError) return jsonResponse({ error: pwdError }, 400, request, env);

    const row = await env.DB.prepare("SELECT password_hash FROM users WHERE id = ? LIMIT 1")
      .bind(auth.user.id)
      .first();
    if (!row?.password_hash) {
      return jsonResponse(
        { error: "This account uses Google Sign-In and has no password yet. Use Forgot password to set an initial password via email verification." },
        400,
        request,
        env
      );
    }
    const ok = await verifyPassword(currentPassword, row.password_hash);
    if (!ok) return jsonResponse({ error: "Current password is incorrect." }, 401, request, env);
    const newHash = await hashPassword(newPassword);
    await env.DB.prepare("UPDATE users SET password_hash = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?")
      .bind(newHash, auth.user.id)
      .run();
    // Revoke all other sessions.
    await env.DB.prepare(
      "UPDATE user_sessions SET revoked_at = CURRENT_TIMESTAMP WHERE user_id = ? AND id != ? AND revoked_at IS NULL"
    )
      .bind(auth.user.id, auth.sessionId)
      .run();
    return jsonResponse({ ok: true, message: "Password changed successfully." }, 200, request, env);
  }

  if (path === "/api/auth/sessions" && method === "GET") {
    const { results = [] } = await env.DB.prepare(
      `SELECT id, auth_method, user_agent, created_at, expires_at
       FROM user_sessions
       WHERE user_id = ? AND revoked_at IS NULL
       ORDER BY created_at DESC LIMIT 50`
    )
      .bind(auth.user.id)
      .all();
    return jsonResponse(
      {
        sessions: results
          .filter((r) => !r.expires_at || Date.parse(r.expires_at) > Date.now())
          .map((r) => ({
            id: r.id,
            authMethod: r.auth_method,
            userAgent: r.user_agent,
            createdAt: r.created_at,
            expiresAt: r.expires_at,
            current: r.id === auth.sessionId,
          })),
      },
      200,
      request,
      env
    );
  }

  if (path === "/api/auth/logout-all" && method === "POST") {
    await env.DB.prepare(
      "UPDATE user_sessions SET revoked_at = CURRENT_TIMESTAMP WHERE user_id = ? AND revoked_at IS NULL"
    )
      .bind(auth.user.id)
      .run();
    return jsonResponse({ ok: true }, 200, request, env, { "Set-Cookie": clearSessionCookie(request) });
  }

  const sessionDel = path.match(/^\/api\/auth\/sessions\/([a-z0-9_]+)$/i);
  if (sessionDel && method === "DELETE") {
    const res = await env.DB.prepare(
      "UPDATE user_sessions SET revoked_at = CURRENT_TIMESTAMP WHERE id = ? AND user_id = ? AND revoked_at IS NULL"
    )
      .bind(sessionDel[1], auth.user.id)
      .run();
    if (!res?.meta?.changes) {
      return jsonResponse({ error: "Session not found." }, 404, request, env);
    }
    const headers = sessionDel[1] === auth.sessionId ? { "Set-Cookie": clearSessionCookie(request) } : {};
    return jsonResponse({ ok: true, revoked: true }, 200, request, env, headers);
  }

  return jsonResponse({ error: "Auth API route not found." }, 404, request, env);
}
