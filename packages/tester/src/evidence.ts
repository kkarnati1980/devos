// M3.3-a2 (docs/modules/M3.3.md, decisions 4–6 and the design note "Evidence rows are parsed, never trusted"): evidence from the raw exit code only, per SHA, and the block rule.
import { TesterError } from "./errors.js";
import type { PlanEntry, TestPlan } from "./plan.js";

export const SHA = /^[0-9a-f]{40}$/;

/** What the sandbox reports for one command. Any other key (a receipt, a summary) is ignored, never read. */
export interface RunResult { exitCode: number | null; timedOut: boolean; signal?: string | null; error?: string | null; outputRef?: string | null }
export interface Evidence {
  /** Decision 5a: the whole declared entry is copied in (test id, module, requirement ids, argv, directory, timeout). */
  commitSha: string; testId: string; module: string | null; requirementIds: string[]; command: string[]; cwd: string; timeoutSec: number;
  exitCode: number | null; passed: boolean; outputRef: string | null; provenance: "tool_result";
}

/**
 * Decision 4: passed only for exit code 0 with no timeout, no signal and no sandbox error. Nothing else in `result`
 * is read, so a model-written receipt or summary passed alongside cannot change the outcome.
 */
/**
 * Decision 5a (Codex PR286-r4, design note): the identity of a plan entry is the whole declared entry (id, module,
 * requirement ids, argv, working directory, timeout), one canonical string. Evidence copies the whole entry, and
 * `moduleStatus` compares the row's key with the entry's key in one comparison, so no declared attribute can be left
 * out of the match (r1: a sparse argv, r4: the directory).
 */
export function entryKey(entry: PlanEntry): string {
  return JSON.stringify(["m3.3-entry-v1", entry.id, entry.module, entry.requirementIds, entry.command, entry.cwd, entry.timeoutSec]);
}
/** The exact key set `evidenceFor` writes; `parseEvidence` accepts no other. */
export const EVIDENCE_KEYS = Object.freeze(["command", "commitSha", "cwd", "exitCode", "module", "outputRef", "passed", "provenance", "requirementIds", "testId", "timeoutSec"]);
const strings = (v: unknown): v is string[] =>
  Array.isArray(v) && Object.keys(v).length === v.length && v.every((x, i) => Object.prototype.hasOwnProperty.call(v, i) && typeof x === "string");

/**
 * Design note "Evidence rows are parsed, never trusted" (Codex PR286-r1/r4/r5): a stored row is evidence only with
 * exactly the keys `evidenceFor` writes, each an own data property of its declared type (`module` present, a string or
 * null). Returns a copy, or null for anything else; no field of a row that does not parse is ever compared.
 */
export function parseEvidence(row: unknown): Evidence | null {
  if (typeof row !== "object" || row === null || Array.isArray(row)) return null;
  const d = Object.getOwnPropertyDescriptors(row);
  const keys = Object.keys(d).sort();
  if (keys.length !== EVIDENCE_KEYS.length || keys.some((k, i) => k !== EVIDENCE_KEYS[i])) return null;
  const v: Record<string, unknown> = {};
  for (const k of keys) {
    const p = d[k] as PropertyDescriptor;
    if (!("value" in p) || !p.enumerable) return null;
    v[k] = p.value;
  }
  const ok =
    typeof v.commitSha === "string" && SHA.test(v.commitSha) &&
    typeof v.testId === "string" && v.testId.length > 0 &&
    (v.module === null || typeof v.module === "string") &&
    strings(v.requirementIds) && strings(v.command) &&
    typeof v.cwd === "string" &&
    typeof v.timeoutSec === "number" && Number.isSafeInteger(v.timeoutSec) &&
    (v.exitCode === null || (typeof v.exitCode === "number" && Number.isSafeInteger(v.exitCode))) &&
    typeof v.passed === "boolean" &&
    (v.outputRef === null || typeof v.outputRef === "string") &&
    v.provenance === "tool_result";
  if (!ok) return null;
  return { ...(v as unknown as Evidence), requirementIds: [...(v.requirementIds as string[])], command: [...(v.command as string[])] };
}

const keyOf = (e: Evidence): string => JSON.stringify(["m3.3-entry-v1", e.testId, e.module, e.requirementIds, e.command, e.cwd, e.timeoutSec]);

export function evidenceFor(commitSha: string, entry: PlanEntry, result: RunResult): Evidence {
  if (typeof commitSha !== "string" || !SHA.test(commitSha)) throw new TesterError("bad_input", "commit sha is not 40 lower-case hex");
  if (!entry || typeof entry.id !== "string" || !Array.isArray(entry.requirementIds) || !Array.isArray(entry.command) || typeof entry.cwd !== "string" || typeof entry.timeoutSec !== "number") throw new TesterError("bad_input", "plan entry is not a plan entry");
  if (typeof result !== "object" || result === null) throw new TesterError("bad_result", "run result is not an object");
  const code = result.exitCode;
  const exitCode = typeof code === "number" && Number.isInteger(code) ? code : null;
  const clean = result.timedOut === false && (result.signal === undefined || result.signal === null) && (result.error === undefined || result.error === null);
  const ref = typeof result.outputRef === "string" && result.outputRef.length > 0 && result.outputRef.length <= 500 ? result.outputRef : null;
  return {
    commitSha, testId: entry.id, module: entry.module ?? null, requirementIds: [...entry.requirementIds], command: [...entry.command], cwd: entry.cwd, timeoutSec: entry.timeoutSec,
    exitCode, passed: exitCode === 0 && clean, outputRef: ref, provenance: "tool_result",
  };
}

export type ModuleStatus =
  | { status: "green" }
  | { status: "blocked"; reason: "no-tests" | "tests-failing"; failing: string[]; missing: string[] };

/**
 * Decisions 5, 5a and 6: only evidence on `head` for the entry's own whole declared entry counts (a row for another
 * command, directory or timeout is not evidence for that test); the module is green only when every plan entry has passing evidence
 * there. Any failing row on the head blocks, also when another row for the same test passed: a re-run never clears a
 * failure on the same SHA (decision 4; AT9 runs each test once). A row counts as passing only when it is `tool_result`
 * evidence with exit code 0, so a row whose `passed` flag disagrees with its raw exit code never turns a module green.
 */
export function moduleStatus(head: string, plan: TestPlan, evidence: readonly Evidence[]): ModuleStatus {
  if (typeof head !== "string" || !SHA.test(head)) throw new TesterError("bad_input", "head is not 40 lower-case hex");
  if (!plan || !Array.isArray(plan.entries) || !Array.isArray(evidence)) throw new TesterError("bad_input", "plan or evidence is not a list");
  if (plan.entries.length === 0) return { status: "blocked", reason: "no-tests", failing: [], missing: [] };
  const failing: string[] = [];
  const missing: string[] = [];
  // Parse first (design note): only rows that parse are compared. A row on the head that names this test but does not
  // parse blocks it (failing), so a malformed row can never be silently dropped to let a passing row stand alone.
  const parsed = evidence.map((e) => ({ raw: e, row: parseEvidence(e) }));
  for (const p of plan.entries) {
    const key = entryKey(p);
    const broken = parsed.some(({ raw, row }) => row === null && typeof raw === "object" && raw !== null && (raw as { commitSha?: unknown }).commitSha === head && (raw as { testId?: unknown }).testId === p.id);
    const rows = parsed.flatMap(({ row }) => (row && row.commitSha === head && keyOf(row) === key ? [row] : []));
    if (broken) failing.push(p.id);
    else if (rows.length === 0) missing.push(p.id);
    else if (!rows.every((e) => e.passed === true && e.exitCode === 0)) failing.push(p.id);
  }
  if (failing.length === 0 && missing.length === 0) return { status: "green" };
  return { status: "blocked", reason: "tests-failing", failing, missing };
}
