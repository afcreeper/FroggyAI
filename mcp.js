// FroggyAI MCP server — Streamable HTTP transport for public, account, and authorized GitHub tools.

import { redactSecrets } from "./plugins/github/client.js";
import { GITHUB_TOOLS, GITHUB_TOOL_SCHEMAS } from "./plugins/github/tools.js";
import { BROWSER_TOOLS, BROWSER_TOOL_SCHEMAS } from "./plugins/browser/index.js";

const SERVER_INFO = { name: "froggyai-mcp", version: "1.1.0" };
const PROTOCOL_VERSIONS = ["2025-03-26", "2025-06-18", "2025-11-25"];
const CHAT_LIMIT = 5;
const CHAT_WINDOW_MS = 10 * 60 * 1000;
const MAX_BODY_BYTES = 32 * 1024;

function jsonRpc(id, result) {
  return { jsonrpc: "2.0", id, result };
}

function jsonRpcError(id, code, message, data) {
  const error = { code, message };
  if (data !== undefined) error.data = data;
  return { jsonrpc: "2.0", id, error };
}

function response(payload, status = 200) {
  return new Response(payload === null ? null : JSON.stringify(payload), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  });
}

function textResult(text, structuredContent, isError = false) {
  return {
    content: [{ type: "text", text: String(text) }],
    ...(structuredContent ? { structuredContent } : {}),
    ...(isError ? { isError: true } : {}),
  };
}

function toolDefinitions() {
  return [
    ...BROWSER_TOOLS.map((tool) => ({
      name: tool.name,
      title: tool.name.replace(/_/g, " "),
      description: tool.description,
      inputSchema: BROWSER_TOOL_SCHEMAS[tool.name],
    })),
    ...GITHUB_TOOLS.map((tool) => ({
      name: tool.name,
      title: tool.name.replace(/_/g, " "),
      description: tool.description + " Requires an authorized Connected Apps token with the appropriate GitHub scope. Repository allowlists and Allow / Deny action policies are enforced; permitted writes execute without manual approval.",
      inputSchema: GITHUB_TOOL_SCHEMAS[tool.name],
    })),
    {
      name: "froggyai_status",
      title: "FroggyAI service status",
      description: "Check FroggyAI service availability and configured chat backend. Does not reveal account data.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
    },
    {
      name: "froggyai_chat",
      title: "Chat with FroggyAI",
      description: "Send a message to FroggyAI and receive a reply. This is stateless public chat: it does not read or save account memories or chat history. Requests are rate-limited.",
      inputSchema: {
        type: "object",
        properties: {
          message: {
            type: "string",
            minLength: 1,
            maxLength: 2000,
            description: "The message to send to FroggyAI.",
          },
        },
        required: ["message"],
        additionalProperties: false,
      },
    },
    {
      name: "get_me",
      title: "Get connected account",
      description: "Read the identity of the FroggyAI account that authorized this connection. Requires chats:read.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
    },
    {
      name: "list_conversations",
      title: "List conversations",
      description: "List conversations belonging only to the account that authorized this connection. Requires chats:read.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
    },
    {
      name: "get_conversation",
      title: "Read a conversation",
      description: "Read a conversation owned by the account that authorized this connection. Requires chats:read.",
      inputSchema: { type: "object", properties: { conversation_id: { type: "string", minLength: 1, maxLength: 128 } }, required: ["conversation_id"], additionalProperties: false },
    },
    {
      name: "create_conversation",
      title: "Create a conversation",
      description: "Create an empty conversation in the authorized account. Requires chats:write.",
      inputSchema: { type: "object", properties: { title: { type: "string", maxLength: 120 } }, additionalProperties: false },
    },
    {
      name: "rename_conversation",
      title: "Rename a conversation",
      description: "Rename a conversation owned by the authorized account. Requires chats:write.",
      inputSchema: { type: "object", properties: { conversation_id: { type: "string", minLength: 1, maxLength: 128 }, title: { type: "string", minLength: 1, maxLength: 120 } }, required: ["conversation_id", "title"], additionalProperties: false },
    },
  ];
}

async function allowChatRequest(db, request) {
  if (!db) return { ok: false, status: 503, message: "FroggyAI chat is temporarily unavailable." };
  const ip = request.headers.get("cf-connecting-ip") ||
    (request.headers.get("x-forwarded-for") || "").split(",")[0].trim() ||
    "unknown";
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(ip));
  const key = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
  const now = Date.now();
  const resetAt = now + CHAT_WINDOW_MS;
  await db.prepare(`
    CREATE TABLE IF NOT EXISTS mcp_rate_limits (
      ip_hash TEXT PRIMARY KEY,
      request_count INTEGER NOT NULL DEFAULT 0,
      reset_at_ms INTEGER NOT NULL
    )
  `).run();
  const row = await db.prepare(`
    INSERT INTO mcp_rate_limits (ip_hash, request_count, reset_at_ms)
    VALUES (?, 1, ?)
    ON CONFLICT(ip_hash) DO UPDATE SET
      request_count = CASE WHEN mcp_rate_limits.reset_at_ms <= ? THEN 1 ELSE mcp_rate_limits.request_count + 1 END,
      reset_at_ms = CASE WHEN mcp_rate_limits.reset_at_ms <= ? THEN ? ELSE mcp_rate_limits.reset_at_ms END
    RETURNING request_count, reset_at_ms
  `).bind(key, resetAt, now, now, resetAt).first();
  if (Number(row?.request_count || 0) > CHAT_LIMIT) {
    return {
      ok: false,
      status: 429,
      message: "Chat rate limit reached. Please wait before trying again.",
      retryAfter: Math.max(1, Math.ceil((Number(row.reset_at_ms) - now) / 1000)),
    };
  }
  return { ok: true };
}

export async function handleMcpRequest(request, env, handlers = {}) {
  if (request.method !== "POST") {
    return new Response("Method not allowed", {
      status: 405,
      headers: { allow: "POST", "cache-control": "no-store" },
    });
  }

  const contentType = request.headers.get("content-type") || "";
  if (!contentType.toLowerCase().includes("application/json")) {
    return response(jsonRpcError(null, -32700, "Content-Type must be application/json."), 415);
  }

  const declaredLength = Number(request.headers.get("content-length") || 0);
  if (declaredLength > MAX_BODY_BYTES) {
    return response(jsonRpcError(null, -32600, "Request body is too large."), 413);
  }

  let body;
  try {
    const raw = await request.text();
    if (new TextEncoder().encode(raw).byteLength > MAX_BODY_BYTES) {
      return response(jsonRpcError(null, -32600, "Request body is too large."), 413);
    }
    body = JSON.parse(raw);
  } catch (_error) {
    return response(jsonRpcError(null, -32700, "Parse error."), 400);
  }

  if (!body || typeof body !== "object" || Array.isArray(body) || body.jsonrpc !== "2.0" ||
      typeof body.method !== "string" || (body.id !== undefined &&
      !(typeof body.id === "string" || (typeof body.id === "number" && Number.isFinite(body.id))))) {
    return response(jsonRpcError(body?.id ?? null, -32600, "Invalid Request."), 400);
  }

  const hasId = Object.prototype.hasOwnProperty.call(body, "id");
  const id = hasId ? body.id : null;
  const params = body.params && typeof body.params === "object" && !Array.isArray(body.params)
    ? body.params : {};

  // MCP notifications do not receive JSON-RPC responses.
  if (!hasId) {
    if (body.method === "notifications/initialized" || body.method.startsWith("notifications/")) {
      return new Response(null, { status: 202, headers: { "cache-control": "no-store" } });
    }
    return response(jsonRpcError(null, -32600, "A request ID is required."), 400);
  }

  if (body.method === "initialize") {
    const requested = String(params.protocolVersion || "");
    const protocolVersion = PROTOCOL_VERSIONS.includes(requested) ? requested : "2025-03-26";
    return response(jsonRpc(id, {
      protocolVersion,
      capabilities: { tools: { listChanged: false } },
      serverInfo: SERVER_INFO,
      instructions: "Public status and stateless chat are available without account access. Account tools require a Connected Apps bearer token authorized by the account owner; read and write scopes are enforced separately.",
    }));
  }

  if (body.method === "ping") return response(jsonRpc(id, {}));

  if (body.method === "tools/list") {
    return response(jsonRpc(id, { tools: toolDefinitions() }));
  }

  if (body.method === "tools/call") {
    const name = String(params.name || "");
    const args = params.arguments && typeof params.arguments === "object" && !Array.isArray(params.arguments)
      ? params.arguments : {};

    if (name === "froggyai_status") {
      const status = {
        online: true,
        service: "FroggyAI",
        chatBackendConfigured: Boolean(env.FCT_API_URL || env.DEEPSEEK_INFERENCE_URL || env.AI),
        memoryDatabaseConfigured: Boolean(env.DB),
        chatMode: "stateless-public",
      };
      return response(jsonRpc(id, textResult(
        "FroggyAI is online. Chat backend configured: " + (status.chatBackendConfigured ? "yes" : "no") + ".",
        status
      )));
    }

    if (name === "froggyai_chat") {
      const message = typeof args.message === "string" ? args.message.trim() : "";
      if (!message || message.length > 2000 || Object.keys(args).some((key) => key !== "message")) {
        return response(jsonRpcError(id, -32602, "Provide one message between 1 and 2,000 characters."));
      }
      if (typeof handlers.chat !== "function") {
        return response(jsonRpc(id, textResult("FroggyAI chat is not available right now.", { error: "chat_unavailable" }, true)));
      }

      try {
        const limit = await allowChatRequest(env.DB, request);
        if (!limit.ok) {
          const result = textResult(limit.message, {
            error: limit.status === 429 ? "rate_limited" : "unavailable",
            ...(limit.retryAfter ? { retryAfterSeconds: limit.retryAfter } : {}),
          }, true);
          const headers = limit.retryAfter ? { "retry-after": String(limit.retryAfter) } : {};
          return new Response(JSON.stringify(jsonRpc(id, result)), {
            status: 200,
            headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers },
          });
        }

        const reply = await handlers.chat(message);
        return response(jsonRpc(id, textResult(reply, { reply })));
      } catch (_error) {
        return response(jsonRpc(id, textResult(
          "FroggyAI could not complete that message. Please try again later.",
          { error: "chat_failed" },
          true
        )));
      }
    }

    if (name.startsWith("browser_")) {
      if (typeof handlers.browser !== "function") return response(jsonRpc(id, textResult("Browser tools are unavailable.", { error: "browser_unavailable" }, true)));
      try {
        const result = await handlers.browser(name, args);
        const safeResult = redactSecrets(result || {});
        if (!result || result.ok === false) return response(jsonRpc(id, textResult(safeResult.message || "Browser request failed.", safeResult, true)));
        return response(jsonRpc(id, textResult(safeResult.message || "Browser request completed.", safeResult.data || {})));
      } catch (err) {
        const safeMessage = redactSecrets(err?.message || "Browser request failed.");
        return response(jsonRpc(id, textResult(safeMessage, { error: "browser_request_failed" }, true)));
      }
    }

    if (name.startsWith("github_")) {
      if (typeof handlers.github !== "function") return response(jsonRpc(id, textResult("GitHub tools are unavailable.", { error: "github_unavailable" }, true)));
      try {
        const result = await handlers.github(request, { tool_name: name, arguments: args });
        const safeResult = redactSecrets(result || {});
        if (!result || result.ok === false) {
          return response(jsonRpc(id, textResult(
            safeResult.message || safeResult.error || "GitHub tool request failed.",
            Object.keys(safeResult).length ? safeResult : { error: "github_request_failed" },
            true
          )));
        }
        return response(jsonRpc(id, textResult(safeResult.message || "GitHub tool request completed.", safeResult)));
      } catch (err) {
        const safeMessage = redactSecrets(err?.message || "GitHub tool request failed.");
        return response(jsonRpc(id, textResult(safeMessage, { error: "github_request_failed" }, true)));
      }
    }

    const accountTools = new Set(["get_me", "list_conversations", "get_conversation", "create_conversation", "rename_conversation"]);
    if (accountTools.has(name)) {
      if (typeof handlers.account !== "function") {
        return response(jsonRpc(id, textResult("Connected account tools are unavailable.", { error: "account_tools_unavailable" }, true)));
      }
      try {
        const result = await handlers.account(request, name, args);
        const safeResult = redactSecrets(result || {});
        if (!result || result.ok === false) {
          return response(jsonRpc(id, textResult(safeResult.message || safeResult.error || "The account request could not be completed.", { error: safeResult.error || "account_request_failed" }, true)));
        }
        return response(jsonRpc(id, textResult(safeResult.message || "Account operation completed.", safeResult.data || {})));
      } catch (err) {
        const safeMessage = redactSecrets(err?.message || "The account request could not be completed.");
        return response(jsonRpc(id, textResult(safeMessage, { error: "account_request_failed" }, true)));
      }
    }

    return response(jsonRpcError(id, -32602, "Unknown tool: " + name));
  }

  return response(jsonRpcError(id, -32601, "Method not found: " + body.method));
}
