// M3.6-b1-ii lane policy (docs/modules/M3.6.md rules 11–17f; ADR-0012 CR-c). Pure: no I/O, same input, same answer.
// A task's run end goes through decideNext (the one attempt counter) and then M3.2's lane scheduler. Every caller
// object (project, plan, options, task, history, config) arrives as JSON text (rule 16h); every other argument is a
// primitive or a lane state this package made.
import {
  createSchedule, nextAssignments, taskEnded, hold, unhold,
  type Schedule, type Action as ScheduleAction, type Assignment, type PlanInput, type ScheduleOptions,
} from "./build-loop-port.js";
import {
  decideNext, countsAsAttempt,
  type AttemptRecord, type Handoff, type Role, type Route, type RunErrorType,
} from "./index.js";
import { LaneError, MAX_HISTORY, ROLES, fields, id, parse, readHistory, readConfig } from "./lane-input.js";

export { LaneError, type LaneErrorCode } from "./lane-input.js";

export type PauseReason = "policy_denied" | "budget_exceeded";
const PAUSES: readonly string[] = ["policy_denied", "budget_exceeded"];

/**
 * Rule 17: a module that is running in the schedule but has no run in flight, and why.
 * - `cause` a pause reason: its own run stopped on that cause; it is decided again once that cause is resolved.
 * - `cause` "pause": it is ready for its next run but the project cannot start work (a pause cause is open or the
 *   preflight is not open, rule 13b); decided again once no cause is open and the preflight is open.
 * - `cause` "run_limit": its run stopped at a run limit; the wiring calls runEnded again with pauseCleared once raised.
 * `pauseCleared` is what the next decision for it must pass to decideNext.
 */
export interface Idle { readonly moduleId: string; readonly cause: PauseReason | "pause" | "run_limit"; readonly pauseCleared: boolean }

/** One project's one phase (rule 12). Package-made and frozen; any other object is refused. */
export interface LaneState {
  readonly projectId: string;
  readonly phase: number;
  /** ADR-0012 CR-c `preflightOpen(projectId)`: the effective gate (intake approved and every required secret in the vault), rule 17c. */
  readonly preflightOpen: boolean;
  readonly schedule: Schedule;
  /** Open pause causes, sorted; the project starts nothing while any is open (rule 13). */
  readonly paused: readonly PauseReason[];
  readonly idle: readonly Idle[];
  /** The open budget stop: the runs stopped on the budget since it opened (rule 17c). Project state: `resume(lane, "budget_exceeded", undefined, runId)` for any of them clears it. */
  readonly budgetStops: readonly string[];
  /** The last run processed per module, with its task (rule 17). */
  readonly lastRun: Readonly<Record<string, RunRef>>;
  /**
   * Every run processed per module, run id → its decided end `status/errorType` (rules 17b, 17f): an end whose last run
   * was already seen is never decided as new, and a run reported again with another end is refused.
   */
  readonly seen: Readonly<Record<string, Seen>>;
}

/** A module's processed runs: run id → `status/errorType` (rule 17f). */
export type Seen = Readonly<Record<string, string>>;

/** A module's task binding (rule 17b): its task, its last processed run, and that task's processed runs in order (rule 17f). */
export interface RunRef { readonly taskId: string; readonly runId: string; readonly runs: readonly string[] }

export type LaneAction =
  | ScheduleAction
  | { type: "queue_run"; moduleId: string; attempt: number; route: Route; handoff: Handoff | null }
  | { type: "pause_project"; projectId: string; moduleId: string; runId: string; reason: PauseReason }
  | { type: "wait_resume"; moduleId: string }
  | { type: "report_limit"; moduleId: string; errorType: RunErrorType | null }
  | { type: "cancelled"; moduleId: string }
  | { type: "redecide"; moduleId: string; pauseCleared: boolean };

const LANES = new WeakSet<object>();
const MAX_SEEN = 10_000;
/** M3.2's bound on a deadlock's attempt count (`taskEnded`); the reason text keeps the full count (rule 17d). */
const MAX_DEADLOCK_ATTEMPTS = 1000;
const PLAN_KEYS: readonly string[] = ["modules", "done"];
const MODULE_KEYS: readonly string[] = ["id", "dependsOn"];
const OPTION_KEYS: readonly string[] = ["lanes", "integrationOwner"];

/**
 * Rule 16 for the plan and options (Codex PR452-r1): M3.2 checks their types but ignores keys it does not read, so the
 * lanes refuse any other key first, a `__proto__` key included (it is never a named key).
 */
function onlyKeys(value: unknown, names: readonly string[], what: string): void {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return; // the wrong type stays M3.2's error
  for (const key of Object.keys(value)) {
    if (!names.includes(key)) throw new LaneError("bad_input", `${what} has a key that is not one of ${names.join(", ")}`);
  }
}

function readPlan(text: string): PlanInput {
  const plan = parse(text, "plan");
  onlyKeys(plan, PLAN_KEYS, "plan");
  const modules = typeof plan === "object" && plan !== null && !Array.isArray(plan) && Object.hasOwn(plan, "modules") ? plan.modules : undefined;
  if (Array.isArray(modules)) modules.forEach((m, i) => onlyKeys(m, MODULE_KEYS, `plan.modules[${i}]`));
  // JSON.parse builds only plain data, so M3.2 reads no caller object.
  return plan as unknown as PlanInput;
}

function readOptions(text: string): ScheduleOptions {
  const options = parse(text, "options");
  onlyKeys(options, OPTION_KEYS, "options");
  return options as unknown as ScheduleOptions;
}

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

function moduleOf(lane: LaneState, value: unknown): string {
  const moduleId = id(value, "module id");
  if (!Object.hasOwn(lane.schedule.status, moduleId)) throw new LaneError("bad_input", `module ${moduleId} is not in this phase`);
  return moduleId;
}

/**
 * Rule 13/17c: `paused` is derived, never set on its own: `budget_exceeded` is open while `budgetStops` is not empty
 * (project state, rule 17c), `policy_denied` while some module's idle entry is stopped on a denial (rule 17). When the last open cause closes, every module waiting on the pause is decided again
 * (`redecide`, in plan order) and free lanes are filled (`next_ready`), whichever function closed it.
 */
function settle(
  lane: LaneState,
  change: {
    schedule?: Schedule; idle?: readonly Idle[]; budgetStops?: readonly string[]; preflightOpen?: boolean;
    lastRun?: Readonly<Record<string, RunRef>>; seen?: Readonly<Record<string, Seen>>;
  },
  actions: readonly LaneAction[],
): { lane: LaneState; actions: readonly LaneAction[] } {
  const idle = change.idle ?? lane.idle;
  const budgetStops = change.budgetStops ?? lane.budgetStops;
  const preflightOpen = change.preflightOpen ?? lane.preflightOpen;
  const policy = idle.some((w) => w.cause === "policy_denied");
  const paused = sortedCauses([...(budgetStops.length > 0 ? ["budget_exceeded" as const] : []), ...(policy ? ["policy_denied" as const] : [])]);
  const out = [...actions];
  // Rule 13b: the project can start work only while no cause is open and the preflight is open. When it becomes
  // able to again, whichever function made it so, the modules waiting on it are decided again and lanes are filled.
  if (!startable(lane.paused, lane.preflightOpen) && startable(paused, preflightOpen)) {
    const order = lane.schedule.plan.order;
    const waiting = idle.filter((w) => w.cause === "pause").sort((x, y) => order.indexOf(x.moduleId) - order.indexOf(y.moduleId));
    out.push(...waiting.map((w): LaneAction => ({ type: "redecide", moduleId: w.moduleId, pauseCleared: w.pauseCleared })));
    if (!out.some((a) => a.type === "next_ready")) out.push({ type: "next_ready" });
  }
  // A module asked to wait and decided again in the same result only needs the redecision.
  const redecided = new Set(out.flatMap((a) => (a.type === "redecide" ? [a.moduleId] : [])));
  const final = out.filter((a) => !(a.type === "wait_resume" && redecided.has(a.moduleId)));
  return freeze({ lane: mint({ ...lane, ...change, idle, budgetStops, preflightOpen, paused }), actions: final });
}

const startable = (paused: readonly PauseReason[], preflightOpen: boolean): boolean => paused.length === 0 && preflightOpen;

function next(lane: LaneState, change: { schedule?: Schedule }): LaneState {
  return mint({ ...lane, ...change });
}

const without = (idle: readonly Idle[], moduleId: string): Idle[] => idle.filter((w) => w.moduleId !== moduleId);
const sortedCauses = (causes: Iterable<PauseReason>): PauseReason[] => [...new Set(causes)].sort();

/**
 * Rule 12/17c: a phase's lane state. `project` is JSON text `{ projectId, phase, preflightOpen, previousGateOpen }`;
 * `previousGateOpen` is true exactly when the previous phase's milestone is closed (`milestone.closed_at`
 * not null, read by b2); while it is false no task of this phase can start (`gate_pending`). `preflightOpen` is
 * ADR-0012 CR-c's effective result, never the raw intake state (rule 17c). `plan` and `options` are JSON text of M3.2's
 * `PlanInput` and `ScheduleOptions`; M3.2 checks their shape (its `PlanError` or `BuildLoopError` passes through).
 */
export function openPhase(projectText: string, planText: string, optionsText?: string): LaneState {
  const p = fields(projectText, ["projectId", "phase", "preflightOpen", "previousGateOpen"], "project");
  const projectId = id(p.projectId, "project id");
  const phase = p.phase;
  if (typeof phase !== "number" || !Number.isInteger(phase) || phase < 0 || phase > 99) throw new LaneError("bad_input", "phase must be an integer from 0 to 99");
  if (typeof p.preflightOpen !== "boolean") throw new LaneError("bad_input", "preflightOpen must be a boolean (ADR-0012 CR-c preflightOpen)");
  if (typeof p.previousGateOpen !== "boolean") throw new LaneError("bad_input", "previousGateOpen must be a boolean");
  if (!p.previousGateOpen) throw new LaneError("gate_pending", `phase ${phase} cannot start while the previous phase's gate is not closed`);
  const plan = readPlan(planText);
  const schedule = optionsText === undefined ? createSchedule(plan) : createSchedule(plan, readOptions(optionsText));
  return mint({ projectId, phase, preflightOpen: p.preflightOpen, schedule, paused: [], idle: [], budgetStops: [], lastRun: {}, seen: {} });
}

/**
 * The project's effective preflight gate changed (ADR-0012 CR-c `preflightOpen`: the intake card approved and every
 * required secret present, rule 17c). Opening it while no pause cause is open decides the waiting modules again
 * (`redecide`) and asks for `startNext` (`next_ready`), rule 13b.
 */
export function setPreflight(rawLane: LaneState, preflightOpen: boolean): { lane: LaneState; actions: readonly LaneAction[] } {
  const lane = own(rawLane);
  if (typeof preflightOpen !== "boolean") throw new LaneError("bad_input", "preflightOpen must be a boolean (ADR-0012 CR-c preflightOpen)");
  return settle(lane, { preflightOpen }, []);
}

/** Rule 13: free lanes take ready modules only while no pause cause is open and the preflight is open. */
export function startNext(rawLane: LaneState): { lane: LaneState; assignments: readonly Assignment[] } {
  const lane = own(rawLane);
  if (!startable(lane.paused, lane.preflightOpen)) return freeze({ lane, assignments: [] });
  const { schedule, assignments } = nextAssignments(lane.schedule);
  return freeze({ lane: next(lane, { schedule }), assignments });
}

/**
 * Rule 11: the only way a finished run (or a redecision of an idle module, rule 17) reaches the lanes. Each caller
 * value is JSON text (rule 16h): `task` `{ taskId, moduleId, role }`; `history` the task's finished runs, oldest first;
 * `config` the router config (the default when absent); `options` `{ pauseCleared? }`.
 */
export function runEnded(
  rawLane: LaneState,
  taskText: string,
  historyText: string,
  configText?: string,
  optionsText?: string,
): { lane: LaneState; actions: readonly LaneAction[] } {
  const lane = own(rawLane);
  const t = fields(taskText, ["taskId", "moduleId", "role"], "task");
  const moduleId = moduleOf(lane, t.moduleId);
  const taskId = id(t.taskId, "task id");
  if (typeof t.role !== "string" || !ROLES.includes(t.role)) throw new LaneError("bad_input", "role must be an M1.1 role");
  const o = optionsText === undefined ? {} : fields(optionsText, ["pauseCleared"], "options");
  if (o.pauseCleared !== undefined && typeof o.pauseCleared !== "boolean") throw new LaneError("bad_input", "pauseCleared must be a boolean");
  // readHistory refuses an empty history (every end carries its run, rule 16e), before any branch can act on it.
  const history = readHistory(historyText);
  const config = readConfig(configText);
  const pauseCleared = o.pauseCleared === true;

  const lastId = history[history.length - 1]!.runId;
  const prior = lane.idle.find((w) => w.moduleId === moduleId);
  const seenFor: Seen = Object.hasOwn(lane.seen, moduleId) ? lane.seen[moduleId]! : {};
  // Rule 17f (design note, #452 closed after PR452-r3): a run has one end. A run already processed keeps the end it
  // was decided on, so a report that changes it is refused before anything reads it, and no repeated or changed
  // report of a decided run can be decided differently.
  for (const h of history) {
    if (Object.hasOwn(seenFor, h.runId) && seenFor[h.runId] !== endOf(h)) {
      throw new LaneError("bad_input", `run ${h.runId} was already reported with another end`);
    }
  }
  // A held, done or deadlocked module has no run in flight, so no end can be for it (rules 17b, 17e): ignored, never an
  // error (pre-review). A module that never started (pending, blocked) stays bad_state below: no end can name it.
  const status = lane.schedule.status[moduleId];
  if (status === "held" || status === "done" || status === "deadlocked") return freeze({ lane, actions: [] });
  // A cancelling module takes only a run it has not seen as its end: a seen run repeated in the history (an old task's, or
  // a duplicate) is ignored before any bound is checked, so it neither completes the hold early nor throws (rule 17b,
  // Codex PR466-r1 and r2).
  if (status === "cancelling" && Object.hasOwn(seenFor, lastId)) return freeze({ lane, actions: [] });
  const bound = Object.hasOwn(lane.lastRun, moduleId) ? lane.lastRun[moduleId]! : null;
  const stopped = prior !== undefined && (prior.cause === "policy_denied" || prior.cause === "budget_exceeded");
  // Rule 17e: a module still stopped on a pause reason has one result, the stop itself, so a report of its stopped run
  // is ignored; only resume (or a re-open) clears it. Rule 17f: every no-op is decided before any other check (Codex
  // PR452-r3), so an unanswered stop's redecision is the same state and no actions, never an error.
  if (stopped && bound !== null && bound.runId === lastId && bound.taskId === taskId) return freeze({ lane, actions: [] });
  const kind = endKind(lane, moduleId, taskId, history, prior !== undefined);
  if (kind === "ignore") return freeze({ lane, actions: [] });
  // Rule 17f for every end (Codex PR469-r1 and r2, one check for the class): a processed run may appear in the report only as
  // the bound task's own earlier run at the same position, so a history that inserts an old task's run among the new ones is
  // refused whatever the module's state (running, cancelling, redecision) before anything reads it.
  const ownRuns = bound !== null && bound.taskId === taskId ? bound.runs : [];
  history.forEach((h, i) => {
    if (Object.hasOwn(seenFor, h.runId) && ownRuns[i] !== h.runId) {
      throw new LaneError("bad_input", `run ${h.runId} was already processed and is not this task's earlier run`);
    }
  });
  // A redecision is an idle module decided again on its own stopped run; only there can a stop be resolved (rule 17b).
  const redecision = kind === "redecision";
  // A module waiting on the pause, reported again while the project still cannot start and with no new clearance, has
  // nothing new to decide: same state, no actions (rule 17, pre-review).
  if (redecision && prior!.cause === "pause" && !startable(lane.paused, lane.preflightOpen) && (!pauseCleared || prior!.pauseCleared)) {
    return freeze({ lane, actions: [] });
  }
  // Rule 17b: every run in a processed history is seen, so no older end of this task can be decided later.
  const fresh = history.filter((h) => !Object.hasOwn(seenFor, h.runId));
  const seenCount = Object.keys(seenFor).length + fresh.length;
  if (seenCount > MAX_SEEN) throw new LaneError("bad_state", `module ${moduleId} has more than ${MAX_SEEN} runs`);
  const seen = fresh.length === 0
    ? lane.seen
    : { ...lane.seen, [moduleId]: Object.fromEntries([...Object.entries(seenFor), ...fresh.map((h) => [h.runId, endOf(h)])]) };
  const lastRun = { ...lane.lastRun, [moduleId]: { taskId, runId: lastId, runs: history.map((h) => h.runId) } };
  // A run cancelled because its contract was re-opened: its end only completes the hold (M3.2 rule 15), and the
  // module's task binding is released, so the task it runs once unheld is accepted (rule 17b).
  if (lane.schedule.status[moduleId] === "cancelling") {
    const r = taskEnded(lane.schedule, moduleId, { kind: "failed" });
    const change = { schedule: r.schedule, lastRun: release(lane.lastRun, moduleId), seen };
    // A budget stop is project state whatever happens to the module that hit it (rule 13): a cancelled run that ended
    // on the budget still stops the project (pre-review), joining an open stop (rule 17c). A policy denial needs no
    // card: the module is held.
    // A cancel wins over any other error on the same record (rule 4, Codex PR452-r1): a cancelled status never stops the budget.
    const last = history[history.length - 1]!;
    if (last.status !== "cancelled" && last.errorType === "budget_exceeded") {
      return settle(lane, { ...change, budgetStops: withStop(lane.budgetStops, lastId) }, [...r.actions, { type: "pause_project", projectId: lane.projectId, moduleId, runId: lastId, reason: "budget_exceeded" }]);
    }
    return settle(lane, change, [...r.actions]);
  }
  if (lane.schedule.status[moduleId] !== "running") throw new LaneError("bad_state", `module ${moduleId} is not running`);

  // Every accepted end decides the module afresh. A stop already resolved for it stays resolved, so a duplicate of its
  // stopped run's end cannot re-open the cause (pre-review).
  // Only resume resolves a stop (rule 13): the caller's option counts only on a redecision of a module that is not
  // stopped on a pause reason (a raised run limit); a fresh end is always decided as reported (pre-review).
  // A stored clearance belongs to the stopped run it was given for, so it too counts only on a redecision (Codex PR446-r2).
  const cleared = stopped || !redecision ? false : pauseCleared || (prior?.pauseCleared ?? false);
  const idle = without(lane.idle, moduleId);
  const d = decideNext({ taskId, role: t.role as Role }, history, config, { pauseCleared: cleared });
  switch (d.kind) {
    case "run": {
      // Rule 17d (Codex PR452-r1): the lanes never queue a run whose end they could not accept. Its end adds at least
      // one run to the task's history and to the module's seen runs, so at either limit the task is deadlocked instead.
      if (history.length >= MAX_HISTORY || seenCount >= MAX_SEEN) {
        const reason = `run limit of the task's history reached (${MAX_HISTORY} runs per task or module, M3.6 rule 17d)`;
        const attempts = Math.min(Math.max(d.attempt - 1, 1), MAX_DEADLOCK_ATTEMPTS);
        const r = taskEnded(lane.schedule, moduleId, { kind: "deadlocked", cause: "technical", attempts, reason });
        return settle(lane, { lastRun, seen, schedule: r.schedule, idle }, r.actions);
      }
      const r = taskEnded(lane.schedule, moduleId, { kind: "failed" }); // the lane is kept (M3.2 rule 8)
      if (!startable(lane.paused, lane.preflightOpen)) {
        // Ready for its next run, but the project cannot start work (a pause, or the preflight is not open, Codex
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
      // M3.2 takes at most 1000 attempts; the reason keeps the full count (rule 17d, Codex PR452-r1).
      const r = taskEnded(lane.schedule, moduleId, { kind: "deadlocked", cause: "technical", attempts: Math.min(d.attempts, MAX_DEADLOCK_ATTEMPTS), reason });
      return settle(lane, { lastRun, seen, schedule: r.schedule, idle }, r.actions);
    }
    case "paused":
      // A duplicate of a still-stopped run never reaches here: rule 17e returned it as a no-op above.
      return settle(lane, { lastRun, seen, idle: [...idle, { moduleId, cause: d.reason, pauseCleared: false }], budgetStops: d.reason === "budget_exceeded" ? withStop(lane.budgetStops, lastId) : lane.budgetStops }, [{ type: "pause_project", projectId: lane.projectId, moduleId, runId: lastId, reason: d.reason }]);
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

/** Rule 17f: the end a run was decided on, the two fields decideNext's last-run branch reads. */
const endOf = (h: AttemptRecord): string => `${h.status}/${h.errorType ?? "none"}`;

/** Rule 17c: a run stopped on the budget joins the open stop (or opens it); each stopped run raises its own card. */
function withStop(stops: readonly string[], runId: string): readonly string[] {
  if (stops.includes(runId)) return stops;
  if (stops.length >= MAX_SEEN) throw new LaneError("bad_state", `the budget stop holds more than ${MAX_SEEN} runs`);
  return [...stops, runId];
}

/** Rule 17b: a completed hold releases the module's task binding; its seen run ids stay. */
function release(lastRun: Readonly<Record<string, RunRef>>, moduleId: string): Record<string, RunRef> {
  const out: Record<string, RunRef> = {};
  for (const [k, v] of Object.entries(lastRun)) if (k !== moduleId) out[k] = v;
  return out;
}

/**
 * Rules 17b and 17f (design notes, Codex PR446-r1 and #452): an end is decided only when it is newer than everything
 * already processed for its module, and its history agrees with the runs processed for its task.
 * - The module is bound to this task (`lastRun.runs`, that task's processed runs in order): a history equal to them is
 *   a redecision while the module is idle and a duplicate otherwise; a strict prefix of them is an older end that
 *   arrived late; a history that extends them is a new end, ignored while the module is idle (rule 17e: it has no run
 *   in flight). Any other history leaves out, reorders or inserts a processed run, so it could change a decided count:
 *   it is refused (`bad_input`).
 * - The module is bound to another task: the end is ignored.
 * - The module is unbound (new, or its hold completed): only a history of runs it has never seen is new; any other is
 *   an end of an old task and is ignored.
 */
function endKind(lane: LaneState, moduleId: string, taskId: string, history: readonly AttemptRecord[], idle: boolean): "new" | "redecision" | "ignore" {
  const ids = history.map((h) => h.runId);
  const bound = Object.hasOwn(lane.lastRun, moduleId) ? lane.lastRun[moduleId]! : null;
  if (bound === null) {
    const seenFor: Seen = Object.hasOwn(lane.seen, moduleId) ? lane.seen[moduleId]! : {};
    return !idle && ids.every((x) => !Object.hasOwn(seenFor, x)) ? "new" : "ignore";
  }
  if (bound.taskId !== taskId) return "ignore";
  // Rule 17e (Codex PR454-r1): an idle module has no run in flight, so an end whose last run is unseen cannot be for it
  // and is ignored before the agreement check, whatever runs precede it (rule 17f has already refused a changed end).
  if (idle && !bound.runs.includes(ids[ids.length - 1]!)) return "ignore";
  const runs = bound.runs;
  const prefix = (a: readonly string[], b: readonly string[]): boolean => a.length <= b.length && a.every((x, i) => x === b[i]);
  if (prefix(ids, runs)) return ids.length === runs.length && idle ? "redecision" : "ignore";
  if (prefix(runs, ids)) return idle ? "ignore" : "new";
  throw new LaneError("bad_input", `the history of task ${taskId} disagrees with the runs already processed for it`);
}

/**
 * Rule 13/17c: a stop is resolved, always naming the run its card is for (`runId`, required), so a replayed or late
 * approval of an earlier stop matches nothing (rule 17c).
 * - A budget stop is project-wide: `resume(lane, "budget_exceeded", undefined, runId)` resolves every module stopped on
 *   the budget, but only while `runId` is one of the runs in the open stop (`budgetStops`, rule 17c). The set is then
 *   emptied, so an approval of any of its cards answered later, or replayed, matches nothing (run ids are never reused).
 * - A policy denial is one run's M1.7 card: `resume(lane, "policy_denied", moduleId, runId)` resolves only that module's
 *   stop on that run (rule 13c).
 * Resolved modules wait on the pause with `pauseCleared`; the cause closes when no module is stopped by it any more
 * (rule 17), and then the waiting modules are decided again.
 */
export function resume(rawLane: LaneState, cause: PauseReason, rawModuleId?: string, rawRunId?: string): { lane: LaneState; actions: readonly LaneAction[] } {
  const lane = own(rawLane);
  if (typeof cause !== "string" || !PAUSES.includes(cause)) throw new LaneError("bad_input", "cause must be policy_denied or budget_exceeded");
  let target: string | null = null;
  if (cause === "policy_denied") target = moduleOf(lane, rawModuleId);
  else if (rawModuleId !== undefined) throw new LaneError("bad_input", "a budget stop is resolved for the whole project, with no module id");
  const runId = id(rawRunId, "stopped run id");
  // An idle module's last processed run is the run it stopped on (rule 17), so the card's run id names its stop.
  const stoppedOn = (m: string): string | null => (Object.hasOwn(lane.lastRun, m) ? lane.lastRun[m]!.runId : null);
  if (cause === "budget_exceeded") {
    // Any run in the open stop resolves the whole stop (rule 17c, Codex PR448-r3): b3 raises one card per stopped run.
    if (!lane.budgetStops.includes(runId)) return freeze({ lane, actions: [] });
    const idle = lane.idle.map((w): Idle => (w.cause === "budget_exceeded" ? { moduleId: w.moduleId, cause: "pause", pauseCleared: true } : w));
    return settle(lane, { idle, budgetStops: [] }, []);
  }
  const hits = (w: Idle) => w.cause === cause && w.moduleId === target && stoppedOn(w.moduleId) === runId;
  if (!lane.idle.some(hits)) return freeze({ lane, actions: [] });
  const idle = lane.idle.map((w): Idle => (hits(w) ? { moduleId: w.moduleId, cause: "pause", pauseCleared: true } : w));
  return settle(lane, { idle }, []);
}

/**
 * Rule 14: a KK comment on one contract holds only that module. A run in flight is cancelled and its lane freed; an
 * idle module (rule 17) has no run, so its hold completes at once and no `cancel_run` is sent.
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
  // Rule 17d (pre-review): a module whose seen runs are at the bound could take a new task whose first end the lanes
  // would refuse, so it stays held (bad_state) instead of holding a lane it can never free.
  if (Object.hasOwn(lane.seen, moduleId) && Object.keys(lane.seen[moduleId]!).length >= MAX_SEEN) {
    throw new LaneError("bad_state", `module ${moduleId} has ${MAX_SEEN} runs and cannot run again`);
  }
  const u = unhold(lane.schedule, moduleId);
  return freeze({ lane: next(lane, { schedule: u.schedule }), actions: [...u.actions] });
}
