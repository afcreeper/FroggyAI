import { createServer } from "node:http";
import { randomUUID, timingSafeEqual } from "node:crypto";
import { pathToFileURL } from "node:url";
import { requestShutdownDecision, requestTodReply, requestWorkdayDecision } from "./gemini-boss.js";
import { createCompanyStateClient } from "./state-client.js";
import { getWorkdayId, runWakeSequence } from "./wake-orchestrator.js";
import { runShutdownSequence } from "./shutdown-orchestrator.js";
import { withLeaseHeartbeat } from "./worker.js";
import { createTodTaskPlan } from "./tod-task-planner.js";
import { listAgentProfiles } from "./agent-profiles.js";
import { COMPANY_AGENTS, MINIMUM_WORK_DURATION_MS, TARGET_WORK_DURATION_MS, evaluateShutdownRequest, getWorkdayTiming } from "./workday-policy.js";
import { getBreakTotals, runBreakEntrySequence, runBreakResumeSequence, scheduleBreakSequence } from "./break-orchestrator.js";

function authorized(request, expectedToken) {
  if (!expectedToken) return false;
  const value = request.headers.authorization || "";
  const match = /^Bearer (\S+)$/.exec(value);
  if (!match) return false;
  const actual = Buffer.from(match[1]);
  const expected = Buffer.from(expectedToken);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function corsHeaders(request, env) {
  const allowed = String(env.COMPANY_CONSOLE_ORIGIN || "").trim();
  const origin = String(request.headers.origin || "").trim();
  if (!allowed || !origin || origin !== allowed) return {};
  return {
    "access-control-allow-origin": allowed,
    "access-control-allow-credentials": "true",
    "access-control-allow-headers": "authorization, content-type, x-froggy-session",
    "access-control-allow-methods": "GET, POST, OPTIONS",
    "vary": "origin"
  };
}

const ROLE_RANK = Object.freeze({ viewer: 1, operator: 2, admin: 3, service: 3 });

function readCookie(request, name) {
  const header = String(request.headers.cookie || "");
  if (!header) return "";
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    if (part.slice(0, idx).trim() === name) return decodeURIComponent(part.slice(idx + 1).trim());
  }
  return "";
}

function readUserSessionToken(request) {
  const headerToken = String(request.headers["x-froggy-session"] || "").trim();
  if (headerToken) return headerToken;
  const cookieToken = readCookie(request, "froggy_session");
  if (cookieToken) return cookieToken;
  const auth = String(request.headers.authorization || "");
  const match = /^Bearer (\S+)$/.exec(auth);
  return match?.[1] || "";
}

async function authenticateRequest(request, { env, dependencies, minRole, allowUserSession = true }) {
  // Internal service-to-service token always grants full service access.
  if (authorized(request, env.COMPANY_WORKFLOW_TOKEN)) {
    return { ok: true, actor: { type: "service", id: "system", role: "service" } };
  }
  if (!allowUserSession) {
    return { ok: false, status: 401, error: "Unauthorized." };
  }
  const sessionToken = readUserSessionToken(request);
  if (!sessionToken) {
    return { ok: false, status: 401, error: "Unauthorized." };
  }
  const state = (() => {
    try { return buildStateClient(env, dependencies); } catch { return null; }
  })();
  if (!state || typeof state.verifyConsoleSession !== "function") {
    return { ok: false, status: 401, error: "Unauthorized." };
  }
  try {
    const verified = await state.verifyConsoleSession({ sessionToken });
    const role = verified?.user?.role;
    if (!verified?.authenticated || !role || !(role in ROLE_RANK)) {
      return { ok: false, status: 401, error: "Unauthorized." };
    }
    if (ROLE_RANK[role] < ROLE_RANK[minRole]) {
      return {
        ok: false,
        status: 403,
        error: `Insufficient console permissions: '${minRole}' role required.`,
        actor: { type: "user", id: verified.user.id, email: verified.user.email, role }
      };
    }
    return {
      ok: true,
      actor: { type: "user", id: verified.user.id, email: verified.user.email, role }
    };
  } catch (error) {
    if (error?.status === 403) {
      return { ok: false, status: 403, error: error.message || "Console role is not assigned." };
    }
    return { ok: false, status: 401, error: "Unauthorized." };
  }
}

async function emitConsoleAudit(state, { event, actor, route, outcome, status, workdayId = null }) {
  if (!state || typeof state.appendAuditEvent !== "function") return;
  const eventId = `console:${event}:${randomUUID()}`;
  await state.appendAuditEvent({
    event,
    eventId,
    workdayId,
    agentId: "system",
    actorType: actor?.type || "anonymous",
    actorId: actor?.id || "anonymous",
    actorRole: actor?.role || "none",
    route,
    outcome,
    status
  }).catch(() => {});
}

function json(response, status, body, extraHeaders = {}) {
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    ...extraHeaders
  });
  response.end(JSON.stringify(body));
}

async function readJson(request, maxBytes = 16384) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > maxBytes) throw Object.assign(new Error("Request body too large."), { status: 413 });
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch { throw Object.assign(new Error("Request body must be valid JSON."), { status: 400 }); }
}

function buildStateClient(env, dependencies) {
  if (dependencies.state) return dependencies.state;
  if (!env.COMPANY_STATE_API_URL || !env.COMPANY_STATE_API_TOKEN) {
    throw Object.assign(new Error("Company durable state API is not configured; no workday was modified."), { status: 503 });
  }
  return createCompanyStateClient({
    baseUrl: env.COMPANY_STATE_API_URL,
    token: env.COMPANY_STATE_API_TOKEN
  });
}

function resolveRequestedWorkdayId(rawId, fallbackDate) {
  if (rawId === undefined || rawId === null || rawId === "") {
    return getWorkdayId(fallbackDate, "Asia/Kolkata");
  }
  if (typeof rawId !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(rawId)) {
    throw Object.assign(new Error("workday_id must use YYYY-MM-DD."), { status: 400 });
  }
  return rawId;
}

function summarizeTasks(tasks) {
  const completedIds = new Set(tasks.filter((task) => task.status === "completed").map((task) => task.task_id));
  const counts = { total: tasks.length, queued: 0, running: 0, completed: 0, failed: 0, blocked: 0 };
  for (const task of tasks) {
    if (task.status === "completed") counts.completed += 1;
    else if (task.status === "running") counts.running += 1;
    else if (task.status === "failed") counts.failed += 1;
    else if (task.status === "queued") {
      const deps = Array.isArray(task.depends_on) ? task.depends_on : [];
      if (deps.some((id) => !completedIds.has(id))) counts.blocked += 1;
      else counts.queued += 1;
    }
  }
  return counts;
}

const PROTECTED_ROUTES = new Set([
  "/api/company/wakeup",
  "/api/company/gemini-check",
  "/api/company/tod-chat",
  "/api/company/console",
  "/api/company/plan",
  "/api/company/shutdown",
  "/api/company/breaks/schedule",
  "/api/company/breaks/start",
  "/api/company/breaks/resume"
]);

const ROUTE_MIN_ROLE = Object.freeze({
  "/api/company/console": { minRole: "viewer", allowUserSession: true },
  "/api/company/tod-chat": { minRole: "operator", allowUserSession: true },
  "/api/company/plan": { minRole: "operator", allowUserSession: true },
  "/api/company/breaks/schedule": { minRole: "operator", allowUserSession: true },
  "/api/company/breaks/start": { minRole: "operator", allowUserSession: true },
  "/api/company/breaks/resume": { minRole: "operator", allowUserSession: true },
  "/api/company/shutdown": { minRole: "admin", allowUserSession: true },
  "/api/company/wakeup": { minRole: "service", allowUserSession: false },
  "/api/company/gemini-check": { minRole: "service", allowUserSession: false }
});

export function createCompanyServer(env = process.env, dependencies = {}) {
  const decide = dependencies.decide || requestWorkdayDecision;
  const shutdownDecide = dependencies.shutdownDecide || requestShutdownDecision;
  const nowFn = dependencies.now || (() => new Date());

  return createServer(async (request, response) => {
    const url = new URL(request.url || "/", "http://localhost");
    const extraHeaders = corsHeaders(request, env);
    if (request.method === "OPTIONS" && PROTECTED_ROUTES.has(url.pathname)) {
      response.writeHead(204, extraHeaders);
      return response.end();
    }

    const stateConfigured = Boolean(dependencies.state || (env.COMPANY_STATE_API_URL && env.COMPANY_STATE_API_TOKEN));
    const geminiConfigured = Boolean(env.GEMINI_API_KEY?.trim());

    if (request.method === "GET" && url.pathname === "/healthz") {
      return json(response, 200, {
        status: "ok",
        service: "froggyai-company-runtime",
        orchestration: stateConfigured && geminiConfigured ? "connected" : "not_connected",
        gemini_configured: geminiConfigured,
        state_api_configured: stateConfigured,
        logs_archive_configured: Boolean(dependencies.audit)
      }, extraHeaders);
    }

    const isConsoleGet = request.method === "GET" && url.pathname === "/api/company/console";
    const isProtectedPost = request.method === "POST" && PROTECTED_ROUTES.has(url.pathname) && url.pathname !== "/api/company/console";
    if (!isConsoleGet && !isProtectedPost) {
      return json(response, 404, { error: "Not found." }, extraHeaders);
    }
    const policy = ROUTE_MIN_ROLE[url.pathname];
    const authResult = await authenticateRequest(request, {
      env,
      dependencies,
      minRole: policy.minRole,
      allowUserSession: policy.allowUserSession
    });
    if (!authResult.ok) {
      const auditState = (() => {
        try { return buildStateClient(env, dependencies); } catch { return null; }
      })();
      if (authResult.status === 403) {
        await emitConsoleAudit(auditState, {
          event: "console_action_denied",
          actor: authResult.actor,
          route: url.pathname,
          outcome: "forbidden",
          status: 403
        });
      }
      return json(response, authResult.status, { error: authResult.error }, extraHeaders);
    }
    const requestActor = authResult.actor;

    try {
      // Authenticated live Company Console view backed strictly by durable D1 state.
      if (isConsoleGet) {
        const state = buildStateClient(env, dependencies);
        const now = nowFn();
        const workdayId = resolveRequestedWorkdayId(url.searchParams.get("workday_id"), now);
        let workday = null;
        try {
          workday = await state.getWorkday(workdayId);
        } catch (error) {
          if (error?.status !== 404) throw error;
        }
        const profiles = listAgentProfiles();
        const statusByAgent = new Map(
          Array.isArray(workday?.agents)
            ? workday.agents.map((agent) => [agent.agent_id, agent.status])
            : []
        );
        const agents = profiles.map((profile, index) => ({
          id: profile.id,
          name: profile.name,
          role: profile.role,
          objective: profile.objective,
          allowed_tools: profile.allowedTools,
          sequence: index + 1,
          status: statusByAgent.get(profile.id) || "idle"
        }));

        let tasks = [];
        let events = [];
        if (workday) {
          const listedTasks = await state.listTasks(workdayId).catch((error) => {
            if (error?.status === 404) return { tasks: [] };
            throw error;
          });
          tasks = Array.isArray(listedTasks) ? listedTasks : (listedTasks?.tasks || []);
          if (typeof state.listEvents === "function") {
            const listedEvents = await state.listEvents(workdayId, { limit: 100 }).catch((error) => {
              if (error?.status === 404) return { events: [] };
              throw error;
            });
            events = Array.isArray(listedEvents) ? listedEvents : (listedEvents?.events || []);
          }
        }

        let timing = null;
        const { completedBreakMs, activeBreakStartedAt } = getBreakTotals(workday);
        if (workday?.started_at) {
          try {
            timing = getWorkdayTiming(workday.started_at, now, {
              totalBreakMs: completedBreakMs,
              activeBreakStartedAt
            });
          } catch { timing = null; }
        }
        const activeBreak = workday?.active_break || null;
        const breakInProgress = Boolean(activeBreak && ["entering", "active", "resuming"].includes(activeBreak.status));

        return json(response, 200, {
          company: "The Pond",
          timezone: "Asia/Kolkata",
          workday_id: workdayId,
          tod: {
            name: "Tod",
            provider: "Gemini",
            model: env.GEMINI_MODEL || "gemini-2.5-flash",
            configured: geminiConfigured,
            status: !geminiConfigured
              ? "unconfigured"
              : !workday
                ? "awaiting_wakeup"
                : workday.shutdown_started_at && workday.status !== "shutdown"
                  ? "shutting_down"
                  : breakInProgress
                    ? "on_break"
                    : workday.status
          },
          workday: workday
            ? {
                workday_id: workday.workday_id,
                decision: workday.decision,
                reason: workday.reason || "",
                status: workday.status,
                started_at: workday.started_at || null,
                shutdown_started_at: workday.shutdown_started_at || null,
                version: workday.version ?? null,
                minimum_duration_ms: MINIMUM_WORK_DURATION_MS,
                target_review_ms: TARGET_WORK_DURATION_MS,
                total_break_ms: completedBreakMs,
                timing
              }
            : null,
          breaks: Array.isArray(workday?.breaks) ? workday.breaks : [],
          active_break: activeBreak,
          agents,
          agent_counts: {
            total: COMPANY_AGENTS.length,
            active: agents.filter((agent) => agent.status === "active").length,
            idle: agents.filter((agent) => agent.status !== "active").length
          },
          task_counts: summarizeTasks(tasks),
          tasks,
          events,
          recovery: {
            shutdown_in_progress: Boolean(workday?.shutdown_started_at && workday?.status !== "shutdown"),
            break_in_progress: breakInProgress,
            wake_in_progress: Boolean(workday?.status === "waking")
          },
          user: {
            type: requestActor.type,
            id: requestActor.id,
            role: requestActor.role,
            ...(requestActor.email ? { email: requestActor.email } : {})
          }
        }, extraHeaders);
      }

      let requestBody;
      if (url.pathname === "/api/company/wakeup") {
        requestBody = await readJson(request);
        if (requestBody?.trigger !== "scheduled" || requestBody?.source !== "github-actions" || requestBody?.include_weekends !== true) {
          return json(response, 400, { error: "Invalid wake-up trigger." }, extraHeaders);
        }
      } else if (url.pathname === "/api/company/tod-chat") {
        requestBody = await readJson(request);
        if (typeof requestBody?.message !== "string" || !requestBody.message.trim()) {
          return json(response, 400, { error: "Tod test chat requires a non-empty message." }, extraHeaders);
        }
      } else if (url.pathname === "/api/company/plan") {
        requestBody = await readJson(request);
        if (typeof requestBody?.objective !== "string" || !requestBody.objective.trim()) {
          return json(response, 400, { error: "Planning requires a non-empty objective." }, extraHeaders);
        }
      } else if (url.pathname === "/api/company/shutdown" || url.pathname.startsWith("/api/company/breaks/")) {
        requestBody = await readJson(request).catch(() => ({}));
      }

      if (url.pathname.startsWith("/api/company/breaks/")) {
        const state = buildStateClient(env, dependencies);
        const now = nowFn();
        const workdayId = resolveRequestedWorkdayId(requestBody?.workday_id, now);
        if (url.pathname === "/api/company/breaks/schedule") {
          const result = await scheduleBreakSequence({
            state,
            workdayId,
            breakId: typeof requestBody?.break_id === "string" ? requestBody.break_id.trim() : undefined,
            scheduledStartAt: typeof requestBody?.scheduled_start_at === "string" ? requestBody.scheduled_start_at : now.toISOString(),
            scheduledEndAt: typeof requestBody?.scheduled_end_at === "string" ? requestBody.scheduled_end_at : null,
            reason: typeof requestBody?.reason === "string" ? requestBody.reason : "Scheduled company break",
            now
          });
          await emitConsoleAudit(state, {
            event: "console_break_scheduled",
            actor: requestActor,
            route: url.pathname,
            outcome: result.status,
            status: 200,
            workdayId
          });
          return json(response, 200, result, extraHeaders);
        }
        const breakId = typeof requestBody?.break_id === "string" ? requestBody.break_id.trim() : "";
        if (!breakId) return json(response, 400, { error: "break_id is required." }, extraHeaders);
        if (url.pathname === "/api/company/breaks/start") {
          const result = await runBreakEntrySequence({ state, workdayId, breakId, now });
          await emitConsoleAudit(state, {
            event: "break_started",
            actor: requestActor,
            route: url.pathname,
            outcome: result.status,
            status: 200,
            workdayId
          });
          return json(response, 200, result, extraHeaders);
        }
        const result = await runBreakResumeSequence({ state, workdayId, breakId, now });
        await emitConsoleAudit(state, {
          event: "console_break_resumed",
          actor: requestActor,
          route: url.pathname,
          outcome: result.status,
          status: 200,
          workdayId
        });
        return json(response, 200, result, extraHeaders);
      }

      if (!geminiConfigured) {
        return json(response, 503, { error: "GEMINI_API_KEY is missing from the Render service environment." }, extraHeaders);
      }

      // Test conversation with Tod; this route never activates agents or changes workday state.
      if (url.pathname === "/api/company/tod-chat") {
        const body = requestBody;
        const reply = await (dependencies.chat || requestTodReply)({
          apiKey: env.GEMINI_API_KEY,
          model: env.GEMINI_MODEL,
          message: body?.message,
          history: body?.history || []
        });
        const auditState = (() => {
          try { return buildStateClient(env, dependencies); } catch { return null; }
        })();
        await emitConsoleAudit(auditState, {
          event: "console_tod_chat",
          actor: requestActor,
          route: url.pathname,
          outcome: "ok",
          status: 200
        });
        return json(response, 200, {
          status: "ok",
          boss: "Tod",
          provider: "Gemini",
          reply,
          agents_changed: false
        }, extraHeaders);
      }

      // This authenticated diagnostic verifies the Gemini credential without changing agent state.
      if (url.pathname === "/api/company/gemini-check") {
        const result = await decide({
          apiKey: env.GEMINI_API_KEY,
          model: env.GEMINI_MODEL,
          date: nowFn()
        });
        return json(response, 200, {
          status: "connected",
          boss: "Tod",
          provider: "Gemini",
          model: env.GEMINI_MODEL || "gemini-2.5-flash",
          decision_preview: result.decision,
          reason: result.reason,
          agents_changed: false
        }, extraHeaders);
      }

      const state = buildStateClient(env, dependencies);
      const now = nowFn();

      if (url.pathname === "/api/company/plan") {
        const workdayId = resolveRequestedWorkdayId(requestBody?.workday_id, now);
        const workday = await state.getWorkday(workdayId);
        if (workday?.status !== "active" || workday?.decision !== "approved" || workday?.shutdown_started_at) {
          return json(response, 409, { error: "Tasks can only be planned for an active, approved workday." }, extraHeaders);
        }
        const plan = await (dependencies.plan || createTodTaskPlan)({
          state,
          apiKey: env.GEMINI_API_KEY,
          model: env.GEMINI_MODEL,
          workdayId,
          objective: requestBody.objective.trim(),
          repositoryContext: typeof requestBody.repository_context === "string" ? requestBody.repository_context : "",
          audit: dependencies.audit || null
        });
        await emitConsoleAudit(state, {
          event: "console_plan_requested",
          actor: requestActor,
          route: url.pathname,
          outcome: "planned",
          status: 200,
          workdayId
        });
        return json(response, 200, {
          status: "planned",
          workday_id: workdayId,
          summary: plan.summary,
          planned_count: plan.plannedCount,
          persisted_tasks: plan.persistedTasks,
          skipped_duplicates: plan.skippedDuplicates || []
        }, extraHeaders);
      }

      if (url.pathname === "/api/company/shutdown") {
        const workdayId = resolveRequestedWorkdayId(requestBody?.workday_id, now);
        const workday = await state.getWorkday(workdayId).catch((error) => {
          if (error?.status === 404) return null;
          throw error;
        });
        if (!workday) {
          return json(response, 200, {
            status: "not_active",
            workday_id: workdayId,
            reason: "",
            agents_changed: false,
            resumed: false,
            timing: null
          }, extraHeaders);
        }
        if (workday.status === "shutdown") {
          return json(response, 200, {
            status: "shutdown",
            workday_id: workdayId,
            reason: "",
            agents_changed: false,
            resumed: true,
            timing: null
          }, extraHeaders);
        }
        if (workday.status !== "active" || workday.decision !== "approved") {
          return json(response, 200, {
            status: "not_active",
            workday_id: workdayId,
            reason: "",
            agents_changed: false,
            resumed: false,
            timing: null
          }, extraHeaders);
        }
        if (!workday.shutdown_started_at && workday.started_at) {
          const { completedBreakMs, activeBreakStartedAt } = getBreakTotals(workday);
          const precheck = evaluateShutdownRequest({
            startedAt: workday.started_at,
            now,
            geminiDecision: "continue",
            totalBreakMs: completedBreakMs,
            activeBreakStartedAt
          }).timing;
          if (workday.active_break && ["entering", "active", "resuming"].includes(workday.active_break.status)) {
            return json(response, 200, {
              status: "break_in_progress",
              workday_id: workdayId,
              reason: "",
              agents_changed: false,
              resumed: false,
              timing: precheck
            }, extraHeaders);
          }
          if (!precheck.minimumReached) {
            return json(response, 200, {
              status: "minimum_not_reached",
              workday_id: workdayId,
              reason: "",
              agents_changed: false,
              resumed: false,
              timing: precheck
            }, extraHeaders);
          }
        }

        const workerId = `pond-api:${randomUUID()}`;
        const jobId = `shutdown-review:${workdayId}`;
        const claimed = await state.claimJob({
          workerId,
          jobId,
          includeNotDue: true,
          leaseSeconds: 120,
          now: now.toISOString()
        });
        if (!claimed?.job) {
          return json(response, 409, {
            error: "Shutdown review is already in progress or unavailable for this workday."
          }, extraHeaders);
        }
        const leaseAttempt = Number.isInteger(claimed.job.attempts) && claimed.job.attempts >= 1
          ? claimed.job.attempts
          : undefined;
        const lease = {
          jobId: claimed.job.job_id,
          workerId,
          ...(leaseAttempt !== undefined ? { leaseAttempt } : {})
        };
        const result = await withLeaseHeartbeat({
          state,
          jobId: claimed.job.job_id,
          workerId,
          leaseAttempt,
          work: ({ assertLease }) => runShutdownSequence({
            state,
            workdayId,
            now,
            reviewRequested: true,
            assertLease,
            lease,
            decide: ({ workday: activeWorkday, timing }) => shutdownDecide({
              apiKey: env.GEMINI_API_KEY,
              model: env.GEMINI_MODEL,
              workday: activeWorkday,
              workdayId,
              now,
              timing
            })
          })
        });
        let rescheduleAt;
        if (result.status !== "shutdown") {
          const originalRunAt = Date.parse(claimed.job.run_at || "");
          if (Number.isFinite(originalRunAt) && originalRunAt > now.getTime()) {
            rescheduleAt = new Date(originalRunAt).toISOString();
          } else {
            const delayMs = (result.status === "continue_after_target" || result.status === "continue_until_target")
              ? 60 * 60 * 1000
              : 30 * 60 * 1000;
            rescheduleAt = new Date(now.getTime() + delayMs).toISOString();
          }
        }
        await state.completeJob(claimed.job.job_id, {
          workerId,
          rescheduleAt,
          now: nowFn().toISOString(),
          ...(leaseAttempt !== undefined ? { leaseAttempt } : {})
        });
        await emitConsoleAudit(state, {
          event: "console_shutdown_requested",
          actor: requestActor,
          route: url.pathname,
          outcome: result.status,
          status: 200,
          workdayId: result.workdayId
        });
        return json(response, 200, {
          status: result.status,
          workday_id: result.workdayId,
          reason: result.reason || "",
          agents_changed: result.agentsChanged,
          resumed: Boolean(result.resumed),
          timing: result.timing || null
        }, extraHeaders);
      }

      const result = await runWakeSequence({
        state,
        date: now,
        timeZone: "Asia/Kolkata",
        decide: ({ date, timeZone }) => decide({
          apiKey: env.GEMINI_API_KEY,
          model: env.GEMINI_MODEL,
          date,
          timezone: timeZone
        })
      });
      return json(response, 200, {
        decision: result.status === "denied" ? "denied" : "approved",
        status: result.status,
        workday_id: result.workdayId,
        reason: result.reason || "",
        agents_changed: result.agentsChanged,
        resumed: Boolean(result.resumed)
      }, extraHeaders);
    } catch (error) {
      return json(response, error.status || 502, { error: error.message || "Company request failed." }, extraHeaders);
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.PORT || 10000);
  const server = createCompanyServer();
  server.listen(port, "0.0.0.0", () => {
    console.log(`The Pond API listening on port ${port}`);
  });
}
