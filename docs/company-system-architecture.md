# FroggyAI Company System

## Purpose

The Company is FroggyAI's software-development agent team. It is not a roleplay layer. Agent statements about code, tests, repository changes, or deployments must be backed by real tool results.

## Workforce

### Management
- M1 Arthur — strategic direction and priority.
- M2 Elena — task decomposition, assignments, and coordination.

### Senior engineering
- S1 Silas — architecture and structural review.
- S2 Kael — security and permission review.
- S3 Mira — CI/CD and release engineering.
- S4 Jax — performance and resource review.
- S5 Lyra — QA, regression testing, and validation.

### Implementation
- J1 Pip
- J2 Dot
- J3 Ren
- J4 Finn
- J5 Kai
- J6 Neo
- J7 Sol
- J8 Lux

Juniors implement scoped tasks using tools explicitly granted by the orchestrator. Seniors review actual diffs and test evidence. Managers coordinate; they do not bypass permission enforcement.

## Runtime architecture

- The current production API is a Cloudflare Worker in this repository (worker.js) with a D1 binding (DB). Do not assume a Render service exists or move the chat backend without a separate architecture decision.
- The existing Gemma 4 26B A4B chat backend remains in place until FCT 1.4 is complete.
- The Company runtime is being implemented as a separate Render-hosted path: a public web API accepts authenticated control requests, while a background worker performs durable orchestration. It must not silently replace the normal chat backend.
- Cloudflare D1 remains the canonical durable state store, exposed to Render only through a restricted authenticated Company API. The Render runtime must not receive broad Cloudflare credentials.
- Render service creation and deployment require a reviewed Blueprint, configured secrets, and explicit owner authorization.
- Agent execution must be durable and resumable. Browser lifetime must not own task lifetime.
- Agent tools must be server-side, least-privilege, allow-listed, and scoped to a task and repository.
- Agents must not receive production secrets or credentials they do not need.

## Repository access model

- main: application source and reviewed implementation changes.
- logs: Company conversation and audit archive only.
- Agents must not receive read or write credentials for logs.
- The orchestration backend is the only writer to logs; the Company Console is read-only.
- Development agents may work only in explicitly authorized source-code scopes. Changes to production source, permission policy, credentials, deployment configuration, or safety controls require the applicable approval gate.
- The backend must enforce these boundaries independently of agent prompts.

## Transcript requirements

Every actual message communicated by an agent is persisted as its own ordered event, preserving exact text, speaker, task ID, timestamp, and sequence. Tool starts, tool results, file changes, test results, review decisions, and task state changes are separate events. Do not replace the transcript with summaries or generate dialogue that did not occur.

Private model reasoning is never logged. Only communicated agent messages and observable actions/results are archived.

The logs branch defines the JSONL archive contract and access rules in its README. The runtime must redact secrets, assign IDs and server timestamps, append idempotently, and record failures as well as successes.

## Execution lifecycle

1. Create a task with an owner-visible objective and risk classification.
2. Arthur sets the strategic goal; Elena creates scoped work items.
3. Silas proposes architecture; Kael reviews security boundaries; other seniors provide relevant design guidance.
4. A junior receives a scoped implementation assignment and the minimum required tools.
5. The backend executes real repository/tool operations and records each operation.
6. Lyra runs the required tests; seniors review diffs and evidence.
7. The orchestrator reports verified outcomes. Failed checks remain failures; no agent may claim success without evidence.
8. Deployment is a separate action and requires explicit owner authorization.

## Initial implementation milestones

1. Archive backend and access boundary: authenticated event ingestion, sequence/idempotency, secret redaction, and backend-only logs branch writer.
2. Durable task runtime: persistent task state, retries, cancellation, and recovery independent of the browser.
3. Agent orchestration: role-specific prompts, actual model calls, structured handoffs, and bounded collaboration.
4. Tool execution: repository read/write, tests, and review tools behind server-side allow-lists and existing permission policy.
5. Company Console: live read-only transcript, task status, tool evidence, filters, and reconnect support.
6. Verification: unit/integration tests, permission-denial tests, tamper-resistance checks, and end-to-end task tests.

## Current status

The archive branch and its initial contract have been created. The agent runtime, backend writer, task engine, tool execution, and Company Console are not yet implemented. Do not present the Company as operational until those components are implemented and verified.
