// DEVOS-245 (M2.5-b2, docs/modules/M2.5.md "M2.5-b2 decisions"): the purge card and the teardown jobs.
// One non-overlapping job, ticking every 5 minutes, does four things:
//   1. a pending purge card whose project is no longer archived (KK pressed Restore) is expired;
//   2. a rejected purge card ("Keep archived") raised after `purge_after` moves `purge_after` by 30 days;
//   3. an approved purge card with a usable grant runs Purge under that grant (the M1.7 engine, never `allowAll`),
//      within a 10-minute limit; a retryable stop waits for the next daily run, a non-retryable stop or leftovers
//      raise one plain-language card to KK naming what is left (fixed wording, never a provider message);
//   4. once a day from 03:10 IST, every archived project past `purge_after` gets its purge card, re-raised once
//      after an unanswered (expired) one.
// Purge is reachable only through an approved card: this job never deletes without a grant from one.
// Pure: every dependency is injected; runtime.ts wires Prisma, the approvals core and @devos/teardown.

import type { PurgeBlockers } from "./approvals.js";
import { randomUUID } from "node:crypto";
import { REPLACEABLE_REASON_MAX } from "./approvals.js";

export const PURGE_ACTION = "teardown.purge";
/** Not a purge action (isPurgeAction would make it gate 5): a report card only. */
export const PURGE_STOPPED_ACTION = "teardown.stop-report";
/** M2.5-b5c: the expiry reason of a pending stop report a newer one replaces. */
export const STOP_REPLACED_REASON = "stop-report-replaced";
export const TEARDOWN_TICK_MS = 5 * 60_000;
/** Decision 1 (M2.5-a3b pre-review 1: about 5 minutes for two applications, doubled). */
export const PURGE_TIME_LIMIT_MS = 10 * 60_000;
export const KEEP_ARCHIVED_MS = 30 * 86_400_000;
/** The daily purge-due run: 03:10 IST (UTC+5:30, no daylight saving) = 21:40 UTC the day before. */
export const PURGE_DUE_MINUTE_IST = 3 * 60 + 10;
/** Cards read per pass and projects per daily run (bounded reads, ADR-0011 §9). */
export const CARD_PAGE = 50;
export const DUE_PAGE = 100;
/** β2 (Codex PR249-r2): the most candidate pages one Keep archived pass reads; the next tick continues from its cursor. */
export const KEEP_PAGES = 20;
/** M2.5-b5d-2: the most pages of cards to close one close pass reads (CLOSE_PAGES × CARD_PAGE cards a tick). */
export const CLOSE_PAGES = 20;
const NO_PROJECT = "00000000-0000-0000-0000-000000000000";
/** Decision 1: the card is raised once, then re-raised once after an unanswered one; then nothing happens. */
export const MAX_UNANSWERED = 2;

/** M2.5-b5b-2a-2 design note 3: the daily run's blockers, decided in the guarded raise's transaction. */
const DAILY_BLOCKERS: PurgeBlockers = { skipApprovals: [], period: { maxUnanswered: MAX_UNANSWERED }, stopAction: PURGE_STOPPED_ACTION };
/** Decision 1: a purge card unanswered for 7 days expires (then it is re-raised once). */
export const PURGE_CARD_WINDOW_MS = 7 * 86_400_000;

const IST_OFFSET_MS = 330 * 60_000;
const SLUG = /^[a-z0-9][a-z0-9-]{0,62}$/;
const PROVIDER = /^[a-z0-9_]{1,40}$/;

export interface PurgeCardLike {
  id: string;
  status: string;
  action: string;
  target: string;
  projectId: string | null;
  createdAt: Date;
  decidedAt: Date | null;
  /** Who decided the card (`Approvals.list` returns it); `ARCHIVE_RETIRED_BY` marks a card Archive retired. */
  decidedBy?: string | null;
}

/**
 * Codex PR253-r2: Archive retires an earlier archive's pending purge cards as `expired` with this `decided_by`
 * (`packages/teardown/src/prisma-store.ts`, b5b decision 11). Such a card belongs to an earlier archive, so it never
 * counts towards the new period's unanswered allowance, whatever its `created_at`. Only expiries carry this marker: a
 * retired *rejection* keeps `decided_by = kk`, so on the page path it still counts until β moves the rejection check to
 * the store (`periodSummary.rejected`, design note 6(b)); the same as main.
 */
export const ARCHIVE_RETIRED_BY = "system:teardown.archive";

export interface TeardownProject {
  id: string;
  slug: string;
  stage: string;
  purgeAfter: Date | null;
  archivedAt: Date | null;
}

/** A card belongs to the project's current archive only if it was raised at or after `archived_at`. */
const raisedThisArchive = (c: { createdAt: Date }, p: TeardownProject): boolean =>
  p.stage === "archived" && p.archivedAt !== null && c.createdAt.getTime() >= p.archivedAt.getTime();

export interface PurgeResultLike {
  purged: boolean;
  report: { hits: readonly { provider: string; kind: string }[]; errors: readonly unknown[] };
}

export interface TeardownSweepDeps {
  /** Archived projects whose `purge_after` is at or before `now`, oldest `purge_after` first, at most `limit`. */
  listDue(now: Date, limit: number): Promise<TeardownProject[]>;
  project(id: string): Promise<TeardownProject | null>;
  /** Active inventory rows per provider (`resource`), for the card text. */
  activeCounts(projectId: string): Promise<Record<string, number>>;
  /** The M2.3 store's list, newest first; every given field matches exactly. */
  cards(f: { status?: string; action: string; target?: string; limit: number }): Promise<PurgeCardLike[]>;
  /**
   * `Approvals.raiseCard` (dedupes against a pending twin with the same gate, action and target). Since M2.5-b5c the job
   * raises every card through `raiseLocked`; this stays in the wiring for callers outside the job.
   */
  raise(card: ReturnType<typeof purgeCard> | ReturnType<typeof purgeStoppedCard>): Promise<unknown>;
  /**
   * M2.5-b5a (DEVOS-255): `Approvals.raiseGuardedCard`. The purge card is raised in one transaction that holds the
   * project's lifecycle lock and re-reads the row: only while it is still the archive `archivedAt` names and (with
   * `due`) its purge date has passed at the app clock that dates the card. A refusal writes nothing and comes back as its code.
   */
  raiseLocked(card: ReturnType<typeof purgeCard>, guard: { archivedAt: Date; due: boolean; blockers?: PurgeBlockers }): Promise<{ id: string } | { refused: string }>;
  /**
   * M2.5-b5c (DEVOS-255): the stop report goes through the same guarded raise (`replacePending` set, `due` false): it is
   * written only while the row is still the archive the purge ran on, and it replaces a pending stop report in the same
   * transaction, naming it, unless the card raised with `deliveryKey` (this stop's key) already exists: then that card
   * is returned (design note 4). The wiring is the same `Approvals.raiseGuardedCard` as `raiseLocked`.
   */
  raiseLocked(card: ReturnType<typeof purgeStoppedCard>, guard: { archivedAt: Date; due: false; replacePending: string; deliveryKey: string; stopSource: string }): Promise<{ id: string } | { refused: string }>;
  /** `Approvals.expireCardsById`. */
  expire(ids: readonly string[], reason: string): Promise<string[]>;
  /**
   * The card's own grant when it is unrevoked, unexpired and still unspent (`uses = 0`) and a one-run grant (`max_uses = 1`): design note 12's usable purge grant; read-only. One purge attempt
   * per approval: the purge's single policy check, before any provider call, spends a use.
   */
  unspentGrant(approvalId: string, now: Date): Promise<string | null>;
  /**
   * Design note 8 (Codex PR263-r3): whether grant `grantId` has been used (`uses >= 1`), whatever its expiry or
   * revocation; read-only. A run refused `approval_required` never spends its grant (the policy check spends a use only
   * when it allows), so a used grant there means another run of the same approval spent it, and that run owns the stop.
   */
  grantUsed(grantId: string): Promise<boolean>;
  /**
   * Codex PR253-r4 (design note 5, b5b-2 decision 5): the period's unanswered count, aggregated in the store over every
   * purge card of the current archive with `created_at >= since`, retired ids left out, no page. The Postgres wiring
   * passes `teardownCardReads(...).periodSummary`; the memory wiring (one clock, no retirement lists) leaves it out and
   * counts its own page. A failed or malformed read throws, so the project gets no card this tick.
   */
  periodSummary?(projectId: string, since: Date): Promise<{ expired: number; rejected: boolean }>;
  /**
   * M2.5-b5b-2a-1a-β1 (design notes 5 and 6(b)): the store's own reads, each choosing in Postgres exactly the cards one
   * decision acts on, so no number of other cards (retired, spent, or an earlier archive's) can crowd a page. The
   * Postgres wiring passes all four from `teardownCardReads`; the memory wiring leaves them out and reads its own page.
   * Each throws on a failed or malformed read, so that decision is skipped this tick, never taken on a partial answer.
   * `currentPending`: the pending purge cards of the project's current archive (`CURRENT_ARCHIVE_CARD_SQL`), no page.
   */
  currentPending?(projectId: string): Promise<PurgeCardLike[]>;
  /** Every queued approval id of the project's current archive (approved, unspent grant at `now`, not retired), no page. */
  queuedApprovals?(projectId: string, now: Date): Promise<string[]>;
  /** Approved purge cards the executor may act on (current archive, unspent grant at `now`, not in `skip`), newest first. */
  approvedCandidates?(now: Date, skip: readonly string[], limit: number): Promise<PurgeCardLike[]>;
  /**
   * Pending purge cards to close: the project is no longer archived, or the card was raised at or before `cutoff`. In
   * id order, ids after `afterId` only (M2.5-b5d-2: a keyset page, so the close pass pages through every such card).
   */
  pendingToClose?(cutoff: Date, limit: number, afterId?: string): Promise<PurgeCardLike[]>;
  /**
   * β3 (b5b-2 decision 6): the store's clock (Postgres `clock_timestamp()`), the clock that dates purge cards and stamps
   * `archived_at`. The Postgres wiring passes `teardownCardReads(...).storeNow`; the memory wiring (one injected clock)
   * leaves it out. A failed read throws, so the pass that needs it is skipped this tick.
   */
  storeNow?(): Promise<Date>;
  /**
   * Purge under the card's grant (teardownWiring + purgeProject); throws `TeardownError` on a stop. Its authorizer
   * allows only when M1.7 actually used this grant (so the attempt spends it, whatever the policy mode or rules) and,
   * re-read under the project lock, the card is not older than the project's `archived_at`.
   */
  purge(projectId: string, grantId: string, cardCreatedAt: Date): Promise<PurgeResultLike>;
  /** `purge_after` from `from` to `to`, only while the project is archived and `purge_after` is still `from`. */
  keepArchived(projectId: string, from: Date, to: Date, approvalId: string): Promise<boolean>;
  /**
   * β2 (design note 2, Codex PR249-r2, #255 pre-review low 5): Keep archived's candidates, chosen in the store. One row
   * per archived project with id after `afterProjectId`, in id order, at most `limit`: its `purge_after` and its oldest
   * rejected purge card that `keepArchived` would still accept (current archive, raised at or after `purge_after`, not
   * named by any keep row's `approvalId` or `usedUp`). No number of retired or used-up rejections takes a page slot.
   * Absent (the memory wiring): the sweep reads its own page of rejections.
   */
  keepCandidates?(afterProjectId: string, limit: number): Promise<{ projectId: string; purgeAfter: Date; approvalId: string; decidedAt: Date | null; createdAt: Date }[]>;
  log(e: { level: "info" | "warn"; msg: string; projectId?: string; code?: string; approvalId?: string; reason?: string }): void;
  now?: () => number;
  intervalMs?: number;
  purgeTimeoutMs?: number;
}

const target = (projectId: string): string => `project:${projectId}`;

const PROVIDER_NAMES: Record<string, string> = { github: "GitHub", coolify: "Coolify", vault: "Vault", backup: "Backups", r2: "R2", cloudflare: "Cloudflare" };

/** "GitHub: 2, Coolify: 5" from the active inventory; providers sorted, names fixed or the validated provider id. */
export function countsText(counts: Record<string, number>): string {
  const parts = Object.keys(counts)
    .filter((p) => PROVIDER.test(p) && Number.isInteger(counts[p]) && (counts[p] ?? 0) > 0)
    .sort()
    .map((p) => `${PROVIDER_NAMES[p] ?? p}: ${counts[p]}`);
  return parts.length ? parts.join(", ") : "nothing recorded";
}

const safeSlug = (slug: string): string => (SLUG.test(slug) ? slug : "(unnamed)");

/**
 * Decision (a): the purge card. Gate 5 (typed confirmation), action `teardown.purge`, target `project:<id>`, fixed
 * wording with the per-provider counts from the inventory (decision 2), so KK knows what will be deleted.
 */
export function purgeCard(p: { id: string; slug: string }, counts: Record<string, number>) {
  const slug = safeSlug(p.slug);
  return {
    gate: "purge" as const,
    action: PURGE_ACTION,
    target: target(p.id),
    reason:
      `Purge project ${slug}? This deletes its code, stacks, data and backups for good. ` +
      `What will be deleted (by provider): ${countsText(counts)}.`,
    consequence:
      `Approve (type the confirmation shown) to delete everything now; this cannot be undone. ` +
      `Reject to keep ${slug} archived for another 30 days. ` +
      `To bring the project back instead, press Restore on its project page; this card then closes.`,
    projectId: p.id,
  };
}

const STOP_WORDS: Record<string, string> = {
  ownership_mismatch: "DevOS could not prove that it owns one of the project's resources, so it did not delete it",
  provider_forbidden: "a provider refused the delete: the access key DevOS uses is missing a permission",
  scan_incomplete: "DevOS could not check every provider for leftovers, so it did not start deleting",
  unsupported_resource: "the project has a kind of resource DevOS does not know how to delete yet",
  approval_required: "the approval for this purge was no longer valid",
  policy_denied: "a DevOS rule does not allow this purge",
  leftover: "after deleting, the leftover check still found resources of this project",
  incomplete: "the purge did not finish",
  provider_error: "a provider answered with an error DevOS cannot retry (the teardown log names the call)",
  "scan-error": "after deleting, the leftover check could not reach every provider",
};

/**
 * Decision (c): the plain-language card for a non-retryable stop or a scan with hits. Every word is fixed here: only
 * the slug, a fixed reason for the code and the per-provider counts go in, never a provider message.
 */
export function purgeStoppedCard(p: { id: string; slug: string }, code: string, counts: Record<string, number>) {
  const slug = safeSlug(p.slug);
  const why = STOP_WORDS[code] ?? "it stopped with an error it cannot retry";
  const head = `Deleting project ${slug} stopped: ${why}. The project stays archived. `;
  let reason = `${head}Still recorded (by provider): ${countsText(counts)}.`;
  // M2.5-b5c design note 4 (Codex PR261-r3): the report is raised with `replacePending`, which takes a reason short
  // enough for the replacement note to fit whole. With very many providers the list is cut at a whole entry and ends
  // "and N more providers". The cut is display only: a report's identity is its delivery key, never its text.
  if (reason.length > REPLACEABLE_REASON_MAX) {
    const parts = countsText(counts).split(", ");
    for (let n = parts.length - 1; n >= 0; n--) {
      const r = `${head}Still recorded (by provider): ${parts.slice(0, n).join(", ")}${n ? ", " : ""}and ${parts.length - n} more provider${parts.length - n === 1 ? "" : "s"} (the teardown report lists them).`;
      if (r.length <= REPLACEABLE_REASON_MAX || n === 0) {
        reason = r;
        break;
      }
    }
  }
  return {
    gate: "decision" as const,
    action: PURGE_STOPPED_ACTION,
    target: target(p.id),
    reason,
    consequence:
      `Nothing more is deleted until you approve a new purge card for ${slug}. ` +
      `Ask Claude to look at the project's teardown report and fix the cause first. Approving or rejecting this card changes nothing.`,
    projectId: p.id,
  };
}

/** The fields of `@devos/teardown`'s TeardownError the job reads. */
const teardownStop = (e: unknown): { code: string; retryable: boolean; reason?: string } | null => {
  const x = e as { name?: unknown; code?: unknown; retryable?: unknown; message?: unknown } | null;
  if (!(x && x.name === "TeardownError" && typeof x.code === "string")) return null;
  const reason = stopReason(x.message, x.retryable === true);
  return { code: x.code, retryable: x.retryable === true, ...(reason ? { reason } : {}) };
};

const STOP_STAGES = ["lookup", "archive", "restore", "delete"] as const;
const LINEAR_CALLS = ["project lookup", "project archive", "project trash", "project complete", "project restart", "leftover scan"] as const;
/**
 * DEVOS-284 (Codex PR327-r1): the Linear GraphQL codes a reason may name, as `@devos/linear-sync`'s
 * `KNOWN_GRAPHQL_CODES` (the api build does not depend on that package; a test in each pins the same list). Any other
 * cause is dropped from the reason, so a code-shaped id or credential can never reach a log.
 */
export const LINEAR_DETAIL_CODES: readonly string[] = [
  "AUTHENTICATION_ERROR", "BAD_USER_INPUT", "CONFLICT", "ENTITY_NOT_FOUND", "FEATURE_NOT_ACCESSIBLE", "FORBIDDEN",
  "GRAPHQL_ERROR", "GRAPHQL_VALIDATION_FAILED", "INTERNAL", "INTERNAL_SERVER_ERROR", "INVALID_INPUT", "LOCK_TIMEOUT",
  "RATELIMITED", "UNAUTHENTICATED", "USER_ERROR",
];
const GRAPHQL_CAUSES: ReadonlySet<string> = new Set(["graphql-other", "graphql-nocode",
  ...LINEAR_DETAIL_CODES.map((c) => `graphql-${c.toLowerCase().replace(/_/g, "-")}`)]);
/** A cause a reason may keep: `refused`, `bad-response`, a known GraphQL slug, or `http-<status>[-<known slug>]`. */
const knownCause = (c: string): boolean => {
  if (c === "refused" || c === "bad-response" || GRAPHQL_CAUSES.has(c)) return true;
  const h = /^http-[1-5][0-9]{2}(?:-(.+))?$/.exec(c);
  return !!h && (h[1] === undefined || GRAPHQL_CAUSES.has(h[1]));
};

/**
 * DEVOS-284: a fixed-form reason for a teardown stop, read from teardown's own message forms only
 * (`<stage> of <resource> failed: <msg>`, `<stage> of <resource> failed (<code>); safe to retry`,
 * `<stage> of <resource> was refused by ...`). It keeps the stage, the provider and kind of the resource, and for
 * Linear the call name and a slug cause (`refused`, `graphql-<code>`), so the log says which call failed and how.
 * The resource id and any other text are never kept; an unknown form gives the stage alone, or nothing.
 */
export function stopReason(message: unknown, retryable?: boolean): string | undefined {
  if (typeof message !== "string" || message.length > 600) return undefined;
  const stage = STOP_STAGES.find((st) => message.startsWith(`${st} of `));
  if (!stage) return undefined;
  const res = /^[a-z]+ of ([a-z0-9-]{1,20}) ([a-z0-9:-]{1,30}) /.exec(message);
  const where = res ? `${stage}:${res[1]}/${res[2]}` : stage;
  // Codex PR327-r3: teardown's retry form is read only for a retryable stop, and its code only from
  // `@devos/provision`'s fixed ErrorCode list, so provider text imitating the form never reaches the log.
  const retry = retryable === true ? / failed \((network|timeout|http|bad-response|no-token)\); safe to retry$/.exec(message) : null;
  if (retry) return `${where}:${retry[1]}`;
  if (retryable === true) return where;
  // Codex PR327-r2: teardown's forbidden form (`… was refused by <provider> (http 403): …`) drops the provider message,
  // so the reason keeps its status; for Linear the stage names the call (lookup: project lookup, delete: the purge's
  // remove, archive/restore: project complete/restart).
  const forbidden = / was refused by [a-z0-9-]{1,20} \(http ([1-5][0-9]{2})\): the token lacks the permission$/.exec(message);
  if (forbidden) return `${where}:http-${forbidden[1]}`;
  const i = message.lastIndexOf(" failed: ");
  if (i < 0) return where;
  const msg = message.slice(i + " failed: ".length);
  const call = LINEAR_CALLS.find((c) => msg.startsWith(`linear ${c}: `));
  if (call) {
    const raw = msg.slice(`linear ${call}: `.length);
    // DEVOS-284 pre-review: an HTTP status (with the GraphQL slug sent on it, if any) becomes `http-400[-graphql-<code>]`.
    const http = /^HTTP ([1-5][0-9]{2})(?: (graphql-[a-z0-9]+(?:-[a-z0-9]+){0,5}))?$/.exec(raw);
    const cause = http ? `http-${http[1]}${http[2] ? `-${http[2]}` : ""}` : raw;
    return `${where}:linear-${call.replace(" ", "-")}${knownCause(cause) ? `:${cause}` : ""}`;
  }
  return `${where}:provider`;
}

export class PurgeTimeout extends Error {
  constructor() {
    super("teardown-purge-timeout");
    this.name = "PurgeTimeout";
  }
}

/** The IST calendar day of `ms`, as "YYYY-MM-DD", and the minute of that day. */
export function istClock(ms: number): { day: string; minute: number } {
  const d = new Date(ms + IST_OFFSET_MS);
  return { day: d.toISOString().slice(0, 10), minute: d.getUTCHours() * 60 + d.getUTCMinutes() };
}

export class TeardownSweepJob {
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;
  private lastDailyDay: string | null = null;
  /** β2: where the next Keep archived pass continues, by project id (bounded pages per tick). */
  private keepCursor = NO_PROJECT;
  /**
   * Approved cards whose purge failed before its policy check (the grant is still unspent, so nothing was written at a
   * provider): tried again by the next daily run, not every tick. In memory only; after a restart one more early try
   * is harmless for the same reason.
   */
  private readonly waitForDaily = new Set<string>();
  /**
   * Approvals whose purge stopped for good (pre-review r2 3): never run again by this process. A stop that spent the
   * grant is already final through rule 4; one that did not (refused at the policy check, or `not_archived`) wrote
   * nothing at a provider, so a single repeat after a restart is harmless.
   */
  private readonly stopped = new Set<string>();
  /** M2.5-b3 pre-review 2: projects whose purge is still running (also past the 10-minute limit), for KK's early ask. */
  private readonly purging = new Set<string>();
  /**
   * Stop-report cards not yet delivered (Codex PR181-r1): retried at the start of every tick until raised (raiseCard
   * dedupes a pending twin). In memory: after a restart the daily run raises a fresh purge card instead, which still
   * needs KK's approval before anything more is deleted.
   */
  private readonly stopsOwed = new Map<string, { p: TeardownProject; code: string; key: string; source: string }>();
  /**
   * Design note 8 as amended (b5c-2b pre-review medium): an `approval_required` refusal is only a candidate stop until
   * its grant is read. It waits here, by approval id, and never enters `stopsOwed` (so it can never replace a real owed
   * stop) until the read shows the grant unused.
   */
  private readonly grantChecks = new Map<string, { p: TeardownProject; code: string; grantId: string; unused?: true }>();
  /** Design note 5: the tail of the one-at-a-time stop-delivery chain. */
  private delivering: Promise<void> = Promise.resolve();
  /** M2.5-b5c: the guarded refusals after which an owed stop report is dropped: the archive it is about is gone. */
  // Design note 6: `stop-superseded` means a newer stop's report is already open; this older report is never written.
  private static readonly STOP_GONE = new Set(["not_archived", "archive-changed", "project-not-found", "stop-superseded"]);
  private readonly now: () => number;

  constructor(private readonly d: TeardownSweepDeps) {
    this.now = d.now ?? Date.now;
  }

  async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const { day, minute } = istClock(this.now());
      const daily = minute >= PURGE_DUE_MINUTE_IST && this.lastDailyDay !== day;
      if (daily) this.waitForDaily.clear();
      // Owed stops first, so a decided candidate held behind one (design note 10) is raised in the same tick.
      await this.deliverStops();
      await this.checkGrants();
      await this.step("teardown-restored-pass-failed", () => this.closeRestored());
      await this.step("teardown-keep-pass-failed", () => this.keepArchivedPass());
      await this.step("teardown-approved-pass-failed", () => this.approvedPass());
      // Pre-review 5: a failed (or partly failed) daily run is tried again on the next tick, not a day later.
      if (daily && (await this.step("teardown-due-pass-failed", () => this.duePass()))) this.lastDailyDay = day;
    } finally {
      this.running = false;
    }
  }

  private async step(code: string, fn: () => Promise<void>): Promise<boolean> {
    try {
      await fn();
      return true;
    } catch {
      this.d.log({ level: "warn", msg: "teardown-sweep-failed", code });
      return false;
    }
  }

  /**
   * 1. Restore closes the project's pending purge card, so at most one card is open and only for an archived project;
   * and a purge card unanswered for 7 days expires (Codex PR181-r2: nothing else in the API ages cards out), so the
   * daily run can re-raise it once. Only this job's own purge cards are expired here.
   */
  private async closeRestored(): Promise<void> {
    // b5b-2 decision 6 (β3): a card's `created_at` may be on either clock (the database clock since β3, the app clock
    // before it), so a card expires only once it is 7 days old on both: skew can delay an expiry, never bring it forward.
    // Pre-review low 1: an unreadable store clock skips only the 7-day cutoff (NaN matches no card); restored projects'
    // cards are still closed, since closing them needs no clock. The pass is then logged as failed and retried next tick.
    const storeMs = this.d.storeNow ? await this.d.storeNow().then((t) => t.getTime(), () => Number.NaN) : this.now();
    const cutoff = Number.isFinite(storeMs) ? Math.min(this.now(), storeMs) - PURGE_CARD_WINDOW_MS : Number.NaN;
    // β1 (design note 6(b)): with the store wiring only cards to close are read, so open cards of other projects never
    // fill the page and hide one that must close. Closing is not an archive decision: any archive's card is closed.
    // With no cutoff the store read asks only for restored projects' cards (a cutoff before any card).
    // M2.5-b5d-2: the store wiring pages through every card to close (id keyset, at most CLOSE_PAGES pages a tick, the
    // rest next tick), and each page is expired before the next is read, so one expiry call never exceeds a page.
    if (this.d.pendingToClose) {
      const since = new Date(Number.isFinite(cutoff) ? cutoff : 0);
      let afterId: string | undefined;
      for (let page = 0; page < CLOSE_PAGES; page++) {
        const rows = await this.d.pendingToClose(since, CARD_PAGE, afterId);
        await this.closePage(rows, cutoff);
        if (rows.length < CARD_PAGE) break;
        const last = rows[rows.length - 1]!.id;
        // A keyset that does not move would read the same page again; stop and let the next tick start over.
        if (afterId !== undefined && last <= afterId) break;
        afterId = last;
      }
    } else {
      await this.closePage(await this.d.cards({ status: "pending", action: PURGE_ACTION, limit: CARD_PAGE }), cutoff);
    }
    if (!Number.isFinite(cutoff)) throw new Error("store-clock-unreadable");
  }

  /** One page of the close pass: a restored project's card, or one raised at or before `cutoff`, is expired. */
  private async closePage(pending: readonly PurgeCardLike[], cutoff: number): Promise<void> {
    const restored: string[] = [];
    const unanswered: string[] = [];
    for (const c of pending) {
      if (!c.projectId || c.target !== target(c.projectId)) continue;
      const p = await this.d.project(c.projectId);
      if (p && p.stage !== "archived") restored.push(c.id);
      else if (c.createdAt.getTime() <= cutoff) unanswered.push(c.id);
    }
    if (restored.length) await this.d.expire(restored, "project-not-archived");
    if (unanswered.length) await this.d.expire(unanswered, "purge-card-unanswered-7-days");
  }

  /** 2. Decision (d): "Keep archived" on a card raised after `purge_after` moves `purge_after` by 30 days, once. */
  private async keepArchivedPass(): Promise<void> {
    if (this.d.keepCandidates) return this.keepCandidatesPass(this.d.keepCandidates);
    const rejected = await this.d.cards({ status: "rejected", action: PURGE_ACTION, limit: CARD_PAGE });
    for (const c of rejected) {
      if (!c.projectId || c.target !== target(c.projectId)) continue;
      const p = await this.d.project(c.projectId);
      // A card raised before purge_after (an early ask) leaves purge_after as it is; a moved purge_after is later than
      // the card, so each rejection moves it once.
      if (!p || p.stage !== "archived" || !p.purgeAfter || c.createdAt.getTime() < p.purgeAfter.getTime()) continue;
      const from = p.purgeAfter;
      const base = Math.max(from.getTime(), (c.decidedAt ?? c.createdAt).getTime());
      if (await this.d.keepArchived(p.id, from, new Date(base + KEEP_ARCHIVED_MS), c.id)) {
        this.d.log({ level: "info", msg: "teardown-keep-archived", projectId: p.id, approvalId: c.id });
      }
    }
  }

  /**
   * β2 (design note 2): every Keep archived decision reads only eligible cards, chosen in the store, one per project, in
   * project-id pages. A short page means every project was seen, so the cursor starts over; otherwise the next tick
   * continues after the last project id, so the pass stays bounded and still reaches every project. One project's
   * failure is logged and skips only that project.
   */
  private async keepCandidatesPass(read: NonNullable<TeardownSweepDeps["keepCandidates"]>): Promise<void> {
    for (let page = 0; page < KEEP_PAGES; page++) {
      const rows = await read(this.keepCursor, CARD_PAGE);
      for (const r of rows) {
        this.keepCursor = r.projectId;
        if (this.purging.has(r.projectId)) continue;
        const base = Math.max(r.purgeAfter.getTime(), (r.decidedAt ?? r.createdAt).getTime());
        try {
          if (await this.d.keepArchived(r.projectId, r.purgeAfter, new Date(base + KEEP_ARCHIVED_MS), r.approvalId)) {
            this.d.log({ level: "info", msg: "teardown-keep-archived", projectId: r.projectId, approvalId: r.approvalId });
          }
        } catch {
          this.d.log({ level: "warn", msg: "teardown-keep-archived-failed", projectId: r.projectId, approvalId: r.approvalId });
        }
      }
      if (rows.length < CARD_PAGE) {
        this.keepCursor = NO_PROJECT;
        return;
      }
    }
  }

  /**
   * 3. Decision (c): an approved card runs one purge under its grant, only while that grant is unspent (one attempt
   * per approval: the policy check before any provider call spends a use, so this survives a restart) and only for the
   * archive period the card was raised in (pre-review 1: a Restore, then a new Archive, never purges on an old card).
   */
  private async approvedPass(): Promise<void> {
    // β1 (design note 6(b)): with the store wiring only actionable approvals are read (current archive, unspent grant,
    // not retired, not waiting or stopped here), so spent or retired approvals never fill the page. Every check below
    // still runs on each row, so the store read only narrows what is looked at.
    const approved = this.d.approvedCandidates
      ? await this.d.approvedCandidates(new Date(this.now()), [...this.waitForDaily, ...this.stopped], CARD_PAGE)
      : await this.d.cards({ status: "approved", action: PURGE_ACTION, limit: CARD_PAGE });
    const seen = new Set<string>();
    for (const c of approved) {
      const pid = c.projectId;
      if (!pid || c.target !== target(pid) || seen.has(pid) || this.waitForDaily.has(c.id) || this.stopped.has(c.id)) continue;
      if (this.purging.has(pid)) {
        // Design note 9 (1) (Codex PR263-r5): one run per project per process. A purge that timed out still runs under
        // the project lock with the grant possibly not yet spent; a second run of the same approval would make a second
        // stop of one source.
        this.d.log({ level: "info", msg: "teardown-purge-skipped", projectId: pid, approvalId: c.id, code: "purge-running" });
        continue;
      }
      const grant = await this.d.unspentGrant(c.id, new Date(this.now()));
      if (!grant) continue;
      const p = await this.d.project(pid);
      if (!p || !raisedThisArchive(c, p)) {
        // The card is raised only from Archive's state; a Restore after it is KK's newer word.
        this.d.log({ level: "info", msg: "teardown-purge-skipped", projectId: pid, approvalId: c.id, code: !p ? "project-missing" : p.stage === "archived" ? "card-before-archive" : `stage-${p.stage}` });
        continue;
      }
      seen.add(pid);
      await this.runPurge(p, c.id, grant, c.createdAt);
    }
  }

  private async runPurge(p: TeardownProject, approvalId: string, grantId: string, cardCreatedAt: Date): Promise<void> {
    const run = this.d.purge(p.id, grantId, cardCreatedAt);
    this.purging.add(p.id);
    run.then(() => this.purging.delete(p.id), () => this.purging.delete(p.id));
    let result: PurgeResultLike;
    try {
      result = await withLimit(run, this.d.purgeTimeoutMs ?? PURGE_TIME_LIMIT_MS);
    } catch (e) {
      if (e instanceof PurgeTimeout) {
        // The run goes on under the project lock; its outcome is still reported when it ends (pre-review 4).
        this.d.log({ level: "warn", msg: "teardown-purge-timeout", projectId: p.id, approvalId, code: "teardown-purge-timeout" });
        run.then((r) => this.afterResult(p, approvalId, r), (x) => this.afterError(p, approvalId, grantId, x)).catch(() => undefined);
        return;
      }
      await this.afterError(p, approvalId, grantId, e);
      return;
    }
    await this.afterResult(p, approvalId, result);
  }

  private async afterError(p: TeardownProject, approvalId: string, grantId: string, e: unknown): Promise<void> {
    const stop = teardownStop(e);
    const code = stop ? stop.code : "teardown-purge-failed";
    // Only a fixed code is logged, never an error's text (it may quote a provider body).
    if (stop && stop.code === "not_archived") {
      // Restored while the purge waited for the project lock: KK's newer word, not a stop (pre-review r2 3).
      this.stopped.add(approvalId);
      this.d.log({ level: "info", msg: "teardown-purge-skipped", projectId: p.id, approvalId, code: "not-archived" });
      return;
    }
    if (stop && !stop.retryable) {
      this.stopped.add(approvalId);
      this.d.log({ level: "warn", msg: "teardown-purge-stopped", projectId: p.id, approvalId, code, ...(stop.reason ? { reason: stop.reason } : {}) });
      if (code === "approval_required") {
        // Design note 8 (Codex PR263-r3/r4): first check whether another run of this approval spent the grant (and so
        // owns the stop); only an unused grant makes this a stop of its own.
        this.grantChecks.set(approvalId, { p, code, grantId });
        await this.checkGrants();
        return;
      }
      await this.raiseStopped(p, code, approvalId);
      return;
    }
    // Retryable or unknown. With the grant spent, more deleting needs a new card (the daily run raises it); with the
    // grant unspent, nothing was written and the next daily run tries again.
    this.waitForDaily.add(approvalId);
    const spent = !(await this.d.unspentGrant(approvalId, new Date(this.now())).catch(() => grantId));
    this.d.log({ level: "warn", msg: spent ? "teardown-purge-unfinished" : "teardown-purge-retry", projectId: p.id, approvalId, code, ...(stop?.reason ? { reason: stop.reason } : {}) });
  }

  private async afterResult(p: TeardownProject, approvalId: string, r: PurgeResultLike): Promise<void> {
    if (r.purged) {
      this.d.log({ level: "info", msg: "teardown-purged", projectId: p.id, approvalId });
      return;
    }
    this.stopped.add(approvalId);
    const code = r.report.errors.length ? "scan-error" : r.report.hits.length ? "leftover" : "incomplete";
    this.d.log({ level: "warn", msg: "teardown-purge-stopped", projectId: p.id, approvalId, code });
    await this.raiseStopped(p, code, approvalId);
  }

  /**
   * Design note 8 as amended: each candidate `approval_required` stop is decided by its grant. Used: another run of the
   * same approval spent it and owns the stop, so this one is dropped. Unused (expired or revoked first): a real stop, owed
   * like any other. A failed read keeps the candidate for the next tick: never raised unchecked, never dropped.
   */
  private async checkGrants(): Promise<void> {
    for (const [approvalId, g] of [...this.grantChecks]) {
      let used = false;
      if (!g.unused) {
        try {
          used = await this.d.grantUsed(g.grantId);
        } catch {
          this.d.log({ level: "warn", msg: "teardown-card-failed", projectId: g.p.id, approvalId, code: "grant-unreadable" });
          continue;
        }
      }
      if (this.grantChecks.get(approvalId) !== g) continue;
      if (used) {
        this.grantChecks.delete(approvalId);
        this.d.log({ level: "info", msg: "teardown-purge-skipped", projectId: g.p.id, approvalId, code: "grant-spent-elsewhere" });
        continue;
      }
      // Design note 10 (b5c-2b pre-review r2, medium): a candidate can wait several ticks for its read, so by the time it
      // is decided another approval's stop (possibly a newer one) may be owed. Replacing that entry here would let the
      // order of reads, not the order of approvals, choose the report. So a decided candidate never touches an owed stop
      // of another source: it waits (a grant use is never undone, so it is not read again) until that stop is delivered or
      // dropped, then goes through the raise, which orders it by its source (design notes 6–7, `stop-superseded`).
      const owed = this.stopsOwed.get(g.p.id);
      if (owed && owed.source !== approvalId) {
        if (!g.unused) this.d.log({ level: "info", msg: "teardown-stop-card-held", projectId: g.p.id, approvalId, code: "stop-owed" });
        g.unused = true;
        continue;
      }
      this.grantChecks.delete(approvalId);
      await this.raiseStopped(g.p, g.code, approvalId);
    }
  }

  private async raiseStopped(p: TeardownProject, code: string, source: string): Promise<void> {
    // Design note 4 (Codex PR261-r3): one delivery key per stop, kept for every attempt to deliver its report.
    // Design note 6 (Codex PR261-r5): with it, the stop's cause (the approved purge card whose run stopped), which the
    // raise uses to order this stop against a pending report's.
    // Design note 9 (2) (Codex PR263-r5): an owed stop is replaced only by a stop of another source. A second stop of the
    // same approval keeps the first entry (the first stop of a source wins, as in the raise), so its delivery is never
    // skipped as replaced.
    const owed = this.stopsOwed.get(p.id);
    if (owed && owed.source === source) {
      this.d.log({ level: "info", msg: "teardown-stop-card-skipped", projectId: p.id, approvalId: source, code: "same-source-owed" });
      await this.deliverStops();
      return;
    }
    this.stopsOwed.set(p.id, { p, code, key: randomUUID(), source });
    await this.deliverStops();
  }

  /**
   * M2.5-b5c (DEVOS-255): every owed stop report goes through the guarded raise, bound to the archive the purge ran on.
   * A Restore, a new Archive or a deleted row since then is KK's newer word: the report is dropped (logged), never written
   * for another archive. Any other refusal, or an error, keeps it owed for the next tick. A pending stop report of the
   * project is replaced in the raise's own transaction and named by the new one (`replacePending`).
   */
  private async deliverStops(): Promise<void> {
    // Design note 5 (Codex PR261-r4): deliveries run one at a time, in order, so an older stop's delivery can never
    // finish after a newer stop's and replace its report.
    const run = this.delivering.then(() => this.deliverStopsNow());
    this.delivering = run.catch(() => undefined);
    return run;
  }

  private async deliverStopsNow(): Promise<void> {
    // Design note 5: an entry is acted on only while it is still the project's owed stop (the same object, so the same
    // key). A newer stop replaces the entry; the older one is then skipped, and only its own entry is ever deleted.
    const current = (id: string, o: object) => this.stopsOwed.get(id) === o;
    const done = (id: string, o: object) => {
      if (current(id, o)) this.stopsOwed.delete(id);
    };
    for (const [id, o] of [...this.stopsOwed]) {
      if (!current(id, o)) continue;
      try {
        if (!o.p.archivedAt) {
          done(id, o);
          this.d.log({ level: "info", msg: "teardown-stop-card-skipped", projectId: o.p.id, code: "not_archived" });
          continue;
        }
        const card = purgeStoppedCard(o.p, o.code, await this.d.activeCounts(o.p.id));
        if (!current(id, o)) continue;
        const r = await this.d.raiseLocked(card, { archivedAt: o.p.archivedAt, due: false, replacePending: STOP_REPLACED_REASON, deliveryKey: o.key, stopSource: o.source });
        if ("refused" in r) {
          if (TeardownSweepJob.STOP_GONE.has(r.refused)) {
            done(id, o);
            this.d.log({ level: "info", msg: "teardown-stop-card-skipped", projectId: o.p.id, code: r.refused });
          } else {
            this.d.log({ level: "warn", msg: "teardown-card-failed", projectId: o.p.id, code: r.refused });
          }
          continue;
        }
        done(id, o);
      } catch {
        this.d.log({ level: "warn", msg: "teardown-card-failed", projectId: o.p.id, code: o.code });
      }
    }
  }

  /** 4. Decision (b): the daily purge-due run raises a card; it never deletes. */
  private async duePass(): Promise<void> {
    const due = await this.d.listDue(new Date(this.now()), DUE_PAGE);
    let failed = false;
    for (const p of due) {
      try {
        // M2.5-b5a: never queue behind this process's own running purge (it may run past its limit holding the lock).
        if (!p.archivedAt) continue;
        if (this.purging.has(p.id)) {
          this.d.log({ level: "info", msg: "teardown-purge-card-skipped", projectId: p.id, code: "purge-running" });
          continue;
        }
        if (!(await this.shouldRaise(p))) continue;
        const counts = await this.d.activeCounts(p.id);
        if (this.purging.has(p.id)) continue; // a purge started during the awaits above (Codex PR242-r3 (2))
        // M2.5-b5b-2a-2 design note 3: shouldRaise is only a first filter; the raise's own transaction decides every
        // blocker (an approval or a rejection committed since shouldRaise is seen there). No approval is skipped, as in
        // shouldRaise (b5b-2a-1 pre-review low 1).
        const r = await this.d.raiseLocked(purgeCard(p, counts), { archivedAt: p.archivedAt, due: true, blockers: DAILY_BLOCKERS });
        // An unreadable blocker read fails this tick (as `period-unreadable` does), never a skip.
        if ("refused" in r && r.refused === "blockers-unreadable") throw new Error("blockers-unreadable");
        if ("refused" in r) {
          // Purged, restored, archived again or kept archived since listDue: the locked re-read is the newer word.
          this.d.log({ level: "info", msg: "teardown-purge-card-skipped", projectId: p.id, code: r.refused });
          continue;
        }
        this.d.log({ level: "info", msg: "teardown-purge-card", projectId: p.id, approvalId: r.id });
      } catch {
        failed = true;
        this.d.log({ level: "warn", msg: "teardown-card-failed", projectId: p.id, code: "purge-due" });
      }
    }
    // Codex PR181-r1: any project whose card could not be raised keeps the daily run open, so the next tick tries again
    // (projects already served are not raised twice: a pending card blocks a second one).
    if (failed) throw new Error("teardown-due-partial");
  }

  /**
   * One card per `purge_after` period: none while one is pending, an approved one of this archive still has a usable
   * purge grant (design note 12), KK has rejected one (Keep archived), or a stop card is open; re-raised once after an unanswered (expired)
   * one, then nothing.
   */
  private async shouldRaise(p: TeardownProject): Promise<boolean> {
    if (p.stage !== "archived" || !p.purgeAfter || this.stopsOwed.has(p.id)) return false;
    if ([...this.grantChecks.values()].some((g) => g.p.id === p.id)) return false; // a stop may still be owed
    // β1 (design note 6(b)): with the store wiring every decision below is a store read that chooses exactly its own
    // cards (no page), so retired cards dated ahead or spent approvals can never hide a pending card, a rejection or a
    // queued approval. The memory wiring (one clock, no retirement lists) keeps its own page, read once.
    if (this.d.currentPending && this.d.queuedApprovals && this.d.periodSummary) {
      // The r5 case (Codex PR252-r5): only the current archive's pending card blocks; an earlier archive's pending card
      // does not, and the guarded raise expires it under the lock before raising this archive's card (Codex PR252-r4).
      if ((await this.d.currentPending(p.id)).some((c) => c.projectId === p.id && c.status === "pending")) return false;
      const period = await this.d.periodSummary(p.id, p.purgeAfter);
      if (period.rejected) return false;
      // As on main, every approval of this archive with an unspent grant blocks the daily card, a stopped one included
      // (a restart empties `stopped`, and that approval would then run again beside a new card).
      if ((await this.d.queuedApprovals(p.id, new Date(this.now()))).length) return false;
      if (await this.stopOpen(p.id)) return false;
      return period.expired < MAX_UNANSWERED;
    }
    const since = p.purgeAfter.getTime();
    const cards = (await this.d.cards({ action: PURGE_ACTION, target: target(p.id), limit: CARD_PAGE })).filter((c) => c.projectId === p.id);
    // The r5 case on the page path: an earlier archive's pending card does not block (the guarded raise expires it).
    if (cards.some((c) => c.status === "pending" && raisedThisArchive(c, p))) return false;
    const period = cards.filter((c) => c.createdAt.getTime() >= since && c.decidedBy !== ARCHIVE_RETIRED_BY);
    if (period.some((c) => c.status === "rejected")) return false;
    for (const c of cards.filter((x) => x.status === "approved" && raisedThisArchive(x, p))) {
      if (await this.d.unspentGrant(c.id, new Date(this.now()))) return false;
    }
    if (await this.stopOpen(p.id)) return false;
    // Codex PR253-r4: filtering retired cards after a page lets 50 of them fill it and hide the period's own expiries,
    // so the one-reminder limit is decided by the store's aggregate whenever the wiring has one.
    const expired = this.d.periodSummary
      ? (await this.d.periodSummary(p.id, p.purgeAfter)).expired
      : period.filter((c) => c.status === "expired").length;
    return expired < MAX_UNANSWERED;
  }

  /** An open stop card for this project (one pending card is enough). */
  private async stopOpen(projectId: string): Promise<boolean> {
    return (await this.d.cards({ status: "pending", action: PURGE_STOPPED_ACTION, target: target(projectId), limit: 1 })).length > 0;
  }

  /**
   * M2.5-b3 (DEVOS-246): the pending purge card of the project's current archive, for the panel's link to the inbox.
   * A card from an earlier archive is not shown (approving it would never purge, pre-review 1 of M2.5-b2).
   */
  async pendingCard(p: TeardownProject): Promise<string | null> {
    if (p.stage !== "archived") return null;
    // β1 (pre-review nit): the store wiring names the current archive's card from its own read, no page.
    if (this.d.currentPending) return (await this.d.currentPending(p.id)).find((c) => c.projectId === p.id && c.status === "pending")?.id ?? null;
    const pending = await this.d.cards({ status: "pending", action: PURGE_ACTION, target: target(p.id), limit: CARD_PAGE });
    return pending.find((c) => c.projectId === p.id && raisedThisArchive(c, p))?.id ?? null;
  }

  /**
   * M2.5-b3 decision 2 (DEVOS-246): KK's early ask ("Ask to delete now"). It only raises the same purge card as the
   * daily run; nothing is deleted until KK approves that card with its typed confirmation. A pending card of this
   * archive is returned as is; one from an earlier archive is closed first, by the guarded raise in its own transaction (Codex PR254-r1); an approved card whose grant is still
   * unspent (and whose purge has not stopped for good), or a purge still running, means a purge is already queued. Raised before `purge_after`, a rejected card leaves `purge_after` alone
   * (keepArchivedPass), and the daily run counts only cards raised in its own period, so an early ask never uses up
   * the daily run's raises.
   */
  async askPurge(projectId: string): Promise<{ ok: true; approvalId: string; raised: boolean } | { ok: false; code: string }> {
    const p = await this.d.project(projectId);
    if (!p) return { ok: false, code: "project-not-found" };
    if (p.stage !== "archived" || !p.archivedAt) return { ok: false, code: "not_archived" };
    if (this.d.currentPending && this.d.queuedApprovals) {
      // β1 (design note 6(b)): the current archive's pending card and its queued approvals are store reads with no page,
      // so retired approvals dated ahead never hide a queued one (pre-review low 2 of #254).
      const current = (await this.d.currentPending(p.id)).find((c) => c.projectId === p.id && c.status === "pending");
      if (current) return { ok: true, approvalId: current.id, raised: false };
      if (this.purging.has(p.id)) return { ok: false, code: "purge-already-approved" };
      const ids = await this.d.queuedApprovals(p.id, new Date(this.now()));
      // Design note 4: the store's ids are classified against this process's sets only after the read returned, with no
      // await in between. Pre-review 1: an approval whose purge stopped for good never runs again, so it does not block.
      const live = ids.filter((id) => !this.stopped.has(id));
      if (live.some((id) => !this.waitForDaily.has(id))) return { ok: false, code: "purge-already-approved" };
      if (live.length) return { ok: false, code: "purge-waits-for-daily-run" };
    } else {
      const cards = (await this.d.cards({ action: PURGE_ACTION, target: target(p.id), limit: CARD_PAGE })).filter((c) => c.projectId === p.id);
      const current = cards.find((c) => c.status === "pending" && raisedThisArchive(c, p));
      if (current) return { ok: true, approvalId: current.id, raised: false };
      if (this.purging.has(p.id)) return { ok: false, code: "purge-already-approved" };
      for (const c of cards.filter((x) => x.status === "approved" && raisedThisArchive(x, p))) {
        // Pre-review 1: an approval whose purge stopped for good never runs again, so it does not block a new card.
        if (this.stopped.has(c.id)) continue;
        if (await this.d.unspentGrant(c.id, new Date(this.now()))) {
          return { ok: false, code: this.waitForDaily.has(c.id) ? "purge-waits-for-daily-run" : "purge-already-approved" };
        }
      }
    }
    // Design note 6(a) (Codex PR253-r5): with the clock behind this archive no usable card can be raised. This is a
    // cheap first filter only; the guarded raise decides it under the lock. β3: on the store's clock when wired (the
    // clock that stamps `archived_at` and dates the card), so app-clock skew never refuses an ask the store would take.
    // An unreadable store clock answers `clock-unreadable` (503, ask again later) and writes nothing.
    const clockMs = this.d.storeNow ? await this.d.storeNow().then((t) => t.getTime(), () => Number.NaN) : this.now();
    if (!Number.isFinite(clockMs)) return { ok: false, code: "clock-unreadable" };
    if (clockMs < p.archivedAt.getTime()) return { ok: false, code: "clock-behind-archive" };
    // Codex PR254-r1: an earlier archive's pending card is no longer expired by the ask itself, in a
    // write of its own before the awaits below: the clock could move behind the archive in between, and the guarded
    // raise would then refuse after the card was already gone. The guarded raise expires it in its own transaction,
    // under the lifecycle lock and after its clock check (Codex PR252-r4, design note 5), so a clock refusal leaves it as
    // it was. A blocker refusal (design note 3) comes after that expiry and keeps it: that card could never purge.
    // M2.5-b5a: the card is written only if, under the lifecycle lock, the row is still the archive read above (a purge,
    // a Restore or a new Archive since then refuses it, and nothing is written).
    const counts = await this.d.activeCounts(p.id);
    // Codex PR242-r3 (2): a tick may have started this process's purge during the awaits above; never queue on it.
    if (this.purging.has(p.id)) return { ok: false, code: "purge-already-approved" };
    // Design note 3: an approval that commits after the checks above is seen in the raise's transaction (this process's
    // stopped approvals skipped, the M2.5-b3 rule), so the ask never raises a second card beside it.
    const r = await this.d.raiseLocked(purgeCard(p, counts), { archivedAt: p.archivedAt, due: false, blockers: { skipApprovals: [...this.stopped] } });
    if ("refused" in r) {
      this.d.log({ level: "info", msg: "teardown-purge-ask-refused", projectId: p.id, code: r.refused });
      if (r.refused === "purge-already-approved") return { ok: false, code: "purge-already-approved" };
      // A broken blocker read is an error for KK's ask (503), never "not archived".
      if (r.refused === "blockers-unreadable") throw new Error("blockers-unreadable");
      // Design note 6(a): `clock-behind-archive` is passed on as is; it is not one of PURGE_ASK_STATUS's codes, so the
      // route answers 503 (a temporary problem, ask again later), never 409 not_archived.
      const code = r.refused === "project-not-found" || r.refused === "clock-behind-archive" ? r.refused : "not_archived";
      return { ok: false, code };
    }
    const card = r as { id?: unknown };
    if (typeof card.id !== "string") throw new Error("purge-card-not-raised");
    this.d.log({ level: "info", msg: "teardown-purge-asked", projectId: p.id, approvalId: card.id });
    return { ok: true, approvalId: card.id, raised: true };
  }

  start(): this {
    if (!this.timer) {
      void this.tick();
      this.timer = setInterval(() => void this.tick(), this.d.intervalMs ?? TEARDOWN_TICK_MS);
      this.timer.unref?.();
    }
    return this;
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}

/** The purge's time limit: the promise, or PurgeTimeout after `ms` (the run itself goes on under the project lock). */
export function withLimit<T>(p: Promise<T>, ms: number): Promise<T> {
  let t: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_, reject) => {
    t = setTimeout(() => reject(new PurgeTimeout()), ms);
  });
  p.catch(() => undefined);
  return Promise.race([p, limit]).finally(() => clearTimeout(t));
}
