// S6-c2-b-3a (docs/modules/S6.md, decision 19): the scan service's start-up. A function of its paths, so the test starts
// what the service starts. It starts whole or not at all; what only a build needs is proved before each build instead.
import { accessSync, chmodSync, chownSync, constants, lstatSync, mkdirSync, readFileSync } from "node:fs";
import { open, statfs } from "node:fs/promises";
import type { Server } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { listenPrivate, sweepBindDirs } from "@devos/sandbox";
import type { Remote } from "./clone.js";
import { bridgeGuarded, dockerEnv, groupLimited, SLICE } from "./host-proof.js";
import { imageBuilder } from "./image-build.js";
import { ReadinessError } from "./index.js";
import { asUser, runScan, type ScanUser } from "./scan-process.js";
import { createScanServer, OFFLINE, type ScanServiceOptions } from "./scan-service.js";
import { run } from "./source-scan.js";

/** `config.json`. It names where the token is and never holds it. */
export interface ScanConfig {
  /** The service's socket. Its directory is mounted into the API's container; the directory's parent is root's only. */
  socket: string;
  /** The service's own folder, its `TMPDIR` too. */
  root: string;
  /** The account of the scans that need no Docker: one of their own, in no other group. */
  user: ScanUser;
  github: { owner: string; tokenFile: string };
}
export interface StartPaths {
  config: string;
  /** The files of the DevOS build that this service came with, at their paths in the repo. */
  house: string;
  gitleaks: string;
}
/** Tests only: how the outside world is reached. */
export interface StartOverrides { service?: Partial<ScanServiceOptions>; docker?: string; iptables?: readonly string[]; cgroups?: string; offline?: readonly string[]; free?: number; /** The start is not root, so it cannot give the scans another account. */ unprivileged?: boolean }
export type Log = (line: Record<string, unknown>) => void;

/** Why the service did not start: a fixed word, never a path's content. */
export class StartError extends Error {
  constructor(readonly reason: string) { super(`scan-start-${reason}`); this.name = "StartError"; }
}

const PATH = /^(?:\/\.?[A-Za-z0-9_-][A-Za-z0-9._-]*)+$/;
const OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
/** Room that a build must leave on Docker's disk and on the service's own. */
const FREE = 10 * 1024 ** 3;
/** File systems in memory: a clone or an image there would take the server's memory (tmpfs, ramfs). */
const IN_MEMORY = [0x01021994, 0x858458f6];
const DOCKER_MS = 60_000;

/** Throws for anything but a whole, valid configuration: a wrong one stops the start, never a later scan. */
export function parseScanConfig(text: string): ScanConfig {
  const exact = (v: unknown, keys: string): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v) && Object.keys(v).sort().join() === keys;
  const path = (v: unknown): v is string => typeof v === "string" && v.length <= 200 && PATH.test(v);
  const c: unknown = JSON.parse(text);
  if (!exact(c, "github,root,socket,user") || !path(c.socket) || !path(c.root)) throw new Error("config");
  const g = c.github, u = c.user, id = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) > 0 && (v as number) < 2 ** 31;
  if (!exact(u, "gid,uid") || !id(u.uid) || !id(u.gid)) throw new Error("config");
  if (!exact(g, "owner,tokenFile") || !path(g.tokenFile) || typeof g.owner !== "string" || !OWNER.test(g.owner)) throw new Error("config");
  return { socket: c.socket, root: c.root, user: { uid: u.uid, gid: u.gid }, github: { owner: g.owner, tokenFile: g.tokenFile } };
}

/** The token from its file: a regular file (no link) of the service's own user, closed to others. Read at each use, so a new one applies at once. */
async function readToken(file: string): Promise<string> {
  const f = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = await f.stat();
    if (!st.isFile() || st.uid !== process.getuid?.() || st.size > 4096 || (st.mode & 0o077) !== 0) throw new Error("token");
    const token = (await f.readFile("latin1")).replace(/\r?\n$/, "");
    if (!/^[A-Za-z0-9_]{20,500}$/.test(token)) throw new Error("token");
    return token;
  } finally { await f.close(); }
}

/** M2.4 makes every project's repo `<owner>/devos-<slug>`. The token travels in git's environment, never in the address. */
export async function githubRemote(g: ScanConfig["github"], project: string): Promise<Remote> {
  const basic = Buffer.from(`x-access-token:${await readToken(g.tokenFile)}`).toString("base64");
  return {
    url: `https://github.com/${g.owner}/devos-${project}.git`,
    env: { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader", GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${basic}` },
  };
}

/** Makes `dir` if it is missing (never its parent), proves it a real directory of this user, and sets its group and mode. */
function ownDir(dir: string, mode: number, gid = -1): void {
  try { mkdirSync(dir, { mode: 0o700 }); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e; }
  const st = lstatSync(dir);
  if (!st.isDirectory() || st.uid !== process.getuid?.()) throw new Error("not ours");
  chownSync(dir, -1, gid);
  chmodSync(dir, mode);
}

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
/**
 * Removes the images that a killed service left. Returns how many are still there; it throws when Docker does not answer.
 * An app may set the same label on an image of its own: a build for a scan has no name, and its label is the build's id.
 */
async function sweepImages(docker: string): Promise<number> {
  const call = async (args: string[]): Promise<string> => {
    const r = await run(docker, args, { timeoutMs: DOCKER_MS, env: dockerEnv() });
    return r.code === 0 ? r.out.toString("utf8").trim() : Promise.reject(new Error("docker"));
  };
  const ids = new Set((await call(["images", "--all", "--quiet", "--no-trunc", "--filter", "label=devos.scan"])).split("\n").filter(Boolean));
  let left = 0;
  for (const id of ids) {
    try {
      const { tags, label } = JSON.parse(await call(["image", "inspect", "--format", '{"tags":{{json .RepoTags}},"label":{{json (index .Config.Labels "devos.scan")}}}', id])) as { tags: string[] | null; label: string };
      if ((tags ?? []).length === 0 && UUID.test(label)) await call(["image", "rm", id]);
    } catch { left += 1; }
  }
  return left;
}

/** Starts the service and returns its server. Any step that fails is a `StartError`, and nothing listens. */
export async function startScanService(paths: StartPaths, log: Log, over: StartOverrides = {}): Promise<Server> {
  const step = async <T>(reason: string, fn: () => T | Promise<T>): Promise<T> => { try { return await fn(); } catch { throw new StartError(reason); } };
  const docker = over.docker ?? "docker", free = over.free ?? FREE, offline = over.offline ?? OFFLINE;
  const c = await step("config", () => parseScanConfig(readFileSync(paths.config, "utf8")));
  process.umask(0o022); // the scans' account reads the clone; the folders' own modes decide who else can
  const as = over.unprivileged === true ? [] : asUser(c.user);
  await step("token", () => readToken(c.github.tokenFile));
  const at = (p: string): string => join(paths.house, p);
  const files: ScanServiceOptions["files"] = {
    gitleaks: paths.gitleaks, floorCheck: at("scripts/template/floor-check.mjs"), template: at("templates/golden-path"),
    migrationsCheck: at("templates/golden-path/addons/SM-06/files/src/migrations-check.mjs"), depsCheck: at("templates/golden-path/addons/SM-14/files/scripts/deps-check.mjs"),
    licenceCheck: at("scripts/security/licence-check.mjs"), licencePolicy: at("docs/security/licence-policy.json"),
  };
  await step("files", () => { for (const f of Object.values(files)) accessSync(f, f === files.gitleaks ? constants.X_OK : constants.R_OK); });
  // The clones hold the apps' code: only the scans' account enters, and it cannot list what is there.
  await step("root", () => ownDir(c.root, 0o710, c.user.gid));
  await step("tmpdir", async () => {
    if (tmpdir() !== c.root) throw new Error("elsewhere");
    const s = await statfs(c.root);
    if (IN_MEMORY.includes(s.type) || s.blocks * s.bsize < free) throw new Error("too small");
  });
  // As each scan starts: without a network, as the scans' account, which reads all that a scan reads and has no Docker. The token is closed to it already.
  await step("offline", async () => {
    const user = over.unprivileged === true ? undefined : c.user;
    // A whole scan of nothing: its program and all that it loads are there. The answer is its own refusal of the commit.
    await runScan({ scan: "secrets", src: { repo: c.root, sha: "none" }, gitleaks: files.gitleaks }, { within: offline, ...(user === undefined ? {} : { user }) })
      .then(() => { throw new Error("offline"); }, (e: unknown) => { if (!(e instanceof ReadinessError) || e.code !== "bad_input") throw e; });
    if (user === undefined) return;
    const docker = /^unix:\/\/(\/.+)$/.exec(process.env.DOCKER_HOST ?? "unix:///var/run/docker.sock")?.[1];
    if (docker === undefined) throw new Error("docker's address is not a socket"); // the dependency scan has a network
    const proof = '[ ! -w "$0" ] && [ -x "$1" ] && for f; do [ -r "$f" ] || exit 1; done && git --version && npm --version';
    const [cmd, ...args] = [...offline, ...as, "sh", "-c", proof, docker, files.gitleaks, ...(process.env.NODE_EXTRA_CA_CERTS === undefined ? [] : [process.env.NODE_EXTRA_CA_CERTS]), ...Object.values(files)] as [string, ...string[]];
    if ((await run(cmd, args, { timeoutMs: DOCKER_MS, cwd: c.root })).code !== 0) throw new Error("offline");
  });
  // Docker's folder is asked of Docker, so the disk that is watched is the one that fills.
  const dockerRoot = await step("docker", async () => {
    const r = await run(docker, ["info", "--format", "{{.DockerRootDir}}"], { timeoutMs: DOCKER_MS, env: dockerEnv() }), dir = r.out.toString("utf8").trim();
    if (r.code !== 0 || !dir.startsWith("/")) throw new Error("docker");
    await statfs(dir);
    return dir;
  });
  // One that cannot be removed only takes room, so it does not stop the start.
  const left = await step("docker", () => sweepImages(docker));
  if (left > 0) log({ event: "scan-images-left", count: left });

  const guarded = async (): Promise<boolean> => {
    const network = await bridgeGuarded({ docker, ...(over.iptables === undefined ? {} : { iptables: over.iptables }) }).catch(() => false);
    const limits = await groupLimited({ docker, ...(over.cgroups === undefined ? {} : { cgroups: over.cgroups }) }).catch(() => false);
    if (!network || !limits) log({ event: "scan-build-not-guarded", network, limits });
    return network && limits;
  };
  const server = await step("service", () => createScanServer({
    root: c.root, files, log, ...(over.unprivileged === true ? {} : { user: c.user }), remoteOf: (project) => githubRemote(c.github, project),
    build: imageBuilder({ guarded, cgroup: SLICE, disk: { path: dockerRoot, free }, docker }),
    ...over.service,
  }));
  // Its directory is mounted into the API's container, where the mount decides who reaches it; on the host its parent does.
  await step("socket", () => {
    const parent = lstatSync(dirname(dirname(c.socket)));
    if (!parent.isDirectory() || parent.uid !== process.getuid?.() || (parent.mode & 0o007) !== 0 || (parent.gid === c.user.gid && (parent.mode & 0o070) !== 0)) throw new Error("open to others");
    ownDir(dirname(c.socket), 0o755);
  });
  if (sweepBindDirs(c.socket) > 0) log({ event: "scan-bind-sweep-failed" });
  await step("listen", () => listenPrivate(server, c.socket, 0o666));
  // Once listening, an accept error (too many open files, for one) is logged and the service goes on.
  server.on("error", () => log({ event: "scan-server-error" }));
  log({ event: "scan-listening" });
  return server;
}
