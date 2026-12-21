// S6-b-1 (docs/modules/S6.md): DevOS's own checks of one commit's source, read from a bare clone that DevOS fetched. The
// app's code is data here: nothing of it runs, and nothing in it can set how it is read (decisions 5, 6 and 12).
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { EDITED_CHECKS, provenBy, ReadinessError, type StandardCheck } from "./index.js";

/** Where a finding is (`object`: the git blob, which may be an earlier version of `file`), and the rule that found it. Never the matched text: it can be the secret itself (decision 10). */
export interface Finding { rule: string; file: string; line: number | null; object: string | null; package?: string; /** F1-3: the variable. */ name?: string }
export interface ScanResult { check: string; ok: boolean; total: number; findings: Finding[] }
export interface SourceInput {
  /** A bare, complete clone made by DevOS. */
  repo: string;
  sha: string;
  /** The deadline of each program (default 5 minutes). */
  timeoutMs?: number;
  /** The most a scan may write to the disk, in bytes (default and ceiling `MAX_WRITTEN`). */
  maxWritten?: number;
}

/** Findings kept per check; `total` always says how many there were. */
export const MAX_FINDINGS = 200;
const TIMEOUT_MS = 5 * 60_000;
const MAX_OUTPUT = 64 * 1024 * 1024;
const LEAKS = 9;
/** Gitleaks's default rules, as they are. */
const RULES = "[extend]\nuseDefault = true\n";
/**
 * Gitleaks 8.21.2 looks at a file 10,000 bytes at a time and misses what lies across two of those, and it skips a file
 * that its first bytes make look like an archive or an image. So it gets pieces that DevOS cut: each is looked at in one
 * go, begins with more empty lines than such a mark lies deep (below 300, or beyond 32,000), and overlaps the next one by
 * 6,600 bytes, more than a private key of 8,192 bits.
 */
export const LEAD = 512;
export const PIECE = 9_400;
const STEP = 2_800;

export const failed = (message: string): never => { throw new ReadinessError("scan_failed", message); };

/** Hard limits that the kernel holds a program to: its writable memory, and the size of any file that it writes. In bytes. */
export interface Limits { memory: number; file: number }
/**
 * Puts limits on a program. The shell sets them on itself and then becomes the program, so whatever that starts has them
 * too, and nothing of the app is in the shell's text. A lower memory limit that is there already stays. `ulimit` counts memory in KiB and files in blocks of 512 bytes.
 */
export const limited = (cmd: string, args: readonly string[], { memory, file }: Limits): [string, string[]] =>
  ["/bin/sh", ["-c", 'ulimit -c 0; has=$(ulimit -H -d); m=$1; case "$has" in unlimited) ;; ""|*[!0-9]*) exit 126 ;; *) [ "$has" -ge "$m" ] || m=$has ;; esac; ulimit -d "$m" && ulimit -f "$2" && shift 2 && exec "$@"', "sh", String(Math.floor(memory / 1024)), String(Math.floor(file / 512)), cmd, ...args]];
/** Gitleaks keeps every match in memory and then writes them all, so the app decides how much it asks for (decision 15). A report longer than `MAX_OUTPUT` would not be read. */
const GITLEAKS_LIMITS: Limits = { memory: 1024 ** 3, file: MAX_OUTPUT + 512 };

interface Ran { code: number; out: Buffer; err: string }
export function run(cmd: string, args: string[], { timeoutMs = TIMEOUT_MS, input, maxBuffer = MAX_OUTPUT, env = {}, cwd, limits }: { timeoutMs?: number; input?: string; maxBuffer?: number; env?: Record<string, string | undefined>; cwd?: string; limits?: Limits } = {}): Promise<Ran> {
  return new Promise((resolve, reject) => {
    const child = execFile(...(limits === undefined ? [cmd, args] as [string, string[]] : limited(cmd, args, limits)), {
      // No setting of the host, of the user or of an earlier command reaches git or the scanner.
      env: { PATH: process.env.PATH, HOME: devNull, GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0", GIT_NO_REPLACE_OBJECTS: "1", GIT_NO_LAZY_FETCH: "1", LC_ALL: "C", ...env },
      cwd,
      timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer, encoding: "buffer",
    }, (e, out, err) => {
      // A program that did not start, was killed or said too much has no exit code of its own.
      if (e && typeof e.code !== "number") reject(new ReadinessError("scan_failed", `${cmd.split("/").pop()} did not finish`));
      else resolve({ code: e ? Number(e.code) : 0, out, err: err.toString("utf8") });
    });
    child.stdin?.on("error", () => {}); // the program ended first: its exit code says so
    child.stdin?.end(input ?? "");
  });
}
async function git({ repo, timeoutMs }: SourceInput, args: string[], more: { input?: string; maxBuffer?: number } = {}): Promise<Buffer> {
  const r = await run("git", ["--git-dir", repo, ...args], { timeoutMs, ...more });
  return r.code === 0 ? r.out : failed(`git ${args[0]} failed`);
}
const text = async (src: SourceInput, args: string[]): Promise<string> => (await git(src, args)).toString("utf8").trim();

export interface Entry { mode: string; id: string; path: string }
/** Checks that the clone can be trusted to hold the whole commit, and lists its files. */
export async function tree(src: SourceInput): Promise<Entry[]> {
  if (!/^[0-9a-f]{40}$/.test(src.sha)) throw new ReadinessError("bad_input", "sha must be 40 lower-case hex characters");
  if ((await text(src, ["rev-parse", "--is-bare-repository"])) !== "true") failed("the clone is not bare");
  if ((await text(src, ["rev-parse", "--is-shallow-repository"])) !== "false") failed("the clone is shallow");
  if ((await text(src, ["cat-file", "-t", src.sha])) !== "commit") failed("the commit is not in the clone");
  // latin1 keeps every byte of a name, also of one that is not UTF-8.
  return (await git(src, ["ls-tree", "-r", "-z", "--full-tree", src.sha])).toString("latin1").split("\0").filter(Boolean).map((l) => {
    const m = /^(\d{6}) \w+ ([0-9a-f]{40})\t([\s\S]+)$/.exec(l);
    return m ? { mode: m[1]!, id: m[2]!, path: m[3]! } : failed("git ls-tree gave a line that could not be read");
  });
}
const shown = (path: string): string => Buffer.from(path, "latin1").toString("utf8");

const MAX_BATCH = 32 * 1024 * 1024;
/** The most that a scan itself writes to the disk. A small clone can hold far more than its size. What gitleaks takes has limits of its own (decision 15). */
export const MAX_WRITTEN = 2 * 1024 ** 3;
const BLOCK = 4_096;
/** A file takes whole blocks, and one more for its entry. */
const onDisk = (size: number): number => (Math.ceil(size / BLOCK) + 1) * BLOCK;
/** Throws once `timeoutMs` is over: writing has its own deadline, like each program. */
function deadline({ timeoutMs = TIMEOUT_MS }: SourceInput): () => void {
  const until = performance.now() + timeoutMs;
  return () => { if (performance.now() > until) failed("the files could not be written in time"); };
}
/**
 * Gives each blob's raw bytes, as git stores them: no attribute, filter or line-ending rule of the app plays a part.
 * `written`: what `use` will write for a blob of that size; over the limit in all, nothing is read or written.
 */
export async function eachBlob(src: SourceInput, ids: readonly string[], use: (id: string, bytes: Buffer) => void, written: (id: string, size: number) => number = () => 0): Promise<number> {
  if (ids.length === 0) return 0;
  const sizes = (await git(src, ["cat-file", "--batch-check=%(objectname) %(objecttype) %(objectsize)"], { input: `${ids.join("\n")}\n` })).toString("utf8").trim().split("\n").map((l) => l.split(" "));
  if (sizes.length !== ids.length) failed("git cat-file left an object out");
  const blobs = sizes.map(([id, type, size], i) => (id !== undefined && id === ids[i] && type !== "missing" && type !== undefined ? { id, type, size: Number(size) } : failed("an object is missing from the clone"))).filter((b) => b.type === "blob");
  if (blobs.reduce((sum, b) => sum + written(b.id, b.size), 0) > Math.min(src.maxWritten ?? MAX_WRITTEN, MAX_WRITTEN)) failed("the files are too large to scan");
  for (let i = 0; i < blobs.length;) {
    const batch: typeof blobs = [];
    let bytes = 0;
    while (i < blobs.length && (batch.length === 0 || bytes + blobs[i]!.size <= MAX_BATCH)) { bytes += blobs[i]!.size; batch.push(blobs[i]!); i += 1; }
    const out = await git(src, ["cat-file", "--batch"], { input: `${batch.map((b) => b.id).join("\n")}\n`, maxBuffer: bytes + batch.length * 100 + 1024 });
    let at = 0;
    for (const b of batch) {
      const head = `${b.id} blob ${b.size}\n`;
      if (out.toString("latin1", at, at + head.length) !== head) failed("git cat-file gave another object");
      at += head.length;
      use(b.id, out.subarray(at, at + b.size));
      at += b.size + 1;
    }
  }
  return blobs.length;
}

export const result = (check: string, findings: Finding[]): ScanResult =>
  ({ check, ok: findings.length === 0, total: findings.length, findings: findings.slice(0, MAX_FINDINGS) });
export const at = (rule: string, f: Pick<Entry, "path" | "id">): Finding => ({ rule, file: shown(f.path), line: null, object: f.id });
/** What would make the built source differ from the bytes that were scanned: files of another repo, and rewriting at checkout. */
async function notAsStored(src: SourceInput, files: Entry[]): Promise<Finding[]> {
  const rewrites = new Set<string>();
  await eachBlob(src, [...new Set(files.filter((f) => /(^|\/)\.gitattributes$/i.test(f.path) && f.mode !== "160000").map((f) => f.id))], (id, bytes) => {
    // The words anywhere, in a comment too: reading the file as git does would be a second thing to get wrong.
    if (/working-tree-encoding|filter|\bident\b/.test(bytes.toString("latin1"))) rewrites.add(id);
  }, (_, size) => size); // read whole into memory, so they count towards the limit like what is written
  return [...files.filter((f) => f.mode === "160000").map((f) => at("submodule", f)), ...files.filter((f) => /(^|\/)\.gitattributes$/i.test(f.path) && rewrites.has(f.id)).map((f) => at("rewritten_on_checkout", f))];
}

/**
 * Private keys, by DevOS's own rule, beside gitleaks's. Gitleaks reads from a BEGIN line to the next END or BEGIN line and
 * drops what it read when the word "false" is in it, so a line of code before a key could hide the key. Here each BEGIN
 * line is judged by what follows it up to the next BEGIN or END, or the end of the file: a run of 40 base64 characters, which every line but the
 * last of a key has, also when the key is written as a string. The run begins within 400 characters (an encrypted or a PGP
 * key has some lines of its own first), so a library that holds both a marker and the base64 alphabet is no key.
 */
export function privateKeys(bytes: Buffer): { at: number; line: number; text: string; cut: boolean }[] {
  if (!bytes.includes("PRIVATE KEY")) return [];
  const s = bytes.toString("latin1");
  const keys: { at: number; line: number; text: string; cut: boolean }[] = [];
  let line = 1, counted = 0;
  for (const m of s.matchAll(/-----BEGIN[ A-Z0-9_-]{0,100}?PRIVATE KEY(?: BLOCK)?-----/gi)) {
    const from = m.index + m[0].length;
    const next = /-----(?:BEGIN|END)/gi;
    next.lastIndex = from;
    const end = next.exec(s)?.index ?? s.length; // a key whose END line was left out is still a key
    if (!/[A-Za-z0-9+/=]{40}/.test(s.slice(from, Math.min(end, from + 440)))) continue;
    for (; counted < m.index; counted++) if (s.charCodeAt(counted) === 10) line += 1;
    // As gitleaks gives it: with its END line. `cut`: the bytes end before it is known whether an END line is there.
    const foot = /^-----END[ A-Z0-9_-]{0,100}?KEY(?: BLOCK)?-----/i.exec(s.slice(end, end + 130))?.[0];
    keys.push({ at: m.index, line, text: s.slice(m.index, end) + (foot ?? ""), cut: foot === undefined && end + 130 > s.length });
  }
  return keys;
}

/** The few endings that some of gitleaks's rules ask for; none of them is on its list of paths to skip. */
export const RULE_ENDING = /(nuget\.config|\.(?:tf|hcl|php|ya?ml|p12|pfx))$/i;

export interface Leak { RuleID: string; File: string; StartLine: number; Match: string; Secret: string }
/** Gitleaks over the pieces in `dir`/blobs, with DevOS's settings only. `Secret` is the value when it is not redacted: it never leaves the scan. */
export async function leaks(gitleaks: string, dir: string, timeoutMs?: number, redact = true): Promise<Leak[]> {
  const config = join(dir, "rules.toml"), report = join(dir, "report.json"), none = join(dir, "none");
  writeFileSync(config, RULES);
  mkdirSync(none, { recursive: true });
  rmSync(report, { force: true });
  const r = await run(gitleaks, [
    "dir", join(dir, "blobs"), "--config", config, "--gitleaks-ignore-path", none, "--ignore-gitleaks-allow", ...(redact ? ["--redact=100"] : []), "--no-banner", "--no-color",
    "--exit-code", String(LEAKS), "--report-format", "json", "--report-path", report,
  ], { timeoutMs, limits: GITLEAKS_LIMITS });
  // The scanner's own error code is 1; some read errors it only logs.
  if ((r.code !== 0 && r.code !== LEAKS) || /\b(ERR|FTL)\b/.test(r.err) || !existsSync(report)) failed("gitleaks did not finish");
  if (statSync(report).size > MAX_OUTPUT) failed("gitleaks found more than can be read");
  const found = JSON.parse(readFileSync(report, "utf8")) as Leak[];
  if ((r.code === LEAKS) !== found.length > 0) failed("gitleaks's report does not match its exit code");
  return found;
}

/**
 * F1-1: gitleaks over every version of every file that any commit up to `sha` held, each as a whole file under a name that
 * DevOS chose (decision 12). `gitleaks` is the path of DevOS's own binary.
 */
export async function secretScan(src: SourceInput, gitleaks: string): Promise<ScanResult> {
  const files = await tree(src);
  const dir = mkdtempSync(join(tmpdir(), "s6-secrets-"));
  try {
    const blobs = join(dir, "blobs");
    mkdirSync(blobs);
    // Every name a version ever had: some rules look at the ending only.
    const names = new Map<string, Set<string>>();
    for (const l of (await git(src, ["rev-list", "--objects", src.sha])).toString("latin1").split("\n")) if (/^[0-9a-f]{40}/.test(l)) names.set(l.slice(0, 40), new Set());
    const add = (id: string, path: string): void => void (names.get(id) ?? names.set(id, new Set()).get(id)!).add(path);
    const log = await git(src, ["log", "-z", "--raw", "--no-abbrev", "--no-renames", "--no-ext-diff", "--diff-merges=first-parent", "--full-history", "--root", "--format=", src.sha]);
    for (const m of log.toString("latin1").matchAll(/:\d{6} \d{6} [0-9a-f]{40} ([0-9a-f]{40}) [A-Z]\d*\0([^\0]+)\0/g)) if (names.has(m[1]!)) add(m[1]!, m[2]!);
    for (const f of files) if (f.mode !== "160000") add(f.id, f.path);
    const endingsOf = (id: string): Set<string> => {
      const endings = new Set([...names.get(id)!].map((n) => RULE_ENDING.exec(n)?.[1]?.toLowerCase()).filter((e) => e !== undefined));
      return endings.size === 0 ? new Set([".txt"]) : endings;
    };
    /** The line on which each piece begins. */
    const starts = new Map<string, number[]>();
    const keys = new Map<string, number[]>();
    const inTime = deadline(src);
    const count = await eachBlob(src, [...names.keys()], (id, bytes) => {
      const endings = endingsOf(id);
      const found = privateKeys(bytes).map((k) => k.line);
      if (found.length > 0) keys.set(id, found);
      const lines: number[] = [];
      for (let from = 0, line = 1; ; from += STEP) {
        inTime();
        lines.push(line);
        for (const e of endings) writeFileSync(join(blobs, `${id}-${lines.length - 1}${e.startsWith(".") ? "" : "."}${e}`), Buffer.concat([Buffer.alloc(LEAD, "\n"), bytes.subarray(from, from + PIECE)]), { flag: "wx" });
        if (from + PIECE >= bytes.length) break;
        for (const b of bytes.subarray(from, from + STEP)) if (b === 10) line += 1;
      }
      starts.set(id, lines);
    }, (id, size) => (Math.ceil(Math.max(0, size - PIECE) / STEP) + 1) * onDisk(LEAD + PIECE) * endingsOf(id).size);
    if (count === 0 && files.some((f) => f.mode !== "160000")) failed("no file of the commit was read");
    const found = await leaks(gitleaks, dir, src.timeoutMs);
    const now = new Map(files.map((f) => [f.id, f.path]));
    const seen = new Map<string, Finding>(); // pieces overlap, and one version can have several names
    const place = (id: string): Pick<Entry, "path" | "id"> => ({ path: now.get(id) ?? [...names.get(id)!][0] ?? "", id });
    for (const [id, lines] of keys) for (const line of lines) seen.set(`private-key ${id} ${line}`, { ...at("private-key", place(id)), line });
    for (const f of found) {
      const [, id, piece] = /([0-9a-f]{40})-(\d+)[^/]*$/.exec(f.File) ?? failed("gitleaks named a file that it was not given");
      const first = starts.get(id!)?.[Number(piece)] ?? failed("gitleaks named a file that it was not given");
      const line = f.StartLine > LEAD ? first + f.StartLine - LEAD - 1 : null; // null: the rule looks at the name only
      seen.set(`${f.RuleID} ${id} ${line}`, { ...at(f.RuleID, place(id!)), line });
    }
    return result("F1-1", [...await notAsStored(src, files), ...seen.values()]);
  } catch (e) {
    if (e instanceof ReadinessError) throw e;
    return failed("the commit's files could not be written or read");
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

/** What `floorCheck` does not read, because in a checkout it is build output. Committed, it is source. */
const UNREAD = /(^|\/)(node_modules|\.git)(\/|$)|^(dist|build|coverage)(\/|$)/;

/** Runs `floorCheck` and writes its whole list to a file: its own command prints text of the app, and can lose its end. `check` is not the first argument: floor-check would take itself for the command. */
const CHECK = `import { writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
const [dir, out, check] = process.argv.slice(1);
const { floorCheck } = await import(pathToFileURL(check).href);
writeFileSync(out, JSON.stringify({ fails: floorCheck(dir) }));`;

/** The one file that `floorCheck` does not judge, because it holds the only client allowed. */
const SAFE_FETCH = "src/safe-fetch.mjs";
const blobId = (bytes: Buffer): string => createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");

/** F2-1, and what the same check finds for F1-4. */
export interface FloorScans { clients: ScanResult; browser: ScanResult }
export const rawClientScan = async (src: SourceInput, floorCheck: string, template: string): Promise<ScanResult> => (await floorScan(src, floorCheck, template)).clients;
/**
 * F2-1 and F1-4: S3's static check over the commit's files. `floorCheck` is the path of DevOS's own `scripts/template/floor-check.mjs`,
 * `template` that of its `templates/golden-path`: the file that the check exempts must be the template's own, byte for byte.
 * The check runs as a program, because text of the app can keep a pattern busy for ever and only a program can be stopped.
 */
export async function floorScan(src: SourceInput, floorCheck: string, template: string): Promise<FloorScans> {
  const files = await tree(src);
  const dir = mkdtempSync(join(tmpdir(), "s6-source-"));
  try {
    const work = join(dir, "tree"), report = join(dir, "report.json");
    mkdirSync(work);
    const byId = new Map<string, Entry[]>();
    const odd: Finding[] = [];
    for (const f of files) {
      if (f.mode === "160000") continue;
      // Only a hand-made tree has such a part in a name; a name that is not UTF-8 is one the check cannot open.
      if (f.path.split("/").some((p) => p === "" || p === "." || p === "..") || !Buffer.from(shown(f.path), "utf8").equals(Buffer.from(f.path, "latin1"))) odd.push(at("unreadable_name", f));
      else if (UNREAD.test(f.path)) odd.push(at("not_scanned", f));
      else if (f.mode === "120000") odd.push(at("symbolic_link", f)); // code under a second name, which the check may skip under its first
      else byId.set(f.id, [...(byId.get(f.id) ?? []), f]);
    }
    const client = files.find((f) => f.path === SAFE_FETCH);
    if (client && client.id !== blobId(readFileSync(join(template, "core", SAFE_FETCH)))) odd.push(at("safe_fetch_changed", client));
    // No link is written, so nothing here leads out of `work`.
    const inTime = deadline(src);
    await eachBlob(src, [...byId.keys()], (id, bytes) => {
      for (const f of byId.get(id)!) {
        inTime();
        const to = join(work, shown(f.path));
        mkdirSync(dirname(to), { recursive: true });
        writeFileSync(to, bytes, { flag: "wx" });
      }
    }, (id, size) => byId.get(id)!.reduce((sum, f) => sum + onDisk(size) + BLOCK * f.path.split("/").length, 0));
    const r = await run(process.execPath, ["--input-type=module", "-e", CHECK, work, report, floorCheck], { timeoutMs: src.timeoutMs });
    if (r.code !== 0 || !existsSync(report)) failed("floor-check did not finish");
    const { fails } = JSON.parse(readFileSync(report, "utf8")) as { fails: string[] };
    const read = new Map([...byId.values()].flat().map((f) => [shown(f.path), f]));
    // No name is longer, so a line's own text after it costs nothing, however often it holds ": ".
    const longest = [...read.keys()].reduce((n, p) => Math.max(n, p.length), 0);
    // One per file, however many ways it reaches the network.
    const hits: Record<string, Map<string, Finding>> = { "F2-1": new Map(), "F1-4": new Map() };
    for (const line of fails) {
      const [, check = "", rest = ""] = /^FAIL (F2-1|F1-4) ([^]*)$/.exec(line) ?? [];
      if (check === "") continue;
      let end = rest.lastIndexOf(": ", longest); // a file's name may hold ": " itself, so the longest name that fits
      while (end > 0 && !read.has(rest.slice(0, end))) end = rest.lastIndexOf(": ", end - 1);
      const f = read.get(rest.slice(0, Math.max(end, 0))) ?? failed("floor-check named a file that it was not given");
      hits[check]!.set(f.path, at(check === "F2-1" ? "raw_http_client" : "server_value_in_browser", f));
    }
    return { clients: result("F2-1", [...await notAsStored(src, files), ...odd, ...hits["F2-1"]!.values()]), browser: result("F1-4", [...hits["F1-4"]!.values()]) };
  } catch (e) {
    if (e instanceof ReadinessError) throw e;
    return failed("the commit's files could not be written");
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

/** The floor check that a test of the template's core proves. */
const CORE_TESTS: Readonly<Record<string, string>> = { "F2-2": "core/test/safe-fetch.test.mjs" };

/**
 * Decision 6: the checks whose template test in this commit does not count. Any other template test is byte for byte the
 * one in `template` (DevOS's `templates/golden-path`). The git object ids are compared, so no checkout rule plays a part.
 */
export async function templateTests(src: SourceInput, template: string, checks: readonly Pick<StandardCheck, "id" | "module" | "how">[]): Promise<{ check: string; reason: "test_changed" | "demo_unchanged" }[]> {
  const ids = new Map((await tree(src)).filter((f) => f.mode.startsWith("100")).map((f) => [shown(f.path), f.id]));
  const out: { check: string; reason: "test_changed" | "demo_unchanged" }[] = [];
  for (const c of checks) {
    if (provenBy(c) !== "test") continue;
    const addon = join(template, "addons", c.module, "addon.json");
    const own = CORE_TESTS[c.id];
    const file = own?.slice("core/".length) ?? (existsSync(addon) ? (JSON.parse(readFileSync(addon, "utf8")) as { checks: Record<string, string> }).checks[c.id] : undefined);
    if (file === undefined) continue; // the app's own test (a Full check, or a module without an add-on)
    const bytes = readFileSync(join(template, own ?? join("addons", c.module, "files", file)));
    const same = ids.get(file) === blobId(bytes);
    if (c.id === "SM-11-L1" && same) out.push({ check: c.id, reason: "demo_unchanged" });
    else if (!same && !(EDITED_CHECKS.includes(c.id) && ids.has(file))) out.push({ check: c.id, reason: "test_changed" });
  }
  return out;
}
