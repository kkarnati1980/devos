// M3.6-b1 lane policy (docs/modules/M3.6.md rules 11–16; ADR-0012 CR-c). Pure: no I/O, same input, same answer.
// A task's run end goes through decideNext (the one attempt counter) and then M3.2's lane scheduler.
import { types } from "node:util";
import {
  createSchedule, nextAssignments, taskEnded, hold, unhold,
  type Schedule, type Action as ScheduleAction, type Assignment, type PlanInput, type ScheduleOptions,
} from "@devos/build-loop";
import {
  decideNext, makeConfig, countsAsAttempt, RouterConfigError, DEFAULT_CONFIG,
  type AttemptRecord, type Handoff, type Role, type Route, type RouterConfig, type RunErrorType,
} from "./index.js";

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
const PAUSES: readonly string[] = ["policy_denied", "budget_exceeded"];
const ERROR_TYPES: readonly string[] = [
  "provider_error", "rate_limited", "policy_denied", "budget_exceeded", "timeout", "cancelled", "missing_input", "sandbox_error", "internal",
];
const STATUSES: readonly string[] = ["succeeded", "failed", "limit_hit", "cancelled"];
const ROLES: readonly string[] = ["chief", "analyst", "architect", "builder", "tester", "reviewer", "release", "maintainer"];

/**
 * Rule 16: a module that is running in the schedule but has no run in flight, and why.
 * - `cause` a pause reason: its own run stopped on that cause; it is decided again once that cause is resolved.
 * - `cause` "pause": it is ready for its next run but the project cannot start work (a pause cause is open or the
 *   preflight is not approved, rule 13b); decided again once no cause is open and the preflight is approved.
 * - `cause` "run_limit": its run stopped at a run limit; the wiring calls runEnded again with pauseCleared once raised.
 * `pauseCleared` is what the next decision for it must pass to decideNext.
 */
export interface Idle { readonly moduleId: string; readonly cause: PauseReason | "pause" | "run_limit"; readonly pauseCleared: boolean }

/** One project's one phase (rule 12). Package-made and frozen; any other object is refused. */
export interface LaneState {
  readonly projectId: string;
  readonly phase: number;
  readonly preflight: PreflightState;
  readonly schedule: Schedule;
  /** Open pause causes, sorted; the project starts nothing while any is open (rule 13). */
  readonly paused: readonly PauseReason[];
  readonly idle: readonly Idle[];
  /** A budget stop is project state: only `resume(lane, "budget_exceeded")` clears it (rule 13). */
  readonly budgetStopped: boolean;
  /** The last run processed per module, with its task (rule 16). */
  readonly lastRun: Readonly<Record<string, RunRef>>;
  /** Every run id processed per module (rule 16b): an end whose last run was already seen is never decided as new. */
  readonly seen: Readonly<Record<string, readonly string[]>>;
}

export interface RunRef { readonly taskId: string; readonly runId: string }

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
const MAX_HISTORY = 1000;
const MAX_TEXTS = 1000;
const MAX_TEXT = 1_000_000;
const MAX_SEEN = 10_000;
const CONFIG_KEYS: readonly string[] = ["models", "roles", "deadlockAttempts"];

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

function protoOf(raw: object, what: string): unknown {
  try {
    return Object.getPrototypeOf(raw);
  } catch {
    throw new LaneError("bad_input", `${what} must be a plain value`);
  }
}

/** Reads only own data properties of a plain object (never a Proxy, so no trap runs); anything else is refused before a value is used. */
function fields(raw: unknown, names: readonly string[], what: string): Record<string, unknown> {
  if (typeof raw !== "object" || raw === null || types.isProxy(raw) || Array.isArray(raw)) throw new LaneError("bad_input", `${what} must be a plain object`);
  const proto = protoOf(raw, what);
  if (proto !== Object.prototype && proto !== null) throw new LaneError("bad_input", `${what} must be a plain object`);
  // Rule 16: every own key is a named, string-keyed data property; a symbol key, accessor or extra key is refused (Codex pre-review r4).
  let keys: (string | symbol)[];
  try {
    keys = Reflect.ownKeys(raw);
  } catch {
    throw new LaneError("bad_input", `${what} must be a plain object`);
  }
  for (const key of keys) {
    if (typeof key !== "string" || !names.includes(key)) throw new LaneError("bad_input", `${what} has a key that is not one of ${names.join(", ")}`);
  }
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

/** A plain array read by index through descriptors, bounded before any entry is read. */
function list(raw: unknown, max: number, what: string): unknown[] {
  if (types.isProxy(raw) || !Array.isArray(raw) || protoOf(raw, what) !== Array.prototype) throw new LaneError("bad_input", `${what} must be a plain array`);
  const len = (Object.getOwnPropertyDescriptor(raw, "length") as PropertyDescriptor).value as number; // an array's own data property
  if (len > max) throw new LaneError("bad_input", `${what} holds at most ${max} entries`);
  // Only the indexes and length: a symbol key or any other own property (an accessor included) is refused.
  for (const key of Reflect.ownKeys(raw)) {
    if (key !== "length" && !(typeof key === "string" && /^(0|[1-9][0-9]*)$/.test(key) && Number(key) < len)) throw new LaneError("bad_input", `${what} must hold only its entries`);
  }
  const out: unknown[] = [];
  for (let i = 0; i < len; i++) {
    const d = Object.getOwnPropertyDescriptor(raw, i);
    if (!d || !("value" in d)) throw new LaneError("bad_input", `${what} must have a data entry at every index`);
    out.push(d.value);
  }
  return out;
}

function text(value: unknown, max: number, what: string): string {
  if (typeof value !== "string" || value.length > max) throw new LaneError("bad_input", `${what} must be a string of at most ${max} characters`);
  return value;
}

function id(value: unknown, what: string): string {
  if (typeof value !== "string" || !ID.test(value)) throw new LaneError("bad_input", `${what} must be an id (letters, digits, . _ -, at most 200)`);
  return value;
}

/** Rule 16: the history is copied into fresh records of checked values, so no caller object reaches decideNext or an action. */
function readHistory(raw: unknown): AttemptRecord[] {
  try {
    return readHistoryInner(raw);
  } catch (e) {
    if (e instanceof LaneError) throw e;
    throw new LaneError("bad_input", "history must be a plain array of plain run records"); // a Proxy trap or accessor threw
  }
}

function readHistoryInner(raw: unknown): AttemptRecord[] {
  const ids = new Set<string>();
  return list(raw, MAX_HISTORY, "history").map((entry, i) => {
    const r = fields(entry, ["runId", "status", "model", "errorType", "errors", "diff", "artifacts"], `history[${i}]`);
    if (typeof r.status !== "string" || !STATUSES.includes(r.status)) throw new LaneError("bad_input", `history[${i}].status must be succeeded, failed, limit_hit or cancelled`);
    if (r.errorType !== undefined && (typeof r.errorType !== "string" || !ERROR_TYPES.includes(r.errorType))) {
      throw new LaneError("bad_input", `history[${i}].errorType must be a run error type`);
    }
    const rec: AttemptRecord = { runId: id(r.runId, `history[${i}].runId`), status: r.status as AttemptRecord["status"], model: text(r.model, 200, `history[${i}].model`) };
    // A task's history is append-only with one record per run (rule 16b), so a repeated run id is refused (pre-review).
    if (ids.has(rec.runId)) throw new LaneError("bad_input", `history[${i}].runId repeats an earlier run`);
    ids.add(rec.runId);
    if (r.errorType !== undefined) rec.errorType = r.errorType as RunErrorType;
    if (r.errors !== undefined) rec.errors = list(r.errors, MAX_TEXTS, `history[${i}].errors`).map((e) => text(e, MAX_TEXT, `history[${i}].errors[]`));
    if (r.diff !== undefined) rec.diff = text(r.diff, 10 * MAX_TEXT, `history[${i}].diff`);
    if (r.artifacts !== undefined) rec.artifacts = list(r.artifacts, MAX_TEXTS, `history[${i}].artifacts`).map((e) => text(e, MAX_TEXT, `history[${i}].artifacts[]`));
    return rec;
  });
}

/**
 * One level of a plain object copied through descriptors into a fresh object: every own key must be a string-named
 * data property, so no getter, setter or Proxy trap of the caller runs once a value is used (rule 16).
 */
function copyPlain(raw: unknown, what: string): Record<string, unknown> {
  if (typeof raw !== "object" || raw === null || types.isProxy(raw) || Array.isArray(raw)) throw new LaneError("bad_input", `${what} must be a plain object`);
  const proto = protoOf(raw, what);
  if (proto !== Object.prototype && proto !== null) throw new LaneError("bad_input", `${what} must be a plain object`);
  let keys: (string | symbol)[];
  try {
    keys = Reflect.ownKeys(raw);
  } catch {
    throw new LaneError("bad_input", `${what} must be a plain object`);
  }
  if (keys.length > 100) throw new LaneError("bad_input", `${what} has too many keys`);
  const out: Record<string, unknown> = {};
  for (const key of keys) {
    if (typeof key !== "string") throw new LaneError("bad_input", `${what} must have only string keys`);
    let d: PropertyDescriptor | undefined;
    try {
      d = Object.getOwnPropertyDescriptor(raw, key);
    } catch {
      throw new LaneError("bad_input", `${what} must be a plain object`);
    }
    if (!d) continue;
    if (!("value" in d)) throw new LaneError("bad_input", `${what}.${key} must be a data property`);
    Object.defineProperty(out, key, { value: d.value, enumerable: true, writable: true, configurable: true });
  }
  return out;
}

/**
 * Every value is a string (or null, for a model), so makeConfig never converts a caller object (pre-review). A model
 * id is at most 200 characters, the bound a finished run's model is read with, so a queued model's end is never refused
 * (Codex PR446-r2).
 */
function scalars(obj: Record<string, unknown>, what: string, nullable: boolean): Record<string, unknown> {
  for (const [k, v] of Object.entries(obj)) {
    if (typeof v !== "string" && !(nullable && v === null)) throw new LaneError("bad_input", `${what}.${k} must be a string${nullable ? " or null" : ""}`);
    if (nullable && typeof v === "string" && v.length > 200) throw new LaneError("bad_input", `${what}.${k} must be at most 200 characters`);
  }
  return obj;
}

/** Rule 16: the config is copied through descriptors (top level, models, roles) before makeConfig sees it (Codex PR446-r1). */
function readConfig(raw: unknown): RouterConfig {
  if (raw === undefined) return DEFAULT_CONFIG;
  const top = copyPlain(raw, "config");
  for (const key of Object.keys(top)) {
    if (!CONFIG_KEYS.includes(key)) throw new LaneError("bad_input", `config.${key} is not a router config key`);
  }
  const fresh: Record<string, unknown> = {};
  if (top.models !== undefined) fresh.models = scalars(copyPlain(top.models, "config.models"), "config.models", true);
  if (top.roles !== undefined) fresh.roles = scalars(copyPlain(top.roles, "config.roles"), "config.roles", false);
  if (Object.hasOwn(top, "deadlockAttempts")) {
    // A number only, so no caller object (a Proxy included) reaches makeConfig; its range stays makeConfig's check.
    if (typeof top.deadlockAttempts !== "number") throw new LaneError("bad_input", "config.deadlockAttempts must be a number");
    fresh.deadlockAttempts = top.deadlockAttempts;
  }
  try {
    return makeConfig(fresh as Parameters<typeof makeConfig>[0]);
  } catch (e) {
    if (e instanceof RouterConfigError) throw e;
    throw new LaneError("bad_input", "config must be a router config");
  }
}

function moduleOf(lane: LaneState, value: unknown): string {
  const moduleId = id(value, "module id");
  if (!Object.hasOwn(lane.schedule.status, moduleId)) throw new LaneError("bad_input", `module ${moduleId} is not in this phase`);
  return moduleId;
}

/**
 * Rule 13/16: `paused` is derived from the idle entries, never set on its own, so a cause is open exactly while some
 * module is stopped by it. When the last open cause closes, every module waiting on the pause is decided again
 * (`redecide`, in plan order) and free lanes are filled (`next_ready`), whichever function closed it.
 */
function settle(
  lane: LaneState,
  change: {
    schedule?: Schedule; idle?: readonly Idle[]; budgetStopped?: boolean; preflight?: PreflightState;
    lastRun?: Readonly<Record<string, RunRef>>; seen?: Readonly<Record<string, readonly string[]>>;
  },
  actions: readonly LaneAction[],
): { lane: LaneState; actions: readonly LaneAction[] } {
  const idle = change.idle ?? lane.idle;
  const budgetStopped = change.budgetStopped ?? lane.budgetStopped;
  const preflight = change.preflight ?? lane.preflight;
  const policy = idle.some((w) => w.cause === "policy_denied");
  const paused = sortedCauses([...(budgetStopped ? ["budget_exceeded" as const] : []), ...(policy ? ["policy_denied" as const] : [])]);
  const out = [...actions];
  // Rule 13b: the project can start work only while no cause is open and the preflight is approved. When it becomes
  // able to again, whichever function made it so, the modules waiting on it are decided again and lanes are filled.
  if (!startable(lane.paused, lane.preflight) && startable(paused, preflight)) {
    const order = lane.schedule.plan.order;
    const waiting = idle.filter((w) => w.cause === "pause").sort((x, y) => order.indexOf(x.moduleId) - order.indexOf(y.moduleId));
    out.push(...waiting.map((w): LaneAction => ({ type: "redecide", moduleId: w.moduleId, pauseCleared: w.pauseCleared })));
    if (!out.some((a) => a.type === "next_ready")) out.push({ type: "next_ready" });
  }
  // A module asked to wait and decided again in the same result only needs the redecision.
  const redecided = new Set(out.flatMap((a) => (a.type === "redecide" ? [a.moduleId] : [])));
  const final = out.filter((a) => !(a.type === "wait_resume" && redecided.has(a.moduleId)));
  return freeze({ lane: mint({ ...lane, ...change, idle, budgetStopped, preflight, paused }), actions: final });
}

const startable = (paused: readonly PauseReason[], preflight: PreflightState): boolean => paused.length === 0 && preflight === "approved";

function next(lane: LaneState, change: { schedule?: Schedule }): LaneState {
  return mint({ ...lane, ...change });
}

const without = (idle: readonly Idle[], moduleId: string): Idle[] => idle.filter((w) => w.moduleId !== moduleId);
const sortedCauses = (causes: Iterable<PauseReason>): PauseReason[] => [...new Set(causes)].sort();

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
  return mint({ projectId, phase, preflight: p.preflight as PreflightState, schedule, paused: [], idle: [], budgetStopped: false, lastRun: {}, seen: {} });
}

/**
 * The project's preflight answer changed (ADR-0012 CR-a). Approving it while no pause cause is open decides the
 * waiting modules again (`redecide`) and asks for `startNext` (`next_ready`), rule 13b.
 */
export function setPreflight(rawLane: LaneState, preflight: PreflightState): { lane: LaneState; actions: readonly LaneAction[] } {
  const lane = own(rawLane);
  if (typeof preflight !== "string" || !PREFLIGHT.includes(preflight)) throw new LaneError("bad_input", "preflight must be pending, approved or rejected");
  return settle(lane, { preflight }, []);
}

/** Rule 13: free lanes take ready modules only while no pause cause is open and the preflight is approved. */
export function startNext(rawLane: LaneState): { lane: LaneState; assignments: readonly Assignment[] } {
  const lane = own(rawLane);
  if (lane.paused.length > 0 || lane.preflight !== "approved") return freeze({ lane, assignments: [] });
  const { schedule, assignments } = nextAssignments(lane.schedule);
  return freeze({ lane: next(lane, { schedule }), assignments });
}

/**
 * Rule 11: the only way a finished run (or a redecision of an idle module, rule 16) reaches the lanes.
 * `history` is the task's finished runs, oldest first.
 */
export function runEnded(
  rawLane: LaneState,
  rawTask: { taskId: string; moduleId: string; role: Role },
  rawHistory: readonly AttemptRecord[],
  rawConfig?: RouterConfig,
  rawOpts: { pauseCleared?: boolean } = {},
): { lane: LaneState; actions: readonly LaneAction[] } {
  const lane = own(rawLane);
  const t = fields(rawTask, ["taskId", "moduleId", "role"], "task");
  const moduleId = moduleOf(lane, t.moduleId);
  const taskId = id(t.taskId, "task id");
  if (typeof t.role !== "string" || !ROLES.includes(t.role)) throw new LaneError("bad_input", "role must be an M1.1 role");
  const o = fields(rawOpts, ["pauseCleared"], "options");
  if (o.pauseCleared !== undefined && typeof o.pauseCleared !== "boolean") throw new LaneError("bad_input", "pauseCleared must be a boolean");
  const history = readHistory(rawHistory);
  const config = readConfig(rawConfig);
  const pauseCleared = o.pauseCleared === true;

  // Every end carries its run (M1.1 inserts the queued run row first, b3 the cancelled run's record), so an empty
  // history is a caller error, refused before any branch can act on it (Codex PR446-r1).
  if (history.length === 0) throw new LaneError("bad_input", "history must hold the ended run");
  const lastId = history[history.length - 1]!.runId;
  const prior = lane.idle.find((w) => w.moduleId === moduleId);
  if (!isNewEnd(lane, moduleId, taskId, history, prior !== undefined)) return freeze({ lane, actions: [] });
  // Rule 16b: every run id in a processed history is seen, so no older end of this task can be decided later.
  const seenFor = Object.hasOwn(lane.seen, moduleId) ? lane.seen[moduleId]! : [];
  // A redecision is an idle module decided again on its own stopped run; only there can a stop be resolved (rule 16b).
  const redecision = prior !== undefined && seenFor.includes(lastId);
  const fresh = [...new Set(history.map((h) => h.runId))].filter((x) => !seenFor.includes(x));
  if (seenFor.length + fresh.length > MAX_SEEN) throw new LaneError("bad_state", `module ${moduleId} has more than ${MAX_SEEN} runs`);
  const seen = fresh.length === 0 ? lane.seen : { ...lane.seen, [moduleId]: [...seenFor, ...fresh] };
  const lastRun = { ...lane.lastRun, [moduleId]: { taskId, runId: lastId } };
  // A run cancelled because its contract was re-opened: its end only completes the hold (M3.2 rule 15), and the
  // module's task binding is released, so the task it runs once unheld is accepted (rule 16b).
  if (lane.schedule.status[moduleId] === "cancelling") {
    const r = taskEnded(lane.schedule, moduleId, { kind: "failed" });
    const change = { schedule: r.schedule, lastRun: release(lane.lastRun, moduleId), seen };
    // A budget stop is project state whatever happens to the module that hit it (rule 13): a cancelled run that ended
    // on the budget still stops the project (pre-review). A policy denial needs no card: the module is held.
    if (history[history.length - 1]!.errorType === "budget_exceeded" && !lane.budgetStopped) {
      return settle(lane, { ...change, budgetStopped: true }, [...r.actions, { type: "pause_project", projectId: lane.projectId, moduleId, reason: "budget_exceeded" }]);
    }
    return settle(lane, change, [...r.actions]);
  }
  if (lane.schedule.status[moduleId] !== "running") throw new LaneError("bad_state", `module ${moduleId} is not running`);

  // Every call decides the module afresh. A stop already resolved for it stays resolved, so a duplicate of its
  // stopped run's end cannot re-open the cause (pre-review).
  // Only resume resolves a stop (rule 13): the caller's option counts only on a redecision of a module that is not
  // stopped on a pause reason (a raised run limit); a fresh end is always decided as reported (pre-review).
  const stopped = prior !== undefined && (prior.cause === "policy_denied" || prior.cause === "budget_exceeded");
  // A stored clearance belongs to the stopped run it was given for, so it too counts only on a redecision (Codex PR446-r2).
  const cleared = stopped || !redecision ? false : pauseCleared || (prior?.pauseCleared ?? false);
  const idle = without(lane.idle, moduleId);
  const d = decideNext({ taskId, role: t.role as Role }, history, config, { pauseCleared: cleared });
  switch (d.kind) {
    case "run": {
      const r = taskEnded(lane.schedule, moduleId, { kind: "failed" }); // the lane is kept (M3.2 rule 8)
      if (!startable(lane.paused, lane.preflight)) {
        // Ready for its next run, but the project cannot start work (a pause, or the preflight is not approved, Codex
        // PR446-r1): it keeps the pauseCleared it was given (finding: a raised limit is not forgotten).
        return settle(lane, { lastRun, seen, schedule: r.schedule, idle: [...idle, { moduleId, cause: "pause", pauseCleared: cleared }] }, [{ type: "wait_resume", moduleId }]);
      }
      return settle(lane, { lastRun, seen, schedule: r.schedule, idle }, [{ type: "queue_run", moduleId, attempt: d.attempt, route: d.route, handoff: d.handoff }]);
    }
    case "done": {
      const r = taskEnded(lane.schedule, moduleId, { kind: "done" });
      return settle(lane, { lastRun, seen, schedule: r.schedule, idle }, r.actions);
    }
    case "deadlocked": {
      // The router counts only technical failures; the reason is fixed wording, the count and a checked error type, never a model's text.
      // The last counted failure's type: a skipped pause stop is not what deadlocked the task (pre-review).
      const counted = [...history].reverse().find(countsAsAttempt);
      const lastType = counted?.errorType ?? "none";
      const reason = `${d.attempts} counted failed attempt${d.attempts === 1 ? "" : "s"} (M3.6 ladder); last error type ${lastType}`;
      const r = taskEnded(lane.schedule, moduleId, { kind: "deadlocked", cause: "technical", attempts: d.attempts, reason });
      return settle(lane, { lastRun, seen, schedule: r.schedule, idle }, r.actions);
    }
    case "paused":
      // The same stop on the same run again (a duplicate while it is still stopped) raises no second card.
      if (prior !== undefined && prior.cause === d.reason && lane.lastRun[moduleId]?.runId === lastId) return freeze({ lane, actions: [] });
      return settle(lane, { lastRun, seen, idle: [...idle, { moduleId, cause: d.reason, pauseCleared: false }], budgetStopped: lane.budgetStopped || d.reason === "budget_exceeded" }, [{ type: "pause_project", projectId: lane.projectId, moduleId, reason: d.reason }]);
    case "limit_hit":
      // The same run limit on the same run again, while still waiting on it, reports nothing new (pre-review).
      if (prior !== undefined && prior.cause === "run_limit" && lane.lastRun[moduleId]?.runId === lastId) return freeze({ lane, actions: [] });
      // The module keeps its lane; once the limit is raised the wiring calls runEnded again with pauseCleared.
      return settle(lane, { lastRun, seen, idle: [...idle, { moduleId, cause: "run_limit", pauseCleared: false }] }, [{ type: "report_limit", moduleId, errorType: d.errorType }]);
    case "cancelled": {
      // Neither retried nor counted: the module is held until KK or the runner unholds it. The run has already ended.
      const h = hold(lane.schedule, moduleId);
      const r = taskEnded(h.schedule, moduleId, { kind: "failed" });
      const actions: LaneAction[] = [{ type: "cancelled", moduleId }, ...h.actions.filter((a) => a.type !== "cancel_run")];
      return settle(lane, { lastRun: release(lastRun, moduleId), seen, schedule: r.schedule, idle }, actions);
    }
  }
}

/** Rule 16b: a completed hold releases the module's task binding; its seen run ids stay. */
function release(lastRun: Readonly<Record<string, RunRef>>, moduleId: string): Record<string, RunRef> {
  const out: Record<string, RunRef> = {};
  for (const [k, v] of Object.entries(lastRun)) if (k !== moduleId) out[k] = v;
  return out;
}

/**
 * Rule 16b (design note, Codex PR446-r1: one class of bug, stale ends, removed): an end is decided only when it is
 * newer than everything already processed for its module.
 * - Its last run was already seen: it is a redecision only while the module is idle and that run is the module's
 *   last processed run of the same task; any other seen run (a duplicate or a replay of an older end) is ignored.
 * - Its last run is unseen: while the module is bound to a task (its last processed run), an end for another task is
 *   ignored, and an end of the same task must hold that run before its last entry (a task's history is append-only).
 *   A completed hold releases the binding, so the task the module runs once unheld is accepted.
 */
function isNewEnd(lane: LaneState, moduleId: string, taskId: string, history: readonly AttemptRecord[], idle: boolean): boolean {
  const lastId = history[history.length - 1]!.runId;
  const last = Object.hasOwn(lane.lastRun, moduleId) ? lane.lastRun[moduleId]! : null;
  const seenFor = Object.hasOwn(lane.seen, moduleId) ? lane.seen[moduleId]! : [];
  if (seenFor.includes(lastId)) return idle && last !== null && last.runId === lastId && last.taskId === taskId;
  if (last === null) return true;
  return last.taskId === taskId && history.slice(0, -1).some((h) => h.runId === last.runId);
}

/**
 * Rule 13: a stop is resolved. A budget stop is project-wide, so `resume(lane, "budget_exceeded")` resolves every
 * module stopped on the budget. A policy denial is one run's card (M1.7), so `resume(lane, "policy_denied", moduleId,
 * runId)` resolves only that module's stop on that run: a replayed approval of an earlier card matches nothing (rule 13c). Resolved modules wait on the pause with `pauseCleared`; the cause closes when no module
 * is stopped by it any more (rule 16), and then the waiting modules are decided again.
 */
export function resume(rawLane: LaneState, cause: PauseReason, rawModuleId?: string, rawRunId?: string): { lane: LaneState; actions: readonly LaneAction[] } {
  const lane = own(rawLane);
  if (typeof cause !== "string" || !PAUSES.includes(cause)) throw new LaneError("bad_input", "cause must be policy_denied or budget_exceeded");
  let target: string | null = null;
  let runId: string | null = null;
  if (cause === "policy_denied") {
    target = moduleOf(lane, rawModuleId);
    runId = id(rawRunId, "denied run id");
  } else if (rawModuleId !== undefined || rawRunId !== undefined) {
    throw new LaneError("bad_input", "a budget stop is resolved for the whole project, with no module or run id");
  }
  // An idle module's last processed run is the run it stopped on (rule 16), so the card's run id names its stop.
  const stoppedOn = (m: string): string | null => (Object.hasOwn(lane.lastRun, m) ? lane.lastRun[m]!.runId : null);
  const hits = (w: Idle) => w.cause === cause && (target === null || (w.moduleId === target && stoppedOn(w.moduleId) === runId));
  if (!lane.idle.some(hits) && !(cause === "budget_exceeded" && lane.budgetStopped)) return freeze({ lane, actions: [] });
  const idle = lane.idle.map((w): Idle => (hits(w) ? { moduleId: w.moduleId, cause: "pause", pauseCleared: true } : w));
  return settle(lane, cause === "budget_exceeded" ? { idle, budgetStopped: false } : { idle }, []);
}

/**
 * Rule 14: a KK comment on one contract holds only that module. A run in flight is cancelled and its lane freed; an
 * idle module (rule 16) has no run, so its hold completes at once and no `cancel_run` is sent.
 */
export function contractReopened(rawLane: LaneState, rawModuleId: string): { lane: LaneState; actions: readonly LaneAction[] } {
  const lane = own(rawLane);
  const moduleId = moduleOf(lane, rawModuleId);
  const isIdle = lane.idle.some((w) => w.moduleId === moduleId);
  const h = hold(lane.schedule, moduleId);
  if (!isIdle) return freeze({ lane: next(lane, { schedule: h.schedule }), actions: [...h.actions] });
  const r = taskEnded(h.schedule, moduleId, { kind: "failed" });
  const actions = h.actions.filter((a) => a.type !== "cancel_run");
  return settle(lane, { schedule: r.schedule, idle: without(lane.idle, moduleId), lastRun: release(lane.lastRun, moduleId) }, actions); // its stop no longer holds the project
}

/** Rule 14: the re-opened contract is approved again; the module is pending (or blocked, M3.2 rule 7). */
export function contractApproved(rawLane: LaneState, rawModuleId: string): { lane: LaneState; actions: readonly LaneAction[] } {
  const lane = own(rawLane);
  const moduleId = moduleOf(lane, rawModuleId);
  const u = unhold(lane.schedule, moduleId);
  return freeze({ lane: next(lane, { schedule: u.schedule }), actions: [...u.actions] });
}
