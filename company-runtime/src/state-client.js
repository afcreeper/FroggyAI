const DEFAULT_TIMEOUT_MS = 10_000;

export class CompanyStateApiError extends Error {
  constructor(message, status = 502) {
    super(message);
    this.name = "CompanyStateApiError";
    this.status = status;
  }
}

function cleanBaseUrl(value) {
  const url = String(value || "").trim().replace(/\/+$/, "");
  if (!url) throw new TypeError("COMPANY_STATE_API_URL is required.");
  const parsed = new URL(url);
  if (parsed.protocol !== "https:" && parsed.hostname !== "127.0.0.1" && parsed.hostname !== "localhost") {
    throw new TypeError("Company state API must use HTTPS.");
  }
  return url;
}

export function createCompanyStateClient({
  baseUrl,
  token,
  fetchImpl = fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS
}) {
  const root = cleanBaseUrl(baseUrl);
  const secret = String(token || "").trim();
  if (!secret) throw new TypeError("COMPANY_STATE_API_TOKEN is required.");
  if (typeof fetchImpl !== "function") throw new TypeError("fetch implementation is required.");

  async function request(path, { method = "GET", body, idempotencyKey } = {}) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const headers = {
        authorization: `Bearer ${secret}`,
        accept: "application/json"
      };
      if (body !== undefined) headers["content-type"] = "application/json";
      if (idempotencyKey) headers["idempotency-key"] = String(idempotencyKey);
      const response = await fetchImpl(`${root}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        const message = typeof data.error === "string" ? data.error : "Company state API request failed.";
        throw new CompanyStateApiError(message, response.status);
      }
      return data;
    } catch (error) {
      if (error instanceof CompanyStateApiError) throw error;
      if (error?.name === "AbortError") throw new CompanyStateApiError("Company state API request timed out.", 504);
      throw new CompanyStateApiError("Company state API is unavailable.", 502);
    } finally {
      clearTimeout(timeout);
    }
  }

  function leaseBody(lease) {
    if (!lease) return {};
    return {
      ...(lease.jobId !== undefined ? { job_id: lease.jobId } : {}),
      ...(lease.workerId !== undefined ? { worker_id: lease.workerId } : {}),
      ...(lease.leaseAttempt !== undefined ? { lease_attempt: lease.leaseAttempt } : {}),
      ...(lease.now !== undefined ? { now: lease.now } : {})
    };
  }

  return Object.freeze({
    getWorkday: (workdayId) => request(`/api/company/state/workdays/${encodeURIComponent(workdayId)}`),
    createWorkday: (workdayId, payload) => request("/api/company/state/workdays", {
      method: "POST",
      body: { workday_id: workdayId, ...payload },
      idempotencyKey: `workday-create:${workdayId}`
    }),
    transitionAgent: (workdayId, agentId, status, sequence, lease) => request(
      `/api/company/state/workdays/${encodeURIComponent(workdayId)}/agents/${encodeURIComponent(agentId)}`,
      {
        method: "PUT",
        body: { status, sequence, ...leaseBody(lease) },
        idempotencyKey: `agent-transition:${workdayId}:${agentId}:${status}`
      }
    ),
    appendAuditEvent: (event) => request("/api/company/state/audit-events", {
      method: "POST",
      body: {
        event_id: event.eventId,
        workday_id: event.workdayId || null,
        event_type: event.event,
        agent_id: event.agentId,
        payload: event
      },
      idempotencyKey: event.eventId
    }),
    listAuditEvents: ({ date, workdayId, limit = 200 } = {}) => {
      const params = new URLSearchParams();
      if (date) params.set("date", date);
      if (workdayId) params.set("workday_id", workdayId);
      if (Number.isInteger(limit)) params.set("limit", String(Math.max(1, Math.min(500, limit))));
      return request(`/api/company/state/audit-events?${params.toString()}`);
    },
    getLogsArchive: (date) => request(
      `/api/company/state/logs-archive/${encodeURIComponent(date)}`
    ),
    compareAndSwapLogsArchive: (date, { expectedSha, content, message }) => request(
      `/api/company/state/logs-archive/${encodeURIComponent(date)}/cas`,
      {
        method: "PUT",
        body: { expected_sha: expectedSha, content, ...(message ? { message } : {}) }
      }
    ),
    verifyConsoleSession: ({ sessionToken, now }) => request(
      "/api/company/state/console-auth/verify",
      {
        method: "POST",
        body: { session_token: sessionToken, ...(now ? { now } : {}) }
      }
    ),
    scheduleBreak: (workdayId, payload) => request(
      `/api/company/state/workdays/${encodeURIComponent(workdayId)}/breaks`,
      {
        method: "POST",
        body: payload,
        idempotencyKey: `break-schedule:${workdayId}:${payload.break_id}`
      }
    ),
    beginBreak: (workdayId, breakId, payload = {}) => request(
      `/api/company/state/workdays/${encodeURIComponent(workdayId)}/breaks/${encodeURIComponent(breakId)}/begin`,
      { method: "POST", body: payload }
    ),
    transitionBreakAgent: (workdayId, breakId, agentId, payload) => request(
      `/api/company/state/workdays/${encodeURIComponent(workdayId)}/breaks/${encodeURIComponent(breakId)}/agents/${encodeURIComponent(agentId)}`,
      { method: "PUT", body: payload }
    ),
    activateBreak: (workdayId, breakId, payload = {}) => request(
      `/api/company/state/workdays/${encodeURIComponent(workdayId)}/breaks/${encodeURIComponent(breakId)}/activate`,
      { method: "POST", body: payload }
    ),
    startBreakResume: (workdayId, breakId, payload = {}) => request(
      `/api/company/state/workdays/${encodeURIComponent(workdayId)}/breaks/${encodeURIComponent(breakId)}/start-resume`,
      { method: "POST", body: payload }
    ),
    completeBreak: (workdayId, breakId, payload = {}) => request(
      `/api/company/state/workdays/${encodeURIComponent(workdayId)}/breaks/${encodeURIComponent(breakId)}/complete`,
      { method: "POST", body: payload }
    ),
    cancelBreak: (workdayId, breakId, payload = {}) => request(
      `/api/company/state/workdays/${encodeURIComponent(workdayId)}/breaks/${encodeURIComponent(breakId)}/cancel`,
      { method: "POST", body: payload }
    ),
    appendEvent: (workdayId, event, lease) => request(
      `/api/company/state/workdays/${encodeURIComponent(workdayId)}/events`,
      {
        method: "POST",
        body: { ...event, ...leaseBody(lease) },
        idempotencyKey: event.event_id
      }
    ),
    listEvents: (workdayId, { limit = 100 } = {}) => {
      const safeLimit = Number.isInteger(limit) ? Math.max(1, Math.min(200, limit)) : 100;
      return request(`/api/company/state/workdays/${encodeURIComponent(workdayId)}/events?limit=${safeLimit}`);
    },
    updateWorkday: (workdayId, patch, expectedVersion, lease) => request(
      `/api/company/state/workdays/${encodeURIComponent(workdayId)}`,
      {
        method: "PATCH",
        body: { ...patch, expected_version: expectedVersion, ...leaseBody(lease) },
        idempotencyKey: patch.operation_id
      }
    ),
    createTask: (workdayId, task) => request(
      `/api/company/state/workdays/${encodeURIComponent(workdayId)}/tasks`,
      { method: "POST", body: task, idempotencyKey: task.idempotency_key }
    ),
    listTasks: (workdayId) => request(
      `/api/company/state/workdays/${encodeURIComponent(workdayId)}/tasks`
    ),
    claimTask: ({ taskId, agentId, workerId, now = new Date().toISOString(), leaseSeconds = 120 }) => request(
      "/api/company/state/tasks/claim",
      { method: "POST", body: { task_id: taskId, agent_id: agentId, worker_id: workerId, now, lease_seconds: leaseSeconds } }
    ),
    finishTask: (taskId, { workerId, status, resultSummary, now = new Date().toISOString() }) => request(
      `/api/company/state/tasks/${encodeURIComponent(taskId)}/finish`,
      { method: "POST", body: { worker_id: workerId, status, result_summary: resultSummary, now } }
    ),
    renewTaskLease: (taskId, { workerId, now = new Date().toISOString(), leaseSeconds = 120 } = {}) => request(
      `/api/company/state/tasks/${encodeURIComponent(taskId)}/renew`,
      { method: "POST", body: { worker_id: workerId, now, lease_seconds: leaseSeconds } }
    ),
    claimJob: ({ workerId, now = new Date().toISOString(), leaseSeconds = 120, jobId, includeNotDue }) => request(
      "/api/company/state/jobs/claim",
      {
        method: "POST",
        body: {
          worker_id: workerId,
          now,
          lease_seconds: leaseSeconds,
          ...(jobId !== undefined ? { job_id: jobId } : {}),
          ...(includeNotDue === true ? { include_not_due: true } : {})
        }
      }
    ),
    renewJobLease: (jobId, { workerId, now = new Date().toISOString(), leaseSeconds = 120, leaseAttempt } = {}) => request(
      `/api/company/state/jobs/${encodeURIComponent(jobId)}/renew`,
      {
        method: "POST",
        body: {
          worker_id: workerId,
          now,
          lease_seconds: leaseSeconds,
          ...(leaseAttempt !== undefined ? { lease_attempt: leaseAttempt } : {})
        }
      }
    ),
    completeJob: (jobId, { workerId, rescheduleAt, now = new Date().toISOString(), leaseAttempt } = {}) => request(
      `/api/company/state/jobs/${encodeURIComponent(jobId)}/complete`,
      {
        method: "POST",
        body: {
          worker_id: workerId,
          now,
          ...(rescheduleAt ? { reschedule_at: rescheduleAt } : {}),
          ...(leaseAttempt !== undefined ? { lease_attempt: leaseAttempt } : {})
        }
      }
    ),
    createPatchProposal: (workdayId, payload) => request(
      `/api/company/state/workdays/${encodeURIComponent(workdayId)}/patches`,
      {
        method: "POST",
        body: payload,
        idempotencyKey: payload.idempotency_key
      }
    ),
    listPatchProposals: (workdayId, { status, agentId, taskId, limit = 100 } = {}) => {
      const params = new URLSearchParams();
      if (status) params.set("status", status);
      if (agentId) params.set("agent_id", agentId);
      if (taskId) params.set("task_id", taskId);
      if (Number.isInteger(limit)) params.set("limit", String(Math.max(1, Math.min(200, limit))));
      return request(`/api/company/state/workdays/${encodeURIComponent(workdayId)}/patches?${params.toString()}`);
    },
    getLatestPatchProposal: ({ agentId, path, workdayId }) => {
      const params = new URLSearchParams({ agent_id: agentId, path });
      if (workdayId) params.set("workday_id", workdayId);
      return request(`/api/company/state/patches/latest?${params.toString()}`);
    },
    getPatchProposal: (proposalId) => request(
      `/api/company/state/patches/${encodeURIComponent(proposalId)}`
    ),
    assignPatchReviewers: (proposalId, payload) => request(
      `/api/company/state/patches/${encodeURIComponent(proposalId)}/assign`,
      { method: "POST", body: payload, idempotencyKey: payload.idempotency_key }
    ),
    submitPatchReview: (proposalId, payload) => request(
      `/api/company/state/patches/${encodeURIComponent(proposalId)}/reviews`,
      { method: "POST", body: payload, idempotencyKey: payload.idempotency_key }
    ),
    recordPatchTestRun: (proposalId, payload) => request(
      `/api/company/state/patches/${encodeURIComponent(proposalId)}/test-runs`,
      { method: "POST", body: payload, idempotencyKey: payload.idempotency_key }
    ),
    cancelPatchProposal: (proposalId, payload) => request(
      `/api/company/state/patches/${encodeURIComponent(proposalId)}/cancel`,
      { method: "POST", body: payload, idempotencyKey: payload.idempotency_key }
    ),
    authorizePatchPromotion: (proposalId, payload) => request(
      `/api/company/state/patches/${encodeURIComponent(proposalId)}/promote/authorize`,
      { method: "POST", body: payload, idempotencyKey: payload.idempotency_key }
    ),
    completePatchPromotion: (proposalId, payload) => request(
      `/api/company/state/patches/${encodeURIComponent(proposalId)}/promote/complete`,
      { method: "POST", body: payload, idempotencyKey: payload.idempotency_key }
    )
  });
}
