// M3.3-c2-b-2d (docs/modules/M3.3.md, decision 20; AT10): the Tester's jobs, wired: the launcher's socket and the worktree
// root as this container sees them, the project's own repository with the GitHub token from the vault, and the stored
// results. @devos/tester and @devos/sandbox are loaded at run time, as `provision-runtime.ts` does.
import { vaultToken, type ProvisionVault } from "./provision-runtime.js";

/** The sandbox launcher's socket and the worktree root in this container (`deploy/compose.yaml`; a test pins them). */
export const LAUNCHER_SOCKET = "/run/devos-sandbox/sandbox.sock";
export const WORKTREE_ROOT = "/srv/devos/worktrees";
/** How long a shutdown waits for the running test to be cancelled. Compose gives the container 45 s. */
export const TESTER_STOP_MS = 30_000;

/** One plan on one commit. `plan` is the stored plan's JSON text. */
export interface TesterJob { projectId: string; projectSlug: string; sha: string; plan: string }
export type TesterJobState = { state: "running" } | { state: "waiting"; until: number; failures: number; reason: string } | { state: "idle" };
/** What M3.5-d asks: its `test` step, and `evidence(sha).tests`, whose `red` blocks the module. */
export interface Tester {
  start(job: TesterJob): TesterJobState;
  tests(projectId: string, sha: string, plan: string): Promise<"none" | "running" | "red" | "green">;
  /** Ends the running test without a result and starts nothing more. Resolves within `TESTER_STOP_MS`. */
  stop(): Promise<void>;
}

interface Remote { url: string; env?: Record<string, string> }
interface Jobs { start(job: TesterJob): TesterJobState; stop(): Promise<void> }
interface Outputs { save(projectId: string, runId: string, text: string): Promise<string> }
interface Folders { of(remote: () => Promise<Remote>): unknown; sweep(cancel: (runId: string) => Promise<void>, signal?: AbortSignal): Promise<string[]> }
/** The parts of `@devos/tester` and `@devos/sandbox` this wiring uses. */
export interface TesterModule {
  FolderRoot: new (o: { root: string }) => Folders;
  PrismaEvidenceStore: new (db: never, timeoutMs: number) => unknown;
  PrismaOutputStore: new (db: never, timeoutMs: number) => Outputs;
  TesterJobs: new (d: never) => Jobs;
  installedSandbox(o: never): unknown;
  testsState(jobs: never, store: never, projectId: string, sha: string, plan: string): Promise<"none" | "running" | "red" | "green">;
}
export interface SandboxModule { LauncherClient: new (socketPath: string) => { cancel(runId: string): Promise<void> } }
export interface TesterModules { tester: TesterModule; sandbox: SandboxModule }

type Db = { $transaction<T>(fn: (tx: any) => Promise<T>, o?: { timeout?: number; maxWait?: number }): Promise<T> };

export interface TesterWiring {
  /** Absent: not wired (a test). One that fails turns the Tester off and never stops the API. */
  load: (() => Promise<TesterModules>) | undefined;
  db: Db;
  vault: ProvisionVault | null;
  timeoutMs: number;
  env: NodeJS.ProcessEnv;
  log(e: { level: "info" | "warn"; msg: string; projectId?: string; reason?: string; code?: string }): void;
  /** Tests only. */
  root?: string;
  stopMs?: number;
}

/** `owner/repo`, GitHub's own characters; neither part is a dot name. */
const REPO_RE = /^([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\/((?!\.{1,2}$)[A-Za-z0-9._-]{1,100})$/;

/**
 * Decision 17: the only URL git is given. The host is fixed and the name is the project's own provisioned repository, so no
 * text of a commit or a request is in it. The token is git configuration in the environment of one `git fetch`.
 */
export function remoteOf(fullName: string, owner: string, token: string): Remote {
  const m = REPO_RE.exec(fullName);
  if (m === null || m[1]!.toLowerCase() !== owner.toLowerCase()) throw new Error("tester-repo-invalid");
  return {
    url: `https://github.com/${m[1]}/${m[2]}.git`,
    env: {
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "http.https://github.com/.extraHeader",
      GIT_CONFIG_VALUE_0: `Authorization: Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`,
    },
  };
}

/** The two facts a job reads of its project. Each call is one bounded transaction (ADR-0011 §9). */
export class PrismaTesterRows {
  constructor(private readonly db: Db, private readonly timeoutMs: number) {}

  private tx<T>(fn: (tx: any) => Promise<T>): Promise<T> {
    return this.db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT set_config('statement_timeout', ${String(this.timeoutMs)}, true) AS statement_timeout`;
      return fn(tx);
    }, { timeout: this.timeoutMs, maxWait: this.timeoutMs });
  }

  /** Whether the project's code may run now: provisioned, and not paused, archived or purged. */
  mayRun(projectId: string): Promise<boolean> {
    return this.tx(async (tx) => (await tx.project.findFirst({
      where: { id: projectId, stage: { in: ["building", "preview", "live"] }, pausedAt: null, archivedAt: null }, select: { id: true },
    })) !== null);
  }

  /** The full name of the project's one provisioned repository. */
  async repo(projectId: string): Promise<string> {
    const rows: { externalId: string }[] = await this.tx((tx) => tx.resource.findMany({
      where: { projectId, provider: "github", kind: "repo", status: "active", deletedAt: null }, select: { externalId: true }, take: 2,
    }));
    if (rows.length !== 1) throw new Error("tester-repo-unknown");
    return rows[0]!.externalId;
  }
}

/** The Tester, or null when it is off (logged as `tester-off` with a fixed code). Building it starts nothing. */
export async function buildTester(w: TesterWiring): Promise<Tester | null> {
  const off = (code: string): null => { w.log({ level: "warn", msg: "tester-off", code }); return null; };
  if (!w.load) return null;
  const owner = w.env.DEVOS_GITHUB_OWNER ?? "";
  const vault = w.vault;
  if (!vault) return off("tester-vault-not-configured");
  if (owner === "") return off("tester-github-owner-not-set");
  let m: TesterModules;
  try { m = await w.load(); } catch { return off("tester-load-failed"); }
  const rows = new PrismaTesterRows(w.db, w.timeoutMs);
  const launcher = new m.sandbox.LauncherClient(LAUNCHER_SOCKET);
  const root = new m.tester.FolderRoot({ root: w.root ?? WORKTREE_ROOT });
  const store = new m.tester.PrismaEvidenceStore(w.db as never, w.timeoutMs);
  const outputs = new m.tester.PrismaOutputStore(w.db as never, w.timeoutMs);
  const token = vaultToken(vault, "github_token");
  const jobs = new m.tester.TesterJobs({
    store,
    sandboxFor: (job: Readonly<TesterJob>, mayStart: () => Promise<boolean>) => m.tester.installedSandbox({
      launcher, projectSlug: job.projectSlug, mayStart,
      folders: root.of(async () => remoteOf(await rows.repo(job.projectId), owner, await token())),
      // Bound to the job's own project, so an output can be read back only as that project's.
      saveOutput: (runId: string, text: string) => outputs.save(job.projectId, runId, text),
    } as never),
    mayRun: (id: string) => rows.mayRun(id),
    sweep: (signal: AbortSignal) => root.sweep((runId) => launcher.cancel(runId), signal),
    log: w.log,
  } as never);
  return {
    start: (job) => jobs.start(job),
    tests: (projectId, sha, plan) => m.tester.testsState(jobs as never, store as never, projectId, sha, plan),
    stop: async () => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<void>((r) => { timer = setTimeout(r, w.stopMs ?? TESTER_STOP_MS); });
      // What is left after that has no row, and the next process's first sweep cancels its run.
      try { await Promise.race([jobs.stop(), late]); } finally { clearTimeout(timer); }
    },
  };
}
