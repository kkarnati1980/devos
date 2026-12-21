// S5-c2-c3-c (docs/modules/S5.md, rule 25): the first selection of each project, wired: which projects are due and what is
// left of their cap (Postgres), the loop with both models, and the commit of `selection.md` under the project's lock.
// @devos/selector, @devos/provision and the run engine are loaded at run time, as `provision-runtime.ts` does.
import { createConnection } from "node:net";
import { requestChallenge } from "@devos/review";
import { ANTHROPIC_KEY_NAME, type MessagesQueryOptions, type RunEngineModule } from "./analyst-adapter.js";
import { ANALYST_MAX_SECONDS, PrismaAnalystRunRows, type AnalystRowsDb, type AnalystRunRows } from "./analyst-runner.js";
import type { NoticeInput } from "./notify.js";
import { GITHUB_OWNER, notArchived, policyAuthorizer, vaultToken, type ProvisionPolicy, type ProvisionVault } from "./provision-runtime.js";
import { ProvisionSkip } from "./provision-sweep.js";
import type { ReviewPrice } from "./review-run.js";
import { SELECTION_TITLE, buildSelectionEngine, reviewReader, selectionAsk, selectionCosts } from "./selection-calls.js";
import { SelectionJob, type SelectionProject } from "./selection-job.js";
import { SELECTION_FILE, moduleNames } from "./selection-notice.js";
import type { KkInstruction, SelectorModule } from "./selector-port.js";

/** The host service's Codex model (`scripts/server/reviewd/settings.json`; a test pins the two together). */
export const CODEX_MODEL = "gpt-6.2-sol";
/** USD per million tokens, from OpenAI's price list (developers.openai.com/api/docs/pricing), read on 16 Dec 2026. */
export const CODEX_PRICES: Readonly<Record<string, ReviewPrice>> = { [CODEX_MODEL]: { input: 2, cachedInput: 0.1, cacheWrite: 2.5, output: 10 } };
/** Rule 25: what one challenge is taken to cost when nothing says what it did, and what it reserves: 35,000 tokens in and 8,000 out. */
export const CHALLENGE_ESTIMATE_USD = 0.15;

/** The journal row that says a project's selection is finished. */
export const SELECTION_STEP = { key: "github/selection", provider: "github", kind: "selection" } as const;
/** A project in one of these has been provisioned and is in use: its selection can be made, or made again for KK (rule 26). */
export const SELECTION_STAGES = ["building", "preview", "live"] as const;
const INDEX = "docs/standards/index.md";
const ID = /^[A-Z][A-Z0-9]*(?:[-.][A-Z0-9]+)*$/;

/** The ids of an approved requirements text: the headings M2.2's `renderRequirementsMd` writes. Spec text can make none, as every piece of it is escaped and kept on one line. The table is not asked: it also holds what a later version dropped. */
export function requirementIds(text: string): string[] {
  return [...new Set([...text.matchAll(/^### (\S+) — /gm)].map((m) => m[1]!))].filter((id) => ID.test(id));
}

/** The audit action whose newest row holds what KK asked for last (rule 26). */
export const OVERRIDE_ACTION = "selection.override";
/** `capUsd`: the cap in force, also when an earlier request set it; null is the one every project starts with. */
export interface Override { instructions: KkInstruction[]; capUsd: number | null }
/** KK's last override, as its audit row holds it. The row is written only by `request`. */
export async function lastOverride(tx: any, projectId: string): Promise<Override | null> {
  const row: { details: unknown } | null = await tx.auditEvent.findFirst({ where: { projectId, actor: "kk", action: OVERRIDE_ACTION }, orderBy: [{ occurredAt: "desc" }, { id: "desc" }], select: { details: true } });
  return (row?.details as Override | undefined) ?? null;
}

export interface SelectionSource {
  requirements: string; head: string; spentMicro: number;
  /** The commit of the last finished selection; null for a project that has none. */
  last: string | null;
  /** What KK asked for, while no run has finished it (rule 26). */
  kk: readonly KkInstruction[];
  /** The cap KK set, in micro-dollars. */
  capMicro: number | null;
}

/** The rows of rule 24. */
export interface SelectionRows {
  due(): Promise<SelectionProject[]>;
  /** The project's approved text as stored (rule 23: it can hold a secret, so only its redacted copy is used), its commit and what its earlier selection runs cost; null when it is in no stage of `SELECTION_STAGES`, or is paused or archived. */
  source(projectId: string): Promise<SelectionSource | null>;
  isArchived(projectId: string): Promise<boolean>;
  /** The commit that holds the selection in force is now this one (the PR hook's). Only the commit: a request that is open stays open, and a failed one failed. */
  moved(projectId: string, commit: string): Promise<void>;
}

type Tx = { $queryRaw(s: TemplateStringsArray, ...v: unknown[]): Promise<unknown>; project: any; requirementsDoc: any; costEntry: any; provisionStep: any };
type Db = { $transaction<T>(fn: (tx: any) => Promise<T>, o?: { timeout?: number; maxWait?: number }): Promise<T> };
const LIVE = { stage: { in: [...SELECTION_STAGES] }, pausedAt: null, archivedAt: null };
const READY = { status: "approved", commitSha: { not: null }, content: { not: null } } as const;
const OURS = { title: { startsWith: SELECTION_TITLE } } as const;

/** What every selection run of the project has cost (rule 24), in micro-dollars. */
export async function spentMicro(tx: any, projectId: string): Promise<number> {
  const sum: { _sum: { usd: unknown } } = await tx.costEntry.aggregate({ where: { projectId, run: { task: OURS } }, _sum: { usd: true } });
  return Math.round(Number(sum._sum.usd ?? 0) * 1e6);
}

/** Each call is one bounded transaction (ADR-0011 §9). */
export class PrismaSelectionRows implements SelectionRows {
  constructor(private readonly db: Db, private readonly timeoutMs: number) {}

  private tx<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    return this.db.$transaction(async (tx: Tx) => {
      await tx.$queryRaw`SELECT set_config('statement_timeout', ${String(Math.floor(this.timeoutMs))}, true) AS statement_timeout`;
      return fn(tx);
    }, { timeout: this.timeoutMs, maxWait: this.timeoutMs });
  }

  due(): Promise<SelectionProject[]> {
    return this.tx(async (tx) => {
      const list: { id: string; slug: string; name: string; provisionSteps: { externalId: string | null }[] }[] = await tx.project.findMany({
      where: {
        ...LIVE, requirementDocs: { some: READY }, provisionSteps: { none: { key: SELECTION_STEP.key, status: { not: "pending" } } },
        // Its cost is in the ledger only once it has ended.
        runs: { none: { status: { in: ["queued", "running"] }, task: OURS } },
      },
        select: { id: true, slug: true, name: true, provisionSteps: { where: { key: SELECTION_STEP.key }, select: { externalId: true } } }, orderBy: { createdAt: "asc" },
      });
      return list.map(({ provisionSteps, ...p }) => ({ ...p, again: provisionSteps.some((s) => s.externalId !== null) }));
    });
  }

  source(projectId: string): Promise<SelectionSource | null> {
    return this.tx(async (tx) => {
      if (!(await tx.project.findFirst({ where: { id: projectId, ...LIVE }, select: { id: true } }))) return null;
      const doc: { content: string; commitSha: string } | null = await tx.requirementsDoc.findFirst({ where: { projectId, ...READY }, select: { content: true, commitSha: true } });
      if (!doc) return null;
      const row: { status: unknown; externalId: string | null } | null = await tx.provisionStep.findUnique({ where: { projectId_key: { projectId, key: SELECTION_STEP.key } }, select: { status: true, externalId: true } });
      const asked = row ? await lastOverride(tx, projectId) : null;
      return {
        requirements: doc.content, head: doc.commitSha, spentMicro: await spentMicro(tx, projectId), last: row?.externalId ?? null,
        kk: asked && String(row?.status) === "pending" ? asked.instructions : [], capMicro: asked?.capUsd == null ? null : Math.round(asked.capUsd * 1e6),
      };
    });
  }

  isArchived(projectId: string): Promise<boolean> {
    return this.tx(async (tx) => {
      const p: { stage: unknown; archivedAt: Date | null } | null = await tx.project.findUnique({ where: { id: projectId }, select: { stage: true, archivedAt: true } });
      return !p || p.archivedAt !== null || ["archived", "purged"].includes(String(p.stage));
    });
  }

  async moved(projectId: string, commit: string): Promise<void> {
    await this.tx(async (tx) => tx.provisionStep.updateMany({ where: { projectId, key: SELECTION_STEP.key, externalId: { not: null } }, data: { externalId: commit } }));
  }
}

type Spec = typeof SELECTION_STEP;
export interface SelectionRepo {
  mainHead(): Promise<string | null>;
  treeOf(commit: string): Promise<Map<string, { sha: string }>>;
  blobContent(id: string): Promise<Buffer>;
}
export interface SelectionStore {
  withProjectLock<T>(projectId: string, fn: () => Promise<T>): Promise<T>;
  assertLockHeld(projectId: string): Promise<void>;
  getStep(projectId: string, key: string): Promise<{ status: string } | null>;
  markDone(projectId: string, spec: Spec, externalId: string): Promise<void>;
  markFailed(projectId: string, spec: Spec, error: string): Promise<void>;
}
/** The parts of `@devos/provision` the commit uses. */
export interface SelectionProvisionModule {
  GitHubClient: new (o: { token: () => Promise<string> }) => unknown;
  PrismaStore: new (db: unknown, o: { databaseUrl: string }) => unknown;
  CoreRepo: new (http: unknown, owner: string, repo: string) => unknown;
  redactRequirements(text: string): { text: string; lines: number[] };
  commitProjectFiles(repo: unknown, texts: Readonly<Record<string, string>>, message: string, stillMine: () => Promise<void>): Promise<{ commit: string }>;
}

export interface SelectionWiring {
  mod: SelectionProvisionModule;
  selector: SelectorModule;
  runEngine: RunEngineModule;
  db: unknown;
  databaseUrl: string;
  timeoutMs: number;
  vault: ProvisionVault | null;
  policy: ProvisionPolicy;
  /** The build standard's files by path (`readStandardFiles`). */
  standards: Readonly<Record<string, string>>;
  notify(n: NoticeInput): Promise<unknown>;
  log(e: { level: "info" | "warn"; msg: string; projectId?: string }): void;
  env: NodeJS.ProcessEnv;
  /** Tests only. */
  rows?: SelectionRows;
  runRows?: AnalystRunRows;
  claude?: Pick<MessagesQueryOptions, "fetch">;
}

/** Whether the host service takes connections. Nothing is sent. */
function listening(path: string, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const s = createConnection({ path });
    const end = (ok: boolean) => (): void => { s.destroy(); resolve(ok); };
    s.setTimeout(timeoutMs, end(false));
    s.once("connect", end(true)).once("error", end(false));
  });
}

/** The name of the setting that turns the job on: the host review service's socket, as this container sees it. */
export const REVIEW_SOCKET = "DEVOS_REVIEW_SOCKET";
const SOCKET = /^(?:\/[A-Za-z0-9._-]+)+$/;

/** How the job and the PR hook read a project's selection. */
export function selectionFiles(mod: Pick<SelectionProvisionModule, "CoreRepo">, selector: Pick<SelectorModule, "parseSelection">, http: unknown, owner: string) {
  const repo = (slug: string): SelectionRepo => new mod.CoreRepo(http, owner, `devos-${slug}`) as SelectionRepo;
  const fileAt = async (r: SelectionRepo, commit: string | null): Promise<string | null> => {
    const blob = commit === null ? undefined : (await r.treeOf(commit)).get(SELECTION_FILE);
    return blob ? (await r.blobContent(blob.sha)).toString("utf8") : null;
  };
  /** The selection in force: the one on `main`, which a build's pull request may have added a module to; when someone broke that file, the one DevOS committed last. */
  const previous = async (slug: string, last: string): Promise<{ text: string | null; selection: any }> => {
    const r = repo(slug);
    const text = await fileAt(r, await r.mainHead());
    try { if (text !== null) return { text, selection: selector.parseSelection(text) }; } catch { /* not a valid file */ }
    return { text, selection: selector.parseSelection((await fileAt(r, last)) ?? "") };
  };
  return { repo, fileAt, previous };
}

/** The job, or `{ off }` with a fixed code. */
export function buildSelectionJob(w: SelectionWiring): SelectionJob | { off: string } {
  const socket = w.env[REVIEW_SOCKET] ?? "";
  const owner = w.env.DEVOS_GITHUB_OWNER ?? "";
  if (!SOCKET.test(socket) || Buffer.byteLength(socket) > 107) return { off: "selection-socket-invalid" };
  if (!w.vault) return { off: "selection-vault-not-configured" };
  if (!GITHUB_OWNER.test(owner)) return { off: "selection-github-owner-not-set" };
  const { mod, vault, selector, standards } = w;
  const index = standards[INDEX] ?? "";
  const catalogue = /^Catalogue v(\S+)/m.exec(index)?.[1];
  if (!catalogue) return { off: "selection-index-unreadable" };
  const db = w.db as Db;
  const rows = w.rows ?? new PrismaSelectionRows(db, w.timeoutMs);
  const runRows = w.runRows ?? new PrismaAnalystRunRows(w.db as AnalystRowsDb, w.timeoutMs);
  const gh = new mod.GitHubClient({ token: vaultToken(vault, "github_token") }) as { http: unknown };
  const store = new mod.PrismaStore(w.db, { databaseUrl: w.databaseUrl }) as SelectionStore;
  const claude: MessagesQueryOptions = { apiKey: () => vault.reveal(ANTHROPIC_KEY_NAME), timeoutMs: ANALYST_MAX_SECONDS * 1000, ...w.claude };

  const { repo, fileAt, previous } = selectionFiles(mod, selector, gh.http, owner);
  /** The file each paid answer was made from, as it stood on `main`. */
  const bases = new Map<string, string | null>();
  /** A write whose reply was lost has still been made: the row says so, and then the job must not do it again. */
  const journal = async (id: string, status: "done" | "failed", write: () => Promise<void>): Promise<void> => {
    try { await write(); } catch (e) {
      if ((await store.getStep(id, SELECTION_STEP.key).catch(() => null))?.status !== status) throw e;
    }
  };
  const live = async (id: string): Promise<SelectionSource> => {
    const s = await rows.source(id);
    if (!s) throw new ProvisionSkip("provision-project-archived");
    return s;
  };

  return new SelectionJob({
    due: () => rows.due(),
    async select(p) {
      const s = await live(p.id);
      // Rule 23: from here on there is one text, the copy that DevOS committed. So no model sees a value that was redacted
      // and none can come back in a reason, and the file records the hash of the repo's own `docs/requirements.md`.
      const { text: requirements, lines: redacted } = mod.redactRequirements(s.requirements);
      // KK's own words go into the same file: the route refuses what plainly is a secret, and this leaves out the rest.
      // One line first, as the loop makes it: a value on the next line would otherwise be joined to its keyword only after this.
      const kk = s.kk.map((i) => ({ ...i, reason: mod.redactRequirements(selector.oneLine(i.reason)).text }));
      const cap = (s.capMicro ?? selector.DEFAULT_CAP) - s.spentMicro;
      if (cap <= 0) return { status: "no_selection", reason: "budget", redacted };
      // Asked before anything is paid: Claude's answer would be lost if the rest cannot follow.
      for (const name of ["github_token", ANTHROPIC_KEY_NAME] as const) if (!(await vault.reveal(name))) throw new Error("selection-key-not-set");
      if (!(await listening(socket, w.timeoutMs))) throw new Error("selection-review-service-down");
      const costs = selectionCosts(Buffer.byteLength(requirements + index), CHALLENGE_ESTIMATE_USD);
      const engine = buildSelectionEngine(w.runEngine, w.db, w.policy, claude, { call: (req, o) => requestChallenge(socket, req, o), head: s.head, prices: CODEX_PRICES, estimateUsd: CHALLENGE_ESTIMATE_USD });
      const ask = selectionAsk({ rows: runRows, engine, projectId: p.id, codexModel: CODEX_MODEL, costs });
      const before = s.last === null ? null : await previous(p.slug, s.last);
      bases.set(p.id, before?.text ?? null);
      const outcome = await selector.select(
        { requirements, index, catalogue, head: s.head, requirementIds: requirementIds(requirements), previous: before?.selection ?? null, mode: before ? "override" : "intake", kk, cap, costs },
        // A project that was archived or paused meanwhile pays for no further call.
        async (call) => { await live(p.id); return ask(call); },
        reviewReader,
      );
      return { ...outcome, redacted };
    },
    commit: (p, file) => store.withProjectLock(p.id, async () => {
      const decision = await notArchived(rows, p.id, policyAuthorizer(w.policy, p.id))("provision.github.project_files", `project:${p.id}`);
      if (decision !== "allow") throw new Error("selection-commit-refused");
      // Paused while the last call ran: not a skip, so the paid answer is kept, and committed once it is resumed.
      const s = await rows.source(p.id);
      if (!s) throw new Error("selection-project-waits");
      const r = repo(p.slug);
      // Asked right before `main` moves, at each try: a change after it makes the fast-forward fail, and then it is asked again.
      const still = async (): Promise<void> => {
        if (s.last !== null) {
          const now = await fileAt(r, await r.mainHead());
          // A module added on `main` meanwhile is not in this answer: the run starts again from the new file. Our own file, from a try whose reply was lost, is no change.
          if (now !== bases.get(p.id) && now !== file) throw new ProvisionSkip("provision-project-archived");
        }
        await store.assertLockHeld(p.id);
      };
      // With the standard's files, so the repo holds the catalogue this selection was made from, also after a deploy of DevOS.
      const { commit } = await mod.commitProjectFiles(r, { ...standards, [SELECTION_FILE]: file }, "DevOS: build standard selection", still);
      await journal(p.id, "done", () => store.markDone(p.id, SELECTION_STEP, commit));
    }),
    fail: (p, reason) => journal(p.id, "failed", () => store.markFailed(p.id, SELECTION_STEP, `selection_${reason}`)),
    notify: (n) => w.notify(n),
    names: moduleNames(index),
    log: w.log,
  });
}
