import test from "node:test";
import assert from "node:assert/strict";
import { requestShutdownDecision } from "../src/gemini-boss.js";

function geminiResponse(value) {
  return new Response(JSON.stringify({
    candidates: [{ content: { parts: [{ text: JSON.stringify(value) }] } }]
  }), { status: 200, headers: { "content-type": "application/json" } });
}

test("Tod shutdown review uses continue/end decisions and includes durable timing", async () => {
  let requestBody;
  const result = await requestShutdownDecision({
    apiKey: "test-key",
    workdayId: "2026-12-29",
    workday: { workday_id: "2026-12-29", started_at: "2026-12-29T08:00:00.000Z" },
    now: new Date("2026-12-29T14:00:00.000Z"),
    timing: { elapsedMs: 6 * 60 * 60 * 1000, minimumReached: true, targetReached: true },
    fetchImpl: async (_url, options) => {
      requestBody = JSON.parse(options.body);
      return geminiResponse({ decision: "continue", reason: "Implementation work remains." });
    }
  });

  assert.deepEqual(result, { decision: "continue", reason: "Implementation work remains." });
  assert.equal(requestBody.generationConfig.responseMimeType, "application/json");
  assert.deepEqual(
    requestBody.generationConfig.responseSchema.properties.decision.enum,
    ["continue", "end"]
  );
  const prompt = requestBody.contents[0].parts[0].text;
  assert.match(prompt, /Elapsed hours: 6\.00/);
  assert.match(prompt, /Five-hour review target reached: yes/);
});

test("Tod cannot end a session before the two-hour minimum", async () => {
  const result = await requestShutdownDecision({
    apiKey: "test-key",
    workday: { started_at: "2026-12-29T12:00:00.000Z" },
    now: new Date("2026-12-29T13:00:00.000Z"),
    timing: { elapsedMs: 60 * 60 * 1000, minimumReached: false, targetReached: false },
    fetchImpl: async () => geminiResponse({ decision: "end", reason: "Done." })
  });
  assert.deepEqual(result, {
    decision: "continue",
    reason: "The two-hour minimum session duration has not been reached."
  });
});

test("Tod shutdown provider rejects invalid structured decisions", async () => {
  await assert.rejects(() => requestShutdownDecision({
    apiKey: "test-key",
    workday: { started_at: "2026-12-29T08:00:00.000Z" },
    now: new Date("2026-12-29T14:00:00.000Z"),
    timing: { elapsedMs: 6 * 60 * 60 * 1000, minimumReached: true, targetReached: true },
    fetchImpl: async () => geminiResponse({ decision: "approved", reason: "wrong schema" })
  }), /did not match the required schema/);
});

import { requestTodTaskPlan } from "../src/gemini-boss.js";

const testAgents = Array.from({ length: 15 }, (_, index) => ({
  id: index < 2 ? `M${index + 1}` : index < 7 ? `S${index - 1}` : `J${index - 6}`,
  name: `Agent ${index + 1}`,
  role: "implementation",
  objective: "Build and verify.",
  responsibilities: ["implement"]
}));

test("Tod returns a validated dependency-aware plan for the complete roster", async () => {
  let body;
  const plan = await requestTodTaskPlan({
    apiKey: "test-key",
    workdayId: "2026-12-30",
    objective: "Add retry monitoring",
    agents: testAgents,
    fetchImpl: async (_url, options) => {
      body = JSON.parse(options.body);
      return geminiResponse({
        summary: "Add monitoring and verify it.",
        tasks: [
          {
            local_id: "instrument",
            title: "Add retry metrics",
            description: "Add bounded retry counters.",
            assigned_agent_id: "J1",
            priority: 2,
            max_attempts: 3,
            depends_on: []
          },
          {
            local_id: "verify",
            title: "Verify retry metrics",
            description: "Add tests for retry metrics.",
            assigned_agent_id: "J2",
            priority: 3,
            max_attempts: 2,
            depends_on: ["instrument"]
          }
        ]
      });
    }
  });
  assert.equal(plan.tasks.length, 2);
  assert.deepEqual(plan.tasks[1].depends_on, ["instrument"]);
  assert.equal(body.generationConfig.responseMimeType, "application/json");
  assert.equal(body.contents[0].parts[0].text.includes("2026-12-30"), true);
});

test("Tod task planner rejects cyclic or unknown dependencies", async () => {
  await assert.rejects(() => requestTodTaskPlan({
    apiKey: "test-key",
    workdayId: "2026-12-30",
    objective: "Test",
    agents: testAgents,
    fetchImpl: async () => geminiResponse({
      summary: "Bad plan",
      tasks: [
        { local_id: "a", title: "A", description: "", assigned_agent_id: "J1", priority: 2, max_attempts: 2, depends_on: ["b"] },
        { local_id: "b", title: "B", description: "", assigned_agent_id: "J2", priority: 2, max_attempts: 2, depends_on: ["a"] }
      ]
    })
  }), /dependency cycle/);
});
