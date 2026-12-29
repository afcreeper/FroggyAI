// User-configured remote MCP servers. Custom servers are unofficial by default.
const MAX_SERVERS = 20;
const MAX_TOOLS = 80;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
}
function randomId() {
  const bytes = new Uint8Array(4); crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}
function validEndpoint(value) {
  let url;
  try { url = new URL(String(value || "").trim()); } catch (_e) { return null; }
  if (url.protocol !== "https:" || url.username || url.password || url.hash || url.search) return null;
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!host || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") ||
      host.endsWith(".internal") || host === "metadata.google.internal" ||
      /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) || host.includes(":")) return null;
  return url;
}
async function cryptoKey(env) {
  const raw = String(env.MCP_ENCRYPTION_KEY || "");
  if (!raw) throw new Error("MCP_ENCRYPTION_KEY is required to store authentication credentials.");
  let bytes;
  try { bytes = Uint8Array.from(atob(raw), (c) => c.charCodeAt(0)); } catch (_e) { throw new Error("MCP_ENCRYPTION_KEY must be a base64-encoded 32-byte key."); }
  if (bytes.length !== 32) throw new Error("MCP_ENCRYPTION_KEY must be a base64-encoded 32-byte key.");
  return crypto.subtle.importKey("raw", bytes, "AES-GCM", false, ["encrypt", "decrypt"]);
}
async function encryptToken(env, token) {
  if (!token) return "";
  const key = await cryptoKey(env), iv = crypto.getRandomValues(new Uint8Array(12));
  const encrypted = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, encoder.encode(token));
  const packed = new Uint8Array(iv.length + encrypted.byteLength); packed.set(iv); packed.set(new Uint8Array(encrypted), iv.length);
  return btoa(String.fromCharCode(...packed));
}
async function decryptToken(env, packed) {
  if (!packed) return "";
  const key = await cryptoKey(env), bytes = Uint8Array.from(atob(packed), (c) => c.charCodeAt(0));
  const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: bytes.slice(0, 12) }, key, bytes.slice(12));
  return decoder.decode(plain);
}
async function ensureSchema(db) {
  if (!db) throw new Error("D1 database binding is required for custom MCP connections.");
  await db.prepare(`CREATE TABLE IF NOT EXISTS custom_mcp_servers (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, endpoint TEXT NOT NULL,
    token_cipher TEXT NOT NULL DEFAULT '', enabled INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`).run();
}
function parseRpcResponse(text, contentType) {
  if (contentType.includes("application/json")) return JSON.parse(text);
  const records = text.split(/\r?\n/).filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trim()).filter(Boolean);
  for (let i = records.length - 1; i >= 0; i--) { try { return JSON.parse(records[i]); } catch (_e) {} }
  throw new Error("The MCP server returned an unsupported response. Expected JSON or Streamable HTTP SSE.");
}
async function rpc(env, server, method, params = {}, token = "", sessionId = "") {
  const headers = { "content-type": "application/json", accept: "application/json, text/event-stream" };
  if (token) headers.authorization = "Bearer " + token;
  if (sessionId) headers["mcp-session-id"] = sessionId;
  const response = await fetch(server.endpoint, {
    method: "POST", redirect: "manual", signal: AbortSignal.timeout(12000), headers,
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })
  });
  if (response.status >= 300 && response.status < 400) throw new Error("MCP redirects are not followed. Use the final HTTPS endpoint.");
  if (!response.ok) throw new Error("MCP server returned HTTP " + response.status + ".");
  const payload = parseRpcResponse(await response.text(), response.headers.get("content-type") || "");
  if (payload.error) throw new Error(String(payload.error.message || "MCP request failed."));
  return { ...(payload.result || {}), __sessionId: response.headers.get("mcp-session-id") || sessionId };
}
async function rpcNotification(server, token, sessionId) {
  const headers = { "content-type": "application/json", accept: "application/json, text/event-stream" };
  if (token) headers.authorization = "Bearer " + token;
  if (sessionId) headers["mcp-session-id"] = sessionId;
  const response = await fetch(server.endpoint, { method: "POST", redirect: "manual", signal: AbortSignal.timeout(12000), headers, body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} }) });
  if (response.status >= 300 && response.status < 400) throw new Error("MCP redirects are not followed. Use the final HTTPS endpoint.");
  if (!response.ok && response.status !== 202) throw new Error("MCP initialization notification failed (HTTP " + response.status + ").");
}
async function initializeAndCall(env, server, method, params = {}, token = "") {
  const init = await rpc(env, server, "initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "FroggyAI", version: "1.0.0" } }, token);
  await rpcNotification(server, token, init.__sessionId);
  return rpc(env, server, method, params, token, init.__sessionId);
}
async function getRows(env) {
  await ensureSchema(env.DB);
  const { results = [] } = await env.DB.prepare("SELECT id,name,endpoint,token_cipher,enabled,created_at,updated_at FROM custom_mcp_servers ORDER BY created_at DESC").all();
  return results;
}
export async function listCustomMcpServers(env) {
  return (await getRows(env)).map(({ token_cipher, ...row }) => ({ ...row, enabled: Boolean(row.enabled), unofficial: true, hasCredential: Boolean(token_cipher) }));
}
function compactSchema(schema, depth = 0) {
  if (!schema || typeof schema !== "object" || Array.isArray(schema) || depth > 5) return { type: "object", properties: {} };
  const out = {};
  if (typeof schema.type === "string") out.type = schema.type;
  if (Array.isArray(schema.required)) out.required = schema.required.filter((x) => typeof x === "string").slice(0, 80);
  if (typeof schema.additionalProperties === "boolean") out.additionalProperties = schema.additionalProperties;
  if (schema.properties && typeof schema.properties === "object" && !Array.isArray(schema.properties)) {
    out.properties = {};
    for (const [key, value] of Object.entries(schema.properties).slice(0, 80)) {
      if (/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(key)) out.properties[key] = compactSchema(value, depth + 1);
    }
  }
  if (schema.items && typeof schema.items === "object") out.items = compactSchema(schema.items, depth + 1);
  if (Array.isArray(schema.enum)) out.enum = schema.enum.slice(0, 40).filter((x) => ["string", "number", "boolean"].includes(typeof x));
  return out;
}
async function toolsForServer(env, row) {
  if (!row.enabled) return [];
  const token = await decryptToken(env, row.token_cipher);
  const result = await initializeAndCall(env, row, "tools/list", {}, token);
  return (Array.isArray(result.tools) ? result.tools : []).slice(0, MAX_TOOLS).map((tool) => ({
    alias: "custom_" + row.id + "_" + String(tool.name || "").replace(/[^A-Za-z0-9_]/g, "_"),
    remoteName: String(tool.name || ""),
    serverId: row.id,
    serverName: row.name,
    description: String(tool.description || tool.title || tool.name || "").replace(/[\\u0000-\\u001f\\u007f]/g, " ").slice(0, 500),
    inputSchema: compactSchema(tool.inputSchema)
  })).filter((tool) => tool.remoteName && /^[A-Za-z0-9_-]{1,128}$/.test(tool.remoteName));
}
export async function getCustomMcpTools(env) {
  const tools = [];
  let rows = [];
  try { rows = await getRows(env); } catch (_e) { return tools; }
  const active = rows.filter((item) => item.enabled).slice(0, MAX_SERVERS);
  const discovered = await Promise.all(active.map(async (row) => {
    try { return await toolsForServer(env, row); } catch (_e) { return []; }
  }));
  for (const serverTools of discovered) tools.push(...serverTools);
  return tools.slice(0, MAX_TOOLS);
}
export async function callCustomMcpTool(env, alias, args) {
  const match = String(alias || "").match(/^custom_([a-f0-9]{8})_([A-Za-z0-9_]+)$/);
  if (!match) return { ok: false, error: "unknown_custom_mcp_tool", message: "Unknown custom MCP tool." };
  const rows = await getRows(env), row = rows.find((item) => item.id === match[1] && item.enabled);
  if (!row) return { ok: false, error: "custom_mcp_disabled", message: "The custom MCP server is missing or disabled." };
  try {
    const tools = await toolsForServer(env, row), tool = tools.find((item) => item.alias === alias);
    if (!tool) return { ok: false, error: "tool_unavailable", message: "The custom MCP tool is no longer available. Refresh the connection's tool list." };
    const token = await decryptToken(env, row.token_cipher);
    const result = await initializeAndCall(env, row, "tools/call", { name: tool.remoteName, arguments: args || {} }, token);
    return { ok: !result.isError, serverName: row.name, toolName: tool.remoteName, result, message: result.content?.[0]?.text || "Custom MCP tool completed." };
  } catch (error) {
    return { ok: false, error: "custom_mcp_call_failed", message: String(error.message || "Custom MCP request failed.").slice(0, 500) };
  }
}
export async function handleCustomMcpRequest(request, env, url, auth) {
  if (!auth || auth.mode === "guest") return json({ error: "Workspace owner access is required to manage custom MCP servers." }, 403);
  if (auth?.mode === "user") {
    const ownerEmail = String(env.WORKSPACE_OWNER_EMAIL || "").trim().toLowerCase();
    const email = String(auth.user?.email || "").trim().toLowerCase();
    if (String(auth.user?.role || "").toLowerCase() !== "owner" && (!ownerEmail || email !== ownerEmail)) return json({ error: "Workspace owner access is required to manage custom MCP servers." }, 403);
  }
  try {
    const path = url.pathname;
    if (path === "/api/mcp/servers" && request.method === "GET") return json({ servers: await listCustomMcpServers(env) });
    if (path === "/api/mcp/servers" && request.method === "POST") {
      const data = await request.json().catch(() => ({}));
      const name = typeof data.name === "string" ? data.name.trim().slice(0, 64) : "";
      const endpoint = validEndpoint(data.endpoint);
      const token = typeof data.token === "string" ? data.token.trim() : "";
      if (!name || !endpoint || token.length > 4096) return json({ error: "Provide a name, a valid public HTTPS endpoint, and a credential no longer than 4,096 characters." }, 400);
      const rows = await getRows(env); if (rows.length >= MAX_SERVERS) return json({ error: "The custom MCP server limit has been reached." }, 400);
      const id = randomId(), tokenCipher = await encryptToken(env, token);
      const server = { id, name, endpoint: endpoint.toString(), token_cipher: tokenCipher, enabled: 1 };
      const discovered = await initializeAndCall(env, server, "tools/list", {}, token);
      const tools = Array.isArray(discovered.tools) ? discovered.tools.slice(0, MAX_TOOLS) : [];
      if (!tools.length) return json({ error: "The server connected but did not expose any tools." }, 400);
      await env.DB.prepare("INSERT INTO custom_mcp_servers (id,name,endpoint,token_cipher,enabled) VALUES(?,?,?,?,1)").bind(id, name, endpoint.toString(), tokenCipher).run();
      return json({ server: { id, name, endpoint: endpoint.toString(), enabled: true, unofficial: true, hasCredential: Boolean(tokenCipher), toolCount: tools.length }, tools: tools.map((t) => ({ name: String(t.name || ""), description: String(t.description || "").slice(0, 300) })) }, 201);
    }
    const toolsMatch = path.match(/^\/api\/mcp\/servers\/([a-f0-9]{8})\/tools$/);
    if (toolsMatch && request.method === "GET") {
      const rows = await getRows(env), row = rows.find((entry) => entry.id === toolsMatch[1]);
      if (!row) return json({ error: "Custom MCP server not found." }, 404);
      const tools = await toolsForServer(env, row);
      return json({ tools: tools.map(({ alias, remoteName, description, inputSchema }) => ({ alias, name: remoteName, description, inputSchema })) });
    }
    const item = path.match(/^\/api\/mcp\/servers\/([a-f0-9]{8})$/);
    if (item && request.method === "PATCH") {
      const data = await request.json().catch(() => ({}));
      if (typeof data.enabled !== "boolean") return json({ error: "Provide boolean enabled." }, 400);
      await ensureSchema(env.DB);
      const result = await env.DB.prepare("UPDATE custom_mcp_servers SET enabled=?,updated_at=CURRENT_TIMESTAMP WHERE id=?").bind(data.enabled ? 1 : 0, item[1]).run();
      if (!result?.meta?.changes) return json({ error: "Custom MCP server not found." }, 404);
      return json({ updated: true, enabled: data.enabled });
    }
    if (item && request.method === "DELETE") {
      await ensureSchema(env.DB);
      const result = await env.DB.prepare("DELETE FROM custom_mcp_servers WHERE id=?").bind(item[1]).run();
      if (!result?.meta?.changes) return json({ error: "Custom MCP server not found." }, 404);
      return json({ deleted: true });
    }
    return json({ error: "Custom MCP route not found." }, 404);
  } catch (error) { return json({ error: String(error.message || "Custom MCP request failed.").slice(0, 500) }, 502); }
}
