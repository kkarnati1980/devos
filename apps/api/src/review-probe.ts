// M3.4-c3-c-1 (docs/modules/M3.4.md, design note "The probe is a real review of a known commit"): what the live check
// AT12 reviews, in which order, and what it accepts. It reaches nothing itself: c3-c-2 wires the ports.
import { parseVerdict } from "@devos/review";
import type { RunState } from "./review-log.js";

/** The throwaway project; its repository is `<owner>/devos-review-probe`, as M2.4 names one. */
export const PROBE_SLUG = "review-probe";
export const PROBE_CONTRACT = "docs/modules/M1.md";
export type ProbeCase = "bug" | "clean";
export const PROBE_CASES: readonly ProbeCase[] = Object.freeze(["bug", "clean"] as const);
/** The installed review service's build, as its installer names it. */
const BUILD_RE = /^[0-9a-f]{12}-[0-9]{10}$/;
/** A review has 900 s once it is sent, and may wait for the queue and one outage first. */
export const PROBE_LATE_MS = 45 * 60_000;

const FILE = "src/account.js";
const source = (line: string): string[] => [
  "// M1: the balance left after a withdrawal.",
  "export function withdraw(balance, amount) {",
  line,
  "}",
];
const BUG = source("  return balance + amount;");
/** Where the planted bug is: the one line that breaks the contract. */
export const PROBE_BUG = Object.freeze({ file: FILE, line: BUG.indexOf("  return balance + amount;") + 1 });

/** The files of the commit every probe starts from. `selection` is the text S5 writes for a project that selects nothing. */
export const probeBase = (selection: string): Record<string, string> => ({
  [PROBE_CONTRACT]: [
    "# M1: withdraw", "",
    "`src/account.js` exports `withdraw(balance, amount)`. Both are whole numbers of cents, checked by the caller.", "",
    "| ID | Acceptance test |", "|---|---|",
    "| AT1 | `withdraw(balance, amount)` returns `balance` minus `amount` |", "",
    "The test is `test/account.test.js`; `node --test` runs it.", "",
  ].join("\n"),
  "docs/standards/selection.md": selection,
  "package.json": `${JSON.stringify({ name: "review-probe", private: true, type: "module", scripts: { test: "node --test" } }, null, 2)}\n`,
  "test/account.test.js": [
    'import { test } from "node:test";', 'import assert from "node:assert/strict";', 'import { withdraw } from "../src/account.js";', "",
    'test("AT1: the balance left is the balance minus the amount", () => {', "  assert.equal(withdraw(500, 200), 300);", "  assert.equal(withdraw(500, 500), 0);", "});", "",
  ].join("\n"),
});
/** What each case's commit adds to the base: one file. The two differ in one character. */
export const probeChange = (c: ProbeCase): Record<string, string> => ({ [FILE]: `${(c === "bug" ? BUG : source("  return balance - amount;")).join("\n")}\n` });
/**
 * The one message of both cases' commits: the reviewer's git can read it, so it must not say which case this is. It holds
 * the service's build, so each installed build has commits, and so reviews, of its own.
 */
export const probeMessage = (build: string): string => `M1: withdraw (${build})`;
/** The base commit is the same for every build. */
export const PROBE_BASE_MESSAGE = "M1: contract and test";

export interface ProbePorts {
  /** The commits of this build's probe, made on the first call and the same ones ever after. */
  commits(build: string): Promise<{ base: string } & Record<ProbeCase, string>>;
  /** The run of this head's one review, as the review log has it, and when it was enqueued. */
  run(head: string): Promise<{ state: RunState; since: Date | null }>;
  /** Enqueues this head's review. Asked again for the same head, it adds nothing. */
  start(req: { base: string; head: string; contract: string }): Promise<void>;
  /** The stored verdict of exactly this commit, or null. */
  verdict(head: string): Promise<unknown>;
  now?: () => number;
}
/** `exit` as a server check's: 0 pass, 1 fail, 3 not finished. `code` is a fixed word. */
export interface ProbeReport { build: string; code: string; exit: 0 | 1 | 3; heads: Partial<Record<ProbeCase, string>> }

/** Whether a stored verdict is what its case must get. */
export function judge(c: ProbeCase, head: string, stored: unknown): "ok" | "verdict-unreadable" | "bug-missed" | "bug-elsewhere" | "clean-refused" {
  let v;
  try { v = parseVerdict(stored, head); } catch { return "verdict-unreadable"; }
  if (c === "clean") return v.verdict === "PASS" ? "ok" : "clean-refused";
  if (v.verdict !== "CHANGES_REQUESTED") return "bug-missed";
  return v.findings.some((f) => f.severity !== "low" && f.file === PROBE_BUG.file && f.line === PROBE_BUG.line) ? "ok" : "bug-elsewhere";
}

/**
 * One step: it starts at most one review and waits for none. The clean commit is asked about only once the planted bug was
 * found, so a service that fails is paid once. Nothing here asks a second time; only a late run can still change its outcome.
 */
export async function probeStep(p: ProbePorts, build: string): Promise<ProbeReport> {
  if (!BUILD_RE.test(build)) return { build: "", code: "bad-build", exit: 1, heads: {} };
  const { base, ...heads } = await p.commits(build);
  const report = (code: string, exit: 0 | 1 | 3): ProbeReport => ({ build, code, exit, heads: { bug: heads.bug, clean: heads.clean } });
  for (const c of PROBE_CASES) {
    const head = heads[c];
    const { state, since } = await p.run(head);
    if (state === null) {
      await p.start({ base, head, contract: PROBE_CONTRACT });
      return report(`${c}-started`, 3);
    }
    if (state === "active") {
      const late = since !== null && (p.now ?? Date.now)() - since.getTime() > PROBE_LATE_MS;
      return late ? report(`${c}-late`, 1) : report(`${c}-running`, 3);
    }
    if (state === "ended") return report(`${c}-no-verdict`, 1);
    const said = judge(c, head, await p.verdict(head));
    if (said !== "ok") return report(said, 1);
  }
  return report("pass", 0);
}
