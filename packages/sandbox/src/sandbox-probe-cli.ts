// M3.1 c4 (docs/modules/M3.1.md, "c4 design" (3), AT11): the host side of the `sandbox-probe` server check. Run as root
// with the launcher's own bundled node from the installed build (`/root/.devos/sandbox/current/node
// /root/.devos/sandbox/current/app/dist/sandbox-probe-cli.js`), by scripts/server/checks/sandbox-probe.sh.
// It makes a fresh worktree, asks the launcher's own socket to start one `probe` run, waits for its end, reads what the
// probe measured and judges it with `judgeProbe`. It prints one JSON line of fixed codes and exits 0 pass, 1 fail, 3
// skipped (no launcher installed). Neither the key, its digest nor anything the sandbox wrote is ever printed.
import { createHash, randomUUID } from "node:crypto";
import { constants, promises as fsp, realpathSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { LauncherClient, type StatusAnswer } from "./client.js";
import { dockerCli } from "./host.js";
import { readCatalogue } from "./schema.js";
import { judgeProbe, type ProbeFail } from "./probe-judge.js";

export const PROBE_PROJECT = "devos-probe-m31";
/** The smallest limits (at the schema's floor), so the probe never takes more than any other run could. */
export const PROBE_LIMITS = Object.freeze({ wallMinutes: 2, memoryMb: 256, cpus: 1, pids: 64 });
const REPORT_MAX = 8 * 1024 * 1024;
const STATUS_POLL_MS = 2_000;
const STATUS_BACKOFF_CAP_MS = 16_000;

/** The wait after `failures` (≥ 1) consecutive failed status reads: exponential, capped, with "equal" jitter in [b/2, b). */
export function statusBackoff(failures: number, r: number): number {
  const b = Math.min(STATUS_BACKOFF_CAP_MS, STATUS_POLL_MS * 2 ** (failures - 1));
  return b / 2 + Math.min(Math.max(r, 0), 0.999999) * (b / 2);
}
const SANDBOX_UID = 1000;

export interface ProbeDeps {
  catalogueText(): Promise<string>;
  socketPresent(): Promise<boolean>;
  launcher: Pick<LauncherClient, "start" | "status" | "cancel">;
  /** `docker` with a fixed argv; returns its stdout, or null when it failed or timed out. */
  docker(argv: string[]): Promise<string | null>;
  now(): number;
  sleep(ms: number): Promise<void>;
  /** A number in [0, 1) for the jitter of the status retry backoff (ADR-0011 §9); Math.random when absent. */
  random?(): number;
  /** Makes `dir` new (never over an entry) and owned by the sandbox user. */
  makeWorktree(dir: string): Promise<void>;
  /** Reads `file` without following a link, only when it is a regular file of at most `max` bytes; else null. */
  readReport(file: string, max: number): Promise<string | null>;
  readKey(file: string): Promise<Buffer | null>;
  removeWorktree(dir: string): Promise<void>;
}

export type ProbeResult = { code: 0; result: "pass" } | { code: 1; result: "fail"; fails: (ProbeFail | "catalogue" | "worktree" | "start-refused" | "launcher" | "no-end" | "deadline" | "cleanup")[] } | { code: 3; result: "skipped"; reason: "no-launcher" };
type CliFail = Extract<ProbeResult, { code: 1 }>["fails"][number];

const sha = (b: Buffer | string): string => createHash("sha256").update(b).digest("hex");

/**
 * Design note "One deadline for the whole probe" (pre-review, after the PR582/583 deadline findings; Codex PR584-r1 (6)):
 * every step of a probe shares one monotonic deadline set when it begins, and every step is bounded by it, not only the
 * wait for the run's end. Each host-side step (catalogue, worktree, key, report, listings, removal) is raced against the
 * time left; the run is started only while at least `RESERVE_MS` is left for its cancel and cleanup; and a probe whose
 * steps took past the deadline is a fail (`deadline`), never a late pass. So the CLI always ends, with its cancel and its
 * cleanup done or the probe failed, inside the check's 110 s bound. The launcher client's own limits (`hostDeps`: start
 * 20 s, ask 5 s, cancel 20 s) and the two 5 s listings fit the reserve.
 * Design note "The worktree is removed only once its run is proved gone" (pre-review; Codex PR584-r1 (4), (5)): the
 * worktree is the sandbox's `/work`, so root removes it only after the launcher confirmed the run gone: an `ended` status
 * or a cancel that resolved (the client resolves a cancel only once the launcher confirms the end). A refused start is not
 * proof (the launcher answers `start-failed` while it still cleans up), so it is cancelled like a lost answer. A cancel
 * that fails leaves the worktree in place and the probe fails. A removal that fails or runs out of time fails the probe
 * (`cleanup`), so a pass always means nothing of the probe is left on the host.
 */
export const PROBE_TOTAL_MS = 100_000;
const RESERVE_MS = 35_000;

/** One probe run within `totalMs` (the check's own limit is 110 s). */
export async function probeOnce(d: ProbeDeps, totalMs = PROBE_TOTAL_MS): Promise<ProbeResult> {
  const begin = d.now();
  const deadline = begin + totalMs;
  const left = (): number => deadline - d.now();
  const TIMED_OUT = Symbol("timed-out");
  /** `p`, or TIMED_OUT once the probe's deadline passes first (the step itself is not waited for after that). */
  const bounded = async <T>(p: Promise<T>): Promise<T | typeof TIMED_OUT> => {
    const ms = left();
    if (ms <= 0) { p.catch(() => undefined); return TIMED_OUT; }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const t = new Promise<typeof TIMED_OUT>((r) => { timer = setTimeout(() => r(TIMED_OUT), ms); });
    try { return await Promise.race([p, t]); } finally { clearTimeout(timer); }
  };
  const fail = (fails: CliFail[]): ProbeResult => ({ code: 1, result: "fail", fails: [...new Set(fails)] });
  // Codex PR584-r2 (3): the socket check is a host step like any other, so it is bounded by the same deadline.
  let present: boolean | typeof TIMED_OUT;
  try { present = await bounded(d.socketPresent()); } catch { present = false; }
  if (present === TIMED_OUT || left() <= 0) return fail(["deadline"]);
  if (!present) return { code: 3, result: "skipped", reason: "no-launcher" };
  let cat;
  try {
    const text = await bounded(d.catalogueText());
    if (text === TIMED_OUT) return fail(["deadline"]);
    cat = readCatalogue(JSON.parse(text));
  } catch { return fail(["catalogue"]); }
  const runId = randomUUID();
  const worktree = `probe-${runId}`;
  const dir = `${cat.worktreeRoot}/${worktree}`;
  // A worktree whose making ran out of time may still appear: nothing was started, so it is removed (best effort, failing).
  let made: unknown;
  try { made = await bounded(d.makeWorktree(dir)); } catch { return fail(["worktree"]); }
  let gone = true; // nothing started yet
  const stop = async (): Promise<void> => { try { await d.launcher.cancel(runId); gone = true; } catch { gone = false; } };
  let result: ProbeResult;
  try {
    result = await (async (): Promise<ProbeResult> => {
      if (made === TIMED_OUT) return fail(["deadline"]);
      const key = await bounded(d.readKey(cat.modelKeyFile));
      if (key === TIMED_OUT) return fail(["deadline"]);
      const keyHashes = key === null ? [] : [...new Set([sha(key), sha(key.toString("latin1").trim())])];
      // The run is started only while its cancel and cleanup still fit before the deadline.
      if (left() < RESERVE_MS + 5_000) return fail(["deadline"]);
      let started;
      gone = false;
      try { started = await d.launcher.start({ runId, projectSlug: PROBE_PROJECT, worktree, role: "probe", limits: { ...PROBE_LIMITS } }); }
      catch { await stop(); return fail(["launcher"]); }
      if (!started.ok) { await stop(); return fail(["start-refused"]); }
      const waitUntil = deadline - RESERVE_MS;
      let end: StatusAnswer | null = null;
      // A status read is a safe operation (ADR-0011 §9): a successful poll waits the fixed 2 s cadence; consecutive failed
      // reads back off exponentially (2 s, 4 s, 8 s, capped at 16 s) with jitter, and a success resets the count.
      const random = d.random ?? Math.random;
      let failures = 0;
      while (d.now() < waitUntil) {
        let s: StatusAnswer | null;
        try { s = await d.launcher.status(runId); failures = 0; } catch { s = null; failures += 1; }
        if (s !== null && s.state === "ended") { end = s; break; }
        const pause = failures === 0 ? STATUS_POLL_MS : statusBackoff(failures, random());
        await d.sleep(Math.max(0, Math.min(pause, waitUntil - d.now())));
      }
      if (end === null) {
        // The run did not end in time: it is cancelled (its wall clock of 2 min stops it in any case).
        await stop();
        return fail(["no-end"]);
      }
      gone = true;
      const report = await bounded(d.readReport(`${dir}/probe.json`, REPORT_MAX));
      const filter = `label=io.devos.sandbox.run=${runId}`;
      const ps = await bounded(d.docker(["ps", "-aq", "--filter", filter]));
      const nets = await bounded(d.docker(["network", "ls", "-q", "--filter", filter]));
      if (report === TIMED_OUT || ps === TIMED_OUT || nets === TIMED_OUT) return fail(["deadline"]);
      const fails = judgeProbe({ report, end: { reason: end.reason, ...(end.exitCode === undefined ? {} : { exitCode: end.exitCode }) }, keyHashes, leftContainers: ps ?? "unknown", leftNetworks: nets ?? "unknown" });
      return fails.length === 0 ? { code: 0, result: "pass" } : fail(fails);
    })();
  } catch {
    // An unexpected throw after the start (pre-review of the PR584-r1 fix, low): the run is cancelled first, so its
    // worktree is removed only once the launcher confirmed it gone.
    if (!gone) await stop();
    result = fail(["launcher"]);
  }
  // Cleanup (see the design note): only a run proved gone has its worktree removed, and a removal that fails or runs out
  // of time fails the probe. A run not proved gone has already failed it.
  let cleanFails: CliFail[] = [];
  if (gone) {
    try { if ((await bounded(d.removeWorktree(dir))) === TIMED_OUT) cleanFails = ["cleanup", "deadline"]; }
    catch { cleanFails = ["cleanup"]; }
  }
  if (result.code === 0 && d.now() > deadline) cleanFails.push("deadline");
  if (cleanFails.length === 0) return result;
  return fail([...(result.code === 1 ? result.fails : []), ...cleanFails]);
}

/** The host's real seams: fixed paths only, nothing from the environment. */
export function hostDeps(): ProbeDeps {
  const docker = dockerCli("docker");
  return {
    // The catalogue of the same build as this file: <build>/app/dist/ -> <build>/catalogue.json.
    catalogueText: () => fsp.readFile(fileURLToPath(new URL("../../catalogue.json", import.meta.url)), "utf8"),
    socketPresent: async () => { try { return (await fsp.lstat("/run/devos-sandbox/sandbox.sock")).isSocket(); } catch { return false; } },
    launcher: new LauncherClient("/run/devos-sandbox/sandbox.sock", { startMs: 20_000, askMs: 5_000, cancelMs: 20_000 }),
    docker: async (argv) => { const r = await docker(argv, 5_000); return r.code === 0 && !r.timeout ? r.stdout : null; },
    now: () => performance.now(),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    makeWorktree: async (dir) => {
      // Codex PR584-r1 (2): the catalogue's worktree root is made when a fresh host has none (root's, 0755, never over a
      // link or anything but a root-owned directory); the probe's own worktree is always new.
      const root = dirname(dir);
      await fsp.mkdir(root, { recursive: true, mode: 0o755 });
      const st = await fsp.lstat(root);
      if (!st.isDirectory() || st.uid !== 0 || (st.mode & 0o022) !== 0) throw new Error("worktree-root");
      await fsp.mkdir(dir, { mode: 0o700 });
      // A worktree made but not handed over is removed before the failure is reported (Codex PR584-r3, low).
      try { await fsp.chown(dir, SANDBOX_UID, SANDBOX_UID); } catch (e) { await fsp.rmdir(dir).catch(() => undefined); throw e; }
    },
    readReport: async (file, max) => {
      // The directory is the sandbox's: the report may be a link or a fifo it made, so it is opened without following a
      // link and without blocking, and read only when it is a regular file under the limit.
      let fh;
      try { fh = await fsp.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); } catch { return null; }
      try {
        const st = await fh.stat();
        if (!st.isFile() || st.size > max) return null;
        const buf = Buffer.alloc(st.size);
        const { bytesRead } = await fh.read(buf, 0, st.size, 0);
        return buf.subarray(0, bytesRead).toString("utf8");
      } catch { return null; } finally { await fh.close().catch(() => undefined); }
    },
    readKey: async (file) => { try { return await fsp.readFile(file); } catch { return null; } },
    removeWorktree: (dir) => fsp.rm(dir, { recursive: true, force: true }),
  };
}

// Codex PR584-r2 (2): the check names this file through the `current` link, and Node gives it either its real path or,
// under `--preserve-symlinks-main` (a manager-wide NODE_OPTIONS, decision B), the link path. Both sides are resolved, so
// the guard holds either way; and the check itself passes only on this file's own `pass` line (sandbox-probe.sh).
const isMain = ((): boolean => { try { return process.argv[1] !== undefined && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]); } catch { return false; } })();
if (isMain) {
  const r = await probeOnce(hostDeps()).catch(() => ({ code: 1 as const, result: "fail" as const, fails: ["launcher" as const] }));
  process.stdout.write(`${JSON.stringify({ check: "sandbox-probe", ...r })}\n`);
  process.exit(r.code);
}
