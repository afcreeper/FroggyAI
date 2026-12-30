/**
 * Lease-safe task runner boundary.
 *
 * executeTask is a trusted host-side adapter. It must enforce its own tool
 * allowlist and treat task text as untrusted input. Never pass provider,
 * GitHub, Render, or state API credentials into an agent/model context.
 */
export class TaskLeaseLostError extends Error {
  constructor() {
    super("Company task lease was lost.");
    this.name = "TaskLeaseLostError";
  }
}

export async function processAgentTask({
  state,
  taskId,
  agentId,
  workerId,
  executeTask,
  now = () => new Date(),
  heartbeatIntervalMs = 30_000,
  leaseSeconds = 120,
  log = () => {}
}) {
  if (!state || typeof state.claimTask !== "function" ||
      typeof state.renewTaskLease !== "function" ||
      typeof state.finishTask !== "function") {
    throw new TypeError("A complete Company task state client is required.");
  }
  if (typeof executeTask !== "function") throw new TypeError("A trusted task executor is required.");
  if (!Number.isInteger(heartbeatIntervalMs) || heartbeatIntervalMs < 1_000) {
    throw new TypeError("heartbeatIntervalMs must be at least 1000.");
  }

  const claimed = await state.claimTask({
    taskId, agentId, workerId, now: now().toISOString(), leaseSeconds
  });
  if (!claimed?.task) return { status: "not_claimed" };

  let leaseLost = false;
  let renewalInFlight = false;
  const controller = new AbortController();
  const timer = setInterval(async () => {
    if (renewalInFlight || leaseLost) return;
    renewalInFlight = true;
    try {
      await state.renewTaskLease(taskId, {
        workerId, now: now().toISOString(), leaseSeconds
      });
    } catch {
      leaseLost = true;
      controller.abort(new TaskLeaseLostError());
      log("Company task lease renewal failed; execution was cancelled.");
    } finally {
      renewalInFlight = false;
    }
  }, heartbeatIntervalMs);

  try {
    const result = await executeTask({
      agentId,
      task: claimed.task,
      signal: controller.signal
    });
    if (leaseLost) throw new TaskLeaseLostError();
    const summary = typeof result?.summary === "string" ? result.summary.slice(0, 4000) : "";
    await state.finishTask(taskId, {
      workerId, status: "completed", resultSummary: summary, now: now().toISOString()
    });
    return { status: "completed", summary };
  } catch (error) {
    if (leaseLost || error instanceof TaskLeaseLostError) throw new TaskLeaseLostError();
    try {
      const persisted = await state.finishTask(taskId, {
        workerId,
        status: "failed",
        resultSummary: "Task executor failed; detailed diagnostics remain in the trusted backend.",
        now: now().toISOString()
      });
      if (persisted?.status === "queued") {
        return {
          status: "retry_queued",
          nextAttemptAt: persisted.next_attempt_at || null,
          attemptCount: persisted.attempt_count,
          maxAttempts: persisted.max_attempts
        };
      }
      return { status: "failed" };
    } catch {
      log("Could not persist Company task failure; its lease will expire for recovery.");
      return { status: "failure_persistence_pending" };
    }
  } finally {
    clearInterval(timer);
    while (renewalInFlight) await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
