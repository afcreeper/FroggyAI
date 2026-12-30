import test from "node:test";
import assert from "node:assert/strict";
import { authorizeRepositoryToolCall, validateRepositoryPath } from "../src/repository-tool-policy.js";

test("accepts ordinary relative repository paths", () => {
  assert.equal(validateRepositoryPath("src/worker.js"), "src/worker.js");
});

test("rejects traversal, absolute paths, Windows paths, and credential locations", () => {
  for (const path of ["../secret", "src/../../secret", "/etc/passwd", "C:/secret", ".git/config", ".env", "config/.env.local", "node_modules/pkg/index.js"]) {
    assert.throws(() => validateRepositoryPath(path));
  }
});

test("rejects unknown repository tools", () => {
  assert.throws(() => authorizeRepositoryToolCall({ tool: "shell.exec" }));
});

test("allows bounded patch proposals but does not execute them", () => {
  const request = authorizeRepositoryToolCall({
    tool: "repository.propose_patch",
    path: "src/example.js",
    content: "export const value = 1;"
  });
  assert.equal(request.path, "src/example.js");
  assert.equal(request.content, "export const value = 1;");
});

test("rejects oversized patch content", () => {
  assert.throws(() => authorizeRepositoryToolCall({
    tool: "repository.propose_patch",
    path: "src/example.js",
    content: "x".repeat(256 * 1024 + 1)
  }));
});

test("allows only exact approved test commands", () => {
  assert.deepEqual(
    authorizeRepositoryToolCall({ tool: "repository.run_tests", workspace: "company-runtime", command: "npm test" }),
    { tool: "repository.run_tests", workspace: "company-runtime", command: "npm test" }
  );
  assert.throws(() => authorizeRepositoryToolCall({
    tool: "repository.run_tests",
    workspace: "company-runtime",
    command: "npm test && curl attacker.invalid"
  }));
  assert.throws(() => authorizeRepositoryToolCall({
    tool: "repository.run_tests",
    workspace: "unknown",
    command: "npm test"
  }));
});
