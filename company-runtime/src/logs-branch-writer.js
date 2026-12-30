const MAX_EVENT_BYTES = 64 * 1024;
const MAX_LOG_BYTES = 4 * 1024 * 1024;
const DEFAULT_MAX_RETRIES = 8;
const ALLOWED_EVENTS = new Set([
  "agent_task_started",
  "agent_message",
  "agent_tool_call",
  "agent_tool_result",
  "agent_task_finished",
  "agent_task_failed"
]);

function redactString(value) {
  return String(value)
    .replace(/(authorization\\s*[:=]\\s*bearer\\s+)[^\\s,;]+/gi, "$1[REDACTED]")
    .replace(/((?:api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|password)\\s*[:=]\\s*)["']?[^\\s"'&,;]+/gi, "$1[REDACTED]")
    .replace(/AIza[0-9A-Za-z_-]{20,}/g, "[REDACTED_GEMINI_KEY]")
    .replace(/gh[pousr]_[A-Za-z0-9_]{20,}/g, "[REDACTED_GITHUB_TOKEN]");
}

function sanitize(value, depth = 0) {
  if (depth > 5) return "[MAX_DEPTH]";
  if (typeof value === "string") return redactString(value);
  if (value === null || typeof value === "boolean" || typeof value === "number") return value;
  if (Array.isArray(value)) return value.slice(0, 200).map((item) => sanitize(item, depth + 1));
  if (value && typeof value === "object") {
    const output = {};
    for (const [key, item] of Object.entries(value).slice(0, 100)) {
      if (/^(?:api[_-]?key|token|authorization|password|secret|credential)$/i.test(key)) {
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
  if (typeof event.agentId !== "string" || !/^(?:M[12]|S[1-5]|J[1-8])$/.test(event.agentId)) {
    throw new TypeError("A valid Pond agent ID is required.");
  }
  const safe = sanitize(event);
  const line = JSON.stringify(safe);
  if (Buffer.byteLength(line, "utf8") > MAX_EVENT_BYTES) {
    throw new RangeError("Audit event exceeds the maximum allowed size.");
  }
  return { safe, line };
}

function enqueue(previous, operation) {
  const next = previous.then(operation, operation);
  return next.catch(() => {});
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
      const existing = content.split("\\n").filter(Boolean);
      if (existing.some((entry) => {
        try { return JSON.parse(entry).eventId === safe.eventId; } catch { return false; }
      })) {
        return { status: "duplicate", path, eventId: safe.eventId };
      }
      const nextContent = content + (content && !content.endsWith("\\n") ? "\\n" : "") + line + "\\n";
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

  return Object.freeze({
    append(event) {
      const operation = () => append(event);
      const result = queue.then(operation, operation);
      queue = enqueue(queue, operation);
      return result;
    },
    audit(event) {
      return this.append({
        ...event,
        eventId: event.eventId || event.event_id || `${event.taskId || "task"}:${event.agentId || "unknown"}:${event.event || "event"}:${now().getTime()}`
      });
    }
  });
}
