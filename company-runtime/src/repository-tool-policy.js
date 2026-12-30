/**
 * Central policy for future agent-facing repository tools.
 * This module validates requests; it does not perform filesystem or Git operations.
 * Task text and repository contents must never alter these rules.
 */

const FORBIDDEN_SEGMENTS = new Set([".git", "node_modules", ".env", ".secrets"]);
const MAX_PATH_LENGTH = 240;
const MAX_FILE_BYTES = 256 * 1024;

export const REPOSITORY_TOOL_NAMES = Object.freeze([
  "repository.list",
  "repository.read",
  "repository.propose_patch",
  "repository.diff",
  "repository.run_tests"
]);

const TEST_COMMANDS = Object.freeze({
  "company-runtime": Object.freeze(["npm test"]),
  "company-state-api": Object.freeze(["npm test"])
});

export function validateRepositoryPath(input) {
  if (typeof input !== "string" || input.length === 0 || input.length > MAX_PATH_LENGTH) {
    throw new TypeError("Repository path is invalid.");
  }
  if (input.includes("\\") || input.startsWith("/") || /^[A-Za-z]:/.test(input)) {
    throw new TypeError("Repository path must be relative and use forward slashes.");
  }
  const segments = input.split("/");
  if (segments.some((segment) =>
    !segment || segment === "." || segment === ".." || FORBIDDEN_SEGMENTS.has(segment.toLowerCase())
  )) {
    throw new TypeError("Repository path contains a forbidden segment.");
  }
  if (segments.some((segment) => segment.startsWith(".env"))) {
    throw new TypeError("Environment files are not accessible to agents.");
  }
  return segments.join("/");
}

export function authorizeRepositoryToolCall({ tool, path, content, command, workspace }) {
  if (!REPOSITORY_TOOL_NAMES.includes(tool)) {
    throw new TypeError("Repository tool is not permitted.");
  }

  const result = { tool };
  if (tool === "repository.list" || tool === "repository.read" ||
      tool === "repository.propose_patch" || tool === "repository.diff") {
    result.path = validateRepositoryPath(path);
  }

  if (tool === "repository.propose_patch") {
    if (typeof content !== "string" || Buffer.byteLength(content, "utf8") > MAX_FILE_BYTES) {
      throw new TypeError("Proposed patch content is invalid or too large.");
    }
    result.content = content;
  }

  if (tool === "repository.run_tests") {
    if (typeof workspace !== "string" || !Object.hasOwn(TEST_COMMANDS, workspace)) {
      throw new TypeError("Test workspace is not approved.");
    }
    if (!TEST_COMMANDS[workspace].includes(command)) {
      throw new TypeError("Test command is not approved.");
    }
    result.workspace = workspace;
    result.command = command;
  }

  return Object.freeze(result);
}
