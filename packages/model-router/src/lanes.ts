// M3.6-b1 lane policy (docs/modules/M3.6.md rules 11–15; ADR-0012 CR-c). Pure: no I/O, same input, same answer.
// A task's run end goes through decideNext (the one attempt counter) and then M3.2's lane scheduler.
import {
  createSchedule, nextAssignments, taskEnded, hold, unhold,
  type Schedule, type Action as ScheduleAction, type Assignment, type PlanInput, type ScheduleOptions,
} from "@devos/build-loop";
import { decideNext, type AttemptRecord, type Handoff, type Role, type Route, type RouterConfig, type RunErrorType, DEFAULT_CONFIG } from "./index.js";

export type LaneErrorCode = "bad_input" | "bad_state" | "gate_pending";
export class LaneError extends Error {
  constructor(readonly code: LaneErrorCode, message: string) {
    super(message);
    this.name = "LaneError";
  }
}

export type PreflightState = "pending" | "approved" | "rejected";
const PREFLIGHT: readonly string[] = ["pending", "approved", "rejected"];
export type PauseReason = "policy_denied" | "budget_exceeded";

/** A module whose next run waits for the project's pause to clear; `pauseCleared` is true for the run that stopped it. */
export interface Waiting { readonly moduleId: string; readonly pauseCleared: boolean }

/** One project's one phase (rule 12). Package-made and frozen; any other object is refused. */
export interface LaneState {
  readonly projectId: string;
  readonly phase: number;
  readonly preflight: PreflightState;
  readonly schedule: Schedule;
  readonly paused: PauseReason | null;
  readonly waiting: readonly Waiting[];
}

export type LaneAction =
  | ScheduleAction
  | { type: "queue_run"; moduleId: string; attempt: number; route: Route; handoff: Handoff | null }
  | { type: "pause_project"; projectId: string; moduleId: string; reason: PauseReason }
  | { type: "wait_resume"; moduleId: string }
  | { type: "report_limit"; moduleId: string; errorType: RunErrorType | null }
  | { type: "cancelled"; moduleId: string }
  | { type: "redecide"; moduleId: string; pauseCleared: boolean };

const LANES = new WeakSet<object>();
const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;

function freeze<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const v of Object.values(value as Record<string, unknown>)) freeze(v);
  }
  return value;
}

function mint(value: LaneState): LaneState {
  freeze(value);
  LANES.add(value);
  return value;
}

function own(lane: unknown): LaneState {
  if (typeof lane !== "object" || lane === null || !LANES.has(lane)) {
    throw new LaneError("bad_state", "a lane state must come from openPhase or another lane function");
  }
  return lane as LaneState;
}

/** Reads only own data properties of a plain object; anything else is refused before a value is used. */
function fields(raw: unknown, names: readonly string[], what: string): Record<string, unknown> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new LaneError("bad_input", `${what} must be a plain object`);
  let proto: unknown;
  try {
    proto = Object.getPrototypeOf(raw);
  } catch {
    throw new LaneError("bad_input", `${what} must be a plain object`);
  }
  if (proto !== Object.prototype && proto !== null) throw new LaneError("bad_input", `${what} must be a plain object`);
  const out: Record<string, unknown> = {};
  for (const name of names) {
    let d: PropertyDescriptor | undefined;
    try {
      d = Object.getOwnPropertyDescriptor(raw, name);
    } catch {
      throw new LaneError("bad_input", `${what} must be a plain object`);
    }
    if (d && !("value" in d)) throw new LaneError("bad_input", `${what}.${name} must be a data property`);
    out[name] = d?.value;
  }
  return out;
}

function id(value: unknown, what: string): string {
  if (typeof value !== "string" || !ID.test(value)) throw new LaneError("bad_input", `${what} must be an id (letters, digits, . _ -, at most 200)`);
  return value;
}

function moduleOf(lane: LaneState, value: unknown): string {
  const moduleId = id(value, "module id");
  if (!Object.hasOwn(lane.schedule.status, moduleId)) throw new LaneError("bad_input", `module ${moduleId} is not in this phase`);
  return moduleId;
}

function next(lane: LaneState, change: Partial<Omit<LaneState, "projectId" | "phase">>): LaneState {
  return mint({ ...lane, ...change });
}

function addWaiting(waiting: readonly Waiting[], moduleId: string, pauseCleared: boolean): readonly Waiting[] {
  const rest = waiting.filter((w) => w.moduleId !== moduleId);
  const was = waiting.find((w) => w.moduleId === moduleId);
  return [...rest, { moduleId, pauseCleared: pauseCleared || (was?.pauseCleared ?? false) }];
}

/**
 * Rule 12: a phase's lane state. `previousGateOpen` is true when the phase before it has no gate or its gate card is
 * approved (b2 reads it from `milestone`); while it is false no task of this phase can start (`gate_pending`).
 */
export function openPhase(rawProject: unknown, plan: PlanInput, options?: ScheduleOptions): LaneState {
  const p = fields(rawProject, ["projectId", "phase", "preflight", "previousGateOpen"], "project");
  const projectId = id(p.projectId, "project id");
  const phase = p.phase;
  if (typeof phase !== "number" || !Number.isInteger(phase) || phase < 0 || phase > 99) throw new LaneError("bad_input", "phase must be an integer from 0 to 99");
  if (typeof p.preflight !== "string" || !PREFLIGHT.includes(p.preflight)) throw new LaneError("bad_input", "preflight must be pending, approved or rejected");
  if (typeof p.previousGateOpen !== "boolean") throw new LaneError("bad_input", "previousGateOpen must be a boolean");
  if (!p.previousGateOpen) throw new LaneError("gate_pending", `phase ${phase} cannot start while the previous phase's gate card is pending`);
  const schedule = options === undefined ? createSchedule(plan) : createSchedule(plan, options);
  return mint({ projectId, phase, preflight: p.preflight as PreflightState, schedule, paused: null, waiting: [] });
}

/** The project's preflight answer changed (ADR-0012 CR-a); `startNext` reads it. */
export function setPreflight(rawLane: LaneState, preflight: PreflightState): LaneState {
  const lane = own(rawLane);
  if (typeof preflight !== "string" || !PREFLIGHT.includes(preflight)) throw new LaneError("bad_input", "preflight must be pending, approved or rejected");
  return next(lane, { preflight });
}

/** Rule 13: free lanes take ready modules only while the project is not paused and its preflight is approved. */
export function startNext(rawLane: LaneState): { lane: LaneState; assignments: readonly Assignment[] } {
  const lane = own(rawLane);
  if (lane.paused !== null || lane.preflight !== "approved") return freeze({ lane, assignments: [] });
  const { schedule, assignments } = nextAssignments(lane.schedule);
  return freeze({ lane: next(lane, { schedule }), assignments });
}

/** Rule 11: the only way a finished run reaches the lanes. `history` is the task's finished runs, oldest first. */
export function runEnded(
  rawLane: LaneState,
  rawTask: { taskId: string; moduleId: string; role: Role },
  history: readonly AttemptRecord[],
  config: RouterConfig = DEFAULT_CONFIG,
  rawOpts: { pauseCleared?: boolean } = {},
): { lane: LaneState; actions: readonly LaneAction[] } {
  const lane = own(rawLane);
  const t = fields(rawTask, ["taskId", "moduleId", "role"], "task");
  const moduleId = moduleOf(lane, t.moduleId);
  const taskId = id(t.taskId, "task id");
  const o = fields(rawOpts, ["pauseCleared"], "options");
  if (o.pauseCleared !== undefined && typeof o.pauseCleared !== "boolean") throw new LaneError("bad_input", "pauseCleared must be a boolean");
  const pauseCleared = o.pauseCleared === true;

  // A run cancelled because its contract was re-opened: its end only completes the hold (M3.2 rule 15).
  if (lane.schedule.status[moduleId] === "cancelling") {
    const r = taskEnded(lane.schedule, moduleId, { kind: "failed" });
    return freeze({ lane: next(lane, { schedule: r.schedule }), actions: [...r.actions] });
  }
  if (lane.schedule.status[moduleId] !== "running") throw new LaneError("bad_state", `module ${moduleId} is not running`);

  const d = decideNext({ taskId, role: t.role as Role }, history, config, { pauseCleared });
  switch (d.kind) {
    case "run": {
      const r = taskEnded(lane.schedule, moduleId, { kind: "failed" }); // the lane is kept (M3.2 rule 8)
      if (lane.paused !== null) {
        return freeze({ lane: next(lane, { schedule: r.schedule, waiting: addWaiting(lane.waiting, moduleId, false) }), actions: [{ type: "wait_resume", moduleId }] });
      }
      return freeze({ lane: next(lane, { schedule: r.schedule }), actions: [{ type: "queue_run", moduleId, attempt: d.attempt, route: d.route, handoff: d.handoff }] });
    }
    case "done": {
      const r = taskEnded(lane.schedule, moduleId, { kind: "done" });
      return freeze({ lane: next(lane, { schedule: r.schedule }), actions: [...r.actions] });
    }
    case "deadlocked": {
      // The router counts only technical failures; the reason is fixed wording, never a model's text.
      const reason = `${d.attempts} counted failed attempt${d.attempts === 1 ? "" : "s"} (M3.6 ladder)`;
      const r = taskEnded(lane.schedule, moduleId, { kind: "deadlocked", cause: "technical", attempts: d.attempts, reason });
      return freeze({ lane: next(lane, { schedule: r.schedule }), actions: [...r.actions] });
    }
    case "paused": {
      const waiting = addWaiting(lane.waiting, moduleId, true);
      return freeze({
        lane: next(lane, { paused: lane.paused ?? d.reason, waiting }),
        actions: [{ type: "pause_project", projectId: lane.projectId, moduleId, reason: d.reason }],
      });
    }
    case "limit_hit":
      // The module keeps its lane; once the limit is raised the wiring calls runEnded again with pauseCleared.
      return freeze({ lane, actions: [{ type: "report_limit", moduleId, errorType: d.errorType }] });
    case "cancelled": {
      // Neither retried nor counted: the module is held until KK or the runner unholds it. The run has already ended.
      const h = hold(lane.schedule, moduleId);
      const r = taskEnded(h.schedule, moduleId, { kind: "failed" });
      const actions: LaneAction[] = [{ type: "cancelled", moduleId }, ...h.actions.filter((a) => a.type !== "cancel_run")];
      return freeze({ lane: next(lane, { schedule: r.schedule, waiting: lane.waiting.filter((w) => w.moduleId !== moduleId) }), actions });
    }
  }
}

/** Rule 13: the pause's cause is resolved. Every waiting module is decided again (`redecide`). */
export function resume(rawLane: LaneState): { lane: LaneState; actions: readonly LaneAction[] } {
  const lane = own(rawLane);
  if (lane.paused === null && lane.waiting.length === 0) return freeze({ lane, actions: [] });
  const actions: LaneAction[] = lane.waiting.map((w) => ({ type: "redecide", moduleId: w.moduleId, pauseCleared: w.pauseCleared }));
  return freeze({ lane: next(lane, { paused: null, waiting: [] }), actions });
}

/** Rule 14: a KK comment on one contract holds only that module; a running one is cancelled and its lane freed. */
export function contractReopened(rawLane: LaneState, rawModuleId: string): { lane: LaneState; actions: readonly LaneAction[] } {
  const lane = own(rawLane);
  const moduleId = moduleOf(lane, rawModuleId);
  const h = hold(lane.schedule, moduleId);
  const waiting = lane.waiting.filter((w) => w.moduleId !== moduleId);
  return freeze({ lane: next(lane, { schedule: h.schedule, waiting }), actions: [...h.actions] });
}

/** Rule 14: the re-opened contract is approved again; the module is pending (or blocked, M3.2 rule 7). */
export function contractApproved(rawLane: LaneState, rawModuleId: string): { lane: LaneState; actions: readonly LaneAction[] } {
  const lane = own(rawLane);
  const moduleId = moduleOf(lane, rawModuleId);
  const u = unhold(lane.schedule, moduleId);
  return freeze({ lane: next(lane, { schedule: u.schedule }), actions: [...u.actions] });
}
