import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createCompanyExecutionService } from "../src/execution-composition.js";
import { COMPANY_AGENTS } from "../src/workday-policy.js";
import { createAgentWorkspaceProvisioner } from "../src/agent-workspace-provisioner.js";

async function rootsFixture(t) {
  const parent = await mkdtemp(path.join(os.tmpdir(), "pond-compose-"));
  const roots = new Map();
  for (const agent of COMPANY_AGENTS) {
    const root = path.join(parent, agent.id);
    await mkdir(root);
    roots.set(agent.id, root);
  }
  t.after(() => rm(parent, { recursive: true, force: true }));
  return roots;
}

function dependencies(roots, overrides = {}) {
  const state = {
    createPatchProposal: async () => ({}),
    listPatchProposals: async () => ({ proposals: [] }),
    getLatestPatchProposal: async () => ({ proposal: null }),
    getPatchProposal: async () => ({ proposal: null }),
    assignPatchReviewers: async () => ({}),
    submitPatchReview: async () => ({}),
    recordPatchTestRun: async () => ({}),
    cancelPatchProposal: async () => ({}),
    authorizePatchPromotion: async () => ({}),
    completePatchPromotion: async () => ({})
  };
  return {
    env: { GEMINI_API_KEY: "test-key" },
    state,
    workdayId: "2026-12-30",
    workspaceRootForAgent: async (id) => ({ root: roots.get(id), sourceBranch: "company-runtime-integration", commitSha: "b".repeat(40) }),
    sandboxRunner: { isolationVerified: true, runTests: async () => ({ exitCode: 0 }) },
    audit: Object.assign(async () => {}, { failClosed: true }),
    ...overrides
  };
}

test("composition root builds a workday-scoped service only with all 15 distinct provisioned workspaces", async (t) => {
  const roots = await rootsFixture(t);
  const service = await createCompanyExecutionService(dependencies(roots));
  assert.equal(typeof service.processTask, "function");
  assert.equal(roots.size, 15);
});

test("composition root fails closed when sandbox isolation is not verified", async (t) => {
  const roots = await rootsFixture(t);
  await assert.rejects(
    createCompanyExecutionService(dependencies(roots, {
      sandboxRunner: { runTests: async () => ({ exitCode: 0 }) }
    })),
    /verified isolation/
  );
});

test("composition root fails closed when audit writer is not fail-closed", async (t) => {
  const roots = await rootsFixture(t);
  await assert.rejects(
    createCompanyExecutionService(dependencies(roots, { audit: async () => {} })),
    /fail-closed backend audit writer/
  );
});

test("composition root rejects shared agent workspace roots", async (t) => {
  const roots = await rootsFixture(t);
  const shared = roots.get("J1");
  await assert.rejects(
    createCompanyExecutionService(dependencies(roots, { workspaceRootForAgent: async () => ({ root: shared, sourceBranch: "company-runtime-integration", commitSha: "b".repeat(40) }) })),
    /overlap/
  );
});


test("composition root rejects any workspace sourced from main", async (t) => {
  const roots = await rootsFixture(t);
  await assert.rejects(
    createCompanyExecutionService(dependencies(roots, {
      workspaceRootForAgent: async (id) => ({
        root: roots.get(id),
        sourceBranch: "main",
        commitSha: "b".repeat(40)
      })
    })),
    /main and other branches are forbidden/
  );
});

test("composition root rejects workspaces containing Git metadata", async (t) => {
  const roots = await rootsFixture(t);
  await mkdir(path.join(roots.get("J1"), ".git"));
  await assert.rejects(
    createCompanyExecutionService(dependencies(roots)),
    /must not contain Git metadata/
  );
});


test("composition root provisions the 15 integration-only workspaces through the trusted provisioner", async (t) => {
  const parent = await mkdtemp(path.join(os.tmpdir(), "pond-compose-provisioned-"));
  const source = path.join(parent, "snapshot");
  const base = path.join(parent, "agent-roots");
  await mkdir(source);
  await writeFile(path.join(source, "README.md"), "integration only");
  t.after(() => rm(parent, { recursive: true, force: true }));
  const provisioner = createAgentWorkspaceProvisioner({
    sourceSnapshotRoot: source,
    workspaceBaseDir: base,
    sourceBranch: "company-runtime-integration",
    commitSha: "b".repeat(40)
  });
  const service = await createCompanyExecutionService({
    ...dependencies(new Map()),
    workspaceRootForAgent: undefined,
    workspaceProvisioner: provisioner
  });
  assert.equal(typeof service.processTask, "function");
  assert.equal(typeof service.dispose, "function");
  await service.dispose();
});

test("composition root rejects workspace snapshots from different integration commits", async (t) => {
  const roots = await rootsFixture(t);
  await assert.rejects(
    createCompanyExecutionService(dependencies(roots, {
      workspaceRootForAgent: async (id) => ({
        root: roots.get(id),
        sourceBranch: "company-runtime-integration",
        commitSha: id === "J2" ? "c".repeat(40) : "b".repeat(40)
      })
    })),
    /does not match the approved source commit/
  );
});

test("composition root enforces an explicitly approved source commit", async (t) => {
  const roots = await rootsFixture(t);
  await assert.rejects(
    createCompanyExecutionService(dependencies(roots, {
      expectedSourceCommitSha: "d".repeat(40)
    })),
    /does not match the approved source commit/
  );
});
