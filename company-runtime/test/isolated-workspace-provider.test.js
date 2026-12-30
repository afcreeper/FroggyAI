import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, symlink, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createIsolatedWorkspaceProvider } from "../src/isolated-workspace-provider.js";

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "pond-agent-"));
  await mkdir(path.join(root, "src"));
  await writeFile(path.join(root, "src", "index.js"), "export const value = 1;\n");
  await writeFile(path.join(root, ".env.local"), "secret");
  await writeFile(path.join(root, "src", ".env.local"), "nested secret");
  await mkdir(path.join(root, "src", "node_modules"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test("lists safe entries and hides secret/dependency entries", async (t) => {
  const root = await fixture(t);
  const provider = createIsolatedWorkspaceProvider({
    workspaceRootForAgent: async () => root,
    proposalStore: { create: async () => ({}), getLatest: async () => null },
    sandboxRunner: { runTests: async () => "ok" }
  });
  const workspace = await provider.forAgent("J1");
  const entries = await workspace.list({ path: "src" });
  assert.deepEqual(entries, [{ name: "index.js", type: "file" }]);
  const rootEntries = await workspace.list({ path: "src" });
  assert.equal(rootEntries.some((entry) => entry.name.startsWith(".env")), false);
});

test("reads a regular file within the assigned agent workspace", async (t) => {
  const root = await fixture(t);
  const provider = createIsolatedWorkspaceProvider({
    workspaceRootForAgent: async () => root,
    proposalStore: { create: async () => ({}), getLatest: async () => null },
    sandboxRunner: { runTests: async () => "ok" }
  });
  const workspace = await provider.forAgent("J1");
  assert.equal(await workspace.read({ path: "src/index.js" }), "export const value = 1;\n");
});

test("rejects symlinks even when they resolve inside the workspace", async (t) => {
  const root = await fixture(t);
  await symlink(path.join(root, "src", "index.js"), path.join(root, "src", "linked.js"));
  const provider = createIsolatedWorkspaceProvider({
    workspaceRootForAgent: async () => root,
    proposalStore: { create: async () => ({}), getLatest: async () => null },
    sandboxRunner: { runTests: async () => "ok" }
  });
  const workspace = await provider.forAgent("J1");
  await assert.rejects(workspace.read({ path: "src/linked.js" }), /Symbolic links/);
});

test("stores patch proposals without modifying workspace files and returns proposal diff data", async (t) => {
  const root = await fixture(t);
  let proposal;
  const proposalStore = {
    create: async (value) => {
      proposal = {
        ...value,
        id: "proposal-1",
        status: "changes_requested",
        securityReviewStatus: "not_required",
        qaReviewStatus: "changes_requested",
        reviews: [{ reviewerId: "S5", decision: "changes_requested", note: "Add edge test." }],
        promotionMissing: ["changes_requested_must_be_resolved"]
      };
      return { id: proposal.id, status: proposal.status, taskId: proposal.taskId };
    },
    getLatest: async () => proposal
  };
  const provider = createIsolatedWorkspaceProvider({
    workspaceRootForAgent: async () => root,
    proposalStore,
    sandboxRunner: { runTests: async () => "ok" }
  });
  const workspace = await provider.forAgent("J2");
  const saved = await workspace.proposePatch({
    path: "src/index.js",
    content: "export const value = 2;\n",
    taskId: "task-42"
  });
  const diff = await workspace.diff({ path: "src/index.js" });
  assert.equal(saved.id, "proposal-1");
  assert.equal(saved.taskId, "task-42");
  assert.equal(diff.current, "export const value = 1;\n");
  assert.equal(diff.proposed, "export const value = 2;\n");
  assert.equal(diff.qaReviewStatus, "changes_requested");
  assert.equal(diff.reviews[0].note, "Add edge test.");
  assert.deepEqual(diff.promotionMissing, ["changes_requested_must_be_resolved"]);
  assert.equal(await workspace.read({ path: "src/index.js" }), "export const value = 1;\n");
});

test("delegates tests to the injected sandbox runner with a bounded timeout", async (t) => {
  const root = await fixture(t);
  let invocation;
  const provider = createIsolatedWorkspaceProvider({
    workspaceRootForAgent: async () => root,
    proposalStore: { create: async () => ({}), getLatest: async () => null },
    sandboxRunner: {
      runTests: async (args) => {
        invocation = args;
        return { exitCode: 0, output: "passed" };
      }
    },
    testTimeoutMs: 30_000
  });
  const workspace = await provider.forAgent("S5");
  const result = await workspace.runTests({ workspace: "company-runtime", command: "npm test" });
  assert.deepEqual(result, { exitCode: 0, output: "passed" });
  assert.equal(invocation.agentId, "S5");
  assert.equal(invocation.workspaceRoot, root);
  assert.equal(invocation.timeoutMs, 30_000);
});

test("requires an injected sandbox runner and proposal store", () => {
  assert.throws(() => createIsolatedWorkspaceProvider({
    workspaceRootForAgent: async () => "/tmp",
    proposalStore: { create: async () => ({}), getLatest: async () => null }
  }), /sandboxed test runner/);
});

test("rejects a symlink supplied as the workspace root", async (t) => {
  const actual = await fixture(t);
  const parent = await mkdtemp(path.join(os.tmpdir(), "pond-agent-link-"));
  const linked = path.join(parent, "workspace");
  await symlink(actual, linked, "dir");
  t.after(() => rm(parent, { recursive: true, force: true }));
  const provider = createIsolatedWorkspaceProvider({
    workspaceRootForAgent: async () => linked,
    proposalStore: { create: async () => ({}), getLatest: async () => null },
    sandboxRunner: { runTests: async () => "ok" }
  });
  const workspace = await provider.forAgent("J1");
  await assert.rejects(workspace.list({ path: "src" }), /real directory/);
});

test("forwards task cancellation to the sandbox runner", async (t) => {
  const root = await fixture(t);
  const controller = new AbortController();
  let receivedSignal;
  const provider = createIsolatedWorkspaceProvider({
    workspaceRootForAgent: async () => root,
    proposalStore: { create: async () => ({}), getLatest: async () => null },
    sandboxRunner: {
      runTests: async ({ signal }) => {
        receivedSignal = signal;
        return { exitCode: 0 };
      }
    }
  });
  const workspace = await provider.forAgent("S5");
  await workspace.runTests({
    workspace: "company-runtime", command: "npm test", signal: controller.signal
  });
  assert.equal(receivedSignal, controller.signal);
});
