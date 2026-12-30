import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import { createCompanyStateClient } from "./state-client.js";
import { requestShutdownDecision } from "./gemini-boss.js";
import { runShutdownSequence } from "./shutdown-orchestrator.js";
import { processPendingAgentTasks } from "./agent-task-poller.js";
import { getWorkdayId } from "./wake-orchestrator.js";
import { createWorkerRuntimeOptions } from "./production-worker-bootstrap.js";
import { runBreakEntrySequence, runBreakResumeSequence } from "./break-orchestrator.js";

const POLL_INTERVAL_MS = 15_000;
const CONTINUE_REVIEW_DELAY_MS = 60 * 60 * 1000;

export async function withLeaseHeartbeat({ state, jobId, workerId, leaseAttempt, work, intervalMs = 30_000, log = () => {} }) {
  let renewalInFlight = false;
  let leaseLostError = null;
  const assertLease = () => { if (leaseLostError) throw leaseLostError; };
  const timer = setInterval(async () => {
    if (renewalInFlight || leaseLostError) return;
    renewalInFlight = true;
    try {
      const renewed = await state.renewJobLease(jobId, {
        workerId, leaseSeconds: 120,
        ...(leaseAttempt !== undefined ? { leaseAttempt } : {})
      });
      if (renewed?.renewed === false) throw new Error("Lease renewal was rejected.");
    } catch {
      leaseLostError = new Error(`Company job lease lost for ${jobId}; refusing further side effects.`);
      log(`Could not renew Company job lease ${jobId}; stopping leased work.`);
      clearInterval(timer);
    } finally { renewalInFlight = false; }
  }, intervalMs);
  timer.unref?.();
  try {
    assertLease();
    const result = await work({ assertLease });
    assertLease();
    return result;
  } finally {
    clearInterval(timer);
    while (renewalInFlight) await new Promise((resolve) => setTimeout(resolve, 10));
    assertLease();
  }
}

export async function processReviewJob({ state, job, workerId, decide, now = new Date(), leaseNow, heartbeatIntervalMs = 30_000 }) {
  if (!job || job.job_type !== "shutdown_review") throw new TypeError("A claimed shutdown review job is required.");
  const leaseAttempt = Number.isInteger(job.attempts) && job.attempts >= 1 ? job.attempts : undefined;
  const lease = { jobId: job.job_id, workerId, ...(leaseAttempt !== undefined ? { leaseAttempt } : {}) };
  const result = await withLeaseHeartbeat({
    state, jobId: job.job_id, workerId, leaseAttempt, intervalMs: heartbeatIntervalMs,
    work: ({ assertLease }) => runShutdownSequence({
      state, workdayId: job.workday_id, decide, now, reviewRequested: true, assertLease, lease, leaseNow
    })
  });
  let rescheduleAt;
  if (result.status === "continue_after_target" || result.status === "continue_until_target") {
    rescheduleAt = new Date(now.getTime() + CONTINUE_REVIEW_DELAY_MS).toISOString();
  } else if (result.status === "minimum_not_reached" || result.status === "review_not_due") {
    rescheduleAt = new Date(now.getTime() + 30 * 60 * 1000).toISOString();
  }
  await state.completeJob(job.job_id, {
    workerId, rescheduleAt,
    now: typeof leaseNow === "function" ? leaseNow() : new Date().toISOString(),
    ...(leaseAttempt !== undefined ? { leaseAttempt } : {})
  });
  return result;
}

async function disposeExecutionService(service, log) {
  if (typeof service?.dispose !== "function") return;
  try {
    await service.dispose();
  } catch (error) {
    log(`Could not clean up the previous Company execution workspace: ${error?.message || "unknown error"}`);
  }
}

export async function runCompanyWorker({
  env = process.env,
  state = createCompanyStateClient({ baseUrl: env.COMPANY_STATE_API_URL, token: env.COMPANY_STATE_API_TOKEN }),
  decide = requestShutdownDecision,
  executionService = null,
  executionServiceFactory = null,
  workerId = `pond-worker:${randomUUID()}`,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  shouldStop = () => false,
  log = (message) => console.log(message)
} = {}) {
  if (!env.GEMINI_API_KEY?.trim()) throw new TypeError("GEMINI_API_KEY is required.");
  if (!env.COMPANY_STATE_API_URL || !env.COMPANY_STATE_API_TOKEN) throw new TypeError("Durable Company state API configuration is required.");
  if (executionService && executionServiceFactory) throw new TypeError("Provide executionService or executionServiceFactory, not both.");
  if (executionServiceFactory !== null && typeof executionServiceFactory !== "function") {
    throw new TypeError("executionServiceFactory must be a trusted function.");
  }
  if (executionServiceFactory && !/^[0-9a-f]{40}$/i.test(env.COMPANY_SOURCE_COMMIT_SHA || "")) {
    throw new TypeError("COMPANY_SOURCE_COMMIT_SHA must identify the exact approved integration snapshot before agent execution can be composed.");
  }

  log("The Pond background worker started.");
  if (!executionService && !executionServiceFactory) {
    log("Agent task execution is disabled: trusted execution dependencies are not provisioned.");
  }
  let activeExecutionService = executionService;
  let activeExecutionWorkdayId = null;
  let factoryManagedExecutionService = false;
  try {
    while (!shouldStop()) {
      try {
        if (executionServiceFactory || activeExecutionService) {
          const workdayId = getWorkdayId(new Date(), "Asia/Kolkata");
          const workday = await state.getWorkday(workdayId).catch((error) => {
            if (error?.status === 404) return null;
            throw error;
          });
          const activeBreak = workday?.active_break || null;
          const breakOpen = Boolean(activeBreak && ["entering", "active", "resuming"].includes(activeBreak.status));
          if (workday?.status === "active" && workday?.decision === "approved" && !workday?.shutdown_started_at && breakOpen) {
            if (activeBreak.status === "entering") {
              await runBreakEntrySequence({ state, workdayId, breakId: activeBreak.break_id, now: new Date() });
              log(`Recovered break entry sequence for ${activeBreak.break_id}.`);
            } else if (activeBreak.status === "resuming") {
              await runBreakResumeSequence({ state, workdayId, breakId: activeBreak.break_id, now: new Date() });
              log(`Recovered break resume sequence for ${activeBreak.break_id}.`);
            } else if (activeBreak.status === "active" && activeBreak.scheduled_end_at && Date.parse(activeBreak.scheduled_end_at) <= Date.now()) {
              await runBreakResumeSequence({ state, workdayId, breakId: activeBreak.break_id, now: new Date() });
              log(`Resumed agents sequentially after scheduled break ${activeBreak.break_id}.`);
            } else {
              log(`Break ${activeBreak.break_id} is active; no new tasks will start.`);
            }
          }
          const eligible = workday?.status === "active" && workday?.decision === "approved" && !workday?.shutdown_started_at && !breakOpen;
          if (eligible) {
            if (executionServiceFactory && activeExecutionWorkdayId !== workdayId) {
              if (factoryManagedExecutionService) await disposeExecutionService(activeExecutionService, log);
              activeExecutionService = null;
              activeExecutionWorkdayId = null;
              activeExecutionService = await executionServiceFactory({
                env, state, workdayId,
                expectedSourceCommitSha: env.COMPANY_SOURCE_COMMIT_SHA.toLowerCase()
              });
              if (!activeExecutionService || typeof activeExecutionService.processTask !== "function") {
                await disposeExecutionService(activeExecutionService, log);
                activeExecutionService = null;
                throw new TypeError("Execution factory did not return a trusted task execution service.");
              }
              activeExecutionWorkdayId = workdayId;
              factoryManagedExecutionService = true;
              log(`Trusted agent execution dependencies are ready for workday ${workdayId}.`);
            }
            if (activeExecutionService) {
              const taskResults = await processPendingAgentTasks({
                state, executionService: activeExecutionService, workdayId, workerId, log
              });
              if (taskResults.some((item) => ["completed", "failed", "error", "retry_queued"].includes(item.status))) {
                log(`Processed ${taskResults.length} eligible Company task(s).`);
              }
            }
          } else if (factoryManagedExecutionService && !breakOpen) {
            await disposeExecutionService(activeExecutionService, log);
            activeExecutionService = null;
            activeExecutionWorkdayId = null;
            factoryManagedExecutionService = false;
          }
        }
        const claimed = await state.claimJob({ workerId, leaseSeconds: 120 });
        if (claimed.job) {
          log(`Claimed Company job ${claimed.job.job_id}.`);
          const result = await processReviewJob({
            state, job: claimed.job, workerId, now: new Date(),
            decide: ({ now, ...context }) => decide({
              apiKey: env.GEMINI_API_KEY, model: env.GEMINI_MODEL, date: now, timezone: "Asia/Kolkata", ...context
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
  } finally {
    if (factoryManagedExecutionService) {
      await disposeExecutionService(activeExecutionService, log);
    }
  }
  log("The Pond background worker stopped.");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const options = createWorkerRuntimeOptions();
  process.once("SIGINT", () => options.requestStop());
  process.once("SIGTERM", () => options.requestStop());
  runCompanyWorker({
    env: options.env,
    state: options.state,
    executionServiceFactory: options.executionServiceFactory,
    shouldStop: options.shouldStop
  }).catch((error) => {
    console.error(`The Pond background worker could not start: ${error.message}`);
    process.exitCode = 1;
  });
}
