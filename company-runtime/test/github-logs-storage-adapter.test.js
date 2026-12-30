import test from "node:test";
import assert from "node:assert/strict";
import { createGitHubLogsStorageAdapter } from "../src/github-logs-storage-adapter.js";

test("reads only from the fixed logs branch", async () => {
  const calls = [];
  const adapter = createGitHubLogsStorageAdapter({
    client: {
      async getFile(args) { calls.push(args); return { content: "{}", sha: "abc123" }; },
      async createFile() {},
      async updateFile() {}
    }
  });
  assert.deepEqual(await adapter.readLog("logs/2026-12-30.jsonl"), { content: "{}", sha: "abc123" });
  assert.deepEqual(calls, [{ path: "logs/2026-12-30.jsonl", ref: "logs" }]);
});

test("creates a new daily archive only on the logs branch", async () => {
  let captured;
  const adapter = createGitHubLogsStorageAdapter({
    client: {
      async getFile() { const error = new Error("not found"); error.status = 404; throw error; },
      async createFile(args) { captured = args; },
      async updateFile() {}
    }
  });
  assert.equal(await adapter.readLog("logs/2026-12-30.jsonl"), null);
  assert.deepEqual(await adapter.compareAndSwapLog({
    path: "logs/2026-12-30.jsonl",
    expectedSha: null,
    content: '{"eventId":"e1"}\n',
    message: "archive event"
  }), { status: "success" });
  assert.equal(captured.branch, "logs");
  assert.equal(captured.path, "logs/2026-12-30.jsonl");
});

test("updates an existing archive using its expected SHA", async () => {
  let captured;
  const adapter = createGitHubLogsStorageAdapter({
    client: {
      async getFile() { return { content: "", sha: "old-sha" }; },
      async createFile() {},
      async updateFile(args) { captured = args; return { content_sha: "new-sha" }; }
    }
  });
  const result = await adapter.compareAndSwapLog({
    path: "logs/2026-12-30.jsonl",
    expectedSha: "old-sha",
    content: '{"eventId":"e2"}\n',
    message: "archive event"
  });
  assert.deepEqual(result, { status: "success", sha: "new-sha" });
  assert.equal(captured.sha, "old-sha");
  assert.equal(captured.branch, "logs");
});

test("turns GitHub SHA conflicts into retryable compare-and-swap conflicts", async () => {
  const adapter = createGitHubLogsStorageAdapter({
    client: {
      async getFile() { return { content: "", sha: "old-sha" }; },
      async createFile() {},
      async updateFile() { const error = new Error("conflict"); error.status = 409; throw error; }
    }
  });
  assert.deepEqual(await adapter.compareAndSwapLog({
    path: "logs/2026-12-30.jsonl",
    expectedSha: "old-sha",
    content: "new",
    message: "archive event"
  }), { status: "conflict" });
});

test("rejects non-logs paths and traversal attempts before GitHub access", async () => {
  let called = false;
  const adapter = createGitHubLogsStorageAdapter({
    client: {
      async getFile() { called = true; },
      async createFile() { called = true; },
      async updateFile() { called = true; }
    }
  });
  await assert.rejects(adapter.readLog("src/secrets.txt"), /Only daily JSONL files/);
  await assert.rejects(adapter.readLog("logs/../main.jsonl"), /Only daily JSONL files/);
  assert.equal(called, false);
});

test("requires a complete GitHub client contract", () => {
  assert.throws(() => createGitHubLogsStorageAdapter({ client: {} }), /getFile.*createFile.*updateFile/);
});
