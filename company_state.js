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

async function transitionAgent(db, id, agentId, data) {
  if (!AGENT_IDS.has(agentId)) return json({ error: "Unknown agent." }, 404);
  if (!Number.isInteger(data.sequence) || data.sequence < 1 || data.sequence > 15 ||
      !["active", "idle"].includes(data.status)) {
    return json({ error: "A valid ordered agent transition is required." }, 400);
  }
  const workday = await db.prepare("SELECT status, shutdown_started_at FROM company_workdays WHERE workday_id = ?").bind(id).first();
  if (!workday) return json({ error: "Workday not found." }, 404);

  if (data.status === "active") {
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

  if (workday.status !== "active" || !workday.shutdown_started_at) return json({ error: "Shutdown transitions require a durable shutdown intent." }, 409);
  const originalSequence = 16 - data.sequence;
  const result = await db.prepare(`
    UPDATE company_agents SET status = 'idle', updated_at = CURRENT_TIMESTAMP
     WHERE workday_id = ? AND agent_id = ? AND sequence = ? AND status = 'active'
       AND NOT EXISTS (
         SELECT 1 FROM company_agents later
          WHERE later.workday_id = company_agents.workday_id
            AND later.sequence > company_agents.sequence AND later.status <> 'idle'
       )
  `).bind(id, agentId, originalSequence).run();
  if (result.meta?.changes) return json({ transitioned: true });
  const existing = await db.prepare("SELECT status, sequence FROM company_agents WHERE workday_id = ? AND agent_id = ?").bind(id, agentId).first();
  if (existing?.status === "idle" && existing.sequence === originalSequence) return json({ transitioned: false, already_idle: true });
  return json({ error: "Shutdown transition is out of order or the agent record is missing." }, 409);
}

async function appendEvent(db, id, data) {
  if (typeof data.event_id !== "string" || !/^[a-zA-Z0-9:_-]{1,160}$/.test(data.event_id)) {
    return json({ error: "A stable event_id is required." }, 400);
  }
  if (typeof data.type !== "string" || !/^[a-zA-Z0-9:_-]{1,100}$/.test(data.type)) {
    return json({ error: "A valid event type is required." }, 400);
  }
  const exists = await db.prepare("SELECT workday_id FROM company_workdays WHERE workday_id = ?").bind(id).first();
  if (!exists) return json({ error: "Workday not found." }, 404);
  const payload = JSON.stringify(data.payload && typeof data.payload === "object" ? data.payload : {});
  const result = await db.prepare(
    "INSERT OR IGNORE INTO company_events (event_id, workday_id, type, speaker, message, payload_json) VALUES (?, ?, ?, ?, ?, ?)"
  ).bind(data.event_id, id, data.type, typeof data.speaker === "string" ? data.speaker.slice(0, 80) : null,
    typeof data.message === "string" ? data.message.slice(0, 4000) : null, payload).run();
  return json({ stored: true, inserted: Boolean(result.meta?.changes) });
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
    result = await db.prepare(
      "UPDATE company_workdays SET shutdown_started_at = COALESCE(shutdown_started_at, CURRENT_TIMESTAMP), version = version + 1, updated_at = CURRENT_TIMESTAMP WHERE workday_id = ? AND status = 'active' AND version = ? AND decision = 'approved'"
    ).bind(id, expected).run();
    if (!result.meta?.changes) {
      const current = await getWorkday(db, id);
      if (current?.status === "active" && current.shutdown_started_at) return json({ workday: current, already_shutting_down: true });
      return json({ error: "Workday version conflict or invalid shutdown intent." }, 409);
    }
    return json({ workday: await getWorkday(db, id) });
  } else if (data.status === "shutdown") {
    const remaining = await db.prepare("SELECT COUNT(*) AS count FROM company_agents WHERE workday_id = ? AND status <> 'idle'").bind(id).first();
    if (Number(remaining?.count) !== 0) return json({ error: "All agents must be idle before workday shutdown." }, 409);
    result = await db.prepare(
      "UPDATE company_workdays SET status = 'shutdown', version = version + 1, updated_at = CURRENT_TIMESTAMP WHERE workday_id = ? AND status = 'active' AND shutdown_started_at IS NOT NULL AND version = ? AND decision = 'approved'"
    ).bind(id, expected).run();
  } else {
    return json({ error: "Invalid workday state transition." }, 400);
  }
  if (!result.meta?.changes) {
    const current = await getWorkday(db, id);
    if (data.status === "active" && current?.status === "active") return json({ workday: current, already_active: true });
    if (data.status === "shutdown" && current?.status === "shutdown") return json({ workday: current, already_shutdown: true });
    return json({ error: "Workday version conflict or invalid transition." }, 409);
  }
  return json({ workday: await getWorkday(db, id) });
}

async function claimRuntimeJob(db, data) {
  if (typeof data.worker_id !== "string" || !/^[a-zA-Z0-9:_-]{1,100}$/.test(data.worker_id)) {
    return json({ error: "A valid worker_id is required." }, 400);
  }
  const now = typeof data.now === "string" && Number.isFinite(Date.parse(data.now)) ? new Date(data.now).toISOString() : new Date().toISOString();
  const leaseSeconds = Number.isInteger(data.lease_seconds) ? Math.max(30, Math.min(900, data.lease_seconds)) : 120;
  const leaseUntil = new Date(Date.parse(now) + leaseSeconds * 1000).toISOString();
  const job = await db.prepare(`
    UPDATE company_runtime_jobs
       SET status = 'running', worker_id = ?, lease_until = ?, attempts = attempts + 1, updated_at = CURRENT_TIMESTAMP
     WHERE job_id = (
       SELECT job_id FROM company_runtime_jobs
        WHERE (status = 'pending' AND run_at <= ?)
           OR (status = 'running' AND lease_until <= ?)
        ORDER BY run_at, created_at LIMIT 1
     )
     AND ((status = 'pending' AND run_at <= ?) OR (status = 'running' AND lease_until <= ?))
     RETURNING job_id, workday_id, job_type, run_at, attempts
  `).bind(data.worker_id, leaseUntil, now, now, now, now).first();
  return json({ job: job || null, lease_until: job ? leaseUntil : null });
}

async function renewRuntimeJobLease(db, jobId, data) {
  if (typeof data.worker_id !== "string" || !/^[a-zA-Z0-9:_-]{1,100}$/.test(data.worker_id)) {
    return json({ error: "A valid worker_id is required." }, 400);
  }
  const now = typeof data.now === "string" && Number.isFinite(Date.parse(data.now))
    ? new Date(data.now).toISOString() : new Date().toISOString();
  const leaseSeconds = Number.isInteger(data.lease_seconds)
    ? Math.max(30, Math.min(900, data.lease_seconds)) : 120;
  const leaseUntil = new Date(Date.parse(now) + leaseSeconds * 1000).toISOString();
  const result = await db.prepare(
    "UPDATE company_runtime_jobs SET lease_until = ?, updated_at = CURRENT_TIMESTAMP WHERE job_id = ? AND status = 'running' AND worker_id = ? AND lease_until > ?"
  ).bind(leaseUntil, jobId, data.worker_id, now).run();
  if (!result.meta?.changes) return json({ error: "Job lease was lost or expired." }, 409);
  return json({ renewed: true, lease_until: leaseUntil });
}

async function completeRuntimeJob(db, jobId, data) {
  if (typeof data.worker_id !== "string" || !/^[a-zA-Z0-9:_-]{1,100}$/.test(data.worker_id)) {
    return json({ error: "A valid worker_id is required." }, 400);
  }
  let result;
  if (data.reschedule_at !== undefined) {
    if (typeof data.reschedule_at !== "string" || !Number.isFinite(Date.parse(data.reschedule_at))) {
      return json({ error: "reschedule_at must be a valid timestamp." }, 400);
    }
    result = await db.prepare(
      "UPDATE company_runtime_jobs SET status = 'pending', run_at = ?, lease_until = NULL, worker_id = NULL, updated_at = CURRENT_TIMESTAMP WHERE job_id = ? AND status = 'running' AND worker_id = ?"
    ).bind(new Date(data.reschedule_at).toISOString(), jobId, data.worker_id).run();
  } else {
    result = await db.prepare(
      "UPDATE company_runtime_jobs SET status = 'completed', lease_until = NULL, updated_at = CURRENT_TIMESTAMP WHERE job_id = ? AND status = 'running' AND worker_id = ?"
    ).bind(jobId, data.worker_id).run();
  }
  if (!result.meta?.changes) return json({ error: "Job lease was lost or job was not claimed by this worker." }, 409);
  return json({ completed: data.reschedule_at === undefined, rescheduled: data.reschedule_at !== undefined });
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
    return json({ error: "Company state route not found." }, 404);
  } catch (error) {
    const status = Number.isInteger(error?.status) ? error.status : 500;
    return json({ error: status >= 500 ? "Company state operation failed." : error.message }, status);
  }
}
