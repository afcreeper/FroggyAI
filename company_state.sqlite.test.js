import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { handleCompanyStateRequest } from "./company_state.js";

const token = "isolated-sqlite-company-state-token";
const roster = [
  ["M1", "Arthur", "Strategic Director"], ["M2", "Elena", "Operations Manager"],
  ["S1", "Silas", "Architect"], ["S2", "Kael", "Security Lead"],
  ["S3", "Mira", "DevOps"], ["S4", "Jax", "Performance"], ["S5", "Lyra", "QA"],
  ["J1", "Pip", "Junior Engineer"], ["J2", "Dot", "Junior Engineer"],
  ["J3", "Ren", "Junior Engineer"], ["J4", "Finn", "Junior Engineer"],
  ["J5", "Kai", "Junior Engineer"], ["J6", "Neo", "Junior Engineer"],
  ["J7", "Sol", "Junior Engineer"], ["J8", "Lux", "Junior Engineer"]
].map(([agent_id, name, role], index) => ({ agent_id, name, role, status: "idle", sequence: index + 1 }));

function createD1() {
  const sqlite = new DatabaseSync(":memory:");
  let lastError = null;
  sqlite.exec(readFileSync(new URL("./migrations/0002_auth_system.sql", import.meta.url), "utf8"));
  sqlite.exec(readFileSync(new URL("./migrations/0004_company_runtime.sql", import.meta.url), "utf8"));
  sqlite.exec(readFileSync(new URL("./migrations/0005_company_runtime_jobs.sql", import.meta.url), "utf8"));
  sqlite.exec(readFileSync(new URL("./migrations/0006_company_shutdown_recovery.sql", import.meta.url), "utf8"));
  sqlite.exec(readFileSync(new URL("./migrations/0007_company_tasks.sql", import.meta.url), "utf8"));
  sqlite.exec(readFileSync(new URL("./migrations/0008_company_task_retries.sql", import.meta.url), "utf8"));
  sqlite.exec(readFileSync(new URL("./migrations/0009_company_patch_reviews.sql", import.meta.url), "utf8"));
  sqlite.exec(readFileSync(new URL("./migrations/0010_company_audit_events.sql", import.meta.url), "utf8"));
  sqlite.exec(readFileSync(new URL("./migrations/0011_company_logs_archive.sql", import.meta.url), "utf8"));
  sqlite.exec(readFileSync(new URL("./migrations/0012_company_console_roles.sql", import.meta.url), "utf8"));
  sqlite.exec(readFileSync(new URL("./migrations/0013_company_breaks.sql", import.meta.url), "utf8"));
  const db = {
    prepare(sql) {
      let values = [];
      return {
        sql,
        bind(...args) { values = args; return this; },
        async first() {
          try { return sqlite.prepare(sql).get(...values) ?? null; }
          catch (error) { lastError = error; throw error; }
        },
        async all() {
          try { return { results: sqlite.prepare(sql).all(...values) }; }
          catch (error) { lastError = error; throw error; }
        },
        async run() {
          try {
            const result = sqlite.prepare(sql).run(...values);
            return { meta: { changes: Number(result.changes) } };
          } catch (error) { lastError = error; throw error; }
        }
      };
    },
    get lastError() { return lastError; },
    seedWorkday(workdayId) {
      sqlite.prepare("INSERT INTO company_workdays (workday_id, decision, reason, status) VALUES (?, 'approved', 'isolated integration test', 'waking')").run(workdayId);
      const insert = sqlite.prepare("INSERT INTO company_agents (workday_id, agent_id, name, role, status, sequence) VALUES (?, ?, ?, ?, 'idle', ?)");
      for (const agent of roster) insert.run(workdayId, agent.agent_id, agent.name, agent.role, agent.sequence);
    },
    async batch(statements) {
      sqlite.exec("BEGIN IMMEDIATE");
      try {
        const results = statements.map((statement) => {
          const result = sqlite.prepare(statement.sql).run(...statementValues.get(statement));
          return { meta: { changes: Number(result.changes) } };
        });
        sqlite.exec("COMMIT");
        return results;
      } catch (error) {
        lastError = error;
        sqlite.exec("ROLLBACK");
        throw error;
      }
    },
    close() { sqlite.close(); }
  };
  const originalPrepare = db.prepare;
  const statementValues = new WeakMap();
  db.prepare = (sql) => {
    const statement = originalPrepare(sql);
    const originalBind = statement.bind;
    statement.bind = (...args) => {
      statementValues.set(statement, args);
      originalBind.apply(statement, args);
      return statement;
    };
    return statement;
  };
  return db;
}

async function call(db, path, { method = "GET", body } = {}) {
  const request = new Request("https://pond.test" + path, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  return handleCompanyStateRequest(request, { DB: db, COMPANY_STATE_API_TOKEN: token }, new URL(request.url));
}

async function createActiveWorkday(db) {
  db.seedWorkday("2026-12-29");
  const activated = await call(db, "/api/company/state/workdays/2026-12-29", {
    method: "PATCH",
    body: { status: "active", started_at: "2026-12-29T08:00:00.000Z", expected_version: 1 }
  });
  assert.equal(activated.status, 200, JSON.stringify(await activated.clone().json()) + (db.lastError ? ` SQL: ${db.lastError.stack}` : ""));
}

test("real SQLite migrations persist activation and its five-hour review job atomically", async () => {
  const db = createD1();
  try {
    await createActiveWorkday(db);
    const workday = await (await call(db, "/api/company/state/workdays/2026-12-29")).json();
    assert.equal(workday.status, "active");
    assert.equal(workday.agents.length, 15);
    const row = await db.prepare("SELECT job_id, status, run_at FROM company_runtime_jobs").bind().first();
    assert.equal(row.job_id, "shutdown-review:2026-12-29");
    assert.equal(row.status, "pending");
    assert.equal(row.run_at, "2026-12-29T13:00:00.000Z");
  } finally { db.close(); }
});

test("real SQLite atomic claim lets only one concurrent worker own a due job", async () => {
  const db = createD1();
  try {
    await createActiveWorkday(db);
    const claim = (worker_id) => call(db, "/api/company/state/jobs/claim", {
      method: "POST",
      body: { worker_id, now: "2026-12-29T13:00:00.000Z", lease_seconds: 120 }
    });
    const responses = await Promise.all([claim("worker-a"), claim("worker-b")]);
    const payloads = await Promise.all(responses.map((response) => response.json()));
    assert.equal(payloads.filter((item) => item.job !== null).length, 1);
    assert.equal(payloads.filter((item) => item.job === null).length, 1);
    const stored = await db.prepare("SELECT status, worker_id, attempts FROM company_runtime_jobs").bind().first();
    assert.equal(stored.status, "running");
    assert.ok(["worker-a", "worker-b"].includes(stored.worker_id));
    assert.equal(stored.attempts, 1);
  } finally { db.close(); }
});

test("real SQLite lease expiry permits recovery and blocks the former owner", async () => {
  const db = createD1();
  try {
    await createActiveWorkday(db);
    const claim = await call(db, "/api/company/state/jobs/claim", {
      method: "POST",
      body: { worker_id: "worker-a", now: "2026-12-29T13:00:00.000Z", lease_seconds: 120 }
    });
    assert.ok((await claim.json()).job);
    const reclaimed = await call(db, "/api/company/state/jobs/claim", {
      method: "POST",
      body: { worker_id: "worker-b", now: "2026-12-29T13:02:01.000Z", lease_seconds: 120 }
    });
    assert.equal((await reclaimed.json()).job.attempts, 2);
    const staleCompletion = await call(db, "/api/company/state/jobs/shutdown-review:2026-12-29/complete", {
      method: "POST", body: { worker_id: "worker-a" }
    });
    assert.equal(staleCompletion.status, 409);
    const expiredOwnerCompletion = await call(db, "/api/company/state/jobs/shutdown-review:2026-12-29/complete", {
      method: "POST",
      body: { worker_id: "worker-b", now: "2026-12-29T13:04:01.000Z" }
    });
    assert.equal(expiredOwnerCompletion.status, 409);
    const ownerRenewal = await call(db, "/api/company/state/jobs/shutdown-review:2026-12-29/renew", {
      method: "POST",
      body: { worker_id: "worker-b", now: "2026-12-29T13:02:30.000Z", lease_seconds: 120 }
    });
    assert.equal(ownerRenewal.status, 200);
    const completed = await call(db, "/api/company/state/jobs/shutdown-review:2026-12-29/complete", {
      method: "POST",
      body: { worker_id: "worker-b", now: "2026-12-29T13:02:31.000Z" }
    });
    assert.equal(completed.status, 200);
    const stored = await db.prepare("SELECT status, attempts FROM company_runtime_jobs").bind().first();
    assert.equal(stored.status, "completed");
    assert.equal(stored.attempts, 2);
  } finally { db.close(); }
});

async function claimShutdownJob(db, workerId, now = "2026-12-29T13:00:00.000Z", extra = {}) {
  const response = await call(db, "/api/company/state/jobs/claim", {
    method: "POST",
    body: { worker_id: workerId, now, lease_seconds: 120, ...extra }
  });
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.ok(data.job, `Expected ${workerId} to claim shutdown review job`);
  return {
    job_id: data.job.job_id,
    worker_id: workerId,
    lease_attempt: data.job.attempts,
    now
  };
}

test("durable shutdown intent gates and resumes reverse-order agent transitions", async () => {
  const db = createD1();
  try {
    await createActiveWorkday(db);
    // Shutdown recovery starts from a fully-awake workday. The activation
    // helper intentionally tests only the atomic workday/job transition, so
    // seed the agent state explicitly for this focused shutdown-order test.
    await db.prepare("UPDATE company_agents SET status = 'active' WHERE workday_id = ?").bind("2026-12-29").run();
    const lease = await claimShutdownJob(db, "worker-a", "2026-12-29T13:00:00.000Z");

    const intent = await call(db, "/api/company/state/workdays/2026-12-29", {
      method: "PATCH",
      body: { shutdown_started: true, operation_id: "shutdown-started:2026-12-29", expected_version: 2, ...lease }
    });
    assert.equal(intent.status, 200, JSON.stringify(await intent.clone().json()));
    const marked = await intent.json();
    assert.ok(marked.workday.shutdown_started_at);

    // Repeated valid intent request by the live lease owner stays idempotent without bumping version.
    const replayIntent = await call(db, "/api/company/state/workdays/2026-12-29", {
      method: "PATCH",
      body: { shutdown_started: true, operation_id: "shutdown-started:2026-12-29", expected_version: 2, ...lease }
    });
    assert.equal(replayIntent.status, 200);
    assert.equal((await replayIntent.json()).already_shutting_down, true);

    const first = await call(db, "/api/company/state/workdays/2026-12-29/agents/J8", {
      method: "PUT", body: { status: "idle", sequence: 1, ...lease }
    });
    assert.equal(first.status, 200);
    // Idempotent replay of an already-idle agent succeeds for the live lease owner.
    const replayFirst = await call(db, "/api/company/state/workdays/2026-12-29/agents/J8", {
      method: "PUT", body: { status: "idle", sequence: 1, ...lease }
    });
    assert.equal(replayFirst.status, 200);
    assert.equal((await replayFirst.json()).already_idle, true);

    const outOfOrder = await call(db, "/api/company/state/workdays/2026-12-29/agents/J6", {
      method: "PUT", body: { status: "idle", sequence: 3, ...lease }
    });
    assert.equal(outOfOrder.status, 409);

    for (let index = 1; index < roster.length; index += 1) {
      const agent = roster[roster.length - 1 - index];
      const response = await call(db, `/api/company/state/workdays/2026-12-29/agents/${agent.agent_id}`, {
        method: "PUT", body: { status: "idle", sequence: index + 1, ...lease }
      });
      assert.equal(response.status, 200);
    }
    const beforeFinal = await (await call(db, "/api/company/state/workdays/2026-12-29")).json();
    assert.equal(beforeFinal.agents.filter((agent) => agent.status === "active").length, 0);
    const closed = await call(db, "/api/company/state/workdays/2026-12-29", {
      method: "PATCH",
      body: { status: "shutdown", operation_id: "shutdown-complete:2026-12-29", expected_version: beforeFinal.version, ...lease }
    });
    assert.equal(closed.status, 200, JSON.stringify(await closed.clone().json()));
    assert.equal((await closed.json()).workday.status, "shutdown");

    // Repeated final shutdown remains idempotent for the live lease owner.
    const replayClosed = await call(db, "/api/company/state/workdays/2026-12-29", {
      method: "PATCH",
      body: { status: "shutdown", operation_id: "shutdown-complete:2026-12-29", expected_version: beforeFinal.version, ...lease }
    });
    assert.equal(replayClosed.status, 200);
    assert.equal((await replayClosed.json()).already_shutdown, true);
  } finally { db.close(); }
});

test("shutdown agent transitions are rejected until durable shutdown intent exists", async () => {
  const db = createD1();
  try {
    await createActiveWorkday(db);
    const lease = await claimShutdownJob(db, "worker-a", "2026-12-29T13:00:00.000Z");
    const response = await call(db, "/api/company/state/workdays/2026-12-29/agents/J8", {
      method: "PUT", body: { status: "idle", sequence: 1, ...lease }
    });
    assert.equal(response.status, 409);
  } finally { db.close(); }
});

test("adversarial lease race rejects stale worker A on every shutdown mutation after worker B reclaims", async () => {
  const db = createD1();
  try {
    await createActiveWorkday(db);
    await db.prepare("UPDATE company_agents SET status = 'active' WHERE workday_id = ?").bind("2026-12-29").run();

    // 1. Worker A claims the job at 13:00:00 (lease expires at 13:02:00).
    const leaseA = await claimShutdownJob(db, "worker-a", "2026-12-29T13:00:00.000Z");

    // 2-3. Lease expires and Worker B reclaims the same job at 13:02:01.
    const leaseB = await claimShutdownJob(db, "worker-b", "2026-12-29T13:02:01.000Z");
    assert.equal(leaseB.lease_attempt, 2);
    const staleAt = "2026-12-29T13:02:02.000Z";

    // 4. Stale Worker A attempts to set shutdown intent -> REJECTED 409.
    const staleIntent = await call(db, "/api/company/state/workdays/2026-12-29", {
      method: "PATCH",
      body: { shutdown_started: true, expected_version: 2, ...leaseA, now: staleAt }
    });
    assert.equal(staleIntent.status, 409);
    const afterStaleIntent = await (await call(db, "/api/company/state/workdays/2026-12-29")).json();
    assert.equal(afterStaleIntent.shutdown_started_at, null);
    assert.equal(afterStaleIntent.version, 2);

    // Stale Worker A attempts shutdown announcement event -> REJECTED 409.
    const staleAnnounce = await call(db, "/api/company/state/workdays/2026-12-29/events", {
      method: "POST",
      body: { event_id: "shutdown-announced:2026-12-29", type: "tod_shutdown_announcement", speaker: "Tod", message: "stale", ...leaseA, now: staleAt }
    });
    assert.equal(staleAnnounce.status, 409);

    // Worker B sets durable shutdown intent and transitions J8 to idle.
    const validIntent = await call(db, "/api/company/state/workdays/2026-12-29", {
      method: "PATCH",
      body: { shutdown_started: true, expected_version: 2, ...leaseB, now: staleAt }
    });
    assert.equal(validIntent.status, 200);
    assert.equal((await call(db, "/api/company/state/workdays/2026-12-29/events", {
      method: "POST",
      body: { event_id: "shutdown-announced:2026-12-29", type: "tod_shutdown_announcement", speaker: "Tod", message: "ok", ...leaseB, now: staleAt }
    })).status, 200);

    // Stale Worker A retrying already-set shutdown intent MUST still get 409 (no idempotent 200 leak).
    const staleReplayIntent = await call(db, "/api/company/state/workdays/2026-12-29", {
      method: "PATCH",
      body: { shutdown_started: true, expected_version: 2, ...leaseA, now: staleAt }
    });
    assert.equal(staleReplayIntent.status, 409);

    // 5. Stale Worker A attempts agent transition (J8) -> REJECTED 409.
    const staleAgent = await call(db, "/api/company/state/workdays/2026-12-29/agents/J8", {
      method: "PUT",
      body: { status: "idle", sequence: 1, ...leaseA, now: staleAt }
    });
    assert.equal(staleAgent.status, 409);

    // Worker B transitions J8..M1 in reverse order.
    for (let index = 0; index < roster.length; index += 1) {
      const agent = roster[roster.length - 1 - index];
      const ok = await call(db, `/api/company/state/workdays/2026-12-29/agents/${agent.agent_id}`, {
        method: "PUT", body: { status: "idle", sequence: index + 1, ...leaseB, now: staleAt }
      });
      assert.equal(ok.status, 200);
    }

    // Stale Worker A retrying already-idle agent J8 MUST still get 409.
    const staleReplayAgent = await call(db, "/api/company/state/workdays/2026-12-29/agents/J8", {
      method: "PUT",
      body: { status: "idle", sequence: 1, ...leaseA, now: staleAt }
    });
    assert.equal(staleReplayAgent.status, 409);

    // 6. Stale Worker A attempts final workday shutdown -> REJECTED 409.
    const beforeFinal = await (await call(db, "/api/company/state/workdays/2026-12-29")).json();
    const staleFinal = await call(db, "/api/company/state/workdays/2026-12-29", {
      method: "PATCH",
      body: { status: "shutdown", expected_version: beforeFinal.version, ...leaseA, now: staleAt }
    });
    assert.equal(staleFinal.status, 409);
    assert.equal((await (await call(db, "/api/company/state/workdays/2026-12-29")).json()).status, "active");

    // Stale Worker A attempts shutdown complete event -> REJECTED 409.
    const staleCompleteEvent = await call(db, "/api/company/state/workdays/2026-12-29/events", {
      method: "POST",
      body: { event_id: "shutdown-complete:2026-12-29", type: "shutdown_sequence_completed", speaker: "Tod", message: "stale", ...leaseA, now: staleAt }
    });
    assert.equal(staleCompleteEvent.status, 409);

    // 7. Stale Worker A attempts job renewal and completion/rescheduling -> REJECTED 409.
    assert.equal((await call(db, "/api/company/state/jobs/shutdown-review:2026-12-29/renew", {
      method: "POST", body: { worker_id: "worker-a", lease_attempt: 1, now: staleAt }
    })).status, 409);
    assert.equal((await call(db, "/api/company/state/jobs/shutdown-review:2026-12-29/complete", {
      method: "POST", body: { worker_id: "worker-a", lease_attempt: 1, now: staleAt }
    })).status, 409);
    assert.equal((await call(db, "/api/company/state/jobs/shutdown-review:2026-12-29/complete", {
      method: "POST", body: { worker_id: "worker-a", lease_attempt: 1, reschedule_at: "2026-12-29T14:00:00.000Z", now: staleAt }
    })).status, 409);

    // Worker B completes shutdown cleanly.
    const validFinal = await call(db, "/api/company/state/workdays/2026-12-29", {
      method: "PATCH",
      body: { status: "shutdown", expected_version: beforeFinal.version, ...leaseB, now: staleAt }
    });
    assert.equal(validFinal.status, 200);
    assert.equal((await validFinal.json()).workday.status, "shutdown");

    // Stale Worker A retrying already-shutdown workday MUST still get 409.
    assert.equal((await call(db, "/api/company/state/workdays/2026-12-29", {
      method: "PATCH",
      body: { status: "shutdown", expected_version: beforeFinal.version, ...leaseA, now: staleAt }
    })).status, 409);

    assert.equal((await call(db, "/api/company/state/jobs/shutdown-review:2026-12-29/complete", {
      method: "POST", body: { worker_id: "worker-b", lease_attempt: 2, now: staleAt }
    })).status, 200);
  } finally { db.close(); }
});

test("lease expiring between JS check and D1 mutation is rejected even before another worker reclaims", async () => {
  const db = createD1();
  try {
    await createActiveWorkday(db);
    await db.prepare("UPDATE company_agents SET status = 'active' WHERE workday_id = ?").bind("2026-12-29").run();
    const lease = await claimShutdownJob(db, "worker-a", "2026-12-29T13:00:00.000Z");

    // Exact expiry boundary (lease_until === now) is rejected.
    const atBoundary = await call(db, "/api/company/state/workdays/2026-12-29", {
      method: "PATCH",
      body: { shutdown_started: true, expected_version: 2, ...lease, now: "2026-12-29T13:02:00.000Z" }
    });
    assert.equal(atBoundary.status, 409);

    // Past expiry is rejected with no mutation committed.
    const expired = await call(db, "/api/company/state/workdays/2026-12-29", {
      method: "PATCH",
      body: { shutdown_started: true, expected_version: 2, ...lease, now: "2026-12-29T13:02:01.000Z" }
    });
    assert.equal(expired.status, 409);
    assert.equal((await (await call(db, "/api/company/state/workdays/2026-12-29")).json()).shutdown_started_at, null);
  } finally { db.close(); }
});

test("monotonic lease_attempt blocks ABA reclaim by a stale execution sharing the same worker_id", async () => {
  const db = createD1();
  try {
    await createActiveWorkday(db);
    await db.prepare("UPDATE company_agents SET status = 'active' WHERE workday_id = ?").bind("2026-12-29").run();

    const firstLease = await claimShutdownJob(db, "worker-a", "2026-12-29T13:00:00.000Z");
    assert.equal(firstLease.lease_attempt, 1);
    const secondLease = await claimShutdownJob(db, "worker-a", "2026-12-29T13:02:01.000Z");
    assert.equal(secondLease.lease_attempt, 2);

    // Stale execution from attempt 1 cannot mutate even though worker_id matches.
    const staleAttempt = await call(db, "/api/company/state/workdays/2026-12-29", {
      method: "PATCH",
      body: { shutdown_started: true, expected_version: 2, ...firstLease, now: "2026-12-29T13:02:10.000Z" }
    });
    assert.equal(staleAttempt.status, 409);

    // Current execution from attempt 2 succeeds.
    const freshAttempt = await call(db, "/api/company/state/workdays/2026-12-29", {
      method: "PATCH",
      body: { shutdown_started: true, expected_version: 2, ...secondLease, now: "2026-12-29T13:02:10.000Z" }
    });
    assert.equal(freshAttempt.status, 200);
  } finally { db.close(); }
});

test("final workday shutdown atomically refuses when any agent is still active even with a valid lease", async () => {
  const db = createD1();
  try {
    await createActiveWorkday(db);
    await db.prepare("UPDATE company_agents SET status = 'active' WHERE workday_id = ?").bind("2026-12-29").run();
    const lease = await claimShutdownJob(db, "worker-a", "2026-12-29T13:00:00.000Z");
    assert.equal((await call(db, "/api/company/state/workdays/2026-12-29", {
      method: "PATCH",
      body: { shutdown_started: true, expected_version: 2, ...lease }
    })).status, 200);
    const premature = await call(db, "/api/company/state/workdays/2026-12-29", {
      method: "PATCH",
      body: { status: "shutdown", expected_version: 3, ...lease }
    });
    assert.equal(premature.status, 409);
    assert.match((await premature.json()).error, /idle/);
  } finally { db.close(); }
});

test("wake-up flow works without any shutdown job lease", async () => {
  const db = createD1();
  try {
    db.seedWorkday("2026-12-29");
    for (let index = 0; index < roster.length; index += 1) {
      const agent = roster[index];
      const response = await call(db, `/api/company/state/workdays/2026-12-29/agents/${agent.agent_id}`, {
        method: "PUT",
        body: { status: "active", sequence: index + 1 }
      });
      assert.equal(response.status, 200);
    }
    const activated = await call(db, "/api/company/state/workdays/2026-12-29", {
      method: "PATCH",
      body: { status: "active", started_at: "2026-12-29T08:00:00.000Z", expected_version: 1 }
    });
    assert.equal(activated.status, 200);
    assert.equal((await activated.json()).workday.status, "active");
  } finally { db.close(); }
});

test("targeted claim with include_not_due claims pending early review job but never steals a live lease", async () => {
  const db = createD1();
  try {
    await createActiveWorkday(db);
    // Due time is 13:00:00Z; claim early at 10:30:00Z (after 2h minimum).
    const earlyLease = await claimShutdownJob(db, "pond-api:1", "2026-12-29T10:30:00.000Z", {
      job_id: "shutdown-review:2026-12-29",
      include_not_due: true
    });
    assert.equal(earlyLease.job_id, "shutdown-review:2026-12-29");
    assert.equal(earlyLease.lease_attempt, 1);

    // Concurrent attempt must NOT steal the live lease.
    const contended = await call(db, "/api/company/state/jobs/claim", {
      method: "POST",
      body: {
        worker_id: "pond-api:2",
        job_id: "shutdown-review:2026-12-29",
        include_not_due: true,
        now: "2026-12-29T10:31:00.000Z",
        lease_seconds: 120
      }
    });
    assert.equal(contended.status, 200);
    assert.equal((await contended.json()).job, null);
  } finally { db.close(); }
});

test("wrong workday lease cannot mutate another workday's shutdown state", async () => {
  const db = createD1();
  try {
    await createActiveWorkday(db);
    db.seedWorkday("2026-12-30");
    assert.equal((await call(db, "/api/company/state/workdays/2026-12-30", {
      method: "PATCH",
      body: { status: "active", started_at: "2026-12-30T08:00:00.000Z", expected_version: 1 }
    })).status, 200);
    const lease29 = await claimShutdownJob(db, "worker-a", "2026-12-29T13:00:00.000Z");
    const crossWorkday = await call(db, "/api/company/state/workdays/2026-12-30", {
      method: "PATCH",
      body: { shutdown_started: true, expected_version: 2, ...lease29 }
    });
    assert.equal(crossWorkday.status, 409);
  } finally { db.close(); }
});


test("durable tasks enforce assignment, active-agent claims, dependencies, and lease ownership", async () => {
  const db = createD1();
  try {
    await createActiveWorkday(db);
    await db.prepare("UPDATE company_agents SET status = 'active' WHERE workday_id = ?").bind("2026-12-29").run();
    const first = await call(db, "/api/company/state/workdays/2026-12-29/tasks", {
      method: "POST",
      body: { title: "Inspect repository structure", assigned_agent_id: "S1", idempotency_key: "inspect-root", priority: 1 }
    });
    assert.equal(first.status, 201);
    const firstTask = (await first.json()).task;
    const second = await call(db, "/api/company/state/workdays/2026-12-29/tasks", {
      method: "POST",
      body: { title: "Review architecture", assigned_agent_id: "S2", idempotency_key: "review-architecture", depends_on: [firstTask.task_id] }
    });
    assert.equal(second.status, 201);
    const secondTask = (await second.json()).task;

    const blocked = await call(db, "/api/company/state/tasks/claim", {
      method: "POST",
      body: { task_id: secondTask.task_id, agent_id: "S2", worker_id: "worker:test" }
    });
    assert.equal(blocked.status, 409);

    const claimed = await call(db, "/api/company/state/tasks/claim", {
      method: "POST",
      body: { task_id: firstTask.task_id, agent_id: "S1", worker_id: "worker:test" }
    });
    assert.equal(claimed.status, 200);
    const wrongOwner = await call(db, `/api/company/state/tasks/${firstTask.task_id}/finish`, {
      method: "POST", body: { worker_id: "worker:other", status: "completed" }
    });
    assert.equal(wrongOwner.status, 409);
    const finished = await call(db, `/api/company/state/tasks/${firstTask.task_id}/finish`, {
      method: "POST", body: { worker_id: "worker:test", status: "completed", result_summary: "Repository inspection completed." }
    });
    assert.equal(finished.status, 200);
    const unblocked = await call(db, "/api/company/state/tasks/claim", {
      method: "POST",
      body: { task_id: secondTask.task_id, agent_id: "S2", worker_id: "worker:test" }
    });
    assert.equal(unblocked.status, 200);
  } finally { db.close(); }
});

test("failed tasks use capped retry backoff and become terminal after max attempts", async () => {
  const db = createD1();
  try {
    await createActiveWorkday(db);
    await db.prepare("UPDATE company_agents SET status = 'active' WHERE workday_id = ?").bind("2026-12-29").run();
    const created = await call(db, "/api/company/state/workdays/2026-12-29/tasks", {
      method: "POST",
      body: {
        title: "Retryable task", assigned_agent_id: "J1",
        idempotency_key: "retryable-task", max_attempts: 2
      }
    });
    assert.equal(created.status, 201);
    const task = (await created.json()).task;
    const firstClaim = await call(db, "/api/company/state/tasks/claim", {
      method: "POST",
      body: { task_id: task.task_id, agent_id: "J1", worker_id: "worker:retry", now: "2026-12-29T08:00:00.000Z" }
    });
    assert.equal(firstClaim.status, 200);

    const firstFailure = await call(db, `/api/company/state/tasks/${task.task_id}/finish`, {
      method: "POST",
      body: {
        worker_id: "worker:retry", status: "failed",
        result_summary: "Temporary executor failure", now: "2026-12-29T08:00:01.000Z"
      }
    });
    const retry = await firstFailure.json();
    assert.equal(retry.status, "queued");
    assert.equal(retry.retryable, true);
    assert.equal(retry.next_attempt_at, "2026-12-29T08:00:31.000Z");

    const tooEarly = await call(db, "/api/company/state/tasks/claim", {
      method: "POST",
      body: { task_id: task.task_id, agent_id: "J1", worker_id: "worker:retry", now: "2026-12-29T08:00:30.999Z" }
    });
    assert.equal(tooEarly.status, 409);

    const secondClaim = await call(db, "/api/company/state/tasks/claim", {
      method: "POST",
      body: { task_id: task.task_id, agent_id: "J1", worker_id: "worker:retry", now: "2026-12-29T08:00:31.000Z" }
    });
    assert.equal(secondClaim.status, 200);
    const finalFailure = await call(db, `/api/company/state/tasks/${task.task_id}/finish`, {
      method: "POST",
      body: {
        worker_id: "worker:retry", status: "failed",
        result_summary: "Attempts exhausted", now: "2026-12-29T08:00:32.000Z"
      }
    });
    const terminal = await finalFailure.json();
    assert.equal(terminal.status, "failed");
    assert.equal(terminal.retryable, false);
    assert.equal(terminal.next_attempt_at, null);
  } finally { db.close(); }
});

test("GET events returns persisted observable events newest-first with bounded limit", async () => {
  const db = createD1();
  try {
    await createActiveWorkday(db);
    await call(db, "/api/company/state/workdays/2026-12-29/events", {
      method: "POST",
      body: { event_id: "evt-1", type: "tod_wake_announcement", speaker: "Tod", message: "Wake started." }
    });
    await call(db, "/api/company/state/workdays/2026-12-29/events", {
      method: "POST",
      body: { event_id: "evt-2", type: "wake_sequence_completed", speaker: "Tod", message: "All 15 active." }
    });
    const res = await call(db, "/api/company/state/workdays/2026-12-29/events?limit=1");
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.events.length, 1);
    assert.equal(body.events[0].event_id, "evt-2");

    const allRes = await call(db, "/api/company/state/workdays/2026-12-29/events");
    assert.equal((await allRes.json()).events.length, 2);

    const missing = await call(db, "/api/company/state/workdays/2026-12-31/events");
    assert.equal(missing.status, 404);
  } finally { db.close(); }
});

test("persistent patch review enforces full lifecycle, hierarchy, Kael/Lyra gates, and durable audit records", async () => {
  const db = createD1();
  try {
    await createActiveWorkday(db);
    await db.prepare("UPDATE company_agents SET status = 'active' WHERE workday_id = ?").bind("2026-12-29").run();
    const taskRes = await call(db, "/api/company/state/workdays/2026-12-29/tasks", {
      method: "POST",
      body: { title: "Harden state checks", assigned_agent_id: "J1", idempotency_key: "patch-task-1", priority: 1 }
    });
    assert.equal(taskRes.status, 201);
    const taskId = (await taskRes.json()).task.task_id;

    // Caller-supplied status fields are rejected.
    const forged = await call(db, "/api/company/state/workdays/2026-12-29/patches", {
      method: "POST",
      body: { agent_id: "J1", path: "docs/a.md", content: "hi", status: "promoted" }
    });
    assert.equal(forged.status, 400);

    // Unauthorized proposers (M1, S2, S5) are rejected.
    for (const badProposer of ["M1", "S2", "S5"]) {
      const denied = await call(db, "/api/company/state/workdays/2026-12-29/patches", {
        method: "POST",
        body: { agent_id: badProposer, path: "docs/a.md", content: "hi" }
      });
      assert.equal(denied.status, 403);
    }

    // Create multi-file proposal where one file is security-sensitive.
    const createdRes = await call(db, "/api/company/state/workdays/2026-12-29/patches", {
      method: "POST",
      body: {
        agent_id: "J1",
        task_id: taskId,
        title: "Update docs and state guard",
        description: "Multi-file security-sensitive proposal.",
        changes: [
          { path: "docs/notes.md", content: "# Notes\n" },
          { path: "company_state.js", content: "export const guard = true;\n" }
        ],
        idempotency_key: "prop-sec-1"
      }
    });
    assert.equal(createdRes.status, 201);
    let proposal = (await createdRes.json()).proposal;
    assert.equal(proposal.status, "proposed");
    assert.equal(proposal.security_sensitive, true);
    assert.equal(proposal.security_review_status, "pending");
    assert.equal(proposal.qa_review_status, "pending");
    assert.equal(proposal.task_id, taskId);
    assert.deepEqual(proposal.affected_paths, ["docs/notes.md", "company_state.js"]);

    // Duplicate create with same idempotency_key returns existing proposal without duplicating audit events.
    const dupCreate = await call(db, "/api/company/state/workdays/2026-12-29/patches", {
      method: "POST",
      body: {
        agent_id: "J1",
        task_id: taskId,
        changes: [
          { path: "docs/notes.md", content: "# Notes\n" },
          { path: "company_state.js", content: "export const guard = true;\n" }
        ],
        idempotency_key: "prop-sec-1"
      }
    });
    assert.equal(dupCreate.status, 200);
    assert.equal((await dupCreate.json()).proposal.proposal_id, proposal.proposal_id);

    // Junior agent cannot assign reviewers or approve patches.
    assert.equal((await call(db, `/api/company/state/patches/${proposal.proposal_id}/assign`, {
      method: "POST",
      body: { actor_id: "J2", reviewer_ids: ["S2", "S5"], expected_version: proposal.version, idempotency_key: "bad-assign" }
    })).status, 403);
    assert.equal((await call(db, `/api/company/state/patches/${proposal.proposal_id}/reviews`, {
      method: "POST",
      body: { reviewer_id: "J2", decision: "approved", expected_version: proposal.version, idempotency_key: "bad-rev" }
    })).status, 403);

    // Assign Kael and Lyra -> proposed -> pending_review.
    const assignedRes = await call(db, `/api/company/state/patches/${proposal.proposal_id}/assign`, {
      method: "POST",
      body: { actor_id: "M2", reviewer_ids: ["S2", "S5"], expected_version: proposal.version, idempotency_key: "assign-1" }
    });
    assert.equal(assignedRes.status, 200);
    proposal = (await assignedRes.json()).proposal;
    assert.equal(proposal.status, "pending_review");

    // Self-approval & self-test are forbidden.
    assert.equal((await call(db, `/api/company/state/patches/${proposal.proposal_id}/reviews`, {
      method: "POST",
      body: { reviewer_id: "J1", decision: "approved", expected_version: proposal.version, idempotency_key: "self-rev" }
    })).status, 403);
    assert.equal((await call(db, `/api/company/state/patches/${proposal.proposal_id}/test-runs`, {
      method: "POST",
      body: { runner_id: "J1", passed: true, expected_version: proposal.version, idempotency_key: "self-test" }
    })).status, 403);

    // Management approval cannot satisfy Kael (S2) or Lyra (S5) gates.
    const m1Rev = await call(db, `/api/company/state/patches/${proposal.proposal_id}/reviews`, {
      method: "POST",
      body: { reviewer_id: "M1", decision: "approved", expected_version: proposal.version, idempotency_key: "m1-rev" }
    });
    assert.equal(m1Rev.status, 200);
    proposal = (await m1Rev.json()).proposal;
    assert.equal(proposal.status, "pending_review");
    assert.equal(proposal.security_review_status, "pending");
    assert.equal(proposal.qa_review_status, "pending");

    // Concurrent review race with same expected_version: exactly one succeeds, one gets 409.
    const [rKael, rLyra] = await Promise.all([
      call(db, `/api/company/state/patches/${proposal.proposal_id}/reviews`, {
        method: "POST",
        body: { reviewer_id: "S2", decision: "approved", note: "Security ok.", expected_version: proposal.version, idempotency_key: "kael-race" }
      }),
      call(db, `/api/company/state/patches/${proposal.proposal_id}/reviews`, {
        method: "POST",
        body: { reviewer_id: "S5", decision: "approved", note: "QA ok.", expected_version: proposal.version, idempotency_key: "lyra-race" }
      })
    ]);
    assert.deepEqual([rKael.status, rLyra.status].sort(), [200, 409]);
    proposal = (await (rKael.status === 200 ? rKael : rLyra).json()).proposal;

    // Complete the remaining approval using the fresh version.
    const missingReviewer = rKael.status === 200 ? "S5" : "S2";
    const secondRev = await call(db, `/api/company/state/patches/${proposal.proposal_id}/reviews`, {
      method: "POST",
      body: { reviewer_id: missingReviewer, decision: "approved", expected_version: proposal.version, idempotency_key: "second-rev" }
    });
    assert.equal(secondRev.status, 200);
    proposal = (await secondRev.json()).proposal;
    assert.equal(proposal.status, "approved");
    assert.equal(proposal.security_review_status, "approved");
    assert.equal(proposal.qa_review_status, "approved");

    // Duplicate approval with a new idempotency_key is rejected 409.
    assert.equal((await call(db, `/api/company/state/patches/${proposal.proposal_id}/reviews`, {
      method: "POST",
      body: { reviewer_id: "S2", decision: "approved", expected_version: proposal.version, idempotency_key: "kael-dup-2" }
    })).status, 409);

    // Passing test by S3 (DevOps) does NOT verify — Lyra (S5) is required.
    const s3Test = await call(db, `/api/company/state/patches/${proposal.proposal_id}/test-runs`, {
      method: "POST",
      body: { runner_id: "S3", passed: true, workspace: "company-runtime", command: "npm test", proposal_sha256: proposal.combined_sha256, expected_version: proposal.version, idempotency_key: "s3-pass" }
    });
    assert.equal(s3Test.status, 200);
    proposal = (await s3Test.json()).proposal;
    assert.equal(proposal.status, "approved");

    // Promotion before verification is rejected 409.
    assert.equal((await call(db, `/api/company/state/patches/${proposal.proposal_id}/promote/authorize`, {
      method: "POST",
      body: { actor_id: "Tod", expected_version: proposal.version, idempotency_key: "early-promote" }
    })).status, 409);

    // Mismatched SHA-256 test run is rejected 409.
    assert.equal((await call(db, `/api/company/state/patches/${proposal.proposal_id}/test-runs`, {
      method: "POST",
      body: { runner_id: "S5", passed: true, proposal_sha256: "deadbeef", expected_version: proposal.version, idempotency_key: "bad-sha" }
    })).status, 409);

    // Lyra passing test moves approved -> verified.
    const lyraPass = await call(db, `/api/company/state/patches/${proposal.proposal_id}/test-runs`, {
      method: "POST",
      body: { runner_id: "S5", passed: true, workspace: "company-runtime", command: "npm test", proposal_sha256: proposal.combined_sha256, expected_version: proposal.version, idempotency_key: "lyra-pass" }
    });
    assert.equal(lyraPass.status, 200);
    proposal = (await lyraPass.json()).proposal;
    assert.equal(proposal.status, "verified");

    // Junior agent cannot authorize promotion.
    assert.equal((await call(db, `/api/company/state/patches/${proposal.proposal_id}/promote/authorize`, {
      method: "POST",
      body: { actor_id: "J3", expected_version: proposal.version, idempotency_key: "jr-promote" }
    })).status, 403);

    // Authorize promotion and block duplicate concurrent promotion authorization.
    const [pAuth1, pAuth2] = await Promise.all([
      call(db, `/api/company/state/patches/${proposal.proposal_id}/promote/authorize`, {
        method: "POST",
        body: { actor_id: "Tod", expected_version: proposal.version, idempotency_key: "auth-1" }
      }),
      call(db, `/api/company/state/patches/${proposal.proposal_id}/promote/authorize`, {
        method: "POST",
        body: { actor_id: "M1", expected_version: proposal.version, idempotency_key: "auth-2" }
      })
    ]);
    assert.deepEqual([pAuth1.status, pAuth2.status].sort(), [200, 409]);
    proposal = (await (pAuth1.status === 200 ? pAuth1 : pAuth2).json()).proposal;
    assert.equal(proposal.promotion_status, "authorized");

    // Complete promotion -> promoted (terminal).
    const promoted = await call(db, `/api/company/state/patches/${proposal.proposal_id}/promote/complete`, {
      method: "POST",
      body: { actor_id: "Tod", outcome: "promoted", result: { applied: true }, expected_version: proposal.version, idempotency_key: "comp-1" }
    });
    assert.equal(promoted.status, 200);
    proposal = (await promoted.json()).proposal;
    assert.equal(proposal.status, "promoted");
    assert.equal(proposal.promotion_status, "promoted");
    assert.ok(proposal.promoted_at);

    // Further review or promotion after promoted is rejected 409.
    assert.equal((await call(db, `/api/company/state/patches/${proposal.proposal_id}/reviews`, {
      method: "POST",
      body: { reviewer_id: "S3", decision: "rejected", expected_version: proposal.version, idempotency_key: "post-promo-rev" }
    })).status, 409);

    // Durable audit events exist in company_events for every lifecycle step.
    const eventsBody = await (await call(db, "/api/company/state/workdays/2026-12-29/events?limit=100")).json();
    const types = new Set(eventsBody.events.map((e) => e.type));
    for (const expectedType of [
      "patch_proposed",
      "patch_review_assigned",
      "patch_reviewed",
      "patch_security_reviewed",
      "patch_test_recorded",
      "patch_qa_verified",
      "patch_promotion_authorized",
      "patch_promoted"
    ]) {
      assert.ok(types.has(expectedType), `Missing durable audit event ${expectedType}`);
    }
  } finally { db.close(); }
});

test("patch rejection blocks approval afterward, failed Lyra tests block promotion, and cancel works", async () => {
  const db = createD1();
  try {
    await createActiveWorkday(db);
    // 1. Rejection is terminal — subsequent approval rejected 409.
    let prop1 = (await (await call(db, "/api/company/state/workdays/2026-12-29/patches", {
      method: "POST",
      body: { agent_id: "J2", path: "docs/one.md", content: "# One\n", idempotency_key: "rej-1" }
    })).json()).proposal;
    prop1 = (await (await call(db, `/api/company/state/patches/${prop1.proposal_id}/reviews`, {
      method: "POST",
      body: { reviewer_id: "S5", decision: "rejected", note: "Needs rewrite.", expected_version: prop1.version, idempotency_key: "r-rej" }
    })).json()).proposal;
    assert.equal(prop1.status, "rejected");
    assert.equal((await call(db, `/api/company/state/patches/${prop1.proposal_id}/reviews`, {
      method: "POST",
      body: { reviewer_id: "S2", decision: "approved", expected_version: prop1.version, idempotency_key: "r-after-rej" }
    })).status, 409);

    // 2. changes_requested -> re-assign -> Lyra approve -> Lyra pass -> Lyra fail downgrades verified -> approved.
    let prop2 = (await (await call(db, "/api/company/state/workdays/2026-12-29/patches", {
      method: "POST",
      body: { agent_id: "J3", path: "docs/two.md", content: "# Two\n", idempotency_key: "chg-1" }
    })).json()).proposal;
    prop2 = (await (await call(db, `/api/company/state/patches/${prop2.proposal_id}/reviews`, {
      method: "POST",
      body: { reviewer_id: "S1", decision: "changes_requested", note: "Clarify scope.", expected_version: prop2.version, idempotency_key: "r-chg" }
    })).json()).proposal;
    assert.equal(prop2.status, "changes_requested");
    prop2 = (await (await call(db, `/api/company/state/patches/${prop2.proposal_id}/assign`, {
      method: "POST",
      body: { actor_id: "M1", reviewer_ids: ["S5"], expected_version: prop2.version, idempotency_key: "reassign-1" }
    })).json()).proposal;
    assert.equal(prop2.status, "pending_review");
    prop2 = (await (await call(db, `/api/company/state/patches/${prop2.proposal_id}/reviews`, {
      method: "POST",
      body: { reviewer_id: "S5", decision: "approved", expected_version: prop2.version, idempotency_key: "s5-ok" }
    })).json()).proposal;
    assert.equal(prop2.status, "approved");
    prop2 = (await (await call(db, `/api/company/state/patches/${prop2.proposal_id}/test-runs`, {
      method: "POST",
      body: { runner_id: "S5", passed: true, proposal_sha256: prop2.combined_sha256, expected_version: prop2.version, idempotency_key: "t-pass" }
    })).json()).proposal;
    assert.equal(prop2.status, "verified");
    prop2 = (await (await call(db, `/api/company/state/patches/${prop2.proposal_id}/test-runs`, {
      method: "POST",
      body: { runner_id: "S5", passed: false, summary: "Regression found.", proposal_sha256: prop2.combined_sha256, expected_version: prop2.version, idempotency_key: "t-fail" }
    })).json()).proposal;
    assert.equal(prop2.status, "approved");
    assert.equal((await call(db, `/api/company/state/patches/${prop2.proposal_id}/promote/authorize`, {
      method: "POST",
      body: { actor_id: "Tod", expected_version: prop2.version, idempotency_key: "blocked-promo" }
    })).status, 409);

    // 3. Cancel allowed for proposer; blocks further actions.
    let prop3 = (await (await call(db, "/api/company/state/workdays/2026-12-29/patches", {
      method: "POST",
      body: { agent_id: "J4", path: "docs/three.md", content: "# Three\n", idempotency_key: "can-1" }
    })).json()).proposal;
    prop3 = (await (await call(db, `/api/company/state/patches/${prop3.proposal_id}/cancel`, {
      method: "POST",
      body: { actor_id: "J4", reason: "Superseded.", expected_version: prop3.version, idempotency_key: "can-op" }
    })).json()).proposal;
    assert.equal(prop3.status, "cancelled");
    assert.equal((await call(db, `/api/company/state/patches/${prop3.proposal_id}/reviews`, {
      method: "POST",
      body: { reviewer_id: "S5", decision: "approved", expected_version: prop3.version, idempotency_key: "after-can" }
    })).status, 409);
  } finally { db.close(); }
});

test("D1 audit write failure rolls back patch proposal state mutation atomically", async () => {
  const db = createD1();
  try {
    await createActiveWorkday(db);
    const created = (await (await call(db, "/api/company/state/workdays/2026-12-29/patches", {
      method: "POST",
      body: { agent_id: "J1", path: "docs/rollback.md", content: "# Rollback\n", idempotency_key: "rb-1" }
    })).json()).proposal;

    // Wrap batch() so the company_events audit insert fails mid-transaction.
    const originalBatch = db.batch.bind(db);
    const failingAuditDb = {
      ...db,
      prepare: db.prepare.bind(db),
      async batch(statements) {
        const tampered = statements.map((statement) => (
          statement.sql.includes("INSERT OR IGNORE INTO company_events")
            ? { ...statement, sql: "INSERT INTO missing_audit_table (x) VALUES (1)" }
            : statement
        ));
        return originalBatch(tampered);
      }
    };
    const req = new Request(`https://pond.test/api/company/state/patches/${encodeURIComponent(created.proposal_id)}/reviews`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ reviewer_id: "S5", decision: "approved", expected_version: created.version, idempotency_key: "rb-rev" })
    });
    const res = await handleCompanyStateRequest(req, { DB: failingAuditDb, COMPANY_STATE_API_TOKEN: token }, new URL(req.url));
    assert.equal(res.status, 500);

    // Confirm proposal version, status, and reviews table were all rolled back cleanly.
    const after = (await (await call(db, `/api/company/state/patches/${encodeURIComponent(created.proposal_id)}`)).json()).proposal;
    assert.equal(after.status, "proposed");
    assert.equal(after.version, created.version);
    assert.equal(after.reviews.length, 0);
  } finally { db.close(); }
});


test("canonical D1 audit ingestion is idempotent across repeated concurrent requests and redacts secrets", async () => {
  const db = createD1();
  try {
    const event = {
      event_id: "audit-concurrent-1",
      workday_id: "2026-12-29",
      event_type: "agent_task_started",
      agent_id: "J1",
      payload: { task_id: "task-1", note: "api_key=supersecret", nested: { authorization: "Bearer hidden" } }
    };
    const responses = await Promise.all([
      call(db, "/api/company/state/audit-events", { method: "POST", body: event }),
      call(db, "/api/company/state/audit-events", { method: "POST", body: event })
    ]);
    for (const response of responses) assert.equal(response.status, 200);
    const rows = db.prepare("SELECT event_id, payload_json FROM company_audit_events WHERE event_id = ?").bind(event.event_id);
    const stored = await rows.first();
    assert.ok(stored);
    assert.equal(stored.payload_json.includes("supersecret"), false);
    assert.equal(stored.payload_json.includes("hidden"), false);
    const count = await db.prepare("SELECT COUNT(*) AS count FROM company_audit_events WHERE event_id = ?").bind(event.event_id).first();
    assert.equal(count.count, 1);
  } finally {
    db.close();
  }
});

test("canonical D1 audit ingestion rejects invalid agent and malformed workday", async () => {
  const db = createD1();
  try {
    const invalidAgent = await call(db, "/api/company/state/audit-events", {
      method: "POST",
      body: { event_id: "audit-invalid-agent", event_type: "agent_task_started", agent_id: "ROOT", payload: {} }
    });
    assert.equal(invalidAgent.status, 400);
    const invalidDate = await call(db, "/api/company/state/audit-events", {
      method: "POST",
      body: { event_id: "audit-invalid-date", workday_id: "2026-99-99", event_type: "agent_task_started", agent_id: "J1", payload: {} }
    });
    assert.equal(invalidDate.status, 400);
  } finally {
    db.close();
  }
});

test("logs archive CAS creates, updates, rejects stale SHA conflicts, and enforces bounds", async () => {
  const db = createD1();
  try {
    const missing = await call(db, "/api/company/state/logs-archive/2026-12-30");
    assert.equal(missing.status, 404);

    const badDate = await call(db, "/api/company/state/logs-archive/2026-99-99");
    assert.equal(badDate.status, 400);

    const badSha = await call(db, "/api/company/state/logs-archive/2026-12-30/cas", {
      method: "PUT",
      body: { expected_sha: "not-a-sha", content: "{}\n" }
    });
    assert.equal(badSha.status, 400);

    const line1 = JSON.stringify({ event_id: "ev-1", event: "workday_started" }) + "\n";
    const createRes = await call(db, "/api/company/state/logs-archive/2026-12-30/cas", {
      method: "PUT",
      body: { expected_sha: null, content: line1 }
    });
    assert.equal(createRes.status, 200);
    const created = await createRes.json();
    assert.equal(created.status, "success");
    assert.match(created.sha, /^[a-f0-9]{64}$/);

    // Duplicate create with expected_sha: null must conflict
    const dupCreate = await call(db, "/api/company/state/logs-archive/2026-12-30/cas", {
      method: "PUT",
      body: { expected_sha: null, content: line1 }
    });
    assert.equal(dupCreate.status, 409);

    // Concurrent updates against the same expected SHA: exactly one wins
    const line2a = line1 + JSON.stringify({ event_id: "ev-2a" }) + "\n";
    const line2b = line1 + JSON.stringify({ event_id: "ev-2b" }) + "\n";
    const [resA, resB] = await Promise.all([
      call(db, "/api/company/state/logs-archive/2026-12-30/cas", {
        method: "PUT",
        body: { expected_sha: created.sha, content: line2a }
      }),
      call(db, "/api/company/state/logs-archive/2026-12-30/cas", {
        method: "PUT",
        body: { expected_sha: created.sha, content: line2b }
      })
    ]);
    const statuses = [resA.status, resB.status].sort((a, b) => a - b);
    assert.deepEqual(statuses, [200, 409]);

    const fetched = await call(db, "/api/company/state/logs-archive/2026-12-30");
    assert.equal(fetched.status, 200);
    const archive = await fetched.json();
    assert.equal(archive.path, "logs/2026-12-30.jsonl");
    assert.match(archive.sha, /^[a-f0-9]{64}$/);
    assert.equal(archive.content.trim().split("\n").length, 2);

    const oversized = await call(db, "/api/company/state/logs-archive/2026-12-30/cas", {
      method: "PUT",
      body: { expected_sha: archive.sha, content: "x".repeat(4 * 1024 * 1024 + 1) }
    });
    assert.equal(oversized.status, 413);
  } finally {
    db.close();
  }
});

test("console session verification validates FroggyAI sessions and enforces RBAC roles", async () => {
  const { createHash } = await import("node:crypto");
  const hash = (tokenValue) => createHash("sha256").update(tokenValue).digest("hex");
  const db = createD1();
  const now = "2026-12-30T10:00:00.000Z";
  const future = "2026-12-31T10:00:00.000Z";
  const past = "2026-12-29T10:00:00.000Z";
  try {
    await db.prepare("INSERT INTO users (id, email, display_name, role, status) VALUES (?, ?, ?, ?, ?)").bind("u-viewer", "viewer@pond.test", "Viewer", "user", "active").run();
    await db.prepare("INSERT INTO users (id, email, display_name, role, status) VALUES (?, ?, ?, ?, ?)").bind("u-op", "op@pond.test", "Operator", "user", "active").run();
    await db.prepare("INSERT INTO users (id, email, display_name, role, status) VALUES (?, ?, ?, ?, ?)").bind("u-owner", "owner@pond.test", "Owner", "owner", "active").run();
    await db.prepare("INSERT INTO users (id, email, display_name, role, status) VALUES (?, ?, ?, ?, ?)").bind("u-none", "none@pond.test", "Unassigned", "user", "active").run();
    await db.prepare("INSERT INTO users (id, email, display_name, role, status) VALUES (?, ?, ?, ?, ?)").bind("u-disabled", "off@pond.test", "Disabled", "user", "disabled").run();

    await db.prepare("INSERT INTO company_console_roles (user_id, role, granted_by) VALUES (?, ?, ?)").bind("u-viewer", "viewer", "u-owner").run();
    await db.prepare("INSERT INTO company_console_roles (user_id, role, granted_by) VALUES (?, ?, ?)").bind("u-op", "operator", "u-owner").run();
    await db.prepare("INSERT INTO company_console_roles (user_id, role, granted_by) VALUES (?, ?, ?)").bind("u-disabled", "admin", "u-owner").run();

    const sessions = [
      ["s-viewer", "u-viewer", "tok_viewer_1234567890", future, null],
      ["s-op", "u-op", "tok_operator_1234567890", future, null],
      ["s-owner", "u-owner", "tok_owner_1234567890", future, null],
      ["s-none", "u-none", "tok_unassigned_1234567890", future, null],
      ["s-disabled", "u-disabled", "tok_disabled_1234567890", future, null],
      ["s-expired", "u-viewer", "tok_expired_1234567890", past, null],
      ["s-revoked", "u-viewer", "tok_revoked_1234567890", future, now]
    ];
    for (const [id, userId, tok, exp, rev] of sessions) {
      await db.prepare(
        "INSERT INTO user_sessions (id, user_id, token_hash, expires_at, revoked_at) VALUES (?, ?, ?, ?, ?)"
      ).bind(id, userId, hash(tok), exp, rev).run();
    }

    const viewerRes = await call(db, "/api/company/state/console-auth/verify", {
      method: "POST", body: { session_token: "tok_viewer_1234567890", now }
    });
    assert.equal(viewerRes.status, 200);
    assert.equal((await viewerRes.json()).user.role, "viewer");

    const opRes = await call(db, "/api/company/state/console-auth/verify", {
      method: "POST", body: { session_token: "tok_operator_1234567890", now }
    });
    assert.equal(opRes.status, 200);
    assert.equal((await opRes.json()).user.role, "operator");

    // Owner inherits admin without requiring a separate row in company_console_roles
    const ownerRes = await call(db, "/api/company/state/console-auth/verify", {
      method: "POST", body: { session_token: "tok_owner_1234567890", now }
    });
    assert.equal(ownerRes.status, 200);
    assert.equal((await ownerRes.json()).user.role, "admin");

    const unassignedRes = await call(db, "/api/company/state/console-auth/verify", {
      method: "POST", body: { session_token: "tok_unassigned_1234567890", now }
    });
    assert.equal(unassignedRes.status, 403);

    for (const badToken of [
      "tok_disabled_1234567890",
      "tok_expired_1234567890",
      "tok_revoked_1234567890",
      "tok_unknown_1234567890",
      "short"
    ]) {
      const res = await call(db, "/api/company/state/console-auth/verify", {
        method: "POST", body: { session_token: badToken, now }
      });
      assert.equal(res.status, 401, `expected 401 for ${badToken}`);
    }
  } finally {
    db.close();
  }
});
