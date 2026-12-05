// M3.1-b: the proxy container's entry point. Everything comes from the plan (`sandboxPlan`): DEVOS_RUN_ID,
// DEVOS_PROXY_TOKEN, DEVOS_EGRESS_HOSTS and the per-run key file bind-mounted read-only at KEY_FILE (decision 5).
import { readFileSync } from "node:fs";
import { MODEL_PORT, PROXY_PORT } from "./plan.js";
import { connectServer, modelServer, proxyConfig, type ProxyLog } from "./proxy.js";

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
connectServer(opts).listen(PROXY_PORT, "0.0.0.0");
modelServer(opts).listen(MODEL_PORT, "0.0.0.0");
