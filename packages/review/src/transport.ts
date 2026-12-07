// M3.4-c2-b-2b-3a (design note "The tie-break asks once and is checked like a verdict", pre-review L2): the one
// exchange with the host review service and the one-read helper, shared by the review and tie-break calls. Internal:
// `index.ts` never re-exports this module, so no importer can send a request that `requestReview` or
// `requestTieBreak` did not check.
import { createConnection } from "node:net";
import { types } from "node:util";
import { ReviewError } from "./errors.js";

/** Decision 8: the review call's timeout, as the bootstrap runner (900 s). */
export const REVIEW_TIMEOUT_MS = 900_000;
const MAX_TIMER_MS = 2 ** 31 - 1;
/** The longest answer read from the service, newline included; a longer answer is `error: too_large`. */
export const MAX_REPLY_BYTES = 1_048_576;

function own(o: object, k: string, what = "request"): unknown {
  const d = Object.getOwnPropertyDescriptor(o, k);
  if (!d || !("value" in d)) throw new ReviewError("bad_input", `${what}.${k} must be an own data property`);
  return d.value;
}

/** A plain object (not a Proxy) with exactly `keys`, read once from own data properties; throws on anything else. */
export function readExact(raw: unknown, keys: readonly string[], what: string, optional: readonly string[] = []): unknown[] {
  if (types.isProxy(raw)) throw new ReviewError("bad_input", `${what} must not be a Proxy`);
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new ReviewError("bad_input", `${what} must be an object`);
  const proto = Object.getPrototypeOf(raw);
  if (proto !== Object.prototype && proto !== null) throw new ReviewError("bad_input", `${what} must be a plain object`);
  const have = Reflect.ownKeys(raw);
  const allowed = [...keys, ...optional];
  if (!keys.every((k) => have.includes(k)) || !have.every((k) => typeof k === "string" && allowed.includes(k))) throw new ReviewError("bad_input", `${what} keys must be exactly ${keys.join(", ")}`);
  return allowed.map((k) => (have.includes(k) ? own(raw, k, what) : undefined));
}

/** A transport failure of one exchange with the host service (no answer line was read). */
export type TransportError = "refused" | "timeout" | "closed" | "too_large";

/**
 * M3.4-c2-b-2b-3a: the one exchange every kind of call shares. Writes `req` as one JSON line and reads one
 * newline-terminated answer line, within one timer that covers connect; never retries. The caller checks `req` first;
 * the socket path, the timeout and the answer cap are checked here, before anything is sent (`bad_input` throws).
 */
export function callService(socketPath: string, req: object, opts: { timeoutMs?: number; maxReplyBytes?: number }): Promise<{ line: Buffer } | { error: TransportError }> {
  // A NUL is cut by the kernel and a unix socket path holds at most 107 bytes.
  if (typeof socketPath !== "string" || socketPath.length === 0 || socketPath.includes("\0") || Buffer.byteLength(socketPath) > 107) throw new ReviewError("bad_input", "socketPath must be a non-empty string");
  const timeoutMs = opts.timeoutMs ?? REVIEW_TIMEOUT_MS;
  const maxReply = opts.maxReplyBytes ?? MAX_REPLY_BYTES;
  // setTimeout fires at once for a delay over 2^31-1, NaN or < 1; a NaN cap would never trip.
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMER_MS) throw new ReviewError("bad_input", "timeoutMs must be an integer in 1..2^31-1");
  if (!Number.isSafeInteger(maxReply) || maxReply < 2 || maxReply > MAX_REPLY_BYTES) throw new ReviewError("bad_input", "maxReplyBytes must be an integer in 2..1 MiB");
  const out = `${JSON.stringify(req)}\n`;
  return new Promise((resolve) => {
    let settled = false;
    const chunks: Buffer[] = [];
    let size = 0;
    let connected = false;
    const sock = createConnection({ path: socketPath });
    const finish = (r: { line: Buffer } | { error: TransportError }): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sock.destroy();
      resolve(r);
    };
    // The timer covers the whole call, connect included, so a service that accepts and then stalls still ends.
    const timer = setTimeout(() => finish({ error: "timeout" }), timeoutMs);
    sock.on("connect", () => { connected = true; sock.write(out); });
    sock.on("error", (e: NodeJS.ErrnoException) => {
      const refused = e.code === "ECONNREFUSED" || e.code === "ENOENT" || e.code === "EACCES";
      finish({ error: refused && !connected ? "refused" : "closed" });
    });
    sock.on("data", (c: Buffer) => {
      const nl = c.indexOf(0x0a);
      const take = nl === -1 ? c : c.subarray(0, nl);
      size += take.length;
      if (size + (nl === -1 ? 0 : 1) > maxReply) return finish({ error: "too_large" });
      chunks.push(take);
      if (nl !== -1) finish({ line: Buffer.concat(chunks) });
    });
    // An answer must end in a newline; a close before it is a crashed or cut answer.
    sock.on("end", () => finish({ error: "closed" }));
    sock.on("close", () => finish({ error: "closed" }));
  });
}

