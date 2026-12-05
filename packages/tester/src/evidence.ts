// M3.3-a2 (docs/modules/M3.3.md, decisions 4–6, design notes "Evidence rows are parsed, never trusted" and
// "Data crosses as text"): evidence from the raw exit code only, per SHA, and the block rule.
import { TesterError } from "./errors.js";
import { MAX_PLAN_TEXT, MODULE_ID, TEST_ID, validPlanEntry, type PlanEntry } from "./plan.js";

const SHA_RE = /^[0-9a-f]{40}$/;
/** Design note "No exported value is validation state": validation reads only SHA_RE; this export is a frozen copy for callers. */
export const SHA: RegExp = Object.freeze(new RegExp(SHA_RE.source));

/** What the sandbox reports for one command (as JSON text). Any other key (a receipt, a summary) is ignored, never read. */
export interface RunResult { exitCode: number | null; timedOut: boolean; signal?: string | null; error?: string | null; outputRef?: string | null }
export interface Evidence {
  /** Decision 5a: the whole declared entry is copied in (test id, module, requirement ids, argv, directory, timeout). */
  commitSha: string; testId: string; module: string | null; requirementIds: string[]; command: string[]; cwd: string; timeoutSec: number;
  exitCode: number | null; passed: boolean; outputRef: string | null; provenance: "tool_result";
}

export const EVIDENCE_KEYS = Object.freeze(["command", "commitSha", "cwd", "exitCode", "module", "outputRef", "passed", "provenance", "requirementIds", "testId", "timeoutSec"]);
const ENTRY_KEYS = ["command", "cwd", "id", "module", "requirementIds", "timeoutSec"];
/**
 * Design note "Data crosses as text" (#357 closed at the review-round limit): every input of this file is JSON text,
 * checked by its length (an O(1) read) before it is parsed. JSON.parse returns only fresh plain data (no accessor,
 * Proxy, prototype, symbol key, shared reference or cycle), so no caller code runs here and every later step is linear
 * in text the call has already bounded. Codex PR359-r1: the text must also be canonical, i.e. exactly what
 * JSON.stringify writes for the value it parses to, so a duplicate member, whitespace or a number written in a form
 * JSON.stringify would not write (an exit code of 1e-400 that parses to 0) is refused, never silently folded.
 * Bounds (Codex PR359-r1): a plan or a plan entry at most MAX_PLAN_TEXT, one row at most MAX_ROW_TEXT (an entry plus the
 * fixed row fields, so evidenceFor's output always parses), the evidence list at most MAX_LIST_TEXT (room for two rows
 * per entry of the largest plan plus 10 000 rows of fixed fields). The worst shape at MAX_LIST_TEXT, a flood of empty
 * objects, parses to about 0.5 GB in a few seconds.
 */
const MAX_ROW_TEXT = MAX_PLAN_TEXT + 4096;
const MAX_LIST_TEXT = 16 * 2 ** 20;
const MAX_RESULT_TEXT = 64 * 1024;
/** Decision 5 ("Only head rows count"): rows on the head per call; more is refused as malformed. */
const MAX_HEAD_ROWS = 10_000;
const MAX_PLAN = 500;
/** A name (test id, commit) longer than this after trimming names nothing. */
const MAX_NAME = 256;
/** An artifact reference: 1–500 printable ASCII characters, so a row's fixed fields stay under 1 Ki of text. */
const REF_RE = /^[\x20-\x7e]{1,500}$/;
const TEST_RE = new RegExp(TEST_ID.source);
const MODULE_RE = new RegExp(MODULE_ID.source);

type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
/** The one way text becomes data here: a string primitive within `max` that is canonical JSON, or `undefined`. */
function readText(text: unknown, max: number): Json | undefined {
  if (typeof text !== "string" || text.length > max) return undefined;
  try {
    const v = JSON.parse(text) as Json;
    return JSON.stringify(v) === text ? v : undefined;
  } catch {
    return undefined;
  }
}
const isRecord = (v: Json | undefined): v is { [k: string]: Json } => typeof v === "object" && v !== null && !Array.isArray(v);
const hasOwn = (o: object, k: string): boolean => Object.prototype.hasOwnProperty.call(o, k);
/** Exactly these keys (JSON objects have no symbol or non-enumerable keys). */
function exactKeys(o: { [k: string]: Json }, keys: readonly string[]): boolean {
  const own = Object.keys(o);
  return own.length === keys.length && keys.every((k) => hasOwn(o, k));
}

/** Decision 5a: the whole declared entry as one canonical string, compared in one comparison. */
const keyOf = (e: PlanEntry): string => JSON.stringify([e.id, e.module, e.requirementIds, e.command, e.cwd, e.timeoutSec]);

/** A plan entry exactly as testPlan returns it (its six keys, and every rule testPlan applies), or null. */
function entryOf(v: Json | undefined): PlanEntry | null {
  if (!isRecord(v) || !exactKeys(v, ENTRY_KEYS)) return null;
  const e = v as unknown as PlanEntry;
  return validPlanEntry(e) ? e : null;
}

/**
 * The design note "Evidence rows are parsed, never trusted": a row is evidence only with exactly the keys `evidenceFor`
 * writes, each of its declared type, a declared entry testPlan could return, and `passed` only with exit code 0.
 */
function rowOf(v: Json | undefined): Evidence | null {
  if (!isRecord(v) || !exactKeys(v, EVIDENCE_KEYS)) return null;
  const { commitSha, testId, module, requirementIds, command, cwd, timeoutSec, exitCode, passed, outputRef, provenance } = v;
  if (typeof commitSha !== "string" || !SHA_RE.test(commitSha) || provenance !== "tool_result" || typeof passed !== "boolean") return null;
  if (exitCode !== null && !(typeof exitCode === "number" && Number.isSafeInteger(exitCode))) return null;
  if (passed && exitCode !== 0) return null;
  if (outputRef !== null && !(typeof outputRef === "string" && REF_RE.test(outputRef))) return null;
  if (entryOf({ id: testId, module, requirementIds, command, cwd, timeoutSec } as Json) === null) return null;
  return v as unknown as Evidence;
}

/** One stored row (JSON text) as evidence, or null when it is not exactly what `evidenceFor` writes. */
export function parseEvidence(row: unknown): Evidence | null {
  return rowOf(readText(row, MAX_ROW_TEXT));
}

/**
 * Decision 4: passed only for exit code 0 with no timeout, no signal and no sandbox error. `entry` is one plan entry and
 * `result` the sandbox's run result, each as JSON text. Only the result's five fields are read, so a model-written
 * receipt or summary passed alongside cannot change the outcome.
 */
export function evidenceFor(commitSha: string, entry: string, result: string): Evidence {
  if (typeof commitSha !== "string" || !SHA_RE.test(commitSha)) throw new TesterError("bad_input", "commit sha is not 40 lower-case hex");
  const en = entryOf(readText(entry, MAX_PLAN_TEXT));
  if (en === null) throw new TesterError("bad_input", "plan entry is not a plan entry");
  const res = readText(result, MAX_RESULT_TEXT);
  if (!isRecord(res)) throw new TesterError("bad_result", "run result is not a JSON object");
  const field = (k: string): Json | undefined => (hasOwn(res, k) ? res[k] : undefined);
  const code = field("exitCode");
  const exitCode = typeof code === "number" && Number.isSafeInteger(code) ? code : null; // what parseEvidence accepts
  const nil = (x: Json | undefined): boolean => x === undefined || x === null;
  const clean = field("timedOut") === false && nil(field("signal")) && nil(field("error"));
  const out = field("outputRef");
  const ref = typeof out === "string" && REF_RE.test(out) ? out : null;
  return {
    commitSha, testId: en.id, module: en.module, requirementIds: en.requirementIds, command: en.command, cwd: en.cwd, timeoutSec: en.timeoutSec,
    exitCode, passed: exitCode === 0 && clean, outputRef: ref, provenance: "tool_result",
  };
}

/** A name as rows are matched on: trimmed and lower-cased; `null` when it is longer than MAX_NAME after trimming. */
function nameOf(s: string): string | null {
  const t = s.trim();
  return t.length <= MAX_NAME ? t.toLowerCase() : null;
}

export type ModuleStatus =
  | { status: "green" }
  | { status: "blocked"; reason: "no-tests" | "tests-failing"; failing: string[]; missing: string[] };

/**
 * Decisions 5, 5a and 6. `plan` is the JSON text of a TestPlan (`{entries, dropped}`) and `evidence` the JSON text of a
 * list of stored rows. Only rows on `head` count; the module is green only when every plan entry has a passing row for
 * its whole declared entry there. Any failing or malformed row on the head that names a plan test blocks it, also when
 * another row for the same test passed: a re-run never clears a failure on the same SHA. A row for no plan test, or for
 * another commit, has no effect.
 */
export function moduleStatus(head: string, plan: string, evidence: string): ModuleStatus {
  if (typeof head !== "string" || !SHA_RE.test(head)) throw new TesterError("bad_input", "head is not 40 lower-case hex");
  const pl = readText(plan, MAX_PLAN_TEXT);
  // A plan is exactly what testPlan returns: `{entries, dropped}` (pre-review nit).
  const raw = isRecord(pl) && exactKeys(pl, ["dropped", "entries"]) && Array.isArray(pl.dropped) ? pl.entries : undefined;
  if (!isRecord(pl)) throw new TesterError("bad_input", "plan is not a list of plan entries");
  if (!Array.isArray(raw) || raw.length > MAX_PLAN) throw new TesterError("bad_input", "plan is not a list of plan entries");
  const entries: PlanEntry[] = [];
  for (const r of raw) {
    const e = entryOf(r);
    if (e === null) throw new TesterError("bad_input", "plan is not a list of plan entries");
    entries.push(e);
  }
  // Codex PR343-r7: test ids are unique ignoring case (decision 2), so one row never satisfies two entries.
  const byId = new Map<string, PlanEntry>();
  for (const e of entries) byId.set(e.id.toLowerCase(), e);
  if (byId.size !== entries.length) throw new TesterError("bad_input", "plan repeats a test id");
  // Codex PR359-r1: `dropped` is only what testPlan writes: `{id, reason: "unselected:<build-standard module>"}`, never a
  // floor test (testPlan always keeps F1–F3), and no id twice across entries and dropped.
  const ids = new Set(byId.keys());
  // Pre-review (v5): the test count is checked before any dropped record is read.
  if (entries.length + (pl.dropped as Json[]).length > MAX_PLAN) throw new TesterError("bad_input", "plan holds more tests than a contract may");
  const keptModules = new Set(entries.map((e) => e.module));
  for (const d of pl.dropped as Json[]) {
    if (!isRecord(d) || !exactKeys(d, ["id", "reason"]) || typeof d.id !== "string" || !TEST_RE.test(d.id) || typeof d.reason !== "string") throw new TesterError("bad_input", "plan drops a test testPlan would not drop");
    const m = /^unselected:(.*)$/.exec(d.reason);
    if (m === null || !MODULE_RE.test(m[1] as string) || ids.has(d.id.toLowerCase())) throw new TesterError("bad_input", "plan drops a test testPlan would not drop");
    // testPlan never drops a module it keeps.
    if (keptModules.has(m[1] as string)) throw new TesterError("bad_input", "plan drops a test testPlan would not drop");
    ids.add(d.id.toLowerCase());
  }
  if (entries.length === 0) return { status: "blocked", reason: "no-tests", failing: [], missing: [] };
  const planKey = new Map<PlanEntry, string>(entries.map((e) => [e, keyOf(e)]));

  const rows = readText(evidence, MAX_LIST_TEXT);
  if (!Array.isArray(rows)) throw new TesterError("bad_input", "evidence is not a JSON list");
  const failed = new Set<string>();
  const passed = new Set<string>();
  let headRows = 0;
  for (const v of rows) {
    // A row that is not an object names nothing we can read; it is refused rather than dropped (pre-review, 30 Nov).
    if (!isRecord(v)) throw new TesterError("bad_input", "an evidence row is not an object");
    // Decision 5: a row naming no commit, or another commit, is not evidence for the head and counts towards no limit.
    if (!hasOwn(v, "commitSha")) continue;
    const sha = v.commitSha;
    if (typeof sha !== "string") throw new TesterError("bad_input", "an evidence row names its commit with a non-string");
    if (nameOf(sha) !== head) continue;
    if (++headRows > MAX_HEAD_ROWS) throw new TesterError("bad_input", "more evidence rows on one head than any plan needs");
    if (!hasOwn(v, "testId")) continue; // names no test: no effect
    const tid = v.testId;
    if (typeof tid !== "string") throw new TesterError("bad_input", "an evidence row names its test with a non-string");
    const id = nameOf(tid);
    const want = id === null ? undefined : byId.get(id);
    if (want === undefined) continue; // a row for no plan test has no effect (decision 5a)
    // Codex PR359-r2: a row in the list obeys the same row bound as parseEvidence (its serialised text, linear in what
    // the list bound already admitted), so a row parseEvidence refuses is malformed here too and blocks its test.
    const row = JSON.stringify(v).length <= MAX_ROW_TEXT ? rowOf(v) : null;
    // Decision 6 over 5a: a malformed or failing head row for a plan test blocks it, whatever entry it declares.
    if (row === null || !row.passed) failed.add(want.id);
    else if (keyOf({ id: row.testId, module: row.module, requirementIds: row.requirementIds, command: row.command, cwd: row.cwd, timeoutSec: row.timeoutSec }) === planKey.get(want)) passed.add(want.id);
  }
  const failing = entries.filter((e) => failed.has(e.id)).map((e) => e.id);
  const missing = entries.filter((e) => !failed.has(e.id) && !passed.has(e.id)).map((e) => e.id);
  if (failing.length === 0 && missing.length === 0) return { status: "green" };
  return { status: "blocked", reason: "tests-failing", failing, missing };
}
