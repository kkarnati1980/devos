// DEVOS-244 (M2.5-b1, docs/modules/M2.5.md "M2.5-b1 decisions"): the production wiring behind the archive and
// restore routes. Every action is built from teardownWiring (one pinned GitHub and one pinned Coolify client per
// call), PrismaTeardownStore with the provisioning advisory lock, and the M1.7 engine deciding for KK's own session
// (never `allowAll`). Off, with a code, when the modules, the vault or the provisioning settings are missing.
import type { KkSession } from "./auth.js";
import type { LinearTeardownParts } from "./linear-sync-runtime.js";
import { provisionConfig, vaultToken, type ProvisionModule } from "./provision-runtime.js";
import { teardownWiring, type ProvisionTeardownModule, type TeardownModule, type TeardownStoreLike } from "./teardown-wiring.js";
import { PROVISIONER_IDENTITY } from "./provision-runtime.js";
import { teardownResource } from "./teardown-wiring.js";
import { KEEP_ARCHIVED_MS, TeardownSweepJob, type PurgeCardLike, type TeardownSweepDeps } from "./teardown-sweep.js";
import { CURRENT_ARCHIVE_CARD_SQL } from "./provision-probe-purge.js";
import { PROJECT_LOCK_SQL, dbCount, usablePurgeGrantSql, usablePurgeGrantWhere, type PurgeBlockers } from "./approvals.js";
import type { ScanReportLike, TeardownActions, TeardownProjectRow, TeardownReader, TeardownServices } from "./teardown-routes.js";

type Authorize = (action: string, resource: string) => Promise<"allow" | "deny" | "require_approval">;

/** What `@devos/teardown` exports that the routes use (loaded at run time, like @devos/provision). */
export interface TeardownRuntimeModule extends TeardownModule {
  restoreProject(projectId: string, o: Record<string, unknown>): Promise<void>;
  PrismaTeardownStore: new (db: unknown, o: Record<string, unknown>) => TeardownStoreLike & {
    project(id: string): Promise<{ id: string; slug: string; stage: string; archivedAt: Date | null; purgeAfter: Date | null } | null>;
    lastScan(id: string): Promise<ScanReportLike | null>;
    activeResources(id: string): Promise<readonly { provider: string; kind: string }[]>;
  };
}

export interface TeardownPolicy {
  decide(r: { identity: { id: string; type: "kk" }; action: { type: string; resource: string; projectId: string } }): Promise<{ enforcedOutcome: string }>;
}

/** M1.7 for KK's own request: `teardown.archive` / `teardown.restore` on `project:<id>`, as KK's session identity. */
export function kkAuthorizer(policy: TeardownPolicy, session: KkSession, projectId: string): Authorize {
  return async (action, resource) => {
    const d = await policy.decide({ identity: session.identity, action: { type: action, resource, projectId } });
    return d.enforcedOutcome === "allow" ? "allow" : d.enforcedOutcome === "require_approval" ? "require_approval" : "deny";
  };
}

/** Reads behind GET /projects/{id}/teardown; every call bounded (ADR-0011 §9). */
export class PrismaTeardownReader implements TeardownReader {
  constructor(
    private readonly db: any,
    private readonly store: InstanceType<TeardownRuntimeModule["PrismaTeardownStore"]>,
    private readonly timeoutMs: number,
  ) {}

  private tx<T>(fn: (tx: any) => Promise<T>): Promise<T> {
    return this.db.$transaction(fn, { timeout: this.timeoutMs, maxWait: this.timeoutMs });
  }

  private row(p: { id: string; slug: string; stage: unknown; archivedAt: Date | null; purgeAfter: Date | null } | null): TeardownProjectRow | null {
    return p ? { id: p.id, slug: p.slug, stage: String(p.stage), archivedAt: p.archivedAt ?? null, purgeAfter: p.purgeAfter ?? null } : null;
  }

  async project(id: string) {
    return this.row(await this.store.project(id));
  }

  async projectBySlug(slug: string) {
    return this.row(await this.tx((tx) => tx.project.findUnique({ where: { slug }, select: { id: true, slug: true, stage: true, archivedAt: true, purgeAfter: true } })));
  }

  async activeResources(projectId: string): Promise<{ provider: string; kind: string }[]> {
    const rows = (await this.store.activeResources(projectId)) as readonly { provider: unknown; kind: unknown }[];
    return rows.map((r) => ({ provider: String(r.provider), kind: String(r.kind) }));
  }

  lastScan(projectId: string) {
    return this.store.lastScan(projectId);
  }

  async archiveDays(): Promise<number> {
    const s: { archiveDays: number } | null = await this.tx((tx) => tx.appSettings.findFirst({ where: { singleton: true }, select: { archiveDays: true } }));
    return s?.archiveDays ?? 30;
  }
}

/** The part of M1.5's `PrismaRunStore` Archive uses (structural, so the API does not compile against it). */
export interface ProjectRunCancel {
  cancelProjectRuns(projectId: string, why: string): Promise<number>;
}

export function buildTeardownServices(w: {
  mod: ProvisionModule | null;
  td: TeardownRuntimeModule | null;
  db: unknown;
  databaseUrl: string;
  vault: { reveal(name: string): Promise<string | null> } | null;
  policy: TeardownPolicy;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  /** DEVOS-247: the Linear teardown parts (null when the Linear sync is off). */
  linear?: LinearTeardownParts | null;
  /** M3.1 AT15: M1.5's cancel of a project's runs. Null (the run engine did not load) → the routes are off: Archive never leaves runs going unsaid. */
  runs: ProjectRunCancel | null;
}): TeardownServices | { off: string } {
  if (!w.mod || !w.td) return { off: "teardown-not-loaded" };
  if (!w.runs) return { off: "teardown-run-cancel-not-loaded" };
  if (!w.vault) return { off: "teardown-vault-not-configured" };
  const cfg = provisionConfig(w.env);
  if ("off" in cfg) return { off: cfg.off };
  // A route waits at most 10 s for the project lock: a provisioning or purge run holding it answers 409 project-busy.
  const store = new w.td.PrismaTeardownStore(w.db, { databaseUrl: w.databaseUrl, dbTimeoutMs: w.timeoutMs, lockWaitMs: 10_000 });
  const pm = w.mod as unknown as ProvisionTeardownModule;
  const td = w.td;
  const runs = w.runs;
  const gh = new w.mod.GitHubClient({ token: vaultToken(w.vault as never, "github_token") });
  const cf = new w.mod.CoolifyClient({ origin: cfg.coolifyOrigin, token: vaultToken(w.vault as never, "coolify_api_token") });
  const ops = async (projectId: string) =>
    (await teardownWiring(pm, td, { gh, cf, store, db: w.db, projectId, owner: cfg.owner, timeoutMs: w.timeoutMs, linear: w.linear ?? null })).ops;
  const actions: TeardownActions = {
    archive: async (session, projectId, windowDays) =>
      td.archiveProject(projectId, { store, authorize: kkAuthorizer(w.policy, session, projectId), ops: await ops(projectId), windowDays,
        cancelRuns: async (id: string) => { await runs.cancelProjectRuns(id, "project-archived"); } }) as Promise<{ archivedAt: Date; purgeAfter: Date }>,
    restore: async (session, projectId) =>
      td.restoreProject(projectId, { store, authorize: kkAuthorizer(w.policy, session, projectId), ops: await ops(projectId) }),
  };
  return { reader: new PrismaTeardownReader(w.db, store, w.timeoutMs), actions };
}


// DEVOS-245 (M2.5-b2, "M2.5-b2 decisions"): the production wiring of the purge card and the teardown jobs. A purge
// runs only under the grant of an approved purge card (grantAuthorizer: the provisioner identity presenting KK's
// grant to M1.7), on teardownWiring's pinned clients, scanners and preflight list. Every read is bounded.

/**
 * M2.5-b2 rule 4 (pre-review r2 1 and 2): the purge's authorizer. Only `teardown.purge`; refused when the card is older
 * than the project's `archived_at` (re-read when purgeProject asks, which is under the project lock, so a Restore and a
 * new Archive in between are seen); and "allow" only when M1.7 allowed **by using this grant**, so every attempt spends
 * a use whatever the policy mode or rules (an un-gated allow, e.g. observe mode, is "require_approval", never a purge).
 */
export function purgeCardAuthorizer(
  policy: { decide(r: unknown): Promise<{ enforcedOutcome: string; approvalGrantId?: string | null }> },
  projectId: string,
  grantId: string,
  cardCreatedAt: Date,
  archivedAt: () => Promise<Date | null>,
  grantMaxUses: () => Promise<number | null>,
): Authorize {
  return async (action, resource) => {
    if (action !== "teardown.purge" || resource !== teardownResource(projectId)) return "deny";
    const since = await archivedAt();
    if (!since || cardCreatedAt.getTime() < since.getTime()) return "deny";
    // M2.5-b5c-2b design note 11 (Codex PR265-r2): a purge approval is one run. A grant issued before the one-use cap
    // with more uses is never used for a purge: refused before the policy check, so it spends nothing and deletes
    // nothing. `max_uses` never changes after issue, so this read cannot race.
    if ((await grantMaxUses()) !== 1) return "require_approval";
    const d = await policy.decide({ identity: PROVISIONER_IDENTITY, action: { type: action, resource, projectId }, approvalGrantId: grantId });
    if (d.enforcedOutcome === "allow") return d.approvalGrantId === grantId ? "allow" : "require_approval";
    return d.enforcedOutcome === "require_approval" ? "require_approval" : "deny";
  };
}

/** The job waits up to 60 s for the project lock (a provisioning tick or a route may hold it). */
export const PURGE_LOCK_WAIT_MS = 60_000;

export interface TeardownSweepCards {
  list(f: { status?: string; action: string; target?: string; limit: number }): Promise<PurgeCardLike[]>;
  raise(card: unknown): Promise<unknown>;
  /** M2.5-b5a: `Approvals.raiseGuardedCard` (the raise under the project's lifecycle lock). */
  raiseLocked(card: unknown, guard: { projectId: string; archivedAt: Date; due: boolean; blockers?: PurgeBlockers; replacePending?: string; deliveryKey?: string; stopSource?: string }): Promise<{ id: string } | { refused: string }>;
  expire(ids: readonly string[], reason: string): Promise<string[]>;
}

/** A purge card of its own project, on that project's target, joined as `approval a` / `project p`. */
const PURGE_CARD_OF_P = `a.action = 'teardown.purge' AND a.target = 'project:' || p.id::text`;
/**
 * β2 (design note 2): a rejection Keep archived may still act on (card `a` of project `p`): raised in the current
 * `purge_after` period, and never used before, by id (its own keep row's `approvalId`, or listed in a keep row's
 * `usedUp`), so a used rejection never moves `purge_after` twice however its `created_at` sorts.
 */
const KEEP_ELIGIBLE_SQL = `a.created_at >= p.purge_after AND NOT EXISTS (SELECT 1 FROM audit_event k WHERE k.project_id = p.id
  AND k.action = 'teardown.keep_archived' AND (k.details ->> 'approvalId' = a.id::text OR k.details -> 'usedUp' @> jsonb_build_array(a.id::text)))`;

/**
 * The teardown sweep's three production queries (M2.5-b2), split out of `buildTeardownSweep` so the Postgres test
 * (`test-db/teardown-sweep-queries.test.mjs`, DEVOS-112 follow-up) runs the exact query code against a real database.
 */
export function teardownSweepQueries(db: any, timeoutMs: number): Pick<TeardownSweepDeps, "listDue" | "unspentGrant" | "grantUsed" | "keepArchived" | "keepCandidates"> & { grantMaxUses(grantId: string): Promise<number | null> } {
  const tx = <T>(fn: (tx: any) => Promise<T>): Promise<T> => db.$transaction(fn, { timeout: timeoutMs, maxWait: timeoutMs });
  return {
    listDue: (now: Date, limit: number) =>
      tx<any[]>((t) => t.project.findMany({
        where: { stage: "archived", purgeAfter: { lte: now } },
        orderBy: [{ purgeAfter: "asc" }, { id: "asc" }],
        take: limit,
        select: { id: true, slug: true, stage: true, purgeAfter: true, archivedAt: true },
      })).then((rows: any[]) => rows.map((p) => ({ id: p.id, slug: p.slug, stage: String(p.stage), purgeAfter: p.purgeAfter ?? null, archivedAt: p.archivedAt ?? null }))),
    unspentGrant: async (approvalId: string, now: Date) => {
      const rows: { id: string; uses: number; maxUses: number }[] = await tx((t: any) => t.approvalGrant.findMany({
        // Design note 12: the one usable-purge-grant rule (a legacy multi-use grant is never returned).
        where: { approvalId, ...usablePurgeGrantWhere(now) },
        orderBy: [{ expiresAt: "desc" }, { id: "asc" }],
        take: 5,
        select: { id: true, uses: true, maxUses: true },
      }));
      return rows.find((g) => g.uses === 0 && g.maxUses === 1)?.id ?? null;
    },
    // Design note 8: used at all, whatever its expiry or revocation; an unknown id is unused.
    grantUsed: async (grantId: string) => {
      const row: { uses: number } | null = await tx((t: any) => t.approvalGrant.findUnique({ where: { id: grantId }, select: { uses: true } }));
      return Number(row?.uses ?? 0) >= 1;
    },
    // Design note 11 (Codex PR265-r2): the grant's issued use count (fixed at issue); null for an unknown id.
    grantMaxUses: async (grantId: string) => {
      const row: { maxUses: number } | null = await tx((t: any) => t.approvalGrant.findUnique({ where: { id: grantId }, select: { maxUses: true } }));
      return row ? Number(row.maxUses) : null;
    },
    keepArchived: (projectId: string, from: Date, to: Date, approvalId: string) =>
      tx(async (t: any) => {
        // β2 (pre-review low 2): the project's lifecycle lock first, the order every purge-card raise uses, so no card
        // of this project commits between the move and the `usedUp` read below (an INSERT only takes FOR KEY SHARE on
        // the project row, which the UPDATE's row lock does not block).
        await t.$queryRawUnsafe(PROJECT_LOCK_SQL, projectId);
        // β1 (pre-review low 1 of #254, design note 5): the rejected card must be this project's purge card of its
        // current archive, decided in this statement (`CURRENT_ARCHIVE_CARD_SQL`): a rejection an Archive retired, or
        // one raised before this archive, never moves `purge_after`, however its `created_at` sorts. Moving the
        // candidate choice into the store (`keepCandidates`, `usedUp`) is β2.
        // b5b decision 3 (β3): the new date is computed here, under the lock, on the database clock that stamps
        // `purge_after`: `greatest(purge_after, db now) + 30 days`, never earlier than the caller's `to` (so the move
        // can only keep the project archived longer than before), cut to whole milliseconds like every row time.
        const moved: { purgeAfter: unknown }[] = await t.$queryRawUnsafe(
          `UPDATE project p SET purge_after = greatest($3::timestamptz,
                greatest(p.purge_after, date_trunc('milliseconds', clock_timestamp())) + ($5::bigint * interval '1 millisecond')),
              updated_at = date_trunc('milliseconds', clock_timestamp())
            WHERE p.id = $1::uuid AND p.stage = 'archived' AND p.purge_after = $2::timestamptz
              AND EXISTS (SELECT 1 FROM approval a WHERE a.id = $4::uuid AND a.project_id = p.id AND a.status = 'rejected'
                AND ${PURGE_CARD_OF_P} AND ${CURRENT_ARCHIVE_CARD_SQL} AND ${KEEP_ELIGIBLE_SQL})
            RETURNING p.purge_after AS "purgeAfter"`,
          projectId, from, to, approvalId, KEEP_ARCHIVED_MS);
        if (moved.length !== 1) return false;
        const stored = moved[0]!.purgeAfter;
        if (!(stored instanceof Date) || !Number.isFinite(stored.getTime())) throw new Error("keep-archived-unreadable");
        // β2 (design note 2): every purge card the closed period admitted (raised at or after its `purge_after`) is used
        // up with it, by id, so none is admitted again to a later period however it sorts. Read in this transaction,
        // under the lifecycle lock taken above, bounded by one project's purge cards.
        const used: { id: string }[] = await t.$queryRawUnsafe(
          `SELECT a.id::text AS id FROM approval a WHERE a.project_id = $1::uuid AND a.action = 'teardown.purge'
             AND a.target = $2 AND a.created_at >= $3::timestamptz ORDER BY a.id`, projectId, `project:${projectId}`, from);
        await t.auditEvent.create({ data: { actor: "system", action: "teardown.keep_archived", summary: "Kept archived another 30 days (purge card rejected)", projectId, details: { approvalId, purgeAfter: stored.toISOString(), usedUp: used.map((r) => r.id) } } });
        return true;
      }),
    // β2 (design note 2, Codex PR249-r2): Keep archived's candidates, chosen here by the same eligibility keepArchived
    // re-checks, so used-up or retired rejections never take a page slot. One row per archived project (its oldest
    // eligible rejection), project ids after the cursor, id order, bounded by `limit`.
    keepCandidates: async (afterProjectId: string, limit: number) => {
      const rows: any[] = await tx((t: any) => t.$queryRawUnsafe(
        `SELECT p.id::text AS "projectId", p.purge_after AS "purgeAfter", c.id AS "approvalId", c.decided_at AS "decidedAt", c.created_at AS "createdAt"
           FROM project p
           CROSS JOIN LATERAL (SELECT a.id::text AS id, a.decided_at, a.created_at FROM approval a WHERE a.project_id = p.id
              AND a.status = 'rejected' AND ${PURGE_CARD_OF_P} AND ${CURRENT_ARCHIVE_CARD_SQL} AND ${KEEP_ELIGIBLE_SQL}
              ORDER BY a.created_at, a.id LIMIT 1) c
          WHERE p.stage = 'archived' AND p.purge_after IS NOT NULL AND p.id > $1::uuid
          ORDER BY p.id LIMIT $2::int`,
        afterProjectId, limit));
      return rows.map((r) => {
        if (typeof r.projectId !== "string" || typeof r.approvalId !== "string" || !(r.purgeAfter instanceof Date)
          || !(r.createdAt instanceof Date) || !(r.decidedAt === null || r.decidedAt instanceof Date)) throw new Error("keep-candidates-unreadable");
        return { projectId: r.projectId, purgeAfter: r.purgeAfter, approvalId: r.approvalId, decidedAt: r.decidedAt, createdAt: r.createdAt };
      });
    },
  };
}

const CARD_COLS = `a.id::text AS id, a.status::text AS status, a.action, a.target, a.project_id::text AS "projectId",
  a.created_at AS "createdAt", a.decided_at AS "decidedAt"`;
/** Codex PR249-r3: a store-chosen card row, read strictly (a malformed row is an error, never a skipped card). */
const cardRows = (rows: any[]): PurgeCardLike[] => rows.map((r) => {
  if (typeof r.id !== "string" || typeof r.status !== "string" || typeof r.action !== "string" || typeof r.target !== "string"
    || typeof r.projectId !== "string" || !(r.createdAt instanceof Date) || !(r.decidedAt === null || r.decidedAt instanceof Date)) throw new Error("cards-unreadable");
  return { id: r.id, status: r.status, action: r.action, target: r.target, projectId: r.projectId, createdAt: r.createdAt, decidedAt: r.decidedAt };
});
/** A usable purge grant of card `a` at `$n` (design note 12: the same rule as `unspentGrant` and `purgeBlockerIn`). */
const unspentGrantSql = (n: number) => `EXISTS (SELECT 1 FROM approval_grant g WHERE g.approval_id = a.id AND ${usablePurgeGrantSql("g", `$${n}`)})`;

/** M2.5-b5b-2a-1a-α (design note 5): the sweep's purge-card reads, each one chosen in Postgres. */
export interface TeardownCardReads {
  /** The current archive's pending purge cards of one archived project (design note 5), oldest first, no page. */
  currentPending(projectId: string): Promise<PurgeCardLike[]>;
  /** Approved purge cards of archived projects' current archives with an unspent grant at `now`, newest first. */
  approvedCandidates(now: Date, skip: readonly string[], limit: number): Promise<PurgeCardLike[]>;
  /** Design note 4: every queued approval id of one project's current archive, newest first, no LIMIT. */
  queuedApprovals(projectId: string, now: Date): Promise<string[]>;
  /** Pending purge cards to close: the project is no longer archived, or the card is at or before `cutoff`; id order, after `afterId`. */
  pendingToClose(cutoff: Date, limit: number, afterId?: string): Promise<PurgeCardLike[]>;
  /** The period since `since` over all the current archive's cards, used-up ids left out (design note 2). */
  periodSummary(projectId: string, since: Date): Promise<{ expired: number; rejected: boolean }>;
  /** The database clock (M2.5-b5b-2 decision 6). */
  storeNow(): Promise<Date>;
}

/**
 * The reads above, on Postgres. β1 wired all of them but `storeNow` into the sweep (`buildTeardownSweep`, docs/modules/M2.5.md
 * "β1"); dates stay on the app clock until β3, so each read chooses the same cards the page would, minus retired ids
 * and without the page. β3 wires `storeNow` with the clock cut-over.
 */
export function teardownCardReads(db: any, timeoutMs: number): TeardownCardReads {
  const tx = <T>(fn: (tx: any) => Promise<T>): Promise<T> => db.$transaction(fn, { timeout: timeoutMs, maxWait: timeoutMs });
  return {
    currentPending: async (projectId) =>
      cardRows(await tx((t: any) => t.$queryRawUnsafe(
        `SELECT ${CARD_COLS} FROM approval a JOIN project p ON p.id = a.project_id
          WHERE a.project_id = $1::uuid AND a.status = 'pending' AND ${PURGE_CARD_OF_P}
            AND p.stage = 'archived' AND ${CURRENT_ARCHIVE_CARD_SQL}
          ORDER BY a.created_at, a.id`,
        projectId))),
    approvedCandidates: async (now, skip, limit) =>
      cardRows(await tx((t: any) => t.$queryRawUnsafe(
        `SELECT ${CARD_COLS} FROM approval a JOIN project p ON p.id = a.project_id
          WHERE a.status = 'approved' AND ${PURGE_CARD_OF_P} AND p.stage = 'archived' AND ${CURRENT_ARCHIVE_CARD_SQL}
            AND ${unspentGrantSql(1)} AND NOT (a.id::text = ANY($2::text[]))
          ORDER BY a.created_at DESC, a.id DESC LIMIT $3::int`,
        now, [...skip], limit))),
    queuedApprovals: async (projectId, now) => {
      const rows: { id: unknown }[] = await tx((t: any) => t.$queryRawUnsafe(
        `SELECT a.id::text AS id FROM approval a JOIN project p ON p.id = a.project_id
          WHERE a.project_id = $1::uuid AND a.status = 'approved' AND ${PURGE_CARD_OF_P} AND p.stage = 'archived'
            AND ${CURRENT_ARCHIVE_CARD_SQL} AND ${unspentGrantSql(2)}
          ORDER BY a.created_at DESC, a.id DESC`,
        projectId, now));
      return rows.map((r) => {
        if (typeof r.id !== "string" || r.id === "") throw new Error("queued-approvals-unreadable");
        return r.id;
      });
    },
    // Closing is not an archive decision: a restored project's cards and unanswered ones are closed whatever archive
    // they belong to (a pending card of an earlier archive in a still-archived project is expired by the guarded raise).
    // M2.5-b5d-2: an id keyset (`$3`, null for the first page), so the close pass pages through every card to close.
    // Ids, not `created_at`: a JavaScript Date drops the microseconds of a database-clock `created_at`, so a time
    // keyset could read the same row again.
    pendingToClose: async (cutoff, limit, afterId) =>
      cardRows(await tx((t: any) => t.$queryRawUnsafe(
        `SELECT ${CARD_COLS} FROM approval a LEFT JOIN project p ON p.id = a.project_id
          WHERE a.status = 'pending' AND a.action = 'teardown.purge' AND a.project_id IS NOT NULL
            AND a.target = 'project:' || a.project_id::text
            AND ((p.id IS NOT NULL AND p.stage <> 'archived') OR a.created_at <= $1::timestamptz)
            AND ($3::uuid IS NULL OR a.id > $3::uuid)
          ORDER BY a.id LIMIT $2::int`,
        cutoff, limit, afterId ?? null))),
    periodSummary: async (projectId, since) => {
      const rows: { expired: unknown; rejected: unknown }[] = await tx((t: any) => t.$queryRawUnsafe(
        `SELECT count(*) FILTER (WHERE a.status = 'expired')::int AS expired,
                coalesce(bool_or(a.status = 'rejected' AND NOT EXISTS (SELECT 1 FROM audit_event k WHERE k.project_id = a.project_id
                  AND k.action = 'teardown.keep_archived' AND k.details ->> 'approvalId' = a.id::text)), false) AS rejected
           FROM approval a JOIN project p ON p.id = a.project_id
          WHERE a.project_id = $1::uuid AND ${PURGE_CARD_OF_P} AND a.created_at >= $2::timestamptz AND ${CURRENT_ARCHIVE_CARD_SQL}
            AND NOT EXISTS (SELECT 1 FROM audit_event u WHERE u.project_id = a.project_id
              AND u.action = 'teardown.keep_archived' AND u.details -> 'usedUp' @> jsonb_build_array(a.id::text))`,
        projectId, since));
      const expired = dbCount(rows[0]?.expired), rejected = rows[0]?.rejected;
      // A malformed answer is never read as an empty period (which would allow a raise); M2.5-b5d-2: the count by type.
      if (expired === null || typeof rejected !== "boolean") throw new Error("period-unreadable");
      return { expired, rejected };
    },
    storeNow: async () => {
      const rows: { t: unknown }[] = await tx((t: any) => t.$queryRaw`SELECT clock_timestamp() AS t`);
      const at = rows[0]?.t;
      if (!(at instanceof Date) || !Number.isFinite(at.getTime())) throw new Error("store-clock-unreadable");
      return at;
    },
  };
}

export function buildTeardownSweep(w: {
  mod: ProvisionModule | null;
  td: TeardownRuntimeModule | null;
  db: any;
  databaseUrl: string;
  vault: { reveal(name: string): Promise<string | null> } | null;
  policy: { decide(r: unknown): Promise<{ enforcedOutcome: string }> };
  cards: TeardownSweepCards | null;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  log: TeardownSweepDeps["log"];
  /** DEVOS-247: the Linear teardown parts (null when the Linear sync is off). */
  linear?: LinearTeardownParts | null;
}): TeardownSweepJob | { off: string } {
  if (!w.mod || !w.td) return { off: "teardown-not-loaded" };
  if (!w.vault) return { off: "teardown-vault-not-configured" };
  if (!w.cards) return { off: "teardown-approvals-off" };
  const cfg = provisionConfig(w.env);
  if ("off" in cfg) return { off: cfg.off };
  const store = new w.td.PrismaTeardownStore(w.db, { databaseUrl: w.databaseUrl, dbTimeoutMs: w.timeoutMs, lockWaitMs: PURGE_LOCK_WAIT_MS });
  const pm = w.mod as unknown as ProvisionTeardownModule;
  const td = w.td;
  const gh = new w.mod.GitHubClient({ token: vaultToken(w.vault as never, "github_token") });
  const cf = new w.mod.CoolifyClient({ origin: cfg.coolifyOrigin, token: vaultToken(w.vault as never, "coolify_api_token") });
  const cards = w.cards;
  const q = teardownSweepQueries(w.db, w.timeoutMs);
  const reads = teardownCardReads(w.db, w.timeoutMs);
  return new TeardownSweepJob({
    // b5b decision 8 (β3): `listDue` only picks candidates on the app clock; the guarded raise's due check, on the
    // database clock under the lock, is the authority, so skew can delay a daily card by a run, never raise an undue one.
    listDue: q.listDue,
    project: async (id) => {
      const p = await store.project(id);
      return p ? { id: p.id, slug: p.slug, stage: String(p.stage), purgeAfter: p.purgeAfter ?? null, archivedAt: p.archivedAt ?? null } : null;
    },
    activeCounts: async (id) => {
      const out: Record<string, number> = {};
      for (const r of (await store.activeResources(id)) as readonly { provider: unknown }[]) out[String(r.provider)] = (out[String(r.provider)] ?? 0) + 1;
      return out;
    },
    cards: (f) => cards.list(f),
    raise: (card) => cards.raise(card),
    // M2.5-b5c: the stop report comes through here too (`due` false, replacing a pending report, with its key and source).
    raiseLocked: (card: { projectId: string }, g: { archivedAt: Date; due: boolean; blockers?: PurgeBlockers; replacePending?: string; deliveryKey?: string; stopSource?: string }) =>
      cards.raiseLocked(card, { projectId: card.projectId, archivedAt: g.archivedAt, due: g.due, ...(g.blockers ? { blockers: g.blockers } : {}), ...(g.replacePending ? { replacePending: g.replacePending } : {}), ...(g.deliveryKey ? { deliveryKey: g.deliveryKey } : {}), ...(g.stopSource ? { stopSource: g.stopSource } : {}) }),
    expire: (ids, reason) => cards.expire(ids, reason),
    unspentGrant: q.unspentGrant,
    grantUsed: q.grantUsed,
    // β1 (design note 6(b)): every archive decision the sweep makes about a set of cards reads the store's own choice.
    periodSummary: reads.periodSummary,
    currentPending: reads.currentPending,
    queuedApprovals: reads.queuedApprovals,
    approvedCandidates: reads.approvedCandidates,
    pendingToClose: reads.pendingToClose,
    // β3 (b5b-2 decision 6): the database clock, for the 7-day cutoff and the early ask's first clock filter.
    storeNow: reads.storeNow,
    purge: async (projectId, grantId, cardCreatedAt) => {
      const wiring = await teardownWiring(pm, td, { gh, cf, store, db: w.db, projectId, owner: cfg.owner, timeoutMs: w.timeoutMs, linear: w.linear ?? null });
      const authorize = purgeCardAuthorizer(w.policy, projectId, grantId, cardCreatedAt, async () => (await store.project(projectId))?.archivedAt ?? null, () => q.grantMaxUses(grantId));
      return td.purgeProject(projectId, { store, authorize, ops: wiring.ops, scanners: wiring.scanners, preflight: wiring.preflight });
    },
    keepArchived: q.keepArchived,
    keepCandidates: q.keepCandidates,
    log: w.log,
  });
}
