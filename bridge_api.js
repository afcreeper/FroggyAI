// Small REST adapter for FroggyAI's existing public MCP tools.
// This intentionally exposes only status and stateless chat; private account
// and GitHub tools remain available only through the existing MCP authorization flow.

const MAX_BODY_BYTES = 12 * 1024;

function json(data, status = 200, request, env) {
  const headers = {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  };
  if (typeof env?.BRIDGE_CORS_ORIGIN === "string" && env.BRIDGE_CORS_ORIGIN.trim()) {
    headers["access-control-allow-origin"] = env.BRIDGE_CORS_ORIGIN.trim();
    headers.vary = "Origin";
  }
  return new Response(JSON.stringify(data), { status, headers });
}

async function callPublicMcp(request, tool, args = {}) {
  const endpoint = new URL("/mcp", request.url);
  const response = await fetch(new Request(endpoint, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: crypto.randomUUID(),
      method: "tools/call",
      params: { name: tool, arguments: args },
    }),
  }));
  const payload = await response.json().catch(() => null);
  if (!response.ok || !payload || payload.error) {
    throw new Error(payload?.error?.message || "FroggyAI MCP request failed.");
  }
  const result = payload.result || {};
  if (result.isError) {
    throw new Error(result.content?.[0]?.text || "FroggyAI tool returned an error.");
  }
  return result.structuredContent || result;
}

export async function handleBridgeRequest(request, env, url) {
  if (url.pathname === "/api/bridge/openapi.json" && request.method === "GET") {
    return json({
      openapi: "3.1.0",
      info: { title: "FroggyAI REST Bridge", version: "1.1.0", description: "REST adapter for public status, stateless chat, and public webpage screenshots." },
      servers: [{ url: url.origin }],
      paths: {
        "/api/bridge/status": {
          get: {
            operationId: "getFroggyAIStatus",
            summary: "Get FroggyAI service status",
            responses: { "200": { description: "Service status" } },
          },
        },
        "/api/bridge/screenshot": {
          post: {
            operationId: "captureFroggyAIWebpageScreenshot",
            summary: "Capture a screenshot of a public webpage",
            requestBody: { required: true, content: { "application/json": { schema: {
              type: "object", additionalProperties: false,
              properties: { url: { type: "string", format: "uri", minLength: 8, maxLength: 2048 } },
              required: ["url"]
            } } } },
            responses: {
              "200": { description: "Screenshot captured; screenshot data returned by the browser tool." },
              "400": { description: "Invalid request or URL" },
              "502": { description: "Browser capture failed" }
            }
          }
        },
        "/api/bridge/chat": {
          post: {
            operationId: "chatWithFroggyAI",
            summary: "Send a stateless message to FroggyAI",
            requestBody: {
              required: true,
              content: { "application/json": { schema: {
                type: "object", additionalProperties: false,
                properties: { message: { type: "string", minLength: 1, maxLength: 2000 } },
                required: ["message"],
              } } },
            },
            responses: {
              "200": { description: "FroggyAI reply" },
              "400": { description: "Invalid message" },
              "429": { description: "Rate limit reached" },
            },
          },
        },
      },
    }, 200, request, env);
  }

  if (url.pathname === "/api/bridge/status" && request.method === "GET") {
    try {
      const result = await callPublicMcp(request, "froggyai_status");
      return json(result, 200, request, env);
    } catch (error) {
      return json({ error: String(error.message || "Status unavailable.").slice(0, 300) }, 502, request, env);
    }
  }

  if (url.pathname === "/api/bridge/screenshot" && request.method === "POST") {
    const declaredLength = Number(request.headers.get("content-length") || 0);
    if (declaredLength > MAX_BODY_BYTES) return json({ error: "Request body is too large." }, 413, request, env);
    let body;
    try {
      const raw = await request.text();
      if (new TextEncoder().encode(raw).byteLength > MAX_BODY_BYTES) return json({ error: "Request body is too large." }, 413, request, env);
      body = JSON.parse(raw);
    } catch {
      return json({ error: "Provide a valid JSON request body." }, 400, request, env);
    }
    const pageUrl = typeof body?.url === "string" ? body.url.trim() : "";
    if (!pageUrl || Object.keys(body || {}).some((key) => key !== "url")) {
      return json({ error: "Provide only a public webpage URL." }, 400, request, env);
    }
    try {
      const result = await callPublicMcp(request, "browser_screenshot", { url: pageUrl });
      return json(result, 200, request, env);
    } catch (error) {
      return json({ error: String(error.message || "Screenshot capture failed.").slice(0, 300) }, 502, request, env);
    }
  }

  if (url.pathname === "/api/bridge/chat" && request.method === "POST") {
    const declaredLength = Number(request.headers.get("content-length") || 0);
    if (declaredLength > MAX_BODY_BYTES) return json({ error: "Request body is too large." }, 413, request, env);
    let body;
    try {
      const raw = await request.text();
      if (new TextEncoder().encode(raw).byteLength > MAX_BODY_BYTES) return json({ error: "Request body is too large." }, 413, request, env);
      body = JSON.parse(raw);
    } catch {
      return json({ error: "Provide a valid JSON request body." }, 400, request, env);
    }
    const message = typeof body?.message === "string" ? body.message.trim() : "";
    if (!message || message.length > 2000 || Object.keys(body || {}).some((key) => key !== "message")) {
      return json({ error: "Provide one message between 1 and 2,000 characters." }, 400, request, env);
    }
    try {
      const result = await callPublicMcp(request, "froggyai_chat", { message });
      return json({ reply: result.reply || result.content?.[0]?.text || "" }, 200, request, env);
    } catch (error) {
      const messageText = String(error.message || "FroggyAI chat failed.").slice(0, 300);
      const status = /rate limit/i.test(messageText) ? 429 : 502;
      return json({ error: messageText }, status, request, env);
    }
  }

  return json({ error: "Bridge route not found." }, 404, request, env);
}
