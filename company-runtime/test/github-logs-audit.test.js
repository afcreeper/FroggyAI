import test from "node:test";
import assert from "node:assert/strict";
import { createGitHubLogsAuditWriter } from "../src/github-logs-audit.js";

test("routes backend audit events through the logs-only atomic GitHub adapter", async () => {
  let stored = null;
  let sha = null;
  const calls = [];
  const githubClient = {
    async getFile({ path, ref }) {
      calls.push(["read", path, ref]);
      if (stored === null) {
        const error = new Error("missing");
        error.status = 404;
        throw error;
      }
      return { content: stored, sha };
    },
    async compareAndSwapFile(args) {
      calls.push(["atomic-cas", args.path, args.branch, args.expectedSha]);
      if (args.expectedSha !== sha) return { status: "conflict" };
      stored = args.content;
      sha = sha === null ? "sha-1" : "sha-2";
      return { status: "success", sha };
    }
  };
  const audit = createGitHubLogsAuditWriter({
    githubClient,
    now: () => new Date("2026-12-30T12:00:00.000Z")
  });
  const result = await audit.audit({
    event: "agent_message",
    eventId: "workday-1:J1:1",
    agentId: "J1",
    taskId: "task-1",
    message: "Visible report"
  });
  assert.equal(result.status, "appended");
  assert.match(stored, /Visible report/);
  assert.ok(calls.every((call) => call[2] === "logs"));
  assert.equal(calls[1][0], "atomic-cas");
  assert.equal(calls[1][3], null);
});
