// S6-a (docs/modules/S6.md): the readiness report of one commit. Pure: the checks are run elsewhere, and this says what
// their results prove and, as plainly, what they do not.

export class ReadinessError extends Error {
  constructor(readonly code: "bad_input", message: string) { super(message); this.name = "ReadinessError"; }
}
const bad = (message: string): never => { throw new ReadinessError("bad_input", message); };

/** Decision 3: checks that need a deployed stack. They cannot hold back the deploy they need; S7 asks for them before live. */
export const LIVE_CHECKS: readonly string[] = Object.freeze(["F3-1", "F3-2", "SM-03-F1", "SM-05-F1", "SM-09-F1", "SM-C1-1", "SM-C2-1", "SM-C3-1"]);
/** S9 quotes the report whole in the review prompt and refuses a longer one. */
export const MAX_REPORT = 200_000;

/** What M3.2's `contractTests` gives for one check. */
export interface StandardCheck { id: string; module: string; level: "floor" | "opt_in" | "lite" | "full"; how: "auto" | "review" | "both" }
export interface CheckResult { check: string; sha: string; ok: boolean; evidence: string }
export interface NotRun { module: string; reason: string }
export type CheckState = "pass" | "fail" | "missing" | "review" | "live";
export interface ReportedCheck { id: string; module: string; level: StandardCheck["level"]; state: CheckState; evidence: string | null }
export interface ReadinessReport {
  version: 1;
  sha: string;
  standard: string;
  result: "green" | "red";
  checks: ReportedCheck[];
  notRun: NotRun[];
}
export interface ReadinessInput {
  sha: string;
  standard: string;
  checks: readonly StandardCheck[];
  unselected: readonly NotRun[];
  results: readonly CheckResult[];
}

const SHA = /^[0-9a-f]{40}$/;
const VERSION = /^\d{1,4}\.\d{1,4}\.\d{1,4}$/;
const EVIDENCE = /^[!-~]{1,500}$/;

/** Without a result: who else has to say it, or that somebody should have. */
function unproven(c: StandardCheck): CheckState {
  if (LIVE_CHECKS.includes(c.id)) return "live";
  return c.how === "review" ? "review" : "missing";
}

export function readinessReport(input: ReadinessInput): ReadinessReport {
  const { sha, standard, unselected } = input;
  if (!SHA.test(sha)) bad("sha must be 40 lower-case hex characters");
  if (!VERSION.test(standard)) bad("standard must be the catalogue's version");
  const ids = new Set(input.checks.map((c) => c.id));
  if (ids.size !== input.checks.length) bad("a check is listed twice");
  // An empty list would be green with nothing proven.
  for (const f of ["F1", "F2", "F3"]) if (!input.checks.some((c) => c.module === f && c.level === "floor")) bad(`the floor's ${f} is missing from the checks`);
  const modules = new Set(input.checks.map((c) => c.module));
  if (unselected.some((u) => modules.has(u.module))) bad("a module is both selected and not selected");

  const found = new Map<string, CheckResult>();
  for (const r of input.results) {
    if (!ids.has(r.check)) bad("a result is for a check that is not selected");
    if (typeof r.ok !== "boolean" || typeof r.evidence !== "string" || !EVIDENCE.test(r.evidence)) bad("a result has no verdict or no evidence");
    if (r.sha !== sha) continue;
    // A failure wins over any pass; among equals the smallest reference, so the order of the results never shows.
    const had = found.get(r.check);
    if (!had || (had.ok && !r.ok) || (had.ok === r.ok && r.evidence < had.evidence)) found.set(r.check, r);
  }

  const checks = input.checks.map((c): ReportedCheck => {
    const r = found.get(c.id);
    // What only Codex can judge is never passed by a program, though a program may find it broken.
    const state: CheckState = !r ? unproven(c) : !r.ok ? "fail" : c.how === "review" ? "review" : "pass";
    return { id: c.id, module: c.module, level: c.level, state, evidence: r?.evidence ?? null };
  });
  const result = checks.some((c) => c.state === "fail" || c.state === "missing") ? "red" : "green";
  return { version: 1, sha, standard, result, checks, notRun: unselected.map((u) => ({ module: u.module, reason: u.reason })) };
}

/** The bytes that are stored and quoted. */
export function reportText(report: ReadinessReport): string {
  const text = `${JSON.stringify(report, null, 1)}\n`;
  return text.length > MAX_REPORT ? bad("the report is too long") : text;
}
