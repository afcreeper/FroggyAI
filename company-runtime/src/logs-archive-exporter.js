import { createLogsBranchWriter } from "./logs-branch-writer.js";
import { createGitHubLogsStorageAdapter } from "./github-logs-storage-adapter.js";

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Exports canonical D1 audit events (`company_audit_events`) for one date into
 * the dedicated `logs` branch archive (`logs/YYYY-MM-DD.jsonl`).
 *
 * Fail-closed contract:
 *   - Requires a trusted backend `client` implementing `getFile` and an atomic
 *     cross-process `compareAndSwapFile` (never falls back to Contents API).
 *   - Preserves stable `event_id` deduplication across retries.
 *   - Strips hidden private reasoning keys and redacts credentials via
 *     `createLogsBranchWriter`.
 *   - Note: `company-runtime` cannot prove that an injected `compareAndSwapFile`
 *     implementation is truly atomic across processes, nor enforce GitHub-side
 *     branch protection rules. Those remain infrastructure gates.
 */
export function createLogsArchiveExporter({ state, githubClient, maxRetries = 8 } = {}) {
  if (!state || typeof state.listAuditEvents !== "function") {
    throw new TypeError("A Company state client with listAuditEvents is required.");
  }
  const storage = createGitHubLogsStorageAdapter({ client: githubClient });

  return Object.freeze({
    async exportDate({ date, workdayId } = {}) {
      if (typeof date !== "string" || !DATE_RE.test(date)) {
        throw new TypeError("A valid export date (YYYY-MM-DD) is required.");
      }
      if (workdayId !== undefined && (typeof workdayId !== "string" || !DATE_RE.test(workdayId))) {
        throw new TypeError("workdayId must use YYYY-MM-DD when provided.");
      }
      const writer = createLogsBranchWriter({
        readLog: storage.readLog,
        compareAndSwapLog: storage.compareAndSwapLog,
        maxRetries,
        now: () => new Date(`${date}T00:00:00.000Z`)
      });
      const response = await state.listAuditEvents({ date, workdayId, limit: 500 });
      const events = Array.isArray(response?.events) ? response.events : [];
      const summary = {
        date,
        branch: "logs",
        path: `logs/${date}.jsonl`,
        total: events.length,
        appended: 0,
        duplicates: 0
      };
      for (const row of events) {
        const result = await writer.append({
          event: row.event_type,
          eventId: row.event_id,
          agentId: row.agent_id,
          workdayId: row.workday_id ?? null,
          eventDate: row.event_date ?? date,
          createdAt: row.created_at ?? null,
          payload: row.payload && typeof row.payload === "object" ? row.payload : {}
        });
        if (result.status === "appended") summary.appended += 1;
        else if (result.status === "duplicate") summary.duplicates += 1;
      }
      return Object.freeze(summary);
    }
  });
}
