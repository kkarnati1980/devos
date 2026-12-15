// M3.4-c3-b-1 (docs/modules/M3.4.md, design note "The reviewer reads a commit, and the commit configures nothing"): one
// fresh repository per review, holding exactly the asked commits, checked out at the head. Everything here happens before
// the model starts, so every failure is `NotStarted` with a fixed code.
import { chmod, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { CONTRACT_PATH_PATTERN, MAX_INPUT, NotStarted, SHA_PATTERN } from "@devos/review";
import { runProcess } from "./process.js";

/** Where a project's repository is, and the environment that lets git read it. A token travels only in `env`. */
export interface Remote { url: string; env?: Record<string, string> }
export interface CommitOptions {
  /** The service's own directory. Each review gets a new directory under it, removed when the review ends. */
  root: string;
  remoteOf: (projectSlug: string) => Promise<Remote>;
  /** The protocols git may use (default `https`; tests use `file`). */
  protocols?: string;
  git?: string;
  fetchTimeoutMs?: number;
  stepTimeoutMs?: number;
}
export interface CommitRequest { projectSlug: string; base: string; head: string; contract: string }
export interface ReviewedCommit {
  /** The checkout of exactly `head`. */
  dir: string;
  head: string;
  mergeBase: string;
  contractPath: string;
  contract: string;
  /** `merge-base(base, head)..head`, byte-exact (decision 7). */
  diff: string;
  /** `docs/standards/selection.md` at the base and at the head; null where the commit has none. */
  selection: { base: string | null; head: string | null };
  /** True while the checkout is still exactly `head`. Checked after the model ended; false voids its answer. */
  unchanged(signal: AbortSignal): Promise<boolean>;
  remove(): Promise<void>;
}

export const SELECTION_PATH = "docs/standards/selection.md";
const MAX_SELECTION_BYTES = 400_000;
const PREFIX = "review-";
const SHA_RE = new RegExp(SHA_PATTERN);
const CONTRACT_RE = new RegExp(CONTRACT_PATH_PATTERN);

/**
 * The repository's own attributes file, which git reads above every `.gitattributes` in the tree. `!name` sets an
 * attribute back to "not given", so a commit cannot hide a file from its own diff (`-diff`, `binary`), name another
 * program to show or write it, or have the checkout differ from what is committed.
 */
const ATTRIBUTES = "* !diff !text !eol !ident !filter !working-tree-encoding !merge !conflict-marker-size !whitespace\n";
/** Given on every git command, above any file. Nothing a repository holds may start a program. */
const CONFIG: readonly string[] = [
  "core.hooksPath=/dev/null", "core.fsmonitor=false", "core.autocrlf=false", "core.attributesFile=/dev/null",
  "core.excludesFile=/dev/null", "gc.auto=0", "maintenance.auto=false", "submodule.recurse=false", "credential.helper=",
].flatMap((c) => ["-c", c]);

/** Strict UTF-8, with a byte order mark kept: the text is the bytes or nothing. */
const utf8 = (b: Buffer): string | null => {
  try { return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(b); } catch { return null; }
};

/** Removes what reviews of an earlier service process left behind. Call it once, before the service listens. */
export async function sweepReviews(root: string): Promise<void> {
  for (const name of await readdir(root)) if (name.startsWith(PREFIX)) await rm(join(root, name), { recursive: true, force: true });
}

/** Fetches, checks out and reads one commit. The caller calls `remove()` when the review has ended. */
export async function openCommit(o: CommitOptions, req: CommitRequest, signal: AbortSignal): Promise<ReviewedCommit> {
  if (!SHA_RE.test(req.base) || !SHA_RE.test(req.head) || !CONTRACT_RE.test(req.contract)) throw new NotStarted("bad_commit");
  let home: string;
  try { home = await mkdtemp(join(o.root, PREFIX)); } catch { throw new NotStarted("no_directory"); }
  const remove = (): Promise<void> => rm(home, { recursive: true, force: true });
  try { return await read(o, req, signal, home, remove); } catch (e) {
    await remove().catch(() => {}); // the sweep at the next start removes what is left
    throw e instanceof NotStarted ? e : new NotStarted("commit_failed");
  }
}

async function read(o: CommitOptions, req: CommitRequest, signal: AbortSignal, home: string, remove: () => Promise<void>): Promise<ReviewedCommit> {
  const dir = join(home, "repo");
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, LC_ALL: "C", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_ATTR_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", GIT_LITERAL_PATHSPECS: "1", GIT_NO_REPLACE_OBJECTS: "1",
    GIT_ALLOW_PROTOCOL: o.protocols ?? "https",
  };
  const git = (args: readonly string[], sig: AbortSignal, maxBytes = 100_000, extra: Record<string, string> = {}, timeoutMs = o.stepTimeoutMs ?? 60_000) =>
    runProcess(o.git ?? "git", [...CONFIG, ...args], { env: { ...extra, ...env }, cwd: dir, signal: sig, timeoutMs, maxBytes });
  /** One git step. Anything but exit 0 is `code`, or `code_too_large`; git's own words are never used. */
  const must = async (code: string, args: readonly string[], maxBytes?: number, extra?: Record<string, string>, timeoutMs?: number): Promise<Buffer> => {
    const r = await git(args, signal, maxBytes, extra, timeoutMs);
    if (r.end === "aborted") throw new NotStarted("stopped");
    if (r.end === "too_large") throw new NotStarted(`${code}_too_large`);
    if (r.end !== "exit" || r.code !== 0) throw new NotStarted(`${code}_failed`);
    return r.stdout;
  };
  /** A regular file of a commit, by its blob, so no checkout, link or attribute stands between. Null when it has none. */
  const file = async (what: string, commit: string, path: string, maxBytes: number): Promise<string | null> => {
    const entry = (await must(what, ["ls-tree", "-z", "--full-tree", commit, "--", path])).toString("latin1");
    if (entry === "") return null;
    const oid = /^100(?:644|755) blob ([0-9a-f]{40})\t[^\0]+\0$/.exec(entry)?.[1];
    if (oid === undefined) throw new NotStarted(`${what}_not_a_file`);
    const text = utf8(await must(what, ["cat-file", "blob", oid], maxBytes));
    if (text === null) throw new NotStarted(`${what}_not_utf8`);
    return text;
  };

  await chmod(home, 0o755); // the model runs as another user; who may enter is decided by `root`'s own mode
  await mkdir(dir);
  let remote: Remote;
  try { remote = await o.remoteOf(req.projectSlug); } catch { throw new NotStarted("no_remote"); }
  await must("init", ["init", "-q", "--template=", "--initial-branch=devos"]);
  await mkdir(join(dir, ".git", "info"), { recursive: true });
  await writeFile(join(dir, ".git", "info", "attributes"), ATTRIBUTES);
  // By commit id, not by branch: a branch may have moved since the review was asked for.
  await must("fetch", ["fetch", "-q", "--no-tags", "--no-recurse-submodules", "--no-write-fetch-head", "--end-of-options", remote.url,
    `${req.base}:refs/devos/base`, `${req.head}:refs/devos/head`], undefined, remote.env, o.fetchTimeoutMs ?? 120_000);
  const mergeBase = (await must("merge_base", ["merge-base", req.base, req.head])).toString("latin1").trim();
  if (!SHA_RE.test(mergeBase)) throw new NotStarted("merge_base_failed");

  const contract = await file("contract", req.head, req.contract, MAX_INPUT.contract * 4);
  if (contract === null) throw new NotStarted("contract_missing");
  const selection = {
    base: await file("selection", req.base, SELECTION_PATH, MAX_SELECTION_BYTES),
    head: await file("selection", req.head, SELECTION_PATH, MAX_SELECTION_BYTES),
  };
  const raw = await must("diff", ["diff", "--no-color", "--no-ext-diff", "--no-textconv", "--full-index", "--find-renames", "--unified=3",
    "--src-prefix=a/", "--dst-prefix=b/", "--ignore-submodules=none", mergeBase, req.head], MAX_INPUT.diff * 4);
  const diff = utf8(raw);
  if (diff === null) throw new NotStarted("diff_not_utf8");
  if (diff === "") throw new NotStarted("diff_empty");

  await must("checkout", ["checkout", "-q", "--detach", req.head]);
  const unchanged = async (sig: AbortSignal): Promise<boolean> => {
    const at = await git(["rev-parse", "--verify", "HEAD"], sig);
    const state = await git(["status", "--porcelain", "-z", "--untracked-files=all", "--ignored", "--ignore-submodules=none"], sig);
    return [at, state].every((r) => r.end === "exit" && r.code === 0) && at.stdout.toString("latin1").trim() === req.head && state.stdout.length === 0;
  };
  if (!(await unchanged(signal))) throw new NotStarted(signal.aborted ? "stopped" : "checkout_not_clean");
  return { dir, head: req.head, mergeBase, contractPath: req.contract, contract, diff, selection, unchanged, remove };
}
