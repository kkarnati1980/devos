// S6-c2-b-3b (docs/modules/S6.md, decision 20): what the host scan service's install needs of its own. The steps, the
// switch and the way back are `installHostService`, shared with the host review service.
import { randomUUID } from "node:crypto";
import { chmod, lstat, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { checkToken, installHostService, InstallError, readSecret, STEP_MS, type HostService, type InstallHost, type InstallOptions, type Run } from "@devos/sandbox";
import { dockerEnv, groupLimited, SLICE } from "./host-proof.js";
import { run } from "./source-scan.js";
import { parseScanConfig } from "./start.js";

export { InstallError };
export const UNIT = "devos-scand.service";
/** Not under `/root`: the scans' own account reads the build. */
export const ROOT = "/opt/devos-scan";
/** The token that reads the projects' repos. It is the host review service's own, so KK enters none for this service. */
const TOKEN = "/root/.devos/review/keys/github";
const IMAGE = /^node:22-bookworm-slim@sha256:[0-9a-f]{64}$/;

const hostRun: Run = async ([cmd, ...args], timeoutMs) => {
  const r = await run(cmd!, args, { timeoutMs, cwd: "/", env: { LC_ALL: "C.UTF-8" } });
  if (r.code !== 0) throw new Error("command-failed");
  return r.out.toString("utf8");
};

/** The control group of the process whose last argument is `word`, or null while there is none. */
async function groupOf(word: string, proc: string): Promise<string | null> {
  for (const pid of await readdir(proc)) {
    if (!/^\d+$/.test(pid)) continue;
    // A process may end between the two reads.
    const said = await readFile(join(proc, pid, "cmdline"), "utf8").catch(() => "");
    if (said.endsWith(`\0${word}\0`)) return readFile(join(proc, pid, "cgroup"), "utf8").catch(() => null);
  }
  return null;
}

/**
 * Whether the step of a build that names the slice really runs in it. Docker accepts the name either way, so the step is
 * looked for among the host's processes while it runs. `image` is the base that this very build of DevOS was made from.
 */
export async function stepInSlice(image: string, { docker = "docker", proc = "/proc", seconds = 10 }: { docker?: string; proc?: string; seconds?: number } = {}): Promise<boolean> {
  if (!IMAGE.test(image)) return false;
  const dir = await mkdtemp(join(tmpdir(), "s6-slice-")), word = `devos-scan-${randomUUID()}`;
  try {
    await writeFile(join(dir, "Dockerfile"), `FROM ${image}\nRUN ["/bin/sh", "-c", "sleep ${seconds}; :", "${word}"]\n`);
    let over = false;
    const build = run(docker, ["buildx", "build", "--builder", "default", "--no-cache", "--cgroup-parent", SLICE, "--output", "type=cacheonly", dir], { timeoutMs: 5 * 60_000, env: { ...dockerEnv(), HOME: dir, DOCKER_CONFIG: dir } })
      .then((r) => r.code === 0, () => false).finally(() => { over = true; });
    let group: string | null = null;
    while (!over && group === null) {
      group = await groupOf(word, proc);
      if (group === null) await new Promise((r) => setTimeout(r, 100));
    }
    return await build && group !== null && group.split("\n").some((l) => l.startsWith(`0::/${SLICE}/`));
  } finally { await rm(dir, { recursive: true, force: true }); }
}

export interface ScanInstallOptions extends InstallOptions {
  /** Tests only: whether the slice holds its limits now, and whether a build's step runs in it. */
  limited?: () => Promise<boolean>;
  sliced?: (image: string) => Promise<boolean>;
}

const prepare = (held: (image: string) => Promise<boolean>) => async (h: InstallHost): Promise<void> => {
  const { at, run, step, place } = h, build = h.build(h.id);
  for (const f of ["/usr/bin/flock", "/usr/bin/git", "/usr/bin/docker", "/usr/bin/unshare", "/usr/bin/setpriv", "/usr/sbin/iptables"]) await step(`missing-${basename(f)}`, () => lstat(at(f)));
  // Docker writes a build's files with their modes, and the folder around them closed to others.
  await step("build", () => chmod(build, 0o755));
  await step("token", async () => checkToken(await readSecret(at(TOKEN))));
  const user = await step("accounts", () => h.account("devos-scanner"));
  // An account that can ask Docker for anything is root in all but name. The service's start proves the same of the socket.
  await step("accounts", async () => { if ((await run(["id", "--groups", "devos-scanner"], STEP_MS)).trim() !== String(user.gid)) throw new Error("another group"); });
  await step("config", async () => {
    const { github } = JSON.parse(await readFile(join(build, "settings.json"), "utf8")) as { github: object };
    const text = `${JSON.stringify({ socket: "/var/lib/devos-scan-api/socket/scan.sock", root: "/var/lib/devos-scan", user, github: { ...github, tokenFile: TOKEN } }, null, 2)}\n`;
    parseScanConfig(text);
    await place(join(build, "config.json"), text, 0o600);
  });
  // The limits of a build's steps. They come with the service and are the same in each build of it, so this is no switch.
  await step("slice", async () => {
    await place(at(`/etc/systemd/system/${SLICE}`), await readFile(join(build, "unit", SLICE), "utf8"), 0o644);
    await run(["systemctl", "daemon-reload"], STEP_MS);
    await run(["systemctl", "start", SLICE], STEP_MS);
    if (!await held((await readFile(join(build, "base-image"), "utf8")).trim())) throw new Error("not held");
  });
};

/** Installs the build. Any failure is an `InstallError`, and what ran before still runs unless it says otherwise. */
export function installScand(o: ScanInstallOptions): Promise<void> {
  const { limited = groupLimited, sliced = stepInSlice } = o;
  const held = async (image: string): Promise<boolean> => await limited() && await sliced(image);
  const service: HostService = { name: "scand", unit: UNIT, root: ROOT, events: { listening: "scan-listening", failed: "scan-start-failed" }, prepare: prepare(held) };
  return installHostService({ startMs: 180_000, ...o, run: o.run ?? hostRun }, service);
}
