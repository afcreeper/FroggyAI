import { createServer } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { pathToFileURL } from "node:url";
import { requestTodReply, requestWorkdayDecision } from "./gemini-boss.js";
import { createCompanyStateClient } from "./state-client.js";
import { runWakeSequence } from "./wake-orchestrator.js";

function authorized(request, expectedToken) {
  if (!expectedToken) return false;
  const value = request.headers.authorization || "";
  const match = /^Bearer (\S+)$/.exec(value);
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
    if (request.method !== "POST" || !["/api/company/wakeup", "/api/company/gemini-check", "/api/company/tod-chat"].includes(url.pathname)) {
      return json(response, 404, { error: "Not found." });
    }
    if (!authorized(request, env.COMPANY_WORKFLOW_TOKEN)) {
      return json(response, 401, { error: "Unauthorized." });
    }
    try {
      let requestBody;
      if (url.pathname === "/api/company/wakeup") {
        requestBody = await readJson(request);
        if (requestBody?.trigger !== "scheduled" || requestBody?.source !== "github-actions" || requestBody?.include_weekends !== true) {
          return json(response, 400, { error: "Invalid wake-up trigger." });
        }
      } else if (url.pathname === "/api/company/tod-chat") {
        requestBody = await readJson(request);
        if (typeof requestBody?.message !== "string" || !requestBody.message.trim()) {
          return json(response, 400, { error: "Tod test chat requires a non-empty message." });
        }
      }
      if (!env.GEMINI_API_KEY?.trim()) {
        return json(response, 503, { error: "GEMINI_API_KEY is missing from the Render service environment." });
      }

      // Test conversation with Tod; this route never activates agents or changes workday state.
      if (url.pathname === "/api/company/tod-chat") {
        const body = requestBody;
        const reply = await (dependencies.chat || requestTodReply)({
          apiKey: env.GEMINI_API_KEY,
          model: env.GEMINI_MODEL,
          message: body?.message,
          history: body?.history || []
        });
        return json(response, 200, {
          status: "ok",
          boss: "Tod",
          provider: "Gemini",
          reply,
          agents_changed: false
        });
      }

      // This authenticated diagnostic verifies the Gemini credential without changing agent state.
      if (url.pathname === "/api/company/gemini-check") {
        const result = await decide({
          apiKey: env.GEMINI_API_KEY,
          model: env.GEMINI_MODEL,
          date: new Date()
        });
        return json(response, 200, {
          status: "connected",
          boss: "Tod",
          provider: "Gemini",
          model: env.GEMINI_MODEL || "gemini-2.5-flash",
          decision_preview: result.decision,
          reason: result.reason,
          agents_changed: false
        });
      }

      const body = requestBody;
      if (!env.COMPANY_STATE_API_URL || !env.COMPANY_STATE_API_TOKEN) {
        return json(response, 503, { error: "Company durable state API is not configured; no workday was started." });
      }
      const state = dependencies.state || createCompanyStateClient({
        baseUrl: env.COMPANY_STATE_API_URL,
        token: env.COMPANY_STATE_API_TOKEN
      });
      const result = await runWakeSequence({
        state,
        date: new Date(),
        timeZone: "Asia/Kolkata",
        decide: ({ date, timeZone }) => decide({
          apiKey: env.GEMINI_API_KEY,
          model: env.GEMINI_MODEL,
          date,
          timezone: timeZone
        })
      });
      return json(response, 200, {
        status: result.status,
        workday_id: result.workdayId,
        reason: result.reason,
        agents_changed: result.agentsChanged
      });
    } catch (error) {
      return json(response, error.status || 502, { error: error.message || "Company request failed." });
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.PORT || 10000);
  const server = createCompanyServer();
  server.listen(port, "0.0.0.0", () => {
    console.log(`The Pond API listening on port ${port}`);
  });
}
