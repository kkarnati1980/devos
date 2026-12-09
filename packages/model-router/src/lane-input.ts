// M3.6-b1-i lane input boundary (docs/modules/M3.6.md rules 16, 16e, 16g). Pure: every caller value is read through
// descriptors into fresh, checked values, so no caller getter, setter or Proxy trap runs and no caller object is kept.
import { inspect, types } from "node:util";
import { deserialize, serialize } from "node:v8";
import { makeConfig, RouterConfigError, DEFAULT_CONFIG, type AttemptRecord, type RouterConfig, type RunErrorType } from "./index.js";

export type LaneErrorCode = "bad_input" | "bad_state" | "gate_pending";
export class LaneError extends Error {
  constructor(readonly code: LaneErrorCode, message: string) {
    super(message);
    this.name = "LaneError";
  }
}

// The enums are keyed by the router's own types, so the compiler refuses a list that misses or adds a value (the
// router's RunErrorType equals run-engine's, AT8): a new error type can never be refused here (pre-review).
const ERROR_TYPE_SET: Readonly<Record<RunErrorType, true>> = {
  provider_error: true, rate_limited: true, policy_denied: true, budget_exceeded: true, timeout: true, cancelled: true, missing_input: true, sandbox_error: true, internal: true,
};
const STATUS_SET: Readonly<Record<AttemptRecord["status"], true>> = { succeeded: true, failed: true, limit_hit: true, cancelled: true };
const ERROR_TYPES: readonly string[] = Object.keys(ERROR_TYPE_SET);
const STATUSES: readonly string[] = Object.keys(STATUS_SET);
export const ROLES: readonly string[] = Object.freeze(["chief", "analyst", "architect", "builder", "tester", "reviewer", "release", "maintainer"]);

const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;
/** A task's history: at most 10 000 runs, this boundary's own limit (rule 16e); b1-ii keeps at most this many run ids per module, so the lanes refuse a module's runs first. */
const MAX_HISTORY = 10_000;
/** Rule 16e: the boundary checks types, never content size; errors, diffs and artifacts are bounded by the router (rule 6). */
const UNBOUNDED = Number.MAX_SAFE_INTEGER;
const CONFIG_KEYS: readonly string[] = ["models", "roles", "deadlockAttempts"];

/**
 * An ordinary object only (Codex PR449-r2, as an allowlist): V8 names the kind of every object from its internal
 * class, whatever its prototype, and util.inspect reports that name without calling a getter, a custom inspector or a
 * Proxy trap (Proxies are refused before this). A plain object is named `Object`; a Date, Map, WeakRef, Intl object,
 * iterator, class instance or any other built-in or exotic kind is not, so it is never read as plain data.
 */
const INSPECT = { depth: 0, customInspect: false, showProxy: true, getters: false, maxStringLength: 0, maxArrayLength: 0, breakLength: Infinity } as const;
function ordinary(raw: object, proto: unknown): boolean {
  const shown = inspect(raw, INSPECT);
  return proto === null ? shown.startsWith("[Object: null prototype] {") : shown.startsWith("{");
}

/** First half of a plain object: no Proxy, no array, Object.prototype or null as its prototype. Its kind is proved by `ordinaryKind` once every key and value is checked (rule 16g). */
function plainObject(raw: unknown, what: string): asserts raw is object {
  if (typeof raw !== "object" || raw === null || types.isProxy(raw) || Array.isArray(raw)) throw new LaneError("bad_input", `${what} must be a plain object`);
  const proto = protoOf(raw, what);
  if (proto !== Object.prototype && proto !== null) throw new LaneError("bad_input", `${what} must be a plain object`);
}

function protoOf(raw: object, what: string): unknown {
  try {
    return Object.getPrototypeOf(raw);
  } catch {
    throw new LaneError("bad_input", `${what} must be a plain value`);
  }
}

/**
 * Reads only own data properties of a plain object (never a Proxy, so no trap runs); anything else is refused before a
 * value is used. Every value returned is a primitive (Codex PR449-r1): a field named in `arrays` must be a plain array
 * and comes back as a fresh array of primitives; any other object or function value is refused, so no caller object
 * ever crosses the boundary.
 */
export function fields(raw: unknown, names: readonly string[], what: string, arrays: readonly string[] = []): Record<string, unknown> {
  plainObject(raw, what);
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
    const value: unknown = d?.value;
    if (arrays.includes(name) && value !== undefined) out[name] = list(value, UNBOUNDED, `${what}.${name}`).map((v, i) => primitive(v, `${what}.${name}[${i}]`));
    else out[name] = primitive(value, `${what}.${name}`);
  }
  cloneKind(raw, what); // every value is now checked: a primitive or a plain array of primitives
  return out;
}

/**
 * Rule 16g (Codex PR449-r2): an ordinary object, proved by V8's own structured clone. It runs only after every own key
 * of the object (and of every object inside it) is checked as a string-keyed data property holding a checked value, so
 * the clone reads data and runs no caller code. A WeakRef, Intl object, iterator, Promise or any other kind V8 cannot
 * clone throws; a Date, Map, Set, boxed primitive, RegExp, error or buffer comes back as its own kind. Only a plain
 * object (null prototype included) comes back with Object.prototype, whatever prototype the caller gave it.
 */
function cloneKind(raw: object, what: string): void {
  let back: unknown;
  try {
    back = deserialize(serialize(raw));
  } catch {
    throw new LaneError("bad_input", `${what} must be a plain object`);
  }
  if (typeof back !== "object" || back === null || Array.isArray(back) || Object.getPrototypeOf(back) !== Object.prototype) {
    throw new LaneError("bad_input", `${what} must be a plain object`);
  }
  // The class-name check, also only now (pre-review r3): util.inspect reads Symbol.toStringTag, an own `constructor`
  // and error fields, so on an unchecked object it could run a caller getter or Symbol.hasInstance. Every own key is
  // now a string-keyed data property holding a checked value, so it reads only data and Object.prototype.
  if (!ordinary(raw, Object.getPrototypeOf(raw))) throw new LaneError("bad_input", `${what} must be a plain object`);
}

/** A primitive only: an object, array, function or Proxy value is refused (Codex PR449-r1). */
function primitive(value: unknown, what: string): unknown {
  if ((typeof value === "object" && value !== null) || typeof value === "function") throw new LaneError("bad_input", `${what} must be a plain value, not an object`);
  return value;
}

/** A plain array read by index through descriptors, bounded before any entry is read. */
function list(raw: unknown, max: number, what: string): unknown[] {
  if (types.isProxy(raw) || !Array.isArray(raw) || protoOf(raw as object, what) !== Array.prototype) throw new LaneError("bad_input", `${what} must be a plain array`);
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
  if (typeof value !== "string" || value.length > max) throw new LaneError("bad_input", max === UNBOUNDED ? `${what} must be a string` : `${what} must be a string of at most ${max} characters`);
  return value;
}

export function id(value: unknown, what: string): string {
  if (typeof value !== "string" || !ID.test(value)) throw new LaneError("bad_input", `${what} must be an id (letters, digits, . _ -, at most 200)`);
  return value;
}

/** Rule 16: the history is copied into fresh records of checked values, so no caller object reaches decideNext or an action. */
export function readHistory(raw: unknown): AttemptRecord[] {
  try {
    return readHistoryInner(raw);
  } catch (e) {
    if (e instanceof LaneError) throw e;
    throw new LaneError("bad_input", "history must be a plain array of plain run records"); // a Proxy trap or accessor threw
  }
}

function readHistoryInner(raw: unknown): AttemptRecord[] {
  const ids = new Set<string>();
  const entries = list(raw, MAX_HISTORY, "history");
  // Every run end carries its run (rule 16, Codex PR448-r1): an empty history is refused at the boundary.
  if (entries.length === 0) throw new LaneError("bad_input", "history must hold the ended run");
  return entries.map((entry, i) => {
    const r = fields(entry, ["runId", "status", "model", "errorType", "errors", "diff", "artifacts"], `history[${i}]`, ["errors", "artifacts"]);
    if (typeof r.status !== "string" || !STATUSES.includes(r.status)) throw new LaneError("bad_input", `history[${i}].status must be succeeded, failed, limit_hit or cancelled`);
    if (r.errorType !== undefined && (typeof r.errorType !== "string" || !ERROR_TYPES.includes(r.errorType))) {
      throw new LaneError("bad_input", `history[${i}].errorType must be a run error type`);
    }
    const rec: AttemptRecord = { runId: id(r.runId, `history[${i}].runId`), status: r.status as AttemptRecord["status"], model: text(r.model, 200, `history[${i}].model`) };
    // A task's history is append-only with one record per run (rule 16e), so a repeated run id is refused (pre-review).
    if (ids.has(rec.runId)) throw new LaneError("bad_input", `history[${i}].runId repeats an earlier run`);
    ids.add(rec.runId);
    if (r.errorType !== undefined) rec.errorType = r.errorType as RunErrorType;
    // fields has already copied both lists into fresh arrays of primitives; each entry must be a string.
    if (r.errors !== undefined) rec.errors = (r.errors as unknown[]).map((e) => text(e, UNBOUNDED, `history[${i}].errors[]`));
    if (r.diff !== undefined) rec.diff = text(r.diff, UNBOUNDED, `history[${i}].diff`);
    if (r.artifacts !== undefined) rec.artifacts = (r.artifacts as unknown[]).map((e) => text(e, UNBOUNDED, `history[${i}].artifacts[]`));
    return rec;
  });
}

/**
 * One level of a plain object copied through descriptors into a fresh object: every own key must be a string-named
 * data property, so no getter, setter or Proxy trap of the caller runs once a value is used (rule 16).
 */
function copyPlain(raw: unknown, what: string): Record<string, unknown> {
  plainObject(raw, what);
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
export function readConfig(raw: unknown): RouterConfig {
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
  // Rule 16g, innermost first: models and roles hold only checked strings (or null), so each clone reads data only;
  // then the top level, whose values are now all checked.
  if (top.models !== undefined) cloneKind(top.models as object, "config.models");
  if (top.roles !== undefined) cloneKind(top.roles as object, "config.roles");
  cloneKind(raw as object, "config");
  try {
    return makeConfig(fresh as Parameters<typeof makeConfig>[0]);
  } catch (e) {
    if (e instanceof RouterConfigError) throw e;
    throw new LaneError("bad_input", "config must be a router config");
  }
}
