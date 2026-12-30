const MAX_EVENT_BYTES = 64 * 1024;
const MAX_LOG_BYTES = 4 * 1024 * 1024;
const DEFAULT_MAX_RETRIES = 8;
const ALLOWED_EVENTS = new Set([
  "agent_task_started",
  "agent_message",
  "agent_tool_call",
  "agent_tool_result",
  "agent_task_finished",
  "agent_task_failed",
  "task_status_changed",
  "patch_proposed",
  "patch_review_assigned",
  "patch_reviewed",
  "patch_security_reviewed",
  "patch_qa_verified",
  "patch_test_recorded",
  "patch_promotion_authorized",
  "patch_promoted",
  "patch_promotion_failed",
  "patch_cancelled",
  "workday_wake_announced",
  "workday_wake_completed",
  "workday_plan_created",
  "workday_shutdown_announced",
  "workday_shutdown_completed",
  "break_scheduled",
  "break_announced",
  "break_agent_checkpointed",
  "break_agent_paused",
  "break_started",
  "break_resume_announced",
  "break_agent_resumed",
  "break_completed",
  "break_cancelled",
  "console_action_denied",
  "console_tod_chat",
  "console_plan_requested",
  "console_shutdown_requested",
  "console_break_scheduled",
  "console_break_resumed",
  "decision_recorded"
]);

const PRIVATE_REASONING_KEY = /^(?:chain[_-]?of[_-]?thought|private[_-]?reasoning|internal[_-]?reasoning|reasoning|thought|thinking|hidden[_-]?reasoning)$/i;
const SECRET_KEY = /^(?:api[_-]?key|x[_-]?api[_-]?key|token|access[_-]?token|refresh[_-]?token|session[_-]?token|bearer[_-]?token|client[_-]?secret|authorization|password|secret|credential|cookie|private_key)$/i;

function redactString(value) {
  return String(value)
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g, "[REDACTED_PRIVATE_KEY]")
    .replace(/(authorization\s*[:=]\s*bearer\s+)[^\s,;]+/gi, "$1[REDACTED]")
    .replace(/((?:api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|password)\s*[:=]\s*)["']?[^\s"'&,;]+/gi, "$1[REDACTED]")
    .replace(/AIza[0-9A-Za-z_-]{20,}/g, "[REDACTED_GEMINI_KEY]")
    .replace(/gh[pousr]_[A-Za-z0-9_]{20,}/g, "[REDACTED_GITHUB_TOKEN]")
    .replace(/github_pat_[A-Za-z0-9_]{20,}/g, "[REDACTED_GITHUB_TOKEN]")
    .replace(/\bsk-[A-Za-z0-9_-]{16,}\b/g, "[REDACTED_API_KEY]");
}

function sanitize(value, depth = 0) {
  if (depth > 5) return "[MAX_DEPTH]";
  if (typeof value === "string") return redactString(value);
  if (value === null || typeof value === "boolean" || typeof value === "number") return value;
  if (Array.isArray(value)) return value.slice(0, 200).map((item) => sanitize(item, depth + 1));
  if (value && typeof value === "object") {
    const output = {};
    for (const [key, item] of Object.entries(value).slice(0, 100)) {
      if (PRIVATE_REASONING_KEY.test(key)) {
        output[key] = "[STRIPPED_PRIVATE_REASONING]";
      } else if (SECRET_KEY.test(key)) {
        output[key] = "[REDACTED]";
      } else {
        output[key] = sanitize(item, depth + 1);
      }
    }
    return output;
  }
  return String(value);
}

function validateEvent(event) {
  if (!event || typeof event !== "object" || !ALLOWED_EVENTS.has(event.event)) {
    throw new TypeError("Unsupported observable audit event.");
  }
  if (typeof event.eventId !== "string" || !/^[a-zA-Z0-9:_-]{1,180}$/.test(event.eventId)) {
    throw new TypeError("A stable eventId is required for audit idempotency.");
  }
  if (typeof event.agentId !== "string" || !/^(?:M[12]|S[1-5]|J[1-8]|Tod|system)$/.test(event.agentId)) {
    throw new TypeError("A valid Pond agent ID is required.");
  }
  const safe = sanitize(event);
  const line = JSON.stringify(safe);
  if (Buffer.byteLength(line, "utf8") > MAX_EVENT_BYTES) {
    throw new RangeError("Audit event exceeds the maximum allowed size.");
  }
  return { safe, line };
}

/**
 * Backend-only append writer. The storage adapter must implement atomic
 * compare-and-swap against the current blob/version SHA across all processes.
 * Never expose this writer or its storage credentials to agent/model contexts.
 */
export function createLogsBranchWriter({
  readLog,
  compareAndSwapLog,
  maxRetries = DEFAULT_MAX_RETRIES,
  now = () => new Date()
}) {
  if (typeof readLog !== "function" || typeof compareAndSwapLog !== "function") {
    throw new TypeError("Atomic log storage read and compare-and-swap functions are required.");
  }
  if (!Number.isInteger(maxRetries) || maxRetries < 1 || maxRetries > 30) {
    throw new TypeError("maxRetries must be between 1 and 30.");
  }

  let queue = Promise.resolve();

  async function append(event) {
    const { safe, line } = validateEvent(event);
    const date = now().toISOString().slice(0, 10);
    const path = `logs/${date}.jsonl`;

    for (let attempt = 0; attempt < maxRetries; attempt += 1) {
      const current = await readLog(path);
      const content = current?.content || "";
      const existing = content.split("\n").filter(Boolean);
      if (existing.some((entry) => {
        try { return JSON.parse(entry).eventId === safe.eventId; } catch { return false; }
      })) {
        return { status: "duplicate", path, eventId: safe.eventId };
      }
      const nextContent = content + (content && !content.endsWith("\n") ? "\n" : "") + line + "\n";
      if (Buffer.byteLength(nextContent, "utf8") > MAX_LOG_BYTES) {
        throw new RangeError("Daily audit log reached its size limit; rotate the archive before retrying.");
      }
      const result = await compareAndSwapLog({
        path,
        expectedSha: current?.sha ?? null,
        content: nextContent,
        message: `Archive Pond audit event ${safe.eventId}`
      });
      if (result?.status === "success") {
        return { status: "appended", path, eventId: safe.eventId, sha: result.sha };
      }
      if (result?.status !== "conflict") {
        throw new Error("Audit archive write failed.");
      }
    }
    throw new Error("Audit archive remained contended after the retry limit.");
  }

  function enqueue(event) {
    const operation = () => append(event);
    const result = queue.then(operation, operation);
    queue = result.catch(() => {});
    return result;
  }

  return Object.freeze({
    append: enqueue,
    audit: enqueue
  });
}
