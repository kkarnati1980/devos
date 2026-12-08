import { types } from "node:util";

// M3.2-a1 build-loop core (docs/modules/M3.2.md): module planner, lane scheduler and deadlock handler.
// Pure: no I/O, and every function returns new frozen state. Worktree rules and the handoff format are M3.2-a2.

export type BuildLoopErrorCode =
  | "bad_input"
  | "duplicate_module"
  | "missing_dependency"
  | "dependency_cycle"
  | "bad_lanes"
  | "bad_state"
  | "unknown_module";

export class BuildLoopError extends Error {
  readonly code: BuildLoopErrorCode;
  readonly detail: Readonly<Record<string, unknown>>;
  constructor(code: BuildLoopErrorCode, message: string, detail: Record<string, unknown> = {}) {
    super(message);
    this.name = "BuildLoopError";
    this.code = code;
    this.detail = Object.freeze({ ...detail });
  }
}

/** The planner's typed failure (contract: `PlanError`); every planner error is one, with the same codes. */
export class PlanError extends BuildLoopError {
  constructor(code: BuildLoopErrorCode, message: string, detail: Record<string, unknown> = {}) {
    super(code, message, detail);
    this.name = "PlanError";
  }
}


// Rule 10 (design note, Codex PR435-r1/r2): schedules and registries are accepted only when this package made
// them. Each is frozen when made and recorded here, so no function ever reads a hand-built or caller-mutated state.
const SCHEDULES = new WeakSet<object>();
const REGISTRIES = new WeakSet<object>();
function mint<T extends object>(kind: WeakSet<object>, value: T): T {
  deepFreeze(value);
  kind.add(value);
  return value;
}
function isMinted(kind: WeakSet<object>, value: unknown): boolean {
  return value !== null && typeof value === "object" && kind.has(value);
}

/*
 * Rule 10b (design note, Codex PR436-r2: caller data is read through property descriptors only). A copy of the
 * whole input (structuredClone) did work before any bound was checked and dropped non-enumerable fields. So caller
 * data is never copied or iterated: only the named own fields are read, each from its descriptor (so no caller code
 * runs: an accessor, enumerable or not, is refused), only from a real plain object or array (a Proxy, a class
 * instance or an array subclass is refused), and an array's length is checked against its bound before any element
 * is read. Unknown fields are ignored and never read.
 */
function plainObject(v: unknown, fields: readonly string[], code: BuildLoopErrorCode, what: string): Record<string, unknown> {
  if (v === null || typeof v !== "object" || types.isProxy(v) || types.isModuleNamespaceObject(v) || Array.isArray(v)) {
    throw new BuildLoopError(code, `${what} must be a plain object`);
  }
  const proto: unknown = Object.getPrototypeOf(v);
  if (proto !== Object.prototype && proto !== null) throw new BuildLoopError(code, `${what} must be a plain object`);
  const out: Record<string, unknown> = Object.create(null);
  for (const f of fields) {
    let d: PropertyDescriptor | undefined;
    try {
      d = Object.getOwnPropertyDescriptor(v, f);
    } catch {
      throw new BuildLoopError(code, `${what}.${f} cannot be read`); // rule 11: never a native error
    }
    if (d === undefined) continue;
    if (!("value" in d)) throw new BuildLoopError(code, `${what}.${f} must be a data field, not an accessor`);
    out[f] = d.value;
  }
  return out;
}

function plainArray(v: unknown, max: number, code: BuildLoopErrorCode, what: string): unknown[] {
  if (v === null || typeof v !== "object" || types.isProxy(v) || !Array.isArray(v) || Object.getPrototypeOf(v) !== Array.prototype) {
    throw new BuildLoopError(code, `${what} must be an array`);
  }
  const n = v.length; // a real array's length is an own data field: no caller code, and checked before any element
  if (n > max) throw new BuildLoopError(code, `${what} holds at most ${max} entries`);
  const out: unknown[] = [];
  for (let i = 0; i < n; i++) {
    const d = Object.getOwnPropertyDescriptor(v, i);
    if (d === undefined || !("value" in d)) throw new BuildLoopError(code, `${what}[${i}] must be a data entry (no holes or accessors)`);
    out.push(d.value);
  }
  return out;
}

/**
 * Rule 11 (design note, Codex PR435-r3): an error never coerces a caller value with String() or a template, which
 * runs caller code (toString, Symbol.toPrimitive) and can throw a native error instead of the typed one. Only a
 * string is quoted (bounded and JSON-escaped); anything else is described by its type.
 */
export function describe(value: unknown): string {
  if (typeof value === "string") return JSON.stringify(value.length > 80 ? `${value.slice(0, 80)}…` : value);
  return value === null ? "null" : typeof value; // the type only: no caller value, and no unbounded output
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const v of Object.values(value as Record<string, unknown>)) deepFreeze(v);
  }
  return value;
}

const MAX_MODULES = 500;
const MAX_DEPS = 100;
const MAX_DONE = 5000;
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

// Names that would hit an inherited accessor or method when used as a plain-object key.
// Kept lower-cased: rule 4c checks every name rule on the case-folded id.
const RESERVED_IDS: ReadonlySet<string> = new Set([...Object.getOwnPropertyNames(Object.prototype), "__proto__", "prototype"].map((n) => n.toLowerCase()));

/**
 * Rule 4a: an id is used as an object key, a path segment and a git branch component, so it must be valid as all three.
 * Rule 4c (design note, Codex PR436-r3): a worktree path and a loose git ref live on a file system that may ignore
 * case, so every name rule (the ".lock" and "." suffixes, "..", reserved names) is checked on the lower-cased id, never
 * on the spelling given. Ids are ASCII (ID_RE), so toLowerCase() is the whole fold.
 */
function validId(id: unknown): id is string {
  if (typeof id !== "string" || !ID_RE.test(id)) return false;
  const f = id.toLowerCase();
  return !f.includes("..") && !f.endsWith(".") && !f.endsWith(".lock") && !RESERVED_IDS.has(f);
}

function checkId(id: unknown, what: string): string {
  if (!validId(id)) {
    throw new BuildLoopError("bad_input", `${what} must be an id (letters, digits, . _ -; max 64; no "..", no trailing "." or ".lock")`, { value: describe(id) });
  }
  return id;
}

// ---------------------------------------------------------------- planner (rules 1–2)

export interface ModuleSpec {
  id: string;
  dependsOn: readonly string[];
}
export interface PlanInput {
  modules: readonly ModuleSpec[];
  done?: readonly string[];
}
export interface Plan {
  readonly order: readonly string[];
  readonly deps: Readonly<Record<string, readonly string[]>>;
  readonly done: readonly string[];
}

export function planModules(input: PlanInput): Plan {
  try {
    return planInner(input);
  } catch (e) {
    if (e instanceof BuildLoopError && !(e instanceof PlanError)) throw new PlanError(e.code, e.message, { ...e.detail });
    throw e;
  }
}

function planInner(raw: unknown): Plan {
  const input = plainObject(raw, ["modules", "done"], "bad_input", "plan input");
  const modules = plainArray(input.modules, MAX_MODULES, "bad_input", "input.modules");
  if (modules.length === 0) throw new PlanError("bad_input", `a plan has 1–${MAX_MODULES} modules`);
  // optional, but a list when given: null is refused
  const doneIn = input.done === undefined ? [] : plainArray(input.done, MAX_DONE, "bad_input", "input.done");
  const done = new Set(doneIn.map((d) => checkId(d, "done id")));
  const doneFolded = new Set([...done].map((d) => d.toLowerCase()));

  const ids: string[] = [];
  const deps = new Map<string, string[]>();
  const lowered = new Map<string, string>(); // worktree paths must not collide on a case-insensitive file system
  for (const raw of modules) {
    const m = plainObject(raw, ["id", "dependsOn"], "bad_input", "module");
    const id = checkId(m.id, "module id");
    if (deps.has(id)) throw new PlanError("duplicate_module", `module ${id} is listed twice`, { module: id });
    const folded = id.toLowerCase();
    if (lowered.has(folded)) throw new PlanError("duplicate_module", `modules ${lowered.get(folded)} and ${id} differ only in case`, { module: id });
    lowered.set(folded, id);
    const list = [...new Set(plainArray(m.dependsOn, MAX_DEPS, "bad_input", `module ${id} dependsOn`).map((d) => checkId(d, `module ${id} dependency`)))];
    ids.push(id);
    deps.set(id, list);
  }

  const inPlan = new Set(ids);
  for (const id of ids) {
    // Case-folded, like worktree paths (rule 4a): "A" planned and "a" done would share a worktree and branch.
    if (doneFolded.has(id.toLowerCase())) throw new PlanError("bad_input", `module ${id} is both planned and done`, { module: id });
  }
  for (const id of ids) {
    for (const d of deps.get(id)!) {
      if (d === id) throw new PlanError("dependency_cycle", `module ${id} depends on itself`, { cycle: [id, id] });
      if (!inPlan.has(d) && !done.has(d)) {
        throw new PlanError("missing_dependency", `module ${id} depends on ${d}, which is neither planned nor done`, { module: id, dependency: d });
      }
    }
  }

  // In-plan edges only: a done dependency is already satisfied.
  const planDeps = new Map<string, string[]>(ids.map((id) => [id, deps.get(id)!.filter((d) => inPlan.has(d)).sort()]));
  const remaining = new Map<string, number>(ids.map((id) => [id, planDeps.get(id)!.length]));
  const dependents = new Map<string, string[]>(ids.map((id) => [id, []]));
  for (const id of ids) for (const d of planDeps.get(id)!) dependents.get(d)!.push(id);

  const order: string[] = [];
  let ready = ids.filter((id) => remaining.get(id) === 0).sort();
  while (ready.length > 0) {
    const next = ready.shift()!;
    order.push(next);
    for (const child of dependents.get(next)!) {
      const left = remaining.get(child)! - 1;
      remaining.set(child, left);
      if (left === 0) ready.push(child);
    }
    ready = ready.sort();
  }

  if (order.length !== ids.length) {
    throw new PlanError("dependency_cycle", "the modules' dependencies form a cycle", { cycle: findCycle(ids.filter((id) => remaining.get(id)! > 0).sort(), planDeps) });
  }
  return deepFreeze({ order, deps: Object.fromEntries(planDeps), done: [...done].sort() });
}

function findCycle(stuck: string[], deps: Map<string, string[]>): string[] {
  // Every stuck module has a stuck dependency, so walking stuck dependencies must revisit a module.
  const stuckSet = new Set(stuck);
  const path: string[] = [];
  const seenAt = new Map<string, number>();
  let cur = stuck[0]!;
  while (!seenAt.has(cur)) {
    seenAt.set(cur, path.length);
    path.push(cur);
    cur = deps.get(cur)!.find((d) => stuckSet.has(d))!;
  }
  return [...path.slice(seenAt.get(cur)!), cur];
}

// ---------------------------------------------------------------- scheduler (rules 3, 7, 8)

export type ModuleStatus = "pending" | "running" | "done" | "deadlocked" | "blocked";
export const DEFAULT_LANES = 2;
export const MAX_LANES = 3;

export interface Schedule {
  readonly plan: Plan;
  readonly status: Readonly<Record<string, ModuleStatus>>;
  readonly lanes: readonly (string | null)[];
  readonly integrationOwner: string;
}
export interface ScheduleOptions {
  lanes?: number;
  integrationOwner?: string;
}
export interface Assignment {
  readonly lane: number;
  readonly moduleId: string;
  readonly worktree: string;
  readonly branch: string;
}

export function createSchedule(input: PlanInput, rawOptions: ScheduleOptions = {}): Schedule {
  const options = plainObject(rawOptions, ["lanes", "integrationOwner"], "bad_input", "options");
  const plan = planModules(input); // rule 1: the plan fails before any state exists
  const lanes = options.lanes === undefined ? DEFAULT_LANES : options.lanes;
  if (typeof lanes !== "number" || !Number.isInteger(lanes) || lanes < 1 || lanes > MAX_LANES) {
    throw new BuildLoopError("bad_lanes", `lanes must be an integer from 1 to ${MAX_LANES}`, { value: describe(lanes) });
  }
  const owner = checkId(options.integrationOwner === undefined ? "release" : options.integrationOwner, "integration owner");
  const status: Record<string, ModuleStatus> = {};
  for (const id of plan.order) status[id] = "pending";
  return mint(SCHEDULES, { plan, status, lanes: Array.from({ length: lanes }, () => null), integrationOwner: owner });
}

export const worktreeFor = (moduleId: string): string => `worktrees/${checkId(moduleId, "module id")}`;
export const branchFor = (moduleId: string): string => `build/${checkId(moduleId, "module id")}`;

function isReady(s: Schedule, id: string): boolean {
  return s.status[id] === "pending" && s.plan.deps[id]!.every((d) => s.status[d] === "done");
}

function ownSchedule(input: Schedule): Schedule {
  if (!isMinted(SCHEDULES, input)) throw new BuildLoopError("bad_state", "a schedule must come from createSchedule, nextAssignments or taskEnded");
  return input;
}

export function nextAssignments(input: Schedule): { schedule: Schedule; assignments: readonly Assignment[] } {
  const schedule = ownSchedule(input);
  const status = { ...schedule.status };
  const lanes = [...schedule.lanes];
  const assignments: Assignment[] = [];
  const view: Schedule = { ...schedule, status };
  for (const id of schedule.plan.order) {
    const free = lanes.indexOf(null);
    if (free === -1) break;
    if (!isReady(view, id)) continue;
    lanes[free] = id;
    status[id] = "running";
    assignments.push({ lane: free + 1, moduleId: id, worktree: worktreeFor(id), branch: branchFor(id) });
  }
  assignments.sort((a, b) => a.lane - b.lane);
  return deepFreeze({ schedule: mint(SCHEDULES, { ...schedule, status, lanes }), assignments });
}

export type TaskOutcome =
  | { kind: "done" }
  | { kind: "failed" }
  | { kind: "deadlocked"; cause: "technical" | "non_technical"; attempts: number; reason: string };

export type Action =
  | { type: "next_ready" }
  | { type: "label_deadlocked"; moduleId: string }
  | { type: "card"; moduleId: string; title: string; body: string; data: { reason: string; attempts: number } }
  | { type: "email"; moduleId: string; subject: string }
  | { type: "runner_resolution"; moduleId: string; attempts: number; reason: string };

const MAX_REASON = 4000;

export function taskEnded(input: Schedule, moduleId: string, rawOutcome: TaskOutcome): { schedule: Schedule; actions: readonly Action[] } {
  const schedule = ownSchedule(input);
  if (typeof moduleId !== "string" || !Object.hasOwn(schedule.status, moduleId)) {
    throw new BuildLoopError("unknown_module", `module ${describe(moduleId)} is not in this schedule`);
  }
  const lane = schedule.lanes.indexOf(moduleId);
  if (schedule.status[moduleId] !== "running" || lane === -1) {
    throw new BuildLoopError("bad_state", `module ${moduleId} is not running`, { status: schedule.status[moduleId] });
  }
  // Rule 10b: only the fields of the given kind are read; a deadlock's fields are read only for a deadlock.
  const { kind } = plainObject(rawOutcome, ["kind"], "bad_input", "outcome");
  const outcome = kind === "deadlocked" ? plainObject(rawOutcome, ["kind", "cause", "attempts", "reason"], "bad_input", "outcome") : { kind };

  if (outcome.kind === "failed") return deepFreeze({ schedule, actions: [] }); // rule 8: the same (package-made, frozen) schedule

  const status = { ...schedule.status };
  const lanes = [...schedule.lanes];
  lanes[lane] = null;

  if (outcome.kind === "done") {
    status[moduleId] = "done";
    return deepFreeze({ schedule: mint(SCHEDULES, { ...schedule, status, lanes }), actions: [{ type: "next_ready" }] });
  }

  if (outcome.kind !== "deadlocked") throw new BuildLoopError("bad_input", "outcome.kind must be done, failed or deadlocked");
  const { cause, reason } = outcome;
  const attempts = outcome.attempts;
  if (cause !== "technical" && cause !== "non_technical") throw new BuildLoopError("bad_input", "deadlock cause must be technical or non_technical");
  // M3.6 reports every counted failure, which can exceed the configured 1–5 threshold, so only sanity-bound it.
  if (typeof attempts !== "number" || !Number.isInteger(attempts) || attempts < 1 || attempts > 1000) throw new BuildLoopError("bad_input", "deadlock attempts must be an integer from 1 to 1000");
  if (typeof reason !== "string" || reason.length === 0 || reason.length > MAX_REASON) {
    throw new BuildLoopError("bad_input", `deadlock reason must be 1–${MAX_REASON} UTF-16 code units`);
  }

  status[moduleId] = "deadlocked";
  // Rule 7: every module that depends on it, directly or not, is blocked (not failed).
  let changed = true;
  while (changed) {
    changed = false;
    for (const id of schedule.plan.order) {
      if (status[id] !== "pending") continue;
      if (schedule.plan.deps[id]!.some((d) => status[d] === "deadlocked" || status[d] === "blocked")) {
        status[id] = "blocked";
        changed = true;
      }
    }
  }

  const actions: Action[] =
    cause === "non_technical"
      ? [
          { type: "label_deadlocked", moduleId },
          {
            type: "card",
            moduleId,
            title: `Module ${moduleId} is stuck and needs your decision`,
            body: `The build of module ${moduleId} stopped after ${attempts} attempt${attempts === 1 ? "" : "s"} because it needs a decision only you can make. The details are attached. The other modules keep building.`,
            data: { reason, attempts },
          },
          { type: "email", moduleId, subject: `[DevOS] Module ${moduleId} needs your decision` },
          { type: "next_ready" },
        ]
      : [{ type: "runner_resolution", moduleId, attempts, reason }, { type: "next_ready" }];
  return deepFreeze({ schedule: mint(SCHEDULES, { ...schedule, status, lanes }), actions });
}
