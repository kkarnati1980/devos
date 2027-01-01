// M3.4-c2-a: the parts of @devos/run-engine (M1.5) that the review code is typed against, written out here so that
// `tsc --noEmit` and the `typecheck` and `test:db` scripts need no build of that package first. The floor guard reads any
// change to those scripts as `test-script-changed` and the `main` ruleset requires it, so a build chained into them could
// never merge (the same choice as packages/model-router/src/build-loop-port.ts, M3.6). Types only: nothing here runs.
// `test/run-engine-port.test.mjs` compiles these shapes against the real package, so they cannot drift unseen.

export type RunEventType = "status" | "text" | "tool_call" | "tool_result" | "artifact" | "usage" | "error" | "done";
export type RunErrorType =
  | "provider_error" | "rate_limited" | "policy_denied" | "budget_exceeded" | "timeout" | "cancelled" | "missing_input" | "sandbox_error" | "internal";
export type RunStatus = "queued" | "running" | "succeeded" | "failed" | "limit_hit" | "cancelled";
export type ClaimResult = "claimed" | "stopped" | "paused" | "not_owner" | "missing";

export interface RunEvent { runId: string; seq: number; ts: number; type: RunEventType; payload: Record<string, unknown> }
export interface ClaimOwner { key: string; token: string }
/** USD per million tokens. */
export interface CodexPrice { input: number; cachedInput: number; output: number }

export interface RunRow {
  id: string; taskId: string; projectId: string; role: string; model: string; attempt: number; status: RunStatus;
  maxTurns: number; maxSeconds: number; maxCostUsd: number; turns: number;
}
/** How one run ended, as M1.5's `settleOutcome` reads it. */
export interface RunOutcome {
  runId: string; status: RunStatus | "paused"; errorType?: RunErrorType; retryable: boolean; countsAsAttempt: boolean; costUsd: number;
  costEstimated: boolean; turns: number; lastSeq: number; cardId?: string;
}
export interface TurnUsage {
  turn: number; model: string; inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number;
  contextTokens: number; toolName?: string; toolResultBytes?: number; tag?: string;
}
export interface CostRow {
  projectId: string; runId: string; provider: "anthropic" | "openai"; model: string; role: string; inputTokens: number;
  outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number; usd: number;
}

/** One delivery of a `KeyedQueue` job, and what it decided; what each field promises is stated in M1.5's `keyed-queue.ts`. */
export interface KeyedJob<T> { id: string; readonly data: Readonly<T>; delivery: number; save(fields: Partial<T>): Promise<void> }
export type Delivered = { done: true } | { deferMs: number };
export interface DeadLetter { jobId: string; runId: string; reason: string; attemptsMade: number; failedAt: number | null }

/** The calls of M1.5's `RunStore` that the review run makes; what each promises is stated there. */
export interface RunStore {
  loadRun(runId: string): Promise<RunRow | null>;
  lastEventSeq(runId: string): Promise<number>;
  lastEvent(runId: string): Promise<RunEvent | null>;
  appendEvent(event: RunEvent): Promise<void>;
  addCostOnce(row: CostRow): Promise<boolean>;
  addTelemetryOnce(runId: string, usage: TurnUsage): Promise<boolean>;
  recordErrorOnce(runId: string, type: RunErrorType, message: string, retryable: boolean, countsAsAttempt: boolean): Promise<boolean>;
  claimSend(event: RunEvent, owner: ClaimOwner): Promise<ClaimResult>;
  finishOpenRun(runId: string, status: RunStatus, turns: number, error?: string): Promise<boolean>;
  markRunningIfOpen(runId: string): Promise<boolean>;
  isProjectPaused(projectId: string): Promise<boolean>;
}
