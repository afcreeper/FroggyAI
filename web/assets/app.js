(() => {
  "use strict";

  const API_BASE = "";
  const CHAT_STORAGE_KEY = "froggy_chats_v1";
  const THEME_STORAGE_KEY = "froggy_theme";
  const FONT_SIZE_KEY = "froggy_font_size";
  const SEND_MODE_KEY = "froggy_send_mode";
  const AUTO_MEMORY_KEY = "froggy_auto_memory";
  const SIDEBAR_COLLAPSED_KEY = "froggy_sidebar_collapsed";
  const MAX_PROMPT_LENGTH = 8000;
  const MAX_CHATS = 60;

  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));

  const state = {
    key: "",
    history: [],
    conversations: [],
    activeChatId: null,
    searchQuery: "",
    attachedFile: null,
    isGenerating: false,
    abortController: null,
    themeChoice: "dark",
    fontSize: "default",
    sendMode: "enter",
    backendStatus: null,
    selectedModel: "",
    memories: [],
    timerId: null,
  };

  try {
    state.key = sessionStorage.getItem("froggy_access") || "";
  } catch (_e) {
    state.key = "";
  }

  /* ---------- Utilities ---------- */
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

  state.selectedModel = readStorage("froggy_model_choice_v1", "");

  const GEMMA_NEURON_DAILY_ALLOWANCE = 10000;
  const GEMMA_NEURON_STORAGE_KEY = "froggy_gemma_neurons_v1";

  function getUtcDayKey() {
    return new Date().toISOString().slice(0, 10);
  }

  function renderGemmaUsage() {
    const valueEl = $("#gemma-usage-value");
    const fillEl = $("#gemma-usage-fill");
    const trackEl = $("#gemma-usage-track");
    const footEl = $("#gemma-usage-foot");
    if (!valueEl || !fillEl || !trackEl || !footEl) return;
    let record = null;
    try { record = JSON.parse(readStorage(GEMMA_NEURON_STORAGE_KEY, "null")); } catch (_e) {}
    if (!record || record.day !== getUtcDayKey() || !Number.isFinite(record.used)) {
      valueEl.textContent = "Waiting for usage data";
      fillEl.style.width = "0%";
      trackEl.setAttribute("aria-valuenow", "0");
      footEl.textContent = "Cloudflare has not reported neuron counts to FroggyAI yet. The bar updates only when a response includes neuron metadata.";
      return;
    }
    const used = Math.max(0, record.used);
    const remaining = Math.max(0, GEMMA_NEURON_DAILY_ALLOWANCE - used);
    const percent = Math.min(100, used / GEMMA_NEURON_DAILY_ALLOWANCE * 100);
    valueEl.textContent = Math.round(used).toLocaleString() + " used · " + Math.round(remaining).toLocaleString() + " left";
    fillEl.style.width = percent + "%";
    trackEl.setAttribute("aria-valuenow", String(Math.round(percent)));
    footEl.textContent = "10,000-neuron daily free allowance reference. This browser tracks only reported FroggyAI Gemma usage; other Cloudflare Workers AI apps may also consume the account allowance.";
  }

  function recordGemmaUsage(neurons) {
    const amount = Number(neurons);
    if (!Number.isFinite(amount) || amount < 0) return;
    let record = null;
    try { record = JSON.parse(readStorage(GEMMA_NEURON_STORAGE_KEY, "null")); } catch (_e) {}
    if (!record || record.day !== getUtcDayKey() || !Number.isFinite(record.used)) record = { day: getUtcDayKey(), used: 0 };
    record.used += amount;
    writeStorage(GEMMA_NEURON_STORAGE_KEY, JSON.stringify(record));
    renderGemmaUsage();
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

  function authHeaders() {
    const h = { "Content-Type": "application/json" };
    if (state.key) h["X-App-Password"] = state.key;
    return h;
  }

  async function api(path, options = {}) {
    const target = path.startsWith("/api/") ? API_BASE + path : path;
    const response = await fetch(target, {
      credentials: "include",
      ...options,
      headers: { ...authHeaders(), ...(options.headers || {}) },
    });
    const data = await response.json().catch(() => null);
    if (!response.ok) {
      const message = (data && data.error) || `Request failed (${response.status})`;
      const err = new Error(message);
      err.status = response.status;
      throw err;
    }
    if (data === null) {
      throw new Error("Unexpected response from server.");
    }
    return data;
  }

  renderGemmaUsage();

  /* ---------- Preferences & Theme ---------- */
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
    ["#theme-toggle", "#login-theme-toggle"].forEach((sel) => {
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

  function toggleTheme() {
    applyTheme(document.body.classList.contains("light-mode") ? "dark" : "light");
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

  /* ---------- Safe Syntax Highlighter ---------- */
  const KEYWORDS = new Set([
    "const", "let", "var", "function", "return", "if", "else", "for", "while", "do",
    "switch", "case", "break", "continue", "default", "try", "catch", "finally",
    "throw", "new", "class", "extends", "import", "export", "from", "as", "async",
    "await", "typeof", "instanceof", "in", "of", "true", "false", "null", "undefined",
    "def", "elif", "pass", "lambda", "with", "yield", "raise", "except", "None",
    "True", "False", "and", "or", "not", "is", "global", "nonlocal", "self", "cls",
    "fn", "pub", "struct", "enum", "impl", "match", "mut", "use", "mod", "crate",
    "func", "package", "interface", "type", "defer", "go", "chan", "select", "range",
    "SELECT", "FROM", "WHERE", "INSERT", "INTO", "VALUES", "UPDATE", "SET", "DELETE",
    "CREATE", "TABLE", "ORDER", "BY", "LIMIT", "JOIN", "ON", "AND", "OR", "NOT", "AS",
  ]);
  const TYPES = new Set([
    "str", "int", "float", "bool", "list", "dict", "set", "tuple", "bytes",
    "string", "number", "boolean", "void", "any", "Promise", "Array", "Object",
    "Map", "Set", "Error", "Path", "Tensor", "nn", "torch",
  ]);

  function appendHighlightedCode(container, code, lang) {
    const cleanLang = String(lang || "").toLowerCase();
    const hashComments = ["py", "python", "sh", "bash", "zsh", "yaml", "yml", "rb", "ruby"].includes(cleanLang);
    const sqlComments = cleanLang === "sql";

    const pattern = new RegExp(
      [
        "(\/\/[^\\n]*)",
        hashComments ? "(#[^\\n]*)" : "",
        sqlComments ? "(--[^\\n]*)" : "",
        "(\/\\*[\s\\S]*?\\*\/)",
        '("(?:\\\\.|[^"\\\\\\n])*"|\'(?:\\\\.|[^\'\\\\\\n])*\'|`(?:\\\\.|[^`\\\\])*`)',
        "(\b\\d+(?:\\.\\d+)?\b)",
        "(\b[A-Za-z_][A-Za-z0-9_]*\b)",
      ].filter(Boolean).join("|"),
      "g"
    );

    let lastIndex = 0;
    let match;
    while ((match = pattern.exec(code)) !== null) {
      if (match.index > lastIndex) {
        container.appendChild(document.createTextNode(code.slice(lastIndex, match.index)));
      }
      const token = match[0];
      let cls = "";
      if (
        token.startsWith("//") ||
        token.startsWith("/*") ||
        (hashComments && token.startsWith("#")) ||
        (sqlComments && token.startsWith("--"))
      ) {
        cls = "tok-comment";
      } else if (/^["'`]/.test(token)) {
        cls = "tok-string";
      } else if (/^\d/.test(token)) {
        cls = "tok-number";
      } else if (KEYWORDS.has(token)) {
        cls = "tok-keyword";
      } else if (TYPES.has(token)) {
        cls = "tok-type";
      } else if (code[pattern.lastIndex] === "(") {
        cls = "tok-func";
      }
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
    if (lastIndex < code.length) {
      container.appendChild(document.createTextNode(code.slice(lastIndex)));
    }
  }

  /* ---------- Safe Markdown Renderer ---------- */
  function renderInline(parent, value) {
    const pattern = /(!?\[[^\]]*\]\([^)]+\)|\*\*[^*]+\*\*|__[^_]+__|~~[^~]+~~|\*[^*\n]+\*|_[^_\n]+_|`[^`]+`)/g;
    let last = 0;
    let match;
    while ((match = pattern.exec(value)) !== null) {
      if (match.index > last) {
        parent.appendChild(document.createTextNode(value.slice(last, match.index)));
      }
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
    if (last < value.length) {
      parent.appendChild(document.createTextNode(value.slice(last)));
    }
  }

  function parseTableRow(line) {
    return line.trim().replace(/^\||\|$/g, "").split("|").map((cell) => cell.trim());
  }

  function isTableSeparator(line) {
    return /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(line);
  }

  function renderMarkdown(target, source) {
    target.replaceChildren();
    const lines = String(source || "").replace(/\r\n?/g, "\n").split("\n");
    let i = 0;
    let paragraph = [];

    function flushParagraph() {
      if (!paragraph.length) return;
      const p = document.createElement("p");
      renderInline(p, paragraph.join(" "));
      target.appendChild(p);
      paragraph = [];
    }

    while (i < lines.length) {
      const line = lines[i];

      // Fenced code blocks
      const fence = line.match(/^\s*```([A-Za-z0-9_+-]*)/);
      if (fence) {
        flushParagraph();
        const lang = fence[1] || "text";
        const codeLines = [];
        i += 1;
        while (i < lines.length && !/^\s*```\s*$/.test(lines[i])) {
          codeLines.push(lines[i]);
          i += 1;
        }
        if (i < lines.length) i += 1;

        const codeText = codeLines.join("\n");
        const wrapper = document.createElement("div");
        wrapper.className = "code-block";

        const header = document.createElement("div");
        header.className = "code-header";
        const langLabel = document.createElement("span");
        langLabel.className = "code-lang";
        langLabel.textContent = lang;
        const headerActions = document.createElement("div");
        headerActions.className = "code-header-actions";

        const isSvgCode = lang.toLowerCase() === "svg" || /^\uFEFF?\s*(?:<\?xml[\s\S]*?\?>\s*)?<svg(?:\s|>)/i.test(codeText);
        if (isSvgCode) {
          wrapper.classList.add("svg-code-block");
          const tabs = document.createElement("div");
          tabs.className = "svg-code-tabs";
          const codeTab = document.createElement("button");
          codeTab.type = "button";
          codeTab.className = "svg-code-tab active";
          codeTab.textContent = "Code";
          const previewTab = document.createElement("button");
          previewTab.type = "button";
          previewTab.className = "svg-code-tab";
          previewTab.textContent = "Preview";
          tabs.append(codeTab, previewTab);

          const copyBtn = document.createElement("button");
          copyBtn.type = "button";
          copyBtn.className = "copy-code-btn";
          copyBtn.setAttribute("aria-label", "Copy SVG code");
          copyBtn.append(createIcon("icon-copy", "icon-xs"));
          const copyLabel = document.createElement("span");
          copyLabel.textContent = "Copy";
          copyBtn.appendChild(copyLabel);
          copyBtn.addEventListener("click", () => copyText(editor.value, copyBtn));
          headerActions.append(tabs, copyBtn);
          header.append(langLabel, headerActions);

          const editor = document.createElement("textarea");
          editor.className = "svg-code-editor";
          editor.setAttribute("aria-label", "Editable SVG source code");
          editor.setAttribute("spellcheck", "false");
          editor.value = codeText;

          const preview = document.createElement("div");
          preview.className = "svg-code-preview";
          preview.hidden = true;

          function renderSvgPreview() {
            const source = editor.value.trim();
            if (!source) {
              preview.replaceChildren();
              preview.dataset.error = "Enter a complete SVG document to see its preview.";
              return;
            }

            try {
              const parsed = new DOMParser().parseFromString(source, "image/svg+xml");
              const svg = parsed.documentElement;
              if (svg.localName !== "svg" || parsed.querySelector("parsererror")) {
                throw new Error("Invalid SVG");
              }

              // Preserve SVG graphics and SMIL animation while removing active
              // content and external resource loads from generated markup.
              svg.querySelectorAll("script, foreignObject, iframe, object, embed, audio, video").forEach((node) => node.remove());
              [svg, ...svg.querySelectorAll("*")].forEach((node) => {
                Array.from(node.attributes || []).forEach((attribute) => {
                  const name = attribute.name.toLowerCase();
                  const value = attribute.value.trim();
                  if (name.startsWith("on")) {
                    node.removeAttribute(attribute.name);
                  } else if ((name === "href" || name.endsWith(":href")) && value && !value.startsWith("#")) {
                    node.removeAttribute(attribute.name);
                  } else if ((name === "style" || name === "filter" || name === "fill" || name === "stroke" || name === "clip-path" || name === "mask") &&
                    /url\(\s*(['"]?)(?!#)[^)]/i.test(value)) {
                    node.removeAttribute(attribute.name);
                  }
                });
              });
              svg.querySelectorAll("style").forEach((styleNode) => {
                if (/@import|url\(\s*(['"]?)(?!#)/i.test(styleNode.textContent || "")) styleNode.remove();
              });

              const rendered = document.importNode(svg, true);
              rendered.style.maxWidth = "100%";
              rendered.style.maxHeight = "100%";
              rendered.style.width = "100%";
              rendered.style.height = "100%";
              preview.replaceChildren(rendered);
              delete preview.dataset.error;
            } catch (_error) {
              preview.replaceChildren();
              preview.dataset.error = "This SVG could not be parsed. Check the SVG markup and try again.";
            }
          }

          function setSvgTab(showPreview) {
            editor.hidden = showPreview;
            preview.hidden = !showPreview;
            codeTab.classList.toggle("active", !showPreview);
            previewTab.classList.toggle("active", showPreview);
            codeTab.setAttribute("aria-pressed", String(!showPreview));
            previewTab.setAttribute("aria-pressed", String(showPreview));
            if (showPreview) renderSvgPreview();
          }
          codeTab.setAttribute("aria-pressed", "true");
          previewTab.setAttribute("aria-pressed", "false");
          codeTab.addEventListener("click", () => setSvgTab(false));
          previewTab.addEventListener("click", () => setSvgTab(true));
          editor.addEventListener("input", renderSvgPreview);
          wrapper.append(header, editor, preview);
          target.appendChild(wrapper);
          continue;
        }

        const copyBtn = document.createElement("button");
        copyBtn.type = "button";
        copyBtn.className = "copy-code-btn";
        copyBtn.setAttribute("aria-label", "Copy code");
        copyBtn.append(createIcon("icon-copy", "icon-xs"));
        const copyLabel = document.createElement("span");
        copyLabel.textContent = "Copy";
        copyBtn.appendChild(copyLabel);
        copyBtn.addEventListener("click", () => copyText(codeText, copyBtn));
        headerActions.appendChild(copyBtn);
        header.append(langLabel, headerActions);

        const pre = document.createElement("pre");
        const codeEl = document.createElement("code");
        appendHighlightedCode(codeEl, codeText, lang);
        pre.appendChild(codeEl);
        wrapper.append(header, pre);
        target.appendChild(wrapper);
        continue;
      }

      // Headings h1..h6
      const heading = line.match(/^\s{0,3}(#{1,6})\s+(.+)$/);
      if (heading) {
        flushParagraph();
        const h = document.createElement(`h${heading[1].length}`);
        renderInline(h, heading[2]);
        target.appendChild(h);
        i += 1;
        continue;
      }

      // Horizontal rule
      if (/^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/.test(line)) {
        flushParagraph();
        target.appendChild(document.createElement("hr"));
        i += 1;
        continue;
      }

      // Tables
      if (line.includes("|") && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
        flushParagraph();
        const wrap = document.createElement("div");
        wrap.className = "table-wrap";
        const table = document.createElement("table");
        const thead = document.createElement("thead");
        const headRow = document.createElement("tr");
        parseTableRow(line).forEach((cell) => {
          const th = document.createElement("th");
          renderInline(th, cell);
          headRow.appendChild(th);
        });
        thead.appendChild(headRow);
        table.appendChild(thead);
        i += 2;
        const tbody = document.createElement("tbody");
        while (i < lines.length && lines[i].includes("|") && lines[i].trim()) {
          const tr = document.createElement("tr");
          parseTableRow(lines[i]).forEach((cell) => {
            const td = document.createElement("td");
            renderInline(td, cell);
            tr.appendChild(td);
          });
          tbody.appendChild(tr);
          i += 1;
        }
        table.appendChild(tbody);
        wrap.appendChild(table);
        target.appendChild(wrap);
        continue;
      }

      // Blockquote
      if (/^\s*>/.test(line)) {
        flushParagraph();
        const quote = [];
        while (i < lines.length && /^\s*>/.test(lines[i])) {
          quote.push(lines[i].replace(/^\s*>\s?/, ""));
          i += 1;
        }
        const bq = document.createElement("blockquote");
        renderInline(bq, quote.join(" "));
        target.appendChild(bq);
        continue;
      }

      // Ordered & unordered lists (including task items)
      if (/^\s*[-*+]\s+/.test(line) || /^\s*\d+[.)]\s+/.test(line)) {
        flushParagraph();
        const ordered = /^\s*\d+[.)]\s+/.test(line);
        const list = document.createElement(ordered ? "ol" : "ul");
        while (
          i < lines.length &&
          (/^\s*[-*+]\s+/.test(lines[i]) || /^\s*\d+[.)]\s+/.test(lines[i]))
        ) {
          const rawItem = lines[i].replace(/^\s*(?:[-*+]\s+|\d+[.)]\s+)/, "");
          const task = !ordered && rawItem.match(/^\[( |x|X)\]\s+(.*)$/);
          const li = document.createElement("li");
          if (task) {
            li.className = "task-item";
            const checkbox = document.createElement("input");
            checkbox.type = "checkbox";
            checkbox.checked = task[1].toLowerCase() === "x";
            checkbox.disabled = true;
            const span = document.createElement("span");
            renderInline(span, task[2]);
            li.append(checkbox, span);
          } else {
            renderInline(li, rawItem);
          }
          list.appendChild(li);
          i += 1;
        }
        target.appendChild(list);
        continue;
      }

      if (!line.trim()) {
        flushParagraph();
        i += 1;
        continue;
      }

      paragraph.push(line.trim());
      i += 1;
    }
    flushParagraph();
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

  /* ---------- Conversations ---------- */
  function loadConversations() {
    try {
      const parsed = JSON.parse(readStorage(CHAT_STORAGE_KEY, "[]"));
      if (!Array.isArray(parsed)) return [];
      return parsed.filter((c) => c && typeof c.id === "string" && Array.isArray(c.messages));
    } catch (_e) {
      return [];
    }
  }

  function persistConversations() {
    const ok = writeStorage(CHAT_STORAGE_KEY, JSON.stringify(state.conversations.slice(-MAX_CHATS)));
    if (!ok) showToast("Browser storage is full; older chats may not be saved.");
  }

  function groupLabel(timestamp) {
    if (!timestamp) return "Older";
    const now = new Date();
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    const dayMs = 86400000;
    if (timestamp >= today) return "Today";
    if (timestamp >= today - dayMs) return "Yesterday";
    if (timestamp >= today - 7 * dayMs) return "Previous 7 days";
    return "Older";
  }

  function updateHeaderTitle() {
    const titleEl = $("#active-chat-title");
    if (!titleEl) return;
    const active = state.conversations.find((c) => c.id === state.activeChatId);
    titleEl.textContent = active && active.title ? active.title : "New chat";
  }

  function renderChatList() {
    const list = $("#chat-list");
    if (!list) return;
    list.replaceChildren();

    const query = state.searchQuery.trim().toLowerCase();
    const ordered = state.conversations
      .slice()
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
      .filter((chat) => {
        if (!query) return true;
        const inTitle = (chat.title || "").toLowerCase().includes(query);
        const inMessages = chat.messages.some((m) => (m.content || "").toLowerCase().includes(query));
        return inTitle || inMessages;
      });

    if (!ordered.length) {
      const empty = document.createElement("div");
      empty.className = "chat-list-empty";
      empty.textContent = query
        ? "No matching conversations."
        : "Your conversations will appear here.";
      list.appendChild(empty);
      return;
    }

    const groups = new Map();
    for (const chat of ordered) {
      const label = groupLabel(chat.updatedAt);
      if (!groups.has(label)) groups.set(label, []);
      groups.get(label).push(chat);
    }

    for (const [label, items] of groups) {
      const heading = document.createElement("div");
      heading.className = "chat-group-label";
      heading.textContent = label;
      list.appendChild(heading);

      for (const chat of items) {
        const row = document.createElement("div");
        row.className = "chat-item" + (chat.id === state.activeChatId ? " active" : "");

        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "chat-item-btn";
        const span = document.createElement("span");
        span.className = "chat-item-title";
        span.textContent = chat.title || "New chat";
        btn.title = chat.title || "New chat";
        btn.appendChild(span);
        btn.addEventListener("click", () => openConversation(chat.id));

        const actions = document.createElement("div");
        actions.className = "chat-item-actions";

        const renameBtn = document.createElement("button");
        renameBtn.type = "button";
        renameBtn.className = "chat-item-action";
        renameBtn.setAttribute("aria-label", `Rename ${chat.title || "chat"}`);
        renameBtn.title = "Rename";
        renameBtn.appendChild(createIcon("icon-edit", "icon-xs"));
        renameBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          renameConversation(chat.id);
        });

        const deleteBtn = document.createElement("button");
        deleteBtn.type = "button";
        deleteBtn.className = "chat-item-action danger";
        deleteBtn.setAttribute("aria-label", `Delete ${chat.title || "chat"}`);
        deleteBtn.title = "Delete";
        deleteBtn.appendChild(createIcon("icon-trash", "icon-xs"));
        deleteBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          deleteConversation(chat.id);
        });

        actions.append(renameBtn, deleteBtn);
        row.append(btn, actions);
        list.appendChild(row);
      }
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
      const firstUser = state.history.find((m) => m.role === "user");
      if (firstUser) {
        const clean = firstUser.content.replace(/^📎\s*\S+\s*/, "").trim();
        chat.title = clean.slice(0, 48) + (clean.length > 48 ? "…" : "") || "New chat";
      }
    }
    chat.updatedAt = Date.now();
    persistConversations();
    renderChatList();
    updateHeaderTitle();
  }

  function renameConversation(id) {
    const chat = state.conversations.find((c) => c.id === id);
    if (!chat) return;
    const next = window.prompt("Rename conversation:", chat.title || "New chat");
    if (next === null) return;
    const trimmed = next.trim().slice(0, 80);
    if (!trimmed) return;
    chat.title = trimmed;
    chat.customTitle = true;
    chat.updatedAt = Date.now();
    persistConversations();
    renderChatList();
    updateHeaderTitle();
    showToast("Conversation renamed");
  }

  function deleteConversation(id) {
    const idx = state.conversations.findIndex((c) => c.id === id);
    if (idx === -1) return;
    state.conversations.splice(idx, 1);
    persistConversations();
    if (state.activeChatId === id) {
      state.history = [];
      state.activeChatId = null;
      startNewChat();
    } else {
      renderChatList();
    }
    showToast("Conversation deleted");
  }

  function syncWelcomeVisibility() {
    const welcome = $("#welcome");
    const messages = $("#messages");
    const hasMessages = state.history.length > 0 || (messages && messages.children.length > 0);
    if (welcome) welcome.classList.toggle("hidden", hasMessages);
  }

  function scrollToBottom(force = false) {
    const scroller = $("#chat-scroll");
    if (!scroller) return;
    const nearBottom = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 140;
    if (force || nearBottom) {
      // Use an instant scroll so Chrome cannot animate from a stale restored offset.
      scroller.scrollTo({ top: scroller.scrollHeight, behavior: "instant" });
    }
    updateScrollButton();
  }

  function scheduleChatScrollToBottom() {
    // Re-rendering can happen while the app is hidden, and Chrome may restore
    // the old nested scroll offset after the first layout. Re-apply after layout.
    const apply = () => scrollToBottom(true);
    requestAnimationFrame(() => {
      apply();
      requestAnimationFrame(apply);
    });
    window.setTimeout(apply, 120);
  }

  function updateScrollButton() {
    const scroller = $("#chat-scroll");
    const btn = $("#scroll-bottom");
    if (!scroller || !btn) return;
    const distance = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
    btn.classList.toggle("hidden", distance < 180 || !state.history.length);
  }

  function markLatestAssistant() {
    $$("#messages .message-row.is-latest").forEach((el) => el.classList.remove("is-latest"));
    const assistants = $$("#messages .message-row.assistant");
    if (assistants.length) assistants[assistants.length - 1].classList.add("is-latest");
  }

  function addReadMoreToggle(row, content, rawText, threshold) {
    if (String(rawText || "").length <= threshold) return;
    content.classList.add("message-content-collapsed");
    const toggle = document.createElement("button");
    toggle.type = "button";
    toggle.className = "message-read-toggle";
    toggle.textContent = "Read more";
    toggle.setAttribute("aria-expanded", "false");
    toggle.addEventListener("click", () => {
      const expanded = content.classList.toggle("message-content-expanded");
      content.classList.toggle("message-content-collapsed", !expanded);
      toggle.textContent = expanded ? "Read less" : "Read more";
      toggle.setAttribute("aria-expanded", String(expanded));
    });
    row.appendChild(toggle);
  }

  const VALID_ACTIVITY_STATUSES = new Set(["running", "done", "error", "waiting"]);

  function normalizeActivityList(raw) {
    if (!Array.isArray(raw)) return [];
    const out = [];
    raw.forEach((item, idx) => {
      if (!item || typeof item !== "object") return;
      const rawStatus = String(item.status || "done").toLowerCase();
      const status = VALID_ACTIVITY_STATUSES.has(rawStatus) ? rawStatus : "done";
      const entry = {
        id: String(item.id || `act_${idx + 1}`).slice(0, 80),
        action: String(item.action || "Tool activity").slice(0, 80),
        detail: String(item.detail || "").slice(0, 180),
        status,
      };
      if (item.tool) entry.tool = String(item.tool).slice(0, 80);
      if (item.startedAt) entry.startedAt = String(item.startedAt);
      if (item.completedAt) entry.completedAt = String(item.completedAt);
      if (Number.isFinite(item.durationMs) && item.durationMs >= 0) entry.durationMs = Math.round(item.durationMs);
      out.push(entry);
    });
    return out;
  }

  function formatActivityDuration(ms) {
    if (!Number.isFinite(ms) || ms < 0) return "";
    if (ms < 1000) return `${Math.round(ms)} ms`;
    return `${(ms / 1000).toFixed(1)}s`;
  }

  function formatThinkDuration(totalSeconds) {
    const seconds = Math.max(0, Math.floor(Number(totalSeconds) || 0));
    const hours = Math.floor(seconds / 3600);
    const minutes = Math.floor((seconds % 3600) / 60);
    const remainingSeconds = seconds % 60;
    const parts = [];
    if (hours) parts.push(`${hours} ${hours === 1 ? "hour" : "hours"}`);
    if (minutes) parts.push(`${minutes} ${minutes === 1 ? "minute" : "minutes"}`);
    if (remainingSeconds || !parts.length) parts.push(`${remainingSeconds} ${remainingSeconds === 1 ? "second" : "seconds"}`);
    return parts.join(" ");
  }

  function renderActionPanel(parent, activities) {
    if (!parent) return null;
    const existing = parent.querySelector(".github-activity");
    const items = normalizeActivityList(activities);
    if (!items.length) {
      if (existing) existing.remove();
      return null;
    }

    const wasCollapsed = existing ? existing.dataset.collapsed === "true" : false;
    const panel = existing || document.createElement("section");
    panel.className = "github-activity";
    panel.setAttribute("aria-label", "Task activity");
    panel.setAttribute("aria-live", "polite");
    panel.dataset.collapsed = String(wasCollapsed);
    panel.replaceChildren();

    const heading = document.createElement("div");
    heading.className = "github-activity-heading";
    const headingLabel = document.createElement("span");
    headingLabel.className = "github-activity-label";
    headingLabel.textContent = "Activity";
    const toggle = document.createElement("button");
    toggle.type = "button";
    toggle.className = "github-activity-collapse";
    toggle.textContent = wasCollapsed ? "▸" : "▾";
    toggle.setAttribute("aria-label", wasCollapsed ? "Expand activity details" : "Collapse activity details");
    toggle.setAttribute("aria-expanded", String(!wasCollapsed));
    toggle.addEventListener("click", () => {
      const collapsed = panel.dataset.collapsed !== "true";
      panel.dataset.collapsed = String(collapsed);
      list.hidden = collapsed;
      toggle.textContent = collapsed ? "▸" : "▾";
      toggle.setAttribute("aria-label", collapsed ? "Expand activity details" : "Collapse activity details");
      toggle.setAttribute("aria-expanded", String(!collapsed));
    });
    heading.append(headingLabel, toggle);
    const list = document.createElement("div");
    list.className = "github-activity-list";
    list.hidden = wasCollapsed;
    items.forEach((item) => {
      const actionText = item.action;
      const isGithub = /github|repository|commit|pull request|file/i.test(`${actionText} ${item.detail} ${item.tool || ""}`);
      const row = document.createElement("div");
      row.className = `github-activity-item ${item.status}`;
      row.dataset.activityId = item.id;

      const mark = document.createElement("span");
      mark.className = "github-activity-mark";
      mark.setAttribute("aria-hidden", "true");
      if (isGithub && item.status !== "error" && item.status !== "running") {
        const icon = document.createElementNS("http://www.w3.org/2000/svg", "svg");
        icon.setAttribute("class", "github-activity-github-icon");
        icon.setAttribute("viewBox", "0 0 24 24");
        icon.setAttribute("aria-hidden", "true");
        const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
        use.setAttribute("href", "#icon-github");
        icon.appendChild(use);
        mark.appendChild(icon);
      } else {
        mark.textContent = item.status === "error" ? "!" : item.status === "running" ? "◌" : item.status === "waiting" ? "…" : "✓";
      }

      const copy = document.createElement("span");
      copy.className = "github-activity-copy";
      const titleLine = document.createElement("span");
      titleLine.className = "github-activity-title-line";
      const action = document.createElement("strong");
      action.textContent = actionText;
      titleLine.appendChild(action);
      const durationText = formatActivityDuration(item.durationMs);
      if (durationText) {
        const duration = document.createElement("span");
        duration.className = "github-activity-duration";
        duration.textContent = durationText;
        titleLine.appendChild(duration);
      }
      copy.appendChild(titleLine);
      if (item.detail) {
        const detail = document.createElement("small");
        detail.textContent = item.detail;
        copy.appendChild(detail);
      }

      row.append(mark, copy);
      list.appendChild(row);
    });

    panel.append(heading, list);
    if (!existing) parent.appendChild(panel);
    return panel;
  }

  function createMessageRow(role, text, options = {}) {
    const row = document.createElement("article");
    row.className = `message-row ${role}`;
    if (typeof options.index === "number") row.dataset.index = String(options.index);

    if (role === "user") {
      const bubble = document.createElement("div");
      bubble.className = "user-bubble";
      const mentionPattern = /@(GitHub|Search)\b/gi;
      let lastIndex = 0;
      for (const match of text.matchAll(mentionPattern)) {
        bubble.append(document.createTextNode(text.slice(lastIndex, match.index)));
        const token = document.createElement("span");
        token.className = "mention-token";
        token.textContent = `@${match[1][0].toUpperCase()}${match[1].slice(1).toLowerCase()}`;
        bubble.appendChild(token);
        lastIndex = match.index + match[0].length;
      }
      bubble.append(document.createTextNode(text.slice(lastIndex)));
      row.appendChild(bubble);
      addReadMoreToggle(row, bubble, text, 420);

      const actions = document.createElement("div");
      actions.className = "message-actions";
      const copyBtn = document.createElement("button");
      copyBtn.type = "button";
      copyBtn.className = "msg-action-btn";
      copyBtn.append(createIcon("icon-copy", "icon-xs"));
      const copyLbl = document.createElement("span");
      copyLbl.textContent = "Copy";
      copyBtn.appendChild(copyLbl);
      copyBtn.addEventListener("click", () => copyText(text, copyBtn));
      actions.appendChild(copyBtn);

      if (typeof options.index === "number") {
        const editBtn = document.createElement("button");
        editBtn.type = "button";
        editBtn.className = "msg-action-btn";
        editBtn.append(createIcon("icon-edit", "icon-xs"));
        const editLbl = document.createElement("span");
        editLbl.textContent = "Edit & resend";
        editBtn.appendChild(editLbl);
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
      const visual = document.createElement("span");
      visual.className = "thinking-visual";
      visual.setAttribute("aria-hidden", "true");
      const orbit = document.createElement("span");
      orbit.className = "thinking-orbit";
      const core = document.createElement("span");
      core.className = "thinking-core";
      const dots = document.createElement("span");
      dots.className = "thinking-dots";
      dots.append(document.createElement("span"), document.createElement("span"), document.createElement("span"));
      visual.append(orbit, core, dots);
      const details = document.createElement("span");
      details.className = "thinking-details";
      const lbl = document.createElement("span");
      lbl.className = "thinking-label";
      lbl.textContent = text;
      const shimmer = document.createElement("span");
      shimmer.className = "thinking-shimmer";
      shimmer.setAttribute("aria-hidden", "true");
      details.append(lbl, shimmer);
      wrap.append(visual, details);
      content.appendChild(wrap);
    } else if (options.error) {
      content.classList.add("error");
      content.textContent = text;
      if (options.githubActivities) renderActionPanel(content, options.githubActivities);
    } else {
      renderMarkdown(content, text);
      if (options.githubActivities) renderActionPanel(content, options.githubActivities);
      if (options.sources) renderSources(content, options.sources);
    }
    layout.append(avatar, content);
    row.appendChild(layout);
    if (!options.pending && !options.error) {
      appendAssistantActions(row, text, options);
    }
    return { row, content };
  }

  function appendAssistantActions(row, rawText, options = {}) {
    const existing = row.querySelector(".message-actions");
    if (existing) existing.remove();
    const actions = document.createElement("div");
    actions.className = "message-actions";

    const copyBtn = document.createElement("button");
    copyBtn.type = "button";
    copyBtn.className = "msg-action-btn";
    copyBtn.append(createIcon("icon-copy", "icon-xs"));
    const copyLbl = document.createElement("span");
    copyLbl.textContent = "Copy";
    copyBtn.appendChild(copyLbl);
    copyBtn.addEventListener("click", () => copyText(rawText, copyBtn));
    actions.appendChild(copyBtn);

    const speakBtn = document.createElement("button");
    speakBtn.type = "button";
    speakBtn.className = "msg-action-btn";
    speakBtn.setAttribute("aria-label", "Speak message");
    speakBtn.title = "Speak message";
    speakBtn.append(createIcon("icon-volume", "icon-xs"));
    const speakLbl = document.createElement("span");
    speakLbl.textContent = "Speak";
    speakBtn.appendChild(speakLbl);
    speakBtn.addEventListener("click", () => toggleSpeakMessage(rawText, speakBtn));
    actions.appendChild(speakBtn);

    if (options.canRegenerate) {
      const regenBtn = document.createElement("button");
      regenBtn.type = "button";
      regenBtn.className = "msg-action-btn";
      regenBtn.append(createIcon("icon-refresh", "icon-xs"));
      const regenLbl = document.createElement("span");
      regenLbl.textContent = "Regenerate";
      regenBtn.appendChild(regenLbl);
      regenBtn.addEventListener("click", () => regenerateLastResponse());
      actions.appendChild(regenBtn);
    }

    if (options.model) {
      const tag = document.createElement("span");
      tag.className = "msg-model-tag";
      tag.textContent = options.model;
      actions.appendChild(tag);
    }

    row.appendChild(actions);
  }

  let activeAudio = null;
  let activeAudioUrl = null;
  let activeSpeakBtn = null;
  let activeSpeakAbort = null;

  function toSpeakableText(text) {
    return String(text || "")
      .replace(/```[\s\S]*?```/g, " Code block omitted. ")
      .replace(/`([^`]+)`/g, "$1")
      .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
      .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
      .replace(/[#*_~>]+/g, "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 2000);
  }

  function resetSpeakButton(btn) {
    if (!btn) return;
    btn.classList.remove("is-speaking");
    btn.setAttribute("aria-label", "Speak message");
    btn.title = "Speak message";
    const lbl = btn.querySelector("span");
    if (lbl) lbl.textContent = "Speak";
  }

  function stopSpeaking() {
    if (activeSpeakAbort) {
      activeSpeakAbort.abort();
      activeSpeakAbort = null;
    }
    if (activeAudio) {
      activeAudio.pause();
      activeAudio.currentTime = 0;
      activeAudio = null;
    }
    if (activeAudioUrl) {
      URL.revokeObjectURL(activeAudioUrl);
      activeAudioUrl = null;
    }
    if (typeof window.speechSynthesis !== "undefined") {
      window.speechSynthesis.cancel();
    }
    resetSpeakButton(activeSpeakBtn);
    activeSpeakBtn = null;
  }

  function speakWithBrowser(text, btn) {
    if (typeof window.speechSynthesis === "undefined" || typeof SpeechSynthesisUtterance === "undefined") {
      showToast("Speech playback is not supported in this browser.");
      resetSpeakButton(btn);
      activeSpeakBtn = null;
      return;
    }
    const utter = new SpeechSynthesisUtterance(text);
    utter.lang = "en-US";
    utter.onend = () => {
      if (activeSpeakBtn === btn) stopSpeaking();
    };
    utter.onerror = () => {
      if (activeSpeakBtn === btn) stopSpeaking();
    };
    const lbl = btn.querySelector("span");
    if (lbl) lbl.textContent = "Stop";
    btn.setAttribute("aria-label", "Stop speaking");
    btn.title = "Stop speaking";
    btn.classList.add("is-speaking");
    window.speechSynthesis.speak(utter);
  }

  async function toggleSpeakMessage(rawText, btn) {
    const wasSame = activeSpeakBtn === btn;
    stopSpeaking();
    if (wasSame) return;
    const text = toSpeakableText(rawText);
    if (!text) return;

    activeSpeakBtn = btn;
    const lbl = btn.querySelector("span");
    if (lbl) lbl.textContent = "Loading…";
    btn.classList.add("is-speaking");
    btn.setAttribute("aria-label", "Stop speaking");
    btn.title = "Stop speaking";

    const ctrl = new AbortController();
    activeSpeakAbort = ctrl;
    try {
      const response = await fetch("/api/voice/tts", {
        method: "POST",
        headers: authHeaders(),
        signal: ctrl.signal,
        body: JSON.stringify({ text, language: "en" }),
      });
      if (!response.ok) throw new Error("TTS endpoint unavailable");
      const blob = await response.blob();
      if (activeSpeakBtn !== btn) return;
      activeSpeakAbort = null;
      const url = URL.createObjectURL(blob);
      activeAudioUrl = url;
      const audio = new Audio(url);
      activeAudio = audio;
      audio.onended = () => { if (activeSpeakBtn === btn) stopSpeaking(); };
      audio.onerror = () => {
        if (activeSpeakBtn !== btn) return;
        stopSpeaking();
        activeSpeakBtn = btn;
        speakWithBrowser(text, btn);
      };
      if (lbl) lbl.textContent = "Stop";
      await audio.play();
    } catch (err) {
      if (err && err.name === "AbortError") return;
      if (activeSpeakBtn !== btn) return;
      activeSpeakAbort = null;
      speakWithBrowser(text, btn);
    }
  }

  function renderAllMessages() {
    const container = $("#messages");
    if (!container) return;
    container.replaceChildren();
    state.history.forEach((msg, idx) => {
      const isLastAssistant = msg.role === "assistant" && idx === state.history.length - 1;
      const { row } = createMessageRow(msg.role, msg.content, {
        index: idx,
        sources: msg.sources,
        githubActivities: msg.githubActivities,
        model: msg.model,
        canRegenerate: isLastAssistant,
      });
      container.appendChild(row);
    });
    markLatestAssistant();
    syncWelcomeVisibility();
    scheduleChatScrollToBottom();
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
    if (state.isGenerating) stopGeneration();
    if (state.history.length) saveActiveConversation();
    state.activeChatId = `chat-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    state.history = [];
    clearAttachment();
    renderAllMessages();
    renderChatList();
    updateHeaderTitle();
    const prompt = $("#prompt");
    if (prompt) prompt.focus();
  }

  /* ---------- Sidebar Drawer ---------- */
  function closeMobileSidebar() {
    document.body.classList.remove("sidebar-open");
    const mobileMenu = $("#mobile-menu");
    if (mobileMenu) mobileMenu.setAttribute("aria-expanded", "false");
  }

  function toggleMobileSidebar() {
    const open = !document.body.classList.contains("sidebar-open");
    document.body.classList.toggle("sidebar-open", open);
    const mobileMenu = $("#mobile-menu");
    if (mobileMenu) mobileMenu.setAttribute("aria-expanded", String(open));
  }

  function setSidebarCollapsed(collapsed) {
    document.body.classList.toggle("sidebar-collapsed", collapsed);
    writeStorage(SIDEBAR_COLLAPSED_KEY, collapsed ? "1" : "0");
  }

  /* ---------- Composer & Generation ---------- */
  function resizePrompt() {
    const prompt = $("#prompt");
    if (!prompt) return;
    prompt.style.height = "auto";
    const nextHeight = Math.min(prompt.scrollHeight, 200);
    prompt.style.height = `${nextHeight}px`;
    prompt.style.overflowY = prompt.scrollHeight > 200 ? "auto" : "hidden";
    const sendBtn = $("#send");
    if (sendBtn && !state.isGenerating) {
      sendBtn.disabled = !prompt.value.trim() && !state.attachedFile;
    }
    const counter = $("#char-count");
    if (counter) {
      const len = prompt.value.length;
      counter.classList.toggle("hidden", len < 6000);
      counter.classList.toggle("near-limit", len >= 7500);
      counter.textContent = `${len.toLocaleString()} / ${MAX_PROMPT_LENGTH.toLocaleString()}`;
    }
  }
  window.addEventListener("resize", resizePrompt);

  function clearAttachment() {
    state.attachedFile = null;
    const input = $("#file-input");
    if (input) input.value = "";
    const row = $("#attachment-row");
    if (row) row.classList.add("hidden");
    const name = $("#file-name");
    if (name) name.textContent = "";
    resizePrompt();
  }

  function setGenerating(active) {
    state.isGenerating = active;
    document.body.classList.toggle("is-generating", active);
    const sendBtn = $("#send");
    const stopBtn = $("#stop");
    if (sendBtn) sendBtn.classList.toggle("hidden", active);
    if (stopBtn) stopBtn.classList.toggle("hidden", !active);
    if (!active) {
      if (state.timerId) {
        window.clearInterval(state.timerId);
        state.timerId = null;
      }
      state.abortController = null;
      resizePrompt();
    }
  }

  function stopGeneration() {
    if (state.abortController) {
      state.abortController.abort();
    }
  }

  async function revealAssistantText(container, text) {
    const value = String(text || "");
    if (!value) {
      renderMarkdown(container, value);
      return;
    }
    const reducedMotion = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (reducedMotion || value.length > 12000) {
      renderMarkdown(container, value);
      return;
    }
    const step = value.length > 5000 ? 4 : value.length > 2200 ? 3 : value.length > 900 ? 2 : 1;
    const delay = value.length > 2200 ? 5 : 9;
    let visible = 0;
    while (visible < value.length) {
      visible = Math.min(value.length, visible + step);
      renderMarkdown(container, value.slice(0, visible));
      if (visible < value.length) {
        await new Promise((resolve) => window.setTimeout(resolve, delay));
      }
    }
  }

  async function sendMessage(text, options = {}) {
    if (state.isGenerating) return;
    const trimmed = String(text || "").replace(/[\u200B-\u200D\u2060\uFEFF]/g, "").trim();
    const file = options.ignoreFile ? null : state.attachedFile;
    const isThinkRequest = /^\/think(?:\s|$)/i.test(trimmed);
    if (!trimmed && !file) return;

    const promptEl = $("#prompt");
    if (!options.keepPrompt && promptEl) {
      promptEl.value = "";
      resizePrompt();
    }

    const displayText = options.displayText || (
      (file ? `📎 ${file.name}\n` : "") +
      (trimmed || "Analyze this file and summarize its contents.")
    );

    if (!options.skipUserPush) {
      state.history.push({ role: "user", content: displayText });
      saveActiveConversation();
      const userNode = createMessageRow("user", displayText, { index: state.history.length - 1 });
      $("#messages").appendChild(userNode.row);
      syncWelcomeVisibility();
      scrollToBottom(true);
    }

    setGenerating(true);
    const controller = new AbortController();
    state.abortController = controller;
    const startMs = Date.now();
    const pendingLabel = file ? `Reading ${file.name}…` : "Thinking…";
    const pending = createMessageRow("assistant", pendingLabel, { pending: true });
    $("#messages").appendChild(pending.row);
    scrollToBottom(true);

    const lblEl = pending.content.querySelector(".thinking-label");
    let liveStatusText = pendingLabel;
    state.timerId = window.setInterval(() => {
      const secs = Math.floor((Date.now() - startMs) / 1000);
      if (lblEl && secs >= 2) lblEl.textContent = `${liveStatusText} (${formatThinkDuration(secs)})`;
    }, 1000);

    const liveActivities = [];
    const upsertLiveActivity = (rawItem) => {
      const [norm] = normalizeActivityList([rawItem]);
      if (!norm) return;
      const idx = liveActivities.findIndex((entry) => entry.id === norm.id);
      if (idx >= 0) liveActivities[idx] = norm;
      else liveActivities.push(norm);
      renderActionPanel(pending.content, liveActivities);
      scrollToBottom(false);
    };

    try {
      let data;
      if (file) {
        const content = await file.text();
        clearAttachment();
        data = await api("/api/analyze", {
          method: "POST",
          signal: controller.signal,
          body: JSON.stringify({
            fileName: file.name,
            fileContent: content,
            question: trimmed || "Analyze this file and summarize its contents.",
            model: state.selectedModel || (state.backendStatus && state.backendStatus.defaultModel) || "gemma",
          }),
        });
      } else {
        const payloadMessages = state.history.map(({ role, content }) => ({ role, content }));
        const target = `${API_BASE}/api/chat`;
        const response = await fetch(target, {
          credentials: "include",
          method: "POST",
          signal: controller.signal,
          headers: {
            ...authHeaders(),
            Accept: "text/event-stream, application/json",
          },
          body: JSON.stringify({
            messages: payloadMessages,
            model: state.selectedModel || (state.backendStatus && state.backendStatus.defaultModel) || "gemma",
            autoSaveMemories: $("#auto-memory") ? $("#auto-memory").checked : true,
            stream: true,
          }),
        });
        const ctype = String(response.headers.get("content-type") || "").toLowerCase();
        if (!response.ok) {
          const errBody = await response.json().catch(() => null);
          if (errBody && Array.isArray(errBody.githubActivities)) {
            errBody.githubActivities.forEach(upsertLiveActivity);
          }
          const err = new Error((errBody && errBody.error) || `Request failed (${response.status})`);
          err.status = response.status;
          throw err;
        }
        if (ctype.includes("text/event-stream") && response.body) {
          const reader = response.body.getReader();
          const decoder = new TextDecoder();
          let buffer = "";
          let finalData = null;
          let streamErr = null;
          const processFrame = (block) => {
            let eventName = "message";
            const dataLines = [];
            for (const line of block.split(/\r?\n/)) {
              if (line.startsWith("event:")) eventName = line.slice(6).trim();
              else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
            }
            if (!dataLines.length) return;
            let payload;
            try { payload = JSON.parse(dataLines.join("\n")); } catch (_e) { return; }
            if (eventName === "status" && payload && payload.text) {
              liveStatusText = String(payload.text);
              if (lblEl) lblEl.textContent = liveStatusText;
            } else if (eventName === "activity" && payload && typeof payload === "object") {
              upsertLiveActivity(payload);
            } else if (eventName === "final") {
              finalData = payload;
            } else if (eventName === "error") {
              if (payload && Array.isArray(payload.githubActivities)) {
                payload.githubActivities.forEach(upsertLiveActivity);
              }
              streamErr = (payload && payload.error) || "FroggyAI could not complete the request.";
            }
          };
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            let sepIdx;
            while ((sepIdx = buffer.indexOf("\n\n")) !== -1) {
              const block = buffer.slice(0, sepIdx);
              buffer = buffer.slice(sepIdx + 2);
              processFrame(block);
            }
          }
          if (buffer.trim()) processFrame(buffer);
          if (streamErr) throw new Error(streamErr);
          if (!finalData) throw new Error("Incomplete response from FroggyAI.");
          data = finalData;
        } else {
          data = await response.json().catch(() => null);
          if (data === null) throw new Error("Unexpected response from server.");
        }
      }

      const replyText = String(data.reply || "");
      const finalActivities = normalizeActivityList(
        Array.isArray(data.githubActivities) && data.githubActivities.length
          ? data.githubActivities
          : liveActivities
      );
      if (Number.isFinite(data.gemmaNeurons)) recordGemmaUsage(data.gemmaNeurons);
      pending.content.replaceChildren();
      await revealAssistantText(pending.content, replyText);
      if (finalActivities.length) {
        renderActionPanel(pending.content, finalActivities);
      }
      renderSources(pending.content, data.sources);
      if (isThinkRequest) {
        const elapsedSeconds = Math.max(1, Math.round((Date.now() - startMs) / 1000));
        const durationText = formatThinkDuration(elapsedSeconds);
        const duration = document.createElement("div");
        duration.className = "thinking-duration";
        duration.textContent = `Thought for ${durationText}`;
        pending.content.append(duration);
      }

      const entry = { role: "assistant", content: replyText };
      if (Array.isArray(data.sources) && data.sources.length) entry.sources = data.sources;
      if (finalActivities.length) entry.githubActivities = finalActivities;
      if (data.model) entry.model = data.model;
      state.history.push(entry);
      if (typeof data.title === "string" && data.title.trim()) {
        const activeChat = state.conversations.find((chat) => chat.id === state.activeChatId);
        if (activeChat && !activeChat.customTitle) {
          activeChat.title = data.title.trim().replace(/\s+/g, " ").slice(0, 60);
          activeChat.autoTitle = true;
        }
      }
      saveActiveConversation();

      // Rebuild message list actions cleanly so only the latest assistant offers Regenerate
      renderAllMessages();

      if (data.memorySaved > 0) {
        const msg = `Saved ${data.memorySaved} useful fact${data.memorySaved === 1 ? "" : "s"}.`;
        const note = $("#auto-memory-status");
        if (note) note.textContent = msg;
        showToast(msg);
        loadMemories().catch(() => {});
      }
    } catch (error) {
      pending.content.replaceChildren();
      if (error && error.name === "AbortError") {
        pending.content.classList.add("stopped");
        pending.content.textContent = "Generation stopped.";
        if (liveActivities.length) renderActionPanel(pending.content, liveActivities);
        appendAssistantActions(pending.row, "", { canRegenerate: true });
      } else {
        pending.content.classList.add("error");
        pending.content.textContent = (error && error.message) || "FroggyAI could not complete the request.";
        if (liveActivities.length) renderActionPanel(pending.content, liveActivities);
        // Pop the failed user turn only if this was a brand new send (keep on regenerate)
        if (!options.skipUserPush) {
          state.history.pop();
          saveActiveConversation();
          renderAllMessages();
          // Re-append the error notice so the user still sees what failed.
          $("#messages").appendChild(pending.row);
          syncWelcomeVisibility();
          if (promptEl && trimmed) {
            promptEl.value = trimmed;
            resizePrompt();
          }
        }
        appendAssistantActions(pending.row, (error && error.message) || "", { canRegenerate: Boolean(options.skipUserPush) });
      }
      scrollToBottom(true);
    } finally {
      setGenerating(false);
      if (promptEl) promptEl.focus();
    }
  }

  function regenerateLastResponse() {
    if (state.isGenerating) return;
    if (!state.history.length) return;
    if (state.history[state.history.length - 1].role === "assistant") {
      state.history.pop();
    }
    const lastUser = state.history[state.history.length - 1];
    if (!lastUser || lastUser.role !== "user") return;
    renderAllMessages();
    sendMessage(lastUser.content, { skipUserPush: true, ignoreFile: true, keepPrompt: true });
  }

  function editAndResend(index) {
    if (state.isGenerating) return;
    const msg = state.history[index];
    if (!msg || msg.role !== "user") return;
    const promptEl = $("#prompt");
    if (!promptEl) return;
    state.history = state.history.slice(0, index);
    saveActiveConversation();
    renderAllMessages();
    promptEl.value = msg.content;
    resizePrompt();
    promptEl.focus();
    showToast("Edit your message and press send");
  }

  /* ---------- Memories & Status ---------- */
  async function loadMemories() {
    const list = $("#memory-list");
    const count = $("#memory-count");
    const badge = $("#sidebar-memory-count");
    const data = await api("/api/memories");
    state.memories = Array.isArray(data.memories) ? data.memories : [];
    if (count) count.textContent = `${state.memories.length} saved`;
    if (badge) badge.textContent = String(state.memories.length);
    if (!list) return;
    list.replaceChildren();
    if (!state.memories.length) {
      const empty = document.createElement("li");
      empty.className = "memory-empty";
      empty.textContent = "No memories saved yet. Add a note above or let automatic memory save helpful preferences.";
      list.appendChild(empty);
      return;
    }
    for (const memory of state.memories) {
      const item = document.createElement("li");
      item.className = "memory-item";
      const text = document.createElement("span");
      text.textContent = memory.content;
      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "btn btn-danger-outline btn-sm";
      remove.textContent = "Delete";
      remove.setAttribute("aria-label", "Delete saved memory");
      remove.addEventListener("click", async () => {
        remove.disabled = true;
        try {
          await api(`/api/memories/${memory.id}`, { method: "DELETE" });
          await loadMemories();
          const status = $("#memory-status");
          if (status) status.textContent = "Memory deleted.";
          showToast("Memory deleted");
        } catch (err) {
          remove.disabled = false;
          const status = $("#memory-status");
          if (status) status.textContent = err.message;
        }
      });
      item.append(text, remove);
      list.appendChild(item);
    }
  }

  function applyStatus(data) {
    state.backendStatus = data;
    const modelSelect = $("#model-selector");
    if (modelSelect) {
      const options = Array.from(modelSelect.options);
      const fctOption = options.find((option) => option.value === "fct14");
      const deepSeekOption = options.find((option) => option.value === "deepseek");
      if (fctOption) { fctOption.disabled = !data.fct14Configured; fctOption.textContent = data.fct14Configured ? "FCT 1.4 · Experimental" : "FCT 1.4 · Not connected"; }
      if (deepSeekOption) { deepSeekOption.disabled = !data.deepseekConfigured; deepSeekOption.textContent = data.deepseekConfigured ? "DeepSeek 1.5B" : "DeepSeek 1.5B · Not connected"; }
      const allowed = ["gemma", ...(data.fct14Configured ? ["fct14"] : []), ...(data.deepseekConfigured ? ["deepseek"] : [])];
      if (!allowed.includes(state.selectedModel)) state.selectedModel = data.defaultModel && allowed.includes(data.defaultModel) ? data.defaultModel : "gemma";
      modelSelect.value = state.selectedModel;
      writeStorage("froggy_model_choice_v1", state.selectedModel);
    }
    const modelName = data.model || "Gemma 4";
    const version = data.modelVersion ? ` v${data.modelVersion}` : "";
    const configured = state.selectedModel === "gemma" ? true : state.selectedModel === "deepseek" ? data.deepseekConfigured : state.selectedModel === "fct14" ? data.fct14Configured : data.fctConfigured;

    const topLabel = $("#topbar-model-label");
    const selectedLabel = modelSelect && modelSelect.selectedOptions[0] ? modelSelect.selectedOptions[0].textContent : modelName;
    if (topLabel) topLabel.textContent = `${selectedLabel}${state.selectedModel === data.defaultModel ? version : ""}`;
    const loginBadge = $("#login-model-badge");
    if (loginBadge) loginBadge.textContent = `${modelName}${version}`;
    const backendLabel = $("#backend-label");
    if (backendLabel) backendLabel.textContent = modelName.includes("DeepSeek") ? "DeepSeek 1.5B" : modelName;
    const dot = $("#backend-status-dot");
    if (dot) dot.className = "status-dot " + (configured ? "online" : "warning");

    const setText = (sel, val) => {
      const el = $(sel);
      if (el) el.textContent = val;
    };
    setText("#status-model", modelName);
    setText("#status-version", data.modelVersion || "Unknown");
    setText("#status-password", data.passwordConfigured ? "Configured" : "Not configured");
    setText("#status-memory", data.memoryEnabled ? "Connected (D1)" : "Unavailable");
    setText("#status-fct", data.fctConfigured ? "Legacy endpoint configured" : "Not configured");
    setText("#status-fct14", data.fct14Configured ? "Connected" : "Not connected — requires a trained FCT 1.4 checkpoint and inference service");
    setText("#status-deepseek", data.deepseekConfigured ? "Configured" : "Not configured");
  }

  const modelSelector = $("#model-selector");
  if (modelSelector) {
    modelSelector.addEventListener("change", () => {
      state.selectedModel = modelSelector.value;
      writeStorage("froggy_model_choice_v1", state.selectedModel);
      const label = modelSelector.selectedOptions[0] ? modelSelector.selectedOptions[0].textContent : "Model";
      const topLabel = $("#topbar-model-label");
      if (topLabel) topLabel.textContent = label;
      showToast("Model set to " + label + " for new messages");
    });
  }

  async function checkStatus() {
    try {
      const data = await api("/api/status");
      applyStatus(data);
      if (!data.passwordConfigured) {
        const help = $("#login-help");
        const status = $("#login-status");
        if (help) help.textContent = "APP_PASSWORD has not been configured in Cloudflare Worker secrets yet.";
        if (status) status.textContent = "The site is deployed, but private access is locked until the owner adds that secret.";
      }
    } catch (_e) {
      const dot = $("#backend-status-dot");
      if (dot) dot.className = "status-dot warning";
    }
  }

  /* ---------- Settings Dialog ---------- */
  function openSettings(tabName = "memories") {
    closeMobileSidebar();
    const dialog = $("#settings-dialog");
    if (!dialog) return;
    switchTab(tabName);
    if (tabName === "memories" && state.key) {
      loadMemories().catch((err) => {
        const status = $("#memory-status");
        if (status) status.textContent = err.message;
      });
    }
    if (tabName === "model") checkStatus();
    if (typeof dialog.showModal === "function") {
      if (!dialog.open) dialog.showModal();
    } else {
      dialog.setAttribute("open", "");
    }
  }

  function closeSettings() {
    const dialog = $("#settings-dialog");
    if (!dialog) return;
    if (typeof dialog.close === "function") dialog.close();
    else dialog.removeAttribute("open");
  }

  async function loadConnectedApps() {
    const status = $("#connected-apps-status");
    const message = $("#connected-apps-message");
    const pendingBox = $("#connected-apps-pending");
    const appsBox = $("#connected-apps-list");
    const historyBox = $("#connected-apps-history");
    if (!pendingBox || !appsBox || !historyBox) return;
    [pendingBox, appsBox, historyBox].forEach((box) => box.replaceChildren());
    if (message) message.textContent = "Loading Connected Apps…";
    try {
      const [pendingData, appsData, historyData] = await Promise.all([
        api("/api/connections/requests/pending"),
        api("/api/connections/apps"),
        api("/api/connections/history"),
      ]);
      if (status) { status.textContent = "Authorization active"; status.classList.remove("is-warn"); status.classList.add("is-success"); }
      const makeText = (tag, value, className) => {
        const el = document.createElement(tag);
        if (className) el.className = className;
        el.textContent = value;
        return el;
      };
      if (!pendingData.requests.length) pendingBox.append(makeText("p", "No pending permission requests.", "panel-desc"));
      pendingData.requests.forEach((request) => {
        const card = document.createElement("div");
        card.className = "account-profile-card";
        const meta = document.createElement("div");
        meta.className = "account-profile-meta";
        meta.append(makeText("strong", request.appName), makeText("small", "Requests: " + request.scopes.join(", ")), makeText("small", "Account: " + (pendingData.accountEmail || "signed-in account")));
        const actions = document.createElement("div");
        actions.className = "account-session-actions";
        const addAction = (label, decision, style) => {
          const button = document.createElement("button");
          button.type = "button"; button.className = style; button.textContent = label;
          button.addEventListener("click", async () => {
            button.disabled = true;
            try {
              const result = await api("/api/connections/requests/" + encodeURIComponent(request.id) + "/decision", {
                method: "POST", body: JSON.stringify({ decision }),
              });
              if (result.redirect_url) window.location.assign(result.redirect_url);
              else await loadConnectedApps();
            } catch (error) {
              if (message) message.textContent = error.message;
              button.disabled = false;
            }
          });
          actions.append(button);
        };
        addAction("Allow Read", "approve_read", "btn btn-secondary btn-sm");
        addAction("Allow Read & Write", "approve_read_write", "btn btn-primary btn-sm");
        addAction("Deny", "deny", "btn btn-danger-outline btn-sm");
        card.append(meta, actions); pendingBox.append(card);
      });
      const activeApps = appsData.apps.filter((app) => !app.revoked);
      if (!activeApps.length) appsBox.append(makeText("p", "No active connected applications.", "panel-desc"));
      activeApps.forEach((app) => {
        const card = document.createElement("div"); card.className = "account-profile-card";
        const meta = document.createElement("div"); meta.className = "account-profile-meta";
        meta.append(makeText("strong", app.appName), makeText("small", app.scopes.join(", ") + " · Expires " + new Date(app.expiresAt).toLocaleString()));
        const revoke = document.createElement("button"); revoke.type = "button"; revoke.className = "btn btn-danger-outline btn-sm"; revoke.textContent = "Revoke";
        revoke.addEventListener("click", async () => {
          if (!window.confirm("Revoke access for " + app.appName + "?")) return;
          revoke.disabled = true;
          try { await api("/api/connections/apps/" + encodeURIComponent(app.id), { method: "DELETE" }); await loadConnectedApps(); }
          catch (error) { if (message) message.textContent = error.message; revoke.disabled = false; }
        });
        card.append(meta, revoke); appsBox.append(card);
      });
      if (!historyData.history.length) historyBox.append(makeText("p", "No permission activity yet.", "panel-desc"));
      historyData.history.forEach((event) => {
        const label = event.event.replaceAll("_", " ");
        historyBox.append(makeText("p", event.appName + " · " + label + " · " + new Date(event.createdAt).toLocaleString(), "panel-desc"));
      });
      if (message) message.textContent = "You control which registered applications can access " + (pendingData.accountEmail || "your signed-in account") + ".";
    } catch (error) {
      if (status) { status.textContent = "Sign-in required"; status.classList.add("is-warn"); }
      if (message) message.textContent = error.message || "Unable to load Connected Apps.";
      pendingBox.append(makeText("p", "Sign in with your FroggyAI account to review permission requests.", "panel-desc"));
    }
  }

  function switchTab(name) {
    $$("#settings-dialog .modal-tab").forEach((tab) => {
      const active = tab.dataset.tab === name;
      tab.classList.toggle("active", active);
      tab.setAttribute("aria-selected", String(active));
    });
    $$("#settings-dialog .modal-panel").forEach((panel) => {
      panel.classList.toggle("hidden", panel.id !== `panel-${name}`);
    });
    if (name === "connected-apps") loadConnectedApps();
    if (name === "memories" && state.key) {
      loadMemories().catch(() => {});
    }
  }

  /* ---------- Export & Auth ---------- */
  function exportCurrentChat() {
    if (!state.history.length) {
      showToast("No messages to export yet");
      return;
    }
    const active = state.conversations.find((c) => c.id === state.activeChatId);
    const title = active ? active.title : "FroggyAI Chat";
    const lines = [`# ${title}\n`];
    for (const msg of state.history) {
      lines.push(`## ${msg.role === "user" ? "You" : "FroggyAI"}\n\n${msg.content}\n`);
    }
    const blob = new Blob([lines.join("\n")], { type: "text/markdown;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "froggyai-chat.md";
    a.click();
    URL.revokeObjectURL(url);
    showToast("Exported chat as Markdown");
  }

  function exportAllChats() {
    if (!state.conversations.length) {
      showToast("No conversations saved locally");
      return;
    }
    const blob = new Blob([JSON.stringify(state.conversations, null, 2)], {
      type: "application/json;charset=utf-8",
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "froggyai-chats.json";
    a.click();
    URL.revokeObjectURL(url);
    showToast("Exported all chats as JSON");
  }

  function lockSession() {
    if (state.isGenerating) stopGeneration();
    state.key = "";
    try {
      sessionStorage.removeItem("froggy_access");
    } catch (_e) {}
    fetch(API_BASE + "/api/auth/logout", {
      method: "POST",
      credentials: "include",
    }).catch(() => {});
    closeSettings();
    $("#app").classList.add("hidden");
    $("#login").classList.remove("hidden");
    $("#password").value = "";
    $("#login-status").textContent = "";
    $("#password").focus();
  }

  window.addEventListener("froggy:authenticated", () => {
    loadMemories().catch(() => {});
    renderAllMessages();
    const promptEl = $("#prompt");
    if (promptEl) promptEl.focus();
  });

  async function unlock() {
    const pwdInput = $("#password");
    const unlockBtn = $("#unlock");
    const status = $("#login-status");
    state.key = (pwdInput && pwdInput.value) || state.key;
    if (unlockBtn) unlockBtn.disabled = true;
    if (status) status.textContent = "";
    try {
      await loadMemories();
      try {
        sessionStorage.setItem("froggy_access", state.key);
      } catch (_e) {}
      $("#login").classList.add("hidden");
      $("#app").classList.remove("hidden");
      renderAllMessages();
      const promptEl = $("#prompt");
      if (promptEl) promptEl.focus();
    } catch (error) {
      state.key = "";
      try {
        sessionStorage.removeItem("froggy_access");
      } catch (_e) {}
      if (status) status.textContent = error.message || "Could not unlock FroggyAI.";
    } finally {
      if (unlockBtn) unlockBtn.disabled = false;
    }
  }

  /* ---------- Event Wiring ---------- */
  // Init preferences
  applyTheme(readStorage(THEME_STORAGE_KEY, "dark"));
  applyFontSize(readStorage(FONT_SIZE_KEY, "default"));
  applySendMode(readStorage(SEND_MODE_KEY, "enter"));
  if (readStorage(SIDEBAR_COLLAPSED_KEY, "0") === "1") {
    document.body.classList.add("sidebar-collapsed");
  }
  if (prefersLightQuery && prefersLightQuery.addEventListener) {
    prefersLightQuery.addEventListener("change", () => {
      if (state.themeChoice === "system") applyTheme("system");
    });
  }

  // Init conversations
  state.conversations = loadConversations();
  if (state.conversations.length) {
    const latest = state.conversations.slice().sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))[0];
    state.activeChatId = latest.id;
    state.history = latest.messages.slice();
  } else {
    state.activeChatId = `chat-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  }
  renderChatList();
  updateHeaderTitle();

  // Auto-memory toggle
  const autoMemory = $("#auto-memory");
  if (autoMemory) {
    autoMemory.checked = readStorage(AUTO_MEMORY_KEY, "on") !== "off";
    const status = $("#auto-memory-status");
    if (status) {
      status.textContent = autoMemory.checked ? "Automatic memory is on." : "Automatic memory is paused.";
    }
    autoMemory.addEventListener("change", () => {
      writeStorage(AUTO_MEMORY_KEY, autoMemory.checked ? "on" : "off");
      if (status) {
        status.textContent = autoMemory.checked ? "Automatic memory is on." : "Automatic memory is paused.";
      }
    });
  }

  // Login form & password toggle
  $("#login-form").addEventListener("submit", (e) => {
    e.preventDefault();
    unlock();
  });
  $("#toggle-password").addEventListener("click", () => {
    const pwd = $("#password");
    const btn = $("#toggle-password");
    const show = pwd.type === "password";
    pwd.type = show ? "text" : "password";
    btn.setAttribute("aria-label", show ? "Hide password" : "Show password");
    btn.setAttribute("title", show ? "Hide password" : "Show password");
    const use = btn.querySelector("use");
    if (use) use.setAttribute("href", show ? "#icon-eye-off" : "#icon-eye");
  });

  // Theme toggles
  ["#theme-toggle", "#login-theme-toggle"].forEach((sel) => {
    const btn = $(sel);
    if (btn) btn.addEventListener("click", toggleTheme);
  });
  $$("[data-theme-choice]").forEach((btn) => {
    btn.addEventListener("click", () => applyTheme(btn.dataset.themeChoice));
  });
  $$("[data-font-size]").forEach((btn) => {
    btn.addEventListener("click", () => applyFontSize(btn.dataset.fontSize));
  });
  $("#send-mode").addEventListener("change", (e) => applySendMode(e.target.value));

  // Sidebar & navigation
  $("#new-chat").addEventListener("click", startNewChat);
  $("#mobile-menu").addEventListener("click", toggleMobileSidebar);
  $("#sidebar-backdrop").addEventListener("click", closeMobileSidebar);
  $("#sidebar-collapse").addEventListener("click", () => setSidebarCollapsed(true));
  $("#sidebar-expand").addEventListener("click", () => setSidebarCollapsed(false));
  $("#chat-search").addEventListener("input", (e) => {
    state.searchQuery = e.target.value;
    renderChatList();
  });
  $("#export-chat").addEventListener("click", exportCurrentChat);
  $("#export-all-chats").addEventListener("click", exportAllChats);
  $("#clear-all-chats").addEventListener("click", () => {
    if (!window.confirm("Clear all locally saved conversations? Saved memories will not be deleted.")) return;
    state.conversations = [];
    state.history = [];
    persistConversations();
    startNewChat();
    closeSettings();
    showToast("All local chats cleared");
  });
  $("#lock-session").addEventListener("click", lockSession);

  // Settings dialog
  $("#open-memories").addEventListener("click", () => openSettings("memories"));
  $("#open-settings").addEventListener("click", () => openSettings("preferences"));
  $("#close-settings").addEventListener("click", closeSettings);
  $("#settings-dialog").addEventListener("click", (e) => {
    if (e.target === $("#settings-dialog")) closeSettings();
  });
  $$("#settings-dialog .modal-tab").forEach((tab) => {
    tab.addEventListener("click", () => switchTab(tab.dataset.tab));
  });

  // Memory creation form
  $("#memory-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const input = $("#memory-input");
    const status = $("#memory-status");
    const saveBtn = $("#save-memory");
    const content = input.value.trim();
    if (!content) return;
    saveBtn.disabled = true;
    try {
      await api("/api/memories", { method: "POST", body: JSON.stringify({ content }) });
      input.value = "";
      if (status) status.textContent = "Memory saved for future chats.";
      await loadMemories();
      showToast("Memory saved");
    } catch (err) {
      if (status) status.textContent = err.message;
    } finally {
      saveBtn.disabled = false;
    }
  });

  // Slash-command autocomplete, including live MCP tool discovery.
  const slashMenu = $("#slash-menu");
  const slashCommands = [
    { name: "/think", description: "Think harder about your next message", insertText: "/think " },
    { name: "/new", description: "Start a new conversation", run: () => startNewChat() },
    { name: "/export", description: "Export this conversation", run: () => exportCurrentChat() },
    { name: "/github", description: "Browse connected GitHub MCP tools", insertText: "/github " },
    { name: "/help", description: "Show available slash commands", run: () => showToast("/think — think harder · /new — new chat · /export — export chat · /github — browse GitHub MCP tools · /help — show commands") }
  ];
  let slashMatches = [];
  let slashIndex = 0;
  let mcpToolCache = null;
  let mcpToolRequest = null;
  async function loadMcpTools() {
    if (mcpToolCache) return mcpToolCache;
    if (!mcpToolRequest) mcpToolRequest = api("/api/mcp/tools").then((data) => {
      mcpToolCache = Array.isArray(data.tools) ? data.tools : [];
      return mcpToolCache;
    }).catch(() => []);
    return mcpToolRequest;
  }
  function closeSlashMenu() {
    slashMenu.classList.add("hidden");
    slashMenu.replaceChildren();
    slashMatches = [];
    slashIndex = 0;
  }
  function chooseSlashCommand(command) {
    if (!command) return;
    const prompt = $("#prompt");
    prompt.value = command.insertText || command.name;
    closeSlashMenu();
    resizePrompt();
    prompt.focus();
    prompt.setSelectionRange(prompt.value.length, prompt.value.length);
  }
  function runSlashCommand(value) {
    const command = slashCommands.find((item) => item.name === value.trim().toLowerCase());
    if (!command) return false;
    $("#prompt").value = "";
    resizePrompt();
    if (command.run) command.run();
    return true;
  }
  function renderSlashMatches(matches) {
    slashMatches = matches;
    slashIndex = 0;
    slashMenu.replaceChildren();
    slashMatches.forEach((command, index) => {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "slash-option" + (index === 0 ? " active" : "");
      button.setAttribute("role", "option");
      button.setAttribute("aria-selected", index === 0 ? "true" : "false");
      const name = document.createElement("span");
      name.className = "slash-name";
      name.textContent = command.name;
      const description = document.createElement("span");
      description.className = "slash-description";
      description.textContent = command.description || "MCP tool";
      button.append(name, description);
      button.addEventListener("mousedown", (event) => event.preventDefault());
      button.addEventListener("click", () => chooseSlashCommand(command));
      slashMenu.append(button);
    });
    slashMenu.classList.toggle("hidden", !slashMatches.length);
  }
  async function updateSlashMenu() {
    const value = $("#prompt").value;
    const githubMatch = value.match(/^\/github(?:\s+([\w.-]*))?$/i);
    if (githubMatch) {
      const query = String(githubMatch[1] || "").toLowerCase();
      renderSlashMatches([{ name: "/github", description: "Browse connected GitHub MCP tools", insertText: "/github " }]);
      const request = await loadMcpTools();
      if ($("#prompt").value !== value) return;
      const tools = request.filter((tool) => String(tool.name || "").toLowerCase().includes(query) || String(tool.displayName || "").toLowerCase().includes(query));
      const matches = tools.map((tool) => ({
        name: "/github " + (tool.displayName || tool.name),
        description: (tool.serverName ? tool.serverName + " · " : "") + (tool.description || "MCP tool"),
        insertText: "/github " + tool.name + " "
      }));
      renderSlashMatches(matches.length ? matches : [{ name: "/github", description: "No matching connected MCP tools. Try /github to list tools.", insertText: "/github " }]);
      return;
    }
    const match = value.match(/^\/([a-z]*)$/i);
    const matches = match ? slashCommands.filter((command) => command.name.slice(1).startsWith(match[1].toLowerCase())) : [];
    if (!matches.length) { closeSlashMenu(); return; }
    renderSlashMatches(matches);
  }

  // @-mention autocomplete for supported chat tools.
  const mentionMenu = $("#mention-menu");
  const mentionOptions = [
    { name: "@Search", description: "Search the web for current information", insertText: "@Search " },
    { name: "@GitHub", description: "Use the connected GitHub app in this chat", insertText: "@GitHub " }
  ];
  let mentionMatches = [];
  let mentionIndex = 0;
  let mentionRange = null;
  function closeMentionMenu() {
    mentionMenu.classList.add("hidden");
    mentionMenu.replaceChildren();
    mentionMatches = [];
    mentionRange = null;
    mentionIndex = 0;
  }
  function chooseMention(option) {
    if (!option || !mentionRange) return;
    const prompt = $("#prompt");
    const before = prompt.value.slice(0, mentionRange.start);
    const after = prompt.value.slice(mentionRange.end);
    const insertion = option.insertText;
    prompt.value = before + insertion + after;
    const caret = before.length + insertion.length;
    closeMentionMenu();
    closeSlashMenu();
    resizePrompt();
    prompt.focus();
    prompt.setSelectionRange(caret, caret);
  }
  function updateMentionMenu() {
    const prompt = $("#prompt");
    const caret = prompt.selectionStart;
    if (caret !== prompt.selectionEnd) { closeMentionMenu(); return; }
    const before = prompt.value.slice(0, caret);
    const match = before.match(/(^|\s)@([a-z]*)$/i);
    if (!match) { closeMentionMenu(); return; }
    const start = caret - match[0].length + match[1].length;
    const query = match[2].toLowerCase();
    mentionMatches = mentionOptions.filter((option) => option.name.slice(1).toLowerCase().startsWith(query));
    if (!mentionMatches.length) { closeMentionMenu(); return; }
    mentionRange = { start, end: caret };
    mentionIndex = 0;
    mentionMenu.replaceChildren();
    mentionMatches.forEach((option, index) => {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "slash-option slash-option-app" + (index === 0 ? " active" : "");
      button.setAttribute("role", "option");
      button.setAttribute("aria-selected", index === 0 ? "true" : "false");
      const icon = createIcon(option.name === "@GitHub" ? "icon-github" : "icon-search", "slash-app-icon");
      icon.setAttribute("aria-hidden", "true");
      const details = document.createElement("span");
      details.className = "slash-app-details";
      const name = document.createElement("span");
      name.className = "slash-name";
      name.textContent = option.name;
      const description = document.createElement("span");
      description.className = "slash-description";
      description.textContent = option.description;
      details.append(name, description);
      button.append(icon, details);
      button.addEventListener("mousedown", (event) => event.preventDefault());
      button.addEventListener("click", () => chooseMention(option));
      mentionMenu.append(button);
    });
    mentionMenu.classList.remove("hidden");
  }

  // Composer events
  $("#chat-form").addEventListener("submit", (e) => {
    e.preventDefault();
    let value = $("#prompt").value;
    const mention = value.match(/(^|\s)@(search|github)\b/i);
    if (mention) {
      const route = mention[2].toLowerCase() === "search" ? "/search" : "/github";
      value = `${route} ${value.replace(mention[0], " ").trim()}`.trim();
    }
    if (runSlashCommand(value)) return;
    sendMessage(value);
  });
  $("#stop").addEventListener("click", stopGeneration);
  $("#prompt").addEventListener("input", () => { resizePrompt(); updateSlashMenu(); updateMentionMenu(); });
  $("#prompt").addEventListener("keydown", (e) => {
    if (!mentionMenu.classList.contains("hidden")) {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        mentionIndex = (mentionIndex + (e.key === "ArrowDown" ? 1 : -1) + mentionMatches.length) % mentionMatches.length;
        Array.from(mentionMenu.children).forEach((button, index) => {
          button.classList.toggle("active", index === mentionIndex);
          button.setAttribute("aria-selected", index === mentionIndex ? "true" : "false");
        });
        return;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        chooseMention(mentionMatches[mentionIndex]);
        return;
      }
      if (e.key === "Escape") { closeMentionMenu(); return; }
    }
    if (!slashMenu.classList.contains("hidden")) {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        slashIndex = (slashIndex + (e.key === "ArrowDown" ? 1 : -1) + slashMatches.length) % slashMatches.length;
        Array.from(slashMenu.children).forEach((button, index) => {
          button.classList.toggle("active", index === slashIndex);
          button.setAttribute("aria-selected", index === slashIndex ? "true" : "false");
        });
        return;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        chooseSlashCommand(slashMatches[slashIndex]);
        return;
      }
      if (e.key === "Escape") {
        closeSlashMenu();
        return;
      }
    }
    if (e.key !== "Enter") return;
    if (state.sendMode === "mod-enter") {
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        $("#chat-form").requestSubmit();
      }
    } else if (!e.shiftKey) {
      e.preventDefault();
      $("#chat-form").requestSubmit();
    }
  });

  $("#file-input").addEventListener("change", () => {
    const file = $("#file-input").files[0] || null;
    state.attachedFile = file;
    $("#file-name").textContent = file ? file.name : "";
    $("#attachment-row").classList.toggle("hidden", !file);
    resizePrompt();
  });
  $("#remove-file").addEventListener("click", clearAttachment);

  // Welcome prompt suggestions
  $$(".suggestion-card").forEach((btn) => {
    btn.addEventListener("click", () => sendMessage(btn.dataset.prompt || ""));
  });

  // Scroll tracking
  if ("scrollRestoration" in window.history) window.history.scrollRestoration = "manual";
  window.addEventListener("pageshow", scheduleChatScrollToBottom);
  $("#chat-scroll").addEventListener("scroll", updateScrollButton, { passive: true });
  $("#scroll-bottom").addEventListener("click", () => scrollToBottom(true));

  // Global keyboard shortcuts
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      closeMobileSidebar();
    }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "b" && !$("#app").classList.contains("hidden")) {
      const tag = document.activeElement && document.activeElement.tagName;
      if (tag !== "INPUT" && tag !== "TEXTAREA") {
        e.preventDefault();
        setSidebarCollapsed(!document.body.classList.contains("sidebar-collapsed"));
      }
    }
    if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === "o" && !$("#app").classList.contains("hidden")) {
      e.preventDefault();
      startNewChat();
    }
  });

  // Open the Connected Apps tab when returning from an authorization request.
  const settingsTarget = new URLSearchParams(window.location.search).get("settings");
  if (settingsTarget === "connected-apps") {
    openSettings();
    switchTab("connected-apps");
    const cleanUrl = new URL(window.location.href);
    cleanUrl.searchParams.delete("settings");
    window.history.replaceState({}, "", cleanUrl.toString());
  }

  // Boot
  resizePrompt();
  checkStatus();
  if (state.key) {
    $("#password").value = state.key;
    unlock();
  }
})();

// SVG preview renderer deployment trigger.
