// S5-c3-a (docs/modules/S5.md, rule 26): KK's override of a project's build-rule selection. POST only asks for the run:
// his words go into the audit trail and the journal row goes back to `pending`, in one transaction. The job does the rest.
import { Body, Controller, HttpCode, Inject, Param, Post } from "@nestjs/common";
import { httpError } from "./auth.js";
import { looksSecret } from "./notify.js";
import { OVERRIDE_ACTION, SELECTION_STAGES, SELECTION_STEP, lastOverride, type Override } from "./selection-runtime.js";
import type { KkInstruction } from "./selector-port.js";
import { writeAudit } from "./settings.js";

export const SELECTION = Symbol("devos:selection");
/** USD, in whole cents. The lower bound is the cap every project starts with (rule 15). */
export const CAP_MIN = 0.5;
export const CAP_MAX = 5;
const REASON_MAX = 500;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export type OverrideResult = "queued" | "not-found" | "not-building" | "not-chosen-yet" | "pending";
export interface SelectionServices {
  /** Null when the job is off. */
  store: { request(projectId: string, o: Override): Promise<OverrideResult> } | null;
  /** The modules KK may name: the catalogue without the floor, which is always on. */
  modules: ReadonlySet<string>;
}

/** The body, or the fixed code of what is wrong with it. */
export function parseOverride(body: unknown, modules: ReadonlySet<string>): Override | string {
  const record = (v: unknown, keys: readonly string[]): Record<string, unknown> | null =>
    typeof v === "object" && v !== null && !Array.isArray(v) && Object.keys(v).every((k) => keys.includes(k)) ? (v as Record<string, unknown>) : null;
  const b = record(body, ["instructions", "capUsd"]);
  if (!b || !Array.isArray(b.instructions) || b.instructions.length > modules.size) return "invalid:body";
  const cap = b.capUsd ?? null;
  if (cap !== null && !(typeof cap === "number" && cap >= CAP_MIN && cap <= CAP_MAX && Math.abs(cap * 100 - Math.round(cap * 100)) < 1e-6)) return "invalid:capUsd";
  if (b.instructions.length === 0 && cap === null) return "invalid:instructions";
  const out = new Map<string, KkInstruction>();
  for (const raw of b.instructions as unknown[]) {
    const i = record(raw, ["module", "do", "level", "reason"]);
    if (!i || typeof i.module !== "string" || !modules.has(i.module) || out.has(i.module)) return "invalid:module";
    if (typeof i.reason !== "string" || i.reason.length > REASON_MAX || !/[\p{L}\p{N}]/u.test(i.reason) || /[\0\p{Cs}]/u.test(i.reason)) return "invalid:reason";
    // Postgres stores neither a NUL nor half a character (above). It is committed to the project's repo.
    if (looksSecret(i.reason)) return "reason-contains-secret";
    if (i.do === "add" && (i.level === "lite" || i.level === "full")) out.set(i.module, { module: i.module, do: "add", level: i.level, reason: i.reason });
    else if (i.do === "drop" && i.level === undefined) out.set(i.module, { module: i.module, do: "drop", reason: i.reason });
    else return "invalid:instructions";
  }
  return { instructions: [...out.values()], capUsd: cap as number | null };
}

@Controller("projects")
export class SelectionController {
  constructor(@Inject(SELECTION) private readonly svc: SelectionServices) {}

  @Post(":id/selection")
  @HttpCode(202)
  async override(@Param("id") id: string, @Body() body: unknown) {
    if (!UUID.test(id)) throw httpError(400, "invalid:id");
    if (!this.svc.store) throw httpError(503, "selection-not-configured");
    const o = parseOverride(body, this.svc.modules);
    if (typeof o === "string") throw httpError(400, o);
    const r = await this.svc.store.request(id, o).catch(() => { throw httpError(503, "selection-store-failed"); });
    if (r === "not-found") throw httpError(404, "project-not-found");
    if (r !== "queued") throw httpError(409, `selection-${r}`);
    return { queued: true };
  }
}

export class PrismaSelectionOverrides {
  constructor(private readonly db: { $transaction<T>(fn: (tx: any) => Promise<T>, o?: { timeout?: number; maxWait?: number }): Promise<T> }, private readonly timeoutMs: number) {}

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
