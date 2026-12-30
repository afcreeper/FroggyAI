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

test("state client forwards shutdown lease fields only when supplied", async () => {
  const calls = [];
  const client = createCompanyStateClient({
    baseUrl: "https://state.example.test",
    token: "private-token",
    fetchImpl: async (url, options) => {
      calls.push({ url, body: JSON.parse(options.body) });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
  });
  const lease = { jobId: "shutdown-review:2026-12-29", workerId: "worker-a", leaseAttempt: 2 };
  await client.transitionAgent("2026-12-29", "M1", "active", 1);
  await client.transitionAgent("2026-12-29", "J8", "idle", 1, lease);
  await client.updateWorkday("2026-12-29", { shutdown_started: true, operation_id: "op-1" }, 2, lease);
  await client.appendEvent("2026-12-29", { event_id: "shutdown-announced:2026-12-29", type: "tod_shutdown_announcement" }, lease);
  await client.completeJob("shutdown-review:2026-12-29", { workerId: "worker-a", leaseAttempt: 2, now: "2026-12-29T13:00:00.000Z" });
  await client.claimJob({ workerId: "pond-api:1", jobId: "shutdown-review:2026-12-29", includeNotDue: true, now: "2026-12-29T10:30:00.000Z" });

  assert.equal("job_id" in calls[0].body, false);
  assert.equal("worker_id" in calls[0].body, false);
  assert.deepEqual(calls[1].body, { status: "idle", sequence: 1, job_id: "shutdown-review:2026-12-29", worker_id: "worker-a", lease_attempt: 2 });
  assert.deepEqual(calls[2].body, { shutdown_started: true, operation_id: "op-1", expected_version: 2, job_id: "shutdown-review:2026-12-29", worker_id: "worker-a", lease_attempt: 2 });
  assert.deepEqual(calls[3].body, { event_id: "shutdown-announced:2026-12-29", type: "tod_shutdown_announcement", job_id: "shutdown-review:2026-12-29", worker_id: "worker-a", lease_attempt: 2 });
  assert.equal(calls[4].body.lease_attempt, 2);
  assert.equal(calls[5].body.job_id, "shutdown-review:2026-12-29");
  assert.equal(calls[5].body.include_not_due, true);
});

test("state client sends canonical audit events through the authenticated state API", async () => {
  let call;
  const client = createCompanyStateClient({
    baseUrl: "https://state.example.test",
    token: "private-token",
    fetchImpl: async (url, options) => {
      call = { url, options };
      return new Response(JSON.stringify({ stored: true, inserted: true, event_id: "evt:1" }), { status: 200 });
    }
  });
  const event = { eventId: "evt:1", event: "agent_task_started", agentId: "J1", workdayId: "2026-12-30", taskId: "task-1" };
  const result = await client.appendAuditEvent(event);
  assert.equal(result.inserted, true);
  assert.equal(call.url, "https://state.example.test/api/company/state/audit-events");
  assert.equal(call.options.headers.authorization, "Bearer private-token");
  assert.equal(call.options.headers["idempotency-key"], "evt:1");
  assert.deepEqual(JSON.parse(call.options.body), {
    event_id: "evt:1",
    workday_id: "2026-12-30",
    event_type: "agent_task_started",
    agent_id: "J1",
    payload: event
  });
});
