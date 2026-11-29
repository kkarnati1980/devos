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
import { PROJECT_LOCK_SQL } from "./approvals.js";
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
}): TeardownServices | { off: string } {
  if (!w.mod || !w.td) return { off: "teardown-not-loaded" };
  if (!w.vault) return { off: "teardown-vault-not-configured" };
  const cfg = provisionConfig(w.env);
  if ("off" in cfg) return { off: cfg.off };
  // A route waits at most 10 s for the project lock: a provisioning or purge run holding it answers 409 project-busy.
  const store = new w.td.PrismaTeardownStore(w.db, { databaseUrl: w.databaseUrl, dbTimeoutMs: w.timeoutMs, lockWaitMs: 10_000 });
  const pm = w.mod as unknown as ProvisionTeardownModule;
  const td = w.td;
  const gh = new w.mod.GitHubClient({ token: vaultToken(w.vault as never, "github_token") });
  const cf = new w.mod.CoolifyClient({ origin: cfg.coolifyOrigin, token: vaultToken(w.vault as never, "coolify_api_token") });
  const ops = async (projectId: string) =>
    (await teardownWiring(pm, td, { gh, cf, store, db: w.db, projectId, owner: cfg.owner, timeoutMs: w.timeoutMs, linear: w.linear ?? null })).ops;
  const actions: TeardownActions = {
    archive: async (session, projectId, windowDays) =>
      td.archiveProject(projectId, { store, authorize: kkAuthorizer(w.policy, session, projectId), ops: await ops(projectId), windowDays }) as Promise<{ archivedAt: Date; purgeAfter: Date }>,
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
): Authorize {
  return async (action, resource) => {
    if (action !== "teardown.purge" || resource !== teardownResource(projectId)) return "deny";
    const since = await archivedAt();
    if (!since || cardCreatedAt.getTime() < since.getTime()) return "deny";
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
  raiseLocked(card: unknown, guard: { projectId: string; archivedAt: Date; due: boolean }): Promise<{ id: string } | { refused: string }>;
  expire(ids: readonly string[], reason: string): Promise<string[]>;
}

/**
 * The teardown sweep's three production queries (M2.5-b2), split out of `buildTeardownSweep` so the Postgres test
 * (`test-db/teardown-sweep-queries.test.mjs`, DEVOS-112 follow-up) runs the exact query code against a real database.
 */
const CARD_COLS = `a.id::text AS id, a.status::text AS status, a.action, a.target, a.project_id::text AS "projectId",
  a.created_at AS "createdAt", a.decided_at AS "decidedAt"`;
/** Codex PR249-r3: a store-chosen card row, read strictly (a malformed row is an error, never a skipped card). */
const cardRows = (rows: any[]): PurgeCardLike[] => rows.map((r) => {
  if (typeof r.id !== "string" || typeof r.status !== "string" || typeof r.action !== "string" || typeof r.target !== "string"
    || typeof r.projectId !== "string" || !(r.createdAt instanceof Date) || !(r.decidedAt === null || r.decidedAt instanceof Date)) throw new Error("cards-unreadable");
  return { id: r.id, status: r.status, action: r.action, target: r.target, projectId: r.projectId, createdAt: r.createdAt, decidedAt: r.decidedAt };
});

export function teardownSweepQueries(db: any, timeoutMs: number): Pick<TeardownSweepDeps, "listDue" | "unspentGrant" | "keepArchived" | "keepCandidates" | "approvedCandidates" | "pendingToClose" | "queuedApprovals" | "periodSummary" | "storeNow"> {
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
        where: { approvalId, revokedAt: null, expiresAt: { gt: now }, uses: 0 },
        orderBy: [{ expiresAt: "desc" }, { id: "asc" }],
        take: 5,
        select: { id: true, uses: true, maxUses: true },
      }));
      return rows.find((g) => g.uses === 0 && g.maxUses >= 1)?.id ?? null;
    },
    // M2.5-b5b-2 decision 5 (Codex PR248-r1, r2, r4, r5): the period decided in Postgres over all its cards, no page:
    // raised at or after `since` and not in any `retired` list of this project's Archives (decision 15's exclusion).
    // Design note 2 (Codex PR248-r5): a card's time only admits it; a used-up record excludes it by id, so a rejection
    // that already moved purge_after (its `teardown.keep_archived` row) never blocks a later period.
    periodSummary: async (projectId: string, since: Date) => {
      const rows: { expired: unknown; rejected: unknown }[] = await tx((t: any) => t.$queryRawUnsafe(
        `SELECT count(*) FILTER (WHERE a.status = 'expired')::int AS expired,
                coalesce(bool_or(a.status = 'rejected' AND NOT EXISTS (SELECT 1 FROM audit_event k WHERE k.project_id = a.project_id
                  AND k.action = 'teardown.keep_archived' AND k.details ->> 'approvalId' = a.id::text)), false) AS rejected
           FROM approval a JOIN project p ON p.id = a.project_id
          WHERE a.project_id = $1::uuid AND a.action = 'teardown.purge' AND a.target = $2 AND a.created_at >= $3::timestamptz
            AND a.created_at >= p.archived_at
            AND NOT EXISTS (SELECT 1 FROM audit_event e WHERE e.project_id = a.project_id
              AND e.action = 'teardown.archive_retired_cards' AND e.details -> 'retired' @> jsonb_build_array(a.id::text))
            AND NOT EXISTS (SELECT 1 FROM audit_event u WHERE u.project_id = a.project_id
              AND u.action = 'teardown.keep_archived' AND u.details -> 'usedUp' @> jsonb_build_array(a.id::text))`,
        projectId, `project:${projectId}`, since));
      const expired = Number(rows[0]?.expired), rejected = rows[0]?.rejected;
      // A malformed answer is never read as an empty period (which would allow a raise).
      if (!Number.isSafeInteger(expired) || expired < 0 || typeof rejected !== "boolean") throw new Error("period-unreadable");
      return { expired, rejected };
    },
    // Codex PR249-r2 (design note 2): Keep archived's candidates are chosen here, by the same eligibility keepArchived
    // re-checks under the lock, so used-up or retired rejections never take a page slot. One row per archived project
    // (its oldest eligible rejection), project ids after the cursor, id order, bounded by `limit`.
    keepCandidates: async (afterProjectId: string, limit: number) => {
      const rows: { projectId: unknown; purgeAfter: unknown; approvalId: unknown }[] = await tx((t: any) => t.$queryRawUnsafe(
        `SELECT p.id::text AS "projectId", p.purge_after AS "purgeAfter", c.id::text AS "approvalId"
           FROM project p
           CROSS JOIN LATERAL (SELECT a.id FROM approval a WHERE a.project_id = p.id
              AND a.status = 'rejected' AND a.action = 'teardown.purge' AND a.target = 'project:' || p.id::text
              AND a.created_at >= p.purge_after AND a.created_at >= p.archived_at
              AND NOT EXISTS (SELECT 1 FROM audit_event r WHERE r.project_id = p.id
                AND r.action = 'teardown.archive_retired_cards' AND r.details -> 'retired' @> jsonb_build_array(a.id::text))
              AND NOT EXISTS (SELECT 1 FROM audit_event k WHERE k.project_id = p.id
                AND k.action = 'teardown.keep_archived' AND (k.details ->> 'approvalId' = a.id::text
                  OR k.details -> 'usedUp' @> jsonb_build_array(a.id::text)))
              ORDER BY a.created_at, a.id LIMIT 1) c
          WHERE p.stage = 'archived' AND p.purge_after IS NOT NULL AND p.id > $1::uuid
          ORDER BY p.id LIMIT $2::int`,
        afterProjectId, limit));
      return rows.map((r) => {
        if (typeof r.projectId !== "string" || typeof r.approvalId !== "string" || !(r.purgeAfter instanceof Date)) throw new Error("keep-candidates-unreadable");
        return { projectId: r.projectId, purgeAfter: r.purgeAfter, approvalId: r.approvalId };
      });
    },
    // Codex PR249-r3 (design note 2): the purge executor's approved cards, chosen here by the conditions it acts on.
    approvedCandidates: async (now: Date, skip: readonly string[], limit: number) =>
      cardRows(await tx((t: any) => t.$queryRawUnsafe(
        `SELECT ${CARD_COLS} FROM approval a JOIN project p ON p.id = a.project_id
          WHERE a.status = 'approved' AND a.action = 'teardown.purge' AND a.target = 'project:' || p.id::text
            AND p.stage = 'archived' AND a.created_at >= p.archived_at
            AND NOT EXISTS (SELECT 1 FROM audit_event r WHERE r.project_id = p.id
              AND r.action = 'teardown.archive_retired_cards' AND r.details -> 'retired' @> jsonb_build_array(a.id::text))
            AND EXISTS (SELECT 1 FROM approval_grant g WHERE g.approval_id = a.id AND g.revoked_at IS NULL
              AND g.expires_at > $1::timestamptz AND g.uses = 0 AND g.max_uses >= 1)
            AND NOT (a.id::text = ANY($2::text[]))
          ORDER BY a.created_at DESC, a.id DESC LIMIT $3::int`,
        now, [...skip], limit))),
    // Codex PR252-r2 (design note 4): every queued approval of this project's current archive, ids only, no LIMIT (one
    // archive's own cards); the same conditions as the executor's read, so a retired card never stands in for one.
    queuedApprovals: async (projectId: string, now: Date) => {
      const rows: { id: unknown }[] = await tx((t: any) => t.$queryRawUnsafe(
        `SELECT a.id::text AS id FROM approval a JOIN project p ON p.id = a.project_id
          WHERE a.project_id = $1::uuid AND a.status = 'approved' AND a.action = 'teardown.purge' AND a.target = 'project:' || p.id::text
            AND p.stage = 'archived' AND a.created_at >= p.archived_at
            AND NOT EXISTS (SELECT 1 FROM audit_event r WHERE r.project_id = p.id
              AND r.action = 'teardown.archive_retired_cards' AND r.details -> 'retired' @> jsonb_build_array(a.id::text))
            AND EXISTS (SELECT 1 FROM approval_grant g WHERE g.approval_id = a.id AND g.revoked_at IS NULL
              AND g.expires_at > $2::timestamptz AND g.uses = 0 AND g.max_uses >= 1)
          ORDER BY a.created_at DESC, a.id DESC`,
        projectId, now));
      return rows.map((r) => {
        if (typeof r.id !== "string" || r.id === "") throw new Error("queued-approvals-unreadable");
        return r.id;
      });
    },
    // Codex PR249-r3 (design note 2): pending purge cards to close (project restored, or unanswered past the cutoff).
    pendingToClose: async (cutoff: Date, limit: number) =>
      cardRows(await tx((t: any) => t.$queryRawUnsafe(
        `SELECT ${CARD_COLS} FROM approval a LEFT JOIN project p ON p.id = a.project_id
          WHERE a.status = 'pending' AND a.action = 'teardown.purge' AND a.project_id IS NOT NULL
            AND a.target = 'project:' || a.project_id::text
            AND ((p.id IS NOT NULL AND p.stage <> 'archived') OR a.created_at <= $1::timestamptz)
          ORDER BY a.created_at, a.id LIMIT $2::int`,
        cutoff, limit))),
    // M2.5-b5b-2 decision 6 (Codex PR248-r2): the database clock, which dates guarded purge cards.
    storeNow: async () => {
      const rows: { t: unknown }[] = await tx((t: any) => t.$queryRaw`SELECT clock_timestamp() AS t`);
      const at = rows[0]?.t;
      if (!(at instanceof Date) || !Number.isFinite(at.getTime())) throw new Error("store-clock-unreadable");
      return at;
    },
    // M2.5-b5b decision 3: one statement under the project's lifecycle lock, every comparison on the database clock.
    // It moves purge_after only while the row is archived at `from` and the rejected card belongs to this archive and
    // was raised at or after purge_after (an early ask moves nothing), to the later of purge_after and the database
    // now, plus 30 days. Returns the new purge_after, or null when nothing moved.
    // Decision 14 (Codex PR244-r2): archive membership and single use are also bound by id (Codex PR249-r1: a card
    // a kept period used up, its keep row's `usedUp`, never moves purge_after either), with no time compare
    // across the clock change: a card an Archive retired (its `retired` list) never moves anything, and a card
    // that already moved purge_after once (its `teardown.keep_archived` audit row) never moves it again.
    keepArchived: (projectId: string, from: Date, approvalId: string) =>
      tx(async (t: any) => {
        await t.$queryRaw`SELECT set_config('statement_timeout', ${String(timeoutMs)}, true) AS statement_timeout`;
        await t.$queryRawUnsafe(PROJECT_LOCK_SQL, projectId);
        const rows: { purgeAfter: Date }[] = await t.$queryRaw`
          WITH n AS (SELECT date_trunc('milliseconds', clock_timestamp()) AS t)
          UPDATE project SET purge_after = greatest(project.purge_after, n.t) + (${KEEP_ARCHIVED_MS}::bigint * interval '1 millisecond'), updated_at = n.t
          FROM n
          WHERE project.id = ${projectId}::uuid AND project.stage = 'archived' AND project.purge_after = ${from}::timestamptz
            AND EXISTS (SELECT 1 FROM approval a WHERE a.id = ${approvalId}::uuid AND a.project_id = project.id
              AND a.status = 'rejected' AND a.action = 'teardown.purge' AND a.target = 'project:' || project.id::text
              AND a.created_at >= project.purge_after AND a.created_at >= project.archived_at
              AND NOT EXISTS (SELECT 1 FROM audit_event r WHERE r.project_id = project.id
                AND r.action = 'teardown.archive_retired_cards' AND r.details -> 'retired' @> jsonb_build_array(a.id::text))
              AND NOT EXISTS (SELECT 1 FROM audit_event k WHERE k.project_id = project.id
                AND k.action = 'teardown.keep_archived' AND (k.details ->> 'approvalId' = a.id::text
                  OR k.details -> 'usedUp' @> jsonb_build_array(a.id::text))))
          RETURNING project.purge_after AS "purgeAfter"`;
        const to = rows[0]?.purgeAfter;
        if (!(to instanceof Date)) return null;
        // Design note 2 (pre-review medium): every purge card the closed period admitted (raised at or after its
        // `purge_after`) is used up with it, by id, so none is admitted again to the new period however it sorts.
        const used: { id: string }[] = await t.$queryRawUnsafe(
          `SELECT a.id::text AS id FROM approval a WHERE a.project_id = $1::uuid AND a.action = 'teardown.purge'
             AND a.target = $2 AND a.created_at >= $3::timestamptz ORDER BY a.id`, projectId, `project:${projectId}`, from);
        await t.auditEvent.create({ data: { actor: "system", action: "teardown.keep_archived", summary: "Kept archived another 30 days (purge card rejected)", projectId, details: { approvalId, purgeAfter: to.toISOString(), usedUp: used.map((r) => r.id) } } });
        return to;
      }),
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
  return new TeardownSweepJob({
    // M2.5-b5b decision 1: the app-clock cutoff only picks candidates. The guarded raise re-checks the due date on the
    // database clock under the lock, so a clock ahead of Postgres gets `not-due` and one behind waits a day; neither
    // can raise a card that is not due.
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
    raiseLocked: (card, g) => cards.raiseLocked(card, { projectId: card.projectId, archivedAt: g.archivedAt, due: g.due }),
    expire: (ids, reason) => cards.expire(ids, reason),
    unspentGrant: q.unspentGrant,
    purge: async (projectId, grantId, cardCreatedAt) => {
      const wiring = await teardownWiring(pm, td, { gh, cf, store, db: w.db, projectId, owner: cfg.owner, timeoutMs: w.timeoutMs, linear: w.linear ?? null });
      const authorize = purgeCardAuthorizer(w.policy, projectId, grantId, cardCreatedAt, async () => (await store.project(projectId))?.archivedAt ?? null);
      return td.purgeProject(projectId, { store, authorize, ops: wiring.ops, scanners: wiring.scanners, preflight: wiring.preflight });
    },
    keepArchived: q.keepArchived,
    keepCandidates: q.keepCandidates,
    approvedCandidates: q.approvedCandidates,
    pendingToClose: q.pendingToClose,
    queuedApprovals: q.queuedApprovals,
    periodSummary: q.periodSummary,
    storeNow: q.storeNow,
    log: w.log,
  });
}
