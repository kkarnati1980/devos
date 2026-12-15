// S6-b-1 (docs/modules/S6.md): DevOS's own checks of one commit's source, read from a bare clone that DevOS fetched. The
// app's code is data here: nothing of it runs, and nothing in it can set how it is read (decisions 5, 6 and 12).
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import { join } from "node:path";
import { EDITED_CHECKS, provenBy, ReadinessError, type StandardCheck } from "./index.js";

/** Where a finding is, and the rule that found it. Never the matched text: it can be the secret itself (decision 10). */
export interface Finding { rule: string; file: string; line: number | null; commit: string | null }
export interface ScanResult { check: string; ok: boolean; total: number; findings: Finding[] }
export interface SourceInput {
  /** A bare, complete clone made by DevOS. */
  repo: string;
  sha: string;
}

/** Findings kept per check; `total` always says how many there were. */
export const MAX_FINDINGS = 200;
const TIMEOUT_MS = 5 * 60_000;
const MAX_OUTPUT = 64 * 1024 * 1024;
const LEAKS = 9;

const failed = (message: string): never => { throw new ReadinessError("scan_failed", message); };

interface Ran { code: number; out: Buffer; err: string }
function run(cmd: string, args: string[], env: NodeJS.ProcessEnv = {}): Promise<Ran> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, {
      // No setting of the host, of the user or of an earlier command reaches git or the scanner.
      env: { PATH: process.env.PATH, HOME: devNull, GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0", GIT_NO_REPLACE_OBJECTS: "1", LC_ALL: "C", ...env },
      timeout: TIMEOUT_MS, killSignal: "SIGKILL", maxBuffer: MAX_OUTPUT, encoding: "buffer",
    }, (e, out, err) => {
      // A program that did not start, was killed or said too much has no exit code of its own.
      if (e && typeof e.code !== "number") reject(new ReadinessError("scan_failed", `${cmd.split("/").pop()} did not finish`));
      else resolve({ code: e ? Number(e.code) : 0, out, err: err.toString("utf8") });
    });
  });
}
async function git(repo: string, args: string[], env?: NodeJS.ProcessEnv): Promise<Buffer> {
  const r = await run("git", ["--git-dir", repo, ...args], env);
  return r.code === 0 ? r.out : failed(`git ${args[0]} failed`);
}
const text = async (repo: string, args: string[]): Promise<string> => (await git(repo, args)).toString("utf8").trim();

interface Entry { mode: string; id: string; path: string }
/** Checks that the clone can be trusted to hold the whole commit, and lists its files. */
async function tree({ repo, sha }: SourceInput): Promise<Entry[]> {
  if (!/^[0-9a-f]{40}$/.test(sha)) throw new ReadinessError("bad_input", "sha must be 40 lower-case hex characters");
  // A work tree could hold the app's own .gitleaksignore, and a shallow clone has no history to scan.
  if ((await text(repo, ["rev-parse", "--is-bare-repository"])) !== "true") failed("the clone is not bare");
  if ((await text(repo, ["rev-parse", "--is-shallow-repository"])) !== "false") failed("the clone is shallow");
  if ((await text(repo, ["cat-file", "-t", sha])) !== "commit") failed("the commit is not in the clone");
  return (await git(repo, ["ls-tree", "-r", "-z", "--full-tree", sha])).toString("utf8").split("\0").filter(Boolean).map((l) => {
    const m = /^(\d{6}) \w+ ([0-9a-f]{40})\t([\s\S]+)$/.exec(l);
    return m ? { mode: m[1]!, id: m[2]!, path: m[3]! } : failed("git ls-tree gave a line that could not be read");
  });
}

const result = (check: string, findings: Finding[]): ScanResult =>
  ({ check, ok: findings.length === 0, total: findings.length, findings: findings.slice(0, MAX_FINDINGS) });
/** A submodule's files are not in this repo, so no scan has read them. */
const submodules = (files: Entry[]): Finding[] => files.filter((f) => f.mode === "160000").map((f) => ({ rule: "submodule", file: f.path, line: null, commit: null }));

/**
 * F1-1: gitleaks over every line that any commit up to `sha` added, which covers the working tree as well. Decision 12
 * says why each git option is there. `gitleaks` is the path of DevOS's own binary.
 */
export async function secretScan(input: SourceInput, gitleaks: string): Promise<ScanResult> {
  const files = await tree(input);
  const dir = mkdtempSync(join(tmpdir(), "s6-secrets-"));
  try {
    const config = join(dir, "rules.toml"), report = join(dir, "report.json"), none = join(dir, "none");
    writeFileSync(config, "[extend]\nuseDefault = true\n");
    mkdirSync(none);
    const r = await run(gitleaks, [
      "git", input.repo, "--config", config, "--gitleaks-ignore-path", none, "--ignore-gitleaks-allow", "--redact=100", "--no-banner", "--no-color",
      "--exit-code", String(LEAKS), "--report-format", "json", "--report-path", report,
      "--log-opts", `--text --no-renames --no-ext-diff --no-textconv --diff-merges=first-parent --full-history ${input.sha}`,
    ]);
    // The scanner's own error code is 1. It also ends well when git gave it nothing to read.
    if ((r.code !== 0 && r.code !== LEAKS) || !/\b[1-9]\d* commits scanned/.test(r.err) || /\b(ERR|FTL)\b/.test(r.err) || !existsSync(report)) failed("gitleaks did not finish");
    const found = JSON.parse(readFileSync(report, "utf8")) as { RuleID: string; File: string; StartLine: number; Commit: string }[];
    if ((r.code === LEAKS) !== found.length > 0) failed("gitleaks's report does not match its exit code");
    return result("F1-1", [...submodules(files), ...found.map((f) => ({ rule: f.RuleID, file: f.File, line: f.StartLine, commit: f.Commit }))]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

/** Folders that `floorCheck` does not read, because in a checkout they are build output. Committed, they are source. */
const UNREAD = /(^|\/)node_modules\/|^(dist|build|coverage)\//;

/** F2-1: S3's static check, DevOS's own copy (`floorCheck` of `scripts/template/floor-check.mjs`), over a fresh checkout. */
export async function rawClientScan(input: SourceInput, floorCheck: (dir: string) => string[]): Promise<ScanResult> {
  const files = await tree(input);
  const dir = mkdtempSync(join(tmpdir(), "s6-source-"));
  try {
    const work = join(dir, "tree");
    mkdirSync(work);
    const env = { GIT_INDEX_FILE: join(dir, "index"), GIT_WORK_TREE: work };
    await git(input.repo, ["read-tree", input.sha], env);
    // A link is written as a file that holds its target's name: it cannot lead the check out of the checkout.
    await git(input.repo, ["-c", "core.bare=false", "-c", "core.symlinks=false", "checkout-index", "--all", "--force"], env);
    const found = floorCheck(work).map((l) => /^FAIL (\S+) ([\s\S]+?): /.exec(l)).filter((m) => m?.[1] === "F2-1");
    return result("F2-1", [
      ...submodules(files),
      ...files.filter((f) => UNREAD.test(f.path)).map((f) => ({ rule: "not_scanned", file: f.path, line: null, commit: null })),
      ...found.map((m) => ({ rule: "raw_http_client", file: m![2]!, line: null, commit: null })),
    ]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

/** The floor check that a test of the template's core proves. */
const CORE_TESTS: Readonly<Record<string, string>> = { "F2-2": "core/test/safe-fetch.test.mjs" };

/**
 * Decision 6: the checks whose template test in this commit does not count. Any other template test is byte for byte the
 * one in `template` (DevOS's `templates/golden-path`). The git object ids are compared, so no checkout rule plays a part.
 */
export async function templateTests(input: SourceInput, template: string, checks: readonly Pick<StandardCheck, "id" | "module" | "how">[]): Promise<{ check: string; reason: "test_changed" | "demo_unchanged" }[]> {
  const ids = new Map((await tree(input)).filter((f) => f.mode.startsWith("100")).map((f) => [f.path, f.id]));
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
