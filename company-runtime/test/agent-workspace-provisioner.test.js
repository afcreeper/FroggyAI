import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, rm, symlink, lstat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createAgentWorkspaceProvisioner } from "../src/agent-workspace-provisioner.js";
import { COMPANY_AGENTS } from "../src/workday-policy.js";

async function fixture(t) {
  const parent = await mkdtemp(path.join(os.tmpdir(), "pond-workspaces-"));
  const source = path.join(parent, "source");
  const base = path.join(parent, "workspaces");
  await mkdir(source);
  await mkdir(path.join(source, "company-runtime", "src"), { recursive: true });
  await writeFile(path.join(source, "README.md"), "integration snapshot");
  await writeFile(path.join(source, "company-runtime", "src", "index.js"), "export const ok = true;");
  t.after(() => rm(parent, { recursive: true, force: true }));
  return { parent, source, base };
}

const sha = "a".repeat(40);

test("provisions 15 distinct Git-free snapshots from integration branch only", async (t) => {
  const f = await fixture(t);
  const provider = createAgentWorkspaceProvisioner({
    sourceSnapshotRoot: f.source, workspaceBaseDir: f.base,
    sourceBranch: "company-runtime-integration", commitSha: sha
  });
  const session = await provider.provisionAll();
  assert.equal(session.roots.size, COMPANY_AGENTS.length);
  assert.equal(new Set(session.roots.values()).size, COMPANY_AGENTS.length);
  for (const agent of COMPANY_AGENTS) {
    const workspace = await provider.forAgent(agent.id);
    assert.equal(workspace.sourceBranch, "company-runtime-integration");
    assert.equal(workspace.commitSha, sha);
    assert.equal(await readFile(path.join(workspace.root, "README.md"), "utf8"), "integration snapshot");
    await assert.rejects(lstat(path.join(workspace.root, ".git")));
  }
  await provider.dispose();
  await assert.rejects(lstat(session.sessionRoot));
});

test("rejects main and any branch other than integration", async (t) => {
  const f = await fixture(t);
  assert.throws(() => createAgentWorkspaceProvisioner({
    sourceSnapshotRoot: f.source, workspaceBaseDir: f.base,
    sourceBranch: "main", commitSha: sha
  }), /main is forbidden/);
});

test("rejects source snapshots containing Git metadata or secret files", async (t) => {
  const f = await fixture(t);
  await mkdir(path.join(f.source, ".git"));
  await assert.rejects(async () => createAgentWorkspaceProvisioner({
    sourceSnapshotRoot: f.source, workspaceBaseDir: f.base,
    sourceBranch: "company-runtime-integration", commitSha: sha
  }).provisionAll(), /forbidden Git metadata/);
});

test("rejects symbolic links in the trusted source snapshot", async (t) => {
  const f = await fixture(t);
  await symlink(f.parent, path.join(f.source, "outside"));
  const provider = createAgentWorkspaceProvisioner({
    sourceSnapshotRoot: f.source, workspaceBaseDir: f.base,
    sourceBranch: "company-runtime-integration", commitSha: sha
  });
  await assert.rejects(provider.provisionAll(), /symbolic link/);
});

test("rejects overlapping source and workspace roots", async (t) => {
  const f = await fixture(t);
  const provider = createAgentWorkspaceProvisioner({
    sourceSnapshotRoot: f.source,
    workspaceBaseDir: path.join(f.source, "nested-workspaces"),
    sourceBranch: "company-runtime-integration",
    commitSha: sha
  });
  await assert.rejects(provider.provisionAll(), /must not overlap/);
});

test("rejects unknown agent IDs", async (t) => {
  const f = await fixture(t);
  const provider = createAgentWorkspaceProvisioner({
    sourceSnapshotRoot: f.source, workspaceBaseDir: f.base,
    sourceBranch: "company-runtime-integration", commitSha: sha
  });
  await assert.rejects(provider.forAgent("MAIN"), /Unknown Pond agent/);
});
