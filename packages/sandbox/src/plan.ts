// M3.1-a (docs/modules/M3.1.md, decisions 2, 5, 6 and 7): the Docker argv for one run. Argv arrays only (no shell),
// built from the validated request and the catalogue. The launcher (part c) runs them in order and always runs
// `cleanup`, whatever happened.
import { SandboxError } from "./errors.js";
import { effectiveLimits, parseRequest, readCatalogue, type Catalogue, type StartRequest } from "./schema.js";

export const EGRESS_BRIDGE = "devos-sb-egress";
export const PROXY_ALIAS = "egress";
export const PROXY_PORT = 3128;
export const MODEL_PORT = 8080;
/** Decision 5: the launcher copies the vault key per run to `<KEY_RUN_ROOT>/<runId>/model-key` (1000:1000, 0400). */
export const KEY_RUN_ROOT = "/run/devos-sandbox/keys";
/** The proxy token: 32 random bytes, base64url (the launcher makes it; part c). */
export const TOKEN = /^[A-Za-z0-9_-]{43}$/;
/** Decision 6: the only env names a sandbox may carry. */
export const SANDBOX_ENV = ["HOME", "PATH", "TMPDIR", "HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "ANTHROPIC_BASE_URL", "DEVOS_RUN_ID"] as const;
/** The proxy's resource limits (small and fixed: it only relays). */
const PROXY_LIMITS = { memoryMb: 256, cpus: "0.5", pids: 128 };

export interface SandboxPlan {
  names: { network: string; proxy: string; sandbox: string };
  /** In order: the run's internal network, the proxy (create, attach to the egress bridge, start), the sandbox (create). */
  steps: string[][];
  /** Always run, in order, after the run ends for any reason. Each step tolerates a missing object (`rm -f`, `network rm -f`); part c also ignores a non-zero exit of a cleanup step. */
  cleanup: string[][];
}

const labels = (runId: string): string[] => ["--label", "io.devos.sandbox=1", "--label", `io.devos.sandbox.run=${runId}`];
const hardening = (memoryMb: number, cpus: string, pids: number): string[] => [
  "--user", "1000:1000", "--read-only", "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
  "--pids-limit", String(pids), "--memory", `${memoryMb}m`, "--memory-swap", `${memoryMb}m`, "--cpus", cpus,
];

/** Decision 6: the sandbox's whole env. The token is inside the proxy URLs only, never on its own. */
export function sandboxEnv(runId: string, token: string): Record<(typeof SANDBOX_ENV)[number], string> {
  const proxy = `http://run:${token}@${PROXY_ALIAS}:${PROXY_PORT}`;
  return {
    HOME: "/tmp",
    PATH: "/usr/local/bin:/usr/bin:/bin",
    TMPDIR: "/tmp",
    HTTPS_PROXY: proxy,
    HTTP_PROXY: proxy,
    NO_PROXY: PROXY_ALIAS,
    ANTHROPIC_BASE_URL: `http://${PROXY_ALIAS}:${MODEL_PORT}/anthropic/${token}`,
    DEVOS_RUN_ID: runId,
  };
}

export function sandboxPlan(req: StartRequest, cat: Catalogue, token: string): SandboxPlan {
  if (typeof token !== "string" || !TOKEN.test(token)) throw new SandboxError("bad_plan", "the proxy token must be 32 bytes of base64url");
  // Pre-review: the types are compile-time only, so the request and the catalogue are re-validated at the argv boundary
  // (a raw or merged object from the caller never reaches a --mount string or a name).
  const parsed = parseRequest(req);
  if (parsed.op !== "start") throw new SandboxError("bad_plan", "only a start request has a plan");
  req = parsed;
  cat = readCatalogue(cat);
  const lim = effectiveLimits(req, cat);
  const id = req.runId;
  const names = { network: `devos-sb-${id}`, proxy: `devos-sb-${id}-egress`, sandbox: `devos-sb-${id}-run` };
  const env = sandboxEnv(id, token);
  const steps: string[][] = [
    ["network", "create", "--internal", ...labels(id), names.network],
    [
      "create", "--name", names.proxy, ...labels(id), "--network", names.network, "--network-alias", PROXY_ALIAS,
      ...hardening(PROXY_LIMITS.memoryMb, PROXY_LIMITS.cpus, PROXY_LIMITS.pids),
      "-e", `DEVOS_RUN_ID=${id}`, "-e", `DEVOS_PROXY_TOKEN=${token}`, "-e", `DEVOS_EGRESS_HOSTS=${cat.hosts[req.role].join(",")}`,
      "--mount", `type=bind,source=${KEY_RUN_ROOT}/${id}/model-key,target=/run/devos/model-key,readonly`,
      cat.proxyImage,
    ],
    ["network", "connect", EGRESS_BRIDGE, names.proxy],
    ["start", names.proxy],
    [
      "create", "--name", names.sandbox, ...labels(id), "--network", names.network,
      ...hardening(lim.memoryMb, String(lim.cpus), lim.pids),
      "--tmpfs", "/tmp:rw,noexec,nosuid,size=512m",
      "--mount", `type=bind,source=${cat.worktreeRoot}/${req.worktree},target=/work`, "--workdir", "/work",
      ...SANDBOX_ENV.flatMap((k) => ["-e", `${k}=${env[k]}`]),
      cat.images[req.role],
    ],
  ];
  const cleanup = [["rm", "-f", names.sandbox], ["rm", "-f", names.proxy], ["network", "rm", "-f", names.network]];
  return { names, steps, cleanup };
}
