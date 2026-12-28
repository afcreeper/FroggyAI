import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { handleMcpRequest } from "../mcp.js";

test("MCP lists public tools and five Connected Apps account tools", async () => {
  const request = new Request("https://froggyai.example/mcp", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
  const result = await (await handleMcpRequest(request, {})).json();
  const names = result.result.tools.map((tool) => tool.name);
  for (const name of ["froggyai_status", "froggyai_chat", "get_me", "list_conversations", "get_conversation", "create_conversation", "rename_conversation"]) assert.ok(names.includes(name), name);
});

test("MCP delegates account calls and returns structured account data", async () => {
  const request = new Request("https://froggyai.example/mcp", { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer test-token" }, body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "get_me", arguments: {} } }) });
  const response = await handleMcpRequest(request, {}, { account: async (req, name) => {
    assert.equal(req.headers.get("authorization"), "Bearer test-token");
    assert.equal(name, "get_me");
    return { ok: true, message: "Connected account retrieved.", data: { id: "owner-a" } };
  } });
  const result = await response.json();
  assert.deepEqual(result.result.structuredContent, { id: "owner-a" });
});

test("MCP reports unavailable account handler as a tool error", async () => {
  const request = new Request("https://froggyai.example/mcp", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "list_conversations", arguments: {} } }) });
  const result = await (await handleMcpRequest(request, {})).json();
  assert.equal(result.result.isError, true);
});

test("worker account queries are owner-scoped and scope-gated", async () => {
  const worker = await readFile(new URL("../worker.js", import.meta.url), "utf8");
  const auth = await readFile(new URL("../auth/connected_apps.js", import.meta.url), "utf8");
  assert.match(worker, /authenticateConnectedAppToken\(request,env\)/);
  assert.match(worker, /auth\.scopes\.includes\(requiredScope\)/);
  assert.match(worker, /WHERE user_id=\? ORDER BY updated_at DESC LIMIT 100/);
  assert.match(worker, /WHERE id=\? AND user_id=\? LIMIT 1/);
  assert.match(worker, /WHERE id=\? AND user_id=\?/);
  assert.match(auth, /export async function authenticateConnectedAppToken/);
});


import { authenticateConnectedAppToken } from "../auth/connected_apps.js";

function tokenDb(row) {
  const statements = [];
  const bindings = [];
  return {
    statements,
    bindings,
    prepare(sql) {
      statements.push(sql);
      return {
        bind(...values) {
          bindings.push(values);
          return {
            async first() { return row; },
            async run() { return { meta: { changes: 1 } }; },
          };
        },
      };
    },
  };
}

async function tokenHash(value) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

test("Connected Apps token authentication rejects missing and malformed bearer tokens", async () => {
  const db = tokenDb(null);
  for (const authorization of [null, "Basic abc", "Bearer short", "Bearer invalid token"]) {
    const headers = authorization ? { authorization } : {};
    const request = new Request("https://froggyai.example/mcp", { headers });
    assert.equal(await authenticateConnectedAppToken(request, { DB: db }), null);
  }
  assert.equal(db.statements.length, 0);
});

test("Connected Apps token authentication rejects expired grants", async () => {
  const rawToken = "a".repeat(40);
  const db = tokenDb({
    id: "grant-1", owner_id: "owner-a", user_id: "owner-a",
    status: "active", expires_at: new Date(Date.now() - 1000).toISOString(),
    scopes_json: '["chats:read"]',
  });
  const request = new Request("https://froggyai.example/mcp", { headers: { authorization: "Bearer " + rawToken } });
  assert.equal(await authenticateConnectedAppToken(request, { DB: db }), null);
});

test("Connected Apps token authentication accepts active grants and returns their scopes", async () => {
  const rawToken = "b".repeat(40);
  const db = tokenDb({
    id: "grant-2", owner_id: "owner-b", user_id: "owner-b",
    status: "active", expires_at: new Date(Date.now() + 60_000).toISOString(),
    scopes_json: '["chats:read"]',
  });
  // The fake D1 returns the matching row for the token lookup.
  const request = new Request("https://froggyai.example/mcp", { headers: { authorization: "Bearer " + rawToken } });
  const result = await authenticateConnectedAppToken(request, { DB: db });
  assert.equal(result.row.owner_id, "owner-b");
  assert.deepEqual(result.scopes, ["chats:read"]);
  assert.match(db.statements[0], /g\.revoked_at IS NULL/);
  assert.match(db.statements[1], /UPDATE connected_app_grants SET last_used_at/);
});

test("Connected Apps token authentication rejects revoked grants", async () => {
  const rawToken = "c".repeat(40);
  // The production lookup filters revoked grants, so a revoked row is not returned.
  const db = tokenDb(null);
  const request = new Request("https://froggyai.example/mcp", { headers: { authorization: "Bearer " + rawToken } });
  assert.equal(await authenticateConnectedAppToken(request, { DB: db }), null);
});


import worker from "../worker.js";

async function makeIntegrationDb({ token, ownerId = "owner-a", scopes = ["chats:read", "chats:write"], expiresAt = new Date(Date.now() + 60_000).toISOString(), revokedAt = null } = {}) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token || ""));
  const tokenHash = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
  const grants = [{
    id: "grant-a", user_id: ownerId, owner_id: ownerId, email: ownerId + "@example.test",
    display_name: ownerId, status: "active", expires_at: expiresAt, revoked_at: revokedAt,
    token_hash: tokenHash, scopes_json: JSON.stringify(scopes),
  }];
  const chats = [
    { id: "chat-a", user_id: "owner-a", title: "A private chat", messages_json: '[{"role":"user","content":"A"}]', created_at: "2026-01-01", updated_at: "2026-01-01" },
    { id: "chat-b", user_id: "owner-b", title: "B private chat", messages_json: '[{"role":"user","content":"B"}]', created_at: "2026-01-02", updated_at: "2026-01-02" },
  ];
  return {
    chats,
    prepare(sql) {
      return {
        bind(...values) {
          return {
            async first() {
              if (sql.includes("FROM connected_app_grants g JOIN users")) {
                return grants.find((g) => g.token_hash === values[0] && !g.revoked_at) || null;
              }
              if (sql.includes("FROM user_chats WHERE id=? AND user_id=?")) {
                return chats.find((c) => c.id === values[0] && c.user_id === values[1]) || null;
              }
              return null;
            },
            async all() {
              if (sql.includes("FROM user_chats WHERE user_id=?")) {
                return { results: chats.filter((c) => c.user_id === values[0]) };
              }
              return { results: [] };
            },
            async run() {
              if (sql.includes("UPDATE connected_app_grants SET last_used_at")) return { meta: { changes: 1 } };
              if (sql.includes("UPDATE user_chats SET title")) {
                const chat = chats.find((c) => c.id === values[1] && c.user_id === values[2]);
                if (chat) chat.title = values[0];
                return { meta: { changes: chat ? 1 : 0 } };
              }
              if (sql.includes("INSERT INTO user_chats")) {
                chats.push({ id: values[0], user_id: values[1], title: values[2], messages_json: "[]", created_at: "now", updated_at: "now" });
                return { meta: { changes: 1 } };
              }
              return { meta: { changes: 0 } };
            },
          };
        },
      };
    },
  };
}

async function callAccountTool(db, token, name, args = {}) {
  const request = new Request("https://froggyai.example/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", ...(token ? { authorization: "Bearer " + token } : {}) },
    body: JSON.stringify({ jsonrpc: "2.0", id: 77, method: "tools/call", params: { name, arguments: args } }),
  });
  const response = await worker.fetch(request, { DB: db });
  return { status: response.status, body: await response.json() };
}

test("MCP integration: account A can list and read only account A conversations", async () => {
  const token = "a".repeat(40);
  const db = await makeIntegrationDb({ token, ownerId: "owner-a" });
  const listed = await callAccountTool(db, token, "list_conversations");
  assert.equal(listed.body.result.isError, undefined);
  assert.deepEqual(listed.body.result.structuredContent.conversations.map((c) => c.id), ["chat-a"]);
  const own = await callAccountTool(db, token, "get_conversation", { conversation_id: "chat-a" });
  assert.equal(own.body.result.structuredContent.conversation.id, "chat-a");
  const other = await callAccountTool(db, token, "get_conversation", { conversation_id: "chat-b" });
  assert.equal(other.body.result.isError, true);
  assert.equal(other.body.result.structuredContent.error, "not_found");
});

test("MCP integration: read-only scope cannot create or rename conversations", async () => {
  const token = "b".repeat(40);
  const db = await makeIntegrationDb({ token, scopes: ["chats:read"] });
  const before = db.chats.length;
  const created = await callAccountTool(db, token, "create_conversation", { title: "Should not exist" });
  assert.equal(created.body.result.isError, true);
  assert.equal(created.body.result.structuredContent.error, "insufficient_scope");
  const renamed = await callAccountTool(db, token, "rename_conversation", { conversation_id: "chat-a", title: "Tampered" });
  assert.equal(renamed.body.result.isError, true);
  assert.equal(db.chats.length, before);
  assert.equal(db.chats.find((c) => c.id === "chat-a").title, "A private chat");
});

test("MCP integration: write scope cannot rename another account's conversation", async () => {
  const token = "c".repeat(40);
  const db = await makeIntegrationDb({ token, ownerId: "owner-a", scopes: ["chats:read", "chats:write"] });
  const result = await callAccountTool(db, token, "rename_conversation", { conversation_id: "chat-b", title: "Cross-account write" });
  assert.equal(result.body.result.isError, true);
  assert.equal(result.body.result.structuredContent.error, "not_found");
  assert.equal(db.chats.find((c) => c.id === "chat-b").title, "B private chat");
});

test("MCP integration: missing, malformed, expired and revoked tokens fail closed", async () => {
  const validToken = "d".repeat(40);
  const activeDb = await makeIntegrationDb({ token: validToken });
  for (const token of [null, "bad token", "short"]) {
    const result = await callAccountTool(activeDb, token, "get_me");
    assert.equal(result.body.result.isError, true);
    assert.equal(result.body.result.structuredContent.error, "invalid_token");
  }
  const expiredDb = await makeIntegrationDb({ token: validToken, expiresAt: new Date(Date.now() - 60_000).toISOString() });
  const expired = await callAccountTool(expiredDb, validToken, "get_me");
  assert.equal(expired.body.result.structuredContent.error, "invalid_token");
  const revokedDb = await makeIntegrationDb({ token: validToken, revokedAt: "2026-12-01T00:00:00.000Z" });
  const revoked = await callAccountTool(revokedDb, validToken, "get_me");
  assert.equal(revoked.body.result.structuredContent.error, "invalid_token");
});

test("MCP integration: create and rename stay bound to the token owner", async () => {
  const token = "e".repeat(40);
  const db = await makeIntegrationDb({ token, ownerId: "owner-a", scopes: ["chats:read", "chats:write"] });
  const created = await callAccountTool(db, token, "create_conversation", { title: "New owned chat" });
  const createdChat = created.body.result.structuredContent.conversation;
  assert.equal(db.chats.find((c) => c.id === createdChat.id).user_id, "owner-a");
  const renamed = await callAccountTool(db, token, "rename_conversation", { conversation_id: createdChat.id, title: "Renamed owned chat" });
  assert.equal(renamed.body.result.structuredContent.conversation.title, "Renamed owned chat");
});
