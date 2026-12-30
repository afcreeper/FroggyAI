import { processAgentTask } from "./agent-task-runner.js";
import { executeGeminiAgentTask } from "./gemini-agent-executor.js";
import { createRepositoryWorkspaceAdapter } from "./repository-workspace-adapter.js";

/**
 * Compose the trusted host-side pieces for one task attempt.
 *
 * Workspace provisioning, proposal persistence, sandboxing, and durable audit
 * storage remain injected infrastructure. No credentials are passed to Gemini.
 */
export function createAgentExecutionService({
  apiKey,
  model,
  workspaceProvider,
  audit,
  fetchImpl = fetch,
  maxToolRounds
}) {
  if (!workspaceProvider || typeof workspaceProvider.forAgent !== "function") {
    throw new TypeError("A trusted isolated workspace provider is required.");
  }
  if (typeof audit !== "function") {
    throw new TypeError("A backend audit writer is required.");
  }

  const repositoryAdapter = createRepositoryWorkspaceAdapter({
    workspaceForAgent: (agentId) => workspaceProvider.forAgent(agentId),
    audit
  });

  async function executeTask({ agentId, task, signal }) {
    return executeGeminiAgentTask({
      apiKey,
      model,
      agentId,
      task: {
        ...task,
        id: task.id ?? task.task_id
      },
      repositoryAdapter,
      fetchImpl,
      signal,
      audit,
      maxToolRounds
    });
  }

  return Object.freeze({
    processTask(options) {
      return processAgentTask({
        ...options,
        executeTask
      });
    }
  });
}
