// M3.1-c1-b (docs/modules/M3.1.md, decisions 1 and 5; section "Part c split"): the launcher's host bindings, the two
// drivers behind c1-a's injected seams. `dockerCli` is the `DockerRun` that reaches the `docker` binary; `fileKeys` is the
// `RunKeys` that writes and removes each run's model-key copy. `sandboxd-main.ts` wires both into the `Launcher`.
import { spawn } from "node:child_process";
import { chmodSync, chownSync, lstatSync, mkdtempSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Server } from "node:net";
import type { DockerResult, DockerRun, RunKeys } from "./launcher.js";
import { SECRET_ENV_NAMES } from "./plan.js";
import { UUID as UUID_SHARED } from "./schema.js";
/** A private copy (the PR342-r2 convention): the check never uses a RegExp object another module holds. */
const UUID = new RegExp(UUID_SHARED.source);

const MAX_OUTPUT = 64 * 1024;
/**
 * The sweep's listings (design note "A sweep is one bounded pass that reaches every object"): 8 MiB holds about 129,000
 * 65-byte ids, so a labelled backlog is listed whole in practice; past that, the listing is read up to its last whole line.
 */
export const SWEEP_LISTING_OUTPUT = 8 * 1024 * 1024;
/** The model key is one short line; a larger source is refused rather than read (Codex PR376-r2). */
const MAX_KEY = 4096;

/** Decision 1: the launcher drives the host's own Docker daemon, nothing else. */
export const DOCKER_HOST = "unix:///var/run/docker.sock";
/** An empty CLI configuration directory: no saved context, credential helper or proxy setting from root's home is read. */
export const DOCKER_CONFIG_DIR = "/nonexistent/devos-sandbox-docker-config";

/**
 * The step's secret env, checked against an allow-list (pre-review c1-b v4, low): only the names the plan passes by name
 * (`SECRET_ENV_NAMES`), each with a string value without NUL. Any other name (`PATH`, a `DOCKER_` name, `LD_PRELOAD`,
 * `HOME`, …) or value refuses the whole call (null), so a bad map never runs a step and never steers the CLI.
 */
function secretEnv(env: Readonly<Record<string, string>> | undefined): Record<string, string> | null {
  if (env === undefined) return {};
  if (env === null || typeof env !== "object") return null;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (!(SECRET_ENV_NAMES as readonly string[]).includes(k) || typeof v !== "string" || v.includes("\0")) return null;
    out[k] = v;
  }
  return out;
}

/**
 * The default driver: the `docker` binary with an argv array (no shell), a per-call timeout and capped output.
 * Design note "A timeout ends the call" (pre-review c1): the child runs in its own process group, and at the timeout the
 * whole group is killed and the call settles at once. Waiting for `close` instead would wait for any grandchild that still
 * holds the output pipe, so a timed-out call could outlive its limit.
 *
 * `inGroup` (c2-b-ii-a-1b-ii, design note "Nothing the halt starts outlives it"): the CLI is spawned in the caller's own
 * process group instead of a detached group of its own, so a caller that runs in a group made for it (the installer's
 * halt sweep) can kill every Docker call with that group, even after this process has been killed and its timer is gone.
 * The per-call limit then kills the CLI process itself. The launcher keeps the default (detached, the group killed).
 */
export function dockerCli(bin = "docker", maxOutput = MAX_OUTPUT, opts: { inGroup?: boolean } = {}): DockerRun {
  const inGroup = opts.inGroup === true;
  // The sweep's listing driver takes a larger cap (SWEEP_LISTING_OUTPUT); any other value is the default 64 KiB.
  const cap = Number.isSafeInteger(maxOutput) && maxOutput > 0 && maxOutput <= SWEEP_LISTING_OUTPUT ? maxOutput : MAX_OUTPUT;
  return (argv, timeoutMs, secrets) => new Promise((resolve) => {
    let settled = false;
    let t: ReturnType<typeof setTimeout> | undefined;
    const settle = (r: DockerResult): void => { if (!settled) { settled = true; clearTimeout(t); resolve(r); } };
    const extra = secretEnv(secrets);
    if (extra === null) { settle({ code: null, stdout: "", timeout: false }); return; }
    // Design note "The driver names its daemon" (Codex PR387-r2, medium): the endpoint is fixed by DOCKER_HOST, which the
    // CLI uses ahead of any context, and DOCKER_CONFIG points at an empty location, so a saved remote context in root's
    // CLI configuration can never redirect a run's calls (and its proxy token) to another daemon. Design note "Secrets
    // reach Docker by name, never by value" (Codex PR387-r3, medium): the step's secret values travel in the child's
    // environment, which /proc shows to its owner only; the argv, which any local user can read, holds only their names.
    const child = spawn(bin, argv, { stdio: ["ignore", "pipe", "ignore"], detached: !inGroup,
      env: { ...extra, PATH: "/usr/local/bin:/usr/bin:/bin", DOCKER_HOST, DOCKER_CONFIG: DOCKER_CONFIG_DIR } });
    // Codex PR376-r2 (low): the 64 KiB cap counts bytes, not decoded characters; the kept bytes are decoded once.
    const chunks: Buffer[] = [];
    let bytes = 0;
    const output = (): string => Buffer.concat(chunks).toString("utf8");
    child.stdout.on("data", (d: Buffer) => {
      if (bytes >= cap) return;
      const keep = d.subarray(0, cap - bytes);
      chunks.push(keep);
      bytes += keep.length;
    });
    child.stdout.on("error", () => undefined);
    t = setTimeout(() => {
      if (inGroup) child.kill("SIGKILL");
      else { try { if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL"); } catch { child.kill("SIGKILL"); } }
      child.stdout.destroy();
      settle({ code: null, stdout: output(), timeout: true });
    }, timeoutMs);
    child.on("error", () => settle({ code: null, stdout: "", timeout: false }));
    child.on("close", (code) => settle({ code, stdout: output(), timeout: false }));
  });
}


/**
 * Decision 5: the per-run key copy at `<root>/<runId>/model-key`, owned 1000:1000 (the proxy's user) with mode 0400, in a
 * root-owned directory of mode 0711 (Codex PR376-r1): uid 1000 can reach the file but not list or change the directory.
 * The file is created exclusively, written and chowned through its own file descriptor, never by path, so nothing can
 * swap the entry in between. The run id is a checked uuid, so the path never leaves the root. The key is never logged.
 */
export function fileKeys(source: string, root: string, owner: { uid: number; gid: number } = { uid: 1000, gid: 1000 }): RunKeys {
  // Design note "Each host binding checks its own inputs" (Codex PR388-r2, medium): `fileKeys` is exported, so it does not
  // rely on the launcher's schema. A run id that is not a canonical uuid (a string matching `UUID` exactly) is refused
  // before any filesystem call, the failure clean-up included, so no id can name the key root or a path outside it.
  const dir = (runId: unknown): string => {
    if (typeof runId !== "string" || !UUID.test(runId)) throw new Error("fileKeys: the run id is not a uuid");
    return `${root}/${runId}`;
  };
  return {
    async put(runId) {
      const runDir = dir(runId); // checked before anything is read, created or removed
      const { mkdir, chmod, open, rm } = await import("node:fs/promises");
      const { constants } = await import("node:fs");
      let key: Buffer | null = null;
      let made = false;
      try {
        // Codex PR376-r2: the source must be a regular file of at most MAX_KEY bytes. It is opened without following a
        // link and without blocking (a FIFO or device opens at once), checked through its descriptor, and read bounded.
        const src = await open(source, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
          const st = await src.stat();
          if (!st.isFile() || st.size > MAX_KEY) throw new Error("fileKeys: the key source is not a regular file of at most 4 KiB");
          const buf = Buffer.alloc(MAX_KEY + 1);
          try {
            const { bytesRead } = await src.read(buf, 0, MAX_KEY + 1, 0);
            if (bytesRead > MAX_KEY) throw new Error("fileKeys: the key source is larger than 4 KiB");
            // Pre-review c1-b (nit): an empty source, or one that changed size since the stat, is refused, never copied in part.
            if (bytesRead === 0 || bytesRead !== st.size) throw new Error("fileKeys: the key source is empty or changed while read");
            key = Buffer.from(buf.subarray(0, bytesRead));
          } finally {
            buf.fill(0); // zeroed on every path, a throwing read included
          }
        } finally {
          await src.close();
        }
        await mkdir(runDir, { mode: 0o711 });
        made = true;
        await chmod(runDir, 0o711); // the mode is exact whatever the umask
        const fh = await open(`${runDir}/model-key`, "wx", 0o400);
        try {
          await fh.writeFile(key);
          // Codex PR387-r2 (medium): the creation mode is masked by the umask, so the final mode is set on the descriptor.
          await fh.chmod(0o400);
          await fh.chown(owner.uid, owner.gid);
        } finally {
          await fh.close();
        }
      } catch (e) {
        // A copy that fails half-way removes what it wrote (pre-review c1); the launcher's cleanup removes it again.
        // Pre-review PR388 r3 (low): only a directory this call created is removed, so a repeated put or a bad source
        // never deletes another copy's directory.
        if (made) await rm(runDir, { recursive: true, force: true }).catch(() => undefined);
        throw e;
      } finally {
        key?.fill(0);
      }
    },
    async remove(runId) {
      const runDir = dir(runId);
      const { rm } = await import("node:fs/promises");
      await rm(runDir, { recursive: true, force: true });
    },
  };
}

/**
 * Design note "Bind in private, publish by rename" (Codex PR387-r3, medium; replaces "The socket is born private"; decision
 * 1): no client can reach the launcher's socket before it is published with its final mode, whatever the umask or a default
 * ACL on the public directory (the guarantee covers the time before publish; see the last sentence for after). The socket is bound inside a fresh directory the launcher creates next to the public path, with mode 0700
 * (`chmod` re-asserts it; with no group or other bits, an inherited ACL mask grants nobody else anything, so only root can
 * traverse it). Its group is set to the public directory's group (the `devos-sandbox` group the installer gives it) and its
 * mode is set there, and only then is it renamed onto the public path, which is atomic and replaces a
 * stale socket. The private directory is removed after the rename, and on any failure (mkdir, listen, chmod, rename),
 * which rejects and closes a listening server. The umask is never touched (it is process-wide). An ACL that the public
 * directory hands to a new file is the directory's configuration, which the installer sets (part c2: no default ACL; its
 * start-up also sweeps a `.sandboxd-bind-*` directory left by a kill mid-bind).
 */
export function listenPrivate(server: Server, socketPath: string, mode = 0o660): Promise<void> {
  return new Promise((resolve, reject) => {
    // Codex PR388-r1 (low): the private directory is removed on every failure, a failed chmod of it included.
    let priv: string;
    try { priv = mkdtempSync(join(dirname(socketPath), ".sandboxd-bind-")); } catch (e) { reject(e); return; }
    const inner = join(priv, "sock");
    const drop = (): void => { try { rmSync(priv, { recursive: true, force: true }); } catch { /* best effort */ } };
    // Codex PR388-r1 (medium): the socket's group is the public directory's, set explicitly, never inherited (the 0700
    // chmod clears the private directory's setgid bit). It is read before the bind.
    let group: number;
    try {
      chmodSync(priv, 0o700);
      group = statSync(dirname(socketPath)).gid;
    } catch (e) { drop(); reject(e); return; }
    const failed = (e: unknown): void => { drop(); reject(e); };
    server.once("error", failed);
    try {
      server.listen(inner, () => {
        server.off("error", failed);
        try {
          chownSync(inner, -1, group); // -1: the owner stays the launcher
          chmodSync(inner, mode);
          renameSync(inner, socketPath);
        } catch (e) { server.close(); failed(e); return; }
        drop();
        resolve();
      });
    } catch (e) {
      server.off("error", failed);
      failed(e);
    }
  });
}

/**
 * DEVOS-290 c2-b (c1-b v4 pre-review, nit): a kill between `mkdtemp` and the rename in `listenPrivate` leaves a private
 * `.sandboxd-bind-*` directory beside the socket. At start-up, before `listenPrivate`, every such entry that is a real
 * directory (`lstat`, so a symlink is never followed) is removed; nothing else in the directory is touched. Returns the
 * number of entries it could not remove (the directory itself unreadable counts as one; a missing one is nothing to sweep).
 */
export function sweepBindDirs(socketPath: string): number {
  const dir = dirname(socketPath);
  let names: string[];
  // Pre-review of PR393-r2 (low): a missing directory (a first start) is nothing to sweep, as in `sweepKeyDirs`.
  try { names = readdirSync(dir); } catch (e) { return (e as { code?: unknown }).code === "ENOENT" ? 0 : 1; }
  let failed = 0;
  for (const n of names) {
    if (!n.startsWith(".sandboxd-bind-")) continue;
    const p = join(dir, n);
    try {
      if (!lstatSync(p).isDirectory()) continue;
      rmSync(p, { recursive: true, force: true });
    } catch { failed += 1; }
  }
  return failed;
}

/**
 * DEVOS-290 c2-b (pre-review, medium; design note "A restart leaves no orphan"): a launcher killed during a run leaves
 * that run's key copy under the key root, and the new process holds no run to remove it. At start-up, before the socket
 * listens, every entry of the key root whose name is a run id (a uuid) and that is a real directory (`lstat`, so a
 * symlink is never followed) is removed with its contents; nothing else is touched. Returns the number of entries it
 * could not remove (an unreadable key root counts as one; a missing one is nothing to sweep).
 */
export function sweepKeyDirs(keyRoot: string): number {
  let names: string[];
  try { names = readdirSync(keyRoot); } catch (e) { return (e as { code?: unknown }).code === "ENOENT" ? 0 : 1; }
  let failed = 0;
  for (const n of names) {
    if (!UUID.test(n)) continue;
    const p = join(keyRoot, n);
    try {
      if (!lstatSync(p).isDirectory()) continue;
      rmSync(p, { recursive: true, force: true });
    } catch { failed += 1; }
  }
  return failed;
}

/**
 * DEVOS-290 c2-b, design note "Logging never stops cleanup" (Codex PR393-r3, medium): a log stream that fails (a closed
 * stdout pipe answers EPIPE as an `error` event, which Node turns into an uncaught exception) must never end the process
 * before every cleanup step has run. Each stream gets an `error` listener that drops the error, so a failed sink only
 * loses log lines; the start is still judged by the cleanup results, never by whether its lines could be written.
 */
export function guardStdio(streams: readonly NodeJS.WritableStream[] = [process.stdout, process.stderr]): void {
  for (const s of streams) s.on("error", () => { /* a failed log sink loses lines, never the cleanup */ });
}
