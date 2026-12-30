import test from "node:test";
import assert from "node:assert/strict";
import { createCompanyServer } from "../src/server.js";

async function withServer(env, dependencies, run) {
  const server = createCompanyServer(env, dependencies);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  try { await run(`http://127.0.0.1:${address.port}`); }
  finally { await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())); }
}

test("health endpoint reports orchestration is not connected", async () => {
  await withServer({}, {}, async (base) => {
    const response = await fetch(base + "/healthz");
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      status: "ok",
      service: "froggyai-company-runtime",
      orchestration: "not_connected",
      gemini_configured: false,
      state_api_configured: false,
      logs_archive_configured: false
    });
  });
});

test("wake-up endpoint rejects missing bearer token", async () => {
  await withServer({ COMPANY_WORKFLOW_TOKEN: "secret" }, {}, async (base) => {
    const response = await fetch(base + "/api/company/wakeup", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ trigger: "scheduled", source: "github-actions", include_weekends: true })
    });
    assert.equal(response.status, 401);
  });
});

test("Gemini check calls Tod's provider adapter and never changes agents", async () => {
  let received;
  await withServer({ COMPANY_WORKFLOW_TOKEN: "secret", GEMINI_API_KEY: "test-key" }, {
    decide: async (args) => {
      received = args;
      return { decision: "approved", reason: "Ready for today's work." };
    }
  }, async (base) => {
    const response = await fetch(base + "/api/company/gemini-check", {
      method: "POST",
      headers: { authorization: "Bearer secret" }
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      status: "connected",
      boss: "Tod",
      provider: "Gemini",
      model: "gemini-2.5-flash",
      decision_preview: "approved",
      reason: "Ready for today's work.",
      agents_changed: false
    });
    assert.equal(received.apiKey, "test-key");
  });
});

test("Gemini check reports a missing API key without calling provider", async () => {
  let called = false;
  await withServer({ COMPANY_WORKFLOW_TOKEN: "secret" }, {
    decide: async () => { called = true; throw new Error("should not run"); }
  }, async (base) => {
    const response = await fetch(base + "/api/company/gemini-check", {
      method: "POST",
      headers: { authorization: "Bearer secret" }
    });
    assert.equal(response.status, 503);
    assert.match((await response.json()).error, /GEMINI_API_KEY is missing/);
    assert.equal(called, false);
  });
});

test("wake-up endpoint fails closed when durable state API is absent", async () => {
  let called = false;
  await withServer({ COMPANY_WORKFLOW_TOKEN: "secret", GEMINI_API_KEY: "test-key" }, {
    decide: async () => { called = true; return { decision: "approved", reason: "test" }; }
  }, async (base) => {
    const response = await fetch(base + "/api/company/wakeup", {
      method: "POST",
      headers: { authorization: "Bearer secret", "content-type": "application/json" },
      body: JSON.stringify({ trigger: "scheduled", source: "github-actions", include_weekends: true })
    });
    assert.equal(response.status, 503);
    assert.match((await response.json()).error, /durable state API/);
    assert.equal(called, false);
  });
});

test("wake-up endpoint validates scheduled trigger shape", async () => {
  await withServer({ COMPANY_WORKFLOW_TOKEN: "secret" }, {}, async (base) => {
    const response = await fetch(base + "/api/company/wakeup", {
      method: "POST",
      headers: { authorization: "Bearer secret", "content-type": "application/json" },
      body: JSON.stringify({ trigger: "manual", source: "github-actions", include_weekends: true })
    });
    assert.equal(response.status, 400);
  });
});

test("Tod test chat returns a Gemini reply without changing agents", async () => {
  let received;
  await withServer({ COMPANY_WORKFLOW_TOKEN: "secret", GEMINI_API_KEY: "test-key" }, {
    chat: async (args) => {
      received = args;
      return "Hello. I'm Tod, and this is a test conversation.";
    }
  }, async (base) => {
    const response = await fetch(base + "/api/company/tod-chat", {
      method: "POST",
      headers: {
        authorization: "Bearer secret",
        "content-type": "application/json"
      },
      body: JSON.stringify({
        message: "Hello Tod!",
        history: [{ role: "user", text: "Are you online?" }, { role: "model", text: "This is a test." }]
      })
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      status: "ok",
      boss: "Tod",
      provider: "Gemini",
      reply: "Hello. I'm Tod, and this is a test conversation.",
      agents_changed: false
    });
    assert.equal(received.message, "Hello Tod!");
    assert.equal(received.history.length, 2);
    assert.equal(received.apiKey, "test-key");
  });
});

test("Tod test chat requires a non-empty message", async () => {
  await withServer({ COMPANY_WORKFLOW_TOKEN: "secret", GEMINI_API_KEY: "test-key" }, {
    chat: async () => "should not run"
  }, async (base) => {
    const response = await fetch(base + "/api/company/tod-chat", {
      method: "POST",
      headers: {
        authorization: "Bearer secret",
        "content-type": "application/json"
      },
      body: JSON.stringify({ message: "" })
    });
    assert.equal(response.status, 400);
    assert.match((await response.json()).error, /non-empty message/);
  });
});

test("approved wake-up runs the durable sequential orchestration", async () => {
  const transitions = [];
  const events = [];
  let workday;
  const state = {
    async getWorkday() {
      if (!workday) throw Object.assign(new Error("Not found"), { status: 404 });
      return structuredClone(workday);
    },
    async createWorkday(id, payload) {
      workday = { workday_id: id, version: 1, ...payload };
      return { workday: structuredClone(workday) };
    },
    async transitionAgent(id, agentId, status, sequence) {
      transitions.push({ agentId, status, sequence });
      const agent = workday.agents.find((item) => item.agent_id === agentId);
      agent.status = status;
    },
    async appendEvent(id, event) { events.push(event); return { stored: true }; },
    async updateWorkday(id, patch, expectedVersion) {
      workday = { ...workday, ...patch, version: (workday.version || 0) + 1 };
      return { workday: structuredClone(workday) };
    }
  };
  await withServer({
    COMPANY_WORKFLOW_TOKEN: "secret",
    GEMINI_API_KEY: "test-key",
    COMPANY_STATE_API_URL: "https://state.example.test",
    COMPANY_STATE_API_TOKEN: "state-token"
  }, {
    state,
    decide: async () => ({ decision: "approved", reason: "Approved for work." })
  }, async (base) => {
    const response = await fetch(base + "/api/company/wakeup", {
      method: "POST",
      headers: {
        authorization: "Bearer secret",
        "content-type": "application/json"
      },
      body: JSON.stringify({ trigger: "scheduled", source: "github-actions", include_weekends: true })
    });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.status, "active");
    assert.equal(body.agents_changed, true);
    assert.equal(transitions.length, 15);
    assert.equal(events.length, 2);
    assert.equal(transitions[0].agentId, "M1");
    assert.equal(transitions.at(-1).agentId, "J8");
  });
});
