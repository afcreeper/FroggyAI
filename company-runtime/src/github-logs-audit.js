import { createLogsBranchWriter } from "./logs-branch-writer.js";
import { createGitHubLogsStorageAdapter } from "./github-logs-storage-adapter.js";

/**
 * Build the trusted audit callback from an injected backend GitHub client.
 * Do not pass this callback or client into model/tool contexts.
 */
export function createGitHubLogsAuditWriter({ githubClient, now, maxRetries }) {
  const storage = createGitHubLogsStorageAdapter({ client: githubClient });
  const writer = createLogsBranchWriter({
    readLog: storage.readLog,
    compareAndSwapLog: storage.compareAndSwapLog,
    ...(now ? { now } : {}),
    ...(maxRetries ? { maxRetries } : {})
  });
  return Object.freeze({
    audit(event) {
      return writer.audit(event);
    },
    append(event) {
      return writer.append(event);
    }
  });
}
