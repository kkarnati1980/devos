// M3.1-b: the proxy container's entry point. Everything comes from the plan (`sandboxPlan`): DEVOS_RUN_ID,
// DEVOS_PROXY_TOKEN, DEVOS_EGRESS_HOSTS and the per-run key file bind-mounted read-only at KEY_FILE (decision 5).
// Design note "The entry point is what the tests start" (Codex PR374-r1): all the work is `startProxy`, which the AT6
// entry-point case starts; this file only passes the container's constants. A start failure exits 1 before anything
// is left listening, so the launcher sees a proxy that never started.
import { MODEL_PORT, PROXY_PORT } from "./plan.js";
import { KEY_FILE, startProxy } from "./start-proxy.js";

const started = await startProxy({ env: process.env, keyFile: KEY_FILE, proxyPort: PROXY_PORT, modelPort: MODEL_PORT });
if ("error" in started) {
  process.stderr.write(`${JSON.stringify({ event: "egress-proxy-start-failed", reason: started.error })}\n`);
  process.exit(1);
}
