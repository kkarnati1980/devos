import { execFile } from "node:child_process";
import { realpathSync } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, open, opendir, readdir, readFile, realpath, rm } from "node:fs/promises";
import { isAbsolute, join, sep } from "node:path";
import {
  addReader,
  assignWriter,
  branchFor,
  BuildLoopError,
  isIntegrationFile,
  isWriter,
  cleanupPlan,
  describe,
  emptyRegistry,
  markDirty,
  release,
  retire,
  worktreeFor,
  worktreeState,
  type Worktrees,
} from "./index.js";
import { isAborted, plainObject, plainSignal } from "./caller-data.js";
import { createJournal } from "./journal.js";

// M3.2-c1 (docs/modules/M3.2.md, rules 16–20): the host side of the worktree rules. With journal.ts
// (its marks) it does all git work of this package. A sandboxed Builder run can write anything inside its checkout, so nothing read from a
// checkout ever chooses what git runs or where git looks (rule 17).

export type WorktreeHostErrorCode = "bad_input" | "exists" | "not_open" | "tampered" | "unsupported" | "git_failed" | "busy" | "refused" | "cancelled";

export class WorktreeHostError extends Error {
  readonly code: WorktreeHostErrorCode;
  constructor(code: WorktreeHostErrorCode, message: string) {
    super(message);
    this.name = "WorktreeHostError";
    this.code = code;
  }
}

export interface WorktreeHostOptions {
  /** The host repository (a normal or bare clone). The sandbox never sees it. */
  readonly repoDir: string;
  /** Checkouts are made under `<root>/worktrees/<moduleId>`. Outside the repository's git directory. */
  readonly root: string;
  readonly git?: string;
  readonly timeoutMs?: number;
  /** Who may stage a lockfile or a root manifest (rule 6). Same default as the scheduler. */
  readonly integrationOwner?: string;
}

export interface OpenedWorktree {
  readonly path: string;
  readonly worktree: string;
  readonly branch: string;
  readonly headSha: string;
  /** True when the checkout or its branch already existed, so `base` was not used. */
  readonly reused: boolean;
  /** True when the branch tip holds commits that `base` does not (an earlier run's work); false for a fresh or empty branch. */
  readonly ownWork: boolean;
  /** This claim (rule 28a). Given to `release`, it ends this claim only, never a later one of the same agent. */
  readonly claim: number;
}

export interface WorktreeHost {
  open(request: { moduleId: string; agent: string; base: string; signal?: AbortSignal }): Promise<OpenedWorktree>;
  /** Resolves to the reader's claim, for `release`. */
  addReader(moduleId: string, agent: string): Promise<number>;
  commit(moduleId: string, request: { agent: string; message: string; signal?: AbortSignal }): Promise<{ headSha: string; changed: boolean }>;
  /** Ends the one claim the agent holds; with `claim`, only when it is that claim (`not_open` otherwise). */
  release(moduleId: string, agent: string, claim?: number): Promise<void>;
  cleanup(): Promise<{ removed: readonly string[]; kept: readonly string[]; keptCopies: readonly string[] }>;
  /** The files of one commit in a new directory with no `.git`; `remove` deletes that directory (rule 25). */
  exportCommit(headSha: string): Promise<{ path: string; remove: () => Promise<void> }>;
  /** Removes copies an earlier process left. Only at service start: no other host object may be using this root. */
  removeLeftoverCopies(): Promise<{ kept: readonly string[] }>;
  registry(): Worktrees;
}

const SHA_RE = /^[0-9a-f]{40}$/;
const MAX_ENTRIES = 200_000;
const MAX_OUTPUT = 16 * 1024 * 1024;

// Rule 29a: who holds a checkout is decided in one place for the whole process, keyed by the root's real path. Every host
// object on that root shares this registry and this line of operations, so none can act on a claim it cannot see.
interface Site {
  readonly root: string;
  registry: Worktrees;
  /** The token of each claim in the registry, by worktree and agent. The registry alone says who holds what. */
  readonly claims: Map<string, number>;
  tail: Promise<unknown>;
}
const sites = new Map<string, Site>();
let lastClaim = 0; // tokens are unique in the process

function siteAt(root: string): Site {
  let real: string;
  try {
    real = realpathSync.native(root);
  } catch {
    throw new WorktreeHostError("bad_input", "root is not an existing directory");
  }
  let site = sites.get(real);
  if (site === undefined) sites.set(real, (site = { root: real, registry: emptyRegistry(), claims: new Map(), tail: Promise.resolve() }));
  return site;
}

export function createWorktreeHost(options: WorktreeHostOptions): WorktreeHost {
  const given = plainObject(options, ["repoDir", "root", "git", "timeoutMs", "integrationOwner"], "bad_input", "options");
  const { repoDir, root, git = "git", timeoutMs = 120_000, integrationOwner = "release" } = given as unknown as WorktreeHostOptions;
  if (typeof repoDir !== "string" || !isAbsolute(repoDir) || typeof root !== "string" || !isAbsolute(root)) {
    throw new WorktreeHostError("bad_input", "repoDir and root must be absolute paths");
  }
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2 ** 31 - 1) {
    throw new WorktreeHostError("bad_input", "timeoutMs must be a positive integer of at most 2^31-1"); // a longer timer fires at once
  }
  if (typeof git !== "string" || git === "" || typeof integrationOwner !== "string" || integrationOwner === "") {
    throw new WorktreeHostError("bad_input", "git and integrationOwner must be non-empty text");
  }

  // Rule 18: a fixed environment (nothing inherited but PATH) and fixed settings on every call.
  const env = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: "/nonexistent",
    LANG: "C",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
    GIT_OPTIONAL_LOCKS: "0",
  };
  const fixed = [
    "-c", "core.fsmonitor=false",
    "-c", "core.hooksPath=/dev/null",
    "-c", "core.attributesFile=/dev/null",
    "-c", "protocol.allow=never",
    "-c", "commit.gpgsign=false",
    "-c", "gc.auto=0",
    "-c", "user.name=DevOS Builder",
    "-c", "user.email=builder@devos.invalid",
  ];

  const cutShort = new WeakSet<object>();
  const run = (args: readonly string[], cwd: string, extra: Record<string, string> = {}, encoding: "utf8" | "latin1" = "utf8"): Promise<string> =>
    new Promise((resolve, reject) => {
      execFile(git, [...fixed, ...args], { cwd, env: { ...env, ...extra }, timeout: timeoutMs, maxBuffer: MAX_OUTPUT, encoding, killSignal: "SIGKILL" }, (error, stdout) => {
        // The command line and stderr can hold file names chosen by a run, so neither is put in the error.
        if (error) {
          const failure = new WorktreeHostError("git_failed", `git ${args.find((a) => !a.startsWith("-")) ?? ""} failed`);
          // A command cut off by the time limit, the output limit or a signal may have stopped half-way; one that ended by itself
          // with an error did not. Node reports the output limit only by its code.
          const { killed, signal, code } = error as { killed?: boolean; signal?: string | null; code?: unknown };
          if (killed || signal || code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") cutShort.add(failure);
          reject(failure);
        } else resolve(stdout);
      });
    });

  // Found on first use (the root may be made after this object) and then kept: a link that moves later never moves a host.
  let found: Site | undefined;
  const site = (): Site => (found ??= siteAt(root));

  /** A file system error names a host path, so only this package's own errors leave the host. */
  const typed = async <T>(job: () => Promise<T>): Promise<T> => {
    try {
      return await job();
    } catch (error) {
      if (error instanceof WorktreeHostError || error instanceof BuildLoopError) throw error;
      throw new WorktreeHostError("git_failed", "a file operation of the host failed");
    }
  };

  // One operation at a time on a root, whichever host object it comes from, so the registry is carried forward in one
  // line (rule 5b) and no status is read while another operation changes a checkout.
  // A job whose signal is already aborted when its turn comes does nothing (rule 27: a cancelled run starts no work).
  const serial = <T>(job: () => Promise<T>, signal?: AbortSignal): Promise<T> => {
    const guarded = () => (isAborted(signal) ? Promise.reject(new WorktreeHostError("cancelled", "the run was cancelled")) : typed(job));
    const at = site();
    const next = at.tail.then(guarded, guarded);
    at.tail = next.catch(() => undefined);
    return next;
  };

  const commonDir = async (): Promise<string> => realpath((await run(["rev-parse", "--path-format=absolute", "--git-common-dir"], repoDir)).trim());

  // Rule 28d: a directory a run filled is read one entry at a time, so the entry limit holds before memory does.
  // Names stay raw bytes: decoded text can name another entry (invalid UTF-8 reads as U+FFFD), a link out of the tree included.
  async function* entries(dir: Buffer, count: { n: number }): AsyncGenerator<{ name: Buffer; path: Buffer; isDirectory: boolean }> {
    // The types know only text encodings; at run time "buffer" gives each name as a Buffer, as in `readdir` (AT17 and AT22 hold this).
    const handle = await opendir(dir as unknown as string, { encoding: "buffer" as BufferEncoding }).catch((error: unknown) => {
      throw new WorktreeHostError("unsupported", `a directory of the checkout cannot be read (${(error as NodeJS.ErrnoException).code ?? "error"})`);
    });
    try {
      for await (const item of handle) {
        if (++count.n > MAX_ENTRIES) throw new WorktreeHostError("unsupported", "the checkout holds too many files to check");
        const name = item.name as unknown as Buffer;
        yield { name, path: Buffer.concat([dir, Buffer.from(sep), name]), isDirectory: item.isDirectory() };
      }
    } catch (error) {
      if (error instanceof WorktreeHostError) throw error;
      throw new WorktreeHostError("unsupported", `a directory of the checkout cannot be read (${(error as NodeJS.ErrnoException).code ?? "error"})`);
    } finally {
      await handle.close().catch(() => undefined);
    }
  }

  const exists = async (path: string): Promise<boolean> => {
    try {
      await lstat(path);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw new WorktreeHostError("git_failed", "a worktree path could not be inspected");
    }
  };

  const checkoutPath = async (relative: string): Promise<string> => {
    const path = join(site().root, relative);
    const common = await commonDir();
    if (path === common || path.startsWith(`${common}${sep}`)) throw new WorktreeHostError("bad_input", "root must be outside the repository's git directory");
    return path;
  };

  // Rule 17: the admin directory is found from the repository's own records, never from the checkout's .git file.
  const adminDir = async (path: string): Promise<string | null> => {
    const base = join(await commonDir(), "worktrees");
    let names: string[];
    try {
      names = await readdir(base);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw new WorktreeHostError("git_failed", "the worktree records could not be read");
    }
    for (const name of names) {
      const recorded = await readFile(join(base, name, "gitdir"), "utf8").catch(() => "");
      if (recorded === `${join(path, ".git")}\n`) return join(base, name);
    }
    return null;
  };

  // Rule 17: the checkout is a real directory and its .git file still says what git wrote there.
  const verify = async (path: string, admin: string): Promise<void> => {
    const tampered = new WorktreeHostError("tampered", "a checkout's .git file or directory was changed");
    try {
      if (!(await lstat(path)).isDirectory()) throw tampered;
      const pointer = join(path, ".git");
      const info = await lstat(pointer);
      const expected = `gitdir: ${admin}\n`;
      if (!info.isFile() || info.size !== Buffer.byteLength(expected)) throw tampered;
      const handle = await open(pointer, "r");
      try {
        if ((await handle.readFile("utf8")) !== expected) throw tampered;
      } finally {
        await handle.close();
      }
    } catch {
      throw tampered;
    }
  };

  const onBranch = async (admin: string, branch: string): Promise<boolean> =>
    (await readFile(join(admin, "HEAD"), "utf8").catch(() => "")) === `ref: refs/heads/${branch}\n`;

  // The host's own marks live outside every module's checkout path (`worktrees/<id>`), where no module id can reach them. A git
  // lock is never read as a mark: a user can write any lock reason, so it proves nothing about what the directory holds.
  const journal = createJournal({
    markPath: (kind, worktree) => checkoutPath(`.${kind}/${worktree.slice(worktree.lastIndexOf("/") + 1)}`),
    exists,
    wasCutShort: (error) => cutShort.has(error as object),
  });

  /** Removes a marked checkout and its record. No git command runs inside it: it may be half-made or half-removed. */
  const clear = async (worktree: string, path: string): Promise<void> => {
    const admin = await adminDir(path);
    // The directory goes first and git's record only after it: a clearing that stops half-way keeps the record and the mark,
    // so the module can still be opened again (a git child cut off by the time limit may still be writing: then it is busy).
    if (!(await discard(path))) throw new WorktreeHostError("busy", `${describe(worktree)} is still being made or removed`);
    // Only this one record is dropped (a locked one too), never another worktree's.
    if (admin !== null) await run(["worktree", "remove", "--force", "--force", "--", path], repoDir);
    // The checkout is gone, so its entry goes too (rule 5c), also when the creation that follows is refused.
    const state = worktreeState(site().registry, worktree);
    if (state !== null) site().registry = retire(markDirty(site().registry, worktree, false, state.epoch), worktree, state.epoch);
  };

  const createCheckout = (worktree: string, path: string, args: readonly string[]): Promise<string> =>
    journal.during("creating", worktree, {
      prove: async () => undefined, // `openWorktree` has just found neither a directory nor a record
      act: () => run(["worktree", "add", ...args], repoDir),
      confirm: async () => {
        const admin = await adminDir(path);
        if (admin === null) throw new WorktreeHostError("git_failed", "git did not record the new worktree");
        await verify(path, admin);
        return admin;
      },
      // So a checkout made by hand later is never read as a cut-short creation.
      untouched: async () => !(await exists(path)) && (await adminDir(path)) === null,
    });

  /** Called only for a checkout whose clean status was read just before, by the same operation. */
  const removeCheckout = (worktree: string, path: string, admin: string): Promise<void> =>
    journal.during("removing", worktree, {
      prove: () => verify(path, admin), // rule 17: git runs a status inside the checkout before it removes it
      act: () => run(["worktree", "remove", "--", path], repoDir), // no --force: git itself refuses changed or untracked files
      confirm: async () => {
        if ((await exists(path)) || (await adminDir(path)) !== null) throw new WorktreeHostError("git_failed", "git did not remove the worktree");
      },
      // Git deletes the files first and its record last. A refusal that left the record, the .git file and every tracked file removed nothing.
      untouched: async () => {
        if ((await adminDir(path)) !== admin) return false;
        await verify(path, admin);
        return (await inCheckout(path, admin, ["ls-files", "--deleted", "-z"])) === "";
      },
    });

  const inCheckout = (path: string, admin: string, args: readonly string[], encoding?: "utf8" | "latin1"): Promise<string> =>
    run([`--git-dir=${admin}`, `--work-tree=${path}`, ...args], path, {}, encoding);

  const branchLock = async (branch: string): Promise<string> => join(await commonDir(), "refs", "heads", `${branch}.lock`);

  // Invariant I8, the only code that removes a git lock. A killed git leaves its locks, and git then refuses every later command that needs
  // them. Whose lock it is cannot be known, so only its age counts: one older than any git call of this host may last is stale,
  // a younger one is `busy`. That a command of this process was killed is no reason to skip the age.
  const clearLocks = async (locks: readonly string[]): Promise<void> => {
    for (const lock of locks) {
      const info = await lstat(lock).catch((error: unknown) => {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; // none, or its git has just finished
        throw error;
      });
      if (info === null) continue;
      if (Date.now() - info.mtimeMs <= timeoutMs) throw new WorktreeHostError("busy", "another git command may still be using the checkout or its branch");
      await rm(lock, { force: true });
    }
  };

  // Rule 19: ignored files are work too (a run can write its own ignore rules), except installed dependencies.
  const isDirty = async (path: string, admin: string): Promise<boolean> => {
    const out = await inCheckout(path, admin, ["status", "--porcelain=v1", "-z", "--untracked-files=normal", "--ignored=matching", "--ignore-submodules=all"]);
    return out.split("\0").some((line) => line !== "" && !(line.startsWith("!! ") && /(^|\/)node_modules\/$/.test(line.slice(3))));
  };

  // Rule 20: a nested repository would become a submodule entry, and later git commands would run inside it with its
  // own settings. So a checkout that holds one, or an index that already has a submodule, is never committed.
  const refuseNested = async (path: string, admin: string): Promise<void> => {
    const seen = { n: 0 };
    // Installed dependencies git ignores as a whole are never staged, so they are not walked. A submodule entry that
    // still reaches the index is caught by the check after `add`.
    const listed = await inCheckout(path, admin, ["ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory"], "latin1");
    // Compared as latin1, one character per byte, so an ignored directory never stands for another that decodes alike.
    const top = Buffer.from(path);
    const skipped = new Set(listed.split("\0").filter((l) => /(^|\/)node_modules\/$/.test(l)).map((l) => `${top.toString("latin1")}${sep}${l.slice(0, -1)}`));
    const pending: Buffer[] = [top];
    while (pending.length > 0) {
      const dir = pending.pop()!;
      for await (const item of entries(dir, seen)) {
        const name = item.name.toString();
        if (name.toLowerCase() === ".git") {
          if (dir !== top || name !== ".git") throw new WorktreeHostError("unsupported", "the checkout holds a nested repository");
        } else if (item.isDirectory && !skipped.has(item.path.toString("latin1"))) pending.push(item.path);
      }
    }
    await refuseSubmodules(path, admin);
  };

  const refuseSubmodules = async (path: string, admin: string): Promise<void> => {
    const index = await inCheckout(path, admin, ["ls-files", "--stage", "-z"]);
    if (index.split("\0").some((line) => line.startsWith("160000 "))) throw new WorktreeHostError("unsupported", "submodules are not supported");
  };

  // Rule 28a: an agent has at most one claim on a checkout, as writer or as reader. The registry keeps one entry per agent and role
  // and releases by agent, so a second claim would share the first one's release. Every claim is made here, and only here.
  const holds = (worktree: string, agent: string): boolean => {
    const state = worktreeState(site().registry, worktree);
    return isWriter(site().registry, worktree, agent) || state?.readers.includes(agent) === true;
  };
  const refuseSecondClaim = (worktree: string, agent: string): void => {
    if (holds(worktree, agent)) throw new WorktreeHostError("busy", `${describe(worktree)} is already held by that agent`);
  };
  const claimKey = (worktree: string, agent: string): string => `${worktree} ${agent}`; // neither can hold a space (rules 4a, 4b)
  const take = (as: typeof assignWriter | typeof addReader, worktree: string, agent: string): number => {
    refuseSecondClaim(worktree, agent);
    site().registry = as(site().registry, worktree, agent);
    site().claims.set(claimKey(worktree, agent), ++lastClaim);
    return lastClaim;
  };
  const drop = (worktree: string, agent: string, claim: number | undefined): void => {
    // A token is judged first, so an ended claim is always `not_open` whether or not the agent holds another one (I10).
    if (claim !== undefined && site().claims.get(claimKey(worktree, agent)) !== claim) {
      throw new WorktreeHostError("not_open", `that claim on ${describe(worktree)} has ended`);
    }
    const next = release(site().registry, worktree, agent); // refuses an agent that holds nothing
    site().registry = next;
    site().claims.delete(claimKey(worktree, agent));
  };

  const headOf = async (path: string, admin: string): Promise<string> => (await inCheckout(path, admin, ["rev-parse", "--verify", "HEAD^{commit}"])).trim();

  const openWorktree = async (request: { moduleId: string; agent: string; base: string }): Promise<OpenedWorktree> => {
    const { moduleId, agent, base } = request;
    const worktree = worktreeFor(moduleId);
    const branch = branchFor(moduleId);
    if (typeof base !== "string" || !SHA_RE.test(base)) throw new WorktreeHostError("bad_input", "base must be a full commit SHA");
    // Asked first, so a refused writer never touches the disk. The claim is recorded at the end, by the same operation.
    refuseSecondClaim(worktree, agent);
    assignWriter(site().registry, worktree, agent);
    const path = await checkoutPath(worktree);
    // A creation or removal that was cut short (time limit or a crash) is finished first, never taken over half-filled.
    await journal.settle(worktree, () => clear(worktree, path));
    let admin = await adminDir(path);
    let reused = true;
    if (await exists(path)) {
      // A checkout left by an earlier process is taken over only when the repository records it at this path.
      if (admin === null) throw new WorktreeHostError("exists", `${describe(worktree)} exists and is not a worktree of this repository`);
    } else {
      if (admin !== null) throw new WorktreeHostError("exists", `${describe(worktree)} is still recorded but its directory is gone`);
      await clearLocks([await branchLock(branch)]); // a killed `worktree add -b` leaves it, and settling removes only the checkout
      reused = (await run(["for-each-ref", "--format=%(refname)", `refs/heads/${branch}`], repoDir)).split("\n").includes(`refs/heads/${branch}`);
      admin = await createCheckout(worktree, path, reused ? ["--", path, branch] : ["-b", branch, "--", path, base]);
    }
    await verify(path, admin);
    if (!(await onBranch(admin, branch))) throw new WorktreeHostError("exists", `${describe(worktree)} is not on its module branch`);
    const headSha = await headOf(path, admin);
    // Only a reused branch can hold earlier work. A history question that cannot be answered fails the open: it never
    // establishes that the branch holds module work (the claim is not yet in the registry, so nothing is left held).
    let ownWork = false;
    if (reused) {
      try {
        ownWork = (await run(["rev-list", "--count", `${base}..${headSha}`], repoDir)).trim() !== "0";
      } catch {
        throw new WorktreeHostError("git_failed", "the history of the module branch could not be read");
      }
    }
    const claim = take(assignWriter, worktree, agent);
    return Object.freeze({ path, worktree, branch, headSha, reused, ownWork, claim });
  };

  const commit = async (moduleId: string, request: { agent: string; message: string; signal?: AbortSignal }): Promise<{ headSha: string; changed: boolean }> => {
    const { agent, message, signal } = request;
    const worktree = worktreeFor(moduleId);
    if (!isWriter(site().registry, worktree, agent)) throw new WorktreeHostError("not_open", `${describe(worktree)} is not open for that writer`);
    if (typeof message !== "string" || message.trim() === "" || message.length > 4000 || message.includes("\0")) {
      throw new WorktreeHostError("bad_input", "a commit message is 1–4,000 characters of text");
    }
    const path = await checkoutPath(worktree);
    const admin = await adminDir(path);
    if (admin === null) throw new WorktreeHostError("not_open", `${describe(worktree)} is not a worktree of this repository`);
    await verify(path, admin);
    if (!(await onBranch(admin, branchFor(moduleId)))) throw new WorktreeHostError("tampered", "the checkout left its module branch");
    await refuseNested(path, admin);
    const cancelled = () => {
      if (isAborted(signal)) throw new WorktreeHostError("cancelled", "the run was cancelled");
    };
    cancelled();
    await clearLocks([join(admin, "index.lock"), join(admin, "HEAD.lock"), await branchLock(branchFor(moduleId))]);
    await inCheckout(path, admin, ["add", "--all"]);
    let staged: string;
    try {
      // Again on what was staged: a repository made after the walk is refused before it is committed.
      await refuseSubmodules(path, admin);
      staged = await inCheckout(path, admin, ["diff", "--cached", "--name-only", "-z", "--no-renames", "--no-ext-diff", "--no-textconv", "--ignore-submodules=all"]);
      // Rule 6, on what is about to be committed: the host stages everything, so it checks every staged path against
      // the same rule `edit_and_check` uses.
      if (agent !== integrationOwner && staged.split("\0").some((name) => name !== "" && isIntegrationFile(name))) {
        throw new WorktreeHostError("refused", "the checkout changes a file only the integration owner may change");
      }
      cancelled();
    } catch (error) {
      // The one unstage path. The files stay for the owner to see. A reset that fails never replaces the reason: what stays
      // staged is staged and checked again by the next commit.
      await inCheckout(path, admin, ["reset", "--quiet"]).catch(() => undefined);
      throw error;
    }
    if (staged !== "") await inCheckout(path, admin, ["commit", "--quiet", "--no-verify", "-m", message]);
    return Object.freeze({ headSha: await headOf(path, admin), changed: staged !== "" });
  };

  const cleanup = async (): Promise<{ removed: readonly string[]; kept: readonly string[]; keptCopies: readonly string[] }> => {
    const removed: string[] = [];
    const before = cleanupPlan(site().registry);
    // One checkout at a time: a fresh status tied to the lifecycle it was read in (rule 5b), then at once its removal if rule 5
    // allows it. Every unheld one, also one already reported clean: a removal that failed earlier must not leave an old answer.
    for (const worktree of [...before.remove, ...before.keep].sort()) {
      const state = worktreeState(site().registry, worktree)!;
      if (state.writer !== null || state.readers.length > 0) continue;
      let at: { path: string; admin: string } | null = null;
      let dirty = true; // Unreadable or tampered: kept for recovery.
      try {
        const path = await checkoutPath(worktree);
        const admin = await adminDir(path);
        if (admin !== null) {
          await verify(path, admin);
          // Git does not track directory modes: a run's read-only or unreadable directory would read as clean, and the removal
          // would then half-delete the checkout and lose its record. Restored first, so git sees what is really there.
          await makeWritable(Buffer.from(path));
          dirty = await isDirty(path, admin);
          at = { path, admin };
        }
      } catch {
        dirty = true;
      }
      site().registry = markDirty(site().registry, worktree, dirty, state.epoch);
      if (at === null || !cleanupPlan(site().registry).remove.includes(worktree)) continue;
      try {
        await removeCheckout(worktree, at.path, at.admin);
      } catch {
        continue; // kept; the journal has already decided whether its mark stays
      }
      site().registry = retire(site().registry, worktree, state.epoch);
      removed.push(worktree);
    }
    const keptCopies = Object.freeze(await retryStuck());
    const { remove, keep } = cleanupPlan(site().registry);
    return Object.freeze({ removed: Object.freeze(removed), kept: Object.freeze([...remove, ...keep].sort()), keptCopies });
  };

  // Copies of this object that could not be removed yet. It never touches a copy of another object (rule 25).
  const stuck = new Set<string>();

  // A run can leave directories without write permission. `chmod` follows a link, so the very path it gets is checked
  // first. (Not by handle: a directory without read permission cannot be opened. The run has stopped, so nothing changes in between.)
  const makeWritable = async (dir: Buffer, count: { n: number } = { n: 0 }): Promise<void> => {
    if (!(await lstat(dir)).isDirectory()) return;
    await chmod(dir, ((await lstat(dir)).mode & 0o7777) | 0o700); // only the owner bits that are missing
    for await (const item of entries(dir, count)) {
      if (item.isDirectory) await makeWritable(item.path, count);
    }
  };

  /** True when the directory is gone. */
  const discard = async (dir: string): Promise<boolean> => {
    const gone = () => rm(dir, { recursive: true, force: true }).then(() => true, () => false);
    if (await gone()) return true;
    await makeWritable(Buffer.from(dir)).catch(() => undefined);
    return gone();
  };

  const copyName = (dir: string): string => `snapshots/${dir.slice(dir.lastIndexOf(sep) + 1)}`;

  const retryStuck = async (): Promise<string[]> => {
    for (const dir of [...stuck]) if (await discard(dir)) stuck.delete(dir);
    return [...stuck].map(copyName).sort();
  };

  const removeLeftoverCopies = async (): Promise<{ kept: readonly string[] }> => {
    const base = await checkoutPath("snapshots");
    if (!(await exists(base))) return Object.freeze({ kept: Object.freeze([]) });
    for (const name of await readdir(base)) {
      const dir = join(base, name);
      if (name.startsWith("c-") && !(await discard(dir))) stuck.add(dir);
    }
    return Object.freeze({ kept: Object.freeze([...stuck].map(copyName).sort()) });
  };

  const exportCommit = async (headSha: string): Promise<{ path: string; remove: () => Promise<void> }> => {
    if (typeof headSha !== "string" || !SHA_RE.test(headSha)) throw new WorktreeHostError("bad_input", "a commit is a full SHA");
    const common = await commonDir();
    const base = await checkoutPath("snapshots");
    await mkdir(base, { recursive: true });
    const scratch = await mkdtemp(join(base, "c-"));
    // Files of another user may not be removable: `cleanup` tries again and reports them.
    const remove = async () => {
      if (!(await discard(scratch))) stuck.add(scratch);
    };
    const path = join(scratch, "tree");
    try {
      await chmod(scratch, 0o755);
      await mkdir(path);
      const at = [`--git-dir=${common}`, `--work-tree=${path}`];
      const index = { GIT_INDEX_FILE: join(scratch, "index") };
      await run([...at, "read-tree", headSha], path, index);
      await run([...at, "checkout-index", "--all"], path, index);
    } catch {
      await remove();
      throw new WorktreeHostError("git_failed", "the commit could not be exported");
    }
    return Object.freeze({ path, remove });
  };

  return Object.freeze({
    exportCommit: async (headSha: string) => typed(() => exportCommit(headSha)),
    removeLeftoverCopies: async () => serial(removeLeftoverCopies),
    // Requests are read once, before they wait, so nothing in them can change between a check and its use (rule 29c).
    open: async (request: { moduleId: string; agent: string; base: string; signal?: AbortSignal }) => {
      const read = plainObject(request, ["moduleId", "agent", "base", "signal"], "bad_input", "open request");
      return serial(() => openWorktree(read as unknown as typeof request), plainSignal(read.signal, "signal"));
    },
    addReader: async (moduleId: string, agent: string) =>
      serial(async () => {
        const worktree = worktreeFor(moduleId);
        if (worktreeState(site().registry, worktree) === null) throw new WorktreeHostError("not_open", `${describe(worktree)} is not open`);
        // A half-removed checkout is not there to be read, and the next open deletes it under a reader.
        if (await journal.pending(worktree)) throw new WorktreeHostError("busy", `${describe(worktree)} is being removed`);
        return take(addReader, worktree, agent);
      }),
    commit: async (moduleId: string, request: { agent: string; message: string; signal?: AbortSignal }) => {
      const read = plainObject(request, ["agent", "message", "signal"], "bad_input", "commit request");
      return serial(() => commit(moduleId, read as unknown as typeof request), plainSignal(read.signal, "signal"));
    },
    release: async (moduleId: string, agent: string, claim?: number) => serial(async () => drop(worktreeFor(moduleId), agent, claim)),
    cleanup: async () => serial(cleanup),
    registry: () => {
      try {
        return site().registry;
      } catch {
        return emptyRegistry(); // No root yet, so nothing is held there.
      }
    },
  });
}
