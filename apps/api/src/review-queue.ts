// M3.4-c2-b-2b-3b-i (docs/modules/M3.4.md, design note "A delivery is the queue's, a decision is the handler's"): the
// review jobs on M1.5's keyed queue (AT17). One delivery of a job runs the c2-b-2a handler once; this file only turns the
// queue's job into the handler's input and the handler's answer into what the queue does next, puts an ADR-0011
// deadline on every outbound port the handler awaits for the job's own bookkeeping, and gives KK's dead-letter retry its
// data. It adds no decision. The scheduled tick, the per-PR serial order and the Opus port are later parts (3b-ii, 3c).
import type { Delivered, KeyedJob } from "./run-engine-port.js";
import { handleReviewJob, type ReviewWorkerDeps, type ReviewWorkerJob } from "./review-worker.js";

/** The fields one delivery may save into its job (the handler's `save`). */
type Saved = Parameters<ReviewWorkerDeps["save"]>[0];

/** Rejects with `<label>-timeout` once `ms` have passed; the work itself is not stopped, only no longer awaited. */
export function bounded<T>(work: () => Promise<T>, ms: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`${label}-timeout`)), ms); });
  let p: Promise<T>;
  try { p = Promise.resolve(work()); } catch (e) { p = Promise.reject(e); }
  return Promise.race([p, late]).finally(() => clearTimeout(timer));
}

/**
 * The handler's deps with a deadline on each bookkeeping port: `feed`, `save` and `run.verdictAt` (ADR-0011: every
 * outbound call has a timeout). Each one is already allowed to fail: a feed write is counted, a failed save keeps its
 * notice or verdict-at-risk line, and a `verdictAt` that answers nothing is read as "not held". So a deadline only turns a
 * hang into one of those failures. The review call keeps its own deadline (c2-a's marker), and the driver's ports keep
 * theirs (c2-b-1).
 */
export function withPortDeadlines(deps: ReviewWorkerDeps, ms: number): ReviewWorkerDeps {
  if (!Number.isInteger(ms) || ms < 1) throw new Error("review-queue: port deadline must be a positive integer");
  return {
    ...deps,
    run: { ...deps.run, verdictAt: (projectId, headSha, round) => bounded(() => deps.run.verdictAt(projectId, headSha, round), ms, "verdict-at") },
    feed: (n) => bounded(() => deps.feed(n), ms, "feed"),
    save: (fields) => bounded(() => deps.save(fields), ms, "save"),
  };
}

/**
 * One delivery. `save` is the queue's own: it merges into the job's data as it is at that moment (every earlier save of
 * this delivery included), so a paid verdict saved first and a count saved after it both reach the next delivery.
 * `delivery` is the queue's count of starts, so a deferral, a crash and an unexpected error each count once.
 * A `deferred` answer moves the job to delayed for its `afterMs`, which costs no try; anything else is done. A failure
 * for good is the handler's `UnrecoverableError` (from `settle`), which this lets through to the queue's dead letters.
 */
export async function deliverReviewJob(deps: Omit<ReviewWorkerDeps, "save">, job: KeyedJob<ReviewWorkerJob>, portTimeoutMs: number): Promise<Delivered> {
  const wired = withPortDeadlines({ ...deps, save: (fields: Saved) => job.save(fields) }, portTimeoutMs);
  const out = await handleReviewJob(wired, job.data, job.delivery);
  return out.status === "deferred" ? { deferMs: out.afterMs } : { done: true };
}

/**
 * KK's dead-letter retry of a review job (the queue's `retryDead` change). It sets `storeRetry`, so an ended run's refused
 * verdict is stored on this job alone (c2-a), and clears what earlier deliveries counted and said: the queue restarts the
 * job's delivery number at the same time (`resetAttemptsStarted`), so the thresholds (each the delivery number less the
 * saved counts) start again with it, and the feed says a new delay or pause once more. A paid verdict the job holds
 * (`saved`) is kept: it is the reason the job is worth retrying.
 */
export function retriedReviewJob(data: ReviewWorkerJob): ReviewWorkerJob {
  const { paused: _p, waited: _w, pauseSaid: _ps, delaySaid: _ds, ...kept } = data;
  return { ...kept, storeRetry: true };
}
