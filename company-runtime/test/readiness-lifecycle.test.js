import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { handleCompanyStateRequest } from "../../company_state.js";
import { createCompanyStateClient } from "../src/state-client.js";
import { createStateApiAuditWriter } from "../src/state-api-audit-writer.js";
import { runWakeSequence } from "../src/wake-orchestrator.js";
import { runShutdownSequence } from "../src/shutdown-orchestrator.js";
import { createPatchReviewStore } from "../src/patch-review.js";
import { createLogsArchiveExporter } from "../src/logs-archive-exporter.js";
import { COMPANY_AGENTS, MINIMUM_WORK_DURATION_MS } from "../src/workday-policy.js";

const TOKEN = "disposable-readiness-test-token";

function createDisposableD1() {
  const sqlite = new DatabaseSync(":memory:");
  for (const migration of [
    "0004_company_runtime.sql",
    "0005_company_runtime_jobs.sql",
    "0006_company_shutdown_recovery.sql",
    "0007_company_tasks.sql",
    "0008_company_task_retries.sql",
    "0009_company_patch_reviews.sql",
    "0010_company_audit_events.sql",
    "0013_company_breaks.sql"
  ]) {
    sqlite.exec(readFileSync(new URL(`../../migrations/${migration}`, import.meta.url), "utf8"));
  }
  const statementValues = new WeakMap();
  const db = {
    prepare(sql) {
      let values = [];
      const stmt = {
        sql,
        bind(...args) {
          values = args;
          statementValues.set(stmt, args);
          return stmt;
        },
        async first() { return sqlite.prepare(sql).get(...values) ?? null; },
        async all() { return { results: sqlite.prepare(sql).all(...values) }; },
        async run() { return { meta: { changes: Number(sqlite.prepare(sql).run(...values).changes) } }; }
      };
      return stmt;
    },
    async batch(statements) {
      sqlite.exec("BEGIN IMMEDIATE");
      try {
        const results = statements.map((statement) => {
          const result = sqlite.prepare(statement.sql).run(...(statementValues.get(statement) || []));
          return { meta: { changes: Number(result.changes) } };
        });
        sqlite.exec("COMMIT");
        return results;
      } catch (error) {
        sqlite.exec("ROLLBACK");
        throw error;
      }
    },
    close() { sqlite.close(); }
  };

  const state = createCompanyStateClient({
    baseUrl: "https://pond-disposable.test",
    token: TOKEN,
    fetchImpl: async (url, options) => {
      const request = new Request(url, options);
      return handleCompanyStateRequest(request, { DB: db, COMPANY_STATE_API_TOKEN: TOKEN }, new URL(request.url));
    }
  });
  return { db, state, sqlite };
}

function createFakeAtomicArchiveClient() {
  const files = new Map();
  let version = 0;
  return {
    files,
    async getFile({ path, ref }) {
      assert.equal(ref, "logs");
      const entry = files.get(path);
      if (!entry) throw Object.assign(new Error("Not found"), { status: 404 });
      return { content: entry.content, sha: entry.sha };
    },
    async compareAndSwapFile({ path, branch, expectedSha, content }) {
      assert.equal(branch, "logs");
      const current = files.get(path) || null;
      if ((current?.sha ?? null) !== expectedSha) return { status: "conflict" };
      const nextSha = `sha-${++version}`;
      files.set(path, { content, sha: nextSha });
      return { status: "success", sha: nextSha };
    }
  };
}

test("full Pond readiness lifecycle on disposable SQLite (0004-0010): wake, 2h policy, task/audit, patch review, shutdown/recovery, and logs export", async () => {
  const { db, state } = createDisposableD1();
  try {
    const wakeAt = new Date("2026-12-30T02:30:00.000Z"); // 08:00 Asia/Kolkata
    const wake = await runWakeSequence({
      state,
      date: wakeAt,
      timeZone: "Asia/Kolkata",
      decide: async () => ({ decision: "approved", reason: "Start readiness test." })
    });
    assert.equal(wake.status, "active");
    assert.equal(wake.workdayId, "2026-12-30");
    assert.equal(MINIMUM_WORK_DURATION_MS, 2 * 60 * 60 * 1000);

    const workday = await state.getWorkday("2026-12-30");
    assert.equal(workday.agents.length, 15);
    assert.equal(workday.agents.every((a) => a.status === "active"), true);
    assert.deepEqual(workday.agents.map((a) => a.agent_id), COMPANY_AGENTS.map((a) => a.id));

    // Canonical D1 audit writer fails closed and strips secrets + private reasoning.
    const audit = createStateApiAuditWriter({ state });
    const [dupA, dupB] = await Promise.all([
      audit({
        event: "agent_task_started",
        eventId: "readiness-evt-1",
        workdayId: "2026-12-30",
        agentId: "J1",
        summary: "Started with sk-proj-1234567890abcdefghij",
        access_token: "secret-access-token",
        chain_of_thought: "private internal reasoning must never persist",
        thinking: "hidden thought must never persist"
      }),
      audit({
        event: "agent_task_started",
        eventId: "readiness-evt-1",
        workdayId: "2026-12-30",
        agentId: "J1",
        summary: "Started with sk-proj-1234567890abcdefghij"
      })
    ]);
    assert.deepEqual([dupA.status, dupB.status].sort(), ["appended", "duplicate"]);

    // Durable task creation & claiming.
    const taskResp = await state.createTask("2026-12-30", {
      title: "Harden auth helper",
      description: "Propose security-sensitive patch.",
      assigned_agent_id: "J1",
      idempotency_key: "readiness-task-1",
      priority: 1
    });
    const taskId = taskResp.task.task_id;
    const claimedTask = await state.claimTask({
      taskId,
      agentId: "J1",
      workerId: "pond-worker:readiness",
      now: "2026-12-30T02:35:00.000Z"
    });
    assert.equal(claimedTask.task.task_id, taskId);

    // Durable patch submission -> Kael security review -> Lyra QA approval + passing test -> promote.
    const patchStore = createPatchReviewStore({ state, workdayId: "2026-12-30", audit });
    const createdPatch = await patchStore.create({
      agentId: "J1",
      taskId,
      title: "Guard company_state.js",
      path: "company_state.js",
      content: "export const ok = true;\n"
    });
    await patchStore.assignReviewers({ proposalId: createdPatch.id, actorId: "M2", reviewerIds: ["S2", "S5"] });
    await patchStore.review({ proposalId: createdPatch.id, reviewerId: "S2", decision: "approved", note: "Security ok." });
    await patchStore.review({ proposalId: createdPatch.id, reviewerId: "S5", decision: "approved", note: "QA ok." });
    await patchStore.recordTestResult({
      proposalId: createdPatch.id,
      runnerId: "S5",
      passed: true,
      workspace: "company-runtime",
      command: "npm test",
      summary: "All checks green."
    });
    const promoted = await patchStore.authorizePromotion({
      proposalId: createdPatch.id,
      actorId: "Tod",
      promoter: async () => ({ applied: true })
    });
    assert.equal(promoted.proposal.status, "promoted");

    await state.finishTask(taskId, {
      workerId: "pond-worker:readiness",
      status: "completed",
      resultSummary: "Patch promoted after Kael and Lyra verification.",
      now: "2026-12-30T02:36:00.000Z"
    });

    const startedMs = Date.parse(workday.started_at);
    const atIso = (offsetMs) => new Date(startedMs + offsetMs).toISOString();

    // Requested 1-hour duration MUST remain blocked by the 2-hour minimum policy.
    const oneHourAt = atIso(60 * 60 * 1000);
    const earlyClaim = await state.claimJob({
      workerId: "pond-worker:1",
      jobId: "shutdown-review:2026-12-30",
      includeNotDue: true,
      now: oneHourAt
    });
    const oneHourCheck = await runShutdownSequence({
      state,
      workdayId: "2026-12-30",
      now: new Date(oneHourAt), // exactly 1 hour after started_at
      reviewRequested: true,
      lease: { jobId: earlyClaim.job.job_id, workerId: "pond-worker:1", leaseAttempt: earlyClaim.job.attempts },
      leaseNow: () => oneHourAt,
      decide: async () => { throw new Error("Tod must not approve shutdown before 2h minimum."); }
    });
    assert.equal(oneHourCheck.status, "minimum_not_reached");
    const fiveHoursAt = atIso(5 * 60 * 60 * 1000);
    await state.completeJob(earlyClaim.job.job_id, {
      workerId: "pond-worker:1",
      leaseAttempt: earlyClaim.job.attempts,
      rescheduleAt: fiveHoursAt,
      now: atIso(60 * 60 * 1000 + 1000)
    });

    // Simulated worker crash mid-shutdown after 5h, followed by recovery on attempt 3.
    const claim2 = await state.claimJob({
      workerId: "pond-worker:2",
      now: fiveHoursAt
    });
    const origTransition = state.transitionAgent;
    let count = 0;
    const crashingState = {
      ...state,
      async transitionAgent(...args) {
        if (count === 3) throw new Error("simulated crash");
        count += 1;
        return origTransition(...args);
      }
    };
    let todCalls = 0;
    await assert.rejects(
      () => runShutdownSequence({
        state: crashingState,
        workdayId: "2026-12-30",
        now: new Date(fiveHoursAt),
        reviewRequested: true,
        lease: { jobId: claim2.job.job_id, workerId: "pond-worker:2", leaseAttempt: claim2.job.attempts },
        leaseNow: () => atIso(5 * 60 * 60 * 1000 + 5000),
        decide: async () => { todCalls += 1; return { decision: "end", reason: "Session complete." }; }
      }),
      /simulated crash/
    );
    assert.equal(todCalls, 1);

    // Lease expires and worker 3 recovers without asking Tod again.
    const recoverAt = atIso(5 * 60 * 60 * 1000 + 121_000);
    const claim3 = await state.claimJob({
      workerId: "pond-worker:3",
      now: recoverAt
    });
    assert.equal(claim3.job.attempts, 3);
    const recovered = await runShutdownSequence({
      state,
      workdayId: "2026-12-30",
      now: new Date(recoverAt),
      reviewRequested: true,
      lease: { jobId: claim3.job.job_id, workerId: "pond-worker:3", leaseAttempt: claim3.job.attempts },
      leaseNow: () => atIso(5 * 60 * 60 * 1000 + 125_000),
      decide: async () => { todCalls += 1; return { decision: "end" }; }
    });
    assert.equal(recovered.status, "shutdown");
    assert.equal(recovered.resumed, true);
    assert.equal(todCalls, 1);
    const closed = await state.getWorkday("2026-12-30");
    assert.equal(closed.status, "shutdown");
    assert.equal(closed.agents.every((a) => a.status === "idle"), true);

    // Logs archive exporter rejects non-atomic Contents API clients (fail-closed).
    assert.throws(
      () => createLogsArchiveExporter({ state, githubClient: { getFile: async () => null, createFile: async () => ({}) } }),
      /compareAndSwapFile/
    );

    // Export canonical D1 audit events to daily logs/YYYY-MM-DD.jsonl idempotently.
    const fakeArchive = createFakeAtomicArchiveClient();
    const today = new Date().toISOString().slice(0, 10);
    const exporter = createLogsArchiveExporter({ state, githubClient: fakeArchive });
    const firstExport = await exporter.exportDate({ date: today, workdayId: "2026-12-30" });
    assert.ok(firstExport.total >= 7);
    assert.equal(firstExport.appended, firstExport.total);
    assert.equal(firstExport.duplicates, 0);

    // Re-running export produces zero duplicates.
    const secondExport = await exporter.exportDate({ date: today, workdayId: "2026-12-30" });
    assert.equal(secondExport.appended, 0);
    assert.equal(secondExport.duplicates, firstExport.total);

    const jsonl = fakeArchive.files.get(`logs/${today}.jsonl`).content;
    assert.equal(jsonl.includes("sk-proj-1234567890abcdefghij"), false);
    assert.equal(jsonl.includes("secret-access-token"), false);
    assert.equal(jsonl.includes("private internal reasoning must never persist"), false);
    assert.equal(jsonl.includes("hidden thought must never persist"), false);
    assert.ok(jsonl.includes("[STRIPPED_PRIVATE_REASONING]"));
    assert.ok(jsonl.includes("[REDACTED]"));
  } finally {
    db.close();
  }
});

test("canonical D1 audit endpoint fails closed when D1 binding is unavailable", async () => {
  const req = new Request("https://pond-disposable.test/api/company/state/audit-events", {
    method: "POST",
    headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify({ event_id: "evt-no-db", event_type: "agent_task_started", agent_id: "J1", payload: {} })
  });
  const res = await handleCompanyStateRequest(req, { COMPANY_STATE_API_TOKEN: TOKEN }, new URL(req.url));
  assert.equal(res.status, 503);
});
