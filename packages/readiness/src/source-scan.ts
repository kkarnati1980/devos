// S6-b-1 (docs/modules/S6.md): DevOS's own checks of one commit's source, read from a bare clone that DevOS fetched. The
// app's code is data here: nothing of it runs, and nothing in it can set how it is read (decisions 5, 6 and 12).
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import { dirname, join } from "node:path";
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
}

/** Findings kept per check; `total` always says how many there were. */
export const MAX_FINDINGS = 200;
const TIMEOUT_MS = 5 * 60_000;
const MAX_OUTPUT = 64 * 1024 * 1024;
const LEAKS = 9;
/** Gitleaks's default rules. Lockfiles are scanned too, and their checksums are no secrets. */
const RULES = `[extend]
useDefault = true
[allowlist]
regexTarget = "match"
regexes = ['''sha(?:1-[A-Za-z0-9+/]{27}=|256-[A-Za-z0-9+/]{43}=|384-[A-Za-z0-9+/]{64}|512-[A-Za-z0-9+/]{86}==)''']
`;

const failed = (message: string): never => { throw new ReadinessError("scan_failed", message); };

interface Ran { code: number; out: Buffer; err: string }
function run(cmd: string, args: string[], { timeoutMs = TIMEOUT_MS, input, maxBuffer = MAX_OUTPUT }: { timeoutMs?: number; input?: string; maxBuffer?: number } = {}): Promise<Ran> {
  return new Promise((resolve, reject) => {
    const child = execFile(cmd, args, {
      // No setting of the host, of the user or of an earlier command reaches git or the scanner.
      env: { PATH: process.env.PATH, HOME: devNull, GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0", GIT_NO_REPLACE_OBJECTS: "1", LC_ALL: "C" },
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
/** Gives each blob's raw bytes, as git stores them: no attribute, filter or line-ending rule of the app plays a part. */
async function eachBlob(src: SourceInput, ids: readonly string[], use: (id: string, bytes: Buffer) => void): Promise<number> {
  if (ids.length === 0) return 0;
  const sizes = (await git(src, ["cat-file", "--batch-check=%(objectname) %(objecttype) %(objectsize)"], { input: `${ids.join("\n")}\n` })).toString("utf8").trim().split("\n").map((l) => l.split(" "));
  if (sizes.length !== ids.length) failed("git cat-file left an object out");
  const blobs = sizes.map(([id, type, size], i) => (id !== undefined && id === ids[i] && type !== "missing" && type !== undefined ? { id, type, size: Number(size) } : failed("an object is missing from the clone"))).filter((b) => b.type === "blob");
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
    if (/working-tree-encoding|filter/.test(bytes.toString("latin1"))) rewrites.add(id);
  });
  return [...files.filter((f) => f.mode === "160000").map((f) => at("submodule", f)), ...files.filter((f) => /(^|\/)\.gitattributes$/i.test(f.path) && rewrites.has(f.id)).map((f) => at("rewritten_on_checkout", f))];
}

/** The few endings that some of gitleaks's rules ask for; none of them is on its list of paths to skip. */
const RULE_ENDING = /(nuget\.config|\.(?:tf|hcl|php|ya?ml|p12|pfx))$/i;

/**
 * F1-1: gitleaks over every version of every file that any commit up to `sha` held, each as a whole file under a name that
 * DevOS chose (decision 12). `gitleaks` is the path of DevOS's own binary.
 */
export async function secretScan(src: SourceInput, gitleaks: string): Promise<ScanResult> {
  const files = await tree(src);
  const dir = mkdtempSync(join(tmpdir(), "s6-secrets-"));
  try {
    const config = join(dir, "rules.toml"), report = join(dir, "report.json"), none = join(dir, "none"), blobs = join(dir, "blobs");
    writeFileSync(config, RULES);
    mkdirSync(none);
    mkdirSync(blobs);
    const names = new Map<string, string>();
    for (const l of (await git(src, ["rev-list", "--objects", src.sha])).toString("latin1").split("\n")) if (l.length > 41 && !names.has(l.slice(0, 40))) names.set(l.slice(0, 40), l.slice(41));
    for (const f of files) if (f.mode !== "160000") names.set(f.id, f.path); // the name it has now says more than an old one
    // The empty first line keeps gitleaks from taking a file for an image by its first bytes, and skipping it.
    const count = await eachBlob(src, [...names.keys()], (id, bytes) => {
      const ending = RULE_ENDING.exec(names.get(id)!)?.[1]?.toLowerCase() ?? ".txt";
      writeFileSync(join(blobs, `${id}${ending.startsWith(".") ? "" : "."}${ending}`), Buffer.concat([Buffer.from("\n"), bytes]), { flag: "wx" });
    });
    if (count === 0 && files.some((f) => f.mode !== "160000")) failed("no file of the commit was read");
    const r = await run(gitleaks, [
      "dir", blobs, "--config", config, "--gitleaks-ignore-path", none, "--ignore-gitleaks-allow", "--redact=100", "--no-banner", "--no-color",
      "--exit-code", String(LEAKS), "--report-format", "json", "--report-path", report,
    ], { timeoutMs: src.timeoutMs });
    // The scanner's own error code is 1; some read errors it only logs.
    if ((r.code !== 0 && r.code !== LEAKS) || /\b(ERR|FTL)\b/.test(r.err) || !existsSync(report)) failed("gitleaks did not finish");
    const found = JSON.parse(readFileSync(report, "utf8")) as { RuleID: string; File: string; StartLine: number }[];
    if ((r.code === LEAKS) !== found.length > 0) failed("gitleaks's report does not match its exit code");
    return result("F1-1", [...await notAsStored(src, files), ...found.map((f) => {
      const id = /([0-9a-f]{40})[^/]*$/.exec(f.File)?.[1] ?? failed("gitleaks named a file that it was not given");
      return { ...at(f.RuleID, { path: names.get(id)!, id }), line: Math.max(f.StartLine - 1, 1) };
    })]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

/** What `floorCheck` does not read, because in a checkout it is build output. Committed, it is source. */
const UNREAD = /(^|\/)node_modules(\/|$)|^(dist|build|coverage)(\/|$)/;

/**
 * F2-1: S3's static check over the commit's files. `floorCheck` is the path of DevOS's own `scripts/template/floor-check.mjs`;
 * it runs as a program, because text of the app can keep a pattern busy for ever and only a program can be stopped.
 */
export async function rawClientScan(src: SourceInput, floorCheck: string): Promise<ScanResult> {
  const files = await tree(src);
  const dir = mkdtempSync(join(tmpdir(), "s6-source-"));
  try {
    const byId = new Map<string, Entry[]>();
    const odd: Finding[] = [];
    for (const f of files) {
      if (f.mode === "160000") continue;
      // Only a hand-made tree has such a part in a name; a name that is not UTF-8 is one the check cannot open.
      if (f.path.split("/").some((p) => p === "" || p === "." || p === "..") || !Buffer.from(shown(f.path), "utf8").equals(Buffer.from(f.path, "latin1"))) odd.push(at("unreadable_name", f));
      else if (UNREAD.test(f.path)) odd.push(at("not_scanned", f));
      else byId.set(f.id, [...(byId.get(f.id) ?? []), f]);
    }
    // A link is written as a file that holds its target's name, so nothing here leads out of `dir`.
    await eachBlob(src, [...byId.keys()], (id, bytes) => {
      for (const f of byId.get(id)!) {
        const to = join(dir, shown(f.path));
        mkdirSync(dirname(to), { recursive: true });
        writeFileSync(to, bytes, { flag: "wx" });
      }
    });
    const r = await run(process.execPath, [floorCheck, dir], { timeoutMs: src.timeoutMs });
    const out = r.out.toString("utf8");
    if ((r.code !== 0 && r.code !== 1) || !/^floor-check: /m.test(out) || (r.code === 1) !== /^FAIL /m.test(out)) failed("floor-check did not finish");
    const raw = [...byId.values()].flat().filter((f) => out.includes(`FAIL F2-1 ${shown(f.path)}: `)).map((f) => at("raw_http_client", f));
    if (/^FAIL F2-1 /m.test(out) && raw.length === 0) failed("floor-check named a file that it was not given");
    return result("F2-1", [...await notAsStored(src, files), ...odd, ...raw]);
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
    const same = ids.get(file) === createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
    if (c.id === "SM-11-L1" && same) out.push({ check: c.id, reason: "demo_unchanged" });
    else if (!same && !(EDITED_CHECKS.includes(c.id) && ids.has(file))) out.push({ check: c.id, reason: "test_changed" });
  }
  return out;
}
