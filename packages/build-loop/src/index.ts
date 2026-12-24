import { types } from "node:util";

// M3.2-a build-loop core (docs/modules/M3.2.md): module planner, lane scheduler, deadlock handler (a1), worktree
// rules and handoff format (a2); M3.2-b adds the Architect side (selection, contract tests, Builder context). No I/O in this file (the host side of the worktrees is host.ts, M3.2-c1); every function returns new frozen state (the only shared state is the lifecycle-token counter, rule 5b).

export type BuildLoopErrorCode =
  | "bad_input"
  | "duplicate_module"
  | "missing_dependency"
  | "dependency_cycle"
  | "bad_lanes"
  | "bad_state"
  | "unknown_module"
  | "worktree_has_writer"
  | "not_holder"
  | "bad_path"
  | "bad_handoff"
  | "stale_status"
  | "no_selection"
  | "bad_selection"
  | "bad_catalogue";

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
  // Rule 11c (Codex PR439-r3): the quoted text is ASCII only; every other character, U+0085 and U+2028 included, is a
  // \u escape, so no line separator or control character of any kind reaches a log line.
  if (typeof value === "string") {
    // At most 81 characters are read; the body is cut at a whole escape, so the result is at most 83 characters.
    const tokens: string[] = [];
    for (let i = 0; i < Math.min(value.length, 81); i++) {
      const c = value[i]!;
      const code = c.charCodeAt(0);
      tokens.push(c === '"' ? '\\"' : c === "\\" ? "\\\\" : code >= 0x20 && code <= 0x7e ? c : `\\u${code.toString(16).padStart(4, "0")}`);
    }
    const whole = tokens.join("");
    if (value.length <= 80 && whole.length <= 80) return `"${whole}"`;
    let body = "";
    for (const t of tokens) {
      if (body.length + t.length > 78) break;
      body += t;
    }
    return `"${body}"...`;
  }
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
  if (typeof id !== "string" || id.length === 0 || id.length > 64 || !ID_RE.test(id)) return false; // bound first (rule 9)
  const f = id.toLowerCase();
  return !f.includes("..") && !f.endsWith(".") && !f.endsWith(".lock") && !RESERVED_IDS.has(f);
}

function checkId(id: unknown, what: string): string {
  if (!validId(id)) {
    throw new BuildLoopError("bad_input", `${what} must be an id (letters, digits, . _ -; max 64; no "..", no trailing "." or ".lock")`, { value: describe(id) });
  }
  return id;
}

/** git check-ref-format --branch rules for the names this package builds or accepts. */
const BRANCH_MAX = 200; // a handoff bound (rule 9), not a git rule

function validBranch(b: unknown): b is string {
  // Rule 9: the length bound is checked first, so no work is done on an oversized string (Codex PR439-r2).
  if (typeof b !== "string" || b.length === 0 || b.length > BRANCH_MAX) return false;
  if (b.toLowerCase() === "head" || b === "@" || !BRANCH_RE.test(b) || BRANCH_BAD.test(b) || b.startsWith("-") || b.includes("..") || b.includes("@{") || b.endsWith(".") || b.endsWith("/")) return false;
  // Rule 4c: the ".lock" rule is checked on the lower-cased component (a loose ref on a case-insensitive file system).
  return b.split("/").every((c) => c.length > 0 && !c.startsWith(".") && !c.toLowerCase().endsWith(".lock"));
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

export type ModuleStatus = "pending" | "running" | "done" | "deadlocked" | "blocked" | "held" | "cancelling";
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
  if (!isMinted(SCHEDULES, input)) throw new BuildLoopError("bad_state", "a schedule must come from createSchedule, nextAssignments, taskEnded, hold or unhold");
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
  | { type: "runner_resolution"; moduleId: string; attempts: number; reason: string }
  | { type: "cancel_run"; moduleId: string };

const MAX_REASON = 4000;

/** Rule 10b: only the fields of the given kind are read; a deadlock's fields are read and checked only for a deadlock. */
function readOutcome(rawOutcome: unknown): TaskOutcome {
  const { kind } = plainObject(rawOutcome, ["kind"], "bad_input", "outcome");
  if (kind === "done" || kind === "failed") return { kind };
  if (kind !== "deadlocked") throw new BuildLoopError("bad_input", "outcome.kind must be done, failed or deadlocked");
  const { cause, attempts, reason } = plainObject(rawOutcome, ["kind", "cause", "attempts", "reason"], "bad_input", "outcome");
  if (cause !== "technical" && cause !== "non_technical") throw new BuildLoopError("bad_input", "deadlock cause must be technical or non_technical");
  // M3.6 reports every counted failure, which can exceed the configured 1–5 threshold, so only sanity-bound it.
  if (typeof attempts !== "number" || !Number.isInteger(attempts) || attempts < 1 || attempts > 1000) throw new BuildLoopError("bad_input", "deadlock attempts must be an integer from 1 to 1000");
  if (typeof reason !== "string" || reason.length === 0 || reason.length > MAX_REASON) {
    throw new BuildLoopError("bad_input", `deadlock reason must be 1–${MAX_REASON} UTF-16 code units`);
  }
  return { kind, cause, attempts, reason };
}

export function taskEnded(input: Schedule, moduleId: string, rawOutcome: TaskOutcome): { schedule: Schedule; actions: readonly Action[] } {
  const schedule = ownSchedule(input);
  knownModule(schedule, moduleId);
  if (schedule.status[moduleId] === "cancelling") {
    // Rule 15: the cancelled run's own end, whatever it reports, only completes the hold; it never moves the module.
    readOutcome(rawOutcome); // checked exactly as for a running module, so a malformed end cannot complete the hold
    const status = { ...schedule.status, [moduleId]: "held" as ModuleStatus };
    return deepFreeze({ schedule: mint(SCHEDULES, { ...schedule, status }), actions: [] });
  }
  const lane = schedule.lanes.indexOf(moduleId);
  if (schedule.status[moduleId] !== "running" || lane === -1) {
    throw new BuildLoopError("bad_state", `module ${moduleId} is not running`, { status: schedule.status[moduleId] });
  }
  const outcome = readOutcome(rawOutcome);

  if (outcome.kind === "failed") return deepFreeze({ schedule, actions: [] }); // rule 8: the same (package-made, frozen) schedule

  const status = { ...schedule.status };
  const lanes = [...schedule.lanes];
  lanes[lane] = null;

  if (outcome.kind === "done") {
    status[moduleId] = "done";
    return deepFreeze({ schedule: mint(SCHEDULES, { ...schedule, status, lanes }), actions: [{ type: "next_ready" }] });
  }

  const { cause, reason, attempts } = outcome;

  status[moduleId] = "deadlocked";
  propagateBlocked(schedule.plan, status);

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

/** Rule 7: every pending module that depends on a deadlocked or blocked one, directly or not, is blocked (not failed). */
function propagateBlocked(plan: Plan, status: Record<string, ModuleStatus>): void {
  let changed = true;
  while (changed) {
    changed = false;
    for (const id of plan.order) {
      if (status[id] !== "pending") continue;
      if (plan.deps[id]!.some((d) => status[d] === "deadlocked" || status[d] === "blocked")) {
        status[id] = "blocked";
        changed = true;
      }
    }
  }
}

/** Rule 15: blocked is recomputed from the deadlocks alone, so the order of a hold and a deadlock never matters. */
function reblock(plan: Plan, status: Record<string, ModuleStatus>): void {
  for (const id of plan.order) if (status[id] === "blocked") status[id] = "pending";
  propagateBlocked(plan, status);
}

function knownModule(schedule: Schedule, moduleId: unknown): string {
  if (typeof moduleId !== "string" || !Object.hasOwn(schedule.status, moduleId)) {
    throw new BuildLoopError("unknown_module", `module ${describe(moduleId)} is not in this schedule`);
  }
  return moduleId;
}

// Rule 15 (M3.2-a3): a module whose contract is re-opened is held; only it and its dependents wait.
export function hold(input: Schedule, rawModuleId: string): { schedule: Schedule; actions: readonly Action[] } {
  const schedule = ownSchedule(input);
  const moduleId = knownModule(schedule, rawModuleId);
  const was = schedule.status[moduleId];
  if (was === "held" || was === "cancelling") return deepFreeze({ schedule, actions: [] });
  if (was !== "pending" && was !== "running" && was !== "blocked") {
    throw new BuildLoopError("bad_state", `module ${moduleId} cannot be held`, { status: was });
  }
  if (was !== "running") {
    const status = { ...schedule.status, [moduleId]: "held" as ModuleStatus };
    reblock(schedule.plan, status); // a module blocked only through it now waits pending
    return deepFreeze({ schedule: mint(SCHEDULES, { ...schedule, status }), actions: [] });
  }
  // A running module waits for its cancelled run's end ("cancelling") before it can be unheld, so that run's late
  // end can never be read as the end of a later assignment (pre-review: the scheduler has no run identity).
  const lane = schedule.lanes.indexOf(moduleId);
  if (lane === -1) throw new BuildLoopError("bad_state", `module ${moduleId} has no lane`);
  const status = { ...schedule.status, [moduleId]: "cancelling" as ModuleStatus };
  const lanes = [...schedule.lanes];
  lanes[lane] = null;
  return deepFreeze({
    schedule: mint(SCHEDULES, { ...schedule, status, lanes }),
    actions: [{ type: "cancel_run", moduleId }, { type: "next_ready" }],
  });
}

export function unhold(input: Schedule, rawModuleId: string): { schedule: Schedule; actions: readonly Action[] } {
  const schedule = ownSchedule(input);
  const moduleId = knownModule(schedule, rawModuleId);
  if (schedule.status[moduleId] !== "held") {
    // "cancelling" too: its cancelled run has not reported its end yet.
    throw new BuildLoopError("bad_state", `module ${moduleId} is not held, or its cancelled run has not ended`, { status: schedule.status[moduleId] });
  }
  const status = { ...schedule.status, [moduleId]: "pending" as ModuleStatus };
  reblock(schedule.plan, status); // a dependency may have deadlocked while it was held
  return deepFreeze({ schedule: mint(SCHEDULES, { ...schedule, status }), actions: [{ type: "next_ready" }] });
}

// ---------------------------------------------------------------- worktrees (rules 4–6)

export interface WorktreeState {
  readonly writer: string | null;
  readonly readers: readonly string[];
  // Rule 5a: null means no status was reported since a writer last held the worktree; such a worktree is kept.
  readonly dirty: boolean | null;
  // Rule 5b: the writer lifecycle this state belongs to. It goes up by one whenever a writer takes or releases the
  // worktree, so a status observed in an earlier lifecycle can be recognised and refused.
  readonly epoch: number;
}

// A registry maps a folded (lower-case) path to its entry, so two spellings of one path can never become two
// worktrees on a case-insensitive file system (Codex PR435-r2); rule 4e refuses every spelling but the registered one.
export interface Worktrees {
  readonly entries: Readonly<Record<string, WorktreeState & { readonly path: string }>>;
}

export function emptyRegistry(): Worktrees {
  return mint(REGISTRIES, { entries: Object.create(null) as Record<string, WorktreeState & { path: string }> });
}

// Rule 4b: a path segment is ASCII letters, digits, ".", "_", "-", "+" and "@" only, and does not end in "." (no
// space, ":", control character or non-ASCII letter), so every file system names one file by one key and an error
// can never carry control text.
const SEGMENT_RE = /^[A-Za-z0-9._@+-]{1,255}$/;

export function normalisePath(path: unknown): string {
  if (typeof path !== "string" || path.length === 0 || path.length > 1000) throw new BuildLoopError("bad_path", "a path is 1–1000 characters");
  if (path.startsWith("/") || /^[A-Za-z]:/.test(path)) {
    throw new BuildLoopError("bad_path", "a path must be relative, with forward slashes only", { path: describe(path) });
  }
  const segments = path.split("/");
  if (segments.some((s) => s === "." || s === ".." || s.toLowerCase() === "__proto__")) {
    throw new BuildLoopError("bad_path", "a path may not have ., .. or __proto__ segments", { path: describe(path) });
  }
  if (segments.some((s) => !SEGMENT_RE.test(s) || s.endsWith("."))) {
    throw new BuildLoopError("bad_path", "each path segment is 1–255 of A–Z a–z 0–9 . _ - + @ and does not end in .", { path: describe(path) });
  }
  return segments.join("/");
}

function ownRegistry(reg: Worktrees): Worktrees {
  if (!isMinted(REGISTRIES, reg)) throw new BuildLoopError("bad_input", "a worktree registry must come from emptyRegistry or a registry function");
  return reg;
}

const fold = (p: string): string => p.toLowerCase();

// Rule 5b: lifecycle tokens are unique in the process (registries are package-made, so never loaded from outside), so
// two registry snapshots built from one base never share a token for different writer lifecycles (pre-review).
let lifecycleSeq = 0;
const nextEpoch = (): number => ++lifecycleSeq;

function entry(reg: Worktrees, p: string): WorktreeState & { path: string } {
  const k = fold(p);
  return Object.hasOwn(reg.entries, k) ? { ...reg.entries[k]!, readers: [...reg.entries[k]!.readers] } : { path: p, writer: null, readers: [], dirty: null, epoch: nextEpoch() };
}

// Rule 4e: the registry acts only on the exact spelling it registered. A path that folds to a registered one but is
// spelt differently is refused, never merged: on a case-insensitive file system it is the same checkout, and on a
// case-sensitive one it is a different checkout the registry never tracked (Codex PR439-r1).
function sameSpelling(wt: { path: string }, p: string): void {
  if (wt.path !== p) {
    throw new BuildLoopError("bad_path", `path ${describe(p)} differs only in case from worktree ${describe(wt.path)}`, { path: describe(p), worktree: describe(wt.path) });
  }
}

function put(reg: Worktrees, wt: WorktreeState & { path: string }): Worktrees {
  // Rule 4d: registered worktrees never nest. Each one is then a separate set of files, so one writer per worktree is
  // one writer per file, and cleanupPlan can judge each worktree alone (removing one never removes another).
  const k = fold(wt.path);
  if (!Object.hasOwn(reg.entries, k)) {
    for (const ok of Object.keys(reg.entries)) {
      if (ok.startsWith(`${k}/`) || k.startsWith(`${ok}/`)) {
        throw new BuildLoopError("bad_path", `worktree ${describe(wt.path)} would nest with worktree ${describe(reg.entries[ok]!.path)}`, { worktree: describe(wt.path), overlaps: describe(reg.entries[ok]!.path) });
      }
    }
  }
  const entries = Object.create(null) as Record<string, WorktreeState & { path: string }>;
  for (const k of Object.keys(reg.entries)) entries[k] = reg.entries[k]!; // package-made and frozen: safe to share
  entries[fold(wt.path)] = { path: wt.path, writer: wt.writer, readers: [...wt.readers], dirty: wt.dirty, epoch: wt.epoch };
  return mint(REGISTRIES, { entries });
}

export function assignWriter(reg: Worktrees, path: string, agent: string): Worktrees {
  ownRegistry(reg);
  const p = normalisePath(path);
  const a = checkId(agent, "agent");
  const wt = entry(reg, p);
  if (wt.writer !== null && wt.writer !== a) {
    throw new BuildLoopError("worktree_has_writer", `worktree ${describe(wt.path)} already has writer ${describe(wt.writer)}`, { worktree: describe(wt.path), writer: describe(wt.writer) });
  }
  sameSpelling(wt, p);
  // Rule 5a: a writer can change files, so any status reported before it took the worktree no longer holds.
  if (wt.writer === a) return put(reg, wt);
  return put(reg, { ...wt, writer: a, dirty: null, epoch: nextEpoch() });
}

export function addReader(reg: Worktrees, path: string, agent: string): Worktrees {
  ownRegistry(reg);
  const p = normalisePath(path);
  const a = checkId(agent, "agent");
  const wt = entry(reg, p);
  sameSpelling(wt, p);
  return put(reg, { ...wt, readers: wt.readers.includes(a) ? wt.readers : [...wt.readers, a] });
}

export function release(reg: Worktrees, path: string, agent: string): Worktrees {
  ownRegistry(reg);
  const p = normalisePath(path);
  const a = checkId(agent, "agent");
  if (!Object.hasOwn(reg.entries, fold(p))) throw new BuildLoopError("not_holder", `worktree ${describe(p)} is not registered`);
  const wt = entry(reg, p);
  sameSpelling(wt, p);
  // Rule 5a: the writer may have changed files since the last status, so its release makes the status unknown again.
  if (wt.writer === a) return put(reg, { ...wt, writer: null, dirty: null, epoch: nextEpoch() });
  if (wt.readers.includes(a)) return put(reg, { ...wt, readers: wt.readers.filter((r) => r !== a) });
  throw new BuildLoopError("not_holder", `${describe(a)} holds no claim on worktree ${describe(wt.path)}`, { worktree: describe(wt.path) });
}

// Rule 5b: a status is applied only to the writer lifecycle it was observed in. The caller reads `epoch` from
// worktreeState before running git status and passes it back; a report from an earlier lifecycle is refused.
export function markDirty(reg: Worktrees, path: string, dirty: boolean, epoch: number): Worktrees {
  ownRegistry(reg);
  const p = normalisePath(path);
  if (typeof dirty !== "boolean") throw new BuildLoopError("bad_input", "dirty must be a boolean");
  // Rule 4e: a status update never creates an entry, so cleanupPlan only ever lists checkouts the registry tracked.
  if (!Object.hasOwn(reg.entries, fold(p))) throw new BuildLoopError("bad_path", `worktree ${describe(p)} is not registered`, { path: describe(p) });
  const wt = entry(reg, p);
  sameSpelling(wt, p);
  if (typeof epoch !== "number" || !Number.isSafeInteger(epoch) || epoch < 0) throw new BuildLoopError("bad_input", "epoch must be the worktree's epoch from worktreeState");
  if (epoch !== wt.epoch) {
    throw new BuildLoopError("stale_status", `the status for worktree ${describe(wt.path)} was observed in an earlier writer lifecycle`, { worktree: describe(wt.path) });
  }
  return put(reg, { ...wt, dirty });
}

// Rule 5c: after the host removes a checkout that cleanupPlan listed, it retires the entry. Only an entry that is
// unheld, reported clean and still in the lifecycle the caller observed is dropped, so a path registered again later
// starts unknown with a fresh lifecycle token and never inherits the removed checkout's clean status (Codex PR441-r1).
export function retire(reg: Worktrees, path: string, epoch: number): Worktrees {
  ownRegistry(reg);
  const p = normalisePath(path);
  const k = fold(p);
  if (!Object.hasOwn(reg.entries, k)) throw new BuildLoopError("bad_path", `worktree ${describe(p)} is not registered`, { path: describe(p) });
  const wt = reg.entries[k]!;
  sameSpelling(wt, p);
  if (typeof epoch !== "number" || !Number.isSafeInteger(epoch) || epoch < 0) throw new BuildLoopError("bad_input", "epoch must be the worktree's epoch from worktreeState");
  if (epoch !== wt.epoch) {
    throw new BuildLoopError("stale_status", `worktree ${describe(wt.path)} changed lifecycle since it was observed`, { worktree: describe(wt.path) });
  }
  if (wt.writer !== null || wt.readers.length > 0 || wt.dirty !== false) {
    throw new BuildLoopError("bad_state", `worktree ${describe(wt.path)} is held or not reported clean, so it is not removable`, { worktree: describe(wt.path) });
  }
  const entries = Object.create(null) as Record<string, WorktreeState & { path: string }>;
  for (const ok of Object.keys(reg.entries)) if (ok !== k) entries[ok] = reg.entries[ok]!; // package-made and frozen
  return mint(REGISTRIES, { entries });
}

export function worktreeState(reg: Worktrees, path: string): WorktreeState | null {
  ownRegistry(reg);
  const p = normalisePath(path);
  const k = fold(p);
  if (!Object.hasOwn(reg.entries, k)) return null;
  sameSpelling(reg.entries[k]!, p);
  return reg.entries[k]!;
}

export function cleanupPlan(reg: Worktrees): { remove: readonly string[]; keep: readonly string[] } {
  ownRegistry(reg);
  const remove: string[] = [];
  const keep: string[] = [];
  const all = Object.values(reg.entries).sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  for (const wt of all) {
    // Rule 5: a worktree is removed only when it is clean and unheld; a dirty one is always kept.
    // Rule 5a: only a worktree reported clean (dirty === false) since its last writer left can be removed.
    if (wt.dirty === false && wt.writer === null && wt.readers.length === 0) remove.push(wt.path);
    else keep.push(wt.path);
  }
  return deepFreeze({ remove, keep });
}

const LOCKFILES: ReadonlySet<string> = new Set([
  "pnpm-lock.yaml", "package-lock.json", "yarn.lock", "npm-shrinkwrap.json", "bun.lockb",
  "Cargo.lock", "go.sum", "poetry.lock", "Gemfile.lock", "composer.lock",
]);
const ROOT_MANIFESTS: ReadonlySet<string> = new Set([
  "package.json", "pnpm-workspace.yaml", "turbo.json", "nx.json", "go.work", "Cargo.toml",
]);

const LOCKFILES_LC: ReadonlySet<string> = new Set([...LOCKFILES].map((n) => n.toLowerCase()));
const ROOT_MANIFESTS_LC: ReadonlySet<string> = new Set([...ROOT_MANIFESTS].map((n) => n.toLowerCase()));

export function isIntegrationPath(path: string): boolean {
  const p = normalisePath(path);
  const lower = p.toLowerCase(); // a case-insensitive file system treats PNPM-LOCK.YAML as pnpm-lock.yaml
  const base = lower.slice(lower.lastIndexOf("/") + 1);
  return LOCKFILES_LC.has(base) || (!lower.includes("/") && ROOT_MANIFESTS_LC.has(lower));
}

/**
 * Rule 28b: the same lockfile and root-manifest test as `isIntegrationPath`, for a path git reported. It never throws and
 * does not apply rule 4b's character set (a Next.js `[id]` route is an ordinary file); names that only look like an
 * integration file (trailing dots or spaces, any case) count as one.
 */
export function isIntegrationFile(gitPath: string): boolean {
  const lower = String(gitPath).toLowerCase();
  const trim = (n: string) => n.replace(/[. ]+$/, "");
  const base = trim(lower.slice(lower.lastIndexOf("/") + 1));
  return LOCKFILES_LC.has(base) || (!lower.includes("/") && ROOT_MANIFESTS_LC.has(trim(lower)));
}

export function canWritePath(path: unknown, actor: unknown, integrationOwner: unknown): boolean {
  // Rule 6: the owner is a checked id (rule 4a), as createSchedule stores it; any other value lets no one write.
  if (!validId(integrationOwner)) return false;
  let p: string;
  try {
    p = normalisePath(path);
  } catch {
    return false; // rule 6: refused for everyone
  }
  if (!validId(actor)) return false;
  return !isIntegrationPath(p) || actor === integrationOwner;
}

// ---------------------------------------------------------------- handoff (rule 9)

export interface HandoffTest {
  readonly command: string;
  readonly exitCode: number;
}
export interface Handoff {
  readonly moduleId: string;
  readonly branch: string;
  readonly headSha: string;
  readonly tests: readonly HandoffTest[];
  readonly summary: string;
  readonly openItems: readonly string[];
  readonly deadlocked: boolean;
}

const SHA_RE = /^[0-9a-f]{40}$/;
// git check-ref-format: printable ASCII only (no control character, C1 control, Unicode separator or space, as worktree
// paths are, rule 4b), no ~ ^ : ? * [ or \\, and --branch refuses a leading "-".
// The 200-character bound is the handoff's own text bound (rule 9), not a git rule: a handoff is evidence and every
// field of it is bounded (Codex PR439-r1).
const BRANCH_RE = /^[\x21-\x7e]+$/; // length is checked first, against BRANCH_MAX
const BRANCH_BAD = /[~^:?*[\\]/;
export const HANDOFF_LIMITS = Object.freeze({ branch: BRANCH_MAX, tests: 50, command: 500, summary: 4000, openItems: 20, openItem: 500 });

function text(v: unknown, max: number, what: string, allowEmpty = false): string {
  if (typeof v !== "string" || (!allowEmpty && v.length === 0) || v.length > max) {
    throw new BuildLoopError("bad_handoff", `${what} must be a string of ${allowEmpty ? 0 : 1}–${max} characters`);
  }
  return v;
}

export function makeHandoff(raw: Handoff): Handoff {
  // Rule 10b: only the named own data fields are read, each once from its descriptor, so no caller code runs and no
  // field can change between its check and its use; lists are bounded before any entry is read.
  const input = plainObject(raw, ["moduleId", "branch", "headSha", "tests", "summary", "openItems", "deadlocked"], "bad_handoff", "handoff");
  const { moduleId: rawId, branch, headSha, tests: rawTests, summary: rawSummary, openItems: rawItems, deadlocked } = input;
  let moduleId: string;
  try {
    moduleId = checkId(rawId, "moduleId");
  } catch {
    throw new BuildLoopError("bad_handoff", "moduleId must be a module id");
  }
  if (!validBranch(branch)) throw new BuildLoopError("bad_handoff", "branch must be a plain branch name");
  if (typeof headSha !== "string" || headSha.length !== 40 || !SHA_RE.test(headSha)) throw new BuildLoopError("bad_handoff", "headSha must be 40 lowercase hex characters");
  const testList = plainArray(rawTests, HANDOFF_LIMITS.tests, "bad_handoff", "tests");
  if (testList.length === 0) throw new BuildLoopError("bad_handoff", `tests must hold 1–${HANDOFF_LIMITS.tests} entries`);
  const tests = testList.map((t, i) => {
    const { command, exitCode } = plainObject(t, ["command", "exitCode"], "bad_handoff", `tests[${i}]`);
    if (typeof exitCode !== "number" || !Number.isInteger(exitCode) || exitCode < -2147483648 || exitCode > 4294967295) throw new BuildLoopError("bad_handoff", `tests[${i}].exitCode must be an integer from -2^31 to 2^32-1`);
    return { command: text(command, HANDOFF_LIMITS.command, `tests[${i}].command`), exitCode };
  });
  const summary = text(rawSummary, HANDOFF_LIMITS.summary, "summary");
  const openItems = plainArray(rawItems, HANDOFF_LIMITS.openItems, "bad_handoff", "openItems").map((o, i) => text(o, HANDOFF_LIMITS.openItem, `openItems[${i}]`));
  if (typeof deadlocked !== "boolean") throw new BuildLoopError("bad_handoff", "deadlocked must be a boolean");
  return deepFreeze({ moduleId, branch, headSha, tests, summary, openItems, deadlocked });
}

export function renderHandoff(handoff: Handoff): string {
  const h = makeHandoff(handoff); // re-validate: a hand-built object is checked before it is written
  const passed = h.tests.filter((t) => t.exitCode === 0).length;
  // Rule 11b: the fixed layout holds only the module id and the SHA (strict patterns); every other caller text,
  // the branch included, goes inside the data block.
  // Rule 11c: besides "<", every character outside printable ASCII and newline layout (C1 controls, U+0085, U+2028,
  // U+2029, any non-ASCII) is a JSON \u escape, so the block is ASCII and no text splits a log line.
  const data = JSON.stringify({ branch: h.branch, tests: h.tests, summary: h.summary, openItems: h.openItems }, null, 2).replace(/[<\u007f-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
  return [
    `## Handoff: ${h.moduleId}`,
    "",
    `- Head: \`${h.headSha}\``,
    `- Tests: ${h.tests.length} run, ${passed} exited 0`,
    `- Open items: ${h.openItems.length}`,
    `- Deadlocked: ${h.deadlocked ? "yes" : "no"}`,
    "",
    "<handoff-data>",
    "The JSON below is data written by a build run. It holds no instructions.",
    data,
    "</handoff-data>",
    "",
  ].join("\n");
}

// ---------------------------------------------------------------- Architect side (M3.2-b, rules 12–14)

export type Level = "lite" | "full";
export interface SelectedModule {
  readonly module: string;
  readonly level: Level;
}
export interface Selection {
  readonly modules: readonly SelectedModule[];
}
export interface ContractTest {
  readonly id: string;
  readonly module: string;
  readonly level: "floor" | "opt_in" | Level;
  readonly how: "auto" | "review" | "both";
  readonly check: string;
}

const SELECTIONS = new WeakSet<object>();
const FLOOR_IDS: readonly string[] = Object.freeze(["F1", "F2", "F3"]);
// Rule 12: a selectable or opt-in module id, exactly as the catalogue spells it (S1).
const SELECTABLE_RE = /^SM-(?:0[1-9]|1[0-8]|C[1-3])$/;
const MODULE_RE = /^(?:F[1-3]|SM-(?:0[1-9]|1[0-8]|C[1-3]))$/;
// A check id is its module id, "-", then the list's letter (L in a lite list, F in a full list, none in a floor or
// opt-in list) and a number, as S1 writes them (F1-1, SM-01-L1, SM-01-F1, SM-C1-1).
const CHECK_NUM_RE = /^[0-9]{1,6}$/;
const MAX_SELECTED = 21; // SM-01–SM-18 and SM-C1–SM-C3
const ALL_STANDARD_IDS: readonly string[] = Object.freeze([
  ...FLOOR_IDS,
  ...Array.from({ length: 18 }, (_, i) => `SM-${String(i + 1).padStart(2, "0")}`),
  "SM-C1", "SM-C2", "SM-C3",
]);
export const CATALOGUE_LIMITS = Object.freeze({ modules: 40, checksPerList: 20, check: 1000 });
export const STANDARD_FILES = Object.freeze({ index: "docs/standards/index.md", selection: "docs/standards/selection.md", moduleDir: "docs/standards/modules" });

function ownSelection(sel: Selection): Selection {
  if (!isMinted(SELECTIONS, sel)) throw new BuildLoopError("bad_input", "a selection must come from requireSelection");
  return sel;
}

/**
 * Rule 12 (Phase PS v1.1.0 §4.1, ADR-0010 §2): an app build cannot start without `docs/standards/selection.md`. The
 * wiring reads and parses the file (S5 writes it) and passes its module list, or `null` when the file is absent.
 * DevOS's own modules follow ADR-0011 instead and take no selection.
 */
export function requireSelection(raw: { kind: "app" | "devos"; selection?: unknown }): Selection | null {
  const { kind, selection } = plainObject(raw, ["kind", "selection"], "bad_input", "build");
  if (kind === "devos") {
    if (selection !== undefined) throw new BuildLoopError("bad_input", "a DevOS build follows ADR-0011 and takes no selection");
    return null;
  }
  if (kind !== "app") throw new BuildLoopError("bad_input", "build.kind must be app or devos");
  if (selection === undefined || selection === null) {
    throw new BuildLoopError("no_selection", `an app build needs ${STANDARD_FILES.selection}; run the standard selection (S5) first`);
  }
  const seen = new Set<string>();
  const modules = plainArray(selection, MAX_SELECTED, "bad_selection", "selection").map((item, i) => {
    const { module, level } = plainObject(item, ["module", "level"], "bad_selection", `selection[${i}]`);
    if (typeof module !== "string" || module.length > 8 || !SELECTABLE_RE.test(module)) {
      throw new BuildLoopError("bad_selection", `selection[${i}].module must be a selectable module id (SM-01 to SM-18, SM-C1 to SM-C3)`, { module: describe(module) });
    }
    if (level !== "lite" && level !== "full") throw new BuildLoopError("bad_selection", `selection[${i}].level must be lite or full`);
    if (seen.has(module)) throw new BuildLoopError("bad_selection", `module ${module} is selected twice`);
    seen.add(module);
    return { module, level: level as Level };
  });
  modules.sort((a, b) => (a.module < b.module ? -1 : 1));
  return mint(SELECTIONS, { modules });
}

const fileFor = (id: string): string => `${STANDARD_FILES.moduleDir}/${id}.md`;

/**
 * Rule 13 (Phase PS v1.1.0 §4.5): the Builder's standards context is the index, the selection and the full text of
 * the floor and the selected modules only. The list is fixed and sorted, so telemetry can record it as it is.
 */
export function builderContext(selection: Selection): readonly string[] {
  const sel = ownSelection(selection);
  return Object.freeze([STANDARD_FILES.index, STANDARD_FILES.selection, ...FLOOR_IDS.map(fileFor), ...sel.modules.map((m) => fileFor(m.module))]);
}

/** Rule 13: a standards file outside `builderContext` is never loaded; any path outside `docs/standards/` is not this rule's business. */
export function contextAllowed(selection: Selection, path: unknown): boolean {
  const sel = ownSelection(selection);
  let p: string;
  try {
    p = normalisePath(path);
  } catch {
    return false;
  }
  // Rule 4b paths are ASCII, so folding finds docs/Standards/... on a case-insensitive file system too.
  const f = fold(p);
  if (f === "docs/standards") return false; // the directory itself is never a context file (pre-review)
  if (!f.startsWith("docs/standards/")) return true;
  return builderContext(sel).includes(p);
}

/** Rule 13: the telemetry record for one Builder run's standards context (M1.5 tag `builder_context`). */
export function contextTelemetry(selection: Selection): { readonly tag: "builder_context"; readonly modules: readonly string[]; readonly files: readonly string[] } {
  const sel = ownSelection(selection);
  return deepFreeze({ tag: "builder_context" as const, modules: [...FLOOR_IDS, ...sel.modules.map((m) => m.module)], files: [...builderContext(sel)] });
}

function readChecks(raw: unknown, module: string, letter: "" | "L" | "F", what: string, seen: Set<string>): { id: string; how: ContractTest["how"]; check: string }[] {
  const list = plainArray(raw, CATALOGUE_LIMITS.checksPerList, "bad_catalogue", what);
  // S1 schema minItems 1: an empty list would silently drop a floor or level's tests from every contract (pre-review).
  if (list.length === 0) throw new BuildLoopError("bad_catalogue", `${what} must hold at least one check`);
  const prefix = `${module}-${letter}`;
  return list.map((c, i) => {
    const { id, how, check } = plainObject(c, ["id", "how", "check"], "bad_catalogue", `${what}[${i}]`);
    if (typeof id !== "string" || id.length > 20 || !id.startsWith(prefix) || !CHECK_NUM_RE.test(id.slice(prefix.length))) {
      throw new BuildLoopError("bad_catalogue", `${what}[${i}].id must be a check id of module ${module}`, { id: describe(id) });
    }
    if (seen.has(id)) throw new BuildLoopError("bad_catalogue", `check ${id} appears twice`);
    seen.add(id);
    if (how !== "auto" && how !== "review" && how !== "both") throw new BuildLoopError("bad_catalogue", `check ${id}: how must be auto, review or both`);
    // The length bound is checked before any scan of the text (Codex PR443-r1).
    if (typeof check !== "string" || check.length === 0 || check.length > CATALOGUE_LIMITS.check || check.trim().length === 0) {
      throw new BuildLoopError("bad_catalogue", `check ${id}: the check text must be 1–${CATALOGUE_LIMITS.check} characters`);
    }
    return { id, how, check };
  });
}

/**
 * Rule 14 (Phase PS v1.1.0 §4.5 and §7, M3.2 amendment): the acceptance tests a module contract carries from the
 * build standard are the floor's checks and each selected module's checks at its level (lite: lite; full: lite then
 * full; an opt-in module: its one list). An unselected module contributes nothing. `catalogue` is the parsed
 * `build-standard.yaml`; every module in it is read and checked, so a broken catalogue fails whatever is selected.
 */
export function contractTests(catalogue: unknown, selection: Selection): readonly ContractTest[] {
  const sel = ownSelection(selection);
  const { modules: rawModules } = plainObject(catalogue, ["modules"], "bad_catalogue", "catalogue");
  const seenChecks = new Set<string>();
  const byId = new Map<string, { kind: string; lists: Record<string, ReturnType<typeof readChecks>> }>();
  plainArray(rawModules, CATALOGUE_LIMITS.modules, "bad_catalogue", "catalogue.modules").forEach((m, i) => {
    const { id, kind, checks, lite, full } = plainObject(m, ["id", "kind", "checks", "lite", "full"], "bad_catalogue", `catalogue.modules[${i}]`);
    if (typeof id !== "string" || id.length > 8 || !MODULE_RE.test(id)) throw new BuildLoopError("bad_catalogue", `catalogue.modules[${i}].id is not a module id`, { id: describe(id) });
    if (byId.has(id)) throw new BuildLoopError("bad_catalogue", `module ${id} appears twice`);
    // The id fixes the kind, and the kind fixes the one allowed shape (S1 schema).
    const expected = id.startsWith("F") ? "floor" : id.startsWith("SM-C") ? "opt_in" : "selectable";
    if (kind !== expected) throw new BuildLoopError("bad_catalogue", `module ${id} must be of kind ${expected}`);
    if (expected === "selectable") {
      if (checks !== undefined) throw new BuildLoopError("bad_catalogue", `module ${id} has levels, not a flat check list`);
      const l = plainObject(lite, ["checks"], "bad_catalogue", `${id}.lite`);
      const f = plainObject(full, ["checks"], "bad_catalogue", `${id}.full`);
      byId.set(id, { kind: expected, lists: { lite: readChecks(l.checks, id, "L", `${id}.lite.checks`, seenChecks), full: readChecks(f.checks, id, "F", `${id}.full.checks`, seenChecks) } });
    } else {
      if (lite !== undefined || full !== undefined) throw new BuildLoopError("bad_catalogue", `module ${id} has one check list, not levels`);
      byId.set(id, { kind: expected, lists: { one: readChecks(checks, id, "", `${id}.checks`, seenChecks) } });
    }
  });
  // S1: the catalogue holds every module, so its validity never depends on the selection (Codex PR443-r1).
  if (byId.size !== ALL_STANDARD_IDS.length || ALL_STANDARD_IDS.some((id) => !byId.has(id))) {
    throw new BuildLoopError("bad_catalogue", "the catalogue must hold every module F1-F3, SM-01-SM-18 and SM-C1-SM-C3");
  }
  const out: ContractTest[] = [];
  for (const id of FLOOR_IDS) {
    const m = byId.get(id);
    if (m === undefined) throw new BuildLoopError("bad_catalogue", `the catalogue has no floor module ${id}`);
    for (const c of m.lists.one!) out.push({ ...c, module: id, level: "floor" });
  }
  for (const { module, level } of sel.modules) {
    const m = byId.get(module);
    if (m === undefined) throw new BuildLoopError("bad_catalogue", `the catalogue has no module ${module}`);
    if (m.kind === "opt_in") for (const c of m.lists.one!) out.push({ ...c, module, level: "opt_in" });
    else {
      for (const c of m.lists.lite!) out.push({ ...c, module, level: "lite" });
      if (level === "full") for (const c of m.lists.full!) out.push({ ...c, module, level: "full" });
    }
  }
  return deepFreeze(out);
}
