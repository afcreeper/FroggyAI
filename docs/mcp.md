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
- **Authorization & approvals:** If an `Authorization: Bearer` Connected Apps token is supplied, its scopes (`chats:read`, `chats:write`, `github:read`, `github:write`) are strictly enforced. Under a console session without a bearer token, GitHub tools remain restricted to the workspace owner and `afcreeper/FroggyAI`, account tools stay bound to the signed-in user, and ordinary non-destructive write tools execute directly for the owner-authorized MCP coding agent; explicit denies, GitHub App scopes, and repository boundaries still apply. Destructive/admin actions remain denied unless separately granted.
- **Output & errors:** Returns the actual redacted MCP JSON result (never leaking tokens/keys) or a clear error for malformed syntax, unknown tools, invalid arguments, authorization failures, or MCP/GitHub server errors.
- **Model-emitted calls:** In `/github` chat mode, tool calls emitted by Froggy (`mcp_call:` or `FROGGYAI_GITHUB_TOOL:`) also execute through `/mcp` `tools/list` + `tools/call`, and returned data is passed back to the model marked as untrusted reference data.
