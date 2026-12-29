import test from "node:test";
import assert from "node:assert/strict";
import { runShutdownSequence } from "../src/shutdown-orchestrator.js";
import { COMPANY_AGENTS, TARGET_WORK_DURATION_MS } from "../src/workday-policy.js";

const START = Date.parse("2026-12-29T02:30:00.000Z");

function makeState() {
  const calls = [];
  let workday = {
    workday_id: "2026-12-29",
    version: 7,
    decision: "approved",
    status: "active",
    started_at: new Date(START).toISOString(),
    shutdown_started_at: null,
    agents: COMPANY_AGENTS.map((agent) => ({
      agent_id: agent.id,
      status: "active"
    }))
  };
  return {
    calls,
    client: {
      async getWorkday() { calls.push(["get"]); return structuredClone(workday); },
      async appendEvent(id, event) { calls.push(["event", event.event_id]); },
      async transitionAgent(id, agentId, status, sequence) {
        calls.push(["agent", agentId, status, sequence]);
        workday.agents.find((agent) => agent.agent_id === agentId).status = status;
      },
      async updateWorkday(id, patch, version) {
        calls.push(["update", patch.status || "shutdown_intent", version]);
        if (patch.shutdown_started) workday.shutdown_started_at = new Date().toISOString();
        else if (patch.status) workday.status = patch.status;
        workday.version = version + 1;
        return { workday: structuredClone(workday) };
      }
    }
  };
}

test("shutdown is not considered before the five-hour review checkpoint", async () => {
  const state = makeState();
  let asked = false;
  const result = await runShutdownSequence({
    state: state.client,
    workdayId: "2026-12-29",
    now: new Date(START + TARGET_WORK_DURATION_MS - 1),
    decide: async () => { asked = true; return { decision: "end" }; }
  });
  assert.equal(result.status, "review_not_due");
  assert.equal(asked, false);
  assert.equal(state.calls.filter((call) => call[0] === "agent").length, 0);
});

test("Tod continuing after five hours leaves all agents active", async () => {
  const state = makeState();
  const result = await runShutdownSequence({
    state: state.client,
    workdayId: "2026-12-29",
    now: new Date(START + TARGET_WORK_DURATION_MS),
    decide: async () => ({ decision: "continue", reason: "Work remains." })
  });
  assert.equal(result.status, "continue_after_target");
  assert.equal(state.calls.filter((call) => call[0] === "agent").length, 0);
});

test("Tod ending after five hours shuts down all agents in reverse order", async () => {
  const state = makeState();
  const result = await runShutdownSequence({
    state: state.client,
    workdayId: "2026-12-29",
    now: new Date(START + TARGET_WORK_DURATION_MS),
    decide: async () => ({ decision: "end", reason: "Today's tasks are complete." })
  });
  assert.equal(result.status, "shutdown");
  const transitions = state.calls.filter((call) => call[0] === "agent");
  assert.deepEqual(
    transitions.map((call) => call[1]),
    [...COMPANY_AGENTS].reverse().map((agent) => agent.id)
  );
  assert.ok(transitions.every((call) => call[2] === "idle"));
  assert.equal(transitions.length, 15);
  assert.ok(state.calls.some((call) => call[0] === "event" && call[1] === "shutdown-announced:2026-12-29"));
  assert.ok(state.calls.some((call) => call[0] === "event" && call[1] === "shutdown-complete:2026-12-29"));
});

test("already shut down workday is idempotent", async () => {
  const state = makeState();
  const originalGet = state.client.getWorkday;
  state.client.getWorkday = async () => ({ status: "shutdown" });
  const result = await runShutdownSequence({
    state: state.client,
    workdayId: "2026-12-29",
    decide: async () => { throw new Error("must not ask Tod"); }
  });
  assert.equal(result.status, "shutdown");
  assert.equal(result.agentsChanged, false);
  state.client.getWorkday = originalGet;
});

test("Tod may approve an early shutdown after the two-hour minimum", async () => {
  const state = makeState();
  const result = await runShutdownSequence({
    state: state.client,
    workdayId: "2026-12-29",
    now: new Date(START + 2 * 60 * 60 * 1000),
    reviewRequested: true,
    decide: async () => ({ decision: "end", reason: "Urgent shutdown approved." })
  });
  assert.equal(result.status, "shutdown");
  assert.equal(state.calls.filter((call) => call[0] === "agent").length, 15);
});

test("shutdown is blocked before the two-hour minimum even when requested", async () => {
  const state = makeState();
  let asked = false;
  const result = await runShutdownSequence({
    state: state.client,
    workdayId: "2026-12-29",
    now: new Date(START + 2 * 60 * 60 * 1000 - 1),
    reviewRequested: true,
    decide: async () => { asked = true; return { decision: "end" }; }
  });
  assert.equal(result.status, "minimum_not_reached");
  assert.equal(asked, false);
  assert.equal(state.calls.filter((call) => call[0] === "agent").length, 0);
});

test("worker restart resumes a partially completed shutdown without asking Tod again", async () => {
  const state = makeState();
  let transitionsBeforeCrash = 0;
  const originalTransition = state.client.transitionAgent;
  state.client.transitionAgent = async (...args) => {
    if (transitionsBeforeCrash === 4) throw new Error("simulated worker crash");
    await originalTransition(...args);
    transitionsBeforeCrash += 1;
  };
  let decisions = 0;
  const args = {
    state: state.client,
    workdayId: "2026-12-29",
    now: new Date(START + TARGET_WORK_DURATION_MS),
    decide: async () => { decisions += 1; return { decision: "end", reason: "Complete." }; }
  };
  await assert.rejects(runShutdownSequence(args), /simulated worker crash/);
  assert.equal(decisions, 1);
  assert.equal(state.calls.filter((call) => call[0] === "agent").length, 4);

  state.client.transitionAgent = originalTransition;
  const resumed = await runShutdownSequence(args);
  assert.equal(resumed.status, "shutdown");
  assert.equal(resumed.resumed, true);
  assert.equal(decisions, 1, "Tod must not be asked again after shutdown intent is durable");
  const transitions = state.calls.filter((call) => call[0] === "agent");
  assert.equal(transitions.length, 15);
  assert.deepEqual(transitions.map((call) => call[1]), [...COMPANY_AGENTS].reverse().map((agent) => agent.id));
  assert.equal(state.calls.filter((call) => call[0] === "event" && call[1] === "shutdown-announced:2026-12-29").length, 2);
});
