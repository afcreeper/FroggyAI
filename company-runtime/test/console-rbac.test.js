import test from "node:test";
import assert from "node:assert/strict";
import { createCompanyServer } from "../src/server.js";

async function withServer(env, dependencies, run) {
  const server = createCompanyServer(env, dependencies);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  try {
    await run(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
}

function makeRbacState() {
  const auditEvents = [];
  const sessions = {
    "session-viewer-token": { authenticated: true, user: { id: "u-viewer", email: "viewer@pond.test", role: "viewer" } },
    "session-operator-token": { authenticated: true, user: { id: "u-op", email: "op@pond.test", role: "operator" } },
    "session-admin-token": { authenticated: true, user: { id: "u-admin", email: "admin@pond.test", role: "admin" } }
  };
  return {
    auditEvents,
    async verifyConsoleSession({ sessionToken }) {
      if (sessionToken === "session-unassigned-token") {
        throw Object.assign(new Error("Console role is not assigned to this user."), { status: 403 });
      }
      const match = sessions[sessionToken];
      if (!match) {
        throw Object.assign(new Error("Session invalid or expired."), { status: 401 });
      }
      return match;
    },
    async appendAuditEvent(event) {
      auditEvents.push(event);
      return { stored: true, inserted: true };
    },
    async getWorkday(workdayId) {
      return {
        workday_id: workdayId,
        decision: "approved",
        reason: "active",
        status: "active",
        started_at: "2026-12-30T00:00:00.000Z",
        shutdown_started_at: null,
        version: 2,
        agents: []
      };
    },
    async listTasks() { return { tasks: [] }; },
    async listEvents() { return { events: [] }; },
    async claimJob() { return { job: null }; }
  };
}

test("Company Console enforces user-level RBAC, cookie auth, service-only routes, and audit events", async () => {
  const state = makeRbacState();
  const env = {
    COMPANY_WORKFLOW_TOKEN: "internal-service-secret",
    GEMINI_API_KEY: "test-gemini-key",
    COMPANY_STATE_API_URL: "https://state.example.test",
    COMPANY_STATE_API_TOKEN: "state-token",
    COMPANY_CONSOLE_ORIGIN: "https://console.example.test"
  };

  await withServer(
    env,
    {
      state,
      now: () => new Date("2026-12-30T05:00:00.000Z"),
      chat: async () => "Hello from Tod.",
      plan: async () => ({ summary: "Planned.", plannedCount: 0, persistedTasks: [], skippedDuplicates: [] }),
      decide: async () => ({ decision: "approved", reason: "Healthy." })
    },
    async (base) => {
      // Unauthenticated and invalid session -> 401
      assert.equal((await fetch(`${base}/api/company/console`)).status, 401);
      assert.equal(
        (await fetch(`${base}/api/company/console`, { headers: { "x-froggy-session": "bad-token" } })).status,
        401
      );

      // Authenticated user with no console role -> 403
      assert.equal(
        (await fetch(`${base}/api/company/console`, { headers: { "x-froggy-session": "session-unassigned-token" } })).status,
        403
      );

      // Viewer can GET /console via cookie and receives role metadata + CORS credentials header
      const viewerConsole = await fetch(`${base}/api/company/console`, {
        headers: {
          cookie: "froggy_session=session-viewer-token",
          origin: "https://console.example.test"
        }
      });
      assert.equal(viewerConsole.status, 200);
      assert.equal(viewerConsole.headers.get("access-control-allow-credentials"), "true");
      const viewerBody = await viewerConsole.json();
      assert.equal(viewerBody.user.id, "u-viewer");
      assert.equal(viewerBody.user.role, "viewer");

      // Viewer cannot call /plan or /shutdown (403 + console_action_denied audit)
      assert.equal(
        (await fetch(`${base}/api/company/plan`, {
          method: "POST",
          headers: { "x-froggy-session": "session-viewer-token", "content-type": "application/json" },
          body: JSON.stringify({ objective: "Ship feature" })
        })).status,
        403
      );
      assert.equal(
        (await fetch(`${base}/api/company/shutdown`, {
          method: "POST",
          headers: { "x-froggy-session": "session-viewer-token", "content-type": "application/json" },
          body: JSON.stringify({ workday_id: "2026-12-30" })
        })).status,
        403
      );

      // Operator can call /tod-chat and /plan, but not /shutdown
      assert.equal(
        (await fetch(`${base}/api/company/tod-chat`, {
          method: "POST",
          headers: { "x-froggy-session": "session-operator-token", "content-type": "application/json" },
          body: JSON.stringify({ message: "Status?" })
        })).status,
        200
      );
      assert.equal(
        (await fetch(`${base}/api/company/plan`, {
          method: "POST",
          headers: { "x-froggy-session": "session-operator-token", "content-type": "application/json" },
          body: JSON.stringify({ workday_id: "2026-12-30", objective: "Audit tests" })
        })).status,
        200
      );
      assert.equal(
        (await fetch(`${base}/api/company/shutdown`, {
          method: "POST",
          headers: { "x-froggy-session": "session-operator-token", "content-type": "application/json" },
          body: JSON.stringify({ workday_id: "2026-12-30" })
        })).status,
        403
      );

      // Admin user session is rejected on internal service-only routes (/wakeup, /gemini-check)
      assert.equal(
        (await fetch(`${base}/api/company/gemini-check`, {
          method: "POST",
          headers: { "x-froggy-session": "session-admin-token" }
        })).status,
        401
      );
      assert.equal(
        (await fetch(`${base}/api/company/wakeup`, {
          method: "POST",
          headers: { "x-froggy-session": "session-admin-token", "content-type": "application/json" },
          body: JSON.stringify({ trigger: "scheduled", source: "github-actions", include_weekends: true })
        })).status,
        401
      );

      // Internal service token continues to work on /gemini-check
      assert.equal(
        (await fetch(`${base}/api/company/gemini-check`, {
          method: "POST",
          headers: { authorization: "Bearer internal-service-secret" }
        })).status,
        200
      );

      // Admin session passes RBAC on /shutdown (reaches state check -> 409 because job unavailable in stub)
      const adminShutdown = await fetch(`${base}/api/company/shutdown`, {
        method: "POST",
        headers: { "x-froggy-session": "session-admin-token", "content-type": "application/json" },
        body: JSON.stringify({ workday_id: "2026-12-30" })
      });
      assert.equal(adminShutdown.status, 409);

      // Confirm durable audit events were recorded for denied and authorized actions
      const eventTypes = state.auditEvents.map((e) => e.event);
      assert.ok(eventTypes.includes("console_action_denied"));
      assert.ok(eventTypes.includes("console_tod_chat"));
      assert.ok(eventTypes.includes("console_plan_requested"));
      const denied = state.auditEvents.find((e) => e.event === "console_action_denied" && e.actorId === "u-viewer");
      assert.equal(denied.actorRole, "viewer");
      assert.equal(denied.status, 403);
    }
  );
});
