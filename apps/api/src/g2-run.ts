// DEVOS-258 (docs/modules/G2-run.md): the G2 throwaway-project run. A seed step creates one throwaway project
// (`devos-g2-run`) with two test decision cards. The rest goes through the product path: KK approves one card and
// rejects the other in the dashboard (M2.3), the M2.6 scheduled sync mirrors the project into Linear (only it, through
// the M2.6-c allow-list), and KK removes it from the dashboard (M2.5 archive → purge → leftover scan).
// The report reads stored rows only and prints fixed codes, ids and counts: no card text, no error text, no secret.
// Part 1a (DEVOS-260, contract design note "One connection, one statement per read"): the pure core. The report
// is a total function of stored rows (`G2Rows`); the store that reads them on the lock connection, and the step that
// seeds, follow below (part 1b, DEVOS-266).
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { PROJECT_LOCK_SQL } from "./approvals.js";
import { linearSyncOn, syncProjectSlugs } from "./linear-sync-runtime.js";

export const G2_SLUG = "devos-g2-run";
export const G2_APPROVE = "g2-run.approve-me";
export const G2_REJECT = "g2-run.reject-me";
export const G2_ACTIONS = [G2_APPROVE, G2_REJECT] as const;
export type G2Action = (typeof G2_ACTIONS)[number];

/** The two tasks and their cards (decision 3). The card text tells KK which button to press. */
export const G2_PLAN = {
  project: { slug: G2_SLUG, name: "G2 run (throwaway test project)" },
  milestone: { ordinal: 1, name: "G2 run", gateName: "G2" },
  module: { key: "G2R.1", title: "G2 run test module", lane: 1, contractPath: "docs/modules/G2-run.md" },
  tasks: [
    { action: G2_APPROVE, title: "G2 run: approve me", reason: "G2 test card 1 of 2. Please press Approve. This test task does nothing; approving it only proves the approval flow works." },
    { action: G2_REJECT, title: "G2 run: reject me", reason: "G2 test card 2 of 2. Please press Reject. This test task does nothing; rejecting it only proves a rejected card keeps its task blocked." },
  ],
} as const;

export interface G2Card {
  action: string; id: string; status: string; taskStatus: string | null;
}
export interface G2Rows {
  project: { id: string; stage: string } | null;
  /** Codex PR278-r1: the project carries this run's own `g2-run.seeded` marker (a project that merely has the slug does not). */
  owned: boolean;
  /** The newest card per action, with the status of the task it blocks. */
  cards: G2Card[];
  /** The project's Linear `resource` rows: the project row(s) ever created, and how many rows are still active. */
  linear: { projectRows: number; active: number };
  /** The newest stored leftover scan (`teardown.scan`), as counts. */
  lastScan: { hits: number; errors: number } | null;
}

export type G2Exit = 0 | 1 | 3;
/**
 * Design note (review-round limit on PR #278, contract decision 4): the report line carries its raw evidence, and the
 * phase is a pure, total function of that evidence alone (`g2Phase`). The server check recomputes the same function
 * and accepts a line only when it agrees, so no line can carry evidence that contradicts its phase.
 */
export interface G2Evidence {
  stage: string;
  owned: boolean;
  /** Card status by action; an absent key is a missing card. */
  cards: Record<string, string>;
  /** The stored status of the task each card blocks, by action (`missing` when no task is linked). */
  tasks: Record<string, string>;
  linearProjectRows: number;
  linearActive: number;
  /** The newest stored leftover scan; both present or both absent. */
  scanHits?: number;
  scanErrors?: number;
}
export interface G2Phase { phase: string; code: string; exit: G2Exit }
export type G2Report = G2Phase & Partial<G2Evidence> & { projectId?: string };

const INACTIVE = new Set(["archived", "purged"]);
/**
 * Codex PR287-r1: the only values a stored status may carry into the line (the Prisma enums ProjectStage, ApprovalStatus,
 * TaskStatus). Anything else becomes `unknown` (and the phase `fail-unknown-status`), so no free text read from a row can
 * reach the output through a status field.
 */
const STAGES = new Set(["intake", "provisioning", "building", "preview", "live", "archived", "purged"]);
const CARD_STATUSES = new Set(["pending", "approved", "rejected", "expired"]);
const TASK_STATUSES = new Set(["blocked", "ready", "running", "done", "failed", "deadlocked", "missing"]);
const known = (set: Set<string>, v: string): string => (set.has(v) ? v : "unknown");

/** A stored count as evidence: a non-negative whole number as is, anything else -1 (which g2Phase fails as fail-bad-count). */
const count = (v: unknown): number => (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : -1);

/** The evidence of a seeded project, from stored rows (only this run's two actions). */
export function g2Evidence(r: G2Rows): G2Evidence {
  const mine = r.cards.filter((c) => (G2_ACTIONS as readonly string[]).includes(c.action));
  return {
    stage: known(STAGES, r.project?.stage ?? ""),
    owned: r.owned,
    cards: Object.fromEntries(mine.map((c) => [c.action, known(CARD_STATUSES, c.status)])),
    tasks: Object.fromEntries(mine.map((c) => [c.action, known(TASK_STATUSES, c.taskStatus ?? "missing")])),
    linearProjectRows: count(r.linear?.projectRows),
    linearActive: count(r.linear?.active),
    // Codex PR287-r3: a stored scan always yields both counts, each a whole number or -1, so neither a missing nor a
    // non-numeric count can pass as "no scan" or reach the line as text.
    ...(r.lastScan ? { scanHits: count(r.lastScan.hits), scanErrors: count(r.lastScan.errors) } : {}),
  };
}

/** Decision 4: the phase from the evidence alone. Every contradiction is a `fail-*`; only the full sequence is `done`. */
export function g2Phase(e: G2Evidence): G2Phase {
  const fail = (code: string): G2Phase => ({ phase: "fail", code: `fail-${code}`, exit: 1 });
  const wait = (phase: string, code = phase): G2Phase => ({ phase, code, exit: 3 });
  // Codex PR278-r1 (high): a project with the slug that this run did not seed is never read as the run's evidence.
  if (!e.owned) return fail("slug-taken");
  // Codex PR287-r1: a status outside the enums is never evidence of anything.
  // Codex PR287-r4: checked against the enums themselves, not only the `unknown` sentinel, so a direct caller of g2Phase
  // with any other stage or status text gets the same failure as the report does.
  if (!STAGES.has(e.stage) || !Object.values(e.cards).every((v) => CARD_STATUSES.has(v)) || !Object.values(e.tasks).every((v) => TASK_STATUSES.has(v))) return fail("unknown-status");
  // Codex PR287-r2: every count is a non-negative whole number, or the line proves nothing (a -1 is not "zero left").
  const counts = [e.linearProjectRows, e.linearActive, ...(e.scanHits !== undefined || e.scanErrors !== undefined ? [e.scanHits, e.scanErrors] : [])];
  if (!counts.every((n) => typeof n === "number" && Number.isSafeInteger(n) && n >= 0)) return fail("bad-count");
  const ok = e.cards[G2_APPROVE];
  const no = e.cards[G2_REJECT];
  const okTask = e.tasks[G2_APPROVE];
  const noTask = e.tasks[G2_REJECT];
  const scan = e.scanHits !== undefined || e.scanErrors !== undefined;
  for (const [c, t] of [[ok, okTask], [no, noTask]] as const) {
    if (c === undefined) continue;
    if (c === "expired") return fail("card-expired");
    if (c === "pending" && t !== "blocked") return fail("task-not-blocked");
  }
  if (ok === "rejected" || no === "approved") return fail("wrong-answer");
  // The project is paused (decision 9), so nothing moves the approved task on: it must be exactly `ready`.
  if (ok === "approved" && okTask !== "ready") return fail("task-not-ready");
  if (no === "rejected" && noTask !== "blocked") return fail("task-not-blocked");
  const decided = ok === "approved" && no === "rejected";
  // Codex PR278-r1: a stored scan with hits or scanner errors fails at any stage (a failed purge leaves it archived).
  if (scan && ((e.scanHits ?? 1) > 0 || (e.scanErrors ?? 1) > 0)) return fail("scan-leftovers");
  // Cards are raised only right after the seed (decision 3), so a missing one is never raised again: it is a failure.
  if (ok === undefined || no === undefined) return fail("cards-missing");
  if (e.stage === "purged") {
    if (!decided) return fail("purged-before-cards");
    if (e.linearProjectRows < 1) return fail("linear-never-created");
    if (e.linearActive > 0) return fail("linear-still-active");
    if (!scan) return fail("scan-missing");
    return { phase: "done", code: "pass", exit: 0 };
  }
  // The mirror creates the Linear project row first, so active child rows without it contradict.
  if (e.linearProjectRows < 1 && e.linearActive > 0) return fail("linear-orphan-rows");
  if (!decided) return wait("waiting-cards");
  if (e.linearProjectRows < 1) return wait("waiting-linear", INACTIVE.has(e.stage) ? "archived-before-linear" : "waiting-linear");
  return wait("waiting-purge");
}

/** The report line: the phase plus, for a project this run seeded, its id and all of its evidence. */
export function g2Report(r: G2Rows): G2Report {
  if (!r.project) return { phase: "not-seeded", code: "not-seeded", exit: 3 };
  // Codex PR280-r5 (design note, contract "Owned first"): a project with the slug that this run did not seed yields a
  // fixed line with no id and no evidence, whatever the rows hold, so none of its data can reach the stored output.
  if (!r.owned) return { phase: "fail", code: "fail-slug-taken", exit: 1 };
  const e = g2Evidence(r);
  return { ...g2Phase(e), projectId: r.project.id, ...e };
}

/** Decision 6: seeding is allowed only when the mirror is on (`on`, or `listed` per M2.6-d) and `devos-g2-run` is on its allow-list. */
export function g2SeedAllowed(env: NodeJS.ProcessEnv): boolean {
  if (!linearSyncOn(env)) return false;
  const slugs = syncProjectSlugs(env.DEVOS_LINEAR_SYNC_PROJECTS);
  return Array.isArray(slugs) && slugs.includes(G2_SLUG);
}

// ---------------------------------------------------------------------------------------------------------------
// Part 1b (DEVOS-266, contract design note "One connection, one statement per read"): the step, the report and the
// Prisma store. A `G2Session` exists only inside `exclusive` and runs every read and write on the lock transaction, so a
// step needs exactly one pooled connection however many steps wait (Codex PR283-r5). The type makes this structural:
// no store method can run outside the lock, and none can open a transaction of its own.

/** The work a step or report may do while the run lock is held, all on the lock transaction. */
export interface G2Session {
  /** All evidence in one SQL statement (one snapshot): the marker first, nothing else of a project without it. */
  rows(): Promise<G2Rows>;
  /** Takes the project's lifecycle lock (Archive, Restore and purge hold it); true when it does not exist yet or is unarchived. */
  holdLifecycle(projectId: string): Promise<boolean>;
  /** Creates the project (with its `g2-run.seeded` marker), milestone, module and two tasks, once (keyed on the slug). */
  seedProject(projectId: string): Promise<{ projectId: string; created: boolean; tasks: Record<G2Action, string> }>;
  /** Raises one card blocking `taskId` through M2.3's `raiseCard` (validated, audited), on the lock transaction. */
  raiseCard(projectId: string, action: G2Action, taskId: string): Promise<string>;
  /** True while `calls` more statements can still finish before the lock transaction ends (only refuses to start work). */
  room(calls: number): boolean;
}
export interface G2Store {
  /** Runs `fn` holding the run lock (a transaction-level advisory lock on the slug), in that one transaction. */
  exclusive<T>(fn: (s: G2Session) => Promise<T>): Promise<T>;
}

/**
 * `step` (decisions 3, 5, 6): seeds when allowed and not yet seeded, and raises the two cards only right after its own
 * seed created the project (Codex PR278-r1). An existing project, in any stage, is only reported.
 */
export function g2Step(store: G2Store, env: NodeJS.ProcessEnv): Promise<G2Report> {
  return store.exclusive(async (s) => {
    const rows = await s.rows();
    if (rows.project) return g2Report(rows);
    if (!g2SeedAllowed(env)) return { phase: "not-seeded", code: "g2-run-off", exit: 3 };
    // The lifecycle lock, the seed, both raises and the final read must all fit, or nothing is written (pre-review on #280).
    if (!s.room(5)) return { phase: "not-seeded", code: "g2-run-busy", exit: 3 };
    // Codex PR283-r1: the lifecycle lock is taken on the new project's id before the project exists.
    const projectId = randomUUID();
    if (!(await s.holdLifecycle(projectId))) return { phase: "not-seeded", code: "g2-run-busy", exit: 3 };
    const seeded = await s.seedProject(projectId);
    if (seeded.created) for (const a of G2_ACTIONS) await s.raiseCard(seeded.projectId, a, seeded.tasks[a]);
    // Codex PR283-r4: read in the same transaction, so it sees exactly the rows about to commit.
    return g2Report(await s.rows());
  });
}

/** The read-only report, under the same lock, so it never reads a step's seed before its cards are raised. */
export function g2ReadReport(store: G2Store): Promise<G2Report> {
  return store.exclusive(async (s) => g2Report(await s.rows()));
}

type Db = { $transaction<T>(fn: (tx: any) => Promise<T>, o?: { timeout?: number; maxWait?: number; isolationLevel?: "ReadCommitted" }): Promise<T> };
export type G2Raise = (db: Db, input: { gate: "decision"; action: string; target: string; reason: string; projectId: string }, blocks: string[]) => Promise<{ id: string }>;

/**
 * Design note "One connection, one statement per read": every piece of evidence in one statement, so a card and its
 * task are never read across KK's answer (Codex PR278-r2) without a second transaction. Ownership first (contract
 * "Owned first"): every evidence column, the stage included (Codex PR290-r3), is under `CASE WHEN owned`, so a project
 * without the run's marker yields only its id and `owned = false`: only the slug and the marker are read. $1 the slug,
 * $2/$3 the two actions.
 */
export const G2_ROWS_SQL = `WITH p AS (SELECT id FROM project WHERE slug = $1),
o AS (SELECT p.id, EXISTS (SELECT 1 FROM audit_event a WHERE a.project_id = p.id AND a.action = 'g2-run.seeded' AND a.actor = 'system') AS owned FROM p)
SELECT o.id::text AS id, o.owned,
  CASE WHEN o.owned THEN (SELECT pr.stage::text FROM project pr WHERE pr.id = o.id) END AS stage,
  CASE WHEN o.owned THEN (SELECT coalesce(json_agg(json_build_object('action', c.action, 'id', c.id::text, 'status', c.status, 'taskStatus', c.task_status) ORDER BY c.action), '[]'::json)
    FROM (SELECT DISTINCT ON (ap.action) ap.action, ap.id, ap.status::text AS status,
            (SELECT t.status::text FROM task_blocker b JOIN task t ON t.id = b.task_id WHERE b.approval_id = ap.id AND t.project_id = o.id ORDER BY t.id LIMIT 1) AS task_status
          FROM approval ap WHERE ap.project_id = o.id AND ap.action IN ($2, $3) ORDER BY ap.action, ap.created_at DESC, ap.id DESC) c) END AS cards,
  CASE WHEN o.owned THEN (SELECT count(*)::int FROM resource r WHERE r.project_id = o.id AND r.provider = 'linear' AND r.kind = 'project') END AS project_rows,
  CASE WHEN o.owned THEN (SELECT count(*)::int FROM resource r WHERE r.project_id = o.id AND r.provider = 'linear' AND r.status = 'active') END AS active,
  CASE WHEN o.owned THEN (SELECT jsonb_build_object('details', a.details) FROM audit_event a WHERE a.project_id = o.id AND a.action = 'teardown.scan' AND a.actor = 'system' ORDER BY a.occurred_at DESC, a.id DESC LIMIT 1) END AS scan
FROM o`;

interface G2RowSql { id: string; stage: string; owned: boolean; cards: unknown; project_rows: number | null; active: number | null; scan: unknown }

const EMPTY: G2Rows = { project: null, owned: false, cards: [], linear: { projectRows: 0, active: 0 }, lastScan: null };

/** The statement's one row as `G2Rows`; anything of a project without the marker is dropped here too. */
export function g2RowsFromSql(rows: unknown): G2Rows {
  if (!Array.isArray(rows) || rows.length === 0) return { ...EMPTY, linear: { ...EMPTY.linear }, cards: [] };
  const r = rows[0] as G2RowSql;
  // Codex PR290-r3: a project without the marker has no stage here (the statement never reads it).
  if (r.owned !== true) return { project: { id: String(r.id), stage: "" }, owned: false, cards: [], linear: { projectRows: 0, active: 0 }, lastScan: null };
  const project = { id: String(r.id), stage: String(r.stage) };
  const list = Array.isArray(r.cards) ? (r.cards as Record<string, unknown>[]) : [];
  const cards: G2Card[] = list.map((c) => ({ action: String(c.action), id: String(c.id), status: String(c.status), taskStatus: c.taskStatus == null ? null : String(c.taskStatus) }));
  // Codex PR290-r1: the statement wraps the newest scan row as `{details}`, so "no scan row" (SQL NULL) and a stored scan
  // whose details are null, a scalar or an array are told apart. Any stored scan row is a scan: details that are not an
  // object, or lists that are unreadable, count as one hit / one error, so a malformed scan is never "no scan" and never
  // passes as clean.
  const row = r.scan as { details?: unknown } | null | undefined;
  let lastScan: { hits: number; errors: number } | null = null;
  if (row !== null && row !== undefined) {
    const d = typeof row === "object" && !Array.isArray(row) ? row.details : undefined;
    const o = d !== null && typeof d === "object" && !Array.isArray(d) ? (d as { hits?: unknown; errors?: unknown }) : {};
    lastScan = { hits: Array.isArray(o.hits) ? o.hits.length : 1, errors: Array.isArray(o.errors) ? o.errors.length : 1 };
  }
  return { project, owned: true, cards, linear: { projectRows: Number(r.project_rows ?? 0), active: Number(r.active ?? 0) }, lastScan };
}

/** The Prisma store. Every statement runs on the lock transaction, filtered on the `devos-g2-run` project (decision 7). */
export class PrismaG2Store implements G2Store {
  constructor(
    private readonly db: Db,
    private readonly raise: G2Raise,
    private readonly timeoutMs = 10_000,
  ) {}

  /**
   * One transaction, one connection (read committed, so a waiting step reads the rows its predecessor committed). The
   * lock wait is cut by `statement_timeout` (one per-call timeout); the transaction lives 12× that. The deadline is on the
   * monotonic clock (Codex PR280-r4). Writes made in it commit with the release of both locks, or roll back with them.
   */
  exclusive<T>(fn: (s: G2Session) => Promise<T>): Promise<T> {
    const life = this.timeoutMs * 12;
    const end = performance.now() + life;
    return this.db.$transaction(async (t: any) => {
      await t.$queryRaw`SELECT set_config('statement_timeout', ${String(this.timeoutMs)}, true) AS statement_timeout`;
      await t.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${G2_SLUG}))::text AS locked`;
      let open = true;
      const room = (calls: number): boolean => open && performance.now() + calls * (this.timeoutMs + Math.min(1000, this.timeoutMs)) <= end;
      // Refuses to start a statement that could be cut off by the transaction's end, or one after `fn` returned.
      const guard = (): void => { if (!room(1)) throw new Error("g2-run-error"); };
      // M2.3's store is handed this transaction as its database: its `$transaction` runs on it (Codex PR283-r3).
      const here: Db = { $transaction: <U>(f: (tx: any) => Promise<U>) => f(t) };
      const raiseFn = this.raise;
      const session: G2Session = {
        room,
        async rows() {
          guard();
          return g2RowsFromSql(await t.$queryRawUnsafe(G2_ROWS_SQL, G2_SLUG, G2_APPROVE, G2_REJECT));
        },
        async holdLifecycle(projectId) {
          guard();
          await t.$queryRawUnsafe(PROJECT_LOCK_SQL, projectId);
          const p = await t.project.findUnique({ where: { id: projectId }, select: { stage: true, archivedAt: true } });
          return !p || (String(p.stage) === "building" && p.archivedAt === null);
        },
        async seedProject(projectId) {
          guard();
          const found = await t.project.findUnique({ where: { slug: G2_SLUG }, select: { id: true } });
          if (found) return { projectId: found.id, created: false, tasks: { [G2_APPROVE]: "", [G2_REJECT]: "" } as Record<G2Action, string> };
          // Decision 9: paused from the start, so no builder ever picks up its tasks.
          const p = await t.project.create({ data: { ...G2_PLAN.project, id: projectId, stage: "building", pausedAt: new Date() }, select: { id: true } });
          const m = await t.milestone.create({ data: { projectId: p.id, ...G2_PLAN.milestone }, select: { id: true } });
          const mod = await t.module.create({ data: { projectId: p.id, milestoneId: m.id, ...G2_PLAN.module }, select: { id: true } });
          const tasks = {} as Record<G2Action, string>;
          for (const k of G2_PLAN.tasks) tasks[k.action] = (await t.task.create({ data: { projectId: p.id, moduleId: mod.id, kind: "build", title: k.title, status: "ready" }, select: { id: true } })).id;
          await t.auditEvent.create({ data: { actor: "system", projectId: p.id, action: "g2-run.seeded", summary: "G2 run: throwaway project seeded", details: { slug: G2_SLUG } } });
          return { projectId: p.id, created: true, tasks };
        },
        async raiseCard(projectId, action, taskId) {
          guard();
          const k = G2_PLAN.tasks.find((x) => x.action === action)!;
          return (await raiseFn(here, { gate: "decision", action, target: `${G2_SLUG}: ${k.title}`, reason: k.reason, projectId }, [taskId])).id;
        },
      };
      try {
        return await fn(session);
      } finally {
        open = false;
      }
    }, { timeout: life, maxWait: this.timeoutMs, isolationLevel: "ReadCommitted" }); // Codex PR290-r1: never a session default
  }
}
