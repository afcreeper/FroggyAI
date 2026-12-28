(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root) root.FroggyAuthClient = api.FroggyAuthClient;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  class FroggyAuthClient {
    constructor(options) {
      const config = options || {};
      if (!config.baseUrl) throw new Error("FroggyAI baseUrl is required.");
      this.baseUrl = String(config.baseUrl).replace(/\/$/, "");
      this.sessionToken = config.sessionToken || "";
      this.clientType = config.clientType || "web";
      this.fetch = config.fetch || (typeof fetch === "function" ? fetch.bind(globalThis) : null);
      if (!this.fetch) throw new Error("Fetch is not available in this environment.");
    }

    async _request(path, options) {
      const opts = options || {};
      const headers = Object.assign(
        { Accept: "application/json" },
        opts.body !== undefined ? { "Content-Type": "application/json" } : {},
        this.sessionToken ? { Authorization: "Bearer " + this.sessionToken } : {},
        this.clientType !== "web" ? { "X-Auth-Client": this.clientType } : {},
        opts.headers || {}
      );
      const response = await this.fetch(this.baseUrl + path, {
        method: opts.method || "GET",
        headers,
        credentials: opts.credentials || "include",
        body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
        signal: opts.signal,
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        const err = new Error(data.error || "FroggyAI auth request failed (" + response.status + ").");
        err.status = response.status;
        err.data = data;
        throw err;
      }
      if (data && data.sessionToken) this.sessionToken = data.sessionToken;
      return data;
    }

    me() {
      return this._request("/api/auth/me");
    }

    register(payload) {
      return this._request("/api/auth/register", { method: "POST", body: payload });
    }

    login(email, password) {
      return this._request("/api/auth/login", { method: "POST", body: { email, password } });
    }

    legacyUnlock(password) {
      return this._request("/api/auth/legacy-unlock", { method: "POST", body: { password } });
    }

    async logout() {
      const res = await this._request("/api/auth/logout", { method: "POST", body: {} });
      this.sessionToken = "";
      return res;
    }

    logoutAll() {
      return this._request("/api/auth/logout-all", { method: "POST", body: {} }).then((r) => {
        this.sessionToken = "";
        return r;
      });
    }

    getGoogleAuthUrl() {
      return this._request("/api/auth/google");
    }

    verifyEmail(token) {
      return this._request("/api/auth/verify-email", { method: "POST", body: { token } });
    }

    resendVerification() {
      return this._request("/api/auth/resend-verification", { method: "POST", body: {} });
    }

    forgotPassword(email) {
      return this._request("/api/auth/forgot-password", { method: "POST", body: { email } });
    }

    resetPassword(token, password) {
      return this._request("/api/auth/reset-password", { method: "POST", body: { token, password } });
    }

    updateProfile(displayName) {
      return this._request("/api/auth/profile", { method: "PATCH", body: { displayName } });
    }

    changePassword(currentPassword, newPassword) {
      return this._request("/api/auth/change-password", {
        method: "POST",
        body: { currentPassword, newPassword },
      });
    }

    listSessions() {
      return this._request("/api/auth/sessions");
    }

    revokeSession(sessionId) {
      return this._request("/api/auth/sessions/" + encodeURIComponent(sessionId), { method: "DELETE" });
    }
  }

  return { FroggyAuthClient };
});
