import test from "node:test";
import assert from "node:assert/strict";
import { createLogsBranchWriter } from "../src/logs-branch-writer.js";

function makeStorage() {
  let content = "";
  let sha = "v0";
  const writes = [];
  return {
    writes,
    async readLog() { return { content, sha }; },
    async compareAndSwapLog({ expectedSha, content: next }) {
      if (expectedSha !== sha) return { status: "conflict" };
      content = next;
      sha = `v${Number(sha.slice(1)) + 1}`;
      writes.push(next);
      return { status: "success", sha };
    },
    get content() { return content; }
  };
}

test("appends observable events as JSONL and redacts credential-like values", async () => {
  const storage = makeStorage();
  const writer = createLogsBranchWriter({
    readLog: storage.readLog,
    compareAndSwapLog: storage.compareAndSwapLog,
    now: () => new Date("2026-12-30T03:00:00.000Z")
  });
  const result = await writer.append({
    event: "agent_message",
    eventId: "task-1:J1:message:1",
    agentId: "J1",
    taskId: "task-1",
    message: "Visible report. api_key=super-secret-value"
  });
  assert.equal(result.status, "appended");
  assert.match(storage.content, /Visible report/);
  assert.doesNotMatch(storage.content, /super-secret-value/);
  assert.match(storage.content, /\\[REDACTED\\]/);
  assert.equal(storage.content.trim().split("\\n").length, 1);
});

test("makes duplicate event IDs idempotent", async () => {
  const storage = makeStorage();
  const writer = createLogsBranchWriter({ readLog: storage.readLog, compareAndSwapLog: storage.compareAndSwapLog });
  const event = { event: "agent_task_started", eventId: "task-2:J2:start", agentId: "J2", taskId: "task-2" };
  assert.equal((await writer.append(event)).status, "appended");
  assert.equal((await writer.append(event)).status, "duplicate");
  assert.equal(storage.writes.length, 1);
});

test("serializes concurrent appends and preserves both records", async () => {
  const storage = makeStorage();
  const writer = createLogsBranchWriter({ readLog: storage.readLog, compareAndSwapLog: storage.compareAndSwapLog });
  const results = await Promise.all([
    writer.append({ event: "agent_message", eventId: "task-3:J1:message:1", agentId: "J1", message: "first" }),
    writer.append({ event: "agent_message", eventId: "task-3:J2:message:1", agentId: "J2", message: "second" })
  ]);
  assert.deepEqual(results.map((item) => item.status), ["appended", "appended"]);
  assert.match(storage.content, /first/);
  assert.match(storage.content, /second/);
});

test("retries cross-writer compare-and-swap conflicts", async () => {
  let content = "";
  let sha = "v1";
  let conflicted = false;
  const writer = createLogsBranchWriter({
    readLog: async () => ({ content, sha }),
    compareAndSwapLog: async ({ expectedSha, content: next }) => {
      if (!conflicted) {
        conflicted = true;
        content = JSON.stringify({ event: "agent_message", eventId: "other", agentId: "J3", message: "other writer" }) + "\\n";
        sha = "v2";
      }
      if (expectedSha !== sha) return { status: "conflict" };
      content = next;
      sha = "v3";
      return { status: "success", sha };
    }
  });
  const result = await writer.append({
    event: "agent_message", eventId: "task-4:J4:message:1", agentId: "J4", message: "ours"
  });
  assert.equal(result.status, "appended");
  assert.match(content, /other writer/);
  assert.match(content, /ours/);
});

test("rejects hidden-reasoning and unknown event types", async () => {
  const storage = makeStorage();
  const writer = createLogsBranchWriter({ readLog: storage.readLog, compareAndSwapLog: storage.compareAndSwapLog });
  await assert.rejects(writer.append({
    event: "chain_of_thought", eventId: "x", agentId: "J1", message: "private reasoning"
  }), /Unsupported observable audit event/);
});
