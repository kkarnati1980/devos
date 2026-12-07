// M3.4-c2-b-2a (docs/modules/M3.4.md, design note "The worker settles what the run decided"): the queue job for one
// review or tie-break run. It runs the call once through c2-a's `runReview`, keeps any paid verdict that could not be
// stored in the job's own data, asks the step driver for the PR's next step, writes what needs a person to the feed,
// and only then settles the job. Nothing here calls the review service a second time.
import { createHash } from "node:crypto";
import { parseReviewRequest } from "@devos/review";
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
  | { status: "succeeded"; storeErrors: number; next: AdvanceResult | { error: string }; feedErrors: number }
  /** M1.5 paused the project: the run stays queued (as M1.5's engine), nothing was called. */
  | { status: "paused"; feedErrors: number }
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
  // The service request reviews and stores `request.head`, so it must be the head the key names (pre-review r2, M2).
  // A tie-break's request is the c2-b-2b port's to check; a review's is c1's shape.
  if (j.req.kind === "review") {
    let r: { head: string; kind: string };
    try { r = parseReviewRequest(j.request); } catch { throw new RunFailure("missing_input", "review-worker-bad_request", false); }
    if (r.head !== j.req.head || r.kind !== j.req.kind) throw new RunFailure("missing_input", "review-worker-request_mismatch", false);
  }
  return j as ReviewWorkerJob;
}

/** Feed text never carries a verdict, a finding's evidence or a secret: only ids, numbers and fixed reasons. */
function notice(req: ReviewRunRequest, title: string, body: string): NoticeInput {
  return { kind: "info", title: title.slice(0, 120), body: body.slice(0, 2000), reasons: [], projectId: req.projectId, approvalId: null };
}

/** A refusal code is shown only when it is a plain code. */
const code = (c: string): string => (/^[a-z0-9_.:-]{1,80}$/.test(c) ? c : "refused");

/** What the driver's answer needs a person to see (c2-b-1 carries: every `blocked` result and every failed card). */
function noticesFor(req: ReviewRunRequest, next: AdvanceResult | { error: string }): NoticeInput[] {
  const pr = `pull request ${req.prNumber}`;
  if ("error" in next) return [notice(req, `Review step could not be decided for ${pr}`, `The review driver stopped with ${next.error}. Nothing was enqueued; the next review event tries again.`)];
  const out: NoticeInput[] = [];
  if ("blocked" in next) {
    out.push(notice(req, `Review ${next.step} waits for ${pr}`, `The ${next.step} for ${pr} was not started: ${next.blocked}.`));
    if (next.blocked === "run_ended" && typeof next.card === "object") {
      out.push(notice(req, `Decision card not raised for ${pr}`, `The card asking KK about the failed second review was refused: ${code(next.card.failed)}.`));
    }
  }
  if (next.step === "kk-card") {
    // The finding id comes from a model and may be what M2.3 refused, so the feed names it by a short hash only.
    for (const f of next.failed) out.push(notice(req, `Decision card not raised for ${pr}`, `The card for disputed finding #${createHash("sha256").update(f.finding, "utf8").digest("hex").slice(0, 12)} was refused: ${code(f.code)}.`));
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

/** True when the run row is still queued or running (a read that fails counts as open: the retry is safe). */
async function rowOpen(deps: ReviewWorkerDeps, runId: string): Promise<boolean> {
  try { const row = await deps.run.store.loadRun(runId); return !!row && (row.status === "queued" || row.status === "running"); } catch { return true; }
}

async function hasMarker(deps: ReviewWorkerDeps, runId: string): Promise<boolean> {
  try { return (await deps.run.store.lastEventSeq(runId)) > 0; } catch { return true; }
}

async function storedEvent(deps: ReviewWorkerDeps, runId: string): Promise<boolean> {
  try { const ev = await deps.run.store.lastEvent(runId); return ev?.type === "status" && (ev.payload as { status?: unknown } | null)?.status === STORED; } catch { return false; }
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
    // Only a review's verdict is saved; where a tie-break ruling is stored is c2-b-2b's, so a saved ruling is refused.
    if (req.kind !== "review" || !u || typeof u !== "object" || u.projectId !== req.projectId || u.headSha !== req.head || u.round !== req.round) {
      throw new RunFailure("missing_input", "review-worker-bad_saved", false);
    }
    try { await deps.run.record(u); } catch (e) {
      // M3.4-b refuses the same (commit, round) twice: an earlier store that committed but lost its reply holds it.
      if ((e as { code?: unknown } | null)?.code !== "review-verdict-exists") {
        await after(deps, req, [notice(req, `Paid review verdict still not stored for pull request ${req.prNumber}`, `Run ${runId}: the saved verdict could not be stored (review-store_failed); it stays in the job for the next retry.`)]);
        failForGood(runId, "provider_error", "review-store_failed");
      }
    }
    // The verdict is stored, so the run succeeded: recorded exactly as c2-a's repeat path does for an unstored verdict
    // (event, then the row finished `succeeded` whatever it was), failures counted.
    let storeErrors = 0;
    const { store } = deps.run;
    try { await store.appendEvent({ runId, seq: (await store.lastEventSeq(runId)) + 1, ts: Date.now(), type: "status", payload: { status: STORED } }); } catch { storeErrors += 1; }
    try { await store.finishRun(runId, "succeeded", 1); } catch { storeErrors += 1; }
    // A row left open would keep the PR busy for good once the job completes: retry instead (this path never calls).
    if (storeErrors > 0 && await rowOpen(deps, runId)) throw new RunFailure("provider_error", "review-finish_failed", true);
    return { status: "recovered", storeErrors, ...(await after(deps, req, [])) };
  }
  const runJob: ReviewRunJob = { runId, projectId: req.projectId, round: req.round, kind: req.kind, request: job.request };
  let result: ReviewRunResult;
  if (req.kind === "tie-break" && deps.tieBreak) {
    // A throw from the port may come after Opus was paid; the queue retries plain errors, so it is settled for good.
    try { result = await deps.tieBreak(runJob); } catch {
      await after(deps, req, [notice(req, `Review run failed for pull request ${req.prNumber}`, `Run ${runId} (tie-break) ended with review-tiebreak_threw; it is not retried automatically.`)]);
      failForGood(runId, "internal", "review-tiebreak_threw");
    }
  } else {
    result = await runReview(deps.run, runJob);
  }
  if (result.status === "paused") {
    let feedErrors = 0;
    try { await deps.feed(notice(req, `Review waits for pull request ${req.prNumber}`, `Run ${runId} was not started: the project is paused. It starts again when the project is resumed.`)); } catch { feedErrors = 1; }
    return { status: "paused", feedErrors };
  }
  if (result.status === "succeeded") {
    // c2-a stored the verdict but a row write failed. A completed job is never delivered again, so a row left open
    // would keep the PR busy for good: with the `review-stored` event written, the retry's repeat path finishes it
    // (no call, no charge); without it, a retry would end a stored verdict as interrupted, so the feed says so instead.
    const extra: NoticeInput[] = [];
    if (result.storeErrors > 0 && await rowOpen(deps, runId)) {
      // Retried only for a review: its retry goes through c2-a's repeat path, which never calls (a tie-break port's
      // repeat behaviour is c2-b-2b's).
      if (req.kind === "review" && await storedEvent(deps, runId)) throw new RunFailure("provider_error", "review-finish_failed", true);
      extra.push(notice(req, `Review run left open for pull request ${req.prNumber}`, `Run ${runId}: the verdict is stored but the run record could not be closed; the pull request shows as busy until it is.`));
    }
    return { status: "succeeded", storeErrors: result.storeErrors, ...(await after(deps, req, extra)) };
  }
  if (result.status === "already_finished") return { status: "already_finished", runStatus: result.runStatus, ...(await after(deps, req, [])) };
  if (result.reason === "review-marker_failed") {
    // Before any call: nothing was spent. Whether the write failed or only its reply was lost cannot be told apart, so
    // the job is never completed here: the retry finds the run's events and c2-a's repeat path ends it (no call).
    if (req.kind !== "review") failForGood(runId, "internal", result.reason);
    throw new RunFailure("provider_error", "review-marker_failed", true);
  }
  const extra: NoticeInput[] = [];
  if (result.unstored) {
    try { await deps.saveResult({ unstored: result.unstored }); } catch {
      extra.push(notice(req, `Paid review verdict at risk for pull request ${req.prNumber}`, result.storeErrors > 0
        ? `Run ${runId}: the verdict could not be stored, kept in the run record, or saved to the job. It may be lost.`
        : `Run ${runId}: the verdict could not be stored or saved to the job; it is kept in the run's error event.`));
    }
  }
  // A failed call whose run row could not be closed would keep the PR busy for good once settled. After the marker the
  // retry goes through c2-a's repeat path (no call): it stores a kept verdict or ends the run; a `saved` verdict takes
  // the saved path. Before the marker (e.g. a bad estimate) nothing is open to close, so it settles as usual.
  if (req.kind === "review" && result.storeErrors > 0 && await rowOpen(deps, runId) && await hasMarker(deps, runId)) {
    throw new RunFailure("provider_error", "review-finish_failed", true);
  }
  extra.push(notice(req, `Review run failed for pull request ${req.prNumber}`, `Run ${runId} (${req.kind}) ended with ${result.reason}; it is not retried automatically.`));
  await after(deps, req, extra);
  failForGood(runId, result.errorType, result.reason);
}
