// M3.3-c2-a (docs/modules/M3.3.md, decision 13): what the tester role image starts. It runs the one command of
// `/work/command.json` in `/work/repo` without a shell, sends its output to `/work/output.log`, and ends with the
// command's own exit code, which the launcher reads from outside (decision 11). It reads the command before any code of
// the commit runs. It must stay free of imports outside Node, so the image needs only this file, `entry-main.js` and the package's `package.json`.
import { spawn } from "node:child_process";
import { existsSync, lstatSync, openSync, readFileSync, readdirSync, realpathSync, writeSync } from "node:fs";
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
 * that answered and has no such package or other bytes than the lockfile names; or a required package that is not for this
 * platform or engine, an unknown kind of address, or a conflict between packages. Every other code may be an outage.
 */
const COMMIT_FAULTS = new Set(["EUSAGE", "EJSONPARSE", "E404", "ETARGET", "EINTEGRITY", "EBADPLATFORM", "EBADENGINE", "EUNSUPPORTEDPROTOCOL", "ERESOLVE"]);
/** A request that got no answer, or one that says nothing about the package. */
const FAILED = /^http fetch GET (?!200 |304 |404 )\d{3} |^http fetch GET .+ attempt \d+ failed with (?!EINTEGRITY$)/;
/** The waits before the second and third try of a fetch whose failure may be an outage. */
const RETRY_MS = [1_000, 4_000];
const MAX_JSON = 1024 * 1024;
/** Settings the tests' own npm calls must see, whatever a `.npmrc` of the checkout says (an environment setting outranks a project file). */
const NPM_FIXED = { npm_config_ignore_scripts: "false", npm_config_script_shell: "/bin/sh", npm_config_dry_run: "false", npm_config_package_lock_only: "false", npm_config_usage: "false" };
/** The only settings a checkout's root `.npmrc` may hold (each is harmless to what the install checks, or is set again by argument). */
const NPMRC_ALLOWED = new Set(["save-exact", "engine-strict", "legacy-peer-deps", "strict-peer-deps", "fund", "audit", "update-notifier", "loglevel", "progress", "ignore-scripts", "dry-run", "package-lock-only", "logs-max", "prefer-online", "cache-max"]);

/** Resolves the exit code: the command's own, 128 + n after signal n (as a shell gives it), 127 when it cannot start. */
export async function runEntry(work: string, registry = REGISTRY): Promise<number> {
  const { command, cwd, install } = JSON.parse(readFileSync(path.join(work, COMMAND_FILE), "utf8")) as { command: string[]; cwd: string; install?: true };
  // `ax`: a new file, written at its end by both streams. The command writes it itself, so it is there after a kill too.
  const out = openSync(path.join(work, OUTPUT_FILE), "ax", 0o644);
  if (install === true) return runInstall(work, out, registry);
  // AT4, decisions 3 and 13: the checkout is the commit's own, and a script of the install may have swapped `repo` itself or
  // a folder in it for a link. So the root must be a real folder (not a link) at its place under the run folder, read once
  // here, and `cwd` must resolve under that root. What runs is the path read here: nothing is looked up again afterwards.
  let dir: string;
  try {
    const place = path.join(realpathSync(work), REPO_DIR);
    if (!lstatSync(place).isDirectory() || realpathSync(place) !== place) { writeSync(out, "tester: the checkout is not a plain folder of this run\n"); return 127; }
    dir = realpathSync(path.join(place, cwd));
    if (dir !== place && !dir.startsWith(place + path.sep)) { writeSync(out, "tester: the command's folder is outside the checkout\n"); return 127; }
    // The `.npmrc` files npm reads for this command (`dir` up to the root) are checked again: an install script may have written one.
    for (let d = dir; ; d = path.dirname(d)) {
      if (!npmrcAllowed(path.join(d, ".npmrc")) || [...OTHER_CONFIG].some((n) => existsSync(path.join(d, n)) && !otherConfigAllowed(path.join(d, n)))) { writeSync(out, "tester: a .npmrc of the checkout holds a setting the tests do not allow\n"); return 127; }
      if (d === place) break;
    }
  } catch { return 127; }
  return new Promise<number>((resolve) => {
    // Pre-review r4: whichever `.npmrc` npm finds from `dir` up (a nested one too), environment settings outrank it, so the
    // command's own npm calls (`npm test` and its pre/post scripts) run scripts, with a real shell, and are no dry run.
    const child = spawn(command[0] as string, command.slice(1), { cwd: dir, stdio: ["ignore", out, out], shell: false, env: { ...process.env, ...NPM_FIXED } });
    child.once("error", () => resolve(127));
    child.once("exit", (code, signal) => resolve(code ?? 128 + (signal ? constants.signals[signal] : 0)));
  });
}

/** Config files of the other programs a plan may name (plan.ts PROGRAMS). Decision 16 installs with npm only; these are refused when they name a shell for scripts or another program to run instead of the tool (PR601 pre-review r5). */
const OTHER_CONFIG = new Set(["pnpm-workspace.yaml", ".yarnrc", ".yarnrc.yml", "bunfig.toml"]);
const OTHER_CONFIG_BAD = /script[-_]?shell|yarn[-_]?path/i;
function otherConfigAllowed(f: string): boolean {
  try { return lstatSync(f).isFile() && !OTHER_CONFIG_BAD.test(readFileSync(f, "utf8")); } catch { return false; }
}

/** One `.npmrc`: absent (ENOENT) is fine; a link, another kind of file, a read error or any line that is not a comment or an allowed plain `key=value` is not. */
function npmrcAllowed(f: string): boolean {
  let text: string;
  try {
    if (!lstatSync(f).isFile()) return false;
    text = readFileSync(f, "utf8");
  } catch (e) { return (e as NodeJS.ErrnoException).code === "ENOENT"; }
  return text.split(/\r\n|\r|\n/).every((l) => { const t = l.replace(/^\uFEFF/, "").trim(); return t === "" || /^[;#]/.test(t) || NPMRC_ALLOWED.has(/^([a-z][a-z-]*)\s*=/.exec(t)?.[1] ?? ""); });
}

/** Every `.npmrc` under `dir` (not in `node_modules` or `.git`) passes `npmrcAllowed`. A folder that cannot be read fails. */
function npmrcsAllowed(dir: string): boolean {
  let names;
  try { names = readdirSync(dir, { withFileTypes: true }); } catch { return false; }
  for (const e of names) {
    if (e.name === ".npmrc") { if (!npmrcAllowed(path.join(dir, e.name))) return false; }
    else if (OTHER_CONFIG.has(e.name)) { if (!otherConfigAllowed(path.join(dir, e.name))) return false; }
    else if (e.isDirectory() && e.name !== "node_modules" && e.name !== ".git" && !npmrcsAllowed(path.join(dir, e.name))) return false;
  }
  return true;
}

/** "absent" only for ENOENT; a link or any other kind of file is "other" (npm reads the link from the checkout, this process from another folder). */
function kindOf(f: string): "absent" | "file" | "other" {
  try { return lstatSync(f).isFile() ? "file" : "other"; } catch (e) { return (e as NodeJS.ErrnoException).code === "ENOENT" ? "absent" : "other"; }
}

/** Whether the app has anything to install: a lockfile, a declared dependency or workspaces. Null: a link or an unreadable file, so the commit is refused. */
function wantsInstall(repo: string): boolean | null {
  const kinds = ["package-lock.json", "npm-shrinkwrap.json", "package.json"].map((f) => kindOf(path.join(repo, f)));
  if (kinds.includes("other")) return null;
  if (kinds[0] === "file" || kinds[1] === "file") return true;
  if (kinds[2] === "absent") return false;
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
 * runs no script and fills the cache, so npm's own code and log say whose fault a failure is. The second is the ordinary install
 * with its scripts and without the network, so its failure is never the registry's.
 */
async function runInstall(work: string, out: number, registry: string): Promise<number> {
  const repo = path.join(work, REPO_DIR);
  // Pre-review r1 and r2 (2 Jan 2027): a `workspace` or `userconfig` setting in the checkout's `.npmrc` (in any spelling: quoted,
  // `[]`, a second file named by `globalconfig`) makes `ci` skip workspaces and their scripts, and npm has no flag that clears it.
  // One rule instead of a list of spellings: every `.npmrc` of the checkout may hold only comments and the settings of NPMRC_ALLOWED, each as
  // a plain `key=value`. Anything else is refused, so there is no install and no green evidence (decision 16).
  // Pre-review r3: a link (`.npmrc -> /proc/self/cwd/x`) is read from another folder here than by npm. Only "there is none" (ENOENT)
  // lets the install go on; a link, any other kind of file or any read error is refused.
  // PR601-r1 (pre-review r5): npm reads the `.npmrc` of the folder a command runs in, so the rule holds for every `.npmrc` of the
  // checkout outside `node_modules` (a test in `sub`, or a script that does `cd sub && npm test`), not only the root's.
  if (!npmrcsAllowed(repo)) {
    writeSync(out, "tester: a .npmrc of the checkout holds a setting the install does not allow; the install is refused\n");
    return INSTALL_REFUSED;
  }
  // PR601-r1: the check comes before this return, so a checkout with nothing to install is refused too. `script-shell` and
  // `usage` are not allowed at all: the tests' own npm calls read the same `.npmrc`, and `script-shell=/bin/true` would let
  // `npm test` exit 0 without running its script.
  const wants = wantsInstall(repo);
  if (wants === null) { writeSync(out, "tester: package.json or a lockfile of the checkout is a link or not a plain file; the install is refused\n"); return INSTALL_REFUSED; }
  if (!wants) return 0;
  // npm 10.9's own retries never end when the bytes do not fit the lockfile, so it gets none and the fetch is tried again here.
  // The cache lies beside the checkout: `/tmp` is small, and only `repo` is copied for the tests. The settings after it keep
  // the checkout's `.npmrc` from turning off the log lines that `lost` reads, or from making `ci` a dry run, a lockfile-only run or a help page (npm exits 0 for all three).
  const args = ["ci", "--no-audit", "--no-fund", "--no-update-notifier", "--include=dev", "--include=optional", "--fetch-retries=0", "--cache", path.join(work, "npm-cache"), "--prefer-online=false", "--logs-max=10", "--dry-run=false", "--package-lock-only=false", "--usage=false", "--script-shell=/bin/sh", `--registry=${registry}`];
  const logs = (n: string): string => path.join(work, "npm-logs", n);
  for (let i = 0; ; i++) {
    const fetched = await npm(repo, [...args, "--ignore-scripts", "--json", "--logs-dir", logs(`fetch-${i}`)], "pipe", out);
    if (fetched.code === 0) {
      const check = await npm(repo, [...args, "--ignore-scripts", "--offline", "--logs-dir", logs(`check-${i}`)], "ignore", "ignore");
      if (check.code === 0 && !lost(npmLog(logs(`fetch-${i}`)), npmLog(logs(`check-${i}`)))) break;
    } else {
      let code: unknown;
      try { code = (JSON.parse(fetched.stdout) as { error?: { code?: unknown } }).error?.code; } catch { /* unknown */ }
      // A conflict is worked out from what the registry said, so it counts only when every answer came.
      const unsure = code === "ERESOLVE" && (npmLog(logs(`fetch-${i}`))?.some((l) => FAILED.test(l) || l.includes("Could not fetch metadata for ")) ?? true);
      if (typeof code === "string" && COMMIT_FAULTS.has(code) && !unsure) return INSTALL_REFUSED;
    }
    const wait = RETRY_MS[i];
    if (wait === undefined) return INSTALL_UNKNOWN;
    // ADR-0011: exponential steps with jitter, so jobs that meet the same outage do not retry together.
    await new Promise((r) => setTimeout(r, Math.round(wait * (0.5 + Math.random() / 2))));
  }
  // The checkout's `.npmrc` may say `ignore-scripts=true`; the install the tests run on must run the lifecycle scripts (decision 16).
  const installed = await npm(repo, [...args, "--ignore-scripts=false", "--offline", "--logs-dir", logs("install")], out, out);
  return installed.code === 0 ? 0 : installed.code === null ? INSTALL_UNKNOWN : INSTALL_REFUSED;
}

/** The lines of npm's own log of one run, without their numbers. npm writes it in full at every loglevel, in more files when it is long. Null: there is none. */
function npmLog(dir: string): string[] | null {
  const files = existsSync(dir) ? readdirSync(dir).filter((f) => /-debug-\d+\.log$/.test(f)) : [];
  return files.length > 0 ? files.flatMap((f) => readFileSync(path.join(dir, f), "utf8").split("\n").map((l) => l.replace(/^\d+ /, ""))) : null;
}

/**
 * Whether the fetch ended well without something it wanted and the registry did not answer for. npm leaves out an optional
 * package it could not fetch, and goes on without the metadata that a version 1 lockfile lacks, so without this an outage
 * would look like a commit whose tests fail. What is missing is what the same install, run again offline, does not find in
 * the cache: npm decides itself what it wants here, so a package for another platform or engine is never asked for. The
 * registry answered when it has no such package, or sent other bytes than the lockfile names: npm leaves that package out on
 * every machine, so the tests decide.
 */
function lost(fetch: string[] | null, check: string[] | null): boolean {
  if (fetch === null || check === null) return true;
  // npm says nothing offline about a package whose lockfile entry has no integrity; its failed request shows here.
  if (fetch.some((l) => FAILED.test(l))) return true;
  // A lockfile entry without `resolved` needs the package's metadata first. npm notes it (`set`) only once it has read the
  // whole answer, and goes on without an optional package whose metadata was cut off or was no JSON. It may ask for the same
  // address more than once (two versions, or the full form after a 404), so requests and answers are counted.
  const open = new Map<string, number>();
  for (const l of fetch) {
    const asked = /^silly packumentCache (?:corgi|full):(\S+) cache-miss$/.exec(l)?.[1];
    const url = asked ?? /^silly packumentCache (?:corgi|full):(\S+) set /.exec(l)?.[1] ?? /^http fetch GET 404 (\S+) /.exec(l)?.[1];
    if (url !== undefined) open.set(url, (open.get(url) ?? 0) + (asked === undefined ? -1 : 1));
  }
  if ([...open.values()].some((n) => n > 0)) return true;
  return check.some((line) => {
    const spec = /^silly tarball no local data for (.+@https?:\/\/.+)\. Extracting by manifest\.$/.exec(line)?.[1];
    if (spec !== undefined) {
      const url = spec.slice(spec.search(/@https?:\/\//) + 1);
      return !fetch.some((l) => l.startsWith(`http fetch GET 404 ${url} `) || (l.startsWith(`warn tarball tarball data for ${spec} (`) && l.includes(" seems to be corrupted.")));
    }
    const meta = /^warn old lockfile (Could not fetch metadata for .+) NotCachedError: /.exec(line)?.[1];
    return meta !== undefined && !fetch.some((l) => l.startsWith(`warn old lockfile ${meta} HttpErrorGeneral: 404 `));
  });
}

/** `code` is null when npm could not start or was killed. */
function npm(cwd: string, args: string[], stdout: "pipe" | "ignore" | number, log: "ignore" | number): Promise<{ code: number | null; stdout: string }> {
  return new Promise((resolve) => {
    const child = spawn("npm", args, { cwd, stdio: ["ignore", stdout, log], shell: false, env: { ...process.env, ...NPM_FIXED, npm_config_ignore_scripts: args.includes("--ignore-scripts=false") ? "false" : "true" } });
    let text = "";
    child.stdout?.setEncoding("utf8").on("data", (d: string) => { if (text.length < MAX_JSON) text += d; });
    child.once("error", () => resolve({ code: null, stdout: "" }));
    child.once("close", (code) => resolve({ code, stdout: text }));
  });
}
