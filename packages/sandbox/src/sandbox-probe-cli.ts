// M3.1 c4 (docs/modules/M3.1.md, "c4 design" (3), AT11): the host side of the `sandbox-probe` server check. Run as root
// with the launcher's own bundled node from the installed build (`/root/.devos/sandbox/current/node
// /root/.devos/sandbox/current/app/dist/sandbox-probe-cli.js`), by scripts/server/checks/sandbox-probe.sh.
// It makes a fresh worktree, asks the launcher's own socket to start one `probe` run, waits for its end, reads what the
// probe measured and judges it with `judgeProbe`. It prints one JSON line of fixed codes and exits 0 pass, 1 fail, 3
// skipped (no launcher installed). Neither the key, its digest nor anything the sandbox wrote is ever printed.
import { createHash, randomUUID } from "node:crypto";
import { constants, promises as fsp, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { LauncherClient, type StatusAnswer } from "./client.js";
import { dockerCli } from "./host.js";
import { readCatalogue } from "./schema.js";
import { judgeProbe, type ProbeFail } from "./probe-judge.js";

export const PROBE_PROJECT = "devos-probe-m31";
/** The smallest limits (at the schema's floor), so the probe never takes more than any other run could. */
export const PROBE_LIMITS = Object.freeze({ wallMinutes: 2, memoryMb: 256, cpus: 1, pids: 64 });
const REPORT_MAX = 8 * 1024 * 1024;
const SANDBOX_UID = 1000;

export interface ProbeDeps {
  catalogueText(): Promise<string>;
  socketPresent(): Promise<boolean>;
  launcher: Pick<LauncherClient, "start" | "status" | "cancel">;
  /** `docker` with a fixed argv; returns its stdout, or null when it failed or timed out. */
  docker(argv: string[]): Promise<string | null>;
  now(): number;
  sleep(ms: number): Promise<void>;
  /** Makes `dir` new (never over an entry) and owned by the sandbox user. */
  makeWorktree(dir: string): Promise<void>;
  /** Reads `file` without following a link, only when it is a regular file of at most `max` bytes; else null. */
  readReport(file: string, max: number): Promise<string | null>;
  readKey(file: string): Promise<Buffer | null>;
  removeWorktree(dir: string): Promise<void>;
}

export type ProbeResult = { code: 0; result: "pass" } | { code: 1; result: "fail"; fails: (ProbeFail | "catalogue" | "worktree" | "start-refused" | "launcher" | "no-end")[] } | { code: 3; result: "skipped"; reason: "no-launcher" };

const sha = (b: Buffer | string): string => createHash("sha256").update(b).digest("hex");

/**
 * Design note "One deadline for the whole probe" (pre-review, after the PR582/583 deadline findings): every step of a
 * probe shares one monotonic deadline set when it begins, so the CLI always ends, with its cancel and its cleanup done,
 * inside the check's 110 s bound. The launcher client's own limits (`hostDeps`: start 20 s, ask 5 s, cancel 20 s) and
 * the two 5 s listings fit the reserve `RESERVE_MS` left after the wait for the run's end.
 * Design note "The worktree is removed only once its run is proved gone" (pre-review): the worktree is the sandbox's
 * `/work`, so root removes it only after the run ended or a cancel resolved. A start whose answer was lost is cancelled
 * (the client's contract); a cancel that fails leaves the worktree in place and the probe fails.
 */
export const PROBE_TOTAL_MS = 100_000;
const RESERVE_MS = 35_000;

/** One probe run within `totalMs` (the check's own limit is 110 s). */
export async function probeOnce(d: ProbeDeps, totalMs = PROBE_TOTAL_MS): Promise<ProbeResult> {
  const begin = d.now();
  if (!(await d.socketPresent())) return { code: 3, result: "skipped", reason: "no-launcher" };
  let cat;
  try { cat = readCatalogue(JSON.parse(await d.catalogueText())); } catch { return { code: 1, result: "fail", fails: ["catalogue"] }; }
  const runId = randomUUID();
  const worktree = `probe-${runId}`;
  const dir = `${cat.worktreeRoot}/${worktree}`;
  try { await d.makeWorktree(dir); } catch { return { code: 1, result: "fail", fails: ["worktree"] }; }
  let gone = true; // nothing started yet
  const stop = async (): Promise<void> => { try { await d.launcher.cancel(runId); gone = true; } catch { gone = false; } };
  try {
    const key = await d.readKey(cat.modelKeyFile);
    const keyHashes = key === null ? [] : [...new Set([sha(key), sha(key.toString("latin1").trim())])];
    let started;
    gone = false;
    try { started = await d.launcher.start({ runId, projectSlug: PROBE_PROJECT, worktree, role: "probe", limits: { ...PROBE_LIMITS } }); }
    catch { await stop(); return { code: 1, result: "fail", fails: ["launcher"] }; }
    if (!started.ok) { gone = true; return { code: 1, result: "fail", fails: ["start-refused"] }; }
    const waitUntil = begin + totalMs - RESERVE_MS;
    let end: StatusAnswer | null = null;
    while (d.now() < waitUntil) {
      let s: StatusAnswer | null;
      try { s = await d.launcher.status(runId); } catch { s = null; }
      if (s !== null && s.state === "ended") { end = s; break; }
      await d.sleep(Math.max(0, Math.min(2_000, waitUntil - d.now())));
    }
    if (end === null) {
      // The run did not end in time: it is cancelled (its wall clock of 2 min stops it in any case).
      await stop();
      return { code: 1, result: "fail", fails: ["no-end"] };
    }
    gone = true;
    const report = await d.readReport(`${dir}/probe.json`, REPORT_MAX);
    const filter = `label=io.devos.sandbox.run=${runId}`;
    const leftContainers = (await d.docker(["ps", "-aq", "--filter", filter])) ?? "unknown";
    const leftNetworks = (await d.docker(["network", "ls", "-q", "--filter", filter])) ?? "unknown";
    const fails = judgeProbe({ report, end: { reason: end.reason, ...(end.exitCode === undefined ? {} : { exitCode: end.exitCode }) }, keyHashes, leftContainers, leftNetworks });
    return fails.length === 0 ? { code: 0, result: "pass" } : { code: 1, result: "fail", fails };
  } finally {
    if (gone) await d.removeWorktree(dir).catch(() => undefined);
  }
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
    makeWorktree: async (dir) => { await fsp.mkdir(dir, { mode: 0o700 }); await fsp.chown(dir, SANDBOX_UID, SANDBOX_UID); },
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

// Node runs the main module by its real path, and the check names it through the `current` link.
const isMain = ((): boolean => { try { return process.argv[1] !== undefined && fileURLToPath(import.meta.url) === realpathSync(process.argv[1]); } catch { return false; } })();
if (isMain) {
  const r = await probeOnce(hostDeps()).catch(() => ({ code: 1 as const, result: "fail" as const, fails: ["launcher" as const] }));
  process.stdout.write(`${JSON.stringify({ check: "sandbox-probe", ...r })}\n`);
  process.exit(r.code);
}
