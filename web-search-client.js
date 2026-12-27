(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root) root.FroggyWebSearchClient = api.FroggyWebSearchClient;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  class FroggyWebSearchClient {
    constructor(options) {
      const config = options || {};
      if (!config.baseUrl) throw new Error("FroggyAI baseUrl is required.");
      this.baseUrl = String(config.baseUrl).replace(/\\/$/, "");
      this.password = config.password || "";
      this.fetch = config.fetch || (typeof fetch === "function" ? fetch.bind(globalThis) : null);
      if (!this.fetch) throw new Error("Fetch is not available in this environment.");
    }

    async search(query, options) {
      const cleanQuery = String(query || "").trim();
      if (!cleanQuery) throw new Error("Enter a search query.");
      if (cleanQuery.length > 500) throw new Error("Search queries must be 500 characters or fewer.");
      const params = new URLSearchParams({ q: cleanQuery });
      const response = await this.fetch(this.baseUrl + "/api/search?" + params.toString(), {
        method: "GET",
        headers: { "X-App-Password": this.password, "Accept": "application/json" },
        signal: options && options.signal
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || "FroggyAI web search failed (" + response.status + ").");
      return { query: data.query || cleanQuery, sources: Array.isArray(data.sources) ? data.sources : [] };
    }
  }

  return { FroggyWebSearchClient };
});
