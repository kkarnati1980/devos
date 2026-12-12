// M3.6-b2 readers (docs/modules/M3.6.md rules 18-20). They read the run engine's rows through a structural client
// (a Prisma client satisfies it) and hand the lanes JSON text, which the b1-i boundary then checks (rule 16h).
// Every call runs in one bounded read; a row this package cannot place is skipped, never guessed.
import type { Role } from "./index.js";

interface RunRow {
  id: string;
  status: string;
  model: string;
  errors?: { type: string; message: string; countsAsAttempt: boolean }[];
  artifacts?: { storagePath: string }[];
}

export interface ReaderDb {
  run: { findMany(args: object): Promise<RunRow[]> };
  appSettings: { findFirst(args: object): Promise<{ deadlockAttempts: number | string } | null> };
  costEntry: { groupBy(args: object): Promise<{ role: string; _sum?: { usd?: unknown } | null }[]> };
}

const MAX_RUNS = 10_000;
const FINISHED = ["succeeded", "failed", "limit_hit", "cancelled"] as const;

/**
 * Rule 18: a task's finished runs as the history JSON text, oldest first. Queued and running runs are not in it.
 * `errorType` is the newest counted `run_error` of the run, else its newest `run_error`; `errors` are the run's
 * messages, oldest first; `artifacts` are the run's storage paths. A run's diff is not stored (it is a git diff
 * between the run's SHAs), so the reader leaves `diff` out and b3 adds it.
 */
export async function readHistoryJson(db: ReaderDb, taskId: string): Promise<string> {
  if (typeof taskId !== "string" || taskId === "") throw new TypeError("taskId must be a non-empty string");
  const rows = await db.run.findMany({
    where: { taskId, status: { in: [...FINISHED] } },
    orderBy: [{ attempt: "asc" }, { createdAt: "asc" }, { id: "asc" }],
    take: MAX_RUNS + 1,
    select: {
      id: true, status: true, model: true,
      errors: { orderBy: [{ createdAt: "asc" }, { id: "asc" }], select: { type: true, message: true, countsAsAttempt: true } },
      artifacts: { orderBy: [{ createdAt: "asc" }, { id: "asc" }], select: { storagePath: true } },
    },
  });
  if (rows.length > MAX_RUNS) throw new RangeError(`a task has more than ${MAX_RUNS} finished runs`);
  return JSON.stringify(rows.map((r) => {
    const errs = r.errors ?? [];
    const counted = errs.filter((e) => e.countsAsAttempt);
    const pick = (counted.length > 0 ? counted : errs).at(-1);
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
  const s = await db.appSettings.findFirst({ where: { singleton: true }, select: { deadlockAttempts: true } });
  if (!s) return undefined;
  return JSON.stringify({ deadlockAttempts: Number(s.deadlockAttempts) });
}

/** Rule 20: spend in USD per role for one project, from `cost_entry`. Roles with no entry are 0. Costs are decimal strings in, numbers out. */
export async function spendByRole(db: ReaderDb, projectId: string): Promise<Record<Role, number>> {
  if (typeof projectId !== "string" || projectId === "") throw new TypeError("projectId must be a non-empty string");
  const rows = await db.costEntry.groupBy({ by: ["role"], where: { projectId }, _sum: { usd: true } });
  const out: Record<Role, number> = { chief: 0, analyst: 0, architect: 0, builder: 0, tester: 0, reviewer: 0, release: 0, maintainer: 0 };
  for (const r of rows) {
    if (!Object.hasOwn(out, r.role)) continue;
    const n = Number(String(r._sum?.usd ?? 0));
    if (Number.isFinite(n) && n >= 0) out[r.role as Role] = n;
  }
  return out;
}
