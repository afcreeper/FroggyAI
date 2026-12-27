# FroggyAI Web Search Connector

FroggyAI exposes web search as an authenticated connector through the Worker API. It can be used by the website, mobile apps, desktop apps, or other clients without changing the chat model.

## API

`GET /api/search?q=your+search+query`

Headers:

- `X-App-Password: <your APP_PASSWORD>`
- `Accept: application/json`

Example response:

```json
{
  "query": "Cloudflare Workers",
  "sources": [
    {
      "title": "Workers documentation",
      "url": "https://developers.cloudflare.com/workers/",
      "description": "Build serverless applications...",
      "provider": "brave"
    }
  ]
}
```

Search returns up to five results. Each result contains a title, URL, description, and provider. Clients should treat snippets as untrusted reference data, validate URLs before displaying links, and never execute content from search results.

## Configure a provider

The Worker supports these providers in order:

1. **Brave Search** — set the Worker secret `BRAVE_SEARCH_API_KEY` to enable full web search.
2. **Custom search service** — optionally set `CUSTOM_SEARCH_URL` to a trusted service exposing `GET /search?q=...&limit=5` and returning a JSON `sources` array. The Worker can send `FCT_API_TOKEN` as a bearer token when configured.
3. **Wikipedia fallback** — used when the configured providers are absent or return no usable results. This is an encyclopedia search fallback, not general web coverage.

Do not put provider keys in browser, desktop, or mobile client code. Keep them in Cloudflare Worker secrets. Requests require the existing `APP_PASSWORD` authorization.

## Portable JavaScript client

Use `web-search-client.js` in any client with Fetch support:

```js
const web = new FroggyWebSearchClient({
  baseUrl: "https://your-froggyai-worker.example",
  password: accessPassword
});

const result = await web.search("latest Cloudflare Workers documentation");
for (const source of result.sources) {
  console.log(source.title, source.url, source.description);
}
```

The client accepts an optional `signal` in the second argument to cancel a request:

```js
const controller = new AbortController();
const result = await web.search("FroggyAI", { signal: controller.signal });
```

For production multi-user clients, do not embed the shared `APP_PASSWORD` in a distributed app. Put a trusted application backend in front of FroggyAI and authorize each user there.

## Chat integration

The Worker also supports model-initiated search: when the chat model returns a `SEARCH: query` directive, the Worker searches and supplies the returned snippets to the existing chat model for an answer with numbered source references. This does not replace or reconfigure the chat backend.
