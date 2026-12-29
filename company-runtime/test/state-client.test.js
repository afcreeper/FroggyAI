import test from "node:test";
import assert from "node:assert/strict";
import { createCompanyStateClient, CompanyStateApiError } from "../src/state-client.js";

test("state client sends authenticated idempotent workday creation", async () => {
  let call;
  const client = createCompanyStateClient({
    baseUrl: "https://state.example.test/",
    token: "private-token",
    fetchImpl: async (url, options) => {
      call = { url, options };
      return new Response(JSON.stringify({ workday_id: "2026-12-29", created: true }), {
        status: 201,
        headers: { "content-type": "application/json" }
      });
    }
  });
  const result = await client.createWorkday("2026-12-29", { status: "approved" });
  assert.equal(result.created, true);
  assert.equal(call.url, "https://state.example.test/api/company/state/workdays");
  assert.equal(call.options.headers.authorization, "Bearer private-token");
  assert.equal(call.options.headers["idempotency-key"], "workday-create:2026-12-29");
  assert.deepEqual(JSON.parse(call.options.body), {
    workday_id: "2026-12-29",
    status: "approved"
  });
});

test("state client appends events using their stable event id", async () => {
  let call;
  const client = createCompanyStateClient({
    baseUrl: "https://state.example.test",
    token: "private-token",
    fetchImpl: async (url, options) => {
      call = { url, options };
      return new Response(JSON.stringify({ stored: true }), { status: 200 });
    }
  });
  await client.appendEvent("2026-12-29", { event_id: "evt-001", type: "wake_requested" });
  assert.equal(call.options.headers["idempotency-key"], "evt-001");
  assert.equal(call.url, "https://state.example.test/api/company/state/workdays/2026-12-29/events");
});

test("state client rejects insecure remote endpoints and missing credentials", () => {
  assert.throws(() => createCompanyStateClient({ baseUrl: "http://state.example.test", token: "x" }), /HTTPS/);
  assert.throws(() => createCompanyStateClient({ baseUrl: "https://state.example.test", token: "" }), /TOKEN/);
});

test("state client maps remote errors without exposing authorization header", async () => {
  const client = createCompanyStateClient({
    baseUrl: "https://state.example.test",
    token: "private-token",
    fetchImpl: async () => new Response(JSON.stringify({ error: "Conflict." }), { status: 409 })
  });
  await assert.rejects(
    client.getWorkday("2026-12-29"),
    (error) => error instanceof CompanyStateApiError && error.status === 409 && error.message === "Conflict."
  );
});

test("state client converts transport failures to a safe error", async () => {
  const client = createCompanyStateClient({
    baseUrl: "https://state.example.test",
    token: "private-token",
    fetchImpl: async () => { throw new Error("network failed with Bearer private-token"); }
  });
  await assert.rejects(client.getWorkday("2026-12-29"), /Company state API is unavailable/);
});
