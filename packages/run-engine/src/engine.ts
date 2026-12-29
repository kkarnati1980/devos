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
  /** How often a running run asks the store whether it was stopped from outside (ms, default 2 s; M1.5 AT16). */
  stopPollMs?: number;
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

/** A plain error of the adapter's own, told apart from one of the store's (rule 15). */
class AdapterError extends Error {
  constructor(readonly original: unknown) {
    super("adapter-error");
  }
}
const ofAdapter = async <T>(call: () => Promise<T>): Promise<T> => {
  try {
    return await call(); // made in here, so a call that throws at once counts as one that rejects
  } catch (e) {
    throw e instanceof RunFailure ? e : new AdapterError(e);
  }
};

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

/** How many cancels, in all, the end of a run sends to a started runtime that no cancel has stopped (rule 15). */
const FINAL_CANCEL_TRIES = 3;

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
  private readonly active = new Map<string, { adapter: RunAdapter; reason: "cancelled" | "limit" | null; unstopped: boolean; failed: boolean; up: boolean; owed: boolean }>();

  constructor(private readonly opts: RunEngineOptions) {
    this.now = opts.now ?? Date.now;
  }

  /** Cancel a running run. The adapter stops its runtime within 10 s; the run ends `cancelled`, unless a limit came first (it keeps that ending). Rejects within `resultTimeoutMs` when the adapter does not answer. */
  cancel(runId: string): Promise<boolean> {
    return this.sendCancel(runId, true);
  }

  /**
   * `direct`: asked for by a caller, not by the stop watch. Design note "A cancel is kept until it works" (PR537-r3, r4):
   * a caller's cancel is owed to the run from then on: the watch sends it again, with backoff, until one has worked on the
   * runtime that is up, whatever the row says; one sent while the runtime was starting is sent again once it is up.
   */
  private async sendCancel(runId: string, direct: boolean): Promise<boolean> {
    const a = this.active.get(runId);
    if (!a) return false;
    if (direct) a.owed = true;
    a.reason ??= "cancelled"; // a limit that came first keeps its ending (behaviour 14, PR537-r1)
    // Not stopped until a cancel has worked: one that failed, hangs or is still on its way when the run ends is not a stop,
    // and execute then sends one more (rule 15).
    a.unstopped = true;
    a.failed = a.up; // only a cancel sent to a runtime that was up counts as an earlier one that failed
    const up = a.up; // one that worked while the runtime was still starting may have found nothing to stop
    await within((async () => a.adapter.cancel(runId))(), this.opts.resultTimeoutMs ?? 15_000, "cancel");
    a.unstopped = !up;
    a.failed = false;
    return true;
  }

  /**
   * M1.5 AT16: another process (Archive, in the API) stops a run by ending its row, so a running run asks the store every
   * `stopPollMs` and then cancels itself. A failed read or a failed cancel is tried again, less and less often (ADR-0011 rule 9); a run that is
   * already ending on a limit is left to it. The returned function ends the watch.
   */
  private watchStop(runId: string, slot: { reason: "cancelled" | "limit" | null; unstopped: boolean; failed: boolean; up: boolean; owed: boolean }): () => void {
    const ms = this.opts.stopPollMs ?? 2_000;
    let over = false;
    let fails = 0; // in a row
    let seen = false; // the watch has seen the stop: owed from then on, like a caller's cancel (PR540-r1)
    let timer: NodeJS.Timeout;
    const tick = async (): Promise<void> => {
      try {
        // A caller's cancel that has not worked on the runtime that is up is owed, whatever the row says (PR537-r4).
        const owed = (slot.owed || seen) && slot.unstopped && slot.up;
        if ((owed || (await this.opts.store.isRunStopped(runId))) && !over && slot.reason !== "limit") {
          // One sent while the runtime was still starting may have found nothing to stop, so it is not the last one.
          const up = slot.up;
          // Codex PR540-r1: a stop the watch has seen is owed from then on, also while the runtime is starting: if the row is restored
          // before the next poll, the cancel is still sent again, at the next poll, until one has worked on the runtime that is up.
          seen = true;
          await this.sendCancel(runId, false);
          if (up) return;
        }
        fails = 0;
      } catch {
        fails += 1; // the next tick asks again
      }
      // After the n-th failure in a row the wait doubles from `ms` up to 16 times it, plus up to as much again at random.
      if (!over) timer = setTimeout(() => void tick(), fails === 0 ? ms : ms * 2 ** Math.min(fails - 1, 4) * (1 + Math.random()));
    };
    timer = setTimeout(() => void tick(), ms);
    return () => {
      over = true;
      clearTimeout(timer);
    };
  }

  /** The last read of the row before an ending is recorded: a failed read is tried again with backoff and jitter (ADR-0011 rule 9), at most 4 times in all. */
  private async readStopped(runId: string): Promise<boolean> {
    const ms = this.opts.stopPollMs ?? 2_000;
    for (let i = 0; ; i++) {
      try {
        return await this.opts.store.isRunStopped(runId);
      } catch (e) {
        if (i >= 3) throw e;
        await new Promise((r) => setTimeout(r, ms * 2 ** i * (1 + Math.random())));
      }
    }
  }

  async execute(input: RunInput): Promise<RunOutcome> {
    const { store, policy } = this.opts;
    const run = await store.loadRun(input.runId);
    if (!run) throw new RunFailure("missing_input", "run-not-found", false);
    const base = { runId: run.id, retryable: false, countsAsAttempt: false, costEstimated: false };

    const cp = await store.latestCheckpoint(run.id);
    let seq = await store.lastEventSeq(run.id);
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

    const endStopped = async (): Promise<RunOutcome> => {
      const ending: Ending = {
        step: "record", status: "cancelled", errorType: "cancelled", message: "cancelled", retryable: false, countsAsAttempt: false,
        reservationId: null, usd: 0, tokens: 0, usage: ZERO_USAGE, costEstimated: false, provider: input.provider, totalUsd: state.costUsd, seqBefore: seq,
      };
      state.state.ending = ending;
      await checkpoint();
      return this.finalize(run, state, ending, emit, checkpoint, () => seq);
    };
    // ---- stopped from outside before this execute (M1.5 AT16): never start, and end a runtime a killed worker left ----
    if (await store.isRunStopped(run.id)) {
      if (seq > 0) await within((async () => this.opts.adapterFor(input.provider).cancel(run.id))(), this.opts.resultTimeoutMs ?? 15_000, "cancel").catch(() => undefined);
      return endStopped();
    }

    if (await store.isProjectPaused(run.projectId)) {
      if (retried) {
        // A retry that meets a paused project would leave the run row at the failure it just
        // dropped, with no ending. End it as the budget stop it is (M1.5 rule 1a), without a
        // second pause or card, so every run row that left `queued` has a terminal ending.
        const ending: Ending = {
          step: "record", status: "limit_hit", errorType: "budget_exceeded", message: "project-paused", retryable: false, countsAsAttempt: false,
          reservationId: null, usd: 0, tokens: 0, usage: ZERO_USAGE, costEstimated: false, provider: input.provider, totalUsd: state.costUsd, seqBefore: seq, quiet: true,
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
    const slot = { adapter, reason: null as "cancelled" | "limit" | null, unstopped: false, failed: false, up: false, owed: false }; // `owed`: a caller asked for a cancel (design note "A cancel is kept until it works"). `failed`: a cancel sent to the started runtime has not worked
    this.active.set(run.id, slot);
    const endWatch = this.watchStop(run.id, slot);
    // Bounded, and never the run's own failure (M1.5 AT17): a cancel that fails must not turn a limit into a retried error.
    // Resolves whether the cancel succeeded: the event loop never waits on for a runtime it could not stop.
    const cancelRuntime = (): Promise<boolean> =>
      within((async () => adapter.cancel(run.id))(), this.opts.resultTimeoutMs ?? 15_000, "cancel").then(() => true, () => false).then((ok) => {
        slot.unstopped = slot.failed = !ok;
        return ok;
      });
    let startCalled = false;
    let endCancels = 0; // cancels the failure path sent to a started runtime; they count towards FINAL_CANCEL_TRIES
    const started = this.now();
    const deadline = started + run.maxSeconds * 1000;
    let limit: RunErrorType | null = null;
    let streamError: { type: RunErrorType; message: string } | null = null;
    let runTokens = 0;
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
      // The last read before the runtime starts: the started event can take as long as a stop needs to commit, and the next
      // tick of the watch may be seconds away (PR521-r1). A read that fails starts nothing: the queue tries the run again.
      if (slot.reason === null && (await store.isRunStopped(run.id))) slot.reason = "cancelled";
      // A cancel that came before the start ends the run here: an adapter need not remember it.
      if (slot.reason === "cancelled") throw new RunFailure("cancelled", "cancelled-before-start", false);
      // Codex PR540-r1: a slow stop read may have used up max_seconds; nothing starts after the deadline (behaviour 6).
      if (this.now() >= deadline) throw new Timeout("start", true);
      startCalled = true;
      await withinDeadline(ofAdapter(() => adapter.start(task, envelope)), this.opts.startTimeoutMs ?? 30_000, left(), "start");
      slot.up = true;
      // A caller's cancel sent while the runtime was starting may have found nothing to stop, and the watch sends another only
      // for a stopped row: send it again now (behaviour 14, PR537-r3). One that fails ends the run here, cancelled.
      if (slot.owed && slot.unstopped && !(await cancelRuntime())) throw new RunFailure("cancelled", "cancelled-during-start", false);

      const it = await ofAdapter(async () => { const i = adapter.events()[Symbol.asyncIterator](); return { next: () => i.next() }; });
      for (;;) {
        const wait = Math.min(this.opts.idleTimeoutMs ?? 600_000, Math.max(1, deadline - this.now()));
        let step: IteratorResult<AdapterEvent>;
        try {
          step = await within(ofAdapter(() => it.next()), wait, "idle");
        } catch (e) {
          if (!(e instanceof Timeout)) throw e;
          limit = "timeout";
          slot.reason ??= "limit";
          await cancelRuntime();
          break;
        }
        if (step.done) {
          if (this.now() > deadline && !limit) {
            limit = "timeout";
            slot.reason ??= "limit";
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
            slot.reason ??= "limit";
            if (!(await cancelRuntime())) break;
          }
        }
        if (this.now() > deadline && !limit) {
          limit = "timeout";
          slot.reason ??= "limit";
          if (!(await cancelRuntime())) break;
        }
      }
      result = await (limit ? within(ofAdapter(() => adapter.result()), this.opts.resultTimeoutMs ?? 15_000, "result") : withinDeadline(ofAdapter(() => adapter.result()), this.opts.resultTimeoutMs ?? 15_000, left(), "result")).catch(
        async (e) => {
          if (!(e instanceof Timeout) || limit || !(e.deadlineCap || this.now() >= deadline)) throw e;
          limit = "timeout"; // max_seconds ran out while waiting for the result
          slot.reason ??= "limit";
          await cancelRuntime();
          return within(ofAdapter(() => adapter.result()), this.opts.resultTimeoutMs ?? 15_000, "result");
        },
      );
      if (this.now() > deadline && !limit) {
        limit = "timeout";
        slot.reason ??= "limit";
      }
    } catch (thrown) {
      const e = thrown instanceof AdapterError ? thrown.original : thrown;
      streamError = e instanceof RunFailure ? { type: e.type, message: e.message } : e instanceof Timeout ? { type: "timeout", message: `adapter-${e.message}-timeout` } : { type: "internal", message: "engine-error" };
      if (e instanceof Timeout && (e.deadlineCap || this.now() >= deadline) && !limit) {
        limit = "timeout"; // the run's max_seconds, not just an adapter call, ran out
        slot.reason ??= "limit";
      }
      // Only a runtime this attempt started can need stopping. A cancel for one never started (the last read before the
      // start failed) would make the launcher refuse the queue's retry of the run (PR537-r1).
      if (startCalled && !(e instanceof RunFailure && e.type === "sandbox_error")) {
        endCancels += 1;
        await cancelRuntime();
      }
      // An adapter that was never started has no result to wait for.
      result = startCalled ? await within((async () => adapter.result())(), this.opts.resultTimeoutMs ?? 15_000, "result").catch(() => null) : null;
      // Rule 15: a run already ending on a limit or a cancel keeps that ending when its runtime cannot be reached. It was
      // cancelled once more just above. Thrown on, the queue would run and pay for the whole run again.
      const known = thrown instanceof AdapterError && slot.reason !== null;
      if (streamError.type === "internal" && !(e instanceof RunFailure) && !known) {
        // The store failed mid-run (the worker is as good as dead): settle the money, then rethrow so
        // the queue retries and the next execute resumes from the last checkpoint.
        const crashTokens = Math.max(runTokens, usageTokens(result?.usage));
        const crashUsd = failClosedUsd(result, crashTokens, reserveUsd);
        await this.bestEffortSettle(run, state, reservationId, crashUsd, crashTokens, result?.usage ?? ZERO_USAGE, input.provider, checkpoint);
        this.active.delete(run.id);
        throw e;
      }
    } finally {
      endWatch();
      // Rule 15: no cancel has worked, whatever the runtime then reported: send it again until one works, at most
      // FINAL_CANCEL_TRIES in all (counting the ones the failure path sent above), with backoff and jitter (ADR-0011 rule 9; a cancel is safe to
      // repeat). Codex PR540-r2: one rejected or timed-out try is not the last.
      if (startCalled && slot.unstopped) {
        const ms = this.opts.stopPollMs ?? 2_000;
        for (let i = endCancels; i < FINAL_CANCEL_TRIES; i++) {
          if (i > 0) await new Promise((r) => setTimeout(r, ms * 2 ** (i - 1) * (1 + Math.random())));
          if (await cancelRuntime()) break;
        }
      }
      this.active.delete(run.id);
    }
    // A stop since the last tick: the outcome agrees with the row. A read that keeps failing is a store error: the money is
    // settled and the error reaches the queue, so no ending is recorded over a stop it could not see (PR537-r1).
    if (!slot.reason) {
      let stopped: boolean;
      try {
        stopped = await this.readStopped(run.id);
      } catch (e) {
        const crashTokens = Math.max(runTokens, usageTokens(result?.usage));
        await this.bestEffortSettle(run, state, reservationId, failClosedUsd(result, crashTokens, reserveUsd), crashTokens, result?.usage ?? ZERO_USAGE, input.provider, checkpoint);
        throw e;
      }
      if (stopped) slot.reason = "cancelled";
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
