// GitHub App authentication (RS256 JWT + short-lived installation tokens) and REST client.
// Uses native Web Crypto API — works identically in Cloudflare Workers and Node 22+.
// NEVER persists, returns, or logs private keys or access tokens.

const GITHUB_API_BASE = "https://api.github.com";
const GITHUB_API_VERSION = "2022-11-28";
const USER_AGENT = "FroggyAI-GitHub-Plugin/1.0";

// In-memory cache only (never written to D1, KV, or responses).
// Keyed by `${installationId}|${sortedRepoNames}`
const TOKEN_CACHE = new Map();

const SECRET_PATTERNS = [
  /gh[pousr]_[A-Za-z0-9_]{20,}/g,
  /github_pat_[A-Za-z0-9_]{20,}/g,
  /sk-[A-Za-z0-9_\-]{16,}/g,
  /AIza[0-9A-Za-z_\-]{20,}/g,
  /xox[baprs]-[0-9A-Za-z\-]{10,}/g,
  /cfat_[0-9A-Za-z_\-]{16,}/g,
  /eyJ[A-Za-z0-9_\-]{10,}\.[A-Za-z0-9_\-]{10,}\.[A-Za-z0-9_\-]{8,}/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /Bearer\s+[A-Za-z0-9._\-]{12,}/gi,
];

const SENSITIVE_KEY_RE = /(?:token|secret|private[_-]?key|api[_-]?key|apikey|password|passcode|authorization|cookie|credential|client[_-]?secret|access[_-]?key)/i;

export function redactSecrets(value) {
  if (typeof value === "string") {
    let out = value;
    for (const re of SECRET_PATTERNS) {
      out = out.replace(re, "[REDACTED]");
    }
    return out;
  }
  if (Array.isArray(value)) return value.map(redactSecrets);
  if (value && typeof value === "object") {
    const clean = {};
    for (const [k, v] of Object.entries(value)) {
      if (SENSITIVE_KEY_RE.test(k)) {
        clean[k] = "[REDACTED]";
      } else {
        clean[k] = redactSecrets(v);
      }
    }
    return clean;
  }
  return value;
}

function base64UrlEncode(input) {
  const bytes = typeof input === "string" ? new TextEncoder().encode(input) : new Uint8Array(input);
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function pemToArrayBuffer(pem) {
  const normalized = String(pem || "").replace(/\\n/g, "\n").trim();
  if (!normalized.includes("BEGIN PRIVATE KEY")) {
    throw new Error(
      "GITHUB_APP_PRIVATE_KEY must be in PKCS#8 PEM format (-----BEGIN PRIVATE KEY-----). Convert PKCS#1 RSA keys with: openssl pkcs8 -topk8 -inform PEM -outform PEM -nocrypt -in key.pem"
    );
  }
  const b64 = normalized
    .replace(/-----BEGIN PRIVATE KEY-----/g, "")
    .replace(/-----END PRIVATE KEY-----/g, "")
    .replace(/\s+/g, "");
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes.buffer;
}

export async function createAppJwt(appId, privateKeyPem, nowSeconds = Math.floor(Date.now() / 1000)) {
  if (!appId || !privateKeyPem) {
    throw new Error("GitHub App credentials (GITHUB_APP_ID and GITHUB_APP_PRIVATE_KEY) are not configured.");
  }
  const header = base64UrlEncode(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const payload = base64UrlEncode(
    JSON.stringify({
      iat: nowSeconds - 60,
      exp: nowSeconds + 9 * 60, // GitHub max is 10 minutes
      iss: String(appId),
    })
  );
  const signingInput = `${header}.${payload}`;
  const key = await crypto.subtle.importKey(
    "pkcs8",
    pemToArrayBuffer(privateKeyPem),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    key,
    new TextEncoder().encode(signingInput)
  );
  return `${signingInput}.${base64UrlEncode(sig)}`;
}

export async function signInstallState(secret, payload) {
  const encoded = base64UrlEncode(JSON.stringify(payload));
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(String(secret || "")),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(encoded));
  return `${encoded}.${base64UrlEncode(sig)}`;
}

export async function verifyInstallState(secret, stateToken, maxAgeMs = 15 * 60 * 1000) {
  if (!secret || typeof stateToken !== "string" || !stateToken.includes(".")) {
    return null;
  }
  const [encoded, sig] = stateToken.split(".");
  if (!encoded || !sig) return null;
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(String(secret)),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const expectedBuf = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(encoded));
  const expected = base64UrlEncode(expectedBuf);
  if (expected.length !== sig.length) return null;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ sig.charCodeAt(i);
  if (diff !== 0) return null;
  try {
    const padded = encoded.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (encoded.length % 4)) % 4);
    const data = JSON.parse(atob(padded));
    if (!data.ts || Date.now() - Number(data.ts) > maxAgeMs) return null;
    return data;
  } catch (_e) {
    return null;
  }
}

export function clearInstallationTokenCache(installationId) {
  if (!installationId) {
    TOKEN_CACHE.clear();
    return;
  }
  const prefix = `${String(installationId)}|`;
  for (const key of TOKEN_CACHE.keys()) {
    if (key.startsWith(prefix)) TOKEN_CACHE.delete(key);
  }
}

export function isGithubAppConfigured(env) {
  return Boolean(env.GITHUB_APP_ID && env.GITHUB_APP_PRIVATE_KEY);
}

export async function githubAppRequest(env, path, options = {}) {
  const jwt = await createAppJwt(env.GITHUB_APP_ID, env.GITHUB_APP_PRIVATE_KEY);
  const fetchFn = env.__githubFetch || fetch;
  const url = `${GITHUB_API_BASE}${path}`;
  const res = await fetchFn(url, {
    method: options.method || "GET",
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${jwt}`,
      "X-GitHub-Api-Version": GITHUB_API_VERSION,
      "User-Agent": USER_AGENT,
      ...(options.body ? { "Content-Type": "application/json" } : {}),
      ...(options.headers || {}),
    },
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch (_e) {
    data = text;
  }
  if (!res.ok) {
    const msg = (data && typeof data === "object" && data.message) || `GitHub API returned HTTP ${res.status}.`;
    const err = new Error(redactSecrets(msg));
    err.status = res.status;
    throw err;
  }
  return data;
}

export async function getInstallationToken(env, installationId, selectedRepos = null, options = {}) {
  const repoKey = Array.isArray(selectedRepos) && selectedRepos.length
    ? selectedRepos.map((r) => String(r).toLowerCase()).sort().join(",")
    : "*";
  const cacheKey = `${String(installationId)}|${repoKey}`;
  const cached = TOKEN_CACHE.get(cacheKey);
  const minValidAtMs = Number(options.minValidAtMs || 0);
  // Refresh 60 seconds before expiry, or if the cached token predates a connection/repo update.
  if (
    cached &&
    cached.expiresAtMs - Date.now() > 60 * 1000 &&
    (!minValidAtMs || (cached.createdAtMs || 0) >= minValidAtMs)
  ) {
    return cached.token;
  }

  const body = {};
  if (Array.isArray(selectedRepos) && selectedRepos.length) {
    // Scope token to repository names only (strip owner/ prefix as required by GitHub API)
    body.repositories = selectedRepos.map((r) => String(r).split("/").pop()).filter(Boolean);
  }

  const data = await githubAppRequest(env, `/app/installations/${encodeURIComponent(installationId)}/access_tokens`, {
    method: "POST",
    body: Object.keys(body).length ? body : undefined,
  });
  if (!data || typeof data.token !== "string" || !data.token) {
    throw new Error("GitHub did not return a valid installation access token.");
  }
  const expiresAtMs = data.expires_at ? Date.parse(data.expires_at) : Date.now() + 55 * 60 * 1000;
  TOKEN_CACHE.set(cacheKey, { token: data.token, expiresAtMs, createdAtMs: Date.now() });
  return data.token;
}

export async function revokeInstallationToken(env, installationId) {
  const prefix = `${String(installationId)}|`;
  const tokens = [];
  for (const [key, entry] of TOKEN_CACHE.entries()) {
    if (key.startsWith(prefix) && entry.token) tokens.push(entry.token);
  }
  clearInstallationTokenCache(installationId);
  const fetchFn = env.__githubFetch || fetch;
  let revoked = 0;
  for (const token of tokens) {
    try {
      const res = await fetchFn(`${GITHUB_API_BASE}/installation/token`, {
        method: "DELETE",
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: `Bearer ${token}`,
          "X-GitHub-Api-Version": GITHUB_API_VERSION,
          "User-Agent": USER_AGENT,
        },
      });
      if (res.ok || res.status === 204) revoked++;
    } catch (_e) {
      // Best-effort revocation; local cache is already cleared.
    }
  }
  return { clearedEntries: tokens.length, revokedCount: revoked };
}

export async function githubApiRequest(env, installationId, selectedRepos, path, options = {}) {
  const fetchFn = env.__githubFetch || fetch;
  const url = path.startsWith("https://") ? path : `${GITHUB_API_BASE}${path}`;
  if (!url.startsWith(`${GITHUB_API_BASE}/`)) {
    throw new Error("Blocked non-GitHub API URL.");
  }

  const execute = async (forceRefresh) => {
    if (forceRefresh) clearInstallationTokenCache(installationId);
    const token = await getInstallationToken(env, installationId, selectedRepos, {
      minValidAtMs: options.minValidAtMs,
    });
    return fetchFn(url, {
      method: options.method || "GET",
      headers: {
        Accept: options.accept || "application/vnd.github+json",
        Authorization: `Bearer ${token}`,
        "X-GitHub-Api-Version": GITHUB_API_VERSION,
        "User-Agent": USER_AGENT,
        ...(options.body ? { "Content-Type": "application/json" } : {}),
        ...(options.headers || {}),
      },
      body: options.body ? JSON.stringify(options.body) : undefined,
    });
  };

  let res = await execute(false);
  // Retry once on 401 in case cached installation token expired or rotated.
  if (res.status === 401) {
    res = await execute(true);
  }

  const rawText = await res.text();
  let data = null;
  if ((options.accept || "").includes("diff") || (options.accept || "").includes("raw")) {
    data = rawText;
  } else {
    try {
      data = rawText ? JSON.parse(rawText) : null;
    } catch (_e) {
      data = rawText;
    }
  }

  if (!res.ok) {
    const msg =
      (data && typeof data === "object" && data.message) ||
      (res.status === 401
        ? "GitHub installation token was rejected or revoked."
        : res.status === 403
          ? "GitHub denied access (check App permissions or rate limit)."
          : `GitHub API returned HTTP ${res.status}.`);
    const err = new Error(redactSecrets(msg));
    err.status = res.status;
    throw err;
  }
  return data;
}

export function isGithubOAuthConfigured(env) {
  return Boolean(env.GITHUB_CLIENT_ID && env.GITHUB_CLIENT_SECRET);
}

// Exchanges a GitHub OAuth authorization code strictly server-side.
// Never persist, log, or return the returned accessToken to browsers or agents.
export async function exchangeOAuthCode(env, code, redirectUri) {
  if (!isGithubOAuthConfigured(env)) {
    const err = new Error("GITHUB_CLIENT_ID and GITHUB_CLIENT_SECRET must be configured in Cloudflare secrets for OAuth code exchange.");
    err.status = 503;
    throw err;
  }
  const cleanCode = String(code || "").trim();
  if (!cleanCode) {
    const err = new Error("Missing GitHub authorization code.");
    err.status = 400;
    throw err;
  }
  const fetchFn = env.__githubFetch || fetch;
  const payload = {
    client_id: String(env.GITHUB_CLIENT_ID),
    client_secret: String(env.GITHUB_CLIENT_SECRET),
    code: cleanCode,
  };
  if (redirectUri) payload.redirect_uri = String(redirectUri);

  const res = await fetchFn("https://github.com/login/oauth/access_token", {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
      "User-Agent": USER_AGENT,
    },
    body: JSON.stringify(payload),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.error || !data.access_token) {
    const rawMsg = data.error_description || data.error || `GitHub OAuth token exchange failed (HTTP ${res.status}).`;
    const err = new Error(redactSecrets(rawMsg));
    err.status = res.ok ? 400 : 502;
    throw err;
  }
  return {
    accessToken: String(data.access_token),
    tokenType: String(data.token_type || "bearer"),
    scope: String(data.scope || ""),
  };
}

