import test from "node:test";
import assert from "node:assert/strict";
import { createTodTaskPlan } from "../src/tod-task-planner.js";

test("Tod plan is persisted in dependency order with stable idempotency keys", async () => {
  const calls = [];
  const state = {
    async listTasks() { return { tasks: [] }; },
    async createTask(workdayId, task) {
      calls.push({ workdayId, task });
      return {
        created: true,
        task: {
          task_id: `persisted-${calls.length}`,
          title: task.title,
          assigned_agent_id: task.assigned_agent_id,
          status: "queued"
        }
      };
    }
  };
  const result = await createTodTaskPlan({
    state,
    apiKey: "test-key",
    workdayId: "2026-12-30",
    objective: "Implement retry telemetry",
    fetchImpl: async (_url, options) => {
      const body = JSON.parse(options.body);
      assert.equal(body.contents[0].parts[0].text.includes("Implement retry telemetry"), true);
      return new Response(JSON.stringify({
        candidates: [{
          content: { parts: [{ text: JSON.stringify({
            summary: "Implement telemetry then verify it.",
            tasks: [
              {
                local_id: "verify",
                title: "Verify telemetry",
                description: "Test the metrics.",
                assigned_agent_id: "J2",
                priority: 2,
                max_attempts: 2,
                depends_on: ["instrument"]
              },
              {
                local_id: "instrument",
                title: "Instrument retries",
                description: "Add retry metrics.",
                assigned_agent_id: "J1",
                priority: 1,
                max_attempts: 3,
                depends_on: []
              }
            ]
          }) }] }
        }]
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
  });

  assert.equal(result.plannedCount, 2);
  assert.equal(calls[0].task.title, "Instrument retries");
  assert.equal(calls[1].task.title, "Verify telemetry");
  assert.deepEqual(calls[0].task.depends_on, []);
  assert.deepEqual(calls[1].task.depends_on, ["persisted-1"]);
  assert.equal(calls[0].task.idempotency_key, "tod:2026-12-30:instrument");
});

test("Tod planner does not claim success if durable task creation is not confirmed", async () => {
  const state = {
    async listTasks() { return { tasks: [] }; },
    async createTask() { return {}; }
  };
  await assert.rejects(() => createTodTaskPlan({
    state,
    apiKey: "test-key",
    workdayId: "2026-12-30",
    objective: "Small task",
    fetchImpl: async () => new Response(JSON.stringify({
      candidates: [{
        content: { parts: [{ text: JSON.stringify({
          summary: "One task.",
          tasks: [{
            local_id: "one", title: "One", description: "Do one thing.",
            assigned_agent_id: "J1", priority: 2, max_attempts: 2, depends_on: []
          }]
        }) }] }
      }]
    }), { status: 200 })
  }), /did not confirm/);
});
