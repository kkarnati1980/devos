// S6-c2-b-1 (docs/modules/S6.md, decision 17): the bare, complete clone that the scans read. It holds the whole history of
// the asked commits and nothing else, and nothing that the repo holds configures git.
import { spawn } from "node:child_process";
import { cleanEnv, failed, limited, run } from "./source-scan.js";

/** Where a project's repository is, and the environment that lets git read it. A token travels only in `env`. */
export interface Remote { url: string; env?: Record<string, string> }
export interface CloneOptions {
  /** The protocols that git may use (default `https`; tests use `file`). */
  protocols?: string;
  /** The deadline of the fetch (default 10 minutes). */
  timeoutMs?: number;
}

const CONFIG = [
  "core.hooksPath=/dev/null", "core.fsmonitor=false", "gc.auto=0", "maintenance.auto=false", "submodule.recurse=false", "credential.helper=",
  // Always one pack, so the limit on a file's size limits the whole fetch.
  "fetch.unpackLimit=1",
].flatMap((c) => ["-c", c]);
/** What git may take: the pack of a repo that decision 12's limits still let a scan read is far smaller. */
const LIMITS = { memory: 2 * 1024 ** 3, file: 2 * 1024 ** 3 };

/** Runs git in a process group of its own: over HTTPS a fetch starts programs that hold the token, and none may outlive it. */
function fetched(args: readonly string[], env: Record<string, string | undefined>, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn(...limited("git", args, LIMITS), { env: { ...cleanEnv(), ...env }, detached: true, stdio: "ignore" });
    const end = (): void => { if (child.pid !== undefined) try { process.kill(-child.pid, "SIGKILL"); } catch { /* the group is gone */ } };
    const timer = setTimeout(end, timeoutMs);
    child.on("error", () => { clearTimeout(timer); resolve(false); });
    child.on("exit", (code) => { clearTimeout(timer); end(); resolve(code === 0); });
  });
}

/** Makes `repo`, a folder that is not there yet, the clone of `commits`. By commit, not by branch: a branch may have moved. */
export async function cloneCommits(repo: string, remote: Remote, commits: readonly string[], { protocols = "https", timeoutMs = 10 * 60_000 }: CloneOptions = {}): Promise<void> {
  const env = { GIT_ALLOW_PROTOCOL: protocols };
  const made = await run("git", [...CONFIG, "init", "-q", "--bare", "--template=", repo], { env });
  if (made.code !== 0) failed("the clone could not be made");
  const got = await fetched([...CONFIG, "--git-dir", repo, "fetch", "-q", "--no-tags", "--no-recurse-submodules", "--no-write-fetch-head", "--end-of-options", remote.url,
    ...commits.map((c, i) => `${c}:refs/devos/${i}`)], { ...remote.env, ...env }, timeoutMs);
  if (!got) failed("the commit could not be fetched");
}
