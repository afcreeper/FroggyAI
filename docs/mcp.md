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


## GitHub console commands in Froggy chat

In the FroggyAI chat UI, a message beginning with `mcp_call:` is routed to the connected GitHub tool flow automatically. For example:

```text
mcp_call: github_list_files(owner="afcreeper", repo="FroggyAI")
```

The command form accepts named scalar arguments (quoted strings, numbers, booleans, and `null`). The owner/repository pair is normalized to `afcreeper/FroggyAI`. The chat integration is intentionally restricted to that repository and to its existing read/write tool allowlists; write operations continue through the GitHub approval policy. The parser never evaluates JavaScript or arbitrary expressions.

The same command format can be emitted by Froggy as its tool-call response. FroggyAI executes the tool, adds the returned data to the model context as untrusted repository data, and then asks Froggy to produce the user-facing answer.
