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
import { DEFAULT_CARD_WINDOW_MS, type Card, type ListFilter } from "./approvals.js";
import type { LogEntry } from "./review-log.js";

export interface ReviewFeedbackDeps {
  /** M2.3's card list (ApprovalStore.list): exact action and status, newest first, paged by `cursor`. */
  cards: { list(f: ListFilter): Promise<{ items: Card[] } | Card[]> };
  /** c2-b-2b-1's `PrismaReviewLogStore.append`. */
  log: {
    append(pr: PrRef, entry: LogEntry): Promise<"inserted" | "existing">;
    appendMany(pr: PrRef, entries: readonly LogEntry[]): Promise<("inserted" | "existing")[]>;
  };
  /** c2-b-1's `advance` for one PR, with its ports bound (c2-b-2b-3 wires it). */
  advance(pr: PrRef): Promise<unknown>;
  now?: () => number;
}

/** What the Builder may write: an answer to a finding, or its side on an upheld finding. Nothing else. */
export type BuilderResponse =
  /** A dispute must say why (decision 5; c2-b-2b-3 decision 4): Opus reads the Builder's reason in the tie-break. */
  | { kind: "response"; round: number; finding: string; response: "accepted" | "disputed"; reason?: string }
  | { kind: "ruling_response"; round: number; finding: string; builder: "fixing" | "disputing" };

const errCode = (e: unknown): string => {
  const c = (e as { code?: unknown } | null)?.code;
  return typeof c === "string" && /^[a-z0-9_-]{1,64}$/.test(c) ? c : "failed";
};

/** At most this many answers in one call (the store's `appendMany` bound). */
export const RESPONSES_MAX = 200;

/**
 * Records the Builder's answers for one PR in one transaction (all or none, pre-review r2 M1), then advances the PR
 * once. The Builder sends all its answers to a round in one call, so no `advance` (this one, the sweep's or the
 * worker's) ever sees half of them and asks for a tie-break on part of a round's disputes; the store also refuses an
 * answer to a round whose tie-break is already enqueued (pre-review H1). The store checks each entry against the PR's
 * log (a late dispute, a finding the verdict does not have, a side on a finding that was not upheld are
 * `review-log-conflict`), so a refused call changes nothing and returns its code. A failed advance is reported, and the
 * next call or sync advances again.
 */
export async function recordBuilderResponses(
  deps: ReviewFeedbackDeps, pr: PrRef, inputs: readonly BuilderResponse[],
): Promise<{ recorded: ("inserted" | "existing")[]; advanceFailed?: string } | { refused: string }> {
  if (!Array.isArray(inputs) || inputs.length === 0 || inputs.length > RESPONSES_MAX) return { refused: "review-feedback-bad_input" };
  // Each entry is copied once (JSON: own enumerable data only), and the same copy is checked here and written by the
  // store, so a check and the write never read different values (pre-review L2: one read per input value).
  let list: unknown[];
  try { list = JSON.parse(JSON.stringify(Array.from(inputs as unknown[]))) as unknown[]; } catch { return { refused: "review-feedback-bad_input" }; }
  for (const input of list) {
    const kind = (input as { kind?: unknown } | null)?.kind;
    // Checked before anything is written: a KK or run entry can never come through the Builder's port.
    if (kind !== "response" && kind !== "ruling_response") return { refused: "review-feedback-bad_kind" };
    // Through the Builder's port a dispute always carries its reason (the store checks its length and that only a
    // dispute has one), so every new dispute can be put to Opus with both sides.
    const r = input as { response?: unknown; reason?: unknown };
    if (kind === "response" && r?.response === "disputed" && (typeof r.reason !== "string" || r.reason.trim().length === 0)) return { refused: "review-feedback-no_reason" };
  }
  let recorded: ("inserted" | "existing")[];
  try {
    // The store copies only each entry's own fields and validates them.
    recorded = await deps.log.appendMany(pr, list as LogEntry[]);
  } catch (e) {
    return { refused: errCode(e) };
  }
  try {
    await deps.advance(pr);
  } catch (e) {
    return { recorded, advanceFailed: errCode(e) };
  }
  return { recorded };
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
 * Only cards decided within this window are synced (earlier ticks did the rest; the sweep runs every few minutes). The
 * sweep only makes KK's answer act sooner: the driver's own `kk-card` step reads a decided dispute card and writes its
 * decision (pre-review r1 L3, r2 M2), so a sweep that was down, or a card beyond the scan bound, never loses it.
 */
export const SYNC_WINDOW_MS = 7 * 24 * 3600 * 1000;
/** Per (action, status), at most this many cards are read per tick; more is reported, never silently dropped. */
export const SYNC_SCAN_MAX = 500;
const PAGE = 100;

export interface SyncResult {
  recorded: number;
  existing: number;
  advanced: number;
  /** Cards or PRs that could not be handled this tick, with a fixed code (ids only; never card text). */
  failed: { id: string; code: string }[];
  /** True when a scan stopped at SYNC_SCAN_MAX before reaching cards too old to be decided in the window. */
  truncated: boolean;
}

/**
 * One tick: reads the recently decided review cards, writes KK's dispute decisions into the PR's log, and advances each
 * PR with a recently decided review card once. Idempotent: a second tick writes nothing new and enqueues nothing new.
 */
export async function syncReviewCards(deps: ReviewFeedbackDeps): Promise<SyncResult> {
  const now = (deps.now ?? Date.now)();
  const out: SyncResult = { recorded: 0, existing: 0, advanced: 0, failed: [], truncated: false };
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
        let tooOld = false;
        for (const card of page) {
          read++;
          // Cards are listed newest first by creation, not by decision. A card is decided at most M2.3's card window
          // after it was created, so once creation is older than both windows no later card can be recent.
          if (now - card.createdAt.getTime() >= SYNC_WINDOW_MS + DEFAULT_CARD_WINDOW_MS) { tooOld = true; break; }
          if (!card.decidedAt || now - card.decidedAt.getTime() >= SYNC_WINDOW_MS) continue;
          const t = parseReviewTarget(card.target);
          // The card's own project must be the target's: a target naming another project is never acted on.
          if (!t || card.projectId !== t.pr.projectId) { out.failed.push({ id: card.id, code: "review-feedback-bad_target" }); continue; }
          if (action === DISPUTE_CARD_ACTION) {
            try {
              const r = await deps.log.append(t.pr, { kind: "kk_decision", round: t.round, finding: t.finding, decision: status === "approved" ? "fix" : "dismiss" });
              if (r === "inserted") out.recorded++; else out.existing++;
            } catch (e) {
              out.failed.push({ id: card.id, code: errCode(e) });
              continue;
            }
          }
          prs.set(`${t.pr.projectId}#${t.pr.prNumber}`, t.pr);
        }
        if (tooOld || page.length < PAGE) break;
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
