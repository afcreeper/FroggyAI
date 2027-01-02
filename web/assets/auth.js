(() => {
  "use strict";

  const API_BASE = "";
  const $ = (sel, root = document) => root.querySelector(sel);

  const authState = {
    mode: "login", // login | register | forgot | verify | reset | legacy
    user: null,
    authMode: null, // user | legacy
    googleConfigured: false,
  };

  async function api(path, options = {}) {
    const headers = Object.assign(
      { Accept: "application/json" },
      options.body !== undefined ? { "Content-Type": "application/json" } : {},
      options.headers || {}
    );
    const res = await fetch(API_BASE + path, {
      method: options.method || "GET",
      credentials: "include",
      headers,
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(data.error || "Request failed (" + res.status + ").");
      err.status = res.status;
      throw err;
    }
    return data;
  }

  function setAlert(message, tone = "info") {
    const box = $("#auth-alert");
    if (!box) return;
    if (!message) {
      box.classList.add("hidden");
      box.textContent = "";
      box.className = "auth-alert hidden";
      return;
    }
    box.textContent = message;
    box.className = "auth-alert" + (tone === "error" ? " is-error" : tone === "success" ? " is-success" : "");
  }

  function setAccountStatus(message, isError = false) {
    const el = $("#account-status");
    if (!el) return;
    el.textContent = message || "";
    el.classList.toggle("is-error", Boolean(isError));
  }

  function setMode(mode) {
    authState.mode = mode;
    setAlert("");
    const title = $("#login-title");
    const help = $("#login-help");
    const googleBtn = $("#google-auth-btn");
    const divider = $("#auth-divider");
    const authForm = $("#auth-form");
    const legacyForm = $("#login-form");
    const nameField = $("#auth-name-field");
    const emailField = $("#auth-email-field");
    const pwdField = $("#auth-password-field");
    const tokenField = $("#auth-token-field");
    const tokenLabel = $("#auth-token-label");
    const forgotLink = $("#auth-forgot-link");
    const submitBtn = $("#auth-submit-btn span");
    const switchText = $("#auth-switch-text");
    const switchBtn = $("#auth-switch-btn");
    const legacyBtn = $("#auth-legacy-mode-btn");
    const emailInput = $("#auth-email");
    const pwdInput = $("#auth-password");
    const tokenInput = $("#auth-token");

    const isLegacy = mode === "legacy";
    authForm?.classList.toggle("hidden", isLegacy);
    legacyForm?.classList.toggle("hidden", !isLegacy);
    googleBtn?.classList.toggle("hidden", mode === "verify" || mode === "reset" || isLegacy);
    divider?.classList.toggle("hidden", mode === "verify" || mode === "reset" || isLegacy);

    nameField?.classList.toggle("hidden", mode !== "register");
    emailField?.classList.toggle("hidden", mode === "verify" || mode === "reset");
    pwdField?.classList.toggle("hidden", mode === "forgot" || mode === "verify");
    tokenField?.classList.toggle("hidden", mode !== "verify" && mode !== "reset");
    forgotLink?.classList.toggle("hidden", mode !== "login");

    if (emailInput) emailInput.required = mode === "login" || mode === "register" || mode === "forgot";
    if (pwdInput) {
      pwdInput.required = mode === "login" || mode === "register" || mode === "reset";
      pwdInput.autocomplete = mode === "login" ? "current-password" : "new-password";
    }
    if (tokenInput) tokenInput.required = mode === "verify" || mode === "reset";

    if (mode === "login") {
      if (title) title.textContent = "Welcome back to FroggyAI";
      if (help) help.textContent = "Sign in to continue to your conversations, memories, and plugins.";
      if (submitBtn) submitBtn.textContent = "Sign in";
      if (switchText) switchText.textContent = "Don't have an account?";
      if (switchBtn) switchBtn.textContent = "Sign up";
      if (legacyBtn) legacyBtn.textContent = "Use workspace password";
    } else if (mode === "register") {
      if (title) title.textContent = "Create your FroggyAI account";
      if (help) help.textContent = "Your chats and memories stay private and isolated to your account.";
      if (submitBtn) submitBtn.textContent = "Create account";
      if (switchText) switchText.textContent = "Already have an account?";
      if (switchBtn) switchBtn.textContent = "Sign in";
      if (legacyBtn) legacyBtn.textContent = "Use workspace password";
    } else if (mode === "forgot") {
      if (title) title.textContent = "Reset your password";
      if (help) help.textContent = "Enter your email address and we'll send a single-use reset link.";
      if (submitBtn) submitBtn.textContent = "Send reset link";
      if (switchText) switchText.textContent = "Remember your password?";
      if (switchBtn) switchBtn.textContent = "Back to sign in";
    } else if (mode === "verify") {
      if (title) title.textContent = "Verify your email";
      if (help) help.textContent = "Confirm your email address using the verification token sent to your inbox.";
      if (tokenLabel) tokenLabel.textContent = "Verification token";
      if (submitBtn) submitBtn.textContent = "Verify email";
      if (switchText) switchText.textContent = "Done verifying?";
      if (switchBtn) switchBtn.textContent = "Back to sign in";
    } else if (mode === "reset") {
      if (title) title.textContent = "Set a new password";
      if (help) help.textContent = "Choose a strong new password (at least 8 characters).";
      if (tokenLabel) tokenLabel.textContent = "Reset token";
      if (submitBtn) submitBtn.textContent = "Update password";
      if (switchText) switchText.textContent = "Back to login?";
      if (switchBtn) switchBtn.textContent = "Sign in";
    } else if (mode === "legacy") {
      if (title) title.textContent = "Workspace password";
      if (help) help.textContent = "Use your legacy shared workspace password during migration.";
      if (legacyBtn) legacyBtn.textContent = "Back to email sign in";
    }
  }

  function showWorkspace() {
    $("#login")?.classList.add("hidden");
    $("#app")?.classList.remove("hidden");
    renderAccountProfile();
    loadAccountId();
    window.dispatchEvent(
      new CustomEvent("froggy:authenticated", {
        detail: { user: authState.user, mode: authState.authMode },
      })
    );
  }

  function showLogin() {
    $("#app")?.classList.add("hidden");
    $("#login")?.classList.remove("hidden");
    setMode("login");
  }

  function renderAccountProfile() {
    const user = authState.user;
    const isUser = authState.authMode === "user" && user;
    const nameLabel = $("#account-display-name-label");
    const emailLabel = $("#account-email-label");
    const avatar = $("#account-avatar");
    const badge = $("#account-verified-badge");
    const resendBtn = $("#account-resend-verify-btn");
    const nameInput = $("#account-name-input");
    const profileForm = $("#account-profile-form");
    const pwdForm = $("#account-password-form");
    const logoutAllBtn = $("#account-logout-all-btn");

    if (isUser) {
      const display = user.displayName || user.email || "User";
      if (nameLabel) nameLabel.textContent = display;
      if (emailLabel) emailLabel.textContent = user.email || "";
      if (avatar) avatar.textContent = display.charAt(0).toUpperCase();
      if (nameInput) nameInput.value = user.displayName || "";
      if (badge) {
        badge.textContent = user.emailVerified ? "Email verified" : "Unverified";
        badge.className = "plugin-pill " + (user.emailVerified ? "is-ok" : "is-warn");
      }
      resendBtn?.classList.toggle("hidden", Boolean(user.emailVerified));
      profileForm?.classList.remove("hidden");
      // Google-only accounts can set their first password without a current password.
      pwdForm?.classList.remove("hidden");
      const currentPwd = $("#account-current-pwd");
      const newPwd = $("#account-new-pwd");
      const submitPwd = $("#account-change-pwd-btn");
      const hasPassword = user.hasPassword !== false;
      if (currentPwd) {
        currentPwd.classList.toggle("hidden", !hasPassword);
        currentPwd.required = hasPassword;
        currentPwd.value = "";
      }
      if (newPwd) newPwd.placeholder = hasPassword ? "New password (min 8 chars)" : "Create a password (min 8 chars)";
      if (submitPwd) submitPwd.textContent = hasPassword ? "Update password" : "Set password";
      logoutAllBtn?.classList.remove("hidden");
    } else {
      if (nameLabel) nameLabel.textContent = "Workspace Owner";
      if (emailLabel) emailLabel.textContent = "Legacy shared password session";
      if (avatar) avatar.textContent = "F";
      if (badge) {
        badge.textContent = "Legacy mode";
        badge.className = "plugin-pill is-warn";
      }
      resendBtn?.classList.add("hidden");
      profileForm?.classList.add("hidden");
      pwdForm?.classList.add("hidden");
      logoutAllBtn?.classList.add("hidden");
    }
  }

  async function loadAccountId() {
    const value = $("#account-id-value");
    const status = $("#account-id-status");
    if (!value) return;
    try {
      const data = await api("/api/auth/account-id");
      value.textContent = data.accountId || "Unavailable";
      value.dataset.accountUrl = data.url || (location.origin + "/?account-id=" + encodeURIComponent(data.accountId || ""));
      const copyId = $("#copy-account-id-btn");
      const copyUrl = $("#copy-account-url-btn");
      if (copyId && !copyId.dataset.bound) {
        copyId.dataset.bound = "true";
        copyId.addEventListener("click", async () => {
          const id = value.textContent;
          try {
            await navigator.clipboard.writeText(id);
            if (status) status.textContent = "Account ID copied.";
          } catch (_err) {
            if (status) status.textContent = id;
          }
        });
      }
      if (copyUrl && !copyUrl.dataset.bound) {
        copyUrl.dataset.bound = "true";
        copyUrl.addEventListener("click", async () => {
          try {
            await navigator.clipboard.writeText(value.dataset.accountUrl || "");
            if (status) status.textContent = "Account URL copied.";
          } catch (_err) {
            if (status) status.textContent = value.dataset.accountUrl || "Could not copy URL.";
          }
        });
      }
      if (status) status.textContent = "";
    } catch (err) {
      value.textContent = "Unavailable";
      if (status) status.textContent = err.message || "Could not load Account ID.";
    }
  }

  async function loadSessions() {
    const list = $("#account-sessions-list");
    if (!list) return;
    list.replaceChildren();
    if (authState.authMode !== "user") {
      const note = document.createElement("p");
      note.className = "inline-note";
      note.textContent = "Create or sign in to a user account to manage multi-device sessions.";
      list.appendChild(note);
      return;
    }
    try {
      const data = await api("/api/auth/sessions");
      const sessions = data.sessions || [];
      if (!sessions.length) {
        const empty = document.createElement("p");
        empty.className = "inline-note";
        empty.textContent = "No active sessions found.";
        list.appendChild(empty);
        return;
      }
      sessions.forEach((s) => {
        const row = document.createElement("div");
        row.className = "account-session-row";
        const info = document.createElement("div");
        const title = document.createElement("strong");
        title.textContent = (s.authMethod === "google" ? "Google Sign-In" : "Password") + (s.current ? " (This device)" : "");
        const meta = document.createElement("small");
        meta.textContent = (s.userAgent || "Unknown device").slice(0, 72);
        info.appendChild(title);
        info.appendChild(meta);
        row.appendChild(info);

        if (!s.current) {
          const btn = document.createElement("button");
          btn.type = "button";
          btn.className = "btn btn-danger-outline btn-sm";
          btn.textContent = "Revoke";
          btn.addEventListener("click", async () => {
            btn.disabled = true;
            try {
              await api("/api/auth/sessions/" + encodeURIComponent(s.id), { method: "DELETE" });
              await loadSessions();
              setAccountStatus("Session revoked.");
            } catch (err) {
              setAccountStatus(err.message, true);
              btn.disabled = false;
            }
          });
          row.appendChild(btn);
        }
        list.appendChild(row);
      });
    } catch (err) {
      setAccountStatus(err.message, true);
    }
  }

  async function checkExistingSession() {
    try {
      const data = await api("/api/auth/me");
      if (data && data.ok && data.user) {
        authState.user = data.user;
        authState.authMode = data.mode || "user";
        showWorkspace();
        return true;
      }
    } catch (_e) {
      // Not signed in with cookie session.
    }
    return false;
  }

  function wire() {
    $("#auth-toggle-password")?.addEventListener("click", () => {
      const pwd = $("#auth-password");
      const btn = $("#auth-toggle-password");
      if (!pwd || !btn) return;
      const show = pwd.type === "password";
      pwd.type = show ? "text" : "password";
      btn.setAttribute("aria-label", show ? "Hide password" : "Show password");
      btn.setAttribute("title", show ? "Hide password" : "Show password");
      const use = btn.querySelector("use");
      if (use) use.setAttribute("href", show ? "#icon-eye-off" : "#icon-eye");
    });

    $("#auth-switch-btn")?.addEventListener("click", () => {
      setMode(authState.mode === "login" ? "register" : "login");
    });
    $("#auth-forgot-link")?.addEventListener("click", () => setMode("forgot"));
    $("#auth-verify-mode-btn")?.addEventListener("click", () => setMode("verify"));
    $("#auth-legacy-mode-btn")?.addEventListener("click", () => {
      setMode(authState.mode === "legacy" ? "login" : "legacy");
    });

    $("#google-auth-btn")?.addEventListener("click", () => {
      const btn = $("#google-auth-btn");
      if (btn) btn.disabled = true;
      window.location.href = API_BASE + "/api/auth/google";
    });

    $("#auth-form")?.addEventListener("submit", async (e) => {
      e.preventDefault();
      const submitBtn = $("#auth-submit-btn");
      if (submitBtn) submitBtn.disabled = true;
      setAlert("");
      try {
        const email = $("#auth-email")?.value?.trim() || "";
        const password = $("#auth-password")?.value || "";
        const displayName = $("#auth-display-name")?.value?.trim() || "";
        const token = $("#auth-token")?.value?.trim() || "";

        if (authState.mode === "login") {
          const data = await api("/api/auth/login", { method: "POST", body: { email, password } });
          authState.user = data.user;
          authState.authMode = "user";
          showWorkspace();
        } else if (authState.mode === "register") {
          const data = await api("/api/auth/register", {
            method: "POST",
            body: { email, password, displayName },
          });
          authState.user = data.user;
          authState.authMode = "user";
          showWorkspace();
          if (data.emailVerificationSent) {
            setAccountStatus("Account created! Please check your email to verify your address.");
          } else {
            setAccountStatus("Account created! Email delivery is not configured on this server yet.");
          }
        } else if (authState.mode === "forgot") {
          const data = await api("/api/auth/forgot-password", { method: "POST", body: { email } });
          setAlert(data.message || "If an account exists, a reset link has been sent.", "success");
        } else if (authState.mode === "verify") {
          await api("/api/auth/verify-email", { method: "POST", body: { token } });
          setMode("login");
          setAlert("Email verified! You can now sign in.", "success");
        } else if (authState.mode === "reset") {
          await api("/api/auth/reset-password", { method: "POST", body: { token, password } });
          setMode("login");
          setAlert("Password updated! Sign in with your new password.", "success");
        }
      } catch (err) {
        setAlert(err.message || "Authentication failed.", "error");
      } finally {
        if (submitBtn) submitBtn.disabled = false;
      }
    });

    // Account tab handlers
    $("#tab-account")?.addEventListener("click", () => {
      renderAccountProfile();
      loadAccountId();
      loadSessions();
    });

    $("#account-profile-form")?.addEventListener("submit", async (e) => {
      e.preventDefault();
      const displayName = $("#account-name-input")?.value?.trim() || "";
      if (!displayName) return;
      try {
        const data = await api("/api/auth/profile", { method: "PATCH", body: { displayName } });
        authState.user = data.user;
        renderAccountProfile();
        setAccountStatus("Display name updated.");
      } catch (err) {
        setAccountStatus(err.message, true);
      }
    });

    $("#account-resend-verify-btn")?.addEventListener("click", async () => {
      try {
        const data = await api("/api/auth/resend-verification", { method: "POST", body: {} });
        setAccountStatus(
          data.emailVerificationSent
            ? "Verification email sent. Check your inbox."
            : "Email delivery is not configured yet on this server."
        );
      } catch (err) {
        setAccountStatus(err.message, true);
      }
    });

    $("#account-password-form")?.addEventListener("submit", async (e) => {
      e.preventDefault();
      const currentPassword = $("#account-current-pwd")?.value || "";
      const newPassword = $("#account-new-pwd")?.value || "";
      try {
        if (authState.user?.hasPassword === false) {
          // Initial passwords for Google-only accounts must be set through the
          // verified email reset flow; the change-password endpoint requires an
          // existing password and correctly rejects this case.
          const result = await api("/api/auth/forgot-password", {
            method: "POST",
            body: { email: authState.user.email },
          });
          $("#account-new-pwd").value = "";
          setAccountStatus(
            result.emailConfigured === false
              ? "Email delivery is not configured. Contact the FroggyAI administrator to enable password setup."
              : "Password setup link requested. Check your email and follow the secure link to create your password."
          );
          return;
        }
        await api("/api/auth/change-password", {
          method: "POST",
          body: { currentPassword, newPassword },
        });
        $("#account-current-pwd").value = "";
        $("#account-new-pwd").value = "";
        setAccountStatus("Password updated and other sessions revoked.");
        loadSessions();
      } catch (err) {
        setAccountStatus(err.message, true);
      }
    });

    $("#account-logout-all-btn")?.addEventListener("click", async () => {
      try {
        await api("/api/auth/logout-all", { method: "POST", body: {} });
        authState.user = null;
        authState.authMode = null;
        showLogin();
      } catch (err) {
        setAccountStatus(err.message, true);
      }
    });

    $("#account-logout-btn")?.addEventListener("click", async () => {
      try {
        await api("/api/auth/logout", { method: "POST", body: {} });
      } catch (_e) {}
      try {
        sessionStorage.removeItem("froggy_access");
      } catch (_e) {}
      authState.user = null;
      authState.authMode = null;
      showLogin();
    });

    // Handle redirect query params (?auth=google&ok=1, ?auth=error, ?verify_email=, ?reset_password=)
    const params = new URLSearchParams(window.location.search);
    let cleaned = false;
    if (params.get("auth") === "error") {
      setAlert(params.get("message") || "Sign-in failed. Please try again.", "error");
      cleaned = true;
    } else if (params.get("auth") === "google" && params.get("ok") === "1") {
      cleaned = true;
      checkExistingSession();
    } else if (params.get("verify_email")) {
      const tok = params.get("verify_email");
      setMode("verify");
      if ($("#auth-token")) $("#auth-token").value = tok;
      api("/api/auth/verify-email", { method: "POST", body: { token: tok } })
        .then(() => {
          setMode("login");
          setAlert("Email verified! You can now sign in.", "success");
        })
        .catch((err) => setAlert(err.message, "error"));
      cleaned = true;
    } else if (params.get("reset_password")) {
      setMode("reset");
      if ($("#auth-token")) $("#auth-token").value = params.get("reset_password");
      cleaned = true;
    }

    if (cleaned && typeof window.history?.replaceState === "function") {
      window.history.replaceState({}, document.title, window.location.pathname + (window.location.hash || ""));
    }

    // Check status for Google OAuth availability & restore existing cookie session
    api("/api/status")
      .then((d) => {
        authState.googleConfigured = Boolean(d.googleOAuthConfigured);
        const gBtn = $("#google-auth-btn");
        if (gBtn && !authState.googleConfigured) {
          gBtn.title = "Google OAuth is not configured on the server yet.";
        }
      })
      .catch(() => {});

    if (!cleaned) checkExistingSession();
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", wire);
  else wire();
})();
