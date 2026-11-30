// M3.4-a (docs/modules/M3.4.md, decisions 5 and 6): the review-round state machine, pure.
import { ReviewError } from "./errors.js";
import { SHA } from "./verdict.js";

/** One review of one head. `disputed`: the Builder replied to at least one finding with a reason instead of fixing it. */
export interface Round { sha: string; verdict: "PASS" | "CHANGES_REQUESTED" | "error"; disputed: boolean }
/** The Opus tie-break, once held: whether the Builder still disputes a finding Opus upheld. */
export interface TieBreak { upheldStillDisputed: boolean }
export interface ReviewHistory { head: string; ciGreen: boolean; rounds: Round[]; tieBreak?: TieBreak | null }
export type NextStep = "review" | "fix" | "wait-ci" | "merge-ready" | "tie-break" | "kk-card" | "split";

/** D1: at most 2 disputed rounds, then an Opus tie-break. */
export const DISPUTED_LIMIT = 2;
/** REVIEW-ROUND LIMIT (28 Nov 2026): 5 rounds without a PASS stop new reviews; accepted rounds count here. */
export const ROUNDS_WITHOUT_PASS_LIMIT = 5;

/**
 * Decisions 5 and 6, in this order:
 * 1. a PASS on the current head: `merge-ready` with green CI on that head, else `wait-ci`;
 * 2. a tie-break whose upheld finding the Builder still disputes: `kk-card` (M2.3 decision card; the lane moves on);
 * 3. 5 rounds since the last PASS, none a PASS: `split` (narrow or split the change, whatever the dispute count);
 * 4. 2 disputed rounds and no tie-break yet: `tie-break` (never a 3rd disputed review);
 * 5. the current head not reviewed yet: `review`; reviewed with CHANGES_REQUESTED or an error: `fix`.
 * Only disputed rounds count towards D1's limit; rounds whose findings were accepted and fixed do not.
 */
export function nextStep(h: ReviewHistory): NextStep {
  if (!h || typeof h.head !== "string" || !SHA.test(h.head) || !Array.isArray(h.rounds)) throw new ReviewError("bad_input", "history needs a 40-hex head and a list of rounds");
  for (const r of h.rounds) if (!r || typeof r.sha !== "string" || !SHA.test(r.sha) || !["PASS", "CHANGES_REQUESTED", "error"].includes(r.verdict) || typeof r.disputed !== "boolean") throw new ReviewError("bad_input", "a round is not {sha, verdict, disputed}");
  const onHead = h.rounds.filter((r) => r.sha === h.head);
  const last = onHead.at(-1);
  if (last?.verdict === "PASS") return h.ciGreen === true ? "merge-ready" : "wait-ci";
  if (h.tieBreak?.upheldStillDisputed === true) return "kk-card";
  const lastPass = h.rounds.map((r) => r.verdict).lastIndexOf("PASS");
  if (h.rounds.length - (lastPass + 1) >= ROUNDS_WITHOUT_PASS_LIMIT) return "split";
  const disputed = h.rounds.filter((r) => r.disputed).length;
  if (disputed >= DISPUTED_LIMIT && !h.tieBreak) return "tie-break";
  return last ? "fix" : "review";
}
