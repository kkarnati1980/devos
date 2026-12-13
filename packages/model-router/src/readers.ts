// M3.6-b2 readers (docs/modules/M3.6.md rules 18-20). They read the run engine's rows through a structural client
// (a Prisma client satisfies it) and hand the lanes JSON text, which the b1-i boundary then checks (rule 16h).
// Every call runs in one bounded read; a row this package cannot place is skipped, never guessed.
import type { Role } from "./index.js";

interface RunRow {
  id: string;
  status: string;
  model: string;
  endedAt?: Date | string | null;
  errors?: { type: string; message: string; countsAsAttempt: boolean; createdAt?: Date | string }[];
  artifacts?: { storagePath: string }[];
}

/** The reads one reader makes, inside one transaction. */
export interface ReaderTx {
  $queryRaw(strings: TemplateStringsArray, ...values: unknown[]): Promise<unknown>;
  // Rule 21 (Codex PR490-r1): the argument types are `never` and the results `unknown`, so the generated Prisma client's
  // own (generic) delegate methods satisfy this shape; each reader checks the shape of what it gets back (`call`).
  run: { findMany(args: never): Promise<unknown> };
  appSettings: { findFirst(args: never): Promise<unknown> };
  costEntry: { groupBy(args: never): Promise<unknown> };
}
// Called as a method of its delegate, so the real client keeps its `this`.
function call<T>(delegate: object, method: string, args: object): Promise<T> {
  return (delegate as Record<string, (a: object) => Promise<unknown>>)[method]!(args) as Promise<T>;
}

export interface ReaderDb {
  $transaction<T>(fn: (tx: ReaderTx) => Promise<T>, options?: { timeout?: number; maxWait?: number; isolationLevel?: "RepeatableRead" }): Promise<T>;
}

/** Rule 21 (ADR-0011 §9): every read is one RepeatableRead transaction with a 10 s deadline and a transaction-local 5 s statement_timeout. */
// RepeatableRead: the run and its errors and artifacts are separate statements, so one snapshot keeps a run's status and
// its errors from different moments apart when M1.5 retries it mid-read (Codex PR487-r2).
const TX = { timeout: 10_000, maxWait: 10_000, isolationLevel: "RepeatableRead" as const };
const STATEMENT_TIMEOUT_MS = "5000";
function bounded<T>(db: ReaderDb, fn: (tx: ReaderTx) => Promise<T>): Promise<T> {
  return db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT set_config('statement_timeout', ${STATEMENT_TIMEOUT_MS}, true) AS statement_timeout`;
    return fn(tx);
  }, TX);
}

const FINISHED = ["succeeded", "failed", "limit_hit", "cancelled"] as const;
const MAX_RUNS = 10_000;
const PAGE_SIZE = 1_000;
/** Rule 18b: a run is settled only when it has ended and its newest error is earlier than ended_at (the columns are read at millisecond precision, so an equal reading is unsettled), with no slack (a retry's error can land seconds after the previous end); otherwise it is mid-retry and is read on the next call. */
function wellFormed(r: RunRow): boolean {
  if (r === null || typeof r !== "object") return false;
  for (const f of [r.id, r.status, r.model]) if (typeof f !== "string" || f === "") return false;
  // errors and artifacts must be arrays (a missing or null list is a wrong shape, never an empty one), and a failed run must carry the error that explains it: without it decideNext would count the failure as uncounted (Codex PR493-r2, pre-review).
  if (!Array.isArray(r.errors) || !Array.isArray(r.artifacts)) return false;
  if (r.status === "failed" && r.errors.length === 0) return false;
  for (const e of r.errors) if (e === null || typeof e !== "object" || typeof e.type !== "string" || e.type === "" || typeof e.message !== "string" || typeof e.countsAsAttempt !== "boolean") return false;
  for (const x of r.artifacts) if (x === null || typeof x !== "object" || typeof x.storagePath !== "string") return false;
  return true;
}
function settled(r: RunRow): boolean {
  if (!wellFormed(r)) return false; // rule 21 (Codex PR493-r2): a row whose shape this reader cannot place is never reported; it defers, as a mid-retry run does
  if (!(FINISHED as readonly string[]).includes(r.status)) return false; // reopened by markRunning: still in flight (Codex PR490-r1)
  if (r.endedAt == null) return false;
  const ended = new Date(r.endedAt).getTime();
  if (!Number.isFinite(ended)) return false;
  const errs = r.errors ?? [];
  if (errs.length === 0) return true;
  const last = errs[errs.length - 1]!.createdAt;
  if (last == null) return false; // an error whose time is unknown cannot be shown to predate ended_at (Codex PR490-r2)
  const t = new Date(last).getTime();
  return Number.isFinite(t) && t < ended;
}

/**
 * Rule 18/18c: a task's finished runs as the history JSON text, oldest first, or `undefined` (read again later) when any run is mid-retry or none is settled. Queued and running runs are not in it.
 * `errorType` is the type of the run's newest `run_error`; `errors` are the run's
 * messages, oldest first; `artifacts` are the run's storage paths. A run's diff is not stored (it is a git diff
 * between the run's SHAs), so the reader leaves `diff` out and b3 adds it.
 */
export async function readHistoryJson(db: ReaderDb, taskId: string): Promise<string | undefined> {
  if (typeof taskId !== "string" || taskId === "") throw new TypeError("taskId must be a non-empty string");
  // Rule 18b/21: the settled check runs on every row as it is read, in pages of PAGE_SIZE inside the one snapshot, so the
  // 10,000-run cap counts settled runs only and no window can hide a settled run (Codex PR489-r2).
  // Rule 18c: any mid-retry run, or no settled run at all, is a defer (`undefined`), never a partial or empty history that readHistory refuses.
  let deferred = false;
  const done = await bounded(db, async (tx) => {
    const out: RunRow[] = [];
    let cursor: string | undefined;
    for (;;) {
      const page = await call<RunRow[]>(tx.run, "findMany", {
        // Every run of the task (Codex PR493-r1): a run that is queued or running, including one M1.5 reopened with markRunning (status running, endedAt cleared), is in flight, so the whole read defers (rule 18c). Nothing is filtered by status here.
        where: { taskId },
        orderBy: [{ attempt: "asc" }, { createdAt: "asc" }, { id: "asc" }],
        take: PAGE_SIZE,
        ...(cursor === undefined ? {} : { cursor: { id: cursor }, skip: 1 }),
        select: {
          id: true, status: true, model: true, endedAt: true,
          errors: { orderBy: [{ createdAt: "asc" }, { id: "asc" }], select: { type: true, message: true, countsAsAttempt: true, createdAt: true } },
          artifacts: { orderBy: [{ createdAt: "asc" }, { id: "asc" }], select: { storagePath: true } },
        },
      });
      if (!Array.isArray(page)) { deferred = true; return out; }
      for (const r of page) {
        if (!settled(r)) { deferred = true; continue; }
        out.push(r);
        if (out.length > MAX_RUNS) throw new RangeError(`a task has more than ${MAX_RUNS} finished runs`);
      }
      if (page.length < PAGE_SIZE) return out;
      const lastId = (page[page.length - 1] as RunRow | null)?.id;
      if (typeof lastId !== "string") { deferred = true; return out; }
      cursor = lastId;
    }
  });
  if (deferred || done.length === 0) return undefined;
  return JSON.stringify(done.map((r) => {
    const errs = r.errors ?? [];
    // The newest error is the run's terminal outcome (M1.5 can append errors to a retried run), so a late policy or budget stop is never masked by an earlier counted error (Codex PR487-r1).
    const pick = errs.at(-1);
    const out: Record<string, unknown> = { runId: r.id, status: r.status, model: r.model };
    if (pick) out.errorType = pick.type;
    if (errs.length > 0) out.errors = errs.map((e) => e.message);
    const paths = (r.artifacts ?? []).map((a) => a.storagePath);
    if (paths.length > 0) out.artifacts = paths;
    return out;
  }));
}

/**
 * Rule 19: the router config as JSON text. Only `deadlockAttempts` comes from `app_settings` (the singleton row);
 * `role_model` holds a model id per role, not a tier, so it does not map onto the ladder and the models and roles stay
 * the defaults (design note, DEVOS-15 checklist). No row: the text is `undefined`, so the lanes use the defaults.
 */
export async function readConfigJson(db: ReaderDb): Promise<string | undefined> {
  const s = await bounded(db, (tx) => call<{ deadlockAttempts: number | string } | null>(tx.appSettings, "findFirst", { where: { singleton: true }, select: { deadlockAttempts: true } }));
  if (!s) return undefined;
  // Rule 19 (design note 18d): the value must be a finite integer, never coerced; anything else is a defer so the lanes use the defaults.
  const n = typeof s.deadlockAttempts === "string" ? (/^-?\d+$/.test(s.deadlockAttempts) ? Number(s.deadlockAttempts) : NaN) : s.deadlockAttempts;
  if (typeof n !== "number" || !Number.isInteger(n)) return undefined;
  return JSON.stringify({ deadlockAttempts: n });
}

/** Rule 20: spend in USD per role for one project, from `cost_entry`. Roles with no entry are 0. Costs are decimal strings in, numbers out. */
export async function spendByRole(db: ReaderDb, projectId: string): Promise<Record<Role, number>> {
  if (typeof projectId !== "string" || projectId === "") throw new TypeError("projectId must be a non-empty string");
  const rows = await bounded(db, (tx) => call<{ role: string; _sum?: { usd?: unknown } | null }[]>(tx.costEntry, "groupBy", { by: ["role"], where: { projectId }, _sum: { usd: true } }));
  const out: Record<Role, number> = { chief: 0, analyst: 0, architect: 0, builder: 0, tester: 0, reviewer: 0, release: 0, maintainer: 0 };
  for (const r of rows) {
    if (!Object.hasOwn(out, r.role)) continue;
    const n = Number(String(r._sum?.usd ?? 0));
    if (Number.isFinite(n) && n >= 0) out[r.role as Role] = n;
  }
  return out;
}
