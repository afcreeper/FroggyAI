# FroggyAI Web Search Connector

FroggyAI has two independent search modes. Search runs in the Worker and does not call FCT or DeepSeek just to retrieve results. If a model-generated answer is requested after search, that answer still uses the configured chat model.

## Choose a provider

Set the Worker variable `SEARCH_PROVIDER`:

- `builtin` (default): keyless DuckDuckGo HTML search, with Wikipedia as a fallback. No search API key is required.
- `custom`: call the user's own search API configured with the variables below.

The built-in provider is a public, keyless search source; availability and result format are controlled by that provider, not FroggyAI.

## Custom Search API

Set these Cloudflare Worker variables/secrets:

| Variable | Purpose | Default |
|---|---|---|
| `SEARCH_PROVIDER` | `builtin` or `custom` | `builtin` |
| `CUSTOM_SEARCH_URL` | Full endpoint URL (for example `https://search.example/api/search`) | — |
| `CUSTOM_SEARCH_METHOD` | `GET` or `POST` | `GET` |
| `CUSTOM_SEARCH_API_KEY` | Optional API key; store as a secret | — |
| `CUSTOM_SEARCH_KEY_HEADER` | Header for the key | `Authorization` |
| `CUSTOM_SEARCH_KEY_PREFIX` | Prefix before the key; set empty for raw key | `Bearer ` |
| `CUSTOM_SEARCH_HEADERS` | Optional JSON object of additional headers | — |
| `CUSTOM_SEARCH_QUERY_PARAM` | Query field / URL parameter | `q` |
| `CUSTOM_SEARCH_LIMIT_PARAM` | Optional result-limit field / URL parameter | — |
| `CUSTOM_SEARCH_RESULTS_PATH` | Dot path to results array; use `@` if response itself is one result | `sources` |
| `CUSTOM_SEARCH_TITLE_FIELD` | Dot path within each result | `title` |
| `CUSTOM_SEARCH_URL_FIELD` | Dot path within each result | `url` |
| `CUSTOM_SEARCH_DESCRIPTION_FIELD` | Dot path within each result | `description` |
| `CUSTOM_SEARCH_PROVIDER_FIELD` | Optional dot path within each result | `provider` |

Example GET API response:

```json
{
  "sources": [
    {
      "title": "Example result",
      "url": "https://example.com/page",
      "description": "A short result summary"
    }
  ]
}
```

For a different response shape, configure the result and field paths. For example, if the API returns `{"data":{"items":[{"name":"Example","link":"https://example.com","summary":"Text"}]}}`, set `CUSTOM_SEARCH_RESULTS_PATH=data.items`, `CUSTOM_SEARCH_TITLE_FIELD=name`, `CUSTOM_SEARCH_URL_FIELD=link`, and `CUSTOM_SEARCH_DESCRIPTION_FIELD=summary`.

The custom endpoint must be an HTTPS URL you trust. Keep API keys and custom headers in Worker secrets/variables, never in browser, desktop, or mobile client code. Only the owner who controls the Worker configuration can change the server-side provider. The existing `APP_PASSWORD` authorization remains required for FroggyAI's search endpoint.

## API

`GET /api/search?q=your+search+query`

Headers:

- `X-App-Password: <your APP_PASSWORD>`
- `Accept: application/json`

The API returns up to five normalized results with `title`, `url`, `description`, and `provider`.

## Portable JavaScript client

Use `web-search-client.js` in any client with Fetch support:

```js
const web = new FroggyWebSearchClient({
  baseUrl: "https://your-froggyai-worker.example",
  password: accessPassword
});
const result = await web.search("latest Cloudflare Workers documentation");
```

For production multi-user clients, do not embed the shared `APP_PASSWORD` in a distributed app. Put a trusted application backend in front of FroggyAI and authorize each user.

## Chat integration

The Worker also supports model-initiated search: when the chat model returns a `SEARCH: query` directive, the Worker retrieves results from the selected provider and supplies snippets to the existing chat model. Search retrieval itself does not consume FCT or DeepSeek inference credits; generating the final natural-language answer still uses the configured chat model.
