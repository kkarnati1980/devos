// M3.4-c2-b-2b-3c-2 (docs/modules/M3.4.md, "The tie-break runs on the review's own ledger"): D1's Opus tie-break as the
// ports of c2-a's `runReview`. The run, its marker, send claim, bill, replay and store retry are `runReview`'s, unchanged.
// This file only says what is asked (both sides of each dispute), how the answer is carried (the rulings written as a
// verdict value, and read back from one) and where it is stored (one `ruling` entry of the PR's review log).
import {
  ReviewError, requestTieBreak, FINDING_ID_PATTERN,
  type Dispute, type ReviewCallResult, type TieBreakCallResult, type TieBreakRuling, type Verdict,
} from "@devos/review";
import type { PrRef, ReviewRunRequest } from "./review-driver.js";
import type { LogEntry } from "./review-log.js";
import type { ReviewRunDeps } from "./review-run.js";

export interface TieBreakPorts {
  /** The review run's own ports: the run store, the clocks, the project lookup, and `verdictAt` for the disputed verdict. */
  run: ReviewRunDeps;
  /** Opus's prices (USD per million tokens) and the estimate charged when a call that was sent reports no usage. */
  prices: ReviewRunDeps["prices"];
  estimateUsd: number;
  log: {
    append(pr: PrRef, entry: LogEntry): Promise<"inserted" | "existing">;
    /** The PR's entries of one round (`PrismaReviewLogStore.roundEntries`). */
    roundEntries(pr: PrRef, round: number): Promise<LogEntry[]>;
  };
  /** `requestTieBreak` bound to the host service's socket. */
  call(req: unknown, opts: Parameters<ReviewRunDeps["call"]>[1]): Promise<TieBreakCallResult>;
}

/** Binds c1's client to the service's socket. */
export const tieBreakCall = (socketPath: string): TieBreakPorts["call"] => (req, opts) => requestTieBreak(socketPath, req, opts);

type RulingEntry = Extract<LogEntry, { kind: "ruling" }>;
const FINDING_RE = new RegExp(FINDING_ID_PATTERN);
/** Sent to the reviewer for a finding KK dismissed on its card, and for one whose ruling kept no reason. */
export const KK_DISMISSED = "The owner of the project dismissed this finding.";
export const NO_RULING_REASON = "The tie-break dismissed this finding.";
/** Sent when the Builder disputed a finding and gave no reason. */
export const NO_REASON = "The builder disputes this finding and gave no reason.";

/**
 * The rulings as a verdict of the ruled head, so `runReview`'s log, replay and store retry carry them as they carry a
 * review's answer: one finding per ruling, in order, with the finding's id as `file`, Opus's reason as `evidence` and
 * the outcome as `consequence`. An upheld one is `high` and a dismissed one `low`, so the value obeys `parseVerdict`'s
 * rules: CHANGES_REQUESTED when anything was upheld, else PASS. It is never stored as a verdict.
 */
export function rulingsAsVerdict(head: string, round: number, rulings: readonly TieBreakRuling[]): Verdict {
  return {
    verdict: rulings.some((r) => r.outcome === "upheld") ? "CHANGES_REQUESTED" : "PASS", sha: head,
    summary: `Tie-break of round ${round}: ${rulings.length} ruling(s)`,
    findings: rulings.map((r) => ({ severity: r.outcome === "upheld" ? "high" : "low", file: r.finding, line: 0, evidence: r.reason, consequence: r.outcome })),
  };
}

/** `rulingsAsVerdict` read back. Anything it would not have written is refused, never guessed. */
export function verdictAsRulings(v: Verdict): TieBreakRuling[] {
  return v.findings.map((f) => {
    const outcome = f.consequence;
    if ((outcome !== "upheld" && outcome !== "dismissed") || f.severity !== (outcome === "upheld" ? "high" : "low") || !FINDING_RE.test(f.file)) {
      throw new ReviewError("bad_verdict", "the value does not hold a tie-break's rulings");
    }
    return { finding: f.file, outcome, reason: f.evidence };
  });
}

/** One finding of the ruled round as its stored verdict has it, with the reason that goes with it. */
function withReason(stored: Verdict | null, finding: string, reason: string): Dispute {
  const f = FINDING_RE.test(finding) ? stored?.findings[Number(finding.slice(1)) - 1] : undefined;
  if (!f) throw new Error("review-tiebreak-no_finding");
  return { finding, severity: f.severity, file: f.file, line: f.line, evidence: f.evidence, consequence: f.consequence, reason };
}

/**
 * The disputes of one tie-break: each finding as the stored verdict has it, with the Builder's reason from the log. Null
 * when the round already has its ruling (KK's retry of an earlier attempt stored it while this one waited).
 */
async function disputesOf(p: TieBreakPorts, pr: PrRef, req: ReviewRunRequest, tb: NonNullable<ReviewRunRequest["tieBreak"]>): Promise<Dispute[] | null> {
  const [stored, entries] = await Promise.all([p.run.verdictAt(pr.projectId, req.head, tb.round), p.log.roundEntries(pr, tb.round)]);
  if (entries.some((e) => e.kind === "ruling")) return null;
  return tb.findings.map((finding) => {
    const answer = entries.find((e) => e.kind === "response" && e.finding === finding);
    const reason = answer?.kind === "response" && answer.response === "disputed" ? answer.reason : undefined;
    return withReason(stored as Verdict | null, finding, reason ?? NO_REASON);
  });
}

/** The findings a re-review is told are settled, each with who dismissed it and why. One the log does not show as dismissed is refused. */
async function settledOf(p: Pick<TieBreakPorts, "run" | "log">, pr: PrRef, req: ReviewRunRequest, round: number, ids: readonly string[]): Promise<Dispute[]> {
  const [stored, entries] = await Promise.all([p.run.verdictAt(pr.projectId, req.head, round), p.log.roundEntries(pr, round)]);
  const rulings = entries.flatMap((e) => (e.kind === "ruling" ? e.rulings : []));
  return ids.map((finding) => {
    const ruling = rulings.find((r) => r.finding === finding);
    const byKk = entries.some((e) => e.kind === "kk_decision" && e.finding === finding && e.decision === "dismiss");
    if (!ruling || (ruling.outcome !== "dismissed" && !byKk)) throw new Error("review-tiebreak-not_settled");
    // Opus's reason for an upheld finding argues against the dismissal, so KK's decision goes without it.
    return withReason(stored as Verdict | null, finding, ruling.outcome === "dismissed" ? ruling.reason ?? NO_RULING_REASON : KK_DISMISSED);
  });
}

/**
 * `runReview`'s ports for the one re-review after a tie-break that dismissed everything (c3-b-3a): the review's own, with
 * the settled findings in the request. Like a tie-break's sides they are read in `slugOf`, so before the marker and only
 * when the call is about to be made: a log that cannot be read defers the job at no cost.
 */
export function reReviewDeps(p: Pick<TieBreakPorts, "run" | "log">, req: ReviewRunRequest): ReviewRunDeps {
  const { reReviewOf: round, settled: ids } = req;
  if (req.kind !== "review" || round === undefined || !ids || ids.length === 0) throw new ReviewError("bad_input", "not a re-review request");
  const pr: PrRef = { projectId: req.projectId, prNumber: req.prNumber };
  let settled: Dispute[] = [];
  return {
    ...p.run,
    slugOf: async (id) => {
      settled = await settledOf(p, pr, req, round, ids);
      return p.run.slugOf(id);
    },
    call: (r, opts) => p.run.call({ ...r, settled }, opts),
  };
}

/**
 * `runReview`'s ports for one tie-break decision of the driver.
 * - `slugOf` also reads both sides. `runReview` asks it before the marker, and only when it is about to call, so a side
 *   that cannot be read defers the job at no cost, and a later delivery of a paid run needs neither.
 * - `call` sends `kind: tie-break` with the deadline and the send claim it was given.
 * - `record` appends the `ruling` entry. The log judges it under the PR's lock; what it refuses is not stored, and
 *   `verdictAt` then shows `runReview` what the log does hold.
 */
export function tieBreakDeps(p: TieBreakPorts, req: ReviewRunRequest): ReviewRunDeps {
  const tb = req.tieBreak;
  if (req.kind !== "tie-break" || !tb) throw new ReviewError("bad_input", "not a tie-break request");
  const pr: PrRef = { projectId: req.projectId, prNumber: req.prNumber };
  let disputes: Dispute[] | null = null;
  return {
    ...p.run, kind: "tie-break", provider: "anthropic", prices: p.prices, estimateUsd: p.estimateUsd,
    slugOf: async (id) => {
      disputes = await disputesOf(p, pr, req, tb);
      return p.run.slugOf(id);
    },
    call: async (r, opts): Promise<ReviewCallResult> => {
      // Nothing is left to rule on: the run ends without a call and without a bill.
      if (disputes === null) return { status: "error", reason: "refused" };
      const out = await p.call({ projectSlug: r.projectSlug, base: r.base, head: r.head, contract: r.contract, kind: "tie-break", round: tb.round, disputes }, opts);
      if (out.status === "rulings") return { status: "verdict", verdict: rulingsAsVerdict(r.head, tb.round, out.rulings), usage: out.usage };
      return out.reason === "bad_rulings" ? { status: "error", reason: "bad_verdict", usage: out.usage } : out;
    },
    record: async (row) => {
      const entry: RulingEntry = { kind: "ruling", round: tb.round, rulings: verdictAsRulings(row.verdict) };
      return p.log.append(pr, entry);
    },
    verdictAt: async (_projectId, head) => {
      const e = (await p.log.roundEntries(pr, tb.round)).find((x): x is RulingEntry => x.kind === "ruling");
      return e ? rulingsAsVerdict(head, tb.round, e.rulings.map((r) => ({ ...r, reason: r.reason ?? "" }))) : null;
    },
  };
}
