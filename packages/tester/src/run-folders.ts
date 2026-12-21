// M3.3-c2-b-2a (docs/modules/M3.3.md, decision 17): the folders the Tester's runs use, as real directories under the
// launcher's worktree root. This process writes a checkout before any code of the commit has run, and copies or removes a
// folder only after the launcher confirmed that its run is gone, so nothing changes a folder while it is read here.
import { spawn } from "node:child_process";
import { lstat, mkdir, readdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { REPO_DIR } from "./entry.js";
import type { InstalledSandboxOptions } from "./launcher-sandbox.js";

/** Where the project's repository is, and the environment that lets git read it. A token travels only in `env`. */
export interface GitRemote { url: string; env?: Record<string, string> }
export interface TreeLimits { readonly bytes: number; readonly entries: number }
export interface FolderRootOptions {
  /** The launcher's worktree root, as this process sees it. This process runs as the sandbox's user, 1000. */
  root: string;
  /** The largest checkout, and the largest installed folder that is copied for a test. */
  checkout?: TreeLimits;
  installed?: TreeLimits;
  /** The protocols git may use (default `https`; tests use `file`). */
  protocols?: string;
  /** The limit of one step, such as the fetch or the copy (ms, default 5 min). */
  stepMs?: number;
}
export type Folders = InstalledSandboxOptions["folders"];

/** A fixed code; git's own words, a path or a token are never in it. */
export class FolderError extends Error {
  constructor(readonly code: string) { super(code); this.name = "FolderError"; }
}

const CHECKOUT: TreeLimits = Object.freeze({ bytes: 512 * 1_048_576, entries: 50_000 });
const INSTALLED: TreeLimits = Object.freeze({ bytes: 2_048 * 1_048_576, entries: 300_000 });
/** The most one step may print. A listing is read line by line from its bytes: the commit decides how many there are. */
const MAX_OUTPUT = 20_000_000;
/** The longest line of `find`'s listing: a letter, a space, a 64-bit size and the line's end. */
const MAX_LINE = 22;
const UUID = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}";
const RUN_RE = new RegExp(`^t-(${UUID})$`);
const GONE_RE = new RegExp(`^gone-${UUID}$`);
const SHA_RE = /^[0-9a-f]{40}$/;

/** Above every `.gitattributes` of the commit: what is checked out is what is committed, byte for byte, through no filter. */
const ATTRIBUTES = "* !text !crlf !eol !ident !filter !working-tree-encoding\n";
/** Above any file: nothing a repository holds may start a program, and a fetch stays one pack, so one file limit bounds it. */
const CONFIG: readonly string[] = [
  "core.hooksPath=/dev/null", "core.fsmonitor=false", "core.autocrlf=false", "core.attributesFile=/dev/null", "core.symlinks=true",
  "gc.auto=0", "maintenance.auto=false", "submodule.recurse=false", "credential.helper=", "http.followRedirects=false", "fetch.unpackLimit=1",
].flatMap((c) => ["-c", c]);

export class FolderRoot {
  readonly #o: FolderRootOptions;
  readonly #stepMs: number;
  /** Folders a job of this process may still use. The sweep takes none of them. */
  readonly #held = new Set<string>();

  constructor(o: FolderRootOptions) {
    if (!path.isAbsolute(o.root)) throw new FolderError("bad_root");
    this.#o = o;
    this.#stepMs = o.stepMs ?? 300_000;
  }

  /** The folders of one project's jobs. */
  of(remote: () => Promise<GitRemote>): Folders {
    return {
      make: async (worktree, sha, signal) => {
        if (!SHA_RE.test(sha)) throw new FolderError("bad_commit");
        const dir = await this.#create(worktree);
        await this.#checkout(dir, sha, await remote(), signal);
        return dir;
      },
      copy: async (from, worktree, signal) => {
        const src = this.#path(from);
        const dir = await this.#create(worktree);
        await this.#copy(src, dir, signal);
        return dir;
      },
      remove: (worktree) => this.#remove(worktree),
      leave: (worktree) => { this.#held.delete(worktree); },
    };
  }

  /**
   * Removes what was left behind: a folder of an earlier process, or one whose run was not confirmed gone. `cancel` is the
   * launcher client's: it resolves only when the run is gone, and then for a run the launcher does not know too. Resolves
   * the names it could not remove. Once `signal` is aborted it takes no further folder. Other folders under the root are not the Tester's and are not touched.
   */
  async sweep(cancel: (runId: string) => Promise<void>, signal?: AbortSignal): Promise<string[]> {
    const left: string[] = [];
    for (const name of await readdir(this.#o.root)) {
      if (signal?.aborted) break; // the rest waits for the next sweep
      const runId = RUN_RE.exec(name)?.[1];
      try {
        if (GONE_RE.test(name)) await this.#purge(path.join(this.#o.root, name));
        else if (runId !== undefined && !this.#held.has(name)) {
          await cancel(runId);
          await this.#remove(name);
        }
      } catch { left.push(name); }
    }
    return left;
  }

  #path(worktree: string): string {
    if (!RUN_RE.test(worktree)) throw new FolderError("bad_name");
    return path.join(this.#o.root, worktree);
  }

  async #create(worktree: string): Promise<string> {
    const dir = this.#path(worktree);
    this.#held.add(worktree);
    await mkdir(dir); // refuses a name that is taken
    return dir;
  }

  /** One commit, by its id, without its history. The repository itself is outside `repo` and goes before anything runs. */
  async #checkout(dir: string, sha: string, remote: GitRemote, signal?: AbortSignal): Promise<void> {
    const max = this.#o.checkout ?? CHECKOUT;
    const store = path.join(dir, "git");
    const repo = path.join(dir, REPO_DIR);
    await mkdir(repo);
    const base: Record<string, string> = {
      PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: store, LC_ALL: "C", GIT_DIR: store, GIT_WORK_TREE: repo, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_ATTR_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0", GIT_NO_REPLACE_OBJECTS: "1", GIT_ALLOW_PROTOCOL: this.#o.protocols ?? "https",
    };
    const git = (code: string, args: readonly string[], env: Record<string, string> = {}): Promise<Buffer> =>
      // `ulimit -f` counts blocks of 512 bytes. It bounds the pack while it is written; nothing else does. Git holds a whole
      // file of the commit in memory at times, so when the container runs out, git is what the kernel ends, not the API.
      this.#run(code, "sh", ["-c", 'echo 1000 > /proc/self/oom_score_adj; ulimit -f "$0" && exec git "$@"', String(Math.ceil(max.bytes / 512)), ...CONFIG, ...args], { ...env, ...base }, repo, signal);
    await git("init_failed", ["init", "-q", "--template="]);
    await mkdir(path.join(store, "info"), { recursive: true });
    await writeFile(path.join(store, "info", "attributes"), ATTRIBUTES);
    await git("fetch_failed", ["fetch", "-q", "--depth=1", "--no-tags", "--no-recurse-submodules", "--no-write-fetch-head", "--end-of-options", remote.url, `${sha}:refs/devos/head`], remote.env);
    // A small pack can name one large blob many times, so the sizes are added up before a file is written.
    checkTree(await git("tree_failed", ["ls-tree", "-r", "-t", "-l", "-z", "--full-tree", sha]), max);
    await git("checkout_failed", ["checkout", "-q", "--detach", sha]);
    if ((await git("status_failed", ["status", "--porcelain", "-z", "--untracked-files=all", "--ignored", "--ignore-submodules=all"])).length > 0) throw new FolderError("checkout_not_clean");
    await rm(store, { recursive: true });
  }

  /** Code of the commit has written to `src`: every entry is looked at before one is copied, and no link is followed. */
  async #copy(src: string, dir: string, signal?: AbortSignal): Promise<void> {
    const max = this.#o.installed ?? INSTALLED;
    const from = path.join(src, REPO_DIR);
    const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", LC_ALL: "C" };
    const listing = await this.#run("list_failed", "find", [from, "-printf", "%y %s\\n"], env, "/", signal, max.entries * MAX_LINE);
    if (listing[0] !== 0x64) throw new FolderError("not_a_folder"); // `repo` itself, which may have become a link
    let bytes = 0;
    let entries = 0;
    for (const l of pieces(listing, 0x0a)) {
      if (!/^[dfl] \d+$/.test(l)) throw new FolderError("special_file");
      bytes += Number(l.slice(2));
      entries += 1;
      if (!(bytes <= max.bytes) || entries > max.entries) throw new FolderError("too_large");
    }
    // The times are kept: npm trusts its own record in `node_modules` only while that is newer than the packages.
    await this.#run("copy_failed", "cp", ["-R", "-P", "--preserve=mode,timestamps,links", "--", from, path.join(dir, REPO_DIR)], env, "/", signal);
    // Another process's sweep renames a folder before it empties it. Then this copy may lack files, and must not be tested.
    // Names are never used twice, so a folder that is still there is the same one.
    await lstat(src).catch(() => { throw new FolderError("source_gone"); });
  }

  async #remove(worktree: string): Promise<void> {
    const dir = this.#path(worktree);
    this.#held.delete(worktree);
    const gone = path.join(this.#o.root, `gone-${worktree.slice(2)}`);
    try { await rename(dir, gone); } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return;
      throw new FolderError("remove_failed");
    }
    await this.#purge(gone);
  }

  /** `rm`, not `fs.rm`: it removes a tree deeper than the longest path. A folder the commit's code closed is opened first. */
  async #purge(dir: string): Promise<void> {
    const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", LC_ALL: "C" };
    const all = (): Promise<Buffer> => this.#run("remove_failed", "rm", ["-rf", "--", dir], env, "/");
    try { await all(); } catch {
      await this.#run("remove_failed", "chmod", ["-R", "u+rwx", "--", dir], env, "/").catch(() => undefined);
      await all();
    }
  }

  async #run(code: string, bin: string, args: readonly string[], env: Record<string, string>, cwd: string, signal?: AbortSignal, maxBytes = MAX_OUTPUT): Promise<Buffer> {
    const out = await runStep(bin, args, env, cwd, this.#stepMs, maxBytes, signal);
    if (out === "too_large") throw new FolderError("too_large");
    if (out === null) throw new FolderError(signal?.aborted ? "stopped" : code);
    return out;
  }
}

/** The parts of a listing, one at a time, each ended by the byte `end`. */
function* pieces(b: Buffer, end: number): Generator<string> {
  for (let at = 0, to = b.indexOf(end); to !== -1; at = to + 1, to = b.indexOf(end, at)) yield b.toString("latin1", at, to);
}

/** From `ls-tree -r -t -l -z`: refuses a checkout over the limits. */
function checkTree(listing: Buffer, max: TreeLimits): void {
  let bytes = 0;
  let entries = 0;
  for (const e of pieces(listing, 0)) {
    const size = /^\d{6} (?:blob|commit|tree) [0-9a-f]{40} +(-|\d+)\t/.exec(e)?.[1];
    if (size === undefined) throw new FolderError("tree_failed");
    if (size !== "-") bytes += Number(size);
    entries += 1;
    if (!(bytes <= max.bytes) || entries > max.entries) throw new FolderError("too_large");
  }
}

/**
 * One program, to its end: what it printed when it exited with 0, else null, or that it printed too much. It leads its own process group, which is
 * killed at the limit, on a cancel and after its end, so no helper of git outlives a step.
 */
function runStep(bin: string, args: readonly string[], env: Record<string, string>, cwd: string, ms: number, maxBytes: number, signal?: AbortSignal): Promise<Buffer | null | "too_large"> {
  if (signal?.aborted) return Promise.resolve(null);
  return new Promise((resolve) => {
    const child = spawn(bin, [...args], { cwd, env, detached: true, stdio: ["ignore", "pipe", "ignore"] });
    const chunks: Buffer[] = [];
    let size = 0;
    let bad = false;
    const kill = (): void => { if (child.pid !== undefined) try { process.kill(-child.pid, "SIGKILL"); } catch { /* it has ended */ } };
    const stop = (): void => { bad = true; kill(); };
    const timer = setTimeout(stop, ms);
    const end = (code: number | null): void => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", stop);
      resolve(size > maxBytes ? "too_large" : !bad && code === 0 ? Buffer.concat(chunks) : null);
    };
    signal?.addEventListener("abort", stop, { once: true });
    child.stdout.on("data", (c: Buffer) => { size += c.length; if (size > maxBytes) stop(); else chunks.push(c); });
    child.once("error", () => { bad = true; if (child.pid === undefined) end(null); });
    child.once("exit", kill);
    child.once("close", (code) => end(code));
  });
}
