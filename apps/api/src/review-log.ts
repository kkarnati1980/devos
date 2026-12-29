// M3.4-c2-b-2b-1 (docs/modules/M3.4.md, design note "The PR's review history is an append-only log"): the pure fold
// from a PR's `review_log` entries and its stored verdicts to M3.4-a2's history shape, and the run-state rule. Nothing
// here reads a database; the store (review-log-store.ts) loads the rows and calls these. Every result goes through
// `parseHistory` before it is returned, so a log the fold cannot read is refused, never guessed.
import { nextStep, parseHistory, type ReviewHistory, type Round, type RoundFinding, type Ruling } from "@devos/review";

/** One log entry as the store reads it. `round` is the 0-based M3.4 round (the ruled round for a tie-break). */
export type LogEntry =
  /** A review run of this PR was enqueued for (head, round) as run `runId` with decision `jobKey`. */
  | { kind: "round"; round: number; head: string; runId: string; jobKey: string }
  /**
   * Tie-break attempt `attempt` (1 = the first; each later one only after KK approved a `review.tiebreak-failed` card)
   * was enqueued for the disputed `findings` of round `round`, as run `runId` with decision `jobKey`.
   */
  | { kind: "tiebreak"; round: number; attempt: number; findings: string[]; runId: string; jobKey: string }
  /** The Builder's answer to one finding of one round, with its reason for a dispute (D1: Opus reads both sides). */
  | { kind: "response"; round: number; finding: string; response: "accepted" | "disputed"; reason?: string }
  /** Opus's rulings on the disputed findings of round `round`, each with its reason. */
  | { kind: "ruling"; round: number; rulings: { finding: string; outcome: "upheld" | "dismissed"; reason?: string }[] }
  /** The Builder's side on one upheld finding of a ruling. */
  | { kind: "ruling_response"; round: number; finding: string; builder: "fixing" | "disputing" }
  /** KK's answer on a `review.dispute` card: `fix` (the reviewer is right) or `dismiss` (the Builder is right). */
  | { kind: "kk_decision"; round: number; finding: string; decision: "fix" | "dismiss" };

/** A stored Codex verdict of one (head, stored M3.4 round): its verdict and how many findings it holds, in order. */
export interface StoredVerdict { verdict: "PASS" | "CHANGES_REQUESTED"; findings: number }

/** A run row's status as M1.5 writes it. */
export type RunStatus = "queued" | "running" | "succeeded" | "failed" | "cancelled" | "limit_hit";

export interface FoldInput {
  head: string;
  ci: { sha: string; green: boolean } | null;
  entries: readonly LogEntry[];
  /** `verdictKey(head, round)` → the stored Codex verdict. */
  verdicts: ReadonlyMap<string, StoredVerdict>;
  /** run id → status; a run with no row is read as ended (it can never store a verdict any more). */
  runs: ReadonlyMap<string, RunStatus>;
}

export class ReviewLogError extends Error {
  constructor(readonly code: string) { super(code); this.name = "ReviewLogError"; }
}

export const verdictKey = (head: string, round: number): string => `${head}#${round}`;

/** Finding ids are positional: `F1` is the verdict's first finding. A stored verdict is immutable, so ids never move. */
export const findingId = (index: number): string => `F${index + 1}`;

const OPEN: ReadonlySet<RunStatus> = new Set(["queued", "running"]);
export const isOpen = (s: RunStatus | undefined): boolean => s !== undefined && OPEN.has(s);

/** One entry per unique key: a second entry with the same key is a store bug (the table's unique index refuses it). */
function keyOf(e: LogEntry): string {
  switch (e.kind) {
    case "round": case "ruling": return `${e.kind}#${e.round}`;
    case "tiebreak": return `${e.kind}#${e.round}#${e.attempt}`;
    default: return `${e.kind}#${e.round}#${e.finding}`;
  }
}

/**
 * The PR's history. Rules (design note):
 * - `round` entries are rounds 0..n-1 with no gap. A round with a stored verdict is that verdict's round; one with no
 *   verdict whose run ended is an `error` round (c2-b-1's port duty: the Builder gets `fix`, never a second paid call);
 *   one with no verdict whose run is still open is not a round yet and must be the newest (one call per PR at a time).
 * - A round's findings are `F1..Fn` of its verdict; a finding the Builder has not disputed counts as accepted (the
 *   Builder fixes by default; only an explicit `disputed` response leads towards a tie-break).
 * - The tie-break is the newest `ruling`. An upheld finding's Builder side is its `ruling_response` (read as `fixing` while
 *   missing; no review round starts until it is given, see `sidesPending`);
 *   KK's decision overrides it: `fix` makes it `fixing`, `dismiss` makes the ruling `dismissed`.
 * Throws ReviewLogError `review-log-inconsistent` when the log breaks one of these rules.
 */
export function historyFromLog(input: FoldInput): ReviewHistory {
  const seen = new Set<string>();
  for (const e of input.entries) {
    const k = keyOf(e);
    if (seen.has(k)) throw new ReviewLogError("review-log-inconsistent");
    seen.add(k);
  }
  const roundEntries = input.entries.filter((e): e is Extract<LogEntry, { kind: "round" }> => e.kind === "round").sort((a, b) => a.round - b.round);
  const responses = new Map<string, "accepted" | "disputed">();
  for (const e of input.entries) if (e.kind === "response") responses.set(`${e.round}#${e.finding}`, e.response);

  const rounds: Round[] = [];
  roundEntries.forEach((e, i) => {
    if (e.round !== i) throw new ReviewLogError("review-log-inconsistent");
    const v = input.verdicts.get(verdictKey(e.head, e.round));
    if (v) {
      const findings: RoundFinding[] = [];
      for (let j = 0; j < v.findings; j++) {
        const id = findingId(j);
        findings.push({ id, response: responses.get(`${e.round}#${id}`) ?? "accepted" });
      }
      rounds.push({ sha: e.head, verdict: v.verdict, findings });
      return;
    }
    if (isOpen(input.runs.get(e.runId))) {
      // Still running: not a round yet, and nothing may follow it.
      if (i !== roundEntries.length - 1) throw new ReviewLogError("review-log-inconsistent");
      return;
    }
    rounds.push({ sha: e.head, verdict: "error", findings: [] });
  });
  // A response for a round or finding that does not exist is a store bug, not something to drop silently.
  for (const e of input.entries) {
    if (e.kind !== "response") continue;
    const r = rounds[e.round];
    if (!r || !r.findings.some((f) => f.id === e.finding)) throw new ReviewLogError("review-log-inconsistent");
  }

  const allRulings = input.entries.filter((e): e is Extract<LogEntry, { kind: "ruling" }> => e.kind === "ruling");
  // A Builder side or KK decision must name an upheld finding of a stored ruling (pre-review L2: never dropped silently).
  for (const e of input.entries) {
    if (e.kind !== "ruling_response" && e.kind !== "kk_decision") continue;
    const r = allRulings.find((x) => x.round === e.round);
    // Only an upheld finding has a Builder side, and only it can reach KK on a dispute card.
    if (!r || !r.rulings.some((x) => x.finding === e.finding && x.outcome === "upheld")) throw new ReviewLogError("review-log-inconsistent");
  }
  const ruling = [...allRulings].sort((a, b) => b.round - a.round)[0];
  let tieBreak: ReviewHistory["tieBreak"] = null;
  if (ruling) {
    const side = new Map<string, "fixing" | "disputing">();
    const kk = new Map<string, "fix" | "dismiss">();
    for (const e of input.entries) {
      if (e.kind === "ruling_response" && e.round === ruling.round) side.set(e.finding, e.builder);
      if (e.kind === "kk_decision" && e.round === ruling.round) kk.set(e.finding, e.decision);
    }
    const rulings: Ruling[] = ruling.rulings.map((r): Ruling => {
      if (r.outcome === "dismissed" || kk.get(r.finding) === "dismiss") return { finding: r.finding, outcome: "dismissed" };
      const builder = kk.get(r.finding) === "fix" ? "fixing" : side.get(r.finding) ?? "fixing";
      return { finding: r.finding, outcome: "upheld", builder };
    });
    tieBreak = { round: ruling.round, rulings };
  }
  try {
    return parseHistory({ head: input.head, ci: input.ci, rounds, tieBreak });
  } catch {
    throw new ReviewLogError("review-log-inconsistent");
  }
}

/**
 * Whether a new entry may join the log: the store asks this under the PR's lock, so a decision taken on an older read of
 * the history is refused before it costs anything. The log with the entry must still fold, and:
 * - A review round is logged only when the history, read now, asks for a review of that head, and no upheld finding of
 *   the newest ruling waits for its Builder side or KK's decision (`sidesPending`). A dispute that landed after
 *   the driver read the history (now a tie-break's turn) refuses the round, so no 3rd review is bought instead (AT10).
 * - A tie-break names exactly the findings disputed now and its round has no ruling yet. Attempt n needs attempt n-1
 *   logged and ended. A dispute that landed later is refused before the paid call, not after it (decision 9).
 * - The Builder's answers to a round are frozen by that round's tie-break or ruling, and by the next round's entry: a
 *   dispute that arrives once the PR has moved on could ask for a tie-break whose ruling decides nothing. Its side on a
 *   ruling is frozen by the next round as well, so KK is never asked about a finding a running review may supersede.
 */
export function accepts(
  entry: LogEntry, entries: readonly LogEntry[], verdicts: ReadonlyMap<string, StoredVerdict>, runs: ReadonlyMap<string, RunStatus>,
): boolean {
  const lastHead = entries.reduce<{ round: number; head: string }>((a, e) => (e.kind === "round" && e.round > a.round ? e : a), { round: -1, head: "0".repeat(40) }).head;
  const fold = (head: string, list: readonly LogEntry[]): ReviewHistory => historyFromLog({ head, ci: null, entries: list, verdicts, runs });
  try {
    fold(lastHead, [...entries, entry]);
    // A review waits for the Builder's side on each finding the newest ruling upheld (design note "A ruling's sides are
    // taken before the next round"): its round would freeze those sides unanswered.
    if (entry.kind === "round") return nextStep(fold(entry.head, entries)) === "review" && !sidesPending(entries);
    if (entry.kind === "tiebreak") {
      if (entries.some((e) => e.kind === "ruling" && e.round === entry.round)) return false;
      const before = entries.find((e) => e.kind === "tiebreak" && e.round === entry.round && e.attempt === entry.attempt - 1);
      if (entry.attempt > 1 && (before?.kind !== "tiebreak" || isOpen(runs.get(before.runId)))) return false;
      const disputed = (fold(lastHead, entries).rounds[entry.round]?.findings ?? []).filter((f) => f.response === "disputed").map((f) => f.id);
      return disputed.length === entry.findings.length && disputed.every((f) => entry.findings.includes(f));
    }
    if (entry.kind === "response") {
      return !entries.some((e) => ((e.kind === "tiebreak" || e.kind === "ruling") && e.round === entry.round) || (e.kind === "round" && e.round > entry.round));
    }
    // The Builder's side on a ruling is frozen by the next round too; KK's decision never is.
    if (entry.kind === "ruling_response") return !entries.some((e) => e.kind === "round" && e.round > entry.round);
    return true;
  } catch {
    return false;
  }
}

/**
 * True when the newest ruling upheld a finding that has neither the Builder's side (`ruling_response`) nor KK's decision,
 * and no round has been logged after the ruled one (a later round freezes the sides, so nothing is pending then). While it
 * is true no review round may start: the default side `fixing` is taken only from the Builder's own answer, never from a
 * review that started before the Builder had its turn (Codex PR556-r1).
 */
export function sidesPending(entries: readonly LogEntry[]): boolean {
  let ruling: Extract<LogEntry, { kind: "ruling" }> | undefined;
  for (const e of entries) if (e.kind === "ruling" && (ruling === undefined || e.round > ruling.round)) ruling = e;
  if (ruling === undefined) return false;
  const r = ruling;
  if (entries.some((e) => e.kind === "round" && e.round > r.round)) return false;
  const answered = new Set(entries.filter((e) => (e.kind === "ruling_response" || e.kind === "kk_decision") && e.round === r.round).map((e) => (e as { finding: string }).finding));
  return r.rulings.some((x) => x.outcome === "upheld" && !answered.has(x.finding));
}

/** A run's decision, as c2-b-1's `runState` port reports it. */
export type RunState = null | "active" | "stored" | "ended";

/**
 * `stored` when the decision's verdict (review) or ruling (tie-break) is stored, whatever the run row says (c2-b-2a's
 * carry: a stored result whose row was left open is still stored); else `active` while the row is queued or running,
 * `ended` once it is not (or has no row); `null` when the decision was never enqueued.
 */
export function runStateOf(entry: Extract<LogEntry, { kind: "round" | "tiebreak" }> | null, resultStored: boolean, run: RunStatus | undefined): RunState {
  if (entry === null) return null;
  if (resultStored) return "stored";
  return isOpen(run) ? "active" : "ended";
}
