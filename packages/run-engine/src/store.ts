// RunStore: what the run engine reads and writes. PrismaRunStore (prisma-store.ts) is the DevOS store;
// MemoryRunStore is for tests and local tools and mirrors the M1.1 integrity rules the engine relies on
// (gapless run_event seq, run_error_not_an_attempt).
import type { CapabilityEnvelope, Provider } from "@devos/policy";
import type { CheckpointData, RunErrorType, RunEvent, RunStatus, TurnUsage } from "./types.js";
import { NOT_AN_ATTEMPT } from "./types.js";

/** Row statuses a run can still be ended from. */
export const OPEN_RUN_STATUSES: readonly RunStatus[] = Object.freeze(["queued", "running"]);
/**
 * Refuses a run id that is not a non-empty string before any conditional write (Codex PR401-r1: Prisma drops an
 * `undefined` predicate, so the write would match every open run).
 */
export function assertRunId(runId: unknown): asserts runId is string {
  if (typeof runId !== "string" || runId.length === 0) throw new Error("run-id-required");
}
/** A run of a project in one of these stages never runs (M1.5 AT16). */
export const STOPPED_STAGES: readonly string[] = Object.freeze(["archived", "purged"]);
/** As `assertRunId`, for the write that ends a whole project's runs: a dropped predicate would end every project's. */
export function assertProjectId(projectId: unknown): asserts projectId is string {
  if (typeof projectId !== "string" || projectId.length === 0) throw new Error("project-id-required");
}
/** The largest value of a Postgres int4 column (run_telemetry's turn and token counts). */
const INT4_MAX = 2_147_483_647;
const isCount = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0 && v <= INT4_MAX;
/** Refuses a telemetry turn that is not an int4 count before a once-only write (an `undefined` turn would drop the turn predicate). */
export function assertTurn(turn: unknown): asserts turn is number {
  if (!isCount(turn)) throw new Error("turn-not-a-count");
}
/**
 * Refuses a non-attempt error type (M1.5 behaviour 13: `policy_denied`, `budget_exceeded`, `cancelled`; the engine's own
 * `NOT_AN_ATTEMPT`) counted as an attempt (Codex PR420-r1/r2: the once-only write uses the engine's rule, not a copy).
 */
export function assertAttemptType(type: RunErrorType, countsAsAttempt: boolean): void {
  if (NOT_AN_ATTEMPT.has(type) && countsAsAttempt !== false) throw new Error("run_error_not_an_attempt");
}
/**
 * Design note "A once-only write checks and writes one snapshot" (Codex PR420-r2): every field is read from the caller's
 * value exactly once, into a fresh frozen row, before the turn is checked, so the lookup, the lock key and the insert all
 * use the same values, and no key of the caller's value (a `runId`, say) can reach the row.
 */
export function telemetrySnapshot(usage: TurnUsage): Readonly<TurnUsage> {
  const u = usage as unknown as Record<string, unknown>;
  const snap: TurnUsage = {
    turn: u.turn as number, model: u.model as string, inputTokens: u.inputTokens as number, outputTokens: u.outputTokens as number,
    cacheReadTokens: u.cacheReadTokens as number, cacheWriteTokens: u.cacheWriteTokens as number, contextTokens: u.contextTokens as number,
  };
  const toolName = u.toolName, toolResultBytes = u.toolResultBytes, tag = u.tag;
  if (toolName !== undefined) snap.toolName = toolName as string;
  if (toolResultBytes !== undefined) snap.toolResultBytes = toolResultBytes as number;
  if (tag !== undefined) snap.tag = tag as string;
  assertTurn(snap.turn);
  // The counts fit run_telemetry's int4 columns and its non-negative check in both stores, so a bad count is refused
  // before the lock, never by the database inside the transaction (pre-review low).
  for (const n of [snap.inputTokens, snap.outputTokens, snap.cacheReadTokens, snap.cacheWriteTokens, snap.contextTokens]) if (!isCount(n)) throw new Error("usage-not-a-count");
  if (snap.toolResultBytes !== undefined && !isCount(snap.toolResultBytes)) throw new Error("usage-not-a-count");
  return Object.freeze(snap);
}
/** Refuses an end status that would leave the row open. */
export function assertEndStatus(status: RunStatus, turns?: unknown): void {
  if (arguments.length > 1 && (typeof turns !== "number" || !Number.isSafeInteger(turns) || turns < 0)) throw new Error("turns-not-a-count");
  if (!["succeeded", "failed", "limit_hit", "cancelled"].includes(status)) throw new Error("finish-status-not-an-end");
}

/** What `claimSend` answered: the claim was appended, or the one reason it was refused (nothing written). */
export type ClaimResult = "claimed" | "stopped" | "paused" | "not_owner" | "missing";
/** Who must own the newest event for a claim: `newest.payload[key] === token`. */
export interface ClaimOwner {
  key: string;
  token: string;
}
/** Refuses a claim whose event or owner cannot be judged, before any read or write. */
export function assertClaim(event: RunEvent, owner: ClaimOwner): void {
  assertRunId(event?.runId);
  if (!Number.isSafeInteger(event.seq) || event.seq < 2) throw new Error("claim-seq-not-after-an-event");
  if (typeof owner?.key !== "string" || owner.key.length === 0) throw new Error("claim-owner-key-required");
  if (typeof owner.token !== "string" || owner.token.length === 0) throw new Error("claim-owner-token-required");
}
/**
 * The claim's rule, shared by both stores (M1.5 AT15): judged on the locked run row, its project's pause and the
 * newest event, in this order.
 */
export function judgeClaim(row: { status: RunStatus; paused: boolean } | null, newest: RunEvent | null, event: RunEvent, owner: ClaimOwner): ClaimResult {
  if (!row) return "missing";
  if (!OPEN_RUN_STATUSES.includes(row.status)) return "stopped";
  if (row.paused !== false) return "paused";
  if (!newest || newest.seq !== event.seq - 1) return "not_owner";
  const payload = newest.payload as Record<string, unknown> | null;
  if (!payload || !Object.prototype.hasOwnProperty.call(payload, owner.key) || payload[owner.key] !== owner.token) return "not_owner";
  return "claimed";
}

export interface RunRow {
  id: string;
  taskId: string;
  projectId: string;
  role: string;
  model: string;
  attempt: number;
  status: RunStatus;
  maxTurns: number;
  maxSeconds: number;
  maxCostUsd: number;
  turns: number;
}

export interface CostRow {
  projectId: string;
  runId: string;
  provider: Provider;
  model: string;
  role: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  usd: number;
}

export interface CardRow {
  projectId: string;
  action: string;
  target: string;
  reason: string;
  costUsd?: number;
}

export interface RunStore {
  loadRun(runId: string): Promise<RunRow | null>;
  loadEnvelope(runId: string): Promise<CapabilityEnvelope | null>;
  latestCheckpoint(runId: string): Promise<{ seq: number; data: CheckpointData } | null>;
  lastEventSeq(runId: string): Promise<number>;
  /** The run's newest event (to detect a run that already ended). */
  lastEvent(runId: string): Promise<RunEvent | null>;
  /** Sum of the run's cost_entry USD. */
  runCostUsd(runId: string): Promise<number>;
  appendEvent(event: RunEvent): Promise<void>;
  saveCheckpoint(runId: string, seq: number, data: CheckpointData): Promise<void>;
  addTelemetry(runId: string, usage: TurnUsage): Promise<void>;
  addCost(row: CostRow): Promise<void>;
  /**
   * Inserts `row` only while its run has no cost_entry yet, checked and inserted as one step that
   * concurrent `addCostOnce` calls for the same run cannot interleave. Resolves true when this call
   * inserted the row, false when the run already had a cost_entry (nothing is written). `row.runId`
   * is required (Codex PR408-r3 finding 1; the M3.4 design note that uses it lands with
   * c2-a-v5-2).
   */
  addCostOnce(row: CostRow): Promise<boolean>;
  recordError(runId: string, type: RunErrorType, message: string, retryable: boolean, countsAsAttempt: boolean): Promise<void>;
  /**
   * Inserts the run's telemetry row for `usage.turn` only while the run has none for that turn, checked and inserted as one
   * step that concurrent calls for the same run and turn cannot interleave. Resolves true when this call inserted the row, false
   * when one existed (nothing is written). The caller's value is read once (`telemetrySnapshot`). A missing or empty run
   * id, or a turn or count that is not an int4 count, is refused before any write (M3.4-c2-a-v6-2a).
   */
  addTelemetryOnce(runId: string, usage: TurnUsage): Promise<boolean>;
  /**
   * Inserts a run_error row only while the run has none, checked and inserted as one step that concurrent calls for the
   * same run cannot interleave. Resolves true when this call inserted the row, false when the run already had one (from
   * `recordError` or this method; nothing is written). A missing or empty run id, or a non-attempt type counted as an
   * attempt (`run_error_not_an_attempt`), is refused before any write, whether or not the run already has a row.
   */
  recordErrorOnce(runId: string, type: RunErrorType, message: string, retryable: boolean, countsAsAttempt: boolean): Promise<boolean>;
  /**
   * M1.5 AT15 (M3.4 design note "A send is allowed by one locked claim, never by a read"): appends `event` (at
   * `event.seq`) only while the run row is `queued` or `running`, its project is not paused, and the run's newest event
   * is at `event.seq - 1` and carries `owner.token` under `owner.key`. Postgres judges this on the run and project rows
   * locked `FOR SHARE`, so a stop (`finishRun`, `finishOpenRun`, `pauseProject`) either commits before the claim and is
   * seen by it, or waits until the claim commits. Resolves `claimed` when the event was appended; otherwise the reason,
   * with nothing written. A store failure rejects (the caller treats it as not claimed).
   */
  claimSend(event: RunEvent, owner: ClaimOwner): Promise<ClaimResult>;
  /**
   * Marks the run `running` (its first `startedAt` kept) unless its row is `cancelled`, in one conditional write. Resolves
   * false when nothing was written: a stop from outside is never undone by a start (M1.5 AT16).
   */
  markRunning(runId: string): Promise<boolean>;
  /**
   * Ends the run. A row that is already `cancelled` keeps its status and error, and takes `turns` and this
   * end time, so the end stays later than the run's errors (M1.5 AT16: a run that ends after a stop never hides the stop).
   */
  finishRun(runId: string, status: RunStatus, turns: number, error?: string): Promise<void>;
  /**
   * Ends the run only while its row is open (`queued` or `running`), as one conditional write.
   * Resolves true when this call ended it, false when the row was already ended (or is missing),
   * in which case nothing is written. `status` must be an end status (M3.4 design note
   * "Only an open run is ended").
   */
  finishOpenRun(runId: string, status: RunStatus, turns: number, error?: string): Promise<boolean>;
  /**
   * Marks the run `running` only while its row is open (`queued` or `running`), atomically in one transaction (its first
   * `startedAt` kept). Resolves true when the row is open and now running, false when it was ended (or is missing).
   */
  markRunningIfOpen(runId: string): Promise<boolean>;
  /**
   * M1.5 AT16: ends every `queued` or `running` run of the project as `cancelled`, in one conditional write, and resolves
   * how many. The process that executes a run sees it (`isRunStopped`) and stops the runtime. An ended run is left as it is.
   */
  cancelProjectRuns(projectId: string, why: string): Promise<number>;
  /** M1.5 AT16: whether the run must not run: its row is `cancelled`, or its project is `archived` or `purged`. */
  isRunStopped(runId: string): Promise<boolean>;
  isProjectPaused(projectId: string): Promise<boolean>;
  pauseProject(projectId: string): Promise<void>;
  raiseCard(card: CardRow): Promise<string>;
}

export class MemoryRunStore implements RunStore {
  runs = new Map<string, RunRow>();
  envelopes = new Map<string, CapabilityEnvelope>();
  events: RunEvent[] = [];
  checkpoints: { runId: string; seq: number; data: CheckpointData }[] = [];
  telemetry: (TurnUsage & { runId: string })[] = [];
  costs: CostRow[] = [];
  errors: { runId: string; type: RunErrorType; message: string; retryable: boolean; countsAsAttempt: boolean }[] = [];
  paused = new Set<string>();
  cards: CardRow[] = [];
  finished = new Map<string, { status: RunStatus; turns: number; error?: string }>();
  /** Test hook: throw on the nth appendEvent call (simulates the worker dying mid-run). */
  failAppendAt: number | null = null;
  private appendCalls = 0;

  async loadRun(runId: string) {
    return this.runs.get(runId) ?? null;
  }
  async loadEnvelope(runId: string) {
    return this.envelopes.get(runId) ?? null;
  }
  async latestCheckpoint(runId: string) {
    const rows = this.checkpoints.filter((c) => c.runId === runId);
    return rows.length ? rows[rows.length - 1]! : null;
  }
  async lastEventSeq(runId: string) {
    return this.events.filter((e) => e.runId === runId).reduce((m, e) => Math.max(m, e.seq), 0);
  }
  async lastEvent(runId: string) {
    const evs = this.events.filter((e) => e.runId === runId);
    return evs.length ? structuredClone(evs[evs.length - 1]!) : null;
  }
  async runCostUsd(runId: string) {
    return this.costs.filter((c) => c.runId === runId).reduce((a, c) => a + c.usd, 0);
  }
  /** Test hook: throw on the nth finishRun call. */
  failFinishTimes = 0;
  /**
   * Check and insert in one synchronous step (no await between them), so two concurrent
   * appends of one seq cannot both land: the second is refused like Postgres's (run, seq)
   * key, with the same `P2002` code (M3.4 design note "The paid answer is logged before
   * anything acts on it").
   */
  async appendEvent(event: RunEvent) {
    this.appendCalls += 1;
    if (this.failAppendAt !== null && this.appendCalls >= this.failAppendAt) throw new Error("store-down");
    let last = 0;
    for (const e of this.events) {
      if (e.runId !== event.runId) continue;
      if (e.seq === event.seq) throw Object.assign(new Error(`run_event seq taken: ${event.seq}`), { code: "P2002" });
      if (e.seq > last) last = e.seq;
    }
    if (event.seq !== last + 1) throw new Error(`run_event gap: got ${event.seq}, expected ${last + 1}`);
    this.events.push(structuredClone(event));
  }
  /** Test hook: throw for the next n checkpoints matching the predicate. */
  failCheckpoint: { when: (d: CheckpointData) => boolean; times: number } | null = null;
  /** Test hook: throw on the next n addTelemetry calls. */
  failTelemetryTimes = 0;
  async saveCheckpoint(runId: string, seq: number, data: CheckpointData) {
    if (this.failCheckpoint && this.failCheckpoint.times > 0 && this.failCheckpoint.when(data)) {
      this.failCheckpoint.times -= 1;
      throw new Error("store-down");
    }
    if (this.checkpoints.some((c) => c.runId === runId && c.seq === seq)) throw new Error("checkpoint seq taken");
    this.checkpoints.push({ runId, seq, data: structuredClone(data) });
  }
  async addTelemetry(runId: string, usage: TurnUsage) {
    if (this.failTelemetryTimes > 0) {
      this.failTelemetryTimes -= 1;
      throw new Error("store-down");
    }
    this.telemetry.push({ runId, ...usage });
  }
  /** Test hook: throw on the next n addCost calls. */
  failAddCostTimes = 0;
  async addCost(row: CostRow) {
    if (this.failAddCostTimes > 0) {
      this.failAddCostTimes -= 1;
      throw new Error("store-down");
    }
    this.costs.push({ ...row });
  }
  /** Test hook: throw on the next n addCostOnce calls (separate from addCost's). */
  failAddCostOnceTimes = 0;
  /** Check and insert in one synchronous step (no await between them), like the Postgres per-run lock. */
  async addCostOnce(row: CostRow) {
    assertRunId(row.runId);
    if (this.failAddCostOnceTimes > 0) {
      this.failAddCostOnceTimes -= 1;
      throw new Error("store-down");
    }
    if (this.costs.some((c) => c.runId === row.runId)) return false;
    this.costs.push({ ...row });
    return true;
  }
  async recordError(runId: string, type: RunErrorType, message: string, retryable: boolean, countsAsAttempt: boolean) {
    if ((type === "policy_denied" || type === "budget_exceeded") && countsAsAttempt) throw new Error("run_error_not_an_attempt");
    this.errors.push({ runId, type, message, retryable, countsAsAttempt });
  }
  /** Test hook: throw on the next n addTelemetryOnce calls (separate from addTelemetry's). */
  failAddTelemetryOnceTimes = 0;
  /** Check and insert in one synchronous step (no await between them), like the Postgres per-run lock. */
  async addTelemetryOnce(runId: string, usage: TurnUsage) {
    assertRunId(runId);
    const u = telemetrySnapshot(usage);
    if (this.failAddTelemetryOnceTimes > 0) {
      this.failAddTelemetryOnceTimes -= 1;
      throw new Error("store-down");
    }
    if (this.telemetry.some((t) => t.runId === runId && t.turn === u.turn)) return false;
    this.telemetry.push({ ...u, runId });
    return true;
  }
  /** Test hook: throw on the next n recordErrorOnce calls (separate from recordError's). */
  failRecordErrorOnceTimes = 0;
  /** Check and insert in one synchronous step (no await between them), like the Postgres per-run lock. */
  async recordErrorOnce(runId: string, type: RunErrorType, message: string, retryable: boolean, countsAsAttempt: boolean) {
    assertRunId(runId);
    assertAttemptType(type, countsAsAttempt);
    if (this.failRecordErrorOnceTimes > 0) {
      this.failRecordErrorOnceTimes -= 1;
      throw new Error("store-down");
    }
    if (this.errors.some((e) => e.runId === runId)) return false;
    this.errors.push({ runId, type, message, retryable, countsAsAttempt });
    return true;
  }
  /** Test hook: throw on the next n claimSend calls. */
  failClaimTimes = 0;
  /** The judgement and the append in one synchronous step (no await between them), like `appendEvent`. */
  async claimSend(event: RunEvent, owner: ClaimOwner): Promise<ClaimResult> {
    // Codex PR502-r2 (1): the event and the owner are copied once, first, as the Prisma store does, so no getter of the
    // caller's runs between the judgement and the append (a payload getter that pauses the project, a runId or seq that
    // reads differently a second time); what is judged is exactly what is appended.
    const ev: RunEvent = { runId: event?.runId, seq: event?.seq, ts: event?.ts, type: event?.type, payload: structuredClone(event?.payload) };
    const own: ClaimOwner = { key: owner?.key, token: owner?.token };
    assertClaim(ev, own);
    if (this.failClaimTimes > 0) {
      this.failClaimTimes -= 1;
      throw new Error("store-down");
    }
    const r = this.runs.get(ev.runId);
    let newest: RunEvent | null = null;
    for (const e of this.events) if (e.runId === ev.runId && (!newest || e.seq > newest.seq)) newest = e;
    const verdict = judgeClaim(r ? { status: r.status, paused: this.paused.has(r.projectId) } : null, newest, ev, own);
    if (verdict !== "claimed") return verdict;
    this.events.push(ev);
    return "claimed";
  }
  async markRunning(runId: string) {
    const r = this.runs.get(runId);
    if (!r || r.status === "cancelled") return false;
    r.status = "running";
    return true;
  }
  /** Project stages for `isRunStopped` (a project without an entry is active). */
  stages = new Map<string, string>();
  async cancelProjectRuns(projectId: string, why: string) {
    assertProjectId(projectId);
    let n = 0;
    for (const r of this.runs.values()) {
      if (r.projectId !== projectId || !OPEN_RUN_STATUSES.includes(r.status)) continue;
      r.status = "cancelled";
      this.finished.set(r.id, { status: "cancelled", turns: r.turns, error: `cancelled:${why}` });
      n += 1;
    }
    return n;
  }
  async isRunStopped(runId: string) {
    const r = this.runs.get(runId);
    return r !== undefined && (r.status === "cancelled" || STOPPED_STAGES.includes(this.stages.get(r.projectId) ?? ""));
  }
  async finishRun(runId: string, status: RunStatus, turns: number, error?: string) {
    if (this.failFinishTimes > 0) {
      this.failFinishTimes -= 1;
      throw new Error("store-down");
    }
    const r = this.runs.get(runId);
    if (r?.status === "cancelled") {
      r.turns = turns;
      this.finished.set(runId, { status: "cancelled", error: this.finished.get(runId)?.error, turns });
      return;
    }
    if (r) Object.assign(r, { status, turns });
    this.finished.set(runId, { status, turns, error });
  }
  /** Test hook: throw on the next n finishOpenRun calls (separate from finishRun's). */
  failFinishOpenTimes = 0;
  /** Test hook: throw on the next n markRunningIfOpen calls. */
  failMarkRunningTimes = 0;
  /** First start time per run (the Prisma store's `run.startedAt`): set once, kept on every later start. */
  startedAt = new Map<string, number>();
  async markRunningIfOpen(runId: string) {
    assertRunId(runId);
    if (this.failMarkRunningTimes > 0) {
      this.failMarkRunningTimes -= 1;
      throw new Error("store-down");
    }
    const r = this.runs.get(runId);
    if (!r || !OPEN_RUN_STATUSES.includes(r.status)) return false;
    r.status = "running";
    if (!this.startedAt.has(runId)) this.startedAt.set(runId, Date.now());
    return true;
  }
  async finishOpenRun(runId: string, status: RunStatus, turns: number, error?: string) {
    assertRunId(runId);
    assertEndStatus(status, turns);
    if (this.failFinishOpenTimes > 0) {
      this.failFinishOpenTimes -= 1;
      throw new Error("store-down");
    }
    const r = this.runs.get(runId);
    if (!r || !OPEN_RUN_STATUSES.includes(r.status)) return false;
    Object.assign(r, { status, turns });
    this.finished.set(runId, { status, turns, error });
    return true;
  }
  async isProjectPaused(projectId: string) {
    return this.paused.has(projectId);
  }
  async pauseProject(projectId: string) {
    this.paused.add(projectId);
  }
  async raiseCard(card: CardRow) {
    this.cards.push(card);
    return `card-${this.cards.length}`;
  }
}
