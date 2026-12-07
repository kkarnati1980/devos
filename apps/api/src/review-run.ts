// M3.4-c2-a (docs/modules/M3.4.md, design note "A review is a run, and the run records how it ended"): one review
// call is one M1.5 run. The run row records how the call ended: a stored verdict with its tagged tokens and cost, or a
// final `error` the queue dead-letters. Nothing here retries a call (decision 8: a review costs money).
import { ReviewError, runReviewJob, type ReviewJobDeps, type ReviewJobOutcome, type ReviewUsage } from "@devos/review";
import type { CodexPrice, RunErrorType, RunStore } from "@devos/run-engine";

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
 * `unstored` and `usage` travel in the result too, so a paid verdict reaches the queue's failed-job record even when the
 * run store is down; `storeErrors` counts run-store writes that failed after the call (the result stays final).
 */
export type ReviewRunResult =
  | { status: "succeeded"; verdict: "PASS" | "CHANGES_REQUESTED"; storeErrors: number }
  | { status: "failed"; reason: string; errorType: RunErrorType; retryable: false; storeErrors: number; usage?: ReviewUsage; unstored?: Unstored };

/** Reasons where the request never reached Codex, so nothing was spent. */
const UNSPENT: ReadonlySet<string> = new Set(["refused", "bad_call", "bad_input"]);
/** The event a run writes before its one call; a run that already has events never calls again (worker crash, stall). */
export const CALL_STARTED = "review-calling";

function costOf(u: ReviewUsage, prices: Readonly<Record<string, CodexPrice>>, estimateUsd: number): number {
  const p = Object.prototype.hasOwnProperty.call(prices, u.model) ? prices[u.model] : undefined;
  if (!p) return estimateUsd;
  return (u.inputTokens * p.input + u.cacheReadTokens * p.cachedInput + u.outputTokens * p.output) / 1_000_000;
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
  if ((await store.lastEventSeq(runId)) > 0) return fail(store, runId, "provider_error", "interrupted", {});
  await store.markRunning(runId);
  if (typeof deps.estimateUsd !== "number" || !Number.isFinite(deps.estimateUsd) || deps.estimateUsd < 0) return fail(store, runId, "missing_input", "bad_estimate", {});
  let tag: "review" | "standard_selection";
  try { tag = reviewTag(kind); } catch { return fail(store, runId, "missing_input", "bad_kind", {}); }
  if (kind !== "review") return fail(store, runId, "missing_input", "kind_not_supported", {});
  await store.appendEvent({ runId, seq: 1, ts: Date.now(), type: "status", payload: { status: CALL_STARTED } });
  let out: ReviewJobOutcome;
  try {
    out = await runReviewJob({ call: deps.call, record: deps.record }, { projectId, round, request });
  } catch (e) {
    // runReviewJob throws only for a bad job, before any call: a final `missing_input`.
    return fail(store, runId, "missing_input", e instanceof ReviewError ? e.code : "bad_input", {});
  }
  // From here on nothing may throw: each write is caught and counted.
  const errs = { n: 0 };
  const safe = async (fn: () => Promise<unknown>): Promise<void> => { try { await fn(); } catch { errs.n += 1; } };
  const usage = out.usage ?? null;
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
    await safe(() => store.finishRun(runId, "succeeded", 1));
    return { status: "succeeded", verdict: out.verdict, storeErrors: errs.n };
  }
  const extra = { ...(usage ? { usage } : {}), ...(out.reason === "store_failed" ? { unstored: out.unstored } : {}) };
  return fail(store, runId, out.reason === "timeout" ? "timeout" : "provider_error", out.reason, extra, errs, safe, 1);
}

async function fail(
  store: RunStore, runId: string, type: RunErrorType, reason: string, extra: { usage?: ReviewUsage; unstored?: Unstored },
  errs = { n: 0 }, safe?: (fn: () => Promise<unknown>) => Promise<void>, turns = 0,
): Promise<ReviewRunResult> {
  const message = `review-${reason}`;
  // Before the call (no `safe`), a write failure may throw: nothing was spent, so a retry costs nothing.
  const run = safe ?? (async (fn: () => Promise<unknown>) => { await fn(); });
  await run(() => store.recordError(runId, type, message, false, true));
  if (extra.unstored) {
    const unstored = extra.unstored;
    await run(async () => {
      const seq = (await store.lastEventSeq(runId)) + 1;
      await store.appendEvent({ runId, seq, ts: Date.now(), type: "error", payload: { reason: message, unstored } });
    });
  }
  await run(() => store.finishRun(runId, "failed", turns, message));
  return { status: "failed", reason: message, errorType: type, retryable: false, storeErrors: errs.n, ...extra };
}
