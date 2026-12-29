import test from "node:test";
import assert from "node:assert/strict";
import { runWakeSequence, getWorkdayId } from "../src/wake-orchestrator.js";
import { COMPANY_AGENTS } from "../src/workday-policy.js";

function fakeState(initial = null) {
  const calls = [];
  let workday = initial;
  return {
    calls,
    client: {
      async getWorkday() {
        calls.push(["get"]);
        if (!workday) throw Object.assign(new Error("Not found"), { status: 404 });
        return structuredClone(workday);
      },
      async createWorkday(id, payload) {
        calls.push(["create", id, payload]);
        workday = { workday_id: id, version: 1, ...payload };
        return { workday: structuredClone(workday) };
      },
      async transitionAgent(id, agentId, status, sequence) {
        calls.push(["agent", agentId, status, sequence]);
        const agent = workday.agents.find((item) => item.agent_id === agentId);
        agent.status = status;
      },
      async appendEvent(id, event) {
        calls.push(["event", event.event_id]);
        return { stored: true };
      },
      async updateWorkday(id, patch, expectedVersion) {
        calls.push(["update", patch.status, expectedVersion]);
        workday = { ...workday, ...patch, version: (workday.version || 0) + 1 };
        return { workday: structuredClone(workday) };
      }
    }
  };
}

test("workday id is calculated in Asia/Kolkata", () => {
  assert.equal(getWorkdayId(new Date("2026-12-28T20:00:00.000Z")), "2026-12-29");
});

test("approved wake sequence activates all agents sequentially and persists completion", async () => {
  const state = fakeState();
  let decisions = 0;
  const result = await runWakeSequence({
    state: state.client,
    date: new Date("2026-12-29T02:30:00.000Z"),
    decide: async () => {
      decisions += 1;
      return { decision: "approved", reason: "Today's work is approved." };
    }
  });
  assert.equal(decisions, 1);
  assert.equal(result.status, "active");
  const transitions = state.calls.filter((call) => call[0] === "agent");
  assert.deepEqual(transitions.map((call) => call[1]), COMPANY_AGENTS.map((agent) => agent.id));
  assert.equal(transitions.length, 15);
  assert.ok(state.calls.findIndex((call) => call[0] === "update") > state.calls.findIndex((call) => call[0] === "agent"));
  assert.ok(state.calls.some((call) => call[0] === "event" && call[1] === "wake-complete:2026-12-29"));
});

test("denied wake-up persists denial and leaves all agents untouched", async () => {
  const state = fakeState();
  const result = await runWakeSequence({
    state: state.client,
    date: new Date("2026-12-29T02:30:00.000Z"),
    decide: async () => ({ decision: "denied", reason: "Rest day." })
  });
  assert.equal(result.status, "denied");
  assert.equal(state.calls.filter((call) => call[0] === "agent").length, 0);
});

test("re-running an active workday is idempotent and does not re-transition agents", async () => {
  const state = fakeState({
    workday_id: "2026-12-29",
    version: 4,
    decision: "approved",
    status: "active",
    agents: COMPANY_AGENTS.map((agent) => ({ agent_id: agent.id, status: "active" }))
  });
  const result = await runWakeSequence({
    state: state.client,
    date: new Date("2026-12-29T02:30:00.000Z"),
    decide: async () => { throw new Error("Decision must not be repeated."); }
  });
  assert.equal(result.status, "active");
  assert.equal(state.calls.filter((call) => call[0] === "agent").length, 0);
});
