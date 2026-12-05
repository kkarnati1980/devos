// M3.3 design note "Data crosses as text" (docs/modules/M3.3.md): the one way a caller's text becomes data in this
// package. Shared by testPlan (contract tests) and the evidence functions; not exported from the package index.
export type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
/**
 * A string primitive within `max` UTF-16 units (an O(1) read, checked before the parse) that is canonical JSON, i.e.
 * exactly what JSON.stringify writes for the value it parses to; otherwise `undefined`. JSON.parse returns only fresh
 * plain data (no accessor, Proxy, prototype, symbol key, typed array, shared reference or cycle), so no caller code runs
 * and every later step is linear in text the call has already bounded.
 */
export function readText(text: unknown, max: number): Json | undefined {
  if (typeof text !== "string" || text.length > max) return undefined;
  try {
    const v = JSON.parse(text) as Json;
    return JSON.stringify(v) === text ? v : undefined;
  } catch {
    return undefined;
  }
}
