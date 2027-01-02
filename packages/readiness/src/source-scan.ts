// S6-b-1a (docs/modules/S6.md): DevOS's own checks of one commit's source, read from a bare clone that DevOS fetched. The
// app's code is data here: nothing of it runs, and nothing in it can set how it is read (decisions 5, 6 and 12).
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { builtinModules } from "node:module";
import { devNull, tmpdir } from "node:os";
import { dirname, join, posix } from "node:path";
import { CLIENT_PACKAGES, namesClientPackage, readJs, type JsRead } from "./js-reader.js";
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

/** What `floorCheck` does not read, because in a checkout it is build output. Committed, it is source. */
const UNREAD = /(^|\/)(node_modules|\.git)(\/|$)|^(dist|build|coverage)(\/|$)/;

/** Runs `floorCheck` and writes its whole list to a file: its own command prints text of the app, and can lose its end. `check` is not the first argument: floor-check would take itself for the command. */
const CHECK = `import { writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
const [dir, out, check] = process.argv.slice(1);
const { floorCheck } = await import(pathToFileURL(check).href);
writeFileSync(out, JSON.stringify({ fails: floorCheck(dir) }));`;

/**
 * Codex PR588-r1/r2 (b-1 design (1), "a module name is judged only in its plain form"): `floorCheck` lets code under
 * `public/` (browser code) and `test/` use fetch, but the image holds `public/` too, so server code that loads a module
 * from there would reach the network past `safeFetch` with F2-1 clean. Reading how a name resolves is a second loader to
 * get right, and the app chooses how it writes the name (escapes, percent-encoding, comments, schemes). So the rule is an
 * allow-list: a server file's module name counts only when it is written plainly (letters, digits and `_@./+-`, or
 * `node:` and such a name), and then it must not lead under `public/` or `test/` or out of the checkout. Any other form
 * (an escape, a `%`, a `data:` or `file:` URL, an interpolation) is a finding as it stands. A package.json whose `imports`
 * or `exports` map leads there is a finding too, since a bare name can reach it. A name is read past spaces and comments in one
 * pass over the text; a name made at run time is `floorCheck`'s own finding (a computed import or require).
 */
// Codex PR604-r1 (medium): a path is in the client or test folder only under it (`public/…`, `test/…`), so a regular file
// named `public` or `test` at the root is server code like any other (S6 designs (2)(c), (12)(b)). `leadsOut` still
// refuses a name that leads to the folder itself.
const CLIENT_DIR = /^(?:public|test)\//;
const PLAIN = /^(?:node:|#)?[A-Za-z0-9_@./+-]*$/; // a `#` name is judged by its package.json's `imports` map
/**
 * Codex PR588-r2, b-1 design (2), "a server file may load only what the floor check reads". Node finds a module by more
 * than its name (a directory's package.json `main`, an extensionless file, any extension under `require`), and each
 * such rule was one more way past a reader of names. So the rule no longer follows Node: a file name that server code
 * loads must end in an extension that `floorCheck` reads as code (or `.json`, which Node parses and never runs). A
 * directory, an extensionless name or any other extension is a finding as it stands. What Node may still run without
 * such a name, an extensionless file given to `node` as a program, is judged by `floorCheck` as code (`rawClientScan`).
 */
const LOADABLE = /\.(?:m?js|cjs|m?ts|cts|tsx|jsx|json)$/;
/** Whether the file name `name`, as written in `from` (plain, relative or absolute), leads under `public/`, `test/` or out. */
const leadsOut = (from: string, name: string): boolean => {
  if (name.startsWith("/")) return /(?:^|\/)(?:public|test)(?:\/|$)/.test(name);
  const at = posix.normalize(posix.join(posix.dirname(from), name));
  return at === ".." || at.startsWith("../") || /^(?:public|test)(?:\/|$)/.test(at);
};
/**
 * Codex PR591-r1, b-1 design (7), "a relative name loads only the committed file it names": CommonJS tries more than the
 * name as written (`require("./h.js")` loads `./h.js.node` when `h.js` is absent), so a relative name must resolve, as
 * written, to a regular file of the scanned tree (`regular`: committed paths whose mode is a regular file). A name
 * that names no such file is a finding as it stands, so no extension fallback is ever reached; and a committed `.node`
 * file outside `public/` and `test/` is `unreadable_code` (native code no reader judges).
 */
const intoClientCode = (from: string, name: string, regular: ReadonlySet<string>): boolean => {
  if (!PLAIN.test(name)) return true;
  if (name.startsWith("node:")) return false;
  if (name.startsWith("/")) return true; // pre-review of b-1 design (2): an absolute name may lead to any file of the image
  // Pre-review: a package name with a `.` or `..` part (`pkg/../../public/x.mjs`) leads out of the package.
  if (!name.startsWith(".")) return name.split("/").some((p) => p === "." || p === ".."); // a package: one committed under node_modules is `not_scanned`; a `#` name is its package.json's map
  return !LOADABLE.test(name) || leadsOut(from, name) || !regular.has(posix.normalize(posix.join(posix.dirname(from), name)));
};
/**
 * A package.json's fields that Node loads a file by (`main`, `bin`, and every target of `imports` and `exports`) are judged
 * as such names, `main` and `bin` also when written without `./`. An `imports` target that is a package name stays a
 * package. A `bin` target may have no extension (it is judged as code, see `UNNAMED`). A `*` pattern counts only right after a `/` and right
 * before the extension, and only where standing for `public/…` or `test/…` would not lead there. A `file:`,
 * `link:` or `portal:` dependency installs a folder under a bare name, so it must not lead under `public/` or `test/` or out.
 */
const BUILTINS = new Set(builtinModules.map((m) => m.replace(/^node:/, "")));
/** A Node built-in by any of its names: `https`, `node:https`, `https/` subpaths such as `fs/promises`, and `node:`-only ones. */
const BUILTIN = (name: string): boolean => name.startsWith("node:") || BUILTINS.has(name) || BUILTINS.has(name.split("/")[0]!);
function packageReaches(path: string, text: string, regular: ReadonlySet<string>): boolean {
  let json: unknown;
  // Pre-review: Node reads a package.json that `JSON.parse` refuses (a leading BOM, a second document), so one it cannot read fails closed.
  try { json = JSON.parse(text); } catch { return true; }
  if (!json || typeof json !== "object" || Array.isArray(json)) return false;
  const pkg = json as Record<string, unknown>;
  const targets = (v: unknown): unknown[] => (v && typeof v === "object" ? Object.values(v).flatMap(targets) : [v]);
  const badFile = (field: string) => (t: unknown): boolean => {
    if (t === null || t === false) return false; // a blocked path: nothing is loaded
    if (typeof t !== "string") return true;
    // b-1 design (4), Codex PR588-r3: an alias of a Node built-in (`"#h": "https"`) hides a raw client from every reader
    // that looks for the built-in's own name, so an `imports` target that is a built-in is a finding as it stands.
    if (field === "imports" && !t.startsWith(".") && !t.startsWith("/")) return BUILTIN(t) || intoClientCode(path, t, regular); // a package
    const name = t.startsWith(".") || t.startsWith("/") || field === "imports" || field === "exports" ? t : `./${t}`;
    if (!name.startsWith(".")) return true; // an absolute target, or an `exports` one without `./`
    const star = name.indexOf("*");
    if (star < 0) {
      if (field === "bin" && PLAIN.test(name) && UNNAMED(posix.normalize(posix.join(posix.dirname(path), name)))) return leadsOut(path, name);
      return intoClientCode(path, name, regular);
    }
    const before = name.slice(0, star), after = name.slice(star + 1);
    if (!PLAIN.test(before + after) || !before.endsWith("/") || !/^\.[A-Za-z0-9]+$/.test(after) || !LOADABLE.test(after)) return true;
    // Node refuses a `.` or `..` part in what `*` stands for, so it can still reach these folders only by naming them.
    return ["x", "public/x", "test/x"].some((part) => leadsOut(path, `${before}${part}${after}`));
  };
  const files = ["main", "bin", "imports", "exports"].some((k) => k in pkg && targets(pkg[k]).some(badFile(k)));
  // Pre-review of b-1 design (2): npm also installs a bare path (`./x`, `../x`, `/x`, `~/x`) or a local tarball as a folder.
  // b-1b design (14): the spec's form is read once, by `specForm`; only a local folder or tarball is judged here as a path.
  const badDep = (v: unknown): boolean => {
    if (typeof v !== "string") return true;
    const f = specForm(v);
    if (f.kind !== "local") return false; // a registry, alias or remote spec; an unknown form fails closed in `packageNamesClient`
    const spec = f.path;
    if (spec.startsWith("/") || spec.startsWith("~")) return true;
    const dir = spec.startsWith(".") ? spec : `./${spec}`;
    return !PLAIN.test(dir) || leadsOut(path, dir);
  };
  const ws = Array.isArray(pkg.workspaces) ? pkg.workspaces : pkg.workspaces && typeof pkg.workspaces === "object" ? (pkg.workspaces as { packages?: unknown }).packages : undefined;
  // Pre-review of the PR595-r2 fix: one work budget for every glob of this package.json, so no count of globs under the
  // length cap can hold the scan past its deadline.
  const budget = { left: GLOB_WORK };
  if (ws !== undefined && (!Array.isArray(ws) || ws.some((g) => badGlob(path, g, budget)))) return true;
  const deps = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"].some((k) => {
    const m = pkg[k];
    return m !== null && typeof m === "object" && Object.values(m).some(badDep);
  });
  return files || deps;
}
/**
 * b-1b design (14), DEADLOCKS after Codex PR595-r3 (`public/lib/client`, read by npm as a local folder, passed as a
 * registry spec; `NPM:axios@1` passed because the `npm:` test was case-sensitive). The class: each reader listed the
 * forms it refused and let every other spec through, so each form npm reads that a list missed was one more way past.
 * Now a dependency or override spec is read once, against an allow-list of the forms npm documents, with every prefix
 * read case-insensitively: a registry range or dist-tag (letters, digits and `.^~<>=|*+-` and spaces, no `/` or `:`),
 * `workspace:` and such a range, an override's `$name` reference, an `npm:` alias (`npm:name` or `npm:name@range`), an
 * explicit local folder or tarball (`file:`, `link:`, `portal:`, anything starting with `.`, `/`, `\\` or `~/`, or a
 * name ending in a tarball extension), and an explicit remote (`github:`, `gitlab:`, `bitbucket:`, `gist:`, `git:`,
 * `git+…:`, `ssh:`, `http(s):`, an scp `user@host:` form on a host npm knows, or a GitHub `owner/repo` shorthand with exactly one `/` before any `#`). A spec
 * of any other form (a second `/`, a drive letter, an unknown scheme) is `unknown` and fails closed. Under the narrowed
 * scope (S6.md, after Codex PR598-r1) only the registry, `workspace:`, `$name` and alias readings pass F2-1. Only string tests
 * and cuts are used, so a long value is read in linear time.
 */
type SpecForm =
  | { kind: "registry" }
  | { kind: "alias"; name: string }
  | { kind: "local"; path: string; tarball: boolean }
  | { kind: "remote" }
  | { kind: "unknown" };
/**
 * Codex PR604-r1 (medium), b-1b design (16), "a registry spec is a range by the grammar, or a dist-tag": a character
 * allow-list let `not a valid range` pass. A range is now read against node-semver's documented grammar (range-set,
 * `||`, hyphen ranges, comparators, `~`/`^`, x-ranges, prerelease and build parts; an optional `v`, and spaces after an
 * operator, as npm accepts), and a dist-tag is a letter, then letters, digits and `._~-`. Anything else is `unknown` and
 * fails closed. Each regex is linear (parts are split before they are tested).
 */
const NR = "(?:0|[1-9][0-9]*)";
const XR = `(?:[xX*]|${NR})`;
const PARTS = "[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*";
const PARTIAL = `v?${XR}(?:\\.${XR}(?:\\.${XR}(?:-${PARTS})?(?:\\+${PARTS})?)?)?`;
const SIMPLE = new RegExp(`^(?:<=|>=|<|>|=|~>|~|\\^)?${PARTIAL}$`);
const HYPHEN = new RegExp(`^${PARTIAL} - ${PARTIAL}$`);
const isRange = (v: string): boolean =>
  v.split("||").every((part) => {
    const r = part.trim().replace(/(<=|>=|<|>|=|~>|~|\^)\s+/g, "$1");
    return r === "" || HYPHEN.test(r.replace(/\s+/g, " ")) || r.split(/\s+/).every((c) => SIMPLE.test(c));
  });
const TAG = /^[A-Za-z][A-Za-z0-9._~-]*$/;
const RANGE = { test: (v: string): boolean => isRange(v) || TAG.test(v) };
/** A pnpm `workspace:` range: `*`, `^`, `~` or a range by the grammar (no dist-tag). */
// Codex PR604-r2: empty is judged after trimming each `||` part, so `workspace:   ` and `workspace:||` are not ranges here.
const WORKSPACE_RANGE = (v: string): boolean => v === "*" || v === "^" || v === "~" || (v.split("||").every((p) => p.trim() !== "") && isRange(v));
const TARBALL = /\.(?:tgz|tar\.gz|tar)$/i;
const PKG_NAME = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/i;
/**
 * Pre-review of design (14): hosted-git-info refuses a path with a `.` or `..` part (or an escape) even on a host it
 * knows, and npm then reads the spec as a local folder (`git@github.com:x/../public`), so such a remote spec fails closed.
 */
const remote = (bare: string): SpecForm => (/[%\\]/.test(bare) || bare.split(/[/:]/).some((p) => p === "." || p === "..") ? { kind: "unknown" } : { kind: "remote" });
/** `override`: the spec is an override's value, where npm's `$name` reference is allowed (Codex PR604-r1: nowhere else). */
function specForm(v: string, override = false): SpecForm {
  const lower = v.toLowerCase();
  const bare = v.split("#")[0]!.split("?")[0]!;
  if (/^(?:file|link|portal):/.test(lower)) { const p = v.slice(v.indexOf(":") + 1); return { kind: "local", path: p, tarball: TARBALL.test(p) }; }
  if (/^(?:https?|github|gitlab|bitbucket|gist|git|ssh|git\+[a-z0-9+.-]+):/.test(lower)) return remote(bare);
  if (lower.startsWith("npm:")) {
    const rest = v.slice(4);
    const at = rest.indexOf("@", rest.startsWith("@") ? 1 : 0);
    const name = at < 0 ? rest : rest.slice(0, at);
    const range = at < 0 ? "" : rest.slice(at + 1);
    return PKG_NAME.test(name) && RANGE.test(range) ? { kind: "alias", name } : { kind: "unknown" };
  }
  if (lower.startsWith("workspace:")) return WORKSPACE_RANGE(v.slice(10)) ? { kind: "registry" } : { kind: "unknown" };
  // Pre-review of design (14): npm reads any spec that starts with `.`, `/`, `\\` or `~/` as a file (`~1.2.3` stays a range) (`".. "` is `..`), so
  // each is a local path, judged by `badDep` as it stands (a space or other unplain character fails closed there).
  if (/^(?:[./\\]|~\/)/.test(v)) return { kind: "local", path: v, tarball: TARBALL.test(bare) };
  if (TARBALL.test(bare) && !bare.includes(":")) return { kind: "local", path: v, tarball: true };
  if (/^\$/.test(v)) return override && PKG_NAME.test(v.slice(1)) ? { kind: "registry" } : { kind: "unknown" }; // an override's reference
  if (RANGE.test(v)) return { kind: "registry" };
  // An scp form `git@host:owner/repo` is git only on a host npm knows (hosted-git-info); on any other host npm reads it
  // as a local folder (pre-review of design (14): `a@b:x/../public`), so it is `unknown` and fails closed.
  if (/^[^\s/@:]+@(?:github\.com|gitlab\.com|bitbucket\.org|gist\.github\.com):[^\s]/i.test(v)) return remote(bare);
  const slash = bare.indexOf("/");
  if (slash > 0 && bare.indexOf("/", slash + 1) < 0 && /^[A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9_.-]+$/.test(bare)) return remote(bare);
  return { kind: "unknown" };
}
/**
 * b-1b design (13)(b), Codex PR593-r3: a package.json names a module for server code in its `imports` map (each target,
 * every condition), its `exports` map (a self-reference) and an npm alias (`"c": "npm:axios@1"`, loaded as `c`). Each is
 * judged by the package it names, after `JSON.parse` decoded it, against the one list: a client package is a raw client.
 */
function packageNamesClient(text: string): boolean {
  let json: unknown;
  try { json = JSON.parse(text); } catch { return false; } // `packageReaches` already fails it closed
  if (!json || typeof json !== "object" || Array.isArray(json)) return false;
  const pkg = json as Record<string, unknown>;
  const targets = (v: unknown): unknown[] => (v && typeof v === "object" ? Object.values(v).flatMap(targets) : [v]);
  const named = ["imports", "exports"].some((k) => targets(pkg[k]).some((t) => typeof t === "string" && namesClientPackage(t)));
  // Pre-review of design (13): the name an install puts a package under is also set by an override (`overrides`,
  // `resolutions`, `pnpm.overrides`, any depth). Under the narrowed scope a git, GitHub or local spec fails outright.
  const installs = (v: unknown, override: boolean): string | undefined => {
    if (typeof v !== "string") return undefined;
    const f = specForm(v, override);
    // b-1b narrowed scope (DEADLOCKS after Codex PR598-r1, S6.md): the image runs no install, so a spec passes only as a
    // registry range, a `workspace:` range, an override's `$name` or an `npm:` alias. Every local folder or tarball, git,
    // URL or host spec, and every spec of no known form, in a dependency map or an override at any depth, is judged as a
    // client (fail closed): no path or repository name is read from it, so no spelling of one can pass.
    if (f.kind === "alias") return f.name;
    if (f.kind === "registry") return undefined;
    return CLIENT_PACKAGES[0];
  };
  const values = (v: unknown): unknown[] => (v && typeof v === "object" ? Object.values(v).flatMap(values) : [v]);
  const pnpmCfg = pkg.pnpm && typeof pkg.pnpm === "object" ? (pkg.pnpm as Record<string, unknown>) : undefined;
  // Pre-review of the narrowed scope: `pnpm.packageExtensions` adds dependency maps to other packages, read at any depth.
  // Codex PR604-r2 (design (13)(b)): a client package is reported wherever it is named, so each map's keys (the names an
  // install puts packages under, at any depth) are judged against the one list too, not only its values.
  const keys = (v: unknown): string[] => (v && typeof v === "object" && !Array.isArray(v) ? Object.entries(v).flatMap(([k, x]) => [k, ...keys(x)]) : []);
  const judge = (maps: unknown[], override: boolean): boolean =>
    maps.flatMap(keys).some((k) => namesClientPackage(k.replace(/@[^@/]*$/, "").replace(/^(?=.)(@?[^@]+)@.*$/, "$1"))) ||
    maps.flatMap(values).some((v) => { const n = installs(v, override); return n !== undefined && namesClientPackage(n); });
  const alias = judge([pkg.dependencies, pkg.devDependencies, pkg.optionalDependencies, pkg.peerDependencies, pnpmCfg?.packageExtensions], false)
    || judge([pkg.overrides, pkg.resolutions, pnpmCfg?.overrides], true);
  return named || alias;
}
/**
 * A workspace folder glob, judged like a folder name (Codex PR595-r2: not by fixed substitutes, which `pub*` escaped).
 * Each path part with a `*` is matched as a glob part against the exempt folder names: it is tried as every one of
 * `public` and `test` that it matches, and as a plain name; a `**` part is also tried as no part. Every combination is
 * judged, so a part can reach `public/` or `test/` only where `leadsOut` sees it. A glob longer than 256 characters, with
 * more than 6 such parts, or past the package's shared work budget fails closed (bounded work).
 */
const GLOB_WORK = 100_000; // combinations × parts, for all globs of one package.json (a real one uses a few dozen)
function badGlob(path: string, g: unknown, budget: { left: number }): boolean {
  if (typeof g !== "string") return true;
  if (g.startsWith("!")) return false; // an exclusion links nothing
  if (!/^[A-Za-z0-9_@./+*-]*$/.test(g) || g.startsWith("/")) return true;
  const dir = g.startsWith(".") ? g : `./${g}`;
  // Pre-review of the PR595-r2 fix: the combinations are built over every part, so the glob's length is capped too
  // (a real workspace glob is a few parts long); past 256 characters it fails closed, which bounds the work.
  if (dir.length > 256) return true;
  const parts = dir.split("/");
  if (parts.filter((p) => p.includes("*")).length > 6) return true;
  const options = parts.map((p): string[] => {
    if (!p.includes("*")) return [p];
    const glob = new RegExp(`^${p.split(/\*+/).map((s) => s.replace(/[.+]/g, "\\$&")).join("[^/]*")}$`);
    const exempt = ["public", "test"].filter((n) => glob.test(n));
    return [p.replace(/\*+/g, "x"), ...exempt, ...(/^\*\*$/.test(p) ? [""] : [])];
  });
  // The work is counted before anything is built; past the budget the glob fails closed.
  budget.left -= options.reduce((n, o) => n * o.length, 1) * parts.length;
  if (budget.left < 0) return true;
  const paths = options.reduce<string[]>((acc, o) => acc.flatMap((a) => o.map((x) => (x === "" ? a : a === "" ? x : `${a}/${x}`))), [""]);
  return paths.some((d) => leadsOut(path, `${d}/x`));
}

/**
 * b-1 design (3), "the image is started only as DevOS starts it" (Opus design pass after two pre-reviews): what the image
 * runs is set by its Dockerfile and its deploy Compose (`CMD`, `ENTRYPOINT`, `SHELL`, `WORKDIR`, `COPY`, `HEALTHCHECK`,
 * `command`, hooks, anchors, `extends`, `env_file`, `NODE_OPTIONS`...), and a reader of those is one more loader to get
 * right. So, as for `src/safe-fetch.mjs`, the rule is the bytes. Coolify builds the root `Dockerfile` (the deploy Compose
 * keeps `build: .`) and runs `deploy/compose.<env>.devos.yaml`, which M2.4's `github/deploy_compose` step generated
 * (`deployed`: their blob ids, from that step). The root `Dockerfile` and `compose.yaml` must be the template core's own
 * (no add-on changes either, S3), each deploy file must be the one DevOS generated, and any other Dockerfile or compose
 * file outside `public/` and `test/` is an F2-1 `unjudged_launch` finding as it stands.
 */
const DOCKERFILE = /(?:^|\/)(?:(?:Docker|Container)file(?:\.[^/]*)?|[^/]+\.(?:docker|container)file)$/i;
const COMPOSE = /(?:^|\/)(?:docker-)?compose(?:\.[^/]*)?\.ya?ml$/i;
const LAUNCH: Readonly<Record<string, string>> = { Dockerfile: "Dockerfile", "compose.yaml": "compose.yaml" };

function reachesClientCode(path: string, text: string, regular: ReadonlySet<string>, read: JsRead | undefined): boolean {
  if (CLIENT_DIR.test(path)) return false;
  if (/\.py$/i.test(path)) return /^\s*(?:from|import)\s+\.*\s*(?:public|test)\b/m.test(text);
  if (/(?:^|\/)package\.json$/.test(path)) return packageReaches(path, text, regular);
  if (!/\.(?:[cm]?[jt]sx?)$/i.test(path)) return false;
  return (read ?? readJs(path, text)).modules.some((name) => intoClientCode(path, name, regular));
}

/**
 * b-1 design (10), Codex PR591-r3: F2-1 reads a server code file with a parser (`readJs`), never with patterns, so no
 * regex, string, comment, line end or escape of the app can make it misread where code is. Designs (1)-(9) are judged
 * on the parser's tree. What the parser reads as code but Node may not (Annex B HTML-like comments, `<!--` and `-->`,
 * which hide the rest of a line in CommonJS) is `unreadable_code` as it stands. A file that is byte for byte one of the
 * template's own code files is the template's and judged by S3; only its HTML-like comments are still judged.
 */
/**
 * b-1 design (5), pre-review of design (4) (`h\u0074tp.request`, where the app picks the local name, so no word list can
 * cover it): an escape that spells an identifier character (ID_Continue, `$`, ZWNJ, ZWJ) is `unreadable_code` wherever it
 * is in a server code file, with no word list and no reading of strings, comments or regular expressions, whose bounds a
 * reader of this size can be misled about. Escapes of other characters (`\u0000`, `\u007f`) are left alone. A file that
 * is byte for byte one of the template's own code files (core or add-on, `ownCode`) is the template's, judged by S3.
 */
const ID_ESCAPE = /\\u(?:\{([0-9a-fA-F]+)\}|([0-9a-fA-F]{4}))/g;
function spellsIdentifier(code: string): boolean {
  if (!code.includes("\\u")) return false;
  for (const m of code.matchAll(ID_ESCAPE)) {
    // JavaScript takes any number of leading zeros in `\u{…}` (`f\u{0000065}tch` is `fetch`).
    const c = Number.parseInt(m[1] ?? m[2]!, 16);
    if (c > 0x10ffff) continue;
    if (c === 0x200c || c === 0x200d || /[\p{ID_Continue}$]/u.test(String.fromCodePoint(c))) return true;
  }
  return false;
}
const EVALUATES = /^(?:node:)?(?:process|inspector(?:\/promises)?|repl|cluster|vm|worker_threads|child_process)$/;
function unreadableForms(code: string, own: boolean, read: JsRead): boolean {
  if (code.includes("<!--") || code.includes("-->")) return true;
  if (own) return false;
  // b-1 design (5) stays: an escape that spells an identifier is a finding wherever it is, a text rule no bounds can mislead.
  return spellsIdentifier(code) || read.findings.includes("unreadable_code") || read.modules.some((n) => EVALUATES.test(n));
}

const CODE_FILE = /\.(?:[cm]?[jt]sx?)$/i;
/** The blob ids of the template's own code files (core and every add-on's `files`), for b-1 design (5). */
function ownCode(template: string): Set<string> {
  const ids = new Set<string>();
  const walk = (dir: string): void => {
    let names: string[];
    try { names = readdirSync(dir); } catch { return failed("the template's files could not be read"); }
    for (const n of names) {
      const p = join(dir, n);
      if (statSync(p).isDirectory()) walk(p);
      else if (CODE_FILE.test(n)) ids.add(blobId(readFileSync(p)));
    }
  };
  walk(join(template, "core"));
  let addons: string[];
  try { addons = readdirSync(join(template, "addons")); } catch { return failed("the template's add-ons could not be read"); }
  for (const a of addons) if (existsSync(join(template, "addons", a, "files"))) walk(join(template, "addons", a, "files"));
  return ids;
}

/** A file that has no extension, outside the folders where fetch is allowed, and the suffix under which `floorCheck` reads it. */
const UNNAMED = (path: string): boolean => !CLIENT_DIR.test(path) && posix.extname(posix.basename(path).replace(/^\.+/, "")) === "";
const AS_CODE = ".s6-no-extension.mjs";

/** The one file that `floorCheck` does not judge, because it holds the only client allowed. */
const SAFE_FETCH = "src/safe-fetch.mjs";

/**
 * F2-1: S3's static check over the commit's files. `floorCheck` is the path of DevOS's own `scripts/template/floor-check.mjs`,
 * `template` that of its `templates/golden-path`: the file that the check exempts must be the template's own, byte for byte.
 * `deployed` maps each deploy Compose path to the blob id that DevOS generated for it (b-1 design (3)).
 * The check runs as a program, because text of the app can keep a pattern busy for ever and only a program can be stopped.
 */
export async function rawClientScan(src: SourceInput, floorCheck: string, template: string, deployed: ReadonlyMap<string, string>): Promise<ScanResult> {
  const files = await tree(src);
  return withScratch("s6-source-", "the commit's files could not be written", async (dir) => {
    const work = join(dir, "tree"), report = join(dir, "report.json");
    mkdirSync(work);
    const inTime = deadline(src); // Codex PR591-r3: before any work on the tree's names
    const byId = new Map<string, Entry[]>();
    const odd: Finding[] = [];
    for (const f of files) {
      if (f.mode === "160000") continue;
      // Only a hand-made tree has such a part in a name; a name that is not UTF-8 is one the check cannot open.
      if (f.path.split("/").some((p) => p === "" || p === "." || p === "..") || !Buffer.from(shown(f.path), "utf8").equals(Buffer.from(f.path, "latin1"))) odd.push(at("unreadable_name", f));
      else if (UNREAD.test(f.path)) odd.push(at("not_scanned", f));
      // b-1b design (13)(c), Codex PR593-r3: a file named like the scratch name of an extensionless one would share its path.
      // Codex PR595-r1 (low): any part of the path, so a folder of that name cannot take the scratch path either.
      else if (f.path.split("/").some((part) => part.endsWith(AS_CODE)) && !CLIENT_DIR.test(shown(f.path))) odd.push(at("unreadable_code", f));
      else if (f.mode === "120000") odd.push(at("symbolic_link", f)); // code under a second name, which the check may skip under its first
      else (byId.get(f.id) ?? byId.set(f.id, []).get(f.id)!).push(f); // Codex PR591-r3: linear, however many names share a blob
    }
    for (const f of files) {
      const path = shown(f.path);
      if (CLIENT_DIR.test(path) || !(DOCKERFILE.test(path) || COMPOSE.test(path))) continue;
      const own = LAUNCH[path], made = deployed.get(path);
      const id = made ?? (own === undefined ? undefined : blobId(readFileSync(join(template, "core", own))));
      if (id === undefined || !f.mode.startsWith("100") || f.id !== id) odd.push(at("unjudged_launch", f));
    }
    // b-1 design (4), Codex PR588-r3: the launch files are a list that must be present. Without the root Dockerfile,
    // compose.yaml or a deploy file DevOS generated, Coolify starts the image some other way, so a missing one fails.
    const present = new Set(files.map((f) => shown(f.path)));
    const regular = new Set(files.filter((f) => f.mode.startsWith("100")).map((f) => shown(f.path)));
    for (const f of files) if (f.mode.startsWith("100") && /\.node$/i.test(f.path) && !CLIENT_DIR.test(shown(f.path)) && !UNREAD.test(f.path)) odd.push(at("unreadable_code", f));
    for (const need of [...Object.keys(LAUNCH), ...deployed.keys()]) if (!present.has(need)) odd.push({ rule: "unjudged_launch", file: need, line: null, object: null });
    const client = files.find((f) => f.path === SAFE_FETCH);
    if (client && client.id !== blobId(readFileSync(join(template, "core", SAFE_FETCH)))) odd.push(at("safe_fetch_changed", client));
    // No link is written, so nothing here leads out of `work`.
    const own = ownCode(template);
    const reaching: Finding[] = [];
    const parsed = new Map<string, Finding>();
    await eachBlob(src, [...byId.keys()], (id, bytes) => {
      for (const f of byId.get(id)!) {
        inTime();
        const code = bytes.toString("utf8");
        const server = !CLIENT_DIR.test(shown(f.path)) && CODE_FILE.test(f.path) && f.path !== SAFE_FETCH; // a changed client is its own finding
        // b-1 design (10): each server code file is parsed once; line ends, escapes and comments are the parser's.
        const read = server ? readJs(shown(f.path), code) : undefined;
        if (reachesClientCode(shown(f.path), code, regular, read)) reaching.push(at("imports_client_code", f));
        // Codex PR591-r3: the parser, not `floorCheck`'s blanking, finds a raw client; `floorCheck` stays a second reader.
        if (read && f.path !== SAFE_FETCH && !own.has(id) && read.findings.includes("raw_http_client")) parsed.set(f.path, at("raw_http_client", f));
        // Codex PR593-r2 (b-1b design (12)): a file with no extension that `node` can run as a program (design (2)(c)) is
        // parsed too, under the module name `floorCheck` gives it, so the parser, not only `floorCheck`, finds a raw client
        // in it. Only that finding is taken: design (2)(c) reads such a file for a client, not as code held to every form.
        else if (!read && !own.has(id) && UNNAMED(shown(f.path)) && readJs(shown(f.path) + AS_CODE, code).findings.includes("raw_http_client")) parsed.set(f.path, at("raw_http_client", f));
        // b-1b design (13)(b): a package.json alias to a client package (`#imports`, `exports`, `npm:`) is a raw client.
        else if (!own.has(id) && !CLIENT_DIR.test(shown(f.path)) && /(?:^|\/)package\.json$/.test(shown(f.path)) && packageNamesClient(code)) parsed.set(f.path, at("raw_http_client", f));
        // b-1 design (2): a file with no extension outside public/ and test/ can be run by `node` as a program, so
        // `floorCheck`, which reads code by its extension, reads it under a name that has one.
        if (read && unreadableForms(code, own.has(id), read)) reaching.push(at("unreadable_code", f));
        const to = join(work, shown(f.path) + (UNNAMED(shown(f.path)) ? AS_CODE : ""));
        mkdirSync(dirname(to), { recursive: true });
        writeFileSync(to, bytes, { flag: "wx" });
      }
    }, (id, size) => byId.get(id)!.reduce((sum, f) => sum + onDisk(size) + BLOCK * f.path.split("/").length, 0));
    const r = await run(process.execPath, ["--input-type=module", "-e", CHECK, work, report, floorCheck], { timeoutMs: src.timeoutMs });
    if (r.code !== 0 || !existsSync(report)) failed("floor-check did not finish");
    const { fails } = JSON.parse(readFileSync(report, "utf8")) as { fails: string[] };
    const read = new Map([...byId.values()].flat().map((f) => [shown(f.path) + (UNNAMED(shown(f.path)) ? AS_CODE : ""), f]));
    const hits = new Map<string, Finding>(parsed); // one per file, however many ways it reaches the network
    for (const line of fails) {
      if (!line.startsWith("FAIL F2-1 ")) continue;
      const rest = line.slice("FAIL F2-1 ".length);
      let end = rest.lastIndexOf(": "); // a file's name may hold ": " itself, so the longest name that fits
      while (end > 0 && !read.has(rest.slice(0, end))) end = rest.lastIndexOf(": ", end - 1);
      const f = read.get(rest.slice(0, Math.max(end, 0))) ?? failed("floor-check named a file that it was not given");
      hits.set(f.path, at("raw_http_client", f));
    }
    return result("F2-1", [...await notAsStored(src, files), ...odd, ...reaching, ...hits.values()]);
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
