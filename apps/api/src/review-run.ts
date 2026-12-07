// M3.4-c2-a (docs/modules/M3.4.md, design note "A review is a run, and the run records how it ended"): one review
// call is one M1.5 run. The run row records how the call ended: a stored verdict with its tagged tokens and cost, or a
// final `error` the queue dead-letters. Nothing here retries a call (decision 8: a review costs money).
import { REVIEW_TIMEOUT_MS, ReviewError, parseReviewRequest, runReviewJob, type ReviewJobCommit, type ReviewJobDeps, type ReviewJobOutcome, type ReviewUsage } from "@devos/review";
import type { CodexPrice, RunErrorType, RunEvent, RunStore } from "@devos/run-engine";
import { types } from "node:util";

/** The kinds of call the host review service answers (decision 8). c2-a sends `review`; c2-b adds the others. */
export type ReviewCallKind = "review" | "challenge" | "tie-break";

/** AT11: M1.5's telemetry tag per kind. A challenge is S5's selection loop (ADR-0011 S5); a tie-break is a review. */
export function reviewTag(kind: ReviewCallKind): "review" | "standard_selection" {
  if (kind === "challenge") return "standard_selection";
  if (kind === "review" || kind === "tie-break") return "review";
  throw new ReviewError("bad_input", "unknown review kind");
}

export interface ReviewRunDeps extends ReviewJobDeps {
  store: RunStore;
  /** Price per model (USD per million tokens), as M1.5's Codex adapter. */
  prices: Readonly<Record<string, CodexPrice>>;
  /** Charged when the reply has no price for its model, or when a call that reached the service ended without usage. */
  estimateUsd: number;
  /** The clock a repeat delivery reads to judge another delivery's lease (default `Date.now`; tests move it). */
  now?: () => number;
}

export interface ReviewRunJob { runId: string; projectId: string; round: number; kind: ReviewCallKind; request: unknown }

type Unstored = Extract<ReviewJobOutcome, { reason: "store_failed" }>["unstored"];

/**
 * `unstored` and `usage` travel in the result for the caller's log; the durable copy of an unstored verdict is the run's
 * error event (a double outage that loses both is a known gap, carried to c2-b). `storeErrors` counts run-store writes
 * that failed after the call (the result stays final).
 */
export type ReviewRunResult =
  | { status: "succeeded"; verdict: "PASS" | "CHANGES_REQUESTED"; storeErrors: number }
  /**
   * A run that already ended (or has no run row): nothing was called and the row's end was not written by this delivery.
   * After a call, a row another actor ended during it (cancelled, limit_hit) is reported as that end; the call's bill
   * (and a verdict, stored for its head) was still settled.
   */
  | { status: "already_finished"; runStatus: "succeeded" | "failed" | "cancelled" | "limit_hit" | "missing" }
  /** M1.5 paused the project (budget): no call, nothing written; the run stays queued until KK resumes it. */
  | { status: "paused" }
  /**
   * The project lookup (`deps.slugOf`) failed before the marker: nothing written, nothing sent, the run stays queued and
   * a later delivery may try again at no cost (design note "One project identity per job", c1 v4's `lookup_failed`).
   */
  | { status: "lookup_failed" }
  /**
   * Design note "The event log is the lock and the ledger": the outcome is known (and, after a call, its event may be
   * written), but a write it needs (telemetry, cost, the error row, the row's end) failed. The run stays open; a later
   * delivery resumes from the newest event and finishes it with no call, so redelivering this job costs nothing.
   */
  | { status: "incomplete"; outcome: "succeeded" | "failed"; reason: string; storeErrors: number; usage?: ReviewUsage; unstored?: Unstored }
  | { status: "failed"; reason: string; errorType: RunErrorType; retryable: false; storeErrors: number; usage?: ReviewUsage; unstored?: Unstored };

/** Reasons where the request never reached Codex, so nothing was spent. */
const UNSPENT: ReadonlySet<string> = new Set(["refused", "bad_call", "bad_project", "lookup_failed"]);
/** M3.4-b's round bound, as c1's `runReviewJob` checks it. */
const MAX_ROUND = 1000;

/**
 * The job's request read once into a plain frozen copy (own data properties of a plain object, no Proxy), so the checks
 * before the marker and `runReviewJob` after it see the same value and nothing is refused only after the marker.
 */
function copyRequest(request: unknown): Record<string, unknown> | null {
  if (typeof request !== "object" || request === null || types.isProxy(request) || Object.getPrototypeOf(request) !== Object.prototype) return null;
  const out: Record<string, unknown> = {};
  for (const [k, d] of Object.entries(Object.getOwnPropertyDescriptors(request))) {
    // `__proto__` is never a request key; refusing it here also keeps an assignment from dropping it unseen.
    if (k === "__proto__" || !("value" in d) || !d.enumerable) return null;
    Object.defineProperty(out, k, { value: d.value, enumerable: true, writable: false, configurable: false });
  }
  if (Object.getOwnPropertySymbols(request).length > 0) return null;
  return Object.freeze(out);
}
/** The event a run writes before its one call; a run that already has events never calls again (worker crash, stall). */
export const CALL_STARTED = "review-calling";
/** The event a run writes once its verdict is stored (main path or a repeat delivery's store). */
export const STORED = "review-stored";
/** The event a run writes when its row was ended by another actor between the marker and the call: nothing was sent. */
export const NOT_CALLED = "review-not-called";

/** The largest USD amount M1.5's cost_entry.usd (Decimal(12,6)) holds, rounded down to a whole cent. */
export const MAX_USD = 999_999.99;
/** The smallest USD amount cost_entry.usd stores as non-zero (one micro-dollar): anything smaller would be written as 0. */
export const MIN_USD = 0.000001;

function costOf(u: ReviewUsage, prices: Readonly<Record<string, CodexPrice>>, estimateUsd: number): number {
  // A price map that throws when read (a getter, a Proxy) is the worker's bad configuration: charged the estimate, never
  // a throw after the paid call.
  try { return priceOf(u, prices, estimateUsd); } catch { return estimateUsd; }
}

function priceOf(u: ReviewUsage, prices: Readonly<Record<string, CodexPrice>>, estimateUsd: number): number {
  const p = prices && typeof prices === "object" && Object.prototype.hasOwnProperty.call(prices, u.model) ? prices[u.model] : undefined;
  const ok = (n: unknown): boolean => typeof n === "number" && Number.isFinite(n) && n >= 0;
  // A missing or malformed price never makes a review free or negative: the fixed estimate is charged instead.
  if (!p || !ok(p.input) || !ok(p.cachedInput) || !ok(p.output)) return estimateUsd;
  const usd = (u.inputTokens * p.input + u.cacheReadTokens * p.cachedInput + u.outputTokens * p.output) / 1_000_000;
  // Design note "Every value written is one the store holds": a priced review is never free, and a cost the
  // cost_entry.usd column (Decimal(12,6)) cannot hold is charged the estimate instead of failing the write.
  return Number.isFinite(usd) && usd >= MIN_USD && usd <= MAX_USD ? usd : estimateUsd;
}


/**
 * Design note "The event log is the lock and the ledger" (Codex PR399-r2). Run events are unique per (run, seq), so the
 * event a delivery appends at the seq after the one it read is both its lock and the durable record of what comes next.
 * After the call, the outcome event (`review-stored`, or the head's `error` event) is written first and carries the bill
 * (usage, USD and tag). Then each write follows in a fixed order, each followed by a progress event that names the next
 * step and carries the outcome again, so the newest event always says how to finish:
 * telemetry → cost → the error row (errors only) → the row's end.
 */
type Tag = "review" | "standard_selection";
type Step = "telemetry" | "cost" | "error-row" | "end";
interface Bill { usage: ReviewUsage | null; usd: number; tag: Tag }
interface Outcome { type: "status" | "error"; payload: Record<string, unknown> }
interface State { outcome: Outcome; next: Step; seq: number; ownEnd?: boolean }

export const TELEMETRY_DONE = "review-telemetry-done";
export const COST_DONE = "review-cost-done";
export const ERROR_RECORDED = "review-error-recorded";
/** A repeat delivery's claim on an unfinished outcome: only the delivery whose claim wins the seq writes anything. */
export const RESUMED = "review-resumed";
/**
 * Written right after this run's own conditional end applied for an error that carries an unstored verdict: the proof
 * that the row's `failed` end is the run's own, so a later store of that verdict may rewrite it `succeeded`.
 */
export const ERROR_ENDED = "review-error-ended";
const PROGRESS: ReadonlySet<unknown> = new Set([TELEMETRY_DONE, COST_DONE, ERROR_RECORDED, RESUMED, ERROR_ENDED]);
const STEPS: ReadonlySet<unknown> = new Set(["telemetry", "cost", "error-row", "end"]);
const INTERRUPTED = "review-interrupted";
/**
 * A delivery that writes an outcome or progress event holds the run until it writes the next one. A repeat delivery
 * resumes from an event only once it is older than this lease, so it never races a live delivery's write (two
 * redeliveries could otherwise both charge: Codex PR399-r2). It is well above a run-store write's timeout, so a holder's
 * write has committed or failed by then, and the cost step's own check sees a committed charge.
 */
export const RESUME_LEASE_MS = 120_000;
/**
 * Design note "Only an open run is ended, only after its call's deadline, and each result reports its own outcome" (1):
 * the marker is held for the call's whole deadline (c1's `REVIEW_TIMEOUT_MS`, which `deps.call` must not exceed) plus
 * the write lease. A repeat delivery records `review-interrupted` only once the marker is older than this, so it never
 * takes the outcome's seq from a worker still inside its call (Codex PR399-r3).
 */
export const MARKER_LEASE_MS = REVIEW_TIMEOUT_MS + RESUME_LEASE_MS;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** How to finish a run, read from its newest event; null when that event is not an outcome or a progress event. */
function readState(ev: RunEvent | null): State | null {
  if (!ev || !isRecord(ev.payload)) return null;
  const p = ev.payload;
  if (ev.type === "error") return { outcome: { type: "error", payload: p }, next: "telemetry", seq: ev.seq };
  if (ev.type !== "status") return null;
  if (p.status === STORED) return { outcome: { type: "status", payload: p }, next: "telemetry", seq: ev.seq };
  const o = p.outcome;
  if (PROGRESS.has(p.status) && STEPS.has(p.next) && isRecord(o) && (o.type === "status" || o.type === "error") && isRecord(o.payload)) {
    return { outcome: { type: o.type, payload: o.payload }, next: p.next as Step, seq: ev.seq, ownEnd: p.status === ERROR_ENDED && p.next === "end" && o.type === "error" };
  }
  return null;
}

/** The bill an outcome event carries. An event without one (written before this design note) bills nothing more. */
function billOf(o: Outcome): Bill {
  const b = o.payload.bill;
  if (!isRecord(b)) return { usage: null, usd: 0, tag: "review" };
  const usd = typeof b.usd === "number" && Number.isFinite(b.usd) && b.usd >= MIN_USD && b.usd <= MAX_USD ? b.usd : 0;
  const tag: Tag = b.tag === "standard_selection" ? "standard_selection" : "review";
  return { usage: isRecord(b.usage) ? (b.usage as unknown as ReviewUsage) : null, usd, tag };
}

type Verdict = "PASS" | "CHANGES_REQUESTED";
/**
 * The verdict a `review-stored` event names (written by this module after `record` stored it); null for an event that
 * names none, which is then reported as the end it reached (`already_finished`), never as a guessed verdict.
 */
const verdictOf = (o: Outcome): Verdict | null => (o.payload.verdict === "PASS" || o.payload.verdict === "CHANGES_REQUESTED" ? o.payload.verdict : null);
/** The result for a stored verdict whose end this delivery wrote. */
const storedResult = (v: Verdict | null, storeErrors: number): ReviewRunResult => (v ? { status: "succeeded", verdict: v, storeErrors } : { status: "already_finished", runStatus: "succeeded" });
/**
 * Whether `settle` still has a write to make before the row's end: telemetry for reported usage, a cost, or the error
 * row. A run another actor ended whose outcome has nothing left to settle (a verdict stored over its own paid error, a
 * bill already written) is left exactly as it is: no claim event is appended for it.
 */
function hasWork(st: State, errorRow: boolean): boolean {
  const bill = billOf(st.outcome);
  const isError = st.outcome.type === "error";
  if (st.next === "telemetry" && bill.usage) return true;
  if ((st.next === "telemetry" || st.next === "cost") && bill.usd > 0) return true;
  return isError && errorRow && st.next !== "end";
}
const reasonOf = (o: Outcome): string => (typeof o.payload.reason === "string" ? o.payload.reason : INTERRUPTED);
const ERROR_TYPES: ReadonlySet<unknown> = new Set(["timeout", "provider_error", "missing_input", "internal"]);
const errorTypeOf = (o: Outcome): RunErrorType => (ERROR_TYPES.has(o.payload.errorType) ? (o.payload.errorType as RunErrorType) : "provider_error");

/**
 * Finishes an outcome from `st`: every write is made only by the delivery that appended the event before it, and each is
 * followed by its progress event at the next seq. Nothing throws; a failed write or event stops here (counted in
 * `errs`) and leaves the newest event naming the step to retry. Returns the seq of the newest event this delivery wrote
 * and whether this delivery wrote the row's end, or null if it stopped early. The end is M1.5's conditional
 * `finishOpenRun` (design note "Only an open run is ended", (2)): a row cancelled or limit-stopped during the call keeps
 * that end, and its bill is still settled.
 */
async function settle(store: RunStore, runId: string, projectId: string, st: State, errs: { n: number }, finish = true, errorRow = true): Promise<{ seq: number; ended: boolean } | null> {
  const bill = billOf(st.outcome);
  const isError = st.outcome.type === "error";
  let { seq, next } = st;
  const step = async (write: () => Promise<unknown>, after: Step, status: string): Promise<boolean> => {
    try { await write(); } catch { errs.n += 1; return false; }
    try { await store.appendEvent({ runId, seq: seq + 1, ts: Date.now(), type: "status", payload: { status, next: after, outcome: st.outcome } }); } catch { errs.n += 1; return false; }
    seq += 1;
    next = after;
    return true;
  };
  if (next === "telemetry") {
    const u = bill.usage;
    if (!u) next = "cost";
    else if (!(await step(() => store.addTelemetry(runId, {
      turn: 1, model: u.model, inputTokens: u.inputTokens, outputTokens: u.outputTokens,
      cacheReadTokens: u.cacheReadTokens, cacheWriteTokens: u.cacheWriteTokens, contextTokens: u.inputTokens + u.cacheReadTokens, tag: bill.tag,
    }), "cost", TELEMETRY_DONE))) return null;
  }
  if (next === "cost") {
    const after: Step = isError ? "error-row" : "end";
    const u = bill.usage;
    if (bill.usd <= 0) next = after;
    else if (!(await step(async () => {
      // A review run has one cost row at most: one already written (a committed write whose progress event failed, or a
      // stalled worker's) is never charged twice.
      if ((await store.runCostUsd(runId)) > 0) return;
      await store.addCost({
        projectId, runId, provider: "openai", model: u ? u.model : "unknown", role: "reviewer",
        inputTokens: u ? u.inputTokens : 0, outputTokens: u ? u.outputTokens : 0, cacheReadTokens: u ? u.cacheReadTokens : 0, cacheWriteTokens: u ? u.cacheWriteTokens : 0,
        usd: bill.usd,
      });
    }, after, COST_DONE))) return null;
  }
  if (next === "error-row" && !errorRow) next = "end";
  if (next === "error-row" && !(await step(async () => {
    // A row already ended `failed` has its error row (whoever ended it wrote that first): none is added to it.
    if ((await store.loadRun(runId))?.status === "failed") return;
    await store.recordError(runId, errorTypeOf(st.outcome), reasonOf(st.outcome), false, true);
  }, "end", ERROR_RECORDED))) return null;
  // A row another actor already ended (cancelled, limit_hit, or an error row ended `failed`) keeps its end: only the bill
  // and the error row are settled for it.
  if (!finish) return { seq, ended: false };
  const reason = reasonOf(st.outcome);
  try {
    const ended = isError ? await store.finishOpenRun(runId, "failed", reason === INTERRUPTED ? 0 : 1, reason) : await store.finishOpenRun(runId, "succeeded", 1);
    if (ended && isError && isRecord(st.outcome.payload.unstored)) {
      // Best effort: without it a later store of the verdict keeps the `failed` end (never a wrong rewrite).
      try {
        await store.appendEvent({ runId, seq: seq + 1, ts: Date.now(), type: "status", payload: { status: ERROR_ENDED, next: "end", outcome: st.outcome } });
        seq += 1;
      } catch { errs.n += 1; }
    }
    return { seq, ended };
  } catch { errs.n += 1; return null; }
}

/**
 * Runs one review call as run `runId`, with at most one call to `deps.call` over the run's whole life:
 * - Before the call it writes the `review-calling` event; a run that already has any event (a stalled or crashed worker's
 *   job delivered again, or a dead-letter retry) never calls the service: it finishes what the newest event names.
 * - After the call nothing throws. The outcome event comes first (design note "The event log is the lock and the
 *   ledger"), then telemetry with the kind's tag (AT11), the cost (usage priced, or `estimateUsd` for a call that reached
 *   the service without usage), the error row and the row's end. A write that fails leaves the run open and the result
 *   `incomplete`; a later delivery finishes it with no call. Every error is final (`retryable = false`).
 * - A store failure's `unstored` verdict goes into the run's error event and the result, so it is stored, never re-reviewed.
 */
export async function runReview(deps: ReviewRunDeps, job: ReviewRunJob): Promise<ReviewRunResult> {
  const { store } = deps;
  const { runId, projectId, round, kind, request } = job;
  // Before the call a throw is safe (nothing was spent), but a refused job is still final, never retried.
  // Checked first, so the interrupted path never charges a malformed estimate either. A bad estimate is the worker's
  // configuration, not the run's: nothing is written (an ended run is never rewritten), nothing is called.
  // The estimate is charged as is, so it is never zero (a review always costs money) and always fits cost_entry.usd.
  if (typeof deps.estimateUsd !== "number" || !Number.isFinite(deps.estimateUsd) || deps.estimateUsd < MIN_USD || deps.estimateUsd > MAX_USD) {
    return { status: "failed", reason: "review-bad_estimate", errorType: "missing_input", retryable: false, storeErrors: 0 };
  }
  if ((await store.lastEventSeq(runId)) > 0) return repeat(deps, job);
  // M1.5's pre-run checks: only a queued or running run of an unpaused project may spend.
  const row = await store.loadRun(runId);
  if (!row) return { status: "already_finished", runStatus: "missing" };
  if (row.status !== "queued" && row.status !== "running") return { status: "already_finished", runStatus: row.status };
  // The run row owns the project on every delivery (as M1.5's engine): a job naming another project writes, charges and
  // stores nothing for this run, so a misrouted job can never end another project's review (Codex PR399-r2).
  if (projectId !== row.projectId) return MISMATCH;
  if (await store.isProjectPaused(row.projectId)) return { status: "paused" };
  // The round, the request and the kind are checked before the marker, so a bad job never looks like an interrupted,
  // possibly paid call.
  if (typeof round !== "number" || !Number.isSafeInteger(round) || round < 0 || Object.is(round, -0) || round >= MAX_ROUND) return refuse(store, runId, "bad_input");
  // The job's request is the commit without a project (c1 v4): the slug is looked up from the run row's project, once,
  // here, before the marker, so a failed lookup spends nothing and leaves no event. The request is checked with that slug.
  const req = copyRequest(request);
  if (!req || Object.prototype.hasOwnProperty.call(req, "projectSlug")) return refuse(store, runId, "bad_input");
  // The kind is checked before the lookup, so a refused kind is final even while the lookup fails.
  let tag: Tag;
  try { tag = reviewTag(kind); } catch { return refuse(store, runId, "bad_kind"); }
  if (kind !== "review") return refuse(store, runId, "kind_not_supported");
  let slug: string;
  try { slug = await deps.slugOf(projectId); } catch { return { status: "lookup_failed" }; }
  let headSha: string;
  try { headSha = parseReviewRequest({ ...req, projectSlug: slug }).head; } catch (e) { return refuse(store, runId, e instanceof ReviewError ? e.code : "bad_input"); }
  // A failed marker write (another worker took seq 1, or the store is down) ends this delivery without writing or
  // calling: the run belongs to whoever wrote the marker, and nothing was spent. The marker comes before
  // `markRunning`, so a delivery that does not own the run leaves the row exactly as it was.
  try { await store.appendEvent({ runId, seq: 1, ts: Date.now(), type: "status", payload: { status: CALL_STARTED, headSha, round } }); } catch {
    return { status: "failed", reason: "review-marker_failed", errorType: "internal", retryable: false, storeErrors: 1 };
  }
  // After the marker nothing may throw: a throw here would make the next delivery see a call that never happened.
  // The start is M1.5's conditional `markRunningIfOpen`: a row cancelled or limit-stopped after the check above (during
  // the lookup) is never revived and never called for (pre-review of c2-a-v3-2). A failed write is only the row's
  // status: the call is still safe, and the failure is counted.
  const errs = { n: 0 };
  let started = true;
  try { started = await store.markRunningIfOpen(runId); } catch { errs.n += 1; }
  if (!started) {
    // Nothing was sent. The note is best effort: without it the marker stays newest on an ended row, which a repeat
    // delivery leaves as it is (it never records an interrupted call for a row that is not open).
    try { await store.appendEvent({ runId, seq: 2, ts: Date.now(), type: "status", payload: { status: NOT_CALLED, headSha, round } }); } catch { /* see above */ }
    return endedElsewhere(store, runId);
  }
  let outcome: Outcome;
  let usage: ReviewUsage | null = null;
  let unstored: Unstored | undefined;
  let verdict: "PASS" | "CHANGES_REQUESTED" | null = null;
  const at = { headSha, round };
  try {
    // The job gets the slug already looked up, so its own lookup cannot fail or answer another project after the marker.
    const out = await runReviewJob({ slugOf: async () => slug, call: deps.call, record: deps.record }, { projectId, round, request: req as unknown as ReviewJobCommit });
    usage = "usage" in out && out.usage ? out.usage : null;
    // The bill: reported usage is priced; a call that reached the service without usage is charged the fixed estimate.
    const usd = usage ? costOf(usage, deps.prices, deps.estimateUsd) : out.status === "error" && !UNSPENT.has(out.reason) ? deps.estimateUsd : 0;
    const bill = { usage, usd, tag };
    if (out.status === "stored") {
      verdict = out.verdict;
      outcome = { type: "status", payload: { status: STORED, ...at, verdict: out.verdict, bill } };
    } else {
      unstored = out.reason === "store_failed" ? out.unstored : undefined;
      // AT9: the error is stored for the head that was asked for (the parsed copy, never re-read), in the run's error event.
      outcome = { type: "error", payload: { reason: `review-${out.reason}`, errorType: out.reason === "timeout" ? "timeout" : "provider_error", ...at, ...(unstored ? { unstored } : {}), bill } };
    }
  } catch (e) {
    // runReviewJob throws only for a bad job, before any call (checked above, so not expected): a final `missing_input`.
    outcome = { type: "error", payload: { reason: `review-${e instanceof ReviewError ? e.code : "bad_input"}`, errorType: "missing_input", ...at, bill: { usage: null, usd: 0, tag } } };
  }
  const extra = { ...(usage ? { usage } : {}), ...(unstored ? { unstored } : {}) };
  const reason = reasonOf(outcome);
  const incomplete = (): ReviewRunResult => ({ status: "incomplete", outcome: verdict ? "succeeded" : "failed", reason: verdict ? STORED : reason, storeErrors: errs.n, ...extra });
  // The outcome event is written first, at the seq after the marker: it is the record every later write is finished from.
  // If it cannot be written, nothing else is: the marker stays newest, and the next delivery records `review-interrupted`
  // for the marker's head (a stored verdict is then still stored; its run reads as interrupted, carried to c2-b).
  try { await store.appendEvent({ runId, seq: 2, ts: Date.now(), type: outcome.type, payload: outcome.payload }); } catch { errs.n += 1; return incomplete(); }
  const done = await settle(store, runId, row.projectId, { outcome, next: "telemetry", seq: 2 }, errs);
  if (done === null) return incomplete();
  // A row another actor ended during the call keeps its end. A paid verdict whose store failed is stored now, as a repeat
  // delivery would (pre-review of c2-a-v3-2): its error and bill are settled, so only the verdict is left.
  if (!done.ended) return unstored ? storeUnstored(deps, runId, done.seq, unstored, errs.n, false) : endedElsewhere(store, runId);
  if (verdict) return { status: "succeeded", verdict, storeErrors: errs.n };
  return { status: "failed", reason, errorType: errorTypeOf(outcome), retryable: false, storeErrors: errs.n, ...extra };
}

/** Marks a `review-stored` event written after the run's own `store_failed` error ended its row `failed`. */
const OVER_OWN_ERROR = "overOwnError";

/** The end another actor wrote, read back for the result (a failed read reports `missing`, never a guess). */
async function endedElsewhere(store: RunStore, runId: string): Promise<ReviewRunResult> {
  let status: string | undefined;
  try { status = (await store.loadRun(runId))?.status; } catch { /* reported as missing below */ }
  const runStatus = status === "succeeded" || status === "failed" || status === "cancelled" || status === "limit_hit" ? status : "missing";
  return { status: "already_finished", runStatus };
}

const MISMATCH: ReviewRunResult = Object.freeze({ status: "failed", reason: "review-project_mismatch", errorType: "missing_input", retryable: false, storeErrors: 0 });

/**
 * A run delivered again (stalled or crashed worker, KK's dead-letter retry). It never calls the service, and it writes
 * only after its own event wins the next seq:
 * - newest event is the marker and the run is open: the worker was lost mid-call. The interrupted error event is
 *   appended first; only the delivery whose append wins charges the estimate and ends the row;
 * - newest event is an outcome or a progress event and the run is open: claim it (`review-resumed`), then finish it;
 * - a paid verdict left in an error event (`store_failed`) is stored now, and only that (c1: retry the store, not the review);
 * - a run that already ended is left exactly as it ended.
 */
async function repeat(deps: ReviewRunDeps, job: ReviewRunJob): Promise<ReviewRunResult> {
  const { store } = deps;
  const { runId } = job;
  const run = await store.loadRun(runId);
  if (!run) return { status: "already_finished", runStatus: "missing" };
  // The run row owns the project on every delivery: a job naming another project writes nothing for this run.
  if (run.projectId !== job.projectId) return MISMATCH;
  if (run.status === "succeeded") return { status: "already_finished", runStatus: "succeeded" };
  const ev = await store.lastEvent(runId);
  const errs = { n: 0 };
  const open = run.status === "queued" || run.status === "running";
  let st = readState(ev);
  if (!st) {
    if (!open) return { status: "already_finished", runStatus: run.status as "failed" | "cancelled" | "limit_hit" };
    if (!ev) return { status: "already_finished", runStatus: "missing" };
    // The marker names the head and round of the call that was lost, so the interrupted error is stored for that SHA.
    const marker = ev.type === "status" && isRecord(ev.payload) ? ev.payload : null;
    // The marker is held for the call's whole deadline: a worker may still be inside its call, and only it may write the
    // outcome. Before then this delivery writes nothing (design note "Only an open run is ended", (1)).
    if ((deps.now ?? Date.now)() - ev.ts < MARKER_LEASE_MS) return { status: "incomplete", outcome: "failed", reason: INTERRUPTED, storeErrors: 0 };
    const at = marker && marker.status === CALL_STARTED && typeof marker.headSha === "string" && typeof marker.round === "number" ? { headSha: marker.headSha, round: marker.round } : {};
    let tag: Tag = "review";
    try { tag = reviewTag(job.kind); } catch { /* the bill's tag only; the marker proves a call may have run */ }
    // The lost worker may have run Codex: the estimate is billed (the cost step skips it if the run already has a cost).
    const outcome: Outcome = { type: "error", payload: { reason: INTERRUPTED, errorType: "provider_error", ...at, bill: { usage: null, usd: deps.estimateUsd, tag } } };
    // The error event is appended before anything is charged: two redeliveries cannot both win this seq (Codex PR399-r2).
    try { await store.appendEvent({ runId, seq: ev.seq + 1, ts: Date.now(), type: "error", payload: outcome.payload }); } catch {
      return { status: "incomplete", outcome: "failed", reason: INTERRUPTED, storeErrors: 1 };
    }
    st = { outcome, next: "telemetry", seq: ev.seq + 1 };
    const done = await settle(store, runId, run.projectId, st, errs);
    if (done === null) return { status: "incomplete", outcome: "failed", reason: INTERRUPTED, storeErrors: errs.n };
    if (!done.ended) return endedElsewhere(store, runId);
    return { status: "failed", reason: INTERRUPTED, errorType: "provider_error", retryable: false, storeErrors: errs.n };
  }
  const isError = st.outcome.type === "error";
  const unstored = isError && isRecord(st.outcome.payload.unstored) ? (st.outcome.payload.unstored as unknown as Unstored) : undefined;
  const ended = run.status === "cancelled" || run.status === "limit_hit";
  // The row's end is written only for an open run (conditionally), or for a stored verdict whose row its own error ended
  // `failed` (a repeat delivery that stored an unstored verdict but whose end failed). Any other ended row keeps its end.
  // Only a `review-stored` event this run wrote over its own `store_failed` error says the `failed` end is its own; a
  // verdict stored on the first delivery of a row another actor failed keeps that end (pre-review of c2-a-v3-2).
  const ownFailed = !isError && run.status === "failed" && st.outcome.payload[OVER_OWN_ERROR] === true;
  const finish = open || ownFailed;
  let seq = st.seq;
  // Whether the row's `failed` end is this run's own: proven by its `review-error-ended` event, or by this delivery's end.
  let ownEnd = st.ownEnd === true;
  // The bill is settled whatever the row's status (pre-review: a row ended by another actor must not lose a paid
  // review's telemetry or cost): an unfinished step, or an end still to write, is claimed and finished.
  if (hasWork(st, run.status !== "failed") || finish) {
    // Another delivery may still hold this event (it is within its lease): leave the run to it, write nothing.
    const reason = isError ? reasonOf(st.outcome) : STORED;
    const outcome = isError ? "failed" : "succeeded";
    const keep = unstored ? { unstored } : {};
    if (!ev || (deps.now ?? Date.now)() - ev.ts < RESUME_LEASE_MS) return { status: "incomplete", outcome, reason, storeErrors: 0, ...keep };
    try { await store.appendEvent({ runId, seq: st.seq + 1, ts: Date.now(), type: "status", payload: { status: RESUMED, next: st.next, outcome: st.outcome } }); } catch {
      return { status: "incomplete", outcome, reason, storeErrors: 1, ...keep };
    }
    // A row already ended `failed` has its error row (whoever ended it wrote that first), so only the bill is settled.
    const done = await settle(store, runId, run.projectId, { ...st, seq: st.seq + 1 }, errs, open, run.status !== "failed");
    if (done === null) return { status: "incomplete", outcome, reason, storeErrors: errs.n, ...keep };
    seq = done.seq;
    ownEnd = ownEnd || (isError && done.ended);
    // Design note "Only an open run is ended", (3): the delivery that wrote the end reports the outcome it recorded, read
    // from the event, exactly as the first delivery would have (a stored verdict as `succeeded`, an error as its own
    // final `failed`), so M1.5's `settleOutcome` treats it the same. `already_finished` only when this delivery wrote no end.
    if (!isError) {
      if (ownFailed) return endOverOwnError(store, runId, verdictOf(st.outcome), errs.n);
      if (done.ended) return storedResult(verdictOf(st.outcome), errs.n);
      return endedElsewhere(store, runId);
    }
    if (done.ended && !unstored) return { status: "failed", reason, errorType: errorTypeOf(st.outcome), retryable: false, storeErrors: errs.n };
    if (finish && !done.ended && !unstored) return endedElsewhere(store, runId);
  }
  if (!isError && ended) return { status: "already_finished", runStatus: run.status as "cancelled" | "limit_hit" };
  if (!unstored) return { status: "already_finished", runStatus: ended ? (run.status as "cancelled" | "limit_hit") : "failed" };

  return storeUnstored(deps, runId, seq, unstored, 0, ownEnd);
}

/**
 * The error is fully recorded and its bill paid: store the paid verdict (`record`, M3.4-b, parses it for its head), then
 * its `review-stored` event. Only when `ownEnd` proves the row's `failed` end is this run's own error is the event marked
 * `overOwnError` and the row rewritten `succeeded`; a row another actor ended keeps that end.
 */
async function storeUnstored(deps: ReviewRunDeps, runId: string, seq: number, unstored: Unstored, storeErrors: number, ownEnd: boolean): Promise<ReviewRunResult> {
  const { store } = deps;
  try { await deps.record(unstored); } catch (e) {
    // M3.4-b refuses the same (commit, round) twice: an earlier store that committed but lost its reply already holds it.
    if ((e as { code?: unknown } | null)?.code !== "review-verdict-exists") return { status: "failed", reason: "review-store_failed", errorType: "provider_error", retryable: false, storeErrors: 1, unstored };
  }
  // The verdict is stored: its event comes first (its bill was already paid by the error), then the row's end. A failure
  // leaves the run for the next delivery, which stores nothing twice (`review-verdict-exists`) and finishes it.
  const stored: Outcome = { type: "status", payload: { status: STORED, headSha: unstored.headSha, round: unstored.round, verdict: unstored.verdict.verdict, ...(ownEnd ? { [OVER_OWN_ERROR]: true } : {}), bill: { usage: null, usd: 0, tag: "review" } } };
  try { await store.appendEvent({ runId, seq: seq + 1, ts: Date.now(), type: "status", payload: stored.payload }); } catch {
    return { status: "incomplete", outcome: "succeeded", reason: STORED, storeErrors: storeErrors + 1, unstored };
  }
  // Only the run's own `failed` end is rewritten; any other end (another actor's) is kept and reported.
  return ownEnd ? endOverOwnError(store, runId, unstored.verdict.verdict, storeErrors) : endedElsewhere(store, runId);
}

/**
 * A stored verdict whose row its own `store_failed` error ended `failed`: the row is rewritten `succeeded`, the one end
 * this module writes over an ended row. It is written only while the row is still `failed`; a row cancelled or
 * limit-stopped by another actor keeps that end (reported as it), and a row still open is ended conditionally.
 */
async function endOverOwnError(store: RunStore, runId: string, verdict: Verdict | null, storeErrors: number): Promise<ReviewRunResult> {
  const incomplete: ReviewRunResult = { status: "incomplete", outcome: "succeeded", reason: STORED, storeErrors: storeErrors + 1 };
  try {
    const status = (await store.loadRun(runId))?.status;
    if (status === "failed") await store.finishRun(runId, "succeeded", 1);
    else if (status === "queued" || status === "running") {
      if (!(await store.finishOpenRun(runId, "succeeded", 1))) return endedElsewhere(store, runId);
    } else return endedElsewhere(store, runId);
  } catch { return incomplete; }
  return storedResult(verdict, storeErrors);
}

/** A job refused before the marker: nothing was spent, so a write failure may throw (a retry costs nothing). */
async function refuse(store: RunStore, runId: string, code: string): Promise<ReviewRunResult> {
  const message = `review-${code}`;
  await store.recordError(runId, "missing_input", message, false, true);
  // The conditional end: a row another actor ended meanwhile keeps its end.
  if (!(await store.finishOpenRun(runId, "failed", 0, message))) return endedElsewhere(store, runId);
  return { status: "failed", reason: message, errorType: "missing_input", retryable: false, storeErrors: 0 };
}
