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
  /**
   * Required, so no ending can leave it out: null = this attempt called the start (c3-a-2's), or the row is already claimed.
   * Otherwise the ending is one before the start and only `beforeStart` builds it: the record step first ends the row
   * (`finishOpenRun`), then reads the stop. `delivered`: a killed worker may have left a runtime. `cancelOnEnd`: this ending ends it.
   */
  claim: { delivered: boolean; cancelOnEnd: boolean } | null;
  /** Persisted with the ending: it was built before this attempt started a runtime, so a stop is read again before its side effects. */
  pre?: boolean;
  /** Persisted: a runtime a killed worker left was not cancelled by the claim step, so a stop read later owes it one cancel. */
  cancelOwed?: boolean;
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

/**
 * Design note "One stop, one sender" (M3.1.md, DEVOS-290): at most this many cancels, in all, reach a started runtime before
 * the end of a run gives up on it (rule 15). Every cancel sent to it counts, whoever asked: a caller, the stop watch, a limit
 * or the failure path. While the run runs, the watch may go on past it (rule 14); the end of the run never does.
 */
const FINAL_CANCEL_TRIES = 3;
/** The wait before any cancel after the first to a runtime that is up (in `send`, whichever path asks): it doubles with each cancel already sent, up to 4 times this, plus up to as much again at random. Not `stopPollMs`: the end of a run is bounded by `resultTimeoutMs` per wait (AT18). */
const END_CANCEL_BACKOFF_MS = 150;

/**
 * One run's stop, as one record (design note "One stop, one sender"). `owed`: the runtime must be stopped, whoever decided
 * it (a caller, the watch, a limit, the failure path); it never goes back to false, whatever the row says later. `up`: the
 * start has returned or failed, so a runtime may run; a cancel sent before that may find nothing to stop and proves nothing.
 * `stopped`: a cancel sent while `up` worked. `starting`: this attempt has called the start; before that no runtime of its own
 * exists, so the watch sends nothing (the read right before the start sees the stop, PR537-r1). `ending`: the run has left its
 * stream; from then on the watch sends nothing, and a late limit, the failure path and the end send only while fewer than
 * FINAL_CANCEL_TRIES cancels have reached the runtime.
 * `asked`: a caller's cancel is among the owed stops; only that one is sent the moment the start returns (one the watch
 * saw waits for its next tick, so the turns up to the stop are read and charged, AT16). `tries`: cancels sent while `up`. `inflight`: the one cancel on its way; a
 * second asker waits for it instead of sending another.
 */
type StopSlot = {
  adapter: RunAdapter;
  reason: "cancelled" | "limit" | null;
  owed: boolean;
  starting: boolean;
  ending: boolean;
  asked: boolean;
  up: boolean;
  stopped: boolean;
  tries: number;
  inflight: Promise<void> | null;
  /** A cancel already went before this attempt called the start: one in all, whoever sends it (Codex PR544-r2). */
  early: boolean;
};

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
  private readonly active = new Map<string, StopSlot>();

  constructor(private readonly opts: RunEngineOptions) {
    this.now = opts.now ?? Date.now;
  }

  /** Cancel a running run. The adapter stops its runtime within 10 s; the run ends `cancelled`, unless a limit came first (it keeps that ending). Rejects within `resultTimeoutMs` (plus the wait between cancels, at most 1.2 s) when the adapter does not answer, and with `cancel-tries-spent` when the run is ending and 3 cancels have already reached its runtime; the stop stays owed and the engine sends it again while it may. */
  async cancel(runId: string): Promise<boolean> {
    const a = this.active.get(runId);
    if (!a) return false;
    a.reason ??= "cancelled"; // a limit that came first keeps its ending (behaviour 14, PR537-r1)
    a.owed = a.asked = true;
    await this.send(runId, a);
    return true;
  }

  /**
   * The only place a cancel reaches the run's runtime (design note "One stop, one sender"). Bounded by `resultTimeoutMs`.
   * While one is on its way, the next asker waits for it. One sent while `up` counts towards FINAL_CANCEL_TRIES and, when
   * it works, stops the run's runtime for good.
   */
  private send(runId: string, a: StopSlot): Promise<void> {
    if (a.inflight) return a.inflight;
    const up = a.up;
    // Codex PR542-r2: the bound and the pacing are kept here, at the one sender, not by its callers. A stop already made is
    // not sent again; once the run is ending, nothing is sent past FINAL_CANCEL_TRIES, whoever asks (a caller included).
    if (up && a.stopped) return Promise.resolve();
    if (up && a.ending && a.tries >= FINAL_CANCEL_TRIES) return Promise.reject(new Error("cancel-tries-spent"));
    // Before the start no runtime of this attempt exists; one bounded cancel goes for a runtime a killed worker left, and
    // a second asker (a caller, or the engine's own check) sends nothing more (M1.5 behaviour 14, Codex PR544-r2).
    if (!up && !a.starting) {
      if (a.early) return Promise.resolve();
      a.early = true;
    }
    const before = up ? a.tries : 0; // cancels already sent to the runtime that is up
    if (up) a.tries += 1;
    const p = (async () => {
      // Every cancel after the first to a runtime that is up waits first: 150 ms doubling up to 600 ms, plus up to as much again
      // at random (ADR-0011 rule 9), whichever path sends it.
      if (before > 0) await new Promise((r) => setTimeout(r, END_CANCEL_BACKOFF_MS * 2 ** Math.min(before - 1, 2) * (1 + Math.random())));
      await within((async () => a.adapter.cancel(runId))(), this.opts.resultTimeoutMs ?? 15_000, "cancel");
      if (up) a.stopped = true;
    })();
    a.inflight = p.finally(() => {
      a.inflight = null;
    });
    return a.inflight;
  }

  /** `send`, as a yes or no: never the run's own failure (M1.5 AT18). */
  private attempt(runId: string, a: StopSlot): Promise<boolean> {
    return this.send(runId, a).then(() => true, () => false);
  }

  /**
   * A stop owed to a runtime that is up, sent once more: after a cancel still on its way has answered, and only if none has
   * worked. Used when the start returns (one sent while it started may have found nothing to stop).
   */
  private async deliver(runId: string, a: StopSlot): Promise<boolean> {
    if (a.inflight) await a.inflight.catch(() => undefined);
    return a.stopped || (await this.attempt(runId, a));
  }

  /**
   * M1.5 AT16: another process (Archive, in the API) stops a run by ending its row, so a running run asks the store every
   * `stopPollMs`. A stop it sees is owed from then on (one record, `owed`), and while one is owed and no cancel has worked
   * on the runtime that is up, the watch sends it again at each tick, whatever origin the stop had (a caller, a limit, the
   * row). A failed read or a failed cancel is tried again, less and less often (ADR-0011 rule 9). The returned function ends the watch.
   */
  private watchStop(runId: string, slot: StopSlot): () => void {
    const ms = this.opts.stopPollMs ?? 2_000;
    let over = false;
    let fails = 0; // in a row
    let timer: NodeJS.Timeout;
    const tick = async (): Promise<void> => {
      try {
        const seen = !slot.owed && (await this.opts.store.isRunStopped(runId));
        if (over) return; // a read still on its way when the watch ended decides nothing: the end's own last read does
        if (seen) {
          slot.reason ??= "cancelled";
          slot.owed = true;
        }
        if (slot.owed && slot.starting && !slot.ending && !slot.stopped && !over) {
          await this.send(runId, slot);
          if (slot.stopped) return; // a cancel worked on the runtime that is up: nothing is left to watch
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

    // Codex PR582-r3: the adapter is made in the run body below, where main makes it, after every ending before the start,
    // so a factory that refuses (an unavailable provider) cannot turn a stopped, paused or denied run's ending into a thrown
    // error. The slot enters `active` only after that; the getter just holds the one adapter. `finalize`'s cancel for a
    // runtime a killed worker left makes its own inside its catch.
    let made: RunAdapter | null = null;
    const adapterFor = this.opts.adapterFor;
    const slot: StopSlot = { get adapter() { return (made ??= adapterFor(input.provider)); }, reason: null, owed: false, starting: false, ending: false, asked: false, up: false, stopped: false, tries: 0, inflight: null, early: false };
    // Every ending recorded before this attempt starts a runtime is built here, a stop included (design note "One way to end before the start").
    const beforeStart = (o: Pick<Ending, "status" | "errorType" | "message"> & Partial<Ending>, keepRuntime = false, sent = false): Ending => ({
      step: "record", retryable: false, countsAsAttempt: false, reservationId: null, usd: 0, tokens: 0, usage: ZERO_USAGE, costEstimated: false,
      provider: input.provider, totalUsd: state.costUsd, seqBefore: seq, ...o, claim: { delivered: delivered && !sent, cancelOnEnd: !keepRuntime }, pre: true,
    });
    const endNow = async (ending: Ending): Promise<RunOutcome> => {
      state.state.ending = ending;
      await checkpoint();
      return this.finalize(run, state, ending, emit, checkpoint, () => seq);
    };
    const endStopped = () => endNow(beforeStart({ status: "cancelled", errorType: "cancelled", message: "cancelled" }));
    // ---- stopped from outside before this execute (M1.5 AT16): never start, and end a runtime a killed worker left ----
    if (await store.isRunStopped(run.id)) return endStopped();

    if (await store.isProjectPaused(run.projectId)) {
      if (retried) {
        // A retry that meets a paused project would leave the run row at the failure it just
        // dropped, with no ending. End it as the budget stop it is (M1.5 rule 1a), without a
        // second pause or card, so every run row that left `queued` has a terminal ending.
        return endNow(beforeStart({ status: "limit_hit", errorType: "budget_exceeded", message: "project-paused", quiet: true }));
      }
      // `paused` ends nothing, so a stop that came first must not be answered with it.
      if (await store.isRunStopped(run.id)) return endStopped();
      return { ...base, status: "paused", errorType: "budget_exceeded", costUsd: 0, turns: state.turn, lastSeq: seq };
    }

    // ---- a resumed run that already used its turns: end it, never start the runtime again ----
    if (state.turn >= run.maxTurns) {
      return endNow(beforeStart({ status: "limit_hit", errorType: "internal", message: "max-turns" }));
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
      return endNow(beforeStart({ status: type === "budget_exceeded" ? "limit_hit" : "failed", errorType: type, message: reason, reserveUsd }, type === "policy_denied"));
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
    const adapter = slot.adapter; // made here, where main made it: after every ending before the start
    this.active.set(run.id, slot);
    const endWatch = this.watchStop(run.id, slot);
    // A limit's cancel: the stop is owed from then on; bounded, and never the run's own failure (M1.5 AT18). The event loop
    // leaves after it, whether it worked or not; the end of the run sends it again if it did not.
    // Design note "An ending is decided once, and everything it owes follows from it" (Codex PR582-r1/r2): every place that
    // finds a limit or a stop for this running attempt goes through `owe`, so the reason and the owed cancel are never set
    // apart; `drainStop` then sends what is owed. A reason already fixed (a limit before a cancel, or the reverse) is kept.
    const owe = (reason: "limit" | "cancelled"): void => {
      slot.reason ??= reason;
      slot.owed = true;
    };
    const stopForLimit = (): Promise<boolean> => {
      owe("limit");
      return slot.tries < FINAL_CANCEL_TRIES ? this.attempt(run.id, slot) : Promise.resolve(false);
    };
    let startCalled = false;
    // Rule 15, design note "One stop, one sender": a stop that is owed and that no cancel has made on the runtime is sent
    // again, whatever the runtime then reported, until one works or FINAL_CANCEL_TRIES have been sent to it in all (every
    // path's count). One still on its way is waited for first. Backoff and jitter (ADR-0011 rule 9; a cancel is safe to repeat).
    const drainStop = async (): Promise<void> => {
      if (!startCalled || !slot.owed) return;
      slot.up = true;
      // The wait between cancels and the bound are `send`'s own (PR542-r2), so a caller's cancel during that wait joins it.
      for (;;) {
        if (slot.inflight) await slot.inflight.catch(() => undefined);
        if (slot.stopped || slot.tries >= FINAL_CANCEL_TRIES) return;
        await this.attempt(run.id, slot);
      }
    };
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
    // Codex PR582-r1: a stream the engine leaves before its end is closed (`return()`), so an adapter that settles its result
    // in its generator's cleanup (ProbeAdapter) still reports its real cost (rule 7). Closing reads no further turn. Bounded
    // and at most once; a close that fails or does not answer changes nothing else.
    let closeStream: () => Promise<void> = async () => {};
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
      // Codex PR540-r1: a slow stop read may have used up max_seconds; nothing starts after the deadline (behaviour 6).
      if (this.now() >= deadline) throw new Timeout("start", true);
      startCalled = slot.starting = true;
      await withinDeadline(ofAdapter(() => adapter.start(task, envelope)), this.opts.startTimeoutMs ?? 30_000, left(), "start");
      slot.up = true;
      // A caller's cancel sent while the runtime was starting may have found nothing to stop: send it now (behaviour 14,
      // PR537-r3). One that fails ends the run here; the end of the run sends it again. A stop the watch saw is owed too and
      // goes at its next tick, or at the end of the run if the stream fails first (PR540-r2).
      if (slot.asked && !(await this.deliver(run.id, slot))) throw new RunFailure("cancelled", "cancelled-during-start", false);

      const it = await ofAdapter(async () => {
        const i = adapter.events()[Symbol.asyncIterator]();
        return { next: () => i.next(), close: () => (typeof i.return === "function" ? i.return() : undefined) };
      });
      let open = true;
      closeStream = async () => {
        if (!open) return;
        open = false;
        await within(Promise.resolve().then(() => it.close()), this.opts.resultTimeoutMs ?? 15_000, "close").catch(() => undefined);
      };
      for (;;) {
        const wait = Math.min(this.opts.idleTimeoutMs ?? 600_000, Math.max(1, deadline - this.now()));
        let step: IteratorResult<AdapterEvent>;
        try {
          step = await within(ofAdapter(() => it.next()), wait, "idle");
        } catch (e) {
          if (!(e instanceof Timeout)) throw e;
          limit = "timeout";
          await stopForLimit();
          break;
        }
        if (step.done) {
          open = false; // the adapter ended its stream: nothing to close
          if (this.now() > deadline && !limit) {
            limit = "timeout";
            owe("limit"); // Codex PR582-r2: a limit found at the stream's end is owed its cancel too (drainStop sends it)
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
            // AT18, Codex PR542-r2: no further turn is read, whether the cancel worked or not (an adapter's queue can still
            // hold buffered turns after its end).
            await stopForLimit();
            break;
          }
        }
        if (this.now() > deadline && !limit) {
          limit = "timeout";
          await stopForLimit();
          break; // nothing is read past max_seconds either
        }
      }
      slot.ending = true; // the stream is left: from here only the failure path and the end send, within FINAL_CANCEL_TRIES (PR542-r1)
      await closeStream();
      result = await (limit ? within(ofAdapter(() => adapter.result()), this.opts.resultTimeoutMs ?? 15_000, "result") : withinDeadline(ofAdapter(() => adapter.result()), this.opts.resultTimeoutMs ?? 15_000, left(), "result")).catch(
        async (e) => {
          if (!(e instanceof Timeout) || limit || !(e.deadlineCap || this.now() >= deadline)) throw e;
          limit = "timeout"; // max_seconds ran out while waiting for the result
          await stopForLimit();
          return within(ofAdapter(() => adapter.result()), this.opts.resultTimeoutMs ?? 15_000, "result");
        },
      );
      if (this.now() > deadline && !limit) {
        limit = "timeout";
        owe("limit"); // Codex PR582-r2: a limit found after the result, as above
      }
    } catch (thrown) {
      const e = thrown instanceof AdapterError ? thrown.original : thrown;
      streamError = e instanceof RunFailure ? { type: e.type, message: e.message } : e instanceof Timeout ? { type: "timeout", message: `adapter-${e.message}-timeout` } : { type: "internal", message: "engine-error" };
      // Design note "An ending is decided once", rule (3): the store's own error (not the adapter's) always goes to the
      // queue, so its ending is fixed here, before the first await: a caller's cancel() from now on answers false instead of
      // being accepted and then thrown over (pre-review of PR582 r3, the same class as Codex PR582-r2-b).
      if (!(thrown instanceof AdapterError) && !(e instanceof RunFailure) && streamError.type === "internal") this.active.delete(run.id);
      // Codex PR583-r1, design note rule (1): the deadline is read for every adapter error, not only a Timeout. An adapter
      // call that rejects after max_seconds (a plain error before the deadline timer fired) is the run's limit, ended once
      // as limit_hit, never an adapter error the queue would run and pay for again (behaviour 6, AT16a). The same holds for
      // a typed failure the adapter threw (a provider_error is retryable), except a sandbox_error, whose runtime is gone; the
      // engine's own RunFailures here are cancels, which keep their ending. The store's own error keeps going to the queue:
      // its ending was fixed above.
      const pastDeadline = this.now() >= deadline;
      const ofTheAdapter = thrown instanceof AdapterError || (e instanceof RunFailure && e.type !== "sandbox_error" && e.type !== "cancelled");
      if (!limit && ((e instanceof Timeout && (e.deadlineCap || pastDeadline)) || (ofTheAdapter && pastDeadline))) {
        limit = "timeout"; // the run's max_seconds, not just an adapter call, ran out
        owe("limit"); // neither error is a sandbox_error, so the cancel below is owed in any case once the start was called
      }
      // Only a runtime this attempt started can need stopping. A cancel for one never started (the last read before the
      // start failed) would make the launcher refuse the queue's retry of the run (PR537-r1).
      // A start that failed or never answered may still have left a runtime: from here on it counts as up.
      if (startCalled) slot.up = true;
      slot.ending = true;
      if (startCalled && !(e instanceof RunFailure && e.type === "sandbox_error")) {
        slot.owed = true; // the run is ending, so its runtime must stop
        if (!slot.stopped && slot.tries < FINAL_CANCEL_TRIES) await this.attempt(run.id, slot);
      }
      await closeStream(); // a stream left by a failure is closed too, before its result is waited for
      // An adapter that was never started has no result to wait for.
      result = startCalled ? await within((async () => adapter.result())(), this.opts.resultTimeoutMs ?? 15_000, "result").catch(() => null) : null;
      // Rule 15: a run already ending on a limit or a cancel keeps that ending when its runtime cannot be reached. It was
      // cancelled once more just above. Thrown on, the queue would run and pay for the whole run again.
      // Codex PR542-r3: the adapter failed, not the store, so the row is read before the error goes on. A stop committed
      // since the last tick is that run's ending (AT16), not an engine error the queue would deliver again.
      if (thrown instanceof AdapterError && startCalled && slot.reason === null && (await this.readStopped(run.id).catch(() => false))) {
        owe("cancelled");
      }
      // Codex PR582-r1: `known` is read after the last await, so a cancel() that came during the read above is this run's
      // ending too (behaviour 15, AT16a), not an adapter error the queue would run again.
      const known = thrown instanceof AdapterError && slot.reason !== null;
      if (streamError.type === "internal" && !(e instanceof RunFailure) && !known) {
        // The store failed mid-run (the worker is as good as dead): settle the money, then rethrow so
        // the queue retries and the next execute resumes from the last checkpoint.
        const crashTokens = Math.max(runTokens, usageTokens(result?.usage));
        const crashUsd = failClosedUsd(result, crashTokens, reserveUsd);
        // Codex PR582-r2, design note "A cancel is taken only while it can still change the ending": from here the ending
        // is decided (the error goes to the queue), so the run leaves `active` before the next await and a caller's
        // cancel() answers false instead of being accepted and then ignored.
        this.active.delete(run.id);
        await this.bestEffortSettle(run, state, reservationId, crashUsd, crashTokens, result?.usage ?? ZERO_USAGE, input.provider, checkpoint);
        throw e;
      }
    } finally {
      endWatch();
      // Rule 15, design note "One stop, one sender": a stop that is owed and that no cancel has made on the runtime is sent
      // again, whatever the runtime then reported, until one works or FINAL_CANCEL_TRIES have been sent to it in all (every
      // path's count). One still on its way is waited for first. Backoff and jitter (ADR-0011 rule 9; a cancel is safe to repeat).
      slot.ending = true;
      await drainStop();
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
      if (stopped) {
        // Codex PR542-r1: a stop first seen by this last read still reaches a runtime this attempt started.
        owe("cancelled");
        await drainStop();
      }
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
    const ending: Ending = startCalled
      ? { step: "settle", status, errorType, message, retryable, countsAsAttempt, reservationId, usd: costUsd, tokens: Math.ceil(tokensUsed), usage, costEstimated, provider: input.provider, totalUsd: state.costUsd, seqBefore: seq, claim: null }
      : beforeStart({ step: "settle", status, errorType, message, reservationId }, false, slot.early);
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
      // Design note "Only a stop ends the row early" (DEADLOCKS, DEVOS-302 v4): `finishOpenRun` commits the row, so a crash
      // between it and the final `finishRun` would leave an ended row whose task still runs, which no sweep lists (Codex PR547-r3).
      // Only an ending that is already a stop (a row Archive ended, which the stale sweep recovers) ends the row first. A
      // `failed` or `limit_hit` ending keeps the old order: the row stays open until `finishRun`, which never overwrites `cancelled`.
      if (e.status === "cancelled") await store.finishOpenRun(run.id, e.status, state.turn, `${e.errorType}:${e.message}`);
      // Always read after the write: Archive writes the stage before its second cancel, so an open row alone proves no stop.
      const stopped = e.status === "cancelled" || await store.isRunStopped(run.id);
      if (stopped && e.status !== "cancelled") await store.finishOpenRun(run.id, "cancelled", state.turn, "cancelled:cancelled");
      if (stopped) {
        Object.assign(e, { status: "cancelled" as RunStatus, errorType: "cancelled" as RunErrorType, message: "cancelled", retryable: false, countsAsAttempt: false, quiet: true });
      }
      // One bounded, best-effort cancel for a runtime a killed worker left: for the stop, and for an ending that holds and ends it.
      const cancelSent = e.claim.delivered && (stopped || e.claim.cancelOnEnd);
      if (cancelSent) {
        await within((async () => this.opts.adapterFor(e.provider).cancel(run.id))(), this.opts.resultTimeoutMs ?? 15_000, "cancel").catch(() => undefined);
      }
      e.cancelOwed = e.claim.delivered && !cancelSent;
      e.claim = null;
      await advance("record");
    }
    if (e.step === "record" && e.pre && e.status !== "cancelled" && !e.claim) {
      // Design note "Only a stop ends the row early" (Opus pre-review r1, M1.5 behaviour 14): the row of a failed or limit_hit ending is
      // still open here, so a stop can have come after the claim read, during the adapter cancel, or before a redelivered execute. It is read
      // again on every entry to the record step, right before the error, pause and card: a stopped run gets none of them. A stop that commits
      // between this read and `finishRun` is the one accepted race (no transaction spans it and the card); `finishRun` never overwrites `cancelled`.
      if (await store.isRunStopped(run.id)) {
        await store.finishOpenRun(run.id, "cancelled", state.turn, "cancelled:cancelled");
        Object.assign(e, { status: "cancelled" as RunStatus, errorType: "cancelled" as RunErrorType, message: "cancelled", retryable: false, countsAsAttempt: false, quiet: true });
        // A policy deny kept the runtime a killed worker left; the stop owes it its one cancel (M1.5 behaviour 14).
        if (e.cancelOwed) {
          e.cancelOwed = false;
          await within((async () => this.opts.adapterFor(e.provider).cancel(run.id))(), this.opts.resultTimeoutMs ?? 15_000, "cancel").catch(() => undefined);
        }
      }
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
