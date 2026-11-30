// DEVOS-258 (docs/modules/G2-run.md): the G2 throwaway-project run. A seed step creates one throwaway project
// (`devos-g2-run`) with two test decision cards. The rest goes through the product path: KK approves one card and
// rejects the other in the dashboard (M2.3), the M2.6 scheduled sync mirrors the project into Linear (only it, through
// the M2.6-c allow-list), and KK removes it from the dashboard (M2.5 archive → purge → leftover scan).
// The report reads stored rows only and prints fixed codes, ids and counts: no card text, no error text, no secret.
// Pure core over an injected store (`G2Store`); the Prisma store below touches only rows of `devos-g2-run`.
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

export interface G2Card { action: string; id: string; status: string; taskStatus: string | null }
export interface G2Rows {
  project: { id: string; stage: string } | null;
  /** The newest card per action, with the status of the task it blocks. */
  cards: G2Card[];
  /** The project's Linear `resource` rows: the project row(s) ever created, and how many rows are still active. */
  linear: { projectRows: number; active: number };
  /** The newest stored leftover scan (`teardown.scan`), as counts. */
  lastScan: { hits: number; errors: number } | null;
}

export interface G2Store {
  rows(): Promise<G2Rows>;
  /** Creates the project, milestone, module and two tasks once (keyed on the slug); returns the project id. */
  seedProject(): Promise<{ projectId: string; created: boolean }>;
  /** The two tasks' ids, by action. */
  taskIds(projectId: string): Promise<Record<G2Action, string | null>>;
  /** Raises one card blocking `taskId` (M2.3 `raiseCard`: validated, audited, KK notified). */
  raiseCard(projectId: string, action: G2Action, taskId: string): Promise<string>;
}

export type G2Exit = 0 | 1 | 3;
export interface G2Report { phase: string; code: string; exit: G2Exit; projectId?: string; cards?: Record<string, string>; linearProjectRows?: number; linearActive?: number; scanHits?: number; scanErrors?: number }

const INACTIVE = new Set(["archived", "purged"]);
const DONE_TASK = new Set(["ready", "running", "done"]);

/** Decision 4: the phase from stored rows. Every contradiction is a `fail-*`; only the full sequence is `done`. */
export function g2Report(r: G2Rows): G2Report {
  if (!r.project) return { phase: "not-seeded", code: "not-seeded", exit: 3 };
  const base = {
    projectId: r.project.id,
    cards: Object.fromEntries(r.cards.filter((c) => (ACTIONS as readonly string[]).includes(c.action)).map((c) => [c.action, c.status])),
    linearProjectRows: r.linear.projectRows,
    linearActive: r.linear.active,
    ...(r.lastScan ? { scanHits: r.lastScan.hits, scanErrors: r.lastScan.errors } : {}),
  };
  const fail = (code: string): G2Report => ({ phase: "fail", code: `fail-${code}`, exit: 1, ...base });
  const wait = (phase: string, code = phase): G2Report => ({ phase, code, exit: 3, ...base });
  const card = (a: G2Action) => r.cards.find((c) => c.action === a) ?? null;
  const ok = card(G2_APPROVE);
  const no = card(G2_REJECT);
  const stage = r.project.stage;
  const purged = stage === "purged";

  for (const c of [ok, no]) {
    if (!c) continue;
    if (c.status === "expired") return fail("card-expired");
    if (c.status === "pending" && c.taskStatus !== "blocked") return fail("task-not-blocked");
  }
  if (ok?.status === "rejected" || no?.status === "approved") return fail("wrong-answer");
  if (ok?.status === "approved" && !DONE_TASK.has(ok.taskStatus ?? "")) return fail("task-not-ready");
  if (no?.status === "rejected" && no.taskStatus !== "blocked") return fail("task-not-blocked");
  const decided = ok?.status === "approved" && no?.status === "rejected";

  if (purged) {
    if (!decided) return fail("purged-before-cards");
    if (r.linear.projectRows < 1) return fail("linear-never-created");
    if (r.linear.active > 0) return fail("linear-still-active");
    if (!r.lastScan) return fail("scan-missing");
    if (r.lastScan.hits > 0 || r.lastScan.errors > 0) return fail("scan-leftovers");
    return { phase: "done", code: "pass", exit: 0, ...base };
  }
  if (!ok || !no) return wait("waiting-cards", "cards-missing");
  if (!decided) return wait("waiting-cards");
  if (r.linear.projectRows < 1) return wait("waiting-linear", INACTIVE.has(stage) ? "archived-before-linear" : "waiting-linear");
  return wait("waiting-purge");
}

/** Decision 6: seeding is allowed only when the mirror is on and `devos-g2-run` is on its allow-list. */
export function g2SeedAllowed(env: NodeJS.ProcessEnv): boolean {
  if (env.DEVOS_LINEAR_SYNC !== "on") return false;
  const slugs = syncProjectSlugs(env.DEVOS_LINEAR_SYNC_PROJECTS);
  return Array.isArray(slugs) && slugs.includes(G2_SLUG);
}

/**
 * `step` (decisions 5–6): seeds when allowed and not yet seeded, raises a missing card while the project is active,
 * then reports. A project that exists in any stage is never seeded again (a purged run stays done).
 */
export async function g2Step(store: G2Store, env: NodeJS.ProcessEnv): Promise<G2Report> {
  let rows = await store.rows();
  const allowed = g2SeedAllowed(env);
  if (!rows.project) {
    if (!allowed) return { phase: "not-seeded", code: "g2-run-off", exit: 3 };
    await store.seedProject();
    rows = await store.rows();
    if (!rows.project) throw new Error("g2-run-seed-failed");
  }
  if (allowed && !INACTIVE.has(rows.project.stage)) {
    const ids = await store.taskIds(rows.project.id);
    let raised = false;
    for (const a of ACTIONS) {
      if (rows.cards.some((c) => c.action === a)) continue;
      const t = ids[a];
      if (!t) throw new Error("g2-run-task-missing");
      await store.raiseCard(rows.project.id, a, t);
      raised = true;
    }
    if (raised) rows = await store.rows();
  }
  return g2Report(rows);
}

type Db = { $transaction<T>(fn: (tx: any) => Promise<T>, o?: { timeout?: number; maxWait?: number }): Promise<T> };

/** The Prisma store. Every read and write is bounded and filtered on the `devos-g2-run` project (decision 7). */
export class PrismaG2Store implements G2Store {
  constructor(
    private readonly db: Db,
    private readonly raise: (input: { gate: "decision"; action: string; target: string; reason: string; projectId: string }, blocks: string[]) => Promise<{ id: string }>,
    private readonly timeoutMs = 10_000,
  ) {}

  /** ADR-0011: a statement timeout inside the transaction as well, as PrismaApprovalStore does (pre-review 3). */
  private tx<T>(fn: (tx: any) => Promise<T>): Promise<T> {
    return this.db.$transaction(async (t: any) => {
      await t.$queryRaw`SELECT set_config('statement_timeout', ${String(this.timeoutMs)}, true) AS statement_timeout`;
      return fn(t);
    }, { timeout: this.timeoutMs, maxWait: this.timeoutMs });
  }

  rows(): Promise<G2Rows> {
    return this.tx(async (tx) => {
      const project = await tx.project.findUnique({ where: { slug: G2_SLUG }, select: { id: true, stage: true } });
      if (!project) return { project: null, cards: [], linear: { projectRows: 0, active: 0 }, lastScan: null };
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
      return { project: { id: project.id, stage: String(project.stage) }, cards, linear: { projectRows, active }, lastScan };
    });
  }

  seedProject(): Promise<{ projectId: string; created: boolean }> {
    return this.tx(async (tx) => {
      const found = await tx.project.findUnique({ where: { slug: G2_SLUG }, select: { id: true } });
      if (found) return { projectId: found.id, created: false };
      // Decision 9: paused from the start, so no builder ever picks up its tasks (an approved task becomes `ready`).
      const p = await tx.project.create({ data: { ...G2_PLAN.project, stage: "building", pausedAt: new Date() }, select: { id: true } });
      const m = await tx.milestone.create({ data: { projectId: p.id, ...G2_PLAN.milestone }, select: { id: true } });
      const mod = await tx.module.create({ data: { projectId: p.id, milestoneId: m.id, ...G2_PLAN.module }, select: { id: true } });
      for (const t of G2_PLAN.tasks) await tx.task.create({ data: { projectId: p.id, moduleId: mod.id, kind: "build", title: t.title, status: "ready" } });
      await tx.auditEvent.create({ data: { actor: "system", projectId: p.id, action: "g2-run.seeded", summary: "G2 run: throwaway project seeded", details: { slug: G2_SLUG } } });
      return { projectId: p.id, created: true };
    });
  }

  taskIds(projectId: string): Promise<Record<G2Action, string | null>> {
    return this.tx(async (tx) => {
      const out = { [G2_APPROVE]: null, [G2_REJECT]: null } as Record<G2Action, string | null>;
      for (const t of G2_PLAN.tasks) {
        const row = await tx.task.findFirst({ where: { projectId, title: t.title }, orderBy: [{ createdAt: "asc" }, { id: "asc" }], select: { id: true } });
        out[t.action] = row?.id ?? null;
      }
      return out;
    });
  }

  async raiseCard(projectId: string, action: G2Action, taskId: string): Promise<string> {
    const t = G2_PLAN.tasks.find((x) => x.action === action)!;
    const c = await this.raise({ gate: "decision", action, target: `${G2_SLUG}: ${t.title}`, reason: t.reason, projectId }, [taskId]);
    return c.id;
  }
}
