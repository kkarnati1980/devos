// M3.1-c1/c2-b: the host launcher's start-up (`devos-sandboxd`), run by `sandboxd-main.ts` with the host's paths. It is a
// function of its paths only so that c2-b-ii's real entry-point start (sandbox-host.test.mjs) runs exactly this code
// against a temporary directory and a fake `docker`; the service never takes a path from its environment.
import { chmodSync, chownSync, lstatSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { Launcher, restartSweep, type LauncherLog } from "./launcher.js";
import { dockerCli, fileKeys, hostWorktree, listenPrivate, sweepBindDirs, sweepKeyDirs, SWEEP_LISTING_OUTPUT } from "./host.js";
import { KEY_RUN_ROOT } from "./plan.js";

/** The paths the start-up uses. `docker` is the CLI the driver runs (the host's is `docker`, found on the driver's fixed PATH). */
export interface SandboxdPaths { catalogue: string; socket: string; workerSocket: string; keyRoot: string; docker: string }
/**
 * c2-b-ii-a-1b-i-v, design note "A start is proved to run the files it installs, and boot runs only the last proved build"
 * (M3.1, PR434-r3): an installed entry point's real path, `/root/.devos/sandbox/builds/<build>/app/dist/sandboxd-main.js`.
 */
export const BUILD_MAIN = /^\/root\/\.devos\/sandbox\/builds\/(i-[0-9]{14}-[0-9a-f]{8})\/app\/dist\/sandboxd-main\.js$/;
/**
 * The host's paths for the entry point at `mainUrl` (sandboxd-main's own `import.meta.url`). Decision 1 (Codex PR376-r1):
 * the launcher's fixed socket. `workerSocket` is the one the worker's container reaches (c2-b-ii-b, design note "The worker
 * mounts a directory of its own": its directory is mounted into the worker and the API only, and holds no key). The catalogue is the one in the entry point's own build
 * directory, so each started launcher reads the catalogue its installer checked with that build's package, never another
 * build's (a `current` link that moves while it runs changes nothing). An entry point anywhere else has no catalogue: the
 * path is empty, which no read finds, so the start still runs every cleanup and then fails `catalogue`.
 * Codex PR437-r1 (1): the real path is resolved here (`realpath`), never taken from node's own resolution of the main
 * module, which a manager-wide `NODE_OPTIONS=--preserve-symlinks-main` (systemd `DefaultEnvironment=`) would leave at the
 * unit's `current/...` path. `realpath` is a parameter only for the test.
 */
export function hostPaths(mainUrl: string, realpath: (p: string) => string = realpathSync): Readonly<SandboxdPaths> {
  let build: string | undefined;
  try {
    build = BUILD_MAIN.exec(realpath(fileURLToPath(mainUrl)))?.[1];
  } catch {
    build = undefined;
  }
  return Object.freeze({
    catalogue: build === undefined ? "" : `/root/.devos/sandbox/builds/${build}/catalogue.json`,
    socket: "/run/devos-sandbox/sandbox.sock",
    workerSocket: "/var/lib/devos-sandbox/worker/sandbox.sock",
    keyRoot: KEY_RUN_ROOT,
    docker: "docker",
  });
}
// DEVOS-290 c2-b, design note "Restart cleanup needs nothing and reaches everything" (Codex PR391-r2, PR391-r4; decision
// 8's "launcher restart"). The new process holds no run, so nothing of the previous process may survive into serving: an
// orphan sandbox would have no wall-clock timer, and it would not hold a slot, so the worker could start the full cap
// beside it. So the cleanup comes first, before the catalogue is even read (a missing or broken catalogue never keeps an
// orphan running), in order:
// 1. the restart sweep removes every labelled container and network, whatever its age, trying every object (no time
//    share: a failing object never stops the ones after it). Docker objects go first, so a key or bind problem never
//    keeps the previous process's sandboxes running;
// 2. the previous process's per-run key copies are removed (after the containers that mounted them);
// 3. leftover private bind directories of a killed start-up are removed (log only: they hold no secret and no slot).
// Only then is the catalogue read. A cleanup that is not complete (any `sweep-failed`, a cut listing, a key directory
// left) fails the start closed with a fixed line, so the launcher never serves beside an orphan. The unit restarts it,
// and every restart tries every object again (c2-b-ii: `Restart=always`, no start limit).
// Codex PR393-r1 (low): a failed start exits only after stdout and stderr have flushed, so the operator always sees which
// object blocks the start (exit waits for the write callbacks, so no line is lost wherever a stream is asynchronous).
// Every caller then waits on a promise that never settles, so nothing after a failed step runs; the pending writes keep
// the process alive until `exit(1)`.
// Codex PR393-r2 (low): the flush wait is bounded. Where stdio is asynchronous, a stream that never drains cannot hold a
// failed launcher: it exits 1 after at most FLUSH_WAIT_MS, so systemd restarts it and retries cleanup. Node documents
// stdio pipes and sockets as asynchronous on POSIX (files and TTYs can be synchronous), so under systemd (journald's
// socket) the timer always runs. Residual: where stdout is a file or a TTY, a write that blocks also blocks the timer;
// the socket is then never published (fail closed), and the operator stops the unit (c2-b-ii decision B, PR395-r1 low).
const FLUSH_WAIT_MS = 5_000;
const failStart = (reason: string): Promise<never> => {
  setTimeout(() => process.exit(1), FLUSH_WAIT_MS);
  try {
    process.stderr.write(`${JSON.stringify({ event: "sandboxd-start-failed", reason })}\n`, () => {
      try { process.stdout.write("", () => process.exit(1)); } catch { process.exit(1); }
    });
  } catch { process.exit(1); }
  return new Promise<never>(() => {});
};
const line = (e: Record<string, unknown>): void => { try { process.stderr.write(`${JSON.stringify(e)}\n`); } catch { /* best effort */ } };
const log = (e: LauncherLog): void => { try { process.stdout.write(`${JSON.stringify(e)}\n`); } catch { /* best effort */ } };
// Codex PR393-r2 (medium), design note "Every cleanup runs, then the start is judged": each cleanup step runs whatever
// the steps before it returned, and only then does a failure fail the start. So a network that cannot be removed never
// leaves key copies on disk (decision 5). Removing a key copy is always safe: it only takes the key off disk; an orphan
// proxy that still holds it open keeps no slot, and the start fails closed anyway while the Docker sweep is incomplete.
// Pre-review of the #393 replacement (low): Linux writes stdio pipes synchronously, so a log sink that stops reading
// would block a write. The restart sweep's lines are therefore held in memory and written only after the key and bind
// sweeps ran, so no blocked write can keep a key copy on disk.
/**
 * Pre-review 1 of c2-b-ii-a (high): the key root is made at every start (`/run` is tmpfs and `RuntimeDirectory` makes only
 * its parent), owned by the launcher, mode exactly 0711: no group bits, and `chmod` clears the setgid bit a directory
 * made under the 2750 parent inherits. A key root that is not a real directory of this uid fails the start (`keys`).
 */
export function ensureKeyRoot(keyRoot: string): boolean {
  return ensureDir(keyRoot, 0o711);
}
/** Makes `dir` if it is missing (never its parent), proves it a real directory of this uid, and sets its mode exactly. */
function ensureDir(dir: string, mode: number): boolean {
  try {
    try { mkdirSync(dir, { mode: 0o700 }); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") return false; }
    const st = lstatSync(dir);
    if (!st.isDirectory() || st.uid !== process.getuid?.()) return false;
    chmodSync(dir, mode);
    return (lstatSync(dir).mode & 0o7777) === mode;
  } catch { return false; }
}
/**
 * c2-b-ii-b (AT16z), design note "The worker mounts a directory of its own" (M3.1): the directory mounted into the worker's
 * container is on disk and is never removed, so the mount follows every launcher start, stop and reboot (a mount holds the
 * directory itself, and systemd makes `/run/devos-sandbox` anew at every start). Its parent is 0700, so on the host only
 * root reaches the socket; chmod also clears the mask of an inherited ACL. The directory itself is 0755 and the socket
 * 0666, because inside the container the mount is the access control and no host group id has to reach the worker. The
 * parent is set first. A directory Docker made before the first start (0755, root) is taken over in place, never replaced.
 */
export function ensureWorkerDir(workerSocket: string): boolean {
  const dir = dirname(workerSocket);
  return ensureDir(dirname(dir), 0o700) && ensureDir(dir, 0o755);
}
/** The user of every sandbox (plan.ts `--user`) and of the DevOS containers, which write the checkouts. */
const SANDBOX_UID = 1000;
/**
 * c2-b-ii-d (AT16za), design note "The launcher makes the worktree root" (M3.1): the catalogue's `worktreeRoot`, which the
 * API's container mounts. It belongs to the sandbox's user and is 0700, so on the host only root and that user read a
 * project's code. One that Docker made before the first start (0755, root's) is taken over in place, because a mount holds
 * the directory itself. A link, a file or another account's directory in its place is refused, and what it holds is never
 * touched here. Only a test runs this as another user than root; then the directory stays that user's.
 */
export function ensureWorktreeRoot(root: string): boolean {
  try {
    const me = process.getuid?.();
    const owner = me === 0 ? SANDBOX_UID : me;
    if (owner === undefined) return false;
    mkdirSync(root, { recursive: true, mode: 0o700 });
    const st = lstatSync(root);
    if (!st.isDirectory() || (st.uid !== me && st.uid !== owner)) return false;
    if (me === 0) chownSync(root, owner, owner);
    chmodSync(root, 0o700);
    const now = lstatSync(root);
    return now.isDirectory() && now.uid === owner && (now.mode & 0o7777) === 0o700;
  } catch { return false; }
}
/** Runs the start-up: every cleanup, then the judged start, then the catalogue, then listen (see the notes above). */
export async function startSandboxd(paths: SandboxdPaths): Promise<void> {
  const held: LauncherLog[] = [];
  const swept = await restartSweep({ docker: dockerCli(paths.docker), sweepDocker: dockerCli(paths.docker, SWEEP_LISTING_OUTPUT), log: (e) => { held.push(e); } }).catch(() => null);
  // Codex PR426-r1 (3), design note "Nothing is acted on until it is proved": the key root is proved a real directory of
  // this uid (lstat, never followed) before anything under it is removed; a symlinked or foreign root is never swept, and
  // the start fails `keys`.
  const keyRootOk = ensureKeyRoot(paths.keyRoot);
  const keysFailed = keyRootOk ? sweepKeyDirs(paths.keyRoot) : 1;
  // c2-b-ii-b: the worker's directory is proved before anything in it is swept, as the key root is.
  const workerDirOk = ensureWorkerDir(paths.workerSocket);
  const bindFailed = sweepBindDirs(paths.socket);
  const workerBindFailed = workerDirOk ? sweepBindDirs(paths.workerSocket) : 0;
  for (const e of held) log(e);
  line({ event: "sandboxd-startup-sweep", removed: swept === null ? null : swept.removed.length, failed: swept === null ? null : swept.failed });
  if (bindFailed + workerBindFailed > 0) line({ event: "sandboxd-bind-sweep-failed", count: bindFailed + workerBindFailed });
  if (swept === null || swept.failed > 0) {
    await failStart("sweep");
  }
  if (keysFailed > 0 || !keyRootOk) {
    await failStart("keys");
  }
  if (!workerDirOk) {
    await failStart("worker-dir");
  }
  let catalogue: unknown = null;
  try {
    catalogue = JSON.parse(readFileSync(paths.catalogue, "utf8"));
  } catch {
    await failStart("catalogue");
  }
  let launcher!: Launcher;
  try {
    // Pre-review c1-b (low): the key-file read is inside the try, so a catalogue of `null` is refused with the same line.
    const keyFile = (catalogue as { modelKeyFile?: unknown } | null)?.modelKeyFile;
    const root = (catalogue as { worktreeRoot?: unknown } | null)?.worktreeRoot;
    launcher = new Launcher({
      catalogue,
      worktree: hostWorktree(typeof root === "string" ? root : ""),
      docker: dockerCli(paths.docker),
      sweepDocker: dockerCli(paths.docker, SWEEP_LISTING_OUTPUT),
      keys: fileKeys(typeof keyFile === "string" ? keyFile : "", paths.keyRoot),
      log,
    });
  } catch {
    await failStart("catalogue");
  }
  // c2-b-ii-d: a launcher that serves has a folder its callers can write to. The Launcher has checked the catalogue.
  if (!ensureWorktreeRoot((catalogue as { worktreeRoot: string }).worktreeRoot)) {
    await failStart("worktree-root");
  }
  // c2-b-ii-b: the worker's socket is published first, so the launcher's own socket, the one the installer and the server
  // check (c4) prove, is only there once the worker's is. Each server has its own connection cap, so a worker that fills
  // its places never keeps the host's checks out; runs are capped by the one launcher behind both.
  const workerServer = launcher.server();
  try {
    await listenPrivate(workerServer, paths.workerSocket, 0o666);
  } catch {
    await failStart("listen");
  }
  workerServer.on("error", () => { line({ event: "sandboxd-server-error" }); });
  const server = launcher.server();
  listenPrivate(server, paths.socket).then(() => {
    // Pre-review c1-b (low): once listening, a server error (an accept error such as EMFILE under a connection flood) is
    // logged and the launcher keeps serving, so the runs in flight still reach their cleanup. The connection cap is c2's.
    server.on("error", () => { line({ event: "sandboxd-server-error" }); });
    // AT9 (decision 8): the sweep runs once now and every 10 minutes while the launcher serves.
    launcher.startSweeps();
  }, () => {
    workerServer.close();
    void failStart("listen");
  });
}
