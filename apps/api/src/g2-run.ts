// DEVOS-258 (docs/modules/G2-run.md): the G2 throwaway-project run. A seed step creates one throwaway project
// (`devos-g2-run`) with two test decision cards. The rest goes through the product path: KK approves one card and
// rejects the other in the dashboard (M2.3), the M2.6 scheduled sync mirrors the project into Linear (only it, through
// the M2.6-c allow-list), and KK removes it from the dashboard (M2.5 archive → purge → leftover scan).
// The report reads stored rows only and prints fixed codes, ids and counts: no card text, no error text, no secret.
// Part 1a (DEVOS-260, contract design note "One connection, one statement per read"): the pure core only. The report
// is a total function of stored rows (`G2Rows`); the store that reads them on the lock connection, and the step that
// seeds, are part 1b (DEVOS-266).
import { syncProjectSlugs } from "./linear-sync-runtime.js";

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

/** Decision 6: seeding is allowed only when the mirror is on and `devos-g2-run` is on its allow-list. */
export function g2SeedAllowed(env: NodeJS.ProcessEnv): boolean {
  if (env.DEVOS_LINEAR_SYNC !== "on") return false;
  const slugs = syncProjectSlugs(env.DEVOS_LINEAR_SYNC_PROJECTS);
  return Array.isArray(slugs) && slugs.includes(G2_SLUG);
}
