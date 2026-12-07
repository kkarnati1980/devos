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

export type ReviewRunResult =
  | { status: "succeeded"; verdict: "PASS" | "CHANGES_REQUESTED" }
  | { status: "failed"; reason: string; errorType: RunErrorType; retryable: false };

/** Reasons where the request never reached Codex, so nothing was spent. */
const UNSPENT: ReadonlySet<string> = new Set(["refused", "bad_call", "bad_input"]);

function costOf(u: ReviewUsage, prices: Readonly<Record<string, CodexPrice>>, estimateUsd: number): number {
  const p = Object.prototype.hasOwnProperty.call(prices, u.model) ? prices[u.model] : undefined;
  if (!p) return estimateUsd;
  return (u.inputTokens * p.input + u.cacheReadTokens * p.cachedInput + u.outputTokens * p.output) / 1_000_000;
}

/**
 * Runs one review call as run `runId`. Exactly one call to `deps.call`, never a second: every way it can end other than
 * a stored verdict is recorded as a final error (`retryable = false`, so M1.5's queue dead-letters it instead of
 * retrying a timeout into a second paid review) and the run is finished `failed` with the fixed reason. The reply's
 * tokens are written to M1.5 telemetry with the kind's tag (AT11) and the run's cost row, also after a store failure:
 * that verdict was paid for, and its `unstored` copy goes into the error event so a retry stores it, never re-reviews.
 */
export async function runReview(deps: ReviewRunDeps, job: ReviewRunJob): Promise<ReviewRunResult> {
  const { store } = deps;
  const { runId, projectId, round, kind, request } = job;
  if (!Number.isFinite(deps.estimateUsd) || deps.estimateUsd < 0) throw new ReviewError("bad_input", "estimateUsd must be a number >= 0");
  const tag = reviewTag(kind);
  if (kind !== "review") throw new ReviewError("bad_input", "c2-a sends review calls only");
  await store.markRunning(runId);
  let out: ReviewJobOutcome;
  try {
    out = await runReviewJob({ call: deps.call, record: deps.record }, { projectId, round, request });
  } catch (e) {
    // A bad job is refused before any call: a final `missing_input`, never retried.
    const reason = e instanceof ReviewError ? e.code : "bad_input";
    return fail(store, runId, "missing_input", reason, null);
  }
  const usage = out.status === "stored" || (out.status === "error" && out.reason === "store_failed") ? out.usage : null;
  if (usage) {
    await store.addTelemetry(runId, {
      turn: 1, model: usage.model, inputTokens: usage.inputTokens, outputTokens: usage.outputTokens,
      cacheReadTokens: usage.cacheReadTokens, cacheWriteTokens: usage.cacheWriteTokens, contextTokens: usage.inputTokens, tag,
    });
    await store.addCost({
      projectId, runId, provider: "openai", model: usage.model, role: "reviewer",
      inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, cacheReadTokens: usage.cacheReadTokens, cacheWriteTokens: usage.cacheWriteTokens,
      usd: costOf(usage, deps.prices, deps.estimateUsd),
    });
  } else if (out.status === "error" && !UNSPENT.has(out.reason)) {
    // The call reached the service and may have run Codex, but no usage came back: charge the fixed estimate.
    await store.addCost({ projectId, runId, provider: "openai", model: "unknown", role: "reviewer", inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, usd: deps.estimateUsd });
  }
  if (out.status === "stored") {
    await store.finishRun(runId, "succeeded", 1);
    return { status: "succeeded", verdict: out.verdict };
  }
  const unstored = out.reason === "store_failed" ? out.unstored : null;
  return fail(store, runId, out.reason === "timeout" ? "timeout" : "provider_error", out.reason, unstored);
}

async function fail(store: RunStore, runId: string, type: RunErrorType, reason: string, unstored: unknown): Promise<ReviewRunResult> {
  const message = `review-${reason}`;
  await store.recordError(runId, type, message, false, true);
  if (unstored !== null) {
    const seq = (await store.lastEventSeq(runId)) + 1;
    await store.appendEvent({ runId, seq, ts: Date.now(), type: "error", payload: { reason: message, unstored } });
  }
  await store.finishRun(runId, "failed", unstored !== null ? 1 : 0, message);
  return { status: "failed", reason: message, errorType: type, retryable: false };
}
