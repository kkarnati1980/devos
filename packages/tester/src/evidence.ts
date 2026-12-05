// M3.3-a2 (docs/modules/M3.3.md, decisions 4–6 and the design note "Evidence rows are parsed, never trusted"): evidence from the raw exit code only, per SHA, and the block rule.
import { createHash } from "node:crypto";
import { types } from "node:util";
import { TesterError } from "./errors.js";
import { validPlanEntry, type PlanEntry, type TestPlan } from "./plan.js";

const SHA_RE = /^[0-9a-f]{40}$/;
/** Design note "No exported value is validation state": validation reads only SHA_RE; this export is a frozen copy for callers. */
export const SHA: RegExp = Object.freeze(new RegExp(SHA_RE.source));

/** What the sandbox reports for one command. Any other key (a receipt, a summary) is ignored, never read. */
export interface RunResult { exitCode: number | null; timedOut: boolean; signal?: string | null; error?: string | null; outputRef?: string | null }
export interface Evidence {
  /** Decision 5a: the whole declared entry is copied in (test id, module, requirement ids, argv, directory, timeout). */
  commitSha: string; testId: string; module: string | null; requirementIds: string[]; command: string[]; cwd: string; timeoutSec: number;
  exitCode: number | null; passed: boolean; outputRef: string | null; provenance: "tool_result";
}

/**
 * Decision 5a (Codex PR286-r4, design note): the identity of a plan entry is the whole declared entry (id, module,
 * requirement ids, argv, working directory, timeout), one canonical string. Evidence copies the whole entry, and
 * `moduleStatus` compares the row's key with the entry's key in one comparison, so no declared attribute can be left
 * out of the match (r1: a sparse argv, r4: the directory).
 */
/** Code units hashed per chunk: a slice keeps each UTF-16 unit, a lone surrogate included. */
const HASH_CHUNK = 4096;
export function entryKey(entry: PlanEntry): string {
  // Codex PR351-r2, design note "A key never grows with its entry": the canonical entry is streamed into SHA-256, each
  // string length-prefixed and each list count-prefixed (so no two entries share a stream), and never joined into one
  // string. A key is always 64 hex characters, however long the requirement ids an entry may legally hold (decision 2a).
  const h = createHash("sha256");
  // Pre-review: hashed as UTF-16LE, the units `length` counts, so a lone surrogate is never folded into U+FFFD.
  // Codex PR351-r3, design note "Work is charged before it is done, once": a string is hashed in fixed-size chunks, so
  // no buffer grows with a requirement id (decision 2a bounds the count of ids, not their length).
  const str = (v: string): void => {
    h.update(`s${v.length}:`);
    for (let k = 0; k < v.length; k += HASH_CHUNK) h.update(Buffer.from(v.slice(k, k + HASH_CHUNK), "utf16le"));
  };
  const list = (vs: readonly string[]): void => { h.update(`l${vs.length}:`); for (const v of vs) str(v); };
  h.update("m3.3-entry-v2|");
  str(entry.id);
  if (entry.module === null) h.update("n"); else str(entry.module);
  list(entry.requirementIds);
  list(entry.command);
  str(entry.cwd);
  h.update(`t${entry.timeoutSec}`);
  return h.digest("hex");
}
/** The exact key set `evidenceFor` writes; `parseEvidence` accepts no other. */
export const EVIDENCE_KEYS = Object.freeze(["command", "commitSha", "cwd", "exitCode", "module", "outputRef", "passed", "provenance", "requirementIds", "testId", "timeoutSec"]);
const MAX_LIST = 64;
/**
 * Design note "Only head rows count" (Codex PR343-r3): the row cap applies to rows that name the head, never to the
 * caller's whole list, so evidence accumulated on older commits can never stop a passing head from being green
 * (decision 5). 10,000 head rows is 20 per test for a 500-test plan; more on one head is refused as malformed.
 */
const MAX_HEAD_ROWS = 10_000;
const MAX_ARRAY_LENGTH = 2 ** 32 - 1;
/** Longer than any head (40 hex) or plan test id (decision 2), with room for surrounding blanks. */
const MAX_NAME = 256;
/** Blanks scanned around long names per call (Codex PR351-r2): 64 MiB, far beyond any evidence a plan produces. */
const MAX_PAD_SCAN = 64 * 2 ** 20;
const WS = /\s/;
/**
 * Design note "Work is charged before it is done, once" (pre-review of the #351 replacement): a head row's text (its
 * test id, module, requirement ids, argv, directory, output ref and provenance) is charged by length, read in O(1),
 * before the row is validated, keyed or hashed. Past 64 Mi characters per call the list is refused as malformed, so
 * validation and hashing stay linear in a bounded amount of text whatever strings the rows share.
 */
const MAX_ROW_TEXT = 64 * 2 ** 20;
/** Own fields of head rows naming a plan test, per call: 11 per row is 110,000 for 10,000 rows; 1 Mi leaves room. */
const MAX_ROW_FIELDS = 2 ** 20;

/**
 * Design note "One read per input value" (M3.3-a1, Codex PR289-r1–r3), here too: a caller's array is copied once by
 * index from own data descriptors into a fresh array, its length read from its own descriptor and capped first; a
 * Proxy, a hole or an accessor element gives null. Nothing later reads the caller's array again.
 */
function copyList(v: unknown, max: number): unknown[] | null {
  try {
    if (types.isProxy(v) || !Array.isArray(v)) return null; // proxy check first: Array.isArray throws on a revoked proxy
    const ld = Object.getOwnPropertyDescriptor(v, "length");
    const len = ld !== undefined && "value" in ld ? (ld.value as unknown) : undefined;
    if (typeof len !== "number" || !Number.isInteger(len) || len < 0 || len > max) return null;
    const out: unknown[] = new Array<unknown>(len);
    for (let i = 0; i < len; i++) {
      const d = Object.getOwnPropertyDescriptor(v, i);
      if (d === undefined || !("value" in d)) return null;
      out[i] = d.value as unknown;
    }
    return out;
  } catch {
    return null;
  }
}
const copyStrings = (v: unknown): string[] | null => {
  const c = copyList(v, MAX_LIST);
  return c !== null && c.every((x) => typeof x === "string") ? (c as string[]) : null;
};
/** An object's own enumerable data properties, read once; null for a Proxy, an array, an accessor or a throwing read. */
function ownData(o: unknown): Record<string, unknown> | null {
  try {
    if (typeof o !== "object" || o === null || types.isProxy(o) || Array.isArray(o)) return null; // proxy check first (revoked proxy)
    // Codex PR343-r1: plain data only. A row wrapped with Object.create(row) has no own fields, so reading it as empty
    // would drop what it names; it is not plain data, and moduleStatus refuses it.
    const proto: unknown = Object.getPrototypeOf(o);
    if (proto !== Object.prototype && proto !== null) return null;
    const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    const ds = Object.getOwnPropertyDescriptors(o);
    for (const k of Reflect.ownKeys(ds)) {
      const p = ds[k as string] as PropertyDescriptor;
      if (typeof k !== "string" || !("value" in p) || !p.enumerable) return null;
      out[k] = p.value as unknown;
    }
    return out;
  } catch {
    return null;
  }
}

/**
 * Design note "Evidence rows are parsed, never trusted" (Codex PR286-r1/r4/r5): a stored row is evidence only with
 * exactly the keys `evidenceFor` writes, each an own data property of its declared type (`module` present, a string or
 * null). Returns a copy, or null for anything else; no field of a row that does not parse is ever compared.
 */
export function parseEvidence(row: unknown): Evidence | null {
  return parseSnapshot(ownData(row));
}
/** Codex PR343-r3 (low): the parser over a row's one own-data snapshot, so `moduleStatus` reads each row once. */
function parseSnapshot(v: Record<string, unknown> | null): Evidence | null {
  if (v === null) return null;
  // Pre-review (high): the key count is checked before the keys are sorted, so a wide row costs O(1) here per reference.
  const all = Object.keys(v);
  if (all.length !== EVIDENCE_KEYS.length) return null;
  const keys = all.sort();
  if (keys.length !== EVIDENCE_KEYS.length || keys.some((k, i) => k !== EVIDENCE_KEYS[i])) return null;
  const requirementIds = copyStrings(v.requirementIds);
  const command = copyStrings(v.command);
  const ok =
    typeof v.commitSha === "string" && SHA_RE.test(v.commitSha) &&
    typeof v.testId === "string" && v.testId.length > 0 &&
    (v.module === null || typeof v.module === "string") &&
    requirementIds !== null && command !== null &&
    typeof v.cwd === "string" &&
    typeof v.timeoutSec === "number" && Number.isSafeInteger(v.timeoutSec) &&
    (v.exitCode === null || (typeof v.exitCode === "number" && Number.isSafeInteger(v.exitCode))) &&
    // Pre-review: only rows `evidenceFor` can write. `passed` is true only with exit code 0, and `outputRef` is null or
    // 1–500 characters.
    typeof v.passed === "boolean" && (v.passed === false || v.exitCode === 0) &&
    (v.outputRef === null || (typeof v.outputRef === "string" && v.outputRef.length > 0 && v.outputRef.length <= 500)) &&
    v.provenance === "tool_result";
  if (!ok) return null;
  // Design note "A plan entry is only what testPlan can return", applied to rows (Codex PR343-r8/r9): the entry a row
  // declares must itself pass validPlanEntry (id, module, requirement ids, decision 3a command, cwd, timeout bounds), so
  // a row with any field testPlan could never emit (an oversized cwd or argument, an off-list command) is a malformed
  // row that blocks the test it names and is never keyed.
  const declared: PlanEntry = { id: v.testId as string, module: v.module as string | null, requirementIds: requirementIds!, command: command!, cwd: v.cwd as string, timeoutSec: v.timeoutSec as number };
  if (!validPlanEntry(declared)) return null;
  return {
    commitSha: v.commitSha as string, testId: v.testId as string, module: v.module as string | null, requirementIds: requirementIds!, command: command!,
    cwd: v.cwd as string, timeoutSec: v.timeoutSec as number, exitCode: v.exitCode as number | null, passed: v.passed as boolean,
    outputRef: v.outputRef as string | null, provenance: "tool_result",
  };
}

/** A plan entry read once into our own copy (the shape `testPlan` returns); null for anything else. */
function readEntry(e: unknown): PlanEntry | null {
  return entryFromSnapshot(ownData(e));
}
/**
 * Codex PR357-r1 (low), design note "One read per input value": an entry is built from its one own-data snapshot. Its
 * arrays are copied once (by the caller, or here if it has not), and nothing reads the caller's entry or arrays again.
 */
function entryFromSnapshot(v: Record<string, unknown> | null): PlanEntry | null {
  if (v === null) return null;
  const requirementIds = copyStrings(v.requirementIds);
  const command = copyStrings(v.command);
  if (typeof v.id !== "string" || v.id.trim().length === 0 || !("module" in v) || !(v.module === null || typeof v.module === "string") || requirementIds === null || command === null || typeof v.cwd !== "string" || typeof v.timeoutSec !== "number" || !Number.isSafeInteger(v.timeoutSec)) return null;
  const entry: PlanEntry = { id: v.id, module: v.module as string | null, requirementIds, command, cwd: v.cwd, timeoutSec: v.timeoutSec };
  // Codex PR343-r6: the copy must also be an entry `testPlan` could return (decision 3a command, cwd, bounds).
  // Codex PR343-r9: testPlan always writes `module` (a string or null), so an entry without its own `module` is refused.
  return validPlanEntry(entry) ? entry : null;
}
/**
 * Codex PR357-r1 (medium), design note "Text is charged from our own copies only": a snapshot's two list fields are
 * replaced by our one copy of each (null when the value is not a plain list of at most MAX_LIST elements), so every
 * later read (the charge, the parse) reads our copy, never the caller's array, iterator or getter.
 */
function ownLists(v: Record<string, unknown>): void {
  for (const k of ["requirementIds", "command"] as const) v[k] = copyList(v[k], MAX_LIST);
}
/** The characters a snapshot's text fields hold: strings directly, the two lists through our copies. Nothing else is read. */
function textOf(v: Record<string, unknown>, scalars: readonly string[]): number {
  let n = 0;
  for (const k of scalars) { const x = v[k]; if (typeof x === "string") n += x.length; }
  for (const k of ["requirementIds", "command"] as const) {
    const c = v[k];
    if (Array.isArray(c)) for (const x of c as unknown[]) if (typeof x === "string") n += x.length; // our own copy (ownLists)
  }
  return n;
}

// One key function (pre-review): a row is keyed through entryKey itself, so decision 5a has one place to change.
const keyOf = (e: Evidence): string => entryKey({ id: e.testId, module: e.module, requirementIds: e.requirementIds, command: e.command, cwd: e.cwd, timeoutSec: e.timeoutSec });

/**
 * Codex PR343-r2: a run result is read for its five fields only, each once as an own data property; any other key, of
 * any kind (a non-enumerable summary, a symbol, an accessor receipt), is never read and never refuses the result. One
 * of the five fields held by an accessor, a Proxy or a non-plain object is refused (`bad_result`).
 */
const RESULT_KEYS = ["exitCode", "timedOut", "signal", "error", "outputRef"] as const;
function readResult(o: unknown): Record<string, unknown> | null {
  try {
    if (typeof o !== "object" || o === null || types.isProxy(o) || Array.isArray(o)) return null;
    const proto: unknown = Object.getPrototypeOf(o);
    if (proto !== Object.prototype && proto !== null) return null;
    const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    for (const k of RESULT_KEYS) {
      const d = Object.getOwnPropertyDescriptor(o, k);
      if (d === undefined) continue;
      if (!("value" in d)) return null; // one of the five fields held by an accessor: refused (it could answer twice)
      out[k] = d.value as unknown;
    }
    return out;
  } catch {
    return null;
  }
}

/**
 * Decision 4: passed only for exit code 0 with no timeout, no signal and no sandbox error. Nothing else in `result`
 * is read, so a model-written receipt or summary passed alongside cannot change the outcome.
 */
export function evidenceFor(commitSha: string, entry: PlanEntry, result: RunResult): Evidence {
  if (typeof commitSha !== "string" || !SHA_RE.test(commitSha)) throw new TesterError("bad_input", "commit sha is not 40 lower-case hex");
  const en = readEntry(entry);
  if (en === null) throw new TesterError("bad_input", "plan entry is not a plan entry");
  // The run result's fields are read once each, as own data properties; any other key (a receipt) is never read.
  const res = readResult(result);
  if (res === null) throw new TesterError("bad_result", "run result is not a plain object");
  const code = res.exitCode;
  const exitCode = typeof code === "number" && Number.isSafeInteger(code) ? code : null; // what parseEvidence accepts (pre-review)
  const clean = res.timedOut === false && (res.signal === undefined || res.signal === null) && (res.error === undefined || res.error === null);
  const out = res.outputRef;
  const ref = typeof out === "string" && out.length > 0 && out.length <= 500 ? out : null;
  return {
    commitSha, testId: en.id, module: en.module, requirementIds: en.requirementIds, command: en.command, cwd: en.cwd, timeoutSec: en.timeoutSec,
    exitCode, passed: exitCode === 0 && clean, outputRef: ref, provenance: "tool_result",
  };
}

/**
 * Codex PR357-r1, design note "A row leaves only its outcome": what a head row means for the plan is one small value,
 * worked out once per distinct row object. `null` has no effect (a row for no plan test); otherwise the plan test id it
 * names, whether it blocks it (failing or malformed, decision 6), and for a passing row its entry key (decision 5a).
 * Only this outcome is kept per row object; the row's snapshot is dropped as soon as the outcome is known.
 */
type Outcome = { id: string; blocks: boolean; key: string | null } | null;

/**
 * Design notes "One read per input value" and "Only head rows count" (Codex PR343-r3): the caller's list is walked once
 * by index, each element read from its own data descriptor, and each row read once into one own-data snapshot that both
 * the parser and the naming check use. A row that names another commit is dropped right there and counts towards no
 * limit; each reference to a row that names the head counts towards MAX_HEAD_ROWS and hands its outcome to `visit`.
 * A row object listed again reuses its outcome: it is never read, charged, parsed or hashed again (Codex PR357-r1).
 * A hole, an accessor element or a Proxy list is `bad_input`, as before.
 */
function headRows(head: string, evidence: unknown, wanted: (testId: string) => boolean, visit: (o: Outcome) => void, planText: number): void {
  const bad = (why: string): never => { throw new TesterError("bad_input", why); };
  let len: unknown;
  try {
    if (types.isProxy(evidence) || !Array.isArray(evidence)) return bad("evidence is not a list");
    const ld = Object.getOwnPropertyDescriptor(evidence, "length");
    len = ld !== undefined && "value" in ld ? (ld.value as unknown) : undefined;
  } catch {
    return bad("evidence is not a list");
  }
  if (typeof len !== "number" || !Number.isInteger(len) || len < 0 || len > MAX_ARRAY_LENGTH) return bad("evidence is not a list");
  let count = 0; // Codex PR351-r1: head rows are counted and handed to `visit` one at a time, never kept
  const counted = (): void => {
    if (count >= MAX_HEAD_ROWS) bad("more evidence rows on the head than any plan needs");
    count += 1;
  };
  // Codex PR351-r2: a name is trimmed and lower-cased, so a padded older commit is still another commit (dropped) and a
  // padded failing test id still names its test (it blocks). A name longer than MAX_NAME is trimmed by scanning its
  // blanks from both ends (no copy, no memo), and names nothing unless its core is MAX_NAME characters or fewer. The
  // blanks scanned in long names count against MAX_PAD_SCAN per call; past it the list is refused as malformed
  // (`bad_input`), so a call's work stays linear in a bounded amount of text whatever the rows share.
  let padScanned = 0;
  // Codex PR357-r2: one 64 Mi text budget per call, shared by the plan and the rows: the rows start where the plan
  // left it, never with a fresh budget.
  let rowText = planText;
  // Codex PR357-r2: a head row's own fields are counted (one key list, no descriptor or value copied) before it is read
  // as plain data, against MAX_ROW_FIELDS per call; past it the list is refused as malformed.
  let fields = 0;
  // Codex PR357-r1: one outcome per head row object, at most MAX_HEAD_ROWS of them (each reference is counted), each a
  // plan id and a 64-hex key at most. Rows naming another commit are never memoised.
  const outcomes = new Map<object, Outcome>();
  const low = (v: unknown) => {
    if (typeof v !== "string") return null;
    if (v.length <= MAX_NAME) return v.trim().toLowerCase();
    // Codex PR351-r3, design note "Work is charged before it is done, once": each blank is charged before it is
    // scanned, so the scan stops at the budget instead of finishing first.
    const charge = (): void => { if (++padScanned > MAX_PAD_SCAN) bad("evidence rows pad their names with more blanks than any evidence needs"); };
    let i = 0;
    let j = v.length;
    // No memo keyed on a name's text (pre-review of dc80fd7a, high): V8 hashes long strings by length, so such a memo
    // compares whole names on every lookup. A padded name naming another commit is charged per reference; it fails closed.
    while (i < j && WS.test(v[i] as string)) { charge(); i += 1; }
    while (j > i && WS.test(v[j - 1] as string)) { charge(); j -= 1; }
    return j - i <= MAX_NAME ? v.slice(i, j).toLowerCase() : "";
  };
  for (let i = 0; i < len; i++) {
    let e: unknown;
    try {
      const d = Object.getOwnPropertyDescriptor(evidence, i);
      if (d === undefined || !("value" in d)) return bad("evidence is not a list");
      e = d.value as unknown;
    } catch {
      return bad("evidence is not a list");
    }
    // Codex PR357-r1: a head row object seen before is not read again. No caller code runs during the call (data
    // descriptors only, no Proxy), so the object is unchanged and its outcome still holds.
    if (typeof e === "object" && e !== null && outcomes.has(e)) {
      counted();
      visit(outcomes.get(e) as Outcome);
      continue;
    }
    // A plain row whose own `commitSha` is text naming another commit is dropped before anything else is read or
    // checked (pre-review, design note "Only head rows count"): a corrupt history row never blocks the head, and a large
    // history row is never copied. One descriptor read; the row is never read again.
    // Codex PR351-r3: the row's `commitSha` is normalised once; the naming check below reuses it (never charged twice).
    let headName: { raw: string; low: string | null } | null = null;
    let early: { raw: string; low: string | null } | null = null; // the row's `testId`, read before the snapshot
    try {
      if (typeof e === "object" && e !== null && !types.isProxy(e) && !Array.isArray(e)) {
        const proto: unknown = Object.getPrototypeOf(e);
        const plain = proto === Object.prototype || proto === null;
        const d = plain ? Object.getOwnPropertyDescriptor(e, "commitSha") : undefined;
        // Codex PR343-r4: enumerable or not, an own data `commitSha` naming another commit drops the row.
        // Pre-review: a plain row with no own `commitSha` names no commit, so it is dropped before it is copied.
        if (plain && d === undefined) continue;
        if (d !== undefined && "value" in d && typeof d.value === "string") {
          headName = { raw: d.value, low: low(d.value) };
          if (headName.low !== head) continue;
          // Codex PR357-r2: the row names the head, so it is counted before anything else of it is read (the
          // 10,001st head row is refused uncopied), and a row whose own data `testId` names no plan test has no
          // effect: it is dropped by that one descriptor read, never copied (design note "Only head rows count").
          counted();
          const t = Object.getOwnPropertyDescriptor(e, "testId");
          if (t !== undefined && "value" in t && typeof t.value === "string") {
            early = { raw: t.value, low: low(t.value) };
            if (early.low === null || !wanted(early.low)) { outcomes.set(e as object, null); visit(null); continue; }
          }
          fields += Reflect.ownKeys(e as object).length;
          if (fields > MAX_ROW_FIELDS) bad("evidence rows hold more fields than any evidence needs");
        }
      }
    } catch (err) {
      if (err instanceof TesterError) throw err; // pre-review (low): a budget refusal keeps its own reason
      bad("an evidence row is not plain data");
    }
    // The snapshot lives only until this row's outcome is known (Codex PR357-r1); it is never kept.
    const own = ownData(e);
    // An object row that cannot even be read as plain data (a Proxy, an accessor) is refused: what it names is unknown,
    // so it can neither be dropped (it might name a failing test) nor be compared. A primitive names nothing: dropped.
    if (own === null) {
      if ((typeof e === "object" && e !== null) || typeof e === "function") bad("an evidence row is not plain data");
      continue;
    }
    // A row whose naming fields are present but not strings (a String object, a number) cannot be read for what it
    // names, so it is refused rather than dropped (pre-review: it may serialise as naming the test).
    if (("testId" in own && typeof own.testId !== "string") || ("commitSha" in own && typeof own.commitSha !== "string")) bad("an evidence row names a test or head that is not text");
    // Names are compared case-insensitively (pre-review): plan test ids are unique that way, and a row naming the head
    // in upper case still names it.
    const commitName = headName !== null && headName.raw === own.commitSha ? headName.low : low(own.commitSha);
    if (commitName !== head) continue; // another commit: not evidence for this head (decision 5), never counted
    if (headName === null) counted(); // a head row is counted once: above, or here when it was not named up front
    const testName = early !== null && early.raw === own.testId ? early.low : low(own.testId);
    let outcome: Outcome = null;
    // Pre-review of #351 (low): a row naming no plan test is dropped before it is charged or parsed.
    if (testName !== null && wanted(testName)) {
      // Codex PR357-r1 (medium), design note "Text is charged from our own copies only": the lists are copied once into
      // the snapshot; the charge reads strings and those copies, never the caller's values. Charged once per row object,
      // before parseSnapshot validates the declared entry and before it is keyed.
      ownLists(own);
      rowText += textOf(own, ["testId", "module", "cwd", "outputRef", "provenance"]);
      if (rowText > MAX_ROW_TEXT) bad("evidence rows hold more text than any evidence needs");
      const row = parseSnapshot(own);
      if (row === null) outcome = { id: testName, blocks: true, key: null }; // malformed, naming a plan test: blocks
      else if (row.commitSha === head) {
        const id = row.testId.trim().toLowerCase();
        // Decision 6 wins over 5a for failures: any failing row on the head for this test id blocks, whatever entry it
        // declares; only passing rows must match the whole declared entry (5a) to count. Keyed once per row object.
        if (wanted(id)) outcome = row.passed === true && row.exitCode === 0 ? { id, blocks: false, key: keyOf(row) } : { id, blocks: true, key: null };
      }
    }
    if (typeof e === "object" && e !== null) outcomes.set(e, outcome);
    visit(outcome);
  }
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
  if (typeof head !== "string" || !SHA_RE.test(head)) throw new TesterError("bad_input", "head is not 40 lower-case hex");
  const pl = ownData(plan);
  const rawEntries = pl === null ? null : copyList(pl.entries, 500);
  // Pre-review (medium): an entry object listed twice is refused before any entry is read (it would repeat a test id
  // anyway), so each entry object is read a bounded number of times however wide it is.
  if (rawEntries !== null && new Set(rawEntries.filter((r) => typeof r === "object" && r !== null)).size !== rawEntries.filter((r) => typeof r === "object" && r !== null).length) throw new TesterError("bad_input", "plan repeats an entry");
  // Pre-review (medium), same design note: the plan's text is charged by length before any entry is validated or
  // hashed, so plan entries sharing long strings cost at most MAX_ROW_TEXT characters of work.
  // Codex PR357-r1 (low): each entry is read once into a snapshot whose lists are our copies; the charge and the entry
  // are both built from that snapshot, so no entry or array of the caller's is read twice.
  let entries: (PlanEntry | null)[] | null = null;
  let planText = 0;
  if (rawEntries !== null) {
    entries = [];
    for (const r of rawEntries) {
      const v = ownData(r);
      if (v === null) { entries.push(null); continue; } // refused below
      ownLists(v);
      planText += textOf(v, ["id", "module", "cwd"]);
      if (planText > MAX_ROW_TEXT) throw new TesterError("bad_input", "plan holds more text than any plan needs");
      entries.push(entryFromSnapshot(v));
    }
  }
  if (entries === null || entries.some((e) => e === null)) throw new TesterError("bad_input", "plan is not a list of plan entries");
  // Codex PR343-r7: the whole plan is one testPlan could return, so its test ids are unique ignoring case (decision 2);
  // otherwise one evidence row could satisfy two entries.
  if (new Set(entries.map((e) => (e as PlanEntry).id.toLowerCase())).size !== entries.length) throw new TesterError("bad_input", "plan repeats a test id");
  const failing: string[] = [];
  const missing: string[] = [];
  // Design note "Rows are compared against the plan, never collected" (Codex PR343-r10, PR351-r1): the plan's keys and
  // ids are built first (at most 500 each); then each head row is compared the moment it is read and dropped. A row for
  // no plan id has no effect; a passing row for a plan id is keyed, looked up and dropped at once. Nothing kept grows
  // with the rows: only plan ids, plan keys and the ids that failed (decision 5a, AT3).
  // Pre-review (low): an empty plan is `no-tests` before any evidence is read, and each plan key is hashed once.
  if (entries.length === 0) return { status: "blocked", reason: "no-tests", failing: [], missing: [] };
  const planKeys = new Set<string>();
  const planIds = new Set<string>();
  const keyFor = new Map<PlanEntry, string>();
  for (const p of entries as PlanEntry[]) { const k = entryKey(p); keyFor.set(p, k); planKeys.add(k); planIds.add(p.id.trim().toLowerCase()); }
  const failedIds = new Set<string>();
  const matchedKeys = new Set<string>();
  headRows(head, evidence, (id) => planIds.has(id), (o) => {
    if (o === null) return; // a row for no plan entry has no effect (decision 5a)
    if (o.blocks) failedIds.add(o.id);
    else if (o.key !== null && planKeys.has(o.key)) matchedKeys.add(o.key);
  }, planText);
  for (const p of entries as PlanEntry[]) {
    const id = p.id.trim().toLowerCase();
    if (failedIds.has(id)) failing.push(p.id);
    else if (!matchedKeys.has(keyFor.get(p) as string)) missing.push(p.id);
  }
  if (failing.length === 0 && missing.length === 0) return { status: "green" };
  return { status: "blocked", reason: "tests-failing", failing, missing };
}
