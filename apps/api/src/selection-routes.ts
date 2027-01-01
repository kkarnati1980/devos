// S5-c3-a (docs/modules/S5.md, rule 27): KK's override of a project's build-rule selection. POST only asks for the run:
// his words go into the audit trail and the journal row goes back to `pending`, in one transaction. The job does the rest.
import { Body, Controller, Get, HttpCode, Inject, Param, Post } from "@nestjs/common";
import { httpError } from "./auth.js";
import { errorCode } from "./provision-routes.js";
import { looksSecret } from "./notify.js";
import { OVERRIDE_ACTION, SELECTION_STAGES, SELECTION_STEP, lastOverride, spentMicro, type Override } from "./selection-runtime.js";
import type { KkInstruction } from "./selector-port.js";
import { writeAudit } from "./settings.js";

export const SELECTION = Symbol("devos:selection");
/** USD, in whole cents. The lower bound is the cap every project starts with (rule 15). */
export const CAP_MIN = 0.5;
export const CAP_MAX = 5;
const REASON_MAX = 500;
const SLUG = /^[a-z0-9-]{2,40}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * What the project page shows. `status` is null before the first run has ended; `code` is the fixed code of a failed one;
 * `inForce`: the project has a selection, whatever became of the last run; `kept`: the modules a failed request still asks for.
 */
export interface SelectionState { projectId: string; paused: boolean; status: "pending" | "done" | "failed" | null; code: string | null; inForce: boolean; kept: string[]; capUsd: number; spentUsd: number }
export type OverrideResult = "queued" | "not-found" | "not-building" | "not-chosen-yet" | "pending";
export interface SelectionServices {
  /** Null when the job is off. */
  store: { request(projectId: string, o: Override): Promise<OverrideResult>; state(slug: string): Promise<SelectionState | null> } | null;
  /** The modules KK may name, with their plain names: the catalogue without the floor, which is always on. */
  modules: ReadonlyMap<string, string>;
  /** Rule 23's redaction (`@devos/provision`'s `redactRequirements`). KK's reasons reach the audit trail, the models and the repo, so a reason it would change is refused (F1). No redaction → POST answers 503. */
  redact?: ((text: string) => { lines: readonly number[] }) | null;
  /** Rule 18's `oneLine` (`@devos/selector`): what the loop makes of KK's reason. The route checks and stores that, so what it checked is what the models and the repo get. No normalizer → POST answers 503. */
  normalize?: ((text: string) => string) | null;
}

/** The body, or the fixed code of what is wrong with it. */
export function parseOverride(body: unknown, modules: { has(id: string): boolean; size: number }, redact?: (text: string) => { lines: readonly number[] }, normalize?: (text: string) => string): Override | string {
  const record = (v: unknown, keys: readonly string[]): Record<string, unknown> | null =>
    typeof v === "object" && v !== null && !Array.isArray(v) && Object.keys(v).every((k) => keys.includes(k)) ? (v as Record<string, unknown>) : null;
  const b = record(body, ["instructions", "capUsd"]);
  if (!b || !Array.isArray(b.instructions) || b.instructions.length > modules.size) return "invalid:body";
  // A key that is present must have its type (Codex PR577-r3): only an absent `capUsd` means "keep the cap"; `null` is refused.
  if ("capUsd" in b && typeof b.capUsd !== "number") return "invalid:capUsd";
  const cap = "capUsd" in b ? (b.capUsd as number) : null;
  if (cap !== null && !(typeof cap === "number" && cap >= CAP_MIN && cap <= CAP_MAX && Math.abs(cap * 100 - Math.round(cap * 100)) < 1e-6)) return "invalid:capUsd";
  if (b.instructions.length === 0 && cap === null) return "invalid:instructions";
  const out = new Map<string, KkInstruction>();
  for (const raw of b.instructions as unknown[]) {
    const i = record(raw, ["module", "do", "level", "reason"]);
    if (!i || typeof i.module !== "string" || !modules.has(i.module) || out.has(i.module)) return "invalid:module";
    if (typeof i.reason !== "string" || i.reason.length > REASON_MAX || /[\0\p{Cs}]/u.test(i.reason)) return "invalid:reason";
    // Design note "What is checked is what is used" (Codex PR577-r2): the loop reads KK's reason through rule 18's
    // `oneLine`, which joins lines and drops characters shown as nothing. So the reason is normalized here, and the
    // normalized text is what must hold a word, what both secret checks read (as well as the raw text), and what is stored.
    const reason = normalize ? normalize(i.reason) : i.reason;
    if (!/[\p{L}\p{N}]/u.test(reason)) return "invalid:reason";
    // Postgres stores neither a NUL nor half a character (above). It is committed to the project's repo.
    // F1 (Codex PR576-r1): M1.6's check and rule 23's redaction, which knows more key shapes (Stripe, Slack and others).
    if ([i.reason, reason].some((t) => looksSecret(t) || (redact && redact(t).lines.length > 0))) return "reason-contains-secret";
    if (i.do === "add" && (i.level === "lite" || i.level === "full")) out.set(i.module, { module: i.module, do: "add", level: i.level, reason });
    else if (i.do === "drop" && i.level === undefined) out.set(i.module, { module: i.module, do: "drop", reason });
    else return "invalid:instructions";
  }
  return { instructions: [...out.values()], capUsd: cap as number | null };
}

@Controller("projects")
export class SelectionController {
  constructor(@Inject(SELECTION) private readonly svc: SelectionServices) {}

  /** S5-c3-b: the project page's panel. A job that is off is an ordinary answer, as for the Linear links. */
  @Get("by-slug/:slug/selection")
  async state(@Param("slug") slug: string) {
    if (!SLUG.test(slug)) throw httpError(400, "invalid:slug");
    if (!this.svc.store) return { enabled: false };
    const s = await this.svc.store.state(slug).catch(() => { throw httpError(503, "selection-store-failed"); });
    if (!s) throw httpError(404, "project-not-found");
    return { enabled: true, ...s, capMinUsd: CAP_MIN, capMaxUsd: CAP_MAX, modules: [...this.svc.modules].map(([id, name]) => ({ id, name })) };
  }

  @Post(":id/selection")
  @HttpCode(202)
  async override(@Param("id") id: string, @Body() body: unknown) {
    if (!UUID.test(id)) throw httpError(400, "invalid:id");
    if (!this.svc.store || !this.svc.redact || !this.svc.normalize) throw httpError(503, "selection-not-configured");
    const o = parseOverride(body, this.svc.modules, this.svc.redact, this.svc.normalize);
    if (typeof o === "string") throw httpError(400, o);
    const r = await this.svc.store.request(id, o).catch(() => { throw httpError(503, "selection-store-failed"); });
    if (r === "not-found") throw httpError(404, "project-not-found");
    if (r !== "queued") throw httpError(409, `selection-${r}`);
    return { queued: true };
  }
}

export class PrismaSelectionOverrides {
  constructor(private readonly db: { $transaction<T>(fn: (tx: any) => Promise<T>, o?: { timeout?: number; maxWait?: number }): Promise<T> }, private readonly timeoutMs: number) {}

  state(slug: string): Promise<SelectionState | null> {
    return this.db.$transaction(async (tx: any) => {
      await tx.$queryRaw`SELECT set_config('statement_timeout', ${String(Math.floor(this.timeoutMs))}, true) AS statement_timeout`;
      const p: { id: string; pausedAt: Date | null } | null = await tx.project.findUnique({ where: { slug }, select: { id: true, pausedAt: true } });
      if (!p) return null;
      const row: { status: unknown; lastError: string | null; externalId: string | null } | null = await tx.provisionStep.findUnique({ where: { projectId_key: { projectId: p.id, key: SELECTION_STEP.key } }, select: { status: true, lastError: true, externalId: true } });
      const last = await lastOverride(tx, p.id);
      const status = row ? (String(row.status) as "done" | "failed" | "pending") : null;
      return {
        projectId: p.id, paused: p.pausedAt !== null, status, code: row ? errorCode(row.lastError) : null, inForce: Boolean(row?.externalId),
        kept: status === "failed" ? (last?.instructions ?? []).map((i) => i.module) : [], capUsd: last?.capUsd ?? CAP_MIN, spentUsd: (await spentMicro(tx, p.id)) / 1e6,
      };
    }, { timeout: this.timeoutMs, maxWait: this.timeoutMs });
  }

  async request(projectId: string, o: Override): Promise<OverrideResult> {
    return this.db.$transaction(async (tx: any) => {
      await tx.$queryRaw`SELECT set_config('statement_timeout', ${String(Math.floor(this.timeoutMs))}, true) AS statement_timeout`;
      // Locked, so an archive or a second request waits, and sees this one.
      const p: { stage: string; archived: boolean }[] = await tx.$queryRaw`SELECT stage::text AS stage, archived_at IS NOT NULL AS archived FROM project WHERE id = ${projectId}::uuid FOR UPDATE`;
      if (!p[0]) return "not-found";
      if (p[0].archived || !(SELECTION_STAGES as readonly string[]).includes(p[0].stage)) return "not-building";
      const where = { projectId_key: { projectId, key: SELECTION_STEP.key } };
      const row: { status: unknown } | null = await tx.provisionStep.findUnique({ where, select: { status: true } });
      if (!row) return "not-chosen-yet";
      if (String(row.status) === "pending") return "pending";
      const last = await lastOverride(tx, projectId);
      // A run that failed has put nothing in the file, so what he asked for then still stands, module by module.
      const kept = String(row.status) === "failed" ? (last?.instructions ?? []).filter((k) => !o.instructions.some((i) => i.module === k.module)) : [];
      const details: Override = { instructions: [...kept, ...o.instructions], capUsd: o.capUsd ?? last?.capUsd ?? null };
      await writeAudit(tx, { action: OVERRIDE_ACTION, summary: "Build rules: KK asked for a new choice", details: details as unknown as Record<string, unknown>, projectId });
      await tx.provisionStep.update({ where, data: { status: "pending", lastError: null } });
      return "queued";
    }, { timeout: this.timeoutMs, maxWait: this.timeoutMs });
  }
}
