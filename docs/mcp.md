# FroggyAI MCP server

FroggyAI exposes a remote Model Context Protocol (MCP) endpoint at `/mcp` using Streamable HTTP.

## Current tools

- `froggyai_status`: returns public service status and whether a chat backend is configured.
- `froggyai_chat`: sends one message to FroggyAI and returns a reply.

The first version is intentionally stateless and public. It does not expose account memories, saved chats, user records, plugin administration, or other private data. Chat calls require the D1 binding and are limited to 5 requests per source IP per 10 minutes. Each message is limited to 2,000 characters. The chat tool does not save conversation history.

## ChatGPT connection

1. Deploy the FroggyAI Worker with the MCP route.
2. Confirm that `https://<your-worker-host>/mcp` is reachable over HTTPS.
3. In an eligible ChatGPT web workspace, open **Plugins → + → Add custom MCP server**.
4. Name it **FroggyAI**, enter the HTTPS `/mcp` URL, and select **No authentication** for this public first version.
5. Review the tools and test `froggyai_status`, then `froggyai_chat`.

Custom MCP connections are currently documented for ChatGPT Business and Enterprise/Edu workspaces on the web. Availability and permissions depend on the workspace. The Android app does not provide the custom MCP server setup flow.

## Security boundary and next phase

This first version deliberately exposes no user-specific data and no write operations. Do not add private memory or account tools to a no-auth server. To expose personal memories safely, add a standards-compliant OAuth 2.1 authorization server (including discovery, PKCE, token issuance/refresh, and resource-server token validation) and map the connected identity to a FroggyAI user. A static API key is not a supported substitute for ChatGPT custom MCP OAuth.

## Protocol

The endpoint supports JSON-RPC `initialize`, `ping`, `tools/list`, `tools/call`, and MCP notifications over POST. It is stateless and does not require a Durable Object.
