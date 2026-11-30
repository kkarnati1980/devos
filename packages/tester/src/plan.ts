// M3.3-a (docs/modules/M3.3.md, decisions 2 and 3): the test plan follows the selection, and every entry is a declared
// argv command with a bounded timeout and a working directory inside the worktree.
import { TesterError } from "./errors.js";

export const FLOOR = ["F1", "F2", "F3"] as const;
/** Build-standard module ids (S1): `SM-01`…`SM-18` and `SM-C1`…`SM-C3`. */
export const MODULE_ID = /^(?:SM-(?:0[1-9]|1[0-8])|SM-C[1-3])$/;
const FLOOR_ID = /^F[1-3]$/;
/** Test ids as contracts write them (`AT1`, `AT12`, `AT3b`), at most 40 characters. */
export const TEST_ID = /^[A-Za-z][A-Za-z0-9._-]{0,39}$/;
/**
 * Requirement ids (decision 2a, Codex PR286-r2): a token shape, not a scheme. An upper-case letter, then upper-case
 * letters/digits in segments joined by `-` or `.`, at most 64 characters: `FR-12`, `FR12`, `NFR-3.1`, `FR-A001`,
 * `FR-1234567`, `DV-FR-006`, `DV-NFR-07`. Which ids exist is the requirements list's business, never this pattern's.
 */
export const REQUIREMENT_ID = /^(?=.{1,64}$)[A-Z][A-Z0-9]*(?:[-.][A-Z0-9]+)*$/;
export const TIMEOUT = { defaultSec: 600, minSec: 1, maxSec: 1800 } as const;
const MAX_ARGS = 64;
const MAX_ARG = 1000;
const MAX_TESTS = 500;
const MAX_REQS = 20;
/** The number of selectable build-standard module ids (SM-01…SM-18, SM-C1…SM-C3). */
const MAX_SELECTED = 21;

/** One acceptance test as the contract declares it. `module`: a floor or build-standard id, or absent (functional). */
export interface ContractTest {
  id: string;
  module?: string;
  requirementIds: string[];
  command: string[];
  cwd: string;
  timeoutSec?: number;
}
export interface PlanEntry { id: string; module: string | null; requirementIds: string[]; command: string[]; cwd: string; timeoutSec: number }
export interface Dropped { id: string; reason: string }
export interface TestPlan { entries: PlanEntry[]; dropped: Dropped[] }

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
/** A dense array (holes are refused, never skipped). */
const dense = (v: unknown): v is unknown[] => Array.isArray(v) && Array.from(v.keys()).every((i) => Object.prototype.hasOwnProperty.call(v, i));
const KEYS = new Set(["id", "module", "requirementIds", "command", "cwd", "timeoutSec"]);

/**
 * Decision 3: a relative path inside the worktree. No absolute path, no `..` segment, no empty or `.`-only segment
 * except a lone `.` (the worktree root), no backslash or control character.
 */
export function validCwd(cwd: unknown): cwd is string {
  if (typeof cwd !== "string" || cwd.length === 0 || cwd.length > 300) return false;
  if (cwd === ".") return true;
  if (cwd.startsWith("/") || /[\\\u0000-\u001f\u007f]/.test(cwd)) return false;
  return cwd.split("/").every((s) => s.length > 0 && s !== "." && s !== "..");
}

/** Decision 3: an argv array of non-empty strings, never a single shell string. */
export function validCommand(cmd: unknown): cmd is string[] {
  if (!Array.isArray(cmd) || cmd.length === 0 || cmd.length > MAX_ARGS || !dense(cmd)) return false;
  if (!cmd.every((a) => typeof a === "string" && a.length > 0 && a.length <= MAX_ARG && !/[\u0000]/.test(a))) return false;
  // A shell string passed as the program (`"pnpm test && rm -rf x"`) is refused, and so is a program that only exists
  // to start another command from a string or argv (a shell, `env`, `busybox`, `xargs`, `nohup`, `timeout`). This keeps
  // the declared command honest (Codex PR286-r1 extended the list to every common shell and launcher); it is not a sandbox: what the command may do is bounded by M3.1, not by this check.
  const prog = cmd[0] as string;
  if (/\s/.test(prog)) return false;
  if (/^(?:.*\/)?(?:sh|bash|zsh|dash|ash|ksh|mksh|pdksh|fish|csh|tcsh|rc|es|yash|elvish|nu|pwsh|powershell|cmd|env|busybox|toybox|xargs|nohup|timeout|nice|ionice|setsid|stdbuf|chroot|unshare|nsenter|sudo|doas|su|runuser|script|expect|watch|time|exec|eval|command|builtin|parallel|find)$/.test(prog)) return false;
  return true;
}

function parseTest(t: unknown, i: number): ContractTest {
  const where = `test ${i + 1}`;
  if (!isObj(t)) throw new TesterError("bad_plan", `${where} is not an object`);
  for (const k of Object.keys(t)) if (!KEYS.has(k)) throw new TesterError("bad_plan", `${where} has an unknown key`);
  if (typeof t.id !== "string" || !TEST_ID.test(t.id)) throw new TesterError("bad_plan", `${where} has a bad id`);
  if (t.module !== undefined && (typeof t.module !== "string" || !(FLOOR_ID.test(t.module) || MODULE_ID.test(t.module)))) throw new TesterError("bad_plan", `${where} has a bad module id`);
  const reqs = t.requirementIds;
  if (!Array.isArray(reqs) || reqs.length > MAX_REQS || !dense(reqs) || !reqs.every((r) => typeof r === "string" && REQUIREMENT_ID.test(r)) || new Set(reqs).size !== reqs.length) throw new TesterError("bad_plan", `${where} has bad requirement ids`);
  // Decision 2: a functional test (no standard tag) is tied to at least one requirement.
  if (t.module === undefined && reqs.length === 0) throw new TesterError("bad_plan", `${where} has no module and no requirement id`);
  if (!validCommand(t.command)) throw new TesterError("bad_plan", `${where} has a bad command (an argv array is required)`);
  if (!validCwd(t.cwd)) throw new TesterError("bad_plan", `${where} has a working directory outside the worktree`);
  if (t.timeoutSec !== undefined && (typeof t.timeoutSec !== "number" || !Number.isInteger(t.timeoutSec) || t.timeoutSec < TIMEOUT.minSec || t.timeoutSec > TIMEOUT.maxSec)) throw new TesterError("bad_plan", `${where} has a timeout outside ${TIMEOUT.minSec}–${TIMEOUT.maxSec} s`);
  return t as unknown as ContractTest;
}

/**
 * Decision 2: keep floor tests, the selected modules' tests and untagged functional tests; drop an unselected module's
 * test with `unselected:<id>`. Duplicate test ids are refused. The input is copied, never mutated.
 */
export function testPlan(input: { contractTests: unknown; selected: unknown }): TestPlan {
  if (!isObj(input)) throw new TesterError("bad_input", "plan input is not an object");
  const { contractTests, selected } = input;
  if (!Array.isArray(selected) || selected.length > MAX_SELECTED || !dense(selected) || !selected.every((s) => typeof s === "string" && MODULE_ID.test(s))) throw new TesterError("bad_input", "selection is not a list of module ids");
  if (!Array.isArray(contractTests) || contractTests.length > MAX_TESTS || !dense(contractTests)) throw new TesterError("bad_plan", "contract tests are not a list");
  const sel = new Set(selected as string[]);
  const seen = new Set<string>();
  const entries: PlanEntry[] = [];
  const dropped: Dropped[] = [];
  contractTests.forEach((raw, i) => {
    const t = parseTest(raw, i);
    if (seen.has(t.id)) throw new TesterError("bad_plan", `test ${i + 1} repeats an earlier test id`);
    seen.add(t.id);
    const mod = t.module ?? null;
    if (mod !== null && !FLOOR_ID.test(mod) && !sel.has(mod)) {
      dropped.push({ id: t.id, reason: `unselected:${mod}` });
      return;
    }
    entries.push({ id: t.id, module: mod, requirementIds: [...t.requirementIds], command: [...t.command], cwd: t.cwd, timeoutSec: t.timeoutSec ?? TIMEOUT.defaultSec });
  });
  return { entries, dropped };
}
