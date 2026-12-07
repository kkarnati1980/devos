// M3.1-c1: the host launcher's entry point (`devos-sandboxd`, a root systemd service installed by part c2). It reads the
// catalogue the installer wrote, listens on its unix socket and logs one JSON line per run event.
import { readFileSync } from "node:fs";
import { Launcher, restartSweep, type LauncherLog } from "./launcher.js";
import { dockerCli, fileKeys, guardStdio, listenPrivate, sweepBindDirs, sweepKeyDirs, SWEEP_LISTING_OUTPUT } from "./host.js";
import { KEY_RUN_ROOT } from "./plan.js";

// Codex PR393-r3 (medium), design note "Logging never stops cleanup": before anything is logged, a failed log stream is
// made harmless, and every log write is best effort, so no logging failure (a throw or an EPIPE event) can end the
// process before every cleanup step ran.
guardStdio();
const CATALOGUE = "/root/.devos/sandbox/catalogue.json";
// Decision 1 (Codex PR376-r1): the one worker-facing socket, mounted into the worker only.
const SOCKET = "/run/devos-sandbox/sandbox.sock";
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
// failed launcher: it exits 1 after at most FLUSH_WAIT_MS, so systemd restarts it and retries cleanup. Residual: on Linux
// Node writes stdio pipes and sockets synchronously, so a journald that stops reading with a full buffer blocks the write
// itself, and no timer can run; the socket is then never published (fail closed), and only an operator stop (or a
// watchdog, if c2-b-ii's unit adds one) ends such a process. c2-b-ii's checklist names the mechanism.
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
const held: LauncherLog[] = [];
const swept = await restartSweep({ docker: dockerCli(), sweepDocker: dockerCli("docker", SWEEP_LISTING_OUTPUT), log: (e) => { held.push(e); } }).catch(() => null);
const keysFailed = sweepKeyDirs(KEY_RUN_ROOT);
const bindFailed = sweepBindDirs(SOCKET);
for (const e of held) log(e);
line({ event: "sandboxd-startup-sweep", removed: swept === null ? null : swept.removed.length, failed: swept === null ? null : swept.failed });
if (bindFailed > 0) line({ event: "sandboxd-bind-sweep-failed", count: bindFailed });
if (swept === null || swept.failed > 0) {
  await failStart("sweep");
}
if (keysFailed > 0) {
  await failStart("keys");
}
let catalogue: unknown = null;
try {
  catalogue = JSON.parse(readFileSync(CATALOGUE, "utf8"));
} catch {
  await failStart("catalogue");
}
let launcher!: Launcher;
try {
  // Pre-review c1-b (low): the key-file read is inside the try, so a catalogue of `null` is refused with the same line.
  const keyFile = (catalogue as { modelKeyFile?: unknown } | null)?.modelKeyFile;
  launcher = new Launcher({
    catalogue,
    docker: dockerCli(),
    sweepDocker: dockerCli("docker", SWEEP_LISTING_OUTPUT),
    keys: fileKeys(typeof keyFile === "string" ? keyFile : "", KEY_RUN_ROOT),
    log,
  });
} catch {
  await failStart("catalogue");
}
const server = launcher.server();
listenPrivate(server, SOCKET).then(() => {
  // Pre-review c1-b (low): once listening, a server error (an accept error such as EMFILE under a connection flood) is
  // logged and the launcher keeps serving, so the runs in flight still reach their cleanup. The connection cap is c2's.
  server.on("error", () => { line({ event: "sandboxd-server-error" }); });
  // AT9 (decision 8): the sweep runs once now and every 10 minutes while the launcher serves.
  launcher.startSweeps();
}, () => {
  void failStart("listen");
});
