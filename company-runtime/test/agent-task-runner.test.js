import test from "node:test";
import assert from "node:assert/strict";
import { processAgentTask, TaskLeaseLostError } from "../src/agent-task-runner.js";

function makeState(overrides = {}) {
  const calls = [];
  return {
    calls,
    async claimTask(input) {
      calls.push(["claim", input]);
      return { task: { task_id: input.taskId, title: "Test task", description: "Untrusted task text" } };
    },
    async renewTaskLease(taskId, input) { calls.push(["renew", taskId, input]); },
    async finishTask(taskId, input) { calls.push(["finish", taskId, input]); },
    ...overrides
  };
}

test("claims, executes through the trusted adapter, and completes a task", async () => {
  const state = makeState();
  let received;
  const result = await processAgentTask({
    state, taskId: "task-1", agentId: "J1", workerId: "worker-1",
    executeTask: async (context) => {
      received = context;
      return { summary: "Implemented and tested." };
    }
  });
  assert.equal(result.status, "completed");
  assert.equal(received.agentId, "J1");
  assert.equal(received.task.task_id, "task-1");
  assert.ok(received.signal instanceof AbortSignal);
  assert.equal(state.calls.at(-1)[0], "finish");
  assert.equal(state.calls.at(-1)[2].status, "completed");
});

test("does not execute or finish a task that was not claimed", async () => {
  const state = makeState({ async claimTask() { return { task: null }; } });
  let executed = false;
  const result = await processAgentTask({
    state, taskId: "task-1", agentId: "J1", workerId: "worker-1",
    executeTask: async () => { executed = true; }
  });
  assert.deepEqual(result, { status: "not_claimed" });
  assert.equal(executed, false);
  assert.equal(state.calls.some((call) => call[0] === "finish"), false);
});

test("records a generic failure without copying executor error text into task results", async () => {
  const state = makeState();
  const result = await processAgentTask({
    state, taskId: "task-1", agentId: "J1", workerId: "worker-1",
    executeTask: async () => { throw new Error("secret token should not be persisted"); }
  });
  assert.deepEqual(result, { status: "failed" });
  const finish = state.calls.find((call) => call[0] === "finish");
  assert.equal(finish[2].status, "failed");
  assert.equal(finish[2].resultSummary.includes("secret token"), false);
});

test("cancels execution and refuses completion after a lost lease", async () => {
  const state = makeState({
    async renewTaskLease() { throw new Error("lease expired"); }
  });
  let signal;
  await assert.rejects(
    processAgentTask({
      state, taskId: "task-1", agentId: "J1", workerId: "worker-1",
      heartbeatIntervalMs: 1_000,
      executeTask: ({ signal: taskSignal }) => {
        signal = taskSignal;
        return new Promise((resolve) => {
          taskSignal.addEventListener("abort", () => resolve({ summary: "late result" }), { once: true });
        });
      }
    }),
    (error) => error instanceof TaskLeaseLostError
  );
  assert.equal(signal.aborted, true);
  assert.equal(state.calls.some((call) => call[0] === "finish"), false);
});

test("requires an explicit trusted executor", async () => {
  const state = makeState();
  await assert.rejects(
    processAgentTask({ state, taskId: "task-1", agentId: "J1", workerId: "worker-1" }),
    /trusted task executor/
  );
});


test("does not report a durable failure when failure persistence itself fails", async () => {
  const state = makeState({
    async finishTask() { throw new Error("state API unavailable"); }
  });
  const logs = [];
  const result = await processAgentTask({
    state, taskId: "task-2", agentId: "J2", workerId: "worker-2",
    executeTask: async () => { throw new Error("executor unavailable"); },
    log: (message) => logs.push(message)
  });
  assert.deepEqual(result, { status: "failure_persistence_pending" });
  assert.equal(logs.some((message) => message.includes("lease will expire for recovery")), true);
});

test("reports a retryable task when the state API requeues a failed attempt", async () => {
  const state = makeState({
    async finishTask(taskId, input) {
      this.calls.push(["finish", taskId, input]);
      return {
        finished: true, status: "queued", retryable: true,
        next_attempt_at: "2026-12-30T08:00:30.000Z",
        attempt_count: 1, max_attempts: 3
      };
    }
  });
  const result = await processAgentTask({
    state, taskId: "task-retry", agentId: "J3", workerId: "worker-3",
    executeTask: async () => { throw new Error("temporary provider issue"); }
  });
  assert.deepEqual(result, {
    status: "retry_queued",
    nextAttemptAt: "2026-12-30T08:00:30.000Z",
    attemptCount: 1,
    maxAttempts: 3
  });
});
