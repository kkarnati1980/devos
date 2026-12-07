// M3.1-c1-b (docs/modules/M3.1.md, decisions 1 and 5; section "Part c split"): the launcher's host bindings, the two
// drivers behind c1-a's injected seams. `dockerCli` is the `DockerRun` that reaches the `docker` binary; `fileKeys` is the
// `RunKeys` that writes and removes each run's model-key copy. `sandboxd-main.ts` wires both into the `Launcher`.
import { spawn } from "node:child_process";
import { chmodSync, rmSync } from "node:fs";
import type { Server } from "node:net";
import type { DockerResult, DockerRun, RunKeys } from "./launcher.js";

const MAX_OUTPUT = 64 * 1024;
/** The model key is one short line; a larger source is refused rather than read (Codex PR376-r2). */
const MAX_KEY = 4096;

/** Decision 1: the launcher drives the host's own Docker daemon, nothing else. */
export const DOCKER_HOST = "unix:///var/run/docker.sock";
/** An empty CLI configuration directory: no saved context, credential helper or proxy setting from root's home is read. */
export const DOCKER_CONFIG_DIR = "/nonexistent/devos-sandbox-docker-config";

/**
 * The default driver: the `docker` binary with an argv array (no shell), a per-call timeout and capped output.
 * Design note "A timeout ends the call" (pre-review c1): the child runs in its own process group, and at the timeout the
 * whole group is killed and the call settles at once. Waiting for `close` instead would wait for any grandchild that still
 * holds the output pipe, so a timed-out call could outlive its limit.
 */
export function dockerCli(bin = "docker"): DockerRun {
  return (argv, timeoutMs) => new Promise((resolve) => {
    let settled = false;
    const settle = (r: DockerResult): void => { if (!settled) { settled = true; clearTimeout(t); resolve(r); } };
    const child = spawn(bin, argv, { stdio: ["ignore", "pipe", "ignore"], detached: true, // Design note "The driver names its daemon" (Codex PR387-r2, medium): the endpoint is fixed by DOCKER_HOST, which the
    // CLI uses ahead of any context, and DOCKER_CONFIG points at an empty location, so a saved remote context in root's
    // CLI configuration can never redirect a run's calls (and its proxy token) to another daemon.
    env: { PATH: "/usr/local/bin:/usr/bin:/bin", DOCKER_HOST, DOCKER_CONFIG: DOCKER_CONFIG_DIR } });
    // Codex PR376-r2 (low): the 64 KiB cap counts bytes, not decoded characters; the kept bytes are decoded once.
    const chunks: Buffer[] = [];
    let bytes = 0;
    const output = (): string => Buffer.concat(chunks).toString("utf8");
    child.stdout.on("data", (d: Buffer) => {
      if (bytes >= MAX_OUTPUT) return;
      const keep = d.subarray(0, MAX_OUTPUT - bytes);
      chunks.push(keep);
      bytes += keep.length;
    });
    child.stdout.on("error", () => undefined);
    const t = setTimeout(() => {
      try { if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL"); } catch { child.kill("SIGKILL"); }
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
  const dir = (runId: string): string => `${root}/${runId}`;
  return {
    async put(runId) {
      const { mkdir, chmod, open, rm } = await import("node:fs/promises");
      const { constants } = await import("node:fs");
      let key: Buffer | null = null;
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
        await mkdir(dir(runId), { mode: 0o711 });
        await chmod(dir(runId), 0o711); // the mode is exact whatever the umask
        const fh = await open(`${dir(runId)}/model-key`, "wx", 0o400);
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
        await rm(dir(runId), { recursive: true, force: true }).catch(() => undefined);
        throw e;
      } finally {
        key?.fill(0);
      }
    },
    async remove(runId) {
      const { rm } = await import("node:fs/promises");
      await rm(dir(runId), { recursive: true, force: true });
    },
  };
}

/**
 * Design note "The socket is born private" (Codex PR387-r1, medium; decision 1): the launcher's socket is bound with its
 * final mode, never tightened after a client could connect. The umask is set to the complement of `mode` for the bind and
 * restored once the server is listening (or the listen fails); the `chmod` after it only re-asserts the same mode. A stale
 * socket file is removed first. Any failure (the removal, the listen or the chmod) rejects, and a listening server is closed.
 */
export function listenPrivate(server: Server, socketPath: string, mode = 0o660): Promise<void> {
  return new Promise((resolve, reject) => {
    try { rmSync(socketPath, { force: true }); } catch (e) { reject(e); return; }
    const old = process.umask(~mode & 0o777);
    const failed = (e: unknown): void => { process.umask(old); reject(e); };
    server.once("error", failed);
    try {
      server.listen(socketPath, () => {
        process.umask(old);
        server.off("error", failed);
        try { chmodSync(socketPath, mode); resolve(); } catch (e) { server.close(); reject(e); }
      });
    } catch (e) {
      server.off("error", failed);
      failed(e);
    }
  });
}
