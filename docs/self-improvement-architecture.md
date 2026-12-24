# FCT Self-Improvement Architecture (Planned)

This document describes a planned, supervised system for improving FCT. It is a design proposal, not an implemented or autonomous feature.

## Goals

FCT may use specialized AI agents to propose, implement, review, and evaluate improvements to its own software and model pipeline. The system must keep changes auditable, testable, and reversible.

## Roles

### Developer AI
- Receives a scoped task from the Senior Developer.
- Works only in an isolated development branch or sandbox.
- Produces code changes, tests, and a concise change report.
- Cannot merge to the protected production branch, change credentials, or deploy.

### Senior Developer AI
- Breaks approved goals into tasks and coordinates Developer agents.
- Reviews architecture, code quality, test coverage, and compatibility.
- Rejects incomplete or unsafe work and requests revisions.
- Sends significant proposals to the Director.

### Director AI
- Sets priorities for the FCT improvement roadmap.
- Reviews proposals and evidence from the Senior Developer.
- Classifies the risk and impact of each proposed change.
- Requests independent review when appropriate.
- Cannot override mandatory human approval gates.

### Independent reviewer: DeepSeek API
- Can provide a second opinion on code diffs, test reports, and change proposals.
- Returns a structured recommendation: `APPROVE`, `REJECT`, or `ESCALATE_TO_HUMAN`, plus reasons and identified risks.
- Is an advisory reviewer, not an execution authority.
- Must not receive secrets, API keys, private user data, or unrestricted production access.

### Human owner
- Retains final authority over major, sensitive, or irreversible changes.
- Can approve, reject, or request revisions.
- Can pause the self-improvement system at any time.

## Approval policy

| Change category | Required review |
| --- | --- |
| Documentation and isolated test additions | Developer + Senior Developer |
| Small, reversible bug fixes | Senior Developer; independent review when useful |
| New features or dependency changes | Senior Developer + Director |
| Model, training-pipeline, or system-architecture changes | Director + independent review + human approval |
| Production deployment, data migrations, credential changes, or changes to safety/security controls | Explicit human approval |
| Removing safeguards, disabling audit logs, or bypassing approval gates | Reject |

A model's recommendation must never directly deploy code. Approval and execution are separate operations enforced by ordinary software permissions and policy checks.

## Workflow

1. **Identify:** Monitoring or evaluation results identify a possible weakness.
2. **Propose:** The Developer or Senior Developer creates a written proposal describing the problem, expected benefit, scope, and risks.
3. **Classify:** The Director assigns a risk category and determines the required approvals.
4. **Implement:** Developer agents work in an isolated branch or sandbox with least-privilege access.
5. **Test:** Automated tests, regression checks, security checks, and relevant benchmarks run.
6. **Review:** Senior Developer reviews the diff and evidence. DeepSeek may independently review the proposal and results.
7. **Decide:** The Director records a recommendation. Changes requiring human approval remain blocked until the owner responds.
8. **Release:** Only a separate, permission-controlled release process can deploy an approved change.
9. **Monitor and roll back:** Track the release and revert it if health checks or evaluations fail.

## If the human owner is unavailable

For low-risk, reversible work, the system may continue analysis, create a draft change, and run tests. It must not automatically deploy merely because the owner is unavailable.

For major changes, the system records the proposal and waits. An API reviewer such as DeepSeek can recommend approval or rejection, but cannot replace the human approval gate.

## API integration notes

DeepSeek is a possible independent reviewer through its API. Provider credentials must be stored as server-side secrets (for example, environment variables or a secrets manager), never committed to GitHub or exposed to the browser.

The reviewer should receive only the minimum necessary sanitized context. Its output must be parsed and validated against an allow-listed schema. Treat model output as untrusted input; do not execute commands or apply patches solely because a model said `APPROVE`.

## Auditability and safeguards

- Use version control and protected production branches.
- Keep development work isolated from production credentials and user data.
- Require automated tests and human approval for high-impact changes.
- Record proposals, reviewers, decisions, test results, and release identifiers.
- Keep backups and a tested rollback path.
- Enforce permissions outside the AI prompts; prompts alone are not security controls.
- Never allow an agent to modify its own approval policy or grant itself additional permissions.

## Current implementation status

The roles, approval workflow, and DeepSeek review integration described here are **planned**. This document does not mean that autonomous development agents, API calls, approval enforcement, or deployment automation are currently implemented in FroggyAI.
