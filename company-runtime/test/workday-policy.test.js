import test from "node:test";
import assert from "node:assert/strict";
import {
  COMPANY_AGENTS,
  MINIMUM_WORK_DURATION_MS,
  TARGET_WORK_DURATION_MS,
  evaluateShutdownRequest,
  getWorkdayTiming
} from "../src/workday-policy.js";

const START = Date.parse("2026-12-29T02:30:00.000Z");

test("Company roster contains the 15 defined agents", () => {
  assert.equal(COMPANY_AGENTS.length, 15);
  assert.equal(new Set(COMPANY_AGENTS.map((agent) => agent.id)).size, 15);
});

test("workday policy uses a two-hour minimum and five-hour target", () => {
  assert.equal(MINIMUM_WORK_DURATION_MS, 7_200_000);
  assert.equal(TARGET_WORK_DURATION_MS, 18_000_000);
});

test("Gemini cannot end a workday before the two-hour minimum", () => {
  const result = evaluateShutdownRequest({
    startedAt: START,
    now: START + MINIMUM_WORK_DURATION_MS - 1,
    geminiDecision: "end"
  });
  assert.equal(result.allowed, false);
  assert.equal(result.status, "minimum_not_reached");
});

test("Gemini may end a workday after the minimum but before the target", () => {
  const result = evaluateShutdownRequest({
    startedAt: START,
    now: START + MINIMUM_WORK_DURATION_MS + 1,
    geminiDecision: "end"
  });
  assert.equal(result.allowed, true);
  assert.equal(result.status, "early_shutdown_approved");
});

test("five hours is reported as the normal review checkpoint", () => {
  const beforeTarget = getWorkdayTiming(START, START + TARGET_WORK_DURATION_MS - 1);
  const atTarget = getWorkdayTiming(START, START + TARGET_WORK_DURATION_MS);
  assert.equal(beforeTarget.targetReached, false);
  assert.equal(beforeTarget.targetRemainingMs, 1);
  assert.equal(atTarget.targetReached, true);
  assert.equal(atTarget.targetRemainingMs, 0);
});

test("a continue decision keeps the workday active", () => {
  const result = evaluateShutdownRequest({
    startedAt: START,
    now: START + TARGET_WORK_DURATION_MS,
    geminiDecision: "continue"
  });
  assert.equal(result.allowed, false);
  assert.equal(result.status, "continue_after_target");
});

test("missing or invalid Gemini decisions fail closed", () => {
  const result = evaluateShutdownRequest({
    startedAt: START,
    now: START + TARGET_WORK_DURATION_MS,
    geminiDecision: "maybe"
  });
  assert.equal(result.allowed, false);
  assert.equal(result.status, "decision_required");
});

test("invalid or reversed timestamps are rejected", () => {
  assert.throws(() => getWorkdayTiming("not-a-date", START), TypeError);
  assert.throws(() => getWorkdayTiming(START, START - 1), TypeError);
});
