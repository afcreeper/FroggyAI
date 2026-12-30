import { cp, lstat, mkdir, mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { COMPANY_AGENTS } from "./workday-policy.js";

const FORBIDDEN_NAMES = new Set([".git", ".secrets"]);
const MAX_ENTRIES_DEFAULT = 100_000;

function forbiddenName(name) {
  return FORBIDDEN_NAMES.has(name) || name === ".env" || name.startsWith(".env.");
}

async function inspectTree(root, { maxEntries }) {
  let count = 0;
  async function visit(directory) {
    const entries = await readdir(directory, { withFileTypes: true });
    for (const entry of entries) {
      count += 1;
      if (count > maxEntries) throw new Error("Repository snapshot exceeds the entry limit.");
      if (forbiddenName(entry.name)) {
        throw new Error("Repository snapshot contains forbidden Git metadata or secret material.");
      }
      const fullPath = path.join(directory, entry.name);
      const info = await lstat(fullPath);
      if (info.isSymbolicLink()) throw new Error("Repository snapshot contains a symbolic link.");
      if (info.isDirectory()) await visit(fullPath);
      else if (!info.isFile()) throw new Error("Repository snapshot contains a special filesystem entry.");
    }
  }
  await visit(root);
  return count;
}

function isInside(parent, child) {
  const relative = path.relative(parent, child);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

/**
 * Provisions independent, Git-free snapshots for The Pond's 15 agents.
 *
 * sourceBranch and commitSha must come from the trusted build/deployment
 * controller, not from an agent, task, or model response. This module does
 * not fetch GitHub refs and receives no Git credentials.
 *
 * This is filesystem separation only. It is not a substitute for per-agent
 * OS/container isolation or a sandboxed test runner.
 */
export function createAgentWorkspaceProvisioner({
  sourceSnapshotRoot,
  workspaceBaseDir,
  sourceBranch,
  commitSha,
  maxEntries = MAX_ENTRIES_DEFAULT
} = {}) {
  if (sourceBranch !== "company-runtime-integration") {
    throw new Error("Only company-runtime-integration snapshots may be provisioned; main is forbidden.");
  }
  if (typeof commitSha !== "string" || !/^[0-9a-f]{40}$/i.test(commitSha)) {
    throw new TypeError("A trusted full 40-character source commit SHA is required.");
  }
  if (typeof sourceSnapshotRoot !== "string" || !path.isAbsolute(sourceSnapshotRoot) ||
      typeof workspaceBaseDir !== "string" || !path.isAbsolute(workspaceBaseDir)) {
    throw new TypeError("Absolute source snapshot and workspace base directories are required.");
  }
  if (!Number.isInteger(maxEntries) || maxEntries < 1) {
    throw new TypeError("maxEntries must be a positive integer.");
  }

  let provisioned = null;
  let provisioning = null;

  async function ensureProvisioned() {
    if (provisioned) return provisioned;
    if (!provisioning) {
      provisioning = provision().finally(() => { provisioning = null; });
    }
    return provisioning;
  }

  async function provision() {
    const sourceInputInfo = await lstat(sourceSnapshotRoot);
    if (sourceInputInfo.isSymbolicLink()) throw new Error("Trusted source snapshot cannot be a symbolic link.");
    const source = await realpath(sourceSnapshotRoot);
    const sourceInfo = await lstat(source);
    if (!sourceInfo.isDirectory() || sourceInfo.isSymbolicLink()) {
      throw new Error("Trusted source snapshot must be a real directory.");
    }

    await mkdir(workspaceBaseDir, { recursive: true, mode: 0o700 });
    const base = await realpath(workspaceBaseDir);
    if (isInside(source, base) || isInside(base, source)) {
      throw new Error("Source snapshot and workspace base must not overlap.");
    }

    await inspectTree(source, { maxEntries });
    const sessionRoot = await mkdtemp(path.join(base, "pond-workday-"));
    try {
      const roots = new Map();
      for (const agent of COMPANY_AGENTS) {
        const target = path.join(sessionRoot, agent.id);
        await cp(source, target, {
          recursive: true,
          errorOnExist: true,
          force: false,
          verbatimSymlinks: false,
          filter: (src) => {
            const relative = path.relative(source, src);
            const name = path.basename(src);
            return relative === "" || !forbiddenName(name);
          }
        });
        await inspectTree(target, { maxEntries });
        roots.set(agent.id, await realpath(target));
      }
      const values = [...roots.values()];
      if (new Set(values).size !== COMPANY_AGENTS.length) {
        throw new Error("Workspace provisioning produced shared agent roots.");
      }
      provisioned = Object.freeze({
        sessionRoot,
        sourceBranch,
        commitSha: commitSha.toLowerCase(),
        roots
      });
      return provisioned;
    } catch (error) {
      await rm(sessionRoot, { recursive: true, force: true });
      throw error;
    }
  }

  return Object.freeze({
    async provisionAll() {
      return ensureProvisioned();
    },
    async forAgent(agentId) {
      if (!COMPANY_AGENTS.some((agent) => agent.id === agentId)) {
        throw new Error("Unknown Pond agent.");
      }
      const session = await ensureProvisioned();
      return Object.freeze({
        root: session.roots.get(agentId),
        sourceBranch: session.sourceBranch,
        commitSha: session.commitSha
      });
    },
    async dispose() {
      if (!provisioned) return;
      await rm(provisioned.sessionRoot, { recursive: true, force: true });
      provisioned = null;
    }
  });
}
