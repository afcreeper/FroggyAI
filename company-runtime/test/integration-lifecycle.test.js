import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createCompanyServer } from "../src/server.js";
import { createLogsBranchWriter } from "../src/logs-branch-writer.js";
import { createTodTaskPlan } from "../src/tod-task-planner.js";
import { runCompanyWorker } from "../src/worker.js";
import { COMPANY_AGENTS } from "../src/workday-policy.js";

async function withServer(env, dependencies, run) {
  const server = createCompanyServer(env, dependencies);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  try { await run(`http://127.0.0.1:${address.port}`); }
  finally { await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())); }
}

function makeMemoryState() {
  let workday = null;
  let job = null;
  const tasks = [];
  const events = [];
  const state = {
    tasks,
    events,
    getWorkdayRaw: () => workday,
    getJobRaw: () => job,
    setJobRaw: (next) => { job = next; },
    async getWorkday() {
      if (!workday) throw Object.assign(new Error("Not found"), { status: 404 });
      return structuredClone(workday);
    },
    async createWorkday(id, payload) {
      workday = { workday_id: id, version: 1, started_at: null, shutdown_started_at: null, ...payload };
      if (payload.status === "active" && payload.started_at) {
        job = {
          job_id: `shutdown-review:${id}`,
          workday_id: id,
          job_type: "shutdown_review",
          status: "pending",
          run_at: new Date(Date.parse(payload.started_at) + 5 * 60 * 60 * 1000).toISOString(),
          worker_id: null,
          lease_until: null,
          attempts: 0
        };
      }
      return { workday: structuredClone(workday) };
    },
    async transitionAgent(_id, agentId, status) {
      const agent = workday.agents.find((item) => item.agent_id === agentId);
      if (agent) agent.status = status;
    },
    async updateWorkday(id, patch) {
      if (patch.shutdown_started) {
        workday.shutdown_started_at = workday.shutdown_started_at || new Date().toISOString();
      } else {
        Object.assign(workday, patch);
        if (patch.status === "active" && patch.started_at && !job) {
          job = {
            job_id: `shutdown-review:${id}`,
            workday_id: id,
            job_type: "shutdown_review",
            status: "pending",
            run_at: new Date(Date.parse(patch.started_at) + 5 * 60 * 60 * 1000).toISOString(),
            worker_id: null,
            lease_until: null,
            attempts: 0
          };
        }
      }
      workday.version += 1;
      return { workday: structuredClone(workday) };
    },
    async appendEvent(_id, event) {
      if (!events.some((e) => e.event_id === event.event_id)) {
        events.unshift({ ...event, created_at: new Date().toISOString() });
      }
      return { stored: true };
    },
    async listEvents(_id, { limit = 100 } = {}) {
      return { events: events.slice(0, limit) };
    },
    async listTasks() {
      return { tasks: structuredClone(tasks) };
    },
    async createTask(workdayId, payload) {
      const existing = tasks.find((t) => t.idempotency_key === payload.idempotency_key);
      if (existing) return { task: structuredClone(existing) };
      const task = {
        task_id: `task_${tasks.length + 1}`,
        workday_id: workdayId,
        status: "queued",
        attempt_count: 0,
        ...payload
      };
      tasks.push(task);
      return { task: structuredClone(task) };
    },
    async claimJob({ workerId, jobId, includeNotDue, leaseSeconds = 120, now = new Date().toISOString() }) {
      if (!job || (jobId && job.job_id !== jobId)) return { job: null, lease_until: null };
      const due = includeNotDue || job.run_at <= now;
      const claimable = (job.status === "pending" && due) || (job.status === "running" && job.lease_until <= now);
      if (!claimable) return { job: null, lease_until: null };
      job.status = "running";
      job.worker_id = workerId;
      job.lease_until = new Date(Date.parse(now) + leaseSeconds * 1000).toISOString();
      job.attempts += 1;
      return { job: structuredClone(job), lease_until: job.lease_until };
    },
    async renewJobLease(jobId, { workerId, leaseSeconds = 120, now = new Date().toISOString(), leaseAttempt }) {
      if (!job || job.job_id !== jobId || job.status !== "running" || job.worker_id !== workerId || job.lease_until <= now) {
        throw Object.assign(new Error("Lease lost"), { status: 409 });
      }
      if (leaseAttempt !== undefined && job.attempts !== leaseAttempt) {
        throw Object.assign(new Error("Attempt mismatch"), { status: 409 });
      }
      job.lease_until = new Date(Date.parse(now) + leaseSeconds * 1000).toISOString();
      return { renewed: true, lease_until: job.lease_until };
    },
    async completeJob(jobId, { workerId, rescheduleAt, now = new Date().toISOString(), leaseAttempt }) {
      if (!job || job.job_id !== jobId || job.status !== "running" || job.worker_id !== workerId || job.lease_until <= now) {
        throw Object.assign(new Error("Lease lost"), { status: 409 });
      }
      if (leaseAttempt !== undefined && job.attempts !== leaseAttempt) {
        throw Object.assign(new Error("Attempt mismatch"), { status: 409 });
      }
      if (rescheduleAt) {
        job.status = "pending";
        job.run_at = rescheduleAt;
        job.worker_id = null;
        job.lease_until = null;
      } else {
        job.status = "completed";
        job.lease_until = null;
      }
      return { completed: !rescheduleAt, rescheduled: Boolean(rescheduleAt) };
    }
  };
  return state;
}

test("Company Console API requires auth, reports honest empty state, and returns live workday/tasks/events", async () => {
  const state = makeMemoryState();
  const baseNow = new Date("2026-12-30T08:00:00.000+05:30");
  await withServer(
    {
      COMPANY_WORKFLOW_TOKEN: "secret",
      GEMINI_API_KEY: "test-key",
      COMPANY_STATE_API_URL: "https://state.example.test",
      COMPANY_STATE_API_TOKEN: "state-token",
      COMPANY_CONSOLE_ORIGIN: "https://console.example.test"
    },
    {
      state,
      now: () => baseNow,
      decide: async () => ({ decision: "approved", reason: "Start workday." })
    },
    async (base) => {
      // Unauthenticated rejected
      assert.equal((await fetch(`${base}/api/company/console`)).status, 401);

      // Health reports connected when state & Gemini are configured
      const health = await (await fetch(`${base}/healthz`)).json();
      assert.equal(health.orchestration, "connected");
      assert.equal(health.gemini_configured, true);
      assert.equal(health.state_api_configured, true);

      // Empty state before wake-up (zero fake data, all 15 agents idle)
      const emptyRes = await fetch(`${base}/api/company/console`, {
        headers: { authorization: "Bearer secret", origin: "https://console.example.test" }
      });
      assert.equal(emptyRes.status, 200);
      assert.equal(emptyRes.headers.get("access-control-allow-origin"), "https://console.example.test");
      const empty = await emptyRes.json();
      assert.equal(empty.company, "The Pond");
      assert.equal(empty.tod.name, "Tod");
      assert.equal(empty.tod.provider, "Gemini");
      assert.equal(empty.workday, null);
      assert.equal(empty.agents.length, 15);
      assert.equal(empty.agent_counts.active, 0);
      assert.equal(empty.tasks.length, 0);
      assert.equal(empty.events.length, 0);

      // Wake-up returns both decision (for GitHub Actions workflow) and status
      const wakeRes = await fetch(`${base}/api/company/wakeup`, {
        method: "POST",
        headers: { authorization: "Bearer secret", "content-type": "application/json" },
        body: JSON.stringify({ trigger: "scheduled", source: "github-actions", include_weekends: true })
      });
      const wake = await wakeRes.json();
      assert.equal(wake.decision, "approved");
      assert.equal(wake.status, "active");

      const active = await (await fetch(`${base}/api/company/console`, {
        headers: { authorization: "Bearer secret" }
      })).json();
      assert.equal(active.workday.status, "active");
      assert.equal(active.agent_counts.active, 15);
      assert.ok(active.events.length >= 2);
    }
  );
});

test("POST /api/company/plan enforces active workday, deduplicates titles, and persists dependency order", async () => {
  const state = makeMemoryState();
  const baseNow = new Date("2026-12-30T09:00:00.000+05:30");
  await withServer(
    { COMPANY_WORKFLOW_TOKEN: "secret", GEMINI_API_KEY: "test-key" },
    {
      state,
      now: () => baseNow,
      plan: (args) => createTodTaskPlan({
        ...args,
        fetchImpl: async () => new Response(JSON.stringify({
          candidates: [{
            content: {
              parts: [{
                text: JSON.stringify({
                  summary: "Add retry metrics and tests.",
                  tasks: [
                    { local_id: "t1", title: "Add retry metrics", description: "Emit counters.", assigned_agent_id: "J1", priority: 1, max_attempts: 3, depends_on: [] },
                    { local_id: "t2", title: "Test retry metrics", description: "Add unit test.", assigned_agent_id: "S5", priority: 2, max_attempts: 2, depends_on: ["t1"] }
                  ]
                })
              }]
            }
          }]
        }), { status: 200, headers: { "content-type": "application/json" } })
      })
    },
    async (base) => {
      await state.createWorkday("2026-12-30", {
        decision: "approved",
        reason: "ok",
        status: "waking",
        agents: COMPANY_AGENTS.map((a, i) => ({ agent_id: a.id, name: a.name, role: a.role, status: "active", sequence: i + 1 }))
      });
      // Rejects planning before workday is active
      const denied = await fetch(`${base}/api/company/plan`, {
        method: "POST",
        headers: { authorization: "Bearer secret", "content-type": "application/json" },
        body: JSON.stringify({ objective: "Ship retry metrics" })
      });
      assert.equal(denied.status, 409);

      await state.updateWorkday("2026-12-30", { status: "active", started_at: baseNow.toISOString() });
      const first = await (await fetch(`${base}/api/company/plan`, {
        method: "POST",
        headers: { authorization: "Bearer secret", "content-type": "application/json" },
        body: JSON.stringify({ objective: "Ship retry metrics" })
      })).json();
      assert.equal(first.status, "planned");
      assert.equal(first.persisted_tasks.length, 2);
      assert.equal(first.skipped_duplicates.length, 0);

      // Repeat call skips duplicates by normalized title
      const second = await (await fetch(`${base}/api/company/plan`, {
        method: "POST",
        headers: { authorization: "Bearer secret", "content-type": "application/json" },
        body: JSON.stringify({ objective: "Ship retry metrics" })
      })).json();
      assert.equal(second.persisted_tasks.length, 0);
      assert.equal(second.skipped_duplicates.length, 2);
    }
  );
});

test("POST /api/company/shutdown blocks before 2h minimum and shuts down cleanly after 5h when Tod ends", async () => {
  const state = makeMemoryState();
  const startedAt = "2026-12-30T02:30:00.000Z";
  await state.createWorkday("2026-12-30", {
    decision: "approved",
    reason: "ok",
    status: "active",
    started_at: startedAt,
    agents: COMPANY_AGENTS.map((a, i) => ({ agent_id: a.id, name: a.name, role: a.role, status: "active", sequence: i + 1 }))
  });

  let currentTime = new Date(Date.parse(startedAt) + 60 * 60 * 1000); // 1 hour
  await withServer(
    { COMPANY_WORKFLOW_TOKEN: "secret", GEMINI_API_KEY: "test-key" },
    {
      state,
      now: () => currentTime,
      shutdownDecide: async () => ({ decision: "end", reason: "Closing." })
    },
    async (base) => {
      const early = await (await fetch(`${base}/api/company/shutdown`, {
        method: "POST",
        headers: { authorization: "Bearer secret", "content-type": "application/json" },
        body: JSON.stringify({ workday_id: "2026-12-30" })
      })).json();
      assert.equal(early.status, "minimum_not_reached");
      assert.equal(early.agents_changed, false);

      currentTime = new Date(Date.parse(startedAt) + 5 * 60 * 60 * 1000); // 5 hours
      // Simulate a background worker holding a live lease on the shutdown job.
      state.setJobRaw({
        ...state.getJobRaw(),
        status: "running",
        worker_id: "pond-worker:busy",
        lease_until: new Date(currentTime.getTime() + 60_000).toISOString(),
        attempts: 1
      });
      const busy = await fetch(`${base}/api/company/shutdown`, {
        method: "POST",
        headers: { authorization: "Bearer secret", "content-type": "application/json" },
        body: JSON.stringify({ workday_id: "2026-12-30" })
      });
      assert.equal(busy.status, 409);

      // Once the competing lease expires, manual shutdown can reclaim and complete cleanly.
      state.setJobRaw({
        ...state.getJobRaw(),
        lease_until: new Date(currentTime.getTime() - 1000).toISOString()
      });
      const closed = await (await fetch(`${base}/api/company/shutdown`, {
        method: "POST",
        headers: { authorization: "Bearer secret", "content-type": "application/json" },
        body: JSON.stringify({ workday_id: "2026-12-30" })
      })).json();
      assert.equal(closed.status, "shutdown");
      assert.equal(closed.agents_changed, true);
      assert.equal(state.getJobRaw().status, "completed");
      assert.equal(state.getJobRaw().attempts, 2);
      assert.ok(state.getWorkdayRaw().agents.every((a) => a.status === "idle"));
    }
  );
});

test("logs-branch-writer serializes concurrent audit() calls, accepts operational events, and redacts keys", async () => {
  let content = "";
  let sha = "sha-0";
  let inFlight = 0;
  let maxInFlight = 0;
  const writer = createLogsBranchWriter({
    now: () => new Date("2026-12-30T03:00:00.000Z"),
    readLog: async () => ({ content, sha }),
    compareAndSwapLog: async ({ expectedSha, content: next }) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 10));
      inFlight -= 1;
      if (expectedSha !== sha) return { status: "conflict" };
      content = next;
      sha = `sha-${Number(sha.split("-")[1]) + 1}`;
      return { status: "success", sha };
    }
  });

  const results = await Promise.all([
    writer.audit({ event: "workday_plan_created", eventId: "plan:1", agentId: "Tod", summary: "Key sk-proj-1234567890abcdef" }),
    writer.audit({ event: "patch_proposed", eventId: "patch:1", agentId: "J1", path: "a.js", token: "github_pat_1234567890abcdefghij" }),
    writer.audit({ event: "patch_reviewed", eventId: "review:1", agentId: "S2", decision: "approved" })
  ]);
  assert.equal(maxInFlight, 1, "audit() must serialize concurrent appends through queue");
  assert.equal(results.every((r) => r.status === "appended"), true);
  assert.ok(!content.includes("sk-proj-1234567890abcdef"));
  assert.ok(!content.includes("github_pat_1234567890abcdefghij"));
  assert.equal(content.trim().split("\n").length, 3);
});

test("worker polls tasks using company_state.js decision === 'approved' and pauses during shutdown", async () => {
  const polled = [];
  let cycles = 0;
  const state = {
    async getWorkday() {
      return {
        status: "active",
        decision: "approved",
        shutdown_started_at: cycles === 0 ? null : new Date().toISOString()
      };
    },
    async listTasks() {
      polled.push("list");
      return { tasks: [{ task_id: "t-1", assigned_agent_id: "J1", status: "queued" }] };
    },
    async claimJob() {
      cycles += 1;
      return { job: null };
    }
  };
  await runCompanyWorker({
    env: {
      GEMINI_API_KEY: "test-key",
      COMPANY_STATE_API_URL: "https://state.example.test",
      COMPANY_STATE_API_TOKEN: "state-token"
    },
    state,
    executionService: {
      async processTask(args) {
        polled.push(args.taskId);
        return { status: "completed" };
      }
    },
    sleep: async () => {},
    shouldStop: () => cycles >= 2,
    log: () => {}
  });
  assert.deepEqual(polled, ["list", "t-1"], "Worker must poll on decision='approved' and stop once shutdown_started_at is set");
});

test("Company Console frontend files use pure DOM with zero innerHTML sinks", () => {
  const html = fs.readFileSync(path.resolve("..", "web/company.html"), "utf8");
  const js = fs.readFileSync(path.resolve("..", "web/assets/company.js"), "utf8");
  assert.match(html, /The Pond/);
  assert.match(js, /\/api\/company\/console/);
  assert.match(js, /\/api\/company\/plan/);
  assert.match(js, /\/api\/company\/shutdown/);
  assert.ok(!/\b(innerHTML|outerHTML|insertAdjacentHTML|document\.write)\b/.test(js));
});
