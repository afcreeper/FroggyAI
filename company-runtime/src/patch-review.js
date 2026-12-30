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

const MAX_PATCH_TOTAL_BYTES = 512 * 1024;
const MAX_PATCH_FILES = 20;
const REVIEW_ROLES = new Set([
  "strategic_director",
  "operations_manager",
  "architect",
  "security_lead",
  "devops_lead",
  "performance_lead",
  "qa_lead"
]);
const ASSIGNER_IDS = new Set(["Tod", "M1", "M2", "S1", "S2", "S5"]);
const PROMOTER_IDS = new Set(["Tod", "M1", "M2", "S1", "S2", "S3", "S5"]);
const TERMINAL_STATES = new Set(["promoted", "rejected", "cancelled", "failed"]);

export function validatePatchProposal({ agentId, path: relativePath, content, changes }) {
  const profile = getAgentProfile(agentId);
  if (!profile.allowedTools.includes("repository.propose_patch")) {
    throw new Error(`Agent ${profile.name} (${profile.id}) is not permitted to propose patches.`);
  }
  const rawChanges = Array.isArray(changes)
    ? changes
    : [{ path: relativePath, content }];
  if (rawChanges.length < 1 || rawChanges.length > MAX_PATCH_FILES) {
    throw new RangeError(`Proposed patch must contain between 1 and ${MAX_PATCH_FILES} file changes.`);
  }

  const seenPaths = new Set();
  const normalizedChanges = [];
  let totalBytes = 0;
  let securitySensitive = false;
  for (const item of rawChanges) {
    if (!item || typeof item !== "object") {
      throw new TypeError("Each proposed file change must be an object.");
    }
    const safePath = validateRepositoryPath(item.path);
    if (seenPaths.has(safePath)) {
      throw new Error(`Duplicate file path in proposed patch: ${safePath}.`);
    }
    seenPaths.add(safePath);
    if (typeof item.content !== "string") {
      throw new TypeError("Proposed patch content must be a UTF-8 string.");
    }
    if (item.content.includes("\0")) {
      throw new TypeError("Binary content is not allowed in proposed patches.");
    }
    const bytes = Buffer.byteLength(item.content, "utf8");
    if (bytes > MAX_PATCH_BYTES) {
      throw new RangeError("Proposed patch exceeds maximum allowed size.");
    }
    totalBytes += bytes;
    if (totalBytes > MAX_PATCH_TOTAL_BYTES) {
      throw new RangeError("Proposed patch exceeds maximum total size.");
    }
    const secrets = scanPatchForSecrets(item.content);
    if (secrets.length > 0) {
      throw new Error(`Proposed patch rejected: detected potential secret pattern (${secrets.join(", ")}).`);
    }
    const sensitive = isSecuritySensitivePath(safePath);
    if (sensitive) securitySensitive = true;
    normalizedChanges.push(Object.freeze({
      path: safePath,
      content: item.content,
      byteLength: bytes,
      sha256: createHash("sha256").update(item.content, "utf8").digest("hex"),
      securitySensitive: sensitive
    }));
  }

  const canonical = [...normalizedChanges]
    .sort((a, b) => a.path.localeCompare(b.path))
    .map((item) => `${item.path}:${item.sha256}`)
    .join("\n");
  const combinedSha256 = createHash("sha256").update(canonical, "utf8").digest("hex");
  const first = normalizedChanges[0];
  return Object.freeze({
    agentId: profile.id,
    path: first.path,
    content: first.content,
    byteLength: totalBytes,
    sha256: combinedSha256,
    securitySensitive,
    affectedPaths: Object.freeze(normalizedChanges.map((item) => item.path)),
    changes: Object.freeze(normalizedChanges)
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
 *   - QA review approval AND independent passing tests by Lyra (S5, qa_lead)
 *     bound to the exact patch SHA-256 are required.
 *   - Management agents cannot bypass security or QA gates.
 */
export function evaluatePatchPromotion(proposal) {
  if (!proposal || typeof proposal !== "object") {
    throw new TypeError("A valid patch proposal is required.");
  }
  const missing = [];
  const reviews = Array.isArray(proposal.reviews) ? proposal.reviews : [];
  const qaTests = Array.isArray(proposal.testRuns) ? proposal.testRuns : [];
  const proposalSha = proposal.sha256 ?? proposal.combinedSha256 ?? null;

  const rejected = reviews.find((review) => review.decision === "rejected");
  if (rejected || proposal.status === "rejected") {
    return Object.freeze({
      allowed: false,
      status: "rejected",
      missing: [rejected ? `rejected_by:${rejected.reviewerId}` : "proposal_rejected"]
    });
  }
  if (proposal.status === "cancelled") {
    return Object.freeze({ allowed: false, status: "cancelled", missing: ["proposal_cancelled"] });
  }
  if (proposal.status === "promoted") {
    return Object.freeze({ allowed: false, status: "promoted", missing: ["already_promoted"] });
  }
  if (proposal.status === "failed") {
    return Object.freeze({ allowed: false, status: "failed", missing: ["promotion_failed"] });
  }
  if (proposal.status === "changes_requested") {
    missing.push("changes_requested_must_be_resolved");
  }

  const independentApproved = reviews.filter(
    (review) => review.decision === "approved" && review.reviewerId !== proposal.agentId
  );
  if (proposal.securitySensitive) {
    const securityOk = independentApproved.some(
      (review) => review.reviewerId === "S2" && review.role === "security_lead"
    );
    if (!securityOk) missing.push("security_review_required:S2");
  }

  const qaOk = independentApproved.some(
    (review) => review.reviewerId === "S5" && review.role === "qa_lead"
  );
  if (!qaOk) missing.push("qa_review_required:S5");

  let latestLyraRun = null;
  for (const run of qaTests) {
    if (run.runnerId === "S5" && run.runnerId !== proposal.agentId &&
        (!proposalSha || !run.proposalSha256 || run.proposalSha256 === proposalSha)) {
      latestLyraRun = run;
    }
  }
  if (!latestLyraRun || latestLyraRun.passed !== true) {
    missing.push("independent_lyra_passing_tests_required:S5");
  }

  if (missing.length > 0) {
    return Object.freeze({ allowed: false, status: "pending_review", missing });
  }
  return Object.freeze({ allowed: true, status: "verified", missing: [] });
}

function normalizeProposalFromApi(raw) {
  if (!raw || typeof raw !== "object") return null;
  const changes = Array.isArray(raw.changes) ? raw.changes : [];
  const first = changes[0] || { path: raw.primary_path || "", content: "" };
  const reviews = (Array.isArray(raw.reviews) ? raw.reviews : []).map((review) => Object.freeze({
    reviewId: review.review_id,
    reviewerId: review.reviewer_id,
    role: review.role,
    decision: review.decision,
    note: review.note || "",
    proposalVersion: review.proposal_version,
    idempotencyKey: review.idempotency_key,
    auditEventId: review.audit_event_id || null,
    reviewedAt: review.created_at
  }));
  const testRuns = (Array.isArray(raw.test_runs) ? raw.test_runs : []).map((run) => Object.freeze({
    testRunId: run.test_run_id,
    runnerId: run.runner_id,
    role: run.role,
    passed: Boolean(run.passed),
    summary: run.summary || "",
    workspace: run.workspace || null,
    command: run.command || null,
    proposalSha256: run.proposal_sha256 || null,
    proposalVersion: run.proposal_version,
    idempotencyKey: run.idempotency_key,
    auditEventId: run.audit_event_id || null,
    recordedAt: run.created_at
  }));
  return Object.freeze({
    id: raw.proposal_id,
    workdayId: raw.workday_id,
    taskId: raw.task_id || null,
    agentId: raw.agent_id,
    title: raw.title || "",
    description: raw.description || "",
    path: raw.primary_path || first.path,
    content: first.content,
    affectedPaths: Object.freeze(Array.isArray(raw.affected_paths) ? [...raw.affected_paths] : []),
    changes: Object.freeze(changes.map((item) => Object.freeze({ ...item }))),
    sha256: raw.combined_sha256,
    byteLength: raw.byte_length,
    securitySensitive: Boolean(raw.security_sensitive),
    status: raw.status,
    securityReviewStatus: raw.security_review_status,
    qaReviewStatus: raw.qa_review_status,
    promotionStatus: raw.promotion_status,
    promotionAuthorizedBy: raw.promotion_authorized_by || null,
    promotionAuthorizedAt: raw.promotion_authorized_at || null,
    promotionResult: raw.promotion_result || null,
    promotedAt: raw.promoted_at || null,
    assignedReviewers: Object.freeze(Array.isArray(raw.assigned_reviewers) ? [...raw.assigned_reviewers] : []),
    auditRefs: Object.freeze(Array.isArray(raw.audit_refs) ? [...raw.audit_refs] : []),
    reviews: Object.freeze(reviews),
    testRuns: Object.freeze(testRuns),
    promotionAllowed: Boolean(raw.promotion_allowed),
    promotionMissing: Object.freeze(Array.isArray(raw.promotion_missing) ? [...raw.promotion_missing] : []),
    version: raw.version,
    createdAt: raw.created_at,
    updatedAt: raw.updated_at
  });
}

function makeKey(prefix) {
  return `${prefix}_${randomUUID().replace(/-/g, "")}`;
}

function assertAuthorizedActor(actorId, allowedSet, label) {
  if (typeof actorId !== "string" || !allowedSet.has(actorId)) {
    throw new Error(`Actor ${actorId} is not permitted to ${label}.`);
  }
}

/**
 * Durable D1-backed patch review store implementing the isolated-workspace-provider
 * proposalStore contract plus review assignment, separation-of-duties approvals,
 * independent QA verification, fail-closed audit logging, and two-step promotion.
 *
 * No in-memory proposal Map is retained; all state survives restarts and retries.
 */
export function createPatchReviewStore({
  state,
  workdayId,
  audit,
  now = () => new Date()
} = {}) {
  const requiredMethods = [
    "createPatchProposal",
    "listPatchProposals",
    "getLatestPatchProposal",
    "getPatchProposal",
    "assignPatchReviewers",
    "submitPatchReview",
    "recordPatchTestRun",
    "cancelPatchProposal",
    "authorizePatchPromotion",
    "completePatchPromotion"
  ];
  if (!state || requiredMethods.some((method) => typeof state[method] !== "function")) {
    throw new TypeError("A durable Company state client with patch review methods is required.");
  }
  if (typeof workdayId !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(workdayId)) {
    throw new TypeError("A valid workdayId (YYYY-MM-DD) is required.");
  }
  if (typeof audit !== "function") {
    throw new TypeError("A fail-closed backend audit writer is required.");
  }

  async function loadCurrent(proposalId, expectedVersion) {
    const response = await state.getPatchProposal(proposalId);
    const current = normalizeProposalFromApi(response?.proposal);
    if (!current) throw new Error("Patch proposal not found.");
    return { current, version: expectedVersion ?? current.version };
  }

  const emitAudit = (event) => audit({ workdayId, ...event });

  return Object.freeze({
    async create({
      agentId,
      path: relativePath,
      content,
      changes,
      taskId = null,
      title = "",
      description = "",
      idempotencyKey = makeKey("propose")
    }) {
      const validated = validatePatchProposal({ agentId, path: relativePath, content, changes });
      await emitAudit({
        event: "patch_proposed",
        eventId: `patch:${idempotencyKey}:proposed`,
        agentId: validated.agentId,
        taskId,
        path: validated.path,
        affectedPaths: [...validated.affectedPaths],
        sha256: validated.sha256,
        securitySensitive: validated.securitySensitive
      });
      const response = await state.createPatchProposal(workdayId, {
        agent_id: validated.agentId,
        task_id: taskId,
        title: String(title || "").slice(0, 200),
        description: String(description || "").slice(0, 4000),
        changes: validated.changes.map((item) => ({ path: item.path, content: item.content })),
        idempotency_key: idempotencyKey
      });
      return normalizeProposalFromApi(response?.proposal);
    },

    async get(proposalId) {
      const response = await state.getPatchProposal(proposalId);
      return normalizeProposalFromApi(response?.proposal);
    },

    async getLatest({ agentId, path: relativePath }) {
      const safePath = validateRepositoryPath(relativePath);
      const response = await state.getLatestPatchProposal({ agentId, path: safePath, workdayId });
      return normalizeProposalFromApi(response?.proposal);
    },

    async list({ status, agentId, taskId, limit } = {}) {
      const response = await state.listPatchProposals(workdayId, { status, agentId, taskId, limit });
      const items = Array.isArray(response?.proposals) ? response.proposals : [];
      return items.map(normalizeProposalFromApi);
    },

    async assignReviewers({
      proposalId,
      actorId,
      reviewerIds,
      expectedVersion,
      idempotencyKey = makeKey("assign")
    }) {
      assertAuthorizedActor(actorId, ASSIGNER_IDS, "assign patch reviewers");
      const { current, version } = await loadCurrent(proposalId, expectedVersion);
      if (TERMINAL_STATES.has(current.status)) {
        throw new Error(`Cannot assign reviewers to a proposal in terminal state '${current.status}'.`);
      }
      if (!Array.isArray(reviewerIds) || reviewerIds.length < 1) {
        throw new TypeError("At least one reviewer ID is required.");
      }
      const uniqueReviewers = [...new Set(reviewerIds)];
      for (const reviewerId of uniqueReviewers) {
        const profile = getAgentProfile(reviewerId);
        if (!REVIEW_ROLES.has(profile.role)) {
          throw new Error(`Agent ${reviewerId} is not permitted to review patches.`);
        }
        if (profile.id === current.agentId) {
          throw new Error("Self-review assignment is forbidden.");
        }
      }
      await emitAudit({
        event: "patch_review_assigned",
        eventId: `patch:${proposalId}:assign:${idempotencyKey}`,
        agentId: actorId,
        proposalId,
        reviewerIds: uniqueReviewers
      });
      const response = await state.assignPatchReviewers(proposalId, {
        actor_id: actorId,
        reviewer_ids: uniqueReviewers,
        expected_version: version,
        idempotency_key: idempotencyKey
      });
      return normalizeProposalFromApi(response?.proposal);
    },

    async review({
      proposalId,
      reviewerId,
      decision,
      note = "",
      expectedVersion,
      idempotencyKey = makeKey("rev")
    }) {
      const reviewer = getAgentProfile(reviewerId);
      if (!["approved", "rejected", "changes_requested"].includes(decision)) {
        throw new TypeError("Review decision must be 'approved', 'rejected', or 'changes_requested'.");
      }
      const { current, version } = await loadCurrent(proposalId, expectedVersion);
      if (reviewer.id === current.agentId) {
        throw new Error("Self-approval is forbidden: an agent cannot review its own patch.");
      }
      if (!REVIEW_ROLES.has(reviewer.role)) {
        throw new Error(`Agent ${reviewer.name} (${reviewer.id}) is not permitted to submit patch reviews.`);
      }
      if (TERMINAL_STATES.has(current.status)) {
        throw new Error(`Cannot review a proposal in terminal state '${current.status}'.`);
      }
      await emitAudit({
        event: reviewer.id === "S2" ? "patch_security_reviewed" : "patch_reviewed",
        eventId: `patch:${proposalId}:review:${reviewer.id}:${idempotencyKey}`,
        agentId: reviewer.id,
        proposalId,
        path: current.path,
        decision,
        role: reviewer.role
      });
      const response = await state.submitPatchReview(proposalId, {
        reviewer_id: reviewer.id,
        decision,
        note: String(note || "").slice(0, 1000),
        expected_version: version,
        idempotency_key: idempotencyKey
      });
      return normalizeProposalFromApi(response?.proposal);
    },

    async recordTestResult({
      proposalId,
      runnerId,
      passed,
      summary = "",
      workspace = null,
      command = null,
      expectedVersion,
      idempotencyKey = makeKey("test")
    }) {
      const runner = getAgentProfile(runnerId);
      if (!runner.allowedTools.includes("repository.run_tests")) {
        throw new Error(`Agent ${runner.name} (${runner.id}) is not permitted to record test runs.`);
      }
      const { current, version } = await loadCurrent(proposalId, expectedVersion);
      if (runner.id === current.agentId) {
        throw new Error("Independent test verification is required before promotion.");
      }
      if (TERMINAL_STATES.has(current.status)) {
        throw new Error(`Cannot record tests on a proposal in terminal state '${current.status}'.`);
      }
      await emitAudit({
        event: runner.id === "S5" ? "patch_qa_verified" : "patch_test_recorded",
        eventId: `patch:${proposalId}:test:${runner.id}:${idempotencyKey}`,
        agentId: runner.id,
        proposalId,
        path: current.path,
        passed: Boolean(passed),
        proposalSha256: current.sha256
      });
      const response = await state.recordPatchTestRun(proposalId, {
        runner_id: runner.id,
        passed: Boolean(passed),
        summary: String(summary || "").slice(0, 1000),
        ...(workspace !== null ? { workspace } : {}),
        ...(command !== null ? { command } : {}),
        proposal_sha256: current.sha256,
        expected_version: version,
        idempotency_key: idempotencyKey
      });
      return normalizeProposalFromApi(response?.proposal);
    },

    async cancel({
      proposalId,
      actorId,
      reason = "",
      expectedVersion,
      idempotencyKey = makeKey("cancel")
    }) {
      const { current, version } = await loadCurrent(proposalId, expectedVersion);
      const canCancel = actorId === current.agentId || actorId === "Tod" || actorId === "M1" || actorId === "M2";
      if (!canCancel) {
        throw new Error(`Actor ${actorId} is not permitted to cancel this patch proposal.`);
      }
      await emitAudit({
        event: "patch_cancelled",
        eventId: `patch:${proposalId}:cancel:${idempotencyKey}`,
        agentId: actorId,
        proposalId,
        reason: String(reason || "").slice(0, 1000)
      });
      const response = await state.cancelPatchProposal(proposalId, {
        actor_id: actorId,
        reason: String(reason || "").slice(0, 1000),
        expected_version: version,
        idempotency_key: idempotencyKey
      });
      return normalizeProposalFromApi(response?.proposal);
    },

    async authorizePromotion({
      proposalId,
      actorId = "Tod",
      promoter,
      expectedVersion,
      idempotencyKey = makeKey("promote")
    }) {
      assertAuthorizedActor(actorId, PROMOTER_IDS, "authorize patch promotion");
      if (typeof promoter !== "function") {
        throw new TypeError("A controlled promotion handler is required.");
      }
      const { current, version } = await loadCurrent(proposalId, expectedVersion);
      if (actorId === current.agentId) {
        throw new Error("Proposing agent cannot authorize promotion of its own patch.");
      }
      const check = evaluatePatchPromotion(current);
      if (!check.allowed || current.status !== "verified") {
        throw new Error(`Patch ${proposalId} cannot be promoted: ${check.missing.join(", ") || `status_${current.status}`}.`);
      }
      // Fail closed: external audit must succeed before durable promotion authorization.
      await emitAudit({
        event: "patch_promotion_authorized",
        eventId: `patch:${proposalId}:promote_auth:${idempotencyKey}`,
        agentId: actorId,
        proposalId,
        path: current.path,
        sha256: current.sha256
      });
      const authorizedResp = await state.authorizePatchPromotion(proposalId, {
        actor_id: actorId,
        expected_version: version,
        idempotency_key: idempotencyKey
      });
      const authorized = normalizeProposalFromApi(authorizedResp?.proposal);

      let promotionResult;
      try {
        promotionResult = await promoter(authorized);
      } catch (error) {
        await emitAudit({
          event: "patch_promotion_failed",
          eventId: `patch:${proposalId}:promote_failed:${idempotencyKey}`,
          agentId: actorId,
          proposalId,
          error: String(error?.message || "Promotion failed.").slice(0, 500)
        }).catch(() => {});
        await state.completePatchPromotion(proposalId, {
          actor_id: actorId,
          outcome: "failed",
          result: { error: String(error?.message || "Promotion failed.").slice(0, 500), at: now().toISOString() },
          expected_version: authorized.version,
          idempotency_key: idempotencyKey
        });
        throw error;
      }

      await emitAudit({
        event: "patch_promoted",
        eventId: `patch:${proposalId}:promoted:${idempotencyKey}`,
        agentId: actorId,
        proposalId,
        path: current.path,
        sha256: current.sha256
      });
      const completedResp = await state.completePatchPromotion(proposalId, {
        actor_id: actorId,
        outcome: "promoted",
        result: promotionResult && typeof promotionResult === "object" ? promotionResult : { applied: true },
        expected_version: authorized.version,
        idempotency_key: idempotencyKey
      });
      return Object.freeze({
        proposal: normalizeProposalFromApi(completedResp?.proposal),
        promotionResult
      });
    }
  });
}
