import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { handleCompanyStateRequest } from "../../company_state.js";
import { createCompanyStateClient } from "../src/state-client.js";
import {
  createPatchReviewStore,
  evaluatePatchPromotion,
  isSecuritySensitivePath,
  scanPatchForSecrets,
  summarizeDiff,
  validatePatchProposal
} from "../src/patch-review.js";

const TOKEN = "isolated-patch-review-token";
const WORKDAY_ID = "2026-12-29";

function createSqliteHarness() {
  const sqlite = new DatabaseSync(":memory:");
  for (const file of [
    "0004_company_runtime.sql",
    "0005_company_runtime_jobs.sql",
    "0006_company_shutdown_recovery.sql",
    "0007_company_tasks.sql",
    "0008_company_task_retries.sql",
    "0009_company_patch_reviews.sql",
    "0013_company_breaks.sql"
  ]) {
    sqlite.exec(readFileSync(new URL(`../../migrations/${file}`, import.meta.url), "utf8"));
  }
  sqlite.prepare("INSERT INTO company_workdays (workday_id, decision, reason, status) VALUES (?, 'approved', 'test', 'active')").run(WORKDAY_ID);
  const statementValues = new WeakMap();
  const db = {
    prepare(sql) {
      let values = [];
      const stmt = {
        sql,
        bind(...args) {
          values = args;
          statementValues.set(stmt, args);
          return stmt;
        },
        async first() { return sqlite.prepare(sql).get(...values) ?? null; },
        async all() { return { results: sqlite.prepare(sql).all(...values) }; },
        async run() { return { meta: { changes: Number(sqlite.prepare(sql).run(...values).changes) } }; }
      };
      return stmt;
    },
    async batch(statements) {
      sqlite.exec("BEGIN IMMEDIATE");
      try {
        const results = statements.map((statement) => {
          const result = sqlite.prepare(statement.sql).run(...(statementValues.get(statement) || []));
          return { meta: { changes: Number(result.changes) } };
        });
        sqlite.exec("COMMIT");
        return results;
      } catch (error) {
        sqlite.exec("ROLLBACK");
        throw error;
      }
    },
    close() { sqlite.close(); }
  };

  const state = createCompanyStateClient({
    baseUrl: "https://pond.test",
    token: TOKEN,
    fetchImpl: async (url, options) => {
      const request = new Request(url, options);
      return handleCompanyStateRequest(request, { DB: db, COMPANY_STATE_API_TOKEN: TOKEN }, new URL(request.url));
    }
  });
  return { db, state };
}

test("rejects patches containing secrets, binary bytes, forbidden paths, duplicate paths, or unauthorized roles", () => {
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
  assert.throws(
    () => validatePatchProposal({
      agentId: "J1",
      changes: [
        { path: "docs/a.md", content: "one" },
        { path: "docs/a.md", content: "two" }
      ]
    }),
    /Duplicate file path/
  );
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
  assert.equal(isSecuritySensitivePath("migrations/0009_company_patch_reviews.sql"), true);
  assert.equal(isSecuritySensitivePath("company-runtime/src/patch-review.js"), true);
  assert.equal(isSecuritySensitivePath("docs/notes.md"), false);

  const summary = summarizeDiff("a\nb\nc", "a\nb2\nc\nd");
  assert.equal(summary.addedLines, 2);
  assert.equal(summary.removedLines, 1);
});

test("createPatchReviewStore requires durable state client, valid workdayId, and fail-closed audit writer", () => {
  assert.throws(() => createPatchReviewStore({}), /durable Company state client/);
  assert.throws(() => createPatchReviewStore({ state: {}, workdayId: "2026-12-29", audit: async () => {} }), /durable Company state client/);
  const { db, state } = createSqliteHarness();
  try {
    assert.throws(() => createPatchReviewStore({ state, workdayId: "bad-date", audit: async () => {} }), /workdayId/);
    assert.throws(() => createPatchReviewStore({ state, workdayId: WORKDAY_ID }), /audit writer/);
  } finally { db.close(); }
});

test("persistent patch review survives store reconstruction, enforces separation of duties, and fails closed on audit failure", async () => {
  const { db, state } = createSqliteHarness();
  try {
    const audits = [];
    const store1 = createPatchReviewStore({
      state,
      workdayId: WORKDAY_ID,
      audit: async (event) => { audits.push(event); }
    });

    const created = await store1.create({
      agentId: "J1",
      title: "Guard company_state.js",
      description: "Adds check.",
      path: "company_state.js",
      content: "export const ok = true;\n"
    });
    assert.equal(created.securitySensitive, true);
    assert.equal(created.status, "proposed");
    assert.ok(audits.some((e) => e.event === "patch_proposed" && e.agentId === "J1"));

    // Simulate process restart by constructing a brand-new store instance.
    const store2 = createPatchReviewStore({
      state,
      workdayId: WORKDAY_ID,
      audit: async (event) => { audits.push(event); }
    });
    const recovered = await store2.get(created.id);
    assert.equal(recovered.id, created.id);
    assert.equal(recovered.sha256, created.sha256);

    // Self-approval & self-test blocked.
    await assert.rejects(
      () => store2.review({ proposalId: created.id, reviewerId: "J1", decision: "approved" }),
      /Self-approval is forbidden/
    );
    await assert.rejects(
      () => store2.recordTestResult({ proposalId: created.id, runnerId: "J1", passed: true }),
      /Independent test verification/
    );

    // Junior agent cannot approve or assign reviewers.
    await assert.rejects(
      () => store2.review({ proposalId: created.id, reviewerId: "J2", decision: "approved" }),
      /not permitted to submit patch reviews/
    );
    await assert.rejects(
      () => store2.assignReviewers({ proposalId: created.id, actorId: "J2", reviewerIds: ["S2", "S5"] }),
      /not permitted to assign patch reviewers/
    );

    await store2.assignReviewers({ proposalId: created.id, actorId: "M2", reviewerIds: ["S2", "S5"] });
    const afterQa = await store2.review({ proposalId: created.id, reviewerId: "S5", decision: "approved", note: "QA looks good." });
    assert.equal(afterQa.status, "pending_review");
    assert.ok(afterQa.promotionMissing.includes("security_review_required:S2"));
    assert.ok(afterQa.promotionMissing.includes("independent_lyra_passing_tests_required:S5"));

    const afterSec = await store2.review({ proposalId: created.id, reviewerId: "S2", decision: "approved", note: "No security issues." });
    assert.equal(afterSec.status, "approved");

    // Passing tests from S5 verify the patch.
    await assert.rejects(
      () => store2.authorizePromotion({ proposalId: created.id, actorId: "Tod", promoter: async () => ({ promoted: true }) }),
      /independent_lyra_passing_tests_required:S5/
    );
    const verified = await store2.recordTestResult({
      proposalId: created.id,
      runnerId: "S5",
      passed: true,
      workspace: "company-runtime",
      command: "npm test",
      summary: "All checks green."
    });
    assert.equal(verified.status, "verified");

    // External audit failure fails closed before authorizing or calling promoter.
    let promoterCalled = false;
    const failingAuditStore = createPatchReviewStore({
      state,
      workdayId: WORKDAY_ID,
      audit: async () => { throw new Error("audit archive offline"); }
    });
    await assert.rejects(
      () => failingAuditStore.authorizePromotion({
        proposalId: created.id,
        actorId: "Tod",
        promoter: async () => { promoterCalled = true; return { applied: true }; }
      }),
      /audit archive offline/
    );
    assert.equal(promoterCalled, false);
    assert.equal((await store2.get(created.id)).promotionStatus, "not_promoted");

    // Valid promotion completes durably.
    let promotedPayload = null;
    const promoted = await store2.authorizePromotion({
      proposalId: created.id,
      actorId: "Tod",
      promoter: async (proposal) => { promotedPayload = proposal; return { applied: true }; }
    });
    assert.equal(promoted.proposal.status, "promoted");
    assert.equal(promoted.proposal.promotionStatus, "promoted");
    assert.equal(promotedPayload.path, "company_state.js");

    // Promotion handler failure marks proposal as failed durably and blocks retry.
    let failingProp = await store2.create({ agentId: "J2", path: "docs/fail.md", content: "# Fail\n" });
    failingProp = await store2.review({ proposalId: failingProp.id, reviewerId: "S5", decision: "approved" });
    await store2.recordTestResult({ proposalId: failingProp.id, runnerId: "S5", passed: true });
    await assert.rejects(
      () => store2.authorizePromotion({
        proposalId: failingProp.id,
        actorId: "Tod",
        promoter: async () => { throw new Error("merge conflict"); }
      }),
      /merge conflict/
    );
    const afterFailure = await store2.get(failingProp.id);
    assert.equal(afterFailure.status, "failed");
    assert.equal(afterFailure.promotionStatus, "failed");
    assert.equal(evaluatePatchPromotion(afterFailure).allowed, false);
    assert.ok(audits.some((e) => e.event === "patch_promotion_failed"));
    assert.ok(audits.some((e) => e.event === "patch_promoted"));
    assert.ok(audits.some((e) => e.event === "patch_security_reviewed"));
    assert.ok(audits.some((e) => e.event === "patch_qa_verified"));
  } finally { db.close(); }
});
