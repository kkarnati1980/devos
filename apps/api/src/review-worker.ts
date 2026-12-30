// M3.4-c2-b-2a (docs/modules/M3.4.md, design note "The worker settles what the run decided"): the queue job for one
// review or tie-break run. `runReview` (c2-a) decides and keeps its own ledger in the run's event log; this handler only
// turns its answer into what the queue does with the job, asks the step driver for the PR's next step, and writes what a
// person should see to the feed. It adds no decision and never calls the review service itself.
import { createHash } from "node:crypto";
import { advance, jobKeyOf, PR_NOT_OPEN, type AdvanceResult, type DriverDeps, type PrRef, type ReviewRunRequest } from "./review-driver.js";
import { INTERRUPTED, RESUME_LEASE_MS, runReview, storeVerdict, type ReviewRunDeps, type ReviewRunJob, type ReviewRunResult } from "./review-run.js";
import type { NoticeInput } from "./notify.js";
import type { RunErrorType, RunOutcome } from "./run-engine-port.js";

type Unstored = NonNullable<Extract<ReviewRunResult, { status: "failed" }>["unstored"]>;

/** The data of one queue job (its BullMQ id is `jobKey`). */
export interface ReviewWorkerJob {
  runId: string;
  jobKey: string;
  req: ReviewRunRequest;
  /** The commit to review, without a project (c2-a looks the slug up from the run's own project); a tie-break's is the ruled round's. */
  request: unknown;
  /** Written by an earlier delivery (`save`), never by the driver: a paid verdict no store had confirmed. */
  saved?: { unstored: Unstored };
  /** Written by an earlier delivery (`save`): the feed already says that this run waits for a paused project. */
  pauseSaid?: boolean;
  /** Written by earlier deliveries (`save`): the feed already says that this run keeps being delayed. */
  delaySaid?: boolean;
  /**
   * Written by earlier deliveries (`save`): how many deliveries were deferred for a pause. Design note "A lost save only
   * brings a threshold forward": a save that fails leaves it too low, never too high.
   */
  paused?: number;
  /** Written by earlier deliveries (`save`): how many deliveries were deferred for any reason but a driver failure. Too low, never too high. */
  waited?: number;
  /** Set only by KK's dead-letter retry (c2-a: an ended run's refused verdict is stored on such a job alone). */
  storeRetry?: boolean;
}

export interface ReviewWorkerDeps {
  run: ReviewRunDeps;
  driver: DriverDeps;
  /** `runReview`'s ports for one tie-break (c2-b-2b-3c-2's `tieBreakDeps`), so both kinds run on the same ledger. */
  tieBreak(req: ReviewRunRequest): ReviewRunDeps;
  /** `runReview`'s ports for the re-review after a tie-break that dismissed everything (c3-b-3a's `reReviewDeps`). */
  reReview(req: ReviewRunRequest): ReviewRunDeps;
  /** Merges these fields into this job's data (BullMQ `job.updateData`), so the next delivery carries them. */
  save(fields: Pick<ReviewWorkerJob, "saved" | "pauseSaid" | "delaySaid" | "paused" | "waited">): Promise<void>;
  /** M1.5's `settleOutcome`, given by the wiring (it is loaded at run time): it throws `UnrecoverableError` for a failed outcome. */
  settle(outcome: RunOutcome): unknown;
  /** M2.4's feed (kind `info`). A failed write is counted, never thrown. */
  feed(notice: NoticeInput): Promise<void>;
}

/** `closed`: the pull request is no longer open, so it has no next step. */
export type Next = AdvanceResult | { step: "closed" } | { error: string };
export interface Advanced { next: Next; feedErrors: number }

/**
 * A job that is done returns; a run that ended in an error throws BullMQ's `UnrecoverableError` (KK's dead-letter view).
 * `deferred`: the run's row is still open, or the PR's next step could not be decided yet, so the job must come back. The queue wiring moves the job to delayed for `afterMs`
 * without using up an attempt (BullMQ `moveToDelayed` and `DelayedError`): coming back never costs a second call.
 */
export type WorkerOutcome =
  | ({ status: "succeeded"; storeErrors: number } & Advanced)
  | ({ status: "already_finished"; runStatus: string } & Advanced)
  /** The run had ended without its verdict, which this job still held: the verdict is stored now. */
  | ({ status: "recovered" } & Advanced)
  | { status: "deferred"; reason: string; afterMs: number; feedErrors: number };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const HEX64 = /^[0-9a-f]{64}$/;
/** The longest a deferred job waits before it is tried again. */
export const DEFER_MAX_MS = 15 * 60_000;
/** The deferral (pauses not counted) that tells a person a run keeps being delayed; earlier ones are ordinary short outages. */
export const DEFER_NOTICE_AT = 3;
/** After an ended run the driver is tried this often; then the job ends as its run did, and the scheduled tick advances the PR. */
export const DRIVER_TRIES = 3;

/** c2-a's resume lease, doubled per delivery up to the cap. */
export const deferMs = (delivery: number): number => Math.min(RESUME_LEASE_MS * 2 ** Math.min(Math.max(delivery, 1) - 1, 10), DEFER_MAX_MS);

/** Throws BullMQ's UnrecoverableError (through `settle`): the queue never retries an ended review. */
function failForGood(deps: Pick<ReviewWorkerDeps, "settle">, runId: string, errorType: RunErrorType): never {
  deps.settle({ runId, status: "failed", errorType, retryable: false, countsAsAttempt: true, costUsd: 0, costEstimated: false, turns: 0, lastSeq: 0 });
  throw new Error("review-worker-unsettled"); // not reached: `settle` throws for every failed outcome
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
  sides_pending: "the builder has not yet said whether it fixes or disputes each finding the second reviewer upheld",
  kk_rejected: "KK decided against one more attempt by the second reviewer, so the pull request must be split or replaced",
  attempts_exhausted: "the second reviewer's last allowed attempt ended without a ruling, so the pull request must be split or replaced",
  run_ended: "the second reviewer's attempt ended without a ruling and KK decides whether to try once more",
};

function noticesFor(pr: PrRef, next: Next): NoticeInput[] {
  const name = `pull request ${pr.prNumber}`;
  if ("error" in next) return [notice(pr, `Review step could not be decided for ${name}`, `The review driver stopped with ${next.error}. The next review event or the scheduled check tries again.`)];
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
 * Advances one PR and writes what a person should see. `sayError: false` is this handler's: it tries a failed driver again
 * and says so only when that goes on. Every caller of `advance` goes through this (this handler, and
 * c2-b-2b-2's answers and sweep once wired). When KK's answer was just written into the log, the step is asked once more,
 * so it acts now. Never throws: the driver's failure is a result.
 */
export async function advanceAndNotify(deps: Pick<ReviewWorkerDeps, "driver" | "feed">, pr: PrRef, sayError = true): Promise<Advanced> {
  let next: Next;
  // Refusals of the first ask that the second does not report again (Codex PR549-r1 (2)): said whatever the second ask
  // answers, so a refused card is never dropped by asking once more.
  let earlier: NoticeInput[] = [];
  try {
    next = await advance(deps.driver, pr);
    if (next.step === "kk-card" && next.decided.length > 0) {
      const first = next;
      // A card refused the first time is refused, and reported, again, when the second ask still meets it; one the
      // second ask raised or found is not said to be refused.
      try { next = await advance(deps.driver, pr); } finally {
        const again = new Set(next !== first && "step" in next && next.step === "kk-card" ? [...next.failed.map((f) => f.finding), ...next.raised, ...next.existing, ...next.decided] : []);
        earlier = noticesFor(pr, { ...first, failed: first.failed.filter((f) => !again.has(f.finding)) });
      }
    }
  } catch (e) {
    const c = (e as { code?: unknown } | null)?.code ?? (e as { message?: unknown } | null)?.message;
    next = c === PR_NOT_OPEN ? { step: "closed" } : { error: typeof c === "string" && /^review-[a-z_-]{1,60}$/.test(c) ? c : "review-driver_failed" };
  }
  const now = "error" in next && !sayError ? [] : noticesFor(pr, next);
  return { next, feedErrors: await write(deps, [...earlier, ...now]) };
}

/** The reason a job is refused before any call, or null. The job id is the decision (c2-b-1's key rule), and so is the request. */
function jobFault(j: ReviewWorkerJob): string | null {
  if (typeof j.jobKey !== "string" || !HEX64.test(j.jobKey) || !j.req || typeof j.req !== "object" || (j.req.kind !== "review" && j.req.kind !== "tie-break")) return "review-worker-bad_job";
  let key: string;
  try { key = jobKeyOf(j.req); } catch { return "review-worker-bad_job"; }
  // The driver's own rule (`checkPr`), asked before a call is paid for a PR it could never advance.
  if (!UUID.test(j.req.projectId) || !Number.isSafeInteger(j.req.prNumber) || j.req.prNumber < 1) return "review-worker-bad_pr";
  if (key !== j.jobKey) return "review-worker-key_mismatch";
  // The call is for `request.head`, so it must be the head the key names. c2-a checks the rest of it. Its `kind` is c1's
  // name for a commit to read; what is asked about that commit is the job's kind.
  const r = j.request as { head?: unknown; kind?: unknown } | null;
  if (!r || typeof r !== "object" || r.head !== j.req.head || r.kind !== "review") return "review-worker-request_mismatch";
  const u = j.saved?.unstored;
  if (j.saved !== undefined && (!u || typeof u !== "object" || u.projectId !== j.req.projectId || u.headSha !== j.req.head || u.round !== j.req.round)) {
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

/**
 * Design note "A lost save only brings a threshold forward" (Codex PR549-r1..r3): every delivery before this one was a
 * deferral (a completed or failed job is never delivered again), and `delivery` counts every start. So the deliveries
 * deferred for anything but a pause, this one included, are at most `delivery - paused`, and the driver failures, this
 * one included, at most `delivery - waited`. Both saved counts only ever miss increments (a failed or stale save), never
 * gain one, so each bound is never below the true count: a notice or a settle can come early, never late, however the
 * saves fail and recover.
 */
/** A saved count that is not a plain count is read as 0: that too only brings a threshold forward. */
const count = (v: unknown): number => (typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? v : 0);
const delayBound = (job: ReviewWorkerJob, delivery: number): number => delivery - count(job.paused);
const driverBound = (job: ReviewWorkerJob, delivery: number): number => delivery - count(job.waited);

/** The one delay notice, for a deferral of any kind but a pause (worker rule 5). */
function delayNotice(job: ReviewWorkerJob, reason: string): NoticeInput {
  const name = Number.isSafeInteger(job.req.prNumber) ? `pull request ${job.req.prNumber}` : "a pull request";
  return notice(job.req, `Review delayed for ${name}`, `Run ${job.runId} could not be finished yet (${code(reason)}) and keeps being tried. Trying again costs nothing.`);
}

async function defer(deps: Pick<ReviewWorkerDeps, "save" | "feed">, job: ReviewWorkerJob, delivery: number, reason: string, extra: readonly NoticeInput[] = []): Promise<WorkerOutcome> {
  const out = [...extra];
  const name = Number.isSafeInteger(job.req.prNumber) ? `pull request ${job.req.prNumber}` : "a pull request";
  const fields: Pick<ReviewWorkerJob, "pauseSaid" | "delaySaid" | "paused" | "waited"> = { waited: count(job.waited) + 1 };
  let feedErrors = 0;
  if (reason === "paused") {
    fields.paused = count(job.paused) + 1;
    if (job.pauseSaid !== true) {
      feedErrors = await write(deps, [notice(job.req, `Review waits for ${name}`, `Run ${job.runId} was not started: the project is paused. It starts by itself after the project is resumed.`)]);
      // Not remembered when the save fails: it is said again, which is better than never.
      if (feedErrors === 0) fields.pauseSaid = true;
    }
  } else if (job.delaySaid !== true && delayBound(job, delivery) >= DEFER_NOTICE_AT) {
    feedErrors = await write(deps, [delayNotice(job, reason)]);
    if (feedErrors === 0) fields.delaySaid = true;
  }
  try { await deps.save(fields); } catch { /* design note: a lost count only brings a notice or a settle forward */ }
  return { status: "deferred", reason, afterMs: deferMs(delivery), feedErrors: feedErrors + (await write(deps, out)) };
}

/**
 * A delivery that never reached the handler because its PR's turn did not come in time (the service's own deferral). It is
 * a non-pause deferral like any other: counted as `waited`, and the delay notice is due by the same bound (worker rule 5,
 * Codex PR553-r1), so three turn waits in a row are said even if the next delivery succeeds. Returns the failed feed writes.
 */
export async function deferForTurn(deps: Pick<ReviewWorkerDeps, "save" | "feed">, raw: unknown, delivery: number): Promise<number> {
  const job = raw as Partial<ReviewWorkerJob> | null;
  const req = job?.req;
  if (!job || !req || typeof req !== "object" || typeof job.runId !== "string") {
    // A job that contradicts itself is the handler's to refuse; only the wait is counted.
    try { await deps.save({ waited: count(job?.waited) + 1 }); } catch { /* design note: only brings a threshold forward */ }
    return 0;
  }
  return (await defer(deps, job as ReviewWorkerJob, delivery, "review-service-busy")).feedErrors;
}

/**
 * Handles delivery number `delivery` (1 for the first) of a review or tie-break job.
 * 1. A job whose data contradicts itself is refused before any call, and its own unstarted run is ended.
 * 2. The run goes through `runReview`, with the review's ports, the re-review's or the tie-break's. It answers every later delivery from the run's log.
 * 3. A paid verdict no store confirmed is written into the job, so it outlives an outage of both stores.
 * 4. One exit rule: while the run's row is open the job is deferred, never completed or failed. A completed job is never
 *    delivered again, and an open row keeps the PR busy for good.
 * 5. Once the row has ended, the PR is advanced and the feed is written; then a failure is settled for good. A driver that
 *    fails defers the job first, DRIVER_TRIES times in all; it never keeps an ended run's failure from being settled.
 */
export async function handleReviewJob(deps: ReviewWorkerDeps, raw: unknown, delivery = 1): Promise<WorkerOutcome> {
  const job = raw as ReviewWorkerJob;
  if (!job || typeof job !== "object" || typeof job.runId !== "string" || job.runId.length === 0) failForGood(deps, "", "missing_input");
  const { req, runId } = job;
  const fault = jobFault(job);
  if (fault !== null) return refuseJob(deps, job, delivery, fault);
  const pr: PrRef = { projectId: req.projectId, prNumber: req.prNumber };
  const runJob: ReviewRunJob = {
    runId, projectId: req.projectId, round: req.round, kind: req.kind, request: job.request, ...(job.storeRetry === true ? { storeRetry: true } : {}),
  };
  let run: ReviewRunDeps;
  let result: ReviewRunResult;
  try {
    run = req.kind === "tie-break" ? deps.tieBreak(req) : req.reReviewOf === undefined ? deps.run : deps.reReview(req);
    result = await runReview(run, runJob);
  } catch {
    // c2-a throws only before its marker; the next delivery asks the log.
    return defer(deps, job, delivery, "review-run_threw");
  }
  if (result.status === "paused" || result.status === "lookup_failed") return defer(deps, job, delivery, result.status);
  if (result.status === "incomplete") {
    const extra: NoticeInput[] = [];
    if (result.unstored && job.saved === undefined) {
      try { await deps.save({ saved: { unstored: result.unstored } }); } catch {
        extra.push(notice(pr, `Paid answer at risk for pull request ${req.prNumber}`, `Run ${runId}: the reviewer's answer could not be saved with the job. It is lost if the run's own record failed as well.`));
      }
    }
    return defer(deps, job, delivery, result.reason, extra);
  }
  // Answered before the run's log is read, whatever its row says: the worker's own setting is wrong, not this run.
  if (result.status === "failed" && result.reason === "review-bad_estimate") return defer(deps, job, delivery, result.reason);
  // Another delivery of this job wrote the run's marker first, so this is not the run's result, even if the run has ended
  // meanwhile: the next delivery answers from the log.
  if (result.status === "failed" && result.reason === "review-marker_failed") return defer(deps, job, delivery, result.reason);
  // Rule 4, asked of the row itself and not of the result: a run refused for the worker's own bad settings is open too.
  if ((await rowState(deps, job)) !== "ended") return defer(deps, job, delivery, result.status === "failed" ? result.reason : "review-row_open");
  const advanced = async (): Promise<Advanced | WorkerOutcome> => {
    const a = await advanceAndNotify(deps, pr, false);
    if (!("error" in a.next)) return a;
    // Nothing is counted for a driver failure: its count is the delivery number less the deliveries that waited.
    if (driverBound(job, delivery) >= DRIVER_TRIES) return { next: a.next, feedErrors: a.feedErrors + (await write(deps, noticesFor(pr, a.next))) };
    // A driver failure is a non-pause deferral too, so the delay notice is due by the same bound (Codex PR551-r1).
    let said = 0;
    if (job.delaySaid !== true && delayBound(job, delivery) >= DEFER_NOTICE_AT) {
      said = await write(deps, [delayNotice(job, a.next.error)]);
      if (said === 0) { try { await deps.save({ delaySaid: true }); } catch { /* said again by the next delivery */ } }
    }
    return { status: "deferred", reason: a.next.error, afterMs: deferMs(delivery), feedErrors: a.feedErrors + said };
  };
  if (result.status === "succeeded") {
    const a = await advanced();
    return "status" in a ? a : { status: "succeeded", storeErrors: result.storeErrors, ...a };
  }

  // The log lost the paid verdict (billed as interrupted) but the job kept it. A verdict the store refused stays in the
  // log instead, for KK's retry alone (c2-a).
  if (job.saved && (result.status === "already_finished" ? result.runStatus !== "succeeded" : result.reason === INTERRUPTED)) {
    // c2-a's own rule: `review-verdict-exists` is this run's store only when the store holds this very verdict.
    const stored = await storeVerdict(run, job.saved.unstored);
    if (stored === null) return defer(deps, job, delivery, "review-store_failed");
    if (stored) {
      const a = await advanced();
      return "status" in a ? a : { status: "recovered", ...a };
    }
    // Refused: the job fails with the verdict still in its data, for KK's retry.
    const a = await advanced();
    if ("status" in a) return a;
    await write(deps, [notice(pr, `Paid answer not stored for pull request ${req.prNumber}`, `Run ${runId}: the store refused the answer kept in this job. It stays in the job.`)]);
    return failForGood(deps, runId, "provider_error");
  }
  const a = await advanced();
  if ("status" in a) return a;
  if (result.status === "already_finished") return { status: "already_finished", runStatus: result.runStatus, ...a };
  const why = result.reason === INTERRUPTED ? "its worker stopped before the outcome was recorded; a verdict that was stored still counts" : "it is not retried automatically";
  await write(deps, [notice(pr, `Review run failed for pull request ${req.prNumber}`, `Run ${runId} (${req.kind}) ended with ${code(result.reason)}; ${why}.`)]);
  return failForGood(deps, runId, result.errorType);
}

/**
 * A job that contradicts itself is an enqueue fault: nothing is called. Its run is ended when it is this job's own and
 * never started (no event), since an open row would keep the PR busy for good; a started run is left to its own job.
 */
async function refuseJob(deps: ReviewWorkerDeps, job: ReviewWorkerJob, delivery: number, fault: string): Promise<WorkerOutcome> {
  const { projectId, prNumber } = (job.req ?? {}) as Partial<ReviewRunRequest>;
  if (typeof projectId !== "string") return failForGood(deps, job.runId, "missing_input");
  const named = typeof prNumber === "number" && Number.isSafeInteger(prNumber) ? ` for pull request ${prNumber}` : "";
  const pr: PrRef = { projectId, prNumber: named ? (prNumber as number) : 0 };
  let state = "Its run was not found in this project and is left as it is.";
  try {
    const row = await deps.run.store.loadRun(job.runId);
    if (row && row.projectId === projectId) {
      state = "The run had already started and is left as it is.";
      if ((await deps.run.store.lastEventSeq(job.runId)) === 0) {
        await deps.run.store.finishOpenRun(job.runId, "failed", 0, fault);
        state = "The run never started, so nothing was spent.";
      }
    }
  } catch { return defer(deps, job, delivery, fault); }
  await write(deps, [notice(pr, `Review job refused${named}`, `A job for run ${job.runId} was refused (${fault}) and called nothing. ${state}`)]);
  return failForGood(deps, job.runId, "missing_input");
}
