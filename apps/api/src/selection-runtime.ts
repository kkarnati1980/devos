// S5-c2-c3-c (docs/modules/S5.md, rule 25): the first selection of each project, wired: which projects are due and what is
// left of their cap (Postgres), the loop with both models, and the commit of `selection.md` under the project's lock.
// @devos/selector, @devos/provision and the run engine are loaded at run time, as `provision-runtime.ts` does.
import { createHash } from "node:crypto";
import { createConnection } from "node:net";
import { requestChallenge } from "@devos/review";
import { ANTHROPIC_KEY_NAME, type MessagesQueryOptions, type RunEngineModule } from "./analyst-adapter.js";
import { ANALYST_MAX_SECONDS, AnalystRunError, PrismaAnalystRunRows, type AnalystRowsDb, type AnalystRunRows } from "./analyst-runner.js";
import type { NoticeInput } from "./notify.js";
import { GITHUB_OWNER, notArchived, policyAuthorizer, vaultToken, type ProvisionPolicy, type ProvisionVault } from "./provision-runtime.js";
import { ProvisionSkip } from "./provision-sweep.js";
import type { ReviewPrice } from "./review-run.js";
import { SELECTION_TITLE, buildSelectionEngine, reviewReader, selectionAsk, selectionCosts } from "./selection-calls.js";
import { SUPERSEDED_ROW, SelectionJob, SelectionSuperseded, type SelectionProject } from "./selection-job.js";
import { SELECTION_FILE, moduleNames } from "./selection-notice.js";
import type { KkInstruction, SelectedRow, SelectionOutcome, SelectorModule, UnselectedRow } from "./selector-port.js";

/** The host service's Codex model (`scripts/server/reviewd/settings.json`; a test pins the two together). */
export const CODEX_MODEL = "gpt-6.2-sol";
/** USD per million tokens, from OpenAI's price list (developers.openai.com/api/docs/pricing), read on 16 Dec 2026. */
export const CODEX_PRICES: Readonly<Record<string, ReviewPrice>> = { [CODEX_MODEL]: { input: 2, cachedInput: 0.1, cacheWrite: 2.5, output: 10 } };
/** Rule 25: what one challenge is taken to cost when nothing says what it did, and what it reserves: 35,000 tokens in and 8,000 out. */
export const CHALLENGE_ESTIMATE_USD = 0.15;

/** The journal row that says a project's selection is finished. */
export const SELECTION_STEP = { key: "github/selection", provider: "github", kind: "selection" } as const;
/** A project in one of these has been provisioned and is in use: its selection can be made, or made again for KK (rule 27). */
export const SELECTION_STAGES = ["building", "preview", "live"] as const;
const INDEX = "docs/standards/index.md";
const ID = /^[A-Z][A-Z0-9]*(?:[-.][A-Z0-9]+)*$/;

/** The ids of an approved requirements text: the headings M2.2's `renderRequirementsMd` writes. Spec text can make none, as every piece of it is escaped and kept on one line. The table is not asked: it also holds what a later version dropped. */
export function requirementIds(text: string): string[] {
  return [...new Set([...text.matchAll(/^### (\S+) — /gm)].map((m) => m[1]!))].filter((id) => ID.test(id));
}

/** The audit action whose newest row holds what KK asked for last (rule 27). */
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
  /** What KK asked for, while no run has finished it (rule 27). */
  kk: readonly KkInstruction[];
  /** Whether a request of KK's is open (the row is `pending`), a cap-only one too, whose `kk` is empty (Codex PR580-r2). */
  open: boolean;
  /** The cap KK set, in micro-dollars. */
  capMicro: number | null;
  /** The id of KK's newest request (its audit row); null before his first. A paid answer is for the request it was made under (rule 27). */
  request: string | null;
}

/** The rows of rule 24. */
export interface SelectionRows {
  due(): Promise<SelectionProject[]>;
  /** The project's approved text, its commit and what its earlier selection runs cost; null when it is in no stage of `SELECTION_STAGES`, or is paused or archived. */
  source(projectId: string): Promise<SelectionSource | null>;
  isArchived(projectId: string): Promise<boolean>;
  /** Whether the run's own row says `cancelled` (Archive's `cancelProjectRuns`); false for a run with no row. */
  runCancelled(runId: string): Promise<boolean>;
  /** The id of KK's newest request (its audit row), in any stage, archived too; null before his first. */
  newestRequest(projectId: string): Promise<string | null>;
  /** The commit of the last finished selection is now this one (the PR hook's); a row that waits for a new choice stays as it is. */
  moved(projectId: string, commit: string): Promise<boolean>;
}

type Tx = { $queryRaw(s: TemplateStringsArray, ...v: unknown[]): Promise<unknown>; project: any; requirementsDoc: any; costEntry: any; budgetReservation: any; run: any; provisionStep: any; auditEvent: any };
type Db = { $transaction<T>(fn: (tx: any) => Promise<T>, o?: { timeout?: number; maxWait?: number }): Promise<T> };
const LIVE = { stage: { in: [...SELECTION_STAGES] }, pausedAt: null, archivedAt: null };
const READY = { status: "approved", commitSha: { not: null }, content: { not: null } } as const;
const OURS = { title: { startsWith: SELECTION_TITLE } } as const;

/** What every selection run of the project has cost (rule 24), in micro-dollars. */
export async function spentMicro(tx: any, projectId: string): Promise<number> {
  // Design note "Spend is what the run cost, from any record of it" (Codex PR572-r2): the engine reconciles a reservation
  // before it writes the cost entry, so a restart between the two leaves only the reservation. Per run, what it cost is the
  // larger of its ledger and its reservations (a reconciled one at `actualUsd`, an open one in full), never their sum: the
  // same matching the sweeper's settlement uses (`settleOpenReservations`), so no record is dropped or counted twice.
  const run = { task: OURS };
  const ledger: { runId: string | null; _sum: { usd: unknown } }[] = await tx.costEntry.groupBy({ by: ["runId"], where: { projectId, run }, _sum: { usd: true } });
  const settled: { runId: string | null; _sum: { actualUsd: unknown } }[] = await tx.budgetReservation.groupBy({ by: ["runId"], where: { projectId, status: "reconciled", run }, _sum: { actualUsd: true } });
  const open: { runId: string | null; _sum: { reservedUsd: unknown } }[] = await tx.budgetReservation.groupBy({ by: ["runId"], where: { projectId, status: "reserved", run }, _sum: { reservedUsd: true } });
  const micro = (v: unknown) => Math.round(Number(String(v ?? 0)) * 1e6);
  const held = new Map<string, number>();
  for (const r of settled) held.set(String(r.runId), (held.get(String(r.runId)) ?? 0) + micro(r._sum.actualUsd));
  for (const r of open) held.set(String(r.runId), (held.get(String(r.runId)) ?? 0) + micro(r._sum.reservedUsd));
  const paid = new Map(ledger.map((r) => [String(r.runId), micro(r._sum.usd)]));
  let total = 0;
  for (const id of new Set([...paid.keys(), ...held.keys()])) total += Math.max(paid.get(id) ?? 0, held.get(id) ?? 0);
  return total;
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
        // Nor while a run still holds a reservation: Archive may have cancelled it before it settled (Codex PR571-r1).
        runs: { none: { task: OURS, OR: [{ status: { in: ["queued", "running"] } }, { budgetReservations: { some: { status: "reserved" } } }] } },
      },
        select: { id: true, slug: true, name: true, provisionSteps: { where: { key: SELECTION_STEP.key }, select: { externalId: true } } }, orderBy: { createdAt: "asc" },
      });
      const out: SelectionProject[] = [];
      for (const { provisionSteps, ...p } of list) {
        const again = provisionSteps.some((s) => s.externalId !== null);
        // The request the run is for, named in its notices ("Every notice names what it is about", Codex PR576-r2): also
        // one made after a first selection that failed (`again` false), as its notices share their text with that run's.
        const newest: { id: string } | null = provisionSteps.length > 0 ? await tx.auditEvent.findFirst({ where: { projectId: p.id, actor: "kk", action: OVERRIDE_ACTION }, orderBy: [{ occurredAt: "desc" }, { id: "desc" }], select: { id: true } }) : null;
        out.push({ ...p, again, request: newest?.id ?? null });
      }
      return out;
    });
  }

  source(projectId: string): Promise<SelectionSource | null> {
    return this.tx(async (tx) => {
      if (!(await tx.project.findFirst({ where: { id: projectId, ...LIVE }, select: { id: true } }))) return null;
      const doc: { content: string; commitSha: string } | null = await tx.requirementsDoc.findFirst({ where: { projectId, ...READY }, select: { content: true, commitSha: true } });
      if (!doc) return null;
      const row: { status: unknown; externalId: string | null } | null = await tx.provisionStep.findUnique({ where: { projectId_key: { projectId, key: SELECTION_STEP.key } }, select: { status: true, externalId: true } });
      const asked = row ? await lastOverride(tx, projectId) : null;
      const newest: { id: string } | null = row ? await tx.auditEvent.findFirst({ where: { projectId, actor: "kk", action: OVERRIDE_ACTION }, orderBy: [{ occurredAt: "desc" }, { id: "desc" }], select: { id: true } }) : null;
      return {
        request: newest?.id ?? null,
        requirements: doc.content, head: doc.commitSha, spentMicro: await spentMicro(tx, projectId), last: row?.externalId ?? null,
        open: String(row?.status) === "pending",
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

  runCancelled(runId: string): Promise<boolean> {
    return this.tx(async (tx) => {
      const r: { status: unknown } | null = await tx.run.findUnique({ where: { id: runId }, select: { status: true } });
      return r?.status === "cancelled";
    });
  }

  newestRequest(projectId: string): Promise<string | null> {
    return this.tx(async (tx) => {
      const row: { id: string } | null = await tx.auditEvent.findFirst({ where: { projectId, actor: "kk", action: OVERRIDE_ACTION }, orderBy: [{ occurredAt: "desc" }, { id: "desc" }], select: { id: true } });
      return row?.id ?? null;
    });
  }


  /**
   * Codex PR576-r2: the hook's commit becomes the last one of the selection in force, `done` or a `failed` override that
   * keeps an earlier one; never of a request that is open (`pending`). True when a row took it.
   */
  async moved(projectId: string, commit: string): Promise<boolean> {
    const r: { count: number } = await this.tx(async (tx) => tx.provisionStep.updateMany({ where: { projectId, key: SELECTION_STEP.key, status: { in: ["done", "failed"] }, externalId: { not: null } }, data: { externalId: commit } }));
    return r.count > 0;
  }
}

type Spec = typeof SELECTION_STEP;
export interface SelectionRepo {
  mainHead(): Promise<string | null>;
  treeOf(commit: string): Promise<Map<string, { mode?: string; sha: string; size?: number }>>;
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
  commitProjectFiles(repo: unknown, texts: Readonly<Record<string, string>>, message: string, stillMine: () => Promise<void>): Promise<{ commit: string; changed: boolean }>;
  /** Rule 23's redaction: what `projectFilesStep` commits as `docs/requirements.md`. */
  redactRequirements(text: string): { text: string; lines: number[] };
}

/** Rule 26: what a module's reason becomes when it held a secret-like value. One fixed line, so the file still renders. */
export const WITHHELD_REASON = "Reason withheld by DevOS: it held a secret-like value.";

/**
 * Rule 26, design note "What leaves the job passes the commit's gate" (Codex PR571-r1): every reason the models wrote is
 * read by the same redaction as the requirements; one that it changes is replaced whole. The file is rendered again from
 * the gated rows, so the file, its hash line and KK's notice all hold the same text.
 */
export function gateSelection(out: SelectionOutcome, redact: SelectionProvisionModule["redactRequirements"], render: SelectorModule["renderSelection"]): SelectionOutcome {
  if (out.status !== "selected") return out;
  let changed = false;
  const gate = <R extends { reason: string }>(r: R): R => {
    if (redact(r.reason).lines.length === 0) return r;
    changed = true;
    return { ...r, reason: WITHHELD_REASON };
  };
  const selection = { ...out.selection, selected: out.selection.selected.map(gate), unselected: out.selection.unselected.map(gate) };
  return changed ? { status: "selected", selection, file: render(selection) } : out;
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
  /** Whether M1.6's feed already holds this notice (rule 24's "sent once"). */
  told(n: NoticeInput): Promise<boolean>;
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

/** S5-a's parsed selection, the parts `trustedPrevious` reads. */
export interface InForce {
  catalogue: string; requirements: string; selected: SelectedRow[]; unselected: UnselectedRow[];
  autoAdded: { module: string; signal: string; file: string; sha: string }[];
}
/** Rule 26: what an inherited auto-added row's signal and file become when they held a secret-like value. */
export const WITHHELD_SIGNAL = "Signal withheld by DevOS: it held a secret-like value.";
export const WITHHELD_FILE = "withheld-by-devos";

/**
 * Design note "The selection in force is untrusted input" (Codex PR577-r1). The file on `main` is repo content, so:
 * (1) KK's rows come only from `journalled`, the file DevOS committed last (rule 16): every module that either file
 * marks `kk`, and every module `journalled` auto-added (rule 17), takes its rows from `journalled`, so a repo edit can
 * neither forge a KK instruction nor remove one or an auto row; every other module keeps what `main` holds, as a build's
 * pull request may add one.
 * (2) Every free-text field (each reason, and each auto-added signal and file) is read by rule 23's redaction before the
 * models see it or DevOS commits it again; one that it changes is replaced whole by a fixed line (F1).
 */
export function trustedPrevious(onMain: InForce | null, journalled: InForce, redact: SelectionProvisionModule["redactRequirements"]): InForce {
  const kkOf = (s: InForce) => [...s.selected, ...s.unselected].filter((r) => r.by === "kk").map((r) => r.module);
  const base = onMain ?? journalled;
  // Rule 17: a pull request never removes an auto row either, so each module the journalled file auto-added keeps its rows too.
  const autoOf = (x: InForce) => x.selected.filter((r) => r.by === "auto").map((r) => r.module);
  const fromLast = new Set([...kkOf(journalled), ...autoOf(journalled), ...(onMain ? kkOf(onMain) : [])]);
  const take = <R extends { module: string }>(a: readonly R[], b: readonly R[]): R[] => [...a.filter((r) => !fromLast.has(r.module)), ...b.filter((r) => fromLast.has(r.module))];
  const clean = (t: string, withheld: string): string => (redact(t).lines.length === 0 ? t : withheld);
  return {
    ...base,
    selected: take(base.selected, journalled.selected).map((r) => ({ ...r, reason: clean(r.reason, WITHHELD_REASON) })),
    unselected: take(base.unselected, journalled.unselected).map((r) => ({ ...r, reason: clean(r.reason, WITHHELD_REASON) })),
    autoAdded: take(base.autoAdded, journalled.autoAdded).map((r) => ({ ...r, signal: clean(r.signal, WITHHELD_SIGNAL), file: clean(r.file, WITHHELD_FILE) })),
  };
}

/** The git blob id of a selection file's bytes, or null for no file: what the job keeps to see that `main` changed. */
export function selectionDigest(text: string | null): string | null {
  if (text === null) return null;
  const bytes = Buffer.from(text, "utf8");
  return createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
}
/** The longest selection file the parser takes, in UTF-8 bytes (`LIMITS.document` characters of up to 4 bytes). */
export const MAX_SELECTION_BYTES = 400_000;
/** What a file too large to be a selection reads as: never valid, so the last selection DevOS made stands. */
export const OVERSIZED = "\u0000oversized";

/** How the job and the PR hook read a project's selection. */
export function selectionFiles(mod: Pick<SelectionProvisionModule, "CoreRepo">, selector: Pick<SelectorModule, "parseSelection">, http: unknown, owner: string, redact: SelectionProvisionModule["redactRequirements"]) {
  const repo = (slug: string): SelectionRepo => new mod.CoreRepo(http, owner, `devos-${slug}`) as SelectionRepo;
  /** The selection file's blob at `commit`: its git id, and whether it is small enough to read (Codex PR578-r1). */
  const entryAt = async (r: SelectionRepo, commit: string | null): Promise<{ sha: string; size?: number } | undefined> =>
    commit === null ? undefined : (await r.treeOf(commit)).get(SELECTION_FILE);
  /**
   * Design note "A file is known by its git id; its bytes are read only when they can be a selection" (Codex PR578-r1): a
   * blob with no size, or one larger than the longest selection the parser takes, is never fetched; it reads as a file that
   * is not valid (`OVERSIZED`), so the selection in force falls back to DevOS's last one (F3, bounded input).
   */
  const fileAt = async (r: SelectionRepo, commit: string | null): Promise<string | null> => {
    const blob = await entryAt(r, commit);
    if (!blob) return null;
    if (blob.size === undefined || blob.size > MAX_SELECTION_BYTES) return OVERSIZED;
    // Codex PR579-r1: bytes that are not valid UTF-8 are not a selection; they never decode to U+FFFD and pass the parser.
    const bytes = await r.blobContent(blob.sha);
    // Only the decode is a file that is not valid: a failed read stays the read's own error. The bytes are kept as they are (BOM too).
    try { return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes); } catch { return OVERSIZED; }
  };
  /** The git id of the file at `commit`, read from the tree alone: what the commit's change check compares. */
  const idAt = async (r: SelectionRepo, commit: string | null): Promise<string | null> => (await entryAt(r, commit))?.sha ?? null;
  /** Whether `commit` holds every one of these texts, each compared by git id from the tree alone (no blob is read). */
  const holdsAll = async (r: SelectionRepo, commit: string, texts: Readonly<Record<string, string>>): Promise<boolean> => {
    const tree = await r.treeOf(commit).catch(() => null);
    if (tree === null) return false;
    // Codex PR579-r1: a regular file, as `commitProjectFiles` writes it; a symlink or executable with the same bytes is not it.
    return Object.entries(texts).every(([path, text]) => { const e = tree.get(path); return e?.mode === "100644" && e.sha === selectionDigest(text); });
  };
  /**
   * The selection in force: the one on `main`, which a build's pull request may have added a module to; when someone broke
   * that file, the one DevOS committed last. Design note "The selection in force is untrusted input" (Codex PR577-r1): it
   * is read as a pull request is, through `trustedPrevious`, so KK's rows come only from DevOS's own journalled commit and
   * no free text reaches a model or a commit unredacted.
   */
  const previous = async (slug: string, last: string): Promise<{ digest: string | null; selection: InForce }> => {
    const r = repo(slug);
    const journalled = selector.parseSelection((await fileAt(r, last)) ?? "") as InForce;
    const head = await r.mainHead();
    const id = await idAt(r, head);
    const text = await fileAt(r, head);
    let onMain: InForce | null = null;
    try { if (text !== null && text !== OVERSIZED) onMain = selector.parseSelection(text) as InForce; } catch { /* not a valid file */ }
    // Design note "DevOS keeps no repo bytes past the call" (Codex PR577-r3): only a fixed-size digest of the file on `main`
    // leaves this call, never its text, so an oversized or invalid file is not held while the run goes on.
    return { digest: id, selection: trustedPrevious(onMain, journalled, redact) };
  };
  return { repo, fileAt, idAt, holdsAll, previous };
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

  const { repo, idAt, holdsAll, previous } = selectionFiles(mod, selector, gh.http, owner, mod.redactRequirements);
  /** The digest of the file each paid answer was made from, as it stood on `main`. Its entry ends with its run's row. */
  const bases = new Map<string, string | null>();
  /** The request of KK's each paid answer was made under (rule 27, "A paid answer is for its request"). */
  const requests = new Map<string, string | null>();
  /**
   * A kept answer is only for the request it was made under: one made before KK's newer request (a run whose terminal row
   * landed with its reply lost, then his request reset the row) is dropped, and the run starts again with his words.
   * Read under the lock, before the write. An answer with no record here (none can be kept across a restart) is dropped too.
   */
  const sameRequest = (id: string, s: SelectionSource): void => {
    if (!requests.has(id)) throw new ProvisionSkip("provision-project-archived");
    // KK's newer request came after this run's terminal row landed (Codex PR576-r3): its outcome is owed, then it is dropped.
    if (requests.get(id) !== s.request) throw new SelectionSuperseded();
  };
  /** A write whose reply was lost has still been made: the row says so, and then the job must not do it again. */
  const journal = async (id: string, status: "done" | "failed", write: () => Promise<void>): Promise<void> => {
    try { await write(); } catch (e) {
      if ((await store.getStep(id, SELECTION_STEP.key).catch(() => null))?.status !== status) throw e;
    }
  };
  /** Rule 26: the models, the hash and the ids see the bytes the repo holds at `head`, never the stored original. */
  const live = async (id: string): Promise<SelectionSource & { ids: string[] }> => {
    const s = await rows.source(id);
    if (!s) throw new ProvisionSkip("provision-project-archived");
    return { ...s, requirements: mod.redactRequirements(s.requirements).text, ids: requirementIds(s.requirements).filter((id) => mod.redactRequirements(id).lines.length === 0) };
  };
  /**
   * The one gate before every write under the lock, as the commit: the lock is still held (Codex PR573-r2: the lock lives
   * on its own connection, so losing it stops no write by itself), archived is a skip (no terminal row), paused waits, and
   * the paid answer is kept.
   */
  const stillLive = async (id: string): Promise<void> => {
    await store.assertLockHeld(id);
    if (await rows.isArchived(id)) throw new ProvisionSkip("provision-project-archived");
    if (!(await rows.source(id))) throw new Error("selection-project-waits");
  };

  return new SelectionJob({
    // Rule 26: a project's name reaches KK's notice only through the same redaction; one it changes is left out.
    due: async () => (await rows.due()).map((p) => (mod.redactRequirements(p.name).lines.length === 0 ? p : { ...p, name: "" })),
    // Rule 27: a `pending` row is KK's open request, not an outcome, so the run has not ended (its delay notice is owed).
    // Design note "The selection in force is untrusted input", part (3) (Codex PR577-r1): unless the pending row is for a
    // request newer than the one this run's answer was made under. KK can make one only after a terminal row, so this run's
    // own row landed (its reply lost) and its outcome is owed: `SUPERSEDED_ROW`, archived or not.
    ended: async (p) => {
      const st = (await store.getStep(p.id, SELECTION_STEP.key))?.status ?? null;
      if (st !== "pending") return st;
      if (!requests.has(p.id)) return null;
      return (await rows.newestRequest(p.id)) === requests.get(p.id) ? null : SUPERSEDED_ROW;
    },
    // Design note "An archive is never a failure" (Codex PR573-r3): read by the job after any error.
    archived: (p) => rows.isArchived(p.id),
    async select(p) {
      // An entry from an earlier run must not outlive it: `ended` reads this run's request, or none (pre-review).
      requests.delete(p.id);
      const s = await live(p.id);
      requests.set(p.id, s.request);
      const cap = (s.capMicro ?? selector.DEFAULT_CAP) - s.spentMicro;
      if (cap <= 0) return { status: "no_selection", reason: "budget" };
      // Asked before anything is paid: Claude's answer would be lost if the rest cannot follow.
      for (const name of ["github_token", ANTHROPIC_KEY_NAME] as const) if (!(await vault.reveal(name))) throw new Error("selection-key-not-set");
      if (!(await listening(socket, w.timeoutMs))) throw new Error("selection-review-service-down");
      const ids = s.ids;
      const costs = selectionCosts({ requirements: s.requirements, index, requirementIds: ids }, CHALLENGE_ESTIMATE_USD);
      const engine = buildSelectionEngine(w.runEngine, w.db, w.policy, claude, { call: (req, o) => requestChallenge(socket, req, o), head: s.head, prices: CODEX_PRICES, estimateUsd: CHALLENGE_ESTIMATE_USD });
      // Design note "A cancel is read from the run's row" (Codex PR574-r2): the id of the run each call creates is kept, so a
      // call that fails is judged by what its row says, never by the local outcome the engine returned.
      let lastRun: string | null = null;
      const tracked: AnalystRunRows = {
        createRun: async (i) => (lastRun = await runRows.createRun(i)),
        textEvents: (id) => runRows.textEvents(id),
        finishTask: (id, ok, why) => runRows.finishTask(id, ok, why),
      };
      const ask = selectionAsk({ rows: tracked, engine, projectId: p.id, codexModel: CODEX_MODEL, costs });
      const before = s.last === null ? null : await previous(p.slug, s.last);
      bases.set(p.id, before?.digest ?? null);
      const out = await selector.select(
        { requirements: s.requirements, index, catalogue, head: s.head, requirementIds: ids, previous: before?.selection ?? null, mode: before ? "override" : "intake", kk: s.kk, cap, costs },
        // A project that was archived or paused meanwhile pays for no further call.
        async (call) => {
          await live(p.id);
          // Design note "An archive is never a failure" (Codex PR574-r1): Archive cancels the project's runs before its stage
          // is written, so a cancelled run is the archive's own stop, read from the run and not from the stage: a skip.
          lastRun = null;
          // Design note "Every call's outcome is read from its run's row" (Codex PR574-r2, PR574-r3): the engine keeps a call's
          // local outcome, failed or succeeded, while the store keeps a row Archive cancelled meanwhile. So the row decides after
          // every call: `cancelled` is a skip, and no later call is paid on the answer of a cancelled one.
          let answer: Awaited<ReturnType<typeof ask>>;
          try { answer = await ask(call); } catch (e) {
            if (e instanceof AnalystRunError && e.code === "analyst-run-cancelled") throw new ProvisionSkip("provision-project-archived");
            // Unreadable after a failed call, the call's own error stands.
            const id: string | null = lastRun;
            if (id !== null && (await rows.runCancelled(id).catch(() => false))) throw new ProvisionSkip("provision-project-archived");
            throw e;
          }
          const id: string | null = lastRun;
          if (id !== null) {
            // Unreadable after a call that succeeded, nothing more is paid on it: the selection fails closed, as a failure.
            const cancelled = await rows.runCancelled(id).catch(() => null);
            if (cancelled === null) throw new Error("selection-run-unreadable");
            if (cancelled) throw new ProvisionSkip("provision-project-archived");
          }
          return answer;
        },
        reviewReader,
      );
      return gateSelection(out, mod.redactRequirements, selector.renderSelection);
    },
    commit: (p, file) => store.withProjectLock(p.id, async () => {
      const decision = await notArchived(rows, p.id, policyAuthorizer(w.policy, p.id))("provision.github.project_files", `project:${p.id}`);
      if (decision !== "allow") throw new Error("selection-commit-refused");
      // Paused while the last call ran: not a skip, so the paid answer is kept, and committed once it is resumed.
      await stillLive(p.id);
      // With the standard's files, so the repo holds the catalogue this selection was made from, also after a deploy of DevOS.
      const s = await rows.source(p.id);
      if (!s) throw new Error("selection-project-waits");
      sameRequest(p.id, s);
      const r = repo(p.slug);
      const files: Readonly<Record<string, string>> = { ...standards, [SELECTION_FILE]: file };
      let commit: string;
      try {
        ({ commit } = await mod.commitProjectFiles(r, files, "DevOS: build standard selection", async () => {
        // Rule 27 (S5-c3-a), asked right before `main` moves at each try: a module added on `main` since the paid answer was
        // made is not in it, so the answer is dropped and the run starts again from the new file (a skip: no row). Our own
        // file, from a try whose reply was lost, is no change.
        if (s.last !== null) {
          const now = await idAt(r, await r.mainHead());
          if (now !== bases.get(p.id) && now !== selectionDigest(file)) throw new ProvisionSkip("provision-project-archived");
        }
        // Design note "Eligibility is read where the write lands" (Codex PR572-r3): a pause does not take the project's lock,
        // so the lock alone does not prove the project may still get its file. Right before `main` moves, the lock and the
        // project's state are both read again; paused, the ref stays and the paid answer is kept; archived, it is a skip.
        await stillLive(p.id);
        }));
      } catch (e) {
        // "What main holds is journalled", lost reply (pre-review of PR578-r2): an override whose ref moved with its reply and
        // read-back lost is found on `main` at once, while the lock is held, by the git id of DevOS's own bytes; it is then
        // journalled below, so a later archive cannot forget it. A skip, a first selection, or `main` unreadable keep the error.
        if (e instanceof ProvisionSkip || s.last === null) throw e;
        // Design note "A recovered commit holds the whole commit set" (Codex PR578-r2): `main` is taken as this commit only
        // when EVERY file of the set (the standard's files and the selection) has, at that head, the git id of DevOS's bytes,
        // read from the tree alone. A cap-only rerun makes the same selection, so the selection alone proves nothing: a
        // standard file that failed to upload keeps the error, and the next run commits it (rule 25).
        const head = await r.mainHead().catch(() => null);
        if (head === null || !(await holdsAll(r, head, files))) throw e;
        commit = head;
      }
      // Rule (3) of that note (Codex PR573-r1, PR573-r2): the lock and the project are read again before its terminal row, whether `main` moved on this
      // pass or already held the files. Paused after the ref moved: no row, the answer is kept, and on resume the commit finds
      // the files on `main` (nothing is written again) and the row follows. Archived: a skip, so a restore selects it again.
      // Design note "What main holds is journalled" (Codex PR578-r1): an override's commit that is on `main` is DevOS's
      // selection in force (rule 15) even when the project was archived meanwhile, so its row is written: a restore must not
      // run again from the earlier commit and tell KK that it stands. A first selection keeps rule (3): archived, no row.
      // Paused or archived alike (pre-review of PR578-r2): a pause then an archive would otherwise forget it with no row.
      try { await stillLive(p.id); } catch (e) {
        const offOrPaused = e instanceof ProvisionSkip || (e instanceof Error && e.message === "selection-project-waits");
        if (!offOrPaused || s.last === null) throw e;
        await store.assertLockHeld(p.id);
      }
      await journal(p.id, "done", () => store.markDone(p.id, SELECTION_STEP, commit));
      // The run's row is written: nothing of it is kept (Codex PR577-r3). A lost reply never gets here, so `ended` still reads it.
      bases.delete(p.id);
      requests.delete(p.id);
    }),
    // The same gate as the commit (Codex PR571-r1): a project archived meanwhile gets no terminal row, so a restore selects it.
    fail: (p, reason) => store.withProjectLock(p.id, async () => {
      await stillLive(p.id);
      const s = await rows.source(p.id);
      if (!s) throw new Error("selection-project-waits");
      sameRequest(p.id, s);
      await journal(p.id, "failed", () => store.markFailed(p.id, SELECTION_STEP, `selection_${reason}`));
      bases.delete(p.id);
      requests.delete(p.id);
    }),
    notify: (n) => w.notify(n),
    told: (n) => w.told(n),
    names: moduleNames(index),
    log: w.log,
  });
}
