// M3.4-a (docs/modules/M3.4.md, decisions 5 and 6): the review-round state machine, pure.
import { ReviewError } from "./errors.js";
import { SHA } from "./verdict.js";

/** One review of one head. `disputed`: the Builder replied to at least one finding with a reason instead of fixing it. */
export interface Round { sha: string; verdict: "PASS" | "CHANGES_REQUESTED" | "error"; disputed: boolean }
/** The Opus tie-break, once held: whether the Builder still disputes a finding Opus upheld. */
export interface TieBreak { upheldStillDisputed: boolean }
/**
 * `ci`: the newest CI result and the SHA it ran on (pre-review: a bare boolean could carry an older head's green).
 * `tieBreak`: the tie-break held in the current window (since the last PASS), if any.
 */
export interface ReviewHistory { head: string; ci: { sha: string; green: boolean } | null; rounds: Round[]; tieBreak?: TieBreak | null }
export type NextStep = "review" | "fix" | "wait-ci" | "merge-ready" | "tie-break" | "kk-card" | "split";

/** D1: at most 2 disputed rounds, then an Opus tie-break. */
export const DISPUTED_LIMIT = 2;
/** REVIEW-ROUND LIMIT (28 Nov 2026): 5 rounds without a PASS stop new reviews; accepted rounds count here. */
export const ROUNDS_WITHOUT_PASS_LIMIT = 5;

/**
 * Decisions 5 and 6, in this order:
 * 1. a PASS on the current head: `merge-ready` with green CI on that same head, else `wait-ci`;
 * 2. a tie-break whose upheld finding the Builder still disputes: `kk-card` (M2.3 decision card; the lane moves on);
 * 3. 5 rounds since the last PASS, none a PASS: `split` (narrow or split the change, whatever the dispute count);
 * 4. 2 disputed rounds and no tie-break yet: `tie-break` (never a 3rd disputed review);
 * 5. the current head not reviewed yet: `review`; reviewed with CHANGES_REQUESTED or an error: `fix`.
 * The window is the rounds since the last PASS. Only disputed CHANGES_REQUESTED rounds in it count towards D1's limit
 * (accepted-and-fixed rounds do not), and only reviews count towards the 5-round cap: an `error` round (the review never
 * ran, decision 8) counts towards neither (pre-review).
 */
export function nextStep(h: ReviewHistory): NextStep {
  if (!h || typeof h.head !== "string" || !SHA.test(h.head) || !Array.isArray(h.rounds)) throw new ReviewError("bad_input", "history needs a 40-hex head and a list of rounds");
  for (const r of h.rounds) if (!r || typeof r.sha !== "string" || !SHA.test(r.sha) || !["PASS", "CHANGES_REQUESTED", "error"].includes(r.verdict) || typeof r.disputed !== "boolean") throw new ReviewError("bad_input", "a round is not {sha, verdict, disputed}");
  if (h.ci !== null && (typeof h.ci !== "object" || typeof h.ci.sha !== "string" || !SHA.test(h.ci.sha) || typeof h.ci.green !== "boolean")) throw new ReviewError("bad_input", "ci is not {sha, green} or null");
  const onHead = h.rounds.filter((r) => r.sha === h.head);
  const last = onHead.at(-1);
  if (last?.verdict === "PASS") return h.ci?.sha === h.head && h.ci.green === true ? "merge-ready" : "wait-ci";
  if (h.tieBreak?.upheldStillDisputed === true) return "kk-card";
  const lastPass = h.rounds.map((r) => r.verdict).lastIndexOf("PASS");
  const window = h.rounds.slice(lastPass + 1).filter((r) => r.verdict === "CHANGES_REQUESTED");
  if (window.length >= ROUNDS_WITHOUT_PASS_LIMIT) return "split";
  const disputed = window.filter((r) => r.disputed).length;
  if (disputed >= DISPUTED_LIMIT && !h.tieBreak) return "tie-break";
  return last ? "fix" : "review";
}
