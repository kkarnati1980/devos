// M3.4-c2-b-2b-3b (docs/modules/M3.4.md, design note "The tie-break asks once and is checked like a verdict"): the
// Opus tie-break port. One tie-break call is one M1.5 run, exactly like a review (c2-a's rules): a marker before the one
// call, no call ever again for that run, every outcome final, and the rulings written into the PR's review log as one
// `ruling` entry (never a `review_verdict` row, so a ruling never takes the (commit, round) of the re-review after it).
import { ReviewError, parseTieBreakRequest, parseUsage, type TieBreakCallResult, type TieBreakRequest, type TieBreakRuling, type ReviewUsage } from "@devos/review";
import type { CodexPrice, RunErrorType, RunStore } from "@devos/run-engine";
import type { ReviewRunRequest } from "./review-driver.js";
import { CALL_STARTED, STORED, costOf, type ReviewRunJob, type ReviewRunResult } from "./review-run.js";

/** The ruling entry as the review log stores it (c2-b-2b-1's `ruling` kind): finding and outcome only. */
export interface RulingEntry { kind: "ruling"; round: number; rulings: { finding: string; outcome: "upheld" | "dismissed" }[] }
/** What a run keeps when its ruling could not be written: the PR and the entry, written by a later delivery, never re-asked. */
export interface UnstoredRuling { projectId: string; prNumber: number; entry: RulingEntry }

export interface TieBreakDeps {
  store: RunStore;
  /** The host service's tie-break call (`requestTieBreak` bound to its socket). */
  call(req: TieBreakRequest): Promise<TieBreakCallResult>;
  /** c2-b-2b-1's log append; the same entry twice is `existing`, a refused entry throws `review-log-conflict`. */
  recordRuling(pr: { projectId: string; prNumber: number }, entry: RulingEntry): Promise<"inserted" | "existing">;
  prices: Readonly<Record<string, CodexPrice>>;
  estimateUsd: number;
}

/** The event that holds Opus's reasons (the log keeps only outcomes): ids, outcomes and reasons, nothing else. */
export const RULED = "review-ruled";
const UNSPENT: ReadonlySet<string> = new Set(["refused", "bad_call"]);
const isConflict = (e: unknown): boolean => (e as { message?: unknown } | null)?.message === "review-log-conflict";

/**
 * Runs one tie-break as run `job.runId`, with at most one call over the run's whole life (c2-a's rules):
 * - the job must be this decision: `req.kind` `tie-break`, and the service request's head, round and disputed finding
 *   ids exactly the driver's (`req.head`, `req.tieBreak.round`, `req.tieBreak.findings`), else a final `missing_input`;
 * - before the call it writes the `review-calling` event; a run with any event never calls again (`repeat`);
 * - after the call nothing throws: run-store writes are caught and counted, and every outcome is final.
 */
export async function runTieBreak(deps: TieBreakDeps, job: ReviewRunJob, req: ReviewRunRequest): Promise<ReviewRunResult> {
  const { store } = deps;
  const { runId } = job;
  if (typeof deps.estimateUsd !== "number" || !Number.isFinite(deps.estimateUsd) || deps.estimateUsd < 0) {
    return { status: "failed", reason: "review-bad_estimate", errorType: "missing_input", retryable: false, storeErrors: 0 };
  }
  if ((await store.lastEventSeq(runId)) > 0) return repeat(deps, job);
  const row = await store.loadRun(runId);
  if (!row) return { status: "already_finished", runStatus: "missing" };
  if (row.status !== "queued" && row.status !== "running") return { status: "already_finished", runStatus: row.status };
  if (job.projectId !== row.projectId || req.projectId !== row.projectId) return fail(store, runId, "missing_input", "project_mismatch", {});
  if (await store.isProjectPaused(row.projectId)) return { status: "paused" };
  let request: TieBreakRequest;
  try { request = parseTieBreakRequest(job.request); } catch (e) { return fail(store, runId, "missing_input", e instanceof ReviewError ? e.code : "bad_input", {}); }
  // The request is the decision too: Opus rules on exactly the disputes the driver chose, for the ruled round's head.
  const tb = req.tieBreak;
  const ids = request.disputes.map((d) => d.finding);
  if (job.kind !== "tie-break" || req.kind !== "tie-break" || !tb || request.head !== req.head || request.round !== tb.round
    || !Array.isArray(tb.findings) || tb.findings.length !== ids.length || !tb.findings.every((f, i) => f === ids[i])) {
    return fail(store, runId, "missing_input", "request_mismatch", {});
  }
  try { await store.appendEvent({ runId, seq: 1, ts: Date.now(), type: "status", payload: { status: CALL_STARTED } }); } catch {
    return { status: "failed", reason: "review-marker_failed", errorType: "internal", retryable: false, storeErrors: 1 };
  }
  const errs = { n: 0 };
  const safe = async (fn: () => Promise<unknown>): Promise<void> => { try { await fn(); } catch { errs.n += 1; } };
  await safe(() => store.markRunning(runId));
  let out: TieBreakCallResult;
  let callError: string | null = null;
  try { out = await deps.call(Object.freeze({ ...request })); } catch (e) {
    // `bad_call`: the call refused its own input before sending (requestTieBreak's `bad_input`): nothing was spent.
    callError = e instanceof ReviewError && e.code === "bad_input" ? "bad_call" : "closed";
    out = { status: "error", reason: "closed" };
  }
  // The injected result is read once; a shape it should never have is `bad_reply`, never a throw (a paid call).
  let status: unknown, usage: ReviewUsage | null = null, rulings: TieBreakRuling[] | null = null, reason: unknown;
  try {
    const r = out as { status?: unknown; reason?: unknown; usage?: unknown; rulings?: unknown };
    status = r.status; reason = callError ?? r.reason;
    // Usage is checked again (pre-review r1 L3): a shape `parseUsage` refuses is `bad_reply`, charged the estimate.
    if (r.usage !== undefined) usage = parseUsage(JSON.parse(JSON.stringify(r.usage)) as unknown);
    if (status === "rulings") rulings = JSON.parse(JSON.stringify(r.rulings)) as TieBreakRuling[];
  } catch { status = "error"; reason = "bad_reply"; usage = null; }
  if (usage) {
    const u = usage;
    await safe(() => store.addTelemetry(runId, { turn: 1, model: u.model, inputTokens: u.inputTokens, outputTokens: u.outputTokens, cacheReadTokens: u.cacheReadTokens, cacheWriteTokens: u.cacheWriteTokens, contextTokens: u.inputTokens + u.cacheReadTokens, tag: "review" }));
    await safe(() => store.addCost({ projectId: row.projectId, runId, provider: "anthropic", model: u.model, role: "reviewer", inputTokens: u.inputTokens, outputTokens: u.outputTokens, cacheReadTokens: u.cacheReadTokens, cacheWriteTokens: u.cacheWriteTokens, usd: costOf(u, deps.prices, deps.estimateUsd) }));
  } else if (!(status === "error" && typeof reason === "string" && UNSPENT.has(reason))) {
    // The call reached the service and may have run Opus, but no usage came back: charge the fixed estimate.
    await safe(() => store.addCost({ projectId: row.projectId, runId, provider: "anthropic", model: "unknown", role: "reviewer", inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, usd: deps.estimateUsd }));
  }
  const ok = status === "rulings" && Array.isArray(rulings) && rulings.length === ids.length && rulings.every((r, i) => r && r.finding === ids[i] && (r.outcome === "upheld" || r.outcome === "dismissed"));
  if (!ok) {
    const why = status === "error" && typeof reason === "string" && /^[a-z_]{1,40}$/.test(reason) ? reason : "bad_reply";
    return fail(store, runId, why === "timeout" ? "timeout" : "provider_error", why, usage ? { usage } : {}, errs, safe, 1);
  }
  const unstored: UnstoredRuling = { projectId: row.projectId, prNumber: req.prNumber, entry: { kind: "ruling", round: tb.round, rulings: rulings!.map((r) => ({ finding: r.finding, outcome: r.outcome })) } };
  // Opus's reasons are kept in the run's record (ids, outcomes and reasons only); the log keeps the outcomes. The event
  // also holds the entry, so a worker lost before the entry committed is followed by a delivery that writes it, never
  // by `review-interrupted` (pre-review r1 L2).
  await safe(async () => store.appendEvent({ runId, seq: (await store.lastEventSeq(runId)) + 1, ts: Date.now(), type: "status", payload: { status: RULED, rulings, unstoredRuling: unstored } }));
  return storeRuling(deps, runId, unstored, errs, usage);
}

/** Writes the ruling entry, then ends the run `succeeded`; a failed write keeps the entry in the run's error event. */
async function storeRuling(deps: TieBreakDeps, runId: string, u: UnstoredRuling, errs: { n: number }, usage: ReviewUsage | null): Promise<ReviewRunResult> {
  const { store } = deps;
  const safe = async (fn: () => Promise<unknown>): Promise<void> => { try { await fn(); } catch { errs.n += 1; } };
  try { await deps.recordRuling({ projectId: u.projectId, prNumber: u.prNumber }, u.entry); } catch (e) {
    // A refused entry (the log would no longer fold) is final and is never written later; any other failure keeps the
    // paid ruling in the run's error event, so a later delivery writes it instead of asking Opus again.
    // The refusal is written as the run's newest event (pre-review r1 M1), so no later delivery finds an entry to write.
    if (isConflict(e)) return fail(store, runId, "provider_error", "ruling_refused", usage ? { usage } : {}, errs, safe, 1, undefined, true);
    return fail(store, runId, "provider_error", "store_failed", usage ? { usage } : {}, errs, safe, 1, u);
  }
  await safe(async () => store.appendEvent({ runId, seq: (await store.lastEventSeq(runId)) + 1, ts: Date.now(), type: "status", payload: { status: STORED } }));
  await safe(() => store.finishRun(runId, "succeeded", 1));
  return { status: "succeeded", verdict: u.entry.rulings.some((r) => r.outcome === "upheld") ? "CHANGES_REQUESTED" : "PASS", storeErrors: errs.n };
}

/** A run delivered again: never calls. A ruling left unstored is written now; anything else ends as c2-a's repeat path. */
async function repeat(deps: TieBreakDeps, job: ReviewRunJob): Promise<ReviewRunResult> {
  const { store } = deps;
  const { runId } = job;
  const run = await store.loadRun(runId);
  if (!run) return { status: "already_finished", runStatus: "missing" };
  if (run.status === "succeeded") return { status: "already_finished", runStatus: "succeeded" };
  const ev = await store.lastEvent(runId);
  if (ev?.type === "status" && (ev.payload as { status?: unknown } | null)?.status === STORED) {
    if (run.status !== "queued" && run.status !== "running") return { status: "already_finished", runStatus: run.status };
    try { await store.finishRun(runId, "succeeded", 1); } catch { /* the next delivery takes this same path */ }
    return { status: "already_finished", runStatus: "succeeded" };
  }
  // A ruling is saved in an error event (its write failed) or in the `review-ruled` event (the worker was lost before
  // the write committed); a refusal event carries none, so a refused entry is never written later.
  const p = ev?.payload as { status?: unknown; unstoredRuling?: UnstoredRuling } | null | undefined;
  const saved = ev?.type === "error" || (ev?.type === "status" && p?.status === RULED) ? p?.unstoredRuling : undefined;
  // Only this run's own project; the PR and round come from the run's own record.
  if (saved && saved.projectId === run.projectId && run.status !== "cancelled") return storeRuling(deps, runId, saved, { n: 0 }, null);
  if (run.status === "failed" || run.status === "cancelled" || run.status === "limit_hit") return { status: "already_finished", runStatus: run.status };
  try {
    if ((await store.runCostUsd(runId)) <= 0) await store.addCost({ projectId: run.projectId, runId, provider: "anthropic", model: "unknown", role: "reviewer", inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, usd: deps.estimateUsd });
  } catch { /* the final error below is still written */ }
  return fail(store, runId, "provider_error", "interrupted", {});
}

async function fail(
  store: RunStore, runId: string, type: RunErrorType, reason: string, extra: { usage?: ReviewUsage },
  errs = { n: 0 }, safe?: (fn: () => Promise<unknown>) => Promise<void>, turns = 0, unstoredRuling?: UnstoredRuling, refusal = false,
): Promise<ReviewRunResult> {
  const message = `review-${reason}`;
  const run = safe ?? (async (fn: () => Promise<unknown>) => { await fn(); });
  await run(() => store.recordError(runId, type, message, false, true));
  if (unstoredRuling || refusal) {
    await run(async () => store.appendEvent({ runId, seq: (await store.lastEventSeq(runId)) + 1, ts: Date.now(), type: "error", payload: unstoredRuling ? { reason: message, unstoredRuling } : { reason: message } }));
  }
  await run(() => store.finishRun(runId, "failed", turns, message));
  return { status: "failed", reason: message, errorType: type, retryable: false, storeErrors: errs.n, ...extra };
}
