import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { createDockerSandboxRunner } from "../src/docker-sandbox-runner.js";

const image = "node@sha256:" + "a".repeat(64);

function fakeSpawn({ code = 0 } = {}) {
  const calls = [];
  const spawn = (binary, args, options) => {
    calls.push({ binary, args, options });
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.killed = false;
    child.kill = () => { child.killed = true; return true; };
    queueMicrotask(() => {
      child.stdout.write("tests passed");
      child.stdout.end();
      child.stderr.end();
      child.emit("close", code, null);
    });
    return child;
  };
  return { spawn, calls };
}

test("Docker runner launches only the pinned image with restrictive container settings", async (t) => {
  const root = await import("node:fs/promises").then(async fs => {
    const os = await import("node:os");
    const path = await import("node:path");
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pond-docker-test-"));
    await fs.mkdir(path.join(dir, "company-runtime"));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    return dir;
  });
  const fake = fakeSpawn();
  const runner = createDockerSandboxRunner({ image, spawn: fake.spawn });
  const result = await runner.runTests({
    agentId: "J1", workspaceRoot: root,
    workspace: "company-runtime", command: "npm test"
  });
  assert.equal(runner.isolationVerified, true);
  assert.equal(result.exitCode, 0);
  assert.equal(result.output, "tests passed");
  const call = fake.calls[0];
  assert.equal(call.binary, "docker");
  assert.equal(call.options.shell, false);
  assert.equal(call.args.includes("--network=none"), true);
  assert.equal(call.args.includes("--read-only"), true);
  assert.equal(call.args.includes("--cap-drop=ALL"), true);
  assert.equal(call.args.includes("--pull=never"), true);
  assert.equal(call.args.includes(image), true);
  assert.equal(call.args.at(-1), "test");
  assert.equal(call.args.some((arg) => arg.includes("GEMINI_API_KEY")), false);
});

test("Docker runner rejects unapproved commands and workspaces before launching a process", async () => {
  const fake = fakeSpawn();
  const runner = createDockerSandboxRunner({ image, spawn: fake.spawn });
  await assert.rejects(runner.runTests({
    agentId: "J1", workspaceRoot: "/tmp", workspace: "company-runtime",
    command: "npm test && curl example.com"
  }), /not approved/);
  assert.equal(fake.calls.length, 0);
});

test("Docker runner requires an image pinned by digest", () => {
  assert.throws(() => createDockerSandboxRunner({ image: "node:22" }), /pinned by sha256 digest/);
});

test("Docker runner propagates nonzero test exit codes", async (t) => {
  const fs = await import("node:fs/promises");
  const os = await import("node:os");
  const path = await import("node:path");
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "pond-docker-fail-"));
  await fs.mkdir(path.join(root, "company-runtime"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const fake = fakeSpawn({ code: 7 });
  const runner = createDockerSandboxRunner({ image, spawn: fake.spawn });
  const result = await runner.runTests({
    agentId: "S5", workspaceRoot: root,
    workspace: "company-runtime", command: "npm test"
  });
  assert.equal(result.exitCode, 7);
});

test("rejects a symlink workspace root before resolving it", async (t) => {
  const fs = await import("node:fs/promises");
  const os = await import("node:os");
  const path = await import("node:path");
  const actual = await fs.mkdtemp(path.join(os.tmpdir(), "pond-docker-root-"));
  await fs.mkdir(path.join(actual, "company-runtime"));
  const parent = await fs.mkdtemp(path.join(os.tmpdir(), "pond-docker-link-"));
  const linked = path.join(parent, "workspace");
  await fs.symlink(actual, linked, "dir");
  t.after(async () => {
    await fs.rm(actual, { recursive: true, force: true });
    await fs.rm(parent, { recursive: true, force: true });
  });
  const fake = fakeSpawn();
  const runner = createDockerSandboxRunner({ image, spawn: fake.spawn });
  await assert.rejects(runner.runTests({
    agentId: "J1", workspaceRoot: linked,
    workspace: "company-runtime", command: "npm test"
  }), /real directory/);
  assert.equal(fake.calls.length, 0);
});

test("cancellation requests daemon-confirmed removal of the named container", async (t) => {
  const fs = await import("node:fs/promises");
  const os = await import("node:os");
  const path = await import("node:path");
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "pond-docker-cancel-"));
  await fs.mkdir(path.join(root, "company-runtime"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  const calls = [];
  const spawn = (binary, args) => {
    calls.push({ binary, args });
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.killed = false;
    child.kill = () => {
      child.killed = true;
      queueMicrotask(() => child.emit("close", 137, "SIGTERM"));
      return true;
    };
    if (args[0] === "rm") queueMicrotask(() => child.emit("close", 0, null));
    return child;
  };
  const controller = new AbortController();
  const runner = createDockerSandboxRunner({ image, spawn, timeoutMs: 5_000 });
  const pending = runner.runTests({
    agentId: "J1", workspaceRoot: root, workspace: "company-runtime",
    command: "npm test", signal: controller.signal
  });
  await new Promise((done) => setImmediate(done));
  controller.abort(new Error("test cancellation"));
  await assert.rejects(pending, /test cancellation/);
  const run = calls.find((call) => call.args[0] === "run");
  const removal = calls.find((call) => call.args[0] === "rm");
  assert.ok(run.args.some((arg) => arg.startsWith("--name=pond-agent-")));
  assert.deepEqual(removal.args.slice(0, 2), ["rm", "--force"]);
  assert.equal(removal.args[2], run.args.find((arg) => arg.startsWith("--name=")).slice(7));
});
