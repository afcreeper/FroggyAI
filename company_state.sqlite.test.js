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
  sqlite.exec(readFileSync(new URL("./migrations/0004_company_runtime.sql", import.meta.url), "utf8"));
  sqlite.exec(readFileSync(new URL("./migrations/0005_company_runtime_jobs.sql", import.meta.url), "utf8"));
  sqlite.exec(readFileSync(new URL("./migrations/0006_company_shutdown_recovery.sql", import.meta.url), "utf8"));
  sqlite.exec(readFileSync(new URL("./migrations/0007_company_tasks.sql", import.meta.url), "utf8"));
  sqlite.exec(readFileSync(new URL("./migrations/0008_company_task_retries.sql", import.meta.url), "utf8"));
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

