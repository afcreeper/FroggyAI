import test from "node:test";
import assert from "node:assert/strict";
import { createStateApiAuditWriter } from "../src/state-api-audit-writer.js";

test("state API audit adapter confirms durable insert and advertises fail-closed behavior", async () => {
  let received;
  const audit = createStateApiAuditWriter({
    state: { appendAuditEvent: async (event) => {
      received = event;
      return { stored: true, inserted: true, event_id: event.eventId };
    } }
  });
  assert.equal(audit.failClosed, true);
  const event = { event: "agent_task_started", eventId: "evt-1", agentId: "J1", workdayId: "2026-12-30" };
  assert.deepEqual(await audit(event), { status: "appended", eventId: "evt-1" });
  assert.equal(received, event);
});

test("state API audit adapter treats duplicates as durable idempotent success", async () => {
  const audit = createStateApiAuditWriter({
    state: { appendAuditEvent: async (event) => ({ stored: true, inserted: false, event_id: event.eventId }) }
  });
  assert.deepEqual(await audit({ eventId: "evt-2" }), { status: "duplicate", eventId: "evt-2" });
});

test("state API audit adapter fails closed on unconfirmed writes", async () => {
  const audit = createStateApiAuditWriter({
    state: { appendAuditEvent: async () => ({ stored: false }) }
  });
  await assert.rejects(audit({ eventId: "evt-3" }), /could not be confirmed/);
});

test("state API audit adapter requires the canonical state method", () => {
  assert.throws(() => createStateApiAuditWriter({ state: {} }), /canonical D1 audit support/);
});
