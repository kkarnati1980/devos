// S6-c2-b-2 (docs/modules/S6.md, decision 18): builds the image of one commit for the scan only. The Dockerfile and every
// file of the commit are the app's: what Docker may fetch for them is a list, and nothing of the server is given to them.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, statfs, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BuiltImage } from "./scan-service.js";
import { failed, limited, run, type SourceInput } from "./source-scan.js";

export interface BuildOptions {
  /** Whether the guard of the build's network (DEVOS-130) is proved now. Anything but true, and nothing is built. */
  guarded: () => Promise<boolean>;
  /** The control group that holds the memory and processor limits of the build's steps. */
  cgroup: string;
  /** Docker's folder, and how many bytes must stay free on its disk. */
  disk: { path: string; free: number };
  /** The deadline of the build (default 30 minutes). */
  timeoutMs?: number;
  /** For tests. */
  images?: readonly string[]; docker?: string;
}

/**
 * Images that Docker may fetch, from publishers that are named here. Not whole registries: an image may name an address that
 * Docker fetches a layer from, so whoever may push one there could make the server call its own services.
 */
const IMAGES = [
  "docker.io/library/*", "docker.io/oven/bun:*", "docker.io/denoland/deno:*", "docker.io/nginxinc/nginx-unprivileged:*", "ghcr.io/astral-sh/uv:*",
  "gcr.io/distroless/*", "mcr.microsoft.com/*", "public.ecr.aws/docker/library/*", "registry.k8s.io/*",
];
const MAX_BASES = 5;
const MAX_FILE = 1024 * 1024;
/** The unpacked commit, as one file. */
const MAX_CONTEXT = 2 * 1024 ** 3;
const PULL_MS = 10 * 60_000;
const ID = /^sha256:[0-9a-f]{64}$/;
/** Git's highest word on attributes: no file is left out or changed on its way into the build. */
const ATTRIBUTES = "* -export-ignore -export-subst -text -ident -filter !eol !working-tree-encoding\n";
/** Docker was fetching an image. Unless it was told that there is none, or the list refused it, that is not the app's fault. */
const FETCHING = /failed to (?:resolve source metadata|do request|copy|fetch|authorize)|httpReadSeeker/;
const NO_SUCH = /denied|not found|does not exist|no match for platform|invalid reference/;
/** No answer from Docker, or no room. */
const OUTAGE = /timed out|deadline exceeded|connection (?:refused|reset)|unexpected EOF|no space left|(?:connect to|running\?) ?.*docker (?:API|daemon)|error reading from server|rpc error: code = Unavailable/i;

/**
 * The version of Docker's own builder that the Dockerfile asks for in a `# syntax=` line, or null. Only that one image is let
 * through, so a line that is read in another way here than by Docker names a builder that is refused. Before 1.4 the builder
 * knows no control group.
 */
export function builderVersion(dockerfile: string): string | null {
  const m = /^#[ \t]*syntax[ \t]*=[ \t]*(?:docker\.io\/)?docker\/dockerfile(?::(1(?:\.(\d{1,3})(?:\.\d{1,3})?)?(?:-labs)?))?[ \t]*\r?$/im.exec(dockerfile);
  return m === null || (m[2] !== undefined && Number(m[2]) < 4) ? null : m[1] ?? "latest";
}

/** A file of the commit, or null when there is none that is a plain file of at most 1 MiB. */
async function plain(src: SourceInput, path: string): Promise<Buffer | null> {
  const git = (...args: string[]): ReturnType<typeof run> => run("git", ["--git-dir", src.repo, ...args], { maxBuffer: MAX_FILE + 1024 });
  const said = (await git("ls-tree", "-l", "-z", src.sha, "--", path)).out.toString("utf8");
  const m = /^100(?:644|755|664) blob ([0-9a-f]{40}) +(\d+)\t/.exec(said);
  if (m === null || Number(m[2]) > MAX_FILE) return null;
  const { code, out } = await git("cat-file", "blob", m[1]!);
  return code === 0 ? out : failed("a file of the commit could not be read");
}

export function imageBuilder(o: BuildOptions): (src: SourceInput) => Promise<BuiltImage | null> {
  const docker = o.docker ?? "docker";
  const roomy = async (): Promise<boolean> => { const s = await statfs(o.disk.path); return s.bavail * s.bsize >= o.disk.free; };

  /** Runs the build in a process group of its own. Returns its last words, or null when it succeeded. */
  function built(args: readonly string[], env: Record<string, string | undefined>): Promise<string | null> {
    return new Promise((resolve, reject) => {
      const child = spawn(docker, args, { env, detached: true, stdio: ["ignore", "ignore", "pipe"] });
      let tail = "", why = "";
      const end = (): void => { if (child.pid !== undefined) try { process.kill(-child.pid, "SIGKILL"); } catch { /* the group is gone */ } };
      const stop = (reason: string): void => { why ||= reason; end(); };
      const timer = setTimeout(() => stop("the build did not finish in time"), o.timeoutMs ?? 30 * 60_000);
      const watch = setInterval(() => void roomy().catch(() => false).then((r) => { if (!r) stop("the build left too little room on the disk"); }), 1_000);
      const done = (then: () => void): void => { clearTimeout(timer); clearInterval(watch); then(); };
      child.stderr.on("data", (c: Buffer) => { tail = (tail + c.toString("latin1")).slice(-65_536); });
      child.on("error", () => done(() => reject(new Error("docker did not start"))));
      child.on("exit", end);
      child.on("close", (code) => done(() => { if (why !== "") reject(new Error(why)); else resolve(code === 0 ? null : tail); }));
    });
  }

  return async (src) => {
    if (await o.guarded().catch(() => false) !== true) failed("the guard of the build's network is not proved");
    if (!await roomy().catch(() => false)) failed("there is too little room on the disk for a build");
    const recipe = await plain(src, "Dockerfile");
    if (recipe === null) return null;
    const version = builderVersion(recipe.toString("utf8"));

    const dir = await mkdtemp(join(tmpdir(), "s6-build-"));
    const made: string[] = [], label = `devos.scan=${randomUUID()}`;
    // No login, proxy or builder of the server: the configuration is an empty folder.
    const env = { PATH: process.env.PATH, HOME: dir, DOCKER_CONFIG: join(dir, "config"), ...(process.env.DOCKER_HOST === undefined ? {} : { DOCKER_HOST: process.env.DOCKER_HOST }) };
    const call = (args: string[], timeoutMs?: number): ReturnType<typeof run> => run(docker, args, { env, ...(timeoutMs === undefined ? {} : { timeoutMs }) });
    const remove = async (): Promise<void> => {
      let left = false;
      for (const i of made.splice(0)) left = await call(["image", "rm", i]).then((r) => r.code !== 0, () => true) || left;
      if (left) failed("an image could not be removed");
    };
    try {
      const at = (name: string): string => join(dir, name);
      for (const d of ["config", "recipe", "context"]) await mkdir(at(d));
      await writeFile(at("recipe/Dockerfile"), recipe);
      const ignore = await plain(src, "Dockerfile.dockerignore");
      if (ignore !== null) await writeFile(at("recipe/Dockerfile.dockerignore"), ignore);
      await mkdir(join(src.repo, "info"), { recursive: true });
      await writeFile(join(src.repo, "info", "attributes"), ATTRIBUTES);
      const packed = await run(...limited("git", ["--git-dir", src.repo, "-c", "tar.umask=0022", "archive", "--format=tar", `--output=${at("context.tar")}`, src.sha], { memory: MAX_CONTEXT, file: MAX_CONTEXT }));
      if (packed.code !== 0) failed("the commit could not be packed");
      if ((await run("tar", ["-xf", at("context.tar"), "--no-same-owner", "-C", at("context")])).code !== 0) failed("the commit could not be unpacked");
      await rm(at("context.tar"));
      const allow = ["local://*", ...[...o.images ?? IMAGES, ...(version === null ? [] : [`docker.io/docker/dockerfile:${version}`])].map((i) => `docker-image://${i}`)];
      await writeFile(at("policy.json"), JSON.stringify({ version: 1, rules: [["DENY", "*"], ...allow.map((i) => ["ALLOW", i])].map(([action, identifier]) => ({ action, selector: { identifier, matchType: "WILDCARD" } })) }));

      const said = await built(["buildx", "build", "--builder", "default", "--load", "--pull", "--no-cache", "--progress=plain", "--provenance=false", "--cgroup-parent", o.cgroup,
        // The label makes this image one of its own: without it, it can have the id of an image that the server uses.
        "--label", label, "--build-arg", `BUILDKIT_CACHE_MOUNT_NS=${randomUUID()}`, "--metadata-file", at("record.json"), "--iidfile", at("id"), "-f", at("recipe/Dockerfile"), at("context")],
      { ...env, EXPERIMENTAL_BUILDKIT_SOURCE_POLICY: at("policy.json"), BUILDX_METADATA_PROVENANCE: "max", BUILDX_GIT_INFO: "false" }).catch((e: Error) => failed(e.message));
      if (said !== null) {
        // The client's own last line; what a step printed stands behind a number.
        const why = said.split("\n").filter((l) => l.startsWith("ERROR: ")).at(-1) ?? failed("the build ended without a reason");
        if (!/did not complete successfully: exit code: \d+$/.test(why) && (OUTAGE.test(why) || (FETCHING.test(why) && !NO_SUCH.test(why)))) failed("docker or a registry did not answer");
        if ((await call(["version"])).code !== 0) failed("docker did not answer");
        return null;
      }
      const image = (await readFile(at("id"), "utf8")).trim();
      if (!ID.test(image)) failed("docker did not name the image");
      made.push(image);

      const layers = async (ref: string): Promise<{ id: string; first: string | undefined } | null> => {
        const r = await call(["image", "inspect", "--format", "{{json .Id}} {{json .RootFS.Layers}}", ref]);
        if (r.code !== 0) return null;
        const [id, all] = r.out.toString("utf8").trim().split(" ") as [string, string];
        return { id: JSON.parse(id) as string, first: (JSON.parse(all) as string[] | null)?.[0] };
      };
      const own = await layers(image) ?? failed("the image is gone");
      const record = JSON.parse(await readFile(at("record.json"), "utf8")) as { "buildx.build.provenance"?: { materials?: { uri?: string; digest?: { sha256?: string } }[] } };
      const refs = new Set<string>();
      for (const { uri = "", digest } of record["buildx.build.provenance"]?.materials ?? []) {
        const name = decodeURIComponent(/^pkg:docker\/([^@?]+)/.exec(uri)?.[1] ?? "");
        if (/^[a-z0-9][a-z0-9._:/-]*$/.test(name) && /^[0-9a-f]{64}$/.test(digest?.sha256 ?? "")) refs.add(`${name}@sha256:${digest!.sha256}`);
      }
      const bases: string[] = [];
      for (const ref of [...refs].slice(0, MAX_BASES)) {
        if (await layers(ref) === null) {
          if ((await call(["pull", "-q", ref], PULL_MS)).code !== 0) failed("a base image could not be pulled");
          made.push(ref);
        }
        const base = await layers(ref) ?? failed("a base image is gone");
        if (base.first !== undefined && base.first === own.first) bases.push(base.id);
      }
      return { image, bases, remove };
    } catch (e) {
      // A build that was ended may have stored its image before it named it.
      const stored = await call(["images", "-q", "--no-trunc", "--filter", `label=${label}`]).then((r) => r.out.toString("utf8").split("\n").filter((i) => ID.test(i)), () => []);
      made.unshift(...stored.filter((i) => !made.includes(i)));
      await remove().catch(() => {});
      throw e;
    } finally { await rm(dir, { recursive: true, force: true, maxRetries: 3 }); }
  };
}
