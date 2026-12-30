import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  validateProductionExecutionConfig,
  createProductionExecutionFactory,
  createWorkerRuntimeOptions
} from "../src/production-worker-bootstrap.js";

const COMMIT_SHA = "a".repeat(40);
const OTHER_SHA = "b".repeat(40);
const PINNED_IMAGE = "node@sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400";

function makeBaseEnv(tmpDir, overrides = {}) {
  return {
    COMPANY_EXECUTION_ENABLED: "true",
    GEMINI_API_KEY: "test-gemini-key",
    COMPANY_STATE_API_URL: "https://state.example.test",
    COMPANY_STATE_API_TOKEN: "test-state-token",
    COMPANY_SOURCE_COMMIT_SHA: COMMIT_SHA,
    COMPANY_SOURCE_SNAPSHOT_DIR: path.join(tmpDir, "snapshot"),
    COMPANY_WORKSPACE_BASE_DIR: path.join(tmpDir, "workspaces"),
    COMPANY_SANDBOX_IMAGE: PINNED_IMAGE,
    ...overrides
  };
}

test("production execution is disabled by default unless COMPANY_EXECUTION_ENABLED === 'true'", () => {
  const cfg = validateProductionExecutionConfig({
    COMPANY_STATE_API_URL: "https://state.example.test",
    COMPANY_STATE_API_TOKEN: "token"
  });
  assert.equal(cfg.enabled, false);
  const factory = createProductionExecutionFactory({ env: {} });
  assert.equal(factory, null);
});

test("validateProductionExecutionConfig fails closed on missing fields or unpinned image tags", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pond-bootstrap-"));
  try {
    assert.throws(
      () => validateProductionExecutionConfig(makeBaseEnv(tmpDir, { COMPANY_SANDBOX_IMAGE: "node:22-alpine" })),
      /pinned @sha256/i
    );
    assert.throws(
      () => validateProductionExecutionConfig(makeBaseEnv(tmpDir, { COMPANY_SOURCE_COMMIT_SHA: "short-sha" })),
      /COMPANY_SOURCE_COMMIT_SHA/i
    );
    assert.throws(
      () => validateProductionExecutionConfig(makeBaseEnv(tmpDir, { COMPANY_SOURCE_SNAPSHOT_DIR: "relative/path" })),
      /COMPANY_SOURCE_SNAPSHOT_DIR/i
    );
    assert.throws(
      () => validateProductionExecutionConfig(makeBaseEnv(tmpDir, { GEMINI_API_KEY: "" })),
      /GEMINI_API_KEY/i
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("createProductionExecutionFactory composes full execution stack and rejects commit SHA mismatches", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pond-bootstrap-ok-"));
  const snapshotDir = path.join(tmpDir, "snapshot");
  const workspacesDir = path.join(tmpDir, "workspaces");
  fs.mkdirSync(snapshotDir, { recursive: true });
  fs.mkdirSync(workspacesDir, { recursive: true });
  fs.writeFileSync(path.join(snapshotDir, "package.json"), JSON.stringify({ name: "pond-fixture" }));
  try {
    const env = makeBaseEnv(tmpDir);
    const factory = createProductionExecutionFactory({ env });
    assert.equal(typeof factory, "function");

    const { createCompanyStateClient } = await import("../src/state-client.js");
    const state = createCompanyStateClient({
      baseUrl: "https://state.example.test",
      token: "test-state-token"
    });

    await assert.rejects(
      () => factory({ state, workdayId: "2026-12-30", expectedSourceCommitSha: OTHER_SHA }),
      /does not match/i
    );

    const service = await factory({ state, workdayId: "2026-12-30", expectedSourceCommitSha: COMMIT_SHA });
    assert.equal(typeof service.processTask, "function");
    assert.equal(typeof service.dispose, "function");
    await service.dispose();

    const options = createWorkerRuntimeOptions({
      env: {
        COMPANY_STATE_API_URL: "https://state.example.test",
        COMPANY_STATE_API_TOKEN: "state-token"
      }
    });
    assert.equal(options.executionServiceFactory, null);
    assert.equal(options.shouldStop(), false);
    options.requestStop();
    assert.equal(options.shouldStop(), true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
