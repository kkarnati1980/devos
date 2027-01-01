// M3.4-c2-b (docs/modules/M3.4.md, "The step driver"; AT10): one `advance` reads a PR's review history, asks
// M3.4-a2's `nextStep` once, and acts on exactly that step. It enqueues at most one run per decision (job key) and
// raises at most one M2.3 card per (project, PR, ruled round, finding), so calling it again (a webhook delivered twice,
// the next tick) never pays for a second review and never sends KK a second card. Calls for one PR run one at a time
// (c2-b-2's worker); M2.3's store also returns a pending twin instead of inserting a second card.
import { createHash } from "node:crypto";
import { nextStep, parseHistory, tieBreakOutcome, type NextStep, type ReviewHistory, type Round } from "@devos/review";
import { ACTION_MAX, type Card, type CardInput, type ListFilter } from "./approvals.js";

/** The PR the driver advances: the run row's project and the PR as the forge numbers it. */
export interface PrRef { projectId: string; prNumber: number }

/** One run to enqueue. `round` is the 0-based M3.4 round (`rounds.length`), as c2-a's job and M3.4-b's `record` take it. */
export interface ReviewRunRequest {
  projectId: string; prNumber: number; head: string; kind: "review" | "tie-break"; round: number;
  /**
   * tie-break only: the disputed findings of the round it rules on (0-based index into the history's rounds), and the
   * attempt (absent = 1; attempt n >= 2 only after KK approved the `review.tiebreak-failed` card of attempt n-1).
   */
  tieBreak?: { round: number; findings: string[]; attempt?: number };
  /** review after an all-dismissed tie-break only: the findings Opus dismissed, passed to the reviewer as settled. */
  settled?: string[];
  /** review after an all-dismissed tie-break only: the round that tie-break ruled on (the re-review's one discriminator). */
  reReviewOf?: number;
}

export interface DriverDeps {
  /**
   * The PR's stored rounds and tie-break in M3.4-a2's history shape (validated again here by `parseHistory`). A review
   * run that ended without a stored verdict (failed, cancelled, refused, dead-lettered; started or not) appears as an
   * `error` round on its head, so `nextStep` says `fix` and the Builder has a way out.
   */
  history(pr: PrRef): Promise<unknown>;
  /**
   * The run with this job key, in ANY status: `null` (none), `active` (queued or running), `stored` (ended with its verdict
   * or ruling stored) or `ended` (ended without one: failed, cancelled, dead-lettered). One job key is one decision of
   * `nextStep`, so a decision that already has a run is never enqueued again (decision 8).
   */
  runState(jobKey: string): Promise<null | "active" | "stored" | "ended">;
  /**
   * True when any review or tie-break run of this PR is queued or running. One PR has one review call at a time, so a
   * history never gains rounds from two heads at once (two rounds landing in either order could leave a tie-break ruling
   * on a round that is no longer the newest, which `nextStep` never reads).
   */
  prBusy(pr: PrRef): Promise<boolean>;
  /**
   * True when the newest ruling upheld a finding the Builder has not answered (`sidesPending` in review-log.ts). A review
   * then waits (`sides_pending`). Optional for the driver's own tests; the log refuses such a round under its lock anyway,
   * so a caller without it gets a `review-log-conflict` from `enqueue`, never a frozen side.
   */
  sidesPending?(pr: PrRef): Promise<boolean>;
  /** Enqueues one run; the queue keys the job on `jobKey`, so a twin enqueued in a race is one job. */
  enqueue(req: ReviewRunRequest, jobKey: string): Promise<void>;
  /**
   * c2-b-2b-2 (pre-review r2 M2): writes KK's decision on a dispute card into the PR's log (`kk_decision`; approve =
   * `fix`, reject = `dismiss`). The `kk-card` step calls it for every decided card it finds, so KK's answer is never lost
   * to the sweep's window or scan bound; a repeated write is one row.
   */
  recordKkDecision(pr: PrRef, d: { round: number; finding: string; decision: "fix" | "dismiss" }): Promise<unknown>;
  /** M2.3: the cards with this exact action and target (any status), and the raise itself. */
  cards: { list(f: ListFilter): Promise<{ items: Card[] } | Card[]>; raiseCard(input: CardInput): Promise<Card> };
}

/**
 * The code the `history` port throws for a pull request that is closed or merged (c2-b-2b-3b): nothing is started or asked
 * for it. `advanceAndNotify` reports it as the step `closed`, not as a failure.
 */
export const PR_NOT_OPEN = "review-pr_not_open";

export type AdvanceResult =
  | { step: Exclude<NextStep, "review" | "tie-break" | "kk-card"> }
  | { step: "review" | "tie-break"; enqueued: boolean; jobKey: string }
  /** Another run of this PR is queued or running: nothing is enqueued until it ends (one call per PR at a time). */
  | { step: "review" | "tie-break"; enqueued: false; jobKey: string; blocked: "pr_busy" | "ruling_cannot_decide" }
  /** The newest ruling upheld a finding the Builder has not answered yet: its review waits for the answer (not an error). */
  | { step: "review"; enqueued: false; jobKey: string; blocked: "sides_pending" }
  /**
   * KK rejected one more tie-break attempt (`kk_rejected`), or the last allowed attempt ended without a ruling
   * (`attempts_exhausted`): the PR stays blocked until it is split or replaced, and nothing more is paid for.
   */
  | { step: "tie-break"; enqueued: false; jobKey: string; blocked: "kk_rejected" | "attempts_exhausted" }
  /** The tie-break's run ended without a ruling: never re-run (decision 8), so KK decides instead (D1's next step). */
  | { step: "tie-break"; enqueued: false; jobKey: string; blocked: "run_ended"; card: CardOutcome }
  /** `decided`: KK already answered; the decision was written into the log, so the next `advance` acts on it. */
  | { step: "kk-card"; raised: string[]; existing: string[]; decided: string[]; failed: { finding: string; code: string }[] };

/** The fixed card action for an upheld finding the Builder still disputes (D1: KK decides). */
export const DISPUTE_CARD_ACTION = "review.dispute";
/** The fixed card action for a tie-break whose one run ended without a ruling. */
export const TIEBREAK_FAILED_ACTION = "review.tiebreak-failed";

export type CardOutcome = "raised" | "existing" | { failed: string };

/** At most this many tie-break attempts per ruled round: the first, plus one per card KK approves (each is paid). */
export const MAX_TIEBREAK_ATTEMPTS = 3;

/** KK's answer on this project's card for (action, target): the newest card that did not expire, or null when there is none. */
export async function cardDecision(deps: { cards: Pick<DriverDeps["cards"], "list"> }, projectId: string, action: string, target: string): Promise<"pending" | "approved" | "rejected" | null> {
  const found = await deps.cards.list({ projectId, action, target, limit: 50 });
  const items = (Array.isArray(found) ? found : found.items).filter((c) => c.status !== "expired");
  if (items.length === 0) return null;
  // Pre-review r3 L3: the newest card decides; on a tie the answer that spends nothing (rejected) wins.
  const at = (c: Card): number => (c.decidedAt ?? c.createdAt).getTime();
  const newest = Math.max(...items.map(at));
  const top = items.filter((c) => at(c) === newest);
  if (top.some((c) => c.status === "rejected")) return "rejected";
  if (top.some((c) => c.status === "approved")) return "approved";
  return "pending";
}

/** The `review.tiebreak-failed` card's target for one attempt; attempt 1 keeps c2-b-1's target. */
export function tieBreakFailedTarget(pr: PrRef, roundSha: string, roundIndex: number, attempt: number): string {
  return disputeTarget(pr, roundSha, roundIndex, attempt === 1 ? "tie-break" : `tie-break-${attempt}`);
}

/**
 * Raises one card for (action, target) unless KK already has one: a pending, approved or rejected card counts; an
 * expired card (KK never decided) does not, so the question is asked again. A refused raise is reported, never thrown.
 */
async function ensureCard(deps: DriverDeps, input: CardInput & { projectId: string }): Promise<CardOutcome> {
  const found = await deps.cards.list({ projectId: input.projectId, action: input.action, target: input.target, limit: 50 });
  const items = Array.isArray(found) ? found : found.items;
  if (items.some((c) => c.status !== "expired")) return "existing";
  try {
    await deps.cards.raiseCard(input);
    return "raised";
  } catch (e) {
    const code = (e as { code?: unknown } | null)?.code;
    return { failed: typeof code === "string" ? code : "raise_failed" };
  }
}

/**
 * The card's target for one (project, PR, ruled round, finding): readable, `*`-free, at most ACTION_MAX characters.
 * A finding id is unique only within its round, so the ruled round's head SHA is part of the key: a later dispute on a
 * reused id gets its own card, and a repeated `advance` on the same dispute finds the card it raised.
 */
export function disputeTarget(pr: PrRef, roundSha: string, roundIndex: number, finding: string): string {
  const clean = finding.replace(/[*\s]+/g, "_");
  const base = `project ${pr.projectId} PR ${pr.prNumber} round ${roundIndex}@${roundSha.slice(0, 12)} finding `;
  const full = base + clean;
  if (full.length <= ACTION_MAX && clean === finding) return full;
  // A long or rewritten id is keyed by its hash, so two different findings never share a card.
  const h = createHash("sha256").update(finding, "utf8").digest("hex").slice(0, 16);
  return `${base}${clean.slice(0, Math.max(0, ACTION_MAX - base.length - 18))}~${h}`;
}

/**
 * The job key of one decision, colon-free (BullMQ ids, M1.5). Nothing in a key moves when other rounds are added
 * (`rounds.length` is never part of it), so a push, a verdict or an `error` round elsewhere never makes a new key:
 * - a review: (project, PR, head), plus the ruled round for the one re-review after an all-dismissed tie-break;
 * - a tie-break: (project, PR, the ruled round's head and index), whatever the PR's head is now.
 */
export function jobKeyOf(req: ReviewRunRequest): string {
  const attempt = req.tieBreak?.attempt ?? 1;
  // Attempt 1 keeps its c2-b-1 key; a later attempt (after KK's approval) is its own decision.
  const which = req.kind === "tie-break"
    ? ["tie-break", req.head, req.tieBreak?.round ?? -1, ...(attempt === 1 ? [] : [attempt])]
    : ["review", req.head, req.reReviewOf ?? null];
  return createHash("sha256").update(JSON.stringify([req.projectId, req.prNumber, ...which]), "utf8").digest("hex");
}

/** M1.1 project ids are UUIDs; M2.3 refuses a card for any other id, so a bad PR fails before anything is enqueued. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function checkPr(pr: unknown): PrRef {
  const p = pr as Partial<PrRef> | null;
  if (!p || typeof p.projectId !== "string" || !UUID.test(p.projectId) || typeof p.prNumber !== "number" || !Number.isSafeInteger(p.prNumber) || p.prNumber < 1) {
    throw new Error("review-driver-bad_pr");
  }
  return { projectId: p.projectId, prNumber: p.prNumber };
}

/** The 0-based index of the newest disputed CHANGES_REQUESTED round after the last PASS: the round a tie-break rules on. */
function tieBreakRound(h: ReviewHistory): number {
  const lastPass = h.rounds.map((r) => r.verdict).lastIndexOf("PASS");
  for (let i = h.rounds.length - 1; i > lastPass; i--) {
    const r = h.rounds[i] as Round;
    if (r.verdict === "CHANGES_REQUESTED" && r.findings.some((f) => f.response === "disputed")) return i;
  }
  throw new Error("review-driver-no_disputed_round");
}

/**
 * True when `i` is the newest round that ran, the only round whose ruling a2 ever reads. It reads it at once on that round's
 * head or on a head not reviewed yet; when the head went back to an older reviewed commit, only once a new head arrives.
 */
function tieBreakCanDecide(h: ReviewHistory, i: number): boolean {
  let newest = h.rounds.length - 1;
  while (newest >= 0 && (h.rounds[newest] as Round).verdict === "error") newest--;
  return i >= 0 && i === newest;
}

export async function advance(deps: DriverDeps, prIn: PrRef): Promise<AdvanceResult> {
  const pr = checkPr(prIn);
  // Asked before the history is read: a run that ends in between then blocks this call (the next one sees its round). Asked
  // after it, the PR would read as free while the history still lacks that round, and a wrong paid review could start.
  // Runs of a PR start only through `advance`, and its calls for one PR are serial, so none starts in between.
  const busy = await deps.prBusy(pr);
  // One validated copy: `nextStep` and the driver read the same history, never a second read of the store.
  const h = parseHistory(await deps.history(pr));
  const step = nextStep(h);
  if (step === "review" || step === "tie-break") {
    const req: ReviewRunRequest = { projectId: pr.projectId, prNumber: pr.prNumber, head: h.head, kind: step, round: h.rounds.length };
    if (step === "review") {
      // After an all-dismissed tie-break on this head, the re-review is told what Opus settled (design note above).
      const settled = tieBreakOutcome(h)?.settled ?? [];
      if (settled.length > 0) { req.settled = settled; req.reReviewOf = (h.tieBreak as NonNullable<ReviewHistory["tieBreak"]>).round; }
    }
    if (step === "tie-break") {
      const i = tieBreakRound(h);
      // Opus rules on that round's diff, so the run names that round's head, not a head pushed since.
      req.head = (h.rounds[i] as Round).sha;
      req.tieBreak = { round: i, findings: (h.rounds[i] as Round).findings.filter((f) => f.response === "disputed").map((f) => f.id) };
    }
    let jobKey = jobKeyOf(req);
    // A decision that already has a run (in any status) is never enqueued again (decision 8: no second paid call).
    let state = await deps.runState(jobKey);
    while (state === "ended" && step === "tie-break" && req.tieBreak) {
      // This attempt ended without a ruling (its key never changes with later rounds): KK decides whether one more
      // attempt is paid for, so the PR is never left at `tie-break` with nothing running (c2-b-2b-2).
      const attempt = req.tieBreak.attempt ?? 1;
      const target = tieBreakFailedTarget(pr, req.head, req.tieBreak.round, attempt);
      if (attempt >= MAX_TIEBREAK_ATTEMPTS) return { step, enqueued: false, jobKey, blocked: "attempts_exhausted" };
      const decided = await cardDecision(deps, pr.projectId, TIEBREAK_FAILED_ACTION, target);
      if (decided === "rejected") return { step, enqueued: false, jobKey, blocked: "kk_rejected" };
      if (decided === "approved") {
        req.tieBreak = { ...req.tieBreak, attempt: attempt + 1 };
        jobKey = jobKeyOf(req);
        state = await deps.runState(jobKey);
        continue;
      }
      const card = await ensureCard(deps, {
        gate: "decision", action: TIEBREAK_FAILED_ACTION, target, projectId: pr.projectId,
        reason: `The second reviewer could not settle the disputed review findings of pull request ${pr.prNumber}: its attempt ${attempt} of at most ${MAX_TIEBREAK_ATTEMPTS} ended without a ruling, and it is not retried automatically because each attempt costs money. ` +
          "Approve to allow one more attempt by the second reviewer; reject to keep the pull request blocked until it is split or replaced.",
        consequence: "The pull request does not merge until this is decided; other work carries on.",
      });
      return { step, enqueued: false, jobKey, blocked: "run_ended", card };
    }
    if (state !== null) return { step, enqueued: false, jobKey };
    if (busy) return { step, enqueued: false, jobKey, blocked: "pr_busy" };
    // Asked last: an answer that lands after this read only frees the PR, and the log refuses the round under its lock.
    if (step === "review" && deps.sidesPending !== undefined && (await deps.sidesPending(pr))) return { step, enqueued: false, jobKey, blocked: "sides_pending" };
    if (step === "tie-break" && !tieBreakCanDecide(h, req.tieBreak?.round ?? -1)) {
      // a2 reads a ruling only on the newest round that ran, with no newer head reviewed since: a paid call on any other
      // round would decide nothing. A verdict stored late for an older round can lead here (a late dispute is refused by the log); it is refused, never
      // paid for, and c2-b-2b-3 raises KK's card for it.
      return { step, enqueued: false, jobKey, blocked: "ruling_cannot_decide" };
    }
    await deps.enqueue(req, jobKey);
    return { step, enqueued: true, jobKey };
  }
  if (step === "kk-card") {
    // `nextStep` returns kk-card only for the window's tie-break with an upheld finding the Builder still disputes.
    const tb = h.tieBreak as NonNullable<ReviewHistory["tieBreak"]>;
    const ruled = tb ? h.rounds[tb.round] : undefined;
    if (!tb || !ruled) throw new Error("review-driver-no_ruled_round");
    const roundSha = ruled.sha;
    const findings = [...new Set(tb.rulings.filter((r) => r.outcome === "upheld" && r.builder === "disputing").map((r) => r.finding))];
    const raised: string[] = [];
    const existing: string[] = [];
    const decided: string[] = [];
    const failed: { finding: string; code: string }[] = [];
    for (const finding of findings) {
      const target = disputeTarget(pr, roundSha, tb.round, finding);
      const answer = await cardDecision(deps, pr.projectId, DISPUTE_CARD_ACTION, target);
      if (answer === "approved" || answer === "rejected") {
        // KK answered but the log does not show it yet (the sweep has not run, or missed the card): write it here.
        try {
          await deps.recordKkDecision(pr, { round: tb.round, finding, decision: answer === "approved" ? "fix" : "dismiss" });
          decided.push(finding);
        } catch (e) {
          const code = (e as { code?: unknown } | null)?.code;
          failed.push({ finding, code: typeof code === "string" ? code : "record_failed" });
        }
        continue;
      }
      const out = await ensureCard(deps, {
        gate: "decision", action: DISPUTE_CARD_ACTION, target, projectId: pr.projectId,
        reason: `The reviewer and the builder disagree on review finding ${finding} of pull request ${pr.prNumber}. ` +
          "An independent second reviewer agreed with the finding, and the builder still disputes it. Approve to have the finding fixed; reject to accept the change as it is.",
        consequence: "The pull request does not merge until this is decided; other work carries on.",
      });
      // One refused card (e.g. M2.3's secret check on an odd finding id) never stops the cards after it.
      if (out === "raised") raised.push(finding);
      else if (out === "existing") existing.push(finding);
      else failed.push({ finding, code: out.failed });
    }
    return { step, raised, existing, decided, failed };
  }
  return { step };
}
