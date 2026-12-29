import test from "node:test";
import assert from "node:assert/strict";
import { handleCompanyStateRequest } from "./company_state.js";

const token = "test-company-state-token";
function request(path, { method = "GET", authorization = `Bearer ${token}`, body } = {}) {
  return new Request(`https://example.test${path}`, {
    method,
    headers: authorization === null ? {} : { authorization, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
}
const env = { DB: {}, COMPANY_STATE_API_TOKEN: token };

test("fails closed when the D1 binding is missing", async () => {
  const response = await handleCompanyStateRequest(request("/api/company/state/workdays/2026-12-29"), { COMPANY_STATE_API_TOKEN: token }, new URL("https://example.test/api/company/state/workdays/2026-12-29"));
  assert.equal(response.status, 503);
});

test("fails closed when the state API token is not configured", async () => {
  const response = await handleCompanyStateRequest(request("/api/company/state/workdays/2026-12-29"), { DB: {} }, new URL("https://example.test/api/company/state/workdays/2026-12-29"));
  assert.equal(response.status, 503);
});

test("rejects missing and incorrect bearer credentials before touching D1", async () => {
  for (const authorization of [null, "Bearer wrong", "Basic test"]) {
    const req = request("/api/company/state/workdays/2026-12-29", { authorization });
    const response = await handleCompanyStateRequest(req, env, new URL(req.url));
    assert.equal(response.status, 401);
    assert.deepEqual(await response.json(), { error: "Unauthorized." });
  }
});

test("rejects malformed JSON with a client error", async () => {
  const req = new Request("https://example.test/api/company/state/workdays", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: "{not-json"
  });
  const response = await handleCompanyStateRequest(req, env, new URL(req.url));
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: "Request body must be valid JSON." });
});

test("rejects unknown company state routes", async () => {
  const req = request("/api/company/state/unknown");
  const response = await handleCompanyStateRequest(req, env, new URL(req.url));
  assert.equal(response.status, 404);
});

test("rejects an impossible calendar date in a route", async () => {
  const req = request("/api/company/state/workdays/2026-99-99");
  const response = await handleCompanyStateRequest(req, env, new URL(req.url));
  assert.equal(response.status, 400);
});


test("rejects an incomplete 15-agent roster before database access", async () => {
  const req = request("/api/company/state/workdays", {
    method: "POST",
    body: { workday_id: "2026-12-29", decision: "approved", reason: "test", status: "waking", agents: [] }
  });
  const response = await handleCompanyStateRequest(req, {
    DB: { prepare() { throw new Error("D1 must not be touched for invalid input"); } },
    COMPANY_STATE_API_TOKEN: token
  }, new URL(req.url));
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: "The workday must include exactly 15 agents." });
});

test("rejects invalid event identifiers before database access", async () => {
  const req = request("/api/company/state/workdays/2026-12-29/events", {
    method: "POST",
    body: { event_id: "bad id", type: "announcement", message: "Tod is awake." }
  });
  const response = await handleCompanyStateRequest(req, {
    DB: { prepare() { throw new Error("D1 must not be touched for invalid input"); } },
    COMPANY_STATE_API_TOKEN: token
  }, new URL(req.url));
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: "A stable event_id is required." });
});

test("rejects an unsupported agent transition before database access", async () => {
  const req = request("/api/company/state/workdays/2026-12-29/agents/M1", {
    method: "PUT",
    body: { status: "sleeping", sequence: 1 }
  });
  const response = await handleCompanyStateRequest(req, {
    DB: { prepare() { throw new Error("D1 must not be touched for invalid input"); } },
    COMPANY_STATE_API_TOKEN: token
  }, new URL(req.url));
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: "A valid ordered agent transition is required." });
});


test("rejects an unsupported transition status before database access", async () => {
  const req = request("/api/company/state/workdays/2026-12-29/agents/M1", {
    method: "PUT",
    body: { status: "sleeping", sequence: 1 }
  });
  const response = await handleCompanyStateRequest(req, {
    DB: { prepare() { throw new Error("D1 must not be touched for invalid input"); } },
    COMPANY_STATE_API_TOKEN: token
  }, new URL(req.url));
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: "A valid ordered agent transition is required." });
});

test("shutdown state update rejects missing expected version before database access", async () => {
  const req = request("/api/company/state/workdays/2026-12-29", {
    method: "PATCH",
    body: { status: "shutdown" }
  });
  const response = await handleCompanyStateRequest(req, {
    DB: { prepare() { throw new Error("D1 must not be touched for invalid input"); } },
    COMPANY_STATE_API_TOKEN: token
  }, new URL(req.url));
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: "expected_version is required." });
});


test("rejects a review job claim without a worker ID before database access", async () => {
  const req = request("/api/company/state/jobs/claim", { method: "POST", body: {} });
  const response = await handleCompanyStateRequest(req, {
    DB: { prepare() { throw new Error("D1 must not be touched for invalid input"); } },
    COMPANY_STATE_API_TOKEN: token
  }, new URL(req.url));
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: "A valid worker_id is required." });
});

test("rejects job completion without a worker ID before database access", async () => {
  const req = request("/api/company/state/jobs/shutdown-review:2026-12-29/complete", {
    method: "POST",
    body: {}
  });
  const response = await handleCompanyStateRequest(req, {
    DB: { prepare() { throw new Error("D1 must not be touched for invalid input"); } },
    COMPANY_STATE_API_TOKEN: token
  }, new URL(req.url));
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: "A valid worker_id is required." });
});
