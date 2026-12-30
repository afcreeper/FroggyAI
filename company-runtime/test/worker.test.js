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
  assert.equal(completion.jobId, "shutdown-review:2026-12-29");
  assert.equal(completion.workerId, "test-worker");
  assert.equal(completion.rescheduleAt, undefined);
  assert.ok(Number.isFinite(Date.parse(completion.now)));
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



test("stops leased work and rejects further side effects after heartbeat renewal fails", async () => {
  const logs = [];
  let sideEffects = 0;
  await assert.rejects(
    withLeaseHeartbeat({
      state: {
        async renewJobLease() { throw new Error("lease expired"); }
      },
      jobId: "shutdown-review:2026-12-29",
      workerId: "worker-one",
      intervalMs: 5,
      log: (message) => logs.push(message),
      work: async ({ assertLease }) => {
        await new Promise((resolve) => setTimeout(resolve, 20));
        assertLease();
        sideEffects += 1;
      }
    }),
    /lease lost/
  );
  assert.equal(sideEffects, 0);
  assert.equal(logs.length, 1);
});

test("does not persist shutdown changes or complete a job after its lease is lost during Tod's decision", async () => {
  const now = new Date("2026-12-29T12:00:00.000Z");
  const calls = [];
  const state = {
    async getWorkday() {
      return {
        status: "active",
        decision: "approved",
        started_at: new Date(now.getTime() - 6 * 60 * 60 * 1000).toISOString(),
        version: 2,
        agents: []
      };
    },
    async renewJobLease() { throw new Error("lease expired"); },
    async updateWorkday() { calls.push("update"); },
    async appendEvent() { calls.push("event"); },
    async transitionAgent() { calls.push("transition"); },
    async completeJob() { calls.push("complete"); }
  };
  await assert.rejects(
    processReviewJob({
      state,
      job: { job_id: "shutdown-review:2026-12-29", workday_id: "2026-12-29", job_type: "shutdown_review" },
      workerId: "worker-one",
      now,
      heartbeatIntervalMs: 1,
      decide: async () => {
        await new Promise((resolve) => setTimeout(resolve, 100));
        return { decision: "end", reason: "Finished." };
      }
    }),
    /lease lost/
  );
  assert.deepEqual(calls, []);
});

test("processReviewJob forwards jobId, workerId, and leaseAttempt to renewals, shutdown mutations, and completion", async () => {
  const now = new Date("2026-12-29T12:00:00.000Z");
  const startedAt = new Date(now.getTime() - 6 * 60 * 60 * 1000).toISOString();
  const seenLeases = [];
  let completion;
  let workday = {
    status: "active",
    decision: "approved",
    started_at: startedAt,
    version: 2,
    shutdown_started_at: null,
    agents: []
  };
  const state = {
    async getWorkday() { return structuredClone(workday); },
    async updateWorkday(_id, patch, version, lease) {
      seenLeases.push({ op: "updateWorkday", lease });
      if (patch.shutdown_started) workday.shutdown_started_at = now.toISOString();
      else if (patch.status) workday.status = patch.status;
      workday.version = version + 1;
      return { workday: structuredClone(workday) };
    },
    async appendEvent(_id, _event, lease) { seenLeases.push({ op: "appendEvent", lease }); },
    async transitionAgent(_id, _agentId, _status, _seq, lease) { seenLeases.push({ op: "transitionAgent", lease }); },
    async renewJobLease(_jobId, options) { seenLeases.push({ op: "renew", leaseAttempt: options.leaseAttempt }); return { renewed: true }; },
    async completeJob(jobId, options) { completion = { jobId, ...options }; }
  };
  const result = await processReviewJob({
    state,
    job: { job_id: "shutdown-review:2026-12-29", workday_id: "2026-12-29", job_type: "shutdown_review", attempts: 3 },
    workerId: "worker-three",
    now,
    leaseNow: () => "2026-12-29T12:00:05.000Z",
    decide: async () => ({ decision: "end", reason: "Closing." })
  });
  assert.equal(result.status, "shutdown");
  assert.ok(seenLeases.length >= 4);
  for (const entry of seenLeases.filter((item) => item.lease)) {
    assert.deepEqual(entry.lease, {
      jobId: "shutdown-review:2026-12-29",
      workerId: "worker-three",
      leaseAttempt: 3,
      now: "2026-12-29T12:00:05.000Z"
    });
  }
  assert.equal(completion.workerId, "worker-three");
  assert.equal(completion.leaseAttempt, 3);
  assert.equal(completion.now, "2026-12-29T12:00:05.000Z");
});

test("background worker polls active workday tasks only when a trusted execution service is injected", async () => {
  const { runCompanyWorker } = await import("../src/worker.js");
  const processed = [];
  const logs = [];
  let stop = false;
  const state = {
    async getWorkday() { return { status: "active", decision: "approved" }; },
    async listTasks() {
      return { tasks: [{ task_id: "task-1", assigned_agent_id: "J1", status: "queued" }] };
    },
    async claimJob() { return { job: null }; }
  };
  await runCompanyWorker({
    env: {
      GEMINI_API_KEY: "test-key",
      COMPANY_STATE_API_URL: "https://state.example",
      COMPANY_STATE_API_TOKEN: "test-token"
    },
    state,
    executionService: {
      async processTask(args) {
        processed.push(args);
        return { status: "completed" };
      }
    },
    workerId: "worker-test",
    shouldStop: () => stop,
    sleep: async () => { stop = true; },
    log: (message) => logs.push(message)
  });
  assert.deepEqual(processed, [{ taskId: "task-1", agentId: "J1", workerId: "worker-test" }]);
  assert.ok(logs.some((message) => message.includes("Processed 1 eligible")));
});

test("background worker leaves agent task execution disabled without trusted dependencies", async () => {
  const { runCompanyWorker } = await import("../src/worker.js");
  const logs = [];
  let stop = false;
  await runCompanyWorker({
    env: {
      GEMINI_API_KEY: "test-key",
      COMPANY_STATE_API_URL: "https://state.example",
      COMPANY_STATE_API_TOKEN: "test-token"
    },
    state: { async claimJob() { return { job: null }; } },
    shouldStop: () => stop,
    sleep: async () => { stop = true; },
    log: (message) => logs.push(message)
  });
  assert.ok(logs.some((message) => message.includes("execution is disabled")));
});


test("background worker constructs a workday-scoped execution service through the trusted factory", async () => {
  const { runCompanyWorker } = await import("../src/worker.js");
  const seen = [];
  let stop = false;
  await runCompanyWorker({
    env: {
      GEMINI_API_KEY: "test-key",
      COMPANY_STATE_API_URL: "https://state.example",
      COMPANY_STATE_API_TOKEN: "test-token",
      COMPANY_SOURCE_COMMIT_SHA: "b".repeat(40)
    },
    state: {
      async getWorkday(id) {
        assert.match(id, /^\d{4}-\d{2}-\d{2}$/);
        return { status: "active", decision: "approved" };
      },
      async listTasks() {
        return { tasks: [{ task_id: "task-factory", assigned_agent_id: "S1", status: "queued" }] };
      },
      async claimJob() { return { job: null }; }
    },
    executionServiceFactory: async ({ workdayId, expectedSourceCommitSha }) => {
      seen.push(["factory", workdayId, expectedSourceCommitSha]);
      return { async processTask(args) { seen.push(["task", args]); return { status: "completed" }; } };
    },
    workerId: "factory-worker",
    shouldStop: () => stop,
    sleep: async () => { stop = true; },
    log: () => {}
  });
  assert.equal(seen[0][0], "factory");
  assert.equal(seen[0][2], "b".repeat(40));
  assert.equal(seen[1][0], "task");
  assert.equal(seen[1][1].agentId, "S1");
});

test("background worker refuses factory-based execution without an approved source commit SHA", async () => {
  const { runCompanyWorker } = await import("../src/worker.js");
  await assert.rejects(
    runCompanyWorker({
      env: {
        GEMINI_API_KEY: "test-key",
        COMPANY_STATE_API_URL: "https://state.example",
        COMPANY_STATE_API_TOKEN: "test-token"
      },
      state: { async claimJob() { return { job: null }; } },
      executionServiceFactory: async () => ({ async processTask() {} }),
      shouldStop: () => true,
      log: () => {}
    }),
    /COMPANY_SOURCE_COMMIT_SHA/
  );
});


test("background worker disposes factory-managed workspaces when a workday becomes ineligible", async () => {
  const { runCompanyWorker } = await import("../src/worker.js");
  let stop = false;
  let reads = 0;
  let disposed = 0;
  let factoryCalls = 0;
  await runCompanyWorker({
    env: {
      GEMINI_API_KEY: "test-key",
      COMPANY_STATE_API_URL: "https://state.example",
      COMPANY_STATE_API_TOKEN: "test-token",
      COMPANY_SOURCE_COMMIT_SHA: "b".repeat(40)
    },
    state: {
      async getWorkday() {
        reads += 1;
        return reads === 1
          ? { status: "active", decision: "approved" }
          : { status: "active", decision: "approved", shutdown_started_at: "2026-12-30T12:00:00.000Z" };
      },
      async claimJob() { return { job: null }; }
    },
    executionServiceFactory: async () => {
      factoryCalls += 1;
      return { async processTask() {}, async dispose() { disposed += 1; } };
    },
    shouldStop: () => stop,
    sleep: async () => { if (reads >= 2) stop = true; },
    log: () => {}
  });
  assert.equal(factoryCalls, 1);
  assert.equal(disposed, 1);
});

test("background worker disposes factory-managed workspaces on graceful stop", async () => {
  const { runCompanyWorker } = await import("../src/worker.js");
  let stop = false;
  let disposed = 0;
  await runCompanyWorker({
    env: {
      GEMINI_API_KEY: "test-key",
      COMPANY_STATE_API_URL: "https://state.example",
      COMPANY_STATE_API_TOKEN: "test-token",
      COMPANY_SOURCE_COMMIT_SHA: "b".repeat(40)
    },
    state: {
      async getWorkday() { return { status: "active", decision: "approved" }; },
      async claimJob() { return { job: null }; }
    },
    executionServiceFactory: async () => ({
      async processTask() {},
      async dispose() { disposed += 1; }
    }),
    shouldStop: () => stop,
    sleep: async () => { stop = true; },
    log: () => {}
  });
  assert.equal(disposed, 1);
});
