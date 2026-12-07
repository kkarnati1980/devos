// M3.4-c2-b-2b-2 (docs/modules/M3.4.md, "Decisions made while building c2-b-2b-2"): the two ways a review's history
// gains input that is not a run's result.
// - The Builder's answers (`recordBuilderResponses`, all answers of one call written before one advance): `accepted` / `disputed` on a finding of a round, and `fixing` /
//   `disputing` on a finding Opus upheld. The Builder runs in M1.5's worker process (M3.2), so this is an in-process
//   port, not an HTTP route: no agent holds an API credential, and KK's session routes are not for agents.
// - KK's decisions on review cards (`syncReviewCards`): a decided `review.dispute` card becomes one `kk_decision` entry
//   (approve = `fix`, reject = `dismiss`), and every PR with a recently decided `review.dispute` or
//   `review.tiebreak-failed` card is advanced once, so an approved tie-break retry is enqueued by the driver itself.
// Both only append to the log (idempotent: the same entry twice is one row) and then call `advance`, which adds no
// second paid call for a decision that already has a run. Nothing here throws for one bad card or PR: each is reported.
import { DISPUTE_CARD_ACTION, TIEBREAK_FAILED_ACTION, type PrRef } from "./review-driver.js";
import type { Card, ListFilter } from "./approvals.js";
import type { LogEntry } from "./review-log.js";

export interface ReviewFeedbackDeps {
  /** M2.3's card list (ApprovalStore.list): exact action and status, newest first, paged by `cursor`. */
  cards: { list(f: ListFilter): Promise<{ items: Card[] } | Card[]> };
  /** c2-b-2b-1's `PrismaReviewLogStore.append`. */
  log: { append(pr: PrRef, entry: LogEntry): Promise<"inserted" | "existing"> };
  /** c2-b-1's `advance` for one PR, with its ports bound (c2-b-2b-3 wires it). */
  advance(pr: PrRef): Promise<unknown>;
  now?: () => number;
}

/** What the Builder may write: an answer to a finding, or its side on an upheld finding. Nothing else. */
export type BuilderResponse =
  | { kind: "response"; round: number; finding: string; response: "accepted" | "disputed" }
  | { kind: "ruling_response"; round: number; finding: string; builder: "fixing" | "disputing" };

const errCode = (e: unknown): string => {
  const c = (e as { code?: unknown } | null)?.code;
  return typeof c === "string" && /^[a-z0-9_-]{1,64}$/.test(c) ? c : "failed";
};

/** At most this many answers in one call (a round holds at most 100 findings, each with an answer and a side). */
export const RESPONSES_MAX = 200;

export type ResponseOutcome = "inserted" | "existing" | { refused: string };

/**
 * Records the Builder's answers for one PR in order, then advances the PR once (pre-review H1: the Builder sends all its
 * answers to a round in one call, so `advance` never asks for a tie-break on half of them; the store also refuses an
 * answer to a round whose tie-break is already enqueued). The store checks each entry against the PR's log (a late
 * dispute, a finding the verdict does not have, a side on a finding that was not upheld are `review-log-conflict`), so a
 * refused answer changes nothing and is returned as its code; the answers after it are still tried. The PR is advanced
 * only when at least one answer was recorded; a failed advance is reported, and the next call or sync advances again.
 */
export async function recordBuilderResponses(
  deps: ReviewFeedbackDeps, pr: PrRef, inputs: readonly BuilderResponse[],
): Promise<{ results: ResponseOutcome[]; advanced: boolean; advanceFailed?: string } | { refused: string }> {
  if (!Array.isArray(inputs) || inputs.length === 0 || inputs.length > RESPONSES_MAX) return { refused: "review-feedback-bad_input" };
  const list = Array.from(inputs as unknown[]);
  for (const input of list) {
    const kind = (input as { kind?: unknown } | null)?.kind;
    // Checked before anything is written: a KK or run entry can never come through the Builder's port.
    if (kind !== "response" && kind !== "ruling_response") return { refused: "review-feedback-bad_kind" };
  }
  const results: ResponseOutcome[] = [];
  for (const input of list) {
    try {
      // The store copies only the entry's own fields and validates them.
      results.push(await deps.log.append(pr, input as LogEntry));
    } catch (e) {
      results.push({ refused: errCode(e) });
    }
  }
  if (!results.some((r) => r === "inserted" || r === "existing")) return { results, advanced: false };
  try {
    await deps.advance(pr);
  } catch (e) {
    return { results, advanced: false, advanceFailed: errCode(e) };
  }
  return { results, advanced: true };
}

/** c2-b-1's card target (`disputeTarget`) read back. Only ids M3.4 itself writes are accepted; anything else is skipped. */
const TARGET = /^project ([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}) PR ([1-9][0-9]{0,9}) round ([0-9]{1,3})@[0-9a-f]{12} finding ([A-Za-z0-9][A-Za-z0-9._:-]{0,63})$/;

export function parseReviewTarget(target: string): { pr: PrRef; round: number; finding: string } | null {
  const m = TARGET.exec(target);
  if (!m) return null;
  const prNumber = Number(m[2]);
  if (!Number.isSafeInteger(prNumber) || prNumber > 2_147_483_647) return null;
  return { pr: { projectId: m[1] as string, prNumber }, round: Number(m[3]), finding: m[4] as string };
}

/**
 * A PR is advanced, and a refused decision reported, only for cards decided within this window (earlier ticks did it;
 * the sweep runs every few minutes). A dispute card's decision is still written whatever its age (pre-review L3: a sweep
 * that was down longer than the window never loses KK's answer), and a newly written one advances its PR.
 */
export const SYNC_WINDOW_MS = 7 * 24 * 3600 * 1000;
/** Per (action, status), at most this many cards are read per tick; more is reported, never silently dropped. */
export const SYNC_SCAN_MAX = 500;
const PAGE = 100;

export interface SyncResult {
  recorded: number;
  existing: number;
  /** Dispute decisions the log refused for cards decided before the window: reported once, in their window, not again. */
  stale: number;
  advanced: number;
  /** Cards or PRs that could not be handled this tick, with a fixed code (ids only; never card text). */
  failed: { id: string; code: string }[];
  /** True when a scan stopped at SYNC_SCAN_MAX before reaching the window's end. */
  truncated: boolean;
}

/**
 * One tick: reads the recently decided review cards, writes KK's dispute decisions into the PR's log, and advances each
 * PR with a recently decided review card once. Idempotent: a second tick writes nothing new and enqueues nothing new.
 */
export async function syncReviewCards(deps: ReviewFeedbackDeps): Promise<SyncResult> {
  const now = (deps.now ?? Date.now)();
  const out: SyncResult = { recorded: 0, existing: 0, stale: 0, advanced: 0, failed: [], truncated: false };
  const prs = new Map<string, PrRef>();
  for (const action of [DISPUTE_CARD_ACTION, TIEBREAK_FAILED_ACTION]) {
    for (const status of ["approved", "rejected"] as const) {
      let cursor: string | undefined;
      let read = 0;
      for (;;) {
        let page: Card[];
        try {
          const found = await deps.cards.list({ action, status, limit: PAGE, ...(cursor ? { cursor } : {}) });
          page = Array.isArray(found) ? found : found.items;
        } catch (e) {
          out.failed.push({ id: `${action}:${status}`, code: errCode(e) });
          break;
        }
        for (const card of page) {
          read++;
          // Cards are listed newest first by creation, not by decision; the scan is bounded by SYNC_SCAN_MAX.
          if (!card.decidedAt) continue;
          const recent = now - card.decidedAt.getTime() < SYNC_WINDOW_MS;
          const t = parseReviewTarget(card.target);
          // The card's own project must be the target's: a target naming another project is never acted on.
          if (!t || card.projectId !== t.pr.projectId) { if (recent) out.failed.push({ id: card.id, code: "review-feedback-bad_target" }); continue; }
          let inserted = false;
          if (action === DISPUTE_CARD_ACTION) {
            try {
              const r = await deps.log.append(t.pr, { kind: "kk_decision", round: t.round, finding: t.finding, decision: status === "approved" ? "fix" : "dismiss" });
              if (r === "inserted") { out.recorded++; inserted = true; } else out.existing++;
            } catch (e) {
              if (recent) out.failed.push({ id: card.id, code: errCode(e) }); else out.stale++;
              continue;
            }
          }
          if (recent || inserted) prs.set(`${t.pr.projectId}#${t.pr.prNumber}`, t.pr);
        }
        if (page.length < PAGE) break;
        if (read >= SYNC_SCAN_MAX) { out.truncated = true; break; }
        cursor = (page[page.length - 1] as Card).id;
      }
    }
  }
  for (const pr of prs.values()) {
    try {
      await deps.advance(pr);
      out.advanced++;
    } catch (e) {
      out.failed.push({ id: `${pr.projectId}#${pr.prNumber}`, code: errCode(e) });
    }
  }
  return out;
}
