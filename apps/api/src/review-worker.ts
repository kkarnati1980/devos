// M3.4-c2-b-2a (docs/modules/M3.4.md, design note "The worker settles what the run decided"): the queue job for one
// review or tie-break run. It runs the call once through c2-a's `runReview`, keeps any paid verdict that could not be
// stored in the job's own data, asks the step driver for the PR's next step, writes what needs a person to the feed,
// and only then settles the job. Nothing here calls the review service a second time.
import { RunFailure, settleOutcome, type RunErrorType } from "@devos/run-engine";
import { advance, jobKeyOf, type AdvanceResult, type DriverDeps, type ReviewRunRequest } from "./review-driver.js";
import { STORED, runReview, type ReviewRunDeps, type ReviewRunJob, type ReviewRunResult } from "./review-run.js";
import type { NoticeInput } from "./notify.js";

type Unstored = NonNullable<Extract<ReviewRunResult, { status: "failed" }>["unstored"]>;

/** The data of one queue job (its BullMQ id is `jobKey`). `saved` is written by an earlier delivery, never by the driver. */
export interface ReviewWorkerJob {
  runId: string;
  jobKey: string;
  req: ReviewRunRequest;
  /** The host review service's request for this run (c1's `parseReviewRequest` shape). */
  request: unknown;
  /** A paid verdict an earlier delivery could not store (verdict store and run store both down): stored, never re-reviewed. */
  saved?: { unstored: Unstored };
}

export interface ReviewWorkerDeps {
  run: ReviewRunDeps;
  driver: DriverDeps;
  /** The Opus tie-break call (c2-b-2b). Until it is wired, a tie-break job goes to `runReview`, which refuses it unspent. */
  tieBreak?: (job: ReviewRunJob) => Promise<ReviewRunResult>;
  /** Writes `saved` into this job's data (BullMQ `job.updateData`), so the failed job in KK's dead-letter view keeps it. */
  saveResult(saved: { unstored: Unstored }): Promise<void>;
  /** M2.4's feed (kind `info`). A failed write is counted, never thrown. */
  feed(notice: NoticeInput): Promise<void>;
}

export type WorkerOutcome =
  | { status: "recovered"; storeErrors: number; next: AdvanceResult | { error: string }; feedErrors: number }
  | { status: "succeeded"; next: AdvanceResult | { error: string }; feedErrors: number }
  /** M1.5 paused the project: the run stays queued (as M1.5's engine), nothing was called. */
  | { status: "paused" }
  | { status: "already_finished"; runStatus: string; next: AdvanceResult | { error: string }; feedErrors: number };

const HEX64 = /^[0-9a-f]{64}$/;

function checkJob(raw: unknown): ReviewWorkerJob {
  const j = raw as Partial<ReviewWorkerJob> | null;
  if (!j || typeof j !== "object" || typeof j.runId !== "string" || j.runId.length === 0 || typeof j.jobKey !== "string" || !HEX64.test(j.jobKey) || !j.req || typeof j.req !== "object") {
    throw new RunFailure("missing_input", "review-worker-bad_job", false);
  }
  // The job id is the decision (c2-b-1's key rule): a job whose data names another decision is refused before any call.
  let key: string;
  try { key = jobKeyOf(j.req); } catch { throw new RunFailure("missing_input", "review-worker-bad_job", false); }
  if (key !== j.jobKey) throw new RunFailure("missing_input", "review-worker-key_mismatch", false);
  return j as ReviewWorkerJob;
}

/** Feed text never carries a verdict, a finding's evidence or a secret: only ids, numbers and fixed reasons. */
function notice(req: ReviewRunRequest, title: string, body: string): NoticeInput {
  return { kind: "info", title: title.slice(0, 120), body: body.slice(0, 2000), reasons: [], projectId: req.projectId, approvalId: null };
}

/** What the driver's answer needs a person to see (c2-b-1 carries: every `blocked` result and every failed card). */
function noticesFor(req: ReviewRunRequest, next: AdvanceResult | { error: string }): NoticeInput[] {
  const pr = `pull request ${req.prNumber}`;
  if ("error" in next) return [notice(req, `Review step could not be decided for ${pr}`, `The review driver stopped with ${next.error}. Nothing was enqueued; the next review event tries again.`)];
  const out: NoticeInput[] = [];
  if ("blocked" in next) {
    out.push(notice(req, `Review ${next.step} waits for ${pr}`, `The ${next.step} for ${pr} was not started: ${next.blocked}.`));
    if (next.blocked === "run_ended" && typeof next.card === "object") {
      out.push(notice(req, `Decision card not raised for ${pr}`, `The card asking KK about the failed second review was refused: ${next.card.failed}.`));
    }
  }
  if (next.step === "kk-card") {
    for (const f of next.failed) out.push(notice(req, `Decision card not raised for ${pr}`, `The card for disputed finding ${f.finding} was refused: ${f.code}.`));
  }
  return out;
}

async function after(deps: ReviewWorkerDeps, req: ReviewRunRequest, extra: NoticeInput[]): Promise<{ next: AdvanceResult | { error: string }; feedErrors: number }> {
  let next: AdvanceResult | { error: string };
  // The driver reads the history as it now stands, so a stored verdict or an ended run moves the PR on at once.
  try { next = await advance(deps.driver, { projectId: req.projectId, prNumber: req.prNumber }); } catch (e) {
    next = { error: e instanceof Error && /^review-[a-z_-]+$/.test(e.message) ? e.message : "review-driver_failed" };
  }
  let feedErrors = 0;
  for (const n of [...extra, ...noticesFor(req, next)]) {
    try { await deps.feed(n); } catch { feedErrors += 1; }
  }
  return { next, feedErrors };
}

/** Throws BullMQ's UnrecoverableError (through M1.5's `settleOutcome`): a review is never retried by the queue. */
function failForGood(runId: string, errorType: RunErrorType, message: string): never {
  settleOutcome({ runId, status: "failed", errorType, retryable: false, countsAsAttempt: true, costUsd: 0, costEstimated: false, turns: 0, lastSeq: 0 });
  throw new RunFailure(errorType, message, false); // not reached: settleOutcome throws for every failed outcome
}

/**
 * Handles one delivery of a review or tie-break job. Order matters:
 * 1. a delivery carrying `saved` stores that verdict and finishes the run, nothing else (no call);
 * 2. otherwise the run goes through `runReview` (or the tie-break port) exactly as c2-a decides;
 * 3. a marker the delivery could not write is a safe retry (nothing spent; the retry's repeat path never calls);
 * 4. a paid unstored verdict is saved into the job before anything else may fail;
 * 5. the driver is asked for the next step and the feed is written; then a failure is settled for good.
 */
export async function handleReviewJob(deps: ReviewWorkerDeps, raw: unknown): Promise<WorkerOutcome> {
  const job = checkJob(raw);
  const { req, runId } = job;
  if (job.saved !== undefined) {
    const u = job.saved?.unstored;
    // The saved verdict must be this job's decision (the job id is the decision), never another head or round.
    if (!u || typeof u !== "object" || u.projectId !== req.projectId || u.headSha !== req.head || u.round !== req.round) {
      throw new RunFailure("missing_input", "review-worker-bad_saved", false);
    }
    try { await deps.run.record(u); } catch (e) {
      // M3.4-b refuses the same (commit, round) twice: an earlier store that committed but lost its reply holds it.
      if ((e as { code?: unknown } | null)?.code !== "review-verdict-exists") {
        await after(deps, req, [notice(req, `Paid review verdict still not stored for pull request ${req.prNumber}`, `Run ${runId}: the saved verdict could not be stored (review-store_failed); it stays in the job for the next retry.`)]);
        failForGood(runId, "provider_error", "review-store_failed");
      }
    }
    // The verdict is stored, so the run succeeded: record it as c2-a's repeat path does (event, then row), counting
    // failures. A row that already ended is left as it ended; the stored verdict is what the history reads.
    let storeErrors = 0;
    const { store } = deps.run;
    try { await store.appendEvent({ runId, seq: (await store.lastEventSeq(runId)) + 1, ts: Date.now(), type: "status", payload: { status: STORED } }); } catch { storeErrors += 1; }
    try {
      const row = await store.loadRun(runId);
      if (row && (row.status === "queued" || row.status === "running")) await store.finishRun(runId, "succeeded", 1);
    } catch { storeErrors += 1; }
    return { status: "recovered", storeErrors, ...(await after(deps, req, [])) };
  }
  const runJob: ReviewRunJob = { runId, projectId: req.projectId, round: req.round, kind: req.kind, request: job.request };
  let result: ReviewRunResult;
  if (req.kind === "tie-break" && deps.tieBreak) {
    // A throw from the port may come after Opus was paid; the queue retries plain errors, so it is settled for good.
    try { result = await deps.tieBreak(runJob); } catch { failForGood(runId, "internal", "review-tiebreak_threw"); }
  } else {
    result = await runReview(deps.run, runJob);
  }
  if (result.status === "paused") return { status: "paused" };
  if (result.status === "succeeded") return { status: "succeeded", ...(await after(deps, req, [])) };
  if (result.status === "already_finished") return { status: "already_finished", runStatus: result.runStatus, ...(await after(deps, req, [])) };
  if (result.reason === "review-marker_failed") {
    // Before any call: nothing was spent. Whether the write failed or only its reply was lost cannot be told apart, so
    // the job is never completed here: the retry finds the run's events and c2-a's repeat path ends it (no call).
    throw new RunFailure("provider_error", "review-marker_failed", true);
  }
  const extra: NoticeInput[] = [];
  if (result.unstored) {
    try { await deps.saveResult({ unstored: result.unstored }); } catch {
      extra.push(notice(req, `Paid review verdict at risk for pull request ${req.prNumber}`, `Run ${runId}: the verdict could not be stored or saved to the job (verdict store, run store and queue all failed). Check the run's error event.`));
    }
  }
  extra.push(notice(req, `Review run failed for pull request ${req.prNumber}`, `Run ${runId} (${req.kind}) ended with ${result.reason}; it is not retried automatically.`));
  await after(deps, req, extra);
  failForGood(runId, result.errorType, result.reason);
}
