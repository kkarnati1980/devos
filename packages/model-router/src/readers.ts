// M3.6-b2 readers (docs/modules/M3.6.md rules 18-20). They read the run engine's rows through a structural client
// (a Prisma client satisfies it) and hand the lanes JSON text, which the b1-i boundary then checks (rule 16h).
// Every call runs in one bounded read; a row this package cannot place is skipped, never guessed.
import type { Role } from "./index.js";

interface RunRow {
  id: string;
  status: string;
  model: string;
  endedAt?: Date | string | null;
  error?: string | null; // run.error: the analyst runner and the g1 CLI keep a failed run's reason here, with no run_error row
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
/**
 * Rules 18b, 21c (design note 18e): the reader reports only what the boundary cannot see, whether a run has settled. A run is settled when its status is
 * finished, `ended_at` is a Date or an ISO string, and EVERY error's `created_at` is a valid time strictly earlier than `ended_at` (a retry's error can land
 * after the previous end). It checks no shape, length or enum of a text field: `readHistory` owns those, and b3 treats its `bad_input` as a typed refusal.
 */
// A string must be a full ISO 8601 date-time with a zone (`new Date` also reads `12/13/2026` in the local zone; Codex PR494-r1 low).
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;
function asTime(v: unknown): number {
  if (v instanceof Date) return v.getTime();
  if (typeof v !== "string" || !ISO.test(v)) return Number.NaN;
  // `new Date` rolls an impossible day over (2026-02-30 becomes 2 March), so the calendar date must survive the round trip (Codex PR494-r2 low).
  const [y, m, d] = v.slice(0, 10).split("-").map(Number) as [number, number, number];
  // Date.UTC maps the years 0 to 99 to 1900 to 1999, so the year is set explicitly (Codex PR494-r3 low).
  const c = new Date(0);
  c.setUTCFullYear(y, m - 1, d);
  if (c.getUTCFullYear() !== y || c.getUTCMonth() !== m - 1 || c.getUTCDate() !== d) return Number.NaN;
  return new Date(v).getTime();
}
function settled(r: RunRow): boolean {
  if (r === null || typeof r !== "object") return false;
  if (!(FINISHED as readonly string[]).includes(r.status)) return false; // queued, running, or reopened by markRunning: still in flight (Codex PR490-r1)
  const ended = asTime(r.endedAt);
  if (!Number.isFinite(ended)) return false;
  for (const e of Array.isArray(r.errors) ? r.errors : []) {
    const t = asTime(e?.createdAt);
    if (!Number.isFinite(t) || !(t < ended)) return false; // an error whose time is unknown or not earlier cannot be shown to predate the end (Codex PR490-r2, PR493-r3)
  }
  return true;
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
          id: true, status: true, model: true, endedAt: true, error: true,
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
    const errs = Array.isArray(r.errors) ? r.errors : [];
    // The newest error is the run's terminal outcome (M1.5 can append errors to a retried run), so a late policy or budget stop is never masked by an earlier counted error (Codex PR487-r1).
    const pick = errs.at(-1);
    const out: Record<string, unknown> = { runId: r.id, status: r.status, model: r.model };
    if (pick) out.errorType = pick.type;
    if (errs.length > 0) out.errors = errs.map((e) => e.message);
    else if (r.status === "failed") {
      // Rule 21c (18e): a failed run with no run_error row keeps its reason in run.error. It is reported as a counted `internal` failure, so the ladder escalates instead of retrying for ever or counting nothing.
      // A budget pause is not an attempt (ADR-0009 §3): the analyst runner closes a run the engine refused because the project is paused as `analyst-run-paused` (apps/api/src/analyst-runner.ts finishTask), and that is reported as `budget_exceeded`, so decideNext does not count it. Any other reason, an abandoned run included, is a counted `internal`.
      out.errorType = r.error === "analyst-run-paused" ? "budget_exceeded" : "internal";
      if (typeof r.error === "string" && r.error !== "") out.errors = [r.error];
    }
    const paths = (Array.isArray(r.artifacts) ? r.artifacts : []).map((a) => a.storagePath);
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
