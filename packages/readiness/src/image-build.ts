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
  registries?: readonly string[]; docker?: string;
}

/** Public registries. An image of one that needs no login is public, and none of them is an address of the server. */
const REGISTRIES = ["docker.io", "ghcr.io", "quay.io", "gcr.io", "mcr.microsoft.com", "public.ecr.aws", "registry.k8s.io"];
const MAX_BASES = 5;
const MAX_FILE = 1024 * 1024;
/** The unpacked commit, as one file. */
const MAX_CONTEXT = 2 * 1024 ** 3;
const PULL_MS = 10 * 60_000;
const ID = /^sha256:[0-9a-f]{64}$/;
/** Git's highest word on attributes: no file is left out or changed on its way into the build. */
const ATTRIBUTES = "* -export-ignore -export-subst -text -ident -filter !eol !working-tree-encoding\n";
/** No answer from the registry or Docker, or no room: not the app's fault. */
const OUTAGE = /\btimeout\b|timed out|deadline exceeded|connection (?:refused|reset)|no such host|server misbehaving|TLS handshake|unexpected EOF|toomanyrequests|too many requests|status(?: code)?:? 5\d\d|50[0-4] [A-Z][a-z]+|no space left|network is unreachable|no route to host|(?:connect to|running\?) ?.*docker (?:API|daemon)|error reading from server|rpc error: code = Unavailable|temporary failure/i;

/** Whether the Dockerfile names a builder that is not Docker's own. It takes more lines for such a line than Docker does. */
export function foreignSyntax(dockerfile: string): boolean {
  for (const line of dockerfile.split(/[\r\n]+/)) {
    const m = /^[^a-z0-9]*(?:#|\/\/)[^a-z0-9]*syntax[^a-z0-9]*=(.*)$/is.exec(line);
    if (m !== null && !/^\s*(?:docker\.io\/)?docker\/dockerfile(?::[\w.-]+)?(?:@sha256:[0-9a-f]{64})?\s*$/.test(m[1]!)) return true;
  }
  // Docker also takes the name from a JSON object at the start of the file.
  return /^\s*\{/.test(dockerfile.replace(/^﻿?(?:[^\S\r\n]*(?:#[^\r\n]*)?(?:\r\n|\r|\n))*/, "")) || /^\s*\{/.test(dockerfile.replace(/^﻿/, ""));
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
  const docker = o.docker ?? "docker", registries = o.registries ?? REGISTRIES;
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
    if (recipe === null || foreignSyntax(recipe.toString("utf8"))) return null;

    const dir = await mkdtemp(join(tmpdir(), "s6-build-"));
    const made: string[] = [];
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
      const packed = await run(...limited("git", ["--git-dir", src.repo, "archive", "--format=tar", `--output=${at("context.tar")}`, src.sha], { memory: MAX_CONTEXT, file: MAX_CONTEXT }));
      if (packed.code !== 0) failed("the commit could not be packed");
      if ((await run("tar", ["-xf", at("context.tar"), "--no-same-owner", "-C", at("context")])).code !== 0) failed("the commit could not be unpacked");
      await rm(at("context.tar"));
      const allow = ["local://*", ...registries.map((r) => `docker-image://${r}/*`)];
      await writeFile(at("policy.json"), JSON.stringify({ version: 1, rules: [["DENY", "*"], ...allow.map((i) => ["ALLOW", i])].map(([action, identifier]) => ({ action, selector: { identifier, matchType: "WILDCARD" } })) }));

      const said = await built(["buildx", "build", "--builder", "default", "--load", "--pull", "--no-cache", "--progress=plain", "--provenance=false", "--cgroup-parent", o.cgroup,
        "--build-arg", `BUILDKIT_CACHE_MOUNT_NS=${randomUUID()}`, "--metadata-file", at("record.json"), "--iidfile", at("id"), "-f", at("recipe/Dockerfile"), at("context")],
      { ...env, EXPERIMENTAL_BUILDKIT_SOURCE_POLICY: at("policy.json"), BUILDX_METADATA_PROVENANCE: "max", BUILDX_GIT_INFO: "false" }).catch((e: Error) => failed(e.message));
      if (said !== null) {
        // The client's own last line; what a step printed stands behind a number.
        const why = said.split("\n").filter((l) => l.startsWith("ERROR: ")).at(-1) ?? failed("the build ended without a reason");
        if (!/did not complete successfully: exit code: \d+$/.test(why) && OUTAGE.test(why)) failed("docker or a registry did not answer");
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
      await remove().catch(() => {});
      throw e;
    } finally { await rm(dir, { recursive: true, force: true, maxRetries: 3 }); }
  };
}
