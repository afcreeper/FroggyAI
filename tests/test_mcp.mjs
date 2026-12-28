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
