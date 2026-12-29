import { randomUUID } from "node:crypto";
import { createCompanyStateClient } from "./state-client.js";
import { requestWorkdayDecision } from "./gemini-boss.js";
import { runShutdownSequence } from "./shutdown-orchestrator.js";

const POLL_INTERVAL_MS = 15_000;
const CONTINUE_REVIEW_DELAY_MS = 60 * 60 * 1000;
const LEASE_SECONDS = 120;
const LEASE_HEARTBEAT_MS = 30_000;

export class JobLeaseLostError extends Error {
  constructor(message = "The Company job lease was lost; processing stopped before further state changes.") {
    super(message);
    this.name = "JobLeaseLostError";
  }
}

export async function processReviewJob({ state, job, workerId, decide, now = new Date(), assertLease = async () => {} }) {
  if (!job || job.job_type !== "shutdown_review") {
    throw new TypeError("A claimed shutdown review job is required.");
  }
  await assertLease();
  const result = await runShutdownSequence({
    state,
    workdayId: job.workday_id,
    decide,
    now,
    reviewRequested: true,
    assertLease
  });

  let rescheduleAt;
  if (result.status === "continue_after_target" || result.status === "continue_until_target") {
    rescheduleAt = new Date(now.getTime() + CONTINUE_REVIEW_DELAY_MS).toISOString();
  } else if (result.status === "minimum_not_reached" || result.status === "review_not_due") {
    rescheduleAt = new Date(now.getTime() + 30 * 60 * 1000).toISOString();
  }
  await assertLease();
  await state.completeJob(job.job_id, { workerId, rescheduleAt });
  return result;
}

/**
 * Keep a claimed job alive while it is being processed. Any failed renewal
 * fences off subsequent orchestrator writes through assertLease. The caller
 * must leave the job uncompleted so the durable lease can expire and be reclaimed.
 */
export async function withLeaseHeartbeat({
  state,
  jobId,
  workerId,
  work,
  intervalMs = LEASE_HEARTBEAT_MS,
  log = () => {}
}) {
  if (typeof state?.renewJobLease !== "function") {
    throw new TypeError("The state client must support job lease renewal.");
  }
  if (typeof work !== "function") throw new TypeError("Lease work callback is required.");

  let lostError = null;
  let renewalInFlight = Promise.resolve();
  let stopped = false;
  const assertLease = async () => {
    if (lostError) throw lostError;
  };
  const timer = setInterval(() => {
    if (stopped || lostError) return;
    renewalInFlight = state.renewJobLease(jobId, { workerId, leaseSeconds: LEASE_SECONDS })
      .catch((error) => {
        lostError = new JobLeaseLostError(error?.message || "Lease renewal failed.");
        log(`Company job ${jobId} lease renewal failed; stopping further writes.`);
      });
  }, intervalMs);
  timer.unref?.();

  try {
    const result = await work(assertLease);
    await renewalInFlight;
    await assertLease();
    return result;
  } finally {
    stopped = true;
    clearInterval(timer);
    await renewalInFlight;
  }
}

export async function runCompanyWorker({
  env = process.env,
  state = createCompanyStateClient({
    baseUrl: env.COMPANY_STATE_API_URL,
    token: env.COMPANY_STATE_API_TOKEN
  }),
  decide = requestWorkdayDecision,
  workerId = `pond-worker:${randomUUID()}`,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  shouldStop = () => false,
  log = (message) => console.log(message)
} = {}) {
  if (!env.GEMINI_API_KEY?.trim()) throw new TypeError("GEMINI_API_KEY is required.");
  if (!env.COMPANY_STATE_API_URL || !env.COMPANY_STATE_API_TOKEN) {
    throw new TypeError("Durable Company state API configuration is required.");
  }

  log("The Pond background worker started.");
  while (!shouldStop()) {
    try {
      const claimed = await state.claimJob({ workerId, leaseSeconds: LEASE_SECONDS });
      if (claimed.job) {
        log(`Claimed Company job ${claimed.job.job_id}.`);
        const result = await withLeaseHeartbeat({
          state,
          jobId: claimed.job.job_id,
          workerId,
          log,
          work: (assertLease) => processReviewJob({
            state,
            job: claimed.job,
            workerId,
            now: new Date(),
            assertLease,
            decide: ({ now, ...context }) => decide({
              apiKey: env.GEMINI_API_KEY,
              model: env.GEMINI_MODEL,
              date: now,
              timezone: "Asia/Kolkata",
              ...context
            })
          })
        });
        log(`Company job ${claimed.job.job_id} finished with status ${result.status}.`);
      } else {
        await sleep(POLL_INTERVAL_MS);
      }
    } catch (error) {
      log(`Company worker operation failed: ${error?.message || "unknown error"}`);
      await sleep(POLL_INTERVAL_MS);
    }
  }
  log("The Pond background worker stopped.");
}

if (process.argv[1] && new URL(import.meta.url).pathname === process.argv[1]) {
  runCompanyWorker().catch((error) => {
    console.error(`The Pond background worker could not start: ${error.message}`);
    process.exitCode = 1;
  });
}
