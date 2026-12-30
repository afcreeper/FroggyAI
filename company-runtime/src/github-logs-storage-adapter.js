const LOGS_BRANCH = "logs";
const LOG_PATH = /^logs\/\d{4}-\d{2}-\d{2}\.jsonl$/;

function isNotFound(error) {
  return error?.status === 404 || error?.statusCode === 404;
}

function isConflict(error) {
  return [409, 422].includes(error?.status) || [409, 422].includes(error?.statusCode);
}

/**
 * Adapts a narrowly permissioned GitHub client to the logs writer contract.
 * The injected client must be backed by a GitHub App installation/token whose
 * repository permission and branch rules restrict writes to the logs archive.
 */
export function createGitHubLogsStorageAdapter({ client }) {
  if (!client || typeof client.getFile !== "function" ||
      typeof client.createFile !== "function" || typeof client.updateFile !== "function") {
    throw new TypeError("GitHub client must implement getFile, createFile, and updateFile.");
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
      if (typeof content !== "string" || typeof message !== "string") {
        throw new TypeError("Archive content and commit message are required.");
      }
      try {
        if (expectedSha === null) {
          const created = await client.createFile({
            path,
            content,
            message,
            branch: LOGS_BRANCH
          });
          return { status: "success", ...(created?.content_sha || created?.sha ? { sha: created.content_sha || created.sha } : {}) };
        }
        if (typeof expectedSha !== "string" || !expectedSha) {
          throw new TypeError("A valid expected archive SHA is required.");
        }
        const result = await client.updateFile({
          path,
          content,
          sha: expectedSha,
          message,
          branch: LOGS_BRANCH
        });
        return { status: "success", sha: result?.content_sha || result?.sha };
      } catch (error) {
        if (isConflict(error) || isNotFound(error)) return { status: "conflict" };
        throw new Error("Protected audit archive write failed.");
      }
    }
  });
}
