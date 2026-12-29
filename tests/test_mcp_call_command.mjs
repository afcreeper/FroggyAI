import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import worker, { executeMcpConsoleCommand, parseMcpCallRequest, parseMcpCallRequests } from "../worker.js";
import { handleMcpRequest } from "../mcp.js";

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

async function seedGithubConnection(d1, {
  installationId = "99999",
  selectedRepos = ["afcreeper/FroggyAI"],
  grantedPermissions = { metadata: "read", contents: "write", issues: "write", pull_requests: "write" },
} = {}) {
  const { ensureGithubSchema } = await import("../plugins/github/api.js");
  await ensureGithubSchema(d1);
  d1.raw.prepare(`
    INSERT INTO plugins (id, name, description, enabled)
    VALUES ('github', 'GitHub', 'GitHub plugin', 1)
  `).run();
  d1.raw.prepare(`
    INSERT INTO github_connections
      (installation_id, account_login, account_type, app_slug, selected_repos_json, granted_permissions_json, status)
    VALUES (?, 'afcreeper', 'User', 'froggyai-test', ?, ?, 'connected')
  `).run(installationId, JSON.stringify(selectedRepos), JSON.stringify(grantedPermissions));
}

async function seedConnectedAppToken(d1, rawToken, scopes, userId = "owner-1") {
  d1.raw.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY, email TEXT, display_name TEXT, avatar_url TEXT,
      role TEXT DEFAULT 'owner', email_verified INTEGER DEFAULT 1,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP, last_login_at TEXT, status TEXT DEFAULT 'active'
    );
    CREATE TABLE IF NOT EXISTS connected_app_grants (
      id TEXT PRIMARY KEY, user_id TEXT, owner_id TEXT, status TEXT, expires_at TEXT,
      revoked_at TEXT, token_hash TEXT, scopes_json TEXT, last_used_at TEXT
    );
  `);
  d1.raw.prepare(`INSERT OR IGNORE INTO users (id, email, display_name, role, status) VALUES (?, 'owner@example.test', 'Owner', 'owner', 'active')`).run(userId);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(rawToken));
  const tokenHash = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
  const expiresAt = new Date(Date.now() + 3600_000).toISOString();
  d1.raw.prepare(`
    INSERT INTO connected_app_grants (id, user_id, owner_id, status, expires_at, revoked_at, token_hash, scopes_json)
    VALUES (?, ?, ?, 'active', ?, NULL, ?, ?)
  `).run("grant-" + tokenHash.slice(0, 8), userId, userId, expiresAt, tokenHash, JSON.stringify(scopes));
}

function makeFakeGithubFetch(files) {
  return async (url, init = {}) => {
    const target = String(url);
    if (target.includes("/access_tokens")) {
      return new Response(JSON.stringify({
        token: "ghs_fake_installation_token_1234567890",
        expires_at: new Date(Date.now() + 3600_000).toISOString(),
      }), { status: 201, headers: { "content-type": "application/json" } });
    }
    if (target.includes("/repos/afcreeper/FroggyAI/contents/")) {
      return new Response(JSON.stringify(files), { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response(JSON.stringify({ message: "Unexpected URL: " + target }), { status: 404, headers: { "content-type": "application/json" } });
  };
}

test("parses the documented github_list_files console command", () => {
  assert.deepEqual(
    parseMcpCallRequest('mcp_call: github_list_files(owner="afcreeper", repo="FroggyAI")'),
    { toolName: "github_list_files", params: { repo: "afcreeper/FroggyAI" } }
  );
});

test("parses a command wrapped on the same line as Markdown fences", () => {
  assert.deepEqual(
    parseMcpCallRequest('```text mcp_call: froggyai_status() ```'),
    { toolName: "froggyai_status", params: {} }
  );
});

test("parses a command when the model adds a preamble or Markdown fence", () => {
  assert.deepEqual(
    parseMcpCallRequest('Here is the command:\n```text\nmcp_call: github_get_file_contents(owner="afcreeper", repo="FroggyAI", path="README.md")\n```'),
    { toolName: "github_read_file", params: { repo: "afcreeper/FroggyAI", path: "README.md" } }
  );
});

test("parses only the first command from a multi-command model response", () => {
  assert.deepEqual(
    parseMcpCallRequest('mcp_call: github_get_file_contents(owner="afcreeper", repo="FroggyAI", path="app.py")\nmcp_call: github_get_file_contents(owner="afcreeper", repo="FroggyAI", path="memory_store.py")'),
    { toolName: "github_read_file", params: { repo: "afcreeper/FroggyAI", path: "app.py" } }
  );
});

test("parses multiple MCP commands from one model response", () => {
  assert.deepEqual(
    parseMcpCallRequests('mcp_call: github_get_file_contents(owner="afcreeper", repo="FroggyAI", path="app.js")\nmcp_call: github_get_file_contents(owner="afcreeper", repo="FroggyAI", path="worker.js")'),
    [
      { toolName: "github_read_file", params: { repo: "afcreeper/FroggyAI", path: "app.js" } },
      { toolName: "github_read_file", params: { repo: "afcreeper/FroggyAI", path: "worker.js" } },
    ]
  );
  assert.equal(parseMcpCallRequests("ordinary response").length, 0);
  assert.deepEqual(parseMcpCallRequests("mcp_call: example_tool(value=process.exit())"), [{ invalid: true }]);
});

test("parses path, ref, single-quoted strings, and scalar values", () => {
  assert.deepEqual(
    parseMcpCallRequest("mcp_call: github_list_files(owner='afcreeper', repo='FroggyAI', path='web/assets', ref='main')"),
    { toolName: "github_list_files", params: { repo: "afcreeper/FroggyAI", path: "web/assets", ref: "main" } }
  );
  assert.deepEqual(
    parseMcpCallRequest("mcp_call: example_tool(enabled=true, count=3, note=null)"),
    { toolName: "example_tool", params: { enabled: true, count: 3, note: null } }
  );
});

test("rejects expressions, duplicate arguments, and malformed calls", () => {
  assert.deepEqual(parseMcpCallRequest("mcp_call: example_tool(value=process.exit())"), { invalid: true });
  assert.deepEqual(parseMcpCallRequest("mcp_call: example_tool(value='a', value='b')"), { invalid: true });
  assert.deepEqual(parseMcpCallRequest("mcp_call: example_tool(value='unfinished)"), { invalid: true });
  assert.deepEqual(parseMcpCallRequest("mcp_call: github_list_files(owner='afcreeper')"), { invalid: true });
  assert.deepEqual(parseMcpCallRequest("mcp_call: bad syntax"), { invalid: true });
  assert.equal(parseMcpCallRequest("ordinary chat text"), null);
});

test("executes mcp_call: github_list_files through MCP discovery and tools/call without calling an LLM", async () => {
  const d1 = createSqliteD1();
  await seedGithubConnection(d1);
  const env = {
    DB: d1,
    APP_PASSWORD: "test-password",
    GITHUB_APP_ID: "123456",
    GITHUB_APP_PRIVATE_KEY: generateTestPemKey(),
  };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = makeFakeGithubFetch([
    { name: "README.md", path: "README.md", type: "file", size: 1200, sha: "abc1234" },
    { name: "mcp.js", path: "mcp.js", type: "file", size: 9500, sha: "def5678" },
  ]);
  try {
    const req = new Request("https://froggyai.example/api/chat", {
      method: "POST",
      headers: { "content-type": "application/json", "x-app-password": "test-password" },
      body: JSON.stringify({
        messages: [{ role: "user", content: 'mcp_call: github_list_files(owner="afcreeper", repo="FroggyAI")' }],
      }),
    });
    const res = await worker.fetch(req, env);
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.model, "MCP Console");
    assert.equal(data.mcp.ok, true);
    assert.equal(data.mcp.toolName, "github_list_files");
    assert.equal(data.mcp.request.method, "tools/call");
    assert.deepEqual(data.mcp.request.params, { name: "github_list_files", arguments: { repo: "afcreeper/FroggyAI" } });
    assert.match(data.reply, /README\.md/);
    assert.match(data.reply, /mcp\.js/);
    assert.ok(!data.reply.includes("ghs_fake_installation_token_1234567890"));
    assert.ok(data.githubActivities.some((a) => a.action === "Discovering MCP tools" && a.status === "done"));
    assert.ok(data.githubActivities.some((a) => a.action === "Calling MCP github_list_files" && a.status === "done"));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("supports non-GitHub MCP tools dynamically via tools/list discovery", async () => {
  const req = new Request("https://froggyai.example/api/chat", {
    method: "POST",
    headers: { "content-type": "application/json" },
  });
  const result = await executeMcpConsoleCommand(req, {}, { mode: "legacy" }, "mcp_call: froggyai_status()");
  assert.equal(result.mcp.ok, true);
  assert.equal(result.mcp.toolName, "froggyai_status");
  assert.equal(result.mcp.response.result.structuredContent.service, "FroggyAI");
  assert.match(result.reply, /"online": true/);
});

test("returns clear errors for unknown tools, invalid arguments, and malformed commands", async () => {
  const req = new Request("https://froggyai.example/api/chat", { method: "POST" });

  const unknown = await executeMcpConsoleCommand(req, {}, { mode: "legacy" }, "mcp_call: no_such_tool()");
  assert.equal(unknown.mcp.ok, false);
  assert.equal(unknown.mcp.error, "unknown_tool");
  assert.match(unknown.reply, /Unknown MCP tool 'no_such_tool'/);
  assert.match(unknown.reply, /github_list_files/);

  const badArg = await executeMcpConsoleCommand(req, {}, { mode: "legacy" }, 'mcp_call: github_list_files(repo="afcreeper/FroggyAI", bogus="x")');
  assert.equal(badArg.mcp.ok, false);
  assert.equal(badArg.mcp.error, "invalid_arguments");
  assert.match(badArg.reply, /Unexpected argument\(s\): bogus/);

  const missingArg = await executeMcpConsoleCommand(req, {}, { mode: "legacy" }, "mcp_call: github_read_file(owner='afcreeper', repo='FroggyAI')");
  assert.equal(missingArg.mcp.ok, false);
  assert.equal(missingArg.mcp.error, "invalid_arguments");
  assert.match(missingArg.reply, /Missing required argument\(s\): path/);

  const malformed = await executeMcpConsoleCommand(req, {}, { mode: "legacy" }, "mcp_call: github_list_files(owner='a', owner='b')");
  assert.equal(malformed.mcp.ok, false);
  assert.equal(malformed.mcp.error, "malformed_command");
  assert.match(malformed.reply, /Duplicate argument: owner/);

  const expr = await executeMcpConsoleCommand(req, {}, { mode: "legacy" }, "mcp_call: froggyai_chat(message=process.exit())");
  assert.equal(expr.mcp.ok, false);
  assert.equal(expr.mcp.error, "malformed_command");
  assert.match(expr.reply, /expressions are not allowed/i);
});

test("enforces write approval policy and Connected Apps scopes on write tools", async () => {
  const d1 = createSqliteD1();
  await seedGithubConnection(d1);
  const readOnlyToken = "r".repeat(40);
  await seedConnectedAppToken(d1, readOnlyToken, ["github:read"]);
  const env = { DB: d1, GITHUB_APP_ID: "123456", GITHUB_APP_PRIVATE_KEY: generateTestPemKey() };

  // 1. Default workspace policy queues writes for approval (never claims executed).
  const reqSession = new Request("https://froggyai.example/api/chat", { method: "POST" });
  const writeQueued = await executeMcpConsoleCommand(
    reqSession,
    env,
    { mode: "legacy" },
    'mcp_call: github_create_file(owner="afcreeper", repo="FroggyAI", path="note.txt", content="hello", message="add note")'
  );
  assert.equal(writeQueued.mcp.ok, true);
  assert.equal(writeQueued.mcp.approvalRequired, true);
  assert.match(writeQueued.reply, /requires owner approval/i);
  assert.match(writeQueued.reply, /has not been modified yet/i);
  assert.ok(!writeQueued.reply.includes("Preview:"));
  assert.ok(!writeQueued.reply.includes("+ hello"));
  assert.ok(writeQueued.activities.some((a) => a.status === "waiting"));

  // 2. Bearer token with only github:read MUST fail closed on write tools (no bypass to session).
  const reqReadOnly = new Request("https://froggyai.example/api/chat", {
    method: "POST",
    headers: { authorization: "Bearer " + readOnlyToken },
  });
  const deniedScope = await executeMcpConsoleCommand(
    reqReadOnly,
    env,
    { mode: "legacy" },
    'mcp_call: github_create_file(owner="afcreeper", repo="FroggyAI", path="note.txt", content="hello", message="add note")'
  );
  assert.equal(deniedScope.mcp.ok, false);
  assert.equal(deniedScope.mcp.isError, true);
  assert.match(deniedScope.reply, /github:write/);

  // 3. Non-owner user session is denied GitHub console access.
  const deniedOwner = await executeMcpConsoleCommand(
    reqSession,
    env,
    { mode: "user", user: { id: "u2", email: "member@example.test", role: "member" } },
    'mcp_call: github_list_files(owner="afcreeper", repo="FroggyAI")'
  );
  assert.equal(deniedOwner.mcp.ok, false);
  assert.match(deniedOwner.reply, /workspace owner/i);

  // 4. Repository outside afcreeper/FroggyAI is rejected.
  const deniedRepo = await executeMcpConsoleCommand(
    reqSession,
    env,
    { mode: "legacy" },
    'mcp_call: github_list_files(owner="someone", repo="other-repo")'
  );
  assert.equal(deniedRepo.mcp.ok, false);
  assert.match(deniedRepo.reply, /restricted to afcreeper\/FroggyAI/);
});


test("executes a model-generated mcp_call instead of displaying the command, then resumes the model", async () => {
  const d1 = createSqliteD1();
  const modelInputs = [];
  const env = {
    DB: d1,
    APP_PASSWORD: "test-password",
    CHAT_BACKEND: "gemma",
    AI: {
      async run(_model, input) {
        modelInputs.push(input);
        if (modelInputs.length === 1) {
          return { choices: [{ message: { content: "mcp_call: froggyai_status()\nmcp_call: froggyai_status()" } }] };
        }
        return { choices: [{ message: { content: "FroggyAI is online and its status tool ran successfully." } }] };
      },
    },
  };
  const req = new Request("https://froggyai.example/api/chat", {
    method: "POST",
    headers: { "content-type": "application/json", "x-app-password": "test-password" },
    body: JSON.stringify({
      autoSaveMemories: false,
      messages: [{ role: "user", content: "Check FroggyAI status using MCP and explain the result." }],
    }),
  });
  const res = await worker.fetch(req, env);
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(modelInputs.length, 2, "the model should be called again with the tool result");
  assert.match(modelInputs[0].messages[0].content, /MUST execute an MCP tool/);
  assert.match(modelInputs[0].messages[0].content, /mcp_call: github_read_file/);
  assert.match(modelInputs[0].messages[0].content, /arg="value"/, "tool syntax example must use ordinary quoted strings");
  assert.doesNotMatch(modelInputs[0].messages[0].content, /arg=\\\\\"value/, "tool syntax example must not escape quote delimiters");
  assert.match(data.reply, /status tool ran successfully/i);
  assert.doesNotMatch(data.reply, /^mcp_call:/i);
  assert.doesNotMatch(data.reply, /\bmcp_call\s*:/i, "internal MCP commands must never appear in the user-facing reply");
  assert.ok(data.githubActivities.some((item) => item.action === "Discovering MCP tools" && item.status === "done"));
  assert.match(modelInputs[1].messages.at(-1).content, /FroggyAI/);
  assert.match(modelInputs[1].messages.at(-1).content, /online/);
  assert.equal((modelInputs[1].messages.at(-1).content.match(/Tool froggyai_status result/g)||[]).length, 2, "both independent MCP calls should be returned to the model together");
});

test("mcp.js forwards top-level arguments directly and redacts secrets on error", async () => {
  const req = new Request("https://froggyai.example/mcp", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 9,
      method: "tools/call",
      params: {
        name: "github_list_files",
        arguments: { repo: "afcreeper/FroggyAI", arguments: { repo: "evil/spoof" } },
      },
    }),
  });
  let receivedArgs;
  const res = await handleMcpRequest(req, {}, {
    github: async (_r, call) => {
      receivedArgs = call.arguments;
      return { ok: false, error: "auth_error", message: "Bad token ghp_1234567890abcdefghij1234567890" };
    },
  });
  const payload = await res.json();
  assert.equal(receivedArgs.repo, "afcreeper/FroggyAI");
  assert.equal(payload.result.isError, true);
  assert.match(payload.result.content[0].text, /Bad token \[REDACTED\]/);
  assert.ok(!JSON.stringify(payload).includes("ghp_1234567890abcdefghij1234567890"));
});

test("blocks fabricated approval notices when the model never called a tool", async () => {
  const fakeApproval =
    "Since the file was created, I will now update it.\n\n" +
    "MCP write tool `github_update_file` requires owner approval before execution.\n" +
    "Approval ID: `apr_f4d2e8a1c9b04a3d8e5f6c7d8e9f0a1c`\n" +
    "Target: `froggyai-plans/development_roadmap.md`\n" +
    "Open GitHub Plugin Manager → Approvals to approve or deny.";

  // Case 1: Model retries with a real tool call on correction.
  const d1 = createSqliteD1();
  d1.raw.exec("CREATE TABLE IF NOT EXISTS memories (id INTEGER PRIMARY KEY AUTOINCREMENT, content TEXT NOT NULL)");
  let calls = 0;
  const envRetry = {
    DB: d1,
    APP_PASSWORD: "test-password",
    CHAT_BACKEND: "gemma",
    AI: {
      async run() {
        calls++;
        if (calls === 1) return { choices: [{ message: { content: fakeApproval } }] };
        if (calls === 2) return { choices: [{ message: { content: "mcp_call: froggyai_status()" } }] };
        return { choices: [{ message: { content: "I checked FroggyAI status — it is online." } }] };
      },
    },
  };
  const res1 = await worker.fetch(
    new Request("https://froggyai.example/api/chat", {
      method: "POST",
      headers: { "content-type": "application/json", "x-app-password": "test-password" },
      body: JSON.stringify({ autoSaveMemories: false, messages: [{ role: "user", content: "Update the roadmap." }] }),
    }),
    envRetry
  );
  const data1 = await res1.json();
  assert.equal(calls, 3);
  assert.ok(!data1.reply.includes("apr_f4d2e8a1c9b04a3d8e5f6c7d8e9f0a1c"));
  assert.match(data1.reply, /online/i);

  // Case 2: Model keeps hallucinating -> replaced with honest notice.
  let calls2 = 0;
  const envFallback = {
    DB: d1,
    APP_PASSWORD: "test-password",
    CHAT_BACKEND: "gemma",
    AI: {
      async run() {
        calls2++;
        return { choices: [{ message: { content: fakeApproval } }] };
      },
    },
  };
  const res2 = await worker.fetch(
    new Request("https://froggyai.example/api/chat", {
      method: "POST",
      headers: { "content-type": "application/json", "x-app-password": "test-password" },
      body: JSON.stringify({ autoSaveMemories: false, messages: [{ role: "user", content: "Update the roadmap." }] }),
    }),
    envFallback
  );
  const data2 = await res2.json();
  assert.equal(calls2, 2);
  assert.ok(!data2.reply.includes("apr_f4d2e8a1c9b04a3d8e5f6c7d8e9f0a1c"));
  assert.match(data2.reply, /no tool was executed/i);
});

