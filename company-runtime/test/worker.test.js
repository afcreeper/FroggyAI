import test from "node:test";
import assert from "node:assert/strict";
import { processReviewJob, withLeaseHeartbeat } from "../src/worker.js";

test("reschedules a durable review job when Tod says continue", async () => {
  const now = new Date("2026-12-29T12:00:00.000Z");
  const startedAt = new Date(now.getTime() - 6 * 60 * 60 * 1000).toISOString();
  const calls = [];
  const state = {
    async getWorkday() {
      return {
        status: "active",
        decision: "approved",
        started_at: startedAt,
        version: 2,
        agents: Array.from({ length: 15 }, (_, index) => ({
          agent_id: `A${index + 1}`,
          status: "active"
        }))
      };
    },
    async appendEvent() { calls.push("event"); },
    async transitionAgent() { calls.push("transition"); },
    async updateWorkday() { calls.push("shutdown"); },
    async completeJob(jobId, options) { calls.push({ jobId, ...options }); }
  };
  const result = await processReviewJob({
    state,
    job: { job_id: "shutdown-review:2026-12-29", workday_id: "2026-12-29", job_type: "shutdown_review" },
    workerId: "test-worker",
    now,
    decide: async () => ({ decision: "continue", reason: "Work remains." })
  });
  assert.equal(result.status, "continue_after_target");
  assert.equal(calls.some((item) => item === "shutdown"), false);
  const completion = calls.at(-1);
  assert.equal(completion.jobId, "shutdown-review:2026-12-29");
  assert.equal(completion.workerId, "test-worker");
  assert.equal(completion.rescheduleAt, "2026-12-29T13:00:00.000Z");
});

test("completes a review job when the workday is already shut down", async () => {
  let completion;
  const state = {
    async getWorkday() { return { status: "shutdown" }; },
    async completeJob(jobId, options) { completion = { jobId, ...options }; }
  };
  const result = await processReviewJob({
    state,
    job: { job_id: "shutdown-review:2026-12-29", workday_id: "2026-12-29", job_type: "shutdown_review" },
    workerId: "test-worker",
    now: new Date("2026-12-29T12:00:00.000Z"),
    decide: async () => { throw new Error("Tod must not be called for an already shut down workday."); }
  });
  assert.equal(result.status, "shutdown");
  assert.deepEqual(completion, {
    jobId: "shutdown-review:2026-12-29",
    workerId: "test-worker",
    rescheduleAt: undefined
  });
});


test("renews a claimed job lease while long-running work is active", async () => {
  const renewals = [];
  const state = {
    async renewJobLease(jobId, options) { renewals.push({ jobId, ...options }); }
  };
  let finished = false;
  await withLeaseHeartbeat({
    state,
    jobId: "shutdown-review:2026-12-29",
    workerId: "test-worker",
    intervalMs: 5,
    work: () => new Promise((resolve) => setTimeout(() => {
      finished = true;
      resolve();
    }, 24))
  });
  assert.equal(finished, true);
  assert.ok(renewals.length >= 1);
  assert.equal(renewals[0].jobId, "shutdown-review:2026-12-29");
  assert.equal(renewals[0].workerId, "test-worker");
  assert.equal(renewals[0].leaseSeconds, 120);
});
