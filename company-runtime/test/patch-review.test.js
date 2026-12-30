import test from "node:test";
import assert from "node:assert/strict";
import {
  createPatchReviewStore,
  evaluatePatchPromotion,
  isSecuritySensitivePath,
  scanPatchForSecrets,
  summarizeDiff,
  validatePatchProposal
} from "../src/patch-review.js";

test("rejects patches containing secrets, binary bytes, forbidden paths, or unauthorized roles", () => {
  assert.equal(scanPatchForSecrets("const key = 'AIzaSyA12345678901234567890';").includes("gemini_key"), true);
  assert.equal(scanPatchForSecrets("ghp_1234567890abcdefghij1234567890").includes("github_token"), true);
  assert.equal(scanPatchForSecrets("sk-proj-1234567890abcdefghij").includes("api_key_token"), true);

  assert.throws(
    () => validatePatchProposal({ agentId: "J1", path: "src/app.js", content: "const t = 'ghp_1234567890abcdefghij1234567890';" }),
    /secret pattern/
  );
  assert.throws(
    () => validatePatchProposal({ agentId: "J1", path: "src/bin.dat", content: "abc\0def" }),
    /Binary content/
  );
  assert.throws(
    () => validatePatchProposal({ agentId: "J1", path: "../escape.js", content: "ok" }),
    /forbidden segment/
  );
  // Security lead (S2) and QA lead (S5) and management (M1) cannot propose patches
  assert.throws(
    () => validatePatchProposal({ agentId: "S2", path: "src/a.js", content: "ok" }),
    /not permitted to propose patches/
  );
  assert.throws(
    () => validatePatchProposal({ agentId: "S5", path: "src/a.js", content: "ok" }),
    /not permitted to propose patches/
  );
  assert.throws(
    () => validatePatchProposal({ agentId: "M1", path: "src/a.js", content: "ok" }),
    /not permitted to propose patches/
  );
});

test("detects security-sensitive paths and summarizes diffs", () => {
  assert.equal(isSecuritySensitivePath("company_state.js"), true);
  assert.equal(isSecuritySensitivePath("auth/session.js"), true);
  assert.equal(isSecuritySensitivePath("migrations/0008_company_task_retries.sql"), true);
  assert.equal(isSecuritySensitivePath("company-runtime/src/patch-review.js"), true);
  assert.equal(isSecuritySensitivePath("docs/notes.md"), false);

  const summary = summarizeDiff("a\nb\nc", "a\nb2\nc\nd");
  assert.equal(summary.addedLines, 2);
  assert.equal(summary.removedLines, 1);
});

test("enforces separation of duties: no self-approval, Kael required for security paths, Lyra and tests required to promote", async () => {
  const audits = [];
  const store = createPatchReviewStore({
    audit: async (event) => { audits.push(event); }
  });

  const proposal = await store.create({
    agentId: "J1",
    taskId: "task-sec-1",
    path: "company_state.js",
    content: "export const ok = true;\n"
  });
  assert.equal(proposal.securitySensitive, true);
  assert.equal(proposal.status, "pending_review");
  assert.ok(audits.some((e) => e.event === "patch_proposed" && e.agentId === "J1"));

  // Self-approval blocked
  await assert.rejects(
    () => store.review({ proposalId: proposal.id, reviewerId: "J1", decision: "approved" }),
    /Self-approval is forbidden/
  );
  // Self-verified tests blocked
  await assert.rejects(
    () => store.recordTestResult({ proposalId: proposal.id, runnerId: "J1", passed: true }),
    /Independent test verification/
  );

  // QA approves, but security review + tests still missing
  const afterQa = await store.review({ proposalId: proposal.id, reviewerId: "S5", decision: "approved", note: "Looks good." });
  assert.equal(afterQa.status, "pending_review");
  assert.ok(afterQa.promotionMissing.includes("security_review_required:S2"));
  assert.ok(afterQa.promotionMissing.includes("independent_passing_sandbox_tests_required"));

  // Security approves, still needs passing tests
  await store.review({ proposalId: proposal.id, reviewerId: "S2", decision: "approved", note: "No auth issues." });
  await assert.rejects(
    () => store.authorizePromotion({ proposalId: proposal.id, promoter: async () => ({ promoted: true }) }),
    /independent_passing_sandbox_tests_required/
  );

  // Passing independent test recorded -> promotion allowed
  await store.recordTestResult({ proposalId: proposal.id, runnerId: "S5", passed: true, summary: "All checks green." });
  let promotedPayload = null;
  const promoted = await store.authorizePromotion({
    proposalId: proposal.id,
    promoter: async (p) => { promotedPayload = p; return { applied: true }; }
  });
  assert.equal(promoted.promotionResult.applied, true);
  assert.equal(promotedPayload.path, "company_state.js");

  // Rejection blocks promotion permanently
  const rejectedProp = await store.create({
    agentId: "J2",
    path: "docs/guide.md",
    content: "# Guide\n"
  });
  await store.review({ proposalId: rejectedProp.id, reviewerId: "S5", decision: "rejected", note: "Missing details." });
  const evalRejected = evaluatePatchPromotion(await store.getLatest({ agentId: "J2", path: "docs/guide.md" }));
  assert.equal(evalRejected.allowed, false);
  assert.equal(evalRejected.status, "rejected");
});
