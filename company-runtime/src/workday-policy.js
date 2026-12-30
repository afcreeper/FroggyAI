export const MINIMUM_WORK_DURATION_MS = 2 * 60 * 60 * 1000;
export const TARGET_WORK_DURATION_MS = 5 * 60 * 60 * 1000;

export const COMPANY_AGENTS = Object.freeze([
  { id: "M1", name: "Arthur", role: "strategic_director" },
  { id: "M2", name: "Elena", role: "operations_manager" },
  { id: "S1", name: "Silas", role: "architect" },
  { id: "S2", name: "Kael", role: "security_lead" },
  { id: "S3", name: "Mira", role: "devops_lead" },
  { id: "S4", name: "Jax", role: "performance_lead" },
  { id: "S5", name: "Lyra", role: "qa_lead" },
  { id: "J1", name: "Pip", role: "implementation" },
  { id: "J2", name: "Dot", role: "implementation" },
  { id: "J3", name: "Ren", role: "implementation" },
  { id: "J4", name: "Finn", role: "implementation" },
  { id: "J5", name: "Kai", role: "implementation" },
  { id: "J6", name: "Neo", role: "implementation" },
  { id: "J7", name: "Sol", role: "implementation" },
  { id: "J8", name: "Lux", role: "implementation" }
]);

export function getWorkdayTiming(startedAt, now = Date.now(), { totalBreakMs = 0, activeBreakStartedAt = null } = {}) {
  const start = typeof startedAt === "string" ? Date.parse(startedAt) : Number(startedAt);
  const current = typeof now === "string" ? Date.parse(now) : Number(now);
  if (!Number.isFinite(start) || !Number.isFinite(current) || start <= 0 || current < start) {
    throw new TypeError("A valid workday start time and a non-earlier current time are required.");
  }
  const wallElapsedMs = current - start;
  const completedBreakMs = Number.isFinite(Number(totalBreakMs)) && Number(totalBreakMs) > 0
    ? Number(totalBreakMs)
    : 0;
  let ongoingBreakMs = 0;
  if (activeBreakStartedAt) {
    const breakStart = typeof activeBreakStartedAt === "string"
      ? Date.parse(activeBreakStartedAt)
      : Number(activeBreakStartedAt);
    if (Number.isFinite(breakStart) && breakStart > 0 && current >= breakStart) {
      ongoingBreakMs = current - breakStart;
    }
  }
  const effectiveBreakMs = Math.min(wallElapsedMs, completedBreakMs + ongoingBreakMs);
  const elapsedMs = wallElapsedMs - effectiveBreakMs;
  return Object.freeze({
    elapsedMs,
    wallElapsedMs,
    totalBreakMs: effectiveBreakMs,
    minimumReached: elapsedMs >= MINIMUM_WORK_DURATION_MS,
    targetReached: elapsedMs >= TARGET_WORK_DURATION_MS,
    minimumRemainingMs: Math.max(0, MINIMUM_WORK_DURATION_MS - elapsedMs),
    targetRemainingMs: Math.max(0, TARGET_WORK_DURATION_MS - elapsedMs)
  });
}

/**
 * Enforces the hard minimum independently of Gemini's output.
 * Five hours is the normal review checkpoint, not an automatic shutdown.
 * Break time does not count toward active working time.
 */
export function evaluateShutdownRequest({
  startedAt,
  now = Date.now(),
  geminiDecision,
  totalBreakMs = 0,
  activeBreakStartedAt = null
}) {
  const timing = getWorkdayTiming(startedAt, now, { totalBreakMs, activeBreakStartedAt });
  const decision = String(geminiDecision || "").trim().toLowerCase();
  if (decision !== "end" && decision !== "continue") {
    return Object.freeze({ allowed: false, status: "decision_required", timing });
  }
  if (decision === "continue") {
    return Object.freeze({
      allowed: false,
      status: timing.targetReached ? "continue_after_target" : "continue_until_target",
      timing
    });
  }
  if (!timing.minimumReached) {
    return Object.freeze({ allowed: false, status: "minimum_not_reached", timing });
  }
  return Object.freeze({
    allowed: true,
    status: timing.targetReached ? "shutdown_approved_after_target" : "early_shutdown_approved",
    timing
  });
}
