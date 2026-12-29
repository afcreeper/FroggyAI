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
  assert.equal(response.status, 400);
});

test("does not accept a malformed workday date in a route", async () => {
  const req = request("/api/company/state/workdays/2026-99-99");
  const response = await handleCompanyStateRequest(req, env, new URL(req.url));
  assert.equal(response.status, 404);
});
