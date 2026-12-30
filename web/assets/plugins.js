(() => {
  "use strict";

  const API_BASE = "";
  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

  const MARKETPLACE_CATALOG = [
    {
      id: "github",
      name: "GitHub",
      author: "FroggyAI Official",
      icon: "icon-github",
      installed: true,
      description: "Inspect repositories, code, branches, commits, pull requests, and issues — and prepare edits or PRs behind granular Allow / Deny permissions.",
      tags: ["Repositories", "Code", "PRs & Issues"],
      meta: "18 tools · 53 permissions"
    },
    {
      id: "web-search",
      name: "Web Search",
      author: "FroggyAI Core",
      icon: "icon-globe",
      builtIn: true,
      description: "Grounding search via DuckDuckGo / Wikipedia or your custom search endpoint without consuming FCT or DeepSeek inference credits.",
      tags: ["Search", "Citations", "Built-in"],
      meta: "Active in chat"
    },
    {
      id: "code-runner",
      name: "Sandbox Code Runner",
      author: "FroggyAI Planned",
      icon: "icon-terminal",
      comingSoon: true,
      description: "Execute snippets inside an isolated container with strict CPU, memory, and network permission controls.",
      tags: ["Execution", "Sandbox"],
      meta: "Coming soon"
    },
    {
      id: "cloud-docs",
      name: "Docs & Drive",
      author: "FroggyAI Planned",
      icon: "icon-database",
      comingSoon: true,
      description: "Search and cite personal documents and notes with per-folder read/write policies and approval workflows.",
      tags: ["Documents", "Storage"],
      meta: "Coming soon"
    }
  ];

  const AGENT_PROFILES = {
    iris: {
      tone: "readonly",
      text: "Iris uses a read-only repository inspection profile by default. Write, branch, commit, PR, admin, and destructive actions stay denied unless explicitly overridden."
    },
    coding: {
      tone: "default",
      text: "Coding Agent can inspect code and execute permitted writes immediately; explicit denials and platform boundaries still apply."
    },
    reviewer: {
      tone: "readonly",
      text: "Reviewer Agent can inspect and perform permitted review actions without manual approval."
    },
    default: {
      tone: "default",
      text: "Default profile applies recommended permissions (read and ordinary writes Allow; admin and destructive actions Deny) unless scoped overrides are saved."
    }
  };

  const SOURCE_LABELS = {
    agent_repo: "Agent + Repo",
    repo: "Repo rule",
    agent: "Agent rule",
    default: "Global rule"
  };

  const state = {
    catalog: null,
    status: null,
    plugins: [],
    agentId: "iris",
    repo: "",
    savedConfigured: new Map(),
    savedDecisions: new Map(),
    draftDecisions: new Map(),
    dirtyActions: new Set(),
    permSearch: "",
    permFilter: "all",
    approvals: [],
    approvalFilter: "all",
    audit: [],
    auditSearch: "",
    auditFilter: "all",
    marketplaceSearch: "",
    expandedCategories: new Set(["repository", "code", "branch", "commit", "pull_request", "issue", "admin"]),
    busy: false,
    pendingCallbackNotice: null,
    unlockBadgeLoaded: false
  };

  function getKey() {
    try {
      return sessionStorage.getItem("froggy_access") || "";
    } catch (_e) {
      return "";
    }
  }

  function isAppUnlocked() {
    const app = $("#app");
    return Boolean(app && !app.classList.contains("hidden"));
  }

  function getPluginClient() {
    if (typeof window.FroggyGitHubPluginClient === "function") {
      return new window.FroggyGitHubPluginClient({
        baseUrl: API_BASE,
        password: getKey()
      });
    }
    return null;
  }

  async function api(path, options = {}) {
    const client = getPluginClient();
    if (client && typeof client._request === "function") {
      return client._request(path, options);
    }
    const headers = Object.assign(
      { Accept: "application/json" },
      getKey() ? { "X-App-Password": getKey() } : {},
      options.body !== undefined ? { "Content-Type": "application/json" } : {},
      options.headers || {}
    );
    const res = await fetch(API_BASE + path, {
      method: options.method || "GET",
      credentials: "include",
      headers,
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || "Request failed (" + res.status + ").");
    return data;
  }

  function showToast(message, isError = false) {
    const region = $("#toast-region");
    if (!region || !message) return;
    const toast = document.createElement("div");
    toast.className = "toast" + (isError ? " is-error" : "");
    toast.textContent = message;
    region.appendChild(toast);
    window.setTimeout(() => toast.remove(), isError ? 4600 : 3200);
  }

  function setStatus(id, text, isError = false) {
    const node = $("#" + id);
    if (!node) return;
    node.textContent = text || "";
    node.classList.toggle("is-error", Boolean(isError));
  }

  function svgIcon(id, extraClass = "icon-sm") {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("class", "icon " + extraClass);
    svg.setAttribute("aria-hidden", "true");
    const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
    use.setAttribute("href", "#" + id);
    svg.appendChild(use);
    return svg;
  }

  function el(tag, attrs = {}, children = []) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (k === "class") node.className = v;
      else if (k === "text") node.textContent = v;
      else if (k.startsWith("on") && typeof v === "function") node.addEventListener(k.slice(2).toLowerCase(), v);
      else if (v !== undefined && v !== null) node.setAttribute(k, String(v));
    }
    for (const child of children) {
      if (child) node.appendChild(typeof child === "string" ? document.createTextNode(child) : child);
    }
    return node;
  }

  function emptyState(iconId, title, detail) {
    return el("div", { class: "plugin-empty" }, [
      svgIcon(iconId, "icon-lg"),
      el("strong", { text: title }),
      el("small", { text: detail })
    ]);
  }

  function switchTab(tabName) {
    $$("#plugins-dialog .modal-tab").forEach((btn) => {
      const active = btn.dataset.pluginTab === tabName;
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-selected", String(active));
    });
    $$("#plugins-dialog .modal-panel").forEach((panel) => {
      panel.classList.toggle("hidden", panel.id !== "plugin-panel-" + tabName);
    });
    if (tabName === "overview") loadOverview();
    if (tabName === "permissions") loadPermissions();
    if (tabName === "approvals") loadApprovals();
    if (tabName === "audit") loadAudit();
    if (tabName === "marketplace") renderMarketplace();
  }

  function pluginIconId(pluginId) {
    if (pluginId === "github") return "icon-github";
    if (pluginId === "web-search") return "icon-globe";
    return "icon-plug";
  }

  async function loadCustomMcpServers() {
    const list = $("#custom-mcp-list");
    if (!list) return;
    try {
      const data = await api("/api/mcp/servers");
      list.replaceChildren();
      const servers = Array.isArray(data.servers) ? data.servers : [];
      if (!servers.length) {
        list.appendChild(emptyState("icon-plug", "No custom MCP servers", "Connect a remote MCP server above to discover its tools."));
        return;
      }
      servers.forEach((server) => {
        const status = el("span", { class: "plugin-pill " + (server.enabled ? "is-ok" : "is-warn"), text: server.enabled ? "Connected" : "Disabled" });
        const toggle = el("input", { type: "checkbox", class: "switch", "aria-label": "Enable " + server.name });
        toggle.checked = Boolean(server.enabled);
        toggle.addEventListener("change", async () => {
          toggle.disabled = true;
          try {
            await api("/api/mcp/servers/" + encodeURIComponent(server.id), { method: "PATCH", body: { enabled: toggle.checked } });
            await loadCustomMcpServers();
          } catch (err) { toggle.checked = !toggle.checked; setStatus("custom-mcp-status", err.message, true); }
          finally { toggle.disabled = false; }
        });
        const remove = el("button", { type: "button", class: "btn btn-danger-outline btn-sm", text: "Remove", onClick: async () => {
          if (!window.confirm("Remove the custom MCP server " + server.name + "?")) return;
          remove.disabled = true;
          try { await api("/api/mcp/servers/" + encodeURIComponent(server.id), { method: "DELETE" }); await loadCustomMcpServers(); setStatus("custom-mcp-status", server.name + " removed."); }
          catch (err) { setStatus("custom-mcp-status", err.message, true); remove.disabled = false; }
        }});
        const meta = el("div", { class: "custom-mcp-meta" }, [
          el("strong", { text: server.name }),
          status,
          el("small", { text: server.endpoint + (server.hasCredential ? " · Credential saved" : " · No credential") })
        ]);
        list.appendChild(el("div", { class: "custom-mcp-card" }, [meta, el("div", { class: "custom-mcp-actions" }, [toggle, remove])]));
      });
    } catch (err) { setStatus("custom-mcp-status", err.message, true); }
  }

  async function loadOverview() {
    try {
      const [pluginsRes, statusRes] = await Promise.all([
        api("/api/plugins"),
        api("/api/plugins/github/status")
      ]);
      state.plugins = pluginsRes.plugins || [];
      state.status = statusRes;
      renderOverview();
      renderMarketplace();
      await loadCustomMcpServers();
      updatePendingBadge(statusRes.pendingApprovals);
    } catch (err) {
      setStatus("plugins-overview-status", err.message, true);
    }
  }

  function updateRepoCount() {
    const countBadge = $("#github-repos-count");
    if (!countBadge) return;
    const total = $$("#github-repos-list input[type=checkbox]").length;
    const checked = $$("#github-repos-list input[type=checkbox]:checked").length;
    countBadge.textContent = total ? checked + " of " + total + " selected" : "0 selected";
  }

  function renderOverview() {
    const enabledCount = state.plugins.filter((p) => p.enabled).length;
    const pluginsCountEl = $("#summary-plugins-count");
    if (pluginsCountEl) {
      pluginsCountEl.textContent = enabledCount + " / " + state.plugins.length + " active";
    }

    const list = $("#plugins-list");
    if (list) {
      list.replaceChildren();
      if (!state.plugins.length) {
        list.appendChild(emptyState("icon-plug", "No plugins registered", "Plugins registered with FroggyAI's Plugin Manager will appear here."));
      }
      state.plugins.forEach((plugin) => {
        // Website-only display alias; keep the backend plugin ID and tool names unchanged.
        const displayName = plugin.id === "web_fetch" ? "Web Search" : plugin.name;
        const statusPill = el("span", {
          class: "plugin-pill " + (plugin.enabled ? "is-ok" : "is-warn"),
          text: plugin.enabled ? "Enabled" : "Disabled"
        });
        const toggle = el("input", {
          type: "checkbox",
          class: "switch",
          "aria-label": "Enable " + displayName
        });
        toggle.checked = Boolean(plugin.enabled);
        toggle.addEventListener("change", async () => {
          toggle.disabled = true;
          try {
            await api("/api/plugins/" + encodeURIComponent(plugin.id), {
              method: "PATCH",
              body: { enabled: toggle.checked }
            });
            plugin.enabled = toggle.checked;
            statusPill.className = "plugin-pill " + (plugin.enabled ? "is-ok" : "is-warn");
            statusPill.textContent = plugin.enabled ? "Enabled" : "Disabled";
            const activeCount = state.plugins.filter((p) => p.enabled).length;
            if (pluginsCountEl) pluginsCountEl.textContent = activeCount + " / " + state.plugins.length + " active";
            renderMarketplace();
            setStatus("plugins-overview-status", displayName + (plugin.enabled ? " enabled." : " disabled."));
          } catch (err) {
            toggle.checked = !toggle.checked;
            setStatus("plugins-overview-status", err.message, true);
          } finally {
            toggle.disabled = false;
          }
        });
        list.appendChild(
          el("div", { class: "plugin-card" }, [
            el("div", { class: "plugin-card-main" }, [
              el("span", { class: "plugin-icon-tile" + (plugin.enabled ? " is-accent" : "") }, [
                svgIcon(pluginIconId(plugin.id), "icon")
              ]),
              el("div", { class: "plugin-card-info" }, [
                el("div", { class: "plugin-card-title" }, [
                  el("strong", { text: displayName + " v" + (plugin.version || "1.0.0") }),
                  statusPill
                ]),
                el("small", { text: plugin.description || "" }),
                el("div", { class: "plugin-meta-row" }, [
                  el("span", { text: (plugin.toolCount || 0) + " tools" }),
                  plugin.id === "github" && state.status?.actionCount
                    ? el("span", { text: "· " + state.status.actionCount + " granular permissions" })
                    : null
                ])
              ])
            ]),
            toggle
          ])
        );
      });
    }

    const s = state.status || {};
    const conn = s.connection || null;
    const summaryGithub = $("#summary-github-state");
    if (summaryGithub) {
      summaryGithub.textContent = s.connected
        ? (conn?.accountLogin || "Connected")
        : (s.appConfigured ? "Not connected" : "Needs secrets");
    }

    const badge = $("#github-conn-badge");
    if (badge) {
      badge.textContent = s.connected
        ? "Connected (" + (conn?.accountLogin || "installation " + (conn?.installationId || "")) + ")"
        : (s.appConfigured ? "Not connected" : "App secrets required");
      badge.className = "plugin-pill " + (s.connected ? "is-ok" : "is-warn");
    }

    const permsSummary = $("#github-perms-summary");
    if (permsSummary) {
      permsSummary.replaceChildren();
      const granted = conn?.grantedPermissions || {};
      const entries = Object.entries(granted);
      permsSummary.hidden = !s.connected || !entries.length;
      entries.forEach(([scope, level]) => {
        permsSummary.appendChild(
          el("span", { class: "github-perm-chip", text: "App cap · " + scope + ": " + level })
        );
      });
    }

    const reposWrap = $("#github-repos-section");
    const reposList = $("#github-repos-list");
    const disconnectBtn = $("#github-disconnect-btn");
    const syncBtn = $("#github-sync-btn");
    const picker = $("#github-installations-picker");
    if (syncBtn) syncBtn.hidden = !s.appConfigured || Boolean(s.connected);
    if (picker && s.connected) {
      picker.classList.add("hidden");
      picker.replaceChildren();
    }
    if (disconnectBtn) disconnectBtn.hidden = !s.connected;
    if (reposWrap) reposWrap.classList.toggle("hidden", !s.connected);

    if (reposList && s.connected) {
      reposList.replaceChildren();
      const selected = new Set((conn?.selectedRepos || []).map((r) => String(r).toLowerCase()));
      const available = conn?.availableRepos || [];
      if (!available.length) {
        reposList.appendChild(el("p", {
          class: "inline-note",
          text: conn?.availableReposError || "No repositories synced from GitHub yet."
        }));
      }
      available.forEach((fullName) => {
        const cb = el("input", { type: "checkbox", value: fullName });
        cb.checked = selected.has(fullName.toLowerCase());
        cb.addEventListener("change", updateRepoCount);
        reposList.appendChild(
          el("label", { class: "repo-check", title: fullName }, [cb, el("span", { text: fullName })])
        );
      });
      updateRepoCount();
    }

    // Update repo scope dropdown in permissions tab
    const repoSelect = $("#perm-repo-select");
    if (repoSelect) {
      const prev = repoSelect.value;
      repoSelect.replaceChildren(el("option", { value: "", text: "All selected repositories (default)" }));
      ((conn?.selectedRepos || []).length ? conn.selectedRepos : (conn?.availableRepos || [])).forEach((name) => {
        repoSelect.appendChild(el("option", { value: name, text: name }));
      });
      if (prev && Array.from(repoSelect.options).some((o) => o.value === prev)) {
        repoSelect.value = prev;
      }
    }
  }

  function updateAgentBanner() {
    const banner = $("#agent-profile-banner");
    const text = $("#agent-profile-text");
    if (!banner || !text) return;
    const profile = AGENT_PROFILES[state.agentId] || AGENT_PROFILES.default;
    text.textContent = profile.text;
    banner.classList.toggle("is-approval", profile.tone === "approval");
  }

  function updateDirtyIndicator() {
    const pill = $("#perm-dirty-pill");
    if (!pill) return;
    pill.hidden = state.dirtyActions.size === 0;
  }

  function updateCategoryCounts(catId) {
    if (!state.catalog) return;
    const countSpan = $('[data-cat-counts="' + catId + '"]');
    if (!countSpan) return;
    const allCatActions = (state.catalog.actions || []).filter((a) => a.category === catId);
    const getDisplayed = (a) => (a.cappedByGithub ? "deny" : ((state.draftDecisions.get(a.id) || a.defaultDecision) === "ask" ? "allow" : (state.draftDecisions.get(a.id) || a.defaultDecision)));
    const allowCount = allCatActions.filter((a) => getDisplayed(a) === "allow").length;
    const askCount = 0;
    const denyCount = allCatActions.filter((a) => getDisplayed(a) === "deny").length;
    countSpan.textContent = allowCount + " Allow · " + denyCount + " Deny";
  }

  async function loadPermissions() {
    setStatus("perm-status", "Loading permissions…");
    try {
      const agentId = $("#perm-agent-select")?.value || state.agentId;
      const repo = $("#perm-repo-select")?.value || "";
      state.agentId = agentId;
      state.repo = repo;
      const data = await api(
        "/api/plugins/github/permissions?agent=" +
          encodeURIComponent(agentId) +
          (repo ? "&repo=" + encodeURIComponent(repo) : "")
      );
      state.catalog = data;
      state.savedConfigured = new Map();
      state.savedDecisions = new Map();
      state.draftDecisions = new Map();
      state.dirtyActions = new Set();
      (data.actions || []).forEach((action) => {
        const rawConfigured = action.configuredDecision || action.defaultDecision;
        const configured = rawConfigured === "ask" ? "allow" : rawConfigured;
        const effective = action.effectiveDecision || configured;
        state.savedConfigured.set(action.id, configured);
        state.savedDecisions.set(action.id, effective);
        state.draftDecisions.set(action.id, configured);
      });
      renderAgents(data.agents || []);
      updateAgentBanner();
      updateDirtyIndicator();
      renderPermissions();
      setStatus("perm-status", "");
    } catch (err) {
      setStatus("perm-status", err.message, true);
    }
  }

  function renderAgents(agents) {
    const select = $("#perm-agent-select");
    if (!select || select.dataset.populated === "1") return;
    select.replaceChildren();
    agents.forEach((a) => {
      select.appendChild(el("option", { value: a.id, text: (a.name || a.id) + (a.description ? " — " + a.description : "") }));
    });
    select.value = state.agentId;
    select.dataset.populated = "1";
  }

  function renderPermissions() {
    const container = $("#perm-categories");
    if (!container || !state.catalog) return;
    container.replaceChildren();
    const { categories = [], actions = [] } = state.catalog;
    const query = state.permSearch.trim().toLowerCase();
    const filter = state.permFilter;
    let totalShown = 0;

    categories.forEach((cat) => {
      const allCatActions = actions.filter((a) => a.category === cat.id);
      const getDisplayed = (a) => (a.cappedByGithub ? "deny" : ((state.draftDecisions.get(a.id) || a.defaultDecision) === "ask" ? "allow" : (state.draftDecisions.get(a.id) || a.defaultDecision)));
      const visibleActions = allCatActions.filter((action) => {
        const current = getDisplayed(action);
        if (filter !== "all" && current !== filter) return false;
        if (!query) return true;
        return (
          action.name.toLowerCase().includes(query) ||
          action.description.toLowerCase().includes(query) ||
          action.id.toLowerCase().includes(query) ||
          cat.label.toLowerCase().includes(query)
        );
      });

      if (!visibleActions.length && (query || filter !== "all")) return;
      totalShown += visibleActions.length;

      const allowCount = allCatActions.filter((a) => getDisplayed(a) === "allow").length;
      const askCount = 0;
      const denyCount = allCatActions.filter((a) => getDisplayed(a) === "deny").length;

      const isOpen = query || filter !== "all" ? true : state.expandedCategories.has(cat.id);
      const body = el("div", { class: "perm-cat-body" + (isOpen ? "" : " hidden") });

      visibleActions.forEach((action) => {
        const capped = Boolean(action.cappedByGithub);
        const current = getDisplayed(action);

        const seg = el("div", { class: "perm-seg", role: "group", "aria-label": action.name });
        ["allow", "deny"].forEach((val) => {
          const isActive = current === val;
          const btn = el("button", {
            type: "button",
            class: "perm-seg-btn is-" + val + (isActive ? " active" : ""),
            "aria-pressed": String(isActive),
            text: val === "allow" ? "Allow" : "Deny",
            disabled: capped && val !== "deny" ? "disabled" : null,
            onClick: () => {
              if (capped) return;
              state.draftDecisions.set(action.id, val);
              if (val === state.savedConfigured.get(action.id)) {
                state.dirtyActions.delete(action.id);
              } else {
                state.dirtyActions.add(action.id);
              }
              $$(".perm-seg-btn", seg).forEach((b) => {
                b.classList.remove("active");
                b.setAttribute("aria-pressed", "false");
              });
              btn.classList.add("active");
              btn.setAttribute("aria-pressed", "true");
              updateDirtyIndicator();
              updateCategoryCounts(cat.id);
              if (state.permFilter !== "all") renderPermissions();
            }
          });
          seg.appendChild(btn);
        });

        const badges = [];
        if (action.risk === "destructive" || action.risk === "admin") {
          badges.push(el("span", { class: "perm-badge is-risk", text: action.risk }));
        }
        if (capped) {
          badges.push(el("span", { class: "perm-badge is-capped", text: "Capped by GitHub App" }));
        } else if (action.effectiveSource && action.effectiveSource !== "profile_default" && action.effectiveSource !== "catalog_default") {
          const label = SOURCE_LABELS[action.effectiveSource] || action.effectiveSource;
          badges.push(el("span", { class: "perm-badge is-source", text: label }));
        }

        body.appendChild(
          el("div", { class: "perm-row" }, [
            el("div", { class: "perm-info" }, [
              el("div", { class: "perm-title-line" }, [el("strong", { text: action.name }), ...badges]),
              el("small", { text: action.description })
            ]),
            seg
          ])
        );
      });

      const header = el(
        "button",
        {
          type: "button",
          class: "perm-cat-header",
          "aria-expanded": String(isOpen),
          onClick: () => {
            if (state.expandedCategories.has(cat.id)) state.expandedCategories.delete(cat.id);
            else state.expandedCategories.add(cat.id);
            renderPermissions();
          }
        },
        [
          el("span", { class: "perm-cat-title" }, [el("span", { text: cat.label })]),
          el("span", { class: "perm-cat-meta" }, [
            el("span", { "data-cat-counts": cat.id, text: allowCount + " Allow · " + denyCount + " Deny" }),
            svgIcon("icon-chevron-down", "icon-sm perm-cat-chevron")
          ])
        ]
      );

      container.appendChild(el("div", { class: "perm-category" }, [header, body]));
    });

    if (!totalShown) {
      container.appendChild(emptyState("icon-search", "No matching permissions", "Try clearing your search term or switching the filter chip back to All."));
    }

    const toggleAllBtn = $("#perm-toggle-all-btn");
    if (toggleAllBtn) {
      toggleAllBtn.textContent = state.expandedCategories.size >= categories.length ? "Collapse all" : "Expand all";
    }
  }

  async function savePermissions() {
    if (!state.catalog) return;
    const actionMap = new Map((state.catalog.actions || []).map((a) => [a.id, a]));
    const rules = [];
    state.dirtyActions.forEach((actionId) => {
      const action = actionMap.get(actionId);
      if (!action || action.cappedByGithub) return;
      const decision = state.draftDecisions.get(actionId);
      if (decision && decision !== state.savedConfigured.get(actionId)) {
        rules.push({ actionId, decision });
      }
    });
    if (!rules.length) {
      setStatus("perm-status", "No permission changes to save.");
      return;
    }
    setStatus("perm-status", "Saving permissions…");
    try {
      await api("/api/plugins/github/permissions", {
        method: "PUT",
        body: {
          scopeType: state.repo ? "agent_repo" : "agent",
          agentId: state.agentId,
          repoFullName: state.repo || "",
          rules
        }
      });
      setStatus("perm-status", "Saved " + rules.length + " permission change" + (rules.length === 1 ? "" : "s") + " for " + state.agentId + (state.repo ? " on " + state.repo : "") + ".");
      await loadPermissions();
    } catch (err) {
      setStatus("perm-status", err.message, true);
    }
  }

  async function applyPreset(preset) {
    setStatus("perm-status", "Applying preset…");
    try {
      await api("/api/plugins/github/permissions", {
        method: "PUT",
        body: {
          preset,
          scopeType: state.repo ? "agent_repo" : "agent",
          agentId: state.agentId,
          repoFullName: state.repo || ""
        }
      });
      setStatus("perm-status", "Preset applied: " + preset.replace(/_/g, " ") + ".");
      await loadPermissions();
    } catch (err) {
      setStatus("perm-status", err.message, true);
    }
  }

  function applyPendingCount(count) {
    const num = Number(count || 0);
    const sidebarBadge = $("#sidebar-pending-approvals");
    if (sidebarBadge) {
      sidebarBadge.textContent = String(num);
      sidebarBadge.hidden = num === 0;
    }
    const tabBadge = $("#tab-pending-approvals");
    if (tabBadge) {
      tabBadge.textContent = String(num);
      tabBadge.hidden = num === 0;
    }
    const summaryCount = $("#summary-approvals-count");
    if (summaryCount) summaryCount.textContent = String(num);
  }

  async function updatePendingBadge(knownCount) {
    if (typeof knownCount === "number") {
      applyPendingCount(knownCount);
      return;
    }
    try {
      const data = await api("/api/plugins/github/approvals?status=pending");
      applyPendingCount((data.approvals || []).length);
    } catch (_e) {}
  }

  function renderDiffPreview(preview) {
    const pre = el("pre", { class: "diff-preview" });
    String(preview || "").split("\n").forEach((line) => {
      let cls = "diff-line";
      if (line.startsWith("+") && !line.startsWith("+++")) cls += " is-add";
      else if (line.startsWith("-") && !line.startsWith("---")) cls += " is-del";
      else if (line.startsWith("@@")) cls += " is-hunk";
      pre.appendChild(el("span", { class: cls, text: line }));
    });
    return pre;
  }

  async function loadApprovals() {
    setStatus("approvals-status", "Loading approvals…");
    try {
      const data = await api("/api/plugins/github/approvals");
      state.approvals = data.approvals || [];
      const pendingCount = state.approvals.filter((a) => a.status === "pending").length;
      applyPendingCount(pendingCount);
      renderApprovals();
      setStatus("approvals-status", "");
    } catch (err) {
      setStatus("approvals-status", err.message, true);
    }
  }

  function renderApprovals() {
    const list = $("#approvals-list");
    if (!list) return;
    list.replaceChildren();
    const filtered = state.approvals.filter((item) => {
      if (state.approvalFilter === "pending") return item.status === "pending";
      if (state.approvalFilter === "resolved") return item.status !== "pending";
      return true;
    });
    if (!filtered.length) {
      list.appendChild(
        emptyState(
          "icon-shield-check",
          state.approvalFilter === "pending" ? "No pending approvals" : "No approval requests yet",
          "Manual approvals are disabled; permitted writes execute automatically."
        )
      );
      return;
    }
    filtered.forEach((item) => {
      const isPending = item.status === "pending";
      const statusCls = item.status === "executed"
        ? "is-ok"
        : (item.status === "denied" || item.status === "failed" ? "is-danger" : "is-warn");

      const approveBtn = el("button", {
        type: "button",
        class: "btn btn-primary btn-sm",
        text: "Approve once"
      });
      const alwaysBtn = el("button", {
        type: "button",
        class: "btn btn-secondary btn-sm",
        text: "Approve always",
        title: "Save Allow for this action and agent" + (item.repo ? " in " + item.repo : "") + ", then execute this request."
      });
      const denyAlwaysBtn = el("button", {
        type: "button",
        class: "btn btn-danger-outline btn-sm",
        text: "Deny always",
        title: "Save Deny for this action and agent" + (item.repo ? " in " + item.repo : "") + ", and reject this request."
      });
      const denyBtn = el("button", {
        type: "button",
        class: "btn btn-danger-outline btn-sm",
        text: "Deny"
      });
      if (isPending) {
        denyAlwaysBtn.addEventListener("click", async () => {
          approveBtn.disabled = true;
          alwaysBtn.disabled = true;
          denyAlwaysBtn.disabled = true;
          denyBtn.disabled = true;
          try {
            setStatus("approvals-status", "Saving persistent denial…");
            const agentId = String(item.agentId || "default").toLowerCase();
            const scopeType = item.repo ? "agent_repo" : "agent";
            await api("/api/plugins/github/permissions", {
              method: "PUT",
              body: {
                scopeType,
                agentId,
                repoFullName: item.repo || "",
                rules: [{ action_id: item.actionId, decision: "deny" }]
              }
            });
            await api("/api/plugins/github/approvals/" + encodeURIComponent(item.id) + "/deny", {
              method: "POST",
              body: { reason: "Permanently denied by user" }
            });
            await loadApprovals();
            setStatus("Persistent denial saved. This action is now blocked in the selected scope.");
          } catch (err) {
            setStatus("Could not save persistent denial: " + err.message, true);
            await loadApprovals();
          }
        });
        alwaysBtn.addEventListener("click", async () => {
          approveBtn.disabled = true;
          alwaysBtn.disabled = true;
          denyBtn.disabled = true;
          try {
            setStatus("approvals-status", "Saving persistent permission…");
            const agentId = String(item.agentId || "default").toLowerCase();
            const scopeType = item.repo ? "agent_repo" : "agent";
            await api("/api/plugins/github/permissions", {
              method: "PUT",
              body: {
                scopeType,
                agentId,
                repoFullName: item.repo || "",
                rules: [{ action_id: item.actionId, decision: "allow" }]
              }
            });
            setStatus("approvals-status", "Persistent permission saved. Executing approved action…");
            await api("/api/plugins/github/approvals/" + encodeURIComponent(item.id) + "/approve", { method: "POST" });
            await loadApprovals();
            setStatus("approvals-status", "Permission saved and action executed.");
          } catch (err) {
            setStatus("approvals-status", err.message, true);
            await loadApprovals();
          }
        });
        approveBtn.addEventListener("click", async () => {
          approveBtn.disabled = true;
          alwaysBtn.disabled = true;
          denyBtn.disabled = true;
          try {
            setStatus("approvals-status", "Executing approved action…");
            await api("/api/plugins/github/approvals/" + encodeURIComponent(item.id) + "/approve", { method: "POST" });
            await loadApprovals();
            setStatus("approvals-status", "Action executed.");
          } catch (err) {
            setStatus("approvals-status", err.message, true);
            await loadApprovals();
          }
        });
        denyBtn.addEventListener("click", async () => {
          approveBtn.disabled = true;
          alwaysBtn.disabled = true;
          denyBtn.disabled = true;
          denyAlwaysBtn.disabled = true;
          try {
            await api("/api/plugins/github/approvals/" + encodeURIComponent(item.id) + "/deny", {
              method: "POST",
              body: { reason: "Denied by user" }
            });
            await loadApprovals();
          } catch (err) {
            setStatus("approvals-status", err.message, true);
            approveBtn.disabled = false;
            alwaysBtn.disabled = false;
            denyAlwaysBtn.disabled = false;
            denyBtn.disabled = false;
          }
        });
      }

      const actions = isPending
        ? el("div", { class: "approval-actions" }, [approveBtn, alwaysBtn, denyBtn, denyAlwaysBtn])
        : el("span", { class: "plugin-pill " + statusCls, text: item.status });

      const resultText = item.error
        ? "Error: " + item.error
        : (item.result ? JSON.stringify(item.result).slice(0, 260) : "");

      const cardCls = "approval-card is-" + (item.status || "pending");
      list.appendChild(
        el("div", { class: cardCls }, [
          el("div", { class: "approval-head" }, [
            el("div", {}, [
              el("strong", { text: item.toolName || item.actionId }),
              el("div", { class: "approval-meta" }, [
                el("span", { class: "approval-chip", text: "Agent: " + (item.agentId || "default") }),
                item.repo ? el("span", { class: "approval-chip is-mono", text: item.repo }) : null,
                item.resource ? el("span", { class: "approval-chip is-mono", text: item.resource }) : null,
                item.createdAt ? el("span", { class: "approval-chip", text: formatAuditTimestamp(item.createdAt) }) : null,
                isPending && item.expiresAt ? el("span", { class: "approval-chip", text: "Expires: " + formatAuditTimestamp(item.expiresAt) }) : null
              ])
            ]),
            actions
          ]),
          item.diffPreview ? renderDiffPreview(item.diffPreview) : null,
          resultText ? el("p", { class: "approval-result" + (item.error ? " is-error" : ""), text: resultText }) : null
        ])
      );
    });
  }

  async function loadAudit() {
    setStatus("audit-status", "Loading audit log…");
    try {
      const data = await api("/api/plugins/github/audit?limit=100");
      state.audit = data.entries || [];
      renderAudit();
      setStatus("audit-status", "");
    } catch (err) {
      setStatus("audit-status", err.message, true);
    }
  }

  function parseUtcTimestamp(raw) {
    if (!raw) return null;
    const text = String(raw).trim();
    if (!text) return null;
    // SQLite CURRENT_TIMESTAMP stores UTC as "YYYY-MM-DD HH:MM:SS" with no timezone marker.
    const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(text)
      ? text.replace(" ", "T") + "Z"
      : text;
    const date = new Date(normalized);
    return Number.isNaN(date.getTime()) ? null : date;
  }

  function formatAuditTimestamp(raw) {
    const date = parseUtcTimestamp(raw);
    return date ? date.toLocaleString() : "—";
  }

  function renderAudit() {
    const body = $("#audit-log-body");
    if (!body) return;
    body.replaceChildren();
    const query = state.auditSearch.trim().toLowerCase();
    const filter = state.auditFilter;
    const filtered = state.audit.filter((entry) => {
      const status = String(entry.status || "").toLowerCase();
      if (filter !== "all" && status !== filter) return false;
      if (!query) return true;
      return (
        String(entry.agentId || "").toLowerCase().includes(query) ||
        String(entry.actionId || "").toLowerCase().includes(query) ||
        String(entry.toolName || "").toLowerCase().includes(query) ||
        String(entry.eventType || "").toLowerCase().includes(query) ||
        String(entry.repo || "").toLowerCase().includes(query) ||
        String(entry.summary || "").toLowerCase().includes(query)
      );
    });

    if (!filtered.length) {
      body.appendChild(
        el("tr", {}, [
          el("td", { colspan: "5" }, [
            emptyState("icon-activity", "No audit entries found", "Plugin actions, permission denials, and errors will appear here automatically.")
          ])
        ])
      );
      return;
    }

    filtered.forEach((entry) => {
      const st = String(entry.status || entry.decision || "—").toLowerCase();
      const pillCls = st === "ok"
        ? "is-ok"
        : (st === "denied" || st === "error" ? "is-danger" : "is-warn");
      body.appendChild(
        el("tr", {}, [
          el("td", { class: "is-time", text: formatAuditTimestamp(entry.createdAt) }),
          el("td", { text: entry.agentId || "—" }),
          el("td", {}, [
            el("span", { class: "is-mono", text: entry.actionId || entry.toolName || entry.eventType || "—" }),
            entry.summary ? el("span", { class: "audit-summary", text: entry.summary }) : null
          ]),
          el("td", { class: "is-mono", text: entry.repo || "—" }),
          el("td", {}, [el("span", { class: "plugin-pill " + pillCls, text: entry.status || entry.decision || "—" })])
        ])
      );
    });
  }

  function renderMarketplace() {
    const grid = $("#marketplace-grid");
    if (!grid) return;
    grid.replaceChildren();
    const query = state.marketplaceSearch.trim().toLowerCase();
    const items = MARKETPLACE_CATALOG.filter((item) => {
      if (!query) return true;
      return (
        item.name.toLowerCase().includes(query) ||
        item.description.toLowerCase().includes(query) ||
        item.tags.some((t) => t.toLowerCase().includes(query))
      );
    });
    if (!items.length) {
      grid.appendChild(emptyState("icon-grid", "No plugins match your search", "Try searching for GitHub, Search, or Sandbox."));
      return;
    }

    items.forEach((item) => {
      const livePlugin = state.plugins.find((p) => p.id === item.id);
      const isInstalled = Boolean(item.installed || livePlugin);
      const pillText = item.comingSoon
        ? "Coming soon"
        : item.builtIn
          ? "Built-in"
          : (livePlugin && !livePlugin.enabled ? "Disabled" : "Installed");
      const pillCls = item.comingSoon
        ? "no-dot"
        : (livePlugin && !livePlugin.enabled ? "is-warn" : "is-ok");

      const actionBtn = item.comingSoon
        ? el("button", { type: "button", class: "btn btn-secondary btn-sm", text: "Coming soon", disabled: "disabled" })
        : item.builtIn
          ? el("span", { class: "market-card-meta", text: "Ready in chat" })
          : el("button", {
              type: "button",
              class: "btn btn-primary btn-sm",
              text: "Configure",
              onClick: () => switchTab(item.id === "github" ? "permissions" : "overview")
            });

      grid.appendChild(
        el("div", { class: "market-card" }, [
          el("div", { class: "market-card-head" }, [
            el("div", { class: "market-card-brand" }, [
              el("span", { class: "plugin-icon-tile" + (isInstalled || item.builtIn ? " is-accent" : "") }, [
                svgIcon(item.icon, "icon")
              ]),
              el("div", {}, [
                el("h4", { text: item.name }),
                el("span", { class: "market-card-author", text: item.author })
              ])
            ]),
            el("span", { class: "plugin-pill " + pillCls, text: pillText })
          ]),
          el("p", { class: "market-card-desc", text: item.description }),
          el("div", { class: "market-card-tags" }, item.tags.map((t) => el("span", { class: "market-tag", text: t }))),
          el("div", { class: "market-card-foot" }, [
            el("span", { class: "market-card-meta", text: item.meta }),
            actionBtn
          ])
        ])
      );
    });
  }

  function wire() {
    const dialog = $("#plugins-dialog");
    const openBtn = $("#open-plugins");
    if (!dialog || !openBtn) return;

    openBtn.addEventListener("click", () => {
      dialog.showModal();
      loadOverview();
    });
    $("#close-plugins")?.addEventListener("click", () => dialog.close());
    dialog.addEventListener("click", (e) => {
      if (e.target === dialog) dialog.close();
    });

    const tabs = $$("#plugins-dialog .modal-tab");
    tabs.forEach((btn, idx) => {
      btn.addEventListener("click", () => switchTab(btn.dataset.pluginTab));
      btn.addEventListener("keydown", (e) => {
        let nextIdx = -1;
        if (e.key === "ArrowRight") nextIdx = (idx + 1) % tabs.length;
        else if (e.key === "ArrowLeft") nextIdx = (idx - 1 + tabs.length) % tabs.length;
        else if (e.key === "Home") nextIdx = 0;
        else if (e.key === "End") nextIdx = tabs.length - 1;
        if (nextIdx >= 0) {
          e.preventDefault();
          const target = tabs[nextIdx];
          target.focus();
          switchTab(target.dataset.pluginTab);
        }
      });
    });

    $("#summary-github-btn")?.addEventListener("click", () => switchTab("permissions"));
    $("#summary-approvals-btn")?.addEventListener("click", () => switchTab("approvals"));
    $("#github-open-perms-btn")?.addEventListener("click", () => switchTab("permissions"));

    async function connectExistingInstallation(installationId, label) {
      setStatus("plugins-overview-status", "Connecting GitHub installation…");
      try {
        await api("/api/plugins/github/connection", {
          method: "POST",
          body: { installationId: Number(installationId) }
        });
        const picker = $("#github-installations-picker");
        if (picker) {
          picker.classList.add("hidden");
          picker.replaceChildren();
        }
        const msg = label
          ? "GitHub App connected (" + label + ")."
          : "GitHub App installation connected.";
        setStatus("plugins-overview-status", msg);
        showToast(msg, false);
        await loadOverview();
      } catch (err) {
        setStatus("plugins-overview-status", err.message, true);
        showToast(err.message, true);
      }
    }

    $("#github-install-btn")?.addEventListener("click", async () => {
      try {
        const data = await api("/api/plugins/github/connect");
        if (data.installUrl) window.open(data.installUrl, "_blank", "noopener,noreferrer");
        setStatus("plugins-overview-status", "Opened GitHub App installation page. Return here after installing — status refreshes automatically or click Sync existing.");
      } catch (err) {
        setStatus("plugins-overview-status", err.message, true);
      }
    });

    $("#github-sync-btn")?.addEventListener("click", async () => {
      const btn = $("#github-sync-btn");
      const picker = $("#github-installations-picker");
      if (btn) btn.disabled = true;
      setStatus("plugins-overview-status", "Checking GitHub for existing App installations…");
      try {
        const data = await api("/api/plugins/github/installations");
        const all = Array.isArray(data.installations) ? data.installations : [];
        const active = all.filter((i) => !i.suspended);
        if (!active.length) {
          if (picker) {
            picker.classList.add("hidden");
            picker.replaceChildren();
          }
          const msg = all.length
            ? "Found only suspended GitHub App installation(s). Unsuspend the App on GitHub first."
            : "No existing GitHub App installations found. Click Install GitHub App to install it.";
          setStatus("plugins-overview-status", msg, true);
          return;
        }
        if (active.length === 1) {
          const single = active[0];
          await connectExistingInstallation(single.installationId, single.accountLogin || ("installation " + single.installationId));
          return;
        }
        if (picker) {
          picker.replaceChildren(
            el("p", { class: "inline-note", text: "Multiple GitHub App installations found. Choose which account to connect:" })
          );
          active.forEach((inst) => {
            const label = inst.accountLogin || ("Installation " + inst.installationId);
            picker.appendChild(
              el("div", { class: "github-installation-row" }, [
                el("div", { class: "github-installation-info" }, [
                  el("strong", { text: label }),
                  el("small", { text: (inst.accountType || "Account") + " · ID " + inst.installationId + " · " + (inst.repositorySelection === "all" ? "All repos" : "Selected repos") })
                ]),
                el("button", {
                  type: "button",
                  class: "btn btn-primary btn-sm",
                  text: "Connect",
                  onClick: () => connectExistingInstallation(inst.installationId, label)
                })
              ])
            );
          });
          picker.classList.remove("hidden");
        }
        setStatus("plugins-overview-status", "Select an installation below to connect.");
      } catch (err) {
        setStatus("plugins-overview-status", err.message, true);
        showToast(err.message, true);
      } finally {
        if (btn) btn.disabled = false;
      }
    });

    let lastFocusRefreshMs = 0;
    function refreshOnReturn() {
      if (!dialog.open || !isAppUnlocked()) return;
      const now = Date.now();
      if (now - lastFocusRefreshMs < 3000) return;
      lastFocusRefreshMs = now;
      loadOverview();
    }
    window.addEventListener("focus", refreshOnReturn);
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") refreshOnReturn();
    });

    $("#custom-mcp-form")?.addEventListener("submit", async (e) => {
      e.preventDefault();
      const name = $("#custom-mcp-name")?.value.trim() || "";
      const endpoint = $("#custom-mcp-url")?.value.trim() || "";
      const token = $("#custom-mcp-token")?.value || "";
      const button = $("#custom-mcp-add");
      if (button) button.disabled = true;
      setStatus("custom-mcp-status", "Connecting and discovering tools…");
      try {
        const data = await api("/api/mcp/servers", { method: "POST", body: { name, endpoint, token } });
        $("#custom-mcp-name").value = "";
        $("#custom-mcp-url").value = "";
        $("#custom-mcp-token").value = "";
        setStatus("custom-mcp-status", "Connected " + data.server.name + " · discovered " + data.server.toolCount + " tools.");
        await loadCustomMcpServers();
      } catch (err) { setStatus("custom-mcp-status", err.message, true); }
      finally { if (button) button.disabled = false; }
    });

    $("#github-connect-form")?.addEventListener("submit", async (e) => {
      e.preventDefault();
      const id = Number($("#github-installation-id")?.value);
      if (!id) return;
      $("#github-installation-id").value = "";
      await connectExistingInstallation(id);
    });

    $("#github-repos-all-btn")?.addEventListener("click", () => {
      $$("#github-repos-list input[type=checkbox]").forEach((cb) => { cb.checked = true; });
      updateRepoCount();
    });
    $("#github-repos-clear-btn")?.addEventListener("click", () => {
      $$("#github-repos-list input[type=checkbox]").forEach((cb) => { cb.checked = false; });
      updateRepoCount();
    });

    $("#github-save-repos-btn")?.addEventListener("click", async () => {
      const checked = $$("#github-repos-list input[type=checkbox]:checked").map((c) => c.value);
      try {
        await api("/api/plugins/github/repositories", {
          method: "PUT",
          body: { selectedRepos: checked }
        });
        setStatus("plugins-overview-status", "Saved selected repositories (" + checked.length + ").");
        await loadOverview();
      } catch (err) {
        setStatus("plugins-overview-status", err.message, true);
      }
    });

    $("#github-disconnect-btn")?.addEventListener("click", async () => {
      try {
        const res = await api("/api/plugins/github/disconnect", { method: "POST" });
        const msg = res.remoteRevokedCount
          ? "GitHub disconnected and token revoked."
          : "GitHub disconnected.";
        setStatus("plugins-overview-status", res.crossIsolateNote ? msg + " " + res.crossIsolateNote : msg);
        await loadOverview();
      } catch (err) {
        setStatus("plugins-overview-status", err.message, true);
      }
    });

    function confirmDiscardScopeChange(selectEl, prevValue) {
      if (state.dirtyActions.size > 0) {
        const ok = window.confirm("You have unsaved permission changes. Discard them and switch scope?");
        if (!ok) {
          selectEl.value = prevValue;
          return false;
        }
      }
      return true;
    }

    $("#perm-agent-select")?.addEventListener("change", (e) => {
      const selectEl = e.target;
      if (!confirmDiscardScopeChange(selectEl, state.agentId)) return;
      loadPermissions();
    });
    $("#perm-repo-select")?.addEventListener("change", (e) => {
      const selectEl = e.target;
      if (!confirmDiscardScopeChange(selectEl, state.repo)) return;
      loadPermissions();
    });
    $("#perm-search-input")?.addEventListener("input", (e) => {
      state.permSearch = e.target.value || "";
      renderPermissions();
    });
    $("#perm-filter-chips")?.addEventListener("click", (e) => {
      const btn = e.target.closest("[data-perm-filter]");
      if (!btn) return;
      state.permFilter = btn.dataset.permFilter;
      $$("#perm-filter-chips .filter-chip").forEach((c) => {
        const active = c === btn;
        c.classList.toggle("active", active);
        c.setAttribute("aria-pressed", String(active));
      });
      renderPermissions();
    });
    $("#perm-toggle-all-btn")?.addEventListener("click", () => {
      const cats = (state.catalog && state.catalog.categories) || [];
      if (state.expandedCategories.size >= cats.length) {
        state.expandedCategories.clear();
      } else {
        cats.forEach((c) => state.expandedCategories.add(c.id));
      }
      renderPermissions();
    });
    $("#perm-save-btn")?.addEventListener("click", savePermissions);
    $("#perm-preset-read")?.addEventListener("click", () => applyPreset("enable_all_read"));
    $("#perm-preset-writes")?.addEventListener("click", () => applyPreset("write_to_allow"));
    $("#perm-preset-deny")?.addEventListener("click", () => applyPreset("deny_all"));
    $("#perm-preset-reset")?.addEventListener("click", () => applyPreset("reset_defaults"));

    $("#approvals-filter-chips")?.addEventListener("click", (e) => {
      const btn = e.target.closest("[data-approval-filter]");
      if (!btn) return;
      state.approvalFilter = btn.dataset.approvalFilter;
      $$("#approvals-filter-chips .filter-chip").forEach((c) => {
        const active = c === btn;
        c.classList.toggle("active", active);
        c.setAttribute("aria-pressed", String(active));
      });
      renderApprovals();
    });
    $("#approvals-refresh-btn")?.addEventListener("click", loadApprovals);

    $("#audit-search-input")?.addEventListener("input", (e) => {
      state.auditSearch = e.target.value || "";
      renderAudit();
    });
    $("#audit-filter-chips")?.addEventListener("click", (e) => {
      const btn = e.target.closest("[data-audit-filter]");
      if (!btn) return;
      state.auditFilter = btn.dataset.auditFilter;
      $$("#audit-filter-chips .filter-chip").forEach((c) => {
        const active = c === btn;
        c.classList.toggle("active", active);
        c.setAttribute("aria-pressed", String(active));
      });
      renderAudit();
    });
    $("#audit-refresh-btn")?.addEventListener("click", loadAudit);

    $("#marketplace-search-input")?.addEventListener("input", (e) => {
      state.marketplaceSearch = e.target.value || "";
      renderMarketplace();
    });

    // Initialize aria-pressed on filter chips
    $$("#plugins-dialog .filter-chip").forEach((c) => {
      c.setAttribute("aria-pressed", String(c.classList.contains("active")));
    });

    // Capture GitHub callback params, clean URL immediately, and display notice once unlocked.
    const params = new URLSearchParams(window.location.search);
    if (params.get("plugin") === "github") {
      if (params.get("connected") === "1") {
        state.pendingCallbackNotice = {
          text: "GitHub App connected successfully.",
          isError: false
        };
      } else if (params.get("authorized") === "1") {
        state.pendingCallbackNotice = {
          text: "GitHub authorization verified.",
          isError: false
        };
      } else if (params.get("error")) {
        state.pendingCallbackNotice = {
          text: params.get("error"),
          isError: true
        };
      }
      if (typeof window.history?.replaceState === "function") {
        const cleanUrl = window.location.pathname + (window.location.hash || "");
        window.history.replaceState({}, document.title, cleanUrl);
      }
    }

    function handleAppUnlocked() {
      if (!isAppUnlocked()) return;
      if (!state.unlockBadgeLoaded) {
        state.unlockBadgeLoaded = true;
        updatePendingBadge();
      }
      if (state.pendingCallbackNotice) {
        const notice = state.pendingCallbackNotice;
        state.pendingCallbackNotice = null;
        if (typeof dialog.showModal === "function" && !dialog.open) {
          dialog.showModal();
        }
        setStatus("plugins-overview-status", notice.text, notice.isError);
        showToast(notice.text, notice.isError);
        loadOverview();
      }
    }

    renderMarketplace();
    handleAppUnlocked();

    const appRoot = $("#app");
    if (appRoot && typeof MutationObserver === "function") {
      const unlockObserver = new MutationObserver(() => handleAppUnlocked());
      unlockObserver.observe(appRoot, { attributes: true, attributeFilter: ["class"] });
    }
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", wire);
  else wire();
})();
