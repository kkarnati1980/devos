// M3.1-c1: the host launcher's entry point (`devos-sandboxd`, a root systemd service installed by part c2). It reads the
// catalogue the installer wrote, listens on its unix socket and logs one JSON line per run event.
import { readFileSync } from "node:fs";
import { Launcher } from "./launcher.js";
import { dockerCli, fileKeys, listenPrivate, sweepBindDirs, sweepKeyDirs, SWEEP_LISTING_OUTPUT } from "./host.js";
import { KEY_RUN_ROOT } from "./plan.js";

const CATALOGUE = "/root/.devos/sandbox/catalogue.json";
// Decision 1 (Codex PR376-r1): the one worker-facing socket, mounted into the worker only.
const SOCKET = "/run/devos-sandbox/sandbox.sock";
let catalogue: unknown;
try {
  catalogue = JSON.parse(readFileSync(CATALOGUE, "utf8"));
} catch {
  process.stderr.write(`${JSON.stringify({ event: "sandboxd-start-failed", reason: "catalogue" })}\n`);
  process.exit(1);
}
let launcher: Launcher;
try {
  // Pre-review c1-b (low): the key-file read is inside the try, so a catalogue of `null` is refused with the same line.
  const keyFile = (catalogue as { modelKeyFile?: unknown } | null)?.modelKeyFile;
  launcher = new Launcher({
    catalogue,
    docker: dockerCli(),
    sweepDocker: dockerCli("docker", SWEEP_LISTING_OUTPUT),
    keys: fileKeys(typeof keyFile === "string" ? keyFile : "", KEY_RUN_ROOT),
    log: (e) => { process.stdout.write(`${JSON.stringify(e)}\n`); },
  });
} catch {
  process.stderr.write(`${JSON.stringify({ event: "sandboxd-start-failed", reason: "catalogue" })}\n`);
  process.exit(1);
}
const server = launcher.server();
const line = (e: Record<string, unknown>): void => { process.stderr.write(`${JSON.stringify(e)}\n`); };
// DEVOS-290 c2-b: before the socket listens, leftover private bind directories of a killed start-up and the previous
// process's key copies are removed, and the
// start-up sweep removes every labelled container and network of the previous process, whatever its age (decision 8's
// "launcher restart"; design note "A restart leaves no orphan"). A key copy that cannot be removed fails the start
// closed (below); a bind directory or Docker object that cannot be removed is logged, and the periodic sweep removes such
// objects once they age out.
const bindFailed = sweepBindDirs(SOCKET);
if (bindFailed > 0) line({ event: "sandboxd-bind-sweep-failed", count: bindFailed });
// Pre-review c2-b-i (medium): the previous process's key copies go too, so no key outlives a launcher restart. Codex
// PR391-r1 (medium): a key copy that cannot be removed fails the start closed (systemd restarts the unit, which retries
// the sweep), because no later sweep of this process would know that run (design note "A restart leaves no orphan").
if (sweepKeyDirs(KEY_RUN_ROOT) > 0) {
  process.stderr.write(`${JSON.stringify({ event: "sandboxd-start-failed", reason: "keys" })}\n`);
  process.exit(1);
}
try {
  const r = await launcher.startupSweep();
  line({ event: "sandboxd-startup-sweep", removed: r.removed.length, failed: r.failed });
} catch {
  line({ event: "sandboxd-startup-sweep", removed: 0, failed: 1 });
}
// Codex PR387-r1 and r3 (medium): the socket is bound in a private directory, given mode 0660 and only then renamed onto
// SOCKET (design note "Bind in private, publish by rename"). A failed start-up (the private directory, the listen, the
// chmod or the rename) exits 1 with the fixed line.
listenPrivate(server, SOCKET).then(() => {
  // Pre-review c1-b (low): once listening, a server error (an accept error such as EMFILE under a connection flood) is
  // logged and the launcher keeps serving, so the runs in flight still reach their cleanup. The connection cap is c2's.
  server.on("error", () => { process.stderr.write(`${JSON.stringify({ event: "sandboxd-server-error" })}\n`); });
  // AT9 (decision 8): the sweep runs once now and every 10 minutes while the launcher serves.
  launcher.startSweeps();
}, () => {
  process.stderr.write(`${JSON.stringify({ event: "sandboxd-start-failed", reason: "listen" })}\n`);
  process.exit(1);
});
