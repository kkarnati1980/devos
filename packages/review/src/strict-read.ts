// M3.4 (docs/modules/M3.4.md, design notes "Presence is an own key, never a value" and "parseVerdict validates its own
// copy"): the one strict reader of input objects. Internal: not exported from the package index. Used by the review
// client (request, options, job, injected call result) and by `parseVerdict`, so every reader of a verdict object reads it
// the same way, once, into a copy it owns.
import { types } from "node:util";
import { ReviewError } from "./errors.js";

/** Reads one own data property; an accessor or a missing key throws `bad_input`. */
export function own(o: object, k: string, what = "request"): unknown {
  const d = Object.getOwnPropertyDescriptor(o, k);
  if (!d || !("value" in d)) throw new ReviewError("bad_input", `${what}.${k} must be an own data property`);
  return d.value;
}

/**
 * Returns a map holding exactly the keys that are own data properties of `raw`, each read once. A key is present when
 * it is an own key, whatever its value: `undefined` and `null` are present values, checked like any other, and a
 * default applies only to a key that is absent from the map. `raw` must be a plain object (prototype `Object.prototype`
 * or null), never a Proxy or an array, with every required key and no key outside `required` and `optional`.
 */
export function readFields(raw: unknown, required: readonly string[], what: string, optional: readonly string[] = []): Map<string, unknown> {
  if (types.isProxy(raw)) throw new ReviewError("bad_input", `${what} must not be a Proxy`);
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new ReviewError("bad_input", `${what} must be an object`);
  const proto = Object.getPrototypeOf(raw);
  if (proto !== Object.prototype && proto !== null) throw new ReviewError("bad_input", `${what} must be a plain object`);
  const have = Reflect.ownKeys(raw);
  const allowed = [...required, ...optional];
  if (!required.every((k) => have.includes(k)) || !have.every((k) => typeof k === "string" && allowed.includes(k))) throw new ReviewError("bad_input", `${what} keys must be exactly ${required.join(", ")}${optional.length > 0 ? ` (optional: ${optional.join(", ")})` : ""}`);
  const out = new Map<string, unknown>();
  for (const k of allowed) if (have.includes(k)) out.set(k, own(raw, k, what));
  return out;
}

/** `readFields` with only required keys, in their order. */
export function readExact(raw: unknown, keys: readonly string[], what: string): unknown[] {
  const m = readFields(raw, keys, what);
  return keys.map((k) => m.get(k));
}

const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
/** Text Postgres can keep: its text and jsonb types refuse NUL and unpaired surrogates. */
export const storable = (t: unknown): boolean => typeof t === "string" && !t.includes("\u0000") && !LONE_SURROGATE.test(t);

const VERDICT_KEYS = ["verdict", "sha", "summary", "findings"] as const;
const FINDING_KEYS = ["severity", "file", "line", "evidence", "consequence"] as const;
const MAX_FINDINGS = 100;

/**
 * Copies a verdict object by the strict reader: exactly the verdict keys as own data properties, `findings` a real
 * array (never a Proxy or subclass) of at most 100 own elements and nothing else, and each finding a plain object with
 * exactly the finding keys. Every property is read once; the result is a fresh object, a fresh array and fresh findings
 * that no caller holds a reference to. Any other shape throws.
 */
export function verdictCopy(raw: unknown): { verdict: unknown; sha: unknown; summary: unknown; findings: Record<string, unknown>[] } {
  const v = readFields(raw, VERDICT_KEYS, "verdict");
  const f = v.get("findings");
  if (!Array.isArray(f) || types.isProxy(f) || Object.getPrototypeOf(f) !== Array.prototype) throw new ReviewError("bad_verdict", "findings must be an array");
  const n = own(f, "length", "findings");
  if (typeof n !== "number" || n > MAX_FINDINGS || Reflect.ownKeys(f).length !== n + 1) throw new ReviewError("bad_verdict", "findings must hold at most 100 elements and nothing else");
  const findings: Record<string, unknown>[] = [];
  for (let i = 0; i < n; i++) {
    const m = readFields(own(f, String(i), "findings"), FINDING_KEYS, "finding");
    findings.push(Object.fromEntries(FINDING_KEYS.map((k) => [k, m.get(k)])));
  }
  return { verdict: v.get("verdict"), sha: v.get("sha"), summary: v.get("summary"), findings };
}
