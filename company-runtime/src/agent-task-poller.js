/**
 * Process queued tasks for one active workday in priority order.
 * Tasks are claimed by their assigned agent; the state API remains the
 * authority for leases, dependencies, and current agent/workday status.
 */
export async function processPendingAgentTasks({
  state,
  executionService,
  workdayId,
  workerId,
  log = () => {}
}) {
  if (!state || typeof state.listTasks !== "function") {
    throw new TypeError("A Company state client with listTasks is required.");
  }
  if (!executionService || typeof executionService.processTask !== "function") {
    throw new TypeError("A trusted agent execution service is required.");
  }
  if (typeof workdayId !== "string" || !workdayId.trim() ||
      typeof workerId !== "string" || !workerId.trim()) {
    throw new TypeError("Workday and worker IDs are required.");
  }

  const listed = await state.listTasks(workdayId);
  const tasks = Array.isArray(listed) ? listed : listed?.tasks;
  if (!Array.isArray(tasks)) throw new Error("Company task list response was malformed.");

  const results = [];
  for (const task of tasks) {
    const status = task.status;
    if (status !== "queued" && status !== "running") continue;
    const taskId = task.task_id ?? task.id;
    const agentId = task.assigned_agent_id ?? task.assignedAgentId;
    if (typeof taskId !== "string" || typeof agentId !== "string") {
      log("Skipped a malformed Company task record.");
      continue;
    }
    try {
      const result = await executionService.processTask({
        taskId,
        agentId,
        workerId
      });
      results.push({ taskId, status: result.status });
    } catch (error) {
      // The task runner/state API owns task status recovery. Do not invent a
      // successful completion if execution or durable audit failed.
      log(`Company task ${taskId} stopped: ${error?.message || "unknown error"}`);
      results.push({ taskId, status: "error" });
    }
  }
  return results;
}
