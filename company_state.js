const AGENT_IDS = new Set([
  "M1", "M2", "S1", "S2", "S3", "S4", "S5",
  "J1", "J2", "J3", "J4", "J5", "J6", "J7", "J8"
]);

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }
  });
}

function safeEqual(left, right) {
  const a = new TextEncoder().encode(String(left));
  const b = new TextEncoder().encode(String(right));
  let diff = a.length ^ b.length;
  const length = Math.max(a.length, b.length);
  for (let i = 0; i < length; i += 1) diff |= (a[i] || 0) ^ (b[i] || 0);
  return diff === 0;
}

function readBearer(request) {
  const value = request.headers.get("authorization") || "";
  const match = /^Bearer (\S+)$/.exec(value);
  return match?.[1] || "";
}

function validWorkdayId(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day;
}

async function readJson(request, maxBytes = 32_768) {
  const text = await request.text();
  if (text.length > maxBytes) throw Object.assign(new Error("Request body is too large."), { status: 413 });
  try { return text ? JSON.parse(text) : {}; }
  catch { throw Object.assign(new Error("Request body must be valid JSON."), { status: 400 }); }
}

async function getWorkday(db, id) {
  const row = await db.prepare(
    "SELECT workday_id, decision, reason, status, started_at, shutdown_started_at, version, created_at, updated_at FROM company_workdays WHERE workday_id = ?"
  ).bind(id).first();
  if (!row) return null;
  const { results = [] } = await db.prepare(
    "SELECT agent_id, name, role, status, sequence FROM company_agents WHERE workday_id = ? ORDER BY sequence"
  ).bind(id).all();
  const { results: breaks = [] } = await db.prepare(
    "SELECT break_id, workday_id, status, scheduled_start_at, scheduled_end_at, started_at, resume_started_at, ended_at, duration_ms, reason, announced_by, version, created_at, updated_at FROM company_workday_breaks WHERE workday_id = ? ORDER BY scheduled_start_at ASC, break_id ASC"
  ).bind(id).all();
  const totalBreakMs = breaks
    .filter((item) => item.status === "completed")
    .reduce((sum, item) => sum + Math.max(0, Number(item.duration_ms) || 0), 0);
  const openBreak = breaks.find((item) => ["entering", "active", "resuming"].includes(item.status)) || null;
  let activeBreak = null;
  if (openBreak) {
    const { results: agentStates = [] } = await db.prepare(
      "SELECT agent_id, sequence, status, checkpoint_json, checkpointed_at, entered_break_at, resumed_at FROM company_agent_break_states WHERE break_id = ? ORDER BY sequence ASC"
    ).bind(openBreak.break_id).all();
    activeBreak = {
      ...openBreak,
      agent_states: agentStates.map((s) => ({
        agent_id: s.agent_id,
        sequence: s.sequence,
        status: s.status,
        checkpoint: safeJsonParse(s.checkpoint_json, {}),
        checkpointed_at: s.checkpointed_at || null,
        entered_break_at: s.entered_break_at || null,
        resumed_at: s.resumed_at || null
      }))
    };
  }
  return { ...row, agents: results, breaks, active_break: activeBreak, total_break_ms: totalBreakMs };
}

async function createWorkday(db, data) {
  const id = data.workday_id;
  if (!validWorkdayId(id)) return json({ error: "workday_id must use YYYY-MM-DD." }, 400);
  if (!["approved", "denied"].includes(data.decision)) return json({ error: "Invalid workday decision." }, 400);
  if (!["waking", "denied"].includes(data.status)) return json({ error: "Invalid initial workday status." }, 400);
  if (!Array.isArray(data.agents) || data.agents.length !== 15) return json({ error: "The workday must include exactly 15 agents." }, 400);
  const seen = new Set();
  for (let i = 0; i < data.agents.length; i += 1) {
    const agent = data.agents[i];
    if (!agent || !AGENT_IDS.has(agent.agent_id) || seen.has(agent.agent_id) ||
        agent.sequence !== i + 1 || agent.status !== "idle" ||
        typeof agent.name !== "string" || typeof agent.role !== "string") {
      return json({ error: "Invalid 15-agent roster or sequence." }, 400);
    }
    seen.add(agent.agent_id);
  }
  if (data.decision === "denied" && data.status !== "denied") return json({ error: "Denied workdays must remain denied." }, 400);
  if (data.decision === "approved" && data.status !== "waking") return json({ error: "Approved workdays must begin in waking state." }, 400);

  const inserted = await db.prepare(
    "INSERT OR IGNORE INTO company_workdays (workday_id, decision, reason, status) VALUES (?, ?, ?, ?)"
  ).bind(id, data.decision, String(data.reason || "").slice(0, 1000), data.status).run();

  const existing = await getWorkday(db, id);
  if (!existing) return json({ error: "Workday creation could not be confirmed." }, 500);

  // Reapply the complete roster on every idempotent retry. INSERT OR IGNORE
  // fills a partially-created roster without resetting agents already activated.
  const statements = data.agents.map((agent) => db.prepare(
    "INSERT OR IGNORE INTO company_agents (workday_id, agent_id, name, role, status, sequence) VALUES (?, ?, ?, ?, 'idle', ?)"
  ).bind(id, agent.agent_id, agent.name, agent.role, agent.sequence));
  await db.batch(statements);

  const workday = await getWorkday(db, id);
  const rosterMatches = workday?.agents.length === 15 && data.agents.every((agent) => {
    const saved = workday.agents.find((item) => item.agent_id === agent.agent_id);
    return saved && saved.sequence === agent.sequence && saved.name === agent.name && saved.role === agent.role;
  });
  if (!rosterMatches) return json({ error: "The persisted workday roster conflicts with the requested roster." }, 409);
  return json({ workday, created: Boolean(inserted.meta?.changes) }, inserted.meta?.changes ? 201 : 200);
}

const SHUTDOWN_EVENT_TYPES = new Set([
  "tod_shutdown_announcement",
  "shutdown_sequence_completed"
]);

function validId(value, maxLength = 160) {
  return typeof value === "string" && new RegExp(`^[a-zA-Z0-9:_-]{1,${maxLength}}$`).test(value);
}

function parseOptionalNow(value) {
  if (value === undefined) return { ok: true, now: new Date().toISOString() };
  if (typeof value !== "string" || !Number.isFinite(Date.parse(value))) {
    return { ok: false, response: json({ error: "now must be a valid timestamp." }, 400) };
  }
  return { ok: true, now: new Date(value).toISOString() };
}

function parseShutdownLease(data) {
  const { job_id: jobId, worker_id: workerId, lease_attempt: leaseAttempt } = data;
  if (!validId(jobId, 160)) {
    return { ok: false, response: json({ error: "A valid job_id is required for shutdown mutations." }, 400) };
  }
  if (!validId(workerId, 100)) {
    return { ok: false, response: json({ error: "A valid worker_id is required for shutdown mutations." }, 400) };
  }
  if (leaseAttempt !== undefined && (!Number.isInteger(leaseAttempt) || leaseAttempt < 1)) {
    return { ok: false, response: json({ error: "lease_attempt must be a positive integer." }, 400) };
  }
  const parsedNow = parseOptionalNow(data.now);
  if (!parsedNow.ok) return parsedNow;
  return { ok: true, lease: { jobId, workerId, leaseAttempt, now: parsedNow.now } };
}

function buildShutdownLeaseSql(workdayExpr, lease) {
  const clauses = [
    "j.job_id = ?",
    `j.workday_id = ${workdayExpr}`,
    "j.job_type = 'shutdown_review'",
    "j.status = 'running'",
    "j.worker_id = ?",
    "j.lease_until > ?"
  ];
  const bindings = [lease.jobId, lease.workerId, lease.now];
  if (lease.leaseAttempt !== undefined) {
    clauses.push("j.attempts = ?");
    bindings.push(lease.leaseAttempt);
  }
  return {
    sql: `EXISTS (SELECT 1 FROM company_runtime_jobs j WHERE ${clauses.join(" AND ")})`,
    bindings
  };
}

async function hasLiveShutdownLease(db, workdayId, lease) {
  const clauses = [
    "job_id = ?",
    "workday_id = ?",
    "job_type = 'shutdown_review'",
    "status = 'running'",
    "worker_id = ?",
    "lease_until > ?"
  ];
  const bindings = [lease.jobId, workdayId, lease.workerId, lease.now];
  if (lease.leaseAttempt !== undefined) {
    clauses.push("attempts = ?");
    bindings.push(lease.leaseAttempt);
  }
  const row = await db.prepare(
    `SELECT job_id FROM company_runtime_jobs WHERE ${clauses.join(" AND ")}`
  ).bind(...bindings).first();
  return Boolean(row);
}

const LEASE_CONFLICT_ERROR = "Shutdown job lease was lost, expired, or is not owned by this worker.";

async function transitionAgent(db, id, agentId, data) {
  if (!AGENT_IDS.has(agentId)) return json({ error: "Unknown agent." }, 404);
  if (!Number.isInteger(data.sequence) || data.sequence < 1 || data.sequence > 15 ||
      !["active", "idle"].includes(data.status)) {
    return json({ error: "A valid ordered agent transition is required." }, 400);
  }

  if (data.status === "active") {
    const workday = await db.prepare("SELECT status, shutdown_started_at FROM company_workdays WHERE workday_id = ?").bind(id).first();
    if (!workday) return json({ error: "Workday not found." }, 404);
    if (workday.status !== "waking") return json({ error: "Wake transitions are only accepted during wake-up." }, 409);
    const result = await db.prepare(`
      UPDATE company_agents SET status = 'active', updated_at = CURRENT_TIMESTAMP
       WHERE workday_id = ? AND agent_id = ? AND sequence = ? AND status = 'idle'
         AND NOT EXISTS (
           SELECT 1 FROM company_agents earlier
            WHERE earlier.workday_id = company_agents.workday_id
              AND earlier.sequence < company_agents.sequence AND earlier.status <> 'active'
         )
    `).bind(id, agentId, data.sequence).run();
    if (result.meta?.changes) return json({ transitioned: true });
    const existing = await db.prepare("SELECT status, sequence FROM company_agents WHERE workday_id = ? AND agent_id = ?").bind(id, agentId).first();
    if (existing?.status === "active" && existing.sequence === data.sequence) return json({ transitioned: false, already_active: true });
    return json({ error: "Wake transition is out of order or the agent record is missing." }, 409);
  }

  const parsedLease = parseShutdownLease(data);
  if (!parsedLease.ok) return parsedLease.response;
  const lease = parsedLease.lease;
  const leaseCheck = buildShutdownLeaseSql("company_agents.workday_id", lease);
  const originalSequence = 16 - data.sequence;
  // Single atomic SQL statement verifies workday intent, reverse-order agent
  // precondition, and live shutdown_review job lease in one write transaction.
  const result = await db.prepare(`
    UPDATE company_agents SET status = 'idle', updated_at = CURRENT_TIMESTAMP
     WHERE workday_id = ? AND agent_id = ? AND sequence = ? AND status = 'active'
       AND NOT EXISTS (
         SELECT 1 FROM company_agents later
          WHERE later.workday_id = company_agents.workday_id
            AND later.sequence > company_agents.sequence AND later.status <> 'idle'
       )
       AND EXISTS (
         SELECT 1 FROM company_workdays w
          WHERE w.workday_id = company_agents.workday_id
            AND w.status = 'active' AND w.shutdown_started_at IS NOT NULL
       )
       AND ${leaseCheck.sql}
  `).bind(id, agentId, originalSequence, ...leaseCheck.bindings).run();
  if (result.meta?.changes) return json({ transitioned: true });
  // Refuse idempotent 200 responses to stale workers whose lease is no longer live.
  if (!await hasLiveShutdownLease(db, id, lease)) return json({ error: LEASE_CONFLICT_ERROR }, 409);
  const workday = await db.prepare("SELECT status, shutdown_started_at FROM company_workdays WHERE workday_id = ?").bind(id).first();
  if (!workday) return json({ error: "Workday not found." }, 404);
  if (workday.status !== "active" || !workday.shutdown_started_at) return json({ error: "Shutdown transitions require a durable shutdown intent." }, 409);
  const existing = await db.prepare("SELECT status, sequence FROM company_agents WHERE workday_id = ? AND agent_id = ?").bind(id, agentId).first();
  if (existing?.status === "idle" && existing.sequence === originalSequence) return json({ transitioned: false, already_idle: true });
  return json({ error: "Shutdown transition is out of order or the agent record is missing." }, 409);
}

async function appendEvent(db, id, data) {
  if (!validId(data.event_id, 160)) {
    return json({ error: "A stable event_id is required." }, 400);
  }
  if (!validId(data.type, 100)) {
    return json({ error: "A valid event type is required." }, 400);
  }
  const requiresShutdownLease = SHUTDOWN_EVENT_TYPES.has(data.type) ||
    data.job_id !== undefined || data.worker_id !== undefined || data.lease_attempt !== undefined;
  const payload = JSON.stringify(data.payload && typeof data.payload === "object" ? data.payload : {});
  const speaker = typeof data.speaker === "string" ? data.speaker.slice(0, 80) : null;
  const message = typeof data.message === "string" ? data.message.slice(0, 4000) : null;

  if (requiresShutdownLease) {
    const parsedLease = parseShutdownLease(data);
    if (!parsedLease.ok) return parsedLease.response;
    const lease = parsedLease.lease;
    const leaseCheck = buildShutdownLeaseSql("w.workday_id", lease);
    const result = await db.prepare(`
      INSERT OR IGNORE INTO company_events (event_id, workday_id, type, speaker, message, payload_json)
      SELECT ?, w.workday_id, ?, ?, ?, ?
        FROM company_workdays w
       WHERE w.workday_id = ?
         AND ${leaseCheck.sql}
    `).bind(data.event_id, data.type, speaker, message, payload, id, ...leaseCheck.bindings).run();
    if (result.meta?.changes) return json({ stored: true, inserted: true });
    if (!await hasLiveShutdownLease(db, id, lease)) return json({ error: LEASE_CONFLICT_ERROR }, 409);
    const exists = await db.prepare("SELECT workday_id FROM company_workdays WHERE workday_id = ?").bind(id).first();
    if (!exists) return json({ error: "Workday not found." }, 404);
    return json({ stored: true, inserted: false });
  }

  const exists = await db.prepare("SELECT workday_id FROM company_workdays WHERE workday_id = ?").bind(id).first();
  if (!exists) return json({ error: "Workday not found." }, 404);
  const result = await db.prepare(
    "INSERT OR IGNORE INTO company_events (event_id, workday_id, type, speaker, message, payload_json) VALUES (?, ?, ?, ?, ?, ?)"
  ).bind(data.event_id, id, data.type, speaker, message, payload).run();
  return json({ stored: true, inserted: Boolean(result.meta?.changes) });
}

async function listEvents(db, id, rawLimit) {
  const exists = await db.prepare("SELECT workday_id FROM company_workdays WHERE workday_id = ?").bind(id).first();
  if (!exists) return json({ error: "Workday not found." }, 404);
  const parsedLimit = Number(rawLimit ?? 100);
  const limit = Number.isInteger(parsedLimit) ? Math.max(1, Math.min(200, parsedLimit)) : 100;
  const { results = [] } = await db.prepare(
    "SELECT event_id, workday_id, type, speaker, message, payload_json, created_at FROM company_events WHERE workday_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?"
  ).bind(id, limit).all();
  const events = results.map((row) => {
    let payload = {};
    try { payload = JSON.parse(row.payload_json || "{}"); } catch { payload = {}; }
    return {
      event_id: row.event_id,
      workday_id: row.workday_id,
      type: row.type,
      speaker: row.speaker,
      message: row.message,
      payload,
      created_at: row.created_at
    };
  });
  return json({ events });
}

async function patchWorkday(db, id, data) {
  const expected = Number(data.expected_version);
  if (!Number.isInteger(expected) || expected < 1) return json({ error: "expected_version is required." }, 400);
  let result;
  if (data.status === "active" && typeof data.started_at === "string" && Number.isFinite(Date.parse(data.started_at))) {
    const startedAt = new Date(data.started_at).toISOString();
    const reviewAt = new Date(Date.parse(startedAt) + 5 * 60 * 60 * 1000).toISOString();
    // D1 batch is transactional: the active transition and its durable review
    // job either both commit or neither does. This prevents an active workday
    // from being left without its five-hour review after a partial failure.
    const batch = await db.batch([
      db.prepare(
        "UPDATE company_workdays SET status = 'active', started_at = ?, version = version + 1, updated_at = CURRENT_TIMESTAMP WHERE workday_id = ? AND status = 'waking' AND version = ? AND decision = 'approved'"
      ).bind(startedAt, id, expected),
      db.prepare(
        "INSERT OR IGNORE INTO company_runtime_jobs (job_id, workday_id, job_type, status, run_at) SELECT ?, workday_id, 'shutdown_review', 'pending', ? FROM company_workdays WHERE workday_id = ? AND status = 'active' AND started_at = ?"
      ).bind(`shutdown-review:${id}`, reviewAt, id, startedAt)
    ]);
    result = batch[0];
  } else if (data.shutdown_started === true) {
    const parsedLease = parseShutdownLease(data);
    if (!parsedLease.ok) return parsedLease.response;
    const lease = parsedLease.lease;
    const leaseCheck = buildShutdownLeaseSql("company_workdays.workday_id", lease);
    // Atomically mark shutdown intent only when the caller holds the live job lease
    // and shutdown_started_at has not already been recorded.
    result = await db.prepare(`
      UPDATE company_workdays
         SET shutdown_started_at = CURRENT_TIMESTAMP, version = version + 1, updated_at = CURRENT_TIMESTAMP
       WHERE workday_id = ? AND status = 'active' AND shutdown_started_at IS NULL
         AND version = ? AND decision = 'approved'
         AND ${leaseCheck.sql}
    `).bind(id, expected, ...leaseCheck.bindings).run();
    if (!result.meta?.changes) {
      if (!await hasLiveShutdownLease(db, id, lease)) return json({ error: LEASE_CONFLICT_ERROR }, 409);
      const current = await getWorkday(db, id);
      if (current?.status === "active" && current.shutdown_started_at) return json({ workday: current, already_shutting_down: true });
      return json({ error: "Workday version conflict or invalid shutdown intent." }, 409);
    }
    return json({ workday: await getWorkday(db, id) });
  } else if (data.status === "shutdown") {
    const parsedLease = parseShutdownLease(data);
    if (!parsedLease.ok) return parsedLease.response;
    const lease = parsedLease.lease;
    const leaseCheck = buildShutdownLeaseSql("company_workdays.workday_id", lease);
    // Fold both the all-agents-idle check and the live job lease check directly
    // into the UPDATE statement so neither can race with a concurrent writer.
    result = await db.prepare(`
      UPDATE company_workdays
         SET status = 'shutdown', version = version + 1, updated_at = CURRENT_TIMESTAMP
       WHERE workday_id = ? AND status = 'active' AND shutdown_started_at IS NOT NULL
         AND version = ? AND decision = 'approved'
         AND NOT EXISTS (
           SELECT 1 FROM company_agents a
            WHERE a.workday_id = company_workdays.workday_id AND a.status <> 'idle'
         )
         AND ${leaseCheck.sql}
    `).bind(id, expected, ...leaseCheck.bindings).run();
    if (!result.meta?.changes) {
      if (!await hasLiveShutdownLease(db, id, lease)) return json({ error: LEASE_CONFLICT_ERROR }, 409);
      const remaining = await db.prepare("SELECT COUNT(*) AS count FROM company_agents WHERE workday_id = ? AND status <> 'idle'").bind(id).first();
      const current = await getWorkday(db, id);
      if (current?.status === "shutdown") return json({ workday: current, already_shutdown: true });
      if (Number(remaining?.count) !== 0) return json({ error: "All agents must be idle before workday shutdown." }, 409);
      return json({ error: "Workday version conflict or invalid transition." }, 409);
    }
    return json({ workday: await getWorkday(db, id) });
  } else {
    return json({ error: "Invalid workday state transition." }, 400);
  }
  if (!result.meta?.changes) {
    const current = await getWorkday(db, id);
    if (data.status === "active" && current?.status === "active") return json({ workday: current, already_active: true });
    return json({ error: "Workday version conflict or invalid transition." }, 409);
  }
  return json({ workday: await getWorkday(db, id) });
}

async function claimRuntimeJob(db, data) {
  if (!validId(data.worker_id, 100)) {
    return json({ error: "A valid worker_id is required." }, 400);
  }
  if (data.job_id !== undefined && !validId(data.job_id, 160)) {
    return json({ error: "job_id must be a valid identifier." }, 400);
  }
  const parsedNow = parseOptionalNow(data.now);
  if (!parsedNow.ok) return parsedNow.response;
  const now = parsedNow.now;
  const leaseSeconds = Number.isInteger(data.lease_seconds) ? Math.max(30, Math.min(900, data.lease_seconds)) : 120;
  const leaseUntil = new Date(Date.parse(now) + leaseSeconds * 1000).toISOString();
  const includeNotDue = data.include_not_due === true && data.job_id !== undefined;
  const claimablePredicate = includeNotDue
    ? "(status = 'pending' OR (status = 'running' AND lease_until <= ?))"
    : "((status = 'pending' AND run_at <= ?) OR (status = 'running' AND lease_until <= ?))";
  const predicateBindings = includeNotDue ? [now] : [now, now];

  const job = data.job_id !== undefined
    ? await db.prepare(`
        UPDATE company_runtime_jobs
           SET status = 'running', worker_id = ?, lease_until = ?, attempts = attempts + 1, updated_at = CURRENT_TIMESTAMP
         WHERE job_id = ?
           AND ${claimablePredicate}
         RETURNING job_id, workday_id, job_type, run_at, attempts
      `).bind(data.worker_id, leaseUntil, data.job_id, ...predicateBindings).first()
    : await db.prepare(`
        UPDATE company_runtime_jobs
           SET status = 'running', worker_id = ?, lease_until = ?, attempts = attempts + 1, updated_at = CURRENT_TIMESTAMP
         WHERE job_id = (
           SELECT job_id FROM company_runtime_jobs
            WHERE ${claimablePredicate}
            ORDER BY run_at, created_at LIMIT 1
         )
         AND ${claimablePredicate}
         RETURNING job_id, workday_id, job_type, run_at, attempts
      `).bind(data.worker_id, leaseUntil, ...predicateBindings, ...predicateBindings).first();
  return json({ job: job || null, lease_until: job ? leaseUntil : null });
}

async function renewRuntimeJobLease(db, jobId, data) {
  if (!validId(data.worker_id, 100)) {
    return json({ error: "A valid worker_id is required." }, 400);
  }
  if (data.lease_attempt !== undefined && (!Number.isInteger(data.lease_attempt) || data.lease_attempt < 1)) {
    return json({ error: "lease_attempt must be a positive integer." }, 400);
  }
  const parsedNow = parseOptionalNow(data.now);
  if (!parsedNow.ok) return parsedNow.response;
  const now = parsedNow.now;
  const leaseSeconds = Number.isInteger(data.lease_seconds)
    ? Math.max(30, Math.min(900, data.lease_seconds)) : 120;
  const leaseUntil = new Date(Date.parse(now) + leaseSeconds * 1000).toISOString();
  const attemptClause = data.lease_attempt !== undefined ? " AND attempts = ?" : "";
  const bindings = data.lease_attempt !== undefined
    ? [leaseUntil, jobId, data.worker_id, now, data.lease_attempt]
    : [leaseUntil, jobId, data.worker_id, now];
  const result = await db.prepare(
    `UPDATE company_runtime_jobs SET lease_until = ?, updated_at = CURRENT_TIMESTAMP WHERE job_id = ? AND status = 'running' AND worker_id = ? AND lease_until > ?${attemptClause}`
  ).bind(...bindings).run();
  if (!result.meta?.changes) return json({ error: "Job lease was lost or expired." }, 409);
  return json({ renewed: true, lease_until: leaseUntil });
}

async function completeRuntimeJob(db, jobId, data) {
  if (!validId(data.worker_id, 100)) {
    return json({ error: "A valid worker_id is required." }, 400);
  }
  if (data.lease_attempt !== undefined && (!Number.isInteger(data.lease_attempt) || data.lease_attempt < 1)) {
    return json({ error: "lease_attempt must be a positive integer." }, 400);
  }
  const parsedNow = parseOptionalNow(data.now);
  if (!parsedNow.ok) return parsedNow.response;
  const now = parsedNow.now;
  const attemptClause = data.lease_attempt !== undefined ? " AND attempts = ?" : "";
  let result;
  if (data.reschedule_at !== undefined) {
    if (typeof data.reschedule_at !== "string" || !Number.isFinite(Date.parse(data.reschedule_at))) {
      return json({ error: "reschedule_at must be a valid timestamp." }, 400);
    }
    const bindings = data.lease_attempt !== undefined
      ? [new Date(data.reschedule_at).toISOString(), jobId, data.worker_id, now, data.lease_attempt]
      : [new Date(data.reschedule_at).toISOString(), jobId, data.worker_id, now];
    result = await db.prepare(
      `UPDATE company_runtime_jobs SET status = 'pending', run_at = ?, lease_until = NULL, worker_id = NULL, updated_at = CURRENT_TIMESTAMP WHERE job_id = ? AND status = 'running' AND worker_id = ? AND lease_until > ?${attemptClause}`
    ).bind(...bindings).run();
  } else {
    const bindings = data.lease_attempt !== undefined
      ? [jobId, data.worker_id, now, data.lease_attempt]
      : [jobId, data.worker_id, now];
    result = await db.prepare(
      `UPDATE company_runtime_jobs SET status = 'completed', lease_until = NULL, updated_at = CURRENT_TIMESTAMP WHERE job_id = ? AND status = 'running' AND worker_id = ? AND lease_until > ?${attemptClause}`
    ).bind(...bindings).run();
  }
  if (!result.meta?.changes) return json({ error: "Job lease was lost or expired, or job was not claimed by this worker." }, 409);
  return json({ completed: data.reschedule_at === undefined, rescheduled: data.reschedule_at !== undefined });
}


async function createCompanyTask(db, workdayId, data) {
  if (!validWorkdayId(workdayId)) return json({ error: "Invalid workday date." }, 400);
  const title = typeof data.title === "string" ? data.title.trim() : "";
  const description = typeof data.description === "string" ? data.description.trim() : "";
  const assigned = data.assigned_agent_id;
  const key = data.idempotency_key;
  const priority = data.priority === undefined ? 3 : Number(data.priority);
  const maxAttempts = data.max_attempts === undefined ? 3 : Number(data.max_attempts);
  const dependencies = data.depends_on;
  if (!title || title.length > 200 || description.length > 8000) return json({ error: "Task title (1-200 chars) and description (up to 8000 chars) are required." }, 400);
  if (!AGENT_IDS.has(assigned)) return json({ error: "A valid assigned_agent_id is required." }, 400);
  if (!Number.isInteger(priority) || priority < 1 || priority > 5 || !Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 10) return json({ error: "Invalid task priority or max_attempts." }, 400);
  if (typeof key !== "string" || !/^[a-zA-Z0-9:_-]{1,160}$/.test(key)) return json({ error: "A stable idempotency_key is required." }, 400);
  if (dependencies !== undefined && (!Array.isArray(dependencies) || dependencies.length > 30 || dependencies.some((id) => typeof id !== "string" || !/^[a-zA-Z0-9:_-]{1,160}$/.test(id)))) return json({ error: "depends_on must be an array of task IDs." }, 400);
  const workday = await db.prepare("SELECT status, decision FROM company_workdays WHERE workday_id = ?").bind(workdayId).first();
  if (!workday) return json({ error: "Workday not found." }, 404);
  if (workday.status !== "active" || workday.decision !== "approved") return json({ error: "Tasks can only be created during an approved active workday." }, 409);
  const uniqueDependencies = [...new Set(dependencies || [])];
  for (const dependencyId of uniqueDependencies) {
    const dependency = await db.prepare("SELECT task_id FROM company_tasks WHERE task_id = ? AND workday_id = ?").bind(dependencyId, workdayId).first();
    if (!dependency) return json({ error: "Every dependency must be an existing task in this workday." }, 400);
  }
  const taskId = `task:${workdayId}:${crypto.randomUUID()}`;
  const inserted = await db.prepare("INSERT OR IGNORE INTO company_tasks (task_id, workday_id, title, description, priority, assigned_agent_id, idempotency_key, max_attempts) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
    .bind(taskId, workdayId, title, description, priority, assigned, key, maxAttempts).run();
  if (!inserted.meta?.changes) {
    const existing = await db.prepare("SELECT * FROM company_tasks WHERE workday_id = ? AND idempotency_key = ?").bind(workdayId, key).first();
    if (!existing) return json({ error: "Task creation could not be confirmed." }, 500);
    return json({ task: existing, created: false });
  }
  if (uniqueDependencies.length) {
    await db.batch(uniqueDependencies.map((dependencyId) => db.prepare(
      "INSERT OR IGNORE INTO company_task_dependencies (task_id, depends_on_task_id) SELECT ?, ? WHERE EXISTS (SELECT 1 FROM company_tasks WHERE task_id = ?)"
    ).bind(taskId, dependencyId, taskId)));
  }
  return json({ task: await db.prepare("SELECT * FROM company_tasks WHERE task_id = ?").bind(taskId).first(), created: true }, 201);
}

async function listCompanyTasks(db, workdayId) {
  const workday = await db.prepare("SELECT workday_id FROM company_workdays WHERE workday_id = ?").bind(workdayId).first();
  if (!workday) return json({ error: "Workday not found." }, 404);
  const { results = [] } = await db.prepare("SELECT * FROM company_tasks WHERE workday_id = ? ORDER BY priority ASC, created_at ASC").bind(workdayId).all();
  return json({ tasks: results });
}

async function claimCompanyTask(db, data) {
  const { task_id: taskId, agent_id: agentId, worker_id: workerId } = data;
  if (typeof taskId !== "string" || typeof agentId !== "string" || !AGENT_IDS.has(agentId) ||
      typeof workerId !== "string" || !/^[a-zA-Z0-9:_-]{1,100}$/.test(workerId)) return json({ error: "Valid task_id, agent_id, and worker_id are required." }, 400);
  const now = typeof data.now === "string" && Number.isFinite(Date.parse(data.now)) ? new Date(data.now).toISOString() : new Date().toISOString();
  const leaseSeconds = Number.isInteger(data.lease_seconds) ? Math.max(30, Math.min(900, data.lease_seconds)) : 120;
  const leaseUntil = new Date(Date.parse(now) + leaseSeconds * 1000).toISOString();
  const result = await db.prepare(`
    UPDATE company_tasks SET status = 'running', lease_owner = ?, lease_until = ?,
      attempt_count = attempt_count + 1, started_at = COALESCE(started_at, ?), updated_at = CURRENT_TIMESTAMP
    WHERE task_id = ? AND assigned_agent_id = ? AND attempt_count < max_attempts
      AND (next_attempt_at IS NULL OR next_attempt_at <= ?)
      AND (status = 'queued' OR (status = 'running' AND lease_until <= ?))
      AND EXISTS (SELECT 1 FROM company_workdays w WHERE w.workday_id = company_tasks.workday_id AND w.status = 'active')
      AND EXISTS (SELECT 1 FROM company_agents a WHERE a.workday_id = company_tasks.workday_id AND a.agent_id = ? AND a.status = 'active')
      AND NOT EXISTS (
        SELECT 1 FROM company_task_dependencies d JOIN company_tasks parent ON parent.task_id = d.depends_on_task_id
        WHERE d.task_id = company_tasks.task_id AND parent.status <> 'completed'
      )
      AND NOT EXISTS (
        SELECT 1 FROM company_workday_breaks b
        WHERE b.workday_id = company_tasks.workday_id
          AND b.status IN ('entering', 'active', 'resuming')
      )
    RETURNING task_id, workday_id, title, description, priority, assigned_agent_id, attempt_count, max_attempts, lease_until
  `).bind(workerId, leaseUntil, now, taskId, agentId, now, now, agentId).first();
  if (result) return json({ task: result });
  const existing = await db.prepare("SELECT status, assigned_agent_id, attempt_count, max_attempts FROM company_tasks WHERE task_id = ?").bind(taskId).first();
  if (!existing) return json({ error: "Task not found." }, 404);
  return json({ error: "Task is not claimable: it may be assigned elsewhere, blocked by dependencies, inactive, leased, or out of attempts." }, 409);
}

async function renewCompanyTaskLease(db, taskId, data) {
  if (typeof data.worker_id !== "string" || !/^[a-zA-Z0-9:_-]{1,100}$/.test(data.worker_id)) {
    return json({ error: "A valid worker_id is required." }, 400);
  }
  const now = typeof data.now === "string" && Number.isFinite(Date.parse(data.now))
    ? new Date(data.now).toISOString() : new Date().toISOString();
  const leaseSeconds = Number.isInteger(data.lease_seconds)
    ? Math.max(30, Math.min(900, data.lease_seconds)) : 120;
  const leaseUntil = new Date(Date.parse(now) + leaseSeconds * 1000).toISOString();
  const result = await db.prepare(
    "UPDATE company_tasks SET lease_until = ?, updated_at = CURRENT_TIMESTAMP WHERE task_id = ? AND status = 'running' AND lease_owner = ? AND lease_until > ?"
  ).bind(leaseUntil, taskId, data.worker_id, now).run();
  if (!result.meta?.changes) return json({ error: "Task lease was lost or expired." }, 409);
  return json({ renewed: true, lease_until: leaseUntil });
}

async function finishCompanyTask(db, taskId, data) {
  if (typeof data.worker_id !== "string" || typeof data.status !== "string" ||
      !["completed", "failed"].includes(data.status) ||
      (data.result_summary !== undefined && (typeof data.result_summary !== "string" || data.result_summary.length > 4000))) return json({ error: "Valid worker_id, terminal status, and optional result_summary are required." }, 400);
  const now = typeof data.now === "string" && Number.isFinite(Date.parse(data.now)) ? new Date(data.now).toISOString() : new Date().toISOString();
  const current = await db.prepare(
    "SELECT attempt_count, max_attempts FROM company_tasks WHERE task_id = ? AND status = 'running' AND lease_owner = ? AND lease_until > ?"
  ).bind(taskId, data.worker_id, now).first();
  if (!current) return json({ error: "Task lease was lost, expired, or task was not claimed by this worker." }, 409);

  const retryable = data.status === "failed" && current.attempt_count < current.max_attempts;
  const retryDelaySeconds = retryable
    ? Math.min(900, 30 * (2 ** Math.max(0, current.attempt_count - 1)))
    : 0;
  const nextAttemptAt = retryable
    ? new Date(Date.parse(now) + retryDelaySeconds * 1000).toISOString()
    : null;
  const result = await db.prepare(`
    UPDATE company_tasks
       SET status = CASE WHEN ? = 'failed' AND attempt_count < max_attempts THEN 'queued' ELSE ? END,
           result_summary = ?, next_attempt_at = ?,
           lease_owner = NULL, lease_until = NULL,
           completed_at = CASE
             WHEN ? = 'completed' OR (? = 'failed' AND attempt_count >= max_attempts) THEN ?
             ELSE NULL END,
           updated_at = CURRENT_TIMESTAMP
     WHERE task_id = ? AND status = 'running' AND lease_owner = ? AND lease_until > ?
    RETURNING status, next_attempt_at, attempt_count, max_attempts
  `).bind(data.status, data.status, data.result_summary || null, nextAttemptAt,
    data.status, data.status, now, taskId, data.worker_id, now).first();
  if (!result) return json({ error: "Task lease was lost, expired, or task was not claimed by this worker." }, 409);
  return json({
    finished: true,
    status: result.status,
    retryable: result.status === "queued",
    next_attempt_at: result.next_attempt_at || null,
    attempt_count: result.attempt_count,
    max_attempts: result.max_attempts
  });
}

const AGENT_ROLES = Object.freeze({
  M1: "strategic_director",
  M2: "operations_manager",
  S1: "architect",
  S2: "security_lead",
  S3: "devops_lead",
  S4: "performance_lead",
  S5: "qa_lead",
  J1: "implementation",
  J2: "implementation",
  J3: "implementation",
  J4: "implementation",
  J5: "implementation",
  J6: "implementation",
  J7: "implementation",
  J8: "implementation"
});
const PATCH_PROPOSERS = new Set(["S1", "S3", "S4", "J1", "J2", "J3", "J4", "J5", "J6", "J7", "J8"]);
const PATCH_REVIEWERS = new Set(["M1", "M2", "S1", "S2", "S3", "S4", "S5"]);
const PATCH_ASSIGNERS = new Set(["Tod", "M1", "M2", "S1", "S2", "S5"]);
const PATCH_TEST_RUNNERS = new Set(["S1", "S2", "S3", "S4", "S5", "J1", "J2", "J3", "J4", "J5", "J6", "J7", "J8"]);
const PATCH_PROMOTERS = new Set(["Tod", "M1", "M2", "S1", "S2", "S3", "S5"]);
const PATCH_TERMINAL_STATES = new Set(["promoted", "rejected", "cancelled", "failed"]);
const FORBIDDEN_CALLER_STATUS_FIELDS = ["status", "security_review_status", "qa_review_status", "promotion_status"];
const MAX_PATCH_FILE_BYTES = 256 * 1024;
const MAX_PATCH_TOTAL_BYTES = 512 * 1024;
const MAX_PATCH_FILES = 20;
const PATCH_FORBIDDEN_SEGMENTS = new Set([".git", "node_modules", ".env", ".secrets"]);
const PATCH_ALLOWED_WORKSPACES = new Set(["company-runtime", "company-state-api"]);
const PATCH_SECRET_PATTERNS = Object.freeze([
  { name: "private_key", re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/ },
  { name: "gemini_key", re: /AIza[0-9A-Za-z_-]{20,}/ },
  { name: "github_token", re: /\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/ },
  { name: "api_key_token", re: /\bsk-[A-Za-z0-9_-]{16,}\b/ },
  { name: "bearer_secret", re: /authorization\s*[:=]\s*bearer\s+[A-Za-z0-9._-]{12,}/i },
  { name: "credential_assignment", re: /(?:api[_-]?key|access[_-]?token|client[_-]?secret|password)\s*[:=]\s*["']?[^\s"'&,;]{8,}/i }
]);
const PATCH_SECURITY_SENSITIVE_PATTERNS = Object.freeze([
  /^auth\//,
  /^plugins\//,
  /^migrations\//,
  /^\.github\/workflows\//,
  /^wrangler\.toml$/,
  /^worker\.js$/,
  /^company_state\.js$/,
  /^company-runtime\/src\/(?:repository-tool-policy|isolated-workspace-provider|logs-branch-writer|github-logs-storage-adapter|github-logs-audit|patch-review|server|state-client|gemini-agent-executor)\.js$/
]);

function rejectCallerStatusFields(data) {
  const present = FORBIDDEN_CALLER_STATUS_FIELDS.filter((field) => data?.[field] !== undefined);
  if (present.length > 0) {
    return json({ error: `Status fields are managed server-side and cannot be supplied by callers (${present.join(", ")}).` }, 400);
  }
  return null;
}

function validatePatchPath(input) {
  if (typeof input !== "string" || input.length === 0 || input.length > 240) {
    throw Object.assign(new Error("Repository path is invalid."), { status: 400 });
  }
  if (input.includes("\\") || input.startsWith("/") || /^[A-Za-z]:/.test(input)) {
    throw Object.assign(new Error("Repository path must be relative and use forward slashes."), { status: 400 });
  }
  const segments = input.split("/");
  if (segments.some((segment) =>
    !segment || segment === "." || segment === ".." || PATCH_FORBIDDEN_SEGMENTS.has(segment.toLowerCase()) || segment.startsWith(".env")
  )) {
    throw Object.assign(new Error("Repository path contains a forbidden segment."), { status: 400 });
  }
  return segments.join("/");
}

function isSecuritySensitivePatchPath(safePath) {
  return PATCH_SECURITY_SENSITIVE_PATTERNS.some((pattern) => pattern.test(safePath));
}

function findPatchSecrets(content) {
  const findings = [];
  for (const { name, re } of PATCH_SECRET_PATTERNS) {
    if (re.test(content)) findings.push(name);
  }
  return findings;
}

async function sha256Hex(text) {
  const bytes = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function safeJsonParse(raw, fallback) {
  try { return JSON.parse(raw); } catch { return fallback; }
}

function hasLatestLyraPass(testRuns, agentId, combinedSha256) {
  let latest = null;
  for (const run of testRuns) {
    if (run.runner_id === "S5" && run.runner_id !== agentId && run.proposal_sha256 === combinedSha256) {
      latest = run;
    }
  }
  return Boolean(latest && Number(latest.passed) === 1);
}

function evaluateStoredProposalPromotion(row, reviews, testRuns) {
  const missing = [];
  const rejected = reviews.find((review) => review.decision === "rejected");
  if (rejected) {
    return { allowed: false, missing: [`rejected_by:${rejected.reviewer_id}`] };
  }
  if (row.status === "cancelled") return { allowed: false, missing: ["proposal_cancelled"] };
  if (row.status === "promoted") return { allowed: false, missing: ["already_promoted"] };
  if (row.status === "failed") return { allowed: false, missing: ["promotion_failed"] };
  if (row.status === "changes_requested") missing.push("changes_requested_must_be_resolved");
  if (Number(row.security_sensitive) === 1 && row.security_review_status !== "approved") {
    missing.push("security_review_required:S2");
  }
  if (row.qa_review_status !== "approved") {
    missing.push("qa_review_required:S5");
  }
  if (!hasLatestLyraPass(testRuns, row.agent_id, row.combined_sha256)) {
    missing.push("independent_lyra_passing_tests_required:S5");
  }
  return { allowed: missing.length === 0, missing };
}

function formatPatchProposal(row, reviews = [], testRuns = []) {
  const affectedPaths = safeJsonParse(row.affected_paths_json, []);
  const changes = safeJsonParse(row.changes_json, []);
  const assignedReviewers = safeJsonParse(row.assigned_reviewers_json, []);
  const auditRefs = safeJsonParse(row.audit_refs_json, []);
  const promotionResult = row.promotion_result_json ? safeJsonParse(row.promotion_result_json, null) : null;
  const formattedReviews = reviews.map((review) => ({
    review_id: review.review_id,
    reviewer_id: review.reviewer_id,
    role: review.reviewer_role,
    decision: review.decision,
    note: review.note,
    proposal_version: review.proposal_version,
    idempotency_key: review.idempotency_key,
    audit_event_id: review.audit_event_id,
    created_at: review.created_at
  }));
  const formattedTests = testRuns.map((run) => ({
    test_run_id: run.test_run_id,
    runner_id: run.runner_id,
    role: run.runner_role,
    passed: Number(run.passed) === 1,
    summary: run.summary,
    workspace: run.workspace,
    command: run.command,
    proposal_sha256: run.proposal_sha256,
    proposal_version: run.proposal_version,
    idempotency_key: run.idempotency_key,
    audit_event_id: run.audit_event_id,
    created_at: run.created_at
  }));
  const promotionEval = evaluateStoredProposalPromotion(row, reviews, testRuns);
  return {
    proposal_id: row.proposal_id,
    workday_id: row.workday_id,
    task_id: row.task_id || null,
    agent_id: row.agent_id,
    title: row.title || "",
    description: row.description || "",
    primary_path: row.primary_path,
    affected_paths: affectedPaths,
    changes,
    combined_sha256: row.combined_sha256,
    byte_length: row.byte_length,
    security_sensitive: Number(row.security_sensitive) === 1,
    status: row.status,
    security_review_status: row.security_review_status,
    qa_review_status: row.qa_review_status,
    promotion_status: row.promotion_status,
    promotion_authorized_by: row.promotion_authorized_by || null,
    promotion_authorized_at: row.promotion_authorized_at || null,
    promotion_result: promotionResult,
    promoted_at: row.promoted_at || null,
    assigned_reviewers: assignedReviewers,
    audit_refs: auditRefs,
    reviews: formattedReviews,
    test_runs: formattedTests,
    promotion_allowed: promotionEval.allowed,
    promotion_missing: promotionEval.missing,
    version: row.version,
    created_at: row.created_at,
    updated_at: row.updated_at
  };
}

async function hydratePatchProposal(db, proposalId) {
  const row = await db.prepare("SELECT * FROM company_patch_proposals WHERE proposal_id = ?").bind(proposalId).first();
  if (!row) return null;
  const { results: reviews = [] } = await db.prepare(
    "SELECT * FROM company_patch_reviews WHERE proposal_id = ? ORDER BY created_at ASC, rowid ASC"
  ).bind(proposalId).all();
  const { results: testRuns = [] } = await db.prepare(
    "SELECT * FROM company_patch_test_runs WHERE proposal_id = ? ORDER BY created_at ASC, rowid ASC"
  ).bind(proposalId).all();
  return { row, reviews, testRuns, formatted: formatPatchProposal(row, reviews, testRuns) };
}

function appendAuditRef(row, eventId) {
  const refs = safeJsonParse(row.audit_refs_json, []);
  if (!refs.includes(eventId)) refs.push(eventId);
  return JSON.stringify(refs);
}

function boundedEventId(raw) {
  return String(raw).replace(/[^a-zA-Z0-9:_-]/g, "_").slice(0, 160);
}

async function createCompanyPatchProposal(db, workdayId, data) {
  const statusError = rejectCallerStatusFields(data);
  if (statusError) return statusError;
  if (!validWorkdayId(workdayId)) return json({ error: "Invalid workday date." }, 400);
  if (typeof data.agent_id !== "string" || !AGENT_IDS.has(data.agent_id)) {
    return json({ error: "A valid proposing agent_id is required." }, 400);
  }
  if (!PATCH_PROPOSERS.has(data.agent_id)) {
    return json({ error: `Agent ${data.agent_id} is not permitted to propose patches.` }, 403);
  }
  const workday = await db.prepare("SELECT workday_id FROM company_workdays WHERE workday_id = ?").bind(workdayId).first();
  if (!workday) return json({ error: "Workday not found." }, 404);

  const taskId = data.task_id ?? null;
  if (taskId !== null) {
    if (!validId(taskId, 160)) return json({ error: "Invalid task_id." }, 400);
    const task = await db.prepare("SELECT task_id FROM company_tasks WHERE task_id = ? AND workday_id = ?").bind(taskId, workdayId).first();
    if (!task) return json({ error: "task_id must reference an existing task in this workday." }, 400);
  }

  const rawChanges = Array.isArray(data.changes)
    ? data.changes
    : (data.path !== undefined ? [{ path: data.path, content: data.content }] : null);
  if (!rawChanges || rawChanges.length < 1 || rawChanges.length > MAX_PATCH_FILES) {
    return json({ error: `A patch proposal must include 1 to ${MAX_PATCH_FILES} file changes.` }, 400);
  }

  const encoder = new TextEncoder();
  const seenPaths = new Set();
  const changes = [];
  let totalBytes = 0;
  let securitySensitive = false;
  for (const item of rawChanges) {
    if (!item || typeof item !== "object") return json({ error: "Each file change must be an object." }, 400);
    const safePath = validatePatchPath(item.path);
    if (seenPaths.has(safePath)) return json({ error: `Duplicate file path in proposal: ${safePath}.` }, 400);
    seenPaths.add(safePath);
    if (typeof item.content !== "string") return json({ error: "Proposed patch content must be a UTF-8 string." }, 400);
    if (item.content.includes("\0")) return json({ error: "Binary content is not allowed in proposed patches." }, 400);
    const byteLength = encoder.encode(item.content).byteLength;
    if (byteLength > MAX_PATCH_FILE_BYTES) return json({ error: "Proposed file change exceeds maximum allowed size." }, 413);
    totalBytes += byteLength;
    if (totalBytes > MAX_PATCH_TOTAL_BYTES) return json({ error: "Proposed patch exceeds maximum total size." }, 413);
    const secrets = findPatchSecrets(item.content);
    if (secrets.length > 0) {
      return json({ error: `Proposed patch rejected: detected potential secret pattern (${secrets.join(", ")}).` }, 400);
    }
    const sensitive = isSecuritySensitivePatchPath(safePath);
    if (sensitive) securitySensitive = true;
    changes.push({
      path: safePath,
      content: item.content,
      byte_length: byteLength,
      sha256: await sha256Hex(item.content),
      security_sensitive: sensitive
    });
  }

  if (data.idempotency_key !== undefined && !validId(data.idempotency_key, 160)) {
    return json({ error: "idempotency_key must be a valid identifier." }, 400);
  }
  const idempotencyKey = data.idempotency_key || null;
  if (idempotencyKey) {
    const existing = await db.prepare(
      "SELECT proposal_id FROM company_patch_proposals WHERE workday_id = ? AND idempotency_key = ?"
    ).bind(workdayId, idempotencyKey).first();
    if (existing) {
      const hydrated = await hydratePatchProposal(db, existing.proposal_id);
      return json({ proposal: hydrated.formatted, created: false });
    }
  }

  const canonical = [...changes]
    .sort((a, b) => a.path.localeCompare(b.path))
    .map((item) => `${item.path}:${item.sha256}`)
    .join("\n");
  const combinedSha256 = await sha256Hex(canonical);
  const affectedPaths = changes.map((item) => item.path);
  const proposalId = `patch:${crypto.randomUUID()}`;
  const eventId = boundedEventId(`patch:${proposalId}:proposed`);
  const title = typeof data.title === "string" ? data.title.trim().slice(0, 200) : "";
  const description = typeof data.description === "string" ? data.description.trim().slice(0, 4000) : "";
  const eventPayload = JSON.stringify({
    proposal_id: proposalId,
    task_id: taskId,
    affected_paths: affectedPaths,
    combined_sha256: combinedSha256,
    security_sensitive: securitySensitive,
    byte_length: totalBytes
  });

  // Insert proposal and durable audit event in one atomic D1 batch.
  const batch = await db.batch([
    db.prepare(`
      INSERT OR IGNORE INTO company_patch_proposals (
        proposal_id, workday_id, task_id, agent_id, title, description,
        primary_path, affected_paths_json, changes_json, combined_sha256,
        byte_length, security_sensitive, status, security_review_status,
        qa_review_status, promotion_status, audit_refs_json, idempotency_key
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'proposed', ?, 'pending', 'not_promoted', ?, ?)
    `).bind(
      proposalId, workdayId, taskId, data.agent_id, title, description,
      affectedPaths[0], JSON.stringify(affectedPaths), JSON.stringify(changes), combinedSha256,
      totalBytes, securitySensitive ? 1 : 0, securitySensitive ? "pending" : "not_required",
      JSON.stringify([eventId]), idempotencyKey
    ),
    db.prepare(`
      INSERT OR IGNORE INTO company_events (event_id, workday_id, type, speaker, message, payload_json)
      SELECT ?, workday_id, 'patch_proposed', ?, ?, ?
        FROM company_patch_proposals
       WHERE proposal_id = ? AND workday_id = ?
    `).bind(
      eventId, data.agent_id,
      `Patch proposal created for ${affectedPaths.join(", ")}.`.slice(0, 4000),
      eventPayload, proposalId, workdayId
    )
  ]);

  if (!batch[0].meta?.changes && idempotencyKey) {
    const existing = await db.prepare(
      "SELECT proposal_id FROM company_patch_proposals WHERE workday_id = ? AND idempotency_key = ?"
    ).bind(workdayId, idempotencyKey).first();
    if (existing) {
      const hydrated = await hydratePatchProposal(db, existing.proposal_id);
      return json({ proposal: hydrated.formatted, created: false });
    }
  }
  const hydrated = await hydratePatchProposal(db, proposalId);
  if (!hydrated) return json({ error: "Patch proposal creation could not be confirmed." }, 500);
  return json({ proposal: hydrated.formatted, created: true }, 201);
}

async function listCompanyPatchProposals(db, workdayId, searchParams) {
  if (!validWorkdayId(workdayId)) return json({ error: "Invalid workday date." }, 400);
  const exists = await db.prepare("SELECT workday_id FROM company_workdays WHERE workday_id = ?").bind(workdayId).first();
  if (!exists) return json({ error: "Workday not found." }, 404);
  const clauses = ["workday_id = ?"];
  const bindings = [workdayId];
  const status = searchParams.get("status");
  if (status) { clauses.push("status = ?"); bindings.push(status); }
  const agentId = searchParams.get("agent_id");
  if (agentId) { clauses.push("agent_id = ?"); bindings.push(agentId); }
  const taskId = searchParams.get("task_id");
  if (taskId) { clauses.push("task_id = ?"); bindings.push(taskId); }
  const rawLimit = Number(searchParams.get("limit") ?? 100);
  const limit = Number.isInteger(rawLimit) ? Math.max(1, Math.min(200, rawLimit)) : 100;
  bindings.push(limit);
  const { results = [] } = await db.prepare(
    `SELECT proposal_id FROM company_patch_proposals WHERE ${clauses.join(" AND ")} ORDER BY created_at DESC, rowid DESC LIMIT ?`
  ).bind(...bindings).all();
  const proposals = [];
  for (const item of results) {
    const hydrated = await hydratePatchProposal(db, item.proposal_id);
    if (hydrated) proposals.push(hydrated.formatted);
  }
  return json({ proposals });
}

async function getLatestCompanyPatchProposal(db, searchParams) {
  const agentId = searchParams.get("agent_id");
  const rawPath = searchParams.get("path");
  const workdayId = searchParams.get("workday_id");
  if (typeof agentId !== "string" || !AGENT_IDS.has(agentId)) return json({ error: "Valid agent_id is required." }, 400);
  const safePath = validatePatchPath(rawPath);
  if (workdayId !== null && !validWorkdayId(workdayId)) return json({ error: "Invalid workday_id." }, 400);
  const row = workdayId
    ? await db.prepare(
        "SELECT proposal_id FROM company_patch_proposals WHERE workday_id = ? AND agent_id = ? AND primary_path = ? ORDER BY created_at DESC, rowid DESC LIMIT 1"
      ).bind(workdayId, agentId, safePath).first()
    : await db.prepare(
        "SELECT proposal_id FROM company_patch_proposals WHERE agent_id = ? AND primary_path = ? ORDER BY created_at DESC, rowid DESC LIMIT 1"
      ).bind(agentId, safePath).first();
  if (!row) return json({ proposal: null });
  const hydrated = await hydratePatchProposal(db, row.proposal_id);
  return json({ proposal: hydrated?.formatted || null });
}

async function assignPatchReviewers(db, proposalId, data) {
  const statusError = rejectCallerStatusFields(data);
  if (statusError) return statusError;
  const expected = Number(data.expected_version);
  if (!Number.isInteger(expected) || expected < 1) return json({ error: "expected_version is required." }, 400);
  if (typeof data.actor_id !== "string" || !PATCH_ASSIGNERS.has(data.actor_id)) {
    return json({ error: "Actor is not permitted to assign patch reviewers." }, 403);
  }
  if (!Array.isArray(data.reviewer_ids) || data.reviewer_ids.length < 1 || data.reviewer_ids.length > 10) {
    return json({ error: "reviewer_ids must contain 1 to 10 valid reviewers." }, 400);
  }
  if (!validId(data.idempotency_key, 120)) return json({ error: "A stable idempotency_key is required." }, 400);
  const hydrated = await hydratePatchProposal(db, proposalId);
  if (!hydrated) return json({ error: "Patch proposal not found." }, 404);
  const { row } = hydrated;

  const uniqueReviewers = [...new Set(data.reviewer_ids)];
  for (const reviewerId of uniqueReviewers) {
    if (typeof reviewerId !== "string" || !PATCH_REVIEWERS.has(reviewerId)) {
      return json({ error: `Reviewer ${reviewerId} is not permitted to review patches.` }, 403);
    }
    if (reviewerId === row.agent_id) {
      return json({ error: "Self-review assignment is forbidden." }, 403);
    }
  }

  const eventId = boundedEventId(`patch:${proposalId}:assign:${data.idempotency_key}`);
  const existingRefs = safeJsonParse(row.audit_refs_json, []);
  if (existingRefs.includes(eventId)) return json({ proposal: hydrated.formatted, idempotent: true });
  if (PATCH_TERMINAL_STATES.has(row.status)) {
    return json({ error: `Cannot assign reviewers to a proposal in terminal state '${row.status}'.` }, 409);
  }
  if (row.version !== expected) return json({ error: "Patch proposal version conflict; reload before retrying." }, 409);

  const nextStatus = (row.status === "proposed" || row.status === "changes_requested") ? "pending_review" : row.status;
  const nextAuditRefs = appendAuditRef(row, eventId);
  const nextAssigned = JSON.stringify([...new Set([...safeJsonParse(row.assigned_reviewers_json, []), ...uniqueReviewers])]);
  const nextVersion = expected + 1;
  const payload = JSON.stringify({ proposal_id: proposalId, actor_id: data.actor_id, reviewer_ids: uniqueReviewers, previous_status: row.status, status: nextStatus });

  const batch = await db.batch([
    db.prepare(`
      UPDATE company_patch_proposals
         SET status = ?, assigned_reviewers_json = ?, audit_refs_json = ?, version = version + 1, updated_at = CURRENT_TIMESTAMP
       WHERE proposal_id = ? AND version = ? AND status NOT IN ('promoted', 'rejected', 'cancelled', 'failed')
    `).bind(nextStatus, nextAssigned, nextAuditRefs, proposalId, expected),
    db.prepare(`
      INSERT OR IGNORE INTO company_events (event_id, workday_id, type, speaker, message, payload_json)
      SELECT ?, workday_id, 'patch_review_assigned', ?, ?, ?
        FROM company_patch_proposals
       WHERE proposal_id = ? AND version = ? AND audit_refs_json = ?
    `).bind(eventId, data.actor_id, `Assigned reviewers (${uniqueReviewers.join(", ")}) to ${proposalId}.`, payload, proposalId, nextVersion, nextAuditRefs)
  ]);
  if (!batch[0].meta?.changes) return json({ error: "Patch proposal version conflict; reload before retrying." }, 409);
  return json({ proposal: (await hydratePatchProposal(db, proposalId)).formatted });
}

async function submitPatchReview(db, proposalId, data) {
  const statusError = rejectCallerStatusFields(data);
  if (statusError) return statusError;
  const expected = Number(data.expected_version);
  if (!Number.isInteger(expected) || expected < 1) return json({ error: "expected_version is required." }, 400);
  if (typeof data.reviewer_id !== "string" || !AGENT_IDS.has(data.reviewer_id)) {
    return json({ error: "A valid reviewer_id is required." }, 400);
  }
  if (!["approved", "rejected", "changes_requested"].includes(data.decision)) {
    return json({ error: "Review decision must be 'approved', 'rejected', or 'changes_requested'." }, 400);
  }
  if (!validId(data.idempotency_key, 120)) return json({ error: "A stable idempotency_key is required." }, 400);

  const hydrated = await hydratePatchProposal(db, proposalId);
  if (!hydrated) return json({ error: "Patch proposal not found." }, 404);
  const { row, reviews, testRuns } = hydrated;

  if (data.reviewer_id === row.agent_id) {
    return json({ error: "Self-approval is forbidden: an agent cannot review its own patch." }, 403);
  }
  if (!PATCH_REVIEWERS.has(data.reviewer_id)) {
    return json({ error: `Agent ${data.reviewer_id} is not permitted to submit patch reviews.` }, 403);
  }
  if (reviews.some((item) => item.idempotency_key === data.idempotency_key)) {
    return json({ proposal: hydrated.formatted, idempotent: true });
  }
  if (PATCH_TERMINAL_STATES.has(row.status)) {
    return json({ error: `Cannot review a proposal in terminal state '${row.status}'.` }, 409);
  }
  if (reviews.some((item) => item.reviewer_id === data.reviewer_id && item.decision === data.decision)) {
    return json({ error: "Duplicate review decision from this reviewer." }, 409);
  }
  if (row.version !== expected) return json({ error: "Patch proposal version conflict; reload before retrying." }, 409);

  const reviewerRole = AGENT_ROLES[data.reviewer_id];
  const nextSecurityStatus = data.reviewer_id === "S2" ? data.decision : row.security_review_status;
  const nextQaStatus = data.reviewer_id === "S5" ? data.decision : row.qa_review_status;
  const securityOk = Number(row.security_sensitive) === 0 || nextSecurityStatus === "approved";
  const qaOk = nextQaStatus === "approved";
  const lyraPassed = hasLatestLyraPass(testRuns, row.agent_id, row.combined_sha256);

  let nextStatus;
  if (data.decision === "rejected") nextStatus = "rejected";
  else if (data.decision === "changes_requested") nextStatus = "changes_requested";
  else if (securityOk && qaOk && lyraPassed) nextStatus = "verified";
  else if (securityOk && qaOk) nextStatus = "approved";
  else nextStatus = "pending_review";

  const reviewId = `rev:${crypto.randomUUID()}`;
  const eventType = data.reviewer_id === "S2" ? "patch_security_reviewed" : "patch_reviewed";
  const eventId = boundedEventId(`patch:${proposalId}:review:${data.reviewer_id}:${data.idempotency_key}`);
  const nextAuditRefs = appendAuditRef(row, eventId);
  const nextVersion = expected + 1;
  const note = typeof data.note === "string" ? data.note.slice(0, 1000) : "";
  const payload = JSON.stringify({
    proposal_id: proposalId, review_id: reviewId, reviewer_id: data.reviewer_id, role: reviewerRole,
    decision: data.decision, status: nextStatus, security_review_status: nextSecurityStatus, qa_review_status: nextQaStatus
  });

  const batch = await db.batch([
    db.prepare(`
      UPDATE company_patch_proposals
         SET status = ?, security_review_status = ?, qa_review_status = ?, audit_refs_json = ?,
             version = version + 1, updated_at = CURRENT_TIMESTAMP
       WHERE proposal_id = ? AND version = ? AND status NOT IN ('promoted', 'rejected', 'cancelled', 'failed')
    `).bind(nextStatus, nextSecurityStatus, nextQaStatus, nextAuditRefs, proposalId, expected),
    db.prepare(`
      INSERT OR IGNORE INTO company_patch_reviews (
        review_id, proposal_id, reviewer_id, reviewer_role, decision, note,
        proposal_version, idempotency_key, audit_event_id
      )
      SELECT ?, proposal_id, ?, ?, ?, ?, ?, ?, ?
        FROM company_patch_proposals
       WHERE proposal_id = ? AND version = ? AND audit_refs_json = ?
    `).bind(
      reviewId, data.reviewer_id, reviewerRole, data.decision, note,
      nextVersion, data.idempotency_key, eventId, proposalId, nextVersion, nextAuditRefs
    ),
    db.prepare(`
      INSERT OR IGNORE INTO company_events (event_id, workday_id, type, speaker, message, payload_json)
      SELECT ?, workday_id, ?, ?, ?, ?
        FROM company_patch_proposals
       WHERE proposal_id = ? AND version = ? AND audit_refs_json = ?
    `).bind(
      eventId, eventType, data.reviewer_id,
      `Patch ${proposalId} reviewed (${data.decision}) by ${data.reviewer_id}.`,
      payload, proposalId, nextVersion, nextAuditRefs
    )
  ]);

  if (!batch[0].meta?.changes) return json({ error: "Patch proposal version conflict; reload before retrying." }, 409);
  return json({ proposal: (await hydratePatchProposal(db, proposalId)).formatted });
}

async function recordPatchTestRun(db, proposalId, data) {
  const statusError = rejectCallerStatusFields(data);
  if (statusError) return statusError;
  const expected = Number(data.expected_version);
  if (!Number.isInteger(expected) || expected < 1) return json({ error: "expected_version is required." }, 400);
  if (typeof data.runner_id !== "string" || !AGENT_IDS.has(data.runner_id)) {
    return json({ error: "A valid runner_id is required." }, 400);
  }
  if (typeof data.passed !== "boolean") return json({ error: "passed must be a boolean." }, 400);
  if (!validId(data.idempotency_key, 120)) return json({ error: "A stable idempotency_key is required." }, 400);
  if (data.workspace !== undefined && data.workspace !== null && !PATCH_ALLOWED_WORKSPACES.has(data.workspace)) {
    return json({ error: "Test workspace is not approved." }, 400);
  }
  if (data.command !== undefined && data.command !== null && data.command !== "npm test") {
    return json({ error: "Test command is not approved." }, 400);
  }

  const hydrated = await hydratePatchProposal(db, proposalId);
  if (!hydrated) return json({ error: "Patch proposal not found." }, 404);
  const { row, testRuns } = hydrated;

  if (!PATCH_TEST_RUNNERS.has(data.runner_id)) {
    return json({ error: `Agent ${data.runner_id} is not permitted to record test runs.` }, 403);
  }
  if (data.runner_id === row.agent_id) {
    return json({ error: "Independent test verification is required before promotion." }, 403);
  }
  if (testRuns.some((item) => item.idempotency_key === data.idempotency_key)) {
    return json({ proposal: hydrated.formatted, idempotent: true });
  }
  if (PATCH_TERMINAL_STATES.has(row.status)) {
    return json({ error: `Cannot record tests on a proposal in terminal state '${row.status}'.` }, 409);
  }
  if (data.proposal_sha256 !== undefined && data.proposal_sha256 !== row.combined_sha256) {
    return json({ error: "Test run SHA-256 does not match the current proposal content." }, 409);
  }
  if (row.version !== expected) return json({ error: "Patch proposal version conflict; reload before retrying." }, 409);

  const runnerRole = AGENT_ROLES[data.runner_id];
  let nextStatus = row.status;
  if (data.runner_id === "S5") {
    const securityOk = Number(row.security_sensitive) === 0 || row.security_review_status === "approved";
    const qaOk = row.qa_review_status === "approved";
    if (data.passed && row.status === "approved" && securityOk && qaOk) nextStatus = "verified";
    else if (!data.passed && row.status === "verified" && row.promotion_status === "not_promoted") nextStatus = "approved";
  }

  const testRunId = `tst:${crypto.randomUUID()}`;
  const eventType = data.runner_id === "S5" ? "patch_qa_verified" : "patch_test_recorded";
  const eventId = boundedEventId(`patch:${proposalId}:test:${data.runner_id}:${data.idempotency_key}`);
  const nextAuditRefs = appendAuditRef(row, eventId);
  const nextVersion = expected + 1;
  const summary = typeof data.summary === "string" ? data.summary.slice(0, 1000) : "";
  const payload = JSON.stringify({
    proposal_id: proposalId, test_run_id: testRunId, runner_id: data.runner_id, role: runnerRole,
    passed: data.passed, workspace: data.workspace || null, command: data.command || null,
    proposal_sha256: row.combined_sha256, status: nextStatus
  });

  const batch = await db.batch([
    db.prepare(`
      UPDATE company_patch_proposals
         SET status = ?, audit_refs_json = ?, version = version + 1, updated_at = CURRENT_TIMESTAMP
       WHERE proposal_id = ? AND version = ? AND status NOT IN ('promoted', 'rejected', 'cancelled', 'failed')
    `).bind(nextStatus, nextAuditRefs, proposalId, expected),
    db.prepare(`
      INSERT OR IGNORE INTO company_patch_test_runs (
        test_run_id, proposal_id, runner_id, runner_role, passed, summary,
        workspace, command, proposal_sha256, proposal_version, idempotency_key, audit_event_id
      )
      SELECT ?, proposal_id, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
        FROM company_patch_proposals
       WHERE proposal_id = ? AND version = ? AND audit_refs_json = ?
    `).bind(
      testRunId, data.runner_id, runnerRole, data.passed ? 1 : 0, summary,
      data.workspace || null, data.command || null, row.combined_sha256, nextVersion,
      data.idempotency_key, eventId, proposalId, nextVersion, nextAuditRefs
    ),
    db.prepare(`
      INSERT OR IGNORE INTO company_events (event_id, workday_id, type, speaker, message, payload_json)
      SELECT ?, workday_id, ?, ?, ?, ?
        FROM company_patch_proposals
       WHERE proposal_id = ? AND version = ? AND audit_refs_json = ?
    `).bind(
      eventId, eventType, data.runner_id,
      `Test verification ${data.passed ? "passed" : "failed"} for ${proposalId} (${data.runner_id}).`,
      payload, proposalId, nextVersion, nextAuditRefs
    )
  ]);

  if (!batch[0].meta?.changes) return json({ error: "Patch proposal version conflict; reload before retrying." }, 409);
  return json({ proposal: (await hydratePatchProposal(db, proposalId)).formatted });
}

async function cancelPatchProposal(db, proposalId, data) {
  const statusError = rejectCallerStatusFields(data);
  if (statusError) return statusError;
  const expected = Number(data.expected_version);
  if (!Number.isInteger(expected) || expected < 1) return json({ error: "expected_version is required." }, 400);
  if (typeof data.actor_id !== "string" || !validId(data.actor_id, 40)) return json({ error: "actor_id is required." }, 400);
  if (!validId(data.idempotency_key, 120)) return json({ error: "A stable idempotency_key is required." }, 400);
  const hydrated = await hydratePatchProposal(db, proposalId);
  if (!hydrated) return json({ error: "Patch proposal not found." }, 404);
  const { row } = hydrated;

  const canCancel = data.actor_id === row.agent_id || data.actor_id === "Tod" || data.actor_id === "M1" || data.actor_id === "M2";
  if (!canCancel) return json({ error: "Actor is not permitted to cancel this patch proposal." }, 403);
  const eventId = boundedEventId(`patch:${proposalId}:cancel:${data.idempotency_key}`);
  if (safeJsonParse(row.audit_refs_json, []).includes(eventId)) return json({ proposal: hydrated.formatted, idempotent: true });
  if (PATCH_TERMINAL_STATES.has(row.status)) {
    return json({ error: `Cannot cancel a proposal in terminal state '${row.status}'.` }, 409);
  }
  if (row.version !== expected) return json({ error: "Patch proposal version conflict; reload before retrying." }, 409);

  const nextAuditRefs = appendAuditRef(row, eventId);
  const nextVersion = expected + 1;
  const reason = typeof data.reason === "string" ? data.reason.slice(0, 1000) : "";
  const batch = await db.batch([
    db.prepare(`
      UPDATE company_patch_proposals
         SET status = 'cancelled', audit_refs_json = ?, version = version + 1, updated_at = CURRENT_TIMESTAMP
       WHERE proposal_id = ? AND version = ? AND status NOT IN ('promoted', 'rejected', 'cancelled', 'failed')
    `).bind(nextAuditRefs, proposalId, expected),
    db.prepare(`
      INSERT OR IGNORE INTO company_events (event_id, workday_id, type, speaker, message, payload_json)
      SELECT ?, workday_id, 'patch_cancelled', ?, ?, ?
        FROM company_patch_proposals
       WHERE proposal_id = ? AND version = ? AND audit_refs_json = ?
    `).bind(eventId, data.actor_id, `Patch ${proposalId} cancelled by ${data.actor_id}.`, JSON.stringify({ proposal_id: proposalId, actor_id: data.actor_id, reason }), proposalId, nextVersion, nextAuditRefs)
  ]);
  if (!batch[0].meta?.changes) return json({ error: "Patch proposal version conflict; reload before retrying." }, 409);
  return json({ proposal: (await hydratePatchProposal(db, proposalId)).formatted });
}

async function authorizePatchPromotion(db, proposalId, data) {
  const statusError = rejectCallerStatusFields(data);
  if (statusError) return statusError;
  const expected = Number(data.expected_version);
  if (!Number.isInteger(expected) || expected < 1) return json({ error: "expected_version is required." }, 400);
  if (typeof data.actor_id !== "string" || !PATCH_PROMOTERS.has(data.actor_id)) {
    return json({ error: "Actor is not permitted to authorize patch promotion." }, 403);
  }
  if (!validId(data.idempotency_key, 120)) return json({ error: "A stable idempotency_key is required." }, 400);
  const hydrated = await hydratePatchProposal(db, proposalId);
  if (!hydrated) return json({ error: "Patch proposal not found." }, 404);
  const { row, reviews, testRuns } = hydrated;

  if (data.actor_id === row.agent_id) {
    return json({ error: "Proposing agent cannot authorize promotion of its own patch." }, 403);
  }
  const eventId = boundedEventId(`patch:${proposalId}:promote_auth:${data.idempotency_key}`);
  if (safeJsonParse(row.audit_refs_json, []).includes(eventId)) return json({ proposal: hydrated.formatted, idempotent: true });
  if (row.promotion_status !== "not_promoted") {
    return json({ error: `Patch promotion is already '${row.promotion_status}'.` }, 409);
  }
  const check = evaluateStoredProposalPromotion(row, reviews, testRuns);
  if (!check.allowed || row.status !== "verified") {
    return json({ error: `Patch ${proposalId} cannot be promoted: ${check.missing.join(", ") || `status_${row.status}`}.` }, 409);
  }
  if (row.version !== expected) return json({ error: "Patch proposal version conflict; reload before retrying." }, 409);

  const authorizedAt = new Date().toISOString();
  const nextAuditRefs = appendAuditRef(row, eventId);
  const nextVersion = expected + 1;
  const batch = await db.batch([
    db.prepare(`
      UPDATE company_patch_proposals
         SET promotion_status = 'authorized', promotion_authorized_by = ?, promotion_authorized_at = ?,
             audit_refs_json = ?, version = version + 1, updated_at = CURRENT_TIMESTAMP
       WHERE proposal_id = ? AND version = ? AND status = 'verified' AND promotion_status = 'not_promoted'
    `).bind(data.actor_id, authorizedAt, nextAuditRefs, proposalId, expected),
    db.prepare(`
      INSERT OR IGNORE INTO company_events (event_id, workday_id, type, speaker, message, payload_json)
      SELECT ?, workday_id, 'patch_promotion_authorized', ?, ?, ?
        FROM company_patch_proposals
       WHERE proposal_id = ? AND version = ? AND audit_refs_json = ?
    `).bind(eventId, data.actor_id, `Promotion authorized for ${proposalId} by ${data.actor_id}.`, JSON.stringify({ proposal_id: proposalId, actor_id: data.actor_id, combined_sha256: row.combined_sha256 }), proposalId, nextVersion, nextAuditRefs)
  ]);
  if (!batch[0].meta?.changes) return json({ error: "Patch proposal version conflict or duplicate promotion attempt." }, 409);
  return json({ proposal: (await hydratePatchProposal(db, proposalId)).formatted });
}

async function completePatchPromotion(db, proposalId, data) {
  const statusError = rejectCallerStatusFields(data);
  if (statusError) return statusError;
  const expected = Number(data.expected_version);
  if (!Number.isInteger(expected) || expected < 1) return json({ error: "expected_version is required." }, 400);
  if (typeof data.actor_id !== "string" || !PATCH_PROMOTERS.has(data.actor_id)) {
    return json({ error: "Actor is not permitted to record patch promotion completion." }, 403);
  }
  if (!["promoted", "failed"].includes(data.outcome)) {
    return json({ error: "outcome must be 'promoted' or 'failed'." }, 400);
  }
  if (!validId(data.idempotency_key, 120)) return json({ error: "A stable idempotency_key is required." }, 400);
  const hydrated = await hydratePatchProposal(db, proposalId);
  if (!hydrated) return json({ error: "Patch proposal not found." }, 404);
  const { row } = hydrated;

  if (data.actor_id === row.agent_id) {
    return json({ error: "Proposing agent cannot complete promotion of its own patch." }, 403);
  }
  const eventId = boundedEventId(`patch:${proposalId}:promote_${data.outcome}:${data.idempotency_key}`);
  if (safeJsonParse(row.audit_refs_json, []).includes(eventId)) return json({ proposal: hydrated.formatted, idempotent: true });
  if (row.status !== "verified" || row.promotion_status !== "authorized") {
    return json({ error: "Patch promotion must be authorized from a verified proposal before completion." }, 409);
  }
  if (row.version !== expected) return json({ error: "Patch proposal version conflict; reload before retrying." }, 409);

  const promotedAt = data.outcome === "promoted" ? new Date().toISOString() : null;
  const promotionResultJson = JSON.stringify(data.result && typeof data.result === "object" ? data.result : {}).slice(0, 4000);
  const eventType = data.outcome === "promoted" ? "patch_promoted" : "patch_promotion_failed";
  const nextAuditRefs = appendAuditRef(row, eventId);
  const nextVersion = expected + 1;
  const batch = await db.batch([
    db.prepare(`
      UPDATE company_patch_proposals
         SET status = ?, promotion_status = ?, promoted_at = ?, promotion_result_json = ?,
             audit_refs_json = ?, version = version + 1, updated_at = CURRENT_TIMESTAMP
       WHERE proposal_id = ? AND version = ? AND status = 'verified' AND promotion_status = 'authorized'
    `).bind(data.outcome, data.outcome, promotedAt, promotionResultJson, nextAuditRefs, proposalId, expected),
    db.prepare(`
      INSERT OR IGNORE INTO company_events (event_id, workday_id, type, speaker, message, payload_json)
      SELECT ?, workday_id, ?, ?, ?, ?
        FROM company_patch_proposals
       WHERE proposal_id = ? AND version = ? AND audit_refs_json = ?
    `).bind(eventId, eventType, data.actor_id, `Patch ${proposalId} promotion ${data.outcome}.`, JSON.stringify({ proposal_id: proposalId, actor_id: data.actor_id, outcome: data.outcome }), proposalId, nextVersion, nextAuditRefs)
  ]);
  if (!batch[0].meta?.changes) return json({ error: "Patch proposal version conflict or duplicate promotion completion." }, 409);
  return json({ proposal: (await hydratePatchProposal(db, proposalId)).formatted });
}

const AUDIT_PRIVATE_REASONING_KEY = /^(?:chain[_-]?of[_-]?thought|private[_-]?reasoning|internal[_-]?reasoning|reasoning|thought|thinking|hidden[_-]?reasoning)$/i;
const AUDIT_SECRET_KEY = /^(?:api[_-]?key|x[_-]?api[_-]?key|token|access[_-]?token|refresh[_-]?token|session[_-]?token|bearer[_-]?token|client[_-]?secret|authorization|password|secret|credential|cookie|private[_-]?key)$/i;

function redactAuditValue(value, depth = 0) {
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
  if (Array.isArray(value)) return value.slice(0, 200).map((item) => redactAuditValue(item, depth + 1));
  if (value && typeof value === "object") {
    const output = {};
    for (const [key, item] of Object.entries(value).slice(0, 100)) {
      if (AUDIT_PRIVATE_REASONING_KEY.test(key)) {
        output[key] = "[STRIPPED_PRIVATE_REASONING]";
      } else if (AUDIT_SECRET_KEY.test(key)) {
        output[key] = "[REDACTED]";
      } else {
        output[key] = redactAuditValue(item, depth + 1);
      }
    }
    return output;
  }
  return String(value);
}

async function appendCanonicalAuditEvent(db, data) {
  if (!validId(data.event_id, 180) || !/^[a-z][a-z0-9_]{1,63}$/.test(data.event_type || "") ||
      !/^(?:M[12]|S[1-5]|J[1-8]|Tod|system)$/.test(data.agent_id || "")) {
    return json({ error: "A valid audit event ID, type, and agent ID are required." }, 400);
  }
  const payload = data.payload && typeof data.payload === "object" && !Array.isArray(data.payload)
    ? data.payload : {};
  const safePayload = JSON.stringify(redactAuditValue(payload));
  if (new TextEncoder().encode(safePayload).byteLength > 64 * 1024) {
    return json({ error: "Audit payload exceeds the maximum allowed size." }, 413);
  }
  const workdayId = data.workday_id == null ? null : data.workday_id;
  if (workdayId !== null && !validWorkdayId(workdayId)) return json({ error: "Invalid audit workday_id." }, 400);
  const eventDate = data.event_date == null ? new Date().toISOString().slice(0, 10) : data.event_date;
  if (!validWorkdayId(eventDate)) return json({ error: "Invalid audit event_date." }, 400);
  const result = await db.prepare(
    "INSERT INTO company_audit_events (event_id, workday_id, event_type, agent_id, payload_json, event_date) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(event_id) DO NOTHING"
  ).bind(data.event_id, workdayId, data.event_type, data.agent_id, safePayload, eventDate).run();
  if (result.meta?.changes === 1) return json({ stored: true, inserted: true, event_id: data.event_id });
  if (result.meta?.changes === 0) return json({ stored: true, inserted: false, event_id: data.event_id });
  return json({ error: "D1 audit insert could not be verified." }, 500);
}

async function listCanonicalAuditEvents(db, searchParams) {
  const clauses = [];
  const bindings = [];
  const eventDate = searchParams.get("date");
  if (eventDate !== null) {
    if (!validWorkdayId(eventDate)) return json({ error: "Invalid audit date filter." }, 400);
    clauses.push("event_date = ?");
    bindings.push(eventDate);
  }
  const workdayId = searchParams.get("workday_id");
  if (workdayId !== null) {
    if (!validWorkdayId(workdayId)) return json({ error: "Invalid audit workday_id filter." }, 400);
    clauses.push("workday_id = ?");
    bindings.push(workdayId);
  }
  const rawLimit = Number(searchParams.get("limit") ?? 200);
  const limit = Number.isInteger(rawLimit) ? Math.max(1, Math.min(500, rawLimit)) : 200;
  bindings.push(limit);
  const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
  const { results = [] } = await db.prepare(
    `SELECT event_id, workday_id, event_type, agent_id, payload_json, event_date, created_at FROM company_audit_events ${where} ORDER BY created_at ASC, event_id ASC LIMIT ?`
  ).bind(...bindings).all();
  const events = results.map((row) => ({
    event_id: row.event_id,
    workday_id: row.workday_id || null,
    event_type: row.event_type,
    agent_id: row.agent_id,
    payload: redactAuditValue(safeJsonParse(row.payload_json, {})),
    event_date: row.event_date,
    created_at: row.created_at
  }));
  return json({ events });
}

const MAX_LOG_ARCHIVE_BYTES = 4 * 1024 * 1024;
const LOG_SHA_RE = /^[a-f0-9]{64}$/;

async function getLogsArchive(db, date) {
  if (!validWorkdayId(date)) return json({ error: "Invalid log archive date." }, 400);
  const logPath = `logs/${date}.jsonl`;
  const row = await db.prepare(
    "SELECT log_path, content, version_sha, byte_length, updated_at FROM company_log_archives WHERE log_path = ?"
  ).bind(logPath).first();
  if (!row) return json({ error: "Log archive not found." }, 404);
  return json({
    path: row.log_path,
    content: row.content,
    sha: row.version_sha,
    byte_length: row.byte_length,
    updated_at: row.updated_at
  });
}

async function casLogsArchive(db, date, data) {
  if (!validWorkdayId(date)) return json({ error: "Invalid log archive date." }, 400);
  const expectedSha = data.expected_sha;
  if (expectedSha !== null && (typeof expectedSha !== "string" || !LOG_SHA_RE.test(expectedSha))) {
    return json({ error: "expected_sha must be null or a 64-character SHA-256 hex digest." }, 400);
  }
  if (typeof data.content !== "string") {
    return json({ error: "Archive content must be a UTF-8 string." }, 400);
  }
  const byteLength = new TextEncoder().encode(data.content).byteLength;
  if (byteLength > MAX_LOG_ARCHIVE_BYTES) {
    return json({ error: "Log archive exceeds maximum allowed size." }, 413);
  }
  const logPath = `logs/${date}.jsonl`;
  const nextSha = await sha256Hex(data.content);
  const result = expectedSha === null
    ? await db.prepare(
        "INSERT INTO company_log_archives (log_path, content, version_sha, byte_length) VALUES (?, ?, ?, ?) ON CONFLICT(log_path) DO NOTHING"
      ).bind(logPath, data.content, nextSha, byteLength).run()
    : await db.prepare(
        "UPDATE company_log_archives SET content = ?, version_sha = ?, byte_length = ?, updated_at = CURRENT_TIMESTAMP WHERE log_path = ? AND version_sha = ?"
      ).bind(data.content, nextSha, byteLength, logPath, expectedSha).run();
  if (result.meta?.changes === 1) {
    return json({ status: "success", path: logPath, sha: nextSha, byte_length: byteLength });
  }
  if (result.meta?.changes === 0) {
    return json({ status: "conflict", error: "Log archive version conflict." }, 409);
  }
  return json({ error: "Log archive CAS could not be verified." }, 500);
}

async function verifyConsoleSession(db, data) {
  const token = typeof data.session_token === "string" ? data.session_token.trim() : "";
  if (!token || token.length < 16 || token.length > 512) {
    return json({ authenticated: false, error: "Invalid session token." }, 401);
  }
  const parsedNow = parseOptionalNow(data.now);
  if (!parsedNow.ok) return parsedNow.response;
  const tokenHash = await sha256Hex(token);
  const row = await db.prepare(`
    SELECT u.id, u.email, u.display_name, u.role AS user_role, u.status AS user_status,
           s.expires_at, s.revoked_at, r.role AS console_role
      FROM user_sessions s
      JOIN users u ON u.id = s.user_id
      LEFT JOIN company_console_roles r ON r.user_id = u.id
     WHERE s.token_hash = ?
  `).bind(tokenHash).first();
  if (!row || row.revoked_at !== null || row.user_status !== "active" ||
      typeof row.expires_at !== "string" || row.expires_at <= parsedNow.now) {
    return json({ authenticated: false, error: "Session is invalid, revoked, or expired." }, 401);
  }
  const role = row.console_role || (row.user_role === "owner" ? "admin" : null);
  if (!role || !["viewer", "operator", "admin"].includes(role)) {
    return json({ authenticated: false, error: "Console role is not assigned to this user." }, 403);
  }
  return json({
    authenticated: true,
    user: {
      id: row.id,
      email: row.email,
      display_name: row.display_name || "",
      role
    }
  });
}

const BREAK_SEQUENCE_AGENTS = [
  "M1", "M2", "S1", "S2", "S3", "S4", "S5",
  "J1", "J2", "J3", "J4", "J5", "J6", "J7", "J8"
];

async function hydrateBreak(db, workdayId, breakId) {
  const row = await db.prepare(
    "SELECT break_id, workday_id, status, scheduled_start_at, scheduled_end_at, started_at, resume_started_at, ended_at, duration_ms, reason, announced_by, version, created_at, updated_at FROM company_workday_breaks WHERE workday_id = ? AND break_id = ?"
  ).bind(workdayId, breakId).first();
  if (!row) return null;
  const { results: agentStates = [] } = await db.prepare(
    "SELECT agent_id, sequence, status, checkpoint_json, checkpointed_at, entered_break_at, resumed_at FROM company_agent_break_states WHERE break_id = ? ORDER BY sequence ASC"
  ).bind(breakId).all();
  return {
    ...row,
    agent_states: agentStates.map((s) => ({
      agent_id: s.agent_id,
      sequence: s.sequence,
      status: s.status,
      checkpoint: safeJsonParse(s.checkpoint_json, {}),
      checkpointed_at: s.checkpointed_at || null,
      entered_break_at: s.entered_break_at || null,
      resumed_at: s.resumed_at || null
    }))
  };
}

async function scheduleWorkdayBreak(db, workdayId, data) {
  const breakId = typeof data.break_id === "string" ? data.break_id.trim() : "";
  if (!validId(breakId, 160)) return json({ error: "A valid break_id is required." }, 400);
  if (typeof data.scheduled_start_at !== "string" || !Number.isFinite(Date.parse(data.scheduled_start_at))) {
    return json({ error: "A valid scheduled_start_at timestamp is required." }, 400);
  }
  const scheduledStartAt = new Date(data.scheduled_start_at).toISOString();
  let scheduledEndAt = null;
  if (data.scheduled_end_at !== undefined && data.scheduled_end_at !== null) {
    if (typeof data.scheduled_end_at !== "string" || !Number.isFinite(Date.parse(data.scheduled_end_at))) {
      return json({ error: "scheduled_end_at must be a valid timestamp." }, 400);
    }
    scheduledEndAt = new Date(data.scheduled_end_at).toISOString();
    if (Date.parse(scheduledEndAt) <= Date.parse(scheduledStartAt)) {
      return json({ error: "scheduled_end_at must be after scheduled_start_at." }, 400);
    }
  }
  const reason = typeof data.reason === "string" ? data.reason.trim().slice(0, 500) : "";

  const existing = await hydrateBreak(db, workdayId, breakId);
  if (existing) return json({ break: existing, created: false });

  const workday = await db.prepare(
    "SELECT status, decision, shutdown_started_at FROM company_workdays WHERE workday_id = ?"
  ).bind(workdayId).first();
  if (!workday) return json({ error: "Workday not found." }, 404);
  if (workday.status !== "active" || workday.decision !== "approved" || workday.shutdown_started_at) {
    return json({ error: "Breaks can only be scheduled for an active, approved workday not shutting down." }, 409);
  }

  const statements = [
    db.prepare(
      "INSERT INTO company_workday_breaks (break_id, workday_id, status, scheduled_start_at, scheduled_end_at, reason, announced_by) VALUES (?, ?, 'scheduled', ?, ?, ?, 'Tod') ON CONFLICT(break_id) DO NOTHING"
    ).bind(breakId, workdayId, scheduledStartAt, scheduledEndAt, reason),
    ...BREAK_SEQUENCE_AGENTS.map((agentId, index) => db.prepare(
      "INSERT OR IGNORE INTO company_agent_break_states (break_id, workday_id, agent_id, sequence, status) VALUES (?, ?, ?, ?, 'active')"
    ).bind(breakId, workdayId, agentId, index + 1))
  ];
  await db.batch(statements);
  const created = await hydrateBreak(db, workdayId, breakId);
  if (!created) return json({ error: "Break creation could not be confirmed." }, 500);
  return json({ break: created, created: true }, 201);
}

async function beginWorkdayBreak(db, workdayId, breakId, data) {
  const parsedNow = parseOptionalNow(data?.now);
  if (!parsedNow.ok) return parsedNow.response;
  const now = parsedNow.now;

  const existing = await hydrateBreak(db, workdayId, breakId);
  if (!existing) return json({ error: "Break not found." }, 404);
  if (existing.status === "entering") return json({ break: existing, already_entering: true });
  if (existing.status === "active") return json({ break: existing, already_active: true });
  if (existing.status !== "scheduled") {
    return json({ error: `Cannot begin break in status '${existing.status}'.` }, 409);
  }

  try {
    const result = await db.prepare(`
      UPDATE company_workday_breaks
         SET status = 'entering', started_at = COALESCE(started_at, ?), version = version + 1, updated_at = CURRENT_TIMESTAMP
       WHERE workday_id = ? AND break_id = ? AND status = 'scheduled'
         AND EXISTS (SELECT 1 FROM company_workdays w WHERE w.workday_id = company_workday_breaks.workday_id AND w.status = 'active' AND w.shutdown_started_at IS NULL)
    `).bind(now, workdayId, breakId).run();
    if (!result.meta?.changes) {
      return json({ error: "Break could not be started because the workday is inactive or shutting down." }, 409);
    }
  } catch (error) {
    if (String(error?.message || "").includes("UNIQUE")) {
      return json({ error: "Another break is already open for this workday." }, 409);
    }
    throw error;
  }
  return json({ break: await hydrateBreak(db, workdayId, breakId), already_entering: false });
}

async function transitionBreakAgent(db, workdayId, breakId, agentId, data) {
  if (!AGENT_IDS.has(agentId)) return json({ error: "Unknown agent." }, 404);
  const action = data?.action;
  const sequence = data?.sequence;
  if (!["checkpoint", "pause", "resume"].includes(action)) {
    return json({ error: "action must be 'checkpoint', 'pause', or 'resume'." }, 400);
  }
  if (!Number.isInteger(sequence) || sequence < 1 || sequence > 15 ||
      BREAK_SEQUENCE_AGENTS[sequence - 1] !== agentId) {
    return json({ error: "Agent sequence does not match roster order." }, 400);
  }
  const parsedNow = parseOptionalNow(data?.now);
  if (!parsedNow.ok) return parsedNow.response;
  const now = parsedNow.now;

  if (action === "checkpoint") {
    const rawCheckpoint = data.checkpoint && typeof data.checkpoint === "object" && !Array.isArray(data.checkpoint)
      ? data.checkpoint
      : {};
    const safeCheckpoint = JSON.stringify(redactAuditValue(rawCheckpoint));
    if (new TextEncoder().encode(safeCheckpoint).byteLength > 16 * 1024) {
      return json({ error: "Checkpoint payload exceeds maximum allowed size." }, 413);
    }
    const result = await db.prepare(`
      UPDATE company_agent_break_states
         SET status = 'checkpointed', checkpoint_json = ?, checkpointed_at = ?
       WHERE break_id = ? AND workday_id = ? AND agent_id = ? AND sequence = ? AND status = 'active'
         AND EXISTS (SELECT 1 FROM company_workday_breaks b WHERE b.break_id = company_agent_break_states.break_id AND b.status = 'entering')
    `).bind(safeCheckpoint, now, breakId, workdayId, agentId, sequence).run();
    if (result.meta?.changes) return json({ transitioned: true, status: "checkpointed" });
    const row = await db.prepare("SELECT status FROM company_agent_break_states WHERE break_id = ? AND agent_id = ?").bind(breakId, agentId).first();
    if (!row) return json({ error: "Agent break state not found." }, 404);
    if (row.status === "checkpointed" || row.status === "on_break" || row.status === "resumed") {
      return json({ transitioned: false, status: row.status, already_checkpointed: true });
    }
    return json({ error: "Break is not in 'entering' state." }, 409);
  }

  if (action === "pause") {
    // Requires checkpointed status and all earlier agents in sequence already on_break.
    const result = await db.prepare(`
      UPDATE company_agent_break_states
         SET status = 'on_break', entered_break_at = ?
       WHERE break_id = ? AND workday_id = ? AND agent_id = ? AND sequence = ? AND status = 'checkpointed'
         AND EXISTS (SELECT 1 FROM company_workday_breaks b WHERE b.break_id = company_agent_break_states.break_id AND b.status = 'entering')
         AND NOT EXISTS (
           SELECT 1 FROM company_agent_break_states earlier
            WHERE earlier.break_id = company_agent_break_states.break_id
              AND earlier.sequence < company_agent_break_states.sequence
              AND earlier.status NOT IN ('on_break', 'resumed')
         )
    `).bind(now, breakId, workdayId, agentId, sequence).run();
    if (result.meta?.changes) return json({ transitioned: true, status: "on_break" });
    const row = await db.prepare("SELECT status FROM company_agent_break_states WHERE break_id = ? AND agent_id = ?").bind(breakId, agentId).first();
    if (!row) return json({ error: "Agent break state not found." }, 404);
    if (row.status === "on_break" || row.status === "resumed") {
      return json({ transitioned: false, status: row.status, already_paused: true });
    }
    return json({ error: "Agent must checkpoint first and pause sequentially after earlier agents." }, 409);
  }

  // action === "resume"
  const result = await db.prepare(`
    UPDATE company_agent_break_states
       SET status = 'resumed', resumed_at = ?
     WHERE break_id = ? AND workday_id = ? AND agent_id = ? AND sequence = ? AND status = 'on_break'
       AND EXISTS (SELECT 1 FROM company_workday_breaks b WHERE b.break_id = company_agent_break_states.break_id AND b.status = 'resuming')
       AND NOT EXISTS (
         SELECT 1 FROM company_agent_break_states earlier
          WHERE earlier.break_id = company_agent_break_states.break_id
            AND earlier.sequence < company_agent_break_states.sequence
            AND earlier.status <> 'resumed'
       )
  `).bind(now, breakId, workdayId, agentId, sequence).run();
  if (result.meta?.changes) return json({ transitioned: true, status: "resumed" });
  const row = await db.prepare("SELECT status FROM company_agent_break_states WHERE break_id = ? AND agent_id = ?").bind(breakId, agentId).first();
  if (!row) return json({ error: "Agent break state not found." }, 404);
  if (row.status === "resumed") return json({ transitioned: false, status: "resumed", already_resumed: true });
  return json({ error: "Break must be resuming and earlier agents must resume sequentially first." }, 409);
}

async function activateWorkdayBreak(db, workdayId, breakId) {
  const existing = await hydrateBreak(db, workdayId, breakId);
  if (!existing) return json({ error: "Break not found." }, 404);
  if (existing.status === "active") return json({ break: existing, already_active: true });
  const result = await db.prepare(`
    UPDATE company_workday_breaks
       SET status = 'active', version = version + 1, updated_at = CURRENT_TIMESTAMP
     WHERE workday_id = ? AND break_id = ? AND status = 'entering'
       AND NOT EXISTS (
         SELECT 1 FROM company_agent_break_states s
          WHERE s.break_id = company_workday_breaks.break_id AND s.status <> 'on_break'
       )
  `).bind(workdayId, breakId).run();
  if (!result.meta?.changes) {
    return json({ error: "All 15 agents must checkpoint and enter break state before activating the break." }, 409);
  }
  return json({ break: await hydrateBreak(db, workdayId, breakId) });
}

async function startWorkdayBreakResume(db, workdayId, breakId, data) {
  const parsedNow = parseOptionalNow(data?.now);
  if (!parsedNow.ok) return parsedNow.response;
  const now = parsedNow.now;
  const existing = await hydrateBreak(db, workdayId, breakId);
  if (!existing) return json({ error: "Break not found." }, 404);
  if (existing.status === "resuming") return json({ break: existing, already_resuming: true });
  if (existing.status === "completed") return json({ break: existing, already_completed: true });
  const result = await db.prepare(`
    UPDATE company_workday_breaks
       SET status = 'resuming', resume_started_at = COALESCE(resume_started_at, ?), version = version + 1, updated_at = CURRENT_TIMESTAMP
     WHERE workday_id = ? AND break_id = ? AND status = 'active'
  `).bind(now, workdayId, breakId).run();
  if (!result.meta?.changes) {
    return json({ error: `Cannot resume break from status '${existing.status}'.` }, 409);
  }
  return json({ break: await hydrateBreak(db, workdayId, breakId), already_resuming: false });
}

async function completeWorkdayBreak(db, workdayId, breakId, data) {
  const parsedNow = parseOptionalNow(data?.now);
  if (!parsedNow.ok) return parsedNow.response;
  const now = parsedNow.now;
  const existing = await hydrateBreak(db, workdayId, breakId);
  if (!existing) return json({ error: "Break not found." }, 404);
  if (existing.status === "completed") return json({ break: existing, already_completed: true });
  const startedMs = existing.started_at ? Date.parse(existing.started_at) : Date.parse(now);
  const durationMs = Math.max(0, Date.parse(now) - (Number.isFinite(startedMs) ? startedMs : Date.parse(now)));
  const result = await db.prepare(`
    UPDATE company_workday_breaks
       SET status = 'completed', ended_at = ?, duration_ms = ?, version = version + 1, updated_at = CURRENT_TIMESTAMP
     WHERE workday_id = ? AND break_id = ? AND status = 'resuming'
       AND NOT EXISTS (
         SELECT 1 FROM company_agent_break_states s
          WHERE s.break_id = company_workday_breaks.break_id AND s.status <> 'resumed'
       )
  `).bind(now, durationMs, workdayId, breakId).run();
  if (!result.meta?.changes) {
    return json({ error: "All 15 agents must resume sequentially before completing the break." }, 409);
  }
  return json({ break: await hydrateBreak(db, workdayId, breakId) });
}

async function cancelWorkdayBreak(db, workdayId, breakId) {
  const existing = await hydrateBreak(db, workdayId, breakId);
  if (!existing) return json({ error: "Break not found." }, 404);
  if (existing.status === "cancelled") return json({ break: existing, already_cancelled: true });
  const result = await db.prepare(
    "UPDATE company_workday_breaks SET status = 'cancelled', version = version + 1, updated_at = CURRENT_TIMESTAMP WHERE workday_id = ? AND break_id = ? AND status = 'scheduled'"
  ).bind(workdayId, breakId).run();
  if (!result.meta?.changes) {
    return json({ error: "Only scheduled breaks that have not started can be cancelled." }, 409);
  }
  return json({ break: await hydrateBreak(db, workdayId, breakId) });
}

export async function handleCompanyStateRequest(request, env, url) {
  if (!env.DB) return json({ error: "Durable D1 database binding is unavailable." }, 503);
  if (!env.COMPANY_STATE_API_TOKEN) return json({ error: "Company state API is not configured." }, 503);
  if (!safeEqual(readBearer(request), env.COMPANY_STATE_API_TOKEN)) return json({ error: "Unauthorized." }, 401);

  try {
    if (url.pathname === "/api/company/state/console-auth/verify" && request.method === "POST") {
      return await verifyConsoleSession(env.DB, await readJson(request));
    }
    const logsArchiveGet = url.pathname.match(/^\/api\/company\/state\/logs-archive\/(\d{4}-\d{2}-\d{2})$/);
    if (logsArchiveGet && request.method === "GET") {
      return await getLogsArchive(env.DB, logsArchiveGet[1]);
    }
    const logsArchiveCas = url.pathname.match(/^\/api\/company\/state\/logs-archive\/(\d{4}-\d{2}-\d{2})\/cas$/);
    if (logsArchiveCas && request.method === "PUT") {
      return await casLogsArchive(env.DB, logsArchiveCas[1], await readJson(request, MAX_LOG_ARCHIVE_BYTES + 4096));
    }
    if (url.pathname === "/api/company/state/audit-events" && request.method === "POST") {
      return await appendCanonicalAuditEvent(env.DB, await readJson(request, 80 * 1024));
    }
    if (url.pathname === "/api/company/state/audit-events" && request.method === "GET") {
      return await listCanonicalAuditEvents(env.DB, url.searchParams);
    }
    const breakSchedule = url.pathname.match(/^\/api\/company\/state\/workdays\/(\d{4}-\d{2}-\d{2})\/breaks$/);
    if (breakSchedule && !validWorkdayId(breakSchedule[1])) return json({ error: "Invalid workday date." }, 400);
    if (breakSchedule && request.method === "POST") {
      return await scheduleWorkdayBreak(env.DB, breakSchedule[1], await readJson(request));
    }
    const breakAgent = url.pathname.match(/^\/api\/company\/state\/workdays\/(\d{4}-\d{2}-\d{2})\/breaks\/([^/]+)\/agents\/([A-Z][0-9]+)$/);
    if (breakAgent && request.method === "PUT") {
      if (!validWorkdayId(breakAgent[1])) return json({ error: "Invalid workday date." }, 400);
      let breakId;
      try { breakId = decodeURIComponent(breakAgent[2]); } catch { return json({ error: "Invalid break ID." }, 400); }
      if (!validId(breakId, 160)) return json({ error: "Invalid break ID." }, 400);
      return await transitionBreakAgent(env.DB, breakAgent[1], breakId, breakAgent[3], await readJson(request, 32 * 1024));
    }
    const breakAction = url.pathname.match(/^\/api\/company\/state\/workdays\/(\d{4}-\d{2}-\d{2})\/breaks\/([^/]+)\/(begin|activate|start-resume|complete|cancel)$/);
    if (breakAction && request.method === "POST") {
      if (!validWorkdayId(breakAction[1])) return json({ error: "Invalid workday date." }, 400);
      let breakId;
      try { breakId = decodeURIComponent(breakAction[2]); } catch { return json({ error: "Invalid break ID." }, 400); }
      if (!validId(breakId, 160)) return json({ error: "Invalid break ID." }, 400);
      const body = await readJson(request).catch(() => ({}));
      if (breakAction[3] === "begin") return await beginWorkdayBreak(env.DB, breakAction[1], breakId, body);
      if (breakAction[3] === "activate") return await activateWorkdayBreak(env.DB, breakAction[1], breakId);
      if (breakAction[3] === "start-resume") return await startWorkdayBreakResume(env.DB, breakAction[1], breakId, body);
      if (breakAction[3] === "complete") return await completeWorkdayBreak(env.DB, breakAction[1], breakId, body);
      return await cancelWorkdayBreak(env.DB, breakAction[1], breakId);
    }
    const base = "/api/company/state/workdays";
    if (url.pathname === base && request.method === "POST") {
      return await createWorkday(env.DB, await readJson(request));
    }
    const collection = url.pathname.match(/^\/api\/company\/state\/workdays\/(\d{4}-\d{2}-\d{2})$/);
    if (collection && !validWorkdayId(collection[1])) return json({ error: "Invalid workday date." }, 400);
    if (collection && request.method === "GET") {
      const workday = await getWorkday(env.DB, collection[1]);
      return workday ? json(workday) : json({ error: "Workday not found." }, 404);
    }
    if (collection && request.method === "PATCH") {
      return await patchWorkday(env.DB, collection[1], await readJson(request));
    }
    const agent = url.pathname.match(/^\/api\/company\/state\/workdays\/(\d{4}-\d{2}-\d{2})\/agents\/([A-Z][0-9]+)$/);
    if (agent && !validWorkdayId(agent[1])) return json({ error: "Invalid workday date." }, 400);
    if (agent && request.method === "PUT") {
      return await transitionAgent(env.DB, agent[1], agent[2], await readJson(request));
    }

    const taskPrefix = "/api/company/state/workdays/";
    if (url.pathname.startsWith(taskPrefix) && url.pathname.endsWith("/tasks")) {
      const taskWorkdayId = url.pathname.slice(taskPrefix.length, -"/tasks".length);
      if (!validWorkdayId(taskWorkdayId)) return json({ error: "Invalid workday date." }, 400);
      if (request.method === "POST") return await createCompanyTask(env.DB, taskWorkdayId, await readJson(request));
      if (request.method === "GET") return await listCompanyTasks(env.DB, taskWorkdayId);
    }
    const renewTaskPrefix = "/api/company/state/tasks/";
    if (url.pathname.startsWith(renewTaskPrefix) && url.pathname.endsWith("/renew") && request.method === "POST") {
      let taskId;
      try { taskId = decodeURIComponent(url.pathname.slice(renewTaskPrefix.length, -"/renew".length)); }
      catch { return json({ error: "Invalid task ID." }, 400); }
      if (!validId(taskId, 160)) return json({ error: "Invalid task ID." }, 400);
      return await renewCompanyTaskLease(env.DB, taskId, await readJson(request));
    }
    const finishPrefix = "/api/company/state/tasks/";
    if (url.pathname.startsWith(finishPrefix) && url.pathname.endsWith("/finish") && request.method === "POST") {
      let taskId;
      try { taskId = decodeURIComponent(url.pathname.slice(finishPrefix.length, -"/finish".length)); }
      catch { return json({ error: "Invalid task ID." }, 400); }
      if (!validId(taskId, 160)) return json({ error: "Invalid task ID." }, 400);
      return await finishCompanyTask(env.DB, taskId, await readJson(request));
    }
    if (url.pathname === "/api/company/state/tasks/claim" && request.method === "POST") return await claimCompanyTask(env.DB, await readJson(request));
    if (url.pathname === "/api/company/state/jobs/claim" && request.method === "POST") {
      return await claimRuntimeJob(env.DB, await readJson(request));
    }
    const jobRenew = url.pathname.match(/^\/api\/company\/state\/jobs\/([^/]+)\/renew$/);
    if (jobRenew && request.method === "POST") {
      let jobId;
      try { jobId = decodeURIComponent(jobRenew[1]); } catch { return json({ error: "Invalid job ID." }, 400); }
      if (!validId(jobId, 160)) return json({ error: "Invalid job ID." }, 400);
      return await renewRuntimeJobLease(env.DB, jobId, await readJson(request));
    }
    const jobComplete = url.pathname.match(/^\/api\/company\/state\/jobs\/([^/]+)\/complete$/);
    if (jobComplete && request.method === "POST") {
      let jobId;
      try { jobId = decodeURIComponent(jobComplete[1]); } catch { return json({ error: "Invalid job ID." }, 400); }
      if (!validId(jobId, 160)) return json({ error: "Invalid job ID." }, 400);
      return await completeRuntimeJob(env.DB, jobId, await readJson(request));
    }
    const events = url.pathname.match(/^\/api\/company\/state\/workdays\/(\d{4}-\d{2}-\d{2})\/events$/);
    if (events && !validWorkdayId(events[1])) return json({ error: "Invalid workday date." }, 400);
    if (events && request.method === "POST") {
      return await appendEvent(env.DB, events[1], await readJson(request));
    }
    if (events && request.method === "GET") {
      return await listEvents(env.DB, events[1], url.searchParams.get("limit"));
    }

    const workdayPatches = url.pathname.match(/^\/api\/company\/state\/workdays\/(\d{4}-\d{2}-\d{2})\/patches$/);
    if (workdayPatches && !validWorkdayId(workdayPatches[1])) return json({ error: "Invalid workday date." }, 400);
    if (workdayPatches && request.method === "POST") {
      return await createCompanyPatchProposal(env.DB, workdayPatches[1], await readJson(request, 1_048_576));
    }
    if (workdayPatches && request.method === "GET") {
      return await listCompanyPatchProposals(env.DB, workdayPatches[1], url.searchParams);
    }
    if (url.pathname === "/api/company/state/patches/latest" && request.method === "GET") {
      return await getLatestCompanyPatchProposal(env.DB, url.searchParams);
    }
    const patchRoute = url.pathname.match(/^\/api\/company\/state\/patches\/([^/]+)(\/(?:assign|reviews|test-runs|cancel|promote\/authorize|promote\/complete))?$/);
    if (patchRoute) {
      let proposalId;
      try { proposalId = decodeURIComponent(patchRoute[1]); } catch { return json({ error: "Invalid patch proposal ID." }, 400); }
      if (!validId(proposalId, 160)) return json({ error: "Invalid patch proposal ID." }, 400);
      const subroute = patchRoute[2] || "";
      if (!subroute && request.method === "GET") {
        const hydrated = await hydratePatchProposal(env.DB, proposalId);
        return hydrated ? json({ proposal: hydrated.formatted }) : json({ error: "Patch proposal not found." }, 404);
      }
      if (subroute === "/assign" && request.method === "POST") {
        return await assignPatchReviewers(env.DB, proposalId, await readJson(request));
      }
      if (subroute === "/reviews" && request.method === "POST") {
        return await submitPatchReview(env.DB, proposalId, await readJson(request));
      }
      if (subroute === "/test-runs" && request.method === "POST") {
        return await recordPatchTestRun(env.DB, proposalId, await readJson(request));
      }
      if (subroute === "/cancel" && request.method === "POST") {
        return await cancelPatchProposal(env.DB, proposalId, await readJson(request));
      }
      if (subroute === "/promote/authorize" && request.method === "POST") {
        return await authorizePatchPromotion(env.DB, proposalId, await readJson(request));
      }
      if (subroute === "/promote/complete" && request.method === "POST") {
        return await completePatchPromotion(env.DB, proposalId, await readJson(request));
      }
    }
    return json({ error: "Company state route not found." }, 404);
  } catch (error) {
    const status = Number.isInteger(error?.status) ? error.status : 500;
    return json({ error: status >= 500 ? "Company state operation failed." : error.message }, status);
  }
}
