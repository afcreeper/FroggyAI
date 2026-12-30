const LOG_PATH_RE = /^logs\/(\d{4}-\d{2}-\d{2})\.jsonl$/;

function extractDate(path) {
  if (typeof path !== "string") throw new TypeError("A valid daily log path is required.");
  const match = LOG_PATH_RE.exec(path);
  if (!match) throw new TypeError("Only daily JSONL files under logs/YYYY-MM-DD.jsonl are allowed.");
  return match[1];
}

/**
 * Provides a genuinely atomic cross-process compare-and-swap archive client
 * backed by Cloudflare D1 (`company_log_archives`, migration 0011).
 *
 * Compatible with `createGitHubLogsStorageAdapter` and `createLogsArchiveExporter`.
 * Unlike the ordinary GitHub Contents API, conditional SQL INSERT/UPDATE on
 * `version_sha` serializes concurrent writers across independent processes.
 */
export function createStateApiLogsArchiveClient({ state } = {}) {
  if (!state || typeof state.getLogsArchive !== "function" ||
      typeof state.compareAndSwapLogsArchive !== "function") {
    throw new TypeError("A Company state client with durable logs archive CAS methods is required.");
  }

  return Object.freeze({
    async getFile({ path, ref }) {
      if (ref !== "logs") throw new TypeError("Only the dedicated 'logs' branch archive is permitted.");
      const date = extractDate(path);
      return state.getLogsArchive(date);
    },

    async compareAndSwapFile({ path, branch, expectedSha, content, message }) {
      if (branch !== "logs") throw new TypeError("Only the dedicated 'logs' branch archive is permitted.");
      const date = extractDate(path);
      try {
        const result = await state.compareAndSwapLogsArchive(date, { expectedSha, content, message });
        if (result?.status === "conflict") return { status: "conflict" };
        if (result?.status !== "success" || typeof result.sha !== "string" || !result.sha) {
          throw new Error("Durable logs archive CAS returned an invalid response.");
        }
        return { status: "success", sha: result.sha };
      } catch (error) {
        if (error?.status === 409) return { status: "conflict" };
        throw error;
      }
    }
  });
}
