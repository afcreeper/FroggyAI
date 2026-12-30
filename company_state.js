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

async function readJson(request) {
  const text = await request.text();
  if (text.length > 32_768) throw Object.assign(new Error("Request body is too large."), { status: 413 });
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
  return { ...row, agents: results };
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

export async function handleCompanyStateRequest(request, env, url) {
  if (!env.DB) return json({ error: "Durable D1 database binding is unavailable." }, 503);
  if (!env.COMPANY_STATE_API_TOKEN) return json({ error: "Company state API is not configured." }, 503);
  if (!safeEqual(readBearer(request), env.COMPANY_STATE_API_TOKEN)) return json({ error: "Unauthorized." }, 401);

  try {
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
      const taskId = url.pathname.slice(renewTaskPrefix.length, -"/renew".length);
      if (!/^[a-zA-Z0-9:_-]{1,160}$/.test(taskId)) return json({ error: "Invalid task ID." }, 400);
      return await renewCompanyTaskLease(env.DB, taskId, await readJson(request));
    }
    const finishPrefix = "/api/company/state/tasks/";
    if (url.pathname.startsWith(finishPrefix) && url.pathname.endsWith("/finish") && request.method === "POST") {
      const taskId = url.pathname.slice(finishPrefix.length, -"/finish".length);
      if (!/^[a-zA-Z0-9:_-]{1,160}$/.test(taskId)) return json({ error: "Invalid task ID." }, 400);
      return await finishCompanyTask(env.DB, taskId, await readJson(request));
    }
    if (url.pathname === "/api/company/state/tasks/claim" && request.method === "POST") return await claimCompanyTask(env.DB, await readJson(request));
    if (url.pathname === "/api/company/state/jobs/claim" && request.method === "POST") {
      return await claimRuntimeJob(env.DB, await readJson(request));
    }
    const jobRenew = url.pathname.match(new RegExp("^/api/company/state/jobs/([a-zA-Z0-9:_-]{1,160})/renew$"));
    if (jobRenew && request.method === "POST") {
      return await renewRuntimeJobLease(env.DB, jobRenew[1], await readJson(request));
    }
    const jobComplete = url.pathname.match(/^\/api\/company\/state\/jobs\/([a-zA-Z0-9:_-]{1,160})\/complete$/);
    if (jobComplete && request.method === "POST") {
      return await completeRuntimeJob(env.DB, jobComplete[1], await readJson(request));
    }
    const events = url.pathname.match(/^\/api\/company\/state\/workdays\/(\d{4}-\d{2}-\d{2})\/events$/);
    if (events && !validWorkdayId(events[1])) return json({ error: "Invalid workday date." }, 400);
    if (events && request.method === "POST") {
      return await appendEvent(env.DB, events[1], await readJson(request));
    }
    if (events && request.method === "GET") {
      return await listEvents(env.DB, events[1], url.searchParams.get("limit"));
    }
    return json({ error: "Company state route not found." }, 404);
  } catch (error) {
    const status = Number.isInteger(error?.status) ? error.status : 500;
    return json({ error: status >= 500 ? "Company state operation failed." : error.message }, status);
  }
}
