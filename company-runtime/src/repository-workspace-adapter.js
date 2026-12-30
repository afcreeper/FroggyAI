import { authorizeRepositoryToolCall } from "./repository-tool-policy.js";

const DEFAULT_MAX_OUTPUT_BYTES = 64 * 1024;

export class AuditWriteError extends Error {
  constructor() {
    super("Repository audit write failed.");
    this.name = "AuditWriteError";
  }
}

function boundedText(value, maxBytes) {
  const text = typeof value === "string" ? value : JSON.stringify(value ?? "");
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  const marker = "\n[output truncated]";
  const contentLimit = Math.max(0, maxBytes - Buffer.byteLength(marker, "utf8"));
  let output = "";
  for (const character of text) {
    if (Buffer.byteLength(output + character, "utf8") > contentLimit) break;
    output += character;
  }
  return output + marker;
}

/**
 * Builds a narrow agent-facing repository tool dispatcher.
 *
 * The injected workspace provider is trusted host code and must enforce
 * per-agent isolation. This adapter never invokes a shell or writes a commit.
 * proposePatch stores/returns a proposal for a separate review/approval path.
 */
export function createRepositoryWorkspaceAdapter({
  workspaceForAgent,
  audit = async () => {},
  maxOutputBytes = DEFAULT_MAX_OUTPUT_BYTES
}) {
  if (typeof workspaceForAgent !== "function") {
    throw new TypeError("A trusted per-agent workspace provider is required.");
  }
  if (!Number.isInteger(maxOutputBytes) || maxOutputBytes < 256) {
    throw new TypeError("maxOutputBytes must be an integer of at least 256.");
  }

  return Object.freeze({
    async execute({ agentId, taskId, signal, ...request }) {
      if (typeof agentId !== "string" || !agentId.trim()) {
        throw new TypeError("A valid agent ID is required.");
      }

      const authorized = authorizeRepositoryToolCall(request);
      const workspace = await workspaceForAgent(agentId);
      if (!workspace || typeof workspace !== "object") {
        throw new Error("Agent workspace is unavailable.");
      }

      const methodByTool = {
        "repository.list": "list",
        "repository.read": "read",
        "repository.propose_patch": "proposePatch",
        "repository.diff": "diff",
        "repository.run_tests": "runTests"
      };
      const method = methodByTool[authorized.tool];
      if (typeof workspace[method] !== "function") {
        throw new Error("Repository operation is not implemented by this workspace.");
      }

      const args = authorized.tool === "repository.run_tests"
        ? { workspace: authorized.workspace, command: authorized.command, signal }
        : authorized.tool === "repository.propose_patch"
          ? { path: authorized.path, content: authorized.content, ...(taskId ? { taskId } : {}) }
          : { path: authorized.path };

      const auditBase = {
        agentId,
        ...(taskId ? { taskId } : {}),
        tool: authorized.tool,
        path: authorized.path ?? null,
        workspace: authorized.workspace ?? null
      };

      let rawResult;
      try {
        rawResult = await workspace[method](args);
      } catch (error) {
        await audit({
          ...auditBase,
          outcome: "failed",
          errorType: error?.name === "AbortError" ? "AbortError" : "WorkspaceOperationError"
        });
        throw new Error("Repository operation failed.");
      }

      const result = boundedText(rawResult, maxOutputBytes);
      try {
        await audit({ ...auditBase, outcome: "success", result });
      } catch {
        throw new AuditWriteError();
      }
      return Object.freeze({ ok: true, result });
    }
  });
}
