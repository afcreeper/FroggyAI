import test from "node:test";
import assert from "node:assert/strict";
import { createGitHubLogsStorageAdapter } from "../src/github-logs-storage-adapter.js";

function makeClient(overrides = {}) {
  return {
    async getFile() { return { content: "{}", sha: "abc123" }; },
    async compareAndSwapFile() { return { status: "success", sha: "new-sha" }; },
    ...overrides
  };
}

test("reads only from the fixed logs branch", async () => {
  const calls = [];
  const adapter = createGitHubLogsStorageAdapter({
    client: makeClient({ async getFile(args) { calls.push(args); return { content: "{}", sha: "abc123" }; } })
  });
  assert.deepEqual(await adapter.readLog("logs/2026-12-30.jsonl"), { content: "{}", sha: "abc123" });
  assert.deepEqual(calls, [{ path: "logs/2026-12-30.jsonl", ref: "logs" }]);
});

test("uses one atomic operation to create a new daily archive on the logs branch", async () => {
  let captured;
  const adapter = createGitHubLogsStorageAdapter({
    client: makeClient({ async compareAndSwapFile(args) { captured = args; return { status: "success", sha: "created-sha" }; } })
  });
  assert.deepEqual(await adapter.compareAndSwapLog({
    path: "logs/2026-12-30.jsonl", expectedSha: null,
    content: '{"eventId":"e1"}\n', message: "archive event"
  }), { status: "success", sha: "created-sha" });
  assert.deepEqual(captured, {
    path: "logs/2026-12-30.jsonl", branch: "logs", expectedSha: null,
    content: '{"eventId":"e1"}\n', message: "archive event"
  });
});

test("updates an existing archive through atomic compare-and-swap with the expected SHA", async () => {
  let captured;
  const adapter = createGitHubLogsStorageAdapter({
    client: makeClient({ async compareAndSwapFile(args) { captured = args; return { status: "success", sha: "new-sha" }; } })
  });
  const result = await adapter.compareAndSwapLog({
    path: "logs/2026-12-30.jsonl", expectedSha: "old-sha",
    content: '{"eventId":"e2"}\n', message: "archive event"
  });
  assert.deepEqual(result, { status: "success", sha: "new-sha" });
  assert.equal(captured.expectedSha, "old-sha");
  assert.equal(captured.branch, "logs");
});

test("returns retryable conflicts from the atomic backend", async () => {
  const adapter = createGitHubLogsStorageAdapter({
    client: makeClient({ async compareAndSwapFile() { return { status: "conflict" }; } })
  });
  assert.deepEqual(await adapter.compareAndSwapLog({
    path: "logs/2026-12-30.jsonl", expectedSha: "old-sha",
    content: "new", message: "archive event"
  }), { status: "conflict" });
});

test("maps backend conflict and missing-file errors to retryable conflicts", async () => {
  for (const status of [404, 409, 412, 422]) {
    const adapter = createGitHubLogsStorageAdapter({
      client: makeClient({ async compareAndSwapFile() { const error = new Error("conflict"); error.status = status; throw error; } })
    });
    assert.deepEqual(await adapter.compareAndSwapLog({
      path: "logs/2026-12-30.jsonl", expectedSha: "old-sha",
      content: "new", message: "archive event"
    }), { status: "conflict" });
  }
});

test("rejects non-logs paths and traversal attempts before GitHub access", async () => {
  let called = false;
  const adapter = createGitHubLogsStorageAdapter({
    client: makeClient({
      async getFile() { called = true; },
      async compareAndSwapFile() { called = true; }
    })
  });
  await assert.rejects(adapter.readLog("src/secrets.txt"), /Only daily JSONL files/);
  await assert.rejects(adapter.readLog("logs/../main.jsonl"), /Only daily JSONL files/);
  await assert.rejects(adapter.compareAndSwapLog({
    path: "logs/2026-12-30.jsonl", expectedSha: "bad",
    content: "x", message: "y"
  }), /A valid expected archive SHA/);
  assert.equal(called, false);
});

test("fails closed when the client has no atomic compare-and-swap capability", () => {
  assert.throws(() => createGitHubLogsStorageAdapter({
    client: { async getFile() {}, async createFile() {}, async updateFile() {} }
  }), /atomic compareAndSwapFile/);
});
