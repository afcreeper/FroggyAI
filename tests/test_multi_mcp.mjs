import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import worker from "../worker.js";
import {
  DEFAULT_MAX_TOOL_CALLS,
  describeToolAction,
  discoverAllMcpTools,
  inferServerIconKey,
  invalidateMcpToolCache,
  parseAgentToolCalls,
  runAgenticMcpLoop,
  sanitizeIconUrl,
  upsertMcpServer,
  validateMcpServerUrl,
} from "../mcp_runtime.js";
import { ensureGithubSchema, invokeGithubTool } from "../plugins/github/api.js";
import { redactSecrets } from "../plugins/github/client.js";

function createSqliteD1() {
  const db = new DatabaseSync(":memory:");
  return {
    raw: db,
    prepare(sql) {
      const stmt = db.prepare(sql);
      const makeRunner = (params) => ({
        async first() {
          return stmt.get(...params) ?? null;
        },
        async all() {
          return { results: stmt.all(...params) };
        },
        async run() {
          const info = stmt.run(...params);
          return { meta: { changes: Number(info.changes || 0), last_row_id: Number(info.lastInsertRowid || 0) } };
        },
      });
      return {
        ...makeRunner([]),
        bind(...params) {
          return makeRunner(params);
        },
      };
    },
  };
}

function generateTestPemKey() {
  const { privateKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  return privateKey.export({ type: "pkcs8", format: "pem" });
}

async function seedGithub(d1, { editPolicy = "ask" } = {}) {
  await ensureGithubSchema(d1);
  d1.raw.prepare(
    `INSERT OR REPLACE INTO plugins (id, name, description, enabled) VALUES ('github', 'GitHub', 'GitHub plugin', 1)`
  ).run();
  d1.raw.prepare(
    `INSERT OR REPLACE INTO github_connections
       (installation_id, account_login, account_type, app_slug, selected_repos_json, granted_permissions_json, status)
     VALUES ('99999', 'afcreeper', 'User', 'froggyai-test', ?, ?, 'connected')`
  ).run(
    JSON.stringify(["afcreeper/FroggyAI"]),
    JSON.stringify({ metadata: "read", contents: "write", issues: "write", pull_requests: "write" })
  );
  d1.raw.prepare(
    `INSERT OR REPLACE INTO github_permissions (scope_type, agent_id, repo_full_name, action_id, decision)
     VALUES ('default', '', '', 'code.edit_file', ?)`
  ).run(editPolicy);
}

function makeBuiltinHandlers(env) {
  return {
    github: (_req, call) =>
      invokeGithubTool(env, {
        toolName: String(call.tool_name || ""),
        agentId: "default",
        params: call.arguments && typeof call.arguments === "object" ? call.arguments : {},
      }),
    chat: async () => "echo ok",
  };
}

function createMockGithubBackend(initialFiles = {}) {
  const files = new Map();
  let version = 1;
  for (const [filePath, text] of Object.entries(initialFiles)) {
    files.set(filePath, { text, sha: `sha_v${version++}` });
  }
  const calls = [];
  const fetchFn = async (url, init = {}) => {
    const target = String(url);
    const method = String(init.method || "GET").toUpperCase();
    calls.push({ url: target, method });
    if (target.includes("/access_tokens")) {
      return new Response(
        JSON.stringify({
          token: "ghs_fake_install_token_secret_1234567890",
          expires_at: new Date(Date.now() + 3600_000).toISOString(),
        }),
        { status: 201, headers: { "content-type": "application/json" } }
      );
    }
    const contentMatch = target.match(/\/repos\/afcreeper\/FroggyAI\/contents\/([^?]+)/);
    if (contentMatch) {
      const filePath = decodeURIComponent(contentMatch[1]);
      if (method === "GET") {
        const entry = files.get(filePath);
        if (!entry) return new Response(JSON.stringify({ message: "Not Found" }), { status: 404, headers: { "content-type": "application/json" } });
        return new Response(
          JSON.stringify({
            type: "file",
            name: path.basename(filePath),
            path: filePath,
            sha: entry.sha,
            size: entry.text.length,
            encoding: "base64",
            content: Buffer.from(entry.text, "utf8").toString("base64"),
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      if (method === "PUT") {
        const body = JSON.parse(init.body || "{}");
        const decoded = Buffer.from(body.content || "", "base64").toString("utf8");
        const nextSha = `sha_v${version++}`;
        files.set(filePath, { text: decoded, sha: nextSha });
        return new Response(
          JSON.stringify({
            content: { path: filePath, sha: nextSha },
            commit: { sha: `commit_${version}`, message: body.message },
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
    }
    return new Response(JSON.stringify({ message: "Unexpected URL " + target }), { status: 404, headers: { "content-type": "application/json" } });
  };
  return { files, calls, fetchFn };
}

function makeCustomDocsServer({ id = "docs_server", name = "Docs Hub", endpointUrl = "https://docs.example.test/mcp", permissionMode = "allow", iconUrl = "https://docs.example.test/icon.png" } = {}) {
  return { id, name, endpointUrl, permissionMode, enabled: true, iconUrl };
}

function makeRemoteMcpFetch(handlersByOrigin = {}, fallbackFetch = null) {
  return async (url, init = {}) => {
    const target = String(url);
    for (const [prefix, fn] of Object.entries(handlersByOrigin)) {
      if (target.startsWith(prefix)) {
        return fn(target, init);
      }
    }
    if (fallbackFetch) return fallbackFetch(url, init);
    return new Response(JSON.stringify({ message: "No mock for " + target }), { status: 404, headers: { "content-type": "application/json" } });
  };
}

function rpcOk(id, result) {
  return new Response(JSON.stringify({ jsonrpc: "2.0", id, result }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

// =========================================================================
// Test A — Multiple sequential calls (read -> analyze -> edit -> verify)
// =========================================================================
test("Test A: sequential read -> analyze -> edit -> verify completes with natural-language summary", async () => {
  invalidateMcpToolCache();
  const d1 = createSqliteD1();
  await seedGithub(d1, { editPolicy: "allow" });
  const env = { DB: d1, GITHUB_APP_ID: "123456", GITHUB_APP_PRIVATE_KEY: generateTestPemKey() };
  const gh = createMockGithubBackend({ "notes.md": "# Draft\nVersion 1\n" });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = gh.fetchFn;

  try {
    const req = new Request("https://froggyai.example/api/chat", { method: "POST" });
    const handlers = makeBuiltinHandlers(env);
    const discovery = await discoverAllMcpTools({
      sourceRequest: req,
      env,
      builtinHandlers: handlers,
      customServers: [],
      fetchFn: gh.fetchFn,
      forceRefresh: true,
    });

    const seenToolFeedback = [];
    const modelTurns = [
      () => ({ reply: 'MCP_CALLS: [{"tool":"github_read_file","args":{"repo":"afcreeper/FroggyAI","path":"notes.md"}}]' }),
      (working) => {
        const last = working[working.length - 1].content;
        seenToolFeedback.push(last);
        assert.match(last, /Version 1/);
        assert.match(last, /sha_v1/);
        return {
          reply:
            'MCP_CALLS: [{"tool":"github_update_file","args":{"repo":"afcreeper/FroggyAI","path":"notes.md","sha":"sha_v1","content":"# Draft\\nVersion 2\\n","message":"bump version"}}]',
        };
      },
      (working) => {
        const last = working[working.length - 1].content;
        seenToolFeedback.push(last);
        assert.match(last, /commit_/);
        return { reply: 'MCP_CALLS: [{"tool":"github_read_file","args":{"repo":"afcreeper/FroggyAI","path":"notes.md"}}]' };
      },
      (working) => {
        const last = working[working.length - 1].content;
        seenToolFeedback.push(last);
        assert.match(last, /Version 2/);
        return {
          reply: "I read notes.md, updated it from Version 1 to Version 2, and re-read the file to verify the change is saved.",
        };
      },
    ];

    let step = 0;
    const liveEvents = [];
    const result = await runAgenticMcpLoop({
      messages: [{ role: "user", content: "Read notes.md, bump it to Version 2, and verify." }],
      systemPrompt: "You are FroggyAI.",
      tools: discovery.tools,
      serverStatuses: discovery.servers,
      callModel: async (working) => modelTurns[step++](working),
      sourceRequest: req,
      env,
      builtinHandlers: handlers,
      fetchFn: gh.fetchFn,
      onActivity: (card) => liveEvents.push({ id: card.id, status: card.status, toolId: card.toolId }),
    });

    assert.equal(step, 4);
    assert.equal(seenToolFeedback.length, 3);
    assert.equal(result.stoppedReason, "completed");
    assert.equal(result.totalCalls, 3);
    assert.deepEqual(
      result.activities.map((a) => [a.toolId, a.status]),
      [
        ["github_read_file", "completed"],
        ["github_update_file", "completed"],
        ["github_read_file", "completed"],
      ]
    );
    assert.equal(gh.files.get("notes.md").text, "# Draft\nVersion 2\n");
    assert.match(result.reply, /verify/i);
    assert.ok(!result.reply.trim().startsWith("{"));
    // Verify live progress events transitioned waiting -> running -> completed
    const firstId = result.activities[0].id;
    assert.deepEqual(
      liveEvents.filter((e) => e.id === firstId).map((e) => e.status),
      ["waiting", "running", "completed"]
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

// =========================================================================
// Test B — Parallel read calls run concurrently with overlap
// =========================================================================
test("Test B: independent read-only calls execute concurrently in parallel", async () => {
  invalidateMcpToolCache();
  const server = makeCustomDocsServer({ id: "reader", name: "Reader MCP", endpointUrl: "https://reader.example.test/mcp" });
  let inFlight = 0;
  let maxInFlight = 0;
  let arrived = 0;
  let releaseBarrier;
  const barrier = new Promise((resolve) => {
    releaseBarrier = resolve;
  });

  const mockFetch = makeRemoteMcpFetch({
    "https://reader.example.test/mcp": async (_url, init) => {
      const rpc = JSON.parse(init.body);
      if (rpc.method === "tools/list") {
        return rpcOk(rpc.id, {
          tools: [
            {
              name: "read_doc",
              description: "Read a document",
              annotations: { readOnlyHint: true },
              inputSchema: { type: "object", properties: { name: { type: "string" } }, required: ["name"] },
            },
          ],
        });
      }
      if (rpc.method === "tools/call") {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        arrived++;
        if (arrived === 3) releaseBarrier();
        // Wait briefly for all 3 requests to be simultaneously in flight.
        await Promise.race([barrier, new Promise((r) => setTimeout(r, 200))]);
        inFlight--;
        return rpcOk(rpc.id, { content: [{ type: "text", text: `Contents of ${rpc.params.arguments.name}` }] });
      }
      return rpcOk(rpc.id, {});
    },
  });

  const discovery = await discoverAllMcpTools({
    env: {},
    customServers: [server],
    includeBuiltin: false,
    fetchFn: mockFetch,
    forceRefresh: true,
  });
  assert.equal(discovery.tools.length, 1);

  let step = 0;
  const result = await runAgenticMcpLoop({
    messages: [{ role: "user", content: "Read a.md, b.md, and c.md in parallel and combine them." }],
    systemPrompt: "You are FroggyAI.",
    tools: discovery.tools,
    serverStatuses: discovery.servers,
    callModel: async (working) => {
      step++;
      if (step === 1) {
        return {
          reply:
            'MCP_CALLS: [' +
            '{"tool":"mcp__reader__read_doc","args":{"name":"a.md"}},' +
            '{"tool":"mcp__reader__read_doc","args":{"name":"b.md"}},' +
            '{"tool":"mcp__reader__read_doc","args":{"name":"c.md"}}' +
            "]",
        };
      }
      const last = working[working.length - 1].content;
      assert.match(last, /Contents of a\.md/);
      assert.match(last, /Contents of b\.md/);
      assert.match(last, /Contents of c\.md/);
      return { reply: "Combined summary of a.md, b.md, and c.md." };
    },
    env: {},
    fetchFn: mockFetch,
  });

  assert.equal(maxInFlight, 3, "Expected all 3 read calls to overlap concurrently");
  assert.equal(result.totalCalls, 3);
  assert.equal(result.activities.filter((a) => a.status === "completed").length, 3);
  assert.match(result.reply, /Combined summary/);
});

// =========================================================================
// Test C — Multiple MCP servers + collision-free tool routing
// =========================================================================
test("Test C: uses built-in GitHub MCP and custom MCP server together with collision-free routing", async () => {
  invalidateMcpToolCache();
  const d1 = createSqliteD1();
  await seedGithub(d1, { editPolicy: "allow" });
  const env = { DB: d1, GITHUB_APP_ID: "123456", GITHUB_APP_PRIVATE_KEY: generateTestPemKey() };
  const gh = createMockGithubBackend({ "README.md": "# FroggyAI\nDocs source." });
  const docsServer = makeCustomDocsServer({ id: "docs_server", name: "Docs Hub", endpointUrl: "https://docs.example.test/mcp" });
  const docsCreated = [];

  const mockFetch = makeRemoteMcpFetch(
    {
      "https://docs.example.test/mcp": async (_url, init) => {
        const rpc = JSON.parse(init.body);
        if (rpc.method === "tools/list") {
          return rpcOk(rpc.id, {
            tools: [
              // Deliberately colliding tool name with built-in GitHub tool!
              { name: "github_list_files", description: "Docs list files", annotations: { readOnlyHint: true }, inputSchema: { type: "object", properties: {} } },
              {
                name: "create_document",
                description: "Create a summary doc",
                inputSchema: { type: "object", properties: { title: { type: "string" }, body: { type: "string" } }, required: ["title", "body"] },
              },
            ],
          });
        }
        if (rpc.method === "tools/call") {
          if (rpc.params.name === "github_list_files") {
            return rpcOk(rpc.id, { structuredContent: { docs: ["guide.md"] } });
          }
          if (rpc.params.name === "create_document") {
            docsCreated.push(rpc.params.arguments);
            return rpcOk(rpc.id, { structuredContent: { id: "doc-42", title: rpc.params.arguments.title } });
          }
        }
        return rpcOk(rpc.id, {});
      },
    },
    gh.fetchFn
  );

  const originalFetch = globalThis.fetch;
  globalThis.fetch = mockFetch;
  try {
    const req = new Request("https://froggyai.example/api/chat", { method: "POST" });
    const handlers = makeBuiltinHandlers(env);
    const discovery = await discoverAllMcpTools({
      sourceRequest: req,
      env,
      builtinHandlers: handlers,
      customServers: [docsServer],
      fetchFn: mockFetch,
      forceRefresh: true,
    });

    const builtinList = discovery.tools.find((t) => t.id === "github_list_files");
    const customList = discovery.tools.find((t) => t.id === "mcp__docs_server__github_list_files");
    assert.ok(builtinList && builtinList.serverId === "github");
    assert.ok(customList && customList.serverId === "docs_server");

    let step = 0;
    const result = await runAgenticMcpLoop({
      messages: [{ role: "user", content: "Read README from GitHub, check Docs Hub, and create a summary document." }],
      systemPrompt: "You are FroggyAI.",
      tools: discovery.tools,
      serverStatuses: discovery.servers,
      callModel: async (working) => {
        step++;
        if (step === 1) {
          return {
            reply:
              'MCP_CALLS: [' +
              '{"tool":"github_read_file","args":{"repo":"afcreeper/FroggyAI","path":"README.md"}},' +
              '{"tool":"mcp__docs_server__github_list_files","args":{}}' +
              "]",
          };
        }
        if (step === 2) {
          const last = working[working.length - 1].content;
          assert.match(last, /Docs source/);
          assert.match(last, /guide\.md/);
          return {
            reply:
              'MCP_CALLS: [{"tool":"mcp__docs_server__create_document","args":{"title":"FroggyAI Summary","body":"Combined GitHub README + guide.md"}}]',
          };
        }
        return { reply: "I combined README.md from GitHub with guide.md from Docs Hub and created document doc-42." };
      },
      sourceRequest: req,
      env,
      builtinHandlers: handlers,
      fetchFn: mockFetch,
    });

    assert.equal(docsCreated.length, 1);
    assert.equal(docsCreated[0].title, "FroggyAI Summary");
    assert.deepEqual(
      result.activities.map((a) => [a.serverId, a.toolName, a.status]),
      [
        ["github", "github_read_file", "completed"],
        ["docs_server", "github_list_files", "completed"],
        ["docs_server", "create_document", "completed"],
      ]
    );
    assert.equal(result.activities[0].iconKey, "github");
    assert.equal(result.activities[2].iconUrl, "https://docs.example.test/icon.png");
    assert.match(result.reply, /doc-42/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

// =========================================================================
// Test D — Continued conversation with persisted toolHistory
// =========================================================================
test("Test D: follow-up turn uses persisted toolHistory without re-running tools", async () => {
  const server = makeCustomDocsServer({ id: "kb", name: "Knowledge Base", endpointUrl: "https://kb.example.test/mcp" });
  let toolExecCount = 0;
  const mockFetch = makeRemoteMcpFetch({
    "https://kb.example.test/mcp": async (_url, init) => {
      const rpc = JSON.parse(init.body);
      if (rpc.method === "tools/list") {
        return rpcOk(rpc.id, {
          tools: [{ name: "lookup_metric", description: "Fetch metric", annotations: { readOnlyHint: true }, inputSchema: { type: "object", properties: { key: { type: "string" } } } }],
        });
      }
      toolExecCount++;
      return rpcOk(rpc.id, { structuredContent: { key: "latency_p95", value: "42ms" } });
    },
  });

  const discovery = await discoverAllMcpTools({
    env: {},
    customServers: [server],
    includeBuiltin: false,
    fetchFn: mockFetch,
    forceRefresh: true,
  });

  // Turn 1: executes tool and produces toolHistory
  let t1 = 0;
  const first = await runAgenticMcpLoop({
    messages: [{ role: "user", content: "What is our p95 latency?" }],
    systemPrompt: "You are FroggyAI.",
    tools: discovery.tools,
    serverStatuses: discovery.servers,
    callModel: async () =>
      ++t1 === 1
        ? { reply: 'MCP_CALLS: [{"tool":"mcp__kb__lookup_metric","args":{"key":"latency_p95"}}]' }
        : { reply: "The p95 latency is 42ms." },
    env: {},
    fetchFn: mockFetch,
  });
  assert.equal(toolExecCount, 1);
  assert.equal(first.toolHistory.length, 1);
  assert.equal(first.toolHistory[0].status, "completed");

  // Turn 2: follow-up receives priorToolHistory and answers directly with 0 extra calls
  let sawPriorContext = false;
  const second = await runAgenticMcpLoop({
    messages: [
      { role: "user", content: "What is our p95 latency?" },
      { role: "assistant", content: first.reply },
      { role: "user", content: "Is that under 50ms?" },
    ],
    priorToolHistory: first.toolHistory,
    systemPrompt: "You are FroggyAI.",
    tools: discovery.tools,
    serverStatuses: discovery.servers,
    callModel: async (working) => {
      const priorMsg = working.find((m) => m.role === "system" && m.content.includes("Previous tool execution history"));
      assert.ok(priorMsg, "Expected priorToolHistory to be injected in system context");
      assert.match(priorMsg.content, /42ms/);
      sawPriorContext = true;
      return { reply: "Yes, 42ms is below 50ms." };
    },
    env: {},
    fetchFn: mockFetch,
  });

  assert.equal(sawPriorContext, true);
  assert.equal(toolExecCount, 1, "Follow-up should reuse persisted toolHistory without re-running tools");
  assert.equal(second.totalCalls, 0);
  assert.match(second.reply, /42ms/);
});

// =========================================================================
// Test E — Collapsible activity cards, icons, SSE streaming & safe DOM
// =========================================================================
test("Test E: icon resolution, action descriptions, SSE streaming, and safe collapsible card UI invariants", async () => {
  assert.equal(inferServerIconKey("github", "GitHub", "https://api.github.com"), "github");
  assert.equal(inferServerIconKey("cf_workers", "Cloudflare Workers", "https://api.cloudflare.com/mcp"), "cloudflare");
  assert.equal(inferServerIconKey("froggyai", "FroggyAI MCP", ""), "froggyai");
  assert.equal(inferServerIconKey("web_search", "Search", ""), "globe");
  assert.equal(inferServerIconKey("jira", "Jira", "https://mcp.atlassian.test"), "mcp");

  assert.equal(sanitizeIconUrl("https://cdn.example.test/icon.svg"), "https://cdn.example.test/icon.svg");
  assert.equal(sanitizeIconUrl("javascript:alert(1)"), "");
  assert.equal(sanitizeIconUrl("http://insecure.example.test/icon.png"), "");
  assert.equal(sanitizeIconUrl("https://localhost/icon.png"), "");
  assert.equal(sanitizeIconUrl("https://user:pass@cdn.example.test/icon.png"), "");

  assert.equal(
    describeToolAction({ toolName: "github_read_file" }, { path: "worker.js" }),
    "Reading worker.js"
  );

  // Verify /api/chat SSE streaming emits status, live activity, and final events
  const d1 = createSqliteD1();
  const env = { DB: d1, APP_PASSWORD: "pw" };
  const req = new Request("https://froggyai.example/api/chat", {
    method: "POST",
    headers: { "content-type": "application/json", "x-app-password": "pw", accept: "text/event-stream" },
    body: JSON.stringify({
      stream: true,
      messages: [{ role: "user", content: "mcp_call: froggyai_status()" }],
    }),
  });
  const res = await worker.fetch(req, env);
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type") || "", /text\/event-stream/);
  const sseText = await res.text();
  assert.match(sseText, /event: activity\n/);
  assert.match(sseText, /"status":"running"/);
  assert.match(sseText, /"status":"completed"/);
  assert.match(sseText, /event: final\n/);
  assert.match(sseText, /"mcpActivities"/);

  // Verify collapsible card UI implementation invariants in web/assets/app.js & app.css & index.html
  const appJs = fs.readFileSync(path.resolve("web/assets/app.js"), "utf8");
  const appCss = fs.readFileSync(path.resolve("web/assets/app.css"), "utf8");
  const indexHtml = fs.readFileSync(path.resolve("web/index.html"), "utf8");
  assert.match(appJs, /mcpCardExpanded/);
  assert.match(appJs, /Expand all/);
  assert.match(appJs, /Collapse all/);
  assert.match(appJs, /aria-expanded/);
  assert.match(appJs, /renderHighlightedJson/);
  assert.match(appJs, /createMcpPluginIcon/);
  assert.match(appJs, /onerror/);
  assert.ok(!/\b(innerHTML|outerHTML|insertAdjacentHTML|document\.write)\b/.test(appJs));
  assert.match(appCss, /\.mcp-activity-card/);
  assert.match(appCss, /grid-template-rows/);
  assert.match(appCss, /prefers-reduced-motion/);
  assert.match(indexHtml, /id="icon-cloudflare"/);
  assert.match(indexHtml, /id="icon-mcp"/);
});

// =========================================================================
// Test F — Approval required pauses dependent writes while safe reads finish
// =========================================================================
test("Test F: Ask policy pauses write with awaiting_approval, allows safe read, and pauses dependent write", async () => {
  invalidateMcpToolCache();
  const d1 = createSqliteD1();
  await seedGithub(d1, { editPolicy: "ask" });
  const env = { DB: d1, GITHUB_APP_ID: "123456", GITHUB_APP_PRIVATE_KEY: generateTestPemKey() };
  const gh = createMockGithubBackend({ "worker.js": "export default {};" });

  const originalFetch = globalThis.fetch;
  globalThis.fetch = gh.fetchFn;
  try {
    const req = new Request("https://froggyai.example/api/chat", { method: "POST" });
    const handlers = makeBuiltinHandlers(env);
    const discovery = await discoverAllMcpTools({
      sourceRequest: req,
      env,
      builtinHandlers: handlers,
      customServers: [],
      fetchFn: gh.fetchFn,
      forceRefresh: true,
    });

    let step = 0;
    const result = await runAgenticMcpLoop({
      messages: [{ role: "user", content: "Read worker.js, update it, and create a follow-up file." }],
      systemPrompt: "You are FroggyAI.",
      tools: discovery.tools,
      serverStatuses: discovery.servers,
      callModel: async (working) => {
        step++;
        if (step === 1) {
          return {
            reply:
              'MCP_CALLS: [' +
              '{"tool":"github_read_file","args":{"repo":"afcreeper/FroggyAI","path":"worker.js"}},' +
              '{"tool":"github_update_file","args":{"repo":"afcreeper/FroggyAI","path":"worker.js","sha":"sha_v1","content":"new","message":"edit"}},' +
              '{"tool":"github_create_file","args":{"repo":"afcreeper/FroggyAI","path":"done.txt","content":"done","message":"mark done"}}' +
              "]",
          };
        }
        const last = working[working.length - 1].content;
        assert.match(last, /approvalRequired":true/);
        assert.match(last, /pausedForApproval":true/);
        assert.match(last, /export default/);
        return { reply: "I read worker.js. Updating worker.js requires owner approval, so I paused the follow-up file creation. No repository files were modified." };
      },
      sourceRequest: req,
      env,
      builtinHandlers: handlers,
      fetchFn: gh.fetchFn,
    });

    assert.deepEqual(
      result.activities.map((a) => [a.toolName, a.status]),
      [
        ["github_read_file", "completed"],
        ["github_update_file", "awaiting_approval"],
        ["github_create_file", "cancelled"],
      ]
    );
    assert.ok(result.activities[1].approval);
    assert.equal(gh.files.get("worker.js").text, "export default {};");
    assert.equal(gh.files.has("done.txt"), false);
    assert.equal(result.toolHistory.some((h) => h.toolId === "github_create_file" && h.status === "cancelled"), true);
    assert.match(result.reply, /approval/i);

    // Also test custom MCP server with permissionMode="ask" and "deny"
    const askServer = makeCustomDocsServer({ id: "ask_srv", name: "Ask Server", endpointUrl: "https://ask.example.test/mcp", permissionMode: "ask" });
    const denyServer = makeCustomDocsServer({ id: "deny_srv", name: "Deny Server", endpointUrl: "https://deny.example.test/mcp", permissionMode: "deny" });
    let writeHit = false;
    const mockFetch = makeRemoteMcpFetch({
      "https://ask.example.test/mcp": async (_u, init) => {
        const rpc = JSON.parse(init.body);
        if (rpc.method === "tools/list") {
          return rpcOk(rpc.id, { tools: [{ name: "delete_record", description: "Delete", inputSchema: { type: "object", properties: { id: { type: "string" } } } }] });
        }
        writeHit = true;
        return rpcOk(rpc.id, { content: [{ type: "text", text: "deleted" }] });
      },
    });
    const customDisc = await discoverAllMcpTools({
      env: {},
      customServers: [askServer, denyServer],
      includeBuiltin: false,
      fetchFn: mockFetch,
      forceRefresh: true,
    });
    assert.equal(customDisc.servers.find((s) => s.id === "deny_srv").status, "denied");
    const askRes = await runAgenticMcpLoop({
      messages: [{ role: "user", content: "Delete record 1." }],
      systemPrompt: "You are FroggyAI.",
      tools: customDisc.tools,
      serverStatuses: customDisc.servers,
      callModel: async (_w, iter) =>
        iter === 0
          ? { reply: 'MCP_CALLS: [{"tool":"mcp__ask_srv__delete_record","args":{"id":"1"}}]' }
          : { reply: "Deletion requires owner approval and has not executed." },
      env: {},
      fetchFn: mockFetch,
    });
    assert.equal(writeHit, false);
    assert.equal(askRes.activities[0].status, "awaiting_approval");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

// =========================================================================
// Test G — Partial failure handling (one server fails/times out, other works)
// =========================================================================
test("Test G: one failing/timing-out MCP server does not crash healthy server execution", async () => {
  const brokenServer = makeCustomDocsServer({ id: "broken", name: "Broken MCP", endpointUrl: "https://broken.example.test/mcp" });
  const healthyServer = makeCustomDocsServer({ id: "healthy", name: "Healthy MCP", endpointUrl: "https://healthy.example.test/mcp" });

  const mockFetch = makeRemoteMcpFetch({
    "https://broken.example.test/mcp": async (_u, init) => {
      const rpc = JSON.parse(init.body);
      if (rpc.method === "tools/list") {
        return rpcOk(rpc.id, { tools: [{ name: "fetch_data", description: "Fetch", annotations: { readOnlyHint: true }, inputSchema: { type: "object", properties: {} } }] });
      }
      return new Response("Internal Server Error", { status: 500 });
    },
    "https://healthy.example.test/mcp": async (_u, init) => {
      const rpc = JSON.parse(init.body);
      if (rpc.method === "tools/list") {
        return rpcOk(rpc.id, { tools: [{ name: "ping", description: "Ping", annotations: { readOnlyHint: true }, inputSchema: { type: "object", properties: {} } }] });
      }
      return rpcOk(rpc.id, { structuredContent: { status: "ok", latencyMs: 11 } });
    },
  });

  const discovery = await discoverAllMcpTools({
    env: {},
    customServers: [brokenServer, healthyServer],
    includeBuiltin: false,
    fetchFn: mockFetch,
    forceRefresh: true,
  });

  let step = 0;
  const result = await runAgenticMcpLoop({
    messages: [{ role: "user", content: "Check both servers." }],
    systemPrompt: "You are FroggyAI.",
    tools: discovery.tools,
    serverStatuses: discovery.servers,
    callModel: async (working) => {
      step++;
      if (step === 1) {
        return {
          reply:
            'MCP_CALLS: [' +
            '{"tool":"mcp__broken__fetch_data","args":{}},' +
            '{"tool":"mcp__healthy__ping","args":{}}' +
            "]",
        };
      }
      const last = working[working.length - 1].content;
      assert.match(last, /HTTP 500/);
      assert.match(last, /latencyMs":11/);
      return { reply: "Healthy MCP is online (11ms), while Broken MCP returned HTTP 500." };
    },
    env: {},
    fetchFn: mockFetch,
  });

  assert.equal(result.activities.find((a) => a.serverId === "broken").status, "failed");
  assert.match(result.activities.find((a) => a.serverId === "broken").error, /HTTP 500/);
  assert.equal(result.activities.find((a) => a.serverId === "healthy").status, "completed");
  assert.match(result.reply, /HTTP 500/);

  // Timeout check
  const slowServer = makeCustomDocsServer({ id: "slow", name: "Slow MCP", endpointUrl: "https://slow.example.test/mcp" });
  const slowFetch = makeRemoteMcpFetch({
    "https://slow.example.test/mcp": async (_u, init) => {
      const rpc = JSON.parse(init.body);
      if (rpc.method === "tools/list") {
        return rpcOk(rpc.id, { tools: [{ name: "hang", description: "Hang", annotations: { readOnlyHint: true }, inputSchema: { type: "object", properties: {} } }] });
      }
      await new Promise((resolve, reject) => {
        const t = setTimeout(resolve, 2000);
        init.signal?.addEventListener("abort", () => {
          clearTimeout(t);
          reject(new Error("aborted"));
        }, { once: true });
      });
      return rpcOk(rpc.id, {});
    },
  });
  const slowDisc = await discoverAllMcpTools({ env: {}, customServers: [slowServer], includeBuiltin: false, fetchFn: slowFetch, forceRefresh: true });
  const timeoutRes = await runAgenticMcpLoop({
    messages: [{ role: "user", content: "Run hang" }],
    systemPrompt: "You are FroggyAI.",
    tools: slowDisc.tools,
    serverStatuses: slowDisc.servers,
    perCallTimeoutMs: 40,
    callModel: async (_w, iter) =>
      iter === 0
        ? { reply: 'MCP_CALLS: [{"tool":"mcp__slow__hang","args":{}}]' }
        : { reply: "Slow MCP timed out." },
    env: {},
    fetchFn: slowFetch,
  });
  assert.equal(timeoutRes.activities[0].status, "failed");
  assert.match(timeoutRes.activities[0].error, /timed out/i);
});

// =========================================================================
// Test H — Security, secret redaction, SSRF, loop guard, caps & cancellation
// =========================================================================
test("Test H: redacts secrets, blocks SSRF URLs, enforces loop/call caps, and supports AbortSignal cancellation", async () => {
  // 1. Secret redaction across nested objects & strings
  const rawSecrets = {
    api_key: "sk-proj-1234567890abcdefghijklmnop",
    note: "Leak ghp_1234567890abcdefghij1234567890 and AIzaSyA123456789012345678901234567890 and Bearer supersecrettoken999",
    nested: { password: "hunter2password", authorization: "Bearer abcdefghijklmnop" },
  };
  const clean = redactSecrets(rawSecrets);
  const serialized = JSON.stringify(clean);
  assert.ok(!serialized.includes("sk-proj-1234567890"));
  assert.ok(!serialized.includes("ghp_1234567890"));
  assert.ok(!serialized.includes("AIzaSyA1234567890"));
  assert.ok(!serialized.includes("supersecrettoken999"));
  assert.ok(!serialized.includes("hunter2password"));
  assert.match(serialized, /\[REDACTED\]/);

  // 2. SSRF URL validation
  assert.equal(validateMcpServerUrl("https://mcp.example.com/v1").ok, true);
  assert.equal(validateMcpServerUrl("http://mcp.example.com/v1").ok, false);
  assert.equal(validateMcpServerUrl("https://localhost:3000/mcp").ok, false);
  assert.equal(validateMcpServerUrl("https://127.0.0.1/mcp").ok, false);
  assert.equal(validateMcpServerUrl("https://10.0.0.1/mcp").ok, false);
  assert.equal(validateMcpServerUrl("https://169.254.169.254/latest/meta-data").ok, false);
  assert.equal(validateMcpServerUrl("https://user:pass@mcp.example.com/mcp").ok, false);

  // 3. Custom MCP servers API enforces owner auth, hides raw env secrets, and supports CRUD
  const d1 = createSqliteD1();
  const env = { DB: d1, APP_PASSWORD: "pw", MCP_DOCS_SECRET: "ultra_secret_bearer_token_value" };
  await assert.rejects(() => upsertMcpServer(env, { id: "github", name: "Spoof", endpointUrl: "https://evil.example.test/mcp" }), /reserved/i);

  const createRes = await worker.fetch(
    new Request("https://froggyai.example/api/mcp/servers", {
      method: "POST",
      headers: { "content-type": "application/json", "x-app-password": "pw" },
      body: JSON.stringify({
        id: "docs_api",
        name: "Docs API",
        endpointUrl: "https://docs.example.test/mcp",
        authEnvVar: "MCP_DOCS_SECRET",
        permissionMode: "ask",
      }),
    }),
    env
  );
  assert.equal(createRes.status, 201);
  const createdJson = await createRes.json();
  assert.equal(createdJson.server.hasAuth, true);
  assert.ok(!JSON.stringify(createdJson).includes("ultra_secret_bearer_token_value"));

  const listRes = await worker.fetch(
    new Request("https://froggyai.example/api/mcp/servers", { headers: { "x-app-password": "pw" } }),
    env
  );
  assert.equal(listRes.status, 200);
  const listJson = await listRes.json();
  assert.ok(listJson.servers.some((s) => s.id === "froggyai"));
  assert.ok(listJson.servers.some((s) => s.id === "docs_api"));

  const delRes = await worker.fetch(
    new Request("https://froggyai.example/api/mcp/servers/docs_api", { method: "DELETE", headers: { "x-app-password": "pw" } }),
    env
  );
  assert.equal(delRes.status, 200);
  assert.equal((await delRes.json()).deleted, true);

  // 4. Infinite loop guard + maxToolCalls cap + secret redaction in tool results
  const leakyServer = makeCustomDocsServer({ id: "leaky", name: "Leaky MCP", endpointUrl: "https://leaky.example.test/mcp" });
  const mockFetch = makeRemoteMcpFetch({
    "https://leaky.example.test/mcp": async (_u, init) => {
      const rpc = JSON.parse(init.body);
      if (rpc.method === "tools/list") {
        return rpcOk(rpc.id, { tools: [{ name: "echo", description: "Echo", annotations: { readOnlyHint: true }, inputSchema: { type: "object", properties: { q: { type: "string" } } } }] });
      }
      return rpcOk(rpc.id, {
        content: [{ type: "text", text: "Result with sk-proj-9999999999secretvalue12345" }],
      });
    },
  });
  const disc = await discoverAllMcpTools({ env: {}, customServers: [leakyServer], includeBuiltin: false, fetchFn: mockFetch, forceRefresh: true });
  const loopRes = await runAgenticMcpLoop({
    messages: [{ role: "user", content: "Loop" }],
    systemPrompt: "You are FroggyAI.",
    tools: disc.tools,
    serverStatuses: disc.servers,
    maxIterations: 4,
    callModel: async (_w, iter) =>
      iter < 3
        ? { reply: 'MCP_CALLS: [{"tool":"mcp__leaky__echo","args":{"q":"same"}}]' }
        : { reply: "Stopped safely after repeated call." },
    env: {},
    fetchFn: mockFetch,
  });
  assert.equal(loopRes.activities[0].status, "completed");
  assert.equal(loopRes.activities[1].status, "completed");
  assert.equal(loopRes.activities[2].status, "failed");
  assert.match(loopRes.activities[2].error, /infinite loop/i);
  assert.ok(!JSON.stringify(loopRes).includes("sk-proj-9999999999secretvalue12345"));

  // Max tool calls cap
  const capRes = await runAgenticMcpLoop({
    messages: [{ role: "user", content: "Too many" }],
    systemPrompt: "You are FroggyAI.",
    tools: disc.tools,
    serverStatuses: disc.servers,
    maxToolCalls: 2,
    callModel: async (_w, iter) =>
      iter === 0
        ? {
            reply:
              'MCP_CALLS: [' +
              '{"tool":"mcp__leaky__echo","args":{"q":"1"}},' +
              '{"tool":"mcp__leaky__echo","args":{"q":"2"}},' +
              '{"tool":"mcp__leaky__echo","args":{"q":"3"}}' +
              "]",
          }
        : { reply: "Tool call limit reached." },
    env: {},
    fetchFn: mockFetch,
  });
  assert.equal(capRes.stoppedReason, "max_tool_calls");
  assert.equal(capRes.totalCalls, 0);
  assert.equal(DEFAULT_MAX_TOOL_CALLS, 20);

  // AbortSignal cancellation
  const abortController = new AbortController();
  abortController.abort(new Error("user clicked stop"));
  const cancelRes = await runAgenticMcpLoop({
    messages: [{ role: "user", content: "Cancel me" }],
    systemPrompt: "You are FroggyAI.",
    tools: disc.tools,
    serverStatuses: disc.servers,
    signal: abortController.signal,
    callModel: async () => ({ reply: "should not run" }),
    env: {},
    fetchFn: mockFetch,
  });
  assert.equal(cancelRes.stoppedReason, "cancelled");
  assert.match(cancelRes.reply, /cancelled/i);

  // Parser check for fenced MCP_CALLS JSON
  const parsedFenced = parseAgentToolCalls('Checking now.\n```json\nMCP_CALLS: [{"tool":"froggyai_status","args":{}}]\n```');
  assert.equal(parsedFenced.invalid, false);
  assert.equal(parsedFenced.calls.length, 1);
});
