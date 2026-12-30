import test from "node:test";
import assert from "node:assert/strict";
import { processPendingAgentTasks } from "../src/agent-task-poller.js";

test("processes queued and expired-running tasks through assigned-agent execution", async () => {
  const calls = [];
  const result = await processPendingAgentTasks({
    state: {
      async listTasks(workdayId) {
        assert.equal(workdayId, "2026-12-30");
        return { tasks: [
          { task_id: "t1", assigned_agent_id: "J1", status: "queued" },
          { task_id: "t2", assigned_agent_id: "S1", status: "running" },
          { task_id: "t3", assigned_agent_id: "J2", status: "completed" }
        ] };
      }
    },
    executionService: {
      async processTask(args) {
        calls.push(args);
        return { status: "completed" };
      }
    },
    workdayId: "2026-12-30",
    workerId: "worker-1"
  });
  assert.deepEqual(calls, [
    { taskId: "t1", agentId: "J1", workerId: "worker-1" },
    { taskId: "t2", agentId: "S1", workerId: "worker-1" }
  ]);
  assert.deepEqual(result, [
    { taskId: "t1", status: "completed" },
    { taskId: "t2", status: "completed" }
  ]);
});

test("does not claim tasks with malformed identity and continues after an execution error", async () => {
  const calls = [];
  const logs = [];
  const result = await processPendingAgentTasks({
    state: { async listTasks() { return { tasks: [
      { status: "queued" },
      { task_id: "t2", assigned_agent_id: "J2", status: "queued" },
      { task_id: "t3", assigned_agent_id: "J3", status: "queued" }
    ] }; } },
    executionService: {
      async processTask(args) {
        calls.push(args.taskId);
        if (args.taskId === "t2") throw new Error("audit unavailable");
        return { status: "completed" };
      }
    },
    workdayId: "2026-12-30",
    workerId: "worker-2",
    log: (message) => logs.push(message)
  });
  assert.deepEqual(calls, ["t2", "t3"]);
  assert.deepEqual(result, [
    { taskId: "t2", status: "error" },
    { taskId: "t3", status: "completed" }
  ]);
  assert.ok(logs.some((message) => message.includes("malformed")));
  assert.ok(logs.some((message) => message.includes("audit unavailable")));
});

test("rejects missing trusted execution dependencies", async () => {
  await assert.rejects(processPendingAgentTasks({}), /listTasks/);
});
