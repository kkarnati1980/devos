// DevOS M1.5 run engine (docs/modules/M1.5.md). One run = reserve budget (M1.7) → run the adapter
// with limits → number every event gaplessly → telemetry + checkpoint per turn → reconcile the
// reservation and record cost → final `done` or typed `error`. A budget stop checkpoints, pauses the
// project and raises a card; neither a budget nor a policy stop counts as a failed attempt.
import type { PolicyDecision, PolicyRequest, Provider } from "@devos/policy";
import type { RunRow, RunStore } from "./store.js";
import type { AdapterEvent, CheckpointData, RunAdapter, RunErrorType, RunEvent, RunStatus, RunTask, TurnUsage } from "./types.js";
import { NOT_AN_ATTEMPT, RETRYABLE, RunFailure } from "./types.js";

/** The part of @devos/policy's PolicyEngine the run engine uses. */
export interface PolicyLike {
  decide(request: PolicyRequest): Promise<PolicyDecision>;
  reconcile(reservationId: string, actualUsd: number, actualTokens: number): Promise<void>;
  release(reservationId: string): Promise<void>;
}

export interface RunInput {
  runId: string;
  provider: Provider;
  prompt: string;
  cwd: string;
  tag?: string;
  /** Tokens to reserve for this run (default: the envelope's maxTokens, else 1,000,000). */
  reserveTokens?: number;
  /** Set by the dead-letter retry: rerun a run whose last attempt failed for good. */
  rerun?: boolean;
  /** USD to reserve (default: the run's remaining max_cost_usd). Codex passes its per-review estimate. */
  reserveUsd?: number;
}

export interface RunEngineOptions {
  store: RunStore;
  policy: PolicyLike;
  adapterFor: (provider: Provider) => RunAdapter;
  now?: () => number;
  /** Timeout for adapter.start (ms, default 30 s). */
  startTimeoutMs?: number;
  /** Longest silence between two adapter events before the run times out (ms, default 10 min). */
  idleTimeoutMs?: number;
  /** Wait for adapter.result after the event stream ends or a cancel (ms, default 15 s). */
  resultTimeoutMs?: number;
}

export interface RunOutcome {
  runId: string;
  status: RunStatus | "paused";
  errorType?: RunErrorType;
  retryable: boolean;
  countsAsAttempt: boolean;
  costUsd: number;
  costEstimated: boolean;
  turns: number;
  lastSeq: number;
  cardId?: string;
}

class Timeout extends Error {
  /** True when the run's max_seconds deadline, not the call's own timeout, set this wait's cap (DEVOS-88). */
  constructor(label: string, readonly deadlineCap = false) {
    super(label);
  }
}

/** The recorded outcome of an attempt and how far its bookkeeping got (checkpointed per step). */
interface Ending {
  step: "settle" | "cost" | "record" | "event" | "finish" | "done";
  status: RunStatus;
  errorType?: RunErrorType;
  message: string;
  retryable: boolean;
  countsAsAttempt: boolean;
  reservationId: string | null;
  usd: number;
  tokens: number;
  usage: { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number };
  costEstimated: boolean;
  provider: Provider;
  totalUsd: number;
  /** Last event seq before this ending; a terminal event after it is this ending's. */
  seqBefore: number;
  reserveUsd?: number;
  cardId?: string;
  /** A budget stop that only restates a pause already in force: no second pause, no second card. */
  quiet?: boolean;
  /**
   * An ending before the start that is not a stop (design note "An ending is a write", Codex PR545-r2): its record step
   * first ends the run row by `finishOpenRun`, one conditional write that the row lock orders against a stop's UPDATE.
   * A row a stop ended first turns this ending into the stop's (`cancelled`, no pause, no card). Cleared once written.
   */
  claim?: boolean;
  /** With `claim`: a runtime a killed worker may have left (the run had events before this execute). */
  delivered?: boolean;
  /** With `claim`: this ending, if it holds, ends a runtime a killed worker left (every claimed ending but a policy deny). */
  cancelOnEnd?: boolean;
}

const usageTokens = (u: { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number } | undefined): number =>
  u ? u.inputTokens + u.outputTokens + u.cacheReadTokens + u.cacheWriteTokens : 0;

/** An attempt that reserved budget and may have run; cleared once its ending is checkpointed. */
interface OpenAttempt {
  reservationId: string;
  usd: number;
  tokens: number;
  provider: Provider;
  /** Set once recovery has written the orphan's cost_entry. */
  costRecorded?: boolean;
}

const ZERO_USAGE = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };

/**
 * The USD to charge. A runtime that used tokens but reported no cost (an SDK error or abort after
 * billable turns) is charged the whole reservation: fail-closed (ADR-0006), flagged as an estimate.
 */
function failClosedUsd(result: { costUsd: number; costEstimated: boolean } | null | undefined, tokens: number, reservedUsd: number): number {
  const usd = result?.costUsd ?? 0;
  if (usd === 0 && tokens > 0 && (!result || result.costEstimated)) return reservedUsd;
  return usd;
}

function within<T>(p: Promise<T>, ms: number, label: string, deadlineCap = false): Promise<T> {
  let t: NodeJS.Timeout;
  return Promise.race([
    p.finally(() => clearTimeout(t)),
    new Promise<T>((_, reject) => {
      t = setTimeout(() => reject(new Timeout(label, deadlineCap)), ms);
    }),
  ]);
}

/**
 * Wait at most `ownMs` and at most `leftMs` (time to the max_seconds deadline). Which cap fired is decided
 * when the wait is set up, not by re-reading the clock afterwards: a timer can fire a little before
 * `now()` reaches the deadline, and that must still count as max_seconds (DEVOS-88).
 */
function withinDeadline<T>(p: Promise<T>, ownMs: number, leftMs: number, label: string): Promise<T> {
  return within(p, Math.min(ownMs, leftMs), label, leftMs <= ownMs);
}

export class RunEngine {
  private readonly now: () => number;
  /** `started`: the runtime's start was called. `sent`: a cancel before the start already went (one per run, Codex PR544-r2). */
  private readonly active = new Map<string, { adapter: RunAdapter; reason: "cancelled" | "limit" | null; started: boolean; sent: boolean }>();

  constructor(private readonly opts: RunEngineOptions) {
    this.now = opts.now ?? Date.now;
  }

  /** Cancel a running run. The adapter stops its runtime within 10 s; the run ends `cancelled`. */
  async cancel(runId: string): Promise<boolean> {
    const a = this.active.get(runId);
    if (!a) return false;
    a.reason = "cancelled";
    // Before the start, at most one cancel goes for the run, whoever sends it (M1.5 behaviour 14, Codex PR544-r2).
    if (!a.started) {
      if (a.sent) return true;
      a.sent = true;
      // That one cancel is bounded like every other cancel of the engine's (ADR-0011, Codex PR544-r3).
      await within((async () => a.adapter.cancel(runId))(), this.opts.resultTimeoutMs ?? 15_000, "cancel");
      return true;
    }
    await a.adapter.cancel(runId);
    return true;
  }

  async execute(input: RunInput): Promise<RunOutcome> {
    const { store, policy } = this.opts;
    const run = await store.loadRun(input.runId);
    if (!run) throw new RunFailure("missing_input", "run-not-found", false);
    const base = { runId: run.id, retryable: false, countsAsAttempt: false, costEstimated: false };

    const cp = await store.latestCheckpoint(run.id);
    let seq = await store.lastEventSeq(run.id);
    // A run with events before this execute may have a runtime a killed worker left (M1.5 behaviour 14).
    const delivered = seq > 0;
    const emit = async (type: RunEvent["type"], payload: Record<string, unknown>) => {
      const next = seq + 1;
      await store.appendEvent({ runId: run.id, seq: next, ts: this.now(), type, payload });
      seq = next;
    };
    let state: CheckpointData = cp?.data ? structuredClone(cp.data) : { turn: 0, lastSeq: 0, costUsd: 0, tokens: 0, state: {} };
    let cpSeq = cp?.seq ?? -1;
    const checkpoint = async () => {
      state.lastSeq = seq;
      cpSeq += 1;
      await store.saveCheckpoint(run.id, cpSeq, state);
    };

    // ---- an earlier attempt's ending (ADR-0011 safe retry) ----
    // An unfinished ending is completed from its last step, never by rerunning the runtime. A
    // finished ending returns its outcome, unless it is a failure the queue retries (retryable) or
    // KK re-queued from the dead-letter view (`rerun`): then this execute is a new attempt.
    const prior = state.state.ending as Ending | undefined;
    let retried = false;
    if (prior) {
      const done = prior.step === "done";
      const again = done && prior.status === "failed" && (prior.retryable || input.rerun === true);
      if (!again) return this.finalize(run, state, prior, emit, checkpoint, () => seq);
      delete state.state.ending;
      await emit("status", { state: "retrying", after: prior.errorType ?? "failed" });
      retried = true;
    }

    // ---- an attempt that reserved budget but left no ending (the store failed hard) ----
    // Fail-closed: charge it the whole reservation unless it was already settled.
    const orphan = state.state.attempt as OpenAttempt | undefined;
    if (orphan) {
      // Record the charge first and checkpoint that it is recorded, then settle: a failure at any
      // point resumes here without ever skipping the charge (a repeat can only over-count).
      if (!orphan.costRecorded) {
        await store.addCost({ projectId: run.projectId, runId: run.id, provider: orphan.provider, model: run.model, role: run.role, ...ZERO_USAGE, usd: orphan.usd });
        orphan.costRecorded = true;
        state.state.attempt = orphan;
        await checkpoint();
      }
      await this.settleOrphan(orphan);
      delete state.state.attempt;
      await emit("status", { state: "recovered", reservationId: orphan.reservationId });
      await checkpoint();
    }

    // Spend so far: the larger of the checkpoint and the recorded cost entries (a crash may have
    // recorded cost after the last checkpoint).
    state.costUsd = Math.max(state.costUsd, await store.runCostUsd(run.id));

    // Every stop seen before this attempt starts its runtime ends a runtime a killed worker may have left: one bounded,
    // best-effort cancel, whichever check sees the stop (Codex PR544-r1). The run then ends cancelled and is never retried,
    // so the launcher's memory of this cancel cannot refuse a later start of it.
    const cancelLeftover = async (): Promise<void> => {
      if (!delivered) return;
      await within((async () => this.opts.adapterFor(input.provider).cancel(run.id))(), this.opts.resultTimeoutMs ?? 15_000, "cancel").catch(() => undefined);
    };
    const claimed = (cancelOnEnd: boolean): Pick<Ending, "claim" | "delivered" | "cancelOnEnd"> => ({ claim: true, delivered, cancelOnEnd });
    const endStopped = async (): Promise<RunOutcome> => {
      await cancelLeftover();
      const ending: Ending = {
        step: "record", status: "cancelled", errorType: "cancelled", message: "cancelled", retryable: false, countsAsAttempt: false,
        reservationId: null, usd: 0, tokens: 0, usage: ZERO_USAGE, costEstimated: false, provider: input.provider, totalUsd: state.costUsd, seqBefore: seq,
      };
      state.state.ending = ending;
      await checkpoint();
      return this.finalize(run, state, ending, emit, checkpoint, () => seq);
    };
    // ---- stopped from outside before this execute (M1.5 AT16): never start, and end a runtime a killed worker left ----
    if (await store.isRunStopped(run.id)) return endStopped();

    if (await store.isProjectPaused(run.projectId)) {
      if (retried) {
        // A retry that meets a paused project would leave the run row at the failure it just
        // dropped, with no ending. End it as the budget stop it is (M1.5 rule 1a), without a
        // second pause or card, so every run row that left `queued` has a terminal ending.
        const ending: Ending = {
          step: "record", status: "limit_hit", errorType: "budget_exceeded", message: "project-paused", retryable: false, countsAsAttempt: false,
          reservationId: null, usd: 0, tokens: 0, usage: ZERO_USAGE, costEstimated: false, provider: input.provider, totalUsd: state.costUsd, seqBefore: seq, quiet: true,
          ...claimed(true), // an ending before the start: a killed worker's runtime is cancelled (PR545-r1), once the row is ours
        };
        state.state.ending = ending;
        await checkpoint();
        return this.finalize(run, state, ending, emit, checkpoint, () => seq);
      }
      return { ...base, status: "paused", errorType: "budget_exceeded", costUsd: 0, turns: state.turn, lastSeq: seq };
    }

    // ---- a resumed run that already used its turns: end it, never start the runtime again ----
    if (state.turn >= run.maxTurns) {
      const ending: Ending = {
        step: "record", status: "limit_hit", errorType: "internal", message: "max-turns", retryable: false, countsAsAttempt: false,
        reservationId: null, usd: 0, tokens: 0, usage: ZERO_USAGE, costEstimated: false, provider: input.provider, totalUsd: state.costUsd, seqBefore: seq,
        ...claimed(true), // an ending before the start: a killed worker's runtime is cancelled (PR545-r1), once the row is ours
      };
      state.state.ending = ending;
      await checkpoint();
      return this.finalize(run, state, ending, emit, checkpoint, () => seq);
    }

    // ---- reserve (M1.7, fail-closed) ----
    const envelope = await store.loadEnvelope(run.id);
    const remainingUsd = Math.max(0, run.maxCostUsd - state.costUsd);
    const reserveUsd = input.reserveUsd ?? remainingUsd;
    const reserveTokens = input.reserveTokens ?? envelope?.maxTokens ?? 1_000_000;
    let decision: PolicyDecision | null = null;
    if (remainingUsd <= 0) {
      // max_cost_usd already spent: a budget stop without asking for a reservation.
      decision = { outcome: "deny", enforcedOutcome: "deny", wouldBlock: false, reason: "run-max-cost-reached", mode: "enforce", matchedRuleIds: [], approvalGrantId: null, reservationId: null, stop: "budget_exceeded", receipt: { chain: "", seq: 0, hash: "" } };
    } else try {
      decision = await policy.decide({
        identity: { id: `agent:${run.role}:${run.id}`, type: "agent", roles: [run.role] },
        action: { type: "model.run", resource: `run:${run.id}`, budgeted: true, provider: input.provider, costUsd: reserveUsd, tokens: Math.ceil(reserveTokens), projectId: run.projectId, runId: run.id },
        ...(envelope ? { envelope } : {}),
      });
    } catch {
      decision = null; // decide rejected → deny (M1.7 interface)
    }
    if (!decision || decision.enforcedOutcome !== "allow") {
      // A stop during the decision wins over the deny: no pause and no card for a run that was stopped.
      if (await store.isRunStopped(run.id)) return endStopped();
      const type: RunErrorType = decision?.stop === "budget_exceeded" ? "budget_exceeded" : "policy_denied";
      const reason = decision?.reason ?? "policy-unavailable";
      await emit("status", { state: "stopped", reason });
      const ending: Ending = {
        step: "record", status: type === "budget_exceeded" ? "limit_hit" : "failed", errorType: type, message: reason, retryable: false, countsAsAttempt: false,
        reservationId: null, usd: 0, tokens: 0, usage: ZERO_USAGE, costEstimated: false, provider: input.provider, totalUsd: state.costUsd, seqBefore: seq, reserveUsd,
        // A budget stop is a terminal limit: a killed worker's runtime is cancelled (PR545-r2). A policy deny ends `failed`, which KK
        // may re-queue, and the launcher would refuse a later start of an id it was told to cancel: no cancel there, unless a stop
        // ended the row first and the deny becomes that stop (Codex PR545-r2).
        ...claimed(type === "budget_exceeded"),
      };
      state.state.ending = ending;
      await checkpoint();
      return this.finalize(run, state, ending, emit, checkpoint, () => seq);
    }
    const reservationId = decision.reservationId;
    if (reservationId) {
      state.state.attempt = { reservationId, usd: reserveUsd, tokens: Math.ceil(reserveTokens), provider: input.provider } satisfies OpenAttempt;
      try {
        await checkpoint();
      } catch (e) {
        await this.settle(reservationId, 0, 0).catch(() => undefined); // never ran: free it
        throw e;
      }
    }

    // ---- run ----
    const adapter = this.opts.adapterFor(input.provider);
    const slot = { adapter, reason: null as "cancelled" | "limit" | null, started: false, sent: false };
    this.active.set(run.id, slot);
    const started = this.now();
    const deadline = started + run.maxSeconds * 1000;
    let limit: RunErrorType | null = null;
    let streamError: { type: RunErrorType; message: string } | null = null;
    let runTokens = 0;
    let startCalled = false;
    const task: RunTask = {
      runId: run.id, taskId: run.taskId, projectId: run.projectId, role: run.role, model: run.model,
      provider: input.provider, prompt: input.prompt, cwd: input.cwd, tag: input.tag, resume: cp ? state : null,
    };
    let result;
    try {
      if (!(await store.markRunning(run.id))) {
        slot.reason = "cancelled"; // stopped since the check above: the row stays cancelled
        throw new RunFailure("cancelled", "cancelled-before-start", false);
      }
      await emit("status", { state: cp ? "resumed" : "started", fromTurn: state.turn, adapter: adapter.name });
      // Every wait is bounded by the run's max_seconds deadline as well as its own timeout.
      const left = () => Math.max(1, deadline - this.now());
      // The last read before the runtime starts (PR521-r1). A read that fails starts nothing: the queue tries the run again.
      // Design note "The start is a write" (Codex PR544-r3): the start's authorisation is a conditional write on the run row
      // (`markRunning` again), which a stop's UPDATE of the same row (`cancelProjectRuns`) is ordered before or after by the
      // row lock, never a plain read that a stop can commit behind. A stop ordered before it ends the run here; one ordered
      // after it is a stop of a running run (M3.1-c3-a-2). The project's stage is read after the write (Archive also ends the rows).
      if (slot.reason === null && (!(await store.markRunning(run.id)) || (await store.isRunStopped(run.id)))) slot.reason = "cancelled";
      // A cancel that came before the start ends the run here: an adapter need not remember it.
      if (slot.reason === "cancelled") throw new RunFailure("cancelled", "cancelled-before-start", false);
      // max_seconds can run out during the checks above: then nothing starts (M1.5 behaviour 6, Codex PR544-r2).
      if (this.now() >= deadline) throw new Timeout("start", true);
      startCalled = true;
      slot.started = true;
      await withinDeadline(adapter.start(task, envelope), this.opts.startTimeoutMs ?? 30_000, left(), "start");

      const it = adapter.events()[Symbol.asyncIterator]();
      for (;;) {
        const wait = Math.min(this.opts.idleTimeoutMs ?? 600_000, Math.max(1, deadline - this.now()));
        let step: IteratorResult<AdapterEvent>;
        try {
          step = await within(it.next(), wait, "idle");
        } catch (e) {
          if (!(e instanceof Timeout)) throw e;
          limit = "timeout";
          slot.reason = "limit";
          await adapter.cancel(run.id);
          break;
        }
        if (step.done) {
          if (this.now() > deadline && !limit) {
            limit = "timeout";
            slot.reason = "limit";
          }
          break;
        }
        const ev = step.value;
        await emit(ev.type, ev.payload);
        if (ev.type === "status" && typeof ev.payload.sessionId === "string") state.state.sessionId = ev.payload.sessionId;
        if (ev.type === "usage") {
          const u = ev.payload as unknown as TurnUsage;
          await store.addTelemetry(run.id, { ...u, ...(input.tag ? { tag: input.tag } : {}) });
          state.turn = u.turn;
          const tokens = u.inputTokens + u.outputTokens + u.cacheReadTokens + u.cacheWriteTokens;
          state.tokens += tokens;
          runTokens += tokens;
          await checkpoint();
          if (state.turn >= run.maxTurns && !limit) {
            limit = "internal"; // turn limit → limit_hit (recorded below as max-turns)
            slot.reason = "limit";
            await adapter.cancel(run.id);
          }
        }
        if (this.now() > deadline && !limit) {
          limit = "timeout";
          slot.reason = "limit";
          await adapter.cancel(run.id);
        }
      }
      result = await (limit ? within(adapter.result(), this.opts.resultTimeoutMs ?? 15_000, "result") : withinDeadline(adapter.result(), this.opts.resultTimeoutMs ?? 15_000, left(), "result")).catch(
        async (e) => {
          if (!(e instanceof Timeout) || limit || !(e.deadlineCap || this.now() >= deadline)) throw e;
          limit = "timeout"; // max_seconds ran out while waiting for the result
          slot.reason = "limit";
          await adapter.cancel(run.id);
          return within(adapter.result(), this.opts.resultTimeoutMs ?? 15_000, "result");
        },
      );
      if (this.now() > deadline && !limit) {
        limit = "timeout";
        slot.reason = "limit";
      }
    } catch (e) {
      streamError = e instanceof RunFailure ? { type: e.type, message: e.message } : e instanceof Timeout ? { type: "timeout", message: `adapter-${e.message}-timeout` } : { type: "internal", message: "engine-error" };
      if (e instanceof Timeout && (e.deadlineCap || this.now() >= deadline) && !limit) {
        limit = "timeout"; // the run's max_seconds, not just an adapter call, ran out
        slot.reason = "limit";
      }
      // Only a runtime this attempt started can need stopping, and only one started has a result to wait for (M1.5 AT16):
      // a cancel for one never started would make the launcher refuse the queue's retry of the run (PR537-r1).
      if (startCalled && !(e instanceof RunFailure && e.type === "sandbox_error")) await adapter.cancel(run.id).catch(() => undefined);
      else if (!startCalled && !slot.sent && !(streamError.type === "internal" && !(e instanceof RunFailure))) {
        // Every ending recorded before this attempt starts a runtime, a stop (PR544-r1) or max_seconds (PR545-r1), sends the
        // one cancel for a runtime a killed worker left. A store failure is thrown on: the next execute sends it.
        slot.sent = true; // a caller's cancel() before the start is the one cancel (PR544-r2)
        await cancelLeftover();
      }
      result = startCalled ? await within(adapter.result(), this.opts.resultTimeoutMs ?? 15_000, "result").catch(() => null) : null;
      if (streamError.type === "internal" && !(e instanceof RunFailure)) {
        // The store failed mid-run (the worker is as good as dead): settle the money, then rethrow so
        // the queue retries and the next execute resumes from the last checkpoint.
        const crashTokens = Math.max(runTokens, usageTokens(result?.usage));
        const crashUsd = failClosedUsd(result, crashTokens, reserveUsd);
        await this.bestEffortSettle(run, state, reservationId, crashUsd, crashTokens, result?.usage ?? ZERO_USAGE, input.provider, checkpoint);
        this.active.delete(run.id);
        throw e;
      }
    } finally {
      this.active.delete(run.id);
    }

    // ---- ending: outcome first, then settle → cost → record → event → finish ----
    const usage = result?.usage ?? ZERO_USAGE;
    const tokensUsed = Math.max(runTokens, usage.inputTokens + usage.outputTokens + usage.cacheReadTokens + usage.cacheWriteTokens);
    const costUsd = failClosedUsd(result, tokensUsed, reserveUsd);
    const costEstimated = !result || result.costEstimated || costUsd !== result.costUsd;
    // Over max_cost_usd wins over every other ending: pause and card even after a cancel or a limit.
    if (state.costUsd + costUsd > run.maxCostUsd) {
      limit = "budget_exceeded";
      slot.reason = "limit";
    }
    let status: RunStatus;
    let errorType: RunErrorType | undefined;
    let message = "";
    if (slot.reason === "cancelled") {
      status = "cancelled";
      errorType = "cancelled";
      message = "cancelled";
    } else if (limit) {
      status = "limit_hit";
      errorType = limit;
      message = limit === "internal" ? "max-turns" : limit === "timeout" ? "max-seconds" : "max-cost";
    } else if (streamError) {
      status = "failed";
      errorType = streamError.type;
      message = streamError.message;
    } else if (!result || result.status !== "succeeded") {
      status = "failed";
      errorType = result?.error?.type ?? "internal";
      message = result?.error?.message ?? "no-result";
    } else {
      status = "succeeded";
    }
    const retryable = status === "failed" && errorType !== undefined && RETRYABLE.has(errorType) && (result?.error?.retryable ?? true);
    const countsAsAttempt = errorType !== undefined && !NOT_AN_ATTEMPT.has(errorType) && status !== "limit_hit";
    state.costUsd += costUsd;
    const ending: Ending = {
      step: "settle", status, errorType, message, retryable, countsAsAttempt, reservationId, usd: costUsd, tokens: Math.ceil(tokensUsed),
      usage, costEstimated, provider: input.provider, totalUsd: state.costUsd, seqBefore: seq,
      // An ending before the runtime's start (max_seconds during the last checks) is a write too (Codex PR545-r3): a stop that
      // ends the row first makes it the stop's. Its one cancel for a left runtime went above, so the claim sends none again.
      ...(!startCalled && status !== "cancelled" ? { claim: true, delivered: delivered && !slot.sent, cancelOnEnd: false } : {}),
    };
    state.state.ending = ending;
    delete state.state.attempt;
    try {
      await checkpoint();
    } catch (e) {
      // The outcome could not be stored: settle the money now (best effort) so a retry never leaves
      // this reservation open or this spend unrecorded; the retry resumes from the last checkpoint.
      delete state.state.ending;
      state.state.attempt = reservationId ? ({ reservationId, usd: reserveUsd, tokens: Math.ceil(reserveTokens), provider: input.provider } satisfies OpenAttempt) : undefined;
      state.costUsd -= costUsd;
      await this.bestEffortSettle(run, state, reservationId, costUsd, Math.ceil(tokensUsed), usage, input.provider, checkpoint);
      throw e;
    }
    return this.finalize(run, state, ending, emit, checkpoint, () => seq);
  }

  /**
   * After a store failure: record the cost, then (only if that worked) settle the reservation, then
   * try to checkpoint without the open-attempt marker. Each step is best effort; a reservation left
   * open is charged in full by the next execute (settleOrphan). A lost step can only over-count.
   */
  private async bestEffortSettle(
    run: RunRow, state: CheckpointData, reservationId: string | null, usd: number, tokens: number,
    usage: { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number }, provider: Provider,
    checkpoint: () => Promise<void>,
  ): Promise<void> {
    const recorded = await this.opts.store
      .addCost({ projectId: run.projectId, runId: run.id, provider, model: run.model, role: run.role, ...usage, usd })
      .then(() => true, () => false);
    // Settle only once the cost is recorded: if recording failed, the reservation stays open and the
    // next execute charges it in full (settleOrphan) — spend never escapes the caps.
    const settled = recorded && (await this.settle(reservationId, usd, tokens).then(() => true, () => false));
    if (recorded && settled) {
      delete state.state.attempt;
      state.costUsd += usd;
      await checkpoint().catch(() => undefined);
    }
  }

  /** Close an orphaned reservation at its full amount. false = it was already closed. */
  private async settleOrphan(o: OpenAttempt): Promise<boolean> {
    try {
      await this.opts.policy.reconcile(o.reservationId, o.usd, o.tokens);
      return true;
    } catch (e) {
      if (/reservation-not-open/.test((e as Error)?.message ?? "")) return false;
      throw e;
    }
  }

  /**
   * Finish an ending step by step, checkpointing after each, so a retry after any failure resumes at
   * the step that did not complete. Steps are at-least-once: a repeated settle is tolerated
   * (reservation already closed); a repeated cost entry or card can only over-count (fail-closed).
   */
  private async finalize(
    run: RunRow,
    state: CheckpointData,
    e: Ending,
    emit: (type: RunEvent["type"], payload: Record<string, unknown>) => Promise<void>,
    checkpoint: () => Promise<void>,
    seqNow: () => number,
  ): Promise<RunOutcome> {
    const { store } = this.opts;
    const advance = async (step: Ending["step"]) => {
      e.step = step;
      state.state.ending = e;
      await checkpoint();
    };
    if (e.step === "settle") {
      await this.settle(e.reservationId, e.usd, e.tokens);
      await advance("cost");
    }
    if (e.step === "cost") {
      if (e.reservationId || e.usd > 0 || e.tokens > 0) await store.addCost({ projectId: run.projectId, runId: run.id, provider: e.provider, model: run.model, role: run.role, ...e.usage, usd: e.usd });
      await advance("record");
    }
    if (e.step === "record" && e.claim) {
      // Design note "An ending is a write" (Codex PR545-r2): the row is ended before any side effect of this ending.
      const ended = await store.finishOpenRun(run.id, e.status, state.turn, `${e.errorType}:${e.message}`);
      // Not open: a stop ended it first (then this ending is the stop's), this ending's own write did before a crash, or an
      // earlier attempt left it ended (a retry, whose row `cancelProjectRuns` never touches): then the project's stage is the
      // stop, read after this write (pre-review of PR545-r3). An Archive whose stage write lands after it is ordered after
      // this ending, as a stop of an ended run.
      const stopped = !ended && (await store.isRunStopped(run.id));
      if (stopped) {
        Object.assign(e, { status: "cancelled" as RunStatus, errorType: "cancelled" as RunErrorType, message: "cancelled", retryable: false, countsAsAttempt: false, quiet: true });
      }
      // One bounded, best-effort cancel for a runtime a killed worker left: for the stop, and for an ending that holds and ends it.
      if (e.delivered && (stopped || e.cancelOnEnd)) {
        await within((async () => this.opts.adapterFor(e.provider).cancel(run.id))(), this.opts.resultTimeoutMs ?? 15_000, "cancel").catch(() => undefined);
      }
      delete e.claim;
      await advance("record");
    }
    if (e.step === "record") {
      if (e.status !== "succeeded") {
        await store.recordError(run.id, e.errorType!, e.message, e.retryable, e.countsAsAttempt);
        if (!e.quiet && (e.errorType === "budget_exceeded" || e.errorType === "policy_denied")) {
          if (e.errorType === "budget_exceeded") await store.pauseProject(run.projectId);
          e.cardId = await store.raiseCard({
            projectId: run.projectId,
            action: e.errorType === "budget_exceeded" ? "raise-budget" : "review-policy-denial",
            target: `run:${run.id}`,
            reason: e.message,
            costUsd: e.reservationId ? e.totalUsd : e.reserveUsd ?? 0,
          });
        }
      }
      await advance("event");
    }
    if (e.step === "event") {
      const last = await store.lastEvent(run.id);
      const emitted = last !== null && last.seq > e.seqBefore && (last.type === "done" || last.type === "error");
      if (!emitted) {
        if (e.status === "succeeded") await emit("done", { status: e.status, costUsd: e.usd, costEstimated: e.costEstimated, turns: state.turn, countsAsAttempt: false });
        else await emit("error", { status: e.status, type: e.errorType, message: e.message, retryable: e.retryable, countsAsAttempt: e.countsAsAttempt, costUsd: e.usd, costEstimated: e.costEstimated, ...(e.cardId ? { cardId: e.cardId } : {}) });
      }
      await advance("finish");
    }
    if (e.step === "finish") {
      await store.finishRun(run.id, e.status, state.turn, e.status === "succeeded" ? undefined : `${e.errorType}:${e.message}`);
      await advance("done");
    }
    return {
      runId: run.id, status: e.status, errorType: e.errorType, retryable: e.retryable, countsAsAttempt: e.countsAsAttempt, costUsd: e.usd,
      costEstimated: e.costEstimated, turns: state.turn, lastSeq: seqNow(), ...(e.cardId ? { cardId: e.cardId } : {}),
    };
  }

  private async settle(reservationId: string | null, usd: number, tokens: number): Promise<void> {
    if (!reservationId) return;
    try {
      if (usd <= 0 && tokens <= 0) await this.opts.policy.release(reservationId);
      else await this.opts.policy.reconcile(reservationId, usd, Math.ceil(tokens));
    } catch (e) {
      // A repeated settle after a crash: the reservation is already closed. Anything else is real.
      if (!/reservation-not-open/.test((e as Error)?.message ?? "")) throw e;
    }
  }
}
