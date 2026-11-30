// M3.3-a (docs/modules/M3.3.md, decisions 4–6): evidence from the raw exit code only, per SHA, and the block rule.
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
/** The same key, from what an evidence row says it ran (a hole in an array is written as null, so it never matches). */
function rowKey(e: Evidence): string | null {
  try {
    return JSON.stringify(["m3.3-entry-v1", e.testId, e.module, e.requirementIds, e.command, e.cwd, e.timeoutSec]);
  } catch {
    return null;
  }
}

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
  for (const p of plan.entries) {
    // Decision 5a: one comparison of the whole declared entry, never field by field.
    const key = entryKey(p);
    const rows = evidence.filter((e) => e && e.commitSha === head && rowKey(e) === key);
    if (rows.length === 0) missing.push(p.id);
    else if (!rows.every((e) => e.passed === true && e.exitCode === 0 && e.provenance === "tool_result")) failing.push(p.id);
  }
  if (failing.length === 0 && missing.length === 0) return { status: "green" };
  return { status: "blocked", reason: "tests-failing", failing, missing };
}
