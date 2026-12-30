import path from "node:path";
import { createCompanyStateClient } from "./state-client.js";
import { createAgentWorkspaceProvisioner } from "./agent-workspace-provisioner.js";
import { createDockerSandboxRunner } from "./docker-sandbox-runner.js";
import { createStateApiAuditWriter } from "./state-api-audit-writer.js";
import { createCompanyExecutionService } from "./execution-composition.js";

const SHA256_IMAGE_RE = /^.+@sha256:[a-f0-9]{64}$/;
const COMMIT_SHA_RE = /^[0-9a-f]{40}$/i;

/**
 * Validates all required production execution settings before composing any
 * real agent execution service. Fails closed on missing or unsafe config.
 */
export function validateProductionExecutionConfig(env = process.env) {
  if (env.COMPANY_EXECUTION_ENABLED !== "true") {
    return { enabled: false, reason: "COMPANY_EXECUTION_ENABLED is not 'true'." };
  }
  const missing = [];
  if (!env.GEMINI_API_KEY?.trim()) missing.push("GEMINI_API_KEY");
  if (!env.COMPANY_STATE_API_URL?.trim()) missing.push("COMPANY_STATE_API_URL");
  if (!env.COMPANY_STATE_API_TOKEN?.trim()) missing.push("COMPANY_STATE_API_TOKEN");
  if (!COMMIT_SHA_RE.test(env.COMPANY_SOURCE_COMMIT_SHA || "")) missing.push("COMPANY_SOURCE_COMMIT_SHA (40-hex)");
  if (!env.COMPANY_SOURCE_SNAPSHOT_DIR || !path.isAbsolute(env.COMPANY_SOURCE_SNAPSHOT_DIR)) {
    missing.push("COMPANY_SOURCE_SNAPSHOT_DIR (absolute path)");
  }
  if (!env.COMPANY_WORKSPACE_BASE_DIR || !path.isAbsolute(env.COMPANY_WORKSPACE_BASE_DIR)) {
    missing.push("COMPANY_WORKSPACE_BASE_DIR (absolute path)");
  }
  if (!SHA256_IMAGE_RE.test(env.COMPANY_SANDBOX_IMAGE || "")) {
    missing.push("COMPANY_SANDBOX_IMAGE (pinned @sha256:<64 hex>)");
  }
  if (missing.length > 0) {
    throw new TypeError(`Cannot enable real agent execution; missing or invalid configuration: ${missing.join(", ")}.`);
  }
  return {
    enabled: true,
    sourceCommitSha: env.COMPANY_SOURCE_COMMIT_SHA.toLowerCase(),
    sourceSnapshotDir: env.COMPANY_SOURCE_SNAPSHOT_DIR,
    workspaceBaseDir: env.COMPANY_WORKSPACE_BASE_DIR,
    sandboxImage: env.COMPANY_SANDBOX_IMAGE,
    sandboxTimeoutMs: Number.isInteger(Number(env.COMPANY_SANDBOX_TIMEOUT_MS)) && Number(env.COMPANY_SANDBOX_TIMEOUT_MS) >= 1_000
      ? Number(env.COMPANY_SANDBOX_TIMEOUT_MS)
      : 120_000
  };
}

/**
 * Builds the workday-scoped execution factory wired into `runCompanyWorker`.
 * Connects:
 *   - Trusted Git-free workspace provisioner (`company-runtime-integration` snapshot)
 *   - Source commit verification
 *   - Hardened Docker sandbox runner (pinned digest, no network, read-only, dropped caps)
 *   - Canonical fail-closed D1 audit writer
 *   - Durable D1 patch review store + Gemini agent executor + task runner
 *
 * Returns `null` when `COMPANY_EXECUTION_ENABLED !== "true"` so agents remain
 * safely disabled until explicitly authorized and provisioned.
 */
export function createProductionExecutionFactory({
  env = process.env,
  spawn,
  fetchImpl = fetch
} = {}) {
  const config = validateProductionExecutionConfig(env);
  if (!config.enabled) return null;

  return async function buildWorkdayExecutionService({ state, workdayId, expectedSourceCommitSha }) {
    const commitSha = (expectedSourceCommitSha || config.sourceCommitSha).toLowerCase();
    if (commitSha !== config.sourceCommitSha) {
      throw new Error("Worker source commit SHA does not match the bootstrap-approved snapshot commit.");
    }
    const workspaceProvisioner = createAgentWorkspaceProvisioner({
      sourceSnapshotRoot: config.sourceSnapshotDir,
      workspaceBaseDir: config.workspaceBaseDir,
      sourceBranch: "company-runtime-integration",
      commitSha
    });
    const sandboxRunner = createDockerSandboxRunner({
      image: config.sandboxImage,
      timeoutMs: config.sandboxTimeoutMs,
      ...(spawn ? { spawn } : {})
    });
    const audit = createStateApiAuditWriter({ state });
    return createCompanyExecutionService({
      env,
      state,
      workdayId,
      workspaceProvisioner,
      expectedSourceCommitSha: commitSha,
      sandboxRunner,
      audit,
      fetchImpl,
      testTimeoutMs: config.sandboxTimeoutMs
    });
  };
}

/**
 * Helper to construct default state client + execution factory + signal-driven
 * graceful shutdown controller for the worker process.
 */
export function createWorkerRuntimeOptions({ env = process.env, spawn, fetchImpl = fetch } = {}) {
  const state = createCompanyStateClient({
    baseUrl: env.COMPANY_STATE_API_URL,
    token: env.COMPANY_STATE_API_TOKEN
  });
  const executionServiceFactory = createProductionExecutionFactory({ env, spawn, fetchImpl });
  let stopping = false;
  const requestStop = () => { stopping = true; };
  return {
    env,
    state,
    executionServiceFactory,
    shouldStop: () => stopping,
    requestStop
  };
}
