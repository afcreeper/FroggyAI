import { requestTodTaskPlan } from "./gemini-boss.js";
import { listAgentProfiles } from "./agent-profiles.js";

function normalizeTitle(value) {
  return String(value || "").trim().toLowerCase().replace(/\s+/g, " ");
}

/**
 * Ask Tod for a structured plan, validate it, then persist tasks in dependency
 * order. This creates queue records only; it does not execute or wake agents.
 */
export async function createTodTaskPlan({
  state,
  apiKey,
  model,
  fetchImpl = fetch,
  workdayId,
  objective,
  repositoryContext = "",
  audit = null
}) {
  if (!state || typeof state.listTasks !== "function" || typeof state.createTask !== "function") {
    throw new TypeError("A Company state client with listTasks and createTask is required.");
  }
  const listed = await state.listTasks(workdayId);
  const existingTasks = Array.isArray(listed) ? listed : listed?.tasks;
  if (!Array.isArray(existingTasks)) throw new Error("Company task list response was malformed.");

  const plan = await requestTodTaskPlan({
    apiKey,
    model,
    fetchImpl,
    workdayId,
    objective,
    repositoryContext,
    existingTasks,
    agents: listAgentProfiles()
  });

  const existingByTitle = new Map();
  for (const existing of existingTasks) {
    if (["queued", "running", "completed"].includes(existing.status) && existing.title && existing.task_id) {
      existingByTitle.set(normalizeTitle(existing.title), existing);
    }
  }

  const byId = new Map(plan.tasks.map((task) => [task.local_id, task]));
  const ordered = [];
  const visited = new Set();
  function visit(id) {
    if (visited.has(id)) return;
    const task = byId.get(id);
    for (const dependency of task.depends_on) visit(dependency);
    visited.add(id);
    ordered.push(task);
  }
  for (const task of plan.tasks) visit(task.local_id);

  const persistedByLocalId = new Map();
  const persisted = [];
  const skippedDuplicates = [];
  for (const task of ordered) {
    const existingMatch = existingByTitle.get(normalizeTitle(task.title));
    if (existingMatch) {
      persistedByLocalId.set(task.local_id, existingMatch);
      skippedDuplicates.push({
        task_id: existingMatch.task_id,
        title: existingMatch.title,
        status: existingMatch.status
      });
      continue;
    }

    const dependencies = task.depends_on.map((id) => {
      const dependency = persistedByLocalId.get(id);
      if (!dependency) throw new Error("Task dependency was not persisted before its dependent task.");
      return dependency.task_id;
    });
    const response = await state.createTask(workdayId, {
      title: task.title,
      description: task.description,
      assigned_agent_id: task.assigned_agent_id,
      priority: task.priority,
      max_attempts: task.max_attempts,
      idempotency_key: `tod:${workdayId}:${task.local_id}`,
      depends_on: dependencies
    });
    if (!response?.task?.task_id) {
      throw new Error("Company state API did not confirm a planned task.");
    }
    persistedByLocalId.set(task.local_id, response.task);
    existingByTitle.set(normalizeTitle(response.task.title), response.task);
    persisted.push({
      task_id: response.task.task_id,
      title: response.task.title,
      assigned_agent_id: response.task.assigned_agent_id,
      status: response.task.status
    });
  }

  const eventId = `plan:${workdayId}:${existingTasks.length}:${persisted.length}`;
  if (typeof state.appendEvent === "function") {
    await state.appendEvent(workdayId, {
      event_id: eventId,
      type: "workday_plan_created",
      speaker: "Tod",
      message: plan.summary.slice(0, 4000),
      payload: {
        planned_count: plan.tasks.length,
        persisted_count: persisted.length,
        skipped_duplicates: skippedDuplicates.length
      }
    });
  }
  if (typeof audit === "function") {
    await audit({
      event: "workday_plan_created",
      eventId,
      agentId: "Tod",
      workdayId,
      summary: plan.summary,
      persistedCount: persisted.length,
      skippedDuplicates: skippedDuplicates.length
    });
  }

  return Object.freeze({
    summary: plan.summary,
    plannedCount: plan.tasks.length,
    persistedTasks: persisted,
    skippedDuplicates
  });
}
