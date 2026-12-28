(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root) root.FroggyGitHubPluginClient = api.FroggyGitHubPluginClient;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  class FroggyGitHubPluginClient {
    constructor(options) {
      const config = options || {};
      if (!config.baseUrl) throw new Error("FroggyAI baseUrl is required.");
      this.baseUrl = String(config.baseUrl).replace(/\/$/, "");
      this.password = config.password || "";
      this.fetch = config.fetch || (typeof fetch === "function" ? fetch.bind(globalThis) : null);
      if (!this.fetch) throw new Error("Fetch is not available in this environment.");
    }

    async _request(path, options) {
      const opts = options || {};
      const headers = Object.assign(
        { Accept: "application/json", "X-App-Password": this.password },
        opts.body !== undefined ? { "Content-Type": "application/json" } : {},
        opts.headers || {}
      );
      const response = await this.fetch(this.baseUrl + path, {
        method: opts.method || "GET",
        headers,
        body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
        signal: opts.signal
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        const err = new Error(data.error || "FroggyAI GitHub plugin request failed (" + response.status + ").");
        err.status = response.status;
        err.data = data;
        throw err;
      }
      return data;
    }

    listPlugins(options) {
      return this._request("/api/plugins", options);
    }

    setPluginEnabled(pluginId, enabled, options) {
      return this._request("/api/plugins/" + encodeURIComponent(pluginId), Object.assign({}, options, {
        method: "PATCH",
        body: { enabled: Boolean(enabled) }
      }));
    }

    getStatus(options) {
      return this._request("/api/plugins/github/status", options);
    }

    getConnectUrl(options) {
      return this._request("/api/plugins/github/connect", options);
    }

    listInstallations(options) {
      return this._request("/api/plugins/github/installations", options);
    }

    connectInstallation(payload, options) {
      return this._request("/api/plugins/github/connection", Object.assign({}, options, {
        method: "POST",
        body: payload
      }));
    }

    updateRepositories(selectedRepos, options) {
      return this._request("/api/plugins/github/repositories", Object.assign({}, options, {
        method: "PUT",
        body: { selectedRepos }
      }));
    }

    disconnect(options) {
      return this._request("/api/plugins/github/disconnect", Object.assign({}, options, {
        method: "POST",
        body: {}
      }));
    }

    getPermissions(params, options) {
      const qs = new URLSearchParams();
      if (params && (params.agent || params.agentId)) qs.set("agent", params.agent || params.agentId);
      if (params && params.repo) qs.set("repo", params.repo);
      const suffix = qs.toString() ? "?" + qs.toString() : "";
      return this._request("/api/plugins/github/permissions" + suffix, options);
    }

    savePermissions(payload, options) {
      return this._request("/api/plugins/github/permissions", Object.assign({}, options, {
        method: "PUT",
        body: payload
      }));
    }

    listTools(options) {
      return this._request("/api/plugins/github/tools", options);
    }

    invokeTool(toolName, params, agentId, options) {
      return this._request("/api/plugins/github/tools/invoke", Object.assign({}, options, {
        method: "POST",
        body: { toolName, params: params || {}, agentId: agentId || "default" }
      }));
    }

    listApprovals(status, options) {
      const qs = status ? "?status=" + encodeURIComponent(status) : "";
      return this._request("/api/plugins/github/approvals" + qs, options);
    }

    approve(approvalId, options) {
      return this._request("/api/plugins/github/approvals/" + encodeURIComponent(approvalId) + "/approve", Object.assign({}, options, {
        method: "POST",
        body: {}
      }));
    }

    deny(approvalId, reason, options) {
      return this._request("/api/plugins/github/approvals/" + encodeURIComponent(approvalId) + "/deny", Object.assign({}, options, {
        method: "POST",
        body: { reason: reason || "" }
      }));
    }

    getAuditLog(limit, options) {
      const qs = limit ? "?limit=" + encodeURIComponent(String(limit)) : "";
      return this._request("/api/plugins/github/audit" + qs, options);
    }
  }

  return { FroggyGitHubPluginClient };
});
