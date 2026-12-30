import { createHash, randomUUID } from "node:crypto";
import { getAgentProfile } from "./agent-profiles.js";
import { validateRepositoryPath } from "./repository-tool-policy.js";

const MAX_PATCH_BYTES = 256 * 1024;
const SECRET_PATTERNS = Object.freeze([
  { name: "private_key", re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/ },
  { name: "gemini_key", re: /AIza[0-9A-Za-z_-]{20,}/ },
  { name: "github_token", re: /\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/ },
  { name: "api_key_token", re: /\bsk-[A-Za-z0-9_-]{16,}\b/ },
  { name: "bearer_secret", re: /authorization\s*[:=]\s*bearer\s+[A-Za-z0-9._-]{12,}/i },
  { name: "credential_assignment", re: /(?:api[_-]?key|access[_-]?token|client[_-]?secret|password)\s*[:=]\s*["']?[^\s"'&,;]{8,}/i }
]);

const SECURITY_SENSITIVE_PATTERNS = Object.freeze([
  /^auth\//,
  /^plugins\//,
  /^migrations\//,
  /^\.github\/workflows\//,
  /^wrangler\.toml$/,
  /^worker\.js$/,
  /^company_state\.js$/,
  /^company-runtime\/src\/(?:repository-tool-policy|isolated-workspace-provider|logs-branch-writer|github-logs-storage-adapter|github-logs-audit|patch-review|server|state-client|gemini-agent-executor)\.js$/
]);

export function isSecuritySensitivePath(relativePath) {
  const safePath = validateRepositoryPath(relativePath);
  return SECURITY_SENSITIVE_PATTERNS.some((pattern) => pattern.test(safePath));
}

export function scanPatchForSecrets(content) {
  const text = String(content || "");
  const findings = [];
  for (const { name, re } of SECRET_PATTERNS) {
    if (re.test(text)) findings.push(name);
  }
  return findings;
}

export function validatePatchProposal({ agentId, path: relativePath, content }) {
  const profile = getAgentProfile(agentId);
  if (!profile.allowedTools.includes("repository.propose_patch")) {
    throw new Error(`Agent ${profile.name} (${profile.id}) is not permitted to propose patches.`);
  }
  const safePath = validateRepositoryPath(relativePath);
  if (typeof content !== "string") {
    throw new TypeError("Proposed patch content must be a UTF-8 string.");
  }
  if (content.includes("\0")) {
    throw new TypeError("Binary content is not allowed in proposed patches.");
  }
  const bytes = Buffer.byteLength(content, "utf8");
  if (bytes > MAX_PATCH_BYTES) {
    throw new RangeError("Proposed patch exceeds maximum allowed size.");
  }
  const secrets = scanPatchForSecrets(content);
  if (secrets.length > 0) {
    throw new Error(`Proposed patch rejected: detected potential secret pattern (${secrets.join(", ")}).`);
  }
  return Object.freeze({
    agentId: profile.id,
    path: safePath,
    content,
    byteLength: bytes,
    sha256: createHash("sha256").update(content, "utf8").digest("hex"),
    securitySensitive: isSecuritySensitivePath(safePath)
  });
}

export function summarizeDiff(currentContent = "", proposedContent = "") {
  const oldLines = String(currentContent || "").split("\n");
  const newLines = String(proposedContent || "").split("\n");
  const oldSet = new Map();
  const newSet = new Map();
  for (const line of oldLines) oldSet.set(line, (oldSet.get(line) || 0) + 1);
  for (const line of newLines) newSet.set(line, (newSet.get(line) || 0) + 1);
  let added = 0;
  let removed = 0;
  for (const [line, count] of newSet) {
    const prev = oldSet.get(line) || 0;
    if (count > prev) added += count - prev;
  }
  for (const [line, count] of oldSet) {
    const next = newSet.get(line) || 0;
    if (count > next) removed += count - next;
  }
  return Object.freeze({
    previousLines: oldLines.length,
    proposedLines: newLines.length,
    addedLines: added,
    removedLines: removed
  });
}

/**
 * Evaluates whether a proposed patch may be promoted out of its isolated workspace.
 * Enforces separation of duties:
 *   - No agent may approve its own patch or verify its own tests.
 *   - Security-sensitive paths require Kael (S2, security_lead) approval.
 *   - Promotion requires passing sandboxed test results and QA (S5, qa_lead) sign-off.
 */
export function evaluatePatchPromotion(proposal) {
  if (!proposal || typeof proposal !== "object") {
    throw new TypeError("A valid patch proposal is required.");
  }
  const missing = [];
  const reviews = Array.isArray(proposal.reviews) ? proposal.reviews : [];
  const qaTests = Array.isArray(proposal.testRuns) ? proposal.testRuns : [];

  const independentApproved = reviews.filter(
    (review) => review.decision === "approved" && review.reviewerId !== proposal.agentId
  );
  const rejected = reviews.find((review) => review.decision === "rejected");
  if (rejected) {
    return Object.freeze({ allowed: false, status: "rejected", missing: [`rejected_by:${rejected.reviewerId}`] });
  }

  if (proposal.securitySensitive) {
    const securityOk = independentApproved.some((review) => review.role === "security_lead");
    if (!securityOk) missing.push("security_review_required:S2");
  }

  const qaOk = independentApproved.some((review) => review.role === "qa_lead");
  if (!qaOk) missing.push("qa_review_required:S5");

  const passingTest = qaTests.some((run) => run.passed === true && run.runnerId !== proposal.agentId);
  if (!passingTest) missing.push("independent_passing_sandbox_tests_required");

  if (missing.length > 0) {
    return Object.freeze({ allowed: false, status: "pending_review", missing });
  }
  return Object.freeze({ allowed: true, status: "ready_for_promotion", missing: [] });
}

/**
 * Creates a validated, audit-backed patch proposal store implementing the
 * isolated-workspace-provider proposalStore contract plus review/promotion gates.
 */
export function createPatchReviewStore({ audit = async () => {}, now = () => new Date() } = {}) {
  const proposals = new Map();

  function getOrThrow(proposalId) {
    const record = proposals.get(proposalId);
    if (!record) throw new Error("Patch proposal not found.");
    return record;
  }

  function publicView(record) {
    const promotion = evaluatePatchPromotion(record);
    return Object.freeze({
      id: record.id,
      agentId: record.agentId,
      path: record.path,
      content: record.content,
      sha256: record.sha256,
      byteLength: record.byteLength,
      securitySensitive: record.securitySensitive,
      status: promotion.allowed ? "ready_for_promotion" : record.promotedAt ? "promoted" : promotion.status,
      reviews: [...record.reviews],
      testRuns: [...record.testRuns],
      createdAt: record.createdAt,
      promotedAt: record.promotedAt || null,
      promotionMissing: [...promotion.missing]
    });
  }

  return Object.freeze({
    async create({ agentId, path: relativePath, content, taskId = null }) {
      const validated = validatePatchProposal({ agentId, path: relativePath, content });
      const id = `patch_${randomUUID()}`;
      const record = {
        id,
        taskId,
        agentId: validated.agentId,
        path: validated.path,
        content: validated.content,
        sha256: validated.sha256,
        byteLength: validated.byteLength,
        securitySensitive: validated.securitySensitive,
        reviews: [],
        testRuns: [],
        createdAt: now().toISOString(),
        promotedAt: null
      };
      await audit({
        event: "patch_proposed",
        eventId: `patch:${id}:proposed`,
        agentId: record.agentId,
        taskId,
        path: record.path,
        sha256: record.sha256,
        securitySensitive: record.securitySensitive
      });
      proposals.set(id, record);
      return publicView(record);
    },

    async getLatest({ agentId, path: relativePath }) {
      const safePath = validateRepositoryPath(relativePath);
      const matches = Array.from(proposals.values())
        .filter((item) => item.agentId === agentId && item.path === safePath)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      return matches[0] ? publicView(matches[0]) : null;
    },

    async list({ status } = {}) {
      const all = Array.from(proposals.values()).map(publicView);
      return status ? all.filter((item) => item.status === status) : all;
    },

    async review({ proposalId, reviewerId, decision, note = "" }) {
      const record = getOrThrow(proposalId);
      const reviewer = getAgentProfile(reviewerId);
      if (reviewer.id === record.agentId) {
        throw new Error("Self-approval is forbidden: an agent cannot review its own patch.");
      }
      if (decision !== "approved" && decision !== "rejected") {
        throw new TypeError("Review decision must be 'approved' or 'rejected'.");
      }
      const reviewEntry = Object.freeze({
        reviewerId: reviewer.id,
        role: reviewer.role,
        decision,
        note: String(note || "").slice(0, 1000),
        reviewedAt: now().toISOString()
      });
      await audit({
        event: "patch_reviewed",
        eventId: `patch:${proposalId}:review:${reviewer.id}:${record.reviews.length + 1}`,
        agentId: reviewer.id,
        proposalId,
        path: record.path,
        decision,
        role: reviewer.role
      });
      record.reviews.push(reviewEntry);
      return publicView(record);
    },

    async recordTestResult({ proposalId, runnerId, passed, summary = "" }) {
      const record = getOrThrow(proposalId);
      const runner = getAgentProfile(runnerId);
      if (!runner.allowedTools.includes("repository.run_tests")) {
        throw new Error(`Agent ${runner.name} (${runner.id}) is not permitted to record test runs.`);
      }
      if (runner.id === record.agentId) {
        throw new Error("Independent test verification is required before promotion.");
      }
      const runEntry = Object.freeze({
        runnerId: runner.id,
        role: runner.role,
        passed: Boolean(passed),
        summary: String(summary || "").slice(0, 1000),
        recordedAt: now().toISOString()
      });
      record.testRuns.push(runEntry);
      return publicView(record);
    },

    async authorizePromotion({ proposalId, promoter }) {
      const record = getOrThrow(proposalId);
      const check = evaluatePatchPromotion(record);
      if (!check.allowed) {
        throw new Error(`Patch ${proposalId} cannot be promoted: ${check.missing.join(", ")}.`);
      }
      if (typeof promoter !== "function") {
        throw new TypeError("A controlled promotion handler is required.");
      }
      const promotionResult = await promoter(publicView(record));
      record.promotedAt = now().toISOString();
      return Object.freeze({ proposal: publicView(record), promotionResult });
    }
  });
}
