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
      orchestration: "not_connected"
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
