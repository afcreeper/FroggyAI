# FroggyAI MCP server

FroggyAI exposes a remote Model Context Protocol (MCP) endpoint at `/mcp` using JSON-RPC over HTTP.

## Endpoint and authentication

Use the HTTPS URL `https://<your-froggyai-host>/mcp`. Public service tools can be called without account authentication. Account tools require an existing Connected Apps access token in the HTTP header:

```http
Authorization: Bearer <access_token>
Content-Type: application/json
```

The token must be active, unexpired, and not revoked. It is validated against the existing Connected Apps grant table. Never place it in a URL, source file, chat transcript, or log.

## Tools

### Public tools

- `froggyai_status`: returns public service status and whether a chat backend is configured.
- `froggyai_chat`: sends one message to FroggyAI and returns a reply. It is stateless, does not save chat history, and is rate-limited.

### Account tools

| Tool | Scope | Purpose |
| --- | --- | --- |
| `get_me` | `chats:read` | Read the identity of the authorizing FroggyAI account. |
| `list_conversations` | `chats:read` | List up to 100 conversations owned by that account. |
| `get_conversation` | `chats:read` | Read one owned conversation and up to its latest 200 messages. |
| `create_conversation` | `chats:write` | Create an empty conversation. |
| `rename_conversation` | `chats:write` | Rename an owned conversation. |

The account owner must approve the Connected Apps grant. A read-only grant cannot create or rename conversations. Every conversation query is constrained by the owner ID from the validated token; callers cannot provide or override an account ID. Missing, malformed, invalid, expired, and revoked tokens fail closed.

## Client setup

1. Register the client using the existing Connected Apps client registration/allowlist process.
2. Request only the scopes needed: `chats:read`, and optionally `chats:write`.
3. Complete the owner-approved Connected Apps authorization-code flow with PKCE.
4. Configure the MCP client to send the resulting bearer token to the HTTPS `/mcp` endpoint.

This implementation reuses the existing Connected Apps authorization flow. It does not yet provide MCP OAuth discovery endpoints or automatic dynamic client registration. Client-specific setup requirements depend on the MCP host.

## Smoke testing

After deploying to a test environment and obtaining a test account token, run:

```sh
FROGGYAI_MCP_URL="https://<test-host>/mcp" FROGGYAI_MCP_TOKEN="<test-token>" node scripts/mcp-smoke-test.mjs
```

The script checks initialization, tool discovery, account identity, and conversation listing. It does not modify account data by default. To additionally create a disposable empty conversation, set `MCP_SMOKE_WRITE=1`; remove it from the account manually after the test.

## Current limits

- No access to saved memories, account settings, plugin administration, or administrative actions.
- No message sending, conversation deletion, or bulk edits.
- Public chat is stateless and rate-limited independently of account tools.
- Do not test against a production account until the owner has reviewed the scopes and intended operations.


## MCP console commands in Froggy chat

In the FroggyAI chat console, a message beginning with `mcp_call:` is routed directly through FroggyAI's MCP server (`tools/list` dynamic discovery → JSON Schema argument validation → JSON-RPC `tools/call` execution) without relying on an LLM rewrite to display the output. For example:

```text
mcp_call: github_list_files(owner="afcreeper", repo="FroggyAI")
```

- **Dynamic discovery:** Any tool published by `/mcp` (`froggyai_*`, `get_me`, `list_conversations`, `get_conversation`, `create_conversation`, `rename_conversation`, and `github_*`) can be invoked by name as long as the caller is authorized for it.
- **Safe parsing:** Accepts named scalar arguments (quoted strings, numbers, booleans, and `null`). For `github_*` tools, `owner` + `repo` is normalized to `owner/repo`. Expressions, duplicate keys, malformed syntax, and shell commands are rejected—never evaluated.
- **Authorization & approvals:** If an `Authorization: Bearer` Connected Apps token is supplied, its scopes (`chats:read`, `chats:write`, `github:read`, `github:write`) are strictly enforced. Under a console session without a bearer token, GitHub tools remain restricted to the workspace owner and `afcreeper/FroggyAI`, account tools stay bound to the signed-in user, and write tools continue through the GitHub approval policy (`github_approvals` queue) without modifying the repository until approved.
- **Output & errors:** Returns the actual redacted MCP JSON result (never leaking tokens/keys) or a clear error for malformed syntax, unknown tools, invalid arguments, authorization failures, or MCP/GitHub server errors.
- **Model-emitted calls:** In `/github` chat mode, tool calls emitted by Froggy (`mcp_call:` or `FROGGYAI_GITHUB_TOOL:`) also execute through `/mcp` `tools/list` + `tools/call`, and returned data is passed back to the model marked as untrusted reference data.

## Multi-MCP execution & custom servers

`mcp_runtime.js` extends FroggyAI chat with an agentic multi-step, multi-server MCP execution loop:

- **Dynamic multi-server discovery:** Queries the built-in FroggyAI MCP server alongside all enabled custom HTTPS MCP servers (`env.CUSTOM_MCP_SERVERS` and D1 `mcp_servers` table from `migrations/0004_mcp_servers.sql`). Custom server tools are registered under collision-free `mcp__<serverId>__<toolName>` IDs while preserving the original `serverId` and `toolName`. Discovery uses a 60s cache invalidated on plugin/server mutations or `?refresh=1`.
- **Parallel reads & sequential writes:** Models can invoke multiple tools per turn via `MCP_CALLS: [...]` (or multiple `mcp_call:` lines). Independent read-only tools execute concurrently (default limit `4`), while write operations execute sequentially. If a write hits an `ask` policy, it pauses with `status: "awaiting_approval"` and dependent writes pause as `cancelled` (`pausedForApproval: true`) without executing.
- **Persistent conversation context:** Completed/failed/approval-paused calls return compact redacted `toolHistory` records so follow-up user messages retain context without re-running tools.
- **Safety & reliability:** Defaults enforce `maxIterations=8`, `maxToolCalls=20`, `maxDurationMs=60000`, `perCallTimeoutMs=15000`, identical-call repeat blocking (>2), `AbortSignal` cancellation, HTTPS-only SSRF validation (blocking private/loopback/link-local hosts and credentials), and secret redaction across arguments, outputs, errors, and logs.
- **Server management API (workspace owner only):**
  - `GET /api/mcp/servers` — list built-in and custom MCP servers (never returns raw env secrets; exposes `hasAuth`).
  - `POST /api/mcp/servers` — register/update a custom HTTPS MCP server (`authEnvVar` name only, `permissionMode`: `allow | ask | deny`).
  - `DELETE /api/mcp/servers/:id` — remove a custom MCP server.
  - `GET /api/mcp/tools?refresh=1` — list discovered tools and server health statuses.
- **Live SSE streaming on `/api/chat`:** Passing `stream: true` or `Accept: text/event-stream` streams `event: status`, `event: activity` (updating cards live through `waiting`, `running`, `awaiting_approval`, `completed`, `failed`, `cancelled`), `event: final`, and `event: error`.

