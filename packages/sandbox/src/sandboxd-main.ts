// M3.1-c1: the host launcher's entry point (`devos-sandboxd`, a root systemd service installed by part c2-b-ii). It reads
// the catalogue the installer wrote, listens on its unix socket and logs one JSON line per run event. The start-up itself
// is `startSandboxd` (sandboxd-start.ts), run here with the host's fixed paths, the catalogue being this build's own
// (c2-b-ii-a-1b-i-v, `hostPaths`).
import { guardStdio } from "./host.js";
import { hostPaths, startSandboxd } from "./sandboxd-start.js";

// Codex PR393-r3 (medium), design note "Logging never stops cleanup": before anything is logged, a failed log stream is
// made harmless, and every log write is best effort, so no logging failure (a throw or an EPIPE event) can end the
// process before every cleanup step ran.
guardStdio();
await startSandboxd(hostPaths(import.meta.url));
