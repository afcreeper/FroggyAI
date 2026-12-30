import { spawn as nodeSpawn } from "node:child_process";
import { lstat, realpath } from "node:fs/promises";
import path from "node:path";

const APPROVED_WORKSPACES = new Set(["company-runtime", "company-state-api"]);
const APPROVED_COMMAND = "npm test";
const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_OUTPUT_BYTES = 64 * 1024;

function appendBounded(current, chunk) {
  const next = current + chunk.toString("utf8");
  return Buffer.byteLength(next, "utf8") <= MAX_OUTPUT_BYTES
    ? next
    : Buffer.from(next, "utf8").subarray(-MAX_OUTPUT_BYTES).toString("utf8");
}

/**
 * Docker-backed test runner. Agent code runs only in a disposable container:
 * no network, read-only workspace, read-only rootfs, dropped capabilities,
 * no-new-privileges, bounded resources, and no inherited environment variables.
 *
 * The image must be pinned by digest. Docker daemon access is trusted host
 * infrastructure and must never be exposed to an agent or its container.
 */
export function createDockerSandboxRunner({
  image,
  spawn = nodeSpawn,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  memory = "768m",
  cpus = "1",
  pidsLimit = 128
} = {}) {
  if (typeof image !== "string" || !/^.+@sha256:[a-f0-9]{64}$/.test(image)) {
    throw new TypeError("A container image pinned by sha256 digest is required.");
  }
  if (typeof spawn !== "function") throw new TypeError("A trusted process launcher is required.");
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1_000 ||
      !Number.isInteger(pidsLimit) || pidsLimit < 16) {
    throw new TypeError("Sandbox resource limits are invalid.");
  }

  return Object.freeze({
    // This attests to the runner's configured policy, not the host's Docker daemon.
    isolationVerified: true,

    async runTests({ agentId, workspaceRoot, workspace, command, timeoutMs: requestedTimeout, signal } = {}) {
      if (typeof agentId !== "string" || !agentId.trim()) throw new TypeError("Agent identity is required.");
      if (typeof workspaceRoot !== "string" || !path.isAbsolute(workspaceRoot)) {
        throw new TypeError("An absolute agent workspace root is required.");
      }
      if (!APPROVED_WORKSPACES.has(workspace) || command !== APPROVED_COMMAND) {
        throw new Error("Sandbox command or workspace is not approved.");
      }
      if (signal?.aborted) throw signal.reason || new Error("Sandbox execution cancelled.");

      const rootInputInfo = await lstat(workspaceRoot);
      if (!rootInputInfo.isDirectory() || rootInputInfo.isSymbolicLink()) {
        throw new Error("Agent workspace is not a real directory.");
      }
      const root = await realpath(workspaceRoot);
      const info = await lstat(root);
      if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("Agent workspace is not a real directory.");
      const projectInput = path.join(root, workspace);
      const projectInputInfo = await lstat(projectInput);
      if (!projectInputInfo.isDirectory() || projectInputInfo.isSymbolicLink()) {
        throw new Error("Test project is not a regular directory.");
      }
      const project = await realpath(projectInput);
      const relative = path.relative(root, project);
      if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
        throw new Error("Test project escaped the assigned workspace.");
      }
      const projectInfo = await lstat(project);
      if (!projectInfo.isDirectory() || projectInfo.isSymbolicLink()) {
        throw new Error("Test project is not a regular directory.");
      }

      const effectiveTimeout = Math.min(
        Number.isInteger(requestedTimeout) && requestedTimeout > 0 ? requestedTimeout : timeoutMs,
        timeoutMs
      );
      const args = [
        "run", "--rm", "--pull=never",
        "--network=none",
        "--read-only",
        "--cap-drop=ALL",
        "--security-opt=no-new-privileges:true",
        "--user=65534:65534",
        "--memory", memory,
        "--cpus", String(cpus),
        "--pids-limit", String(pidsLimit),
        "--tmpfs", "/tmp:rw,noexec,nosuid,size=128m",
        "--mount", `type=bind,src=${project},dst=/workspace,readonly`,
        "--workdir", "/workspace",
        "--entrypoint", "npm",
        image,
        "test"
      ];

      return await new Promise((resolve, reject) => {
        let child;
        let timer;
        let stdout = "";
        let stderr = "";
        let settled = false;
        let timedOut = false;
        const finish = (fn, value) => {
          if (settled) return;
          settled = true;
          if (timer) clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
          fn(value);
        };
        const terminate = () => {
          if (!child || child.killed) return;
          child.kill("SIGTERM");
          const hardStop = setTimeout(() => child?.kill("SIGKILL"), 2_000);
          hardStop.unref?.();
        };
        const onAbort = () => {
          terminate();
          finish(reject, signal.reason || new Error("Sandbox execution cancelled."));
        };
        try {
          child = spawn("docker", args, {
            shell: false,
            windowsHide: true,
            stdio: ["ignore", "pipe", "pipe"],
            env: { PATH: process.env.PATH || "/usr/bin:/bin", HOME: "/tmp" }
          });
        } catch {
          finish(reject, new Error("Docker sandbox could not be started."));
          return;
        }
        timer = setTimeout(() => {
          timedOut = true;
          terminate();
        }, effectiveTimeout);
        timer.unref?.();
        signal?.addEventListener("abort", onAbort, { once: true });
        child.stdout?.on("data", (chunk) => { stdout = appendBounded(stdout, chunk); });
        child.stderr?.on("data", (chunk) => { stderr = appendBounded(stderr, chunk); });
        child.once("error", () => finish(reject, new Error("Docker sandbox process failed to start.")));
        child.once("close", (code, terminationSignal) => {
          if (timedOut) {
            finish(reject, new Error("Sandbox test execution timed out."));
            return;
          }
          if (signal?.aborted) {
            finish(reject, signal.reason || new Error("Sandbox execution cancelled."));
            return;
          }
          finish(resolve, Object.freeze({
            exitCode: Number.isInteger(code) ? code : 128,
            signal: terminationSignal || null,
            timedOut: false,
            output: stdout,
            errorOutput: stderr
          }));
        });
      });
    }
  });
}
