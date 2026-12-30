import test from "node:test";
import assert from "node:assert/strict";
import { createD1AuditWriter } from "../src/d1-audit-writer.js";

function makeDb({ changes = 1, onRun } = {}) {
  const calls = [];
  return {
    calls,
    prepare(sql) {
      return {
        bind(...args) {
          return {
            async run() {
              calls.push({ sql, args });
              if (onRun) return onRun({ sql, args });
              return { meta: { changes } };
            }
          };
        }
      };
    }
  };
}

const event = {
  event: "agent_message", eventId: "wd-1:J1:1",
  workdayId: "wd-1", agentId: "J1", message: "hello"
};

test("inserts an audit event using a stable primary-key idempotency key", async () => {
  const db = makeDb();
  const writer = createD1AuditWriter({ db, now: () => new Date("2026-12-30T12:00:00.000Z") });
  assert.deepEqual(await writer.audit(event), { status: "appended", eventId: event.eventId });
  assert.match(db.calls[0].sql, /INSERT INTO company_audit_events/);
  assert.match(db.calls[0].sql, /ON CONFLICT\\(event_id\\) DO NOTHING/);
  assert.equal(db.calls[0].args[0], event.eventId);
  assert.equal(db.calls[0].args[1], event.workdayId);
  assert.equal(db.calls[0].args[5], "2026-12-30");
});

test("returns duplicate when D1 reports a primary-key conflict", async () => {
  const writer = createD1AuditWriter({ db: makeDb({ changes: 0 }) });
  assert.deepEqual(await writer.append(event), { status: "duplicate", eventId: event.eventId });
});

test("fails closed when D1 does not return a verifiable change count", async () => {
  const writer = createD1AuditWriter({ db: makeDb({ onRun: async () => ({ success: true }) }) });
  await assert.rejects(writer.audit(event), /verifiable change count/);
});

test("redacts credentials before persistence", async () => {
  const db = makeDb();
  const writer = createD1AuditWriter({ db });
  await writer.audit({ ...event, message: "api_key=supersecret authorization: Bearer abc123" });
  const payload = JSON.parse(db.calls[0].args[4]);
  assert.equal(payload.message, "api_key=[REDACTED] authorization: Bearer [REDACTED]");
});

test("rejects malformed IDs and invalid agents", async () => {
  const writer = createD1AuditWriter({ db: makeDb() });
  await assert.rejects(writer.audit({ ...event, eventId: "bad id" }), /valid, stable audit event/);
  await assert.rejects(writer.audit({ ...event, agentId: "unknown" }), /valid, stable audit event/);
});

test("rejects oversized payloads", async () => {
  const writer = createD1AuditWriter({ db: makeDb() });
  await assert.rejects(writer.audit({ ...event, message: "x".repeat(70000) }), /maximum allowed size/);
});
