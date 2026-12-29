# FroggyAI Company Runtime (Render)

This directory is the separate Render-hosted runtime for the Company agent system. It must not replace the normal FroggyAI chatbot or the existing Cloudflare Worker.

## Intended deployment shape

- Render web service: authenticated wake-up and control API used by GitHub Actions and the Company Console.
- Render background worker: durable orchestration loop that processes queued Company work independently of browser sessions.
- Cloudflare D1: canonical durable Company state and event data, accessed through a narrowly scoped authenticated Cloudflare Worker API. The Render runtime must not receive general Cloudflare credentials or direct access to unrelated chatbot data.
- GitHub logs branch: append-only transcript and audit archive. Only a backend archive writer may write to this branch; agents must never receive Git credentials.
- Gemini: management/boss decision provider, configured through a Render secret. No Gemini credential is stored in GitHub Actions or source control.

The web API and background worker are separate processes because Render background workers do not receive inbound HTTP requests. They coordinate through durable state/queue storage; in-memory state is not authoritative.

## Workday rules

- GitHub Actions requests a wake-up decision every day, including weekends, at 08:00 Asia/Kolkata.
- Gemini is the boss and must explicitly approve or deny the start.
- If approved, the runtime announces wake-up and transitions the 15 agents from idle to active one at a time.
- Agents may not start assigned work until the wake-up sequence is complete and Gemini authorizes the session.
- The hard minimum workday duration is two hours. The runtime enforces this independently of Gemini's output.
- Five hours is the normal review checkpoint, not an automatic shutdown. Gemini can choose to continue; a shutdown request is still subject to the two-hour minimum.
- Shutdown is announced and agent transitions from active to idle are persisted one at a time.
- Session state and transition progress must survive process restarts. Repeated GitHub Actions requests must be idempotent for the same workday.

## Current implementation status

The current code slice defines the 15-agent roster and workday timing guard, adds a Node HTTP API with bearer-token authentication, and adds a Gemini structured-decision adapter. The API intentionally returns HTTP 503 after a Gemini decision until the durable state API and session orchestrator are connected; it never reports a workday as started prematurely. Tests are present but have not yet been executed in this environment. This is not an operational agent runtime.

Still required before deployment:
1. Durable D1-backed session, queue, lease, and event APIs with authenticated, least-privilege access.
2. ~~Gemini decision adapter with strict structured-output validation and safe failure behavior.~~ Implemented as a standalone adapter; integration is not yet operational.
3. ~~Authenticated HTTP API foundation.~~ Implemented with bearer-token validation and fail-closed behavior. The durable background worker, idempotency, recovery, and graceful shutdown are still required.
4. Sequential agent lifecycle orchestration and real model/tool execution.
5. Backend-only, idempotent writer for the logs branch and secret redaction.
6. Company Console integration and end-to-end tests.
7. Render Blueprint review, secret configuration, and explicit deployment approval.

## Required secrets and configuration (names only)

- COMPANY_WORKFLOW_TOKEN: shared bearer secret between GitHub Actions and the Render wake-up API.
- GEMINI_API_KEY: Gemini boss provider credential, held only by the Render runtime.
- COMPANY_STATE_API_URL: restricted Cloudflare Worker endpoint for Company state/event operations.
- COMPANY_STATE_API_TOKEN: service credential accepted only by the restricted Company state API.

Do not add secret values to this repository. Do not create or deploy Render resources until the Blueprint, resource plans, and required secrets have been reviewed.
