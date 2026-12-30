import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { handleCompanyStateRequest } from "../../company_state.js";
import { createCompanyStateClient } from "../src/state-client.js";
import { runWakeSequence } from "../src/wake-orchestrator.js";
import {
  getBreakTotals,
  runBreakEntrySequence,
  runBreakResumeSequence,
  scheduleBreakSequence
} from "../src/break-orchestrator.js";
import { runShutdownSequence } from "../src/shutdown-orchestrator.js";
import { runCompanyWorker } from "../src/worker.js";
import { createLogsBranchWriter } from "../src/logs-branch-writer.js";
import { evaluateShutdownRequest, MINIMUM_WORK_DURATION_MS } from "../src/workday-policy.js";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TEST_DIR, "../..");
const TOKEN = "breaks-lifecycle-test-token";

function createTestD1() {
  const sqlite = new DatabaseSync(":memory:");
  for (const file of [
    "0004_company_runtime.sql",
    "0005_company_runtime_jobs.sql",
    "0006_company_shutdown_recovery.sql",
    "0007_company_tasks.sql",
    "0008_company_task_retries.sql",
    "0009_company_patch_reviews.sql",
    "0010_company_audit_events.sql",
    "0011_company_logs_archive.sql",
    "0013_company_breaks.sql"
  ]) {
    sqlite.exec(fs.readFileSync(path.join(REPO_ROOT, "migrations", file), "utf8"));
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
        async run() {
          const r = sqlite.prepare(sql).run(...values);
          return { meta: { changes: Number(r.changes) } };
        }
      };
      return stmt;
    },
    async batch(statements) {
      sqlite.exec("BEGIN IMMEDIATE");
      try {
        const results = statements.map((stmt) => {
          const r = sqlite.prepare(stmt.sql).run(...(statementValues.get(stmt) || []));
          return { meta: { changes: Number(r.changes) } };
        });
        sqlite.exec("COMMIT");
        return results;
      } catch (err) {
        sqlite.exec("ROLLBACK");
        throw err;
      }
    },
    close() { sqlite.close(); }
  };
  return db;
}

async function withStateServer(db, run) {
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? Buffer.concat(chunks) : undefined;
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const request = new Request(url.toString(), {
      method: req.method,
      headers: req.headers,
      body: req.method === "GET" || req.method === "HEAD" ? undefined : body
    });
    const response = await handleCompanyStateRequest(
      request,
      { DB: db, COMPANY_STATE_API_TOKEN: TOKEN },
      url
    );
    res.writeHead(response.status, Object.fromEntries(response.headers.entries()));
    res.end(Buffer.from(await response.arrayBuffer()));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const state = createCompanyStateClient({ baseUrl: `http://127.0.0.1:${addr.port}`, token: TOKEN });
  try {
    await run(state);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test("full break lifecycle enforces checkpoint-before-pause, sequential ordering, no-tasks-during-break, active-time exclusion, and crash recovery", async () => {
  const db = createTestD1();
  const workdayId = "2026-12-30";
  const startIso = "2026-12-30T02:30:00.000Z";
  try {
    await withStateServer(db, async (state) => {
      // 1. Wake up and sequentially activate all 15 agents
      const wake = await runWakeSequence({
        state,
        date: new Date("2026-12-30T02:30:00.000Z"),
        timeZone: "Asia/Kolkata",
        decide: async () => ({ decision: "approved", reason: "Start workday with break test." })
      });
      assert.equal(wake.status, "active");
      const booted = await state.getWorkday(workdayId);
      const baseMs = Date.parse(booted.started_at);
      const atMin = (m) => new Date(baseMs + m * 60 * 1000).toISOString();

      // Create a queued task to verify break blocks task claims atomically in D1
      const createdTask = await state.createTask(workdayId, {
        title: "Verify break gating",
        description: "Must not start during a break.",
        priority: 1,
        assigned_agent_id: "J1",
        idempotency_key: "break-gate-task-1",
        max_attempts: 2
      });
      const taskId = createdTask.task.task_id;

      // 2. Schedule break (idempotent)
      const sched = await scheduleBreakSequence({
        state,
        workdayId,
        breakId: "break:2026-12-30:lunch",
        scheduledStartAt: atMin(30),
        scheduledEndAt: atMin(75),
        reason: "Midday break"
      });
      assert.equal(sched.status, "scheduled");

      const began = await state.beginBreak(workdayId, "break:2026-12-30:lunch", {
        now: atMin(30)
      });
      assert.equal(began.break.status, "entering");

      // Out-of-order pause and pause-before-checkpoint must fail closed (409)
      await assert.rejects(
        () => state.transitionBreakAgent(workdayId, "break:2026-12-30:lunch", "M1", {
          action: "pause", sequence: 1, now: atMin(30)
        }),
        (err) => err.status === 409
      );
      await assert.rejects(
        () => state.transitionBreakAgent(workdayId, "break:2026-12-30:lunch", "M2", {
          action: "checkpoint", sequence: 2, checkpoint: { note: "ok" }, now: atMin(30)
        }).then(() => state.transitionBreakAgent(workdayId, "break:2026-12-30:lunch", "M2", {
          action: "pause", sequence: 2, now: atMin(31)
        })),
        (err) => err.status === 409
      );

      // Cannot activate break before all 15 agents pause
      await assert.rejects(
        () => state.activateBreak(workdayId, "break:2026-12-30:lunch"),
        (err) => err.status === 409
      );

      // Task claim MUST fail during entering break
      await assert.rejects(
        () => state.claimTask({ taskId, agentId: "J1", workerId: "w-1", now: atMin(35) }),
        (err) => err.status === 409
      );

      // Partial checkpoint + pause simulates crash mid-entry; runBreakEntrySequence recovers seamlessly
      await state.transitionBreakAgent(workdayId, "break:2026-12-30:lunch", "M1", {
        action: "checkpoint",
        sequence: 1,
        checkpoint: { note: "Saved secret sk-proj-1234567890abcdef", reasoning: "strip me" },
        now: atMin(30)
      });
      await state.transitionBreakAgent(workdayId, "break:2026-12-30:lunch", "M1", {
        action: "pause", sequence: 1, now: atMin(30)
      });

      const entered = await runBreakEntrySequence({
        state,
        workdayId,
        breakId: "break:2026-12-30:lunch",
        now: atMin(31),
        checkpointProvider: async ({ agent }) => ({ note: `${agent.id} checkpointed` })
      });
      assert.equal(entered.status, "active");
      assert.equal(entered.resumed, true);

      // Verify M1 checkpoint redacted secret and stripped private reasoning
      const duringBreak = await state.getWorkday(workdayId);
      const m1State = duringBreak.active_break.agent_states.find((s) => s.agent_id === "M1");
      assert.ok(!JSON.stringify(m1State.checkpoint).includes("sk-proj-1234567890abcdef"));
      assert.equal(m1State.checkpoint.reasoning, "[STRIPPED_PRIVATE_REASONING]");

      // Shutdown MUST refuse while break is active
      const claimedDuringBreak = await state.claimJob({
        workerId: "w-shut", jobId: `shutdown-review:${workdayId}`, includeNotDue: true, now: atMin(45)
      });
      const refusedShut = await runShutdownSequence({
        state,
        workdayId,
        now: new Date(atMin(45)),
        reviewRequested: true,
        lease: { jobId: claimedDuringBreak.job.job_id, workerId: "w-shut", leaseAttempt: claimedDuringBreak.job.attempts },
        decide: async () => { throw new Error("Tod must not be asked during an active break."); }
      });
      assert.equal(refusedShut.status, "break_in_progress");
      await state.completeJob(claimedDuringBreak.job.job_id, {
        workerId: "w-shut",
        rescheduleAt: atMin(300),
        now: atMin(46),
        leaseAttempt: claimedDuringBreak.job.attempts
      });

      // Worker loop must NOT poll or execute tasks during an active break
      const polled = [];
      let loops = 0;
      await runCompanyWorker({
        env: {
          GEMINI_API_KEY: "test-key",
          COMPANY_STATE_API_URL: "https://state.example.test",
          COMPANY_STATE_API_TOKEN: TOKEN
        },
        state: {
          getWorkday: () => state.getWorkday(workdayId),
          listTasks: async () => { polled.push("listed"); return { tasks: [] }; },
          claimJob: async () => { loops += 1; return { job: null }; }
        },
        executionService: { processTask: async () => { polled.push("executed"); return { status: "completed" }; } },
        sleep: async () => {},
        shouldStop: () => loops >= 1,
        log: () => {}
      });
      assert.deepEqual(polled, []);

      // 3. Simulate crash mid-resume: transition to resuming, resume M1, then let runBreakResumeSequence recover
      await state.startBreakResume(workdayId, "break:2026-12-30:lunch", { now: atMin(75) });
      await state.transitionBreakAgent(workdayId, "break:2026-12-30:lunch", "M1", {
        action: "resume", sequence: 1, now: atMin(75)
      });
      const resumed = await runBreakResumeSequence({
        state,
        workdayId,
        breakId: "break:2026-12-30:lunch",
        now: atMin(75)
      });
      assert.equal(resumed.status, "completed");
      assert.equal(resumed.resumed, true);
      assert.equal(resumed.durationMs, 45 * 60 * 1000);

      // Now task claiming succeeds again after break completes!
      const claimedTask = await state.claimTask({
        taskId, agentId: "J1", workerId: "w-1", now: atMin(76)
      });
      assert.equal(claimedTask.task.task_id, taskId);

      // 4. Verify break time is EXCLUDED from the 2-hour minimum active session policy!
      const afterBreak = await state.getWorkday(workdayId);
      const totals = getBreakTotals(afterBreak);
      assert.equal(totals.completedBreakMs, 45 * 60 * 1000);
      assert.equal(totals.activeBreakStartedAt, null);

      // 2h 15m wall time minus 45m break = 1h 30m active work -> MUST refuse shutdown
      const tooEarly = evaluateShutdownRequest({
        startedAt: afterBreak.started_at,
        now: atMin(135),
        geminiDecision: "end",
        totalBreakMs: totals.completedBreakMs
      });
      assert.equal(tooEarly.allowed, false);
      assert.equal(tooEarly.status, "minimum_not_reached");
      assert.equal(tooEarly.timing.elapsedMs, 90 * 60 * 1000);
      assert.equal(tooEarly.timing.wallElapsedMs, 135 * 60 * 1000);

      // 2h 45m wall time minus 45m break = 2h 00m active work -> ALLOWED
      const eligibleNow = evaluateShutdownRequest({
        startedAt: afterBreak.started_at,
        now: atMin(165),
        geminiDecision: "end",
        totalBreakMs: totals.completedBreakMs
      });
      assert.equal(eligibleNow.allowed, true);
      assert.equal(eligibleNow.timing.elapsedMs, MINIMUM_WORK_DURATION_MS);

      // 5. Verify break & console event types are accepted by logs-branch-writer
      let stored = "";
      const writer = createLogsBranchWriter({
        readLog: async () => (stored ? { content: stored, sha: "abc" } : null),
        compareAndSwapLog: async ({ content }) => { stored = content; return { status: "success", sha: "def" }; },
        now: () => new Date("2026-12-30T00:00:00.000Z")
      });
      const r1 = await writer.append({ event: "break_started", eventId: "b:1", agentId: "Tod" });
      const r2 = await writer.append({ event: "break_completed", eventId: "b:2", agentId: "Tod" });
      const r3 = await writer.append({ event: "console_break_scheduled", eventId: "c:1", agentId: "system" });
      assert.equal(r1.status, "appended");
      assert.equal(r2.status, "appended");
      assert.equal(r3.status, "appended");
    });
  } finally {
    db.close();
  }
});
