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

**Important limitation (superseded below):** this first remediation fenced worker continuation and final job completion, but did not yet provide a D1 transaction-level job-lease check on every individual workday/agent mutation.

## Remediation update — Transaction-level lease fencing (closed on branch)

The remaining P0 gap has been closed on `company-runtime-integration`:

### Original race condition
Between a worker's JavaScript `assertLease()` check and the corresponding D1 HTTP mutation, the worker's lease could expire or be reclaimed by another worker. Previously, `PATCH /api/company/state/workdays/:id` (`shutdown_started: true` and `status: 'shutdown'`), `PUT /api/company/state/workdays/:id/agents/:agent_id` (`status: 'idle'`), and shutdown `POST /api/company/state/workdays/:id/events` did not verify `company_runtime_jobs` lease ownership in SQL. Final workday shutdown also performed its `SELECT COUNT(*)` idle check in a separate query before `UPDATE company_workdays`.

### Implemented atomic fencing mechanism
1. **Single-statement SQL fencing in `company_state.js`:** every shutdown mutation embeds an `EXISTS (SELECT 1 FROM company_runtime_jobs j ...)` predicate directly inside its `UPDATE` or `INSERT ... SELECT` statement, verifying atomically:
   - `j.job_id = ?`
   - `j.workday_id = <target row workday_id>` (prevents cross-workday reuse)
   - `j.job_type = 'shutdown_review'`
   - `j.status = 'running'`
   - `j.worker_id = ?`
   - `j.lease_until > ?` (strict millisecond-precision UTC ISO comparison; exact boundary is rejected)
   - `j.attempts = ?` (monotonic fencing token `lease_attempt`, blocking ABA reclamation by a stale execution sharing the same `worker_id`)
2. **No stale idempotency leaks:** when an atomic mutation returns `changes === 0`, `company_state.js` checks `hasLiveShutdownLease()` *before* returning any idempotent `200` (`already_shutting_down`, `already_idle`, `already_shutdown`, or `stored: true`). A stale worker always receives HTTP `409`.
3. **Atomic final-shutdown preconditions:** `status: 'shutdown'` now checks `NOT EXISTS (SELECT 1 FROM company_agents ... status <> 'idle')`, `shutdown_started_at IS NOT NULL`, `version = expected`, and the live `shutdown_review` job lease inside one SQL `UPDATE`.
4. **Atomic reverse-order agent transition preconditions:** `status: 'idle'` now verifies `company_workdays.status = 'active' AND shutdown_started_at IS NOT NULL`, reverse sequence ordering, and the live job lease inside one SQL `UPDATE`.
5. **Runtime propagation without weakening wake-up:**
   - `company-runtime/src/state-client.js` forwards `job_id`, `worker_id`, `lease_attempt`, and optional `now` only when a lease object is provided (omitting `now` on shutdown state mutations by default so Cloudflare Worker evaluates fresh server time). Wake-up calls (`waking` / `status: 'active'`) omit shutdown lease fields and remain unaffected.
   - `company-runtime/src/shutdown-orchestrator.js` requires a claimed `{ jobId, workerId }` lease and attaches it to every shutdown mutation while retaining `assertLease()` checks as defense in depth.
   - `company-runtime/src/worker.js` propagates `job.attempts` as `leaseAttempt` through `withLeaseHeartbeat`, `runShutdownSequence`, and `completeJob`.
   - `company-runtime/src/server.js` `POST /api/company/shutdown` checks pre-conditions, acquires a real `shutdown-review:<workdayId>` lease via guarded targeted claim (`job_id` + `include_not_due`, never stealing a live lease), returns `409` if another worker owns the job, runs under `withLeaseHeartbeat`, and completes/reschedules the job afterward.

### Protected mutations
- `PATCH /api/company/state/workdays/:id` with `shutdown_started: true`
- `POST /api/company/state/workdays/:id/events` for `tod_shutdown_announcement` and `shutdown_sequence_completed` (and any event passing lease fields)
- `PUT /api/company/state/workdays/:id/agents/:agent_id` with `status: 'idle'`
- `PATCH /api/company/state/workdays/:id` with `status: 'shutdown'`
- `POST /api/company/state/jobs/:job_id/renew` (owner, `status = 'running'`, `lease_until > now`, optional `lease_attempt`)
- `POST /api/company/state/jobs/:job_id/complete` (complete or reschedule; owner, `status = 'running'`, `lease_until > now`, optional `lease_attempt`)

### SQL atomicity guarantees
SQLite and Cloudflare D1 serialize write transactions against a single writer per database. Because every protected mutation executes its lease check, state preconditions, and write in a **single SQL statement**, no concurrent claim, expiry update, or competing worker mutation can interleave between the ownership check and the write.

### Verification tests (all executed locally; CI run linked in PR/report)
- `company_state.sqlite.test.js` (real SQLite + migrations `0004`–`0008`):
  - Full 7-step adversarial race (Worker A claims → expires → Worker B reclaims → Worker A attempts shutdown intent, announcement event, agent idle transition, final shutdown, completion event, job renew, job complete/reschedule → all `409`; Worker B succeeds).
  - Stale Worker A retrying already-set `shutdown_started_at`, already-idle agent, or already-shutdown workday still receives `409` (no idempotent `200` leak).
  - Lease expiring at exact boundary (`lease_until === now`) or past expiry before any reclaim is rejected `409`.
  - Monotonic `lease_attempt` rejects ABA reclaim sharing the same `worker_id`.
  - Wrong-workday lease rejected `409`.
  - Final shutdown atomically rejects while any agent remains active even with a valid lease.
  - Targeted `include_not_due` claim acquires pending early job and never steals a live lease.
  - Wake-up flow succeeds without any shutdown job lease.
  - Repeated valid calls by the live owner remain idempotent (`already_shutting_down`, `already_idle`, `already_shutdown`).
- `company_state.test.js`: missing/malformed `job_id`, `worker_id`, `lease_attempt` rejected `400` before D1 access; `fakeJobDatabase` updated to enforce `lease_until > now` and `attempts`.
- `company-runtime/test/state-client.test.js`: verifies lease fields are serialized only on shutdown/job calls and omitted on wake-up calls.
- `company-runtime/test/shutdown-orchestrator.test.js`: verifies lease is required, forwarded to every shutdown mutation, preserved on recovery with a new lease, and that D1 `409` halts shutdown even if JS `assertLease()` passes.
- `company-runtime/test/worker.test.js`: verifies `processReviewJob` propagates `jobId`, `workerId`, and `leaseAttempt` to renewals, shutdown mutations, and completion.
- `company-runtime/test/integration-lifecycle.test.js`: verifies `POST /api/company/shutdown` returns `409` while another worker holds a live lease and completes cleanly after expiry.

### Remaining limitations
- **Trusted caller clock (`now`):** `company_state.js` accepts an optional ISO `now` timestamp so tests can exercise expiry deterministically. Production `state-client.js` omits `now` on shutdown state mutations (`updateWorkday`, `transitionAgent`, `appendEvent`) so Cloudflare Worker evaluates its own clock, while `claimJob`/`renewJobLease`/`completeJob` still send caller `now`. Enforcing server-clock-only (or `max(serverNow, callerNow)`) against a skewed authenticated worker remains a P2 hardening item. Note that once another worker reclaims an expired job, `worker_id` and `attempts` change atomically, blocking stale callers regardless of `now`.
- **P0 status:** **Closed on `company-runtime-integration`.** Overall production readiness remains **NO-GO** until the P1 blockers below (durable patch review store, protected `logs` branch & concurrent append protocol, production execution composition root, user-aware Console auth, and production D1 migration verification) are completed and separately authorized.

No production deployment, D1 migration, Render configuration change, or agent activation was performed.

## Remediation update — P1 Persistent Patch Review System (closed on branch)

The in-memory `Map` in `company-runtime/src/patch-review.js` has been replaced with durable D1-backed storage on `company-runtime-integration`.

### Database schema (`migrations/0009_company_patch_reviews.sql`)
- **`company_patch_proposals`**: stores `proposal_id`, `workday_id`, optional `task_id`, `agent_id`, `title`, `description`, `primary_path`, `affected_paths_json`, `changes_json`, `combined_sha256`, `byte_length`, `security_sensitive`, `status`, `security_review_status`, `qa_review_status`, `promotion_status`, `promotion_authorized_by`, `promotion_authorized_at`, `promotion_result_json`, `promoted_at`, `assigned_reviewers_json`, `audit_refs_json`, `idempotency_key`, `version`, `created_at`, `updated_at`, with `CHECK` constraints, foreign keys (`company_workdays`, `company_tasks`), and `UNIQUE (workday_id, idempotency_key)`.
- **`company_patch_reviews`**: append-only review records (`review_id`, `proposal_id`, `reviewer_id`, `reviewer_role`, `decision`, `note`, `proposal_version`, `idempotency_key`, `audit_event_id`, `created_at`) with `UNIQUE (proposal_id, idempotency_key)` and `UNIQUE (proposal_id, reviewer_id, decision)`.
- **`company_patch_test_runs`**: append-only verification records (`test_run_id`, `proposal_id`, `runner_id`, `runner_role`, `passed`, `summary`, `workspace`, `command`, `proposal_sha256`, `proposal_version`, `idempotency_key`, `audit_event_id`, `created_at`) with `UNIQUE (proposal_id, idempotency_key)`.
- Indexes cover `(workday_id, status, created_at)`, `(agent_id, primary_path, created_at)`, `(task_id)`, and `(proposal_id, created_at)`.

### Review lifecycle
- Forward flow: `proposed → pending_review → approved → verified → promoted`.
- Additional states: `rejected`, `changes_requested`, `cancelled`, `failed`.
- `promoted`, `rejected`, `cancelled`, and `failed` are terminal.
- All status fields (`status`, `security_review_status`, `qa_review_status`, `promotion_status`) are computed server-side; caller-supplied status fields are rejected with HTTP `400`.
- Multi-file proposals (`changes[]`) and single-file proposals (`{ path, content }`) are validated for path safety, UTF-8 text, no NUL bytes, duplicate paths, size limits (256 KiB/file, 512 KiB total), and secret patterns.

### Permission enforcement (backend-enforced)
- Proposers: only agents with `repository.propose_patch` (`S1`, `S3`, `S4`, `J1`–`J8`). `M1`, `M2`, `S2`, `S5` are rejected `403`.
- No self-approval, self-review assignment, self-test verification, or self-promotion authorization.
- Security-sensitive paths require Kael (`S2`, `security_lead`) approval (`security_review_status = 'approved'`).
- QA review requires Lyra (`S5`, `qa_lead`) approval (`qa_review_status = 'approved'`).
- Independent QA verification requires the **latest** Lyra (`S5`) test run matching `combined_sha256` to pass (`passed = 1`). A newer failing Lyra run downgrades `verified → approved` and blocks promotion.
- Management (`Tod`, `M1`, `M2`) cannot bypass security or QA gates.
- Junior agents (`J1`–`J8`) cannot assign reviewers, submit review decisions, or authorize/complete promotions (`403`).

### Concurrency & idempotency guarantees
- Every mutation uses `expected_version` optimistic concurrency control inside `db.batch([...])`.
- Child inserts (`company_patch_reviews`, `company_patch_test_runs`, `company_events`) are gated on `WHERE proposal_id = ? AND version = expected + 1 AND audit_refs_json = nextAuditRefsJson`, so a losing concurrent writer cannot insert phantom review, test, or audit rows.
- Duplicate approvals from the same reviewer with a new idempotency key are rejected `409` (and blocked at the schema level by `UNIQUE (proposal_id, reviewer_id, decision)`).
- Promotion uses a two-step durable CAS: `not_promoted → authorized` then `authorized → promoted | failed`.

### Audit coverage
- D1 atomic audit writes into `company_events` commit or roll back in the same `db.batch` for every lifecycle event: `patch_proposed`, `patch_review_assigned`, `patch_reviewed`, `patch_security_reviewed`, `patch_test_recorded`, `patch_qa_verified`, `patch_promotion_authorized`, `patch_promoted`, `patch_promotion_failed`, and `patch_cancelled`.
- `createPatchReviewStore` requires an explicit fail-closed external `audit` writer (no silent no-op default) and calls it before committing D1 mutations or invoking the promotion handler.
- `company-runtime/src/logs-branch-writer.js` accepts all new patch audit event types.
- `repository-workspace-adapter.js` and `isolated-workspace-provider.js` forward `taskId` when proposing patches and expose durable review feedback (`status`, `securityReviewStatus`, `qaReviewStatus`, `reviews`, `promotionMissing`) in `diff()` responses. No D1 credentials are exposed to agents.

### Verification tests
- Local tests executed and passing: `company-runtime` (**112/112**), `company_state` (**36/36**, including migration `0009` in real SQLite).
- Coverage includes creation/idempotency, caller status rejection, multi-file security sensitivity, store reconstruction across restarts, invalid transitions, self-approval/self-test rejection, junior role restrictions, Kael security gate, Lyra approval + latest passing test SHA-256 gate, failing Lyra test downgrade, concurrent review/promotion `409` races, rejection/cancellation finality, external audit fail-closed behavior, D1 `db.batch` rollback on audit failure, promotion failure persistence, and `taskId` + review feedback propagation through `isolated-workspace-provider`.

### Remaining limitations
- Migration `0009_company_patch_reviews.sql` has **not** been applied to production D1.
- The external `logs` branch remains unprotected and lacks a proven cross-process atomic CAS (separate P1).
- Production agent execution composition root, isolated OS/container workspaces, sandbox runner, and user-aware Console authentication remain separate open P1 blockers.
- **P1 persistent patch review status:** **Closed on `company-runtime-integration`** (pending production D1 migration verification and separate deployment authorization).

## Readiness matrix

| Area | Audit result | Notes |
|---|---|---|
| Unit/integration CI | PASS | `company-runtime` (112/112) and `company_state` (36/36) pass locally; CI verified after push. |
| Workday state and migrations | PARTIAL | Local migration-backed tests (`0004`–`0009`) pass; production D1 is unverified. |
| Wake/shutdown orchestration | PASS (branch) | Atomic D1 transaction-level lease fencing & monotonic `lease_attempt` implemented and adversarially tested. |
| Task planning and queue | PARTIAL | Durable task queue exists; production agent executor is not wired. |
| Patch review | PASS (branch) | Durable D1 schema (`0009`), server-side role/state gates, optimistic concurrency, atomic audit writes; production D1 migration unapplied. |
| Workspace isolation | NOT PROVISIONED | Provider is an adapter; OS/container isolation is external. |
| Sandboxed tests | NOT PROVISIONED | Trusted sandbox runner is injected, not supplied by runtime. |
| Logs archive | BLOCKED | Logs branch unprotected; storage concurrency guarantee not established. |
| Console authentication | PARTIAL | Shared bearer token, not FroggyAI user authentication. |
| Production Render/D1 configuration | UNVERIFIED | No production configuration or data was accessed. |

## Required order before activation

1. ~~Fix shutdown job lease fencing (P0).~~ (Closed on `company-runtime-integration`.)
2. ~~Implement durable patch/review storage and complete fail-closed audit coverage.~~ (Closed on `company-runtime-integration`; migration `0009` pending production approval.)
3. Establish protected logs-branch access and a verified concurrent append protocol.
4. Build and test the production execution composition root, isolated workspaces, and sandbox runner.
5. Integrate user-aware Company Console authentication.
6. Verify production D1 schema/migration history (`0001`–`0009`) using an approved read-only procedure.
7. Update the README status matrix and run the complete CI suite.
8. Conduct a final deployment review. Deployment, migrations, environment changes, and agent activation each require separate explicit authorization.

## Scope and limitations

This is a source/configuration audit of the audited branch commit and GitHub branch metadata. It is not a penetration test, production D1 inspection, live Render verification, live Gemini validation, or validation of an actual sandbox or GitHub App. No secrets were requested or exposed. No production systems were changed.


## Remediation update — Execution composition root (in progress)

A workday-scoped composition factory has been added in `company-runtime/src/execution-composition.js`. It composes the existing durable patch-review store, isolated workspace provider, repository tool adapter, Gemini agent executor, and lease-aware task runner into one execution service. The worker can now receive an `executionServiceFactory` and construct a fresh service for the active workday instead of requiring a manually injected static service.

The factory fails closed unless all 15 agent workspace roots are provisioned as distinct, non-overlapping real directories, a sandbox runner explicitly attests `isolationVerified: true`, and an audit callback explicitly attests `failClosed: true`. These flags are configuration assertions supplied by trusted host adapters; they are **not** independent proof of container isolation or audit-store atomicity. The filesystem provider's path and symlink checks remain defense in depth, not an OS security boundary.

**Current status: partial implementation only.** The Render worker executable does not yet provision these dependencies, no verified sandbox runner or protected audit backend is supplied by this repository, and no agents have been activated. The composition factory is tested with injected adapters; production infrastructure and adversarial isolation verification remain required. Do not mark the real-agent-execution P1 closed.


## Agent repository access boundary — main branch denied

The execution composition root now requires each trusted workspace provisioner to return a descriptor identifying its source branch. Only `company-runtime-integration` is accepted; `main` and all other branch labels fail closed. Each workspace must be a distinct, non-overlapping directory and must contain no `.git` metadata. This prevents the agent-facing repository tools from using Git metadata, switching branches, or directly operating on the repository's main branch.

Agent tools expose only bounded list/read/diff/propose-patch/test operations. They do not expose Git commands, commits, pushes, branch checkout, or direct promotion. Changes must go through the durable patch-review workflow. The provisioner and sandbox remain trusted infrastructure: they must materialize snapshots from the approved integration ref, withhold GitHub credentials, and deny network access to GitHub from agent sandboxes. The branch descriptor is a host-side assertion, not cryptographic proof of snapshot provenance.

**Status:** Code-level main-branch and Git-metadata denial implemented and covered by tests. Actual production workspace provisioning, credential isolation, network denial, and sandbox boundary verification remain outstanding. No agent activation or deployment is authorized by this change.


## Remediation update — Git-free per-agent workspace provisioning (in progress)

Added `company-runtime/src/agent-workspace-provisioner.js` to create 15 independent filesystem snapshots from a trusted `company-runtime-integration` source directory. The provisioner rejects any source-branch label other than `company-runtime-integration`, requires a full commit SHA from its trusted caller, rejects overlapping source/workspace roots, and rejects Git metadata, common environment-secret names, symlinks, and special filesystem entries. It does not fetch GitHub refs and does not receive Git credentials. Each agent receives a separate copy with no `.git` directory, so the workspace itself provides no Git route to `main`.

The source branch and commit metadata are trusted inputs from the build/deployment controller; they are not cryptographic proof of provenance. Production must supply a snapshot built from the exact integration commit by a trusted CI/deployment process. The module's filesystem separation is not OS/container isolation. The agent execution composition still requires a separately verified sandbox runner and protected audit backend, and the Render worker executable does not yet provision these dependencies.

Tests cover all 15 distinct roots, branch rejection, Git/secret-file rejection, symlink rejection, overlap rejection, unknown agent rejection, and cleanup. This is a partial implementation and does not authorize agent activation or close the real-execution P1.


## Remediation update — Docker-backed sandbox runner (in progress)

Added `company-runtime/src/docker-sandbox-runner.js` as a host-side Docker adapter for the two exact approved test targets. It requires a SHA-256-pinned image, invokes Docker without a shell, runs only the fixed `npm test` command, and configures containers with no network, read-only root filesystem and workspace mount, dropped Linux capabilities, no-new-privileges, an unprivileged UID, bounded memory/CPU/PIDs, a bounded timeout, and capped output. The runner does not pass the Render process environment into the container.

Unit tests use a mocked process launcher to verify command allowlisting and container flags. These tests do not prove that a real Docker daemon, host kernel, runtime configuration, or Render environment enforces the isolation policy.

**Status: adapter implementation only.** The Render worker does not yet instantiate this runner, no approved pinned image has been selected or built, and Docker availability / daemon hardening on the target host has not been verified. The `isolationVerified` property is an adapter policy attestation, not a hardware-backed or independent proof of isolation. Do not enable agent execution or mark P1 complete until the runner is exercised in a dedicated hardened host, adversarial isolation tests pass, and lease-loss cancellation is verified end-to-end. No deployment, agent activation, or production configuration changes were performed.

## Remediation update — workspace path validation and cancellation propagation

The sandbox runner and filesystem provider now inspect the configured workspace root and approved test-project directory with `lstat` before resolving paths, so a symlink supplied as the root or project is rejected rather than silently dereferenced. The task abort signal is forwarded through the Gemini tool dispatcher, repository adapter, and isolated workspace provider into the sandbox runner. Tests cover root-symlink rejection and signal forwarding.

**Remaining cancellation limitation:** the current Docker adapter responds to abort/timeout by terminating the Docker CLI process. That is not yet proof that the Docker daemon has stopped the underlying container in every failure mode. A daemon-confirmed container termination mechanism and real-host adversarial cancellation test are still required before execution can be enabled. Existing sandbox tests use a mocked process launcher and do not establish host isolation. Production remains **NO-GO**; no agents were activated and no production configuration was changed.

## Remediation update — Docker daemon cancellation

The Docker runner now assigns each invocation a cryptographically random container name. On timeout or task abort it terminates the Docker CLI and requests `docker rm --force <exact-generated-name>`, retrying briefly to handle a race with container creation. The runner only reports confirmed cancellation when the Docker daemon's removal command exits successfully; otherwise it fails closed with an explicit unconfirmed-removal error. A mocked-process test verifies the exact named-container removal request.

This is still not proof of real-host containment: CI uses a mocked launcher, and the Docker daemon, host policy, image digest, and adversarial cancellation behavior have not been validated on the eventual execution host. The adapter's `isolationVerified` remains a policy attestation only. Production remains **NO-GO**; do not activate agents or deploy this adapter.

## Remediation update — cancellation listener race and CI verification

The Docker runner now re-checks the abort signal immediately after registering its listener. This closes the window where cancellation could occur during asynchronous workspace validation, before the listener was attached, and otherwise remain unobserved.

**Verification:** Company Runtime Tests passed on commit `01909b75e32edd7059e5d29252fb52fadbfe2833` ([CI run 52675759232](https://github.com/afcreeper/FroggyAI/actions/runs/52675759232)). The earlier cancellation-test failure on commit `45cd820c4b45a153a5143848e394498897944d4d` remains historical and is superseded by this passing run.

This verifies the repository's mocked-process test suite only. It does not prove daemon behavior, host isolation, or Render compatibility. Production remains **NO-GO**; no agent activation, deployment, D1 migration, or production configuration change was performed.


## Remediation update — trusted integration snapshot provenance

The worker's factory-based execution path now requires `COMPANY_SOURCE_COMMIT_SHA` to be a full 40-character commit SHA before it will construct an agent execution service. The worker passes the normalized SHA as `expectedSourceCommitSha` into the composition root. The composition root validates every one of the 15 workspace descriptors against the exact same approved SHA and rejects mixed snapshots or a mismatch with the worker's approved SHA.

This strengthens the earlier branch-label check: the agent workspace metadata must identify `company-runtime-integration`, and all 15 workspaces must claim the exact same approved source commit. The metadata is still supplied by a trusted provisioning/build controller. It is not independent cryptographic proof that the directory contents were actually built from that commit; production must bind the SHA to a verified CI artifact or equivalent trusted snapshot process.

**Verification:** the worker source-SHA enforcement and propagation tests passed in [Company Runtime Tests run 52676165066](https://github.com/afcreeper/FroggyAI/actions/runs/52676165066). The earlier run for the initial worker enforcement commit failed, but the subsequent test commit is the passing revision. Workspace-level mixed-snapshot and explicit-SHA mismatch tests passed in [run 52675913046](https://github.com/afcreeper/FroggyAI/actions/runs/52675913046).

## Remediation update — workday-scoped workspace cleanup

The worker now disposes factory-managed execution services when the current workday becomes ineligible for task execution (including when shutdown has started), before replacing a service for a different workday, and during graceful worker shutdown. This allows the trusted provisioner to clean up per-agent workspace snapshots instead of leaving them allocated across workdays or worker restarts. Cleanup failures are logged and do not cause the worker to claim cleanup succeeded.

**Verification:** the worker lifecycle implementation passed [Company Runtime Tests run 52676721336](https://github.com/afcreeper/FroggyAI/actions/runs/52676721336). Additional tests for disposal on workday ineligibility and graceful stop passed in [Company Runtime Tests run 52676734902](https://github.com/afcreeper/FroggyAI/actions/runs/52676734902) on commit `fd2bdc27903536afc947088ae67ad27baac0d023`.

**Remaining boundary:** this is lifecycle cleanup, not proof of host isolation. The worker still does not instantiate a production workspace provisioner, a hardened Docker host, or a protected fail-closed audit backend. No agents have been activated, and production remains **NO-GO**.


## Remediation update — fail-closed atomic audit archive contract

The GitHub logs storage adapter no longer treats a Contents API create/update request with a blob SHA as proof of cross-process atomic compare-and-swap. It now requires an injected backend client exposing `compareAndSwapFile`, with an explicit contract that the backend atomically validates the expected file version and commits the replacement across independent processes. The adapter fixes the target branch to `logs`, restricts paths to daily JSONL files, validates the backend result, and maps version conflicts to retryable conflicts. A client exposing only ordinary `createFile` / `updateFile` methods is rejected.

Tests were updated to exercise the atomic backend contract, initial file creation, update CAS, conflicts, missing-file races, and rejection of clients without the atomic capability.

**Important limitation:** the adapter cannot prove that an injected implementation truly provides atomicity. No production atomic backend has been provisioned or independently tested, and the `logs` branch remains unprotected. This change intentionally makes the current ordinary GitHub Contents API integration fail closed rather than claiming an unsupported guarantee. The logs archive remains **BLOCKED** until a trusted backend and GitHub-side access controls are established and tested under concurrent writers. No production systems were changed and no agents were activated.


## Remediation update — D1 canonical audit event store

Added migration `0010_company_audit_events.sql` and a backend-only D1 audit writer. Each event is inserted under a stable primary-key `event_id`; the database uniqueness constraint is the cross-process idempotency boundary, and duplicate inserts are reported separately from new appends. The writer validates event IDs and agent IDs, bounds payload size, redacts common credential patterns, and fails closed when D1 does not return a verifiable change count.

The D1 writer is currently an independently tested component. It has **not** yet been wired into the production worker composition, and migration 0010 has **not** been applied to production. The GitHub logs adapter remains present but is no longer considered a proven atomic backend. The next integration step is to route trusted runtime audit events through D1 and verify transaction, retention, access-control, and concurrent-write behavior using a disposable D1 environment. No production systems were changed and no agents were activated.


## Canonical D1 audit ingestion integration update

- Added authenticated `POST /api/company/state/audit-events` to the Cloudflare Company state API. It uses the existing state API bearer boundary and the D1 binding already owned by that service.
- The route validates event IDs, event types, agent IDs, and optional workday dates; bounds payload size; redacts common credentials; and inserts into `company_audit_events` using the primary-key idempotency boundary.
- Added `appendAuditEvent` to the Render state API client and a fail-closed `createStateApiAuditWriter` adapter. Execution composition now uses this adapter by default when no explicit trusted audit callback is supplied.
- Added SQLite-backed request tests for duplicate/concurrent ingestion and secret redaction, plus client and adapter tests.
- The worker still does not instantiate an execution factory by default. This integration makes the trusted audit path available when the separately provisioned execution dependencies are supplied; it does not activate agents.
- Migration `0010_company_audit_events.sql` remains unapplied to production D1. The new route will fail closed until the migration is applied in an explicitly approved environment.
- No Render environment variables, Cloudflare production resources, production D1 schema, deployments, or agent activation were changed.

## Secure Activation and Logging Readiness Report — 2026-12-30

### Activation verdict: **NOT READY** for real-agent activation

Do **not** activate Tod or the 15 execution agents against real repositories or production infrastructure yet.

### 1. Duration policy conflict (preserved, NOT silently changed)
- Requested controlled test duration: **1 hour**.
- Enforced workday policy (`company-runtime/src/workday-policy.js`): `MINIMUM_WORK_DURATION_MS = 2 * 60 * 60 * 1000` (**2 hours**), `TARGET_WORK_DURATION_MS = 5 * 60 * 60 * 1000` (**5 hours**).
- The 2-hour minimum was **preserved**. Our end-to-end readiness test explicitly verifies that a shutdown requested at 1 hour returns `minimum_not_reached` without calling Tod. Changing the minimum to 1 hour requires a separate, explicitly authorized policy decision.

### 2. Code implemented in this readiness pass
- **HTTP ID decoding fix (`company_state.js`):** decoded percent-encoded `:id` segments on `/tasks/:id/renew`, `/tasks/:id/finish`, `/jobs/:id/renew`, and `/jobs/:id/complete` so `state-client.js` requests using `encodeURIComponent("task:..." / "shutdown-review:...")` succeed over real HTTP (previously rejected with `400`/`404`).
- **Canonical D1 audit hardening (`company_state.js`, `d1-audit-writer.js`, `logs-branch-writer.js`):** added `sk-` API key and PEM private-key redaction, expanded sensitive key matching (`access_token`, `refresh_token`, `session_token`, `client_secret`, `x-api-key`, `bearer_token`), and stripped private reasoning keys (`chain_of_thought`, `private_reasoning`, `internal_reasoning`, `reasoning`, `thought`, `thinking`, `hidden_reasoning`) to `[STRIPPED_PRIVATE_REASONING]`.
- **Canonical audit read endpoint (`company_state.js`, `state-client.js`):** added authenticated `GET /api/company/state/audit-events` (`?date=YYYY-MM-DD`, `?workday_id=YYYY-MM-DD`, `?limit=1..500`).
- **Patch audit scoping (`company-runtime/src/patch-review.js`):** attached `workdayId` to every patch audit event so canonical D1 audit rows and daily exports remain scoped to their workday.
- **Fail-closed `logs` JSONL exporter (`company-runtime/src/logs-archive-exporter.js`):** exports canonical D1 audit rows for a date into `logs/YYYY-MM-DD.jsonl` strictly through `createGitHubLogsStorageAdapter` + `createLogsBranchWriter`. Rejects non-atomic Contents API clients (`compareAndSwapFile` required) and deduplicates by stable `event_id`.
- **End-to-end readiness lifecycle test (`company-runtime/test/readiness-lifecycle.test.js`):** exercises the complete lifecycle against real SQLite (`0004`–`0010`) with zero D1 SQL mocking.
- **CI triggers:** added `migrations/0010_company_audit_events.sql` to `company-runtime-tests.yml` and `company-state-tests.yml`.

### 3. Automated tests executed
- `npm --prefix company-runtime test`: **153/153 passed** (0 failed, 0 skipped).
- `node --experimental-sqlite --experimental-default-type=module --test company_state.test.js company_state.sqlite.test.js`: **38/38 passed** (0 failed, 0 skipped).
- Verified lifecycle stages: Tod wake decision, sequential activation of all 15 agents (`M1`–`J8`), workday authorization + durable `shutdown-review` job, 1-hour shutdown blocked by 2-hour policy, durable task create/claim/finish, canonical D1 audit concurrent duplicate idempotency + redaction + private-reasoning stripping + `503` fail-closed when D1 unavailable, patch review with Kael (`S2`) + Lyra (`S5`) approval + latest passing test run + two-step promotion, simulated crash + recovery with `lease_attempt: 3`, sequential reverse-order shutdown, fail-closed rejection of non-atomic archive client, and idempotent `logs/YYYY-MM-DD.jsonl` export.

### 4. Real infrastructure verified (dev VM only — NOT target Render host)
- **Docker Engine `29.10.0`** (`runc v1.5.3`, `cgroup v2`, `seccomp`; **note:** no AppArmor/SELinux reported in `Security Options`).
- **Pinned image:** `node@sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400`.
- Actual `createDockerSandboxRunner` + `createAgentWorkspaceProvisioner` probe output:
  - `CapEff`: `0000000000000000` (all Linux capabilities dropped)
  - `NoNewPrivs`: `1`
  - `uid` / `gid`: `65534` / `65534` (unprivileged)
  - `/workspace/pwned.txt`: `EROFS` (read-only bind mount)
  - `/etc/pwned.txt`: `EROFS` (read-only rootfs)
  - Outbound TCP (`1.1.1.1:443`): `ENETUNREACH`
  - DNS lookup (`github.com`): `EAI_AGAIN`
  - Host secrets (`GEMINI_API_KEY`, `GITHUB_TOKEN`): `false` / `false`
- Adversarial host checks rejected: symlink workspace root, symlink project directory, and `../outside` traversal.
- Real cancellation probe: aborted live `sleep 60` container via `AbortController`; daemon-confirmed `docker rm --force` exited `0`, and `docker ps -a --filter name=pond-agent-` returned **zero leftover containers**.
- **GitHub `logs` branch check (`gh api repos/afcreeper/FroggyAI/branches/logs`):** exists at `37062a4677deef4c591e748be6a2846109a03b39`, **`protected: false`**.

### 5. Remaining blockers (why status is **NOT READY**)
1. **`logs` branch is unprotected** (`protected: false`) and **no real cross-process atomic `compareAndSwapFile` backend** has been provisioned or tested against concurrent external processes.
2. **Production D1 migrations `0004`–`0010` are unverified/unapplied** on `froggyai-memory` (disposable SQLite was used for testing; `wrangler` was not installed for local Cloudflare D1 emulation in this VM).
3. **Target production sandbox host is unverified:** Docker Engine `29.10.0` was verified on this Ubuntu 24.04 dev VM (with `seccomp`, without AppArmor/SELinux), **not** on a hardened production worker host (Render web/worker services do not run a hardened Docker daemon by default), and no approved FroggyAI sandbox image has been built/published with pinned digest.
4. **Worker executable composition:** `runCompanyWorker()` does not yet instantiate a production workspace provisioner, hardened Docker runner, or CI-attested `company-runtime-integration` snapshot tarball.
5. **Duration policy conflict:** 1-hour test session conflicts with enforced 2-hour minimum session policy (`workday-policy.js`).
6. **Console auth:** still uses shared `COMPANY_WORKFLOW_TOKEN` bearer token rather than user-level FroggyAI authentication.

No deployment, production D1 migration, Render environment change, GitHub branch-rule change, or real agent activation was performed.

## First Real Activation Preparation Report — 2026-12-30

### Final Verdict: **NOT READY FOR FIRST ACTIVATION**

Engineering integration in the repository is complete and verified against disposable SQLite and real dev-VM Docker, but real activation remains **blocked** by external infrastructure, GitHub permissions, production D1 migration approval, and the unresolved 1h-vs-2h session duration policy decision.

### 1. Code implemented in this pass
- **Cross-process atomic CAS logs archive (`migrations/0011_company_logs_archive.sql`, `company_state.js`, `company-runtime/src/state-client.js`, `company-runtime/src/state-api-logs-archive-client.js`):**
  - Added `company_log_archives` (PK `log_path`, `content`, `version_sha`, `byte_length`, `updated_at`) and `company_log_archive_events` in D1 migration `0011`.
  - Added authenticated `GET /api/company/state/logs-archive/:date` and `PUT /api/company/state/logs-archive/:date/cas` using single-statement conditional SQL (`INSERT ... ON CONFLICT(log_path) DO NOTHING` for create, `UPDATE ... WHERE log_path = ? AND version_sha = ?` for update), returning `409` on conflict and `413` above 4 MiB.
  - Added `createStateApiLogsArchiveClient({ state })` compatible with `createGitHubLogsStorageAdapter` and `createLogsArchiveExporter`, strictly locked to `ref/branch === "logs"` and `logs/YYYY-MM-DD.jsonl`.
  - **Scope note:** This establishes atomic cross-process CAS in D1 as the canonical archive store. Mirroring finalized daily archives out to the GitHub `logs` branch still requires a dedicated least-privilege GitHub App and GitHub branch protection rules.
- **FroggyAI user-level Console authentication & RBAC (`migrations/0012_company_console_roles.sql`, `company_state.js`, `company-runtime/src/state-client.js`, `company-runtime/src/server.js`, `web/company.html`, `web/assets/company.js`):**
  - Added `company_console_roles(user_id PRIMARY KEY FK -> users(id), role IN ('viewer','operator','admin'), granted_by, created_at, updated_at)` referencing FroggyAI's existing `0002_auth_system.sql` schema without modifying chatbot auth tables.
  - Added authenticated `POST /api/company/state/console-auth/verify` matching `auth/service.js` (`sha256Hex(token)` against `user_sessions.token_hash`), rejecting invalid/expired/revoked sessions and disabled users (`401`) and unassigned console roles (`403`). Users with `users.role = 'owner'` inherit `admin`.
  - Enforced per-route RBAC in `company-runtime/src/server.js`:
    - `GET /api/company/console` — min `viewer` (returns `user` role summary; no secrets)
    - `POST /api/company/tod-chat`, `POST /api/company/plan` — min `operator`
    - `POST /api/company/shutdown` — min `admin`
    - `POST /api/company/wakeup`, `POST /api/company/gemini-check` — `service` only (`COMPANY_WORKFLOW_TOKEN`; user sessions rejected with `401`)
  - Enabled credentialed CORS (`access-control-allow-credentials: true`, `x-froggy-session`) and emitted durable canonical audit events (`console_action_denied`, `console_tod_chat`, `console_plan_requested`, `console_shutdown_requested`).
  - Updated `web/company.html` and `web/assets/company.js` to support FroggyAI cookie sessions (`credentials: "include"`) and optional session/bearer tokens using pure DOM (zero `innerHTML`/`outerHTML`/`insertAdjacentHTML`/`document.write`).
- **Production worker execution composition (`company-runtime/src/production-worker-bootstrap.js`, `company-runtime/src/worker.js`):**
  - Added `validateProductionExecutionConfig`, `createProductionExecutionFactory`, and `createWorkerRuntimeOptions` composing `createAgentWorkspaceProvisioner` (trusted `company-runtime-integration` snapshot + commit SHA verification), `createDockerSandboxRunner` (pinned `@sha256:<64 hex>` digest enforced), `createStateApiAuditWriter` (fail-closed D1 canonical audit), and `createCompanyExecutionService` (durable D1 patch review + Gemini agent executor + task runner).
  - Strictly gated **OFF by default**: returns `null` unless `COMPANY_EXECUTION_ENABLED === "true"` and every required setting is valid.
  - Wired `createWorkerRuntimeOptions()` and `SIGINT`/`SIGTERM` graceful shutdown handlers into the `company-runtime/src/worker.js` executable entrypoint (`pathToFileURL` check).
- **CI workflow triggers (`.github/workflows/company-runtime-tests.yml`, `.github/workflows/company-state-tests.yml`):** added `migrations/0011_company_logs_archive.sql` and `migrations/0012_company_console_roles.sql`.

### 2. Tests executed and actual evidence
- **`npm --prefix company-runtime test`:** **158/158 passed** (0 failed, 0 skipped).
- **`node --experimental-sqlite --experimental-default-type=module --test company_state.test.js company_state.sqlite.test.js`:** **40/40 passed** (0 failed, 0 skipped).
- **Real multi-process concurrent CAS test (`company-runtime/test/logs-archive-concurrency.test.js`):**
  - Spawned **5 independent OS Node processes** concurrently appending distinct and shared duplicate `event_id`s through `createStateApiLogsArchiveClient` → `createGitHubLogsStorageAdapter` → `createLogsBranchWriter` over HTTP against a shared WAL-mode temp SQLite DB file (`PRAGMA busy_timeout = 5000`), followed by a fresh restart writer retrying duplicates and appending a final shutdown event.
  - Verified **12 unique JSONL lines**, **0 lost updates**, **0 duplicate `eventId`s**, valid SHA-256 progression, secret redaction (`sk-...`, `github_pat_...`), and `[STRIPPED_PRIVATE_REASONING]`.
- **Console RBAC & audit test (`company-runtime/test/console-rbac.test.js`):** verified `401`/`403` boundaries, cookie auth, `viewer`/`operator`/`admin` matrices, user-session rejection on `/wakeup` & `/gemini-check`, service-token preservation, and durable audit events.
- **Bootstrap composition test (`company-runtime/test/production-worker-bootstrap.test.js`):** verified disabled-by-default gate, fail-closed rejection of unpinned tags (`node:22-alpine`) and invalid paths/SHA, commit SHA mismatch rejection, and composition with real `createCompanyStateClient`.
- **Console DOM safety test (`company-runtime/test/integration-lifecycle.test.js`):** passed with zero `innerHTML`/unsafe sinks.
- **Real Docker sandbox check (from previous pass on dev VM Engine `29.10.0`):** `CapEff=0000000000000000`, `NoNewPrivs=1`, `uid/gid=65534`, `EROFS` on workspace & rootfs, `ENETUNREACH`/`EAI_AGAIN`, zero host secrets, symlink/traversal blocked, cancellation cleaned up; `docker ps -a --filter name=pond-agent-` confirmed **zero leftover containers**.

### 3. Mocked vs real infrastructure distinction
- **Verified on real local infrastructure:** Node.js HTTP servers, real multi-process OS concurrency (`child_process.spawn`), real SQLite WAL database (`0002` + `0004`–`0012`), and real Docker Engine `29.10.0` on this Ubuntu 24.04 dev VM (lacks AppArmor/SELinux).
- **Mocked / NOT verified against live external services:** Cloudflare D1/Miniflare emulation (`wrangler` is not installed in this VM), live Gemini API execution (`GEMINI_API_KEY` absent and agent activation prohibited), target production hardened Docker host, and GitHub `logs` branch mirroring App.

### 4. Remaining external blockers (why verdict is **NOT READY FOR FIRST ACTIVATION**)
1. **Production D1 migrations `0004`–`0012` unverified/unapplied** on `froggyai-memory` (requires explicit owner approval and disposable Cloudflare D1 test via `wrangler`).
2. **GitHub `logs` branch is unprotected** (`protected: false` at `37062a4677deef4c591e748be6a2846109a03b39`) and no dedicated least-privilege GitHub App exists to mirror finalized daily D1 archives to GitHub.
3. **Target production hardened sandbox host is not provisioned** (standard Render web/worker services do not provide a hardened Docker daemon; dev VM lacks AppArmor/SELinux; no FroggyAI-approved sandbox image digest has been published).
4. **Live Gemini execution key and controlled staging environment** are not configured for real agent execution (`COMPANY_EXECUTION_ENABLED` remains unset/OFF).
5. **Duration policy conflict unresolved:** requested 1-hour controlled test conflicts with `MINIMUM_WORK_DURATION_MS = 2h` in `company-runtime/src/workday-policy.js`. Preserved at 2 hours pending explicit policy authorization.

No deployment, production D1 migration, production Render env var change, GitHub branch protection edit, `main` branch access, or real agent activation was performed.

## Complete First Activation Update — Durable Break Lifecycle & Final Gate Check (2026-12-30)

### Final Verdict: **NOT READY FOR FIRST ACTIVATION**

The requested break lifecycle and active-working-time accounting are now implemented and verified against real disposable SQLite (`0002`, `0004`–`0013`). External infrastructure, GitHub permissions, live Gemini verification, and the 1h-vs-2h policy conflict remain open blockers. **Virtual mobile system remains POSTPONED** (zero files touched).

### 1. Break lifecycle & active-time accounting implemented
- **Migration `0013_company_breaks.sql`:**
  - `company_workday_breaks` (`scheduled | entering | active | resuming | completed | cancelled`) with partial unique index `idx_company_workday_breaks_one_open` enforcing at most one open (`entering | active | resuming`) break per workday atomically in SQL.
  - `company_agent_break_states` (`active | checkpointed | on_break | resumed`, `checkpoint_json`, `checkpointed_at`, `entered_break_at`, `resumed_at`).
  - Leaves `company_agents.status` untouched (`'idle' | 'active'`) — zero table rebuilds.
- **State API (`company_state.js`, `company-runtime/src/state-client.js`):**
  - `getWorkday` now hydrates `breaks`, `active_break`, and `total_break_ms`.
  - `claimCompanyTask` enforces `NOT EXISTS` open break (`entering | active | resuming`) atomically in D1 SQL so zero new tasks can start during breaks even under concurrent workers.
  - Added routes: `POST /workdays/:id/breaks`, `POST .../begin`, `PUT .../agents/:agentId` (`action: checkpoint | pause | resume`, redacting secrets and stripping private reasoning in checkpoints), `POST .../activate`, `POST .../start-resume`, `POST .../complete`, `POST .../cancel`.
  - Enforces **checkpoint-before-pause**, **sequential order `1..15`** on both pause and resume, and all-15 preconditions before `activate` or `complete`.
- **Policy & orchestrators (`company-runtime/src/workday-policy.js`, `company-runtime/src/break-orchestrator.js`, `company-runtime/src/shutdown-orchestrator.js`):**
  - `getWorkdayTiming` and `evaluateShutdownRequest` now subtract completed and ongoing break durations from `elapsedMs` (exposing `wallElapsedMs` and `totalBreakMs`), preserving the **2-hour minimum active working time** and **5-hour checkpoint**.
  - `runShutdownSequence` refuses new shutdown requests during an open break (`break_in_progress`).
  - Added restart-safe `scheduleBreakSequence`, `runBreakEntrySequence`, and `runBreakResumeSequence`.
- **Worker, server, Console, & logs exporter (`company-runtime/src/worker.js`, `company-runtime/src/server.js`, `web/assets/company.js`, `company-runtime/src/logs-branch-writer.js`):**
  - `worker.js` pauses task polling during breaks, recovers incomplete `entering` / `resuming` breaks after restart, and auto-resumes `active` breaks once `scheduled_end_at` passes.
  - `server.js` exposes `breaks`, `active_break`, `total_break_ms`, and `recovery.break_in_progress` in `GET /api/company/console`, guards `POST /api/company/shutdown` precheck, and adds operator-RBAC routes `POST /api/company/breaks/{schedule,start,resume}` with durable audit events.
  - `web/assets/company.js` shows excluded break duration and break-paused recovery status using pure DOM.
  - `logs-branch-writer.js` `ALLOWED_EVENTS` now accepts `break_*` and `console_*` events so canonical D1 audit exports succeed cleanly into `logs/YYYY-MM-DD.jsonl`.

### 2. Tests executed and actual results
- **`npm --prefix company-runtime test`:** **159/159 passed** (0 failed, 0 skipped).
- **`node --experimental-sqlite --experimental-default-type=module --test company_state.test.js company_state.sqlite.test.js`:** **40/40 passed** (0 failed, 0 skipped).
- **New end-to-end break test (`company-runtime/test/breaks-lifecycle.test.js`):** verifies wake + 15 sequential activations, break scheduling, checkpoint-before-pause enforcement (`409`), sequential pause/resume enforcement (`409`), checkpoint secret/private-reasoning redaction, D1 task-claim blocking during breaks (`409`), worker task-polling halt during breaks, shutdown refusal during breaks (`break_in_progress`), simulated crash recovery mid-entry and mid-resume, **45-minute break excluded from 2-hour minimum** (2h 15m wall / 1h 30m active → `minimum_not_reached`; 2h 45m wall / 2h 00m active → allowed), and `logs-branch-writer` acceptance of `break_*` & `console_*` events.

### 3. External blockers still open (unchanged — verified live)
1. **Disposable Cloudflare D1 (`wrangler`) unavailable** in this VM (`NO_WRANGLER`); migrations `0004`–`0013` verified on Node 22 `node:sqlite`, **not** Miniflare/Cloudflare D1, and **not** applied to production `froggyai-memory`.
2. **GitHub `logs` branch unprotected** (re-checked live: `{"name":"logs","protected":false,"sha":"37062a4677deef4c591e748be6a2846109a03b39"}`) and no least-privilege GitHub App exists to mirror finalized daily D1 archives to GitHub.
3. **Target production hardened sandbox host** not provisioned (dev VM Docker `29.10.0` lacks AppArmor/SELinux; standard Render services do not run a hardened Docker daemon; no FroggyAI-approved sandbox image digest published).
4. **Live Gemini execution key (`GEMINI_API_KEY`) and controlled staging environment** not configured (`COMPANY_EXECUTION_ENABLED` remains OFF).
5. **Duration policy conflict preserved:** requested 1-hour test session conflicts with `MINIMUM_WORK_DURATION_MS = 2h`. Kept at 2 hours active working time pending explicit authorization.

No deployment, production D1 migration, Render env var change, GitHub branch protection edit, `main` access, virtual mobile work, or real agent activation was performed.

