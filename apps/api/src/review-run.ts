// M3.4-c2-a (docs/modules/M3.4.md, design note "A review is a run, and the run records how it ended"): one review
// call is one M1.5 run. The run row records how the call ended: a stored verdict with its tagged tokens and cost, or a
// final `error` the queue dead-letters. Nothing here retries a call (decision 8: a review costs money).
import { ReviewError, parseReviewRequest, runReviewJob, type ReviewJobCommit, type ReviewJobDeps, type ReviewJobOutcome, type ReviewUsage } from "@devos/review";
import type { CodexPrice, RunErrorType, RunStore } from "@devos/run-engine";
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
  /** A run that already ended (or has no run row): nothing was written, nothing was called. */
  | { status: "already_finished"; runStatus: "succeeded" | "failed" | "cancelled" | "limit_hit" | "missing" }
  /** M1.5 paused the project (budget): no call, nothing written; the run stays queued until KK resumes it. */
  | { status: "paused" }
  /**
   * The project lookup (`deps.slugOf`) failed before the marker: nothing written, nothing sent, the run stays queued and
   * a later delivery may try again at no cost (design note "One project identity per job", c1 v4's `lookup_failed`).
   */
  | { status: "lookup_failed" }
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

/** The largest USD amount M1.5's cost_entry.usd (Decimal(12,6)) holds, rounded down to a whole cent. */
export const MAX_USD = 999_999.99;
/** The smallest USD amount cost_entry.usd stores as non-zero (one micro-dollar): anything smaller would be written as 0. */
export const MIN_USD = 0.000001;

function costOf(u: ReviewUsage, prices: Readonly<Record<string, CodexPrice>>, estimateUsd: number): number {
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
 * Runs one review call as run `runId`, with at most one call to `deps.call` over the run's whole life:
 * - Before the call it writes the `review-calling` event; a run that already has any event (a stalled or crashed worker's
 *   job delivered again, or a dead-letter retry) is a final `review-interrupted` error and never calls the service.
 * - After the call nothing throws: every run-store write is caught and counted, and the result is always final, so the
 *   queue can never retry into a second paid review. Every outcome other than a stored verdict is recorded as a final
 *   error (`retryable = false`; M1.5's RETRYABLE would otherwise retry a timeout).
 * - Reported usage (a verdict, a store failure, a paid bad verdict) is written to M1.5 telemetry with the kind's tag
 *   (AT11) and priced; a call that reached the service without usage is charged `estimateUsd`.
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
  // The run row owns the project (as M1.5's engine): a job naming another project is refused before any check or spend.
  if (projectId !== row.projectId) return fail(store, runId, "missing_input", "project_mismatch", {});
  if (await store.isProjectPaused(row.projectId)) return { status: "paused" };
  // The round, the request and the kind are checked before the marker, so a bad job never looks like an interrupted,
  // possibly paid call.
  if (typeof round !== "number" || !Number.isSafeInteger(round) || round < 0 || Object.is(round, -0) || round >= MAX_ROUND) return fail(store, runId, "missing_input", "bad_input", {});
  // The job's request is the commit without a project (c1 v4): the slug is looked up from the run row's project, once,
  // here, before the marker, so a failed lookup spends nothing and leaves no event. The request is checked with that slug.
  const req = copyRequest(request);
  if (!req || Object.prototype.hasOwnProperty.call(req, "projectSlug")) return fail(store, runId, "missing_input", "bad_input", {});
  // The kind is checked before the lookup, so a refused kind is final even while the lookup fails.
  let tag: "review" | "standard_selection";
  try { tag = reviewTag(kind); } catch { return fail(store, runId, "missing_input", "bad_kind", {}); }
  if (kind !== "review") return fail(store, runId, "missing_input", "kind_not_supported", {});
  let slug: string;
  try { slug = await deps.slugOf(projectId); } catch { return { status: "lookup_failed" }; }
  let headSha: string;
  try { headSha = parseReviewRequest({ ...req, projectSlug: slug }).head; } catch (e) { return fail(store, runId, "missing_input", e instanceof ReviewError ? e.code : "bad_input", {}); }
  // A failed marker write (another worker took seq 1, or the store is down) ends this delivery without writing or
  // calling: the run belongs to whoever wrote the marker, and nothing was spent. The marker comes before
  // `markRunning`, so a delivery that does not own the run leaves the row exactly as it was.
  try { await store.appendEvent({ runId, seq: 1, ts: Date.now(), type: "status", payload: { status: CALL_STARTED, headSha, round } }); } catch {
    return { status: "failed", reason: "review-marker_failed", errorType: "internal", retryable: false, storeErrors: 1 };
  }
  // After the marker nothing may throw: a throw here would make the next delivery see a call that never happened.
  // `markRunning` is only the row's status; the call is still safe, and the write's failure is counted.
  let markErrors = 0;
  try { await store.markRunning(runId); } catch { markErrors = 1; }
  let out: ReviewJobOutcome;
  try {
    // The job gets the slug already looked up, so its own lookup cannot fail or answer another project after the marker.
    out = await runReviewJob({ slugOf: async () => slug, call: deps.call, record: deps.record }, { projectId, round, request: req as unknown as ReviewJobCommit });
  } catch (e) {
    // runReviewJob throws only for a bad job, before any call (checked above, so not expected): a final `missing_input`,
    // with every write caught, since the marker is already written.
    const e2 = { n: markErrors };
    return fail(store, runId, "missing_input", e instanceof ReviewError ? e.code : "bad_input", {}, e2, async (fn) => { try { await fn(); } catch { e2.n += 1; } });
  }
  // From here on nothing may throw: each write is caught and counted.
  const errs = { n: markErrors };
  const safe = async (fn: () => Promise<unknown>): Promise<void> => { try { await fn(); } catch { errs.n += 1; } };
  const usage = "usage" in out ? out.usage : null;
  if (usage) {
    await safe(() => store.addTelemetry(runId, {
      turn: 1, model: usage.model, inputTokens: usage.inputTokens, outputTokens: usage.outputTokens,
      cacheReadTokens: usage.cacheReadTokens, cacheWriteTokens: usage.cacheWriteTokens, contextTokens: usage.inputTokens + usage.cacheReadTokens, tag,
    }));
    await safe(() => store.addCost({
      projectId, runId, provider: "openai", model: usage.model, role: "reviewer",
      inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, cacheReadTokens: usage.cacheReadTokens, cacheWriteTokens: usage.cacheWriteTokens,
      usd: costOf(usage, deps.prices, deps.estimateUsd),
    }));
  } else if (out.status === "error" && !UNSPENT.has(out.reason)) {
    // The call reached the service and may have run Codex, but no usage came back: charge the fixed estimate.
    await safe(() => store.addCost({ projectId, runId, provider: "openai", model: "unknown", role: "reviewer", inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, usd: deps.estimateUsd }));
  }
  if (out.status === "stored") {
    // The stored outcome is recorded as an event before the row, so a later delivery of a run whose `finishRun` failed
    // finds the verdict stored and finishes it `succeeded`, never `review-interrupted`.
    await safe(async () => store.appendEvent({ runId, seq: (await store.lastEventSeq(runId)) + 1, ts: Date.now(), type: "status", payload: { status: STORED } }));
    await safe(() => store.finishRun(runId, "succeeded", 1));
    return { status: "succeeded", verdict: out.verdict, storeErrors: errs.n };
  }
  const extra = { ...(usage ? { usage } : {}), ...(out.reason === "store_failed" ? { unstored: out.unstored } : {}) };
  // AT9: the error is stored for the head that was asked for (the parsed copy, never re-read), in the run's error event.
  return fail(store, runId, out.reason === "timeout" ? "timeout" : "provider_error", out.reason, extra, errs, safe, 1, { headSha, round });
}

/**
 * A run delivered again (stalled or crashed worker, KK's dead-letter retry). It never calls the service:
 * - a paid verdict left in an error event (`store_failed`) is stored now, and only that (c1: retry the store, not the review);
 * - a run that already ended (`succeeded`/`failed`) is left exactly as it ended;
 * - a run still `running` with no stored outcome lost its worker mid-call: a final `review-interrupted`.
 */
async function repeat(deps: ReviewRunDeps, job: ReviewRunJob): Promise<ReviewRunResult> {
  const { store } = deps;
  const { runId } = job;
  const run = await store.loadRun(runId);
  // The run row owns the project on every delivery: a job naming another project never finishes, charges or stores
  // anything for this run (it writes nothing, since the run is not this job's to record).
  if (run && run.projectId !== job.projectId) return { status: "failed", reason: "review-project_mismatch", errorType: "missing_input", retryable: false, storeErrors: 0 };
  if (run?.status === "succeeded") return { status: "already_finished", runStatus: "succeeded" };
  const ev = await store.lastEvent(runId);
  // The verdict was stored but the row was not finished: finish it, never call, never charge again.
  if (ev?.type === "status" && (ev.payload as { status?: unknown } | null)?.status === STORED) {
    // A cancelled or limit_hit run keeps its end; a `failed` row here is a dead-letter retry whose store succeeded but
    // whose `finishRun` did not, and `review-stored` is only written after a stored verdict, so it finishes `succeeded`.
    if (run?.status === "cancelled" || run?.status === "limit_hit") return { status: "already_finished", runStatus: run.status };
    if (!run) return { status: "already_finished", runStatus: "missing" };
    // A failed row write leaves the next delivery on this same path; nothing is spent either way.
    try { await store.finishRun(runId, "succeeded", 1); } catch { /* retried by the next delivery */ }
    return { status: "already_finished", runStatus: "succeeded" };
  }
  const unstored = ev?.type === "error" ? (ev.payload as { unstored?: Unstored }).unstored : undefined;
  if (unstored) {
    try { await deps.record(unstored); } catch (e) {
      // M3.4-b refuses the same (commit, round) twice: an earlier store that committed but lost its reply already holds it.
      if ((e as { code?: unknown } | null)?.code !== "review-verdict-exists") return { status: "failed", reason: "review-store_failed", errorType: "provider_error", retryable: false, storeErrors: 1, unstored };
    }
    // The verdict is stored; the run row and the event are only its record, so their failures are counted, not thrown.
    let storeErrors = 0;
    try { await store.appendEvent({ runId, seq: (await store.lastEventSeq(runId)) + 1, ts: Date.now(), type: "status", payload: { status: STORED } }); } catch { storeErrors += 1; }
    try { await store.finishRun(runId, "succeeded", 1); } catch { storeErrors += 1; }
    return { status: "succeeded", verdict: unstored.verdict.verdict, storeErrors };
  }
  if (run?.status === "failed" || run?.status === "cancelled" || run?.status === "limit_hit") return { status: "already_finished", runStatus: run.status };
  if (!run) return { status: "already_finished", runStatus: "missing" };
  // The main path already recorded its final error (an error event) but could not finish the row: finish it with that
  // same reason, and write nothing else, so the row and the head's error event never disagree.
  if (ev?.type === "error") {
    const reason = (ev.payload as { reason?: unknown } | null)?.reason;
    try { await store.finishRun(runId, "failed", 1, typeof reason === "string" ? reason : "review-interrupted"); } catch { /* retried by the next delivery */ }
    return { status: "already_finished", runStatus: "failed" };
  }
  // The marker names the head and round of the call that was lost, so the interrupted error is stored for that SHA.
  // Only the marker precedes the call's outcome events, so here the newest event is the marker itself.
  const marker = ev?.type === "status" ? (ev.payload as { status?: unknown; headSha?: unknown; round?: unknown } | null) : null;
  const at = marker && marker.status === CALL_STARTED && typeof marker.headSha === "string" && typeof marker.round === "number" ? { headSha: marker.headSha, round: marker.round } : undefined;
  // The lost worker may have run Codex: charge the fixed estimate unless the run already has a cost row (over-counting
  // a stalled worker that did write one is the safe direction, as M1.5's orphan rule).
  try {
    if ((await store.runCostUsd(runId)) <= 0) await store.addCost({ projectId: run?.projectId ?? job.projectId, runId, provider: "openai", model: "unknown", role: "reviewer", inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, usd: deps.estimateUsd });
  } catch { /* counted by the final error below; a retry finds the run failed and leaves it */ }
  return fail(store, runId, "provider_error", "interrupted", {}, { n: 0 }, undefined, 0, at);
}

async function fail(
  store: RunStore, runId: string, type: RunErrorType, reason: string, extra: { usage?: ReviewUsage; unstored?: Unstored },
  errs = { n: 0 }, safe?: (fn: () => Promise<unknown>) => Promise<void>, turns = 0, at?: { headSha: string; round: number },
): Promise<ReviewRunResult> {
  const message = `review-${reason}`;
  // Before the call (no `safe`), a write failure may throw: nothing was spent, so a retry costs nothing.
  const run = safe ?? (async (fn: () => Promise<unknown>) => { await fn(); });
  // After a call (`at` set), the error event names the head and round it is for, so c2-b's driver can read it as that
  // head's error round (`nextStep`); a paid verdict that could not be stored travels with it (`unstored`).
  // Design note "The head's error event is written first": it is the durable record, so it comes before the error row
  // and the row's end. If it cannot be written, nothing else is: the row stays `running` with the marker as its newest
  // event, and the next delivery records the error for that head from the marker (`review-interrupted`), never a call.
  if (at || extra.unstored) {
    const payload = { reason: message, ...(at ? { headSha: at.headSha, round: at.round } : {}), ...(extra.unstored ? { unstored: extra.unstored } : {}) };
    const before = errs.n;
    await run(async () => {
      const seq = (await store.lastEventSeq(runId)) + 1;
      await store.appendEvent({ runId, seq, ts: Date.now(), type: "error", payload });
    });
    if (errs.n > before) return { status: "failed", reason: message, errorType: type, retryable: false, storeErrors: errs.n, ...extra };
  }
  await run(() => store.recordError(runId, type, message, false, true));
  await run(() => store.finishRun(runId, "failed", turns, message));
  return { status: "failed", reason: message, errorType: type, retryable: false, storeErrors: errs.n, ...extra };
}
