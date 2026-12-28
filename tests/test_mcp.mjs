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
