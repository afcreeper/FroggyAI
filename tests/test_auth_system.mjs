import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import worker from "../worker.js";
import authClientPkg from "../auth-client.js";
const { FroggyAuthClient } = authClientPkg;
import {
  cleanupExpiredAuthRecords,
  clearGoogleJwksCache,
  hashPassword,
  sha256Hex,
  verifyPassword,
} from "../auth/service.js";

function createSqliteD1() {
  const sqlite = new DatabaseSync(":memory:");
  // Pre-create legacy memories table to verify it is never altered destructively.
  sqlite.exec(
    "CREATE TABLE memories (id INTEGER PRIMARY KEY AUTOINCREMENT, content TEXT NOT NULL, created_at TEXT DEFAULT CURRENT_TIMESTAMP)"
  );
  sqlite.exec("INSERT INTO memories (content) VALUES ('legacy-owner-note')");
  sqlite.exec(readFileSync(new URL("../migrations/0002_auth_system.sql", import.meta.url), "utf8"));

  const db = {
    prepare(sql) {
      const makeBound = (args = []) => ({
        bind: (...next) => makeBound(next),
        run: async () => {
          const info = sqlite.prepare(sql).run(...args);
          return { meta: { changes: Number(info.changes || 0) } };
        },
        first: async () => sqlite.prepare(sql).get(...args) || null,
        all: async () => ({ results: sqlite.prepare(sql).all(...args) }),
      });
      return makeBound();
    },
    async batch(stmts) {
      const out = [];
      for (const s of stmts) out.push(await s.run());
      return out;
    },
    _sqlite: sqlite,
  };
  return db;
}

function b64url(bytes) {
  return Buffer.from(bytes).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

async function generateRsaJwkPair(kid = "test-kid-1") {
  const kp = await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"]
  );
  const pubJwk = await crypto.subtle.exportKey("jwk", kp.publicKey);
  return { privateKey: kp.privateKey, publicJwk: { ...pubJwk, kid, alg: "RS256", use: "sig" } };
}

async function signJwt(privateKey, header, claims) {
  const h = b64url(Buffer.from(JSON.stringify(header)));
  const p = b64url(Buffer.from(JSON.stringify(claims)));
  const sig = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    privateKey,
    new TextEncoder().encode(`${h}.${p}`)
  );
  return `${h}.${p}.${b64url(new Uint8Array(sig))}`;
}

function makeEnv(db, extra = {}) {
  return {
    DB: db,
    APP_PASSWORD: "legacy-owner-password",
    FROGGY_APP_URL: "https://froggyai.pages.dev",
    GOOGLE_CLIENT_ID: "test-google-client-id.apps.googleusercontent.com",
    GOOGLE_CLIENT_SECRET: "test-google-client-secret",
    AUTH_STATE_SECRET: "test-auth-state-secret",
    RESEND_API_KEY: "re_test_key",
    AUTH_EMAIL_FROM: "FroggyAI <noreply@example.com>",
    ...extra,
  };
}

async function req(env, path, { method = "GET", body, headers = {}, cookie = "" } = {}) {
  const h = { Accept: "application/json", ...headers };
  if (body !== undefined) h["Content-Type"] = "application/json";
  if (cookie) h.Cookie = cookie;
  const r = new Request("https://froggyai.pages.dev" + path, {
    method,
    headers: h,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const res = await worker.fetch(r, env);
  const data = await res.json().catch(() => ({}));
  const setCookie = res.headers.get("set-cookie") || "";
  return { status: res.status, data, headers: res.headers, setCookie };
}

function cookiePair(setCookie) {
  return String(setCookie || "").split(";")[0] || "";
}

test("password hashing uses PBKDF2-SHA256 with unique random salts and verifies accurately", async () => {
  const h1 = await hashPassword("correct horse battery staple");
  const h2 = await hashPassword("correct horse battery staple");
  assert.ok(h1.startsWith("pbkdf2_sha256$100000$"));
  assert.notEqual(h1, h2);
  assert.equal(await verifyPassword("correct horse battery staple", h1), true);
  assert.equal(await verifyPassword("wrong password", h1), false);
  assert.equal(await verifyPassword("", h1), false);
  assert.equal(await verifyPassword("correct horse battery staple", "bad-format"), false);
});

test("registration, duplicate email handling, login success/failure, and HttpOnly cookie flags", async () => {
  const db = createSqliteD1();
  const sentEmails = [];
  const env = makeEnv(db, {
    __emailFetch: async (_url, init) => {
      sentEmails.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ id: "em_1" }), { status: 200 });
    },
  });

  // Weak password rejected
  const weak = await req(env, "/api/auth/register", {
    method: "POST",
    body: { email: "alice@example.com", password: "short" },
  });
  assert.equal(weak.status, 400);

  // Successful registration sets HttpOnly, Secure, SameSite=Lax cookie and never returns password hash
  const reg = await req(env, "/api/auth/register", {
    method: "POST",
    body: { email: "Alice@Example.com", password: "StrongPassword!1", displayName: "Alice" },
  });
  assert.equal(reg.status, 201, JSON.stringify(reg.data));
  assert.equal(reg.data.user.email, "alice@example.com");
  assert.equal(reg.data.user.emailVerified, false);
  assert.equal(reg.data.sessionToken, undefined, "Browser responses must not expose sessionToken in JSON");
  assert.match(reg.setCookie, /HttpOnly/i);
  assert.match(reg.setCookie, /Secure/i);
  assert.match(reg.setCookie, /SameSite=Lax/i);
  assert.ok(!JSON.stringify(reg.data).includes("pbkdf2_sha256"));
  assert.equal(sentEmails.length, 1);

  // Password is stored hashed, never plaintext
  const storedUser = db._sqlite.prepare("SELECT password_hash FROM users WHERE email = ?").get("alice@example.com");
  assert.ok(storedUser.password_hash.startsWith("pbkdf2_sha256$"));
  assert.ok(!storedUser.password_hash.includes("StrongPassword!1"));

  // Duplicate email rejected with 409 (case-insensitive)
  const dup = await req(env, "/api/auth/register", {
    method: "POST",
    body: { email: "alice@example.com", password: "AnotherStrongPassword!2" },
  });
  assert.equal(dup.status, 409);

  // Wrong password rejected with 401
  const badLogin = await req(env, "/api/auth/login", {
    method: "POST",
    body: { email: "alice@example.com", password: "WrongPassword!9" },
  });
  assert.equal(badLogin.status, 401);

  // Valid login succeeds and native client receives Bearer sessionToken
  const nativeLogin = await req(env, "/api/auth/login", {
    method: "POST",
    headers: { "X-Auth-Client": "native" },
    body: { email: "alice@example.com", password: "StrongPassword!1" },
  });
  assert.equal(nativeLogin.status, 200);
  assert.ok(nativeLogin.data.sessionToken);

  const me = await req(env, "/api/auth/me", {
    headers: { Authorization: `Bearer ${nativeLogin.data.sessionToken}` },
  });
  assert.equal(me.status, 200);
  assert.equal(me.data.user.email, "alice@example.com");

  db._sqlite.close();
});

test("email verification enforces single-use and expiration", async () => {
  const db = createSqliteD1();
  const emails = [];
  const env = makeEnv(db, {
    __emailFetch: async (_url, init) => {
      emails.push(JSON.parse(init.body));
      return new Response("{}", { status: 200 });
    },
  });

  await req(env, "/api/auth/register", {
    method: "POST",
    body: { email: "verify@example.com", password: "StrongPassword!1" },
  });
  const tokenMatch = emails[0].text.match(/verify_email=([A-Za-z0-9_-]+)/);
  assert.ok(tokenMatch, "Expected verification token in email body");
  const token = tokenMatch[1];

  // Raw token must NOT be stored in D1 (only SHA-256 hash)
  const rawStored = db._sqlite.prepare("SELECT token_hash FROM email_verification_tokens WHERE token_hash = ?").get(token);
  assert.equal(rawStored, undefined);

  // Valid verification succeeds
  const ok = await req(env, "/api/auth/verify-email", { method: "POST", body: { token } });
  assert.equal(ok.status, 200);
  assert.equal(ok.data.emailVerified, true);

  // Replay rejected
  const replay = await req(env, "/api/auth/verify-email", { method: "POST", body: { token } });
  assert.equal(replay.status, 400);

  // Expired token rejected
  const expToken = "expired_verif_tok_1234567890";
  const expHash = await sha256Hex(expToken);
  const userRow = db._sqlite.prepare("SELECT id FROM users WHERE email = ?").get("verify@example.com");
  db._sqlite.prepare("INSERT INTO email_verification_tokens (token_hash, user_id, email, expires_at) VALUES (?, ?, ?, ?)").run(
    expHash,
    userRow.id,
    "verify@example.com",
    new Date(Date.now() - 60_000).toISOString()
  );
  const expired = await req(env, "/api/auth/verify-email", { method: "POST", body: { token: expToken } });
  assert.equal(expired.status, 400);
  assert.match(expired.data.error, /expired/i);

  db._sqlite.close();
});

test("password reset is non-enumerating, single-use, expires, and revokes all existing sessions", async () => {
  const db = createSqliteD1();
  const emails = [];
  const env = makeEnv(db, {
    __emailFetch: async (_url, init) => {
      emails.push(JSON.parse(init.body));
      return new Response("{}", { status: 200 });
    },
  });

  const reg = await req(env, "/api/auth/register", {
    method: "POST",
    body: { email: "reset@example.com", password: "OldPassword!1" },
  });
  const oldCookie = cookiePair(reg.setCookie);

  // Unknown email returns same generic 200 (no enumeration)
  const unknown = await req(env, "/api/auth/forgot-password", {
    method: "POST",
    body: { email: "nobody@example.com" },
  });
  assert.equal(unknown.status, 200);
  const known = await req(env, "/api/auth/forgot-password", {
    method: "POST",
    body: { email: "reset@example.com" },
  });
  assert.equal(known.status, 200);
  assert.equal(unknown.data.message, known.data.message);

  const resetEmail = emails.find((e) => /reset your froggyai password/i.test(e.subject));
  const tok = resetEmail.text.match(/reset_password=([A-Za-z0-9_-]+)/)[1];

  // Reset password succeeds
  const reset = await req(env, "/api/auth/reset-password", {
    method: "POST",
    body: { token: tok, password: "NewStrongPassword!2" },
  });
  assert.equal(reset.status, 200);

  // Replay rejected
  const replay = await req(env, "/api/auth/reset-password", {
    method: "POST",
    body: { token: tok, password: "ThirdPassword!3" },
  });
  assert.equal(replay.status, 400);

  // Old session is revoked immediately
  const oldMe = await req(env, "/api/auth/me", { cookie: oldCookie });
  assert.equal(oldMe.status, 401);

  // Old password rejected, new password accepted
  const oldLogin = await req(env, "/api/auth/login", {
    method: "POST",
    body: { email: "reset@example.com", password: "OldPassword!1" },
  });
  assert.equal(oldLogin.status, 401);
  const newLogin = await req(env, "/api/auth/login", {
    method: "POST",
    body: { email: "reset@example.com", password: "NewStrongPassword!2" },
  });
  assert.equal(newLogin.status, 200);

  db._sqlite.close();
});

test("Google OAuth verifies RS256 ID token against JWKS, blocks invalid tokens/state, and creates session", async () => {
  clearGoogleJwksCache();
  const db = createSqliteD1();
  const goodKey = await generateRsaJwkPair("kid-good");
  const evilKey = await generateRsaJwkPair("kid-evil");
  let nextIdToken = "";

  const env = makeEnv(db, {
    __googleFetch: async (url) => {
      if (String(url).includes("/oauth2/v3/certs")) {
        return new Response(JSON.stringify({ keys: [goodKey.publicJwk] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (String(url).includes("/token")) {
        return new Response(JSON.stringify({ id_token: nextIdToken }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response("Not found", { status: 404 });
    },
  });

  const nowSec = Math.floor(Date.now() / 1000);
  // 1. Valid Google ID token succeeds
  const init = await req(env, "/api/auth/google", { method: "GET" });
  assert.equal(init.status, 200);
  assert.ok(init.data.authUrl.includes("accounts.google.com"));

  nextIdToken = await signJwt(
    goodKey.privateKey,
    { alg: "RS256", kid: "kid-good" },
    {
      iss: "https://accounts.google.com",
      aud: env.GOOGLE_CLIENT_ID,
      exp: nowSec + 3600,
      iat: nowSec - 5,
      nbf: nowSec - 5,
      nonce: init.data.nonce,
      sub: "google-sub-123",
      email: "guser@example.com",
      name: "Google User",
      email_verified: true,
    }
  );
  const cb = await req(env, `/api/auth/google/callback?code=ok_code&state=${encodeURIComponent(init.data.state)}`);
  assert.equal(cb.status, 200, JSON.stringify(cb.data));
  assert.equal(cb.data.user.email, "guser@example.com");
  assert.equal(cb.data.user.emailVerified, true);
  assert.match(cb.setCookie, /HttpOnly/i);

  // Replay of same state fails
  const replay = await req(env, `/api/auth/google/callback?code=ok_code&state=${encodeURIComponent(init.data.state)}`);
  assert.equal(replay.status, 400);

  // 2. Invalid signature (evil key pretending to be kid-good) rejected
  const init2 = await req(env, "/api/auth/google", { method: "GET" });
  nextIdToken = await signJwt(
    evilKey.privateKey,
    { alg: "RS256", kid: "kid-good" },
    {
      iss: "https://accounts.google.com",
      aud: env.GOOGLE_CLIENT_ID,
      exp: nowSec + 3600,
      sub: "google-sub-evil",
      email: "evil@example.com",
      email_verified: true,
    }
  );
  const badSig = await req(env, `/api/auth/google/callback?code=evil_code&state=${encodeURIComponent(init2.data.state)}`);
  assert.equal(badSig.status, 401);

  // 3. Wrong audience rejected
  const init3 = await req(env, "/api/auth/google", { method: "GET" });
  nextIdToken = await signJwt(
    goodKey.privateKey,
    { alg: "RS256", kid: "kid-good" },
    {
      iss: "https://accounts.google.com",
      aud: "wrong-audience",
      exp: nowSec + 3600,
      sub: "google-sub-aud",
      email: "aud@example.com",
      email_verified: true,
    }
  );
  const badAud = await req(env, `/api/auth/google/callback?code=aud_code&state=${encodeURIComponent(init3.data.state)}`);
  assert.equal(badAud.status, 401);

  // 4. Expired ID token rejected
  const init4 = await req(env, "/api/auth/google", { method: "GET" });
  nextIdToken = await signJwt(
    goodKey.privateKey,
    { alg: "RS256", kid: "kid-good" },
    {
      iss: "https://accounts.google.com",
      aud: env.GOOGLE_CLIENT_ID,
      exp: nowSec - 120,
      sub: "google-sub-exp",
      email: "exp@example.com",
      email_verified: true,
    }
  );
  const expRes = await req(env, `/api/auth/google/callback?code=exp_code&state=${encodeURIComponent(init4.data.state)}`);
  assert.equal(expRes.status, 401);

  db._sqlite.close();
});

test("cross-user isolation on memories, chats, sessions, and legacy APP_PASSWORD safety", async () => {
  const db = createSqliteD1();
  const env = makeEnv(db);

  // Unauthenticated API calls rejected with 401
  const unauthMem = await req(env, "/api/memories");
  assert.equal(unauthMem.status, 401);
  const unauthChats = await req(env, "/api/chats");
  assert.equal(unauthChats.status, 401);

  // Register Alice & Bob
  const aliceReg = await req(env, "/api/auth/register", {
    method: "POST",
    body: { email: "alice@iso.test", password: "StrongPassword!1" },
  });
  const aliceCookie = cookiePair(aliceReg.setCookie);
  const bobReg = await req(env, "/api/auth/register", {
    method: "POST",
    body: { email: "bob@iso.test", password: "StrongPassword!1" },
  });
  const bobCookie = cookiePair(bobReg.setCookie);

  // Alice saves a memory and a chat
  const aMem = await req(env, "/api/memories", { method: "POST", cookie: aliceCookie, body: { content: "Alice secret note" } });
  assert.equal(aMem.status, 201);
  const aChat = await req(env, "/api/chats", {
    method: "POST",
    cookie: aliceCookie,
    body: { title: "Alice chat", messages: [{ role: "user", content: "Hi" }] },
  });
  assert.equal(aChat.status, 201);

  // Bob CANNOT see or delete Alice's memory or chat, and CANNOT see legacy owner note
  const bobMems = await req(env, "/api/memories", { cookie: bobCookie });
  assert.equal(bobMems.data.memories.length, 0);
  const bobDelMem = await req(env, `/api/memories/${aMem.data.memory.id}`, { method: "DELETE", cookie: bobCookie });
  assert.equal(bobDelMem.status, 404);
  const bobChats = await req(env, "/api/chats", { cookie: bobCookie });
  assert.equal(bobChats.data.chats.length, 0);
  const bobGetChat = await req(env, `/api/chats/${aChat.data.chat.id}`, { cookie: bobCookie });
  assert.equal(bobGetChat.status, 404);
  const bobDelChat = await req(env, `/api/chats/${aChat.data.chat.id}`, { method: "DELETE", cookie: bobCookie });
  assert.equal(bobDelChat.status, 404);

  // Bob CANNOT revoke Alice's session
  const aliceSessions = await req(env, "/api/auth/sessions", { cookie: aliceCookie });
  const aliceSid = aliceSessions.data.sessions[0].id;
  const bobRevoke = await req(env, `/api/auth/sessions/${aliceSid}`, { method: "DELETE", cookie: bobCookie });
  assert.equal(bobRevoke.status, 404);

  // Legacy APP_PASSWORD still sees legacy `memories` table completely untouched
  const legacyMems = await req(env, "/api/memories", {
    headers: { "X-App-Password": "legacy-owner-password" },
  });
  assert.equal(legacyMems.status, 200);
  assert.deepEqual(legacyMems.data.memories.map((m) => m.content), ["legacy-owner-note"]);

  // Alice logout revokes session
  const out = await req(env, "/api/auth/logout", { method: "POST", cookie: aliceCookie });
  assert.equal(out.status, 200);
  assert.equal((await req(env, "/api/auth/me", { cookie: aliceCookie })).status, 401);

  db._sqlite.close();
});

test("rate limiting returns 429 with Retry-After on excessive login attempts", async () => {
  const db = createSqliteD1();
  const env = makeEnv(db);
  for (let i = 0; i < 10; i++) {
    const r = await req(env, "/api/auth/login", {
      method: "POST",
      headers: { "CF-Connecting-IP": "1.2.3.4" },
      body: { email: "spam@example.com", password: "wrongpassword" },
    });
    assert.equal(r.status, 401);
  }
  const limited = await req(env, "/api/auth/login", {
    method: "POST",
    headers: { "CF-Connecting-IP": "1.2.3.4" },
    body: { email: "spam@example.com", password: "wrongpassword" },
  });
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get("retry-after")) >= 1);
  db._sqlite.close();
});

test("portable FroggyAuthClient works end-to-end with native Bearer sessions", async () => {
  const db = createSqliteD1();
  const env = makeEnv(db);
  const client = new FroggyAuthClient({
    baseUrl: "https://froggyai.pages.dev",
    clientType: "native",
    fetch: (url, init) => worker.fetch(new Request(url, init), env),
  });
  const reg = await client.register({ email: "native@example.com", password: "StrongPassword!1", displayName: "Native" });
  assert.equal(reg.user.displayName, "Native");
  assert.ok(client.sessionToken);
  const me = await client.me();
  assert.equal(me.user.email, "native@example.com");
  await client.updateProfile("Updated Name");
  assert.equal((await client.me()).user.displayName, "Updated Name");
  await client.logout();
  await assert.rejects(() => client.me());
  db._sqlite.close();
});

test("security fix #1: ordinary registered users receive 403 on GitHub Plugin Manager routes; legacy/owner/admin allowed", async () => {
  const db = createSqliteD1();
  const env = makeEnv(db);

  // Ordinary user registered via /api/auth/register -> role = 'user'
  const reg = await req(env, "/api/auth/register", {
    method: "POST",
    body: { email: "regular@example.com", password: "StrongPassword!1" },
  });
  const userCookie = cookiePair(reg.setCookie);

  const deniedList = await req(env, "/api/plugins", { cookie: userCookie });
  assert.equal(deniedList.status, 403);
  const deniedGh = await req(env, "/api/plugins/github/status", { cookie: userCookie });
  assert.equal(deniedGh.status, 403);
  const deniedPerms = await req(env, "/api/plugins/github/permissions", { cookie: userCookie });
  assert.equal(deniedPerms.status, 403);

  // Owner user allowed
  const ownerId = db._sqlite.prepare("SELECT id FROM users WHERE email = ?").get("regular@example.com").id;
  db._sqlite.prepare("UPDATE users SET role = 'owner' WHERE id = ?").run(ownerId);
  const allowedOwner = await req(env, "/api/plugins", { cookie: userCookie });
  assert.equal(allowedOwner.status, 200);

  // Legacy APP_PASSWORD allowed
  const allowedLegacy = await req(env, "/api/plugins", {
    headers: { "X-App-Password": "legacy-owner-password" },
  });
  assert.equal(allowedLegacy.status, 200);
  db._sqlite.close();
});

test("security fix #2 & #6: frontend uses same-origin /api paths, revokes cookie on lock, and refreshes workspace on login", () => {
  const appJs = readFileSync(new URL("../web/assets/app.js", import.meta.url), "utf8");
  const authJs = readFileSync(new URL("../web/assets/auth.js", import.meta.url), "utf8");
  const pluginsJs = readFileSync(new URL("../web/assets/plugins.js", import.meta.url), "utf8");

  assert.ok(appJs.includes('const API_BASE = "";'));
  assert.ok(authJs.includes('const API_BASE = "";'));
  assert.ok(pluginsJs.includes('const API_BASE = "";'));
  assert.ok(appJs.includes("/api/auth/logout"));
  assert.ok(appJs.includes("froggy:authenticated"));
  assert.ok(authJs.includes("froggy:authenticated"));
});

test("security fix #3: plugin and voice APIs emit centralized credentialed CORS headers", async () => {
  const db = createSqliteD1();
  const env = makeEnv(db);
  const origin = "https://froggyai.pages.dev";

  const pluginRes = await req(env, "/api/plugins", {
    headers: { "X-App-Password": "legacy-owner-password", Origin: origin },
  });
  assert.equal(pluginRes.status, 200);
  assert.equal(pluginRes.headers.get("access-control-allow-origin"), origin);
  assert.equal(pluginRes.headers.get("access-control-allow-credentials"), "true");
  assert.match(pluginRes.headers.get("access-control-allow-headers") || "", /Authorization/i);

  const voiceRes = await req(env, "/api/voice/tts", {
    method: "POST",
    headers: { "X-App-Password": "legacy-owner-password", Origin: origin },
    body: { text: "hello" },
  });
  assert.equal(voiceRes.headers.get("access-control-allow-origin"), origin);
  assert.equal(voiceRes.headers.get("access-control-allow-credentials"), "true");
  assert.match(voiceRes.headers.get("access-control-allow-headers") || "", /Authorization/i);
  db._sqlite.close();
});

test("security fix #4 & #5: Google link clears unverified password/sessions; Google-only accounts cannot attach password via change-password and are rate-limited", async () => {
  clearGoogleJwksCache();
  const db = createSqliteD1();
  const key = await generateRsaJwkPair("kid-takeover");
  let nextIdToken = "";
  const env = makeEnv(db, {
    __googleFetch: async (url) => {
      if (String(url).includes("/oauth2/v3/certs")) {
        return new Response(JSON.stringify({ keys: [key.publicJwk] }), { status: 200, headers: { "content-type": "application/json" } });
      }
      return new Response(JSON.stringify({ id_token: nextIdToken }), { status: 200, headers: { "content-type": "application/json" } });
    },
  });

  // Attacker pre-registers victim's email with attacker password (unverified)
  const attackerReg = await req(env, "/api/auth/register", {
    method: "POST",
    body: { email: "victim@gmail.com", password: "AttackerPassword!1" },
  });
  const attackerCookie = cookiePair(attackerReg.setCookie);

  // Victim signs in with Google -> must clear password_hash and revoke attacker session
  const init = await req(env, "/api/auth/google");
  const nowSec = Math.floor(Date.now() / 1000);
  nextIdToken = await signJwt(
    key.privateKey,
    { alg: "RS256", kid: "kid-takeover" },
    {
      iss: "https://accounts.google.com",
      aud: env.GOOGLE_CLIENT_ID,
      exp: nowSec + 3600,
      nonce: init.data.nonce,
      sub: "google-victim-sub",
      email: "victim@gmail.com",
      name: "Victim",
      email_verified: true,
    }
  );
  const gCb = await req(env, `/api/auth/google/callback?code=vc&state=${encodeURIComponent(init.data.state)}`);
  assert.equal(gCb.status, 200);
  const victimCookie = cookiePair(gCb.setCookie);

  // Attacker's old session is revoked and attacker's password no longer works
  assert.equal((await req(env, "/api/auth/me", { cookie: attackerCookie })).status, 401);
  assert.equal(
    (await req(env, "/api/auth/login", { method: "POST", body: { email: "victim@gmail.com", password: "AttackerPassword!1" } })).status,
    401
  );

  // #5: Passwordless Google-only account cannot silently attach a password via /change-password
  const attach = await req(env, "/api/auth/change-password", {
    method: "POST",
    cookie: victimCookie,
    body: { currentPassword: "", newPassword: "StolenSessionPassword!2" },
  });
  assert.equal(attach.status, 400);

  // Rate limit triggers after 5 attempts
  for (let i = 0; i < 4; i++) {
    await req(env, "/api/auth/change-password", {
      method: "POST",
      cookie: victimCookie,
      body: { currentPassword: "", newPassword: "StolenSessionPassword!2" },
    });
  }
  const limited = await req(env, "/api/auth/change-password", {
    method: "POST",
    cookie: victimCookie,
    body: { currentPassword: "", newPassword: "StolenSessionPassword!2" },
  });
  assert.equal(limited.status, 429);
  db._sqlite.close();
});

test("security fix #7: chat IDs are always server-generated and oversized payloads are rejected with 413", async () => {
  const db = createSqliteD1();
  const env = makeEnv(db);
  const reg = await req(env, "/api/auth/register", {
    method: "POST",
    body: { email: "chatsec@example.com", password: "StrongPassword!1" },
  });
  const cookie = cookiePair(reg.setCookie);

  // Client-supplied id is ignored
  const created = await req(env, "/api/chats", {
    method: "POST",
    cookie,
    body: { id: "squatted_id_1", title: "Test", messages: [{ role: "user", content: "hi" }] },
  });
  assert.equal(created.status, 201);
  assert.notEqual(created.data.chat.id, "squatted_id_1");
  assert.match(created.data.chat.id, /^chat_[a-f0-9]{24}$/);

  // Oversized message rejected with 413
  const tooBig = await req(env, "/api/chats", {
    method: "POST",
    cookie,
    body: { title: "Huge", messages: [{ role: "user", content: "x".repeat(16001) }] },
  });
  assert.equal(tooBig.status, 413);
  db._sqlite.close();
});

test("security fix #8 & #9: Google JWKS refreshes once on unknown kid and rejects mismatched nonce / future nbf", async () => {
  clearGoogleJwksCache();
  const db = createSqliteD1();
  const oldKey = await generateRsaJwkPair("kid-old");
  const newKey = await generateRsaJwkPair("kid-new");
  let jwksCalls = 0;
  let serveNewKey = false;
  let nextIdToken = "";

  const env = makeEnv(db, {
    __googleFetch: async (url) => {
      if (String(url).includes("/oauth2/v3/certs")) {
        jwksCalls++;
        return new Response(JSON.stringify({ keys: [serveNewKey ? newKey.publicJwk : oldKey.publicJwk] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ id_token: nextIdToken }), { status: 200, headers: { "content-type": "application/json" } });
    },
  });

  const nowSec = Math.floor(Date.now() / 1000);
  // Seed cache with oldKey
  const i1 = await req(env, "/api/auth/google");
  nextIdToken = await signJwt(oldKey.privateKey, { alg: "RS256", kid: "kid-old" }, {
    iss: "https://accounts.google.com", aud: env.GOOGLE_CLIENT_ID, exp: nowSec + 3600,
    nonce: i1.data.nonce, sub: "s1", email: "old@example.com", email_verified: true,
  });
  assert.equal((await req(env, `/api/auth/google/callback?code=c1&state=${encodeURIComponent(i1.data.state)}`)).status, 200);
  assert.equal(jwksCalls, 1);

  // Rotate to newKey -> unknown kid triggers exactly one JWKS refresh and succeeds!
  serveNewKey = true;
  const i2 = await req(env, "/api/auth/google");
  nextIdToken = await signJwt(newKey.privateKey, { alg: "RS256", kid: "kid-new" }, {
    iss: "https://accounts.google.com", aud: env.GOOGLE_CLIENT_ID, exp: nowSec + 3600,
    nonce: i2.data.nonce, sub: "s2", email: "new@example.com", email_verified: true,
  });
  assert.equal((await req(env, `/api/auth/google/callback?code=c2&state=${encodeURIComponent(i2.data.state)}`)).status, 200);
  assert.equal(jwksCalls, 2);

  // Mismatched nonce rejected
  const i3 = await req(env, "/api/auth/google");
  nextIdToken = await signJwt(newKey.privateKey, { alg: "RS256", kid: "kid-new" }, {
    iss: "https://accounts.google.com", aud: env.GOOGLE_CLIENT_ID, exp: nowSec + 3600,
    nonce: "wrong-nonce", sub: "s3", email: "n3@example.com", email_verified: true,
  });
  assert.equal((await req(env, `/api/auth/google/callback?code=c3&state=${encodeURIComponent(i3.data.state)}`)).status, 401);

  // Future nbf rejected
  const i4 = await req(env, "/api/auth/google");
  nextIdToken = await signJwt(newKey.privateKey, { alg: "RS256", kid: "kid-new" }, {
    iss: "https://accounts.google.com", aud: env.GOOGLE_CLIENT_ID, exp: nowSec + 3600, nbf: nowSec + 600,
    nonce: i4.data.nonce, sub: "s4", email: "n4@example.com", email_verified: true,
  });
  assert.equal((await req(env, `/api/auth/google/callback?code=c4&state=${encodeURIComponent(i4.data.state)}`)).status, 401);
  db._sqlite.close();
});

test("security fix #10: cleanupExpiredAuthRecords deletes only expired rate limits and OAuth states", async () => {
  const db = createSqliteD1();
  const nowMs = Date.parse("2026-12-28T00:00:00.000Z");
  db._sqlite.prepare("INSERT INTO auth_rate_limits (bucket_key, count, window_start_ms, expires_at_ms) VALUES (?, 1, ?, ?)").run("exp_rl", nowMs - 10_000, nowMs - 1000);
  db._sqlite.prepare("INSERT INTO auth_rate_limits (bucket_key, count, window_start_ms, expires_at_ms) VALUES (?, 1, ?, ?)").run("keep_rl", nowMs, nowMs + 60_000);
  db._sqlite.prepare("INSERT INTO auth_oauth_states (nonce, redirect_to, expires_at) VALUES (?, '', ?)").run("exp_st", "2026-12-27T23:00:00.000Z");
  db._sqlite.prepare("INSERT INTO auth_oauth_states (nonce, redirect_to, expires_at) VALUES (?, '', ?)").run("keep_st", "2026-12-28T01:00:00.000Z");

  const res = await cleanupExpiredAuthRecords(db, { nowMs, limit: 10 });
  assert.equal(res.rateLimitsDeleted, 1);
  assert.equal(res.oauthStatesDeleted, 1);
  assert.deepEqual(db._sqlite.prepare("SELECT bucket_key FROM auth_rate_limits").all().map((r) => r.bucket_key), ["keep_rl"]);
  assert.deepEqual(db._sqlite.prepare("SELECT nonce FROM auth_oauth_states").all().map((r) => r.nonce), ["keep_st"]);
  db._sqlite.close();
});

test("security fix #11: Google OAuth fails closed with 503 if dedicated AUTH_STATE_SECRET is missing", async () => {
  const db = createSqliteD1();
  const env = makeEnv(db, { AUTH_STATE_SECRET: "" });
  const res = await req(env, "/api/auth/google");
  assert.equal(res.status, 503);
  assert.match(res.data.error, /AUTH_STATE_SECRET/);
  db._sqlite.close();
});

test("security fix #12: legacy-unlock is rate-limited with 429", async () => {
  const db = createSqliteD1();
  const env = makeEnv(db);
  for (let i = 0; i < 10; i++) {
    const r = await req(env, "/api/auth/legacy-unlock", {
      method: "POST",
      headers: { "CF-Connecting-IP": "9.9.9.9" },
      body: { password: "wrong" },
    });
    assert.equal(r.status, 401);
  }
  const blocked = await req(env, "/api/auth/legacy-unlock", {
    method: "POST",
    headers: { "CF-Connecting-IP": "9.9.9.9" },
    body: { password: "wrong" },
  });
  assert.equal(blocked.status, 429);
  db._sqlite.close();
});

test("security fix #13: cookie-authenticated state-changing requests reject disallowed Origin with 403", async () => {
  const db = createSqliteD1();
  const env = makeEnv(db);
  const reg = await req(env, "/api/auth/register", {
    method: "POST",
    body: { email: "csrf@example.com", password: "StrongPassword!1" },
  });
  const cookie = cookiePair(reg.setCookie);

  const evil = await req(env, "/api/memories", {
    method: "POST",
    cookie,
    headers: { Origin: "https://evil.example" },
    body: { content: "csrf attack" },
  });
  assert.equal(evil.status, 403);

  const evilLogout = await req(env, "/api/auth/logout", {
    method: "POST",
    cookie,
    headers: { Origin: "https://evil.example" },
  });
  assert.equal(evilLogout.status, 403);

  const good = await req(env, "/api/memories", {
    method: "POST",
    cookie,
    headers: { Origin: "https://froggyai.pages.dev" },
    body: { content: "legit note" },
  });
  assert.equal(good.status, 201);
  db._sqlite.close();
});

test("security fix #14: login source executes PBKDF2 timing equalization for unknown emails", () => {
  const src = readFileSync(new URL("../auth/service.js", import.meta.url), "utf8");
  assert.ok(src.includes("const hashToCheck ="));
  assert.ok(src.includes("verifyPassword(password, hashToCheck)"));
});

