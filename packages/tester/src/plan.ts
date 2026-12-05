// M3.3-a (docs/modules/M3.3.md, decisions 2 and 3): the test plan follows the selection, and every entry is a declared
// argv command with a bounded timeout and a working directory inside the worktree.
import { types } from "node:util";
import { TesterError } from "./errors.js";
import { readText } from "./text.js";

export const FLOOR = Object.freeze(["F1", "F2", "F3"] as const);
/** Build-standard module ids (S1): `SM-01`…`SM-18` and `SM-C1`…`SM-C3`. */
const MODULE_RE = /^(?:SM-(?:0[1-9]|1[0-8])|SM-C[1-3])$/;
const FLOOR_ID = /^F[1-3]$/;
/** Test ids as contracts write them (`AT1`, `AT12`, `AT3b`), at most 40 characters. */
const TEST_RE = /^[A-Za-z][A-Za-z0-9._-]{0,39}$/;
/**
 * Requirement ids (decision 2a, Codex PR286-r2): a token shape, not a scheme. An upper-case letter, then upper-case
 * letters/digits in segments joined by `-` or `.`, at most 128 characters (Codex PR359-r3, design note "Every input has a declared maximum"; at most 20 per test): `FR-12`, `FR12`, `NFR-3.1`, `FR-A001`,
 * `FR-1234567`, `DV-FR-006`, `DV-NFR-07`. Which ids exist is the requirements list's business, never this pattern's.
 */
const REQUIREMENT_RE = /^[A-Z][A-Z0-9]*(?:[-.][A-Z0-9]+)*$/;
/**
 * Codex PR289-r4 (design note "No exported value is validation state"): the patterns above are private, and validation
 * reads only them. These exports are frozen copies for callers to read; changing or replacing one changes nothing here.
 */
export const MODULE_ID: RegExp = Object.freeze(new RegExp(MODULE_RE.source));
export const TEST_ID: RegExp = Object.freeze(new RegExp(TEST_RE.source));
export const REQUIREMENT_ID: RegExp = Object.freeze(new RegExp(REQUIREMENT_RE.source));
/** Codex PR289-r3: frozen, so no caller can move the bounds or the default at run time. */
export const TIMEOUT = Object.freeze({ defaultSec: 600, minSec: 1, maxSec: 1800 } as const);
const MAX_ARGS = 64;
const MAX_ARG = 1000;
const MAX_TESTS = 500;
const MAX_REQS = 20;
/** Codex PR359-r3: a requirement id is at most this long, checked before its pattern (real ids are under 20). */
const MAX_REQ_ID = 128;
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
/** Codex PR359-r1 (M3.3-a2, design note "Data crosses as text"): a plan's JSON text is at most this many UTF-16 units; testPlan refuses a larger plan so moduleStatus always accepts testPlan's output. */
export const MAX_PLAN_TEXT = 2 * 2 ** 20;
/**
 * Codex PR361-r1 (design note "Data crosses as text", extended to testPlan): the contract tests arrive as canonical JSON
 * text of at most this many UTF-16 units, checked before the parse, so no caller object is ever enumerated. A larger
 * contract is refused with `bad_plan`, as an oversized plan is; real contracts are a few KiB.
 */
export const MAX_CONTRACT_TEXT = MAX_PLAN_TEXT;
export interface PlanEntry { id: string; module: string | null; requirementIds: string[]; command: string[]; cwd: string; timeoutSec: number }
export interface Dropped { id: string; reason: string }
export interface TestPlan { entries: PlanEntry[]; dropped: Dropped[] }

// Codex PR289-r4: types.isProxy first; it never throws, while Array.isArray throws on a revoked proxy.
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !types.isProxy(v) && !Array.isArray(v);
/**
 * Design note "One read per input value" (M3.3, Codex PR289-r2): a caller's array is read exactly once, by index, into a
 * fresh array; its iterator, getters and prototype are never used. The length is read once and capped before any
 * element is read; a hole or an accessor element is refused. Every later check and use reads only the copy, so no input
 * can answer one value to a check and another to the plan. Returns null when the value is not such an array.
 */
function copyArray(v: unknown, max: number): unknown[] | null {
  // Codex PR289-r3: a Proxy is refused outright (its traps can answer anything, e.g. a shorter length), and the length
  // is read from its own data descriptor, never through a getter.
  if (types.isProxy(v) || !Array.isArray(v)) return null;
  const ld = Object.getOwnPropertyDescriptor(v, "length");
  if (ld === undefined || !("value" in ld)) return null;
  const len = ld.value as unknown;
  if (typeof len !== "number" || !Number.isInteger(len) || len < 0 || len > max) return null;
  const out: unknown[] = new Array<unknown>(len);
  for (let i = 0; i < len; i++) {
    const d = Object.getOwnPropertyDescriptor(v, i);
    if (d === undefined || !("value" in d)) return null;
    out[i] = d.value as unknown;
  }
  return out;
}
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

/**
 * Decision 3a (Codex PR286-r3, after three rounds of denylist gaps): the program is a bare name from a fixed allowlist of
 * test runners and package managers, never a path and never anything else. Every shell, launcher and wrapper (`sh`,
 * `env`, `flock`, `xargs`, …) is refused because it is not on the list, not because a list of them is complete.
 */
export const PROGRAMS: readonly string[] = Object.freeze(["node", "pnpm", "npm", "yarn", "bun", "deno", "python3", "python", "pytest", "go", "cargo", "dotnet", "mvn", "gradle"]);
const PROGRAM_SET = new Set(PROGRAMS);

/** Decision 3: an argv array whose program is on the allowlist; later arguments may be empty (the argv is kept exactly). */
export function validCommand(cmd: unknown): cmd is string[] {
  // Codex PR289-r4: total; any input that throws while being read is simply not a valid command.
  try {
    return commandOk(cmd);
  } catch {
    return false;
  }
}
function commandOk(cmd: unknown): boolean {
  const c = copyArray(cmd, MAX_ARGS);
  if (c === null || c.length === 0) return false;
  if (!c.every((a) => typeof a === "string" && a.length <= MAX_ARG && !/[\u0000]/.test(a))) return false;
  // Not a sandbox: what the command may do is bounded by M3.1. This keeps the declared command honest.
  return PROGRAM_SET.has(c[0] as string);
}

/**
 * Pre-review on a1: one snapshot of the test's own data properties, read once. Every check and the entry itself use the
 * snapshot, so a getter cannot answer one value to the check and another to the entry, and nothing is taken from the
 * prototype. An accessor or inherited key is refused.
 */
function snapshot(t: Record<string, unknown>, where: string): Record<string, unknown> {
  if (types.isProxy(t)) throw new TesterError("bad_plan", `${where} is a proxy`);
  // Codex PR289-r1: no prototype, so an own `__proto__` key is just a key (and refused as unknown), never a prototype.
  const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  // Pre-review (v5): a test has at most the six known keys, counted before any property is read or copied. `t` is
  // fresh data from JSON.parse of text within MAX_CONTRACT_TEXT (Codex PR361-r1), so this count is bounded by that text.
  if (Reflect.ownKeys(t).length > KEYS.size) throw new TesterError("bad_plan", `${where} has an unknown key`);
  for (const [k, d] of Object.entries(Object.getOwnPropertyDescriptors(t))) {
    if (!("value" in d)) throw new TesterError("bad_plan", `${where} has an accessor property`);
    const v = d.value as unknown;
    // Codex PR289-r1/r2: an array is copied once by index (copyArray); one that cannot be copied is refused here.
    if (types.isProxy(v)) throw new TesterError("bad_plan", `${where} holds a proxy`);
    if (Array.isArray(v)) {
      const c = copyArray(v, MAX_ARGS);
      if (c === null) throw new TesterError("bad_plan", `${where} has an array that is too long, sparse or has an accessor`);
      out[k] = c;
    } else out[k] = v;
  }
  return out;
}

/** Codex PR359-r3: the length is checked before the pattern, so no id longer than any real one is ever scanned. */
function reqIdOk(r: unknown): boolean {
  return typeof r === "string" && r.length <= MAX_REQ_ID && REQUIREMENT_RE.test(r);
}

function parseTest(raw: unknown, i: number): ContractTest {
  const where = `test ${i + 1}`;
  if (!isObj(raw)) throw new TesterError("bad_plan", `${where} is not an object`);
  const t = snapshot(raw, where);
  for (const k of Object.keys(t)) if (!KEYS.has(k)) throw new TesterError("bad_plan", `${where} has an unknown key`);
  if (typeof t.id !== "string" || !TEST_RE.test(t.id)) throw new TesterError("bad_plan", `${where} has a bad id`);
  if (t.module !== undefined && (typeof t.module !== "string" || !(FLOOR_ID.test(t.module) || MODULE_RE.test(t.module)))) throw new TesterError("bad_plan", `${where} has a bad module id`);
  const reqs = t.requirementIds;
  if (!Array.isArray(reqs) || reqs.length > MAX_REQS || !reqs.every(reqIdOk) || new Set(reqs).size !== reqs.length) throw new TesterError("bad_plan", `${where} has bad requirement ids`);
  // Decision 2: a functional test (no standard tag) is tied to at least one requirement.
  if (t.module === undefined && reqs.length === 0) throw new TesterError("bad_plan", `${where} has no module and no requirement id`);
  if (!validCommand(t.command)) throw new TesterError("bad_plan", `${where} has a bad command (an argv array is required)`);
  if (!validCwd(t.cwd)) throw new TesterError("bad_plan", `${where} has a working directory outside the worktree`);
  if (t.timeoutSec !== undefined && (typeof t.timeoutSec !== "number" || !Number.isInteger(t.timeoutSec) || t.timeoutSec < TIMEOUT.minSec || t.timeoutSec > TIMEOUT.maxSec)) throw new TesterError("bad_plan", `${where} has a timeout outside ${TIMEOUT.minSec}–${TIMEOUT.maxSec} s`);
  return t as unknown as ContractTest;
}

/**
 * Design note "A plan entry is only what testPlan can return" (Codex PR343-r6): the one shape check for an entry, used
 * by `moduleStatus`/`evidenceFor` on our own copy of a caller's entry. It holds every rule `parseTest` applies (id,
 * module, requirement ids, decision 2, decision 3a command, cwd, timeout bounds), so an altered or hand-built plan
 * entry (a `["true"]` command, say) can never be judged green.
 */
export function validPlanEntry(e: PlanEntry): boolean {
  try {
    if (typeof e.id !== "string" || !TEST_RE.test(e.id)) return false;
    if (e.module !== null && (typeof e.module !== "string" || !(FLOOR_ID.test(e.module) || MODULE_RE.test(e.module)))) return false;
    // Codex PR361-r1 (low): copied by index, so a hole (which `every` would skip) is refused, as testPlan refuses it.
    const reqs = copyArray(e.requirementIds, MAX_REQS);
    if (reqs === null || !reqs.every(reqIdOk) || new Set(reqs).size !== reqs.length) return false;
    if (e.module === null && reqs.length === 0) return false;
    if (!validCommand(e.command) || !validCwd(e.cwd)) return false;
    return typeof e.timeoutSec === "number" && Number.isInteger(e.timeoutSec) && e.timeoutSec >= TIMEOUT.minSec && e.timeoutSec <= TIMEOUT.maxSec;
  } catch {
    return false;
  }
}

/** The plan input's two own data properties, read once; an accessor is refused. */
function snapshotInput(input: Record<string, unknown>): { contractTests: unknown; selected: unknown } {
  if (types.isProxy(input)) throw new TesterError("bad_input", "plan input is a proxy");
  const read = (k: string): unknown => {
    const d = Object.getOwnPropertyDescriptor(input, k);
    if (d !== undefined && !("value" in d)) throw new TesterError("bad_input", "plan input has an accessor property");
    return d?.value as unknown;
  };
  return { contractTests: read("contractTests"), selected: read("selected") };
}

/**
 * Decision 2: keep floor tests, the selected modules' tests and untagged functional tests; drop an unselected module's
 * test with `unselected:<id>`. `contractTests` is the contract's tests as canonical JSON text (`JSON.stringify` of the
 * array), at most MAX_CONTRACT_TEXT units (Codex PR361-r1). Duplicate test ids (compared case-insensitively, pre-review) and a selection naming a module twice are refused. The input is copied, never mutated.
 */
export function testPlan(input: { contractTests: string; selected: unknown }): TestPlan {
  // Codex PR289-r4: every failure is a TesterError with a fixed code; a native error from reading an input (a revoked
  // proxy, say) is bad_input, never a different kind of exception.
  try {
    return planOf(input);
  } catch (e) {
    if (e instanceof TesterError) throw e;
    throw new TesterError("bad_input", "plan input could not be read");
  }
}
function planOf(input: { contractTests: unknown; selected: unknown }): TestPlan {
  if (!isObj(input)) throw new TesterError("bad_input", "plan input is not an object");
  const inp = snapshotInput(input);
  const selected = copyArray(inp.selected, MAX_SELECTED);
  if (selected === null || !selected.every((s) => typeof s === "string" && MODULE_RE.test(s))) throw new TesterError("bad_input", "selection is not a list of module ids");
  // Codex PR361-r1: the contract tests are canonical JSON text within MAX_CONTRACT_TEXT; anything else (an object, an
  // array, a Proxy, text over the bound or not canonical) is refused before any of it is read.
  const parsed = readText(inp.contractTests, MAX_CONTRACT_TEXT);
  if (parsed === undefined) throw new TesterError("bad_plan", "contract tests are not canonical JSON text within the bound");
  const contractTests = copyArray(parsed, MAX_TESTS);
  if (contractTests === null) throw new TesterError("bad_plan", "contract tests are not a list");
  const sel = new Set(selected as string[]);
  if (sel.size !== selected.length) throw new TesterError("bad_input", "selection names a module twice");
  const seen = new Set<string>();
  const entries: PlanEntry[] = [];
  const dropped: Dropped[] = [];
  // Design note "Every input has a declared maximum" (Codex PR359-r3): each test is at most 64 x 1000 argv units, a
  // 300-unit cwd, 20 x 128-unit requirement ids and short ids, so validating one test is bounded work and validating
  // the 500 a contract may hold is bounded too. As each test is kept or dropped, the plan text is charged by exactly
  // what that record adds (the record serialised alone, at most about 390 000 units, plus its comma), from the exact
  // length of the empty plan. So the running charge is the plan's exact length: a plan within MAX_PLAN_TEXT is never
  // refused, and an oversized one stops at the first record past it, before the whole plan is serialised.
  let text = JSON.stringify({ entries: [], dropped: [] }).length;
  const charge = (record: PlanEntry | Dropped, count: number): void => {
    text += JSON.stringify(record).length + (count > 0 ? 1 : 0);
    if (text > MAX_PLAN_TEXT) throw new TesterError("bad_plan", "the plan's text is larger than any module needs");
  };
  contractTests.forEach((raw, i) => {
    // `contractTests` is our own copy (copyArray), so this never touches the caller's iterator.
    const t = parseTest(raw, i);
    const idKey = t.id.toLowerCase();
    if (seen.has(idKey)) throw new TesterError("bad_plan", `test ${i + 1} repeats an earlier test id`);
    seen.add(idKey);
    const mod = t.module ?? null;
    if (mod !== null && !FLOOR_ID.test(mod) && !sel.has(mod)) {
      const d: Dropped = { id: t.id, reason: `unselected:${mod}` };
      charge(d, dropped.length);
      dropped.push(d);
      return;
    }
    const e: PlanEntry = { id: t.id, module: mod, requirementIds: [...t.requirementIds], command: [...t.command], cwd: t.cwd, timeoutSec: t.timeoutSec ?? TIMEOUT.defaultSec };
    charge(e, entries.length);
    entries.push(e);
  });
  // The charge is exact; this final check is a guard, and its serialisation is within the bound by then.
  if (JSON.stringify({ entries, dropped }).length > MAX_PLAN_TEXT) throw new TesterError("bad_plan", "the plan's text is larger than any module needs");
  return { entries, dropped };
}
