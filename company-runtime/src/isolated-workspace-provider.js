import { lstat, readFile, readdir, realpath } from "node:fs/promises";
import path from "node:path";
import { validateRepositoryPath } from "./repository-tool-policy.js";

const DEFAULT_MAX_FILE_BYTES = 256 * 1024;

function isForbiddenEntry(name) {
  try {
    validateRepositoryPath(name);
    return false;
  } catch {
    return true;
  }
}

async function resolveInsideRoot(root, relativePath) {
  const safePath = validateRepositoryPath(relativePath);
  const segments = safePath.split("/");
  let cursor = root;

  for (const segment of segments) {
    cursor = path.join(cursor, segment);
    const info = await lstat(cursor);
    if (info.isSymbolicLink()) {
      throw new Error("Symbolic links are not accessible.");
    }
  }

  const resolved = await realpath(cursor);
  if (resolved !== root && !resolved.startsWith(root + path.sep)) {
    throw new Error("Resolved path escaped the workspace.");
  }
  return { resolved, safePath };
}

/**
 * Creates a filesystem-backed provider for pre-provisioned, per-agent workspaces.
 * Test execution is delegated to an injected sandbox runner; this module never
 * starts a process or inherits the Render service environment.
 */
export function createIsolatedWorkspaceProvider({
  workspaceRootForAgent,
  proposalStore,
  sandboxRunner,
  maxFileBytes = DEFAULT_MAX_FILE_BYTES,
  testTimeoutMs = 120_000
}) {
  if (typeof workspaceRootForAgent !== "function") {
    throw new TypeError("A trusted per-agent workspace resolver is required.");
  }
  if (!proposalStore || typeof proposalStore.create !== "function" ||
      typeof proposalStore.getLatest !== "function") {
    throw new TypeError("A trusted proposal store is required.");
  }
  if (!sandboxRunner || typeof sandboxRunner.runTests !== "function") {
    throw new TypeError("A sandboxed test runner is required.");
  }
  if (!Number.isInteger(maxFileBytes) || maxFileBytes < 1 ||
      !Number.isInteger(testTimeoutMs) || testTimeoutMs < 1) {
    throw new TypeError("Provider limits must be positive integers.");
  }

  async function rootFor(agentId) {
    const configuredRoot = await workspaceRootForAgent(agentId);
    if (typeof configuredRoot !== "string" || !path.isAbsolute(configuredRoot)) {
      throw new Error("Agent workspace root is unavailable.");
    }
    const configuredInfo = await lstat(configuredRoot);
    if (!configuredInfo.isDirectory() || configuredInfo.isSymbolicLink()) {
      throw new Error("Agent workspace root must be a real directory.");
    }
    const root = await realpath(configuredRoot);
    const info = await lstat(root);
    if (!info.isDirectory() || info.isSymbolicLink()) {
      throw new Error("Agent workspace root is not a real directory.");
    }
    return root;
  }

  return Object.freeze({
    async forAgent(agentId) {
      if (typeof agentId !== "string" || !agentId.trim()) {
        throw new TypeError("A valid agent ID is required.");
      }

      return Object.freeze({
        async list({ path: relativePath }) {
          const root = await rootFor(agentId);
          const { resolved } = await resolveInsideRoot(root, relativePath);
          const info = await lstat(resolved);
          if (!info.isDirectory()) throw new Error("Requested path is not a directory.");
          const entries = await readdir(resolved, { withFileTypes: true });
          return entries
            .filter((entry) => !entry.isSymbolicLink() && !isForbiddenEntry(entry.name))
            .map((entry) => ({
              name: entry.name,
              type: entry.isDirectory() ? "directory" : entry.isFile() ? "file" : "other"
            }))
            .sort((a, b) => a.name.localeCompare(b.name));
        },

        async read({ path: relativePath }) {
          const root = await rootFor(agentId);
          const { resolved } = await resolveInsideRoot(root, relativePath);
          const info = await lstat(resolved);
          if (!info.isFile() || info.size > maxFileBytes) {
            throw new Error("Requested file is unavailable or too large.");
          }
          return readFile(resolved, "utf8");
        },

        async proposePatch({ path: relativePath, content, taskId = null }) {
          validateRepositoryPath(relativePath);
          return proposalStore.create({
            agentId,
            path: relativePath,
            content,
            ...(taskId ? { taskId } : {})
          });
        },

        async diff({ path: relativePath }) {
          validateRepositoryPath(relativePath);
          const proposal = await proposalStore.getLatest({ agentId, path: relativePath });
          if (!proposal) return { path: relativePath, proposal: null };
          const root = await rootFor(agentId);
          let current = "";
          try {
            const { resolved } = await resolveInsideRoot(root, relativePath);
            const info = await lstat(resolved);
            if (!info.isFile() || info.size > maxFileBytes) {
              throw new Error("Current file is unavailable or too large.");
            }
            current = await readFile(resolved, "utf8");
          } catch (error) {
            if (error?.code !== "ENOENT") throw error;
          }
          return {
            path: relativePath,
            current,
            proposed: proposal.content,
            proposalId: proposal.id,
            status: proposal.status ?? "pending_review",
            securityReviewStatus: proposal.securityReviewStatus ?? null,
            qaReviewStatus: proposal.qaReviewStatus ?? null,
            reviews: Array.isArray(proposal.reviews) ? [...proposal.reviews] : [],
            promotionMissing: Array.isArray(proposal.promotionMissing) ? [...proposal.promotionMissing] : []
          };
        },

        async runTests({ workspace, command, signal }) {
          if (signal?.aborted) throw signal.reason || new Error("Sandbox execution cancelled.");
          const root = await rootFor(agentId);
          const result = await sandboxRunner.runTests({
            agentId,
            workspaceRoot: root,
            workspace,
            command,
            timeoutMs: testTimeoutMs,
            signal
          });
          return result;
        }
      });
    }
  });
}
