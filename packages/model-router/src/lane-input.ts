// M3.6-b1-i lane input boundary (docs/modules/M3.6.md rules 16, 16e, 16h). Pure: every caller value arrives as JSON
// text, a primitive, so no caller getter, setter, Proxy trap or exotic object can reach it; JSON.parse builds only
// plain objects, plain arrays and JSON primitives, which the boundary checks and returns as fresh values.
import { makeConfig, RouterConfigError, DEFAULT_CONFIG, type AttemptRecord, type RouterConfig, type RunErrorType } from "./index.js";

export type LaneErrorCode = "bad_input" | "bad_state" | "gate_pending";
export class LaneError extends Error {
  constructor(readonly code: LaneErrorCode, message: string) {
    super(message);
    this.name = "LaneError";
  }
}

// The enums are keyed by the router's own types, so the compiler refuses a list that misses or adds a value (the
// router's RunErrorType equals run-engine's, AT8): a new error type can never be refused here.
const ERROR_TYPE_SET: Readonly<Record<RunErrorType, true>> = {
  provider_error: true, rate_limited: true, policy_denied: true, budget_exceeded: true, timeout: true, cancelled: true, missing_input: true, sandbox_error: true, internal: true,
};
const STATUS_SET: Readonly<Record<AttemptRecord["status"], true>> = { succeeded: true, failed: true, limit_hit: true, cancelled: true };
const ERROR_TYPES: readonly string[] = Object.keys(ERROR_TYPE_SET);
const STATUSES: readonly string[] = Object.keys(STATUS_SET);
export const ROLES: readonly string[] = Object.freeze(["chief", "analyst", "architect", "builder", "tester", "reviewer", "release", "maintainer"]);

const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;
/** A task's history: 1 to 10 000 runs, this boundary's own limit (rule 16e). */
export const MAX_HISTORY = 10_000;
const CONFIG_KEYS: readonly string[] = ["models", "roles", "deadlockAttempts"];
const HISTORY_KEYS: readonly string[] = ["runId", "status", "model", "errorType", "errors", "diff", "artifacts"];

/** A JSON value as JSON.parse builds it: only plain objects, plain arrays and JSON primitives. */
type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type JsonObject = { [key: string]: Json };

/** Rule 16h: the only way in is one string of JSON text, parsed with no reviver, so no caller code can run. */
export function parse(text: unknown, what: string): Json {
  if (typeof text !== "string") throw new LaneError("bad_input", `${what} must be JSON text`);
  try {
    return JSON.parse(text) as Json;
  } catch {
    throw new LaneError("bad_input", `${what} must be valid JSON`);
  }
}

function isObject(value: Json | undefined): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** An own data key, never set through the prototype chain, so even a name such as `__proto__` stays a key. */
function define(obj: object, key: string, value: unknown): void {
  Object.defineProperty(obj, key, { value, enumerable: true, writable: true, configurable: true });
}

/** A caller key in an error message, cut to 40 characters, so a huge key never makes a huge message. */
function keyName(key: string): string {
  return JSON.stringify(key.length > 40 ? `${key.slice(0, 40)}…` : key);
}

/** An own value only: a key JSON.parse did not create (an inherited name) reads as absent. */
function own(obj: JsonObject, key: string): Json | undefined {
  return Object.hasOwn(obj, key) ? obj[key] : undefined;
}

function primitive(value: Json | undefined, what: string): null | boolean | number | string | undefined {
  if (typeof value === "object" && value !== null) throw new LaneError("bad_input", `${what} must be a JSON primitive, not an object or array`);
  return value;
}

/**
 * The named keys of a parsed JSON object (rule 16): any other key is refused, and a `__proto__` key (JSON.parse makes it
 * an own key) always, even when named. Each value is a JSON primitive, or for a name in `arrays` an array of JSON primitives copied into a
 * fresh array; an absent key reads as `undefined`.
 */
function fieldsOf(value: Json, names: readonly string[], what: string, arrays: readonly string[]): Record<string, unknown> {
  if (!isObject(value)) throw new LaneError("bad_input", `${what} must be a JSON object`);
  for (const key of Object.keys(value)) {
    // A `__proto__` key is always refused (AT13, Codex PR451-r1), even if a caller names it.
    if (key === "__proto__" || !names.includes(key)) throw new LaneError("bad_input", `${what} has a key that is not one of ${names.join(", ")}`);
  }
  const out: Record<string, unknown> = {};
  for (const name of names) {
    const v = own(value, name);
    if (arrays.includes(name) && v !== undefined) {
      if (!Array.isArray(v)) throw new LaneError("bad_input", `${what}.${name} must be a JSON array`);
      define(out, name, v.map((e, i) => primitive(e, `${what}.${name}[${i}]`)));
    } else define(out, name, primitive(v, `${what}.${name}`));
  }
  return out;
}

/** The named fields of one JSON object given as text (rule 16h); see `fieldsOf`. */
export function fields(text: unknown, names: readonly string[], what: string, arrays: readonly string[] = []): Record<string, unknown> {
  return fieldsOf(parse(text, what), names, what, arrays);
}

function str(value: unknown, what: string, max?: number): string {
  if (typeof value !== "string" || (max !== undefined && value.length > max)) throw new LaneError("bad_input", max === undefined ? `${what} must be a string` : `${what} must be a string of at most ${max} characters`);
  return value;
}

export function id(value: unknown, what: string): string {
  if (typeof value !== "string" || !ID.test(value)) throw new LaneError("bad_input", `${what} must be an id (letters, digits, . _ -, at most 200)`);
  return value;
}

/** Rules 16, 16e: a task's history as JSON text, oldest run first, read into fresh records of checked values. */
export function readHistory(text: unknown): AttemptRecord[] {
  const entries = parse(text, "history");
  if (!Array.isArray(entries)) throw new LaneError("bad_input", "history must be a JSON array");
  // Every run end carries its run (Codex PR448-r1): an empty history is refused; 10 000 runs is this boundary's limit.
  if (entries.length === 0) throw new LaneError("bad_input", "history must hold the ended run");
  if (entries.length > MAX_HISTORY) throw new LaneError("bad_input", `history holds at most ${MAX_HISTORY} runs`);
  const ids = new Set<string>();
  return entries.map((entry, i) => {
    const w = `history[${i}]`;
    const r = fieldsOf(entry, HISTORY_KEYS, w, ["errors", "artifacts"]);
    if (typeof r.status !== "string" || !STATUSES.includes(r.status)) throw new LaneError("bad_input", `${w}.status must be succeeded, failed, limit_hit or cancelled`);
    if (r.errorType !== undefined && (typeof r.errorType !== "string" || !ERROR_TYPES.includes(r.errorType))) throw new LaneError("bad_input", `${w}.errorType must be a run error type`);
    const rec: AttemptRecord = { runId: id(r.runId, `${w}.runId`), status: r.status as AttemptRecord["status"], model: str(r.model, `${w}.model`, 200) };
    // One record per run (rule 16e): a repeated run id is refused.
    if (ids.has(rec.runId)) throw new LaneError("bad_input", `${w}.runId repeats an earlier run`);
    ids.add(rec.runId);
    if (r.errorType !== undefined) rec.errorType = r.errorType as RunErrorType;
    // Rule 16e: content is checked for type only, never for size; the router bounds the handoff (rule 6).
    if (r.errors !== undefined) rec.errors = (r.errors as unknown[]).map((e, j) => str(e, `${w}.errors[${j}]`));
    if (r.diff !== undefined) rec.diff = str(r.diff, `${w}.diff`);
    if (r.artifacts !== undefined) rec.artifacts = (r.artifacts as unknown[]).map((e, j) => str(e, `${w}.artifacts[${j}]`));
    return rec;
  });
}

/** A config map (`models` or `roles`): a JSON object of at most 100 keys whose values are strings (or null, for a model). */
function configMap(value: Json, what: string, nullable: boolean): Record<string, string | null> {
  if (!isObject(value)) throw new LaneError("bad_input", `${what} must be a JSON object`);
  const keys = Object.keys(value);
  if (keys.length > 100) throw new LaneError("bad_input", `${what} has too many keys`);
  const out: Record<string, string | null> = {};
  for (const k of keys) {
    // A `__proto__` key is bad_input everywhere (AT13, Codex PR451-r1).
    if (k === "__proto__") throw new LaneError("bad_input", `${what} has a __proto__ key`);
    const v = value[k];
    if (typeof v !== "string" && !(nullable && v === null)) throw new LaneError("bad_input", `${what}[${keyName(k)}] must be a string${nullable ? " or null" : ""}`);
    // A model id is at most 200 characters, the bound a finished run's model is read with (Codex PR446-r2).
    if (nullable && typeof v === "string" && v.length > 200) throw new LaneError("bad_input", `${what}[${keyName(k)}] must be at most 200 characters`);
    // Defined as an own data key, never set through the prototype chain, so makeConfig sees every key it is given.
    define(out, k, v);
  }
  return out;
}

/** Rule 16h: the router config as JSON text (`DEFAULT_CONFIG` when `undefined`), checked for types before makeConfig. */
export function readConfig(text: unknown): RouterConfig {
  if (text === undefined) return DEFAULT_CONFIG;
  const top = parse(text, "config");
  if (!isObject(top)) throw new LaneError("bad_input", "config must be a JSON object");
  for (const key of Object.keys(top)) {
    if (!CONFIG_KEYS.includes(key)) throw new LaneError("bad_input", `config key ${keyName(key)} is not a router config key`);
  }
  const fresh: Record<string, unknown> = {};
  const models = own(top, "models");
  const roles = own(top, "roles");
  if (models !== undefined) fresh.models = configMap(models, "config.models", true);
  if (roles !== undefined) fresh.roles = configMap(roles, "config.roles", false);
  if (Object.hasOwn(top, "deadlockAttempts")) {
    // A number only; its range stays makeConfig's check.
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
