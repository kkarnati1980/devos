// M3.1-b: the proxy container's entry point. Everything comes from the plan (`sandboxPlan`): DEVOS_RUN_ID,
// DEVOS_PROXY_TOKEN, DEVOS_EGRESS_HOSTS and the per-run key file bind-mounted read-only at KEY_FILE (decision 5).
import { readFileSync } from "node:fs";
import { MODEL_PORT, PROXY_PORT } from "./plan.js";
import { modelServer } from "./model-route.js";
import { connectServer, proxyConfig, type ProxyLog } from "./proxy.js";

const KEY_FILE = "/run/devos/model-key";
const cfg = proxyConfig(process.env, () => readFileSync(KEY_FILE, "utf8"));
if ("error" in cfg) {
  process.stderr.write(`${JSON.stringify({ event: "egress-proxy-start-failed", reason: cfg.error })}\n`);
  process.exit(1);
}
// The token is only needed by the listeners; it is removed from process.env (the container's own environment is set by the plan).
delete process.env.DEVOS_PROXY_TOKEN;
const log = (entry: ProxyLog): void => { process.stdout.write(`${JSON.stringify(entry)}\n`); };
const opts = { ...cfg, log };
// Pre-review b1b (low): an accept failure (EMFILE, ENFILE) logs one fixed line and the proxy keeps serving; a listen
// failure before the proxy is up still exits, so the launcher sees a proxy that never started. Same for both listeners.
function serve(server: import("node:http").Server, port: number): void {
  let listening = false;
  server.on("listening", () => { listening = true; });
  server.on("error", (err: NodeJS.ErrnoException) => {
    const code = typeof err.code === "string" && /^E[A-Z]{1,20}$/.test(err.code) ? err.code : "unknown";
    process.stderr.write(`${JSON.stringify({ event: listening ? "egress-proxy-accept-failed" : "egress-proxy-start-failed", reason: code })}\n`);
    if (!listening) process.exit(1);
  });
  server.listen(port, "0.0.0.0");
}
serve(connectServer(opts), PROXY_PORT);
// M3.1-b2: the model route listener (decision 5).
serve(modelServer(opts), MODEL_PORT);
