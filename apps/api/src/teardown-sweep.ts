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

export const PURGE_ACTION = "teardown.purge";
/** Not a purge action (isPurgeAction would make it gate 5): a report card only. */
export const PURGE_STOPPED_ACTION = "teardown.stop-report";
export const TEARDOWN_TICK_MS = 5 * 60_000;
/** Decision 1 (M2.5-a3b pre-review 1: about 5 minutes for two applications, doubled). */
export const PURGE_TIME_LIMIT_MS = 10 * 60_000;
export const KEEP_ARCHIVED_MS = 30 * 86_400_000;
/** The daily purge-due run: 03:10 IST (UTC+5:30, no daylight saving) = 21:40 UTC the day before. */
export const PURGE_DUE_MINUTE_IST = 3 * 60 + 10;
/** Cards read per pass and projects per daily run (bounded reads, ADR-0011 §9). */
export const CARD_PAGE = 50;
/** Codex PR249-r2: the most candidate pages one Keep archived pass reads; the next tick continues from its cursor. */
export const KEEP_PAGES = 20;
const NO_PROJECT = "00000000-0000-0000-0000-000000000000";
export const DUE_PAGE = 100;
/** Decision 1: the card is raised once, then re-raised once after an unanswered one; then nothing happens. */
export const MAX_UNANSWERED = 2;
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
}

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
  /** `Approvals.raiseCard` (dedupes against a pending twin with the same gate, action and target). */
  raise(card: ReturnType<typeof purgeCard> | ReturnType<typeof purgeStoppedCard>): Promise<unknown>;
  /**
   * M2.5-b5a (DEVOS-255): `Approvals.raiseGuardedCard`. The purge card is raised in one transaction that holds the
   * project's lifecycle lock and re-reads the row: only while it is still the archive `archivedAt` names and (with
   * `due`) its purge date has passed at the app clock that dates the card. A refusal writes nothing and comes back as its code.
   */
  raiseLocked(card: ReturnType<typeof purgeCard>, guard: { archivedAt: Date; due: boolean }): Promise<{ id: string } | { refused: string }>;
  /** `Approvals.expireCardsById`. */
  expire(ids: readonly string[], reason: string): Promise<string[]>;
  /**
   * The card's own grant when it is unrevoked, unexpired and still unspent (`uses = 0`); read-only. One purge attempt
   * per approval: the purge's single policy check, before any provider call, spends a use.
   */
  unspentGrant(approvalId: string, now: Date): Promise<string | null>;
  /**
   * Purge under the card's grant (teardownWiring + purgeProject); throws `TeardownError` on a stop. Its authorizer
   * allows only when M1.7 actually used this grant (so the attempt spends it, whatever the policy mode or rules) and,
   * re-read under the project lock, the card is not older than the project's `archived_at`.
   */
  purge(projectId: string, grantId: string, cardCreatedAt: Date): Promise<PurgeResultLike>;
  /**
   * M2.5-b5b decision 3: under the lifecycle lock, `purge_after` from `from` to the later of `from` and the store's
   * now, plus 30 days, only while the project is archived at `from` and the rejected card `approvalId` was raised in
   * this archive at or after `purge_after`. The new `purge_after`, or null when nothing moved.
   */
  keepArchived(projectId: string, from: Date, approvalId: string): Promise<Date | null>;
  /**
   * M2.5-b5b-2a design note 2 (Codex PR249-r2): Keep archived's candidates, chosen in the store. One row per archived
   * project with id after `afterProjectId`, in id order, at most `limit`: the project's `purge_after` and its oldest
   * rejected purge card that `keepArchived` would still accept (raised in this archive at or after `purge_after`, not
   * retired by an Archive, not named by any keep row's `approvalId` or `usedUp`). No number of used-up or retired
   * rejections can keep an eligible one off the page. Absent (the memory wiring): the sweep reads its own card page.
   */
  keepCandidates?(afterProjectId: string, limit: number): Promise<{ projectId: string; purgeAfter: Date; approvalId: string }[]>;
  /**
   * Codex PR249-r3 (design note 2): the approved purge cards the purge executor may act on, chosen in the store and
   * newest first, at most `limit`: on their own project's target, raised in its current archive (`created_at >=
   * archived_at`, project archived), not retired by an Archive, with an unrevoked, unexpired, unspent (`uses = 0`)
   * grant at `now`, and not in `skip` (this process's waiting or stopped approvals). Spent, revoked or retired cards
   * never take a page slot. Absent (the memory wiring): the sweep reads its own card page.
   */
  approvedCandidates?(now: Date, skip: readonly string[], limit: number): Promise<PurgeCardLike[]>;
  /**
   * Codex PR249-r3 (design note 2): pending purge cards the sweep must close, chosen in the store, oldest first, at
   * most `limit`: on their own project's target and either the project is no longer archived or the card was raised
   * at or before `cutoff`. Each one is expired, so the set drains and no number of open cards hides one. Absent
   * (the memory wiring): the sweep reads its own card page.
   */
  pendingToClose?(cutoff: Date, limit: number): Promise<PurgeCardLike[]>;
  /**
   * Codex PR252-r2 (design note 4): the ids of this project's queued approvals, chosen in the store with no `LIMIT`:
   * approved purge cards on its own target, raised in its current archive, not retired by an Archive, with an
   * unrevoked, unexpired, unspent grant at `now`. Bounded by one archive's own cards. The caller classifies the ids
   * against its in-memory sets only after this returns. Absent (the memory wiring): the sweep reads its card page.
   */
  queuedApprovals?(projectId: string, now: Date): Promise<string[]>;
  /**
   * M2.5-b5b-2 decision 5 (Codex PR248-r1, r2, r4): the current `purge_after` period of this project's purge cards,
   * decided in the store over the whole period (no page): how many expired unanswered and whether any was rejected,
   * counting only cards raised at or after `since` and never a card an Archive retired (by id, however its
   * `created_at` sorts), and never a rejection that Keep archived already used (its `teardown.keep_archived` row,
   * design note 2, Codex PR248-r5). Aggregating in the store means no number of other cards (retired, or spent approved ones)
   * can hide an expiry or a rejection. Absent (the memory wiring keeps no retirement list): the sweep reads its own
   * page by `created_at`, as before.
   */
  periodSummary?(projectId: string, since: Date): Promise<{ expired: number; rejected: boolean }>;
  /**
   * M2.5-b5b-2 decision 6 (Codex PR248-r2): the store's own clock (Postgres `clock_timestamp()`), the clock that dates
   * guarded cards, for the 7-day unanswered cutoff. Absent (memory wiring): the job's clock.
   */
  storeNow?(): Promise<Date>;
  log(e: { level: "info" | "warn"; msg: string; projectId?: string; code?: string; approvalId?: string }): void;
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
  "scan-error": "after deleting, the leftover check could not reach every provider",
};

/**
 * Decision (c): the plain-language card for a non-retryable stop or a scan with hits. Every word is fixed here: only
 * the slug, a fixed reason for the code and the per-provider counts go in, never a provider message.
 */
export function purgeStoppedCard(p: { id: string; slug: string }, code: string, counts: Record<string, number>) {
  const slug = safeSlug(p.slug);
  const why = STOP_WORDS[code] ?? "it stopped with an error it cannot retry";
  return {
    gate: "decision" as const,
    action: PURGE_STOPPED_ACTION,
    target: target(p.id),
    reason:
      `Deleting project ${slug} stopped: ${why}. The project stays archived. ` +
      `Still recorded (by provider): ${countsText(counts)}.`,
    consequence:
      `Nothing more is deleted until you approve a new purge card for ${slug}. ` +
      `Ask Claude to look at the project's teardown report and fix the cause first. Approving or rejecting this card changes nothing.`,
    projectId: p.id,
  };
}

/** The fields of `@devos/teardown`'s TeardownError the job reads. */
const teardownStop = (e: unknown): { code: string; retryable: boolean } | null => {
  const x = e as { name?: unknown; code?: unknown; retryable?: unknown } | null;
  return x && x.name === "TeardownError" && typeof x.code === "string" ? { code: x.code, retryable: x.retryable === true } : null;
};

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
  /** Codex PR249-r2: where the next Keep archived pass continues, by project id (bounded pages per tick). */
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
  private readonly stopsOwed = new Map<string, { p: TeardownProject; code: string }>();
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
      await this.deliverStops();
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
    const restored: string[] = [];
    const unanswered: string[] = [];
    // M2.5-b5b-2 decision 6 (Codex PR248-r2, r3): a card's `created_at` may be on either clock (a guarded card on the
    // store's, a card from before the upgrade on the app's), so a card expires only once it is 7 days old on both:
    // the cutoff is the earlier of the two clocks' now. Skew can only delay an expiry, never bring it forward.
    const cutoff = Math.min(this.now(), this.d.storeNow ? (await this.d.storeNow()).getTime() : this.now()) - PURGE_CARD_WINDOW_MS;
    if (!Number.isFinite(cutoff)) throw new Error("store-clock-unreadable");
    // Codex PR249-r3 (design note 2): with the store wiring only cards to close are read, so none is crowded out.
    const pending = this.d.pendingToClose
      ? await this.d.pendingToClose(new Date(cutoff), CARD_PAGE)
      : await this.d.cards({ status: "pending", action: PURGE_ACTION, limit: CARD_PAGE });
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
      // M2.5-b5b decision 3: the read above only picks candidates; the store re-checks the card, the archive and
      // `from` under the lifecycle lock on the database clock, and computes the new date there.
      // Pre-review low 1: Keep archived now waits on the lifecycle lock, so a project this job is purging is skipped
      // and one project's lock-wait timeout fails only its own card (retried next tick), never the rest of the pass.
      if (this.purging.has(p.id)) continue;
      let moved: Date | null = null;
      try {
        moved = await this.d.keepArchived(p.id, p.purgeAfter, c.id);
      } catch {
        this.d.log({ level: "warn", msg: "teardown-keep-archived-failed", projectId: p.id, approvalId: c.id });
        continue;
      }
      if (moved) {
        this.d.log({ level: "info", msg: "teardown-keep-archived", projectId: p.id, approvalId: c.id });
      }
    }
  }

  /**
   * Codex PR249-r2 (design note 2): every Keep archived decision reads only eligible cards, chosen in the store, one per
   * project, in project-id pages. A short page means every project was seen, so the cursor starts over; otherwise the
   * next tick continues after the last project id, so the pass stays bounded and still reaches every project.
   */
  private async keepCandidatesPass(read: NonNullable<TeardownSweepDeps["keepCandidates"]>): Promise<void> {
    for (let page = 0; page < KEEP_PAGES; page++) {
      const rows = await read(this.keepCursor, CARD_PAGE);
      for (const r of rows) {
        this.keepCursor = r.projectId;
        if (this.purging.has(r.projectId)) continue;
        try {
          if (await this.d.keepArchived(r.projectId, r.purgeAfter, r.approvalId)) {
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
    // Codex PR249-r3 (design note 2): with the store wiring only actionable approved cards are read (unspent grant,
    // this archive, not retired, not waiting or stopped here), so retired or spent cards never fill the page.
    const approved = this.d.approvedCandidates
      ? await this.d.approvedCandidates(new Date(this.now()), [...this.waitForDaily, ...this.stopped], CARD_PAGE)
      : await this.d.cards({ status: "approved", action: PURGE_ACTION, limit: CARD_PAGE });
    const seen = new Set<string>();
    for (const c of approved) {
      const pid = c.projectId;
      if (!pid || c.target !== target(pid) || seen.has(pid) || this.waitForDaily.has(c.id) || this.stopped.has(c.id)) continue;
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
      this.d.log({ level: "warn", msg: "teardown-purge-stopped", projectId: p.id, approvalId, code });
      await this.raiseStopped(p, code);
      return;
    }
    // Retryable or unknown. With the grant spent, more deleting needs a new card (the daily run raises it); with the
    // grant unspent, nothing was written and the next daily run tries again.
    this.waitForDaily.add(approvalId);
    const spent = !(await this.d.unspentGrant(approvalId, new Date(this.now())).catch(() => grantId));
    this.d.log({ level: "warn", msg: spent ? "teardown-purge-unfinished" : "teardown-purge-retry", projectId: p.id, approvalId, code });
  }

  private async afterResult(p: TeardownProject, approvalId: string, r: PurgeResultLike): Promise<void> {
    if (r.purged) {
      this.d.log({ level: "info", msg: "teardown-purged", projectId: p.id, approvalId });
      return;
    }
    this.stopped.add(approvalId);
    const code = r.report.errors.length ? "scan-error" : r.report.hits.length ? "leftover" : "incomplete";
    this.d.log({ level: "warn", msg: "teardown-purge-stopped", projectId: p.id, approvalId, code });
    await this.raiseStopped(p, code);
  }

  private async raiseStopped(p: TeardownProject, code: string): Promise<void> {
    this.stopsOwed.set(p.id, { p, code });
    await this.deliverStops();
  }

  private async deliverStops(): Promise<void> {
    for (const [id, o] of this.stopsOwed) {
      try {
        await this.d.raise(purgeStoppedCard(o.p, o.code, await this.d.activeCounts(o.p.id)));
        this.stopsOwed.delete(id);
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
        const r = await this.d.raiseLocked(purgeCard(p, counts), { archivedAt: p.archivedAt, due: true });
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
   * One card per `purge_after` period: none while one is pending, an approved one of this archive still has an unspent
   * grant, KK has rejected one (Keep archived), or a stop card is open; re-raised once after an unanswered (expired)
   * one, then nothing.
   */
  private async shouldRaise(p: TeardownProject): Promise<boolean> {
    if (p.stage !== "archived" || !p.purgeAfter || this.stopsOwed.has(p.id)) return false;
    const since = p.purgeAfter.getTime();
    // Codex PR252-r2 (design note 4): in the store wiring each decision reads only what it decides on (pending cards by
    // status, queued approvals by the store's own query), never one mixed page that retired cards dated ahead could fill.
    const store = !!(this.d.queuedApprovals && this.d.periodSummary);
    const cards = store ? [] : (await this.d.cards({ action: PURGE_ACTION, target: target(p.id), limit: CARD_PAGE })).filter((c) => c.projectId === p.id);
    const open = store ? await this.d.cards({ status: "pending", action: PURGE_ACTION, target: target(p.id), limit: CARD_PAGE }) : cards;
    if (open.some((c) => c.projectId === p.id && c.status === "pending")) return false;
    // M2.5-b5b-2 decision 5 (Codex PR248-r1, r2): a card an Archive retired is an earlier archive's, by id, so neither
    // its rejection nor its expiry counts in this archive's period, even when an app clock stamped it after
    // `purge_after`; the store decides the period itself, so no other cards can crowd the period's cards off a page.
    // Codex PR248-r4: decided over the whole period in the store (counts, never a page of cards).
    const own = this.d.periodSummary ? [] : cards.filter((c) => c.createdAt.getTime() >= since);
    const period = this.d.periodSummary
      ? await this.d.periodSummary(p.id, p.purgeAfter)
      : { expired: own.filter((c) => c.status === "expired").length, rejected: own.some((c) => c.status === "rejected") };
    if (period.rejected) return false;
    // As on main, every approval of this archive with an unspent grant blocks the daily card, a stopped one included
    // (a restart empties `stopped`, and that approval would then run again beside a new card).
    if (this.d.queuedApprovals) {
      if ((await this.d.queuedApprovals(p.id, new Date(this.now()))).length) return false;
    } else {
      for (const c of cards.filter((x) => x.status === "approved" && raisedThisArchive(x, p))) {
        if (await this.d.unspentGrant(c.id, new Date(this.now()))) return false;
      }
    }
    const stops = await this.d.cards({ status: "pending", action: PURGE_STOPPED_ACTION, target: target(p.id), limit: 1 });
    if (stops.length) return false;
    return period.expired < MAX_UNANSWERED;
  }

  /**
   * M2.5-b3 (DEVOS-246): the pending purge card of the project's current archive, for the panel's link to the inbox.
   * A card from an earlier archive is not shown (approving it would never purge, pre-review 1 of M2.5-b2).
   */
  async pendingCard(p: TeardownProject): Promise<string | null> {
    if (p.stage !== "archived") return null;
    const pending = await this.d.cards({ status: "pending", action: PURGE_ACTION, target: target(p.id), limit: CARD_PAGE });
    return pending.find((c) => c.projectId === p.id && raisedThisArchive(c, p))?.id ?? null;
  }

  /**
   * M2.5-b3 decision 2 (DEVOS-246): KK's early ask ("Ask to delete now"). It only raises the same purge card as the
   * daily run; nothing is deleted until KK approves that card with its typed confirmation. A pending card of this
   * archive is returned as is; one from an earlier archive is closed first; an approved card whose grant is still
   * unspent (and whose purge has not stopped for good), or a purge still running, means a purge is already queued. Raised before `purge_after`, a rejected card leaves `purge_after` alone
   * (keepArchivedPass), and the daily run counts only cards raised in its own period, so an early ask never uses up
   * the daily run's raises.
   */
  async askPurge(projectId: string): Promise<{ ok: true; approvalId: string; raised: boolean } | { ok: false; code: string }> {
    const p = await this.d.project(projectId);
    if (!p) return { ok: false, code: "project-not-found" };
    if (p.stage !== "archived" || !p.archivedAt) return { ok: false, code: "not_archived" };
    // Codex PR252-r2 (design note 4): in the store wiring pending cards are read by status and queued approvals by the
    // store's own query, never from one mixed page that retired cards dated ahead could fill.
    const store = !!this.d.queuedApprovals;
    const cards = store ? [] : (await this.d.cards({ action: PURGE_ACTION, target: target(p.id), limit: CARD_PAGE })).filter((c) => c.projectId === p.id);
    const pending = (store ? await this.d.cards({ status: "pending", action: PURGE_ACTION, target: target(p.id), limit: CARD_PAGE }) : cards)
      .filter((c) => c.projectId === p.id && c.status === "pending");
    const current = pending.find((c) => raisedThisArchive(c, p));
    if (current) return { ok: true, approvalId: current.id, raised: false };
    if (this.purging.has(p.id)) return { ok: false, code: "purge-already-approved" };
    if (this.d.queuedApprovals) {
      const ids = await this.d.queuedApprovals(p.id, new Date(this.now()));
      // Design note 4: the store's ids are classified against this process's sets only now, after the read returned,
      // with no await in between. Pre-review 1: an approval whose purge stopped for good never runs again, so it does
      // not block a new card. Any other queued approval the next tick would run means the purge is already approved;
      // if every one waits for the daily run, the purge waits.
      const live = ids.filter((id) => !this.stopped.has(id));
      if (live.some((id) => !this.waitForDaily.has(id))) return { ok: false, code: "purge-already-approved" };
      if (live.length) return { ok: false, code: "purge-waits-for-daily-run" };
    } else {
      for (const c of cards.filter((x) => x.status === "approved" && raisedThisArchive(x, p))) {
        // Pre-review 1: an approval whose purge stopped for good never runs again, so it does not block a new card.
        if (this.stopped.has(c.id)) continue;
        if (await this.d.unspentGrant(c.id, new Date(this.now()))) {
          return { ok: false, code: this.waitForDaily.has(c.id) ? "purge-waits-for-daily-run" : "purge-already-approved" };
        }
      }
    }
    // Codex PR252-r3: in the store wiring an Archive already expires every earlier archive's pending card in its own
    // transaction (decision 11), so a pending card here belongs to the current archive, whatever its time says against
    // this request's (possibly stale, app-clock) `archivedAt`. Closing it from here could expire KK's valid card after
    // a concurrent Restore and re-Archive, so only the memory wiring, which has no retirement, closes it.
    if (pending.length && !store) await this.d.expire(pending.map((c) => c.id), "purge-card-older-archive");
    // M2.5-b5a: the card is written only if, under the lifecycle lock, the row is still the archive read above (a purge,
    // a Restore or a new Archive since then refuses it, and nothing is written).
    const counts = await this.d.activeCounts(p.id);
    // Codex PR242-r3 (2): a tick may have started this process's purge during the awaits above; never queue on it.
    if (this.purging.has(p.id)) return { ok: false, code: "purge-already-approved" };
    const r = await this.d.raiseLocked(purgeCard(p, counts), { archivedAt: p.archivedAt, due: false });
    if ("refused" in r) {
      this.d.log({ level: "info", msg: "teardown-purge-ask-refused", projectId: p.id, code: r.refused });
      return { ok: false, code: r.refused === "project-not-found" ? "project-not-found" : "not_archived" };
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
