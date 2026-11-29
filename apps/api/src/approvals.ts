// M2.3 decision cards (docs/modules/M2.3.md): ACTION / TARGET / REASON cards, KK-only decisions that issue one
// scoped, expiring, limited-use M1.7 grant, and blocked tasks that wait only on the cards they depend on.
import { createHash } from "node:crypto";
import { CURRENT_ARCHIVE_CARD_SQL, NOT_RETIRED_SQL, probeGrantCard } from "./provision-probe-purge.js";
import { looksSecret, type NoticeInput } from "./notify.js";
import type { KkSession } from "./auth.js";

export const APPROVALS = Symbol("devos:approvals");

export const GATES = ["requirements", "decision", "first_launch", "destructive_or_spend", "purge"] as const;
export type GateName = (typeof GATES)[number];
export type CardStatus = "pending" | "approved" | "rejected" | "expired";
export type TaskState = "blocked" | "ready" | "running" | "done" | "failed" | "deadlocked";

export class ApprovalError extends Error {
  constructor(readonly code: string, readonly status = 400) {
    super(code);
  }
}

export const ACTION_MAX = 200;
export const REASON_MAX = 2000;
export const COMMENT_MAX = 2000;
/** DEVOS-164: most cards one expireCardsById call may name, and the longest expiry reason. */
export const EXPIRE_IDS_MAX = 500;
/**
 * M2.5-b5d-2 (one rule for a kind: Codex PR259-r1 low, #266 pre-review nit): a count or ledger position read from
 * Postgres (`count(*)::int`, `coalesce(max(seq), 0)::int`) is trusted only as a number by type, a safe integer, `>= 0`.
 * `Number()` would turn a null, a boolean or `""` into 0 and pass it. Anything else is null, read as unreadable.
 */
export function dbCount(v: unknown): number | null {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : null;
}
export const EXPIRE_REASON_MAX = 500;
export const DEFAULT_GRANT_HOURS = 24;
export const MAX_GRANT_HOURS = 90 * 24;
export const DEFAULT_CARD_WINDOW_MS = 7 * 24 * 3600 * 1000;

export interface CardInput {
  gate: GateName;
  action: string;
  target: string;
  reason: string;
  costUsd?: string | null;
  consequence?: string | null;
  projectId?: string | null;
}

export interface Card extends Required<CardInput> {
  id: string;
  status: CardStatus;
  decidedAt: Date | null;
  decidedBy: string | null;
  confirmationHash: string | null;
  createdAt: Date;
}

export interface CardComment {
  id: string;
  approvalId: string;
  author: string;
  body: string;
  createdAt: Date;
}

export interface AuditEntry {
  action: string;
  summary: string;
  details: Record<string, unknown>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// C0/C1 controls, Unicode line/paragraph separators and bidi overrides/isolates are refused, so the card KK
// reads is the card that is stored (pre-review finding 9).
const ONE_LINE = /^[^\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]+$/;
const MULTI_LINE = /^[^\u0000-\u0009\u000b-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]*$/;

function text(v: unknown, max: number, multiLine: boolean): string | null {
  if (typeof v !== "string") return null;
  const s = v.trim();
  if (s.length < 1 || s.length > max) return null;
  return (multiLine ? MULTI_LINE : ONE_LINE).test(s) ? s : null;
}

/** BS-A01: validates a card before anything is stored or sent. Returns a code on failure. */
export function parseCard(v: unknown): CardInput | string {
  if (!v || typeof v !== "object" || Array.isArray(v)) return "invalid-input";
  const b = v as Record<string, unknown>;
  const allowed = new Set(["gate", "action", "target", "reason", "costUsd", "consequence", "projectId"]);
  if (Object.keys(b).some((k) => !allowed.has(k))) return "invalid-input";
  if (typeof b.gate !== "string" || !(GATES as readonly string[]).includes(b.gate)) return "invalid-input";
  const action = text(b.action, ACTION_MAX, false);
  const target = text(b.target, ACTION_MAX, false);
  const reason = text(b.reason, REASON_MAX, true);
  if (!action || !target || !reason) return "invalid-input";
  // ADR-0006 "scoped": action and target become the grant's scope, which M1.7 matches with `*` wildcards, so a
  // card may never carry one (pre-review finding 2).
  if (action.includes("*") || target.includes("*")) return "invalid-input";
  let consequence: string | null = null;
  if (b.consequence != null) {
    consequence = text(b.consequence, REASON_MAX, true);
    if (!consequence) return "invalid-input";
  }
  let costUsd: string | null = null;
  if (b.costUsd != null) {
    if (typeof b.costUsd !== "string" || !/^\d{1,6}(\.\d{1,6})?$/.test(b.costUsd)) return "invalid-input";
    costUsd = b.costUsd;
  }
  let projectId: string | null = null;
  if (b.projectId != null) {
    if (typeof b.projectId !== "string" || !UUID.test(b.projectId)) return "invalid-input";
    projectId = b.projectId;
  }
  if ([action, target, reason, consequence ?? ""].some(looksSecret)) return "card-contains-secret";
  // A purge action is always gate 5, whoever raises it, so the typed confirmation cannot be skipped (pre-review r2).
  const gate = isPurgeAction(action) ? "purge" : (b.gate as GateName);
  return { gate, action, target, reason, costUsd, consequence, projectId };
}

/** Gate 5: the hash KK's typed confirmation must match. */
export function purgeConfirmationHash(target: string): string {
  return createHash("sha256").update(`PURGE ${target}`, "utf8").digest("hex");
}

/** `ApprovalStore.list` filter; every field given must match exactly (DEVOS-190 added gate, action, target). */
export interface ListFilter {
  status?: CardStatus;
  projectId?: string;
  gate?: GateName;
  action?: string;
  target?: string;
  cursor?: string;
  limit: number;
}

/**
 * Persistence. Each method is one transaction; `decide` locks the card row so concurrent decisions serialise.
 * Implementations: MemoryApprovalStore (tests) and PrismaApprovalStore (Postgres).
 */
export interface ApprovalStore {
  /** Create the card (or return the pending duplicate), add blockers, set the tasks blocked, audit. */
  raise(input: CardInput, blocks: readonly string[], audit: AuditEntry, now: Date): Promise<{ card: Card; created: boolean }>;
  get(id: string): Promise<Card | null>;
  /**
   * Cards newest first (createdAt, then id), paged by `cursor` (the last card's id). DEVOS-190: `gate`, `action` and
   * `target` narrow the page to exactly matching cards, so the analyst's no-repeat scan reads only its own gate.
   */
  list(filter: ListFilter): Promise<Card[]>;
  blockedTasks(approvalId: string): Promise<{ id: string; title: string; status: TaskState }[]>;
  comments(approvalId: string): Promise<CardComment[]>;
  /**
   * Under a row lock: if the card is pending, set the decision, add the optional comment, audit, and (for an
   * approval) set each task it blocks to ready when no other blocker is pending, rejected or expired.
   * Returns null when the card is missing or no longer pending (nothing changes).
   */
  decide(
    id: string,
    d: { status: "approved" | "rejected"; by: string; at: Date; confirmationHash?: string | null; comment?: string | null },
    audit: AuditEntry,
  ): Promise<Card | null>;
  comment(approvalId: string, author: string, body: string, at: Date): Promise<CardComment | null>;
  /** Pending cards created before `before` become expired (audited); their tasks stay blocked. */
  expire(before: Date, at: Date): Promise<string[]>;
  /**
   * DEVOS-164: each named card that is still pending becomes expired (one audit row each, `reason` in the details);
   * decided or missing cards are left alone, and tasks stay blocked as for age expiry. Waits for (does not skip) a
   * concurrent `decide` on the same row, so a card is either decided or expired, never both. Returns the ids expired.
   */
  expireIds(ids: readonly string[], at: Date, reason: string): Promise<string[]>;
  /**
   * M2.5-b5 decision 51 (Codex PR240-r47): in one transaction, expire `oldId` if it is still pending (as `expireIds`,
   * `reason` in the audit details) and raise `input` (as `raise`, with no blockers). Both commit or neither does, so a
   * pending card is never replaced by nothing when the process stops between the two writes.
   */
  // β3 (b5b-2 decision 7): for `raise` and `supersede`, the Postgres store takes a project purge card's lifecycle lock first
  // and dates the new card by the database clock (ignoring `now`); every other card is dated by `now`.
  supersede(oldId: string, input: CardInput, audit: AuditEntry, now: Date, reason: string): Promise<{ card: Card; created: boolean }>;
  /**
   * M2.5-b5a (DEVOS-255, docs/modules/M2.5.md "M2.5-b5a"): one transaction that takes the project's lifecycle lock,
   * re-reads the project row, and raises the card (as `raise`, no blockers) only if `guardRefusal` passes. The due check
   * and the card's date use one clock: the Postgres store reads the database clock under the lock (M2.5-b5b decision 1,
   * β3) and ignores `now`; the memory store uses `now`. A dropped connection rolls the card back.
   */
  raiseGuarded(input: CardInput, audit: AuditEntry, guard: RaiseGuard, now: Date): Promise<{ card: Card; created: boolean } | { refused: string }>;
  /** One audit_event outside any decision (e.g. a grant that could not be revoked). */
  recordAudit(a: AuditEntry): Promise<void>;
}

/** The M1.7 engine surface M2.3 needs (structural; `@devos/policy` PolicyEngine). */
export interface GrantIssuer {
  issueGrant(
    session: KkSession,
    scope: {
      approvalId?: string | null;
      scopeAction: string;
      scopeResource?: string | null;
      projectId?: string | null;
      sha?: string | null;
      expiresAt: Date;
      maxUses?: number;
    },
  ): Promise<{ id: string; expiresAt: Date; maxUses: number; uses: number }>;
  revokeGrant(session: KkSession, grantId: string): Promise<boolean>;
}

export interface CardNotifier {
  notify(n: NoticeInput): Promise<unknown>;
}

export interface ApproveOptions {
  expiresInHours?: number;
  maxUses?: number;
  sha?: string | null;
  confirmation?: string | null;
}

export function parseApproveOptions(v: unknown): ApproveOptions | string {
  if (v == null) return {};
  if (typeof v !== "object" || Array.isArray(v)) return "invalid-input";
  const b = v as Record<string, unknown>;
  const allowed = new Set(["expiresInHours", "maxUses", "sha", "confirmation"]);
  if (Object.keys(b).some((k) => !allowed.has(k))) return "invalid-input";
  const out: ApproveOptions = {};
  if (b.expiresInHours != null) {
    if (!Number.isInteger(b.expiresInHours) || (b.expiresInHours as number) < 1 || (b.expiresInHours as number) > MAX_GRANT_HOURS) return "invalid-input";
    out.expiresInHours = b.expiresInHours as number;
  }
  if (b.maxUses != null) {
    if (!Number.isInteger(b.maxUses) || (b.maxUses as number) < 1 || (b.maxUses as number) > 100) return "invalid-input";
    out.maxUses = b.maxUses as number;
  }
  if (b.sha != null) {
    if (typeof b.sha !== "string" || !/^[0-9a-f]{40}$/.test(b.sha)) return "invalid-input";
    out.sha = b.sha;
  }
  if (b.confirmation != null) {
    if (typeof b.confirmation !== "string" || b.confirmation.length > ACTION_MAX + 6) return "invalid-input";
    out.confirmation = b.confirmation;
  }
  return out;
}

export interface ApprovalsDeps {
  store: ApprovalStore;
  grants: GrantIssuer;
  notifier: CardNotifier | null;
  /** M1.7 `verifyKkSession`: true only for a session this process minted for KK. */
  verifyKkSession: (s: unknown) => boolean;
  /**
   * Maps the matched M1.7 rule ids of a `require_approval` decision to the card's gate (null = no gate rule).
   * Wired in M2.3-b; without it every policy card is a `decision` card (purge actions excepted, see below).
   */
  gateForRules?: (ruleIds: readonly string[]) => Promise<GateName | null>;
  /**
   * DEVOS-110 (M2.4-d follow-up, decision 3): true only for the AT13 probe's own project row. Without it a
   * `teardown.probe-grant` card can never be approved (no grant is issued).
   */
  isProbeProject?: (projectId: string) => Promise<boolean>;
  now?: () => number;
}

/** DEVOS-110 decision 1: the one card action whose approval issues a fixed grant instead of a card-scoped one. */
export const PROBE_GRANT_CARD_ACTION = "teardown.probe-grant";
/** DEVOS-110 decision 3 (the d3c-2 decision 3 grant): what approving that card issues. Code, never read from the card. */
export const PROBE_GRANT_SCOPE = { scopeAction: "teardown.*", hours: MAX_GRANT_HOURS, maxUses: 30 } as const;

/** The rule fields `gateFromRules` reads (structural; `@devos/policy` PolicyRule). */
export interface GateRuleLike {
  id: string;
  constraints?: { gateName?: unknown } | null;
}

/**
 * DEVOS-134: the gate of a policy card, read from the matched rules' `constraints.gateName`. Names outside GATES are
 * ignored. When matched rules name different gates, the stricter one wins (later in GATES, `purge` strictest), so a
 * second rule can never weaken the card a first one asks for. No named gate → null (the caller uses `decision`).
 */
export function gateFromRules(matchedRuleIds: readonly string[], rules: readonly GateRuleLike[]): GateName | null {
  const ids = new Set(matchedRuleIds);
  let best = -1;
  for (const r of rules) {
    if (!r || !ids.has(r.id)) continue;
    const g = r.constraints?.gateName;
    const i = typeof g === "string" ? (GATES as readonly string[]).indexOf(g) : -1;
    if (i > best) best = i;
  }
  return best < 0 ? null : GATES[best]!;
}

/** M2.5-b5c-2b: a stop report's source is an approved card of this action (the purge whose run stopped). */
export const STOP_SOURCE_ACTION = "teardown.purge";
/** Design note 11 (Codex PR265-r4): the one action whose approval grant is always issued with exactly one use. */
export const ONE_RUN_PURGE_ACTION = "teardown.purge";

/** Actions that destroy data always go through gate 5 (typed confirmation), whatever the rule says. */
export function isPurgeAction(action: string): boolean {
  return /(^|[.:/_-])purge($|[.:/_-])/i.test(action);
}

/** The policy decision shape `cardForDecision` reads (structural; `@devos/policy` PolicyDecision). */
export interface DecisionLike {
  enforcedOutcome: "allow" | "deny" | "require_approval";
  reason: string;
  matchedRuleIds?: readonly string[];
}

export class Approvals {
  private readonly now: () => number;
  constructor(private readonly deps: ApprovalsDeps) {
    this.now = deps.now ?? Date.now;
  }

  get store(): ApprovalStore {
    return this.deps.store;
  }

  private requireKk(session: unknown): string {
    const s = session as KkSession | null;
    if (!this.deps.verifyKkSession(session) || s?.identity?.type !== "kk" || !/^kk:.+/.test(s.identity.id)) {
      throw new ApprovalError("not-kk", 403);
    }
    return s.identity.id;
  }

  /** Raise a card (deduped against a pending twin), block the listed tasks, then notify once. */
  async raiseCard(input: unknown, blocks: readonly string[] = []): Promise<Card> {
    const card = parseCard(input);
    if (typeof card === "string") throw new ApprovalError(card);
    if (blocks.some((t) => typeof t !== "string" || !UUID.test(t))) throw new ApprovalError("invalid-input");
    const audit = { action: "approval.raised", summary: `Decision card: ${card.action}`, details: { gate: card.gate, blocks: blocks.length } };
    const { card: stored, created } = await this.deps.store.raise(card, blocks, audit, new Date(this.now()));
    if (created && this.deps.notifier) {
      // A notification failure never undoes the card; the feed shows the failed delivery (no resend, ADR-0011 §9).
      await this.deps.notifier
        .notify({
          kind: "approval",
          title: stored.action.slice(0, 120),
          body: `${stored.target}\n\n${stored.reason}`.slice(0, 2000),
          reasons: [`Gate: ${stored.gate}`],
          projectId: stored.projectId,
          approvalId: stored.id,
        })
        .catch(() => undefined);
    }
    return stored;
  }

  /**
   * M2.5-b5a (DEVOS-255): raise a project card only while the project is still the archive `guard` names (and, with
   * `guard.due`, its purge date has passed), checked and written in one transaction under the lifecycle lock. Notified
   * once, as `raiseCard` is. A refusal is returned as its fixed code; nothing is written.
   */
  async raiseGuardedCard(input: unknown, guard: RaiseGuard): Promise<Card | { refused: string }> {
    const card = parseCard(input);
    if (typeof card === "string") throw new ApprovalError(card);
    if (!guard || typeof guard.projectId !== "string" || !UUID.test(guard.projectId) || card.projectId !== guard.projectId) {
      throw new ApprovalError("invalid-input");
    }
    if (!(guard.archivedAt instanceof Date) || Number.isNaN(guard.archivedAt.getTime())) throw new ApprovalError("invalid-input");
    if (guard.reuseSince !== undefined && (!(guard.reuseSince instanceof Date) || Number.isNaN(guard.reuseSince.getTime()))) throw new ApprovalError("invalid-input");
    if (guard.bindCycle !== undefined && !validCycle(guard.bindCycle)) throw new ApprovalError("invalid-input");
    if (guard.blockers !== undefined && !validBlockers(guard.blockers)) throw new ApprovalError("invalid-input");
    // M2.5-b5c: replacing a pending twin is for report cards only, checked as `expireCardsById` checks a reason; a purge
    // card keeps its own twin rules (dedupe, the stale-twin expiry and the blockers).
    let replace: string | undefined;
    let key: string | undefined;
    let source: string | undefined;
    if (guard.replacePending !== undefined || guard.deliveryKey !== undefined || guard.stopSource !== undefined) {
      const why = text(guard.replacePending, EXPIRE_REASON_MAX, false);
      // Design note 4 (Codex PR261-r3): a replacing raise always carries its delivery key, a uuid made when the stop happened.
      if (!why || typeof guard.deliveryKey !== "string" || !UUID.test(guard.deliveryKey) || typeof guard.stopSource !== "string" || !UUID.test(guard.stopSource) || card.reason.length > REPLACEABLE_REASON_MAX || isPurgeAction(card.action) || card.gate === "purge" || guard.bindCycle !== undefined || guard.reuseSince !== undefined || guard.blockers !== undefined) throw new ApprovalError("invalid-input");
      if (looksSecret(why)) throw new ApprovalError("card-contains-secret");
      replace = why;
      key = guard.deliveryKey.toLowerCase();
      source = guard.stopSource.toLowerCase();
    }
    const audit = { action: "approval.raised", summary: `Decision card: ${card.action}`, details: { gate: card.gate, blocks: 0, ...(key ? { deliveryKey: key, stopSource: source } : {}) } };
    const r = await this.deps.store.raiseGuarded(card, audit, { projectId: guard.projectId, archivedAt: guard.archivedAt, due: guard.due === true, ...(guard.reuseSince ? { reuseSince: guard.reuseSince } : {}), ...(guard.bindCycle !== undefined ? { bindCycle: guard.bindCycle } : {}), ...(guard.blockers ? { blockers: guard.blockers } : {}), ...(replace && key && source ? { replacePending: replace, deliveryKey: key, stopSource: source } : {}) }, new Date(this.now()));
    if ("refused" in r) return { refused: r.refused };
    if (r.created && this.deps.notifier) {
      await this.deps.notifier
        .notify({
          kind: "approval",
          title: r.card.action.slice(0, 120),
          body: `${r.card.target}\n\n${r.card.reason}`.slice(0, 2000),
          reasons: [`Gate: ${r.card.gate}`],
          projectId: r.card.projectId,
          approvalId: r.card.id,
        })
        .catch(() => undefined);
    }
    return r.card;
  }

  /** ADR-0006: a card only from an enforced `require_approval` outcome; the requesting task waits on it. */
  async cardForDecision(
    decision: DecisionLike,
    request: { action: string; resource: string; projectId?: string | null; taskId?: string | null },
  ): Promise<Card> {
    if (decision.enforcedOutcome !== "require_approval") throw new ApprovalError("card-not-required");
    // DEVOS-104 item 1: a card's grant is scoped to its target, and an M1.7 grant can only match a named resource,
    // so a card for a resource-less request could never be lifted. Such a request gets its own code (the caller
    // re-asks with the resource it acts on) instead of a generic invalid-input; no card, no task change.
    if (typeof request.resource !== "string" || request.resource.trim() === "") throw new ApprovalError("card-needs-resource");
    // The gate comes from the matched rule, never from the caller (pre-review finding 3); a purge action is always
    // gate 5, so its typed confirmation cannot be dodged.
    let gate: GateName = (this.deps.gateForRules ? await this.deps.gateForRules(decision.matchedRuleIds ?? []) : null) ?? "decision";
    if (typeof request.action === "string" && isPurgeAction(request.action)) gate = "purge";
    return this.raiseCard(
      {
        gate,
        action: request.action,
        target: request.resource,
        reason: decision.reason || "Policy requires approval",
        projectId: request.projectId ?? null,
      },
      request.taskId ? [request.taskId] : [],
    );
  }

  /**
   * KK approves: the grant is issued first, then the card is decided under its row lock. If the card is no longer
   * pending (a concurrent decision won), the grant just issued is revoked, so at most one live grant exists.
   */
  async approve(session: unknown, id: string, rawOptions: unknown = {}): Promise<{ card: Card; grantId: string }> {
    const by = this.requireKk(session);
    // Limits are enforced here, not only at the route, because services call this directly (pre-review finding 4).
    const options = parseApproveOptions(rawOptions);
    if (typeof options === "string") throw new ApprovalError(options);
    if (!UUID.test(id)) throw new ApprovalError("card-not-found", 404);
    const card = await this.deps.store.get(id);
    if (!card) throw new ApprovalError("card-not-found", 404);
    if (card.status !== "pending") throw new ApprovalError("card-not-pending", 409);
    let confirmationHash: string | null = null;
    if (card.gate === "purge") {
      const expected = purgeConfirmationHash(card.target);
      const given = options.confirmation == null ? "" : createHash("sha256").update(options.confirmation, "utf8").digest("hex");
      if (given !== expected) throw new ApprovalError("purge-confirmation-mismatch", 409);
      confirmationHash = expected;
    }
    const at = new Date(this.now());
    const scope = await this.grantScope(card, options, at);
    const grant = await this.deps.grants.issueGrant(session as KkSession, scope);
    const decided = await this.deps.store
      .decide(
        id,
        { status: "approved", by, at, confirmationHash },
        { action: "approval.approved", summary: `Approved: ${card.action}`, details: { gate: card.gate, grantId: grant.id } },
      )
      .catch(async (e: unknown) => {
        await this.revokeOrFail(session as KkSession, grant.id, card.id);
        throw e;
      });
    if (!decided) {
      await this.revokeOrFail(session as KkSession, grant.id, card.id);
      throw new ApprovalError("card-not-pending", 409);
    }
    return { card: decided, grantId: grant.id };
  }

  /**
   * The grant an approval issues: scoped to the card's own action and target, except for the probe's fixed card
   * (DEVOS-110 decision 3), whose grant is `teardown.*` on the probe project for 90 days and 30 uses, whatever the
   * approve options say. That card is refused (no grant) unless its project is the probe's row and its target is
   * that project, so no card text can widen a grant.
   */
  private async grantScope(card: Card, options: ApproveOptions, at: Date): Promise<Parameters<GrantIssuer["issueGrant"]>[1]> {
    if (card.action === PROBE_GRANT_CARD_ACTION) {
      const pid = card.projectId;
      // Pre-review 1: only the fixed card the probe raises (its gate and every word of its text), so a policy card for
      // the same action, carrying a rule's reason, can never issue this grant.
      const fixed = pid ? probeGrantCard(pid) : null;
      if (
        !pid || !fixed || card.target !== fixed.target || card.gate !== fixed.gate || card.reason !== fixed.reason ||
        card.consequence !== fixed.consequence || !this.deps.isProbeProject
      ) throw new ApprovalError("invalid-input");
      let probe: boolean;
      try {
        probe = await this.deps.isProbeProject(pid);
      } catch {
        throw new ApprovalError("approvals-store-error", 500);
      }
      if (!probe) throw new ApprovalError("invalid-input");
      return {
        approvalId: card.id,
        scopeAction: PROBE_GRANT_SCOPE.scopeAction,
        scopeResource: null,
        projectId: pid,
        sha: null,
        expiresAt: new Date(at.getTime() + PROBE_GRANT_SCOPE.hours * 3600 * 1000),
        maxUses: PROBE_GRANT_SCOPE.maxUses,
      };
    }
    const hours = options.expiresInHours ?? DEFAULT_GRANT_HOURS;
    return {
      approvalId: card.id,
      scopeAction: card.action,
      scopeResource: card.target,
      projectId: card.projectId,
      sha: options.sha ?? null,
      expiresAt: new Date(at.getTime() + hours * 3600 * 1000),
      // M2.5-b5c-2b design note 11 (Codex PR265-r1): a teardown purge approval is one purge run, whatever the approve
      // options say. Its grant has exactly one use, so the policy check (which spends uses one at a time, serialised)
      // allows at most one run of the approval across every process; a duplicate run is refused `approval_required`
      // (design note 8). Codex PR265-r4: only `teardown.purge` (M2.5's action); every other card, other purge-class
      // actions included, keeps the `maxUses` KK approved.
      maxUses: card.action === ONE_RUN_PURGE_ACTION ? 1 : options.maxUses ?? 1,
    };
  }

  /**
   * Revokes a grant whose card this call did not approve. Revoke is idempotent, so one retry is safe (ADR-0011 §9).
   * If both attempts fail, the failure is audited and surfaced; it is never swallowed (pre-review finding 5).
   */
  private async revokeOrFail(session: KkSession, grantId: string, approvalId: string): Promise<void> {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        await this.deps.grants.revokeGrant(session, grantId);
        return;
      } catch {
        /* retried once below */
      }
    }
    await this.deps.store
      .recordAudit({ action: "approval.grant_revoke_failed", summary: "Grant of a card not approved by this call could not be revoked", details: { approvalId, grantId } })
      .catch(() => undefined);
    throw new ApprovalError("approvals-store-error", 500);
  }

  async reject(session: unknown, id: string, comment?: unknown): Promise<Card> {
    const by = this.requireKk(session);
    if (!UUID.test(id)) throw new ApprovalError("card-not-found", 404);
    let body: string | null = null;
    if (comment != null) {
      body = text(comment, COMMENT_MAX, true);
      if (!body) throw new ApprovalError("invalid-input");
      if (looksSecret(body)) throw new ApprovalError("card-contains-secret");
    }
    const card = await this.deps.store.get(id);
    if (!card) throw new ApprovalError("card-not-found", 404);
    const decided = await this.deps.store.decide(
      id,
      { status: "rejected", by, at: new Date(this.now()), comment: body },
      { action: "approval.rejected", summary: `Rejected: ${card.action}`, details: { gate: card.gate, comment: body !== null } },
    );
    if (!decided) throw new ApprovalError("card-not-pending", 409);
    return decided;
  }

  async comment(session: unknown, id: string, body: unknown): Promise<CardComment> {
    const by = this.requireKk(session);
    if (!UUID.test(id)) throw new ApprovalError("card-not-found", 404);
    const b = text(body, COMMENT_MAX, true);
    if (!b) throw new ApprovalError("invalid-input");
    if (looksSecret(b)) throw new ApprovalError("card-contains-secret");
    const c = await this.deps.store.comment(id, by, b, new Date(this.now()));
    if (!c) throw new ApprovalError("card-not-found", 404);
    return c;
  }

  /** Pending cards older than the window expire; their tasks stay blocked. */
  async expireCards(windowMs = DEFAULT_CARD_WINDOW_MS): Promise<string[]> {
    const now = this.now();
    return this.deps.store.expire(new Date(now - windowMs), new Date(now));
  }

  /**
   * DEVOS-164 (for M2.2-d3c2): expire specific pending cards, e.g. those of a superseded requirements version.
   * Ids that are not UUIDs, unknown, or no longer pending are ignored; duplicates count once. Returns the ids that
   * this call expired. System-only: there is no route to it.
   */
  async expireCardsById(ids: readonly string[], reason: string): Promise<string[]> {
    // Raw bound first (BS-A01), so an oversized call is refused before any per-id work.
    if (!Array.isArray(ids) || ids.length > 4 * EXPIRE_IDS_MAX || ids.some((i) => typeof i !== "string" || i.length > 64)) {
      throw new ApprovalError("invalid-input");
    }
    const why = text(reason, EXPIRE_REASON_MAX, false);
    if (!why) throw new ApprovalError("invalid-input");
    if (looksSecret(why)) throw new ApprovalError("card-contains-secret");
    const unique = [...new Set(ids.map((i) => i.toLowerCase()).filter((i) => UUID.test(i)))].sort();
    if (unique.length > EXPIRE_IDS_MAX) throw new ApprovalError("invalid-input");
    if (!unique.length) return [];
    return this.deps.store.expireIds(unique, new Date(this.now()), why);
  }

  /**
   * M2.5-b5 decision 51 (Codex PR240-r47): expire one pending card and raise its replacement atomically (the store's
   * `supersede`); the input and reason are checked as `raiseCard` and `expireCardsById` check them, and a new card is
   * notified once, as `raiseCard` does.
   */
  async supersedeCard(oldId: string, input: unknown, reason: string): Promise<Card> {
    // Pre-review (DEVOS-256): the id is lowercased before the check, as expireCardsById does.
    if (typeof oldId !== "string" || !UUID.test(oldId.toLowerCase())) throw new ApprovalError("invalid-input");
    const why = text(reason, EXPIRE_REASON_MAX, false);
    if (!why) throw new ApprovalError("invalid-input");
    if (looksSecret(why)) throw new ApprovalError("card-contains-secret");
    const card = parseCard(input);
    if (typeof card === "string") throw new ApprovalError(card);
    const audit = { action: "approval.raised", summary: `Decision card: ${card.action}`, details: { gate: card.gate, blocks: 0, supersedes: oldId.toLowerCase() } };
    const { card: stored, created } = await this.deps.store.supersede(oldId.toLowerCase(), card, audit, new Date(this.now()), why);
    if (created && this.deps.notifier) {
      await this.deps.notifier
        .notify({
          kind: "approval",
          title: stored.action.slice(0, 120),
          body: `${stored.target}\n\n${stored.reason}`.slice(0, 2000),
          reasons: [`Gate: ${stored.gate}`],
          projectId: stored.projectId,
          approvalId: stored.id,
        })
        .catch(() => undefined);
    }
    return stored;
  }
}

/** M2.5-b5a: what a guarded raise is bound to: the archive the caller read and, for the daily run, the due date. */
export interface RaiseGuard {
  projectId: string;
  archivedAt: Date;
  due: boolean;
  /**
   * DEVOS-254 decision 34 (Codex PR239-r36): when set, a card with the same project, gate, action and target created at or
   * after this time, in any status, is returned instead of a new one. Read under the lifecycle lock in the raise's own
   * transaction, so a card KK asked for (and perhaps approved) after the caller's own lookups is never doubled.
   */
  reuseSince?: Date;
  /**
   * M2.5-b5e decision 21 (Codex PR244-r6): the AT10 probe cycle this raise is for. The raise's transaction first returns
   * the card already bound to this cycle, if any (no raise), and otherwise binds the card it raises or reuses to it, by
   * id, in a `provision.probe_cycle_card` audit row. A card is never bound to a cycle by comparing times.
   */
  bindCycle?: number;
  /**
   * M2.5-b5b-2a-2 design note 3 (Codex PR249-r5): the purge-card blockers, decided in the raise's own transaction under
   * the lifecycle lock and after the pending-twin lock, so a decision that raced the caller's own checks has committed
   * and is seen. Absent: no blocker is checked (the probe's own raise). See `purgeBlockerIn`.
   */
  blockers?: PurgeBlockers;
  /**
   * M2.5-b5c (DEVOS-255): for a report card only (never a purge card), the expiry reason for a pending twin it replaces.
   * In the raise's own transaction, under the lifecycle lock and the raise's key, the card already raised with
   * `deliveryKey` (a retried delivery) is returned as is; otherwise every pending twin is expired with this reason and the
   * new card is raised naming it (`replacedReason`), so KK sees one open report that names both stops.
   */
  replacePending?: string;
  /**
   * M2.5-b5c design note 4 (Codex PR261-r3): required with `replacePending`. A uuid made once when the stop happened and
   * kept for every delivery attempt of that one report; the raise records it in its `approval.raised` audit details.
   * A delivery is "the same report" only by this key, never by its text or its date.
   */
  deliveryKey?: string;
  /**
   * M2.5-b5c design note 6 (Codex PR261-r5): required with `replacePending`. The id of the approved purge card whose run
   * stopped (the stop's cause), recorded in the raise's audit details beside `deliveryKey`. The raise orders stops by
   * their sources' insert order (`approval.seq`, design note 7): a delivery whose source is older than that of a report
   * already raised is refused `stop-superseded`, with nothing written, whatever order the deliveries arrive in.
   */
  stopSource?: string;
}

/** M2.5-b5c: the fixed words a replacement report adds; only card ids go in. */
export const REPLACES_NOTE = " It replaces the earlier report";
/** The longest note `replacedReason` adds (3 ids and "and more"), with room to spare. */
export const REPLACE_NOTE_MAX = 200;
/** A report raised with `replacePending` may have a reason of at most this length, so the note always fits whole. */
export const REPLACEABLE_REASON_MAX = REASON_MAX - REPLACE_NOTE_MAX;

/** M2.5-b5c: the replacement's reason is the new reason, whole, followed by a note naming the replaced cards (at most 3 ids). */
export function replacedReason(reason: string, ids: readonly string[]): string {
  const shown = ids.slice(0, 3).join(", ") + (ids.length > 3 ? ", and more" : "");
  return `${reason}${REPLACES_NOTE}${ids.length > 1 ? "s" : ""} ${shown}, now closed.`;
}

/** Design note 3: what the guarded raise checks before it inserts a purge card (`RaiseGuard.blockers`). */
export interface PurgeBlockers {
  /** Approvals that do not count as queued (KK's early ask: this process's approvals whose purge stopped for good). */
  skipApprovals?: readonly string[];
  /** The daily run's one-card-per-period rule: a rejection of this period, or `maxUnanswered` expiries in it, refuse. */
  period?: { maxUnanswered: number };
  /** An open card of this action on the target refuses (the daily run's stop card). */
  stopAction?: string;
}

/**
 * M2.5-b5b-2a-2 design note 3: the purge-card blockers, read in one statement inside the guarded raise's transaction,
 * at `at` (the database clock read under the lifecycle lock). Each condition is the store read's own (design notes 2
 * and 5): a queued approval is `queuedApprovals`'s (approved, the current archive's card, a usable purge grant:
 * `usablePurgeGrantSql`, design note 12), minus `skipApprovals`; the period is `periodSummary`'s from the locked row's `purge_after`; an open
 * stop card is `stopOpen`'s. A malformed answer refuses (`blockers-unreadable`), never raises.
 */
export async function purgeBlockerIn(tx: any, input: CardInput, projectId: string, at: Date, b: PurgeBlockers): Promise<string | null> {
  const mine = `a.project_id = p.id AND a.action = $2 AND a.target = $3 AND ${CURRENT_ARCHIVE_CARD_SQL}`;
  const notUsedUp = `NOT EXISTS (SELECT 1 FROM audit_event u WHERE u.project_id = a.project_id AND u.action = 'teardown.keep_archived'
    AND u.details -> 'usedUp' @> jsonb_build_array(a.id::text))`;
  const rows: { queued: unknown; expired: unknown; rejected: unknown; stopped: unknown }[] = await tx.$queryRawUnsafe(
    `SELECT
       EXISTS (SELECT 1 FROM approval a WHERE ${mine} AND a.status = 'approved' AND NOT (a.id::text = ANY($5::text[]))
         AND EXISTS (SELECT 1 FROM approval_grant g WHERE g.approval_id = a.id AND ${usablePurgeGrantSql("g", "$4")})) AS queued,
       (SELECT count(*)::int FROM approval a WHERE ${mine} AND a.status = 'expired' AND a.created_at >= p.purge_after AND ${notUsedUp}) AS expired,
       EXISTS (SELECT 1 FROM approval a WHERE ${mine} AND a.status = 'rejected' AND a.created_at >= p.purge_after AND ${notUsedUp}
         AND NOT EXISTS (SELECT 1 FROM audit_event k WHERE k.project_id = a.project_id AND k.action = 'teardown.keep_archived'
           AND k.details ->> 'approvalId' = a.id::text)) AS rejected,
       ($6::text IS NOT NULL AND EXISTS (SELECT 1 FROM approval s WHERE s.project_id = p.id AND s.status = 'pending'
         AND s.action = $6::text AND s.target = $3)) AS stopped
     FROM project p WHERE p.id = $1::uuid`,
    projectId, input.action, input.target, at, [...(b.skipApprovals ?? [])], b.stopAction ?? null);
  const r = rows?.[0];
  if (!r || typeof r.queued !== "boolean" || typeof r.rejected !== "boolean" || typeof r.stopped !== "boolean") return "blockers-unreadable";
  // b5d (Codex PR259-r1 low): the count is trusted only as a number by type (`count(*)::int`), so a null, a boolean or
  // a string never passes as 0 through `Number()`.
  const expired = dbCount(r.expired);
  if (expired === null) return "blockers-unreadable";
  if (r.queued) return "purge-already-approved";
  if (b.stopAction && r.stopped) return "purge-stopped";
  if (b.period && r.rejected) return "period-rejected";
  if (b.period && expired >= b.period.maxUnanswered) return "period-unanswered";
  return null;
}

/** The memory store's mark of a card an Archive retired (teardown-sweep.ts `ARCHIVE_RETIRED_BY`, kept equal by a test). */
export const MEMORY_ARCHIVE_RETIRED_BY = "system:teardown.archive";

function validBlockers(b: unknown): b is PurgeBlockers {
  if (!b || typeof b !== "object" || Array.isArray(b)) return false;
  const x = b as Record<string, unknown>;
  if (x.skipApprovals !== undefined && !(Array.isArray(x.skipApprovals) && x.skipApprovals.every((id) => typeof id === "string" && UUID.test(id)))) return false;
  if (x.stopAction !== undefined && (typeof x.stopAction !== "string" || !x.stopAction)) return false;
  if (x.period !== undefined) {
    const p = x.period as Record<string, unknown> | null;
    if (!p || typeof p !== "object" || !Number.isSafeInteger(p.maxUnanswered) || (p.maxUnanswered as number) < 1) return false;
  }
  return true;
}

/**
 * Design note 3, the memory store (one clock, no grants, retirement lists or Keep rows): the same rules on its cards.
 * `grantLive` and `periodExcluded` let a wiring supply what Postgres reads from its tables; unset, every approved card
 * of the archive counts as queued, so a missing wiring never doubles a card.
 */
function memoryPurgeBlocker(cards: readonly Card[], row: GuardRow, b: PurgeBlockers, at: Date, grantLive: ((id: string, at: Date) => boolean) | null,
  excluded: ((id: string) => { retired: boolean; usedUp: boolean; kept: boolean }) | null, stopped: boolean): string | null {
  const archived = row?.archivedAt?.getTime();
  if (archived === undefined) return null;
  const ex = (id: string) => excluded?.(id) ?? { retired: false, usedUp: false, kept: false };
  // A card an Archive retired is marked by its decider in the memory store (`ARCHIVE_RETIRED_BY` in teardown-sweep.ts).
  const mine = cards.filter((c) => c.createdAt.getTime() >= archived && !ex(c.id).retired && c.decidedBy !== MEMORY_ARCHIVE_RETIRED_BY);
  const skip = new Set(b.skipApprovals ?? []);
  if (mine.some((c) => c.status === "approved" && !skip.has(c.id) && (grantLive ? grantLive(c.id, at) : true))) return "purge-already-approved";
  if (b.stopAction && stopped) return "purge-stopped";
  if (b.period && row?.purgeAfter) {
    const since = row.purgeAfter.getTime();
    const period = mine.filter((c) => c.createdAt.getTime() >= since && !ex(c.id).usedUp);
    if (period.some((c) => c.status === "rejected" && !ex(c.id).kept)) return "period-rejected";
    if (period.filter((c) => c.status === "expired").length >= b.period.maxUnanswered) return "period-unanswered";
  }
  return null;
}

/** M2.5-b5e decision 21: the audit action that binds one AT10 probe cycle to its one purge card, by id. */
export const CYCLE_CARD_ACTION = "provision.probe_cycle_card";

/** Decision 21: the card id bound to `cycle` of this project's probe, or null; the first binding wins. */
export async function readCycleCardIn(tx: any, projectId: string, cycle: number): Promise<string | null> {
  const rows: { id: unknown }[] = await tx.$queryRaw`
    SELECT e.details ->> 'cardId' AS id FROM audit_event e
    WHERE e.project_id = ${projectId}::uuid AND e.action = ${CYCLE_CARD_ACTION} AND e.details ->> 'cycle' = ${String(cycle)}
    ORDER BY e.occurred_at ASC, e.id ASC LIMIT 1`;
  const id = rows?.[0]?.id;
  return typeof id === "string" && id !== "" ? id : null;
}

/** A project purge card on its own project's target. */
function isProjectPurgeCard(input: CardInput): boolean {
  return input.action === "teardown.purge" && !!input.projectId && input.target === `project:${input.projectId}`;
}

/**
 * M2.5-b5b-2 decision 7 (pre-review low 1; β3): a plain raise of a project purge card takes the project's lifecycle lock
 * first, the order the guarded raise uses (lifecycle lock, then the raise's advisory key), so an Archive either commits
 * before the card is dated (the card is then dated at or after the new `archived_at`) or waits and retires it.
 */
async function lockForPurgeCardIn(tx: any, input: CardInput): Promise<void> {
  if (isProjectPurgeCard(input)) await tx.$queryRawUnsafe(PROJECT_LOCK_SQL, input.projectId);
}

/**
 * M2.5-b5b-2 decision 7 (Codex PR248-r4; β3): the date of a purge card raised by the plain raise, read in `tx`: the
 * database clock cut to whole milliseconds, as Archive cuts `archived_at`. Unlike #248's design it is not floored at
 * `archived_at` (design note 6(a): a card is never floored at its archive). Under an archive stamped ahead by the app
 * clock before β3 such a card sorts before the archive, so no store read counts it and the guarded raise expires it
 * (Codex PR252-r4); it can never purge that archive.
 */
async function purgeCardDateIn(tx: any): Promise<Date> {
  const rows: { t: unknown }[] = await tx.$queryRaw`SELECT date_trunc('milliseconds', clock_timestamp()) AS t`;
  const t = rows?.[0]?.t;
  if (!(t instanceof Date) || !Number.isFinite(t.getTime())) throw new ApprovalError("clock-unreadable", 503);
  return t;
}

/**
 * Decision 21: bind `cardId` to `cycle` unless the cycle already has a card; returns the bound id. The caller holds the
 * project's lifecycle lock in `tx` (every binding path takes it), so two bindings of one cycle cannot both insert.
 */
export async function bindCycleCardIn(tx: any, projectId: string, cycle: number, cardId: string): Promise<string> {
  const had = await readCycleCardIn(tx, projectId, cycle);
  if (had) return had;
  await tx.auditEvent.create({ data: {
    actor: "system", projectId, action: CYCLE_CARD_ACTION,
    summary: `AT10 probe cycle ${cycle} tracks purge card ${cardId}`,
    details: { cycle: String(cycle), cardId },
  } });
  return cardId;
}

/**
 * M2.5-b5b-1 decision 27 (DEVOS-255, replaces b5b decisions 23 and 26): the audit action that records, in the guarded
 * raise's own transaction, where the AT10 proof window of a newly raised purge card starts: `seqAtRaise`, the `main`
 * policy ledger head when the card was written, and `raisedAtDb`, the database clock at that moment.
 */
export const PURGE_CARD_RAISE_ACTION = "teardown.purge_card_raise";

/**
 * Decision 27: record the ledger head and database clock for `cardId` in `tx`, the transaction that inserts the card.
 * No purge can run under the card's grant before that transaction commits, so every purge decision that could use the
 * card (or any other grant after the card exists) has a `seq` above `seqAtRaise`, whatever its app-clock `ts` says.
 */
export async function recordPurgeRaiseIn(tx: any, projectId: string, cardId: string): Promise<void> {
  const head: { s: unknown; t: unknown }[] = await tx.$queryRaw`SELECT coalesce(max(seq), 0)::int AS s,
    to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS t FROM policy_decision WHERE chain = 'main'`;
  // M2.5-b5d-2: the ledger head by type (`dbCount`), so a null head never records position 0.
  const seqAtRaise = dbCount(head?.[0]?.s);
  const raisedAtDb = head?.[0]?.t;
  if (seqAtRaise === null || typeof raisedAtDb !== "string" || !Number.isFinite(Date.parse(raisedAtDb))) {
    throw new ApprovalError("ledger-unreadable", 503);
  }
  await tx.auditEvent.create({ data: {
    actor: "system", projectId, action: PURGE_CARD_RAISE_ACTION,
    summary: `purge card ${cardId} raised at policy ledger position ${seqAtRaise}`,
    details: { cardId, seqAtRaise, raisedAtDb },
  } });
}

/**
 * Decision 21 (pre-review low 1): only a card raised in the row's current archive is bound, the same test the probe's
 * staleness check applies after the raise, so a card that check rejects (reused from an earlier archive) is never
 * tracked by a retry.
 */
export function boundable(createdAt: unknown, archivedAt: Date | null): boolean {
  return createdAt instanceof Date && archivedAt instanceof Date && createdAt.getTime() >= archivedAt.getTime();
}

/**
 * M2.5-b5e decision 21 item 10 (Codex PR245-r4), widened by M2.5 design note 6(a) (Codex PR253-r5): a guarded raise whose
 * app clock is behind the row's current archive would date its new card before `archived_at`, a card no purge of this
 * archive can ever use (a cycle could not bind it; the executor never acts on its approval). Every guarded raise, cycle
 * or not, is refused before it expires, reuses or writes anything.
 */
export function clockBehindArchive(archivedAt: Date | null, now: Date): boolean {
  return archivedAt instanceof Date && now.getTime() < archivedAt.getTime();
}

/**
 * Decision 21 (Codex PR245-r1, medium): for a cycle raise, decision 34's reuse window never reaches before the row's
 * current archive. A card from before it that this cycle did not bind is not this cycle's card (a bound one was already
 * returned), and reusing it would hand back a card the probe's staleness check refuses on every retry, so the new
 * archive would never get a card. Without `bindCycle` the window is unchanged.
 */
export function reuseFrom(guard: RaiseGuard, archivedAt: Date | null): Date | undefined {
  if (!guard.reuseSince) return undefined;
  if (guard.bindCycle === undefined || !(archivedAt instanceof Date)) return guard.reuseSince;
  return archivedAt.getTime() > guard.reuseSince.getTime() ? new Date(archivedAt.getTime()) : guard.reuseSince;
}

export function validCycle(n: unknown): n is number {
  return typeof n === "number" && Number.isSafeInteger(n) && n >= 1;
}

export type GuardRow = { stage: string; archivedAt: Date | null; purgeAfter: Date | null } | null;

/**
 * Why a guarded raise is refused, read under the lock; null when it may raise. `now` is the clock that also dates the
 * card (Codex PR242-r4: one clock for the due check and `createdAt`, so a daily card is due exactly when its
 * `createdAt` is at or after `purge_after`, with no floor). Since β3 the Postgres store passes the database clock, the
 * one Archive stamps `archived_at` and `purge_after` with; the memory store passes its injected clock.
 */
export function guardRefusal(row: GuardRow, g: RaiseGuard, now: Date): string | null {
  if (!row) return "project-not-found";
  if (row.stage !== "archived" || !row.archivedAt) return "not_archived";
  if (row.archivedAt.getTime() !== g.archivedAt.getTime()) return "archive-changed";
  if (g.due && (!row.purgeAfter || row.purgeAfter.getTime() > now.getTime())) return "not-due";
  return null;
}

/**
 * M2.5-b5c-2b design note 12 (Codex PR265-r3): the one definition of a **usable purge grant**: unrevoked, unexpired at
 * `at`, unspent (`uses = 0`) and a one-run grant (`max_uses = 1`, design note 11). Every reader that asks "is this purge
 * approval still queued or runnable?" uses it (the sweep's `unspentGrant`, `approvedCandidates`, `queuedApprovals`, the
 * guarded raise's `purgeBlockerIn`, the memory wirings' `grantLive`), so a grant `purgeCardAuthorizer` would refuse
 * (a legacy multi-use grant) never counts as queued and never blocks the replacement card its stop report asks for.
 * `g` is the grant table alias, `at` the timestamptz parameter (e.g. `$4`).
 */
export const usablePurgeGrantSql = (g: string, at: string): string =>
  `${g}.revoked_at IS NULL AND ${g}.expires_at > ${at}::timestamptz AND ${g}.uses = 0 AND ${g}.max_uses = 1`;
/** The same rule as `usablePurgeGrantSql`, as a Prisma `where` (the caller adds `approvalId` or `id`). */
export const usablePurgeGrantWhere = (at: Date) => ({ revokedAt: null, expiresAt: { gt: at }, uses: 0, maxUses: 1 });
/** The same rule as `usablePurgeGrantSql`, on a grant row in memory. */
export const isUsablePurgeGrant = (g: { revokedAt?: Date | null; expiresAt: Date; uses: number; maxUses: number }, at: Date): boolean =>
  !g.revokedAt && g.expiresAt.getTime() > at.getTime() && g.uses === 0 && g.maxUses === 1;

/** The provisioning lock's key (packages/provision, packages/teardown hold it as a session lock); same key space. */
export const PROJECT_LOCK_SQL = "SELECT 1 AS locked FROM (SELECT pg_advisory_xact_lock(hashtext('devos:provision'), hashtext($1::text))) AS l";

/** In-memory store for tests and local runs: same semantics as the Postgres store, serialised by a promise lock. */
export class MemoryApprovalStore implements ApprovalStore {
  readonly cards = new Map<string, Card>();
  readonly blockers: { taskId: string; approvalId: string }[] = [];
  readonly tasks = new Map<string, { id: string; title: string; status: TaskState; projectId?: string | null }>();
  readonly commentsList: CardComment[] = [];
  readonly audit: AuditEntry[] = [];
  private seq = 0;
  private lock: Promise<unknown> = Promise.resolve();

  private serial<T>(fn: () => T | Promise<T>): Promise<T> {
    const run = this.lock.then(fn, fn);
    this.lock = run.catch(() => undefined);
    return run;
  }

  private uuid(): string {
    this.seq++;
    return `00000000-0000-4000-8000-${this.seq.toString(16).padStart(12, "0")}`;
  }

  addTask(id: string, title: string, status: TaskState = "ready", projectId: string | null = null): void {
    this.tasks.set(id, { id, title, status, projectId });
  }

  recordAudit(a: AuditEntry) {
    return this.serial(() => {
      this.audit.push(a);
    });
  }

  raise(input: CardInput, blocks: readonly string[], audit: AuditEntry, now: Date) {
    return this.serial(() => this.raiseNow(input, blocks, audit, now));
  }

  /**
   * M2.5-b5a: the memory store has no projects; tests set `guardRow` to their project rows. Unset, every guarded raise
   * is refused (`project-not-found`), so a missing wiring never raises an unchecked card.
   */
  guardRow: ((projectId: string) => GuardRow) | null = null;

  /**
   * M2.5-b5b-2a-2 design note 3: whether an approval's grant is still unspent at `at` (the memory wiring's policy
   * store). Unset, every approved card of the archive counts as queued, so a missing wiring never doubles a card.
   */
  grantLive: ((approvalId: string, at: Date) => boolean) | null = null;

  /**
   * Design note 3: ids the memory wiring's checks leave out (what Postgres reads from the retired lists and the
   * `teardown.keep_archived` rows): `retired` for every check, `usedUp` and `kept` (a rejection) for the period.
   */
  periodExcluded: ((id: string) => { retired: boolean; usedUp: boolean; kept: boolean }) | null = null;

  /** M2.5-b5e decision 21: `<projectId>:<cycle>` → the card bound to that probe cycle (first binding wins). */
  cycleCards = new Map<string, string>();

  bindCycleCard(projectId: string, cycle: number, cardId: string): Promise<string> {
    return this.serial(() => {
      const k = `${projectId}:${cycle}`;
      const had = this.cycleCards.get(k);
      if (had) return had;
      this.cycleCards.set(k, cardId);
      return cardId;
    });
  }

  raiseGuarded(input: CardInput, audit: AuditEntry, guard: RaiseGuard, now: Date) {
    return this.serial(() => {
      const r = this.raiseGuardedNow(input, audit, guard, now);
      const row = this.guardRow ? this.guardRow(guard.projectId) : null;
      if (guard.bindCycle !== undefined && !("refused" in r) && boundable(r.card.createdAt, row?.archivedAt ?? null)) {
        const k = `${guard.projectId}:${guard.bindCycle}`;
        if (!this.cycleCards.has(k)) this.cycleCards.set(k, r.card.id);
      }
      return r;
    });
  }

  private raiseGuardedNow(input: CardInput, audit: AuditEntry, guard: RaiseGuard, now: Date): { card: Card; created: boolean } | { refused: string } {
    {
      // Decision 21: a cycle that already has its card gets that card back, whatever the archive now is.
      if (guard.bindCycle !== undefined) {
        const bound = this.cycleCards.get(`${guard.projectId}:${guard.bindCycle}`);
        const c = bound ? this.cards.get(bound) : undefined;
        if (c) return { card: { ...c }, created: false };
        if (bound) return { refused: "cycle-card-missing" };
      }
      const code = guardRefusal(this.guardRow ? this.guardRow(guard.projectId) : null, guard, now);
      if (code) return { refused: code };
      // Item 10 (Codex PR245-r4) and design note 6(a) (Codex PR253-r5): no guarded raise, cycle or not, stores a card
      // dated before the current archive, or expires a twin to make room for one.
      const archivedAt = this.guardRow?.(guard.projectId)?.archivedAt ?? null;
      if (clockBehindArchive(archivedAt, now)) return { refused: "clock-behind-archive" };
      // Decision 34: the oldest card of this project, action and target since `reuseSince`, any status.
      const from = reuseFrom(guard, this.guardRow?.(guard.projectId)?.archivedAt ?? null);
      if (from) {
        const since = from.getTime();
        const had = [...this.cards.values()]
          .filter((c) => c.projectId === (input.projectId ?? null) && c.gate === input.gate && c.action === input.action && c.target === input.target && c.createdAt.getTime() >= since)
          .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))[0];
        if (had) return { card: { ...had }, created: false };
      }
      // Item 10, after the reuse as in Postgres: a pending twin that cannot be bound is refused before anything is stored.
      if (guard.bindCycle !== undefined && archivedAt instanceof Date) {
        const twin = [...this.cards.values()].find(
          (c) => c.status === "pending" && c.projectId === (input.projectId ?? null) && c.gate === input.gate && c.action === input.action && c.target === input.target,
        );
        if (twin && !boundable(twin.createdAt, archivedAt)) throw new ApprovalError("cycle-card-unbound", 409);
      }
      // Codex PR252-r4, as in Postgres (design note 5 by date: the memory store has no retirement): outside a cycle
      // raise, a pending twin raised before the current archive is expired before the raise, so a fresh card is raised.
      if (guard.bindCycle === undefined && isProjectPurgeCard(input) && archivedAt instanceof Date) {
        const stale = [...this.cards.values()].filter(
          (c) => c.status === "pending" && c.projectId === (input.projectId ?? null) && c.gate === input.gate && c.action === input.action && c.target === input.target
            && c.createdAt.getTime() < archivedAt.getTime(),
        );
        if (stale.length) this.expireNow(stale.map((c) => c.id), now, "purge-card-older-archive");
      }
      // M2.5-b5b-2a-2 design note 3: with no pending twin left, the blockers are read in this same serialised step.
      if (guard.blockers) {
        const pid = input.projectId ?? null;
        const same = (c: Card) => c.projectId === pid && c.gate === input.gate && c.action === input.action && c.target === input.target;
        const all = [...this.cards.values()];
        if (!all.some((c) => same(c) && c.status === "pending")) {
          const stop = guard.blockers.stopAction;
          const stopped = !!stop && all.some((c) => c.projectId === pid && c.status === "pending" && c.action === stop && c.target === input.target);
          const code = memoryPurgeBlocker(all.filter(same), this.guardRow?.(guard.projectId) ?? null, guard.blockers, now, this.grantLive, this.periodExcluded, stopped);
          if (code) return { refused: code };
        }
      }
      // M2.5-b5c: a report card replaces its pending twin in this same serialised step, as in Postgres.
      if (guard.replacePending) {
        const twins = [...this.cards.values()]
          .filter((c) => c.status === "pending" && c.projectId === (input.projectId ?? null) && c.gate === input.gate && c.action === input.action && c.target === input.target)
          .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
        // Design note 4: a retried delivery is found by its key alone, in any status (KK may have answered it since).
        const done = guard.deliveryKey ? this.deliveries.get(guard.deliveryKey) : undefined;
        const prior = done ? this.cards.get(done) : undefined;
        if (prior) return { card: { ...prior }, created: false };
        // Design note 6: a report already raised for a newer stop (in any status: KK may have answered it) wins; this
        // older delivery writes nothing. The source must be an approved purge card of this project, the only kind whose
        // insert order is stop order (b5c-2b, the b5c-2a pre-review low).
        const mine = guard.stopSource ? this.cards.get(guard.stopSource) : undefined;
        if (!mine || mine.projectId !== guard.projectId || mine.action !== STOP_SOURCE_ACTION || mine.status !== "approved") throw new ApprovalError("replace-failed", 409);
        const same = (c: Card | undefined) => !!c && c.projectId === (input.projectId ?? null) && c.gate === input.gate && c.action === input.action && c.target === input.target;
        if ([...this.sources].some(([cid, sid]) => same(this.cards.get(cid)) && this.newerSource(sid, mine, this.cards.get(cid)?.status === "pending"))) return { refused: "stop-superseded" };
        if (twins.length) {
          const ids = twins.map((c) => c.id);
          this.expireNow(ids, now, guard.replacePending);
          return this.delivered(guard, this.raiseNow({ ...input, reason: replacedReason(input.reason, ids) }, [], { ...audit, details: { ...audit.details, supersedes: ids } }, now));
        }
        return this.delivered(guard, this.raiseNow(input, [], audit, now));
      }
      return this.raiseNow(input, [], audit, now);
    }
  }

  supersede(oldId: string, input: CardInput, audit: AuditEntry, now: Date, reason: string) {
    // One serialised step: nothing else runs between the expiry and the raise (decision 51).
    // A raise that throws undoes the expiry, as the Postgres transaction rolls back.
    return this.serial(() => {
      const old = this.cards.get(oldId);
      const before = old ? { status: old.status, decidedAt: old.decidedAt, decidedBy: old.decidedBy } : null;
      const audits = this.audit.length;
      this.expireNow([oldId], now, reason);
      try {
        return this.raiseNow(input, [], audit, now);
      } catch (e) {
        if (old && before) Object.assign(old, before);
        this.audit.length = audits;
        throw e;
      }
    });
  }

  /** Design note 4: the memory twin of the `deliveryKey` recorded in the raise's audit details in Postgres. */
  private readonly deliveries = new Map<string, string>();
  /** Design note 6: the memory twin of the `stopSource` recorded in the raise's audit details (report card id → source id). */
  private readonly sources = new Map<string, string>();
  private delivered<T extends { card: Card }>(guard: RaiseGuard, r: T): T {
    if (guard.deliveryKey) this.deliveries.set(guard.deliveryKey, r.card.id);
    if (guard.stopSource) this.sources.set(r.card.id, guard.stopSource);
    return r;
  }
  /**
   * Design notes 6–7: is the source `sid` newer than `mine`, by insert order (the memory twin of Postgres's `seq`; a Map
   * keeps insertion order), never by a clock? No recorded source, or one of another project, is older.
   */
  private newerSource(sid: string | undefined, mine: Card, pending: boolean): boolean {
    const s = sid ? this.cards.get(sid) : undefined;
    if (!s || s.projectId !== mine.projectId) return false;
    const order = [...this.cards.keys()];
    const a = order.indexOf(s.id);
    const b = order.indexOf(mine.id);
    // Codex PR263-r2: the same source is not newer, but its report wins while pending (Codex PR264-r1).
    return a > b || (a === b && pending);
  }

  private raiseNow(input: CardInput, blocks: readonly string[], audit: AuditEntry, now: Date) {
    {
      for (const t of blocks) if (!this.tasks.has(t)) throw new ApprovalError("task-not-found", 404);
      if (input.projectId && blocks.some((t) => (this.tasks.get(t)?.projectId ?? null) !== input.projectId)) {
        throw new ApprovalError("task-other-project", 409);
      }
      let card = [...this.cards.values()].find(
        (c) => c.status === "pending" && c.projectId === (input.projectId ?? null) && c.gate === input.gate && c.action === input.action && c.target === input.target,
      );
      const created = !card;
      if (!card) {
        card = {
          gate: input.gate,
          action: input.action,
          target: input.target,
          reason: input.reason,
          costUsd: input.costUsd ?? null,
          consequence: input.consequence ?? null,
          projectId: input.projectId ?? null,
          id: this.uuid(),
          status: "pending",
          decidedAt: null,
          decidedBy: null,
          confirmationHash: null,
          createdAt: now,
        };
        this.cards.set(card.id, card);
      }
      for (const t of blocks) {
        if (!this.blockers.some((b) => b.taskId === t && b.approvalId === card.id)) this.blockers.push({ taskId: t, approvalId: card.id });
        const task = this.tasks.get(t);
        if (task && (task.status === "ready" || task.status === "blocked" || task.status === "running")) task.status = "blocked";
      }
      this.audit.push(audit);
      return { card: { ...card }, created };
    }
  }

  async get(id: string) {
    const c = this.cards.get(id);
    return c ? { ...c } : null;
  }

  async list(f: ListFilter) {
    let all = [...this.cards.values()].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || (a.id < b.id ? 1 : -1));
    // Decision 55 (Codex PR240-r51): as in the Postgres store, the cursor is found before any filter, so a page resumes
    // after a card whose status changed since (e.g. one the caller has just expired) instead of returning nothing.
    if (f.cursor) {
      const i = all.findIndex((c) => c.id === f.cursor);
      all = i < 0 ? [] : all.slice(i + 1);
    }
    if (f.status) all = all.filter((c) => c.status === f.status);
    if (f.projectId) all = all.filter((c) => c.projectId === f.projectId);
    if (f.gate) all = all.filter((c) => c.gate === f.gate);
    if (f.action !== undefined) all = all.filter((c) => c.action === f.action);
    if (f.target !== undefined) all = all.filter((c) => c.target === f.target);
    return all.slice(0, f.limit).map((c) => ({ ...c }));
  }

  async blockedTasks(approvalId: string) {
    return this.blockers.filter((b) => b.approvalId === approvalId).map((b) => ({ ...(this.tasks.get(b.taskId) as { id: string; title: string; status: TaskState }) }));
  }

  async comments(approvalId: string) {
    return this.commentsList.filter((c) => c.approvalId === approvalId).map((c) => ({ ...c }));
  }

  decide(
    id: string,
    d: { status: "approved" | "rejected"; by: string; at: Date; confirmationHash?: string | null; comment?: string | null },
    audit: AuditEntry,
  ) {
    return this.serial(() => {
      const card = this.cards.get(id);
      if (!card || card.status !== "pending") return null;
      card.status = d.status;
      card.decidedAt = d.at;
      card.decidedBy = d.by;
      if (d.confirmationHash) card.confirmationHash = d.confirmationHash;
      if (d.comment) this.commentsList.push({ id: this.uuid(), approvalId: id, author: d.by, body: d.comment, createdAt: d.at });
      if (d.status === "approved") {
        for (const b of this.blockers.filter((x) => x.approvalId === id)) {
          const others = this.blockers.filter((x) => x.taskId === b.taskId && x.approvalId !== id);
          const stillWaiting = others.some((o) => this.cards.get(o.approvalId)?.status !== "approved");
          const task = this.tasks.get(b.taskId);
          if (task && task.status === "blocked" && !stillWaiting) task.status = "ready";
        }
      }
      this.audit.push(audit);
      return { ...card };
    });
  }

  comment(approvalId: string, author: string, body: string, at: Date) {
    return this.serial(() => {
      if (!this.cards.has(approvalId)) return null;
      const c = { id: this.uuid(), approvalId, author, body, createdAt: at };
      this.commentsList.push(c);
      return { ...c };
    });
  }

  expire(before: Date, at: Date) {
    return this.serial(() => {
      const ids: string[] = [];
      for (const c of this.cards.values()) {
        if (c.status === "pending" && c.createdAt.getTime() < before.getTime()) {
          c.status = "expired";
          c.decidedAt = at;
          c.decidedBy = "system:expiry";
          ids.push(c.id);
          this.audit.push({ action: "approval.expired", summary: `Expired: ${c.action}`, details: { gate: c.gate } });
        }
      }
      return ids;
    });
  }

  expireIds(ids: readonly string[], at: Date, reason: string) {
    return this.serial(() => this.expireNow(ids, at, reason));
  }

  private expireNow(ids: readonly string[], at: Date, reason: string) {
    {
      const out: string[] = [];
      for (const id of [...new Set(ids)].sort()) {
        const c = this.cards.get(id);
        if (!c || c.status !== "pending") continue;
        c.status = "expired";
        c.decidedAt = at;
        c.decidedBy = "system:expiry";
        out.push(id);
        this.audit.push({ action: "approval.expired", summary: `Expired: ${c.action}`, details: { gate: c.gate, approvalId: id, reason } });
      }
      return out;
    }
  }
}

const ACTOR_OF: Record<string, "kk" | "system"> = { "approval.approved": "kk", "approval.rejected": "kk", "approval.comment": "kk" };

function toCard(r: any): Card {
  return {
    id: r.id,
    gate: r.gate,
    action: r.action,
    target: r.target,
    reason: r.reason,
    costUsd: r.costUsd == null ? null : String(r.costUsd),
    consequence: r.consequence ?? null,
    projectId: r.projectId ?? null,
    status: r.status,
    decidedAt: r.decidedAt ?? null,
    decidedBy: r.decidedBy ?? null,
    confirmationHash: r.confirmationHash ?? null,
    createdAt: r.createdAt,
  };
}

/** The advisory-lock key a raise takes, so two raises of one gate, action and target serialise (decision 51 reuses it). */
function raiseKey(input: CardInput): string {
  return `devos:approval:${input.projectId ?? "-"}:${input.gate}:${input.action}:${input.target}`;
}

async function audit(tx: any, a: AuditEntry, projectId: string | null): Promise<void> {
  await tx.auditEvent.create({
    data: { actor: ACTOR_OF[a.action] ?? "system", action: a.action, summary: a.summary.slice(0, 500), details: a.details, projectId },
  });
}

/**
 * Postgres store. Every operation runs in one transaction bounded by `timeout`, `maxWait` and a transaction-local
 * `statement_timeout` (ADR-0011 timeouts). `raise` serialises on an advisory lock per dedupe key so two raises of the
 * same card cannot both create it; `decide` locks the card row (`SELECT … FOR UPDATE`) and then the blocked task rows
 * in id order, so concurrent decisions serialise and a task blocked by two cards approved at once still becomes ready.
 */
export class PrismaApprovalStore implements ApprovalStore {
  constructor(
    private readonly db: { $transaction<T>(fn: (tx: any) => Promise<T>, o?: { timeout?: number; maxWait?: number }): Promise<T> },
    private readonly timeoutMs = 10_000,
  ) {}

  /** The options every transaction of this store gets (one place, so `stepBoundMs` cannot drift from them). */
  private get txOptions(): { timeout: number; maxWait: number } {
    return { timeout: this.timeoutMs, maxWait: this.timeoutMs };
  }

  /**
   * DEVOS-185: the longest one write of this store can take, from the call to its commit or rollback: the wait for a
   * connection (`maxWait`) plus the transaction itself (`timeout`). Callers that hold a lock across a write size the
   * hold with this (M2.2-d3c2's requirements project hold).
   */
  get stepBoundMs(): number {
    const o = this.txOptions;
    return o.maxWait + o.timeout;
  }

  private tx<T>(fn: (tx: any) => Promise<T>): Promise<T> {
    return this.db.$transaction(
      async (t: any) => {
        await t.$queryRaw`SELECT set_config('statement_timeout', ${String(this.timeoutMs)}, true) AS statement_timeout`;
        return fn(t);
      },
      this.txOptions,
    );
  }

  raise(input: CardInput, blocks: readonly string[], a: AuditEntry, now: Date) {
    return this.tx(async (tx) => {
      await lockForPurgeCardIn(tx, input);
      return this.raiseIn(tx, input, blocks, a, now);
    });
  }

  supersede(oldId: string, input: CardInput, a: AuditEntry, now: Date, reason: string) {
    return this.tx(async (tx) => {
      // Decision 51: the raise's advisory lock is taken first (it is re-entrant within the transaction), so this keeps
      // the order a plain raise uses (advisory lock, then the twin row) and cannot deadlock against one.
      // M2.5-b5b-2 decision 7 (β3): a project purge card takes the lifecycle lock before that, as every raise of one does.
      await lockForPurgeCardIn(tx, input);
      await tx.$queryRaw`SELECT 1 AS locked FROM (SELECT pg_advisory_xact_lock(hashtext(${raiseKey(input)}))) AS l`;
      await this.expireIn(tx, [oldId], now, reason);
      return this.raiseIn(tx, input, [], a, now);
    });
  }

  raiseGuarded(input: CardInput, a: AuditEntry, guard: RaiseGuard, now: Date) {
    return this.tx(async (tx) => {
      // The lifecycle lock first (bounded by this transaction's statement_timeout), then the raise's own key, the order
      // no other path reverses: Archive, Restore and Purge hold the session form of this lock and never raise a card.
      await tx.$queryRawUnsafe(PROJECT_LOCK_SQL, guard.projectId);
      // Codex PR242-r1 (2): the archive is compared in Postgres at the column's full precision, never as a JS Date, so
      // a stored value that differs from the caller's snapshot below the millisecond is another archive.
      // Codex PR242-r6/r7 (decision 11): FOR NO KEY UPDATE holds the row until the card commits, so a write that takes no
      // lifecycle lock (Keep archived moving purge_after) either commits first and is read here, or waits for this
      // transaction. It does not block FOR KEY SHARE, so a decision or expiry holding a twin card while its audit_event
      // insert checks the project foreign key never deadlocks against this raise.
      // M2.5-b5b decision 1 (β3): the database clock, cut to whole milliseconds as Archive cuts `archived_at`, read once
      // under the lock; it runs the due check, the clock check and dates the card, so all compare with database-clock
      // row times. The caller's app-clock `now` is unused here.
      const rows: { stage: string; archivedAt: Date | null; purgeAfter: Date | null; sameArchive: boolean | null; dbNow: unknown }[] = await tx.$queryRaw`
        SELECT stage::text AS stage, archived_at AS "archivedAt", purge_after AS "purgeAfter",
          (archived_at = ${guard.archivedAt}::timestamptz) AS "sameArchive",
          date_trunc('milliseconds', clock_timestamp()) AS "dbNow"
        FROM project WHERE id = ${guard.projectId}::uuid FOR NO KEY UPDATE`;
      // M2.5-b5e decision 21: a cycle that already has its card gets that card back, under this lock, whatever the
      // archive now is (a Restore and re-archive in between never yields a second card for one cycle).
      if (guard.bindCycle !== undefined) {
        const bound = await readCycleCardIn(tx, guard.projectId, guard.bindCycle);
        if (bound) {
          const c = await tx.approval.findUnique({ where: { id: bound } });
          return c ? { card: toCard(c), created: false } : { refused: "cycle-card-missing" };
        }
      }
      const row = rows[0];
      if (!row) return { refused: "project-not-found" };
      if (row.stage === "archived" && row.archivedAt && row.sameArchive !== true) return { refused: "archive-changed" };
      // M2.5-b5b decision 1 (β3, supersedes b5a decisions 9 and 10 here): the due check and the card's date use `at`, the
      // one database clock that also stamps `archived_at` and `purge_after` (Codex PR242-r4's one-clock rule, kept).
      const at = row.dbNow instanceof Date && Number.isFinite(row.dbNow.getTime()) ? row.dbNow : null;
      if (!at) throw new ApprovalError("clock-unreadable", 503);
      const code = guardRefusal(row, guard, at);
      if (code) return { refused: code };
      // M2.5-b5e decision 21 item 10 (Codex PR245-r4), widened by design note 6(a) (Codex PR253-r5), now on the database
      // clock: a clock behind the current archive would date a new card before `archived_at`, a card no purge of this
      // archive can use. Every guarded raise, cycle or not, is refused here, before the reuse read, the stale-twin expiry
      // below or any write. After β3 this happens only for an archive stamped ahead by the app clock before β3; the card
      // is never floored at the archive (b5b decision 12's floor is replaced by this refusal, design note 6(a)).
      if (clockBehindArchive(row.archivedAt, at)) return { refused: "clock-behind-archive" };
      // DEVOS-254 decision 34 (Codex PR239-r36): under the lock, the oldest card of this project, action and target
      // since `reuseSince` (any status) is returned, not doubled. Every purge-card raise takes this lock (M2.5-b5a), so
      // none can commit between this read and the insert below.
      const from = reuseFrom(guard, row.archivedAt);
      if (from) {
        // M2.5-b5b decision 15 (Codex PR244-r3): never a card an Archive retired, however its time sorts.
        const ids: { id: string }[] = await tx.$queryRawUnsafe(
          `SELECT a.id::text AS id FROM approval a WHERE a.project_id IS NOT DISTINCT FROM $1::uuid AND a.gate::text = $2 AND a.action = $3 AND a.target = $4
             AND a.created_at >= $5::timestamptz AND ${NOT_RETIRED_SQL} ORDER BY a.created_at ASC, a.id ASC LIMIT 1`,
          input.projectId ?? null, input.gate, input.action, input.target, from);
        const had = ids[0] ? await tx.approval.findUnique({ where: { id: ids[0].id } }) : null;
        if (had) {
          // Decision 21: the reused card is bound to the cycle in this same transaction.
          if (guard.bindCycle !== undefined && boundable(had.createdAt, row.archivedAt)) await bindCycleCardIn(tx, guard.projectId, guard.bindCycle, had.id);
          return { card: toCard(had), created: false };
        }
      }
      // Codex PR252-r4 (medium), design note 5: a pending twin that is not the current archive's card (raised before the
      // `archived_at` read under this lock, or one an Archive retired: `CURRENT_ARCHIVE_CARD_SQL` is false) is never
      // handed back as this archive's card, since the executor would never act on its approval. It is expired here, in
      // this transaction and under the lifecycle lock, so `raiseIn` below raises a fresh card. A cycle raise keeps item
      // 10 (it refuses such a twin and retries) and is left unchanged. The scan has no LIMIT: it is bounded by one
      // project's pending purge cards (design note 4), and `expireIn` locks the ids in id order. The raise's advisory key is
      // taken first (re-entrant, `raiseIn` takes it again), so the order is the one `supersede` and a plain raise use
      // (advisory key, then the twin rows) and a plain raise that holds the key while it locks its twin cannot deadlock
      // against this expiry.
      if (guard.bindCycle === undefined && isProjectPurgeCard(input) && row.archivedAt) {
        await tx.$queryRaw`SELECT 1 AS locked FROM (SELECT pg_advisory_xact_lock(hashtext(${raiseKey(input)}))) AS l`;
        const stale: { id: string }[] = await tx.$queryRawUnsafe(
          `SELECT a.id::text AS id FROM approval a JOIN project p ON p.id = a.project_id
            WHERE a.status = 'pending' AND a.project_id = $1::uuid
              AND a.gate::text = $2 AND a.action = $3 AND a.target = $4 AND NOT ${CURRENT_ARCHIVE_CARD_SQL}
            ORDER BY a.id`,
          input.projectId ?? null, input.gate, input.action, input.target);
        if (stale.length) await this.expireIn(tx, stale.map((s) => s.id), at, "purge-card-older-archive");
      }
      // M2.5-b5b decision 1 (β3): dated by the database clock read under the lock (`at`), with no floor (decision 10).
      // M2.5-b5b-2a-2 design note 3: with `blockers`, `raiseIn` reads them after its pending-twin lock (see there).
      const blockers = guard.blockers;
      // M2.5-b5c (DEVOS-255): a report card (the stop report) replaces its pending twin here, under the lifecycle lock and
      // the raise's key (taken first, the order `supersede` and `raiseIn` use), in id order, so the expiry and the new
      // card commit together or not at all. The same report (a retried delivery) is returned, never doubled.
      if (guard.replacePending) {
        await tx.$queryRaw`SELECT 1 AS locked FROM (SELECT pg_advisory_xact_lock(hashtext(${raiseKey(input)}))) AS l`;
        // Design note 4 (Codex PR261-r3): a retried delivery is found only by its key, in the audit row of the raise
        // that committed it, and returned in whatever status it now has. Text and dates never decide it.
        const done: { id: string }[] = await tx.$queryRaw`
          SELECT details->>'approvalId' AS id FROM audit_event
          WHERE project_id = ${guard.projectId}::uuid AND action = 'approval.raised' AND details->>'deliveryKey' = ${guard.deliveryKey ?? ""}
            AND details->>'approvalId' IS NOT NULL
          ORDER BY occurred_at, id LIMIT 1`;
        if (done.length) {
          const c = await tx.approval.findUnique({ where: { id: done[0]!.id } });
          // The key's card is gone (cards are never deleted): a fault, never a second report under the same key.
          if (!c) throw new ApprovalError("replace-failed", 409);
          return { card: toCard(c), created: false };
        }
        const twins: { id: string }[] = await tx.$queryRaw`
          SELECT id::text AS id FROM approval
          WHERE status = 'pending' AND project_id IS NOT DISTINCT FROM ${input.projectId ?? null}::uuid AND gate = ${input.gate}::gate
            AND action = ${input.action} AND target = ${input.target}
          ORDER BY id FOR UPDATE`;
        // Design note 6 (Codex PR261-r5): the order of two stops is the order of their sources, read here under the lock,
        // never the order their deliveries arrive in. The source is an approved purge card; it is never deleted.
        // The source must be an approved purge card of this project, the only kind whose insert order is stop order
        // (b5c-2b, the b5c-2a pre-review low).
        const mine: { id: string }[] = await tx.$queryRaw`SELECT id::text AS id FROM approval WHERE id = ${guard.stopSource ?? ""}::uuid AND project_id = ${guard.projectId}::uuid
          AND action = ${STOP_SOURCE_ACTION} AND status = 'approved'`;
        if (!mine.length) throw new ApprovalError("replace-failed", 409);
        // A report already raised for a newer stop, in any status (KK may have answered it, or it expired), wins: this
        // older delivery writes nothing. A report with no recorded source (legacy, or raised before b5c-2) is older.
        // Every recorded source is a uuid validated at the raise, so the cast is safe and uses the primary key.
        // Design note 7 (Codex PR263-r1): "newer" is the source's insert order (`seq`, a sequence), never a clock, which can
        // step back. Purge cards of a project are inserted under its lifecycle lock, so their seq order is their order.
        // Codex PR263-r2: a report already raised for the same source wins too (`>=`). One approval stops once per
        // process; a second process's run of the same approval (it lost the race for the grant) is not a newer cause.
        // Codex PR264-r1: a same-source report wins only while it is pending (as main dedupes); once KK has closed it,
        // a later delivery of that source is raised, so a closed duplicate never hides the real cause for good.
        const newer: { n: number }[] = await tx.$queryRaw`
          SELECT count(*)::int AS n FROM audit_event e
          JOIN approval c ON c.id = (e.details->>'approvalId')::uuid
          JOIN approval s ON s.id = (e.details->>'stopSource')::uuid AND s.project_id = ${guard.projectId}::uuid
          JOIN approval m ON m.id = ${guard.stopSource ?? ""}::uuid
          WHERE e.project_id = ${guard.projectId}::uuid AND e.action = 'approval.raised' AND e.details ? 'stopSource'
            AND c.project_id IS NOT DISTINCT FROM ${input.projectId ?? null}::uuid AND c.gate = ${input.gate}::gate
            AND c.action = ${input.action} AND c.target = ${input.target}
            AND (s.seq > m.seq OR (s.seq = m.seq AND c.status = 'pending'))`;
        if ((newer[0]?.n ?? 0) > 0) return { refused: "stop-superseded" };
        if (twins.length) {
          const ids = twins.map((t) => t.id);
          const gone = await this.expireIn(tx, ids, at, guard.replacePending);
          // Every twin was locked above, so each is still pending and is expired; anything else is a fault, rolled back.
          if (gone.length !== ids.length) throw new ApprovalError("replace-failed", 409);
          return this.raiseIn(tx, { ...input, reason: replacedReason(input.reason, ids) }, [], { ...a, details: { ...a.details, supersedes: ids } }, at, true);
        }
      }
      const r = await this.raiseIn(tx, input, [], a, at, true, blockers ? (t: any) => purgeBlockerIn(t, input, guard.projectId, at, blockers) : undefined);
      if ("refused" in r) return r;
      // Decision 21: the raised (or pending-twin) card is bound to the cycle in the transaction that commits it.
      if (guard.bindCycle !== undefined) {
        // Item 10 (Codex PR245-r4): a card that cannot be bound (a pending twin from an earlier archive) rolls the whole
        // transaction back, so a cycle raise never commits a card without its binding.
        if (!boundable(r.card.createdAt, row.archivedAt)) throw new ApprovalError("cycle-card-unbound", 409);
        // M2.5-b5b decision 25 (Codex PR246-r3): nor a pending twin an Archive retired (decision 15), by id.
        if (!r.created) {
          const live: { id: string }[] = await tx.$queryRawUnsafe(`SELECT a.id::text AS id FROM approval a WHERE a.id = $1::uuid AND ${NOT_RETIRED_SQL}`, r.card.id);
          if (live.length !== 1) throw new ApprovalError("cycle-card-unbound", 409);
        }
        await bindCycleCardIn(tx, guard.projectId, guard.bindCycle, r.card.id);
      }
      return r;
    });
  }

  /**
   * `dbDated`: `now` is already the database clock (the guarded raise's `at`, read under the lifecycle lock). Otherwise
   * a new project purge card is dated here by the database clock (M2.5-b5b-2 decision 7, Codex PR248-r4; β3).
   */
  private async raiseIn(tx: any, input: CardInput, blocks: readonly string[], a: AuditEntry, now: Date, dbDated?: boolean): Promise<{ card: Card; created: boolean }>;
  private async raiseIn(tx: any, input: CardInput, blocks: readonly string[], a: AuditEntry, now: Date, dbDated: boolean, precheck: ((tx: any) => Promise<string | null>) | undefined): Promise<{ card: Card; created: boolean } | { refused: string }>;
  private async raiseIn(tx: any, input: CardInput, blocks: readonly string[], a: AuditEntry, now: Date, dbDated = false, precheck?: (tx: any) => Promise<string | null>): Promise<{ card: Card; created: boolean } | { refused: string }> {
    {
      const projectId = input.projectId ?? null;
      await tx.$queryRaw`SELECT 1 AS locked FROM (SELECT pg_advisory_xact_lock(hashtext(${raiseKey(input)}))) AS l`;
      const ids = [...new Set(blocks)];
      if (ids.length) {
        const found = await tx.task.findMany({ where: { id: { in: ids } }, select: { id: true, projectId: true } });
        if (found.length !== ids.length) throw new ApprovalError("task-not-found", 404);
        // A project card blocks only that project's tasks (pre-review finding 8).
        if (projectId && found.some((t: { projectId: string | null }) => t.projectId !== projectId)) {
          throw new ApprovalError("task-other-project", 409);
        }
      }
      // Lock the pending twin before any task row, the same order `decide` uses, and re-check it under the lock: a
      // concurrent approve that committed first leaves it decided, and then a fresh card is created, so a new
      // blocker never lands on an already-approved card (pre-review finding 1).
      const twins: { id: string }[] = await tx.$queryRaw`
        SELECT id::text AS id FROM approval
        WHERE status = 'pending' AND project_id IS NOT DISTINCT FROM ${projectId}::uuid AND gate = ${input.gate}::gate
          AND action = ${input.action} AND target = ${input.target}
        ORDER BY created_at, id LIMIT 1 FOR UPDATE`;
      let row = twins.length ? await tx.approval.findFirst({ where: { id: twins[0]!.id, status: "pending" } }) : null;
      const created = !row;
      // M2.5-b5b-2a-2 design note 3: with no pending twin after its `FOR UPDATE` read (a `decide` holding it has
      // committed, and this next statement sees its result), every blocker is read now, in this transaction. Every new
      // purge card takes the same locks, so none can commit between this read and the insert. A refusal writes nothing.
      if (!row && precheck) {
        const code = await precheck(tx);
        if (code) return { refused: code };
      }
      const purgeCard = isProjectPurgeCard(input);
      if (!row) {
        // M2.5-b5b-2 decision 7 (β3): every purge-card date is made in Postgres, on the clock that stamps `archived_at`.
        const createdAt = purgeCard && projectId && !dbDated ? await purgeCardDateIn(tx) : now;
        row = await tx.approval.create({
          data: {
            gate: input.gate,
            action: input.action,
            target: input.target,
            reason: input.reason,
            costUsd: input.costUsd ?? null,
            consequence: input.consequence ?? null,
            projectId,
            createdAt,
          },
        });
      }
      if (ids.length) {
        // Task rows are locked in id order after the card, the same order `decide` uses, so a raise and an approve
        // sharing tasks cannot deadlock (pre-review r2).
        await tx.$queryRaw`SELECT id FROM task WHERE id = ANY(${ids}::uuid[]) ORDER BY id FOR NO KEY UPDATE`;
        await tx.taskBlocker.createMany({ data: ids.map((taskId) => ({ taskId, approvalId: row.id })), skipDuplicates: true });
        await tx.task.updateMany({ where: { id: { in: ids }, status: { in: ["ready", "blocked", "running"] } }, data: { status: "blocked" } });
      }
      await audit(tx, { ...a, details: { ...a.details, approvalId: row.id } }, projectId);
      // M2.5-b5b-1 decision 27: every new project purge card, whichever path raises it (the guarded raise, or a plain
      // raise such as KK's early ask), records its proof window's start in the transaction that inserts it. A pending
      // twin returned instead keeps the record of its own raise, or has none (raised before this version: no proof).
      if (created && purgeCard && projectId) {
        await recordPurgeRaiseIn(tx, projectId, row.id);
      }
      return { card: toCard(row), created };
    }
  }

  get(id: string) {
    return this.tx(async (tx) => {
      const r = await tx.approval.findUnique({ where: { id } });
      return r ? toCard(r) : null;
    });
  }

  list(f: ListFilter) {
    return this.tx(async (tx) => {
      const where: Record<string, unknown> = {};
      if (f.status) where.status = f.status;
      if (f.projectId) where.projectId = f.projectId;
      if (f.gate) where.gate = f.gate;
      if (f.action !== undefined) where.action = f.action;
      if (f.target !== undefined) where.target = f.target;
      if (f.cursor) {
        const c = await tx.approval.findUnique({ where: { id: f.cursor }, select: { id: true, createdAt: true } });
        if (!c) return [];
        where.OR = [{ createdAt: { lt: c.createdAt } }, { createdAt: c.createdAt, id: { lt: c.id } }];
      }
      const rows = await tx.approval.findMany({ where, orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: f.limit });
      return rows.map(toCard);
    });
  }

  blockedTasks(approvalId: string) {
    return this.tx(async (tx) => {
      const rows = await tx.taskBlocker.findMany({
        where: { approvalId },
        select: { task: { select: { id: true, title: true, status: true } } },
        orderBy: { taskId: "asc" },
      });
      return rows.map((r: any) => ({ id: r.task.id, title: r.task.title, status: r.task.status as TaskState }));
    });
  }

  comments(approvalId: string) {
    return this.tx(async (tx) => {
      const rows = await tx.approvalComment.findMany({ where: { approvalId }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
      return rows.map((c: any) => ({ id: c.id, approvalId: c.approvalId, author: c.author, body: c.body, createdAt: c.createdAt }));
    });
  }

  decide(
    id: string,
    d: { status: "approved" | "rejected"; by: string; at: Date; confirmationHash?: string | null; comment?: string | null },
    a: AuditEntry,
  ) {
    return this.tx(async (tx) => {
      const locked: { id: string }[] = await tx.$queryRaw`SELECT id::text AS id FROM approval WHERE id = ${id}::uuid FOR UPDATE`;
      if (!locked.length) return null;
      const cur = await tx.approval.findUnique({ where: { id } });
      if (!cur || cur.status !== "pending") return null;
      const row = await tx.approval.update({
        where: { id },
        data: { status: d.status, decidedAt: d.at, decidedBy: d.by, ...(d.confirmationHash ? { confirmationHash: d.confirmationHash } : {}) },
      });
      if (d.comment) await tx.approvalComment.create({ data: { approvalId: id, author: d.by, body: d.comment, createdAt: d.at } });
      if (d.status === "approved") {
        const blocked: { taskId: string }[] = await tx.taskBlocker.findMany({ where: { approvalId: id }, select: { taskId: true }, orderBy: { taskId: "asc" } });
        const taskIds = blocked.map((b) => b.taskId);
        if (taskIds.length) {
          // Lock the tasks (id order), then read the other blockers: a concurrent approval of another blocker of the
          // same task has either committed (we see `approved`) or waits for us (and then sees ours).
          await tx.$queryRaw`SELECT id FROM task WHERE id = ANY(${taskIds}::uuid[]) ORDER BY id FOR NO KEY UPDATE`;
          const waiting: { taskId: string }[] = await tx.taskBlocker.findMany({
            where: { taskId: { in: taskIds }, approvalId: { not: id }, approval: { status: { not: "approved" } } },
            select: { taskId: true },
          });
          const still = new Set(waiting.map((w) => w.taskId));
          const free = taskIds.filter((t) => !still.has(t));
          if (free.length) await tx.task.updateMany({ where: { id: { in: free }, status: "blocked" }, data: { status: "ready" } });
        }
      }
      await audit(tx, { ...a, details: { ...a.details, approvalId: id } }, row.projectId ?? null);
      return toCard(row);
    });
  }

  comment(approvalId: string, author: string, body: string, at: Date) {
    return this.tx(async (tx) => {
      const card = await tx.approval.findUnique({ where: { id: approvalId }, select: { id: true, projectId: true } });
      if (!card) return null;
      const c = await tx.approvalComment.create({ data: { approvalId, author, body, createdAt: at } });
      await audit(tx, { action: "approval.comment", summary: "Comment on decision card", details: { approvalId } }, card.projectId ?? null);
      return { id: c.id, approvalId: c.approvalId, author: c.author, body: c.body, createdAt: c.createdAt };
    });
  }

  recordAudit(a: AuditEntry) {
    return this.tx(async (tx) => {
      await audit(tx, a, null);
    });
  }

  expire(before: Date, at: Date) {
    return this.tx(async (tx) => {
      const rows: { id: string }[] = await tx.$queryRaw`
        SELECT id::text AS id FROM approval WHERE status = 'pending' AND created_at < ${before} ORDER BY id FOR UPDATE SKIP LOCKED`;
      const ids: string[] = [];
      for (const { id } of rows) {
        const r = await tx.approval.update({ where: { id }, data: { status: "expired", decidedAt: at, decidedBy: "system:expiry" } });
        await audit(tx, { action: "approval.expired", summary: `Expired: ${r.action}`.slice(0, 500), details: { gate: r.gate, approvalId: id } }, r.projectId ?? null);
        ids.push(id);
      }
      return ids;
    });
  }

  expireIds(ids: readonly string[], at: Date, reason: string) {
    return this.tx((tx) => this.expireIn(tx, ids, at, reason));
  }

  private async expireIn(tx: any, ids: readonly string[], at: Date, reason: string): Promise<string[]> {
    const sorted = [...new Set(ids)].sort();
    {
      // FOR UPDATE (not SKIP LOCKED) in id order: a concurrent decide on one of these rows finishes first, and the
      // WHERE is re-checked on the committed row, so a card it approved or rejected is not selected here.
      const rows: { id: string; action: string; gate: string; projectId: string | null }[] = await tx.$queryRaw`
        SELECT id::text AS id, action, gate::text AS gate, project_id::text AS "projectId"
        FROM approval WHERE id = ANY(${sorted}::uuid[]) AND status = 'pending' ORDER BY id FOR UPDATE`;
      if (!rows.length) return [];
      // One update and one audit insert for the whole batch (pre-review: 500 cards x 2 round trips could outrun the
      // transaction timeout).
      const out = rows.map((r) => r.id);
      await tx.approval.updateMany({ where: { id: { in: out } }, data: { status: "expired", decidedAt: at, decidedBy: "system:expiry" } });
      await tx.auditEvent.createMany({
        data: rows.map((r) => ({
          actor: "system",
          action: "approval.expired",
          summary: `Expired: ${r.action}`.slice(0, 500),
          details: { gate: r.gate, approvalId: r.id, reason },
          projectId: r.projectId ?? null,
        })),
      });
      return out;
    }
  }
}
