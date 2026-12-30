import test from "node:test";
import assert from "node:assert/strict";
import { createAgentExecutionService } from "../src/agent-execution-service.js";

test("composes task claiming, Gemini execution, audit, and durable completion", async () => {
  const stateCalls = [];
  const auditEvents = [];
  const state = {
    async claimTask(input) {
      stateCalls.push(["claim", input]);
      return {
        task: {
          task_id: "task-compose-1",
          title: "Review the repository",
          description: "Provide a concise review."
        }
      };
    },
    async renewTaskLease() {},
    async finishTask(taskId, input) {
      stateCalls.push(["finish", taskId, input]);
    }
  };
  const workspaceProvider = {
    async forAgent() {
      return {
        async list() { return []; },
        async read() { return ""; },
        async proposePatch() { throw new Error("not expected"); },
        async diff() { return null; },
        async runTests() { return { exitCode: 0 }; }
      };
    }
  };
  const fetchImpl = async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      candidates: [{
        content: { role: "model", parts: [{ text: "Reviewed the assigned task. No code changes were requested." }] }
      }]
    })
  });
  const service = createAgentExecutionService({
    apiKey: "test-key",
    workspaceProvider,
    audit: async (event) => auditEvents.push(event),
    fetchImpl
  });

  const result = await service.processTask({
    state,
    taskId: "task-compose-1",
    agentId: "M1",
    workerId: "worker-compose",
    heartbeatIntervalMs: 1000
  });

  assert.equal(result.status, "completed");
  assert.match(result.summary, /Reviewed the assigned task/);
  assert.equal(stateCalls[0][0], "claim");
  assert.equal(stateCalls.at(-1)[0], "finish");
  assert.equal(stateCalls.at(-1)[2].status, "completed");
  assert.equal(auditEvents.some((event) => event.event === "agent_task_started" && event.taskId === "task-compose-1"), true);
  assert.equal(auditEvents.some((event) => event.event === "agent_message" && event.taskId === "task-compose-1"), true);
});
