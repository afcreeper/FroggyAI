const endpoint = process.env.FROGGYAI_MCP_URL;
const token = process.env.FROGGYAI_MCP_TOKEN;
if (!endpoint || !token) {
  console.error("Set FROGGYAI_MCP_URL and FROGGYAI_MCP_TOKEN.");
  process.exit(2);
}
const url = new URL(endpoint);
if (url.protocol !== "https:" && url.hostname !== "localhost" && url.hostname !== "127.0.0.1") {
  console.error("Use HTTPS for non-local MCP endpoints.");
  process.exit(2);
}
let nextId = 0;
async function rpc(method, params = {}) {
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: "Bearer " + token,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++nextId, method, params }),
    signal: AbortSignal.timeout(15000),
  });
  const payload = await response.json();
  if (!response.ok || payload.error) {
    throw new Error(method + " failed: " + (payload.error?.message || response.status));
  }
  return payload.result;
}
function assert(condition, message) {
  if (!condition) throw new Error(message);
}
try {
  const init = await rpc("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "froggyai-mcp-smoke-test", version: "1.0.0" } });
  assert(init.serverInfo?.name === "froggyai-mcp", "Unexpected MCP server identity.");
  console.log("PASS initialize");
  await rpc("ping");
  console.log("PASS ping");
  const listed = await rpc("tools/list");
  const names = new Set((listed.tools || []).map((tool) => tool.name));
  for (const name of ["get_me", "list_conversations", "get_conversation", "create_conversation", "rename_conversation"]) {
    assert(names.has(name), "Missing account tool: " + name);
  }
  console.log("PASS account tool discovery");
  const me = await rpc("tools/call", { name: "get_me", arguments: {} });
  assert(!me.isError && me.structuredContent?.id, "get_me did not return an account ID.");
  console.log("PASS get_me");
  const chats = await rpc("tools/call", { name: "list_conversations", arguments: {} });
  assert(!chats.isError && Array.isArray(chats.structuredContent?.conversations), "list_conversations returned an unexpected result.");
  console.log("PASS list_conversations (" + chats.structuredContent.conversations.length + " returned)");
  if (process.env.MCP_SMOKE_WRITE === "1") {
    const created = await rpc("tools/call", { name: "create_conversation", arguments: { title: "MCP smoke test - safe to delete" } });
    assert(!created.isError && created.structuredContent?.conversation?.id, "create_conversation failed.");
    console.log("PASS create_conversation (" + created.structuredContent.conversation.id + ")");
    console.log("NOTE: Delete the disposable conversation manually; this tool intentionally does not delete conversations.");
  } else {
    console.log("SKIP write test (set MCP_SMOKE_WRITE=1 to create a disposable empty conversation)");
  }
} catch (error) {
  console.error("FAIL", error.message);
  process.exitCode = 1;
}
