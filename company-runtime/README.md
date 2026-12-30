# The Pond Runtime (Render)

This directory is the separate Render-hosted runtime for The Pond, FroggyAI's agent company. It must not replace the normal FroggyAI chatbot or the existing Cloudflare Worker. Tod is the boss; Gemini is the model provider powering him.

## Intended deployment shape

- Render web service: authenticated wake-up and control API used by GitHub Actions and the Company Console.
- Render background worker: durable orchestration loop that processes queued Company work independently of browser sessions.
- Cloudflare D1: canonical durable Company state and event data, accessed through a narrowly scoped authenticated Cloudflare Worker API. The Render runtime must not receive general Cloudflare credentials or direct access to unrelated chatbot data.
- GitHub logs branch: append-only transcript and audit archive. Only a backend archive writer may write to this branch; agents must never receive Git credentials.
- Gemini: Tod's decision provider, configured through a Render secret. No Gemini credential is stored in GitHub Actions or source control.

The web API and background worker are separate processes because Render background workers do not receive inbound HTTP requests. They coordinate through durable state/queue storage; in-memory state is not authoritative.

## Gemini API key setup and check

1. In the Render dashboard, open The Pond web service environment settings.
2. Add `GEMINI_API_KEY` as a secret environment variable and paste the key obtained from Google's Gemini API key console into Render's secret value field.
3. Optionally set `GEMINI_MODEL` to a model enabled for the key. If omitted, the runtime uses `gemini-2.5-flash`.
4. Keep `COMPANY_WORKFLOW_TOKEN` configured as a separate secret.
5. After the service is deployed with this code, send an authenticated `POST` request to `/api/company/gemini-check` with the `Authorization: Bearer <COMPANY_WORKFLOW_TOKEN>` header. A successful response reports `status: connected`, identifies Tod and Gemini, and confirms `agents_changed: false`.

Example check (run locally; do not put real secrets in shell history or source control):

```sh
curl -X POST "$COMPANY_WAKEUP_URL/api/company/gemini-check" \
  -H "Authorization: Bearer $COMPANY_WORKFLOW_TOKEN"
```

The Gemini key is sent directly to Google's Generative Language API by the runtime and is never returned in the diagnostic response. Do not paste it into GitHub issues, commits, logs, or chat. A successful Gemini check does not mean agents have started.

## Workday rules

- GitHub Actions requests a wake-up decision every day, including weekends, at 08:00 Asia/Kolkata.
- Tod must explicitly approve or deny the start using Gemini.
- If approved, the runtime announces wake-up and transitions the 15 agents from idle to active one at a time.
- Agents may not start assigned work until the wake-up sequence is complete and Tod authorizes the session.
- The hard minimum workday duration is two hours. The runtime enforces this independently of Gemini's output.
- Five hours is the normal review checkpoint, not an automatic shutdown. Tod can choose to continue; a shutdown request is still subject to the two-hour minimum.
- Shutdown is announced and agent transitions from active to idle are persisted one at a time.
- Session state and transition progress must survive process restarts. Repeated GitHub Actions requests must be idempotent for the same workday.

## Current implementation status

The current code slice defines the 15-agent roster and workday timing guard, adds a Node HTTP API with bearer-token authentication, and adds Tod's Gemini structured-decision adapter. The authenticated `/api/company/gemini-check` endpoint tests the configured Gemini key without changing agent state. The wake-up endpoint intentionally returns HTTP 503 until the durable state API and session orchestrator are connected; it never reports a workday as started prematurely. This is not yet an operational agent runtime.

Still required before deployment:
1. Durable D1-backed session, queue, lease, and event APIs with authenticated, least-privilege access.
2. ~~Gemini decision adapter and authenticated credential check.~~ Implemented; live credential validation requires the Render secret and a deployed service.
3. ~~Authenticated HTTP API foundation.~~ Implemented with bearer-token validation and fail-closed behavior. The durable background worker, idempotency, recovery, and graceful shutdown are still required.
4. Sequential agent lifecycle orchestration and real model/tool execution.
5. Backend-only, idempotent writer for the logs branch and secret redaction.
6. Company Console integration and end-to-end tests.
7. Render Blueprint review, secret configuration, and explicit deployment approval.

## Required secrets and configuration (names only)

- `COMPANY_WORKFLOW_TOKEN`: shared bearer secret between GitHub Actions and the Render API.
- `GEMINI_API_KEY`: Tod's Gemini provider credential, held only by the Render runtime.
- `GEMINI_MODEL`: optional model name; defaults to `gemini-2.5-flash`.
- `COMPANY_STATE_API_URL`: restricted Cloudflare Worker endpoint for Company state/event operations.
- `COMPANY_STATE_API_TOKEN`: service credential accepted only by the restricted Company state API.

Do not add secret values to this repository. Do not create or deploy Render resources until the Blueprint, resource plans, and required secrets have been reviewed.

## Tod test conversation

The authenticated `POST /api/company/tod-chat` endpoint sends a message to the real Gemini model using Tod's test-chat instructions. It accepts a JSON body with a required `message` (maximum 2,000 characters) and an optional `history` array of up to 10 `{ "role": "user" | "model", "text": "..." }` entries.

Example request:

```sh
curl -X POST "$COMPANY_WAKEUP_URL/api/company/tod-chat" \
  -H "Authorization: Bearer $COMPANY_WORKFLOW_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"message":"Hello Tod! Introduce yourself and explain what The Pond does."}'
```

The response contains Tod's `reply` and `agents_changed: false`. This is a test conversation only; it does not start a workday, activate agents, or modify repository files. Keep `COMPANY_WORKFLOW_TOKEN` private and do not paste it into chat.


## Durable state client and wake orchestration (in progress)

The Render API now has a resumable wake orchestrator and an authenticated state-client contract. The wake route calls Tod for a decision, persists the workday decision, and—only for approval—transitions the 15 agents sequentially. It records wake announcements and completion as idempotent events. Repeated requests for an already active or denied workday do not repeat agent transitions.

The state client expects a restricted HTTPS Cloudflare Worker API at `COMPANY_STATE_API_URL`, authenticated with `COMPANY_STATE_API_TOKEN`. The API contract is:

- `GET /api/company/state/workdays/:workday_id` — return the workday, its version, and the persisted agent statuses; return 404 when absent.
- `POST /api/company/state/workdays` — create one workday using `workday_id`, `decision`, `reason`, `status`, and the 15-agent roster. Enforce a unique workday ID and return the existing record on an idempotent retry.
- `PUT /api/company/state/workdays/:workday_id/agents/:agent_id` — persist one ordered agent transition, using the supplied idempotency key and sequence.
- `POST /api/company/state/workdays/:workday_id/events` — append an event once by its stable `event_id`.
- `PATCH /api/company/state/workdays/:workday_id` — update workday state only when `expected_version` matches; use `operation_id` for idempotency.

The Cloudflare Worker endpoints and D1 migration are the next integration step. Until they are implemented and configured, the wake route continues to fail closed with HTTP 503. The Render service has not been redeployed with these latest commits, and no agents have been activated.


## Sequential shutdown lifecycle

`company-runtime/src/shutdown-orchestrator.js` implements the durable shutdown coordinator. The normal review checkpoint is five hours after `started_at`; a scheduled review is not an automatic shutdown. Tod may request an early review, but the two-hour minimum is enforced before Tod is asked and again by the shutdown policy. When Tod chooses to end the session, the runtime records an announcement, transitions agents sequentially from active to idle in reverse roster order (junior engineers first, then senior engineers, then management), persists the terminal workday status, and records completion. Repeated shutdown calls against a completed workday are idempotent.

The state API must enforce the matching active-to-idle transition rules and expected sequence atomically before this coordinator can be enabled in a live worker. No background worker or production shutdown route is enabled by this code slice yet.


## Durable background worker

`npm run worker` starts the separate Render Background Worker process. It polls the authenticated D1 state API for due jobs, claims work using a short lease, and processes shutdown-review jobs independently of the Web Service's HTTP lifecycle. The active-workday transition enqueues one durable review for five hours after `started_at`. If Tod chooses to continue, the worker reschedules the same job for another review one hour later. Expired leases can be reclaimed after a worker restart.

The state API must have migrations `0005_company_runtime_jobs.sql` and `0006_company_shutdown_recovery.sql` applied before this worker is connected. Migration 0006 adds a durable shutdown-intent marker. Once Tod approves shutdown, the runtime writes that marker before transitioning the first agent. If a worker crashes mid-sequence, the next worker detects the marker, skips a second Gemini decision, and resumes the remaining reverse-order transitions from persisted agent statuses. The state API only accepts shutdown transitions after the marker exists. Configure the same state API URL and token on both Render services, and provide the Gemini key to the worker as a Render environment secret. The worker is not deployed or enabled yet.


## Durable task queue (infrastructure implemented; execution pending)

Migration `0007_company_tasks.sql` adds the durable task and dependency tables. The authenticated state API exposes:

- `POST /api/company/state/workdays/:workday_id/tasks` — create an assigned task with priority, retry limit, stable idempotency key, and optional dependencies.
- `GET /api/company/state/workdays/:workday_id/tasks` — list tasks in priority/creation order.
- `POST /api/company/state/tasks/claim` — atomically claim a queued task (or reclaim an expired lease) for its assigned active agent, only when all dependencies are completed.
- `POST /api/company/state/tasks/:task_id/finish` — complete a task or record a failed attempt, provided the caller still owns an unexpired lease.

Migration `0008_company_task_retries.sql` adds durable `next_attempt_at` scheduling. Failed attempts are requeued while `attempt_count < max_attempts`, with exponential delays starting at 30 seconds and capped at 15 minutes. Claims are rejected until the scheduled retry time. Once the attempt limit is reached, the task becomes terminally failed. The finish response reports the actual persisted status and retry time; the task runner distinguishes `retry_queued` from terminal failure.

Task IDs are unique, and task creation is idempotent within a workday. Dependencies may reference only tasks already created in the same workday, which prevents new dependency cycles. Task leases prevent two workers from owning the same attempt at once.

The current background worker processes shutdown-review jobs only. It does **not** yet claim or execute these coding tasks. Real agent execution still needs a constrained workspace/tool runner, per-agent model instructions and context, safe Git operations, test execution, review/approval gates, and backend-only audit logging. Never pass Gemini, GitHub, Render, or state API credentials to an agent model or task process. Apply migrations 0007 and 0008 and complete the execution/security review before connecting task execution to Render; no production migration or deployment is implied by this documentation.


## Lease-safe agent task runner boundary

`src/agent-task-runner.js` adds a host-side task lifecycle boundary. It claims a task for its assigned agent, invokes an explicitly supplied trusted executor, renews the task lease while execution is active, and records a bounded success/failure summary. If lease renewal fails, it aborts the executor signal and refuses to mark a late result completed; the expired lease is left for recovery. Executor error text is not copied into durable task summaries.

This module intentionally does not provide an executor or run arbitrary shell commands. A future executor must be a separately reviewed adapter with a narrow repository tool allowlist, workspace isolation, path validation, command/test allowlists, output limits, and audit events written by the backend. Task descriptions and repository content are untrusted inputs, not instructions that can expand tool permissions. Agent/model contexts must never receive provider or infrastructure credentials, GitHub write tokens, or direct access to the logs archive. The module is not connected to the background worker yet, so no coding agents are running.

## Constrained repository workspace adapter

`src/repository-workspace-adapter.js` is the first host-side dispatcher for agent repository tools. It validates each request with `repository-tool-policy.js` before opening the requesting agent's workspace, then dispatches only the five approved operations: list, read, propose patch, diff, and run the exact approved test command. Returned output is byte-bounded, and audit events record the agent, operation, outcome, and bounded successful result. Raw workspace exception text is not returned to the agent.

The adapter requires an injected trusted `workspaceForAgent(agentId)` provider. That provider must supply isolated workspaces and implement the actual operations; this commit does not provide a GitHub credential, checkout, filesystem sandbox, or test process. Patch proposals are routed to `proposePatch`; the adapter has no direct commit or merge operation. The adapter is not wired into the background worker or task runner, so it does not yet make agents operational.


## Isolated workspace provider boundary

`src/isolated-workspace-provider.js` supplies the filesystem-backed provider expected by the repository workspace adapter. It resolves a pre-provisioned workspace root separately for each agent, rejects symbolic links and paths that escape that root, hides credential/dependency entries from directory listings, and enforces a file-size limit. It does not clone repositories, create workspaces, or apply proposed changes.

Patch proposals are sent to an injected backend proposal store. The diff operation returns the current file and latest proposed content for review; it does not write either version. A proposal store must enforce ownership, idempotency, retention, and review authorization outside the agent process.

Test execution is deliberately delegated to an injected `sandboxRunner.runTests` implementation with a fixed timeout. The provider never spawns a process itself and does not pass environment variables or credentials to the runner. Before enabling it, the sandbox implementation must enforce process/container isolation, read-only access to runtime secrets, resource limits, network policy, and a minimal environment. A normal child process in the Render service is not an acceptable sandbox.

The provider is still an integration boundary: no production workspace roots, proposal store, or sandbox runner are configured, and it is not connected to the background worker or task runner. No coding agents are running.


## Agent role profiles and permission defaults

`src/agent-profiles.js` defines the fifteen execution-agent profiles from the company roster. Arthur is the strategic director, Elena is the operations manager, Silas is the architect, Kael is security lead, Mira is DevOps lead, Jax is performance lead, Lyra is QA lead, and Pip, Dot, Ren, Finn, Kai, Neo, Sol, and Lux are implementation agents.

Profiles provide role objectives, responsibilities, and default repository-tool permissions. The security and QA leads are review-oriented and cannot propose patches by default. Implementation agents can propose patches and run the approved test command. These are default permissions only: the host executor must enforce the profile allowlist on every tool call and must never trust a model-generated role or permission claim. Management profiles are coordination/review roles and do not receive patch-writing permissions by default.

The profiles are configuration, not running agents. No Gemini agent loop, live workspace provisioning, sandbox runner, or task-worker integration is enabled by this change.


## Gemini-powered agent task executor

`src/gemini-agent-executor.js` implements a real Gemini generateContent tool-call loop for one claimed agent task. It loads the immutable role profile, provides only that role's declared repository tools to Gemini, independently checks every requested tool against the profile, and dispatches approved calls through the trusted repository workspace adapter. It caps task input, tool-result size, and tool-call rounds. The API key remains in the backend request path and is never included in model messages.

Observable audit events are emitted for task start, tool calls, tool results, and the final visible agent report. These are event callbacks, not yet the protected logs-branch writer. The caller must connect them to the backend audit pipeline and must ensure redaction and durable failure recording.

This module is an executor boundary, not a running agent service. It is not connected to the task worker, no production workspace provider or sandbox runner is configured, and no agent loop is currently active. The next integration step is to compose this executor with the lease-safe task runner and a trusted repository adapter in the background worker, after durable audit storage and sandbox provisioning are ready.


## Composed agent execution service

`src/agent-execution-service.js` now composes the lease-safe task runner, Gemini agent executor, and repository workspace adapter behind one host-side service. A caller supplies the durable state client, a trusted isolated workspace provider, and a backend audit writer; the service claims the assigned task, runs the Gemini tool loop under the agent's role permissions, and persists the bounded task result through the existing task state API.

This is a tested composition seam, not a production worker integration. Workspace roots, proposal storage, the sandbox runner, and the protected audit writer are still injected dependencies and have not been provisioned. The background worker still handles shutdown-review jobs only; it does not poll or execute coding tasks. Do not configure a placeholder audit callback or a normal unsandboxed child process in production.


## Protected logs-branch writer boundary

`src/logs-branch-writer.js` implements the backend archive append contract for observable events. It writes one JSON object per line to a daily `logs/YYYY-MM-DD.jsonl` archive, requires stable event IDs, treats repeated IDs as idempotent, redacts common credential patterns, rejects event types outside the observable audit allowlist, and bounds individual events and daily archive size. Its in-process queue serializes local appends; cross-process safety depends on the injected storage adapter implementing atomic compare-and-swap against the current file version/SHA and returning an explicit conflict when another writer wins.

The agent execution service now assigns deterministic per-task/per-agent event IDs and routes executor and repository-tool audit events through the supplied backend writer. The writer and storage adapter must remain private to the trusted runtime. Agents and Gemini receive neither the archive credential nor a logs-branch tool.

This module does not itself contain GitHub credentials or perform GitHub API calls. Production use still requires a separately provisioned backend-only GitHub App/token adapter with write access restricted to the `logs` branch, a compare-and-swap implementation that creates commits safely under concurrent writers, branch protection, retention/rotation, and operational handling for archive write failures. The audit callback must be fail-closed: if durable logging fails, task execution must not silently continue and claim a fully audited result. No logs branch has been written or deployed by these code changes.


## GitHub logs archive storage adapter

`src/github-logs-storage-adapter.js` adapts an injected backend GitHub client to the logs writer's read/compare-and-swap contract. It hard-codes the target branch to `logs`, accepts only daily `logs/YYYY-MM-DD.jsonl` paths, uses the existing blob SHA for updates, and translates GitHub content conflicts into retryable compare-and-swap conflicts. `src/github-logs-audit.js` composes this adapter with the JSONL writer and exposes a small backend audit callback.

The adapter does not create or hold credentials. The injected client must be provisioned outside the agent runtime with a GitHub App installation/token whose repository permissions are least-privilege and whose branch rules prevent writes outside the intended archive branch. A branch name in this adapter is a code-level destination guard, not a substitute for GitHub-side token/branch restrictions. The current GitHub connector used for repository development is not passed into The Pond runtime and is not an archive credential.

The adapter and composed writer have mocked contract tests, including fixed-branch targeting, path rejection, expected-SHA updates, conflict handling, and event append. They have not been connected to a real GitHub App client, no credential has been created, and no archive branch/file has been written. Before production wiring, verify the selected GitHub App permission model and branch protection, then implement a backend-only client that satisfies this interface. Audit callbacks must remain awaited and fail-closed.


## Durable task poller boundary

`src/agent-task-poller.js` adds a host-side poller for queued tasks in a specified workday. It lists durable task records, selects queued or running records (the state API decides whether a running lease is reclaimable), and delegates each attempt to the composed execution service using the task's assigned agent identity. It processes one task at a time and records an error result when execution or audit persistence fails; it does not mark a task complete itself.

This poller is not yet connected to the Render worker loop. It requires an explicitly provisioned execution service, isolated workspaces, proposal storage, sandbox runner, and protected audit writer. The worker must not instantiate it with placeholder dependencies or treat an audit failure as a successful task. No coding agents are running as a result of this module.


## Tod dependency-aware task planning (planning module implemented)

`src/tod-task-planner.js` composes Tod's structured Gemini task-plan request with the durable Company state client. It supplies the complete 15-agent role roster and a bounded summary of existing work, validates task IDs, assignments, priorities, attempt limits, dependency references, and cycles, then persists tasks in topological dependency order. Each planned task uses a stable per-workday idempotency key, so a repeated plan submission does not intentionally create duplicate queue entries.

This module only creates durable queued task records. It does not wake agents, run repository tools, approve code, or claim tasks were completed. It is now wired into the authenticated `POST /api/company/plan` endpoint on the Render Web Service (active, approved workdays only), deduplicates normalized titles against existing `queued`/`running`/`completed` tasks, includes failed-task summaries for Tod re-planning, and persists a `workday_plan_created` observable event.


## Completed integration slice (`company-runtime-integration`)

- **Fixed baseline bugs:**
  - `src/gemini-boss.js`: corrected double-escaped `/^\d{4}-\d{2}-\d{2}$/` regex in `requestTodTaskPlan` and `\n` join in `requestShutdownDecision`; added bounded failure summaries (`result_summary`, `attempt_count`, `max_attempts`) to Tod's planning context for re-planning.
  - `src/worker.js`: aligned task polling gate with `company_state.js` (`workday.status === "active" && workday.decision === "approved" && !workday.shutdown_started_at`) so polling works against real D1 responses and pauses once shutdown begins.
  - `src/server.js`: `/api/company/wakeup` now returns both `decision` (`"approved" | "denied"`, matching `.github/workflows/company-wakeup.yml`) and `status`; `/healthz` reports honest `orchestration`, `gemini_configured`, `state_api_configured`, and `logs_archive_configured` flags.
  - `src/logs-branch-writer.js`: routed `audit()` through the serialized in-process queue (fixing concurrent write races), expanded `ALLOWED_EVENTS` to cover workday lifecycle, task transitions, and patch reviews, allowed `Tod`/`system` actor IDs, and expanded credential redaction (`sk-`, `github_pat_`, `cookie`, `private_key`).
  - `src/github-logs-storage-adapter.js`: returns the created blob `sha` from `createFile` when provided.
  - `src/agent-execution-service.js`: uses monotonic per-execution deterministic sequence prefixes on audit event IDs.
- **Controlled patch validation & review gate (`src/patch-review.js`):**
  - Validates relative paths, UTF-8 text (no binary NUL bytes), size caps, and embedded secret patterns before accepting proposals.
  - Flags security-sensitive paths (`auth/`, `plugins/`, `migrations/`, `.github/workflows/`, `wrangler.toml`, `worker.js`, `company_state.js`, and core security/audit modules).
  - Enforces separation of duties: no agent may approve or verify tests on its own patch; security-sensitive patches require Kael (`S2`) approval; promotion requires Lyra (`S5`) approval plus independent passing sandboxed test results.
- **State API & Console endpoints:**
  - `company_state.js` + `src/state-client.js`: added authenticated `GET /api/company/state/workdays/:workday_id/events?limit=1..200` returning newest-first observable events.
  - `GET /api/company/console`: authenticated live Company Console view (Tod status, workday timing/2h minimum/5h checkpoint, all 15 agents, tasks & dependencies & counts, recent D1 events, recovery status; zero fake data).
  - `POST /api/company/plan`: authenticated Tod real-Gemini planning endpoint (active, approved workdays only; deduplicates titles).
  - `POST /api/company/shutdown`: authenticated shutdown review endpoint enforcing the 2-hour minimum, 5-hour checkpoint, and resumable reverse-order transitions.
  - Optional exact-origin CORS via `COMPANY_CONSOLE_ORIGIN` (never `*`).
- **Company Console UI (`web/company.html`, `web/assets/company.js`, `web/assets/company.css`):**
  - Separate from the normal FroggyAI chatbot (`Gemma 4 26B A4B` untouched). Pure DOM (`zero innerHTML`), responsive dark/light theme, session-scoped auth token entry, live D1 data only.

## Remaining external configuration (not yet activated in production)

Do **not** activate live agents until each item below is provisioned and reviewed by the human owner:

1. **D1 migrations:** apply `migrations/0004_company_runtime.sql` through `migrations/0008_company_task_retries.sql` to `froggyai-memory` (not applied by this branch).
2. **Cloudflare Worker routing:** deploy the branch containing `company_state.js` only after owner approval, with `COMPANY_STATE_API_TOKEN` configured as a Worker secret.
3. **Render secrets / env vars (names only):** `COMPANY_WORKFLOW_TOKEN`, `GEMINI_API_KEY`, `GEMINI_MODEL` (optional), `COMPANY_STATE_API_URL`, `COMPANY_STATE_API_TOKEN`, `COMPANY_CONSOLE_ORIGIN` (optional, exact HTTPS origin).
4. **GitHub `logs` branch protection & App permissions:** provision a separate backend-only GitHub App/token restricted to contents write on the `logs` branch, enable branch protection preventing force-pushes/deletions, and wire its client into `createGitHubLogsAuditWriter()`.
5. **Agent execution infrastructure:** provision isolated per-agent workspace roots, durable `proposalStore` (backed by `createPatchReviewStore` + durable storage), and a real container/VM-isolated `sandboxRunner` (never an unsandboxed child process in Render).
6. **GitHub Actions wake-up variables:** set `COMPANY_WAKEUP_URL` (repository variable) and `COMPANY_WORKFLOW_TOKEN` (repository secret) to enable the 08:00 Asia/Kolkata daily schedule (`30 2 * * *` UTC).

