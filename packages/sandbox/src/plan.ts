// M3.1-a2 (DEVOS-263, docs/modules/M3.1.md, decisions 2, 5, 6 and 7): the Docker argv for one run. Argv arrays only (no shell),
// built from the validated request and the catalogue. The launcher (part c) runs them in order and always runs
// `cleanup`, whatever happened.
import { types } from "node:util";
import { SandboxError } from "./errors.js";
import { effectiveLimits, parseRequest, readCatalogue, type Catalogue, type StartRequest } from "./schema.js";

export const EGRESS_BRIDGE = "devos-sb-egress";
/** The Docker names of one run's objects: the plan makes them, and the client checks a start's answer against them. */
export const runNames = (id: string): { network: string; proxy: string; sandbox: string } => ({ network: `devos-sb-${id}`, proxy: `devos-sb-${id}-egress`, sandbox: `devos-sb-${id}-run` });
export const PROXY_ALIAS = "egress";
export const PROXY_PORT = 3128;
export const MODEL_PORT = 8080;
/** Decision 5: the launcher copies the vault key per run to `<KEY_RUN_ROOT>/<runId>/model-key` (1000:1000, 0400). */
export const KEY_RUN_ROOT = "/run/devos-sandbox/keys";
/**
 * M3.1-c4, design note "The host has no address on a run's network": `--internal` alone still gives the bridge an address, so a
 * sandbox reaches every host service that listens on all interfaces (SSH, Coolify). Docker's `isolated` gateway mode, allowed
 * only with `--internal`, gives the bridge none. Shown on Docker 29.1; an older daemon may ignore the
 * option, and the live probe (AT11) then fails on the bridge address.
 */
const ISOLATED = ["4", "6"].flatMap((v) => ["--opt", `com.docker.network.bridge.gateway_mode_ipv${v}=isolated`]);
/** The proxy token: 32 random bytes, base64url (the launcher makes it; part c). */
export const TOKEN: RegExp = Object.freeze(/^[A-Za-z0-9_-]{43}$/);
// Codex PR342-r2: exported RegExps are mutable (`lastIndex`, `test` can be replaced), so the checks use private copies.
const TOKEN_RE = new RegExp(TOKEN.source);
/**
 * Codex PR342-r2: the Docker CLI injects these from its client config (`proxies`) into every container it creates,
 * unless the container already sets that exact name. So the plan sets every one of them on both containers.
 */
export const DOCKER_PROXY_NAMES = Object.freeze(["HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy", "NO_PROXY", "no_proxy", "FTP_PROXY", "ftp_proxy", "ALL_PROXY", "all_proxy"] as const);
/** Decision 6: the only env names a sandbox may carry. */
export const SANDBOX_ENV = Object.freeze(["HOME", "PATH", "TMPDIR", "HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "ANTHROPIC_BASE_URL", "DEVOS_RUN_ID", "https_proxy", "http_proxy", "no_proxy", "FTP_PROXY", "ftp_proxy", "ALL_PROXY", "all_proxy"] as const);
/** Codex PR279-r3: the only env names the proxy carries, all set by the plan's `-e`. */
/** Pre-review (5 Dec): PATH is set on the proxy too, so a base image's own `ENV PATH` passes the preflight. */
/** The names a proxy image may declare (the plan overrides each): no proxy route, even an overridden one (Codex PR279-r3). */
const PROXY_IMAGE_ENV = Object.freeze(["DEVOS_RUN_ID", "DEVOS_PROXY_TOKEN", "DEVOS_EGRESS_HOSTS", "PATH"] as const);
/** Every name the plan sets on the proxy: the four above, plus each Docker proxy name set empty (Codex PR342-r2). */
export const PROXY_ENV = Object.freeze([...PROXY_IMAGE_ENV, ...DOCKER_PROXY_NAMES] as const);
const FIXED_PATH = "/usr/local/bin:/usr/bin:/bin";
/** The proxy's resource limits (small and fixed: it only relays). */
const PROXY_LIMITS = { memoryMb: 512, cpus: "0.5", pids: 128 }; // Pre-review PR360 r3: twice the measured peak at the body limits

/**
 * Codex PR279-r2 (decisions 6 and 7): image config a run accepts. Docker merges an image's `ENV` into the container
 * env and makes an anonymous writable volume for each image `VOLUME`, even with `--read-only`, and no `docker create`
 * flag turns either off. So before any step the launcher inspects both pinned images (`preflight`) and `checkImageConfig`
 * refuses an image that declares any volume, or an env name outside this list. The names the plan itself sets on that
 * container (`-e` wins over the image: SANDBOX_ENV on the sandbox, PROXY_ENV on the proxy, Codex PR279-r3) may hold
 * any value, and the few base-image names allowed besides must hold a plain version or locale value, which cannot
 * carry a credential or a route.
 */
export const IMAGE_ENV_VALUE: Readonly<Record<string, string>> = Object.freeze({
  NODE_VERSION: "^[0-9]{1,3}(\\.[0-9]{1,3}){0,3}$",
  YARN_VERSION: "^[0-9]{1,3}(\\.[0-9]{1,3}){0,3}$",
  LANG: "^(C|POSIX|[a-z]{2}_[A-Z]{2})(\\.UTF-8)?$",
  LC_ALL: "^(C|POSIX|[a-z]{2}_[A-Z]{2})(\\.UTF-8)?$",
});
// Codex PR342-r2: the export holds pattern strings (immutable); the checks use these private RegExps only.
const IMAGE_ENV_RE: ReadonlyMap<string, RegExp> = new Map(Object.entries(IMAGE_ENV_VALUE).map(([k, v]) => [k, new RegExp(v)]));
/** The inspect each preflight step runs: the image's own config, as one JSON line. */
export const IMAGE_CONFIG_FORMAT = "{{json .Config}}";

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const MAX_ENV = 256;
const MAX_CONFIG = 1024 * 1024;

/**
 * Design note "One map, then the rules" (split of #279): the image config first becomes a well-formed map, and only the
 * map is checked. Well-formed: a JSON object; `Volumes` absent, null or an empty object; `Env` absent, null or a list
 * of at most 256 `NAME=value` strings with a plain name, each name once (Codex PR279-r5: a repeated name is refused, so
 * no rule depends on which occurrence Docker keeps). Every refusal is a fixed reason that quotes nothing from the image.
 */
export function imageEnvMap(output: string): Map<string, string> {
  const badImg = (m: string): never => { throw new SandboxError("bad_image", m); };
  // Pre-review: the inspect output is bounded too (part c's driver also caps the stdout it reads).
  if (typeof output !== "string" || output.length > MAX_CONFIG) return badImg("image config is not text of a bounded size");
  let cfg: unknown;
  try { cfg = JSON.parse(output); } catch { return badImg("image config is not JSON"); }
  if (typeof cfg !== "object" || cfg === null || Array.isArray(cfg)) return badImg("image config is not an object");
  // JSON.parse yields plain data (own data properties, an own "__proto__" key is just a key), so each read is stable.
  const own = (k: string): unknown => (Object.prototype.hasOwnProperty.call(cfg, k) ? (cfg as Record<string, unknown>)[k] : undefined);
  const vols = own("Volumes");
  if (vols !== undefined && vols !== null) {
    if (typeof vols !== "object" || Array.isArray(vols) || Object.keys(vols).length > 0) badImg("image declares a volume");
  }
  const env = own("Env");
  const map = new Map<string, string>();
  if (env === undefined || env === null) return map;
  if (!Array.isArray(env)) return badImg("image env is not a list");
  if (env.length > MAX_ENV) return badImg("image env is too long");
  for (const e of env as unknown[]) {
    if (typeof e !== "string") return badImg("image env is not a list of strings");
    const i = e.indexOf("=");
    if (i <= 0) return badImg("image env has an entry that is not NAME=value");
    const name = e.slice(0, i);
    if (!ENV_NAME.test(name)) return badImg("image env has a name that is not a plain name");
    if (map.has(name)) return badImg("image env repeats a name");
    map.set(name, e.slice(i + 1));
  }
  return map;
}

/**
 * Checks one `docker image inspect --format '{{json .Config}}'` output (decisions 6 and 7) on its map: a name the plan
 * sets on that container (its `-e` replaces the only occurrence), or a base-image name with a version or locale value;
 * nothing else. Throws `bad_image`. Every later image-config rule goes into this one map check.
 */
export function checkImageConfig(output: string, container: "proxy" | "sandbox"): void {
  const overridden: readonly string[] = container === "proxy" ? PROXY_IMAGE_ENV : container === "sandbox" ? SANDBOX_ENV : [];
  if (overridden.length === 0) throw new SandboxError("bad_image", "unknown container");
  for (const [name, value] of imageEnvMap(output)) {
    if (overridden.includes(name)) continue;
    const ok = IMAGE_ENV_RE.get(name);
    if (!ok) throw new SandboxError("bad_image", "image env has a name that is not allowed");
    if (!ok.test(value)) throw new SandboxError("bad_image", "image env has a base-image name whose value is not a plain version or locale");
  }
}

/**
 * One read per input value at the argv boundary (this contract's design note "one read per input value at the argv boundary"): the request and the catalogue
 * are copied once into plain data (own data properties and indexed array elements only; an accessor, a hole, a
 * non-plain object, a cycle or over-deep nesting is refused), and only the copy is validated and used. So no getter or
 * proxy can answer one value to `parseRequest`/`readCatalogue` and another to a `--mount` string or a name.
 */
export function plainCopy(v: unknown, code: "bad_request" | "bad_catalogue", depth = 0): unknown {
  const fail = (): never => { throw new SandboxError(code, "input is not plain data"); };
  if (v === null || typeof v === "string" || typeof v === "number" || typeof v === "boolean") return v;
  if (typeof v !== "object" || depth > 4) return fail();
  try {
    // The PR289-r3 class: a Proxy can answer anything to any read (a shorter length, say), so it is refused outright.
    if (types.isProxy(v)) return fail();
    if (Array.isArray(v)) {
      const ld = Object.getOwnPropertyDescriptor(v, "length");
      const len = ld !== undefined && "value" in ld ? (ld.value as unknown) : undefined;
      if (typeof len !== "number" || !Number.isInteger(len) || len > 64) return fail();
      // Codex PR342-r5: an array is plain data only when its own keys are exactly `length` and the indices 0..len-1;
      // an own `__proto__`, a named or symbol key, or a non-index accessor is refused, not silently dropped.
      if (Object.getPrototypeOf(v) !== Array.prototype) return fail();
      const keys = Reflect.ownKeys(v);
      if (keys.length !== len + 1) return fail();
      for (const k of keys) {
        if (k === "length") continue;
        if (typeof k !== "string" || !/^(0|[1-9][0-9]*)$/.test(k) || Number(k) >= len) return fail();
      }
      const out: unknown[] = new Array<unknown>(len);
      for (let i = 0; i < len; i++) {
        const d = Object.getOwnPropertyDescriptor(v, i);
        if (d === undefined || !("value" in d)) return fail();
        out[i] = plainCopy(d.value, code, depth + 1);
      }
      return out;
    }
    const proto = Object.getPrototypeOf(v) as unknown;
    if (proto !== Object.prototype && proto !== null) return fail();
    const out: Record<string, unknown> = {};
    const ds = Object.getOwnPropertyDescriptors(v);
    for (const k of Reflect.ownKeys(ds)) {
      const d = ds[k as string] as PropertyDescriptor;
      if (typeof k !== "string" || !("value" in d) || k === "__proto__") return fail();
      out[k] = plainCopy(d.value, code, depth + 1);
    }
    return out;
  } catch (e) {
    if (e instanceof SandboxError) throw e;
    return fail();
  }
}

export interface SandboxPlan {
  names: { network: string; proxy: string; sandbox: string };
  /**
   * Codex PR279-r2: run first, in order, before any step; the launcher passes each output to `checkImageConfig` with
   * the entry's container and starts nothing (no step, no cleanup needed) unless every image passes.
   */
  preflight: { container: "proxy" | "sandbox"; argv: string[] }[];
  /** In order: the run's internal network, the proxy (create, attach to the egress bridge, start), the sandbox (create). */
  steps: string[][];
  /**
   * Design note "Secrets reach Docker by name, never by value" (Codex PR387-r3): one map per step, same order as `steps`.
   * Every `-e` value that holds the run's token is passed as `-e NAME` only; its value is here, and the driver hands it
   * to the Docker CLI through the child's environment (owner-only in /proc), never through its argv (world-readable).
   */
  stepEnv: Record<string, string>[];
  /** Always run, in order, after the run ends for any reason. Each step tolerates a missing object (`rm -f`, `network rm -f`); part c treats any other non-zero exit, a timeout or a throw as an unconfirmed removal (the run keeps its slot, design note "An end is confirmed, not assumed"). */
  cleanup: string[][];
}

const labels = (runId: string): string[] => ["--label", "io.devos.sandbox=1", "--label", `io.devos.sandbox.run=${runId}`];
// Codex PR279-r3: `--ipc none` gives the container its own IPC namespace with no /dev/shm mount, so Docker's default
// writable /dev/shm is gone and the only writable paths are /work and /tmp (decision 7).
const hardening = (memoryMb: number, cpus: string, pids: number): string[] => [
  "--user", "1000:1000", "--read-only", "--ipc", "none", "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
  "--pids-limit", String(pids), "--memory", `${memoryMb}m`, "--memory-swap", `${memoryMb}m`, "--cpus", cpus,
];

/** Decision 6: the sandbox's whole env. The token is inside the proxy URLs only, never on its own. */
export function sandboxEnv(runId: string, token: string): Record<(typeof SANDBOX_ENV)[number], string> {
  const proxy = `http://run:${token}@${PROXY_ALIAS}:${PROXY_PORT}`;
  return {
    HOME: "/tmp",
    PATH: FIXED_PATH,
    TMPDIR: "/tmp",
    HTTPS_PROXY: proxy,
    HTTP_PROXY: proxy,
    NO_PROXY: PROXY_ALIAS,
    ANTHROPIC_BASE_URL: `http://${PROXY_ALIAS}:${MODEL_PORT}/anthropic/${token}`,
    DEVOS_RUN_ID: runId,
    // Codex PR342-r2: the lower-case names (curl and most tools read these first) carry the same values, and the
    // routes nothing else should use are set empty, so the Docker client config can add none of them.
    https_proxy: proxy,
    http_proxy: proxy,
    no_proxy: PROXY_ALIAS,
    FTP_PROXY: "",
    ftp_proxy: "",
    ALL_PROXY: "",
    all_proxy: "",
  };
}

/** The only names the plan ever passes by name (design note "Secrets reach Docker by name, never by value"). */
export const SECRET_ENV_NAMES = Object.freeze(["DEVOS_PROXY_TOKEN", "HTTPS_PROXY", "HTTP_PROXY", "ANTHROPIC_BASE_URL", "https_proxy", "http_proxy"] as const);

/**
 * Design note "Secrets reach Docker by name, never by value": `-e K=V` pairs become argv, except a pair whose value holds
 * the token, which becomes `-e K` with `V` in the step's env map. No argv element of the plan ever holds the token.
 */
function envArgs(pairs: [string, string][], token: string, env: Record<string, string>): string[] {
  return pairs.flatMap(([k, v]) => {
    if (!v.includes(token)) return ["-e", `${k}=${v}`];
    if (!(SECRET_ENV_NAMES as readonly string[]).includes(k)) throw new SandboxError("bad_plan", "a token-bearing name outside the secret allow-list");
    env[k] = v;
    return ["-e", k];
  });
}

export function sandboxPlan(req: StartRequest, cat: Catalogue, token: string): SandboxPlan {
  if (typeof token !== "string" || !TOKEN_RE.test(token)) throw new SandboxError("bad_plan", "the proxy token must be 32 bytes of base64url");
  // Pre-review: the types are compile-time only, so the request and the catalogue are re-validated at the argv boundary
  // (a raw or merged object from the caller never reaches a --mount string or a name).
  const parsed = parseRequest(plainCopy(req, "bad_request"));
  if (parsed.op !== "start") throw new SandboxError("bad_plan", "only a start request has a plan");
  req = parsed;
  cat = readCatalogue(plainCopy(cat, "bad_catalogue"));
  const lim = effectiveLimits(req, cat);
  const id = req.runId;
  const names = runNames(id);
  const env = sandboxEnv(id, token);
  const proxyEnv: Record<string, string> = {};
  const sandboxSecrets: Record<string, string> = {};
  const steps: string[][] = [
    ["network", "create", "--internal", ...ISOLATED, ...labels(id), names.network],
    [
      "create", "--name", names.proxy, ...labels(id), "--network", names.network, "--network-alias", PROXY_ALIAS,
      ...hardening(PROXY_LIMITS.memoryMb, PROXY_LIMITS.cpus, PROXY_LIMITS.pids),
      ...envArgs([
        ["DEVOS_RUN_ID", id], ["DEVOS_PROXY_TOKEN", token], ["DEVOS_EGRESS_HOSTS", cat.hosts[req.role].join(",")], ["PATH", FIXED_PATH],
        // Codex PR342-r2: every Docker-injectable proxy name set empty, so the proxy relays directly over the egress bridge.
        ...DOCKER_PROXY_NAMES.map((k): [string, string] => [k, ""]),
      ], token, proxyEnv),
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
      ...envArgs(SANDBOX_ENV.map((k): [string, string] => [k, env[k]]), token, sandboxSecrets),
      cat.images[req.role],
    ],
  ];
  const cleanup = [["rm", "-f", names.sandbox], ["rm", "-f", names.proxy], ["network", "rm", "-f", names.network]];
  const inspect = (img: string): string[] => ["image", "inspect", "--format", IMAGE_CONFIG_FORMAT, img];
  const preflight = [{ container: "proxy" as const, argv: inspect(cat.proxyImage) }, { container: "sandbox" as const, argv: inspect(cat.images[req.role]) }];
  const stepEnv = [{}, proxyEnv, {}, {}, sandboxSecrets];
  return { names, preflight, steps, stepEnv, cleanup };
}
