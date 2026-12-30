# The Pond — Production Readiness Audit

**Audit date:** 2026-12-30  
**Audited branch:** `company-runtime-integration`  
**Audited commit:** `ffd051cdab942b671aa16160192c0cf7d597559c`  
**Overall result:** **NO-GO for production activation**  
**Scope:** Static review of the committed runtime, D1 migrations, workflows, and GitHub branch metadata. No production service, production D1 database, Render environment, or live Gemini request was accessed or changed.

## Executive summary

The development branch has a substantial tested foundation. Both Company CI workflows passed on the audited commit:

- [Company Runtime Tests — run 52668946720](https://github.com/afcreeper/FroggyAI/actions/runs/52668946720)
- [Company state API tests — run 52668946774](https://github.com/afcreeper/FroggyAI/actions/runs/52668946774)

Those results establish that the configured automated tests pass. They do **not** establish that production dependencies are provisioned, that the worker is safe under lease loss, or that agents can execute against durable isolated workspaces.

Do not activate agents or deploy this revision until the P0/P1 findings below are addressed and the external configuration is independently verified.

## Findings

### P0 — Shutdown review job lease loss is not fenced through execution

**Evidence:** `company-runtime/src/worker.js`

- `withLeaseHeartbeat()` logs a failed renewal but does not mark the lease lost, abort the work, or make the operation fail.
- `processReviewJob()` calls `runShutdownSequence()` without passing an `assertLease` callback.
- `runShutdownSequence()` has a default no-op lease assertion, so its apparent lease checks do not protect this worker path.
- `completeRuntimeJob()` checks the worker ID and running status, but not that the lease is still unexpired.

**Risk:** A worker that loses its lease can continue shutdown side effects while another worker has reclaimed the job. State transitions are partly idempotent, but that does not replace fencing.

**Required remediation:**
1. Make heartbeat renewal failure permanently mark the lease as lost and abort the operation.
2. Pass a lease assertion into every shutdown operation and check it before each durable side effect.
3. Require an unexpired lease in job completion/rescheduling, using a trusted current timestamp.
4. Add tests simulating lease loss before and during shutdown, including two workers contending for one job.

### P1 — Patch review data is process-local and is not production durable

**Evidence:** `company-runtime/src/patch-review.js`

- `createPatchReviewStore()` stores proposals in a JavaScript `Map`.
- Its audit callback defaults to a no-op.
- `recordTestResult()` mutates review state without writing an audit event.
- `authorizePromotion()` does not write a promotion audit event.
- A Render restart loses all proposals, reviews, and recorded test results.

**Risk:** A review or promotion decision cannot be relied on across restarts, and some important review actions are not audited.

**Required remediation:**
1. Implement a durable proposal/review/test-result store with transactional state changes.
2. Require an audit writer in production mode; do not silently default to a no-op.
3. Audit test-result recording and promotion authorization before reporting success.
4. Make review and promotion operations idempotent and concurrency-safe.
5. Add restart, duplicate-request, and audit-failure tests.

### P1 — The logs branch is not protected, and the adapter is not a proven atomic CAS

**Evidence:** `company-runtime/src/github-logs-storage-adapter.js`, `company-runtime/src/logs-branch-writer.js`, GitHub branch metadata.

- The adapter uses GitHub Contents API create/update operations with a blob SHA.
- This is optimistic concurrency, not a documented cross-process atomic compare-and-swap guarantee for this append workflow.
- GitHub reports the `logs` branch as **not protected** (`protected: false`).
- The development branch is also reported as not protected.
- The runtime still needs a backend-only least-privilege GitHub App/client; the adapter alone does not provide credentials or enforce GitHub-side permissions.

**Risk:** Concurrent writers and users or tokens with broader repository access may be able to race, overwrite, or alter archived records. A code-level branch-name restriction is not an access-control boundary.

**Required remediation:**
1. Configure GitHub-side branch rules preventing force-pushes and deletion, and restrict who can write.
2. Provision a dedicated backend GitHub App/token with the minimum required repository permission and operational restrictions.
3. Replace or formally validate the storage protocol for cross-process append concurrency; test concurrent creation and updates against the actual chosen backend.
4. Keep audit writes fail-closed and verify that the worker cannot start agent execution without the protected audit adapter.

### P1 — Real agent execution is not composed into the deployed worker entry point

**Evidence:** `company-runtime/src/worker.js`, `company-runtime/src/agent-execution-service.js`, `company-runtime/src/isolated-workspace-provider.js`.

- The worker accepts an injected `executionService`, but the executable entry point calls `runCompanyWorker()` without constructing or injecting one.
- The worker therefore logs that task execution is disabled when started normally.
- The workspace provider requires externally provisioned per-agent roots, a proposal store, and a sandbox runner.
- No production provisioning/composition adapter for those dependencies is present in the inspected runtime.

**Risk:** A running background worker does not imply that agents can execute real tasks. Enabling task polling without these trusted dependencies would be unsafe.

**Required remediation:**
1. Build an explicit production composition root that validates all required dependencies before enabling task execution.
2. Provision isolated workspaces with OS/container boundaries and separate writable areas per agent.
3. Provision the durable proposal store and a sandbox runner with resource, network, filesystem, and timeout restrictions.
4. Refuse agent execution at startup if any required dependency or audit writer is absent.
5. Add an end-to-end integration test using the actual adapters in a disposable environment.

### P1 — Company Console uses a shared workflow bearer token, not FroggyAI user authentication

**Evidence:** `company-runtime/src/server.js`, `web/assets/company.js`.

- Console API access is authenticated with `COMPANY_WORKFLOW_TOKEN`.
- This is a shared service credential, not an individual FroggyAI user session or role-based user identity.
- The Console's session-scoped token handling reduces persistence, but does not provide user-level authorization, revocation, or audit attribution.

**Risk:** Anyone who obtains the shared token can act with the same permissions as every other token holder. It is not suitable as the final user-facing authentication model.

**Required remediation:**
1. Integrate the Console with FroggyAI's existing authenticated session system or a dedicated identity-aware gateway.
2. Separate read-only Console access from privileged control actions.
3. Add user identity and role checks server-side, plus CSRF/origin protections appropriate to the final hosting arrangement.
4. Keep service-to-service credentials separate from browser user credentials.

### P1 — Production D1 migration state is unverified

**Evidence:** `migrations/0004_company_runtime.sql` through `0008_company_task_retries.sql`.

- The branch contains migrations for workdays, agents, events, runtime jobs, shutdown recovery, tasks, and retry scheduling.
- Repository tests exercise the migration-backed SQLite state API.
- No production D1 migration history or schema was inspected during this audit.

**Risk:** The source migration sequence may be correct while the production database is missing migrations, has drift, or contains conflicting schema state.

**Required remediation:**
1. In a separately approved read-only inspection, verify the production D1 migration history and schema.
2. Compare actual production schema with migrations 0001–0008.
3. Prepare a backup/restore and migration rollback/recovery plan.
4. Apply migrations only after explicit approval; this audit did not apply any migration.

### P2 — Documentation contains stale deployment-status statements

**Evidence:** `company-runtime/README.md`.

The README contains older sections that say the wake endpoint is not connected or that shutdown/worker functionality is not implemented, while later sections describe those features as implemented. This makes it difficult to determine the actual readiness boundary.

**Required remediation:** Consolidate the README into one current status matrix, distinguish implemented/tested from provisioned/activated, and remove contradictory historical status text while retaining useful API contracts.

## Remediation update — 2026-12-30

The first P0 remediation has been implemented on this development branch:

- `withLeaseHeartbeat()` now treats any failed or rejected renewal as permanent lease loss for that operation, stops further renewals, and throws through its lease assertion.
- The shutdown orchestrator receives that assertion and checks it before durable shutdown side effects, including after Tod's decision.
- The D1 job-completion endpoint now requires the job lease to remain unexpired at completion/rescheduling time. The state client sends the completion timestamp.
- Tests cover heartbeat renewal failure, refusal to continue shutdown after lease loss, and rejection of completion by an expired lease owner.

The implementation commit `49d9833963789ef17cfafe652ab00a2ec073d9f8` passed [Company Runtime Tests](https://github.com/afcreeper/FroggyAI/actions/runs/52670793467), and the state API lease-expiry test passed in [run 52670754090](https://github.com/afcreeper/FroggyAI/actions/runs/52670754090). A further test-stabilization commit `3233a164f8882945cab7e0bb03c94e9b98dc23a8` has a new runtime CI run queued: [run 52670843198](https://github.com/afcreeper/FroggyAI/actions/runs/52670843198).

**Important limitation:** this fences worker continuation and final job completion, but it does not yet provide a D1 transaction-level job-lease token on every individual workday/agent mutation. Treat the P0 as improved but not fully closed until side effects themselves are fenced against a concurrent lease reclaim.

No production deployment, D1 migration, Render configuration change, or agent activation was performed.

## Readiness matrix

| Area | Audit result | Notes |
|---|---|---|
| Unit/integration CI | PASS | Both Company workflows passed on audited commit. |
| Workday state and migrations | PARTIAL | Local migration-backed tests exist; production D1 is unverified. |
| Wake/shutdown orchestration | PARTIAL | Core logic exists; shutdown job lease fencing is incomplete. |
| Task planning and queue | PARTIAL | Durable task queue exists; production agent executor is not wired. |
| Patch review | BLOCKED | In-memory state and incomplete audit coverage. |
| Workspace isolation | NOT PROVISIONED | Provider is an adapter; OS/container isolation is external. |
| Sandboxed tests | NOT PROVISIONED | Trusted sandbox runner is injected, not supplied by runtime. |
| Logs archive | BLOCKED | Logs branch unprotected; storage concurrency guarantee not established. |
| Console authentication | PARTIAL | Shared bearer token, not FroggyAI user authentication. |
| Production Render/D1 configuration | UNVERIFIED | No production configuration or data was accessed. |

## Required order before activation

1. Fix shutdown job lease fencing (P0).
2. Implement durable patch/review storage and complete fail-closed audit coverage.
3. Establish protected logs-branch access and a verified concurrent append protocol.
4. Build and test the production execution composition root, isolated workspaces, and sandbox runner.
5. Integrate user-aware Company Console authentication.
6. Verify production D1 schema/migration history using an approved read-only procedure.
7. Update the README status matrix and run the complete CI suite.
8. Conduct a final deployment review. Deployment, migrations, environment changes, and agent activation each require separate explicit authorization.

## Scope and limitations

This is a source/configuration audit of the audited branch commit and GitHub branch metadata. It is not a penetration test, production D1 inspection, live Render verification, live Gemini validation, or validation of an actual sandbox or GitHub App. No secrets were requested or exposed. No production systems were changed.
