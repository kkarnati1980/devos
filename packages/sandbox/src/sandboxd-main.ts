// M3.1-c1: the host launcher's entry point (`devos-sandboxd`, a root systemd service installed by part c2). It reads the
// catalogue the installer wrote, listens on its unix socket and logs one JSON line per run event.
import { readFileSync, rmSync, chmodSync } from "node:fs";
import { Launcher } from "./launcher.js";
import { dockerCli, fileKeys } from "./host.js";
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
const keyFile = (catalogue as { modelKeyFile?: unknown }).modelKeyFile;
let launcher: Launcher;
try {
  launcher = new Launcher({
    catalogue,
    docker: dockerCli(),
    keys: fileKeys(typeof keyFile === "string" ? keyFile : "", KEY_RUN_ROOT),
    log: (e) => { process.stdout.write(`${JSON.stringify(e)}\n`); },
  });
} catch {
  process.stderr.write(`${JSON.stringify({ event: "sandboxd-start-failed", reason: "catalogue" })}\n`);
  process.exit(1);
}
rmSync(SOCKET, { force: true });
const server = launcher.server();
server.on("error", () => {
  process.stderr.write(`${JSON.stringify({ event: "sandboxd-start-failed", reason: "listen" })}\n`);
  process.exit(1);
});
server.listen(SOCKET, () => chmodSync(SOCKET, 0o660));
