import { createServer } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { requestWorkdayDecision } from "./gemini-boss.js";

function authorized(request, expectedToken) {
  if (!expectedToken) return false;
  const value = request.headers.authorization || "";
  const match = /^Bearer ([^\s]+)$/.exec(value);
  if (!match) return false;
  const actual = Buffer.from(match[1]);
  const expected = Buffer.from(expectedToken);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function json(response, status, body) {
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store"
  });
  response.end(JSON.stringify(body));
}

async function readJson(request, maxBytes = 4096) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > maxBytes) throw Object.assign(new Error("Request body too large."), { status: 413 });
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch { throw Object.assign(new Error("Request body must be valid JSON."), { status: 400 }); }
}

export function createCompanyServer(env = process.env, dependencies = {}) {
  const decide = dependencies.decide || requestWorkdayDecision;
  return createServer(async (request, response) => {
    const url = new URL(request.url || "/", "http://localhost");
    if (request.method === "GET" && url.pathname === "/healthz") {
      return json(response, 200, { status: "ok", service: "froggyai-company-runtime", orchestration: "not_connected" });
    }
    if (request.method !== "POST" || url.pathname !== "/api/company/wakeup") {
      return json(response, 404, { error: "Not found." });
    }
    if (!authorized(request, env.COMPANY_WORKFLOW_TOKEN)) {
      return json(response, 401, { error: "Unauthorized." });
    }
    try {
      const body = await readJson(request);
      if (body?.trigger !== "scheduled" || body?.source !== "github-actions" || body?.include_weekends !== true) {
        return json(response, 400, { error: "Invalid wake-up trigger." });
      }
      // Never report a successful start until durable state and the orchestrator are wired.
      if (!env.COMPANY_STATE_API_URL || !env.COMPANY_STATE_API_TOKEN) {
        return json(response, 503, { error: "Company durable state API is not configured; no workday was started." });
      }
      if (!env.GEMINI_API_KEY) {
        return json(response, 503, { error: "Gemini is not configured; no workday was started." });
      }
      const result = await decide({
        apiKey: env.GEMINI_API_KEY,
        model: env.GEMINI_MODEL,
        date: new Date()
      });
      // A Gemini decision is not enough: a future durable orchestrator must persist it and
      // create an idempotent session before the workflow can receive approved/denied.
      return json(response, 503, {
        error: "Gemini decision adapter is available, but durable session orchestration is not implemented. No agents were changed.",
        decision_preview: result.decision
      });
    } catch (error) {
      return json(response, error.status || 502, { error: error.message || "Company request failed." });
    }
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const port = Number(process.env.PORT || 10000);
  const server = createCompanyServer();
  server.listen(port, "0.0.0.0", () => {
    console.log(`FroggyAI Company API listening on port ${port}`);
  });
}
