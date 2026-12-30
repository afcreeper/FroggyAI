// Shared request-level tests; SQLite-backed SQL integration tests live in company_state.sqlite.test.js.
import test from "node:test";
import assert from "node:assert/strict";
import { handleCompanyStateRequest } from "./company_state.js";

const token = "test-company-state-token";
function request(path, { method = "GET", authorization = `Bearer ${token}`, body } = {}) {
  return new Request(`https://example.test${path}`, {
    method,
    headers: authorization === null ? {} : { authorization, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
}
const env = { DB: {}, COMPANY_STATE_API_TOKEN: token };

test("fails closed when the D1 binding is missing", async () => {
  const response = await handleCompanyStateRequest(request("/api/company/state/workdays/2026-12-29"), { COMPANY_STATE_API_TOKEN: token }, new URL("https://example.test/api/company/state/workdays/2026-12-29"));
  assert.equal(response.status, 503);
});

test("fails closed when the state API token is not configured", async () => {
  const response = await handleCompanyStateRequest(request("/api/company/state/workdays/2026-12-29"), { DB: {} }, new URL("https://example.test/api/company/state/workdays/2026-12-29"));
  assert.equal(response.status, 503);
});

test("rejects missing and incorrect bearer credentials before touching D1", async () => {
  for (const authorization of [null, "Bearer wrong", "Basic test"]) {
    const req = request("/api/company/state/workdays/2026-12-29", { authorization });
    const response = await handleCompanyStateRequest(req, env, new URL(req.url));
    assert.equal(response.status, 401);
    assert.deepEqual(await response.json(), { error: "Unauthorized." });
  }
});

test("rejects malformed JSON with a client error", async () => {
  const req = new Request("https://example.test/api/company/state/workdays", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: "{not-json"
  });
  const response = await handleCompanyStateRequest(req, env, new URL(req.url));
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: "Request body must be valid JSON." });
});

test("rejects unknown company state routes", async () => {
  const req = request("/api/company/state/unknown");
  const response = await handleCompanyStateRequest(req, env, new URL(req.url));
  assert.equal(response.status, 404);
});

test("rejects an impossible calendar date in a route", async () => {
  const req = request("/api/company/state/workdays/2026-99-99");
  const response = await handleCompanyStateRequest(req, env, new URL(req.url));
  assert.equal(response.status, 400);
});


test("rejects an incomplete 15-agent roster before database access", async () => {
  const req = request("/api/company/state/workdays", {
    method: "POST",
    body: { workday_id: "2026-12-29", decision: "approved", reason: "test", status: "waking", agents: [] }
  });
  const response = await handleCompanyStateRequest(req, {
    DB: { prepare() { throw new Error("D1 must not be touched for invalid input"); } },
    COMPANY_STATE_API_TOKEN: token
  }, new URL(req.url));
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: "The workday must include exactly 15 agents." });
});

test("rejects invalid event identifiers before database access", async () => {
  const req = request("/api/company/state/workdays/2026-12-29/events", {
    method: "POST",
    body: { event_id: "bad id", type: "announcement", message: "Tod is awake." }
  });
  const response = await handleCompanyStateRequest(req, {
    DB: { prepare() { throw new Error("D1 must not be touched for invalid input"); } },
    COMPANY_STATE_API_TOKEN: token
  }, new URL(req.url));
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: "A stable event_id is required." });
});

test("rejects an unsupported agent transition before database access", async () => {
  const req = request("/api/company/state/workdays/2026-12-29/agents/M1", {
    method: "PUT",
    body: { status: "sleeping", sequence: 1 }
  });
  const response = await handleCompanyStateRequest(req, {
    DB: { prepare() { throw new Error("D1 must not be touched for invalid input"); } },
    COMPANY_STATE_API_TOKEN: token
  }, new URL(req.url));
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: "A valid ordered agent transition is required." });
});


test("rejects an unsupported transition status before database access", async () => {
  const req = request("/api/company/state/workdays/2026-12-29/agents/M1", {
    method: "PUT",
    body: { status: "sleeping", sequence: 1 }
  });
  const response = await handleCompanyStateRequest(req, {
    DB: { prepare() { throw new Error("D1 must not be touched for invalid input"); } },
    COMPANY_STATE_API_TOKEN: token
  }, new URL(req.url));
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: "A valid ordered agent transition is required." });
});

test("shutdown state update rejects missing expected version before database access", async () => {
  const req = request("/api/company/state/workdays/2026-12-29", {
    method: "PATCH",
    body: { status: "shutdown" }
  });
  const response = await handleCompanyStateRequest(req, {
    DB: { prepare() { throw new Error("D1 must not be touched for invalid input"); } },
    COMPANY_STATE_API_TOKEN: token
  }, new URL(req.url));
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: "expected_version is required." });
});


test("rejects a review job claim without a worker ID before database access", async () => {
  const req = request("/api/company/state/jobs/claim", { method: "POST", body: {} });
  const response = await handleCompanyStateRequest(req, {
    DB: { prepare() { throw new Error("D1 must not be touched for invalid input"); } },
    COMPANY_STATE_API_TOKEN: token
  }, new URL(req.url));
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: "A valid worker_id is required." });
});

test("rejects job completion without a worker ID before database access", async () => {
  const req = request("/api/company/state/jobs/shutdown-review:2026-12-29/complete", {
    method: "POST",
    body: {}
  });
  const response = await handleCompanyStateRequest(req, {
    DB: { prepare() { throw new Error("D1 must not be touched for invalid input"); } },
    COMPANY_STATE_API_TOKEN: token
  }, new URL(req.url));
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: "A valid worker_id is required." });
});


function fakeJobDatabase(initialJobs = []) {
  const jobs = initialJobs.map((job) => ({ attempts: 0, status: "pending", ...job }));
  return {
    jobs,
    prepare(sql) {
      let values = [];
      return {
        bind(...args) { values = args; return this; },
        async first() {
          if (sql.includes("UPDATE company_runtime_jobs") && sql.includes("RETURNING")) {
            const [workerId, leaseUntil, now1, now2] = values;
            const job = jobs
              .filter((item) => (item.status === "pending" && item.run_at <= now1) ||
                (item.status === "running" && item.lease_until <= now2))
              .sort((a, b) => a.run_at.localeCompare(b.run_at))[0];
            if (!job) return null;
            job.status = "running";
            job.worker_id = workerId;
            job.lease_until = leaseUntil;
            job.attempts += 1;
            return { job_id: job.job_id, workday_id: job.workday_id, job_type: job.job_type, run_at: job.run_at, attempts: job.attempts };
          }
          throw new Error("Unexpected fake D1 first query: " + sql);
        },
        async run() {
          if (sql.includes("SET lease_until = ?")) {
            const [leaseUntil, jobId, workerId, now, attempt] = values;
            const job = jobs.find((item) => item.job_id === jobId && item.status === "running" &&
              item.worker_id === workerId && item.lease_until > now &&
              (attempt === undefined || item.attempts === attempt));
            if (!job) return { meta: { changes: 0 } };
            job.lease_until = leaseUntil;
            return { meta: { changes: 1 } };
          }
          if (sql.includes("SET status = 'pending'")) {
            const [runAt, jobId, workerId, now, attempt] = values;
            const job = jobs.find((item) => item.job_id === jobId && item.status === "running" &&
              item.worker_id === workerId && item.lease_until > now &&
              (attempt === undefined || item.attempts === attempt));
            if (!job) return { meta: { changes: 0 } };
            Object.assign(job, { status: "pending", run_at: runAt, lease_until: null, worker_id: null });
            return { meta: { changes: 1 } };
          }
          if (sql.includes("SET status = 'completed'")) {
            const [jobId, workerId, now, attempt] = values;
            const job = jobs.find((item) => item.job_id === jobId && item.status === "running" &&
              item.worker_id === workerId && item.lease_until > now &&
              (attempt === undefined || item.attempts === attempt));
            if (!job) return { meta: { changes: 0 } };
            Object.assign(job, { status: "completed", lease_until: null });
            return { meta: { changes: 1 } };
          }
          throw new Error("Unexpected fake D1 run query: " + sql);
        }
      };
    }
  };
}

test("durable review jobs are claimed once, leased, and reclaimed after expiry", async () => {
  const db = fakeJobDatabase([{
    job_id: "shutdown-review:2026-12-29",
    workday_id: "2026-12-29",
    job_type: "shutdown_review",
    run_at: "2026-12-29T13:00:00.000Z"
  }]);
  const call = async (workerId, now) => {
    const req = request("/api/company/state/jobs/claim", {
      method: "POST",
      body: { worker_id: workerId, now, lease_seconds: 120 }
    });
    return handleCompanyStateRequest(req, { DB: db, COMPANY_STATE_API_TOKEN: token }, new URL(req.url));
  };
  const first = await call("worker-a", "2026-12-29T13:00:00.000Z");
  assert.equal(first.status, 200);
  assert.equal((await first.json()).job.attempts, 1);
  const blocked = await call("worker-b", "2026-12-29T13:01:00.000Z");
  assert.equal((await blocked.json()).job, null);
  const reclaimed = await call("worker-b", "2026-12-29T13:02:01.000Z");
  assert.equal((await reclaimed.json()).job.attempts, 2);
  assert.equal(db.jobs[0].worker_id, "worker-b");
});

test("review jobs can only be completed or rescheduled by the current lease owner", async () => {
  const db = fakeJobDatabase([{
    job_id: "shutdown-review:2026-12-29",
    workday_id: "2026-12-29",
    job_type: "shutdown_review",
    run_at: "2026-12-29T13:00:00.000Z",
    status: "running",
    worker_id: "worker-a",
    lease_until: "2026-12-29T13:02:00.000Z"
  }]);
  const complete = async (workerId, rescheduleAt, now = "2026-12-29T13:01:00.000Z") => {
    const req = request("/api/company/state/jobs/shutdown-review:2026-12-29/complete", {
      method: "POST",
      body: { worker_id: workerId, now, ...(rescheduleAt ? { reschedule_at: rescheduleAt } : {}) }
    });
    return handleCompanyStateRequest(req, { DB: db, COMPANY_STATE_API_TOKEN: token }, new URL(req.url));
  };
  assert.equal((await complete("worker-b")).status, 409);
  assert.equal((await complete("worker-a", undefined, "2026-12-29T13:02:01.000Z")).status, 409);
  const rescheduled = await complete("worker-a", "2026-12-29T14:00:00.000Z");
  assert.deepEqual(await rescheduled.json(), { completed: false, rescheduled: true });
  assert.equal(db.jobs[0].status, "pending");
  assert.equal(db.jobs[0].run_at, "2026-12-29T14:00:00.000Z");
});

test("rejects shutdown mutations missing job_id or worker_id before database access", async () => {
  const noDb = { DB: { prepare() { throw new Error("D1 must not be touched for missing lease"); } }, COMPANY_STATE_API_TOKEN: token };
  for (const [path, method, body] of [
    ["/api/company/state/workdays/2026-12-29", "PATCH", { shutdown_started: true, expected_version: 2 }],
    ["/api/company/state/workdays/2026-12-29", "PATCH", { status: "shutdown", expected_version: 2, job_id: "shutdown-review:2026-12-29" }],
    ["/api/company/state/workdays/2026-12-29/agents/J8", "PUT", { status: "idle", sequence: 1 }],
    ["/api/company/state/workdays/2026-12-29/events", "POST", { event_id: "shutdown-announced:2026-12-29", type: "tod_shutdown_announcement" }],
    ["/api/company/state/workdays/2026-12-29", "PATCH", { shutdown_started: true, expected_version: 2, job_id: "shutdown-review:2026-12-29", worker_id: "worker-a", lease_attempt: 0 }]
  ]) {
    const req = request(path, { method, body });
    const response = await handleCompanyStateRequest(req, noDb, new URL(req.url));
    assert.equal(response.status, 400, `${method} ${path} should fail with 400`);
  }
});


test("workday activation and five-hour review scheduling use one atomic D1 batch", async () => {
  const batchedSql = [];
  let active = false;
  const db = {
    prepare(sql) {
      return {
        bind() { return this; },
        async first() {
          if (sql.includes("SELECT workday_id, decision")) {
            return active ? {
              workday_id: "2026-12-29",
              decision: "approved",
              reason: "approved",
              status: "active",
              started_at: "2026-12-29T08:00:00.000Z",
              version: 2
            } : null;
          }
          throw new Error("Unexpected first query: " + sql);
        },
        async all() {
          if (sql.includes("SELECT agent_id")) return { results: [] };
          if (sql.includes("FROM company_workday_breaks")) return { results: [] };
          throw new Error("Unexpected all query: " + sql);
        }
      };
    },
    async batch(statements) {
      for (const statement of statements) batchedSql.push(statement.sql);
      active = true;
      return [{ meta: { changes: 1 } }, { meta: { changes: 1 } }];
    }
  };
  // Capture SQL text on prepared statements for the fake D1 batch.
  const originalPrepare = db.prepare;
  db.prepare = (sql) => {
    const statement = originalPrepare(sql);
    statement.sql = sql;
    return statement;
  };
  const req = request("/api/company/state/workdays/2026-12-29", {
    method: "PATCH",
    body: {
      status: "active",
      started_at: "2026-12-29T08:00:00.000Z",
      expected_version: 1
    }
  });
  const response = await handleCompanyStateRequest(req, {
    DB: db,
    COMPANY_STATE_API_TOKEN: token
  }, new URL(req.url));
  assert.equal(response.status, 200);
  assert.equal(batchedSql.length, 2);
  assert.match(batchedSql[0], /^UPDATE company_workdays SET status = 'active'/);
  assert.match(batchedSql[1], /INSERT OR IGNORE INTO company_runtime_jobs/);
  assert.match(batchedSql[1], /SELECT .* FROM company_workdays WHERE .*status = 'active'/);
});


test("job leases can be renewed only by the current owner before expiry", async () => {
  const db = fakeJobDatabase([{
    job_id: "shutdown-review:2026-12-29",
    workday_id: "2026-12-29",
    job_type: "shutdown_review",
    run_at: "2026-12-29T13:00:00.000Z",
    status: "running",
    worker_id: "worker-a",
    lease_until: "2026-12-29T13:02:00.000Z"
  }]);
  const renew = async (workerId, now) => {
    const req = request("/api/company/state/jobs/shutdown-review:2026-12-29/renew", {
      method: "POST",
      body: { worker_id: workerId, now, lease_seconds: 120 }
    });
    return handleCompanyStateRequest(req, { DB: db, COMPANY_STATE_API_TOKEN: token }, new URL(req.url));
  };
  assert.equal((await renew("worker-b", "2026-12-29T13:01:00.000Z")).status, 409);
  const renewed = await renew("worker-a", "2026-12-29T13:01:00.000Z");
  assert.equal(renewed.status, 200);
  assert.deepEqual(await renewed.json(), {
    renewed: true,
    lease_until: "2026-12-29T13:03:00.000Z"
  });
  assert.equal((await renew("worker-a", "2026-12-29T13:03:01.000Z")).status, 409);
});
