// M3.4-c2-a (docs/modules/M3.4.md, design note "A review is a run, and the run records how it ended"): one review
// call is one M1.5 run. The run row records how the call ended: a stored verdict with its tagged tokens and cost, or a
// final `error` the queue dead-letters. Nothing here retries a call (decision 8: a review costs money).
import { DRAIN_MS, MAX_TOKENS, REVIEW_TIMEOUT_MS, ReviewError, parseReviewRequest, runReviewJob, type ReviewCallResult, type ReviewJobCommit, type ReviewJobDeps, type ReviewJobOutcome, type ReviewRequest, type ReviewUsage } from "@devos/review";
import type { ClaimResult, CodexPrice, RunErrorType, RunEvent, RunRow, RunStore } from "./run-engine-port.js";
import { randomUUID } from "node:crypto";
import { types } from "node:util";

/** The kinds of call the host review service answers (decision 8). c2-a sends `review`; c2-b adds the others. */
export type ReviewCallKind = "review" | "challenge" | "tie-break";

/** AT11: M1.5's telemetry tag per kind. A challenge is S5's selection loop (ADR-0011 S5); a tie-break is a review. */
export function reviewTag(kind: ReviewCallKind): "review" | "standard_selection" {
  if (kind === "challenge") return "standard_selection";
  if (kind === "review" || kind === "tie-break") return "review";
  throw new ReviewError("bad_input", "unknown review kind");
}

export type ReviewPrice = CodexPrice & { cacheWrite?: number };

export interface ReviewRunDeps extends Omit<ReviewJobDeps, "call"> {
  /**
   * Design note "A call is sent only inside its marker's deadline" (Codex PR411-r1 (1)) and PR413-r3 (a): the one review
   * call, with `timeoutMs = REVIEW_TIMEOUT_MS` (the answer window, counted from the write) and `deadlineAt`, the marker's
   * `ts + REVIEW_TIMEOUT_MS`, which bounds only the send, and `beforeSend`, the send claim (`mayStill`). c2-b
   * wires `requestReview(socket, req, { timeoutMs, deadlineAt, beforeSend })`, which awaits `beforeSend` after the connect and
   * checks the deadline after it, before the request is written, so a late connect or a refused claim answers `not_sent`.
   */
  call: (req: ReviewRequest, opts: { timeoutMs: number; deadlineAt: number; beforeSend: () => Promise<boolean> }) => Promise<ReviewCallResult>;
  /** The delivery's own monotonic clock in milliseconds, which times the marker's deadline (default `performance.now`; tests move it). */
  clock?: () => number;
  store: RunStore;
  /** c2-b-2b-3c-2: the kind these ports answer (default `review`). A job of another kind is refused before the marker. */
  kind?: "review" | "tie-break";
  /** Who is paid, as `cost_entry.provider` names it (default `openai`). */
  provider?: "openai" | "anthropic";
  /** Price per model (USD per million tokens), as M1.5's Codex adapter; `cacheWrite` (default: the input price) is Claude's. */
  prices: Readonly<Record<string, ReviewPrice>>;
  /** Charged when the reply has no price for its model, or when a call that reached the service ended without usage. */
  estimateUsd: number;
  /**
   * The clock a repeat delivery reads to judge another delivery's lease, and a delivery reads to judge its own (default
   * `Date.now`; tests move it). It must be the wall clock: event `ts` values are written with `Date.now()` (pre-review 5).
   */
  now?: () => number;
  /**
   * Codex PR403-r2: the verdict M3.4-b holds for (project, head, round), or null when it holds none (c2-b wires it to the
   * verdict store). Read after any `record` failure other than `review-verdict-invalid`, and by a later delivery that meets
   * a logged `review-store_failed` (PR422-r1); c2-b gives it a timeout (ADR-0011). The run counts that verdict as its own
   * only when it is the very verdict this run was paid for, so the ledger never disagrees with the store.
   */
  verdictAt: (projectId: string, headSha: string, round: number) => Promise<unknown>;
}

export interface ReviewRunJob {
  runId: string; projectId: string; round: number; kind: ReviewCallKind; request: unknown;
  /**
   * Codex PR411-r1 (2): set only by KK's dead-letter retry. Only such a job stores a paid verdict that an ended run's error
   * still carries; an ordinary redelivery of that run replays the logged failure, so the queue dead-letters it again
   * whenever the verdict store happens to be back. Read as `=== true`.
   */
  storeRetry?: boolean;
}

type Unstored = Extract<ReviewJobOutcome, { reason: "store_failed" }>["unstored"];

/**
 * `unstored` and `usage` travel in the result for the caller's log; the durable copy of an unstored verdict is the run's
 * error event (a double outage that loses both is a known gap, carried to c2-b). `storeErrors` counts run-store writes
 * that failed after the call (the result stays final).
 */
export type ReviewRunResult =
  | { status: "succeeded"; verdict: "PASS" | "CHANGES_REQUESTED"; storeErrors: number; usage?: ReviewUsage }
  /**
   * A run that already ended (or has no run row): nothing was called and the row's end was not written by this delivery.
   * After a call, a row another actor ended during it (cancelled, limit_hit) is reported as that end; the call's bill
   * (and a verdict, stored for its head) was still settled.
   */
  | { status: "already_finished"; runStatus: "succeeded" | "failed" | "cancelled" | "limit_hit" | "missing" }
  /**
   * M1.5 paused the project (budget): no call, nothing billed, and the run stays open until KK resumes the project. Read
   * before the marker, nothing is written; refused by the send claim, the log ends with `review-not-called` (`paused`).
   */
  | { status: "paused" }
  /**
   * The project lookup (`deps.slugOf`) failed before the marker: nothing written, nothing sent, the run stays open and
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
const UNSPENT: ReadonlySet<string> = new Set(["refused", "not_sent", "bad_call", "bad_project", "lookup_failed"]);
/** M3.4-b's round bound, as c1's `runReviewJob` checks it. */
const MAX_ROUND = 1000;
/** The keys c1's `runReviewJob` accepts on a queued request (`readExact`), and no others. */
const JOB_REQUEST_KEYS: readonly string[] = Object.freeze(["base", "head", "contract", "kind"]);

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
/** The event a run writes before its one call; a run whose newest event is any but a pause's `review-not-called` never calls again (worker crash, stall). */
export const CALL_STARTED = "review-calling";
/** The event a run writes once its verdict is stored (main path or a repeat delivery's store). */
export const STORED = "review-stored";
/** The event a run writes when its row was ended by another actor between the marker and the call: nothing was sent. */
export const NOT_CALLED = "review-not-called";
/**
 * The send claim (design note "A send is allowed by one locked claim, never by a read"): appended by M1.5's `claimSend` at
 * the seq right after this delivery's marker, only while the row is open and its project is not paused, judged on the rows
 * the stops write, locked. A stop committed after it is a stop after the call started.
 */
export const SENDING = "review-sending";
/**
 * Design note "The paid answer is logged before anything acts on it, and every delivery answers from the log" (a): the
 * event a run writes right after its send claim when the call returned a verdict, before that verdict is stored. It carries the bill and
 * the paid verdict (`unstored`), so a redelivery finishes it from its own bill and verdict, never the estimate.
 */
export const ANSWERED = "review-answered";
/** The progress event written when M3.4-b refused the paid verdict: the outcome becomes the `review-store_failed` error. */
export const VERDICT_REFUSED = "review-verdict-refused";

/** The largest USD amount M1.5's cost_entry.usd (Decimal(12,6)) holds, rounded down to a whole cent. */
export const MAX_USD = 999_999.99;
/** The smallest USD amount cost_entry.usd stores as non-zero (one micro-dollar): anything smaller would be written as 0. */
export const MIN_USD = 0.000001;

export function costOf(u: ReviewUsage, prices: Readonly<Record<string, ReviewPrice>>, estimateUsd: number): number {
  // A price map that throws when read (a getter, a Proxy) is the worker's bad configuration: charged the estimate, never
  // a throw after the paid call.
  try { return priceOf(u, prices, estimateUsd); } catch { return estimateUsd; }
}

function priceOf(u: ReviewUsage, prices: Readonly<Record<string, ReviewPrice>>, estimateUsd: number): number {
  const p = prices && typeof prices === "object" && Object.prototype.hasOwnProperty.call(prices, u.model) ? prices[u.model] : undefined;
  const ok = (n: unknown): boolean => typeof n === "number" && Number.isFinite(n) && n >= 0;
  // A missing or malformed price never makes a review free or negative: the fixed estimate is charged instead.
  if (!p || !ok(p.input) || !ok(p.cachedInput) || !ok(p.output) || !(p.cacheWrite === undefined || ok(p.cacheWrite))) return estimateUsd;
  const usd = (u.inputTokens * p.input + u.cacheReadTokens * p.cachedInput + u.cacheWriteTokens * (p.cacheWrite ?? p.input) + u.outputTokens * p.output) / 1_000_000;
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
type Step = "telemetry" | "cost" | "verdict" | "error-row" | "end";
interface Bill { usage: ReviewUsage | null; usd: number; tag: Tag }
interface Outcome { type: "status" | "error"; payload: Record<string, unknown> }
interface State { outcome: Outcome; next: Step; seq: number }

export const TELEMETRY_DONE = "review-telemetry-done";
export const COST_DONE = "review-cost-done";
export const ERROR_RECORDED = "review-error-recorded";
/** A repeat delivery's claim on an unfinished outcome: only the delivery whose claim wins the seq writes anything. */
export const RESUMED = "review-resumed";
/** The reason of a run that wrote its marker but sent nothing (its start found the row ended, or could not be read). */
const NOT_CALLED_REASON = "review-not_called";
/** A repeat delivery that could not read the run: nothing written, nothing called, left for a later delivery. */
const UNREADABLE = "review-run_unreadable";
export const INTERRUPTED = "review-interrupted";
/**
 * A delivery that writes an outcome or progress event holds the run until it writes the next one. A repeat delivery
 * resumes from an event only once it is older than this lease, so it never races a live delivery's write (two
 * redeliveries could otherwise both charge: Codex PR399-r2). It is well above a run-store write's timeout, so a holder's
 * write has committed or failed by then, and the cost step's own check sees a committed charge.
 */
export const RESUME_LEASE_MS = 120_000;
/**
 * Pre-review 3 of the PR422-r1 fix (low 1): the longest `record` takes (M3.4-b's transaction timeout of 10 s plus its
 * 10 s pool wait), with room to spare. The read-back that may follow writes nothing, so it needs no share of the lease. A delivery starts `record` only while at least this much of
 * its event's lease is left.
 */
export const STORE_BOUND_MS = 30_000;
/**
 * Design note "Only an open run is ended, only after its call's deadline, and each result reports its own outcome" (1):
 * the marker is held for the call's whole deadline (c1's `REVIEW_TIMEOUT_MS`, which `deps.call` must not exceed) plus
 * the write lease. A repeat delivery records `review-interrupted` only once the marker is older than this, so it never
 * takes the outcome's seq from a worker still inside its call (Codex PR399-r3).
 */
// PR413-r3 (a) and PR415-r1/r2 (c2-a-v8-1): the request may be written up to the send deadline (`deadlineAt`, the marker's
// ts + REVIEW_TIMEOUT_MS), and its answer then has `REVIEW_TIMEOUT_MS + DRAIN_MS` from the write. The lease covers that
// whole window: `deadlineAt + REVIEW_TIMEOUT_MS + DRAIN_MS + RESUME_LEASE_MS` from the marker's ts.
export const MARKER_LEASE_MS = 2 * REVIEW_TIMEOUT_MS + DRAIN_MS + RESUME_LEASE_MS;

const PROGRESS: ReadonlySet<unknown> = new Set([TELEMETRY_DONE, COST_DONE, ERROR_RECORDED, RESUMED, VERDICT_REFUSED]);
const STEPS: ReadonlySet<unknown> = new Set(["telemetry", "cost", "verdict", "error-row", "end"]);

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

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
const storedResult = (v: Verdict | null, storeErrors: number, usage: ReviewUsage | null): ReviewRunResult => (v ? { status: "succeeded", verdict: v, storeErrors, ...(usage ? { usage } : {}) } : { status: "already_finished", runStatus: "succeeded" });
/** Run-store writes that failed after the call, and whether this delivery's verdict step stored the paid verdict. */
/**
 * Per delivery: failed run-store writes (`n`), whether this delivery stored the verdict, and its own token (`by`), which
 * `appendOwn` stamps on every event it appends (design note "A delivery proves what it owns before it acts" (c)).
 */
interface Errs { n: number; stored?: boolean; by: string }
/** Plain JSON values compared by content (object key order ignored). */
function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) return a.length === (b as unknown[]).length && a.every((v, i) => sameJson(v, (b as unknown[])[i]));
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  return ka.length === kb.length && ka.every((k) => Object.prototype.hasOwnProperty.call(b, k) && sameJson((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
}
/**
 * Stores a paid verdict: true when the store now holds exactly it, false when it was refused, null when that could not be
 * known (a failed read-back after any failure other than `review-verdict-invalid`; the caller retries later). `review-verdict-exists` is this run's
 * own store only when the stored verdict is the very verdict paid for (Codex PR403-r1 (3), PR403-r2 (1): an earlier
 * store that committed but lost its reply, or whose event failed, is recognised; another run's different verdict is not).
 */
export async function storeVerdict(deps: ReviewRunDeps, u: Unstored): Promise<boolean | null> {
  let code: unknown;
  try { await deps.record(rowCopy(u)); return true; } catch (e) {
    try { code = (e as { code?: unknown } | null)?.code; } catch { code = undefined; }
  }
  // `review-verdict-invalid` is refused before the transaction, on every attempt for this verdict: nothing was written.
  if (code === "review-verdict-invalid") return false;
  // Codex PR422-r1 (2), design note "The verdict store decides, the log follows" (a): any other failure (a store error
  // whose transaction committed and lost its reply included) is judged by reading the store back. A store that holds this
  // very verdict stored it; one that answers with anything else refused it; an unreadable store leaves it unknown.
  try { return sameJson(await deps.verdictAt(u.projectId, u.headSha, u.round), u.verdict); } catch { return null; }
}
/**
 * A fresh, deeply frozen copy of a paid verdict for `record` (as c1's `rowOf`): nothing `record` does to its argument can
 * change the copy the run's events and result keep, so a later retry stores exactly the verdict that was paid for.
 */
function rowCopy(u: Unstored): Unstored {
  const v = u.verdict;
  const findings = Object.freeze(v.findings.map((f) => Object.freeze({ ...f })));
  return Object.freeze({ projectId: u.projectId, headSha: u.headSha, round: u.round, verdict: Object.freeze({ verdict: v.verdict, sha: v.sha, summary: v.summary, findings }) }) as unknown as Unstored;
}
/** The paid verdict an outcome carries and has not stored: an answer (`review-answered`) or a `store_failed` error. */
const unstoredOf = (o: Outcome): Unstored | undefined =>
  (o.type === "error" || o.payload.status === ANSWERED) && isRecord(o.payload.unstored) ? (o.payload.unstored as unknown as Unstored) : undefined;
const reasonOf = (o: Outcome): string => (typeof o.payload.reason === "string" ? o.payload.reason : INTERRUPTED);
const ERROR_TYPES: ReadonlySet<unknown> = new Set(["timeout", "provider_error", "missing_input", "internal"]);
const errorTypeOf = (o: Outcome): RunErrorType => (ERROR_TYPES.has(o.payload.errorType) ? (o.payload.errorType as RunErrorType) : "provider_error");

/** How to finish a run, read from its newest event; null when that event is not an outcome or a progress event. */
function readState(ev: RunEvent | null): State | null {
  if (!ev || !isRecord(ev.payload)) return null;
  // The writer's token (`by`, PR422-r3 (c)) proves who appended the event; it is never part of the outcome it records.
  const { by: _by, ...p } = ev.payload;
  if (ev.type === "error") return { outcome: { type: "error", payload: p }, next: "telemetry", seq: ev.seq };
  if (ev.type !== "status") return null;
  // An answer is stored before anything else is settled for it (its bill follows, carried by the event that records how the
  // store went); a stored verdict's bill follows its `review-stored` event.
  if (p.status === ANSWERED) return { outcome: { type: "status", payload: p }, next: "verdict", seq: ev.seq };
  // A verdict stored after its error had already settled the bill (`billed: true`) has nothing left but the end: its
  // usage is kept for the answer only (Codex PR411-r1 (3)), never telemetered or charged again.
  if (p.status === STORED) return { outcome: { type: "status", payload: p }, next: p.billed === true ? "end" : "telemetry", seq: ev.seq };
  const o = p.outcome;
  if (PROGRESS.has(p.status) && STEPS.has(p.next) && isRecord(o) && (o.type === "status" || o.type === "error") && isRecord(o.payload)) {
    return { outcome: { type: o.type, payload: o.payload }, next: p.next as Step, seq: ev.seq };
  }
  return null;
}

/**
 * Whether `settle` still has a write to make before the row's end: telemetry for reported usage, a cost, or the error
 * row. A run another actor ended whose outcome has nothing left to settle (a verdict stored over its own paid error, a
 * bill already written) is left exactly as it is: no claim event is appended for it.
 */
function hasWork(st: State, errorRow: boolean, storeErr: boolean): boolean {
  const bill = billOf(st.outcome);
  const isError = st.outcome.type === "error";
  if (st.next === "telemetry" && bill.usage) return true;
  if ((st.next === "telemetry" || st.next === "cost") && bill.usd > 0) return true;
  // An error's paid verdict is work only for a delivery allowed to store it (Codex PR411-r2 (1)); an answer's always is.
  if (unstoredOf(st.outcome) && (storeErr || !isError) && st.next !== "error-row" && st.next !== "end") return true;
  return isError && errorRow && st.next !== "end";
}

/**
 * Finishes an outcome from `st`: every write is made only by the delivery that appended the event before it, and each is
 * followed by its progress event at the next seq. Nothing throws; a failed write or event stops here (counted in
 * `errs`) and leaves the newest event naming the step to retry. Returns the seq of the newest event this delivery wrote,
 * whether this delivery wrote the row's end, and the outcome it finished (an error whose paid verdict this delivery
 * stored becomes that `review-stored` outcome), or null if it stopped early.
 *
 * Design note "A row is ended once, while it is open, and a verdict is this run's only when its own store accepted it"
 * (Codex PR403-r1): the end is M1.5's conditional `finishOpenRun`, the only end this module writes, so a row cancelled
 * or limit-stopped during the call keeps that end (its bill is still settled) and a `failed` row is never rewritten. An
 * error carrying a paid verdict (`store_failed`) retries that store after its bill and before its error row only under KK's
 * retry (`storeRetry`, c2-a-v6-2): only when the store then holds this very verdict (accepted, or read back after any
 * failure but `review-verdict-invalid`, PR422-r1) does the run record `review-stored`. Any other answer (another run's
 * verdict for that commit and round, or `review-verdict-invalid`) leaves the error as the run's outcome.
 */
async function settle(deps: ReviewRunDeps, runId: string, projectId: string, st: State, errs: Errs, finish = true, errorRow = true, storeErr = false, heldUntil = Number.POSITIVE_INFINITY): Promise<{ seq: number; ended: boolean; outcome: Outcome } | null> {
  const { store } = deps;
  // Pre-review 1 of the PR422-r1 fix (medium 2): the verdict store has no fence of its own, so it is written only while
  // this delivery still holds the event it claimed or logged (`heldUntil`, that event's lease on the clock redeliveries
  // judge it by). Past it the store is not tried: the run stays open and a redelivery that took over stores it.
  // Pre-review 3 (low 1): the store must also finish inside the lease, so `STORE_BOUND_MS` of it is left for `record`.
  const holds = (): boolean => { try { return (deps.now ?? Date.now)() < heldUntil - STORE_BOUND_MS; } catch { return false; } };
  // Codex PR423-r1 (3), design note "A delivery proves what it owns before it acts": the lease is judged on a clock that can
  // step, so every verdict store also re-reads the newest event first and stores only while it is still this delivery's
  // own (its seq and token). A redelivery that claimed the next seq (its clock saw the lease pass) stops this one.
  const bill = billOf(st.outcome);
  let outcome = st.outcome;
  let { seq, next } = st;
  const step = async (write: () => Promise<unknown>, after: Step, status: string): Promise<boolean> => {
    try { await write(); } catch { errs.n += 1; return false; }
    if (!(await appendOwn(store, { runId, seq: seq + 1, ts: Date.now(), type: "status", payload: { status, next: after, outcome } }, errs.by))) { errs.n += 1; return false; }
    seq += 1;
    next = after;
    return true;
  };
  // v4-2 (decision of 8 Dec 2026): an answer's verdict is stored first, right after `review-answered`, so a stored verdict
  // stays stored whatever later write fails. Its outcome event then carries the real bill: `review-stored` (accepted) or
  // `review-verdict-refused` with the `review-store_failed` error (refused); telemetry → cost → (error row) → end follow.
  if (next === "verdict" && outcome.type === "status" && outcome.payload.status === ANSWERED) {
    // An answer event always carries its paid verdict when this module wrote it. One that does not (a log written
    // elsewhere) stops here as a failed write, so nothing throws after the marker (pre-review of c2-a-v5-2, low 3).
    const unstored = unstoredOf(outcome);
    if (!unstored) { errs.n += 1; return null; }
    // Codex PR423-r2 (1), design note "Every guard is evaluated after the last await before its act": the ownership read
    // comes first and the lease is judged after it, so the read's own time counts and `record` starts with STORE_BOUND_MS left.
    if (!(await owns(store, runId, seq, errs.by)) || !holds()) { errs.n += 1; return null; }
    const stored = await storeVerdict(deps, unstored);
    if (stored === null) { errs.n += 1; return null; }
    const b = { usage: bill.usage, usd: bill.usd, tag: bill.tag };
    if (stored) {
      errs.stored = true;
      const so: Outcome = { type: "status", payload: { status: STORED, headSha: unstored.headSha, round: unstored.round, verdict: unstored.verdict.verdict, bill: b } };
      if (!(await appendOwn(store, { runId, seq: seq + 1, ts: Date.now(), type: "status", payload: so.payload }, errs.by))) { errs.n += 1; return null; }
      outcome = so;
    } else {
      const eo: Outcome = { type: "error", payload: { reason: "review-store_failed", errorType: "provider_error", headSha: unstored.headSha, round: unstored.round, unstored, bill: b } };
      if (!(await appendOwn(store, { runId, seq: seq + 1, ts: Date.now(), type: "status", payload: { status: VERDICT_REFUSED, next: "telemetry", outcome: eo } }, errs.by))) { errs.n += 1; return null; }
      outcome = eo;
    }
    seq += 1;
    next = "telemetry";
  }
  if (next === "telemetry") {
    const u = bill.usage;
    if (!u) next = "cost";
    else if (!(await step(() => store.addTelemetryOnce(runId, {
      turn: 1, model: u.model, inputTokens: u.inputTokens, outputTokens: u.outputTokens,
      cacheReadTokens: u.cacheReadTokens, cacheWriteTokens: u.cacheWriteTokens, contextTokens: Math.min(u.inputTokens + u.cacheReadTokens + u.cacheWriteTokens, MAX_TOKENS), tag: bill.tag,
    }), "cost", TELEMETRY_DONE))) return null;
  }
  if (next === "cost") {
    const after: Step = outcome.type === "error" ? "verdict" : "end";
    const u = bill.usage;
    if (bill.usd <= 0) next = after;
    else if (!(await step(async () => {
      // A review run has one cost row at most: one already written (a committed write whose progress event failed, or a
      // stalled worker's) is never charged twice. Design note "Each write is done once by the store" (a), Codex PR408-r3
      // (1): the check and the insert are one store step (M1.5 `addCostOnce`), so no interleaving of deliveries writes two.
      await store.addCostOnce({
        projectId, runId, provider: deps.provider ?? "openai", model: u ? u.model : "unknown", role: "reviewer",
        inputTokens: u ? u.inputTokens : 0, outputTokens: u ? u.outputTokens : 0, cacheReadTokens: u ? u.cacheReadTokens : 0, cacheWriteTokens: u ? u.cacheWriteTokens : 0,
        usd: bill.usd,
      });
    }, after, COST_DONE))) return null;
  }
  if (next === "verdict") {
    // A `store_failed` error's paid verdict is retried after its bill and before its error row (Codex PR403-r1).
    // c2-a-v6-2 (note (a) of "A side effect is gated only by what cannot change before it happens"): an error's paid
    // verdict is stored here only under KK's retry (`storeRetry`); every other delivery settles only the bill and replays
    // the logged failure, so the queue dead-letters it again.
    const unstored = outcome.type === "error" && storeErr ? unstoredOf(outcome) : undefined;
    next = "error-row";
    if (unstored) {
      // A refused store is the outcome (the error stands), not a failed run-store write: it is not counted. A store whose
      // result cannot be known yet stops here, so a later delivery asks again.
      // PR423-r2 (1): ownership read first, lease judged after it (the last await before `record`).
      if (!(await owns(store, runId, seq, errs.by)) || !holds()) { errs.n += 1; return null; }
      const stored = await storeVerdict(deps, unstored);
      if (stored === null) { errs.n += 1; return null; }
      if (stored) {
        // Recorded first: the verdict is stored, so an `incomplete` result never asks to keep it (Codex PR403-r2 (1)).
        errs.stored = true;
        // The bill was paid by the error above: the stored outcome charges nothing more (`usd: 0`, `billed: true`), and it
        // keeps the logged usage so every answer read from it reports the same tokens (Codex PR411-r1 (3)).
        const so: Outcome = { type: "status", payload: { status: STORED, headSha: unstored.headSha, round: unstored.round, verdict: unstored.verdict.verdict, bill: { usage: bill.usage, usd: 0, tag: bill.tag }, billed: true } };
        if (!(await appendOwn(store, { runId, seq: seq + 1, ts: Date.now(), type: "status", payload: so.payload }, errs.by))) { errs.n += 1; return null; }
        seq += 1;
        outcome = so;
        next = "end";
      }
    }
  }
  if (next === "error-row" && !errorRow) next = "end";
  if (next === "error-row" && !(await step(async () => {
    // A row already ended `failed` has its error row (whoever ended it wrote that first): none is added to it.
    if ((await store.loadRun(runId))?.status === "failed") return;
    await store.recordErrorOnce(runId, errorTypeOf(outcome), reasonOf(outcome), false, true);
  }, "end", ERROR_RECORDED))) return null;
  // A row another actor already ended (cancelled, limit_hit, or an error row ended `failed`) keeps its end: only the bill,
  // the verdict and the error row are settled for it.
  if (!finish) return { seq, ended: false, outcome };
  const reason = reasonOf(outcome);
  try {
    const ended = outcome.type === "error"
      ? await store.finishOpenRun(runId, "failed", reason === INTERRUPTED || reason === NOT_CALLED_REASON || outcome.payload.refused === true ? 0 : 1, reason)
      : await store.finishOpenRun(runId, "succeeded", 1);
    return { seq, ended, outcome };
  } catch { errs.n += 1; return null; }
}

/**
 * Runs one review call as run `runId`, with at most one call to `deps.call` over the run's whole life:
 * - Before the call it writes the `review-calling` event; a run that already has any event (a stalled or crashed worker's
 *   job delivered again, or a dead-letter retry) never calls the service: it finishes what the newest event names. The one
 *   exception is a `review-not-called` event a pause left, which proves that nothing was sent (`attempt`).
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
  // A failed read here comes before any call or write (on a repeat delivery too), so a throw is safe: nothing was spent
  // by this delivery. From the marker on, nothing throws.
  if ((await store.lastEventSeq(runId)) > 0) return repeat(deps, job);
  // M1.5's pre-run checks: only a queued or running run of an unpaused project may spend.
  const row = await store.loadRun(runId);
  // Codex PR423-r2 (3), design note "Every guard is evaluated after the last await before its act": the event check above
  // and this row read are two reads, so another delivery may have logged an outcome (a final refusal) and ended the row in
  // between. An ended or missing row is answered only after the log is read again: any event means the run is answered from
  // its log (`repeat`), the same answer every delivery gives.
  if (!row) return (await store.lastEventSeq(runId)) > 0 ? repeat(deps, job) : { status: "already_finished", runStatus: "missing" };
  if (row.status !== "queued" && row.status !== "running") return (await store.lastEventSeq(runId)) > 0 ? repeat(deps, job) : { status: "already_finished", runStatus: row.status };
  // The run row owns the project on every delivery (as M1.5's engine): a job naming another project writes, charges and
  // stores nothing for this run, so a misrouted job can never end another project's review (Codex PR399-r2).
  if (projectId !== row.projectId) return MISMATCH;
  return attempt(deps, job, row, 0);
}

/**
 * The one call of a run, made by the delivery whose marker wins the seq after `prev`: 0 on a run with no event, or the
 * seq of a `review-not-called` event a pause left (design note "A pause refused by the claim leaves the run to be sent
 * later"). Every event before `prev` proves that nothing was sent, so the run still makes at most one call in its life.
 */
async function attempt(deps: ReviewRunDeps, job: ReviewRunJob, row: RunRow, prev: number): Promise<ReviewRunResult> {
  const { store } = deps;
  const { runId, projectId, round, kind, request } = job;
  // This delivery's marker seq; its send claim is the next one, and its outcome the one after the newest of the two.
  const first = prev + 1;
  if (await store.isProjectPaused(row.projectId)) return { status: "paused" };
  // The round, the request and the kind are checked before the marker, so a bad job never looks like an interrupted,
  // possibly paid call.
  if (typeof round !== "number" || !Number.isSafeInteger(round) || round < 0 || Object.is(round, -0) || round >= MAX_ROUND) return refuse(deps, runId, row.projectId, first, "bad_input");
  // The job's request is the commit without a project (c1 v4): the slug is looked up from the run row's project, once,
  // here, before the marker, so a failed lookup spends nothing and leaves no event. The request is checked with that slug.
  const req = copyRequest(request);
  // Codex PR422-r1 (3): exactly the keys `runReviewJob` reads from a queued request, so a request it would refuse (a
  // `projectSlug`, a `deadlineAt`, any extra key) is refused here, before the marker, never after it.
  if (!req || Object.keys(req).length !== JOB_REQUEST_KEYS.length || !JOB_REQUEST_KEYS.every((k) => Object.prototype.hasOwnProperty.call(req, k))) return refuse(deps, runId, row.projectId, first, "bad_input");
  // The kind is checked before the lookup, so a refused kind is final even while the lookup fails.
  let tag: Tag;
  try { tag = reviewTag(kind); } catch { return refuse(deps, runId, row.projectId, first, "bad_kind"); }
  if (kind !== (deps.kind ?? "review")) return refuse(deps, runId, row.projectId, first, "kind_not_supported");
  let slug: string;
  try { slug = await deps.slugOf(projectId); } catch { return { status: "lookup_failed" }; }
  // Codex PR403-r2: a pause that lands while the lookup is pending is honoured; the check is repeated right before the
  // marker, so only the two writes before the call remain between the last check and the call (as M1.5's engine).
  if (await store.isProjectPaused(row.projectId)) return { status: "paused" };
  let headSha: string;
  try { headSha = parseReviewRequest({ ...req, projectSlug: slug }).head; } catch (e) { return refuse(deps, runId, row.projectId, first, e instanceof ReviewError ? e.code : "bad_input"); }
  // A failed marker write (another worker took its seq, or the store is down) ends this delivery without writing or
  // calling: the run belongs to whoever wrote the marker, and nothing was spent. The marker comes before
  // `markRunning`, so a delivery that does not own the run leaves the row exactly as it was.
  // Codex PR408-r2 (1): the marker carries this delivery's own token, so a write that committed but lost its reply is
  // recognised by reading that seq back (only this delivery wrote that token) and the call goes ahead; one holding another
  // token is another delivery's, and a failed read is a double fault (the marker may stand; its lease then bills high).
  const marker = { status: CALL_STARTED, headSha, round, delivery: randomUUID() };
  // Design note "A call is sent only inside its marker's deadline" (Codex PR411-r1 (1)): the deadline is timed on this
  // delivery's own clock from just before the marker's `ts` is taken, so it never ends later than `ts + REVIEW_TIMEOUT_MS`.
  // A repeat delivery takes over only after `ts + MARKER_LEASE_MS` (the deadline, the answer window, the drain and
  // `RESUME_LEASE_MS`), so a worker that
  // stalls anywhere between the marker and its send (the start, the lookup's await) sends nothing once a redelivery may
  // have written `review-interrupted`.
  const clock = deps.clock ?? (() => performance.now());
  // Pre-review of the PR411-r1 fix (low 1): the wall clock bounds it too, against the marker's own `ts`, so a host
  // suspended or paused after the marker (a monotonic clock that stopped) still sends nothing after `ts + REVIEW_TIMEOUT_MS`.
  let deadline: number;
  try { deadline = clock() + REVIEW_TIMEOUT_MS; } catch { deadline = Number.NaN; }
  const markerTs = Date.now();
  const own = await ownMarker(store, runId, first, marker, markerTs);
  // No marker at its seq (or an unread one): nothing was sent; the run is left for a later delivery at no cost. Known gap: a
  // timed-out append that commits after the read-back leaves a marker its lease later bills as interrupted (carried to c2-b).
  if (own === "absent") return { status: "incomplete", outcome: "failed", reason: "review-marker_failed", storeErrors: 1 };
  if (!own) {
    return { status: "failed", reason: "review-marker_failed", errorType: "internal", retryable: false, storeErrors: 1 };
  }
  // After the marker nothing may throw: a throw here would make the next delivery see a call that never happened.
  // The start is M1.5's conditional `markRunningIfOpen`: a row cancelled or limit-stopped after the check above (during
  // the lookup) is never revived and never called for (pre-review of c2-a-v3-2). A failed write is only the row's
  // status: the call is still safe, and the failure is counted.
  // Codex PR403-r1: a start that throws proves nothing about the row, so it is read again; the call is sent only when that
  // read shows the row still open. A failed read sends nothing.
  const errs: Errs = { n: 0, by: marker.delivery };
  let started: boolean | "unknown";
  try { started = await store.markRunningIfOpen(runId); } catch {
    errs.n += 1;
    try {
      const s = (await store.loadRun(runId))?.status;
      started = s === "queued" || s === "running";
    } catch { started = "unknown"; }
  }
  if (started !== true) {
    // Nothing was sent. `review-not-called` says so: a repeat delivery ends an open row `failed` with nothing charged, and
    // leaves an ended row as it is. If it cannot be written, the marker stays newest and a repeat delivery treats the
    // call as possibly made (it bills the estimate after the marker's lease: a double fault, billed high, never low).
    // Design note "A delivery proves what it owns before it acts" (b), Codex PR422-r3 (2)/PR423-r1 (2): the event is
    // appended through `appendOwn` (read back by token) and tried once more, so one lost write or reply never leaves the
    // marker newest. Known gap (double fault, decision of 8 Dec 2026): if both fail, the marker stays newest and a
    // redelivery bills the estimate after the marker lease (billed high, never low) and writes the run's error row. The row
    // is not ended here: it carries no reason a redelivery could read, so ending it would stop nothing and only skip the
    // error row (pre-review of the PR423-r1 fix, low 1).
    const nc = { runId, seq: first + 1, ts: Date.now(), type: "status" as const, payload: { status: NOT_CALLED, headSha, round } };
    let noted = await appendOwn(store, nc, errs.by);
    if (!noted) { errs.n += 1; noted = await appendOwn(store, { ...nc, ts: Date.now() }, errs.by); }
    if (!noted) errs.n += 1;
    if (started === "unknown") return { status: "incomplete", outcome: "failed", reason: NOT_CALLED_REASON, storeErrors: errs.n };
    return endedElsewhere(store, runId);
  }
  // The seq of this delivery's newest own event before the outcome: the marker (`first`), or the send claim once made.
  let base = first;
  let refused: ClaimResult | undefined;
  let claiming: Promise<boolean> | undefined;
  let outcome: Outcome;
  let usage: ReviewUsage | null = null;
  let unstored: Unstored | undefined;
  let verdict: "PASS" | "CHANGES_REQUESTED" | null = null;
  const at = { headSha, round };
  try {
    // The job gets the slug already looked up, so its own lookup cannot fail or answer another project after the marker.
    // Design note "The paid answer is logged before anything acts on it" (a): the job's `record` stores nothing. It always
    // refuses, so a verdict comes back as c1's `store_failed` with a fresh frozen copy (`unstored`), and is stored only
    // by `settle`, after the `review-answered` event that carries it is in the log.
    // Design note "A send is allowed by one locked claim, never by a read" (Codex PR423-r3, PR425-r1..r3): the client's
    // `beforeSend`, the last await before the write, is `mayStill`. It makes the claim (M1.5 `claimSend`): one transaction
    // that locks the run and project rows `FOR SHARE`, checks the row is open, the project not paused and this delivery's
    // marker newest, and appends `review-sending` right after it. A cancel, limit stop or pause either commits before it and is
    // seen, or waits for it and is a stop after the call started. Nothing that can stop the run is read after the claim;
    // only the synchronous deadline checks on both clocks follow it. A refused claim or a store failure sends nothing; a
    // claim whose reply was lost is recognised by reading its seq back (own token). Called again, it never claims twice.
    // Pre-review of a2 (low 2): the claim is kept as one promise, and the outcome is logged only after it settles, so a
    // client that gave up while the claim was pending never logs at the seq the claim then takes.
    const claim = async (): Promise<boolean> => {
      const ev = { runId, seq: first + 1, ts: Date.now(), type: "status" as const, payload: { status: SENDING, headSha, round, by: errs.by } };
      let claimed = false;
      try {
        const answer = await store.claimSend(ev, { key: "delivery", token: marker.delivery });
        claimed = answer === "claimed";
        if (!claimed) refused = answer;
      } catch {
        errs.n += 1;
        claimed = (await owns(store, runId, first + 1, errs.by)) && (await isClaim(store, runId, first + 1));
      }
      if (claimed) base = first + 1;
      return claimed;
    };
    const mayStill = async (): Promise<boolean> => {
      claiming ??= claim();
      if (!(await claiming)) return false;
      try { return Math.floor(Math.min(deadline - clock(), markerTs + REVIEW_TIMEOUT_MS - Date.now())) >= 1; } catch { return false; }
    };
    // Design note "A side effect is gated only by what cannot change before it happens" (b): the absolute wall-clock send
    // deadline travels with the call, so the client (and the service, on the wire) refuse a send after it.
    // PR413-r3 (a): the answer timer is never derived from the deadline; the deadline bounds only the send.
    const call = (r: ReviewRequest): Promise<ReviewCallResult> =>
      deps.call(r, { timeoutMs: REVIEW_TIMEOUT_MS, deadlineAt: markerTs + REVIEW_TIMEOUT_MS, beforeSend: mayStill });
    const out = await runReviewJob({ slugOf: async () => slug, call, record: async () => { throw DEFERRED; } }, { projectId, round, request: req as unknown as ReviewJobCommit });
    usage = "usage" in out && out.usage ? out.usage : null;
    // The bill: reported usage is priced; a call that reached the service without usage is charged the fixed estimate.
    const usd = usage ? costOf(usage, deps.prices, deps.estimateUsd) : out.status === "error" && !UNSPENT.has(out.reason) ? deps.estimateUsd : 0;
    const bill = { usage, usd, tag };
    if (out.status === "stored") {
      // Not reached: the job's `record` always refuses. Kept total: a stored verdict is logged as stored.
      verdict = out.verdict;
      outcome = { type: "status", payload: { status: STORED, ...at, verdict: out.verdict, bill } };
    } else if (out.reason === "store_failed") {
      unstored = rowCopy(out.unstored);
      outcome = { type: "status", payload: { status: ANSWERED, ...at, verdict: unstored.verdict.verdict, unstored, bill } };
    } else {
      // AT9: the error is stored for the head that was asked for (the parsed copy, never re-read), in the run's error event.
      outcome = { type: "error", payload: { reason: `review-${out.reason}`, errorType: out.reason === "timeout" || out.reason === "not_sent" ? "timeout" : "provider_error", ...at, bill } };
    }
  } catch (e) {
    // runReviewJob throws only for a bad job, before any call (checked above, so not expected): a final `missing_input`.
    outcome = { type: "error", payload: { reason: `review-${e instanceof ReviewError ? e.code : "bad_input"}`, errorType: "missing_input", ...at, bill: { usage: null, usd: 0, tag } } };
  }
  // An answer not yet stored reports, if it stops, the failure that keeps its verdict (`review-store_failed`).
  const reason = unstored ? "review-store_failed" : reasonOf(outcome);
  const incomplete = (): ReviewRunResult => (verdict || errs.stored ? incompleteOf(outcome, "succeeded", STORED, errs.n) : incompleteOf(outcome, "failed", reason, errs.n));
  // The outcome event is written first, at the seq after this delivery's newest own event (the claim, or the marker): it is the record every later write is finished from.
  // Design note "The paid answer survives one failed write" (Codex PR408-r1 (1)): a failed append is read back (a write
  // that committed but lost its reply is this very event) and tried once more. Only if both fail does the marker stay
  // newest. A paid verdict is then still stored directly, so the head keeps it. Known gap (double fault, carried to c2-b):
  // the next delivery records `review-interrupted`, bills the estimate (which may be lower than the real cost; the real
  // usage survives only in this result's `usage`), writes no telemetry, and ends the row `failed` while the verdict stays
  // stored; c2-b's driver reads the stored verdict for the head first.
  const heldUntil = leaseEnd(deps);
  if (claiming) await claiming;
  // Design note "A pause refused by the claim leaves the run to be sent later": the claim proved that nothing was sent, so
  // the pause is answered as one read before the marker is. `review-not-called` (`paused`) replaces the marker as the newest
  // event, the row stays open and nothing is billed; a delivery after KK's resume takes the run's one call from there. Only
  // an outcome that spent nothing is dropped for it: a client that answered although it was refused is logged as usual.
  if (refused === "paused" && outcome.type === "error" && !usage && billOf(outcome).usd === 0) {
    const nc = { runId, seq: first + 1, ts: Date.now(), type: "status" as const, payload: { status: NOT_CALLED, paused: true, ...at } };
    if ((await appendOwn(store, nc, errs.by)) || (await appendOwn(store, { ...nc, ts: Date.now() }, errs.by))) return { status: "paused" };
    // Not written (the double fault of the start's `review-not-called`, or a redelivery holds the seq): the run is left to
    // the next delivery, which answers from the newest event.
    return { status: "incomplete", outcome: "failed", reason: NOT_CALLED_REASON, storeErrors: errs.n + 1 };
  }
  let logged = await logOutcome(store, runId, outcome, errs, base + 1);
  // Pre-review 2 of a2 (low 3): a claim that committed with its reply lost, whose read-back failed too, sent nothing but
  // holds the claim's seq. Recognised here by its own token, so the outcome follows it and an unsent call is never left
  // looking like one that may have been sent (which a redelivery would bill).
  if (logged === "theirs" && claiming && base === first && (await owns(store, runId, first + 1, errs.by)) && (await isClaim(store, runId, first + 1))) {
    base = first + 1;
    logged = await logOutcome(store, runId, outcome, errs, base + 1);
  }
  // Design note "Every time limit is judged on every clock that bounds it" (b), Codex PR415-r3: that seq holding another
  // event means this delivery no longer holds the marker (a redelivery took over after its lease, e.g. while this worker
  // was suspended). The seq is the fence: this delivery writes and stores nothing more, and the queue's redelivery answers
  // from the log (the run is the other delivery's, billed and ended by it).
  // Pre-review 1 of v6-2 (low 5): the answer still carries the paid usage and verdict (written nowhere), so the caller's
  // log keeps them.
  if (logged === "theirs") return incompleteOf(outcome, "failed", INTERRUPTED, errs.n);
  if (logged === "unknown") {
    // Pre-review 1 of v6-2 (low 4): a delivery that cannot tell whether it still holds the marker stores the verdict
    // directly only while the marker's lease, on the wall clock, still covers it.
    // PR423-r1 (3): only while the newest event is still this delivery's own marker or outcome.
    let held = !!unstored && ((await owns(store, runId, base + 1, errs.by)) || (await owns(store, runId, base, base === first ? marker.delivery : errs.by)));
    // Pre-review 2 of the PR422-r1 fix (medium): if the outcome did commit, a redelivery takes it over once that event's
    // lease has passed, so the store is tried only while both leases hold (note (b) of "The verdict store decides").
    // Codex PR422-r2 (1): both leases keep `STORE_BOUND_MS` for `record`, the marker's as much as the outcome's.
    // Codex PR423-r2 (1): the leases are judged after the ownership reads, the last awaits before `record`.
    if (held) { try { held = Date.now() < markerTs + MARKER_LEASE_MS - STORE_BOUND_MS && (deps.now ?? Date.now)() < heldUntil - STORE_BOUND_MS; } catch { held = false; } }
    if (unstored && held && (await storeVerdict(deps, unstored)) === true) errs.stored = true;
    return incomplete();
  }
  const done = await settle(deps, runId, row.projectId, { outcome, next: unstored ? "verdict" : "telemetry", seq: base + 1 }, errs, true, true, false, heldUntil);
  if (done === null) return incomplete();
  // A row another actor ended during the call keeps its end (its bill, and a paid verdict, were still settled). A paid
  // verdict whose store was refused again is the final failure carrying it, so the queue dead-letters it, never lost.
  // Codex PR408-r2 (2): a row another actor ended is answered by `resultOf`, the rule every delivery uses; an error that
  // still carries its paid verdict is the final failure carrying it on any ended row (dead-lettered for KK's retry).
  // Pre-review 4 (low 1): a refusal this delivery logged may already have been overtaken by a late commit (note (c)).
  const held = await heldAfterSettle(deps, runId, done, errs.by);
  if (held) return held;
  if (!done.ended) return endedElsewhere(store, runId, done.outcome, errs.n);
  // This delivery wrote the end the outcome names: answered by the rule every delivery uses.
  return resultOf(done.outcome, done.outcome.type === "status" ? "succeeded" : "failed", errs.n);
}

/**
 * Design note "A delivery proves what it owns before it acts" (c), Codex PR422-r3 (3): every event a delivery appends after
 * the marker (outcome claim, progress, refusal, `review-stored`) goes through here, stamped with the delivery's own token
 * (`by`). True only when the log now holds exactly this event at that seq: written now, or committed with its reply lost
 * and recognised by reading it back by content, token included (Codex PR411-r2 (2)). Two deliveries that append the same
 * outcome at the same seq differ by token, so a lost reply is never taken for another delivery's write. False otherwise
 * (another event holds the seq, or the read failed): the caller writes nothing more.
 */
async function appendOwn(store: RunStore, ev: RunEvent, by: string): Promise<boolean> {
  const own: RunEvent = { ...ev, payload: { ...(ev.payload as Record<string, unknown>), by } };
  try { await store.appendEvent(own); return true; } catch { /* read back below */ }
  try {
    const last = await store.lastEvent(ev.runId);
    return !!last && last.seq === own.seq && last.type === own.type && sameJson(last.payload, own.payload);
  } catch { return false; }
}

/**
 * Design note "A delivery proves what it owns before it acts": true only when the newest event is at `seq` and was written
 * by this delivery (`by` on its own appends, `delivery` on its marker). A failed read proves nothing: false.
 */
async function owns(store: RunStore, runId: string, seq: number, by: string): Promise<boolean> {
  try {
    const ev = await store.lastEvent(runId);
    if (!ev || ev.seq !== seq || !isRecord(ev.payload)) return false;
    return (ev.payload.status === CALL_STARTED ? ev.payload.delivery : ev.payload.by) === by;
  } catch { return false; }
}

/** True when the newest event is a send claim (read after `owns` proved it is this delivery's). A failed read is false. */
async function isClaim(store: RunStore, runId: string, seq: number): Promise<boolean> {
  try {
    const ev = await store.lastEvent(runId);
    return !!ev && ev.seq === seq && ev.type === "status" && isRecord(ev.payload) && ev.payload.status === SENDING;
  } catch { return false; }
}

/** The end of the lease of an event this delivery is about to append, on the clock redeliveries judge it by. */
function leaseEnd(deps: ReviewRunDeps): number {
  try { return (deps.now ?? Date.now)() + RESUME_LEASE_MS; } catch { return Number.NEGATIVE_INFINITY; }
}

/** Appends this delivery's marker at `seq`; true when `seq` holds it (written now, or committed with its reply lost). */
async function ownMarker(store: RunStore, runId: string, seq: number, marker: Record<string, unknown>, ts: number): Promise<boolean | "absent"> {
  try { await store.appendEvent({ runId, seq, ts, type: "status", payload: marker }); return true; } catch { /* read back below */ }
  try {
    const ev = await store.lastEvent(runId);
    if (!ev || ev.seq < seq) return "absent";
    return ev.seq === seq && ev.type === "status" && isRecord(ev.payload) && ev.payload.delivery === marker.delivery;
  } catch { return "absent"; }
}

/**
 * Appends the call's outcome at `seq` (right after this delivery's marker, or its send claim), at most twice. A failed append is read
 * back first: `seq` holding this very outcome means the write committed and only its reply was lost; `seq` holding
 * anything else means it is not this delivery's.
 */
async function logOutcome(store: RunStore, runId: string, outcome: Outcome, errs: Errs, seq: number): Promise<"ours" | "theirs" | "unknown"> {
  // PR423-r1 (3): the outcome carries this delivery's token like every own append, so every later store can prove it.
  const payload = { ...outcome.payload, by: errs.by };
  for (let attempt = 0; attempt < 2; attempt++) {
    try { await store.appendEvent({ runId, seq, ts: Date.now(), type: outcome.type, payload }); return "ours"; } catch { errs.n += 1; }
    let ev: RunEvent | null = null;
    try { ev = await store.lastEvent(runId); } catch { continue; }
    if (ev && ev.seq >= seq) return ev.seq === seq && ev.type === outcome.type && sameJson(ev.payload, payload) ? "ours" : "theirs";
  }
  return "unknown";
}

/**
 * The end another actor wrote, read back for the result. Codex PR408-r2 (3): an unread row is never an answer. A failed
 * read is `incomplete` (the queue redelivers after the lease, and the replay answers from the log and the row).
 */
async function endedElsewhere(store: RunStore, runId: string, logged?: Outcome, storeErrors = 0): Promise<ReviewRunResult> {
  let status: string | undefined;
  try { status = (await store.loadRun(runId))?.status; } catch {
    if (!logged) return { status: "incomplete", outcome: "failed", reason: UNREADABLE, storeErrors: storeErrors + 1 };
    const failed = logged.type === "error" || unstoredOf(logged) !== undefined;
    // A stored verdict's `incomplete` never asks the caller to keep it (`unstored` only travels with a failure).
    return incompleteOf(logged, failed ? "failed" : "succeeded", failed ? (logged.type === "error" ? reasonOf(logged) : "review-store_failed") : STORED, storeErrors + 1);
  }
  const runStatus = status === "succeeded" || status === "failed" || status === "cancelled" || status === "limit_hit" ? status : "missing";
  return logged ? resultOf(logged, runStatus, storeErrors) : { status: "already_finished", runStatus };
}

/**
 * Design note "A run's answer is read from its log and its row, never from who wrote the end" (Codex PR408-r1 (2)): the
 * answer for a run whose outcome is logged is a function of that outcome and the row's end only, the same on every
 * delivery, first or repeat. An error logged on a `failed` row is that failure; a stored verdict on a `succeeded` row is
 * that verdict; any other pair (cancelled, limit_hit, or an end that does not match) is `already_finished`. The first
 * delivery whose conditional end did not apply (another actor ended the row during the call) therefore answers exactly
 * as its replay will, so the queue never acknowledges one delivery and dead-letters another of the same run.
 */
function resultOf(o: Outcome, runStatus: "succeeded" | "failed" | "cancelled" | "limit_hit" | "missing", storeErrors = 0): ReviewRunResult {
  // Codex PR411-r2 (3): a stored verdict's answer carries the logged usage too, on the first delivery and every replay.
  if (o.type === "status" && o.payload.status === STORED && runStatus === "succeeded") return storedResult(verdictOf(o), storeErrors, billOf(o).usage);
  const extra = extraOf(o, true);
  // An error that still carries its paid verdict (`unstored`) is the final failure on any ended row (pre-review of the
  // PR408-r2 fix): the queue dead-letters it, so KK's retry can store the verdict and the head never needs a second paid
  // review. Every delivery applies this, so the first answer and the replay agree.
  if (o.type === "error" && unstoredOf(o) && runStatus !== "missing" && runStatus !== "succeeded") return { status: "failed", reason: reasonOf(o), errorType: errorTypeOf(o), retryable: false, storeErrors, ...extra };
  // A failure carries its paid verdict (`unstored`) and usage for the caller's log, as the first delivery reported them.
  if (o.type === "error" && runStatus === "failed") return { status: "failed", reason: reasonOf(o), errorType: errorTypeOf(o), retryable: false, storeErrors, ...extra };
  return { status: "already_finished", runStatus };
}

/** The job's `record`: refuses every row, so `runReviewJob` hands the paid verdict back unstored (design note (a)). */
/**
 * Design note "... each answer is built once from the log" (b), Codex PR408-r3 (2): the fields an answer reports besides
 * its status come only from the logged outcome, on every path (first delivery, redelivery, replay, KK's retry): `usage`
 * from the logged bill, and `unstored` (a failure only) from the paid verdict the outcome still carries.
 */
function extraOf(o: Outcome, failed: boolean): { usage?: ReviewUsage; unstored?: Unstored } {
  const usage = billOf(o).usage;
  const unstored = failed ? unstoredOf(o) : undefined;
  return { ...(usage ? { usage } : {}), ...(unstored ? { unstored } : {}) };
}
/** An `incomplete` answer, its extra fields read from the logged outcome like every other answer. */
function incompleteOf(o: Outcome, outcome: "succeeded" | "failed", reason: string, storeErrors: number): ReviewRunResult {
  return { status: "incomplete", outcome, reason, storeErrors, ...extraOf(o, outcome === "failed") };
}

const DEFERRED = Object.freeze(Object.assign(new Error("review-answer-deferred"), { code: "review-answer-deferred" }));

const MISMATCH: ReviewRunResult = Object.freeze({ status: "failed", reason: "review-project_mismatch", errorType: "missing_input", retryable: false, storeErrors: 0 });

/**
 * A run delivered again (stalled or crashed worker, KK's dead-letter retry). It calls the service only for a run a pause
 * kept from its one call, and it writes only after its own event wins the next seq:
 * - newest event is `review-not-called` with `paused` and the run is open: the send claim refused a paused project, so
 *   `attempt` starts the run again at the next seq (and answers `paused` while the project still is);
 * - newest event is any other `review-not-called` and the run is open: nothing was sent, so the row ends `failed` with no charge;
 * - newest event is the marker or the send claim: the worker was lost mid-call, whatever the row's status (Codex PR403-r1: a row cancelled
 *   during the call still owes the call's bill and the head's error). After the marker's lease the interrupted error
 *   event is appended first; only the delivery whose append wins charges the estimate, and only an open row is ended;
 * - newest event is an outcome or a progress event: claim it (`review-resumed`), then finish it (bill, verdict, error
 *   row, and the end only while the row is open);
 * - a paid verdict left in an error event (`store_failed`) whose run already ended is stored only under KK's retry
 *   (`storeRetry`), after its `review-resumed` claim wins the seq (PR422-r2 (2); c1: retry the store, not the review);
 *   the row keeps its end;
 * - a run that already ended with nothing left to settle is left exactly as it ended.
 */
async function repeat(deps: ReviewRunDeps, job: ReviewRunJob): Promise<ReviewRunResult> {
  const { store } = deps;
  const { runId } = job;
  // Read once, before any await: only an own `true` is KK's retry.
  let storeRetry = false;
  try { storeRetry = job.storeRetry === true; } catch { storeRetry = false; }
  // A failed read writes nothing and calls nothing: the redelivery is left for later (Codex pre-review of PR403-r1).
  let run: Awaited<ReturnType<RunStore["loadRun"]>>;
  try { run = await store.loadRun(runId); } catch { return { status: "incomplete", outcome: "failed", reason: UNREADABLE, storeErrors: 1 }; }
  if (!run) return { status: "already_finished", runStatus: "missing" };
  // The run row owns the project on every delivery: a job naming another project writes nothing for this run.
  if (run.projectId !== job.projectId) return MISMATCH;
  let ev: RunEvent | null;
  try { ev = await store.lastEvent(runId); } catch { return { status: "incomplete", outcome: "failed", reason: UNREADABLE, storeErrors: 1 }; }
  const errs: Errs = { n: 0, by: randomUUID() };
  const open = run.status === "queued" || run.status === "running";
  const endedAs = run.status as "succeeded" | "failed" | "cancelled" | "limit_hit";
  let st = readState(ev);
  // A `succeeded` row is only ever ended by this module, after its whole outcome was settled: nothing is written for it.
  if (!st && run.status === "succeeded") return { status: "already_finished", runStatus: "succeeded" };
  if (!st) {
    const marker = ev && ev.type === "status" && isRecord(ev.payload) ? ev.payload : null;
    if (!ev || !marker || (marker.status !== CALL_STARTED && marker.status !== SENDING && marker.status !== NOT_CALLED)) {
      return open ? { status: "already_finished", runStatus: "missing" } : { status: "already_finished", runStatus: endedAs };
    }
    const at = typeof marker.headSha === "string" && typeof marker.round === "number" ? { headSha: marker.headSha, round: marker.round } : {};
    let tag: Tag = "review";
    try { tag = reviewTag(job.kind); } catch { /* the bill's tag only */ }
    let outcome: Outcome;
    if (marker.status === NOT_CALLED) {
      // Nothing was sent: an ended row has nothing to settle; an open one (its start could not be read) ends uncharged.
      if (!open) return { status: "already_finished", runStatus: endedAs };
      // A pause refused by the send claim: the run still has its one call. `attempt` answers `paused`, writing nothing, until
      // KK resumes the project; its marker at the next seq then fences two deliveries of the resumed run.
      if (marker.paused === true) return attempt(deps, job, run, ev.seq);
      outcome = { type: "error", payload: { reason: NOT_CALLED_REASON, errorType: "internal", ...at, bill: { usage: null, usd: 0, tag } } };
    } else {
      // The marker is held for the call's whole deadline: a worker may still be inside its call, and only it may write the
      // outcome. Before then this delivery writes nothing (design note "Only an open run is ended", (1)).
      if ((deps.now ?? Date.now)() - ev.ts < MARKER_LEASE_MS) return { status: "incomplete", outcome: "failed", reason: INTERRUPTED, storeErrors: 0 };
      // The lost worker may have run Codex: the estimate is billed (the cost step skips it if the run already has a cost).
      outcome = { type: "error", payload: { reason: INTERRUPTED, errorType: "provider_error", ...at, bill: { usage: null, usd: deps.estimateUsd, tag } } };
    }
    const reason = reasonOf(outcome);
    // The error event is appended before anything is charged: two redeliveries cannot both win this seq (Codex PR399-r2).
    const heldUntil = leaseEnd(deps);
    if (!(await appendOwn(store, { runId, seq: ev.seq + 1, ts: Date.now(), type: "error", payload: outcome.payload }, errs.by))) {
      return { status: "incomplete", outcome: "failed", reason, storeErrors: 1 };
    }
    const done = await settle(deps, runId, run.projectId, { outcome, next: "telemetry", seq: ev.seq + 1 }, errs, open, run.status !== "failed", storeRetry, heldUntil);
    if (done === null) return incompleteOf(outcome, "failed", reason, errs.n);
    if (!done.ended) return endedElsewhere(store, runId, done.outcome, errs.n);
    return resultOf(done.outcome, "failed", errs.n);
  }
  const isError = st.outcome.type === "error";
  const unstored = unstoredOf(st.outcome);
  // The bill (and a paid verdict) is settled whatever the row's status (a row ended by another actor must not lose a paid
  // review's telemetry or cost); the end is written only for an open row, conditionally.
  // Design note "A side effect is gated only by what cannot change before it happens" (a), Codex PR411-r3 (1): an error's
  // paid verdict is stored only under KK's explicit retry, a flag of the job; never from the row status read earlier.
  const storeErr = storeRetry;
  // Codex PR422-r2 (2): KK's retry of a settled error stores its paid verdict only after its own claim wins the next seq
  // (and inside that claim's lease), like every other write, so two deliveries of one retry never both reach `record`.
  if (storeErr && unstored && isError && run.status !== "succeeded" && (st.next === "error-row" || st.next === "end")) st = { ...st, next: "verdict" };
  if (run.status !== "succeeded" && (hasWork(st, run.status !== "failed", storeErr) || open)) {
    // A pending answer (not yet stored) reports, as the first delivery does, the failure that keeps its verdict
    // (`review-store_failed`) until a store accepts it; the result is then read from the outcome `settle` recorded.
    const reason = isError ? reasonOf(st.outcome) : unstored ? "review-store_failed" : STORED;
    const outcome = isError || unstored ? "failed" : "succeeded";
    // Another delivery may still hold this event (it is within its lease): leave the run to it, write nothing.
    if (!ev || (deps.now ?? Date.now)() - ev.ts < RESUME_LEASE_MS) return incompleteOf(st.outcome, outcome, reason, 0);
    const heldUntil = leaseEnd(deps);
    if (!(await appendOwn(store, { runId, seq: st.seq + 1, ts: Date.now(), type: "status", payload: { status: RESUMED, next: st.next, outcome: st.outcome } }, errs.by))) {
      return incompleteOf(st.outcome, outcome, reason, 1);
    }
    // A row already ended `failed` has its error row (whoever ended it wrote that first), so only the bill is settled.
    const done = await settle(deps, runId, run.projectId, { ...st, seq: st.seq + 1 }, errs, open, run.status !== "failed", storeErr, heldUntil);
    if (done === null) return errs.stored ? incompleteOf(st.outcome, "succeeded", STORED, errs.n) : incompleteOf(st.outcome, outcome, reason, errs.n);
    // Design note "Only an open run is ended", (3): the delivery that wrote the end reports the outcome it recorded, read
    // from the event, exactly as the first delivery would have. `already_finished` only when this delivery wrote no end.
    // PR422-r1 (1): a refusal this delivery finished may have been overtaken by a suspended delivery's store, on a row it
    // ended or one another actor ended (pre-review 1 of the fix, medium 1).
    const held = await heldAfterSettle(deps, runId, done, errs.by);
    if (held) return held;
    if (!done.ended) return endedElsewhere(store, runId, done.outcome, errs.n);
    return resultOf(done.outcome, done.outcome.type === "status" ? "succeeded" : "failed", errs.n);
  }
  // An ended row with nothing left to settle. A paid verdict its error still carries is stored only by KK's dead-letter
  // retry (`job.storeRetry === true`, Codex PR411-r1 (2)), through the claim above (PR422-r2 (2), the rewrite to `verdict`);
  // an ordinary redelivery replays the logged failure below, so the
  // queue's answer never depends on whether the verdict store has recovered by then.
  // PR422-r1 (1): an ordinary redelivery stores nothing, but a verdict the store already holds is brought into the log.
  if (unstored && isError && run.status !== "succeeded") {
    const held = await heldAnswer(deps, runId, st.seq, st.outcome, endedAs, errs.by);
    if (held) return held;
  }
  // Design note "... every delivery answers from the log" (b): a lost reply is replayed. A row whose end matches its logged
  // outcome (`succeeded` for a stored verdict, `failed` for an error) was ended by this module, so the delivery answers as
  // the first one did; a row ended otherwise (cancelled, limit_hit, or an end that does not match) was another actor's end.
  return resultOf(st.outcome, endedAs);
}

/**
 * Codex PR422-r1 (1), design note "The verdict store decides, the log follows" (b): the verdict store is written with no
 * fence a suspended delivery cannot outlive, so a verdict can land after another delivery logged its refusal. Every later
 * delivery that reads a logged `review-store_failed` therefore asks the store (a read only, nothing is stored): when it
 * holds this very verdict, the log is brought in line (`review-stored`, billed nothing) and the run answers as stored;
 * otherwise, or when the store cannot be read, null, and the logged failure is replayed as before.
 */
async function heldAnswer(deps: ReviewRunDeps, runId: string, seq: number, logged: Outcome, endedAs: "succeeded" | "failed" | "cancelled" | "limit_hit", by: string): Promise<ReviewRunResult | null> {
  const unstored = logged.type === "error" && reasonOf(logged) === "review-store_failed" ? unstoredOf(logged) : undefined;
  if (!unstored) return null;
  let held: unknown;
  try { held = await deps.verdictAt(unstored.projectId, unstored.headSha, unstored.round); } catch { return null; }
  if (!sameJson(held, unstored.verdict)) return null;
  return appendStored(deps.store, runId, seq, logged, unstored, endedAs, by);
}

/** `heldAnswer` after a `settle`: on the row it ended (`failed`), or on a row another actor ended, read back. */
async function heldAfterSettle(deps: ReviewRunDeps, runId: string, done: { seq: number; ended: boolean; outcome: Outcome }, by: string): Promise<ReviewRunResult | null> {
  // Only a logged refusal carrying its paid verdict is read for; any other outcome reads nothing here.
  if (done.outcome.type !== "error" || reasonOf(done.outcome) !== "review-store_failed" || !unstoredOf(done.outcome)) return null;
  if (done.ended) return heldAnswer(deps, runId, done.seq, done.outcome, "failed", by);
  let s: string | undefined;
  try { s = (await deps.store.loadRun(runId))?.status; } catch { return null; }
  return s === "failed" || s === "cancelled" || s === "limit_hit" ? heldAnswer(deps, runId, done.seq, done.outcome, s, by) : null;
}

/** Appends the `review-stored` event for a verdict the store holds over an error that settled its bill. */
async function appendStored(store: RunStore, runId: string, seq: number, logged: Outcome, unstored: Unstored, endedAs: "succeeded" | "failed" | "cancelled" | "limit_hit", by: string): Promise<ReviewRunResult> {
  const { tag, usage } = billOf(logged);
  // The bill was paid by the error: the stored event bills nothing. It is the ledger's copy only (the verdict store holds
  // the verdict, and a later retry is refused `review-verdict-exists`, storing nothing twice), so its failure changes
  // nothing the result reports: the row's end, which this delivery did not write.
  const stored = { status: STORED, headSha: unstored.headSha, round: unstored.round, verdict: unstored.verdict.verdict, bill: { usage, usd: 0, tag }, billed: true };
  // Codex PR411-r2 (2): the retry is acknowledged only once the log says the verdict is stored. A failed append is read
  // back (a commit with its reply lost is this very event); otherwise the answer is `incomplete`, so the queue delivers
  // the same retry job again: its store is then refused `review-verdict-exists`, read back by content as this run's own,
  // and the event is appended again. The log never keeps reporting a failure whose verdict the store holds.
  if (!(await appendOwn(store, { runId, seq: seq + 1, ts: Date.now(), type: "status", payload: stored }, by))) {
    return { status: "incomplete", outcome: "succeeded", reason: STORED, storeErrors: 1, ...(usage ? { usage } : {}) };
  }
  return { status: "already_finished", runStatus: endedAs };
}

/**
 * A job refused before the marker: nothing was spent. Codex PR422-r2 (3): the refusal is logged first, as the run's
 * outcome at the run's next seq (an error event that bills nothing), and settled like every other outcome, so a delivery whose end
 * committed with its reply lost is replayed from the log as the same final failure, never acknowledged as finished.
 * PR422-r3 (3): the refusal is appended through `appendOwn`, so a lost reply is read back by token; a refusal that loses
 * that seq to any other event (another delivery's refusal included), or cannot be read back, writes nothing else and answers
 * `incomplete` (redelivered at no cost, and the replay answers from the log), never a throw.
 */
async function refuse(deps: ReviewRunDeps, runId: string, projectId: string, seq: number, code: string): Promise<ReviewRunResult> {
  const { store } = deps;
  const message = `review-${code}`;
  // The tag is unused (no usage, no cost); c2-b derives it from the kind when it adds `challenge` (pre-review, low 4).
  const outcome: Outcome = { type: "error", payload: { reason: message, errorType: "missing_input", refused: true, bill: { usage: null, usd: 0, tag: "review" } } };
  const errs: Errs = { n: 0, by: randomUUID() };
  if (!(await appendOwn(store, { runId, seq, ts: Date.now(), type: "error", payload: outcome.payload }, errs.by))) {
    return { status: "incomplete", outcome: "failed", reason: message, storeErrors: 1 };
  }
  const done = await settle(deps, runId, projectId, { outcome, next: "telemetry", seq }, errs);
  if (done === null) return incompleteOf(outcome, "failed", message, errs.n);
  // The conditional end: a row another actor ended meanwhile keeps its end.
  if (!done.ended) return endedElsewhere(store, runId, done.outcome, errs.n);
  return resultOf(done.outcome, "failed", errs.n);
}
