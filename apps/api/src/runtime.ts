// Runtime wiring of the database-backed parts (readiness + policy engine), kept out of main.ts so it is testable.
// Secrets are read by name only and never logged.
import { randomUUID } from "node:crypto";
import { CardBatchQueue } from "@devos/card-batch";
import { CardBatchJob } from "./card-batch-sync.js";
import { PrismaQueueStore, approvalBatchCards, prismaTaskProjects, type PrismaTxLike } from "./card-batch-store.js";
import { PolicyEngine, PrismaPolicyStore, type PrismaLike } from "@devos/policy";
import type { KkSessionRegistry } from "./auth.js";
import { stdoutSink, withTimeout } from "./http.js";
import type { GrantService, ReadinessProbe, SetupServices } from "./routes.js";
import { PrismaSettingsStore, writeAudit } from "./settings.js";
import type { DeadLetterQueue, DeadLetterServices } from "./dead-letters.js";
import { Approvals, ApprovalError, PrismaApprovalStore, gateFromRules, type GateName, type GrantIssuer } from "./approvals.js";
import type { ApprovalRouteServices, GrantSummary } from "./approvals-routes.js";
import type { NotifyServices } from "./notify-routes.js";
import { Notifier, PrismaNotificationStore, parseDashboardUrl } from "./notify.js";
import { parseSmtpConfig } from "./smtp.js";
import { ExpiringRequirementsPipeline, approvalStepBoundMs, type ExpiryLog, type PendingCardLister } from "./requirements-expiry.js";
import { PrismaRequirementsStore } from "./requirements-store.js";
import { PrismaBatchViewStore, type PrismaViewTxLike } from "./card-batch-view.js";
import { PrismaProjectListStore, type PrismaListTxLike, type ProjectListReader } from "./project-list.js";
import { PrismaReviewVerdictStore, type PrismaVerdictTxLike, type ReviewVerdictReader } from "./review-verdicts.js";
import { reanswerSettleMs, type RequirementsServices } from "./requirements.js";
import { RequirementsSyncJob, skipDecidedQuestions, syncIntervalMs, type DecidedCardLister } from "./requirements-sync.js";
import { isProbeProjectRow } from "./provision-probe.js";
import { PrismaVaultStore, Vault, parseVaultKey, parseVaultKeyVersion } from "./vault.js";
import { PrismaIsolationStore } from "./isolation-store.js";
import { PrismaWatchdogStore, RunnerWatchdogJob, type LinearReader } from "./runner-watchdog-runtime.js";
import type { ModelRunner } from "@devos/analyst";
import { ANTHROPIC_KEY_NAME } from "./analyst-adapter.js";
import { buildProvisionSweep, PrismaProvisioningRows, type ProvisionModule, type ProvisionWiring } from "./provision-runtime.js";
import type { ProvisionSweepJob } from "./provision-sweep.js";
import { heldNotice, type SelectionJob } from "./selection-job.js";
import { PrismaSelectionOverrides, type SelectionServices } from "./selection-routes.js";
import { moduleNames } from "./selection-notice.js";
import { REVIEW_SOCKET, buildSelectionJob, type SelectionProvisionModule, type SelectionWiring } from "./selection-runtime.js";
import { PrismaProvisionReader, type ProvisionServices } from "./provision-routes.js";
import type { TeardownServices } from "./teardown-routes.js";
import { buildTeardownServices, buildTeardownSweep, type ProjectRunCancel, type TeardownRuntimeModule, type TeardownSweepCards } from "./teardown-runtime.js";
import type { TeardownSweepJob } from "./teardown-sweep.js";
import { buildLinearLinks, type LinearLinksModule, type LinearLinksService } from "./linear-links.js";
import { buildLinearSync, buildLinearTeardown, linearKeyReader, sharedLinearClient, type LinearSyncJob, type LinearSyncModule, type LinearTeardownModule } from "./linear-sync-runtime.js";
import { AnalystRunSweepJob, PrismaAnalystRunRows, PrismaAnalystRunSweeper, runEngineModelRunner, type AnalystRowsDb, type RunExecutor } from "./analyst-runner.js";

/** The subset of the Prisma client the API needs. */
export interface DbClient extends PrismaLike {
  $transaction<T>(fn: (tx: any) => Promise<T>, options?: { isolationLevel?: string; timeout?: number; maxWait?: number }): Promise<T>;
}

/**
 * Readiness database probe with a bounded database operation (ADR-0011 §9, PR14-r1): the connection
 * wait is bounded by `maxWait`, the transaction by `timeout`, and `SELECT 1` by a transaction-local
 * `statement_timeout`, so a stalled database ends the operation itself, not only the wrapper.
 * The outer `withTimeout` keeps the HTTP answer within the same limit.
 */
export function dbReadiness(db: DbClient, timeoutMs: number): ReadinessProbe {
  return () =>
    withTimeout(
      () =>
        db.$transaction(
          async (t: any) => {
            await t.$queryRaw`SELECT set_config('statement_timeout', ${String(timeoutMs)}, true) AS statement_timeout`;
            await t.$queryRaw`SELECT 1 AS ready`;
          },
          { timeout: timeoutMs, maxWait: timeoutMs },
        ),
      timeoutMs,
      "db-timeout",
    ).then(() => undefined);
}

/**
 * M2.2-d3a (pre-review finding 1): a spec save upserts up to 2 000 requirement rows in one transaction, so it gets
 * its own bound instead of the short outbound timeout; the same 30 s the spec route allows for the body.
 */
export const REQUIREMENTS_TX_MS = 30_000;

export interface Runtime {
  grants: GrantService | null;
  readiness: ReadinessProbe;
  /** M1.4: settings need the database; the vault also needs `DEVOS_VAULT_KEY`. */
  setup: SetupServices;
  /** M1.6: notifications need the database; the bell and email also need their configuration. */
  notify: NotifyServices;
  /** DEVOS-77: the dead-letter view needs `REDIS_URL` (the run queue) and the database (audit). */
  deadLetters: DeadLetterServices;
  /** M2.3-b1: the approvals inbox needs the database and the policy engine. */
  approvals: ApprovalRouteServices;
  /** M2.2-d3a: spec intake needs the database and the approvals core (its cards). */
  requirements: RequirementsServices;
  /** M2.2-d3c1: the periodic `syncApproval` job, present only when spec intake is wired; main.ts starts it. */
  requirementsSync: RequirementsSyncJob | null;
  /** DEVOS-171: closes analyst runs left open past max_seconds + grace (start-up and every 5 min); main.ts starts it. */
  analystSweep: AnalystRunSweepJob | null;
  /** CR-b2d (DEVOS-218): applies decided batch cards and flushes each project's daily batch; main.ts starts it. */
  cardBatch: CardBatchJob | null;
  /** CR-b2d (DEVOS-218): the batched-question queue (rule 6–7 entry point for agents, M3.2). */
  cardBatchQueue: CardBatchQueue | null;
  /** S4-a2b: the stack rows GET /internal/isolation-state reads; null without a database. */
  isolation: PrismaIsolationStore | null;
  /** DEVOS-220: the 30-minute runner watchdog; null without a vault or a Linear loader. main.ts starts it. */
  runnerWatchdog: RunnerWatchdogJob | null;
  /** DEVOS-224 (M2.4-d1): provisions approved projects (start-up and every 60 s); null when off. main.ts starts it. */
  provisionSweep: ProvisionSweepJob | null;
  /** S5-c2-c3-c: makes each project's first selection; null when off (logged `selection-off`). main.ts starts it. */
  selection: SelectionJob | null;
  /** S5-c3-a: KK's override route; no store while the job is off. */
  selectionRoute: SelectionServices;
  /** DEVOS-225 (M2.4-d2): the status and retry routes; null parts → 503 `provision-not-configured`. */
  provision: ProvisionServices;
  /** DEVOS-244 (M2.5-b1): archive/restore routes; null parts → 503 `teardown-not-configured`. */
  teardown: TeardownServices;
  /** DEVOS-245 (M2.5-b2): the purge card and the teardown jobs; null when off (logged `teardown-sweep-off`). */
  teardownSweep: TeardownSweepJob | null;
  /** DEVOS-163 (M2.6-b2b1): the scheduled Linear sync; null when off (logged `linear-sync-off`). main.ts starts it. */
  linearSync: LinearSyncJob | null;
  /** DEVOS-248 (M2.6-b2b3): the "Open in Linear" links; null when the sync is off (the route answers `enabled: false`). */
  linearLinks: LinearLinksService | null;
  /** DEVOS-278 (M1.3-c): the dashboard home's project list; null without a database (503 `project-list-not-configured`). */
  projectList: ProjectListReader | null;
  /** DEVOS-286 (M3.4-b): the review badge's verdict reader; null without a database (503 `review-verdicts-not-configured`). */
  reviewVerdicts: ReviewVerdictReader | null;
}

const notReady = (code: string): ReadinessProbe => async () => {
  throw new Error(code);
};

/**
 * Builds readiness and the grant service from the environment. Both `DATABASE_URL` and
 * `DEVOS_POLICY_HMAC_KEY` are required configuration (M1.2): if either is missing, grants are
 * disabled AND `/ready` is 503, so a deployment never reports ready while approvals cannot work.
 */
export async function buildRuntime(
  env: NodeJS.ProcessEnv,
  opts: {
    outboundTimeoutMs: number;
    kkSessions: KkSessionRegistry;
    loadDb: (url: string) => Promise<DbClient>;
    /** DEVOS-77: opens M1.5's RunQueue on `REDIS_URL` (absent → no dead-letter view). */
    loadQueue?: (redisUrl: string) => Promise<DeadLetterQueue>;
    /**
     * M2.2-d3b1: builds M1.5's RunEngine (with the Anthropic adapter) over this database and policy engine for the
     * analyst model pass. Absent → model pass off. main.ts supplies it when `DEVOS_ANALYST_MODEL_PASS=on` (then the setting decides per call, DEVOS-176),
     * importing the run engine at runtime like @devos/db, so the API typechecks on its own. `apiKey` reads the vault.
     */
    loadAnalystEngine?: (db: DbClient, policy: PolicyEngine, apiKey: () => Promise<string | null>) => Promise<RunExecutor>;
    /** DEVOS-220: @devos/linear-sync's LinearClient, imported at runtime like @devos/db; `apiKey` reads the vault. */
    loadLinear?: (apiKey: () => Promise<string>) => Promise<LinearReader>;
    /**
     * DEVOS-224: @devos/provision, S3's apply() and @devos/isolation's hook factory, imported at runtime like
     * @devos/db, so the API typechecks on its own. Absent or failing → the provisioning sweep is off (logged).
     * `standards` (S5-c2-c2-b): the build standard's files; null → only the sweep is off, never the teardown.
     */
    loadProvision?: () => Promise<{ mod: ProvisionModule; apply: ProvisionWiring["apply"]; isolationHook: (o: { store: PrismaIsolationStore }) => ProvisionWiring["afterStack"]; standards: Readonly<Record<string, string>> | null }>;
    /** S5-c2-c3-c: @devos/selector and the run engine, imported at runtime; asked only when the host review service's socket is set. */
    loadSelection?: () => Promise<Pick<SelectionWiring, "selector" | "runEngine">>;
    /** DEVOS-244: @devos/teardown, imported at runtime like @devos/provision. Absent or failing → the archive/restore routes answer 503. */
    loadTeardown?: () => Promise<TeardownRuntimeModule>;
    /** M3.1 AT15: M1.5's PrismaRunStore over this database, imported at runtime. Absent or failing → the archive/restore routes answer 503. */
    loadRunCancel?: (db: DbClient) => Promise<ProjectRunCancel>;
    /** DEVOS-163: @devos/linear-sync for the scheduled sync, imported at runtime. Absent or failing → the sync is off. */
    loadLinearSync?: () => Promise<LinearSyncModule>;
  },
): Promise<Runtime> {
  const databaseUrl = env.DATABASE_URL;
  const hmac = env.DEVOS_POLICY_HMAC_KEY;
  // A malformed vault key stops start-up with a code (never the value), even before the database.
  const vaultKey = parseVaultKey(env.DEVOS_VAULT_KEY);
  const vaultKeyVersion = parseVaultKeyVersion(env.DEVOS_VAULT_KEY_VERSION);
  // M1.6: a malformed SMTP setting or dashboard URL also stops start-up with a code.
  const smtp = parseSmtpConfig(env);
  const dashboardUrl = parseDashboardUrl(env.DEVOS_DASHBOARD_URL);
  const redisUrl = parseRedisUrl(env.REDIS_URL);
  const noSetup: SetupServices = { settings: null, vault: null };
  const noNotify: NotifyServices = { notifier: null };
  const noDead: DeadLetterServices = { queue: null, audit: null };
  const noApprovals: ApprovalRouteServices = { approvals: null, grantsFor: null, revokeGrant: null };
  const noRequirements: RequirementsServices = { pipeline: null, store: null, cards: null };
  const off = { setup: noSetup, notify: noNotify, deadLetters: noDead, approvals: noApprovals, requirements: noRequirements, requirementsSync: null, analystSweep: null, cardBatch: null, cardBatchQueue: null, isolation: null, runnerWatchdog: null, provisionSweep: null, selection: null, selectionRoute: { store: null, modules: new Map() } as SelectionServices, provision: { reader: null, sweep: null }, teardown: { reader: null, actions: null } as TeardownServices, teardownSweep: null, linearSync: null, linearLinks: null, projectList: null, reviewVerdicts: null };
  if (!databaseUrl) return { grants: null, readiness: notReady("database-not-configured"), ...off };
  if (!hmac) return { grants: null, readiness: notReady("policy-not-configured"), ...off };
  const db = await opts.loadDb(databaseUrl);
  const setup: SetupServices = {
    settings: new PrismaSettingsStore(db, opts.outboundTimeoutMs),
    vault: vaultKey ? new Vault(new PrismaVaultStore(db, opts.outboundTimeoutMs), vaultKey, vaultKeyVersion) : null,
  };
  const engine = new PolicyEngine({
    store: new PrismaPolicyStore(db),
    hmacKey: Buffer.from(hmac, "utf8"),
    verifyKkSession: opts.kkSessions.verify,
  });
  const grants = engine as unknown as GrantService;
  const vault = setup.vault;
  const notifier = new Notifier(new PrismaNotificationStore(db, opts.outboundTimeoutMs), {
    // The bell key and SMTP password are vault secrets (entered in the wizard), read at send time.
    secrets: vault
      ? { reveal: (name) => vault.reveal(name), isSet: async (name) => (await vault.list()).some((m) => m.name === name && m.set) }
      : null,
    smtp,
    dashboardUrl,
    timeoutMs: opts.outboundTimeoutMs,
  });
  const t = opts.outboundTimeoutMs;
  const deadLetters: DeadLetterServices =
    redisUrl && opts.loadQueue
      ? {
          queue: await opts.loadQueue(redisUrl),
          // Bounded like every other write (ADR-0011 §9): connection wait and transaction both capped.
          audit: (entry) => db.$transaction((tx: any) => writeAudit(tx, entry), { timeout: t, maxWait: t }),
        }
      : noDead;
  // M2.3-b1: the approvals core over Postgres, the same engine for grants, and M1.6 for the "new card" notice.
  const approvalStore = new PrismaApprovalStore(db, t);
  const approvalsCore = new Approvals({
    store: approvalStore,
    grants: engine as unknown as GrantIssuer,
    notifier,
    verifyKkSession: opts.kkSessions.verify,
    // DEVOS-134: a policy card's gate comes from the matched rules' `constraints.gateName`.
    gateForRules: (ids) => gateForRulesFromDb(db, ids, t),
    // DEVOS-110 decision 3: the probe's fixed grant card is approvable only for the probe's own row.
    isProbeProject: (id) => isProbeProjectRow(db, id, t),
  });
  const approvals: ApprovalRouteServices = {
    approvals: approvalsCore,
    grantsFor: (approvalId) => grantsForApproval(db, approvalId, t),
    revokeGrant: (session, grantId) => engine.revokeGrant(session as Parameters<PolicyEngine["revokeGrant"]>[0], grantId),
  };
  // M2.2-d3b1: the model pass is one M1.5 run per call (role analyst, Sonnet); the engine reserves, meters and records cost.
  const runner: ModelRunner | null = opts.loadAnalystEngine
    ? runEngineModelRunner(
        new PrismaAnalystRunRows(db as unknown as AnalystRowsDb, t),
        // M2.2-d3b2: the Anthropic key is read from the vault by name at call time; no vault → null → assist-failed.
        await opts.loadAnalystEngine(db, engine, async () => (vault ? vault.reveal(ANTHROPIC_KEY_NAME) : null)),
      )
    : null;
  const requirementsStore = new PrismaRequirementsStore(db as ConstructorParameters<typeof PrismaRequirementsStore>[0], Math.max(t, REQUIREMENTS_TX_MS));
  // Codex PR88-r5: one expiry write can wait up to maxWait for a connection and then run up to timeout, so the hold
  // reserves the approvals store's whole step bound (built with `t` above), not its transaction timeout alone.
  const requirements = requirementsServices(requirementsStore, approvalsCore, approvalStore, runner, (e) => stdoutSink({ ts: new Date().toISOString(), ...e }), approvalStepBoundMs(approvalStore),
    // DEVOS-176: the `analyst.model_pass` setting, read before each pass (a change applies without a restart).
    async () => (await setup.settings!.get()).analystModelPass);
  // CR-a3 (DEVOS-199): the pre-flight view asks the vault only whether a secret name is set.
  requirements.vault = vault ? { hasProject: (projectId, name) => vault.hasProject(projectId, name) } : null;
  // CR-b2c (DEVOS-216): the project page's batch cards (read-only, one REPEATABLE READ snapshot).
  requirements.batches = new PrismaBatchViewStore(db as unknown as PrismaViewTxLike, t);
  const requirementsSync = new RequirementsSyncJob(requirements, requirementsStore, (e) => stdoutSink({ ts: new Date().toISOString(), ...e }), syncIntervalMs(env.DEVOS_REQUIREMENTS_SYNC_MS));
  const analystSweep = new AnalystRunSweepJob(new PrismaAnalystRunSweeper(db as unknown as AnalystRowsDb, t), (e) => stdoutSink({ ts: new Date().toISOString(), ...e }));
  // CR-b2d (DEVOS-218): the batched-question queue over Postgres (CR-b2b store; its raise lock is a session lock on
  // its own bounded pg connection, so it spans M2.3's transactions).
  const queueStore = new PrismaQueueStore(db as unknown as PrismaTxLike, { databaseUrl, timeoutMs: t });
  const cardBatchQueue = new CardBatchQueue(queueStore, approvalBatchCards(approvalsCore, prismaTaskProjects(db as unknown as PrismaTxLike, t), queueStore), randomUUID);
  const cardBatch = new CardBatchJob(cardBatchQueue, approvalsCore, (id) => queueStore.projectName(id), queueStore, (e) => stdoutSink({ ts: new Date().toISOString(), ...e }));
  // S4-a2b: the read side of GET /internal/isolation-state (and, in the M2.4-d wiring, the afterStack hook store).
  const isolation = new PrismaIsolationStore(db, t);
  // DEVOS-220: the runner watchdog reads Linear with the H8 key from the vault (by name, at call time) and alerts
  // through M1.6. It only reads Linear. Without a vault or a Linear loader it is off.
  // A Linear client that cannot be loaded turns the watchdog off (logged) and never stops the API (pre-review L2).
  const linear = vault && opts.loadLinear
    ? await opts.loadLinear(linearKeyReader(vault)).catch(() => { stdoutSink({ ts: new Date().toISOString(), level: "warn", msg: "runner-watchdog-linear-load-failed" }); return null; })
    : null;
  const runnerWatchdog = linear
    ? new RunnerWatchdogJob({
        linear,
        store: new PrismaWatchdogStore(db, t),
        notify: (n) => notifier.notify(n),
        log: (e) => stdoutSink({ ts: new Date().toISOString(), ...e }),
      })
    : null;
  // DEVOS-224 (M2.4-d1): the provisioning sweep. Every create goes through this policy engine (never allowAll); the
  // tokens are read from the vault by name at call time. Off, with a logged code, without a loader, a vault or its
  // settings; a load failure never stops the API.
  const log = (e: object) => stdoutSink({ ts: new Date().toISOString(), ...e });
  const loaded = opts.loadProvision ? await opts.loadProvision().catch(() => null) : null;
  const rows = new PrismaProvisioningRows(db, t);
  const sweep = loaded?.standards
    ? buildProvisionSweep({
        mod: loaded.mod,
        apply: loaded.apply,
        afterStack: loaded.isolationHook({ store: isolation }),
        db,
        databaseUrl,
        vault,
        policy: engine as unknown as ProvisionWiring["policy"],
        rows,
        projectFiles: { approvedText: (id) => rows.approvedText(id), standards: loaded.standards },
        raiseCard: (card) => approvalsCore.raiseCard(card),
        log,
        env,
      })
    : { off: loaded ? "provision-standard-files-missing" : opts.loadProvision ? "provision-load-failed" : "provision-not-loaded" };
  const provisionSweep = "off" in sweep ? null : sweep;
  if ("off" in sweep) log({ level: "warn", msg: "provision-sweep-off", code: sweep.off });
  // S5-c2-c3-c: the first selection of each project. It spends money, so it is off until the server sets the socket.
  const selecting = env[REVIEW_SOCKET] ? (opts.loadSelection ? await opts.loadSelection().catch(() => null) : null) : undefined;
  const sj = selecting === undefined ? { off: "selection-socket-not-set" } : !selecting || !loaded?.standards ? { off: "selection-load-failed" }
    : buildSelectionJob({ ...selecting, mod: loaded.mod as unknown as SelectionProvisionModule, db, databaseUrl, timeoutMs: t, vault, policy: engine as unknown as ProvisionWiring["policy"], standards: loaded.standards, notify: (n) => notifier.notify(n), told: (n) => heldNotice(notifier, n), log, env });
  if ("off" in sj) log({ level: selecting === undefined ? "info" : "warn", msg: "selection-off", code: sj.off });
  const selection = "off" in sj ? null : sj;
  const selectionRoute: SelectionServices = {
    store: selection ? new PrismaSelectionOverrides(db, t) : null,
    modules: new Map([...moduleNames(loaded?.standards?.["docs/standards/index.md"] ?? "")].filter(([id]) => id.startsWith("SM-"))),
    redact: selection ? (t) => (loaded!.mod as unknown as SelectionProvisionModule).redactRequirements(t) : null,
    normalize: selection && selecting ? (t) => selecting.selector.oneLine(t) : null,
  };
  // DEVOS-163/247 (M2.6-b2b): @devos/linear-sync, used by the sync job and by every teardown (AT7).
  const lsMod = opts.loadLinearSync ? await opts.loadLinearSync().catch(() => null) : null;
  // DEVOS-97 follow-up: one LinearClient for the sync, the teardown parts and the links, so a rate-limit pause is shared.
  const linearClient = sharedLinearClient({ mod: lsMod as { LinearClient?: unknown } | null, vault, env }) ?? undefined;
  const pe = (loaded?.mod as { ProviderError?: unknown } | undefined)?.ProviderError;
  const lt = buildLinearTeardown({ mod: lsMod as Partial<LinearTeardownModule> | null, db, vault, env, client: linearClient,
    providerError: typeof pe === "function" ? (p, c, m, st) => new (pe as new (...a: unknown[]) => Error)(p, c, m, st) : null });
  if ("off" in lt && lt.off !== "linear-sync-disabled") log({ level: "warn", msg: "linear-teardown-off", code: lt.off });
  const linearTeardown = typeof lt === "function" ? lt : null;
  // DEVOS-244 (M2.5-b1): archive/restore for KK, on the same provider modules and vault as the sweep.
  const td = opts.loadTeardown ? await opts.loadTeardown().catch(() => null) : null;
  const runs = opts.loadRunCancel ? await opts.loadRunCancel(db).catch(() => null) : null;
  const tw = buildTeardownServices({ runs, mod: loaded?.mod ?? null, td, db, databaseUrl, vault, policy: engine as unknown as Parameters<typeof buildTeardownServices>[0]["policy"], env, timeoutMs: t, linear: linearTeardown });
  if ("off" in tw) log({ level: "warn", msg: "teardown-routes-off", code: tw.off });
  const teardown: TeardownServices = "off" in tw ? { reader: null, actions: null } : { ...tw, log };
  // DEVOS-245 (M2.5-b2): purge cards and purges under their grants, on the same modules, vault and approvals core.
  const purgeCards: TeardownSweepCards = {
    list: (f) => approvalsCore.store.list(f as Parameters<typeof approvalsCore.store.list>[0]),
    raise: (card) => approvalsCore.raiseCard(card),
    raiseLocked: (card, guard) => approvalsCore.raiseGuardedCard(card, guard),
    expire: (ids, reason) => approvalsCore.expireCardsById(ids, reason),
  };
  const ts = buildTeardownSweep({ mod: loaded?.mod ?? null, td, db, databaseUrl, vault, policy: engine as unknown as Parameters<typeof buildTeardownSweep>[0]["policy"], cards: purgeCards, env, timeoutMs: t, log, linear: linearTeardown });
  if ("off" in ts) log({ level: "warn", msg: "teardown-sweep-off", code: ts.off });
  const teardownSweep = "off" in ts ? null : ts;
  // DEVOS-246 (M2.5-b3): the panel's purge card link and KK's early ask go through the same job's card rules.
  const teardownRoutes: TeardownServices = { ...teardown, purge: teardownSweep };
  // DEVOS-163 (M2.6-b2b1): the 10-minute Linear sync over active projects; off unless DEVOS_LINEAR_SYNC=on.
  const ls = buildLinearSync({ mod: lsMod, db, vault, env, log, client: linearClient });
  if ("off" in ls) log({ level: ls.off === "linear-sync-disabled" ? "info" : "warn", msg: "linear-sync-off", code: ls.off });
  const linearSync = "off" in ls ? null : ls;
  // DEVOS-248 (M2.6-b2b3): the project page's "Open in Linear" links, read from Linear by stored id; on with the sync.
  const ll = buildLinearLinks({ mod: lsMod as Partial<LinearLinksModule> | null, db, vault, env, client: linearClient });
  if ("off" in ll && ll.off !== "linear-sync-disabled") log({ level: "warn", msg: "linear-links-off", code: ll.off });
  const linearLinks = "off" in ll ? null : ll;
  return { grants, readiness: dbReadiness(db, opts.outboundTimeoutMs), setup, notify: { notifier }, deadLetters, approvals, requirements, requirementsSync, analystSweep, cardBatch, cardBatchQueue, isolation, runnerWatchdog, provisionSweep, selection, selectionRoute,
    provision: { reader: provisionSweep ? new PrismaProvisionReader(db, t) : null, sweep: provisionSweep }, teardown: teardownRoutes, teardownSweep, linearSync, linearLinks,
    projectList: new PrismaProjectListStore(db as unknown as PrismaListTxLike, t),
    reviewVerdicts: new PrismaReviewVerdictStore(db as unknown as PrismaVerdictTxLike, t) };
}

/**
 * M2.2-d3a (contract M2.2, "M2.2-d3a — Behaviour"): the analyst pipeline over Postgres, raising its cards through
 * the M2.3 approvals core (dedupe against a pending twin, the KK notice) and reading decisions from the same store.
 * Question cards block no task (no tasks exist at intake, and the core accepts only task ids). The model pass runs
 * only when a run-backed runner is supplied (M2.2-d3b1); without one, analysis is deterministic only.
 */
export function requirementsServices(
  store: NonNullable<RequirementsServices["store"]>,
  approvals: Pick<Approvals, "raiseCard" | "expireCardsById">,
  cards: { get(id: string): Promise<{ id: string; gate: string; status: string } | null>; comments?(id: string): Promise<{ body: string }[]> } & DecidedCardLister & PendingCardLister,
  runner: ModelRunner | null = null,
  expiryLog?: ExpiryLog,
  /** The longest one expiry write can take, connection wait included (`approvalStepBoundMs`; Codex PR88-r4, PR88-r5, PR88-r6). */
  expireStepMs = 0,
  /** DEVOS-176: the `analyst.model_pass` setting read per call. Absent with a runner → off (pre-review finding 1:
   * a dropped argument must never turn model spend on). */
  modelPassOn?: () => Promise<boolean>,
): RequirementsServices {
  // M2.2-d3c2: after each submission, the superseded version's pending cards and an unlinked requirements card
  // are expired through the M2.3 core (DEVOS-164).
  const pipeline = new ExpiringRequirementsPipeline(
    {
      store,
      raiseRequirementsCard: async (card) => ({ id: (await approvals.raiseCard(card)).id }),
      // M2.2-d3c1: a question KK already approved or rejected in an earlier version is not asked again.
      raiseQuestionCard: skipDecidedQuestions(async (draft, reason) => ({ id: (await approvals.raiseCard({ ...draft.card, reason })).id }), cards),
      runner,
      modelPassOn: modelPassOn ?? (async () => false),
    },
    {
      latestDoc: (id) => store.latestDoc(id),
      cards,
      expire: (ids, reason) => approvals.expireCardsById(ids, reason),
      // The Postgres store holds the project row for the pass (Codex PR88-r1); the in-memory store has no lock.
      serialize: holder(store, expireStepMs),
    },
    expiryLog,
  );
  return {
    pipeline,
    store,
    cards: { get: (id) => cards.get(id), ...(cards.comments ? { comments: (id: string) => cards.comments!(id) } : {}) },
    // Codex PR130-r2: comments are written through the same approvals store, so a comment commits within its step
    // bound; re-answers wait that bound plus a margin (never less than 30 s) before reading one.
    reanswerSettleMs: reanswerSettleMs(expireStepMs),
  };
}

type HeldFn<T> = (assertHeld: () => void) => Promise<T>;
type Held = { withProjectHeld?<T>(projectId: string, fn: HeldFn<T>, stepMs?: number): Promise<T> };
/** The store's project hold, when it has one (PrismaRequirementsStore does). */
function holder(store: object, stepMs: number): (<T>(projectId: string, fn: HeldFn<T>) => Promise<T>) | undefined {
  const s = store as Held;
  return typeof s.withProjectHeld === "function" ? (id, fn) => s.withProjectHeld!(id, fn, stepMs) : undefined;
}

/**
 * M1.7's grant rows for one card, newest first, bounded like every other read (ADR-0011 §9). Codex PR60-r1: the
 * live grants (not revoked, not expired) are read in full, separately from the 20 newest history rows, so a burst
 * of revoked race losers can never push a live grant out of the window the summary and the revoke route see.
 */
export function grantsForApproval(db: DbClient, approvalId: string, timeoutMs: number, now: () => number = Date.now): Promise<GrantSummary[]> {
  const select = { id: true, scopeAction: true, scopeResource: true, projectId: true, sha: true, issuedAt: true, expiresAt: true, maxUses: true, uses: true, revokedAt: true };
  const orderBy = [{ issuedAt: "desc" }, { id: "desc" }];
  return db.$transaction(
    async (tx: any) => {
      await tx.$queryRaw`SELECT set_config('statement_timeout', ${String(timeoutMs)}, true) AS statement_timeout`;
      const live = await tx.approvalGrant.findMany({ where: { approvalId, revokedAt: null, expiresAt: { gt: new Date(now()) } }, orderBy, select });
      const recent = await tx.approvalGrant.findMany({ where: { approvalId }, orderBy, take: 20, select });
      const byId = new Map<string, GrantSummary & { issuedAt: Date }>();
      for (const g of [...live, ...recent]) byId.set(g.id, g);
      return [...byId.values()]
        .sort((a, b) => b.issuedAt.getTime() - a.issuedAt.getTime() || (a.id < b.id ? 1 : -1))
        .map(({ issuedAt: _i, ...g }) => g);
    },
    { timeout: timeoutMs, maxWait: timeoutMs },
  );
}

/**
 * DEVOS-134: reads the matched `policy_rule` rows (id and constraints only) and picks the card's gate with
 * `gateFromRules`. Bounded like every other read (ADR-0011 §9). No ids → no read. More than 100 ids is refused rather
 * than truncated (a dropped rule could weaken the gate); the engine matches far fewer.
 */
export async function gateForRulesFromDb(db: DbClient, ids: readonly string[], timeoutMs: number): Promise<GateName | null> {
  const unique = [...new Set(ids.filter((x) => typeof x === "string" && x.length > 0))];
  if (unique.length === 0) return null;
  if (unique.length > 100) throw new ApprovalError("gate-rules-too-many", 500);
  const rows = await db.$transaction(
    async (tx: any) => {
      await tx.$queryRaw`SELECT set_config('statement_timeout', ${String(timeoutMs)}, true) AS statement_timeout`;
      return tx.policyRule.findMany({ where: { id: { in: unique } }, select: { id: true, constraints: true } });
    },
    { timeout: timeoutMs, maxWait: timeoutMs },
  );
  return gateFromRules(unique, rows as { id: string; constraints: { gateName?: unknown } | null }[]);
}

/** `REDIS_URL`: absent → null (no dead-letter view); anything but redis:// or rediss:// stops start-up. */
export function parseRedisUrl(v: string | undefined): string | null {
  const s = (v ?? "").trim();
  if (!s) return null;
  // Parsed, not pattern-matched (PR36-r1): scheme redis/rediss, a host, and a port that is absent or
  // 1–65535. `redis://redis:bad` and `redis:///` are rejected here, not by the driver at connect time.
  const bad = () => new Error("config-redis-url-invalid");
  if (/\s/.test(s)) throw bad();
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    throw bad();
  }
  if (u.protocol !== "redis:" && u.protocol !== "rediss:") throw bad();
  if (!u.hostname) throw bad();
  if (u.port && !(/^\d{1,5}$/.test(u.port) && Number(u.port) >= 1 && Number(u.port) <= 65535)) throw bad();
  return s;
}
