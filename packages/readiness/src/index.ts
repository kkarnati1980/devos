// S6-a (docs/modules/S6.md): the readiness report of one commit. Pure: the checks are run elsewhere, and this says what
// their results prove and, as plainly, what they do not.

export class ReadinessError extends Error {
  constructor(readonly code: "bad_input" | "scan_failed", message: string) { super(message); this.name = "ReadinessError"; }
}
const bad = (message: string): never => { throw new ReadinessError("bad_input", message); };

/** Every check of the floor. A list without one of them is refused: a check that nobody asks about is never missing. */
export const FLOOR_CHECKS: readonly string[] = Object.freeze(["F1-1", "F1-2", "F1-3", "F1-4", "F2-1", "F2-2", "F3-1", "F3-2"]);
/** Decision 3: checks that need a deployed stack. They cannot hold back the deploy they need; S7 asks for them before live. */
export const LIVE_CHECKS: readonly string[] = Object.freeze(["F3-1", "F3-2", "SM-03-F1", "SM-05-F1", "SM-09-F1", "SM-C1-1", "SM-C2-1", "SM-C3-1"]);
/** Decision 3: half of the check is the app's test, the other half is DevOS's own backup run (M4.5). */
export const HALF_LIVE_CHECKS: readonly string[] = Object.freeze(["SM-08-F1"]);
/** Decision 4: DevOS's own programs, run on the commit from outside the app. */
export const SCAN_CHECKS: readonly string[] = Object.freeze(["F1-1", "F1-2", "F1-3", "F2-1", "SM-06-L2", "SM-14-L1", "SM-14-F1"]);
/** Decision 6: the add-on's test file is there to be edited by the app, so Codex judges what it still proves. */
export const EDITED_CHECKS: readonly string[] = Object.freeze(["SM-11-L1", "SM-16-L1", "SM-18-L1"]);
/** S9 quotes the report whole in the review prompt and refuses a longer one. */
export const MAX_REPORT = 200_000;

/** What M3.2's `contractTests` gives for one check. */
export interface StandardCheck { id: string; module: string; level: "floor" | "opt_in" | "lite" | "full"; how: "auto" | "review" | "both" }
/** `evidence` null: the output was not kept (M3.3 decision 8); the result itself is still stored. */
export interface CheckResult { check: string; sha: string; ok: boolean; evidence: string | null }
export interface NotRun { module: string; reason: string }
export type CheckState = "pass" | "fail" | "missing" | "review" | "live";
/** `open`: who has still to say something about this check, also when `state` is `pass`. */
export interface ReportedCheck { id: string; module: string; level: StandardCheck["level"]; state: CheckState; open: ("codex" | "live")[]; evidence: string | null }
export interface ReadinessReport {
  version: 1;
  sha: string;
  standard: string;
  /** `incomplete`: nothing failed, but a check has no result yet. Such a report is not stored (decision 8). */
  result: "green" | "red" | "incomplete";
  checks: ReportedCheck[];
  notRun: NotRun[];
}
export interface ReadinessInput {
  sha: string;
  standard: string;
  checks: readonly StandardCheck[];
  unselected: readonly NotRun[];
  results: readonly CheckResult[];
  /** The app declared a destructive migration step (decision 13): SM-06-L2 stays open for Codex. */
  contracts?: boolean;
}

const SHA = /^[0-9a-f]{40}$/;
const VERSION = /^\d{1,4}\.\d{1,4}\.\d{1,4}$/;
const EVIDENCE = /^[!-~]{1,500}$/;

/** Who proves a check before preview: only `test` belongs in the Tester's plan (decision 4). */
export function provenBy(c: Pick<StandardCheck, "id" | "how">): "live" | "review" | "scan" | "test" {
  if (LIVE_CHECKS.includes(c.id)) return "live";
  if (c.how === "review") return "review";
  return SCAN_CHECKS.includes(c.id) ? "scan" : "test";
}
/** Null sorts after every reference, so the order of equal results never shows. */
const before = (a: string | null, b: string | null): boolean => a !== null && (b === null || a < b);

export function readinessReport(input: ReadinessInput): ReadinessReport {
  const { sha, standard, unselected } = input;
  if (!SHA.test(sha)) bad("sha must be 40 lower-case hex characters");
  if (!VERSION.test(standard)) bad("standard must be the catalogue's version");
  const ids = new Set(input.checks.map((c) => c.id));
  if (ids.size !== input.checks.length) bad("a check is listed twice");
  // An empty list would be green with nothing proven.
  for (const f of FLOOR_CHECKS) if (!input.checks.some((c) => c.id === f && c.level === "floor")) bad(`the floor's ${f} is missing from the checks`);
  const modules = new Set(input.checks.map((c) => c.module));
  if (unselected.some((u) => modules.has(u.module))) bad("a module is both selected and not selected");

  const found = new Map<string, CheckResult>();
  for (const r of input.results) {
    if (!ids.has(r.check)) bad("a result is for a check that is not selected");
    if (LIVE_CHECKS.includes(r.check)) bad("a live check's result belongs to its deploy, not to this report");
    if (typeof r.ok !== "boolean" || (r.evidence !== null && (typeof r.evidence !== "string" || !EVIDENCE.test(r.evidence)))) bad("a result has no verdict, or evidence that is no reference");
    if (r.sha !== sha) continue;
    // A failure wins over any pass; among equals the smallest reference, so the order of the results never shows.
    const had = found.get(r.check);
    if (!had || (had.ok && !r.ok) || (had.ok === r.ok && before(r.evidence, had.evidence))) found.set(r.check, r);
  }

  const checks = input.checks.map((c): ReportedCheck => {
    const r = found.get(c.id);
    // What only Codex can judge is never passed by a program, though a program may find it broken.
    const by = provenBy(c);
    const state: CheckState = r && !r.ok ? "fail" : by === "live" || by === "review" ? by : r ? "pass" : "missing";
    const open: ReportedCheck["open"] = [];
    if (c.how !== "auto" || EDITED_CHECKS.includes(c.id) || (c.id === "SM-06-L2" && input.contracts === true)) open.push("codex");
    if (by === "live" || HALF_LIVE_CHECKS.includes(c.id)) open.push("live");
    return { id: c.id, module: c.module, level: c.level, state, open, evidence: r?.evidence ?? null };
  });
  const has = (state: CheckState): boolean => checks.some((c) => c.state === state);
  const result = has("fail") ? "red" : has("missing") ? "incomplete" : "green";
  return { version: 1, sha, standard, result, checks, notRun: unselected.map((u) => ({ module: u.module, reason: u.reason })) };
}

/** The bytes that are stored and quoted. */
export function reportText(report: ReadinessReport): string {
  const text = `${JSON.stringify(report, null, 1)}\n`;
  return text.length > MAX_REPORT ? bad("the report is too long") : text;
}
