import { types } from "node:util";
import { BuildLoopError, type BuildLoopErrorCode } from "./index.js";

// The readers every entry point of this package uses for caller data (docs/modules/M3.2.md, rules 10b and 29c). Internal:
// not in the package's exports. It and index.ts import each other, which is safe because this file runs nothing on load.

/*
 * Rule 10b (design note, Codex PR436-r2: caller data is read through property descriptors only). A copy of the
 * whole input (structuredClone) did work before any bound was checked and dropped non-enumerable fields. So caller
 * data is never copied or iterated: only the named own fields are read, each from its descriptor (so no caller code
 * runs: an accessor, enumerable or not, is refused), only from a real plain object or array (a Proxy, a class
 * instance or an array subclass is refused), and an array's length is checked against its bound before any element
 * is read. Unknown fields are ignored and never read.
 */
export function plainObject(v: unknown, fields: readonly string[], code: BuildLoopErrorCode, what: string): Record<string, unknown> {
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

export function plainArray(v: unknown, max: number, code: BuildLoopErrorCode, what: string): unknown[] {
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

const ABORTED = Object.getOwnPropertyDescriptor(AbortSignal.prototype, "aborted")!.get as (this: unknown) => boolean;

/** The run signal's state read through the native getter: an own `aborted` property of the caller's object never runs or lies. */
export function isAborted(signal: AbortSignal | undefined): boolean {
  return signal !== undefined && ABORTED.call(signal);
}

/** An optional run signal: absent, or a real AbortSignal. */
export function plainSignal(v: unknown, what: string): AbortSignal | undefined {
  if (v === undefined) return undefined;
  // Brand check (Codex-class finding, pre-review PR523-r3): `instanceof` accepts Object.create(AbortSignal.prototype). The
  // native `aborted` getter throws on anything that is not a real signal, and runs no caller code on a real one.
  try {
    if (types.isProxy(v) || typeof v !== "object" || v === null) throw new TypeError("not a signal");
    ABORTED.call(v);
  } catch {
    throw new BuildLoopError("bad_input", `${what} must be an AbortSignal`);
  }
  return v as AbortSignal;
}
