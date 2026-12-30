import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createCompanyExecutionService } from "../src/execution-composition.js";
import { COMPANY_AGENTS } from "../src/workday-policy.js";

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
    workspaceRootForAgent: async (id) => ({ root: roots.get(id), sourceBranch: "company-runtime-integration" }),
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
    createCompanyExecutionService(dependencies(roots, { workspaceRootForAgent: async () => ({ root: shared, sourceBranch: "company-runtime-integration" }) })),
    /overlap/
  );
});


test("composition root rejects any workspace sourced from main", async (t) => {
  const roots = await rootsFixture(t);
  await assert.rejects(
    createCompanyExecutionService(dependencies(roots, {
      workspaceRootForAgent: async (id) => ({
        root: roots.get(id),
        sourceBranch: "main"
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
