// RunStore over the M1.1 Prisma client (@devos/db `createDb`). Typed structurally so the package has
// no runtime dependency on the generated client. Every call runs in a transaction bounded by a 10 s
// timeout/maxWait and a transaction-local statement_timeout (ADR-0011: timeouts on every call).
// The M1.1 triggers still enforce a gapless, append-only run_event and run_error_not_an_attempt.
import type { CapabilityEnvelope } from "@devos/policy";
import { OPEN_RUN_STATUSES, STOPPED_STAGES, assertAttemptType, assertClaim, judgeClaim, assertEndStatus, assertProjectId, assertRunId, telemetrySnapshot } from "./store.js";
import type { CardRow, ClaimOwner, ClaimResult, CostRow, RunRow, RunStore } from "./store.js";
import type { CheckpointData, RunErrorType, RunEvent, RunStatus, TurnUsage } from "./types.js";

/* eslint-disable @typescript-eslint/no-explicit-any */
export interface PrismaLike {
  $transaction<T>(fn: (tx: any) => Promise<T>, options?: { timeout?: number; maxWait?: number; isolationLevel?: "ReadCommitted" }): Promise<T>;
}

const TX = { timeout: 10_000, maxWait: 10_000 };
/** Pinned where a statement after a lock must see rows committed while it waited (whatever the session default). */
const READ_COMMITTED = { isolationLevel: "ReadCommitted" as const };
const num = (v: unknown): number => (v === null || v === undefined ? 0 : Number(String(v)));

function usd6(v: number): string {
  if (!Number.isFinite(v) || v < 0) throw new Error("cost-not-a-non-negative-number");
  // Round UP to the micro-dollar so recorded spend is never below the provider's figure.
  return (Math.ceil(v * 1_000_000 - 1e-6) / 1_000_000).toFixed(6);
}

export class PrismaRunStore implements RunStore {
  constructor(private readonly db: PrismaLike, private readonly statementTimeoutMs = 5_000) {}

  /**
   * Test hook (M1.5 AT15, Codex PR502-r1 (2)): awaited inside `claimSend`'s transaction after its `FOR SHARE` read and
   * before the judgement and the append, so a DB case can hold the real claim between its lock and its commit.
   */
  onClaimLocked: (() => Promise<void>) | null = null;

  private tx<T>(fn: (tx: any) => Promise<T>, extra: { isolationLevel?: "ReadCommitted" } = {}): Promise<T> {
    return this.db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT set_config('statement_timeout', ${String(Math.floor(this.statementTimeoutMs))}, true) AS statement_timeout`;
      return fn(tx);
    }, { ...TX, ...extra });
  }

  loadRun(runId: string): Promise<RunRow | null> {
    return this.tx(async (tx) => {
      const r = await tx.run.findUnique({ where: { id: runId } });
      if (!r) return null;
      return { id: r.id, taskId: r.taskId, projectId: r.projectId, role: r.role, model: r.model, attempt: r.attempt, status: r.status, maxTurns: r.maxTurns, maxSeconds: r.maxSeconds, maxCostUsd: num(r.maxCostUsd), turns: r.turns };
    });
  }

  loadEnvelope(runId: string): Promise<CapabilityEnvelope | null> {
    return this.tx(async (tx) => {
      const e = await tx.capabilityEnvelope.findFirst({ where: { runId }, orderBy: { createdAt: "desc" } });
      if (!e) return null;
      return { tools: e.tools, readPaths: e.readPaths, writePaths: e.writePaths, network: e.network, networkAllowList: e.networkAllowList, maxCostUsd: num(e.maxCostUsd), maxTokens: e.maxTokens, maxConcurrency: e.maxConcurrency, expiresAt: new Date(e.expiresAt).getTime(), depth: e.depth };
    });
  }

  latestCheckpoint(runId: string) {
    return this.tx(async (tx) => {
      const c = await tx.checkpoint.findFirst({ where: { runId }, orderBy: { seq: "desc" } });
      return c ? { seq: c.seq as number, data: c.data as CheckpointData } : null;
    });
  }

  lastEventSeq(runId: string): Promise<number> {
    return this.tx(async (tx) => {
      const agg = await tx.runEvent.aggregate({ where: { runId }, _max: { seq: true } });
      return agg._max.seq ?? 0;
    });
  }

  lastEvent(runId: string): Promise<RunEvent | null> {
    return this.tx(async (tx) => {
      const e = await tx.runEvent.findFirst({ where: { runId }, orderBy: { seq: "desc" } });
      return e ? { runId: e.runId, seq: e.seq, ts: new Date(e.ts).getTime(), type: e.type, payload: e.payload } : null;
    });
  }

  runCostUsd(runId: string): Promise<number> {
    return this.tx(async (tx) => {
      const agg = await tx.costEntry.aggregate({ where: { runId }, _sum: { usd: true } });
      return num(agg._sum.usd);
    });
  }

  appendEvent(e: RunEvent): Promise<void> {
    return this.tx(async (tx) => {
      await tx.runEvent.create({ data: { runId: e.runId, seq: e.seq, ts: new Date(e.ts), type: e.type, payload: e.payload } });
    });
  }

  /**
   * M1.5 AT15: the run and project rows are locked `FOR SHARE` first (a stop's UPDATE of either row waits for this
   * transaction, and one committed while this statement waited is seen in the locked re-read), then the newest event is
   * read and the claim appended, all in one READ COMMITTED transaction. A redelivery's append at the same seq is refused
   * by `run_event (run_id, seq)` and rolls this claim back (a rejection).
   */
  async claimSend(event: RunEvent, owner: ClaimOwner): Promise<ClaimResult> {
    // Codex PR502-r1 (1): the event and the owner are copied once, before any await, so the run that is locked and judged
    // is the run that receives the event, whatever the caller does to its objects while the claim waits on a lock.
    const e: RunEvent = { runId: event?.runId, seq: event?.seq, ts: event?.ts, type: event?.type, payload: structuredClone(event?.payload) };
    const own: ClaimOwner = { key: owner?.key, token: owner?.token };
    assertClaim(e, own);
    return this.tx(async (tx) => {
      const rows: { status: RunStatus; paused: boolean }[] = await tx.$queryRaw`SELECT r.status::text AS status, (p.paused_at IS NOT NULL) AS paused FROM run r JOIN project p ON p.id = r.project_id WHERE r.id = ${e.runId}::uuid FOR SHARE OF r, p`;
      if (rows.length > 1) throw new Error("claim-matched-many");
      const row = rows[0] ? { status: rows[0].status, paused: rows[0].paused === true } : null;
      if (this.onClaimLocked) await this.onClaimLocked();
      const n = row ? await tx.runEvent.findFirst({ where: { runId: e.runId }, orderBy: { seq: "desc" } }) : null;
      const newest: RunEvent | null = n ? { runId: n.runId, seq: n.seq, ts: new Date(n.ts).getTime(), type: n.type, payload: n.payload } : null;
      const verdict = judgeClaim(row, newest, e, own);
      if (verdict !== "claimed") return verdict;
      await tx.runEvent.create({ data: { runId: e.runId, seq: e.seq, ts: new Date(e.ts), type: e.type, payload: e.payload } });
      return "claimed";
    }, READ_COMMITTED);
  }

  saveCheckpoint(runId: string, seq: number, data: CheckpointData): Promise<void> {
    return this.tx(async (tx) => {
      await tx.checkpoint.create({ data: { runId, seq, data } });
      await tx.run.update({ where: { id: runId }, data: { turns: data.turn } });
    });
  }

  addTelemetry(runId: string, u: TurnUsage): Promise<void> {
    return this.tx(async (tx) => {
      await tx.runTelemetry.create({
        data: { runId, turn: u.turn, inputTokens: u.inputTokens, outputTokens: u.outputTokens, cacheReadTokens: u.cacheReadTokens, cacheWriteTokens: u.cacheWriteTokens, contextTokens: u.contextTokens, toolName: u.toolName ?? null, toolResultBytes: u.toolResultBytes ?? null, tag: u.tag ?? null },
      });
    });
  }

  addCost(c: CostRow): Promise<void> {
    return this.tx(async (tx) => {
      await tx.costEntry.create({
        data: { projectId: c.projectId, runId: c.runId, provider: c.provider, model: c.model, role: c.role, inputTokens: c.inputTokens, outputTokens: c.outputTokens, cacheReadTokens: c.cacheReadTokens, cacheWriteTokens: c.cacheWriteTokens, usd: usd6(c.usd) },
      });
    });
  }

  /**
   * One READ COMMITTED transaction holding a per-run advisory lock: concurrent calls for the same run queue on the lock,
   * so the check for an existing cost_entry and the insert cannot interleave (the lock is released at commit, after which
   * the next caller's check sees the row). Codex PR410-r1: the key is the run id as Postgres spells the uuid (`::uuid::text`),
   * so every spelling of one run takes one lock; and the isolation level is set on the transaction, because under a
   * REPEATABLE READ or SERIALIZABLE default the snapshot would be taken before the lock is granted and miss the row. No
   * schema change.
   */
  async addCostOnce(c: CostRow): Promise<boolean> {
    assertRunId(c.runId);
    const usd = usd6(c.usd);
    return this.tx(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended('devos:cost_entry_once:' || (${c.runId}::uuid)::text, 0))`;
      const existing = await tx.costEntry.findFirst({ where: { runId: c.runId }, select: { id: true } });
      if (existing) return false;
      await tx.costEntry.create({
        data: { projectId: c.projectId, runId: c.runId, provider: c.provider, model: c.model, role: c.role, inputTokens: c.inputTokens, outputTokens: c.outputTokens, cacheReadTokens: c.cacheReadTokens, cacheWriteTokens: c.cacheWriteTokens, usd },
      });
      return true;
    }, READ_COMMITTED);
  }

  recordError(runId: string, type: RunErrorType, message: string, retryable: boolean, countsAsAttempt: boolean): Promise<void> {
    return this.tx(async (tx) => {
      await tx.runError.create({ data: { runId, type, message: message.slice(0, 500), retryable, countsAsAttempt } });
    });
  }

  /**
   * As `addCostOnce`, on one snapshot of `usage` (design note "A once-only write checks and writes one snapshot", Codex
   * PR420-r2): an advisory lock keyed on the run and the turn (another turn of the same run never waits on it), then the
   * check and the insert of that snapshot in one READ COMMITTED transaction.
   */
  async addTelemetryOnce(runId: string, usage: TurnUsage): Promise<boolean> {
    assertRunId(runId);
    const u = telemetrySnapshot(usage);
    const turn = u.turn;
    return this.tx(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended('devos:run_telemetry_once:' || (${runId}::uuid)::text || ':' || ${turn}::int::text, 0))`;
      const existing = await tx.runTelemetry.findFirst({ where: { runId, turn }, select: { id: true } });
      if (existing) return false;
      await tx.runTelemetry.create({
        data: { runId, turn, inputTokens: u.inputTokens, outputTokens: u.outputTokens, cacheReadTokens: u.cacheReadTokens, cacheWriteTokens: u.cacheWriteTokens, contextTokens: u.contextTokens, toolName: u.toolName ?? null, toolResultBytes: u.toolResultBytes ?? null, tag: u.tag ?? null },
      });
      return true;
    }, READ_COMMITTED);
  }

  /** As `addCostOnce`: a per-run advisory lock (its own key), then the check and the insert in one READ COMMITTED transaction. */
  async recordErrorOnce(runId: string, type: RunErrorType, message: string, retryable: boolean, countsAsAttempt: boolean): Promise<boolean> {
    assertRunId(runId);
    // Checked before the lock with the engine's NOT_AN_ATTEMPT (stricter than the database check, which omits `cancelled`),
    // so a run that already has a row refuses it too.
    assertAttemptType(type, countsAsAttempt);
    return this.tx(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended('devos:run_error_once:' || (${runId}::uuid)::text, 0))`;
      const existing = await tx.runError.findFirst({ where: { runId }, select: { id: true } });
      if (existing) return false;
      await tx.runError.create({ data: { runId, type, message: message.slice(0, 500), retryable, countsAsAttempt } });
      return true;
    }, READ_COMMITTED);
  }

  async markRunning(runId: string): Promise<boolean> {
    // updateMany drops an undefined id from its WHERE: refused before any write, so no other run is touched (PR537-r3).
    assertRunId(runId);
    return this.tx(async (tx) => {
      const r = await tx.run.updateMany({ where: { id: runId, status: { not: "cancelled" } }, data: { status: "running" } });
      if (r.count > 1) throw new Error("conditional-update-matched-many");
      if (r.count === 0) return false;
      // Only the row just marked running gets its first start time: never one cancelled since.
      const t = await tx.run.updateMany({ where: { id: runId, status: "running", startedAt: null }, data: { startedAt: new Date() } });
      if (t.count > 1) throw new Error("conditional-update-matched-many");
      return true;
    });
  }

  async finishRun(runId: string, status: RunStatus, turns: number, error?: string): Promise<void> {
    assertRunId(runId);
    return this.tx(async (tx) => {
      const r = await tx.run.updateMany({ where: { id: runId, status: { not: "cancelled" } }, data: { status, turns, endedAt: new Date(), error: error ?? null } });
      if (r.count > 1) throw new Error("conditional-update-matched-many");
      // Already cancelled: the turns, and the end time, which has to be later than the errors this run just wrote: M3.6's
      // readers (rules 18b, 21c) take a run with a later error for one still in flight. A missing row still rejects here.
      if (r.count === 0) await tx.run.update({ where: { id: runId }, data: { turns, endedAt: new Date() } });
    });
  }

  /** One conditional UPDATE over the project's open runs (M1.5 AT16). */
  async cancelProjectRuns(projectId: string, why: string): Promise<number> {
    assertProjectId(projectId);
    return this.tx(async (tx) => {
      const r = await tx.run.updateMany({ where: { projectId, status: { in: [...OPEN_RUN_STATUSES] } }, data: { status: "cancelled", endedAt: new Date(), error: `cancelled:${why}` } });
      return r.count as number;
    });
  }

  isRunStopped(runId: string): Promise<boolean> {
    return this.tx(async (tx) => {
      const r = await tx.run.findUnique({ where: { id: runId }, select: { status: true, project: { select: { stage: true } } } });
      return r !== null && (r.status === "cancelled" || STOPPED_STAGES.includes(String(r.project.stage)));
    });
  }

  /** Conditional UPDATEs in one transaction: applies only while the row is open; reports whether it applied. */
  async markRunningIfOpen(runId: string): Promise<boolean> {
    assertRunId(runId);
    return this.tx(async (tx) => {
      const open = { in: [...OPEN_RUN_STATUSES] };
      // The first start keeps its time: a row without `startedAt` gets one, any other open row only its status.
      const first = await tx.run.updateMany({ where: { id: runId, status: open, startedAt: null }, data: { status: "running", startedAt: new Date() } });
      if (first.count > 1) throw new Error("conditional-update-matched-many");
      if (first.count === 1) return true;
      const again = await tx.run.updateMany({ where: { id: runId, status: open }, data: { status: "running" } });
      if (again.count > 1) throw new Error("conditional-update-matched-many");
      return again.count === 1;
    });
  }

  /** One conditional UPDATE: applies only while the row is open; reports whether it applied. */
  async finishOpenRun(runId: string, status: RunStatus, turns: number, error?: string): Promise<boolean> {
    assertRunId(runId);
    assertEndStatus(status, turns);
    return this.tx(async (tx) => {
      const r = await tx.run.updateMany({ where: { id: runId, status: { in: [...OPEN_RUN_STATUSES] } }, data: { status, turns, endedAt: new Date(), error: error ?? null } });
      // The id is the primary key, so more than one row can only be a dropped predicate: the transaction rolls back.
      if (r.count > 1) throw new Error("conditional-update-matched-many");
      return r.count === 1;
    });
  }

  isProjectPaused(projectId: string): Promise<boolean> {
    return this.tx(async (tx) => {
      const p = await tx.project.findUnique({ where: { id: projectId }, select: { pausedAt: true } });
      return Boolean(p?.pausedAt);
    });
  }

  pauseProject(projectId: string): Promise<void> {
    return this.tx(async (tx) => {
      await tx.project.updateMany({ where: { id: projectId, pausedAt: null }, data: { pausedAt: new Date() } });
    });
  }

  /** A budget/policy card is a pending `destructive_or_spend` approval on the project (KK decides). */
  raiseCard(card: CardRow): Promise<string> {
    return this.tx(async (tx) => {
      const a = await tx.approval.create({
        data: { projectId: card.projectId, gate: "destructive_or_spend", action: card.action, target: card.target, reason: card.reason.slice(0, 500), ...(card.costUsd !== undefined ? { costUsd: usd6(card.costUsd) } : {}) },
      });
      return a.id as string;
    });
  }
}
