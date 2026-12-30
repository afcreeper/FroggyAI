/* The Pond — Authenticated Company Console (pure DOM, zero fake data). */
(() => {
  "use strict";

  const SESSION_URL_KEY = "pond_console_api_url";
  const SESSION_TOKEN_KEY = "pond_console_token";
  const THEME_KEY = "pond_console_theme";

  const $ = (sel) => document.querySelector(sel);
  const state = {
    apiUrl: "",
    token: "",
    workdayId: "",
    busy: false
  };

  function safeStorageGet(key) {
    try { return sessionStorage.getItem(key) || ""; } catch (_e) { return ""; }
  }
  function safeStorageSet(key, val) {
    try { sessionStorage.setItem(key, val); } catch (_e) {}
  }
  function safeStorageRemove(key) {
    try { sessionStorage.removeItem(key); } catch (_e) {}
  }

  function formatDuration(ms) {
    if (!Number.isFinite(ms) || ms < 0) return "—";
    const totalMinutes = Math.floor(ms / 60000);
    const hours = Math.floor(totalMinutes / 60);
    const minutes = totalMinutes % 60;
    return `${hours}h ${minutes}m`;
  }

  function formatTime(iso) {
    if (!iso) return "—";
    const parsed = new Date(iso);
    if (Number.isNaN(parsed.getTime())) return String(iso);
    return parsed.toLocaleString("en-IN", { timeZone: "Asia/Kolkata", hour12: true });
  }

  function setBanner(el, message, tone = "") {
    if (!el) return;
    if (!message) {
      el.classList.add("hidden");
      el.textContent = "";
      return;
    }
    el.className = "banner" + (tone ? ` is-${tone}` : "");
    el.textContent = message;
  }

  function makePill(label, tone = "muted") {
    const span = document.createElement("span");
    span.className = `pill pill-${tone}`;
    span.textContent = label;
    return span;
  }

  function statusTone(status) {
    if (status === "active" || status === "completed") return "active";
    if (status === "running" || status === "waking" || status === "shutting_down") return "info";
    if (status === "failed" || status === "denied" || status === "error") return "danger";
    if (status === "blocked" || status === "queued" || status === "awaiting_wakeup") return "warn";
    return "muted";
  }

  function validateApiUrl(raw) {
    const clean = String(raw || "").trim().replace(/\/+$/, "");
    const parsed = new URL(clean);
    if (parsed.protocol !== "https:" && parsed.hostname !== "127.0.0.1" && parsed.hostname !== "localhost") {
      throw new Error("Company API URL must use HTTPS (except localhost testing).");
    }
    return clean;
  }

  async function pondFetch(path, options = {}) {
    const authHeaders = state.token ? { authorization: `Bearer ${state.token}` } : {};
    const response = await fetch(`${state.apiUrl}${path}`, {
      ...options,
      credentials: "include",
      headers: {
        ...authHeaders,
        accept: "application/json",
        ...(options.body ? { "content-type": "application/json" } : {}),
        ...(options.headers || {})
      }
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new Error(typeof data.error === "string" ? data.error : `Request failed (${response.status})`);
    }
    return data;
  }

  function renderAgents(agents) {
    const grid = $("#agents-grid");
    if (!grid) return;
    grid.replaceChildren();
    (Array.isArray(agents) ? agents : []).forEach((agent) => {
      const card = document.createElement("article");
      card.className = "agent-card";
      const top = document.createElement("div");
      top.className = "agent-card-top";
      const name = document.createElement("span");
      name.className = "agent-name";
      name.textContent = `${agent.name} (${agent.id})`;
      top.append(name, makePill(agent.status || "idle", statusTone(agent.status)));

      const role = document.createElement("span");
      role.className = "agent-role";
      role.textContent = String(agent.role || "").replace(/_/g, " ");

      const tools = document.createElement("span");
      tools.className = "agent-tools";
      const toolList = Array.isArray(agent.allowed_tools) ? agent.allowed_tools : [];
      tools.textContent = toolList.length ? toolList.join(", ") : "no tools";

      card.append(top, role, tools);
      grid.appendChild(card);
    });
  }

  function renderTasks(tasks, counts) {
    const strip = $("#task-counters");
    const tbody = $("#tasks-tbody");
    const empty = $("#tasks-empty");
    if (strip) {
      strip.replaceChildren();
      const c = counts || {};
      strip.append(
        makePill(`Total: ${c.total || 0}`, "muted"),
        makePill(`Queued: ${c.queued || 0}`, "info"),
        makePill(`Blocked: ${c.blocked || 0}`, "warn"),
        makePill(`Running: ${c.running || 0}`, "info"),
        makePill(`Completed: ${c.completed || 0}`, "active"),
        makePill(`Failed: ${c.failed || 0}`, (c.failed || 0) > 0 ? "danger" : "muted")
      );
    }
    if (!tbody || !empty) return;
    tbody.replaceChildren();
    const list = Array.isArray(tasks) ? tasks : [];
    empty.classList.toggle("hidden", list.length > 0);
    list.forEach((task) => {
      const tr = document.createElement("tr");

      const tdPrio = document.createElement("td");
      tdPrio.textContent = String(task.priority ?? "—");

      const tdTask = document.createElement("td");
      const title = document.createElement("strong");
      title.textContent = task.title || task.task_id || "Untitled task";
      tdTask.appendChild(title);
      if (task.result_summary) {
        const sum = document.createElement("div");
        sum.className = "task-summary";
        sum.textContent = task.result_summary;
        tdTask.appendChild(sum);
      }

      const tdAgent = document.createElement("td");
      tdAgent.className = "mono";
      tdAgent.textContent = task.assigned_agent_id || "—";

      const tdDeps = document.createElement("td");
      tdDeps.className = "mono";
      const deps = Array.isArray(task.depends_on) ? task.depends_on : [];
      tdDeps.textContent = deps.length ? deps.join(", ") : "none";

      const tdAttempts = document.createElement("td");
      tdAttempts.className = "mono";
      tdAttempts.textContent = `${task.attempt_count ?? 0}/${task.max_attempts ?? "—"}`;

      const tdStatus = document.createElement("td");
      tdStatus.appendChild(makePill(task.status || "unknown", statusTone(task.status)));

      tr.append(tdPrio, tdTask, tdAgent, tdDeps, tdAttempts, tdStatus);
      tbody.appendChild(tr);
    });
  }

  function renderEvents(events) {
    const listEl = $("#events-list");
    const empty = $("#events-empty");
    if (!listEl || !empty) return;
    listEl.replaceChildren();
    const list = Array.isArray(events) ? events : [];
    empty.classList.toggle("hidden", list.length > 0);
    list.forEach((ev) => {
      const li = document.createElement("li");
      li.className = "event-row";
      const meta = document.createElement("div");
      meta.className = "event-meta";
      const who = document.createElement("span");
      who.textContent = `${ev.speaker || "system"} · ${ev.type || "event"}`;
      const when = document.createElement("span");
      when.textContent = formatTime(ev.created_at);
      meta.append(who, when);
      const msg = document.createElement("div");
      msg.className = "event-msg";
      msg.textContent = ev.message || ev.event_id || "";
      li.append(meta, msg);
      listEl.appendChild(li);
    });
  }

  function renderConsole(data) {
    $("#console-main").classList.remove("hidden");
    $("#disconnect-btn").classList.remove("hidden");
    const badge = $("#connection-badge");
    badge.className = "pill pill-active";
    const actorLabel = data.user?.role ? ` · ${data.user.role}` : "";
    badge.textContent = `Connected${actorLabel} · ${data.workday_id || ""}`;

    const tod = data.tod || {};
    $("#tod-status").textContent = tod.status || "unknown";
    $("#tod-meta").textContent = `${tod.provider || "Gemini"} · ${tod.model || "default"}`;

    const wd = data.workday;
    $("#workday-status").textContent = wd ? wd.status : "not_started";
    $("#workday-meta").textContent = wd
      ? `${wd.decision}${wd.reason ? ` — ${wd.reason}` : ""}`
      : "Awaiting daily 08:00 Asia/Kolkata wake-up";

    const timing = wd && wd.timing;
    if (timing) {
      $("#timing-elapsed").textContent = formatDuration(timing.elapsedMs);
      const breakNote = timing.totalBreakMs > 0 ? ` (${formatDuration(timing.totalBreakMs)} break excluded)` : "";
      $("#timing-meta").textContent = (timing.targetReached
        ? "5h review checkpoint reached (not auto-shutdown)"
        : timing.minimumReached
          ? `2h minimum met · ${formatDuration(timing.targetRemainingMs)} to 5h review`
          : `${formatDuration(timing.minimumRemainingMs)} until 2h minimum`) + breakNote;
    } else {
      $("#timing-elapsed").textContent = "—";
      $("#timing-meta").textContent = "2h minimum · 5h review checkpoint";
    }

    const ac = data.agent_counts || { active: 0, total: 15 };
    $("#agent-counts").textContent = `${ac.active} / ${ac.total}`;
    const rec = data.recovery || {};
    $("#recovery-meta").textContent = rec.shutdown_in_progress
      ? "Resumable shutdown in progress"
      : rec.break_in_progress
        ? `Break ${data.active_break?.status || "active"} (tasks paused)`
        : rec.wake_in_progress
          ? "Sequential wake-up in progress"
          : "No active recovery";

    renderAgents(data.agents);
    renderTasks(data.tasks, data.task_counts);
    renderEvents(data.events);
  }

  async function refreshConsole() {
    if (!state.apiUrl) return;
    const query = state.workdayId ? `?workday_id=${encodeURIComponent(state.workdayId)}` : "";
    const data = await pondFetch(`/api/company/console${query}`);
    renderConsole(data);
    setBanner($("#status-banner"), "");
  }

  function applyTheme(mode) {
    const isLight = mode === "light";
    document.body.classList.toggle("light-mode", isLight);
    const btn = $("#theme-toggle");
    if (btn) btn.textContent = isLight ? "Dark theme" : "Light theme";
    try { localStorage.setItem(THEME_KEY, isLight ? "light" : "dark"); } catch (_e) {}
  }

  $("#theme-toggle")?.addEventListener("click", () => {
    applyTheme(document.body.classList.contains("light-mode") ? "dark" : "light");
  });

  $("#connect-form")?.addEventListener("submit", async (event) => {
    event.preventDefault();
    try {
      state.apiUrl = validateApiUrl($("#api-url").value);
      state.token = $("#api-token").value.trim();
      state.workdayId = $("#workday-filter").value.trim();
      await refreshConsole();
      safeStorageSet(SESSION_URL_KEY, state.apiUrl);
      if (state.token) safeStorageSet(SESSION_TOKEN_KEY, state.token);
      else safeStorageRemove(SESSION_TOKEN_KEY);
    } catch (error) {
      setBanner($("#status-banner"), error.message || "Failed to connect.", "error");
    }
  });

  $("#disconnect-btn")?.addEventListener("click", () => {
    state.apiUrl = "";
    state.token = "";
    safeStorageRemove(SESSION_URL_KEY);
    safeStorageRemove(SESSION_TOKEN_KEY);
    $("#console-main").classList.add("hidden");
    $("#disconnect-btn").classList.add("hidden");
    $("#api-token").value = "";
    const badge = $("#connection-badge");
    badge.className = "pill pill-muted";
    badge.textContent = "Not connected";
    setBanner($("#status-banner"), "Disconnected.");
  });

  $("#refresh-btn")?.addEventListener("click", async () => {
    try {
      await refreshConsole();
      setBanner($("#action-feedback"), "Refreshed live state from D1.", "ok");
    } catch (error) {
      setBanner($("#action-feedback"), error.message, "error");
    }
  });

  $("#gemini-check-btn")?.addEventListener("click", async () => {
    try {
      const data = await pondFetch("/api/company/gemini-check", { method: "POST" });
      setBanner($("#action-feedback"), `Tod (${data.provider} · ${data.model}): ${data.status} — preview: ${data.decision_preview}`, "ok");
    } catch (error) {
      setBanner($("#action-feedback"), error.message, "error");
    }
  });

  $("#plan-form")?.addEventListener("submit", async (event) => {
    event.preventDefault();
    const objective = $("#plan-objective").value.trim();
    if (!objective) return;
    const btn = $("#plan-submit-btn");
    btn.disabled = true;
    try {
      const data = await pondFetch("/api/company/plan", {
        method: "POST",
        body: JSON.stringify({
          objective,
          ...(state.workdayId ? { workday_id: state.workdayId } : {})
        })
      });
      setBanner(
        $("#action-feedback"),
        `Tod created ${data.persisted_tasks.length} task(s) (skipped ${data.skipped_duplicates.length} duplicate(s)): ${data.summary}`,
        "ok"
      );
      $("#plan-objective").value = "";
      await refreshConsole();
    } catch (error) {
      setBanner($("#action-feedback"), error.message, "error");
    } finally {
      btn.disabled = false;
    }
  });

  $("#shutdown-review-btn")?.addEventListener("click", async () => {
    const btn = $("#shutdown-review-btn");
    btn.disabled = true;
    try {
      const data = await pondFetch("/api/company/shutdown", {
        method: "POST",
        body: JSON.stringify(state.workdayId ? { workday_id: state.workdayId } : {})
      });
      setBanner($("#action-feedback"), `Shutdown review result: ${data.status}${data.reason ? ` — ${data.reason}` : ""}`, "ok");
      await refreshConsole();
    } catch (error) {
      setBanner($("#action-feedback"), error.message, "error");
    } finally {
      btn.disabled = false;
    }
  });

  // Restore theme and session-scoped connection if already entered in this tab.
  try {
    if (localStorage.getItem(THEME_KEY) === "light") applyTheme("light");
  } catch (_e) {}
  const savedUrl = safeStorageGet(SESSION_URL_KEY);
  const savedToken = safeStorageGet(SESSION_TOKEN_KEY);
  if (savedUrl) {
    $("#api-url").value = savedUrl;
    if (savedToken) $("#api-token").value = savedToken;
    state.apiUrl = savedUrl;
    state.token = savedToken;
    refreshConsole().catch(() => {});
  }
})();
