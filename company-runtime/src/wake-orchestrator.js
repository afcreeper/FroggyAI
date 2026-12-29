import { COMPANY_AGENTS } from "./workday-policy.js";

export function getWorkdayId(date = new Date(), timeZone = "Asia/Kolkata") {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).formatToParts(date);
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return `${values.year}-${values.month}-${values.day}`;
}

function isNotFound(error) {
  return error?.status === 404;
}

function validateDecision(result) {
  if (!result || !["approved", "denied"].includes(result.decision)) {
    throw new TypeError("Tod must return an approved or denied workday decision.");
  }
  return {
    decision: result.decision,
    reason: String(result.reason || "").slice(0, 1000)
  };
}

function agentStatus(workday, agentId) {
  const agents = Array.isArray(workday?.agents) ? workday.agents : [];
  return agents.find((agent) => agent.agent_id === agentId)?.status;
}

/**
 * Persist Tod's daily decision and complete the ordered wake sequence.
 * The state API owns idempotency and concurrency control; this function
 * deliberately awaits each transition before moving to the next agent.
 */
export async function runWakeSequence({ state, decide, date = new Date(), timeZone = "Asia/Kolkata" }) {
  if (!state || typeof state.getWorkday !== "function") throw new TypeError("A durable state client is required.");
  if (typeof decide !== "function") throw new TypeError("Tod's decision function is required.");

  const workdayId = getWorkdayId(date, timeZone);
  let workday;
  try {
    workday = await state.getWorkday(workdayId);
  } catch (error) {
    if (!isNotFound(error)) throw error;
  }

  if (!workday) {
    const decision = validateDecision(await decide({ date, timeZone, workdayId }));
    const created = await state.createWorkday(workdayId, {
      decision: decision.decision,
      reason: decision.reason,
      status: decision.decision === "approved" ? "waking" : "denied",
      agents: COMPANY_AGENTS.map((agent, index) => ({
        agent_id: agent.id,
        name: agent.name,
        role: agent.role,
        status: "idle",
        sequence: index + 1
      }))
    });
    workday = created.workday || created;
  }

  if (workday.status === "denied") {
    return { workdayId, status: "denied", reason: workday.reason || "", agentsChanged: false };
  }
  if (workday.status === "active" || workday.status === "shutdown") {
    return { workdayId, status: workday.status, agentsChanged: false, resumed: true };
  }
  if (workday.decision !== "approved") {
    throw new Error("Durable workday record is not approved; refusing to activate agents.");
  }

  await state.appendEvent(workdayId, {
    event_id: `wake-announced:${workdayId}`,
    type: "tod_wake_announcement",
    speaker: "Tod",
    message: "The Pond is approved for today's work. Beginning the sequential wake-up."
  });

  for (let index = 0; index < COMPANY_AGENTS.length; index += 1) {
    const agent = COMPANY_AGENTS[index];
    const current = agentStatus(workday, agent.id);
    if (current === "active") continue;
    await state.transitionAgent(workdayId, agent.id, "active", index + 1);
  }

  await state.updateWorkday(workdayId, {
    status: "active",
    started_at: new Date().toISOString(),
    operation_id: `wake-complete:${workdayId}`
  }, workday.version);

  await state.appendEvent(workdayId, {
    event_id: `wake-complete:${workdayId}`,
    type: "wake_sequence_completed",
    speaker: "Tod",
    message: "All 15 agents are active. The work session is authorized to begin."
  });

  return { workdayId, status: "active", agentsChanged: true };
}
