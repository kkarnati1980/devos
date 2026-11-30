import { randomUUID } from "node:crypto";
// DEVOS-258 (docs/modules/G2-run.md): the G2 throwaway-project run. A seed step creates one throwaway project
// (`devos-g2-run`) with two test decision cards. The rest goes through the product path: KK approves one card and
// rejects the other in the dashboard (M2.3), the M2.6 scheduled sync mirrors the project into Linear (only it, through
// the M2.6-c allow-list), and KK removes it from the dashboard (M2.5 archive → purge → leftover scan).
// The report reads stored rows only and prints fixed codes, ids and counts: no card text, no error text, no secret.
// Pure core over an injected store (`G2Store`); the Prisma store below touches only rows of `devos-g2-run`.
import { performance } from "node:perf_hooks";
import { PROJECT_LOCK_SQL } from "./approvals.js";
import { syncProjectSlugs } from "./linear-sync-runtime.js";

export const G2_SLUG = "devos-g2-run";
export const G2_APPROVE = "g2-run.approve-me";
export const G2_REJECT = "g2-run.reject-me";
const ACTIONS = [G2_APPROVE, G2_REJECT] as const;
type G2Action = (typeof ACTIONS)[number];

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

export interface G2Store {
  /**
   * Codex PR278-r3: runs `fn` while holding the run's one lock (a Postgres transaction-level advisory lock on the
   * slug), so overlapping `step`s are serialised: a second step waits until the first has seeded AND raised both cards,
   * and never sees the project half-initialised or races the unique slug insert.
   */
  exclusive<T>(fn: () => Promise<T>): Promise<T>;
  rows(): Promise<G2Rows>;
  /**
   * Creates the project (with its `g2-run.seeded` marker), milestone, module and two tasks in one transaction, once
   * (keyed on the slug); returns the project id and the two task ids, by action.
   */
  seedProject(projectId: string): Promise<{ projectId: string; created: boolean; tasks: Record<G2Action, string> }>;
  /** Raises one card blocking `taskId` (M2.3 `raiseCard`: validated, audited, KK notified). */
  raiseCard(projectId: string, action: G2Action, taskId: string): Promise<string>;
  /** Pre-review: true while `calls` more bounded store calls can still finish before the run's lock is released. */
  room(calls: number): boolean;
  /**
   * Codex PR280-r1: takes the project's lifecycle lock (the lock Archive, Restore and purge hold) inside the run's lock
   * transaction, held until the step ends. Codex PR283-r1: the step takes it on the new project's id BEFORE the seed
   * creates the project, so no Archive or Restore can act on the project until both cards are raised. Returns true
   * when the project does not exist yet or is still unarchived.
   */
  holdLifecycle(projectId: string): Promise<boolean>;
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

/** The evidence of a seeded project, from stored rows (only this run's two actions). */
export function g2Evidence(r: G2Rows): G2Evidence {
  const mine = r.cards.filter((c) => (ACTIONS as readonly string[]).includes(c.action));
  return {
    stage: r.project?.stage ?? "",
    owned: r.owned,
    cards: Object.fromEntries(mine.map((c) => [c.action, c.status])),
    tasks: Object.fromEntries(mine.map((c) => [c.action, c.taskStatus ?? "missing"])),
    linearProjectRows: r.linear.projectRows,
    linearActive: r.linear.active,
    ...(r.lastScan ? { scanHits: r.lastScan.hits, scanErrors: r.lastScan.errors } : {}),
  };
}

/** Decision 4: the phase from the evidence alone. Every contradiction is a `fail-*`; only the full sequence is `done`. */
export function g2Phase(e: G2Evidence): G2Phase {
  const fail = (code: string): G2Phase => ({ phase: "fail", code: `fail-${code}`, exit: 1 });
  const wait = (phase: string, code = phase): G2Phase => ({ phase, code, exit: 3 });
  // Codex PR278-r1 (high): a project with the slug that this run did not seed is never read as the run's evidence.
  if (!e.owned) return fail("slug-taken");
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

/** Decision 6: seeding is allowed only when the mirror is on and `devos-g2-run` is on its allow-list. */
export function g2SeedAllowed(env: NodeJS.ProcessEnv): boolean {
  if (env.DEVOS_LINEAR_SYNC !== "on") return false;
  const slugs = syncProjectSlugs(env.DEVOS_LINEAR_SYNC_PROJECTS);
  return Array.isArray(slugs) && slugs.includes(G2_SLUG);
}

/**
 * `step` (decisions 3, 5, 6): seeds when allowed and not yet seeded, and raises the two cards only right after its own
 * seed created the project (Codex PR278-r1: never later, so no read-then-raise race can re-block a task or add a card
 * to an archived project). An existing project, in any stage, is only reported.
 */
export function g2Step(store: G2Store, env: NodeJS.ProcessEnv): Promise<G2Report> {
  return store.exclusive(async () => {
    const rows = await store.rows();
    if (rows.project) return g2Report(rows);
    if (!g2SeedAllowed(env)) return { phase: "not-seeded", code: "g2-run-off", exit: 3 };
    // Pre-review: the seed, the lifecycle lock, both raises and the final read must all fit, or nothing is written and a later step seeds
    // (a seed whose second card could not be raised would leave the run at fail-cards-missing for good).
    if (!store.room(5)) return { phase: "not-seeded", code: "g2-run-busy", exit: 3 };
    // Codex PR283-r1: the lifecycle lock is taken on the new project's id before the project exists, so Archive and
    // Restore (which take the same lock) cannot run between the seed and the raises: both cards exist before any
    // Archive can commit.
    const projectId = randomUUID();
    if (!(await store.holdLifecycle(projectId))) return { phase: "not-seeded", code: "g2-run-busy", exit: 3 };
    // Design note "One transaction" (Codex PR283-r3): the seed and both raises are written in the lock transaction
    // itself, so they commit together with the lifecycle lock's release, or not at all.
    const seeded = await store.seedProject(projectId);
    if (seeded.created) {
      for (const a of ACTIONS) await store.raiseCard(seeded.projectId, a, seeded.tasks[a]);
    }
    // Codex PR283-r4: the report is read in the same lock transaction (one budget, `room(5)` above), not in a second
    // one after the commit. The rows it reads are the ones about to commit; nobody else can see, let alone answer, them
    // before the commit, and if the commit fails the step throws, so no line reports rows that were rolled back.
    return g2Report(await store.rows());
  });
}

/** The read-only report, under the same lock, so it never reads a step's seed before its cards are raised. */
export function g2ReadReport(store: G2Store): Promise<G2Report> {
  return store.exclusive(async () => g2Report(await store.rows()));
}

type Db = { $transaction<T>(fn: (tx: any) => Promise<T>, o?: { timeout?: number; maxWait?: number; isolationLevel?: "RepeatableRead" }): Promise<T> };

/** The Prisma store. Every read and write is bounded and filtered on the `devos-g2-run` project (decision 7). */
export class PrismaG2Store implements G2Store {
  constructor(
    private readonly db: Db,
    /** Raises one card through M2.3 on the given handle (Codex PR283-r3: the lock transaction, see `inLock`). */
    private readonly raise: (db: Db, input: { gate: "decision"; action: string; target: string; reason: string; projectId: string }, blocks: string[]) => Promise<{ id: string }>,
    private readonly timeoutMs = 10_000,
  ) {}

  /** ADR-0011: a statement timeout inside the transaction as well, as PrismaApprovalStore does (pre-review 3). */
  private tx<T>(fn: (tx: any) => Promise<T>): Promise<T> {
    return this.db.$transaction(async (t: any) => {
      await t.$queryRaw`SELECT set_config('statement_timeout', ${String(this.timeoutMs)}, true) AS statement_timeout`;
      return fn(t);
    }, { timeout: this.timeoutMs, maxWait: this.timeoutMs, isolationLevel: "RepeatableRead" });
  }

  /**
   * Design note "One transaction" (Codex PR283-r3): the step's writes run in the lock transaction itself. A handle whose
   * `$transaction` runs its function on that transaction, so M2.3's store writes there too. If the lock transaction
   * ends early (its timeout), Postgres rolls the seed and the cards back with it: no write can outlive the lifecycle
   * lock, whatever the commit takes, so no time budget is part of the ordering guarantee.
   */
  private inLock(): Db {
    const t = this.lockTx;
    if (!t) throw new Error("g2-run-error");
    return { $transaction: <T>(fn: (tx: any) => Promise<T>) => fn(t) };
  }

  /** True once this step's seed wrote in the lock transaction (reset when the lock is released). */
  private wrote = false;

  /** Set while `exclusive` holds the lock: no store call may start unless it can finish before the lock is released. */
  private deadline: number | null = null;
  /** The lock transaction, while `exclusive` holds it (holdLifecycle takes the lifecycle lock in it). */
  private lockTx: any = null;

  /**
   * Codex PR278-r3/r4: the lock lives in its own transaction, held while `fn` runs its reads and writes on other
   * connections (the transaction holds no row locks, so it blocks nothing but another holder of this lock).
   * Bounds (ADR-0011): the lock wait is cut at one per-call timeout (`statement_timeout` on the lock statement), and the
   * transaction lives 12× the per-call timeout, so after the lock wait the four calls of a seeding step still fit. Every store call is itself bounded by two per-call timeouts (the wait for
   * a connection, `maxWait`, plus its transaction `timeout`), and starts only while at least that much, plus a slack for
   * BEGIN and COMMIT (up to 1 s), is left before
   * the transaction's end (`guard`), so no call of `fn` can
   * still be running when the lock is released, however long the lock wait was.
   */
  exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const life = this.timeoutMs * 12;
    // Taken before the transaction starts, so it is never later than Prisma's own expiry (pre-review r5).
    // Codex PR280-r4: a monotonic clock, so a wall-clock step back can never make room() see more time than is left.
    const end = performance.now() + life;
    return this.db.$transaction(async (t: any) => {
      await t.$queryRaw`SELECT set_config('statement_timeout', ${String(this.timeoutMs)}, true) AS statement_timeout`;
      await t.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${G2_SLUG}))::text AS locked`;
      this.deadline = end;
      this.lockTx = t;
      try {
        return await fn();
      } finally {
        this.deadline = null;
        this.lockTx = null;
        this.wrote = false;
      }
    }, { timeout: life, maxWait: this.timeoutMs });
  }

  /** Refuses to start a call that could outlive the lock (Codex PR278-r4); the step then fails with g2-run-error. */
  private guard(): void {
    if (!this.room(1)) throw new Error("g2-run-error");
  }

  room(calls: number): boolean {
    return this.deadline === null || performance.now() + calls * (2 * this.timeoutMs + Math.min(1000, this.timeoutMs)) <= this.deadline;
  }

  /**
   * Codex PR280-r1: two statements in the lock transaction (each cut by its statement_timeout, one per-call timeout),
   * so it fits the same per-call budget `guard` checks. Decision cards do not take the lifecycle lock (only purge cards
   * do), so the raises that follow on other connections never wait on it.
   */
  async holdLifecycle(projectId: string): Promise<boolean> {
    this.guard();
    if (!this.lockTx) throw new Error("g2-run-error");
    await this.lockTx.$queryRawUnsafe(PROJECT_LOCK_SQL, projectId);
    const p = await this.lockTx.project.findUnique({ where: { id: projectId }, select: { stage: true, archivedAt: true } });
    return !p || (String(p.stage) === "building" && p.archivedAt === null);
  }

  /** Codex PR278-r2: one snapshot (repeatable read), so a card and its task are never read across KK's answer. */
  rows(): Promise<G2Rows> {
    this.guard();
    // Codex PR283-r4: after this step's own seed, read in the lock transaction, which alone sees the uncommitted rows.
    // Otherwise (no write yet, or `report`): a repeatable-read snapshot of committed rows (Codex PR278-r2).
    const read = <T>(fn: (tx: any) => Promise<T>): Promise<T> => (this.wrote ? this.inLock().$transaction(fn) : this.tx(fn));
    return read(async (tx) => {
      const project = await tx.project.findUnique({ where: { slug: G2_SLUG }, select: { id: true, stage: true } });
      if (!project) return { project: null, owned: false, cards: [], linear: { projectRows: 0, active: 0 }, lastScan: null };
      const owned = (await tx.auditEvent.count({ where: { projectId: project.id, action: "g2-run.seeded", actor: "system" } })) > 0;
      // Codex PR280-r5: ownership is read first, and a project this run did not seed is read no further (no card, task,
      // Linear or scan query runs for it), so its rows never enter the run, even before g2Report drops them.
      if (!owned) return { project: { id: project.id, stage: String(project.stage) }, owned: false, cards: [], linear: { projectRows: 0, active: 0 }, lastScan: null };
      const cards: G2Card[] = [];
      for (const action of ACTIONS) {
        const c = await tx.approval.findFirst({ where: { projectId: project.id, action }, orderBy: [{ createdAt: "desc" }, { id: "desc" }], select: { id: true, status: true } });
        if (!c) continue;
        const b = await tx.taskBlocker.findFirst({ where: { approvalId: c.id, task: { projectId: project.id } }, select: { task: { select: { status: true } } } });
        cards.push({ action, id: c.id, status: String(c.status), taskStatus: b ? String(b.task.status) : null });
      }
      const projectRows = await tx.resource.count({ where: { projectId: project.id, provider: "linear", kind: "project" } });
      const active = await tx.resource.count({ where: { projectId: project.id, provider: "linear", status: "active" } });
      const ev = await tx.auditEvent.findFirst({ where: { projectId: project.id, action: "teardown.scan", actor: "system" }, orderBy: [{ occurredAt: "desc" }, { id: "desc" }], select: { details: true } });
      const d = ev?.details as { hits?: unknown; errors?: unknown } | null | undefined;
      const lastScan = d ? { hits: Array.isArray(d.hits) ? d.hits.length : 1, errors: Array.isArray(d.errors) ? d.errors.length : 1 } : null;
      return { project: { id: project.id, stage: String(project.stage) }, owned, cards, linear: { projectRows, active }, lastScan };
    });
  }

  seedProject(projectId: string): Promise<{ projectId: string; created: boolean; tasks: Record<G2Action, string> }> {
    this.guard();
    return this.inLock().$transaction(async (tx: any) => {
      const found = await tx.project.findUnique({ where: { slug: G2_SLUG }, select: { id: true } });
      if (found) return { projectId: found.id, created: false, tasks: { [G2_APPROVE]: "", [G2_REJECT]: "" } as Record<G2Action, string> };
      // Decision 9: paused from the start, so no builder ever picks up its tasks (an approved task becomes `ready`).
      const p = await tx.project.create({ data: { ...G2_PLAN.project, id: projectId, stage: "building", pausedAt: new Date() }, select: { id: true } });
      const m = await tx.milestone.create({ data: { projectId: p.id, ...G2_PLAN.milestone }, select: { id: true } });
      const mod = await tx.module.create({ data: { projectId: p.id, milestoneId: m.id, ...G2_PLAN.module }, select: { id: true } });
      const tasks = {} as Record<G2Action, string>;
      for (const t of G2_PLAN.tasks) tasks[t.action] = (await tx.task.create({ data: { projectId: p.id, moduleId: mod.id, kind: "build", title: t.title, status: "ready" }, select: { id: true } })).id;
      await tx.auditEvent.create({ data: { actor: "system", projectId: p.id, action: "g2-run.seeded", summary: "G2 run: throwaway project seeded", details: { slug: G2_SLUG } } });
      this.wrote = true;
      return { projectId: p.id, created: true, tasks };
    });
  }

  async raiseCard(projectId: string, action: G2Action, taskId: string): Promise<string> {
    this.guard();
    const t = G2_PLAN.tasks.find((x) => x.action === action)!;
    const c = await this.raise(this.inLock(), { gate: "decision", action, target: `${G2_SLUG}: ${t.title}`, reason: t.reason, projectId }, [taskId]);
    return c.id;
  }
}
