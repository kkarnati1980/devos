// M3.3-c2-a (docs/modules/M3.3.md, decisions 8, 11, 12 and 13): the real `TestSandbox`. One launcher run per test, in its
// own folder: `<folder>/repo` is the checkout, `<folder>/command.json` the command and `<folder>/output.log` what it
// printed. How a test ended comes only from the launcher; the folder is writable by the code under test.
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { open, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { COMMAND_FILE, INSTALL_REFUSED, OUTPUT_FILE } from "./entry.js";
import { TesterError } from "./errors.js";
import { redactLog } from "./redact.js";
import type { SandboxEnd, TestSandbox } from "./run-plan.js";

/** `LauncherClient` (`@devos/sandbox`), as far as this port uses it. */
export interface LauncherPort {
  start(req: { runId: string; projectSlug: string; worktree: string; role: "tester"; limits: { wallMinutes: number } }): Promise<{ ok: true } | { ok: false; error: string }>;
  status(runId: string): Promise<RunStatus | null>;
  cancel(runId: string): Promise<void>;
}
interface RunStatus { state: string; reason: string | null; exitCode?: number }

/** One folder per run under the launcher's worktree root. */
export interface RunFolders {
  /** A new, empty folder named `worktree` with a fresh checkout of `sha` in its `repo`. Resolves its path as this process sees it. */
  make(worktree: string, sha: string, signal?: AbortSignal): Promise<string>;
  /** Removes it; also when it was never made or only half made. */
  remove(worktree: string): Promise<void>;
  /** This job is done with it, but its run may still be there: the folder stays until the sweep has asked about the run. */
  leave(worktree: string): void;
}

export interface LauncherSandboxOptions {
  launcher: LauncherPort;
  folders: RunFolders;
  projectSlug: string;
  /** Stores a run's redacted, capped output and gives its reference. A failure costs the reference, never the result. */
  saveOutput(runId: string, text: string): Promise<string | null>;
  /** Wait between two status questions (ms, default 1 s). */
  pollMs?: number;
  /** Asked right before every start, the install's too: false and nothing of the commit runs (reason `project-stopped`). */
  mayStart?(): Promise<boolean>;
  /** How long one run waits for a place when the launcher is busy, in the folder it already has (ms, default 30 min), and between two questions (default 15 s). */
  busyMs?: number;
  busyPollMs?: number;
  /** A second, in ms (tests shorten it): the unit of an entry's `timeoutSec`. */
  secondMs?: number;
}

/** Decision 8's cap on the stored text, and how much of the output is read to make it. */
const MAX_STORED = 1024 * 1024;
const MAX_READ = 8 * 1024 * 1024;
/** M3.1's ceiling on a run's wall clock, and what a run gets beyond its test's own limit for the launcher's start steps. */
const MAX_WALL_MIN = 45;
const START_MIN = 10;
/** An exit seen this long after the test's limit may still have come in time: the question and its answer take a moment. */
const GRACE_MS = 5_000;

/**
 * Why this port stopped asking: the run's own end was seen, it was still running at its limit (`overran`), its limit
 * passed while the launcher did not answer (`timeout`), the job was cancelled, or the start's answer was lost.
 */
type Why = "seen" | "overran" | "timeout" | "cancelled" | "lost";

export function launcherSandbox(o: LauncherSandboxOptions): TestSandbox {
  return (sha, entry, signal) => inSandbox(o, {
    make: (w) => o.folders.make(w, sha, signal), file: { command: entry.command, cwd: entry.cwd }, timeoutSec: entry.timeoutSec,
  }, signal);
}

export interface InstalledSandboxOptions extends LauncherSandboxOptions {
  folders: RunFolders & {
    /**
     * A new folder named `worktree` whose `repo` is a copy of the one in `from`, and nothing else of `from`. Code of the
     * commit has written there: no link is followed, inside or out. Resolves the folder's path.
     */
    copy(from: string, worktree: string, signal?: AbortSignal): Promise<string>;
  };
}

/** The install's own limit. One that takes longer gives no result: the network may be slow, or a script may hang. */
const INSTALL_SEC = 15 * 60;

/**
 * Decision 16: the sandbox of one job. Before its first test it installs the commit's dependencies once, in a sandbox run
 * of its own; every test then runs on its own copy of that folder, which no test has written to. For one commit, one call
 * at a time, as `runPlan` makes them; `close` removes the installed folder.
 */
export function installedSandbox(o: InstalledSandboxOptions): { sandbox: TestSandbox; close(): Promise<void> } {
  let done: { sha: string; worktree: string } | { sha: string; end: SandboxEnd } | null = null;
  return {
    async sandbox(sha, entry, signal) {
      if (done !== null && done.sha !== sha) throw new TesterError("bad_input", "one installed sandbox serves one commit");
      if (done === null) {
        let base = "";
        const end = await inSandbox(o, { make: (w) => { base = w; return o.folders.make(w, sha, signal); }, file: { install: true }, timeoutSec: INSTALL_SEC, keep: true }, signal);
        if (end.kind !== "ended") return end;
        if (end.exitCode === 0) done = { sha, worktree: base };
        // The commit cannot be installed, so none of its tests can pass: each gets this end as its result.
        else if (end.exitCode === INSTALL_REFUSED) done = { sha, end: { kind: "ended", exitCode: null, timedOut: false, error: "install-failed", outputRef: end.outputRef ?? null } };
        else return { kind: "no_result", reason: end.timedOut ? "install-timeout" : "install-unknown" };
      }
      if ("end" in done) return done.end;
      const from = done.worktree;
      return inSandbox(o, { make: (w) => o.folders.copy(from, w, signal), file: { command: entry.command, cwd: entry.cwd }, timeoutSec: entry.timeoutSec }, signal);
    },
    async close() {
      if (done !== null && "worktree" in done) await o.folders.remove(done.worktree).catch(() => undefined);
      done = null;
    },
  };
}

interface OneRun {
  make(worktree: string): Promise<string>;
  /** What the entry point reads: the command, or the install. */
  file: { command: readonly string[]; cwd: string } | { install: true };
  timeoutSec: number;
  /** The folder stays when the run ended with 0 and is confirmed gone. */
  keep?: boolean;
}

/** One launcher run in a folder of its own. */
async function inSandbox(o: LauncherSandboxOptions, r: OneRun, signal?: AbortSignal): Promise<SandboxEnd> {
  const pollMs = o.pollMs ?? 1_000;
  const secondMs = o.secondMs ?? 1_000;
  const runId = randomUUID();
  const worktree = `t-${runId}`;
  // Only a folder no sandbox can still be using is removed; one that is left is the sweep's (decision 17).
  let free = true;
  let keep = false;
  try {
    let dir: string;
    try {
      dir = await r.make(worktree);
      // `wx`: the folder is new and the checkout is below `repo`, so nothing of the commit can be in this place.
      await writeFile(path.join(dir, COMMAND_FILE), JSON.stringify(r.file), { flag: "wx", mode: 0o444 });
    } catch {
      return { kind: "no_result", reason: signal?.aborted ? "cancelled" : "checkout-failed" };
    }
    if (signal?.aborted) return { kind: "no_result", reason: "cancelled" };

    free = false;
    const limitMs = r.timeoutSec * secondMs;
    const wallMinutes = Math.min(MAX_WALL_MIN, Math.ceil(r.timeoutSec / 60) + START_MIN);
    let last: RunStatus | null = null;
    let why: Why;
    // Until the start's answer gives a closer time, the test began at the earliest now.
    let deadline = performance.now() + limitMs;
    let seenAt: number;
    try {
      const busyUntil = performance.now() + (o.busyMs ?? 30 * 60_000);
      let a: Awaited<ReturnType<LauncherPort["start"]>> | "aborted";
      for (;;) {
        if (o.mayStart !== undefined && !(await o.mayStart())) { free = true; return { kind: "no_result", reason: "project-stopped" }; }
        if (signal?.aborted) { free = true; return { kind: "no_result", reason: "cancelled" }; }
        deadline = performance.now() + limitMs;
        a = await orAborted(o.launcher.start({ runId, projectSlug: o.projectSlug, worktree, role: "tester", limits: { wallMinutes } }), signal);
        if (a === "aborted" || a.ok || a.error !== "busy" || performance.now() >= busyUntil) break;
        // A busy launcher has registered nothing, so the same run may be asked for again.
        await sleep(o.busyPollMs ?? 15_000, undefined, { signal }).catch(() => undefined);
      }
      if (a === "aborted") why = "cancelled";
      else if (!a.ok) {
        free = await stopped(o.launcher, runId);
        return { kind: "no_result", reason: a.error };
      } else {
        deadline = performance.now() + limitMs;
        ({ why, last } = await watch(o.launcher, runId, deadline, pollMs, signal));
      }
    } catch (e) {
      // `maybeActed` is the client's own word on a lost answer. Anything else is a request the client refused to send.
      const acted = (e as { maybeActed?: unknown } | null)?.maybeActed;
      if (acted !== true) free = true;
      if (typeof acted !== "boolean") throw e;
      if (!acted) return { kind: "no_result", reason: "launcher-unreachable" };
      why = "lost";
    }

    seenAt = performance.now();
    // Every way out of the loop ends here: the run is confirmed gone, then asked once more how it ended. A test that
    // ended by itself just before this port's cancel still has its own result (decision 12).
    free = await stopped(o.launcher, runId);
    if (why !== "overran" && last?.reason == null) {
      // Not stopped for certain, so the launcher may not have taken the cancel: the answer below is still its last word.
      try { last = await o.launcher.status(runId); } catch { return { kind: "no_result", reason: "launcher-unreachable" }; }
      seenAt = performance.now();
    }
    const end = endOf(last, why, seenAt - deadline);
    if (end.kind !== "ended") return end;
    // A run that may still be there may still be writing.
    if (r.keep === true && end.exitCode === 0 && !free) return { kind: "no_result", reason: "not-stopped" };
    const outputRef = free ? await output(dir, runId, o.saveOutput) : null;
    keep = r.keep === true && end.exitCode === 0;
    return { ...end, outputRef };
  } finally {
    if (!free) o.folders.leave(worktree);
    else if (!keep) await o.folders.remove(worktree).catch(() => undefined);
  }
}

/** What the launcher's last word says about the test. `late`: how long after the test's limit it was heard (ms; before it, below 0). */
function endOf(s: RunStatus | null, why: Why, late: number): SandboxEnd {
  const timedOut: SandboxEnd = { kind: "ended", exitCode: null, timedOut: true };
  if (why === "overran") return timedOut; // whatever it did after its limit, and whatever the launcher still knows
  // A cancel may have come while the launcher was saying `busy`: then it never knew the run.
  if (s === null) return { kind: "no_result", reason: why === "cancelled" ? "cancelled" : "run-lost" };
  switch (s.reason) {
    case "exited":
      // The launcher gives no time of the exit. A failure is one either way; a pass must be known to be in time.
      if (s.exitCode === 0 && late > GRACE_MS) return { kind: "no_result", reason: "end-time-unknown" };
      return s.exitCode === undefined ? { kind: "ended", exitCode: null, timedOut: false, error: "exit-code-unknown" } : { kind: "ended", exitCode: s.exitCode, timedOut: false };
    case "cancel":
      return why === "timeout" ? timedOut : { kind: "no_result", reason: why === "lost" ? "start-unanswered" : "cancelled" };
    case "wall-clock":
      return late >= 0 ? timedOut : { kind: "no_result", reason: "wall-clock" };
    default:
      return { kind: "no_result", reason: s.reason ?? "not-stopped" };
  }
}

/** Asks until the run has an end, the launcher no longer knows it, its time is over or the job is cancelled. */
async function watch(l: LauncherPort, runId: string, deadline: number, pollMs: number, signal?: AbortSignal): Promise<{ why: Why; last: RunStatus | null }> {
  for (;;) {
    if (signal?.aborted) return { why: "cancelled", last: null };
    const over = performance.now() >= deadline;
    try {
      const s = await l.status(runId);
      if (s === null || s.reason !== null) return { why: "seen", last: s };
      if (over) return { why: "overran", last: null };
    } catch { // A launcher that is away for a while: the test's limit still holds.
      if (over) return { why: "timeout", last: null };
    }
    await orAborted(new Promise((r) => setTimeout(r, Math.max(1, Math.min(pollMs, deadline - performance.now())))), signal);
  }
}

/** Whether the launcher confirmed that the run is gone. */
async function stopped(l: LauncherPort, runId: string): Promise<boolean> {
  try { await l.cancel(runId); return true; } catch { return false; }
}

/** `p`, or "aborted" as soon as the job is cancelled; `p` then goes on unheard. */
async function orAborted<T>(p: Promise<T>, signal?: AbortSignal): Promise<T | "aborted"> {
  if (!signal) return p;
  let on: (() => void) | undefined;
  const aborted = new Promise<"aborted">((r) => {
    if (signal.aborted) r("aborted");
    else signal.addEventListener("abort", (on = () => r("aborted")), { once: true });
  });
  try { return await Promise.race([p, aborted]); } finally { if (on) signal.removeEventListener("abort", on); }
}

/**
 * Decision 8: the output, redacted and then capped, so a cut never hides from the redaction what follows it (a key's
 * BEGIN line, a keyword). The code under test may have put anything in the file's place: only a plain file is read, a
 * link is not followed and a pipe does not block.
 */
async function output(dir: string, runId: string, save: LauncherSandboxOptions["saveOutput"]): Promise<string | null> {
  try {
    const f = await open(path.join(dir, OUTPUT_FILE), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    let raw: Buffer;
    let cut: boolean;
    try {
      const st = await f.stat();
      if (!st.isFile()) return null;
      cut = st.size > MAX_READ;
      raw = Buffer.alloc(Math.min(st.size, MAX_READ));
      let n = 0;
      while (n < raw.length) {
        const { bytesRead } = await f.read(raw, n, raw.length - n, n);
        if (bytesRead === 0) break;
        n += bytesRead;
      }
      raw = raw.subarray(0, n);
    } finally { await f.close(); }
    const text = withoutRunToken(redactLog(wholeTokens(raw.toString("utf8"), cut))) + (cut ? `\n[output cut: only its first ${MAX_READ} bytes were read]\n` : "");
    return await save(runId, capped(text));
  } catch { return null; }
}

/** A cut can fall inside a secret and leave a part no shape matches, so the token it fell in goes. */
const wholeTokens = (s: string, cut: boolean): string => (cut ? s.slice(0, s.length - (/\S*$/.exec(s.slice(-4096))?.[0].length ?? 0)) : s);

/** The sandbox's environment holds the run's proxy token in URLs (M3.1 decision 6), which no shape of `redactLog` knows: a test that prints it. */
const withoutRunToken = (s: string): string => s.replace(/\/\/[^\s/@]{1,512}@/g, "//[redacted]@").replace(/\/anthropic\/[A-Za-z0-9_-]{43}/g, "/anthropic/[redacted]");

/** At most `MAX_STORED` bytes: the head and the tail, with a line between them. */
export function capped(text: string): string {
  const b = Buffer.from(text, "utf8");
  if (b.length <= MAX_STORED) return text;
  const half = MAX_STORED / 2 - 64;
  let head = half;
  while (((b[head] as number) & 0xc0) === 0x80) head--; // never inside a character
  let tail = b.length - half;
  while (((b[tail] as number) & 0xc0) === 0x80) tail++;
  return `${b.toString("utf8", 0, head)}\n[${tail - head} bytes left out]\n${b.toString("utf8", tail)}`;
}
