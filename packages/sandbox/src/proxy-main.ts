// M3.1-b: the proxy container's entry point. Everything comes from the plan (`sandboxPlan`): DEVOS_RUN_ID,
// DEVOS_PROXY_TOKEN, DEVOS_EGRESS_HOSTS and the per-run key file bind-mounted read-only at KEY_FILE (decision 5).
import { readFileSync } from "node:fs";
import { canonicalHost } from "./egress.js";
import { MODEL_PORT, PROXY_PORT, TOKEN } from "./plan.js";
import { UUID } from "./schema.js";
import { connectServer, modelServer, type ProxyLog } from "./proxy.js";

export const KEY_FILE = "/run/devos/model-key";

function fail(reason: string): never {
  process.stderr.write(`${JSON.stringify({ event: "egress-proxy-start-failed", reason })}\n`);
  process.exit(1);
}

const runId = process.env.DEVOS_RUN_ID ?? "";
const token = process.env.DEVOS_PROXY_TOKEN ?? "";
if (!new RegExp(UUID.source).test(runId)) fail("run id");
if (!new RegExp(TOKEN.source).test(token)) fail("token");
const hosts = (process.env.DEVOS_EGRESS_HOSTS ?? "").split(",").filter((h) => h !== "");
if (hosts.some((h) => canonicalHost(h) !== h)) fail("hosts");
let modelKey = "";
try {
  modelKey = readFileSync(KEY_FILE, "utf8").trim();
} catch {
  fail("key file unreadable");
}
if (modelKey === "" || /[\r\n]/.test(modelKey)) fail("key file content");
// The token is only needed by the listeners; drop it from the environment the process keeps.
delete process.env.DEVOS_PROXY_TOKEN;
const log = (entry: ProxyLog): void => { process.stdout.write(`${JSON.stringify(entry)}\n`); };
const opts = { runId, token, hosts, modelKey, log };
connectServer(opts).listen(PROXY_PORT, "0.0.0.0");
modelServer(opts).listen(MODEL_PORT, "0.0.0.0");
