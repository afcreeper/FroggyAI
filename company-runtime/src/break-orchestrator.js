import { COMPANY_AGENTS } from "./workday-policy.js";

function findAgentState(breakRecord, agentId) {
  const states = Array.isArray(breakRecord?.agent_states) ? breakRecord.agent_states : [];
  return states.find((entry) => entry.agent_id === agentId);
}

/**
 * Extracts completed and ongoing break durations from a hydrated workday record
 * so active working time strictly excludes break time.
 */
export function getBreakTotals(workday) {
  const completedBreakMs = Number.isFinite(Number(workday?.total_break_ms)) && Number(workday.total_break_ms) > 0
    ? Number(workday.total_break_ms)
    : Array.isArray(workday?.breaks)
      ? workday.breaks
          .filter((item) => item?.status === "completed")
          .reduce((sum, item) => sum + Math.max(0, Number(item.duration_ms) || 0), 0)
      : 0;
  const activeBreak = workday?.active_break || null;
  const activeBreakStartedAt = activeBreak &&
    ["entering", "active", "resuming"].includes(activeBreak.status) &&
    activeBreak.started_at
    ? activeBreak.started_at
    : null;
  return { completedBreakMs, activeBreakStartedAt };
}

/**
 * Tod schedules a break durably before any agent pauses.
 */
export async function scheduleBreakSequence({
  state,
  workdayId,
  breakId,
  scheduledStartAt,
  scheduledEndAt = null,
  reason = "Scheduled company break",
  now = new Date()
}) {
  if (!state || typeof state.scheduleBreak !== "function") {
    throw new TypeError("A durable state client with scheduleBreak is required.");
  }
  const isoStart = typeof scheduledStartAt === "string" ? scheduledStartAt : new Date(now).toISOString();
  const id = breakId || `break:${workdayId}:${Date.parse(isoStart)}`;
  const created = await state.scheduleBreak(workdayId, {
    break_id: id,
    scheduled_start_at: isoStart,
    ...(scheduledEndAt ? { scheduled_end_at: scheduledEndAt } : {}),
    reason
  });
  await state.appendEvent(workdayId, {
    event_id: `break-scheduled:${id}`,
    type: "tod_break_scheduled",
    speaker: "Tod",
    message: `Tod scheduled a break (${id}) starting ${isoStart}${scheduledEndAt ? ` until ${scheduledEndAt}` : ""}: ${reason}`
  });
  return { workdayId, breakId: id, status: created?.break?.status || "scheduled", break: created?.break || null };
}

/**
 * Idempotent, restart-safe break entry sequence:
 * 1. Transition break scheduled -> entering.
 * 2. Tod announces the break.
 * 3. Each agent checkpoints ongoing work BEFORE entering break state.
 * 4. All 15 agents transition checkpointed -> on_break sequentially (1..15).
 * 5. Break transitions entering -> active (blocks new tasks until resumed).
 */
export async function runBreakEntrySequence({
  state,
  workdayId,
  breakId,
  checkpointProvider = async () => ({ status: "checkpointed", note: "No in-flight task." }),
  now = new Date()
}) {
  if (!state || typeof state.beginBreak !== "function" || typeof state.transitionBreakAgent !== "function" ||
      typeof state.activateBreak !== "function") {
    throw new TypeError("A durable state client with break transition methods is required.");
  }
  const isoNow = typeof now === "string" ? now : now.toISOString();
  const started = await state.beginBreak(workdayId, breakId, { now: isoNow });
  let breakRecord = started?.break || (await state.getWorkday(workdayId))?.active_break;
  if (breakRecord?.status === "active") {
    return { workdayId, breakId, status: "active", resumed: true, agentsChanged: false };
  }
  if (breakRecord?.status !== "entering") {
    throw new Error(`Break ${breakId} is not ready to enter (status: ${breakRecord?.status || "unknown"}).`);
  }

  await state.appendEvent(workdayId, {
    event_id: `break-announced:${breakId}`,
    type: "tod_break_announcement",
    speaker: "Tod",
    message: `Tod announced break ${breakId}. Agents must checkpoint ongoing work before pausing sequentially.`
  });

  let agentsChanged = false;
  for (let index = 0; index < COMPANY_AGENTS.length; index += 1) {
    const agent = COMPANY_AGENTS[index];
    const current = findAgentState(breakRecord, agent.id);
    if (!current || current.status === "active") {
      const checkpoint = await checkpointProvider({ agent, workdayId, breakId, now: isoNow });
      await state.transitionBreakAgent(workdayId, breakId, agent.id, {
        action: "checkpoint",
        sequence: index + 1,
        checkpoint: checkpoint && typeof checkpoint === "object" ? checkpoint : { note: String(checkpoint || "") },
        now: isoNow
      });
      agentsChanged = true;
    }
  }

  for (let index = 0; index < COMPANY_AGENTS.length; index += 1) {
    const agent = COMPANY_AGENTS[index];
    const current = findAgentState(breakRecord, agent.id);
    if (current?.status === "on_break" || current?.status === "resumed") continue;
    await state.transitionBreakAgent(workdayId, breakId, agent.id, {
      action: "pause",
      sequence: index + 1,
      now: isoNow
    });
    agentsChanged = true;
  }

  const activated = await state.activateBreak(workdayId, breakId, { now: isoNow });
  await state.appendEvent(workdayId, {
    event_id: `break-active:${breakId}`,
    type: "break_started",
    speaker: "Tod",
    message: `All 15 agents checkpointed and paused for break ${breakId}. No new tasks will start until resumption.`
  });
  return {
    workdayId,
    breakId,
    status: activated?.break?.status || "active",
    resumed: Boolean(started?.already_entering),
    agentsChanged
  };
}

/**
 * Idempotent, restart-safe break resumption sequence:
 * 1. Transition break active -> resuming.
 * 2. Tod announces resumption.
 * 3. All 15 agents transition on_break -> resumed sequentially (1..15).
 * 4. Break transitions resuming -> completed and accumulates exact duration_ms.
 */
export async function runBreakResumeSequence({
  state,
  workdayId,
  breakId,
  now = new Date()
}) {
  if (!state || typeof state.startBreakResume !== "function" || typeof state.transitionBreakAgent !== "function" ||
      typeof state.completeBreak !== "function") {
    throw new TypeError("A durable state client with break resume methods is required.");
  }
  const isoNow = typeof now === "string" ? now : now.toISOString();
  const resuming = await state.startBreakResume(workdayId, breakId, { now: isoNow });
  const breakRecord = resuming?.break || (await state.getWorkday(workdayId))?.active_break;
  if (breakRecord?.status === "completed") {
    return { workdayId, breakId, status: "completed", resumed: true, agentsChanged: false, durationMs: breakRecord.duration_ms || 0 };
  }
  if (breakRecord?.status !== "resuming") {
    throw new Error(`Break ${breakId} is not active or resuming (status: ${breakRecord?.status || "unknown"}).`);
  }

  await state.appendEvent(workdayId, {
    event_id: `break-resume-announced:${breakId}`,
    type: "tod_break_resume_announcement",
    speaker: "Tod",
    message: `Break ${breakId} is ending. Agents are resuming sequentially.`
  });

  let agentsChanged = false;
  for (let index = 0; index < COMPANY_AGENTS.length; index += 1) {
    const agent = COMPANY_AGENTS[index];
    const current = findAgentState(breakRecord, agent.id);
    if (current?.status === "resumed") continue;
    await state.transitionBreakAgent(workdayId, breakId, agent.id, {
      action: "resume",
      sequence: index + 1,
      now: isoNow
    });
    agentsChanged = true;
  }

  const completed = await state.completeBreak(workdayId, breakId, { now: isoNow });
  const durationMs = Number(completed?.break?.duration_ms) || 0;
  await state.appendEvent(workdayId, {
    event_id: `break-completed:${breakId}`,
    type: "break_completed",
    speaker: "Tod",
    message: `All 15 agents resumed from break ${breakId} (${Math.round(durationMs / 60000)}m excluded from active work time).`
  });
  return {
    workdayId,
    breakId,
    status: completed?.break?.status || "completed",
    resumed: Boolean(resuming?.already_resuming),
    agentsChanged,
    durationMs
  };
}
