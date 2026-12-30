import { lstat, realpath } from "node:fs/promises";
import path from "node:path";
import { createAgentExecutionService } from "./agent-execution-service.js";
import { createPatchReviewStore } from "./patch-review.js";
import { createIsolatedWorkspaceProvider } from "./isolated-workspace-provider.js";
import { COMPANY_AGENTS } from "./workday-policy.js";
import { createStateApiAuditWriter } from "./state-api-audit-writer.js";

/**
 * Builds one workday-scoped agent execution service from trusted host adapters.
 *
 * This factory deliberately requires externally provisioned workspace roots,
 * a sandbox runner, and a fail-closed audit writer. It does not pretend that
 * application-level path checks are an OS/container security boundary.
 */
export async function createCompanyExecutionService({
  env = process.env,
  state,
  workdayId,
  workspaceRootForAgent,
  workspaceProvisioner,
  expectedSourceCommitSha,
  sandboxRunner,
  audit,
  fetchImpl = fetch,
  maxToolRounds,
  testTimeoutMs = 120_000
} = {}) {
  if (!env.GEMINI_API_KEY?.trim()) throw new TypeError("GEMINI_API_KEY is required for agent execution.");
  if (!state || typeof state.createPatchProposal !== "function") {
    throw new TypeError("A durable Company state client is required.");
  }
  if (typeof workdayId !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(workdayId)) {
    throw new TypeError("A valid workdayId (YYYY-MM-DD) is required.");
  }
  if (expectedSourceCommitSha !== undefined &&
      (typeof expectedSourceCommitSha !== "string" || !/^[0-9a-f]{40}$/i.test(expectedSourceCommitSha))) {
    throw new TypeError("expectedSourceCommitSha must be a full 40-character commit SHA.");
  }
  if (workspaceProvisioner && workspaceRootForAgent) {
    throw new TypeError("Provide workspaceProvisioner or workspaceRootForAgent, not both.");
  }
  if (workspaceProvisioner) {
    if (typeof workspaceProvisioner.forAgent !== "function" || typeof workspaceProvisioner.provisionAll !== "function") {
      throw new TypeError("A trusted agent workspace provisioner is required.");
    }
    await workspaceProvisioner.provisionAll();
    workspaceRootForAgent = (agentId) => workspaceProvisioner.forAgent(agentId);
  }
  if (typeof workspaceRootForAgent !== "function") {
    throw new TypeError("A trusted per-agent workspace provisioner is required.");
  }
  if (!sandboxRunner || typeof sandboxRunner.runTests !== "function" ||
      sandboxRunner.isolationVerified !== true) {
    throw new TypeError("A sandbox runner with verified isolation is required; agent execution remains disabled.");
  }
  const auditWriter = audit || createStateApiAuditWriter({ state });
  if (typeof auditWriter !== "function" || auditWriter.failClosed !== true) {
    throw new TypeError("A fail-closed backend audit writer is required; agent execution remains disabled.");
  }

  // Resolve all 15 roots up front and reject shared/nested paths. This is a
  // configuration sanity check, not a substitute for OS/container isolation.
  const roots = new Map();
  let sourceCommitSha = expectedSourceCommitSha?.toLowerCase() || null;
  for (const agent of COMPANY_AGENTS) {
    const provisioned = await workspaceRootForAgent(agent.id);
    if (!provisioned || typeof provisioned !== "object" ||
        provisioned.sourceBranch !== "company-runtime-integration" ||
        typeof provisioned.commitSha !== "string" || !/^[0-9a-f]{40}$/i.test(provisioned.commitSha) ||
        typeof provisioned.root !== "string" || !path.isAbsolute(provisioned.root)) {
      throw new Error(`Workspace for ${agent.id} must be a snapshot of company-runtime-integration; main and other branches are forbidden.`);
    }
    const reportedCommit = provisioned.commitSha.toLowerCase();
    if (sourceCommitSha && reportedCommit !== sourceCommitSha) {
      throw new Error(`Workspace for ${agent.id} does not match the approved source commit.`);
    }
    sourceCommitSha ||= reportedCommit;
    const configured = provisioned.root;
    const info = await lstat(configured);
    if (info.isSymbolicLink() || !info.isDirectory()) {
      throw new Error(`Workspace for ${agent.id} must be a real directory, not a symlink.`);
    }
    const gitMetadata = path.join(configured, ".git");
    try {
      await lstat(gitMetadata);
      throw new Error(`Workspace for ${agent.id} must not contain Git metadata or branch access.`);
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
    roots.set(agent.id, await realpath(configured));
  }
  const entries = [...roots.entries()];
  for (let i = 0; i < entries.length; i += 1) {
    for (let j = i + 1; j < entries.length; j += 1) {
      const a = entries[i][1];
      const b = entries[j][1];
      const aToB = path.relative(a, b);
      const bToA = path.relative(b, a);
      if (!aToB || (!aToB.startsWith("..") && !path.isAbsolute(aToB)) ||
          !bToA && a !== b || (!bToA.startsWith("..") && !path.isAbsolute(bToA))) {
        throw new Error(`Agent workspaces ${entries[i][0]} and ${entries[j][0]} overlap.`);
      }
    }
  }

  const proposalStore = createPatchReviewStore({ state, workdayId, audit: auditWriter });
  const workspaceProvider = createIsolatedWorkspaceProvider({
    workspaceRootForAgent: async (agentId) => {
      const root = roots.get(agentId);
      if (!root) throw new Error("Unknown agent workspace.");
      return root;
    },
    proposalStore,
    sandboxRunner,
    testTimeoutMs
  });

  const service = createAgentExecutionService({
    apiKey: env.GEMINI_API_KEY,
    model: env.GEMINI_MODEL,
    workspaceProvider,
    audit: auditWriter,
    fetchImpl,
    maxToolRounds
  });
  return Object.freeze({
    ...service,
    ...(workspaceProvisioner ? { dispose: () => workspaceProvisioner.dispose() } : {})
  });
}
