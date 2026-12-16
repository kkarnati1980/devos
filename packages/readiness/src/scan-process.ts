// S6-c1 (docs/modules/S6.md, decision 15): each scan in a process group of its own, with limits that the kernel holds.
// What an app's repo or image holds can then use up neither DevOS's memory nor its disk, nor keep its event loop busy.
import { spawn } from "node:child_process";
import { chownSync, mkdtempSync } from "node:fs";
import { rm, rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { DependencyScans, DependencyTools, MigrationScan } from "./change-scan.js";
import { MAX_IMAGE, type ImageInput, type ImageScans, type ImageTools } from "./image-scan.js";
import { ReadinessError, type StandardCheck } from "./index.js";
import { failed, limited, run, type FloorScans, type ScanResult, type SourceInput, type templateTests } from "./source-scan.js";

/** One scan and its inputs, as plain data. */
export type ScanJob =
  | { scan: "secrets"; src: SourceInput; gitleaks: string }
  | { scan: "floor"; src: SourceInput; floorCheck: string }
  | { scan: "dependencies"; src: SourceInput; tools: Omit<DependencyTools, "fetch"> }
  | { scan: "migrations"; src: SourceInput; since: string | null; migrationsCheck: string }
  | { scan: "tests"; src: SourceInput; template: string; checks: readonly Pick<StandardCheck, "id" | "module" | "how">[] }
  | { scan: "image"; input: ImageInput; tools: Omit<ImageTools, "fetch"> };
export interface ScanResults { secrets: ScanResult; floor: FloorScans; dependencies: DependencyScans; migrations: MigrationScan; tests: Awaited<ReturnType<typeof templateTests>>; image: ImageScans }
export interface ProcessLimits {
  /** Writable memory of each program of the scan, in bytes (default and ceiling `MAX_MEMORY`). */
  memory?: number;
  /** The deadline of the whole scan (default 30 minutes). */
  timeoutMs?: number;
  /** A program, with its arguments, that starts the scan's command in its place: c2-b takes the network away with it. */
  within?: readonly string[];
  /** The account that the scan runs as, after `within`. Without it the scan has the service's own rights. */
  user?: ScanUser;
}
export interface ScanUser { uid: number; gid: number }

/**
 * Starts a program as `user` with no other group and no way back, so it reaches neither Docker's socket nor the service's
 * files. The kernel ends everything that it started, in whatever session, when it ends or when `unshare` is killed.
 */
export const asUser = (user: ScanUser): string[] => ["unshare", "--pid", "--fork", "--kill-child", "--", ...rights(user)];
const rights = ({ uid, gid }: ScanUser): string[] => ["setpriv", `--reuid=${uid}`, `--regid=${gid}`, "--clear-groups", "--inh-caps=-all", "--no-new-privs", "--pdeathsig=KILL", "--"];

/** Each program of a scan has it for itself, and a scan runs one program at a time beside its own. */
export const MAX_MEMORY = 2 * 1024 ** 3;
const TIMEOUT_MS = 30 * 60_000;
/** A result holds at most 200 findings per check, and the licence report. */
const MAX_RESULT = 64 * 1024 * 1024;
/** All that a scan sees of DevOS's environment: where programs and Docker are, and how the registry is reached. */
const PASSED = ["PATH", "DOCKER_HOST", "HTTPS_PROXY", "NO_PROXY", "NODE_USE_ENV_PROXY", "NODE_EXTRA_CA_CERTS"];
export const MAIN = fileURLToPath(new URL("./scan-main.js", import.meta.url));

/** Runs one scan. A scan that a limit or the deadline ended gives no result: `scan_failed`, like any scan that did not finish. */
export async function runScan<J extends ScanJob>(job: J, { memory = MAX_MEMORY, timeoutMs = TIMEOUT_MS, within = [], user }: ProcessLimits = {}): Promise<ScanResults[J["scan"]]> {
  // The scan's own folder: a scan that is killed cannot tidy up after itself.
  const dir = mkdtempSync(join(tmpdir(), "s6-scan-"));
  try {
    if (user !== undefined) chownSync(dir, user.uid, user.gid);
    const env = { ...Object.fromEntries(PASSED.filter((n) => process.env[n] !== undefined).map((n) => [n, process.env[n]])), TMPDIR: dir, HOME: dir };
    const said = await new Promise<Buffer>((resolve, reject) => {
      const [sh, rest] = limited(process.execPath, [MAIN], { memory: Math.min(memory, MAX_MEMORY), file: MAX_IMAGE });
      const [cmd, ...args] = [...within, ...(user === undefined ? [] : asUser(user)), sh, ...rest] as [string, ...string[]];
      // `detached`: the group is the scan and all that it starts, so nothing of it outlives the scan.
      const child = spawn(cmd, args, { env, cwd: dir, detached: true, stdio: ["pipe", "pipe", "ignore"] });
      const end = (): void => { if (child.pid !== undefined) try { process.kill(-child.pid, "SIGKILL"); } catch { /* the group is gone */ } };
      const none = (why: string): void => reject(new ReadinessError("scan_failed", `the ${job.scan} scan ${why}`));
      const timer = setTimeout(() => { none("did not finish in time"); end(); }, timeoutMs);
      const parts: Buffer[] = [];
      let size = 0;
      child.stdout.on("data", (c: Buffer) => { size += c.length; if (size > MAX_RESULT) { none("said too much"); end(); } else parts.push(c); });
      child.on("error", () => { clearTimeout(timer); none("did not start"); });
      child.on("exit", end);
      child.on("close", (code) => { clearTimeout(timer); if (code === 0) resolve(Buffer.concat(parts)); else none("was ended before it finished"); });
      child.stdin.on("error", () => {}); // the scan ended first: its exit code says so
      child.stdin.end(JSON.stringify(job));
    });
    let answer: { result?: unknown; error?: { code: "bad_input" | "scan_failed"; message: string } };
    try { answer = JSON.parse(said.toString("utf8")) as typeof answer; } catch { return failed("the scan's result could not be read"); }
    if (answer.error !== undefined) throw new ReadinessError(answer.error.code, answer.error.message);
    return answer.result === undefined ? failed("the scan gave no result") : answer.result as ScanResults[J["scan"]];
  } finally {
    // The folder is the account's, which could put a link in it while it is emptied: so the account empties it, not root.
    if (user !== undefined) {
      // After a deadline the last programs may take a moment to end. A folder that stays is removed at the next start.
      for (let left = 5, gone = false; left > 0 && !gone; left -= 1) {
        await run("/usr/bin/env", ["--", ...rights(user), "find", dir, "-mindepth", "1", "-delete"], { cwd: "/" }).catch(() => {});
        gone = await rmdir(dir).then(() => true, () => false);
        if (!gone) await new Promise((r) => setTimeout(r, 200));
      }
    } else await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}
