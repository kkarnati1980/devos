// M3.4-c2-b-2a (docs/modules/M3.4.md, design note "The worker settles what the run decided"): the queue job for one
// review or tie-break run. `runReview` (c2-a) decides and keeps its own ledger in the run's event log; this handler only
// turns its answer into what the queue does with the job, asks the step driver for the PR's next step, and writes what a
// person should see to the feed. It adds no decision and never calls the review service itself.
import { createHash } from "node:crypto";
import { settleOutcome, type RunErrorType } from "@devos/run-engine";
import { advance, jobKeyOf, type AdvanceResult, type DriverDeps, type PrRef, type ReviewRunRequest } from "./review-driver.js";
import { INTERRUPTED, RESUME_LEASE_MS, runReview, type ReviewRunDeps, type ReviewRunJob, type ReviewRunResult } from "./review-run.js";
import type { NoticeInput } from "./notify.js";

type Unstored = NonNullable<Extract<ReviewRunResult, { status: "failed" }>["unstored"]>;

/** The data of one queue job (its BullMQ id is `jobKey`). */
export interface ReviewWorkerJob {
  runId: string;
  jobKey: string;
  req: ReviewRunRequest;
  /** The commit to review, without a project (c2-a looks the slug up from the run's own project); a tie-break's is its port's. */
  request: unknown;
  /** Written by an earlier delivery (`saveResult`), never by the driver: a paid verdict no store had confirmed. */
  saved?: { unstored: Unstored };
  /** Set only by KK's dead-letter retry (c2-a: an ended run's refused verdict is stored on such a job alone). */
  storeRetry?: boolean;
}

/** What the Opus tie-break port answers: c2-a's results, with no verdict on success (its ruling goes to the review log). */
export type TieBreakResult = Exclude<ReviewRunResult, { status: "succeeded" }> | { status: "succeeded"; storeErrors: number };

export interface ReviewWorkerDeps {
  run: ReviewRunDeps;
  driver: DriverDeps;
  /** The Opus tie-break run (c2-b-2b-3). Like `runReview` it must be safe to deliver again: at most one call per run, ever. */
  tieBreak(job: ReviewRunJob, req: ReviewRunRequest): Promise<TieBreakResult>;
  /** Writes `saved` into this job's data (BullMQ `job.updateData`). */
  saveResult(saved: { unstored: Unstored }): Promise<void>;
  /** M2.4's feed (kind `info`). A failed write is counted, never thrown. */
  feed(notice: NoticeInput): Promise<void>;
}

export interface Advanced { next: AdvanceResult | { error: string }; feedErrors: number }

/**
 * A job that is done returns; a run that ended in an error throws BullMQ's `UnrecoverableError` (KK's dead-letter view).
 * `deferred`: the run's row is still open, so the job must come back. The queue wiring moves the job to delayed for `afterMs`
 * without using up an attempt (BullMQ `moveToDelayed` and `DelayedError`): coming back never costs a second call.
 */
export type WorkerOutcome =
  | ({ status: "succeeded"; storeErrors: number } & Advanced)
  | ({ status: "already_finished"; runStatus: string } & Advanced)
  /** The run had ended without its verdict, which this job still held: the verdict is stored now. */
  | ({ status: "recovered" } & Advanced)
  | { status: "deferred"; reason: string; afterMs: number; feedErrors: number };

const HEX64 = /^[0-9a-f]{64}$/;
/** The longest a deferred job waits before it is tried again. */
export const DEFER_MAX_MS = 15 * 60_000;
/** The delivery that first tells a person a run keeps being deferred (earlier ones are ordinary short outages). */
export const DEFER_NOTICE_AT = 3;

/** c2-a's resume lease, doubled per delivery up to the cap. */
export const deferMs = (delivery: number): number => Math.min(RESUME_LEASE_MS * 2 ** Math.min(Math.max(delivery, 1) - 1, 10), DEFER_MAX_MS);

/** Throws BullMQ's UnrecoverableError (through M1.5's `settleOutcome`): the queue never retries an ended review. */
function failForGood(runId: string, errorType: RunErrorType): never {
  settleOutcome({ runId, status: "failed", errorType, retryable: false, countsAsAttempt: true, costUsd: 0, costEstimated: false, turns: 0, lastSeq: 0 });
  throw new Error("review-worker-unsettled"); // not reached: settleOutcome throws for every failed outcome
}

/** Feed text never carries a verdict, a finding's evidence or a secret: only ids, numbers and fixed reasons. */
function notice(pr: PrRef, title: string, body: string): NoticeInput {
  return { kind: "info", title: title.slice(0, 120), body: body.slice(0, 2000), reasons: [], projectId: pr.projectId, approvalId: null };
}

/** A code is shown only when it is a plain code. */
const code = (c: string): string => (/^[a-z0-9_.-]{1,80}$/.test(c) ? c : "refused");

/** Why the driver started nothing, in words for the feed (c2-b-1: every `blocked` result and every refused card is written). */
const BLOCKED: Readonly<Record<string, string>> = {
  pr_busy: "another review of it is still running",
  ruling_cannot_decide: "the second reviewer's ruling could no longer decide anything",
  kk_rejected: "KK decided against one more attempt by the second reviewer, so the pull request must be split or replaced",
  attempts_exhausted: "the second reviewer's last allowed attempt ended without a ruling, so the pull request must be split or replaced",
  run_ended: "the second reviewer's attempt ended without a ruling and KK decides whether to try once more",
};

function noticesFor(pr: PrRef, next: AdvanceResult | { error: string }): NoticeInput[] {
  const name = `pull request ${pr.prNumber}`;
  if ("error" in next) return [notice(pr, `Review step could not be decided for ${name}`, `The review driver stopped with ${next.error}. The next review event tries again.`)];
  const out: NoticeInput[] = [];
  if ("blocked" in next) {
    out.push(notice(pr, `Review waits for ${name}`, `The ${next.step} of ${name} was not started: ${BLOCKED[next.blocked] ?? code(next.blocked)}.`));
    if (next.blocked === "run_ended" && typeof next.card === "object") {
      out.push(notice(pr, `Decision card not raised for ${name}`, `The card asking KK about the failed second review was refused: ${code(next.card.failed)}.`));
    }
  }
  if (next.step === "kk-card") {
    // The finding id comes from a model and may be what M2.3 refused, so the feed names it by a short hash only.
    for (const f of next.failed) out.push(notice(pr, `Decision card not raised for ${name}`, `Disputed finding #${createHash("sha256").update(f.finding, "utf8").digest("hex").slice(0, 12)}: ${code(f.code)}.`));
  }
  return out;
}

async function write(deps: Pick<ReviewWorkerDeps, "feed">, notices: readonly NoticeInput[]): Promise<number> {
  let errors = 0;
  for (const n of notices) { try { await deps.feed(n); } catch { errors += 1; } }
  return errors;
}

/**
 * Advances one PR and writes what a person should see. Every caller of `advance` goes through this (this handler, and
 * c2-b-2b-2's answers and sweep once wired). When KK's answer was just written into the log, the step is asked once more,
 * so it acts now. Never throws: the driver's failure is a result.
 */
export async function advanceAndNotify(deps: Pick<ReviewWorkerDeps, "driver" | "feed">, pr: PrRef): Promise<Advanced> {
  let next: AdvanceResult | { error: string };
  let feedErrors = 0;
  try {
    next = await advance(deps.driver, pr);
    if (next.step === "kk-card" && next.decided.length > 0) {
      feedErrors += await write(deps, noticesFor(pr, next));
      next = await advance(deps.driver, pr);
    }
  } catch (e) {
    const c = (e as { code?: unknown } | null)?.code ?? (e as { message?: unknown } | null)?.message;
    next = { error: typeof c === "string" && /^review-[a-z_-]{1,60}$/.test(c) ? c : "review-driver_failed" };
  }
  feedErrors += await write(deps, noticesFor(pr, next));
  return { next, feedErrors };
}

/** The reason a job is refused before any call, or null. The job id is the decision (c2-b-1's key rule), and so is the request. */
function jobFault(j: ReviewWorkerJob): string | null {
  if (typeof j.jobKey !== "string" || !HEX64.test(j.jobKey) || !j.req || typeof j.req !== "object" || (j.req.kind !== "review" && j.req.kind !== "tie-break")) return "review-worker-bad_job";
  let key: string;
  try { key = jobKeyOf(j.req); } catch { return "review-worker-bad_job"; }
  if (key !== j.jobKey) return "review-worker-key_mismatch";
  if (j.req.kind === "review") {
    // The call reviews and stores `request.head`, so it must be the head the key names. c2-a checks the rest of it.
    const r = j.request as { head?: unknown; kind?: unknown } | null;
    if (!r || typeof r !== "object" || r.head !== j.req.head || r.kind !== j.req.kind) return "review-worker-request_mismatch";
  }
  const u = j.saved?.unstored;
  if (j.saved !== undefined && (j.req.kind !== "review" || !u || typeof u !== "object" || u.projectId !== j.req.projectId || u.headSha !== j.req.head || u.round !== j.req.round)) {
    return "review-worker-bad_saved";
  }
  return null;
}

/** Whether this job's own run is still open. `unknown` (the read failed) is treated as open: coming back is free. */
async function rowState(deps: ReviewWorkerDeps, job: ReviewWorkerJob): Promise<"open" | "ended" | "unknown"> {
  try {
    const row = await deps.run.store.loadRun(job.runId);
    return row && row.projectId === job.req.projectId && (row.status === "queued" || row.status === "running") ? "open" : "ended";
  } catch { return "unknown"; }
}

async function defer(deps: ReviewWorkerDeps, job: ReviewWorkerJob, delivery: number, reason: string, extra: readonly NoticeInput[] = []): Promise<WorkerOutcome> {
  const out = [...extra];
  const name = `pull request ${job.req.prNumber}`;
  if (reason === "paused") {
    if (delivery === 1) out.push(notice(job.req, `Review waits for ${name}`, `Run ${job.runId} was not started: the project is paused. It starts by itself after the project is resumed.`));
  } else if (delivery === DEFER_NOTICE_AT) {
    out.push(notice(job.req, `Review delayed for ${name}`, `Run ${job.runId} could not be finished yet (${code(reason)}) and keeps being tried. Trying again costs nothing.`));
  }
  return { status: "deferred", reason, afterMs: deferMs(delivery), feedErrors: await write(deps, out) };
}

/**
 * Handles delivery number `delivery` (1 for the first) of a review or tie-break job.
 * 1. A job whose data contradicts itself is refused before any call, and its own unstarted run is ended.
 * 2. The run goes through `runReview` or the tie-break port. Both answer every later delivery from the run's log.
 * 3. A paid verdict no store confirmed is written into the job, so it outlives an outage of both stores.
 * 4. One exit rule: while the run's row is open the job is deferred, never completed or failed. A completed job is never
 *    delivered again, and an open row keeps the PR busy for good.
 * 5. Once the row has ended, the PR is advanced and the feed is written; then a failure is settled for good.
 */
export async function handleReviewJob(deps: ReviewWorkerDeps, raw: unknown, delivery = 1): Promise<WorkerOutcome> {
  const job = raw as ReviewWorkerJob;
  if (!job || typeof job !== "object" || typeof job.runId !== "string" || job.runId.length === 0) failForGood("", "missing_input");
  const { req, runId } = job;
  const fault = jobFault(job);
  if (fault !== null) return refuseJob(deps, job, delivery, fault);
  const pr: PrRef = { projectId: req.projectId, prNumber: req.prNumber };
  const runJob: ReviewRunJob = {
    runId, projectId: req.projectId, round: req.round, kind: req.kind, request: job.request, ...(job.storeRetry === true ? { storeRetry: true } : {}),
  };
  let result: ReviewRunResult | TieBreakResult;
  try {
    result = req.kind === "tie-break" ? await deps.tieBreak(runJob, req) : await runReview(deps.run, runJob);
  } catch {
    // c2-a throws only before its marker, and the port keeps the same rule; either way the next delivery asks the log.
    return defer(deps, job, delivery, "review-run_threw");
  }
  if (result.status === "paused" || result.status === "lookup_failed") return defer(deps, job, delivery, result.status);
  if (result.status === "incomplete") {
    const extra: NoticeInput[] = [];
    if (result.unstored && req.kind === "review" && job.saved === undefined) {
      try { await deps.saveResult({ unstored: result.unstored }); } catch {
        extra.push(notice(pr, `Paid review verdict at risk for pull request ${req.prNumber}`, `Run ${runId}: the verdict could not be saved with the job. It is lost if the run's own record failed as well.`));
      }
    }
    return defer(deps, job, delivery, result.reason, extra);
  }
  // Rule 4, asked of the row itself and not of the result: a run refused for the worker's own bad settings is open too.
  if ((await rowState(deps, job)) !== "ended") return defer(deps, job, delivery, result.status === "failed" ? result.reason : "review-row_open");
  if (result.status === "succeeded") return { status: "succeeded", storeErrors: result.storeErrors, ...(await advanceAndNotify(deps, pr)) };

  // The log lost the paid verdict (billed as interrupted) but the job kept it. A verdict the store refused stays in the
  // log instead, for KK's retry alone (c2-a).
  if (job.saved && (result.status === "already_finished" ? result.runStatus !== "succeeded" : result.reason === INTERRUPTED)) {
    let stored = true;
    try { await deps.run.record(job.saved.unstored); } catch (e) {
      const c = (e as { code?: unknown } | null)?.code;
      if (c === "review-verdict-invalid") stored = false;
      // `review-verdict-exists`: an earlier store committed and lost its reply.
      else if (c !== "review-verdict-exists") return defer(deps, job, delivery, "review-store_failed");
    }
    if (stored) return { status: "recovered", ...(await advanceAndNotify(deps, pr)) };
  }
  if (result.status === "already_finished") return { status: "already_finished", runStatus: result.runStatus, ...(await advanceAndNotify(deps, pr)) };
  await write(deps, [notice(pr, `Review run failed for pull request ${req.prNumber}`, `Run ${runId} (${req.kind}) ended with ${code(result.reason)}; it is not retried automatically.`)]);
  await advanceAndNotify(deps, pr);
  return failForGood(runId, result.errorType);
}

/**
 * A job that contradicts itself is an enqueue fault: nothing is called. Its run is ended when it is this job's own and
 * never started (no event), since an open row would keep the PR busy for good; a started run is left to its own job.
 */
async function refuseJob(deps: ReviewWorkerDeps, job: ReviewWorkerJob, delivery: number, fault: string): Promise<WorkerOutcome> {
  const projectId = (job.req as Partial<ReviewRunRequest> | null | undefined)?.projectId;
  const prNumber = (job.req as Partial<ReviewRunRequest> | null | undefined)?.prNumber;
  if (typeof projectId !== "string" || typeof prNumber !== "number") return failForGood(job.runId, "missing_input");
  try {
    const row = await deps.run.store.loadRun(job.runId);
    if (row && row.projectId === projectId && (await deps.run.store.lastEventSeq(job.runId)) === 0) await deps.run.store.finishOpenRun(job.runId, "failed", 0, fault);
  } catch { return defer(deps, job, delivery, fault); }
  await write(deps, [notice({ projectId, prNumber }, `Review run refused for pull request ${prNumber}`, `Run ${job.runId} was refused before it started (${fault}). Nothing was spent.`)]);
  return failForGood(job.runId, "missing_input");
}
