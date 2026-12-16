// M3.3-c2-a (docs/modules/M3.3.md, decision 13): what the tester role image starts. It runs the one command of
// `/work/command.json` in `/work/repo` without a shell, sends its output to `/work/output.log`, and ends with the
// command's own exit code, which the launcher reads from outside (decision 11). It reads the command before any code of
// the commit runs. It must stay free of imports outside Node, so the image needs only this file, `entry-main.js` and the package's `package.json`.
import { spawn } from "node:child_process";
import { existsSync, openSync, readFileSync } from "node:fs";
import { constants } from "node:os";
import path from "node:path";

export const REPO_DIR = "repo";
export const COMMAND_FILE = "command.json";
export const OUTPUT_FILE = "output.log";

/** Decision 16: the install's own two bad ends. 20: the commit cannot be installed. 21: nothing is known about the commit. */
export const INSTALL_REFUSED = 20;
export const INSTALL_UNKNOWN = 21;
const REGISTRY = "https://registry.npmjs.org/";
/**
 * What npm says when the fault is the commit's: no or an outdated lockfile, a package.json that is not JSON, or a registry
 * that answered and has no such package or other bytes than the lockfile names. Every other code may be an outage.
 */
const COMMIT_FAULTS = new Set(["EUSAGE", "EJSONPARSE", "E404", "ETARGET", "EINTEGRITY"]);
/** The waits before the second and third try of a fetch whose failure may be an outage. */
const RETRY_MS = [1_000, 4_000];
const MAX_JSON = 1024 * 1024;

/** Resolves the exit code: the command's own, 128 + n after signal n (as a shell gives it), 127 when it cannot start. */
export async function runEntry(work: string, registry = REGISTRY): Promise<number> {
  const { command, cwd, install } = JSON.parse(readFileSync(path.join(work, COMMAND_FILE), "utf8")) as { command: string[]; cwd: string; install?: true };
  // `ax`: a new file, written at its end by both streams. The command writes it itself, so it is there after a kill too.
  const out = openSync(path.join(work, OUTPUT_FILE), "ax", 0o644);
  if (install === true) return runInstall(work, out, registry);
  return new Promise<number>((resolve) => {
    const child = spawn(command[0] as string, command.slice(1), { cwd: path.join(work, REPO_DIR, cwd), stdio: ["ignore", out, out], shell: false });
    child.once("error", () => resolve(127));
    child.once("exit", (code, signal) => resolve(code ?? 128 + (signal ? constants.signals[signal] : 0)));
  });
}

/** Whether the app has anything to install: a lockfile, a declared dependency or workspaces. */
function wantsInstall(repo: string): boolean {
  if (["package-lock.json", "npm-shrinkwrap.json"].some((f) => existsSync(path.join(repo, f)))) return true;
  if (!existsSync(path.join(repo, "package.json"))) return false;
  let p: unknown;
  try { p = JSON.parse(readFileSync(path.join(repo, "package.json"), "utf8")); } catch { return true; } // npm says what is wrong with it
  const fields = p as Record<string, unknown> | null;
  return ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies", "workspaces"].some((k) => {
    const v = fields?.[k];
    return typeof v === "object" && v !== null && Object.keys(v).length > 0;
  });
}

/**
 * Decision 16: installs the checkout's locked dependencies, in two steps that tell the causes of a failure apart. The first
 * runs no script and fills the cache, so npm's own code says whose fault a failure is. The second is the ordinary install
 * with its scripts and without the network, so its failure is never the registry's.
 */
async function runInstall(work: string, out: number, registry: string): Promise<number> {
  const repo = path.join(work, REPO_DIR);
  if (!wantsInstall(repo)) return 0;
  // npm 10.9's own retries never end when the bytes do not fit the lockfile, so it gets none and the fetch is tried again here.
  // The cache lies beside the checkout: `/tmp` is small, and only `repo` is copied for the tests.
  const args = ["ci", "--no-audit", "--no-fund", "--no-update-notifier", "--include=dev", "--include=optional", "--fetch-retries=0", "--cache", path.join(work, "npm-cache"), `--registry=${registry}`];
  for (let i = 0; ; i++) {
    const fetched = await npm(repo, [...args, "--ignore-scripts", "--json"], "pipe", out);
    if (fetched.code === 0 && optionalsIn(repo)) break;
    if (fetched.code !== 0) {
      let code: unknown;
      try { code = (JSON.parse(fetched.stdout) as { error?: { code?: unknown } }).error?.code; } catch { /* unknown */ }
      if (typeof code === "string" && COMMIT_FAULTS.has(code)) return INSTALL_REFUSED;
    }
    const wait = RETRY_MS[i];
    if (wait === undefined) return INSTALL_UNKNOWN;
    await new Promise((r) => setTimeout(r, wait));
  }
  const installed = await npm(repo, [...args, "--offline"], out, out);
  return installed.code === 0 ? 0 : installed.code === null ? INSTALL_UNKNOWN : INSTALL_REFUSED;
}

interface Locked {
  optional?: boolean; os?: string[]; cpu?: string[]; libc?: string[]; link?: boolean; resolved?: string;
  dependencies?: object; devDependencies?: object; optionalDependencies?: object; peerDependencies?: object;
}

/**
 * Whether every optional package that is meant for this platform is there. npm leaves one out without a word when its
 * download fails, so without this an outage would look like a commit whose tests fail.
 */
function optionalsIn(repo: string): boolean {
  const file = ["npm-shrinkwrap.json", "package-lock.json"].map((f) => path.join(repo, f)).find((f) => existsSync(f));
  if (file === undefined) return true;
  const { packages } = JSON.parse(readFileSync(file, "utf8")) as { packages?: Record<string, Locked> };
  const glibc = (process.report.getReport() as { header?: { glibcVersionRuntime?: string } }).header?.glibcVersionRuntime;
  // npm's rule for these lists: a name to be there, or `!name` to keep away.
  const fits = (list: string[] | undefined, own: string): boolean =>
    !Array.isArray(list) || list.length === 0 || list.includes("any") || (!list.includes(`!${own}`) && (list.includes(own) || list.every((v) => String(v).startsWith("!"))));
  const locked = new Map(Object.entries(packages ?? {}));
  // From the app and its workspaces along the lockfile: what only a left-out package needs is left out with it.
  const seen = new Set<string>();
  const open = [...locked.keys()].filter((at) => !/(^|\/)node_modules\//.test(at));
  for (let at = open.pop(); at !== undefined; at = open.pop()) {
    const p = locked.get(at);
    if (p === undefined || seen.has(at)) continue;
    seen.add(at);
    if (p.optional === true) {
      if (!(fits(p.os, process.platform) && fits(p.cpu, process.arch) && fits(p.libc, glibc ? "glibc" : "musl"))) continue;
      if (!existsSync(path.join(repo, at))) return false;
    }
    if (p.link === true) { if (typeof p.resolved === "string") open.push(p.resolved); continue; }
    for (const name of Object.keys({ ...p.dependencies, ...p.devDependencies, ...p.optionalDependencies, ...p.peerDependencies })) {
      // Node's own search: below this package first, then upwards.
      for (let dir: string | null = at; dir !== null; dir = dir === "" ? null : dir.slice(0, Math.max(0, dir.lastIndexOf("/")))) {
        const found = dir === "" ? `node_modules/${name}` : `${dir}/node_modules/${name}`;
        if (locked.has(found)) { open.push(found); break; }
      }
    }
  }
  return true;
}

/** `code` is null when npm could not start or was killed. */
function npm(cwd: string, args: string[], stdout: "pipe" | number, log: number): Promise<{ code: number | null; stdout: string }> {
  return new Promise((resolve) => {
    const child = spawn("npm", args, { cwd, stdio: ["ignore", stdout, log], shell: false });
    let text = "";
    child.stdout?.setEncoding("utf8").on("data", (d: string) => { if (text.length < MAX_JSON) text += d; });
    child.once("error", () => resolve({ code: null, stdout: "" }));
    child.once("close", (code) => resolve({ code, stdout: text }));
  });
}
