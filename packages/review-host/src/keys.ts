// M3.4-c3-b-2 (docs/modules/M3.4.md): what both model calls do with a key and with a step before the start. Not exported by
// the package.
import { NotStarted } from "@devos/review";

/** A key that can stand in a header: printable, with no space or line break. */
export const isKey = (k: string): boolean => /^[\x21-\x7e]{20,500}$/.test(k);

const REFUSED = new Set([400, 401, 403, 404, 413, 429, 529]);
/** A provider's answer that says no model ran. Any other failure after a request was sent may have cost something. */
export const noModelRan = (status: number): boolean => REFUSED.has(status);

/** Every string in a value, names included. The value's depth is bounded by the reader of the model's text. */
const flat = (v: unknown): string[] => (typeof v === "string" ? [v] : typeof v === "object" && v !== null ? Object.entries(v).flatMap(([k, x]) => [k, ...flat(x)]) : []);
/** The last check that no answer carries the key, on what is given and so after every unescaping (F1). */
export const holdsKey = (v: unknown, key: string): boolean => flat(v).some((t) => t.includes(key));

/** Waits for a step that cannot be cancelled, but never past the stop. */
export function orStop<T>(step: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(new NotStarted("stopped"));
    if (signal.aborted) onAbort(); else signal.addEventListener("abort", onAbort, { once: true });
    step.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}
