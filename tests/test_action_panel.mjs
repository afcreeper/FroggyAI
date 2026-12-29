import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import worker, { executeMcpConsoleCommand } from "../worker.js";
import { ensureGithubSchema } from "../plugins/github/api.js";

function createSqliteD1() {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE IF NOT EXISTS memories (id INTEGER PRIMARY KEY AUTOINCREMENT, content TEXT NOT NULL)");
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

function parseSseFrames(text) {
  const frames = [];
  for (const block of String(text || "").split(/\r?\n\r?\n/)) {
    if (!block.trim()) continue;
    let event = "message";
    const dataLines = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
    }
    if (!dataLines.length) continue;
    frames.push({ event, data: JSON.parse(dataLines.join("\n")) });
  }
  return frames;
}

function generateTestPemKey() {
  const { privateKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  return privateKey.export({ type: "pkcs8", format: "pem" });
}

test("SSE /api/chat streams live running -> done Action Panel events with stable IDs and durations", async () => {
  const d1 = createSqliteD1();
  let modelCall = 0;
  const env = {
    DB: d1,
    APP_PASSWORD: "pw",
    CHAT_BACKEND: "gemma",
    AI: {
      async run() {
        modelCall++;
        if (modelCall === 1) {
          return { choices: [{ message: { content: "mcp_call: froggyai_status()" } }] };
        }
        return { choices: [{ message: { content: "FroggyAI is online and healthy." } }] };
      },
    },
  };

  const req = new Request("https://froggyai.example/api/chat", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-app-password": "pw",
      accept: "text/event-stream",
    },
    body: JSON.stringify({
      stream: true,
      autoSaveMemories: false,
      messages: [{ role: "user", content: "Check FroggyAI status." }],
    }),
  });

  const res = await worker.fetch(req, env);
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type") || "", /text\/event-stream/);
  const frames = parseSseFrames(await res.text());

  const activityFrames = frames.filter((f) => f.event === "activity").map((f) => f.data);
  const statusFrames = frames.filter((f) => f.event === "status").map((f) => f.data.text);
  const finalFrame = frames.find((f) => f.event === "final");

  assert.ok(statusFrames.length >= 2, "Expected live status updates");
  assert.ok(activityFrames.some((a) => a.status === "running"), "Expected running event before completion");
  assert.ok(activityFrames.some((a) => a.status === "done"), "Expected done event on completion");

  const statusCallEvents = activityFrames.filter((a) => a.tool === "froggyai_status");
  assert.equal(statusCallEvents.length, 2, "Expected running and done updates for the tool call");
  assert.equal(statusCallEvents[0].id, statusCallEvents[1].id, "Tool call must reuse the same stable ID");
  assert.equal(statusCallEvents[0].status, "running");
  assert.equal(statusCallEvents[1].status, "done");
  assert.equal(typeof statusCallEvents[1].durationMs, "number");

  assert.ok(finalFrame);
  assert.match(finalFrame.data.reply, /online/i);
  assert.ok(Array.isArray(finalFrame.data.githubActivities));
  assert.ok(finalFrame.data.githubActivities.length >= 2);
  assert.ok(finalFrame.data.githubActivities.every((a) => ["running", "done", "error", "waiting"].includes(a.status)));
  assert.ok(finalFrame.data.githubActivities.every((a) => typeof a.id === "string" && a.id.length > 0));
});

test("Multiple parallel read-only tool calls emit distinct stable activity IDs and all complete", async () => {
  const d1 = createSqliteD1();
  let modelCall = 0;
  const env = {
    DB: d1,
    APP_PASSWORD: "pw",
    CHAT_BACKEND: "gemma",
    AI: {
      async run() {
        modelCall++;
        if (modelCall === 1) {
          return {
            choices: [
              {
                message: {
                  content: "mcp_call: froggyai_status()\nmcp_call: froggyai_status()",
                },
              },
            ],
          };
        }
        return { choices: [{ message: { content: "Both status checks completed." } }] };
      },
    },
  };

  const res = await worker.fetch(
    new Request("https://froggyai.example/api/chat", {
      method: "POST",
      headers: { "content-type": "application/json", "x-app-password": "pw", accept: "text/event-stream" },
      body: JSON.stringify({
        stream: true,
        autoSaveMemories: false,
        messages: [{ role: "user", content: "Run two status checks." }],
      }),
    }),
    env
  );

  const frames = parseSseFrames(await res.text());
  const final = frames.find((f) => f.event === "final").data;
  const statusCalls = final.githubActivities.filter((a) => a.tool === "froggyai_status");
  assert.equal(statusCalls.length, 2, "Both parallel tool calls must appear independently");
  assert.notEqual(statusCalls[0].id, statusCalls[1].id, "Parallel calls must not collide on IDs");
  assert.ok(statusCalls.every((a) => a.status === "done"));
});

test("Failed tool calls and thrown errors transition cleanly to error status with secret redaction", async () => {
  const d1 = createSqliteD1();
  let modelCall = 0;
  const env = {
    DB: d1,
    APP_PASSWORD: "pw",
    CHAT_BACKEND: "gemma",
    AI: {
      async run() {
        modelCall++;
        if (modelCall === 1) {
          return { choices: [{ message: { content: "mcp_call: nonexistent_tool()" } }] };
        }
        return { choices: [{ message: { content: "That tool does not exist, so nothing ran." } }] };
      },
    },
  };

  const res = await worker.fetch(
    new Request("https://froggyai.example/api/chat", {
      method: "POST",
      headers: { "content-type": "application/json", "x-app-password": "pw", accept: "text/event-stream" },
      body: JSON.stringify({
        stream: true,
        autoSaveMemories: false,
        messages: [{ role: "user", content: "Run unknown tool." }],
      }),
    }),
    env
  );
  const frames = parseSseFrames(await res.text());
  const final = frames.find((f) => f.event === "final").data;
  assert.ok(final.githubActivities.some((a) => a.status === "error" && /Unknown MCP tool/i.test(a.action)));

  // Also test thrown runtime error during executeMcpConsoleCommand
  const live = [];
  const leakedSecret = "ghp_1234567890abcdefghij1234567890";
  await ensureGithubSchema(d1);
  d1.raw.prepare("INSERT OR REPLACE INTO plugins (id, name, description, enabled) VALUES ('github', 'GitHub', 'GitHub', 1)").run();
  d1.raw.prepare(
    "INSERT OR REPLACE INTO github_connections (installation_id, account_login, account_type, app_slug, selected_repos_json, granted_permissions_json, status) VALUES ('1', 'afcreeper', 'User', 'app', ?, ?, 'connected')"
  ).run(JSON.stringify(["afcreeper/FroggyAI"]), JSON.stringify({ metadata: "read", contents: "read" }));

  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    throw new Error("Upstream boom " + leakedSecret);
  };
  try {
    const failedEnv = { DB: d1, GITHUB_APP_ID: "123", GITHUB_APP_PRIVATE_KEY: generateTestPemKey() };
    const result = await executeMcpConsoleCommand(
      new Request("https://froggyai.example/api/chat", { method: "POST" }),
      failedEnv,
      { mode: "legacy" },
      'mcp_call: github_list_files(owner="afcreeper", repo="FroggyAI")',
      { idPrefix: "errtest", onActivity: (a) => live.push(a) }
    );
    assert.equal(result.mcp.ok, false);
    assert.ok(result.activities.some((a) => a.status === "error"));
    assert.ok(!result.activities.some((a) => a.status === "running"), "No activity may remain stuck running");
    assert.ok(!JSON.stringify(result).includes(leakedSecret), "Secrets must be redacted in activity details");
    assert.ok(live.some((a) => a.status === "error"));
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("Explicit Deny policy blocks tool execution and logs error without manual approval", async () => {
  const d1 = createSqliteD1();
  await ensureGithubSchema(d1);
  d1.raw.prepare("INSERT OR REPLACE INTO plugins (id, name, description, enabled) VALUES ('github', 'GitHub', 'GitHub', 1)").run();
  d1.raw.prepare(
    "INSERT OR REPLACE INTO github_connections (installation_id, account_login, account_type, app_slug, selected_repos_json, granted_permissions_json, status) VALUES ('1', 'afcreeper', 'User', 'app', ?, ?, 'connected')"
  ).run(JSON.stringify(["afcreeper/FroggyAI"]), JSON.stringify({ metadata: "read", contents: "write" }));
  d1.raw.prepare(
    "INSERT OR REPLACE INTO github_permissions (scope_type, agent_id, repo_full_name, action_id, decision) VALUES ('default', '', '', 'code.create_file', 'deny')"
  ).run();
  const env = { DB: d1, GITHUB_APP_ID: "123", GITHUB_APP_PRIVATE_KEY: generateTestPemKey() };
  const res = await executeMcpConsoleCommand(
    new Request("https://froggyai.example/api/chat", { method: "POST" }),
    env,
    { mode: "legacy" },
    'mcp_call: github_create_file(owner="afcreeper", repo="FroggyAI", path="blocked.txt", content="nope", message="try")'
  );
  assert.equal(res.mcp.ok, false);
  assert.equal(res.mcp.approvalRequired, false);
  assert.ok(res.activities.some((a) => a.status === "error"));
  assert.doesNotMatch(res.reply, /Open.*Approvals/i);
});

test("Non-streaming /api/chat returns consistent JSON githubActivities and handles empty list", async () => {
  const d1 = createSqliteD1();
  const env = {
    DB: d1,
    APP_PASSWORD: "pw",
    CHAT_BACKEND: "gemma",
    AI: {
      async run() {
        return { choices: [{ message: { content: "Just a normal reply." } }] };
      },
    },
  };
  const res = await worker.fetch(
    new Request("https://froggyai.example/api/chat", {
      method: "POST",
      headers: { "content-type": "application/json", "x-app-password": "pw" },
      body: JSON.stringify({ autoSaveMemories: false, messages: [{ role: "user", content: "Hello!" }] }),
    }),
    env
  );
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type") || "", /application\/json/);
  const data = await res.json();
  assert.equal(data.reply, "Just a normal reply.");
  assert.deepEqual(data.githubActivities, []);
});

test("web/assets/app.js persists githubActivities across renderAllMessages, streams live updates, and avoids unsafe sinks/shadowing", () => {
  const appJs = fs.readFileSync(path.resolve("web/assets/app.js"), "utf8");
  const appCss = fs.readFileSync(path.resolve("web/assets/app.css"), "utf8");

  // Regression: githubActivities must be saved on state.history entries and passed in renderAllMessages()
  assert.match(appJs, /entry\.githubActivities\s*=\s*finalActivities/);
  assert.match(appJs, /githubActivities:\s*msg\.githubActivities/);
  assert.match(appJs, /if\s*\(options\.githubActivities\)\s*renderActionPanel\(content,\s*options\.githubActivities\)/);

  // Live SSE streaming & in-place upsert without duplicating panels
  assert.match(appJs, /text\/event-stream/);
  assert.match(appJs, /stream:\s*true/);
  assert.match(appJs, /const existing = parent\.querySelector\("\.github-activity"\)/);
  assert.match(appJs, /liveActivities\.findIndex\(\(entry\) => entry\.id === norm\.id\)/);

  // Error / AbortError preserve live activities
  assert.match(appJs, /if \(liveActivities\.length\) renderActionPanel\(pending\.content, liveActivities\)/);

  // Status allowlist, no `state` shadowing inside renderActionPanel, and zero unsafe HTML sinks
  assert.match(appJs, /VALID_ACTIVITY_STATUSES/);
  assert.match(appJs, /const statusLabel = document\.createElement\("span"\)/);
  const panelFn = appJs.match(/function renderActionPanel[\s\S]*?\n  \}/);
  assert.ok(panelFn);
  assert.ok(!/\bconst state\s*=/.test(panelFn[0]), "renderActionPanel must not shadow module state");
  assert.ok(!/\b(innerHTML|outerHTML|insertAdjacentHTML|document\.write)\b/.test(appJs));

  // CSS covers all statuses + spacing + reduced motion
  assert.match(appCss, /justify-content:\s*space-between/);
  assert.match(appCss, /\.github-activity-item\.waiting/);
  assert.match(appCss, /\.github-activity-duration/);
  assert.match(appCss, /prefers-reduced-motion/);
});
