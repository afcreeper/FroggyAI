# FroggyAI REST bridge

The REST bridge is a thin adapter over the existing public MCP tools. It does not
create a second MCP server and does not expose private account, memory, or GitHub
tools.

## Base URL

`https://froggyai.pages.dev`

## Endpoints

### `GET /api/bridge/status`

Returns the structured result from the existing `froggyai_status` MCP tool.

Example:

```sh
curl https://froggyai.pages.dev/api/bridge/status
```

### `POST /api/bridge/chat`

Sends one message to the existing `froggyai_chat` MCP tool. This is stateless:
it does not read or save account memories or conversation history.

Request:

```http
POST /api/bridge/chat
Content-Type: application/json

{"message":"Hello from an API client"}
```

Response:

```json
{"reply":"..."}
```

Messages must contain 1–2,000 characters. The bridge accepts only the
`message` property and forwards requests through the existing MCP endpoint,
so the MCP public-chat rate limit still applies.

### `GET /api/bridge/openapi.json`

Returns an OpenAPI 3.1 document describing the status and chat endpoints. This
can be used by API clients that support importing OpenAPI specifications.

## Security and limitations

- Only the public status and stateless chat tools are exposed.
- The bridge does not expose account conversations, private memories, GitHub
  actions, or custom MCP tools.
- The existing MCP rate limit and validation remain in force for chat.
- The public chat endpoint is not an authenticated account connection.
- Do not add secrets or bearer tokens to these public requests.
- This adapter does not make ChatGPT Free automatically able to call arbitrary
  APIs. A client still needs a supported way to import/use the OpenAPI API.
- The bridge code is part of the Worker source. It becomes live only after the
  normal Cloudflare deployment process publishes the updated Worker.

## Quick test

```sh
curl -s https://froggyai.pages.dev/api/bridge/status

curl -s https://froggyai.pages.dev/api/bridge/chat \
  -H 'Content-Type: application/json' \
  -d '{"message":"Say hello in one sentence."}'
```
