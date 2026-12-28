# Web Fetch plugin

The `web_fetch` plugin retrieves bounded text from public HTTP(S) webpages. Call it through `invokePluginTool(env, { pluginId: "web_fetch", toolName: "web_fetch", params: { url, max_chars } })`.

It rejects non-HTTP(S) schemes, URL userinfo, non-standard ports, localhost and `.local` names, Google metadata hosts, private/loopback/link-local IPv4 and local/private IPv6 literals. Redirects are manual, limited to three hops, and each target is revalidated. Requests time out after 10 seconds; response bodies are capped at approximately 100 KB and text is limited to 50,000 characters maximum.

Returned page text is explicitly wrapped as untrusted external data with a security notice. Response headers are not returned. No environment variables, API keys, or third-party dependencies are required.

The Worker imports `plugins/web_fetch/index.js` for registration. This plugin is callable through the generic Plugin Manager but is not wired into the chat loop.
