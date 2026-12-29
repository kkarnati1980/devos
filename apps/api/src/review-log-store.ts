// M3.4-c2-b-2b-1 (docs/modules/M3.4.md, design note "The PR's review history is an append-only log"): the Postgres
// store of `review_log` and the three driver ports over it. It loads rows and hands them to the pure fold in
// review-log.ts; every row it reads is checked again with the same rules as a write, so a row the fold cannot trust is
// refused (`review-log-inconsistent`), never guessed. Each call is one transaction bounded by a statement timeout
// (ADR-0011 §9). Entries are never updated: the table rejects UPDATE and TRUNCATE by trigger.
import { isDeepStrictEqual } from "node:util";
import { REASON_CAP, type ReviewHistory } from "@devos/review";
import { accepts, historyFromLog, runStateOf, sidesPending, verdictKey, ReviewLogError, type LogEntry, type RunState, type RunStatus, type StoredVerdict } from "./review-log.js";
import { jobKeyOf, MAX_TIEBREAK_ATTEMPTS, type PrRef, type ReviewRunRequest } from "./review-driver.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SHA = /^[0-9a-f]{40}$/;
const HEX64 = /^[0-9a-f]{64}$/;
/** M3.4-a2's finding id rule (`rounds.ts`). */
const FINDING = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
/** M3.4-a2's `parseHistory` reads at most 200 rounds; a round index the history could never hold is refused. */
const MAX_ROUND = 200;
const PG_INT_MAX = 2_147_483_647;
/** A PR's log is at most 200 rounds of at most 100 findings with a few entries each; more is refused, never truncated. */
const MAX_ROWS = 50_000;
const MAX_RULINGS = 100;
/** At most this many entries in one `appendMany` (the Builder's answers to one round: a finding each, plus sides). */
const MAX_APPEND = 200;
/** A later tie-break attempt's `finding` column (the first keeps ''), so each attempt has its own entry key. */
export const attemptColumn = (attempt: number): string => (attempt === 1 ? "" : `attempt-${attempt}`);
const isAttempt = (a: unknown): a is number => typeof a === "number" && Number.isSafeInteger(a) && a >= 1 && a <= MAX_TIEBREAK_ATTEMPTS;
const RUN_STATUSES: ReadonlySet<string> = new Set(["queued", "running", "succeeded", "failed", "cancelled", "limit_hit"]);

/** What a review run may use, as M1.5's run row keeps it. */
export interface RunLimits { model: string; maxTurns: number; maxSeconds: number; maxCostUsd: number }

export interface OpenRun { runId: string; jobKey: string; req: ReviewRunRequest }

export interface ReviewLogTxLike {
  $transaction<T>(fn: (tx: any) => Promise<T>, opts?: { timeout?: number; maxWait?: number }): Promise<T>;
}

const bad = (): never => { throw new ReviewLogError("review-log-invalid"); };

function checkPr(pr: unknown): PrRef {
  const p = pr as Partial<PrRef> | null;
  if (!p || typeof p !== "object" || typeof p.projectId !== "string" || !UUID.test(p.projectId)) return bad();
  if (typeof p.prNumber !== "number" || !Number.isSafeInteger(p.prNumber) || p.prNumber < 1 || p.prNumber > PG_INT_MAX) return bad();
  return { projectId: p.projectId, prNumber: p.prNumber };
}

const isRound = (r: unknown): r is number => typeof r === "number" && Number.isSafeInteger(r) && r >= 0 && r < MAX_ROUND;
/** A reason as `@devos/review` takes and gives it: 1..REASON_CAP characters, not blank, text Postgres can keep. */
const isReason = (r: unknown): r is string => typeof r === "string" && r.trim() !== "" && r.length <= REASON_CAP && !r.includes("\u0000") && !/\p{Surrogate}/u.test(r);
const isFinding = (f: unknown): f is string => typeof f === "string" && FINDING.test(f);

/** Checks one entry and returns a fresh copy holding only its own fields (a caller's extra keys never reach the row). */
export function checkEntry(e: unknown): LogEntry {
  const x = e as Record<string, unknown> | null;
  if (!x || typeof x !== "object" || !isRound(x.round)) return bad();
  switch (x.kind) {
    case "round":
      if (typeof x.head !== "string" || !SHA.test(x.head) || typeof x.runId !== "string" || !UUID.test(x.runId) || typeof x.jobKey !== "string" || !HEX64.test(x.jobKey)) return bad();
      return { kind: "round", round: x.round, head: x.head, runId: x.runId, jobKey: x.jobKey };
    case "tiebreak":
      if (!isAttempt(x.attempt) || typeof x.runId !== "string" || !UUID.test(x.runId) || typeof x.jobKey !== "string" || !HEX64.test(x.jobKey)) return bad();
      if (!Array.isArray(x.findings) || x.findings.length === 0 || x.findings.length > MAX_RULINGS) return bad();
      {
        const findings = Array.from(x.findings as unknown[], (f) => (isFinding(f) ? f : bad()));
        if (new Set(findings).size !== findings.length) return bad();
        return { kind: "tiebreak", round: x.round, attempt: x.attempt, findings: findings.sort(), runId: x.runId, jobKey: x.jobKey };
      }
    case "response":
      if (!isFinding(x.finding) || (x.response !== "accepted" && x.response !== "disputed")) return bad();
      if (x.reason !== undefined && (x.response !== "disputed" || !isReason(x.reason))) return bad();
      return { kind: "response", round: x.round, finding: x.finding, response: x.response, ...(isReason(x.reason) ? { reason: x.reason } : {}) };
    case "ruling_response":
      if (!isFinding(x.finding) || (x.builder !== "fixing" && x.builder !== "disputing")) return bad();
      return { kind: "ruling_response", round: x.round, finding: x.finding, builder: x.builder };
    case "kk_decision":
      if (!isFinding(x.finding) || (x.decision !== "fix" && x.decision !== "dismiss")) return bad();
      return { kind: "kk_decision", round: x.round, finding: x.finding, decision: x.decision };
    case "ruling": {
      if (!Array.isArray(x.rulings) || x.rulings.length === 0 || x.rulings.length > MAX_RULINGS) return bad();
      const seen = new Set<string>();
      const rulings = Array.from(x.rulings as unknown[], (r) => {
        const y = r as Record<string, unknown> | null;
        if (!y || typeof y !== "object" || !isFinding(y.finding) || seen.has(y.finding) || (y.outcome !== "upheld" && y.outcome !== "dismissed") || (y.reason !== undefined && !isReason(y.reason))) return bad();
        seen.add(y.finding);
        return { finding: y.finding, outcome: y.outcome as "upheld" | "dismissed", ...(isReason(y.reason) ? { reason: y.reason } : {}) };
      });
      return { kind: "ruling", round: x.round, rulings };
    }
    default:
      return bad();
  }
}

/** The row's columns for one entry: run entries carry their run and decision, finding entries their finding. */
function columns(e: LogEntry): { finding: string; jobKey: string | null; runId: string | null; payload: Record<string, unknown> } {
  switch (e.kind) {
    case "round": return { finding: "", jobKey: e.jobKey, runId: e.runId, payload: { head: e.head } };
    case "tiebreak": return { finding: attemptColumn(e.attempt), jobKey: e.jobKey, runId: e.runId, payload: { attempt: e.attempt, findings: e.findings } };
    case "ruling": return { finding: "", jobKey: null, runId: null, payload: { rulings: e.rulings } };
    case "response": return { finding: e.finding, jobKey: null, runId: null, payload: { response: e.response, ...(e.reason === undefined ? {} : { reason: e.reason }) } };
    case "ruling_response": return { finding: e.finding, jobKey: null, runId: null, payload: { builder: e.builder } };
    case "kk_decision": return { finding: e.finding, jobKey: null, runId: null, payload: { decision: e.decision } };
  }
}

interface Row { kind: string; round: number; finding: string; job_key: string | null; run_id: string | null; payload: unknown }

/** A row read back as an entry; a row that breaks the write rules is a store bug, refused as inconsistent. */
function entryOf(r: Row): LogEntry {
  const p = (r.payload && typeof r.payload === "object" ? r.payload : {}) as Record<string, unknown>;
  const raw: Record<string, unknown> = { kind: r.kind, round: r.round };
  if (r.kind === "round") Object.assign(raw, { head: p.head, runId: r.run_id, jobKey: r.job_key });
  // The payload's attempt must agree with the `finding` column, which keeps each attempt's key apart (checked below). A
  // row from c2-b-2b-1's writer has no `attempt` in its payload: with `finding` = '' it is attempt 1 (Codex PR548-r1).
  else if (r.kind === "tiebreak") Object.assign(raw, { attempt: p.attempt === undefined && r.finding === "" ? 1 : p.attempt, findings: p.findings, runId: r.run_id, jobKey: r.job_key });
  else if (r.kind === "ruling") raw.rulings = p.rulings;
  else Object.assign(raw, { finding: r.finding, response: p.response, reason: p.reason, builder: p.builder, decision: p.decision });
  try {
    const e = checkEntry(raw);
    if (columns(e).finding !== r.finding) throw new ReviewLogError("review-log-invalid");
    return e;
  } catch {
    throw new ReviewLogError("review-log-inconsistent");
  }
}

const same = (a: LogEntry, b: LogEntry): boolean => JSON.stringify(a) === JSON.stringify(b);

/**
 * The driver's request of the decision `jobKey`, rebuilt from the PR's log, or null when the log does not hold it. The job
 * key is the check: whatever is rebuilt must hash to it. A re-review after an all-dismissed tie-break is the one review
 * whose key also names the ruled round, so the rulings before it are tried as that round.
 */
export function requestFromLog(pr: PrRef, entries: readonly LogEntry[], jobKey: string): OpenRun | null {
  const e = entries.find((x): x is Extract<LogEntry, { kind: "round" | "tiebreak" }> => (x.kind === "round" || x.kind === "tiebreak") && x.jobKey === jobKey);
  if (!e) return null;
  const rounds = entries.filter((x): x is Extract<LogEntry, { kind: "round" }> => x.kind === "round");
  const tries: ReviewRunRequest[] = [];
  if (e.kind === "tiebreak") {
    const head = rounds.find((r) => r.round === e.round)?.head;
    if (head === undefined) return null;
    const tieBreak = { round: e.round, findings: e.findings, ...(e.attempt === 1 ? {} : { attempt: e.attempt }) };
    tries.push({ ...pr, head, kind: "tie-break", round: rounds.length, tieBreak });
  } else {
    tries.push({ ...pr, head: e.head, kind: "review", round: e.round });
    for (const r of entries) {
      if (r.kind !== "ruling" || r.round >= e.round) continue;
      const dismissedByKk = new Set(entries.flatMap((x) => (x.kind === "kk_decision" && x.round === r.round && x.decision === "dismiss" ? [x.finding] : [])));
      const settled = r.rulings.filter((x) => x.outcome === "dismissed" || dismissedByKk.has(x.finding)).map((x) => x.finding);
      tries.push({ ...pr, head: e.head, kind: "review", round: e.round, settled, reReviewOf: r.round });
    }
  }
  const req = tries.find((t) => jobKeyOf(t) === jobKey);
  return req ? { runId: e.runId, jobKey, req } : null;
}

/** A request with its id lists in one order, as the log keeps them. */
const comparable = (r: ReviewRunRequest): ReviewRunRequest => ({
  ...r, ...(r.settled ? { settled: [...r.settled].sort() } : {}), ...(r.tieBreak ? { tieBreak: { ...r.tieBreak, findings: [...r.tieBreak.findings].sort() } } : {}),
});

export class PrismaReviewLogStore {
  constructor(private readonly db: ReviewLogTxLike, private readonly timeoutMs = 10_000) {}

  private tx<T>(fn: (tx: any) => Promise<T>): Promise<T> {
    return this.db.$transaction(
      async (tx: any) => {
        await tx.$queryRaw`SELECT set_config('statement_timeout', ${String(this.timeoutMs)}, true) AS statement_timeout`;
        return fn(tx);
      },
      { timeout: this.timeoutMs, maxWait: this.timeoutMs },
    );
  }

  /**
   * Appends one entry. The same entry written twice is one row (`existing`); a different entry with the same key (or a
   * run or decision already logged under another key) is refused with `review-log-conflict` and changes nothing.
   */
  async append(prIn: PrRef, entryIn: LogEntry): Promise<"inserted" | "existing"> {
    const [out] = await this.appendMany(prIn, [entryIn]);
    return out as "inserted" | "existing";
  }

  /**
   * c2-b-2b-2: appends several entries of one PR in one transaction under the PR's lock, in order, all or none. A reader
   * (an `advance` choosing a tie-break) sees none of them or all of them, so the Builder's answers to a round never reach
   * the driver half written. Any refusal rolls back every entry of the call.
   */
  async appendMany(prIn: PrRef, entriesIn: readonly LogEntry[]): Promise<("inserted" | "existing")[]> {
    const pr = checkPr(prIn);
    if (!Array.isArray(entriesIn) || entriesIn.length === 0 || entriesIn.length > MAX_APPEND) return bad();
    const wanted = Array.from(entriesIn as unknown[], checkEntry);
    return this.tx(async (tx) => {
      await this.lock(tx, pr);
      return this.appendLocked(tx, pr, wanted);
    });
  }

  /**
   * One writer per PR at a time, and the log with a new entry must still fold (pre-review M3): the table is append-only,
   * so an entry the fold would refuse (a late response after its ruling, a finding the verdict does not have, a response
   * to a round still running) would break the PR's history for good.
   */
  private async lock(tx: any, pr: PrRef): Promise<void> {
    await tx.$queryRaw`SELECT 1 AS locked FROM (SELECT pg_advisory_xact_lock(hashtext(${`review_log:${pr.projectId}:${pr.prNumber}`}))) AS l`;
  }

  /** The entries, judged and written in order inside the caller's transaction, which holds the PR's lock. */
  private async appendLocked(tx: any, pr: PrRef, wanted: readonly LogEntry[]): Promise<("inserted" | "existing")[]> {
    const runIds = [...new Set(wanted.flatMap((e) => (e.kind === "round" || e.kind === "tiebreak" ? [e.runId] : [])))];
    if (runIds.length > 0) {
      // Pre-review r2 L2: a run entry names a run of this PR's own project.
      const own: { n: number }[] = await tx.$queryRaw`
        SELECT count(*)::int AS n FROM "run" WHERE "id" = ANY(${runIds}::uuid[]) AND "project_id" = ${pr.projectId}::uuid`;
      if (Number(own[0]?.n) !== runIds.length) throw new ReviewLogError("review-log-invalid");
    }
    // Read once: under the lock the PR's log changes only by this call's own inserts, added to `log` as they are made.
    const loaded = await load(tx, pr, runIds);
    const log: LogEntry[] = [...loaded.entries];
    const out: ("inserted" | "existing")[] = [];
    for (const entry of wanted) {
      if (log.some((e) => same(e, entry))) { out.push("existing"); continue; }
      // Every new entry is judged on the log under the lock: what `accepts` refuses is never written.
      if (!accepts(entry, log, loaded.verdicts, loaded.runs)) throw new ReviewLogError("review-log-conflict");
      const c = columns(entry);
      const ins: { id: string }[] = await tx.$queryRaw`
        INSERT INTO "review_log" ("project_id", "pr_number", "kind", "round", "finding", "job_key", "run_id", "payload")
        VALUES (${pr.projectId}::uuid, ${pr.prNumber}, ${entry.kind}, ${entry.round}, ${c.finding}, ${c.jobKey}, ${c.runId}::uuid, ${JSON.stringify(c.payload)}::jsonb)
        ON CONFLICT DO NOTHING RETURNING "id"::text AS id`;
      // The entry is not in the PR's log, so a twin here is a run or decision already logged elsewhere.
      if (ins.length !== 1) throw new ReviewLogError("review-log-conflict");
      log.push(entry);
      out.push("inserted");
    }
    return out;
  }

  /**
   * c2-b-2b-3a: starts one decision of the driver. Its task, its `queued` run and its log entry are one transaction under
   * the PR's lock, so a run never exists without its entry and a refused entry (`review-log-conflict`: the history moved
   * on since the driver read it) leaves nothing behind. A decision already started returns its run. Nothing is called and
   * no job is added here: the caller adds the job after this returns, and `openRuns` finds a run whose job was lost.
   */
  async startRun(reqIn: ReviewRunRequest, jobKey: string, limits: RunLimits): Promise<{ runId: string; started: boolean }> {
    const pr = checkPr(reqIn);
    const req = reqIn;
    if (jobKeyOf(req) !== jobKey) return bad();
    const { model, maxTurns, maxSeconds, maxCostUsd } = limits;
    const whole = (n: unknown): boolean => typeof n === "number" && Number.isSafeInteger(n) && n >= 1 && n <= PG_INT_MAX;
    if (typeof model !== "string" || model.length === 0 || model.length > 100 || !whole(maxTurns) || !whole(maxSeconds)) return bad();
    if (typeof maxCostUsd !== "number" || !(maxCostUsd >= 0.000001) || maxCostUsd > 999_999) return bad();
    const entryFor = (runId: string): LogEntry => checkEntry(req.kind === "tie-break"
      ? { kind: "tiebreak", round: req.tieBreak?.round, attempt: req.tieBreak?.attempt ?? 1, findings: req.tieBreak?.findings, runId, jobKey }
      : { kind: "round", round: req.round, head: req.head, runId, jobKey });
    entryFor("00000000-0000-4000-8000-000000000000"); // a bad request is refused before any query
    const title = `${req.kind === "review" ? "Review" : "Second review"} of pull request ${pr.prNumber}`;
    return this.tx(async (tx) => {
      await this.lock(tx, pr);
      const twin: { run_id: string }[] = await tx.$queryRaw`
        SELECT "run_id"::text AS run_id FROM "review_log"
        WHERE "project_id" = ${pr.projectId}::uuid AND "pr_number" = ${pr.prNumber} AND "job_key" = ${jobKey}`;
      if (twin[0]) return { runId: twin[0].run_id, started: false };
      const [task]: { id: string }[] = await tx.$queryRaw`
        INSERT INTO "task" ("project_id", "kind", "assignee", "title", "status", "updated_at")
        VALUES (${pr.projectId}::uuid, 'review', 'agent', ${title}, 'running', now()) RETURNING "id"::text AS id`;
      const [run]: { id: string }[] = await tx.$queryRaw`
        INSERT INTO "run" ("task_id", "project_id", "role", "model", "max_turns", "max_seconds", "max_cost_usd", "updated_at")
        VALUES (${task?.id}::uuid, ${pr.projectId}::uuid, 'reviewer', ${model}, ${maxTurns}, ${maxSeconds}, ${maxCostUsd.toFixed(6)}::numeric, now())
        RETURNING "id"::text AS id`;
      const runId = (run as { id: string }).id;
      await this.appendLocked(tx, pr, [entryFor(runId)]);
      // What `openRuns` would rebuild must be what was asked for (the key covers neither the findings nor the settled ids),
      // or a lost job could never be added again.
      const again = requestFromLog(pr, (await readRows(tx, pr)).map(entryOf), jobKey);
      if (!again || !isDeepStrictEqual(comparable(again.req), comparable(req))) throw new ReviewLogError("review-log-conflict");
      return { runId, started: true };
    });
  }

  /**
   * c2-b-2b-3a: the started decisions whose run is still open, oldest first, each with the driver's request rebuilt from
   * the log. The scheduled tick adds their jobs again: a job that still exists has the same id, so the queue drops the
   * copy, and one that was lost (the worker died between `startRun` and the queue, or Redis lost it) runs, or answers
   * from its run's own log, with no second call. A PR whose log cannot be read is listed in `failed`, never thrown; `truncated` says
   * that more open runs exist than `limit`.
   */
  async openRuns(limit = 100): Promise<{ runs: OpenRun[]; failed: PrRef[]; truncated: boolean }> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) return bad();
    return this.tx(async (tx) => {
      const rows: { project_id: string; pr_number: number; job_key: string }[] = await tx.$queryRaw`
        SELECT l."project_id"::text AS project_id, l."pr_number", l."job_key" FROM "review_log" l JOIN "run" r ON r."id" = l."run_id"
        WHERE l."kind" IN ('round', 'tiebreak') AND r."status" IN ('queued', 'running') ORDER BY l."created_at", l."id" LIMIT ${limit + 1}`;
      const out = { runs: [] as OpenRun[], failed: [] as PrRef[], truncated: rows.length > limit };
      for (const r of rows.slice(0, limit)) {
        const pr = checkPr({ projectId: r.project_id, prNumber: r.pr_number });
        let entries: LogEntry[];
        try { entries = (await readRows(tx, pr)).map(entryOf); } catch (e) {
          // Only a log that cannot be trusted is skipped; a failed query has ended the transaction.
          if (!(e instanceof ReviewLogError)) throw e;
          out.failed.push(pr);
          continue;
        }
        const found = requestFromLog(pr, entries, r.job_key);
        if (found) out.runs.push(found); else out.failed.push(pr);
      }
      return out;
    });
  }

  /**
   * c2-b-2b-3b: ends the task of every started decision whose run has ended (`done` when the run succeeded, else
   * `failed`), and returns how many. Asking again changes nothing, so a crash between the run's end and its task's is
   * repaired by the next call.
   */
  async endTasks(): Promise<number> {
    return this.tx(async (tx) => {
      const rows: { id: string }[] = await tx.$queryRaw`
        UPDATE "task" t SET "status" = (CASE WHEN r."status" = 'succeeded' THEN 'done' ELSE 'failed' END)::task_status, "updated_at" = now()
        FROM "run" r JOIN "review_log" l ON l."run_id" = r."id"
        WHERE r."task_id" = t."id" AND t."kind" = 'review' AND t."status" IN ('ready', 'blocked', 'running')
          AND r."status" NOT IN ('queued', 'running') RETURNING t."id"::text AS id`;
      return rows.length;
    });
  }

  /** c2-b-2b-3c-2: the PR's entries of one round, as the tie-break reads both sides and its own stored ruling. */
  async roundEntries(prIn: PrRef, round: number): Promise<LogEntry[]> {
    const pr = checkPr(prIn);
    if (!isRound(round)) return bad();
    return this.tx(async (tx) => (await readRows(tx, pr)).map(entryOf).filter((e) => e.round === round));
  }

  /** The PR's history for the forge's current head and CI result (validated by `parseHistory` inside the fold). */
  async history(prIn: PrRef, head: string, ci: { sha: string; green: boolean } | null): Promise<ReviewHistory> {
    const pr = checkPr(prIn);
    if (typeof head !== "string" || !SHA.test(head)) return bad();
    checkCi(ci);
    return this.tx(async (tx) => {
      const { entries, verdicts, runs } = await load(tx, pr);
      return historyFromLog({ head, ci: checkCi(ci), entries, verdicts, runs });
    });
  }

  /** c2-b-1's `runState` port: the decision's run entry, whether its verdict or ruling is stored, and its run row. */
  async runState(jobKey: string): Promise<RunState> {
    if (typeof jobKey !== "string" || !HEX64.test(jobKey)) return bad();
    return this.tx(async (tx) => {
      const rows: (Row & { project_id: string; pr_number: number })[] = await tx.$queryRaw`
        SELECT "project_id"::text AS project_id, "pr_number", "kind", "round", "finding", "job_key", "run_id"::text AS run_id, "payload"
        FROM "review_log" WHERE "job_key" = ${jobKey}`;
      const row = rows[0];
      if (!row) return null;
      const e = entryOf(row);
      if (e.kind !== "round" && e.kind !== "tiebreak") throw new ReviewLogError("review-log-inconsistent");
      // The run row is read before the result (pre-review M2): writers store the result, then end the run, so under
      // READ COMMITTED a run read as ended already has its stored result visible to the next statement.
      const runs = await readRuns(tx, [e.runId]);
      const stored: { found: number }[] = e.kind === "round"
        ? await tx.$queryRaw`
            SELECT 1 AS found FROM "review_verdict" v JOIN "commit" c ON c."id" = v."commit_id"
            WHERE c."project_id" = ${row.project_id}::uuid AND c."sha" = ${e.head} AND v."round" = ${e.round + 1} AND v."reviewer" = 'codex' LIMIT 1`
        : await tx.$queryRaw`
            SELECT 1 AS found FROM "review_log"
            WHERE "project_id" = ${row.project_id}::uuid AND "pr_number" = ${row.pr_number} AND "kind" = 'ruling' AND "round" = ${e.round} LIMIT 1`;
      return runStateOf(e, stored.length > 0, runs.get(e.runId));
    });
  }

  /** The driver's `sidesPending` port: the newest ruling upheld a finding the Builder has not answered (see `sidesPending`). */
  async sidesPending(prIn: PrRef): Promise<boolean> {
    const pr = checkPr(prIn);
    return this.tx(async (tx) => sidesPending((await readRows(tx, pr)).map(entryOf)));
  }

  /** c2-b-1's `prBusy` port: any review or tie-break run of this PR still queued or running. */
  async prBusy(prIn: PrRef): Promise<boolean> {
    const pr = checkPr(prIn);
    return this.tx(async (tx) => {
      const rows: { busy: number }[] = await tx.$queryRaw`
        SELECT 1 AS busy FROM "review_log" l JOIN "run" r ON r."id" = l."run_id"
        WHERE l."project_id" = ${pr.projectId}::uuid AND l."pr_number" = ${pr.prNumber} AND l."kind" IN ('round', 'tiebreak')
          AND r."status" IN ('queued', 'running') LIMIT 1`;
      return rows.length > 0;
    });
  }
}

function checkCi(ci: unknown): { sha: string; green: boolean } | null {
  if (ci === null) return null;
  const c = ci as { sha?: unknown; green?: unknown } | undefined;
  if (!c || typeof c !== "object" || typeof c.sha !== "string" || !SHA.test(c.sha) || typeof c.green !== "boolean") return bad();
  return { sha: c.sha, green: c.green };
}

/** The PR's log rows; more than the cap is refused, never truncated. */
async function readRows(tx: any, pr: PrRef): Promise<Row[]> {
  const rows: Row[] = await tx.$queryRaw`
    SELECT "kind", "round", "finding", "job_key", "run_id"::text AS run_id, "payload" FROM "review_log"
    WHERE "project_id" = ${pr.projectId}::uuid AND "pr_number" = ${pr.prNumber}
    ORDER BY "round", "kind", "finding" LIMIT ${MAX_ROWS + 1}`;
  if (rows.length > MAX_ROWS) throw new ReviewLogError("review-log-too-large");
  return rows;
}

/**
 * The PR's entries, the run rows of its run entries and the Codex verdicts of its round heads. Run rows are read before
 * the verdicts (pre-review M2): a run read as ended has its verdict visible to the later statement, so a round that
 * stored its verdict is never read as an `error` round.
 */
async function load(tx: any, pr: PrRef, newRunIds: readonly string[] = []): Promise<{ entries: LogEntry[]; verdicts: Map<string, StoredVerdict>; runs: Map<string, RunStatus> }> {
  const entries = (await readRows(tx, pr)).map(entryOf);
  const runEntries = entries.filter((e): e is Extract<LogEntry, { kind: "round" | "tiebreak" }> => e.kind === "round" || e.kind === "tiebreak");
  const runs = await readRuns(tx, [...new Set([...runEntries.map((e) => e.runId), ...newRunIds])]);
  const heads = [...new Set(entries.flatMap((e) => (e.kind === "round" ? [e.head] : [])))];
  const verdicts = new Map<string, StoredVerdict>();
  if (heads.length > 0) {
    const vs: { sha: string; round: number; verdict: string; n: number | null }[] = await tx.$queryRaw`
      SELECT c."sha", v."round", v."verdict"::text AS verdict,
             CASE WHEN jsonb_typeof(v."raw"->'findings') = 'array' THEN jsonb_array_length(v."raw"->'findings') END AS n
      FROM "review_verdict" v JOIN "commit" c ON c."id" = v."commit_id"
      WHERE c."project_id" = ${pr.projectId}::uuid AND v."reviewer" = 'codex' AND c."sha" = ANY(${heads}::text[])`;
    for (const v of vs) {
      const verdict = v.verdict === "pass" ? "PASS" : v.verdict === "changes_requested" ? "CHANGES_REQUESTED" : null;
      // Pre-review L1: a verdict whose raw reply has no findings list is refused, never read as 0 findings.
      if (verdict === null || v.n === null || v.n === undefined) throw new ReviewLogError("review-log-inconsistent");
      const n = Number(v.n);
      if (!Number.isSafeInteger(n) || n < 0) throw new ReviewLogError("review-log-inconsistent");
      // M1.1 stores round + 1 (check round >= 1); the fold reads M3.4's 0-based round.
      verdicts.set(verdictKey(v.sha, Number(v.round) - 1), { verdict, findings: n });
    }
  }
  return { entries, verdicts, runs };
}

async function readRuns(tx: any, ids: string[]): Promise<Map<string, RunStatus>> {
  const out = new Map<string, RunStatus>();
  if (ids.length === 0) return out;
  const rows: { id: string; status: string }[] = await tx.$queryRaw`
    SELECT "id"::text AS id, "status"::text AS status FROM "run" WHERE "id" = ANY(${ids}::uuid[])`;
  for (const r of rows) {
    if (!RUN_STATUSES.has(r.status)) throw new ReviewLogError("review-log-inconsistent");
    out.set(r.id, r.status as RunStatus);
  }
  return out;
}
