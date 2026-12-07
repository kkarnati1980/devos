// M3.4-c2-b-2b-1 (docs/modules/M3.4.md, design note "The PR's review history is an append-only log"): the Postgres
// store of `review_log` and the three driver ports over it. It loads rows and hands them to the pure fold in
// review-log.ts; every row it reads is checked again with the same rules as a write, so a row the fold cannot trust is
// refused (`review-log-inconsistent`), never guessed. Each call is one transaction bounded by a statement timeout
// (ADR-0011 §9). Entries are never updated: the table rejects UPDATE and TRUNCATE by trigger.
import { REASON_CAP, type ReviewHistory } from "@devos/review";
import { historyFromLog, runStateOf, verdictKey, ReviewLogError, type LogEntry, type RunState, type RunStatus, type StoredVerdict } from "./review-log.js";
import { MAX_TIEBREAK_ATTEMPTS, type PrRef } from "./review-driver.js";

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
      return { kind: "tiebreak", round: x.round, attempt: x.attempt, runId: x.runId, jobKey: x.jobKey };
    case "response":
      if (!isFinding(x.finding) || (x.response !== "accepted" && x.response !== "disputed")) return bad();
      // c2-b-2b-3 decision 4: only a dispute has a reason (1..2000 characters, as the tie-break request takes it).
      if (x.reason === undefined) return { kind: "response", round: x.round, finding: x.finding, response: x.response };
      if (x.response !== "disputed" || typeof x.reason !== "string" || x.reason.trim().length === 0 || x.reason.length > REASON_CAP
        // jsonb refuses NUL and unpaired surrogates: refused here as invalid, never a raw database error (pre-review L1).
        || x.reason.includes("\u0000") || /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(x.reason)) return bad();
      return { kind: "response", round: x.round, finding: x.finding, response: x.response, reason: x.reason };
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
        if (!y || typeof y !== "object" || !isFinding(y.finding) || seen.has(y.finding) || (y.outcome !== "upheld" && y.outcome !== "dismissed")) return bad();
        seen.add(y.finding);
        return { finding: y.finding, outcome: y.outcome as "upheld" | "dismissed" };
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
    case "tiebreak": return { finding: attemptColumn(e.attempt), jobKey: e.jobKey, runId: e.runId, payload: { attempt: e.attempt } };
    case "ruling": return { finding: "", jobKey: null, runId: null, payload: { rulings: e.rulings } };
    case "response": return { finding: e.finding, jobKey: null, runId: null, payload: e.reason === undefined ? { response: e.response } : { response: e.response, reason: e.reason } };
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
  else if (r.kind === "tiebreak") {
    // Pre-review (c2-b-2b-2) L2: the attempt is read from the `finding` column ('' = 1, 'attempt-n' = n), so a row written
    // before attempts existed (payload {}) still reads as attempt 1; a payload attempt that disagrees is refused.
    const m = /^attempt-([2-9])$/.exec(r.finding);
    const attempt = r.finding === "" ? 1 : m ? Number(m[1]) : NaN;
    if (p.attempt !== undefined && p.attempt !== attempt) throw new ReviewLogError("review-log-inconsistent");
    Object.assign(raw, { attempt, runId: r.run_id, jobKey: r.job_key });
  }
  else if (r.kind === "ruling") raw.rulings = p.rulings;
  else Object.assign(raw, { finding: r.finding, response: p.response, builder: p.builder, decision: p.decision, ...(p.reason === undefined ? {} : { reason: p.reason }) });
  try {
    const e = checkEntry(raw);
    if (columns(e).finding !== r.finding) throw new ReviewLogError("review-log-invalid");
    return e;
  } catch {
    throw new ReviewLogError("review-log-inconsistent");
  }
}

const same = (a: LogEntry, b: LogEntry): boolean => JSON.stringify(a) === JSON.stringify(b);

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
   * c2-b-2b-2 (pre-review r2 M1): appends several entries of one PR in one transaction under the PR's lock, in order,
   * all or none. A reader (an `advance` choosing a tie-break) sees either none of them or all of them, so the Builder's
   * answers to a round never reach the driver half written. Any refusal rolls every entry of the call back.
   */
  async appendMany(prIn: PrRef, entriesIn: readonly LogEntry[]): Promise<("inserted" | "existing")[]> {
    const pr = checkPr(prIn);
    if (!Array.isArray(entriesIn) || entriesIn.length === 0 || entriesIn.length > MAX_APPEND) return bad();
    const entries = Array.from(entriesIn as unknown[], checkEntry);
    return this.tx(async (tx) => {
      // One writer per PR at a time, and the log with the new entry must still fold (pre-review M3): the table is
      // append-only, so an entry the fold would refuse (a late response after its ruling, a finding the verdict does
      // not have, a response to a round still running) would break the PR's history for good.
      await tx.$queryRaw`SELECT 1 AS locked FROM (SELECT pg_advisory_xact_lock(hashtext(${`review_log:${pr.projectId}:${pr.prNumber}`}))) AS l`;
      const out: ("inserted" | "existing")[] = [];
      for (const entry of entries) out.push(await this.appendIn(tx, pr, entry));
      return out;
    });
  }

  /** One entry inside the caller's transaction, after the PR's lock is held. */
  private async appendIn(tx: any, pr: PrRef, entry: LogEntry): Promise<"inserted" | "existing"> {
    const c = columns(entry);
    {
      if (entry.kind === "round" || entry.kind === "tiebreak") {
        // Pre-review r2 L2: a run entry names a run of this PR's own project.
        const own: { found: number }[] = await tx.$queryRaw`
          SELECT 1 AS found FROM "run" WHERE "id" = ${entry.runId}::uuid AND "project_id" = ${pr.projectId}::uuid`;
        if (own.length === 0) throw new ReviewLogError("review-log-invalid");
      }
      if (entry.kind === "round") {
        // Pre-review r2 L1: a new review round is the next round index (rounds 0..n-1 with no gap).
        const n: { n: number }[] = await tx.$queryRaw`
          SELECT count(*)::int AS n FROM "review_log"
          WHERE "project_id" = ${pr.projectId}::uuid AND "pr_number" = ${pr.prNumber} AND "kind" = 'round' AND "round" < ${entry.round}`;
        if (Number(n[0]?.n) !== entry.round) throw new ReviewLogError("review-log-conflict");
      } else if (entry.kind === "tiebreak") {
        // c2-b-2b-2: attempt n of a ruled round is enqueued only after attempt n-1 (each later one follows KK's approval).
        if (entry.attempt > 1) {
          const prev: { found: number }[] = await tx.$queryRaw`
            SELECT 1 AS found FROM "review_log"
            WHERE "project_id" = ${pr.projectId}::uuid AND "pr_number" = ${pr.prNumber} AND "kind" = 'tiebreak' AND "round" = ${entry.round}
              AND "finding" = ${attemptColumn(entry.attempt - 1)}`;
          if (prev.length === 0) throw new ReviewLogError("review-log-conflict");
        }
      } else {
        const loaded = await load(tx, pr);
        const lastHead = [...loaded.entries].reverse().find((e): e is Extract<LogEntry, { kind: "round" }> => e.kind === "round")?.head ?? "0".repeat(40);
        const known = loaded.entries.some((e) => same(e, entry));
        // Pre-review (c2-b-2b-2) H1: once a tie-break of round R is enqueued, Opus rules on the disputes it was given; a
        // new answer to round R would leave a finding without a ruling, so the paid ruling could never be stored.
        if (!known && entry.kind === "response" && loaded.entries.some((e) => e.kind === "tiebreak" && e.round === entry.round)) {
          throw new ReviewLogError("review-log-conflict");
        }
        if (!known) {
          try {
            historyFromLog({ head: lastHead, ci: null, entries: [...loaded.entries, entry], verdicts: loaded.verdicts, runs: loaded.runs });
          } catch {
            throw new ReviewLogError("review-log-conflict");
          }
        }
      }
      const ins: { id: string }[] = await tx.$queryRaw`
        INSERT INTO "review_log" ("project_id", "pr_number", "kind", "round", "finding", "job_key", "run_id", "payload")
        VALUES (${pr.projectId}::uuid, ${pr.prNumber}, ${entry.kind}, ${entry.round}, ${c.finding}, ${c.jobKey}, ${c.runId}::uuid, ${JSON.stringify(c.payload)}::jsonb)
        ON CONFLICT DO NOTHING RETURNING "id"::text AS id`;
      if (ins.length === 1) return "inserted";
      const rows: Row[] = await tx.$queryRaw`
        SELECT "kind", "round", "finding", "job_key", "run_id"::text AS run_id, "payload" FROM "review_log"
        WHERE "project_id" = ${pr.projectId}::uuid AND "pr_number" = ${pr.prNumber} AND "kind" = ${entry.kind} AND "round" = ${entry.round} AND "finding" = ${c.finding}`;
      const found = rows[0];
      if (found && same(entryOf(found), entry)) return "existing";
      throw new ReviewLogError("review-log-conflict");
    }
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

/**
 * The PR's entries, the run rows of its run entries and the Codex verdicts of its round heads. Run rows are read before
 * the verdicts (pre-review M2): a run read as ended has its verdict visible to the later statement, so a round that
 * stored its verdict is never read as an `error` round.
 */
async function load(tx: any, pr: PrRef): Promise<{ entries: LogEntry[]; verdicts: Map<string, StoredVerdict>; runs: Map<string, RunStatus> }> {
  const rows: Row[] = await tx.$queryRaw`
    SELECT "kind", "round", "finding", "job_key", "run_id"::text AS run_id, "payload" FROM "review_log"
    WHERE "project_id" = ${pr.projectId}::uuid AND "pr_number" = ${pr.prNumber}
    ORDER BY "round", "kind", "finding" LIMIT ${MAX_ROWS + 1}`;
  if (rows.length > MAX_ROWS) throw new ReviewLogError("review-log-too-large");
  const entries = rows.map(entryOf);
  const runEntries = entries.filter((e): e is Extract<LogEntry, { kind: "round" | "tiebreak" }> => e.kind === "round" || e.kind === "tiebreak");
  const runs = await readRuns(tx, runEntries.map((e) => e.runId));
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
