const LOGS_BRANCH = "logs";
const LOG_PATH = /^logs\/\d{4}-\d{2}-\d{2}\.jsonl$/;

function isNotFound(error) {
  return error?.status === 404 || error?.statusCode === 404;
}

function isConflict(error) {
  return [409, 412, 422].includes(error?.status) ||
    [409, 412, 422].includes(error?.statusCode);
}

/**
 * Adapts a trusted backend client to the logs writer contract.
 *
 * IMPORTANT: compareAndSwapFile must be implemented by a backend that
 * atomically checks the current branch/file version and commits the new
 * content as one serialized operation across independent processes. A
 * read-then-Contents-API-write sequence is not an acceptable implementation.
 * The capability is an injected infrastructure contract, not something this
 * adapter can prove. Keep the client and credentials out of agent contexts.
 */
export function createGitHubLogsStorageAdapter({ client }) {
  if (!client || typeof client.getFile !== "function" ||
      typeof client.compareAndSwapFile !== "function") {
    throw new TypeError("GitHub client must implement getFile and atomic compareAndSwapFile.");
  }

  function validatePath(path) {
    if (typeof path !== "string" || !LOG_PATH.test(path) || path.includes("..")) {
      throw new TypeError("Only daily JSONL files under logs/ may be accessed.");
    }
  }

  return Object.freeze({
    async readLog(path) {
      validatePath(path);
      try {
        const file = await client.getFile({ path, ref: LOGS_BRANCH });
        if (!file || typeof file.content !== "string" || typeof file.sha !== "string") {
          throw new Error("GitHub returned an invalid archive file.");
        }
        return { content: file.content, sha: file.sha };
      } catch (error) {
        if (isNotFound(error)) return null;
        throw new Error("Unable to read the protected audit archive.");
      }
    },

    async compareAndSwapLog({ path, expectedSha, content, message }) {
      validatePath(path);
      if (expectedSha !== null && (typeof expectedSha !== "string" || !expectedSha)) {
        throw new TypeError("A valid expected archive SHA or null is required.");
      }
      if (typeof content !== "string" || typeof message !== "string" || !message) {
        throw new TypeError("Archive content and commit message are required.");
      }
      try {
        const result = await client.compareAndSwapFile({
          path,
          branch: LOGS_BRANCH,
          expectedSha,
          content,
          message
        });
        if (result?.status === "conflict") return { status: "conflict" };
        if (result?.status !== "success" || typeof result.sha !== "string" || !result.sha) {
          throw new Error("Atomic archive writer returned an invalid result.");
        }
        return { status: "success", sha: result.sha };
      } catch (error) {
        if (isConflict(error) || isNotFound(error)) return { status: "conflict" };
        throw new Error("Atomic protected audit archive write failed.");
      }
    }
  });
}
