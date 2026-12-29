import { COMPANY_AGENTS, evaluateShutdownRequest } from "./workday-policy.js";

function statusOf(workday, agentId) {
  return workday?.agents?.find((agent) => agent.agent_id === agentId)?.status;
}

/**
 * Shutdown intent is persisted before the first agent transition. A restarted
 * worker sees shutdown_started_at and resumes the remaining reverse-order
 * transitions without asking Tod to reconsider an already-approved shutdown.
 */
export async function runShutdownSequence({
  state,
  workdayId,
  decide,
  now = new Date(),
  reviewRequested = false,
  assertLease = async () => {}
}) {
  if (!state || typeof state.getWorkday !== "function") {
    throw new TypeError("A durable state client is required.");
  }
  if (typeof decide !== "function") {
    throw new TypeError("Tod's shutdown decision function is required.");
  }

  await assertLease();
  let workday = await state.getWorkday(workdayId);
  if (workday.status === "shutdown") {
    return { workdayId, status: "shutdown", agentsChanged: false, resumed: true };
  }
  if (workday.status !== "active" || workday.decision !== "approved") {
    return { workdayId, status: "not_active", agentsChanged: false };
  }
  if (!workday.started_at) {
    throw new Error("Active workday is missing its durable start time.");
  }

  let timing;
  let reason = "";
  const resuming = Boolean(workday.shutdown_started_at);
  if (!resuming) {
    timing = evaluateShutdownRequest({
      startedAt: workday.started_at,
      now,
      geminiDecision: "continue"
    }).timing;

    if (!timing.minimumReached) {
      return { workdayId, status: "minimum_not_reached", agentsChanged: false, timing };
    }
    if (!timing.targetReached && !reviewRequested) {
      return { workdayId, status: "review_not_due", agentsChanged: false, timing };
    }

    await assertLease();
    const decision = await decide({ workday, workdayId, now, timing });
    await assertLease();
    const evaluation = evaluateShutdownRequest({
      startedAt: workday.started_at,
      now,
      geminiDecision: decision?.decision
    });
    if (!evaluation.allowed) {
      return {
        workdayId,
        status: evaluation.status,
        agentsChanged: false,
        timing: evaluation.timing,
        reason: String(decision?.reason || "")
      };
    }
    reason = String(decision?.reason || "");

    // This CAS marker is the durable point of no return. After it succeeds,
    // every retry resumes shutdown and never asks Tod for a conflicting answer.
    await assertLease();
    const marked = await state.updateWorkday(workdayId, {
      shutdown_started: true,
      operation_id: `shutdown-started:${workdayId}`
    }, workday.version);
    workday = marked.workday || await state.getWorkday(workdayId);
  } else {
    timing = evaluateShutdownRequest({
      startedAt: workday.started_at,
      now,
      geminiDecision: "end"
    }).timing;
  }

  await assertLease();
  await state.appendEvent(workdayId, {
    event_id: `shutdown-announced:${workdayId}`,
    type: "tod_shutdown_announcement",
    speaker: "Tod",
    message: "Tod has approved the end of today's work session. The Pond is beginning its sequential shutdown."
  });

  const shutdownOrder = [...COMPANY_AGENTS].reverse();
  for (let index = 0; index < shutdownOrder.length; index += 1) {
    const agent = shutdownOrder[index];
    if (statusOf(workday, agent.id) === "idle") continue;
    await assertLease();
    await state.transitionAgent(workdayId, agent.id, "idle", index + 1);
  }

  await assertLease();
  const latest = await state.getWorkday(workdayId);
  if (latest.status === "shutdown") {
    return { workdayId, status: "shutdown", agentsChanged: false, resumed: true };
  }
  await state.updateWorkday(workdayId, {
    status: "shutdown",
    operation_id: `shutdown-complete:${workdayId}`
  }, latest.version);

  await assertLease();
  await state.appendEvent(workdayId, {
    event_id: `shutdown-complete:${workdayId}`,
    type: "shutdown_sequence_completed",
    speaker: "Tod",
    message: "All 15 agents are idle. Today's work session is closed."
  });

  return {
    workdayId,
    status: "shutdown",
    agentsChanged: true,
    timing,
    reason,
    resumed: resuming
  };
}
