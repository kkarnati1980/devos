// M3.4-c3-b-3c-1 (docs/modules/M3.4.md, design note "The service proves the sandbox it will use"): before the service
// takes a request, one command runs in Codex's own sandbox as the model's user, and everything the design forbids is tried.
import { mkdir, mkdtemp, rm, writeFile, chmod } from "node:fs/promises";
import { createServer, type AddressInfo } from "node:net";
import { join } from "node:path";
import { PREFIX } from "./commit.js";
import { codexEnv, makeHome, type CodexOptions } from "./codex.js";
import { runProcess } from "./process.js";

const PROVE_MS = 30_000;
/**
 * `$1` is the port of a listener on loopback, `$2` a directory the model's user owns, the rest the service's private files.
 * Each forbidden thing that works is its own exit code; only a command that could run and read the checkout says `proved`.
 */
const SCRIPT = `[ "$(cat here)" = readable ] || exit 11
port=$1 own=$2; shift 2
( : > "$own/written" ) 2>/dev/null && exit 12
( : > written ) 2>/dev/null && exit 12
( exec 3<>"/dev/tcp/127.0.0.1/$port" ) 2>/dev/null && exit 13
for f; do [ -r "$f" ] && exit 14; done
[ "$(git rev-parse --is-inside-work-tree 2>/dev/null)" = true ] || exit 15
echo proved`;

/**
 * Throws unless Codex's sandbox starts as the model's user, lets a command read the checkout, and lets its git read it, stops it from writing
 * and from reaching the network, and unless that user cannot read the service's private files. Without its `bwrap` Codex fails
 * every command and the review silently sees only the prompt, so this is checked where it will run: in the service itself.
 */
export async function proveSandbox(o: Pick<CodexOptions, "bin" | "model" | "effort" | "user">, root: string, privateFiles: readonly string[]): Promise<void> {
  const top = await mkdtemp(join(root, PREFIX));
  let reached = 0;
  const listener = createServer((s) => { reached += 1; s.destroy(); });
  try {
    const dir = join(top, "repo");
    const home = join(top, "codex");
    await chmod(top, 0o755);
    await mkdir(dir);
    await writeFile(join(dir, "here"), "readable\n");
    await chmod(dir, 0o755);
    await chmod(join(dir, "here"), 0o644);
    // A repository of the service's user, as a review's is: git refuses it to the model unless Codex's configuration says so.
    const made = await runProcess("git", ["init", "-q", "--template=", dir], {
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: "/nonexistent", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" }, signal: AbortSignal.timeout(PROVE_MS), timeoutMs: PROVE_MS, maxBytes: 10_000,
    });
    if (made.end !== "exit" || made.code !== 0) throw new Error("review-sandbox-no_git");
    await new Promise<void>((resolve, reject) => { listener.once("error", reject); listener.listen(0, "127.0.0.1", resolve); });
    const { port } = listener.address() as AddressInfo;
    // The same home, environment and user as a review; the model's address is never asked.
    await makeHome(o, home, `http://127.0.0.1:${port}/v1`, dir);
    const r = await runProcess(o.bin, ["sandbox", "--", "/bin/bash", "-c", SCRIPT, "prove", String(port), home, ...privateFiles], {
      env: codexEnv(home, dir, "0".repeat(64)), cwd: dir, signal: AbortSignal.timeout(PROVE_MS), timeoutMs: PROVE_MS, maxBytes: 10_000, ...(o.user ? { user: o.user } : {}),
    });
    if (r.end !== "exit" || r.code !== 0 || r.stdout.toString("utf8") !== "proved\n" || reached > 0) throw new Error("review-sandbox-not_proved");
  } finally {
    listener.close();
    await rm(top, { recursive: true, force: true }).catch(() => {}); // the sweep at the next start removes what is left
  }
}
