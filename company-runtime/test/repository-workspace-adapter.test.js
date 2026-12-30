import test from "node:test";
import assert from "node:assert/strict";
import { createRepositoryWorkspaceAdapter } from "../src/repository-workspace-adapter.js";

test("dispatches an approved read through the requesting agent workspace", async () => {
  const calls = [];
  const audits = [];
  const adapter = createRepositoryWorkspaceAdapter({
    workspaceForAgent: async (agentId) => ({
      read: async ({ path }) => {
        calls.push({ agentId, path });
        return "file contents";
      }
    }),
    audit: async (event) => audits.push(event)
  });

  const result = await adapter.execute({
    agentId: "J1",
    tool: "repository.read",
    path: "src/index.js"
  });

  assert.deepEqual(calls, [{ agentId: "J1", path: "src/index.js" }]);
  assert.equal(result.ok, true);
  assert.equal(result.result, "file contents");
  assert.equal(audits[0].outcome, "success");
  assert.equal(audits[0].agentId, "J1");
});

test("rejects traversal before opening an agent workspace", async () => {
  let opened = false;
  const adapter = createRepositoryWorkspaceAdapter({
    workspaceForAgent: async () => {
      opened = true;
      return {};
    }
  });

  await assert.rejects(
    adapter.execute({ agentId: "J1", tool: "repository.read", path: "../.env" }),
    /forbidden segment/
  );
  assert.equal(opened, false);
});

test("routes patch proposals without exposing a direct write operation", async () => {
  let proposal;
  const adapter = createRepositoryWorkspaceAdapter({
    workspaceForAgent: async () => ({
      proposePatch: async (args) => {
        proposal = args;
        return { proposalId: "p-1", status: "pending_review" };
      }
    })
  });

  const result = await adapter.execute({
    agentId: "J2",
    tool: "repository.propose_patch",
    path: "src/feature.js",
    content: "diff --git a/src/feature.js b/src/feature.js"
  });

  assert.equal(proposal.path, "src/feature.js");
  assert.match(proposal.content, /^diff --git/);
  assert.match(result.result, /pending_review/);
});

test("only dispatches the exact approved test command", async () => {
  let ran = false;
  const adapter = createRepositoryWorkspaceAdapter({
    workspaceForAgent: async () => ({
      runTests: async () => {
        ran = true;
        return "tests passed";
      }
    })
  });

  await assert.rejects(
    adapter.execute({
      agentId: "S5",
      tool: "repository.run_tests",
      workspace: "company-runtime",
      command: "npm test && echo unsafe"
    }),
    /not approved/
  );
  assert.equal(ran, false);
});

test("bounds returned output", async () => {
  const adapter = createRepositoryWorkspaceAdapter({
    workspaceForAgent: async () => ({ read: async () => "x".repeat(2000) }),
    maxOutputBytes: 256
  });

  const result = await adapter.execute({
    agentId: "J3",
    tool: "repository.read",
    path: "README.md"
  });
  assert.ok(Buffer.byteLength(result.result, "utf8") <= 256);
  assert.match(result.result, /output truncated/);
});

test("does not return raw workspace errors to an agent", async () => {
  const auditEvents = [];
  const adapter = createRepositoryWorkspaceAdapter({
    workspaceForAgent: async () => ({
      read: async () => { throw new Error("private token=secret-value"); }
    }),
    audit: async (event) => auditEvents.push(event)
  });

  await assert.rejects(
    adapter.execute({ agentId: "J4", tool: "repository.read", path: "src/a.js" }),
    (error) => {
      assert.equal(error.message, "Repository operation failed.");
      assert.doesNotMatch(error.message, /secret-value/);
      return true;
    }
  );
  assert.equal(auditEvents[0].outcome, "failed");
  assert.equal(auditEvents[0].errorType, "WorkspaceOperationError");
});


test("audit write failure after a successful workspace operation fails closed", async () => {
  let workspaceCalls = 0;
  const adapter = createRepositoryWorkspaceAdapter({
    workspaceForAgent: async () => ({
      async read() { workspaceCalls += 1; return "private source"; }
    }),
    audit: async () => { throw new Error("archive unavailable"); }
  });
  await assert.rejects(
    adapter.execute({ agentId: "J1", tool: "repository.read", path: "src/index.js" }),
    (error) => error.name === "AuditWriteError"
  );
  assert.equal(workspaceCalls, 1);
});
