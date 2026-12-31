(() => {
  "use strict";

  const CHAT_STORAGE_KEY = "froggy_local_chats_v1";
  const THEME_STORAGE_KEY = "froggy_theme";
  const FONT_SIZE_KEY = "froggy_font_size";
  const SEND_MODE_KEY = "froggy_send_mode";
  const SIDEBAR_COLLAPSED_KEY = "froggy_sidebar_collapsed";
  const MAX_PROMPT_LENGTH = 12000;
  const MAX_CHATS = 60;

  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));

  const state = {
    history: [],
    conversations: [],
    activeChatId: null,
    searchQuery: "",
    isGenerating: false,
    abortController: null,
    themeChoice: "dark",
    fontSize: "default",
    sendMode: "enter",
    timerId: null,
  };

  function readStorage(key, fallback) {
    try {
      const value = localStorage.getItem(key);
      return value === null ? fallback : value;
    } catch (_e) {
      return fallback;
    }
  }

  function writeStorage(key, value) {
    try {
      localStorage.setItem(key, value);
      return true;
    } catch (_e) {
      return false;
    }
  }

  function createIcon(id, extraClass = "icon-sm") {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("class", `icon ${extraClass}`.trim());
    svg.setAttribute("aria-hidden", "true");
    const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
    use.setAttribute("href", `#${id}`);
    svg.appendChild(use);
    return svg;
  }

  function showToast(message) {
    const region = $("#toast-region");
    if (!region) return;
    const toast = document.createElement("div");
    toast.className = "toast";
    toast.textContent = message;
    region.appendChild(toast);
    window.setTimeout(() => toast.remove(), 2400);
  }

  async function copyText(text, triggerBtn) {
    try {
      await navigator.clipboard.writeText(text);
    } catch (_e) {
      const fallback = document.createElement("textarea");
      fallback.value = text;
      fallback.style.position = "fixed";
      fallback.style.opacity = "0";
      document.body.appendChild(fallback);
      fallback.select();
      document.execCommand("copy");
      fallback.remove();
    }
    if (triggerBtn) {
      const original = Array.from(triggerBtn.childNodes);
      triggerBtn.replaceChildren(createIcon("icon-check", "icon-xs"));
      const label = document.createElement("span");
      label.textContent = "Copied";
      triggerBtn.appendChild(label);
      window.setTimeout(() => triggerBtn.replaceChildren(...original), 1600);
    } else {
      showToast("Copied to clipboard");
    }
  }

  const prefersLightQuery = window.matchMedia
    ? window.matchMedia("(prefers-color-scheme: light)")
    : null;

  function applyTheme(choice) {
    state.themeChoice = ["dark", "light", "system"].includes(choice) ? choice : "dark";
    const useLight =
      state.themeChoice === "light" ||
      (state.themeChoice === "system" && prefersLightQuery && prefersLightQuery.matches);
    document.body.classList.toggle("light-mode", Boolean(useLight));
    const meta = $("#meta-theme-color");
    if (meta) meta.setAttribute("content", useLight ? "#f7f9f7" : "#0b110e");
    const iconHref = useLight ? "#icon-moon" : "#icon-sun";
    const label = useLight ? "Switch to dark theme" : "Switch to light theme";
    ["#theme-toggle"].forEach((sel) => {
      const btn = $(sel);
      if (!btn) return;
      const useEl = btn.querySelector("use");
      if (useEl) useEl.setAttribute("href", iconHref);
      btn.setAttribute("aria-label", label);
      btn.setAttribute("title", label);
    });
    $$("[data-theme-choice]").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.themeChoice === state.themeChoice);
    });
    writeStorage(THEME_STORAGE_KEY, state.themeChoice);
  }

  function applyFontSize(size) {
    state.fontSize = ["compact", "default", "comfortable"].includes(size) ? size : "default";
    document.body.dataset.fontSize = state.fontSize;
    $$("[data-font-size]").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.fontSize === state.fontSize);
    });
    writeStorage(FONT_SIZE_KEY, state.fontSize);
  }

  function applySendMode(mode) {
    state.sendMode = mode === "mod-enter" ? "mod-enter" : "enter";
    const select = $("#send-mode");
    if (select) select.value = state.sendMode;
    const hint = $("#shortcut-hint");
    if (hint) {
      hint.textContent =
        state.sendMode === "mod-enter"
          ? "Ctrl/Cmd+Enter to send · Enter for new line"
          : "Enter to send · Shift+Enter for new line";
    }
    writeStorage(SEND_MODE_KEY, state.sendMode);
  }

  /* Safe syntax highlighter & Markdown renderer */
  const KEYWORDS = new Set([
    "const", "let", "var", "function", "return", "if", "else", "for", "while", "do",
    "switch", "case", "break", "continue", "default", "try", "catch", "finally",
    "throw", "new", "class", "extends", "import", "export", "from", "as", "async",
    "await", "typeof", "true", "false", "null", "undefined", "def", "elif", "pass",
    "lambda", "with", "yield", "raise", "except", "None", "True", "False", "and",
    "or", "not", "is", "self", "cls", "SELECT", "FROM", "WHERE", "INSERT", "DELETE",
  ]);

  function appendHighlightedCode(container, code, lang) {
    const hashComments = ["py", "python", "sh", "bash", "yaml", "yml", "rb"].includes(String(lang || "").toLowerCase());
    const pattern = new RegExp(
      [
        "(\/\/[^\\n]*)",
        hashComments ? "(#[^\\n]*)" : "",
        "(\/\\*[\s\\S]*?\\*\/)",
        '("(?:\\\\.|[^"\\\\\\n])*"|\'(?:\\\\.|[^\'\\\\\\n])*\'|`(?:\\\\.|[^`\\\\])*`)',
        "(\\b\\d+(?:\\.\\d+)?\\b)",
        "(\\b[A-Za-z_][A-Za-z0-9_]*\\b)",
      ].filter(Boolean).join("|"),
      "g"
    );
    let lastIndex = 0;
    let match;
    while ((match = pattern.exec(code)) !== null) {
      if (match.index > lastIndex) container.appendChild(document.createTextNode(code.slice(lastIndex, match.index)));
      const token = match[0];
      let cls = "";
      if (token.startsWith("//") || token.startsWith("/*") || (hashComments && token.startsWith("#"))) cls = "tok-comment";
      else if (/^["'`]/.test(token)) cls = "tok-string";
      else if (/^\d/.test(token)) cls = "tok-number";
      else if (KEYWORDS.has(token)) cls = "tok-keyword";
      else if (code[pattern.lastIndex] === "(") cls = "tok-func";
      if (cls) {
        const span = document.createElement("span");
        span.className = cls;
        span.textContent = token;
        container.appendChild(span);
      } else {
        container.appendChild(document.createTextNode(token));
      }
      lastIndex = pattern.lastIndex;
    }
    if (lastIndex < code.length) container.appendChild(document.createTextNode(code.slice(lastIndex)));
  }

  function renderInline(parent, value) {
    const pattern = /(!?\[[^\]]*\]\([^)]+\)|\*\*[^*]+\*\*|__[^_]+__|~~[^~]+~~|\*[^*\n]+\*|_[^_\n]+_|`[^`]+`)/g;
    let last = 0;
    let match;
    while ((match = pattern.exec(value)) !== null) {
      if (match.index > last) parent.appendChild(document.createTextNode(value.slice(last, match.index)));
      const token = match[0];
      let node = null;
      const link = token.match(/^(!?)\[([^\]]*)\]\(([^)]+)\)$/);
      if (link && !link[1]) {
        try {
          const url = new URL(link[3].trim(), location.href);
          if (url.protocol === "https:" || url.protocol === "http:") {
            node = document.createElement("a");
            node.href = url.href;
            node.target = "_blank";
            node.rel = "noopener noreferrer";
            node.textContent = link[2];
          }
        } catch (_e) {
          node = null;
        }
      }
      if (!node && (token.startsWith("**") || token.startsWith("__"))) {
        node = document.createElement("strong");
        node.textContent = token.slice(2, -2);
      } else if (!node && token.startsWith("~~")) {
        node = document.createElement("del");
        node.textContent = token.slice(2, -2);
      } else if (!node && (token.startsWith("*") || token.startsWith("_"))) {
        node = document.createElement("em");
        node.textContent = token.slice(1, -1);
      } else if (!node && token.startsWith("`")) {
        node = document.createElement("code");
        node.className = "inline-code";
        node.textContent = token.slice(1, -1);
      }
      parent.appendChild(node || document.createTextNode(token));
      last = pattern.lastIndex;
    }
    if (last < value.length) parent.appendChild(document.createTextNode(value.slice(last)));
  }

  function renderMarkdown(target, source) {
    target.replaceChildren();
    const lines = String(source || "").replace(/\r\n?/g, "\n").split("\n");
    let i = 0;
    let paragraph = [];
    const flush = () => {
      if (!paragraph.length) return;
      const p = document.createElement("p");
      renderInline(p, paragraph.join(" "));
      target.appendChild(p);
      paragraph = [];
    };
    const isSep = (l) => /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(l);
    const parseRow = (l) => l.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim());

    while (i < lines.length) {
      const line = lines[i];
      const fence = line.match(/^\s*```([A-Za-z0-9_+-]*)/);
      if (fence) {
        flush();
        const lang = fence[1] || "text";
        const codeLines = [];
        i += 1;
        while (i < lines.length && !/^\s*```\s*$/.test(lines[i])) codeLines.push(lines[i++]);
        if (i < lines.length) i += 1;
        const codeText = codeLines.join("\n");
        const wrapper = document.createElement("div");
        wrapper.className = "code-block";
        const header = document.createElement("div");
        header.className = "code-header";
        const langLabel = document.createElement("span");
        langLabel.className = "code-lang";
        langLabel.textContent = lang;
        const copyBtn = document.createElement("button");
        copyBtn.type = "button";
        copyBtn.className = "copy-code-btn";
        copyBtn.append(createIcon("icon-copy", "icon-xs"));
        const lbl = document.createElement("span");
        lbl.textContent = "Copy";
        copyBtn.appendChild(lbl);
        copyBtn.addEventListener("click", () => copyText(codeText, copyBtn));
        header.append(langLabel, copyBtn);
        const pre = document.createElement("pre");
        const codeEl = document.createElement("code");
        appendHighlightedCode(codeEl, codeText, lang);
        pre.appendChild(codeEl);
        wrapper.append(header, pre);
        target.appendChild(wrapper);
        continue;
      }
      const heading = line.match(/^\s{0,3}(#{1,6})\s+(.+)$/);
      if (heading) {
        flush();
        const h = document.createElement(`h${heading[1].length}`);
        renderInline(h, heading[2]);
        target.appendChild(h);
        i += 1;
        continue;
      }
      if (/^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/.test(line)) {
        flush();
        target.appendChild(document.createElement("hr"));
        i += 1;
        continue;
      }
      if (line.includes("|") && i + 1 < lines.length && isSep(lines[i + 1])) {
        flush();
        const wrap = document.createElement("div");
        wrap.className = "table-wrap";
        const table = document.createElement("table");
        const thead = document.createElement("thead");
        const hr = document.createElement("tr");
        parseRow(line).forEach((c) => { const th = document.createElement("th"); renderInline(th, c); hr.appendChild(th); });
        thead.appendChild(hr);
        table.appendChild(thead);
        i += 2;
        const tbody = document.createElement("tbody");
        while (i < lines.length && lines[i].includes("|") && lines[i].trim()) {
          const tr = document.createElement("tr");
          parseRow(lines[i++]).forEach((c) => { const td = document.createElement("td"); renderInline(td, c); tr.appendChild(td); });
          tbody.appendChild(tr);
        }
        table.appendChild(tbody);
        wrap.appendChild(table);
        target.appendChild(wrap);
        continue;
      }
      if (/^\s*>/.test(line)) {
        flush();
        const quote = [];
        while (i < lines.length && /^\s*>/.test(lines[i])) quote.push(lines[i++].replace(/^\s*>\s?/, ""));
        const bq = document.createElement("blockquote");
        renderInline(bq, quote.join(" "));
        target.appendChild(bq);
        continue;
      }
      if (/^\s*[-*+]\s+/.test(line) || /^\s*\d+[.)]\s+/.test(line)) {
        flush();
        const ordered = /^\s*\d+[.)]\s+/.test(line);
        const list = document.createElement(ordered ? "ol" : "ul");
        while (i < lines.length && (/^\s*[-*+]\s+/.test(lines[i]) || /^\s*\d+[.)]\s+/.test(lines[i]))) {
          const li = document.createElement("li");
          renderInline(li, lines[i++].replace(/^\s*(?:[-*+]\s+|\d+[.)]\s+)/, ""));
          list.appendChild(li);
        }
        target.appendChild(list);
        continue;
      }
      if (!line.trim()) { flush(); i += 1; continue; }
      paragraph.push(line.trim());
      i += 1;
    }
    flush();
  }

  /* Conversations */
  function loadConversations() {
    try {
      const parsed = JSON.parse(readStorage(CHAT_STORAGE_KEY, "[]"));
      return Array.isArray(parsed) ? parsed.filter((c) => c && typeof c.id === "string" && Array.isArray(c.messages)) : [];
    } catch (_e) {
      return [];
    }
  }

  function persistConversations() {
    writeStorage(CHAT_STORAGE_KEY, JSON.stringify(state.conversations.slice(-MAX_CHATS)));
  }

  function groupLabel(ts) {
    if (!ts) return "Older";
    const now = new Date();
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    if (ts >= today) return "Today";
    if (ts >= today - 86400000) return "Yesterday";
    if (ts >= today - 7 * 86400000) return "Previous 7 days";
    return "Older";
  }

  function updateHeaderTitle() {
    const active = state.conversations.find((c) => c.id === state.activeChatId);
    $("#active-chat-title").textContent = active && active.title ? active.title : "New chat";
  }

  function renderChatList() {
    const list = $("#chat-list");
    list.replaceChildren();
    const query = state.searchQuery.trim().toLowerCase();
    const ordered = state.conversations
      .slice()
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
      .filter((c) => !query || (c.title || "").toLowerCase().includes(query) || c.messages.some((m) => (m.content || "").toLowerCase().includes(query)));

    if (!ordered.length) {
      const empty = document.createElement("div");
      empty.className = "chat-list-empty";
      empty.textContent = query ? "No matching conversations." : "Your conversations will appear here.";
      list.appendChild(empty);
      return;
    }

    const groups = new Map();
    ordered.forEach((c) => {
      const label = groupLabel(c.updatedAt);
      if (!groups.has(label)) groups.set(label, []);
      groups.get(label).push(c);
    });

    for (const [label, items] of groups) {
      const heading = document.createElement("div");
      heading.className = "chat-group-label";
      heading.textContent = label;
      list.appendChild(heading);
      items.forEach((chat) => {
        const row = document.createElement("div");
        row.className = "chat-item" + (chat.id === state.activeChatId ? " active" : "");
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "chat-item-btn";
        const span = document.createElement("span");
        span.className = "chat-item-title";
        span.textContent = chat.title || "New chat";
        btn.title = span.textContent;
        btn.appendChild(span);
        btn.addEventListener("click", () => openConversation(chat.id));

        const actions = document.createElement("div");
        actions.className = "chat-item-actions";
        const renameBtn = document.createElement("button");
        renameBtn.type = "button";
        renameBtn.className = "chat-item-action";
        renameBtn.title = "Rename";
        renameBtn.setAttribute("aria-label", `Rename ${span.textContent}`);
        renameBtn.appendChild(createIcon("icon-edit", "icon-xs"));
        renameBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          const next = window.prompt("Rename conversation:", chat.title || "New chat");
          if (next && next.trim()) {
            chat.title = next.trim().slice(0, 80);
            chat.customTitle = true;
            chat.updatedAt = Date.now();
            persistConversations();
            renderChatList();
            updateHeaderTitle();
          }
        });
        const delBtn = document.createElement("button");
        delBtn.type = "button";
        delBtn.className = "chat-item-action danger";
        delBtn.title = "Delete";
        delBtn.setAttribute("aria-label", `Delete ${span.textContent}`);
        delBtn.appendChild(createIcon("icon-trash", "icon-xs"));
        delBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          state.conversations = state.conversations.filter((c) => c.id !== chat.id);
          persistConversations();
          if (state.activeChatId === chat.id) startNewChat();
          else renderChatList();
          showToast("Conversation deleted");
        });
        actions.append(renameBtn, delBtn);
        row.append(btn, actions);
        list.appendChild(row);
      });
    }
  }

  function applyGeneratedChatTitle(value) {
    if (typeof value !== "string") return;
    const title = value.replace(/[\r\n]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 60);
    if (!title || /^(new chat|untitled)$/i.test(title)) return;
    const chat = state.conversations.find((item) => item.id === state.activeChatId);
    if (!chat || chat.customTitle) return;
    chat.title = title;
    chat.autoTitle = true;
    chat.updatedAt = Date.now();
    persistConversations();
    renderChatList();
    updateHeaderTitle();
  }

  async function backfillConversationTitles() {
    const candidates = state.conversations.filter((chat) =>
      !chat.customTitle &&
      !chat.autoTitle &&
      Array.isArray(chat.messages) &&
      chat.messages.some((message) => message.role === "user" && typeof message.content === "string" && message.content.trim())
    );
    if (!candidates.length) return;

    let changed = false;
    for (const chat of candidates) {
      const first = chat.messages.find((message) =>
        message.role === "user" && typeof message.content === "string" && message.content.trim()
      );
      if (!first) continue;
      try {
        const response = await fetch("/api/chat/title", {
          method: "POST",
          headers: { "Content-Type": "application/json", "Accept": "application/json" },
          body: JSON.stringify({ firstMessage: first.content.slice(0, 12000) }),
        });
        if (!response.ok) continue;
        const result = await response.json();
        if (typeof result.title !== "string") continue;
        const title = result.title.replace(/[\r\n]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 60);
        if (!title || /^(new chat|untitled)$/i.test(title)) continue;
        chat.title = title;
        chat.autoTitle = true;
        chat.updatedAt = chat.updatedAt || Date.now();
        changed = true;
      } catch (_error) {
        // Leave this chat eligible for a retry on the next app load.
      }
    }

    if (changed) {
      persistConversations();
      renderChatList();
      updateHeaderTitle();
    }
  }

  function saveActiveConversation() {
    if (!state.activeChatId || !state.history.length) return;
    let chat = state.conversations.find((c) => c.id === state.activeChatId);
    if (!chat) {
      chat = { id: state.activeChatId, title: "New chat", messages: [], updatedAt: Date.now() };
      state.conversations.push(chat);
    }
    chat.messages = state.history.slice(-80);
    if (!chat.customTitle && !chat.autoTitle) {
      const first = state.history.find((m) => m.role === "user");
      if (first) chat.title = first.content.slice(0, 48) + (first.content.length > 48 ? "…" : "");
    }
    chat.updatedAt = Date.now();
    persistConversations();
    renderChatList();
    updateHeaderTitle();
  }

  function syncWelcome() {
    $("#welcome").classList.toggle("hidden", state.history.length > 0 || $("#messages").children.length > 0);
  }

  function scrollToBottom(force = false) {
    const s = $("#chat-scroll");
    if (force || s.scrollHeight - s.scrollTop - s.clientHeight < 140) s.scrollTop = s.scrollHeight;
    updateScrollBtn();
  }

  function updateScrollBtn() {
    const s = $("#chat-scroll");
    $("#scroll-bottom").classList.toggle("hidden", s.scrollHeight - s.scrollTop - s.clientHeight < 180 || !state.history.length);
  }

  function createMessageRow(role, text, options = {}) {
    const row = document.createElement("article");
    row.className = `message-row ${role}`;
    if (role === "user") {
      const bubble = document.createElement("div");
      bubble.className = "user-bubble";
      bubble.textContent = text;
      row.appendChild(bubble);
      const actions = document.createElement("div");
      actions.className = "message-actions";
      const copyBtn = document.createElement("button");
      copyBtn.type = "button";
      copyBtn.className = "msg-action-btn";
      copyBtn.append(createIcon("icon-copy", "icon-xs"));
      const lbl = document.createElement("span");
      lbl.textContent = "Copy";
      copyBtn.appendChild(lbl);
      copyBtn.addEventListener("click", () => copyText(text, copyBtn));
      actions.appendChild(copyBtn);
      if (typeof options.index === "number") {
        const editBtn = document.createElement("button");
        editBtn.type = "button";
        editBtn.className = "msg-action-btn";
        editBtn.append(createIcon("icon-edit", "icon-xs"));
        const eLbl = document.createElement("span");
        eLbl.textContent = "Edit & resend";
        editBtn.appendChild(eLbl);
        editBtn.addEventListener("click", () => editAndResend(options.index));
        actions.appendChild(editBtn);
      }
      row.appendChild(actions);
      return { row, content: bubble };
    }

    const layout = document.createElement("div");
    layout.className = "assistant-layout";
    const avatar = createIcon("icon-frog", "assistant-avatar");
    const content = document.createElement("div");
    content.className = "assistant-content";
    if (options.pending) {
      const wrap = document.createElement("div");
      wrap.className = "thinking-row";
      const dots = document.createElement("span");
      dots.className = "thinking-dots";
      dots.append(document.createElement("span"), document.createElement("span"), document.createElement("span"));
      const lbl = document.createElement("span");
      lbl.className = "thinking-label";
      lbl.textContent = text;
      wrap.append(dots, lbl);
      content.appendChild(wrap);
    } else if (options.error) {
      content.classList.add("error");
      content.textContent = text;
    } else {
      if (Array.isArray(options.activities) && options.activities.length) renderCommandActivity(content, options.activities);
      renderMarkdown(content, text);
      if (options.sources) renderSources(content, options.sources);
    }
    layout.append(avatar, content);
    row.appendChild(layout);
    if (!options.pending && !options.error) appendActions(row, text, options.canRegenerate);
    return { row, content };
  }

  function renderCommandActivity(parent, activities) {
    const items = activities.filter((item) => item && typeof item === "object");
    if (!items.length) return;
    const wrap = document.createElement("details");
    wrap.className = "command-activity";
    const summary = document.createElement("summary");
    const icon = createIcon("icon-terminal", "icon-xs");
    const label = document.createElement("span");
    const completed = items.filter((item) => item.status === "done").length;
    const failed = items.filter((item) => item.status === "error").length;
    label.textContent = failed
      ? `Ran ${items.length} commands · ${failed} failed`
      : `Used ${items.length} tool${items.length === 1 ? "" : "s"}`;
    const caret = createIcon("icon-chevron-down", "icon-xs command-activity-caret");
    summary.append(icon, label, caret);
    const list = document.createElement("ol");
    list.className = "command-activity-list";
    items.forEach((item) => {
      const li = document.createElement("li");
      li.className = `command-activity-item is-${["done", "error", "waiting", "running"].includes(item.status) ? item.status : "done"}`;
      const mark = document.createElement("span");
      mark.className = "command-activity-mark";
      mark.setAttribute("aria-hidden", "true");
      mark.textContent = item.status === "error" ? "!" : item.status === "waiting" ? "…" : item.status === "running" ? "◌" : "✓";
      const body = document.createElement("span");
      body.className = "command-activity-body";
      const title = document.createElement("strong");
      title.textContent = String(item.action || item.tool || "Tool call");
      body.appendChild(title);
      if (item.detail) {
        const detail = document.createElement("span");
        detail.textContent = String(item.detail);
        body.appendChild(detail);
      }
      li.append(mark, body);
      list.appendChild(li);
    });
    wrap.append(summary, list);
    parent.appendChild(wrap);
  }

  function renderSources(parent, sources) {
    if (!Array.isArray(sources) || !sources.length) return;
    const valid = [];
    for (const source of sources) {
      try {
        const url = new URL(source.url);
        if (url.protocol === "https:" || url.protocol === "http:") {
          valid.push({ ...source, href: url.href, host: url.hostname });
        }
      } catch (_e) {
        // Ignore invalid URLs.
      }
    }
    if (!valid.length) return;

    const wrap = document.createElement("div");
    wrap.className = "sources-wrap";
    const heading = document.createElement("div");
    heading.className = "sources-title";
    heading.textContent = "Sources";
    const grid = document.createElement("div");
    grid.className = "sources-list";

    valid.forEach((source, idx) => {
      const card = document.createElement("a");
      card.className = "source-card";
      card.href = source.href;
      card.target = "_blank";
      card.rel = "noopener noreferrer";
      const title = document.createElement("span");
      title.className = "source-card-title";
      title.textContent = `${idx + 1}. ${source.title || source.host}`;
      card.appendChild(title);
      if (source.description) {
        const desc = document.createElement("span");
        desc.className = "source-card-desc";
        desc.textContent = source.description;
        card.appendChild(desc);
      }
      grid.appendChild(card);
    });
    wrap.append(heading, grid);
    parent.appendChild(wrap);
  }

  function appendActions(row, text, canRegenerate) {
    const actions = document.createElement("div");
    actions.className = "message-actions";
    const copyBtn = document.createElement("button");
    copyBtn.type = "button";
    copyBtn.className = "msg-action-btn";
    copyBtn.append(createIcon("icon-copy", "icon-xs"));
    const lbl = document.createElement("span");
    lbl.textContent = "Copy";
    copyBtn.appendChild(lbl);
    copyBtn.addEventListener("click", () => copyText(text, copyBtn));
    actions.appendChild(copyBtn);
    const speakBtn = document.createElement("button");
    speakBtn.type = "button";
    speakBtn.className = "msg-action-btn";
    speakBtn.setAttribute("aria-label", "Speak message");
    speakBtn.title = "Speak message";
    speakBtn.append(createIcon("icon-volume", "icon-xs"));
    const sLbl = document.createElement("span");
    sLbl.textContent = "Speak";
    speakBtn.appendChild(sLbl);
    speakBtn.addEventListener("click", () => toggleSpeak(text, speakBtn));
    actions.appendChild(speakBtn);
    if (canRegenerate) {
      const regen = document.createElement("button");
      regen.type = "button";
      regen.className = "msg-action-btn";
      regen.append(createIcon("icon-refresh", "icon-xs"));
      const rLbl = document.createElement("span");
      rLbl.textContent = "Regenerate";
      regen.appendChild(rLbl);
      regen.addEventListener("click", regenerateLast);
      actions.appendChild(regen);
    }
    row.appendChild(actions);
  }

  let activeSpeakBtn = null;

  function toSpeakableText(text) {
    return String(text || "")
      .replace(/```[\s\S]*?```/g, " Code block omitted. ")
      .replace(/`([^`]+)`/g, "$1")
      .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
      .replace(/[#*_~>]+/g, "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 2000);
  }

  function stopSpeaking() {
    if (typeof window.speechSynthesis !== "undefined") window.speechSynthesis.cancel();
    if (activeSpeakBtn) {
      activeSpeakBtn.classList.remove("is-speaking");
      activeSpeakBtn.setAttribute("aria-label", "Speak message");
      activeSpeakBtn.title = "Speak message";
      const lbl = activeSpeakBtn.querySelector("span");
      if (lbl) lbl.textContent = "Speak";
      activeSpeakBtn = null;
    }
  }

  function toggleSpeak(rawText, btn) {
    const wasSame = activeSpeakBtn === btn;
    stopSpeaking();
    if (wasSame) return;
    if (typeof window.speechSynthesis === "undefined" || typeof SpeechSynthesisUtterance === "undefined") {
      showToast("Speech playback is not supported in this browser.");
      return;
    }
    const clean = toSpeakableText(rawText);
    if (!clean) return;
    activeSpeakBtn = btn;
    btn.classList.add("is-speaking");
    btn.setAttribute("aria-label", "Stop speaking");
    btn.title = "Stop speaking";
    const lbl = btn.querySelector("span");
    if (lbl) lbl.textContent = "Stop";
    const utter = new SpeechSynthesisUtterance(clean);
    utter.lang = "en-US";
    utter.onend = () => { if (activeSpeakBtn === btn) stopSpeaking(); };
    utter.onerror = () => { if (activeSpeakBtn === btn) stopSpeaking(); };
    window.speechSynthesis.speak(utter);
  }

  function renderAllMessages() {
    const box = $("#messages");
    box.replaceChildren();
    state.history.forEach((m, idx) => {
      const { row } = createMessageRow(m.role, m.content, {
        index: idx,
        canRegenerate: m.role === "assistant" && idx === state.history.length - 1,
        activities: m.activities,
      });
      box.appendChild(row);
    });
    const assistants = $$("#messages .message-row.assistant");
    if (assistants.length) assistants[assistants.length - 1].classList.add("is-latest");
    syncWelcome();
    scrollToBottom(true);
  }

  function openConversation(id) {
    closeMobileSidebar();
    const chat = state.conversations.find((c) => c.id === id);
    if (!chat) return;
    state.activeChatId = id;
    state.history = chat.messages.slice();
    renderAllMessages();
    renderChatList();
    updateHeaderTitle();
  }

  function startNewChat() {
    closeMobileSidebar();
    if (state.isGenerating && state.abortController) state.abortController.abort();
    if (state.history.length) saveActiveConversation();
    state.activeChatId = `chat-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    state.history = [];
    renderAllMessages();
    renderChatList();
    updateHeaderTitle();
    $("#message-input").focus();
  }

  function resizePrompt() {
    const input = $("#message-input");
    input.style.height = "auto";
    input.style.height = `${Math.min(input.scrollHeight, 200)}px`;
    input.style.overflowY = input.scrollHeight > 200 ? "auto" : "hidden";
    if (!state.isGenerating) $("#send-button").disabled = !input.value.trim();
    const counter = $("#char-count");
    counter.classList.toggle("hidden", input.value.length < 9000);
    counter.classList.toggle("near-limit", input.value.length >= 11200);
    counter.textContent = `${input.value.length.toLocaleString()} / ${MAX_PROMPT_LENGTH.toLocaleString()}`;
  }
  window.addEventListener("resize", resizePrompt);

  function setGenerating(active) {
    state.isGenerating = active;
    if (attachFilesButton) attachFilesButton.disabled = active;
    $("#send-button").classList.toggle("hidden", active);
    $("#stop-button").classList.toggle("hidden", !active);
    if (!active) {
      if (state.timerId) { window.clearInterval(state.timerId); state.timerId = null; }
      state.abortController = null;
      resizePrompt();
    }
  }

  const attachmentInput = $("#attachment-input");
  const attachmentList = $("#attachment-list");
  const attachFilesButton = $("#attach-files-button");
  const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024;
  const MAX_ATTACHMENT_COUNT = 5;
  const MAX_ATTACHMENT_TEXT = 16000;
  let selectedAttachments = [];

  function formatAttachmentSize(bytes) {
    return bytes < 1024 * 1024 ? Math.max(1, Math.round(bytes / 1024)) + " KB" : (bytes / (1024 * 1024)).toFixed(1) + " MB";
  }

  function renderAttachments() {
    if (!attachmentList) return;
    attachmentList.replaceChildren();
    attachmentList.classList.toggle("hidden", selectedAttachments.length === 0);
    selectedAttachments.forEach((file, index) => {
      const chip = document.createElement("span");
      chip.className = "attachment-chip";
      const name = document.createElement("span");
      name.className = "attachment-chip-name";
      name.textContent = file.name;
      name.title = file.name;
      const size = document.createElement("span");
      size.className = "attachment-chip-size";
      size.textContent = formatAttachmentSize(file.size);
      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "attachment-remove";
      remove.setAttribute("aria-label", "Remove " + file.name);
      remove.title = "Remove file";
      remove.textContent = "×";
      remove.addEventListener("click", () => { selectedAttachments.splice(index, 1); renderAttachments(); });
      chip.append(name, size, remove);
      attachmentList.appendChild(chip);
    });
    if (attachFilesButton) attachFilesButton.disabled = state.isGenerating;
  }

  const supportedTextExtensions = new Set(["txt","md","csv","json","xml","yaml","yml","log","py","js","ts","tsx","jsx","html","css","java","kt","c","cpp","h","cs","go","rs","sh","sql","toml","ini"]);
  async function readAttachment(file) {
    if (file.size > MAX_ATTACHMENT_BYTES) throw new Error(file.name + " is larger than 5 MB.");
    const ext = file.name.toLowerCase().split(".").pop();
    if (supportedTextExtensions.has(ext)) return await file.text();
    if (ext === "docx") {
      if (!window.mammoth) throw new Error("The DOCX reader did not load. Check your connection and try again.");
      const result = await window.mammoth.extractRawText({ arrayBuffer: await file.arrayBuffer() });
      return result.value || "";
    }
    throw new Error("Unsupported file type: " + file.name);
  }

  if (attachFilesButton && attachmentInput) {
    attachFilesButton.addEventListener("click", () => { if (!state.isGenerating) attachmentInput.click(); });
    attachmentInput.addEventListener("change", () => {
      const incoming = Array.from(attachmentInput.files || []);
      const existing = new Set(selectedAttachments.map(file => file.name + ":" + file.size));
      for (const file of incoming) {
        if (selectedAttachments.length >= MAX_ATTACHMENT_COUNT) { showToast("You can attach up to 5 files."); break; }
        const key = file.name + ":" + file.size;
        if (!existing.has(key)) { selectedAttachments.push(file); existing.add(key); }
      }
      attachmentInput.value = "";
      renderAttachments();
    });
  }

  async function sendMessage(text, options = {}) {
    if (state.isGenerating) return;
    const trimmed = String(text || "").replace(/[\u200B-\u200D\u2060\uFEFF]/g, "").trim();
    if (!trimmed && !selectedAttachments.length) return;
    const input = $("#message-input");
    let messageContent = trimmed;
    if (selectedAttachments.length) {
      try {
        const extracted = [];
        let total = 0;
        for (const file of selectedAttachments) {
          const content = await readAttachment(file);
          if (!content.trim()) throw new Error(file.name + " contains no readable text.");
          total += content.length;
          if (total > MAX_ATTACHMENT_TEXT) throw new Error("Combined extracted file text exceeds 24,000 characters.");
          extracted.push("[Attached file: " + file.name + "]\n" + content);
        }
        messageContent = (trimmed || "Please read and help me with the attached file(s).") + "\n\n--- Attached file contents ---\n" + extracted.join("\n\n");
      } catch (error) { showToast(error.message || "Could not read the selected files."); return; }
    }
    if (!options.keepPrompt) { input.value = ""; resizePrompt(); }
    if (!options.skipUserPush) {
      state.history.push({ role: "user", content: messageContent });
      saveActiveConversation();
      const visibleText = trimmed + (messageContent !== trimmed ? (trimmed ? "\n" : "") + "📎 File contents attached" : "");
      $("#messages").appendChild(createMessageRow("user", visibleText, { index: state.history.length - 1 }).row);
      syncWelcome();
      scrollToBottom(true);
    }

    setGenerating(true);
    const controller = new AbortController();
    state.abortController = controller;
    const startMs = Date.now();
    $("#status").textContent = "FroggyAI is thinking…";
    const pending = createMessageRow("assistant", "Thinking…", { pending: true });
    $("#messages").appendChild(pending.row);
    scrollToBottom(true);

    const lblEl = pending.content.querySelector(".thinking-label");
    state.timerId = window.setInterval(() => {
      const secs = Math.floor((Date.now() - startMs) / 1000);
      if (lblEl && secs >= 2) lblEl.textContent = `Thinking… (${secs}s)`;
    }, 1000);

    try {
      const response = await fetch("/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Accept": "text/event-stream" },
        signal: controller.signal,
        body: JSON.stringify({ messages: state.history, thinkingMode: Boolean($("#thinking-mode-toggle")?.checked), stream: true }),
      });
      if (!response.ok) {
        const failure = await response.json().catch(() => ({ error: "Unexpected response." }));
        throw new Error(failure.error || "Something went wrong.");
      }
      let data = null;
      if ((response.headers.get("content-type") || "").includes("application/json")) {
        data = await response.json();
      } else {
        if (!response.body) throw new Error("Live activity stream is unavailable. Please try again.");
        const activityItems = [];
        let buffer = "";
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        const processEvent = (raw) => {
          if (!raw.trim()) return;
          let eventName = "message";
          const dataLines = [];
          raw.split(/\r?\n/).forEach((line) => {
            if (line.startsWith("event:")) eventName = line.slice(6).trim();
            else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
          });
          if (!dataLines.length) return;
          let payload;
          try { payload = JSON.parse(dataLines.join("\n")); } catch (_error) { return; }
          if (eventName === "status") {
            const statusText = String(payload.text || "Working…");
            if (lblEl) lblEl.textContent = statusText;
            $("#status").textContent = statusText;
          } else if (eventName === "activity") {
            const index = activityItems.findIndex((item) => item.id && item.id === payload.id);
            if (index >= 0) activityItems[index] = payload;
            else activityItems.push(payload);
            const oldPanel = pending.content.querySelector(".command-activity");
            if (oldPanel) oldPanel.remove();
            renderCommandActivity(pending.content, activityItems);
          } else if (eventName === "final") {
            data = payload;
          } else if (eventName === "error") {
            const error = new Error(payload.error || "Something went wrong.");
            error.githubActivities = payload.githubActivities || [];
            throw error;
          }
        };
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const chunks = buffer.split(/\r?\n\r?\n/);
          buffer = chunks.pop() || "";
          chunks.forEach(processEvent);
        }
        buffer += decoder.decode();
        if (buffer.trim()) processEvent(buffer);
      }
      if (!data || typeof data.reply !== "string") throw new Error("The response ended before FroggyAI returned an answer.");
      const entry = { role: "assistant", content: data.reply };
      if (typeof data.title === "string") applyGeneratedChatTitle(data.title);
      if (Array.isArray(data.sources) && data.sources.length) entry.sources = data.sources;
      if (Array.isArray(data.githubActivities) && data.githubActivities.length) entry.activities = data.githubActivities;
      state.history.push(entry);
      saveActiveConversation();
      if (selectedAttachments.length) { selectedAttachments = []; renderAttachments(); }
      renderAllMessages();
      $("#status").textContent = "FroggyAI can make mistakes. Check important information.";
    } catch (error) {
      pending.content.replaceChildren();
      if (error && error.name === "AbortError") {
        pending.content.classList.add("stopped");
        pending.content.textContent = "Generation stopped.";
        appendActions(pending.row, "", true);
      } else {
        pending.content.classList.add("error");
        pending.content.textContent = error.message || "Could not complete request.";
        if (!options.skipUserPush) {
          state.history.pop();
          saveActiveConversation();
          renderAllMessages();
          $("#messages").appendChild(pending.row);
          syncWelcome();
          input.value = trimmed;
          resizePrompt();
        }
        $("#status").textContent = "Message not sent. Check your setup and try again.";
      }
      scrollToBottom(true);
    } finally {
      setGenerating(false);
      input.focus();
    }
  }

  function regenerateLast() {
    if (state.isGenerating || !state.history.length) return;
    if (state.history[state.history.length - 1].role === "assistant") state.history.pop();
    const lastUser = state.history[state.history.length - 1];
    if (!lastUser || lastUser.role !== "user") return;
    renderAllMessages();
    sendMessage(lastUser.content, { skipUserPush: true, keepPrompt: true });
  }

  function editAndResend(index) {
    if (state.isGenerating) return;
    const msg = state.history[index];
    if (!msg || msg.role !== "user") return;
    state.history = state.history.slice(0, index);
    saveActiveConversation();
    renderAllMessages();
    $("#message-input").value = msg.content;
    resizePrompt();
    $("#message-input").focus();
  }

  /* Memories */
  async function loadMemories() {
    try {
      const response = await fetch("/api/memories");
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "Could not load memories.");
      const list = $("#memory-list");
      list.replaceChildren();
      $("#memory-count").textContent = `${data.memories.length} saved`;
      $("#sidebar-memory-count").textContent = String(data.memories.length);
      if (!data.memories.length) {
        const empty = document.createElement("li");
        empty.className = "memory-empty";
        empty.textContent = "No memories saved yet.";
        list.appendChild(empty);
        return;
      }
      data.memories.forEach((memory) => {
        const item = document.createElement("li");
        item.className = "memory-item";
        const content = document.createElement("span");
        content.textContent = memory.content;
        const remove = document.createElement("button");
        remove.type = "button";
        remove.className = "btn btn-danger-outline btn-sm";
        remove.textContent = "Delete";
        remove.setAttribute("aria-label", "Delete saved memory");
        remove.addEventListener("click", async () => {
          remove.disabled = true;
          try {
            const res = await fetch(`/api/memories/${memory.id}`, { method: "DELETE" });
            const out = await res.json();
            if (!res.ok) throw new Error(out.error || "Could not delete memory.");
            $("#memory-status").textContent = "Memory deleted.";
            await loadMemories();
            showToast("Memory deleted");
          } catch (err) {
            remove.disabled = false;
            $("#memory-status").textContent = err.message;
          }
        });
        item.append(content, remove);
        list.appendChild(item);
      });
    } catch (err) {
      $("#memory-status").textContent = err.message;
    }
  }

  /* Sidebar & Modal helpers */
  function closeMobileSidebar() {
    document.body.classList.remove("sidebar-open");
    $("#mobile-menu").setAttribute("aria-expanded", "false");
  }
  function setSidebarCollapsed(collapsed) {
    document.body.classList.toggle("sidebar-collapsed", collapsed);
    writeStorage(SIDEBAR_COLLAPSED_KEY, collapsed ? "1" : "0");
  }
  function openSettings(tab = "memories") {
    closeMobileSidebar();
    $$(".modal-tab").forEach((t) => {
      const active = t.dataset.tab === tab;
      t.classList.toggle("active", active);
      t.setAttribute("aria-selected", String(active));
    });
    $$(".modal-panel").forEach((p) => p.classList.toggle("hidden", p.id !== `panel-${tab}`));
    const dialog = $("#settings-dialog");
    if (typeof dialog.showModal === "function" && !dialog.open) dialog.showModal();
    if (tab === "memories") loadMemories();
  }

  /* Check for a newly deployed frontend and refresh only when it is safe. */
  const PAGE_REFRESH_CHECK_MS = 60 * 1000;
  let initialPageMarkup = null;
  let refreshWhenSafe = false;

  async function checkForFrontendUpdate() {
    if (document.visibilityState !== "visible") return;
    try {
      const response = await fetch("/", {
        method: "GET",
        cache: "no-store",
        headers: { "X-Froggy-Update-Check": "1" },
      });
      if (!response.ok) return;
      const latestMarkup = await response.text();
      if (initialPageMarkup === null) {
        initialPageMarkup = latestMarkup;
        return;
      }
      if (latestMarkup !== initialPageMarkup) refreshWhenSafe = true;
      if (!refreshWhenSafe) return;

      const composer = $("#message-input");
      const hasUnsentText = Boolean(composer && composer.value.trim());
      const settingsOpen = Boolean($("#settings-dialog")?.open);
      if (!state.isGenerating && !hasUnsentText && !settingsOpen) {
        window.location.reload();
      }
    } catch (_error) {
      // A temporary network failure should never interrupt the current chat.
    }
  }

  window.setInterval(checkForFrontendUpdate, PAGE_REFRESH_CHECK_MS);
  checkForFrontendUpdate();

  /* Wire events */
  applyTheme(readStorage(THEME_STORAGE_KEY, "dark"));
  applyFontSize(readStorage(FONT_SIZE_KEY, "default"));
  applySendMode(readStorage(SEND_MODE_KEY, "enter"));
  if (readStorage(SIDEBAR_COLLAPSED_KEY, "0") === "1") document.body.classList.add("sidebar-collapsed");
  if (prefersLightQuery && prefersLightQuery.addEventListener) {
    prefersLightQuery.addEventListener("change", () => { if (state.themeChoice === "system") applyTheme("system"); });
  }

  state.conversations = loadConversations();
  backfillConversationTitles();
  if (state.conversations.length) {
    const latest = state.conversations.slice().sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))[0];
    state.activeChatId = latest.id;
    state.history = latest.messages.slice();
  } else {
    state.activeChatId = `chat-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  }
  renderAllMessages();
  renderChatList();
  updateHeaderTitle();

  ["#theme-toggle"].forEach((s) => {
    const el = $(s);
    if (el) el.addEventListener("click", () => applyTheme(document.body.classList.contains("light-mode") ? "dark" : "light"));
  });
  $$("[data-theme-choice]").forEach((b) => b.addEventListener("click", () => applyTheme(b.dataset.themeChoice)));
  $$("[data-font-size]").forEach((b) => b.addEventListener("click", () => applyFontSize(b.dataset.fontSize)));
  $("#send-mode").addEventListener("change", (e) => applySendMode(e.target.value));
  $("#new-chat").addEventListener("click", startNewChat);
  $("#mobile-menu").addEventListener("click", () => {
    const open = !document.body.classList.contains("sidebar-open");
    document.body.classList.toggle("sidebar-open", open);
    $("#mobile-menu").setAttribute("aria-expanded", String(open));
  });
  $("#sidebar-backdrop").addEventListener("click", closeMobileSidebar);
  $("#sidebar-collapse").addEventListener("click", () => setSidebarCollapsed(true));
  $("#sidebar-expand").addEventListener("click", () => setSidebarCollapsed(false));
  $("#chat-search").addEventListener("input", (e) => { state.searchQuery = e.target.value; renderChatList(); });
  $("#open-memories").addEventListener("click", () => openSettings("memories"));
  $("#open-settings").addEventListener("click", () => openSettings("preferences"));
  $("#close-settings").addEventListener("click", () => $("#settings-dialog").close());
  $("#settings-dialog").addEventListener("click", (e) => { if (e.target === $("#settings-dialog")) $("#settings-dialog").close(); });
  $$(".modal-tab").forEach((t) => t.addEventListener("click", () => openSettings(t.dataset.tab)));
  $("#clear-all-chats").addEventListener("click", () => {
    if (!window.confirm("Clear all locally saved conversations? Saved memories will not be deleted.")) return;
    state.conversations = [];
    state.history = [];
    persistConversations();
    startNewChat();
    $("#settings-dialog").close();
    showToast("All local chats cleared");
  });
  $("#export-chat").addEventListener("click", () => {
    if (!state.history.length) return showToast("No messages to export yet");
    const lines = state.history.map((m) => `## ${m.role === "user" ? "You" : "FroggyAI"}\n\n${m.content}`).join("\n\n");
    const blob = new Blob([lines], { type: "text/markdown;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "froggyai-chat.md";
    a.click();
    URL.revokeObjectURL(url);
    showToast("Exported chat as Markdown");
  });
  $("#memory-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const content = $("#memory-input").value.trim();
    if (!content) return;
    const btn = $("#save-memory");
    btn.disabled = true;
    try {
      const res = await fetch("/api/memories", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ content }) });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Could not save memory.");
      $("#memory-input").value = "";
      $("#memory-status").textContent = "Memory saved. FroggyAI can use it in future chats.";
      await loadMemories();
      showToast("Memory saved");
    } catch (err) {
      $("#memory-status").textContent = err.message;
    } finally {
      btn.disabled = false;
    }
  });
  $("#chat-form").addEventListener("submit", (e) => { e.preventDefault(); sendMessage($("#message-input").value); });
  $("#stop-button").addEventListener("click", () => { if (state.abortController) state.abortController.abort(); });
  const messageInput = $("#message-input");
  const slashCommandMenu = $("#slash-command-menu");
  const githubCommandOption = $("#github-command-option");
  const searchCommandOption = $("#search-command-option");
  const activeToolRow = $("#active-tool-row");
  const activeSearchChip = $("#active-search-chip");
  const removeGithubTool = $("#remove-github-tool");
  const removeSearchTool = $("#remove-search-tool");
  function syncGithubMention() {
    const value = messageInput.value;
    const githubActive = /^\/github(?:\s|$)/i.test(value);
    const searchActive = /^\/search(?:\s|$)/i.test(value);
    const partial = /^\/(?:g(?:i(?:t(?:h(?:u(?:b)?)?)?)?)?|s(?:e(?:a(?:r(?:c(?:h)?)?)?)?)?)?$/i.test(value);
    activeToolRow.classList.toggle("hidden", !githubActive && !searchActive);
    activeSearchChip.classList.toggle("hidden", !searchActive);
    removeSearchTool.classList.toggle("hidden", !searchActive);
    slashCommandMenu.classList.toggle("hidden", !partial || githubActive || searchActive);
  }
  function selectComposerTool(tool) {
    const value = messageInput.value;
    const match = value.match(/^\/[^\s]*/);
    const prefix = tool === "search" ? "/search " : "/github ";
    messageInput.value = match ? prefix + value.slice(match[0].length).replace(/^\s*/, "") : prefix;
    if (!messageInput.value.endsWith(" ")) messageInput.value += " ";
    syncGithubMention();
    resizePrompt();
    messageInput.focus();
    messageInput.setSelectionRange(messageInput.value.length, messageInput.value.length);
  }
  [githubCommandOption, searchCommandOption].forEach((option) => option.addEventListener("mousedown", (event) => event.preventDefault()));
  githubCommandOption.addEventListener("click", () => selectComposerTool("github"));
  searchCommandOption.addEventListener("click", () => selectComposerTool("search"));
  removeGithubTool.addEventListener("click", () => {
    messageInput.value = messageInput.value.replace(/^\/github\s*/i, "");
    syncGithubMention();
    resizePrompt();
    messageInput.focus();
  });
  removeSearchTool.addEventListener("click", () => {
    messageInput.value = messageInput.value.replace(/^\/search\s*/i, "");
    syncGithubMention();
    resizePrompt();
    messageInput.focus();
  });
  messageInput.addEventListener("input", () => { syncGithubMention(); resizePrompt(); });
  $("#message-input").addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !slashCommandMenu.classList.contains("hidden")) {
      e.preventDefault();
      slashCommandMenu.classList.add("hidden");
      return;
    }
    if (e.key === "Enter" && !slashCommandMenu.classList.contains("hidden")) {
      e.preventDefault();
      const value = messageInput.value.toLowerCase();
      (value.startsWith('/s') ? searchCommandOption : githubCommandOption).click();
      return;
    }
    if (e.key !== "Enter") return;
    if (state.sendMode === "mod-enter") {
      if (e.ctrlKey || e.metaKey) { e.preventDefault(); $("#chat-form").requestSubmit(); }
    } else if (!e.shiftKey) {
      e.preventDefault();
      $("#chat-form").requestSubmit();
    }
  });
  $$(".suggestion-card").forEach((b) => b.addEventListener("click", () => sendMessage(b.dataset.prompt || "")));
  $("#chat-scroll").addEventListener("scroll", updateScrollBtn, { passive: true });
  $("#scroll-bottom").addEventListener("click", () => scrollToBottom(true));
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") closeMobileSidebar();
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "b" && !["INPUT", "TEXTAREA"].includes(document.activeElement?.tagName)) {
      e.preventDefault();
      setSidebarCollapsed(!document.body.classList.contains("sidebar-collapsed"));
    }
  });

  fetch("/api/status")
    .then((r) => r.json())
    .then((d) => {
      const ok = Boolean(d.configured);
      const thinkingControl = $("#thinking-mode-control");
      const thinkingToggle = $("#thinking-mode-toggle");
      if (thinkingControl && thinkingToggle) {
        thinkingControl.classList.toggle("hidden", !d.thinkingSupported);
        thinkingToggle.checked = Boolean(d.thinkingSupported) && localStorage.getItem("froggy_gemma_thinking") === "true";
        thinkingToggle.addEventListener("change", () => {
          localStorage.setItem("froggy_gemma_thinking", thinkingToggle.checked ? "true" : "false");
        });
      }
      $("#status-configured").textContent = ok ? "Configured" : "Setup needed (.env)";
      $("#backend-status-dot").className = "status-dot " + (ok ? "online" : "warning");
      if (!ok) $("#status").textContent = "Setup needed: add your AI API key and model to .env to start chatting.";
    })
    .catch(() => {
      $("#status-configured").textContent = "Unavailable";
      $("#backend-status-dot").className = "status-dot warning";
      $("#status").textContent = "Could not check AI configuration.";
    });

  resizePrompt();
  loadMemories();
})();
