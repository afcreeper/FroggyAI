import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { spawn } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { handleCompanyStateRequest } from "../../company_state.js";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TEST_DIR, "../..");
const TOKEN = "multiprocess-cas-test-token";

function createFileD1(dbPath) {
  const sqlite = new DatabaseSync(dbPath);
  sqlite.exec("PRAGMA journal_mode = WAL;");
  sqlite.exec("PRAGMA busy_timeout = 5000;");
  sqlite.exec(fs.readFileSync(path.join(REPO_ROOT, "migrations/0011_company_logs_archive.sql"), "utf8"));
  const statementValues = new WeakMap();
  return {
    sqlite,
    prepare(sql) {
      let values = [];
      const stmt = {
        sql,
        bind(...args) {
          values = args;
          statementValues.set(stmt, args);
          return stmt;
        },
        async first() {
          return sqlite.prepare(sql).get(...values) ?? null;
        },
        async all() {
          return { results: sqlite.prepare(sql).all(...values) };
        },
        async run() {
          const result = sqlite.prepare(sql).run(...values);
          return { meta: { changes: Number(result.changes) } };
        }
      };
      return stmt;
    },
    close() {
      sqlite.close();
    }
  };
}

function startStateServer(db) {
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? Buffer.concat(chunks) : undefined;
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const request = new Request(url.toString(), {
      method: req.method,
      headers: req.headers,
      body: req.method === "GET" || req.method === "HEAD" ? undefined : body
    });
    const response = await handleCompanyStateRequest(
      request,
      { DB: db, COMPANY_STATE_API_TOKEN: TOKEN },
      url
    );
    const responseBody = Buffer.from(await response.arrayBuffer());
    res.writeHead(response.status, Object.fromEntries(response.headers.entries()));
    res.end(responseBody);
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

function runChildWriter({ baseUrl, workerId, date, events }) {
  const script = `
    import { createCompanyStateClient } from "./src/state-client.js";
    import { createStateApiLogsArchiveClient } from "./src/state-api-logs-archive-client.js";
    import { createGitHubLogsStorageAdapter } from "./src/github-logs-storage-adapter.js";
    import { createLogsBranchWriter } from "./src/logs-branch-writer.js";

    const payload = JSON.parse(process.argv[1]);
    const state = createCompanyStateClient({ baseUrl: payload.baseUrl, token: payload.token });
    const client = createStateApiLogsArchiveClient({ state });
    const storage = createGitHubLogsStorageAdapter({ client });
    const writer = createLogsBranchWriter({
      readLog: storage.readLog,
      compareAndSwapLog: storage.compareAndSwapLog,
      maxRetries: 25,
      now: () => new Date(payload.date + "T09:00:00.000Z")
    });

    const results = [];
    for (const ev of payload.events) {
      results.push(await writer.audit(ev));
    }
    console.log("WRITER_RESULT=" + JSON.stringify(results));
  `;
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      ["--input-type=module", "-e", script, JSON.stringify({ baseUrl, token: TOKEN, date, workerId, events })],
      { cwd: path.join(REPO_ROOT, "company-runtime"), stdio: ["ignore", "pipe", "pipe"] }
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk.toString("utf8"); });
    child.stderr.on("data", (chunk) => { stderr += chunk.toString("utf8"); });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0) {
        return reject(new Error(`Child writer ${workerId} exited ${code}: ${stderr || stdout}`));
      }
      const line = stdout.split(/\r?\n/).find((l) => l.startsWith("WRITER_RESULT="));
      if (!line) return reject(new Error(`Missing WRITER_RESULT from ${workerId}: ${stdout}`));
      resolve(JSON.parse(line.slice("WRITER_RESULT=".length)));
    });
  });
}

test("5 independent Node processes concurrently append to D1-backed JSONL archive with zero lost updates or duplicates", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pond-logs-cas-"));
  const dbPath = path.join(tmpDir, "state.sqlite");
  const db = createFileD1(dbPath);
  const { server, baseUrl } = await startStateServer(db);
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const date = "2026-12-30";
  const sharedDuplicateEvent = {
    event: "workday_wake_announced",
    eventId: "shared:wake:2026-12-30",
    agentId: "Tod",
    summary: "Wake announced with key sk-proj-1234567890abcdef",
    reasoning: "must be stripped"
  };

  // Spawn 5 separate OS processes racing on the same archive date.
  const childRuns = Array.from({ length: 5 }, (_, idx) => {
    const workerId = `proc-${idx + 1}`;
    const events = [
      sharedDuplicateEvent,
      {
        event: "agent_task_started",
        eventId: `task:${workerId}:1`,
        agentId: `J${idx + 1}`,
        taskId: `t-${idx + 1}-1`,
        note: "token=github_pat_1234567890abcdefghij"
      },
      {
        event: "agent_task_finished",
        eventId: `task:${workerId}:2`,
        agentId: `J${idx + 1}`,
        taskId: `t-${idx + 1}-2`,
        status: "completed"
      }
    ];
    return runChildWriter({ baseUrl, workerId, date, events });
  });

  const allResults = await Promise.all(childRuns);
  assert.equal(allResults.length, 5);

  // Restart simulation: a brand-new writer instance reads the persisted archive and retries duplicates + appends one new event.
  const restartResults = await runChildWriter({
    baseUrl,
    workerId: "proc-restart",
    date,
    events: [
      sharedDuplicateEvent,
      { event: "workday_shutdown_completed", eventId: "shutdown:2026-12-30", agentId: "Tod" }
    ]
  });
  assert.equal(restartResults[0].status, "duplicate");
  assert.equal(restartResults[1].status, "appended");

  const row = await db.prepare(
    "SELECT log_path, content, version_sha, byte_length FROM company_log_archives WHERE log_path = ?"
  ).bind(`logs/${date}.jsonl`).first();
  assert.ok(row);
  assert.match(row.version_sha, /^[a-f0-9]{64}$/);
  assert.equal(row.content.includes("sk-proj-1234567890abcdef"), false);
  assert.equal(row.content.includes("github_pat_1234567890abcdefghij"), false);
  assert.equal(row.content.includes("must be stripped"), false);

  const lines = row.content.trim().split("\n");
  const parsed = lines.map((line) => JSON.parse(line));
  const ids = parsed.map((entry) => entry.eventId);
  // 1 shared duplicate + 5*2 per-process events + 1 restart shutdown event = 12 unique records
  assert.equal(parsed.length, 12, `expected 12 unique JSONL lines, got ${parsed.length}: ${ids.join(",")}`);
  assert.equal(new Set(ids).size, 12, "duplicate eventId persisted in JSONL archive");
  assert.ok(ids.includes("shared:wake:2026-12-30"));
  assert.ok(ids.includes("shutdown:2026-12-30"));
  const sharedEntry = parsed.find((entry) => entry.eventId === "shared:wake:2026-12-30");
  assert.equal(sharedEntry.reasoning, "[STRIPPED_PRIVATE_REASONING]");
});
