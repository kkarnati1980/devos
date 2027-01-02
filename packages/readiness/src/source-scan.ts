// S6-b-1a (docs/modules/S6.md): DevOS's own checks of one commit's source, read from a bare clone that DevOS fetched. The
// app's code is data here: nothing of it runs, and nothing in it can set how it is read (decisions 5, 6 and 12).
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import { dirname, join, posix } from "node:path";
import { EDITED_CHECKS, provenBy, ReadinessError, type StandardCheck } from "./index.js";

/** Where a finding is (`object`: the git blob, which may be an earlier version of `file`), and the rule that found it. Never the matched text: it can be the secret itself (decision 10). */
export interface Finding { rule: string; file: string; line: number | null; object: string | null }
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
const LEAD = 512;
const PIECE = 9_400;
const STEP = 2_800;

const failed = (message: string): never => { throw new ReadinessError("scan_failed", message); };

/**
 * Codex PR588-r1: a scan's own directory is made and removed inside its error handling, so a full disk (an outage,
 * decision 8) is `scan_failed` like any other, and a failed removal never replaces the error that came first.
 */
async function withScratch<T>(prefix: string, what: string, body: (dir: string) => Promise<T>): Promise<T> {
  let dir: string;
  try { dir = mkdtempSync(join(tmpdir(), prefix)); } catch { return failed("no directory could be made for the scan"); }
  let out: T;
  try { out = await body(dir); } catch (e) {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* the first error is the one reported */ }
    if (e instanceof ReadinessError) throw e;
    return failed(what);
  }
  try { rmSync(dir, { recursive: true, force: true }); } catch { return failed("the scan's files could not be removed"); }
  return out;
}

interface Ran { code: number; out: Buffer; err: string }
function run(cmd: string, args: string[], { timeoutMs = TIMEOUT_MS, input, maxBuffer = MAX_OUTPUT }: { timeoutMs?: number; input?: string; maxBuffer?: number } = {}): Promise<Ran> {
  return new Promise((resolve, reject) => {
    const child = execFile(cmd, args, {
      // No setting of the host, of the user or of an earlier command reaches git or the scanner.
      env: { PATH: process.env.PATH, HOME: devNull, GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0", GIT_NO_REPLACE_OBJECTS: "1", GIT_NO_LAZY_FETCH: "1", LC_ALL: "C" },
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

interface Entry { mode: string; id: string; path: string }
/** Checks that the clone can be trusted to hold the whole commit, and lists its files. */
async function tree(src: SourceInput): Promise<Entry[]> {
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
/** The most that a scan itself writes to the disk. A small clone can hold far more than its size. What gitleaks takes is for the caller to limit (decision 12). */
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
async function eachBlob(src: SourceInput, ids: readonly string[], use: (id: string, bytes: Buffer) => void, written: (id: string, size: number) => number = () => 0): Promise<number> {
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

const result = (check: string, findings: Finding[]): ScanResult =>
  ({ check, ok: findings.length === 0, total: findings.length, findings: findings.slice(0, MAX_FINDINGS) });
const at = (rule: string, f: Pick<Entry, "path" | "id">): Finding => ({ rule, file: shown(f.path), line: null, object: f.id });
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
export function privateKeys(bytes: Buffer): { line: number; text: string; whole: boolean }[] {
  if (!bytes.includes("PRIVATE KEY")) return [];
  const s = bytes.toString("latin1");
  const keys: { line: number; text: string; whole: boolean }[] = [];
  let line = 1, counted = 0;
  for (const m of s.matchAll(/-----BEGIN[ A-Z0-9_-]{0,100}?PRIVATE KEY(?: BLOCK)?-----/gi)) {
    const from = m.index + m[0].length;
    const next = /-----(?:BEGIN|END)/gi;
    next.lastIndex = from;
    const end = next.exec(s)?.index ?? s.length; // a key whose END line was left out is still a key
    if (!/[A-Za-z0-9+/=]{40}/.test(s.slice(from, Math.min(end, from + 440)))) continue;
    for (; counted < m.index; counted++) if (s.charCodeAt(counted) === 10) line += 1;
    // As gitleaks gives it: with its END line. `whole`: that line is all there, and not cut off by the end of a piece.
    const foot = /^-----END[ A-Z0-9_-]{0,100}?KEY(?: BLOCK)?-----/i.exec(s.slice(end, end + 130))?.[0];
    keys.push({ line, text: s.slice(m.index, end) + (foot ?? ""), whole: foot !== undefined });
  }
  return keys;
}

/** The few endings that some of gitleaks's rules ask for; none of them is on its list of paths to skip. */
const RULE_ENDING = /(nuget\.config|\.(?:tf|hcl|php|ya?ml|p12|pfx))$/i;

/**
 * F1-1: gitleaks over every version of every file that any commit up to `sha` held, each as a whole file under a name that
 * DevOS chose (decision 12). `gitleaks` is the path of DevOS's own binary.
 */
export async function secretScan(src: SourceInput, gitleaks: string): Promise<ScanResult> {
  const files = await tree(src);
  return withScratch("s6-secrets-", "the commit's files could not be written or read", async (dir) => {
    const config = join(dir, "rules.toml"), report = join(dir, "report.json"), none = join(dir, "none"), blobs = join(dir, "blobs");
    writeFileSync(config, RULES);
    mkdirSync(none);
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
    const r = await run(gitleaks, [
      "dir", blobs, "--config", config, "--gitleaks-ignore-path", none, "--ignore-gitleaks-allow", "--redact=100", "--no-banner", "--no-color",
      "--exit-code", String(LEAKS), "--report-format", "json", "--report-path", report,
    ], { timeoutMs: src.timeoutMs });
    // The scanner's own error code is 1; some read errors it only logs.
    if ((r.code !== 0 && r.code !== LEAKS) || /\b(ERR|FTL)\b/.test(r.err) || !existsSync(report)) failed("gitleaks did not finish");
    const found = JSON.parse(readFileSync(report, "utf8")) as { RuleID: string; File: string; StartLine: number }[];
    if ((r.code === LEAKS) !== found.length > 0) failed("gitleaks's report does not match its exit code");
    const now = new Map(files.map((f) => [f.id, f.path]));
    const seen = new Map<string, Finding>(); // pieces overlap, and one version can have several names
    // Pre-review (the class of Codex PR591-r3's medium): a blob's first name is read once, never by copying its set of
    // names for each finding, so many names times many findings costs no more than either.
    const place = (id: string): Pick<Entry, "path" | "id"> => ({ path: now.get(id) ?? names.get(id)!.values().next().value ?? "", id });
    for (const [id, lines] of keys) for (const line of lines) seen.set(`private-key ${id} ${line}`, { ...at("private-key", place(id)), line });
    for (const f of found) {
      const [, id, piece] = /([0-9a-f]{40})-(\d+)[^/]*$/.exec(f.File) ?? failed("gitleaks named a file that it was not given");
      const first = starts.get(id!)?.[Number(piece)] ?? failed("gitleaks named a file that it was not given");
      const line = f.StartLine > LEAD ? first + f.StartLine - LEAD - 1 : null; // null: the rule looks at the name only
      seen.set(`${f.RuleID} ${id} ${line}`, { ...at(f.RuleID, place(id!)), line });
    }
    return result("F1-1", [...await notAsStored(src, files), ...seen.values()]);
  });
}

/** A git blob id, so a file is compared with the template's own without any checkout rule. */
const blobId = (bytes: Buffer): string => createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");

/** The modules that have an add-on in `templates/golden-path/addons` (S3). */
const ADDON_MODULE = /^SM-(?:0[1-9]|1[0-8])$/;
function addonTest(template: string, module: string, check: string): string | undefined {
  let manifest: { checks?: Record<string, unknown> };
  try { manifest = JSON.parse(readFileSync(join(template, "addons", module, "addon.json"), "utf8")) as typeof manifest; } catch { return failed(`the add-on manifest of ${module} could not be read`); }
  if (manifest === null || typeof manifest !== "object") return failed(`the add-on manifest of ${module} is not understood`);
  // Codex PR588-r2: a manifest without a `checks` map is as broken as a missing one.
  const checks = manifest.checks;
  if (checks === null || typeof checks !== "object" || Array.isArray(checks)) return failed(`the add-on manifest of ${module} is not understood`);
  const file = checks[check];
  return file === undefined ? undefined : typeof file === "string" ? file : failed(`the add-on manifest of ${module} is not understood`);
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
    const own = CORE_TESTS[c.id];
    // Codex PR588-r1: every SM-01..SM-18 module has an add-on (S3), so a missing manifest is a broken install of DevOS,
    // never an app's own test, and it fails closed. Only the Full modules (SM-C1..C3) and the floor have none.
    if (own === undefined && !ADDON_MODULE.test(c.module)) continue; // the app's own test
    const file = own?.slice("core/".length) ?? addonTest(template, c.module, c.id);
    if (file === undefined) continue; // the add-on does not test this check: the app's own test
    let bytes: Buffer;
    try { bytes = readFileSync(join(template, own ?? join("addons", c.module, "files", file))); } catch { return failed(`the template's test for ${c.id} could not be read`); }
    const same = ids.get(file) === blobId(bytes);
    if (c.id === "SM-11-L1" && same) out.push({ check: c.id, reason: "demo_unchanged" });
    else if (!same && !(EDITED_CHECKS.includes(c.id) && ids.has(file))) out.push({ check: c.id, reason: "test_changed" });
  }
  return out;
}
