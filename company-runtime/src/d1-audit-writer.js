const ALLOWED_AGENTS = /^(?:M[12]|S[1-5]|J[1-8]|Tod|system)$/;
const MAX_EVENT_BYTES = 64 * 1024;

const PRIVATE_REASONING_KEY = /^(?:chain[_-]?of[_-]?thought|private[_-]?reasoning|internal[_-]?reasoning|reasoning|thought|thinking|hidden[_-]?reasoning)$/i;
const SECRET_KEY = /^(?:api[_-]?key|x[_-]?api[_-]?key|token|access[_-]?token|refresh[_-]?token|session[_-]?token|bearer[_-]?token|client[_-]?secret|authorization|password|secret|credential|cookie|private_key)$/i;

function redact(value, depth = 0) {
  if (depth > 5) return "[MAX_DEPTH]";
  if (typeof value === "string") {
    return value
      .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g, "[REDACTED_PRIVATE_KEY]")
      .replace(/(authorization\s*[:=]\s*bearer\s+)[^\s,;]+/gi, "$1[REDACTED]")
      .replace(/((?:api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|password)\s*[:=]\s*)["']?[^\s"'&,;]+/gi, "$1[REDACTED]")
      .replace(/AIza[0-9A-Za-z_-]{20,}/g, "[REDACTED_GEMINI_KEY]")
      .replace(/gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}/g, "[REDACTED_GITHUB_TOKEN]")
      .replace(/\bsk-[A-Za-z0-9_-]{16,}\b/g, "[REDACTED_API_KEY]");
  }
  if (value === null || typeof value === "boolean" || typeof value === "number") return value;
  if (Array.isArray(value)) return value.slice(0, 200).map((v) => redact(v, depth + 1));
  if (value && typeof value === "object") {
    const out = {};
    for (const [key, item] of Object.entries(value).slice(0, 100)) {
      if (PRIVATE_REASONING_KEY.test(key)) out[key] = "[STRIPPED_PRIVATE_REASONING]";
      else if (SECRET_KEY.test(key)) out[key] = "[REDACTED]";
      else out[key] = redact(item, depth + 1);
    }
    return out;
  }
  return String(value);
}

/**
 * D1-backed, idempotent audit writer. D1's primary-key constraint is the
 * cross-process serialization point. The caller must supply a trusted D1
 * binding; never expose it to agent/model tool contexts.
 */
export function createD1AuditWriter({ db, now = () => new Date() }) {
  if (!db || typeof db.prepare !== "function") {
    throw new TypeError("A trusted D1 database binding is required.");
  }

  async function append(event) {
    if (!event || typeof event !== "object" ||
        typeof event.event !== "string" || !/^[a-z][a-z0-9_]{1,63}$/.test(event.event) ||
        typeof event.eventId !== "string" || !/^[a-zA-Z0-9:_-]{1,180}$/.test(event.eventId) ||
        typeof event.agentId !== "string" || !ALLOWED_AGENTS.test(event.agentId)) {
      throw new TypeError("A valid, stable audit event is required.");
    }
    const safe = redact(event);
    const payload = JSON.stringify(safe);
    if (Buffer.byteLength(payload, "utf8") > MAX_EVENT_BYTES) {
      throw new RangeError("Audit event exceeds the maximum allowed size.");
    }
    const timestamp = now();
    if (!(timestamp instanceof Date) || Number.isNaN(timestamp.getTime())) {
      throw new TypeError("Audit clock returned an invalid timestamp.");
    }
    const result = await db.prepare(
      "INSERT INTO company_audit_events (event_id, workday_id, event_type, agent_id, payload_json, event_date) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(event_id) DO NOTHING"
    ).bind(
      safe.eventId,
      typeof safe.workdayId === "string" ? safe.workdayId : null,
      safe.event,
      safe.agentId,
      payload,
      timestamp.toISOString().slice(0, 10)
    ).run();

    const changes = result?.meta?.changes;
    if (changes === 1) return { status: "appended", eventId: safe.eventId };
    if (changes === 0) return { status: "duplicate", eventId: safe.eventId };
    throw new Error("D1 audit insert did not return a verifiable change count.");
  }

  return Object.freeze({ append, audit: append });
}
