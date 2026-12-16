// M3.4 (docs/modules/M3.4.md, decision 8, "One request, one answer, never a second paid review" and "The tie-break asks
// once and is checked like a verdict"): the one exchange with the host review service. Internal: not exported from the
// package index. `requestReview`, `requestTieBreak` and `requestChallenge` differ only in the request they check and the answer
// they read, so every rule about deadlines, spend and the answer stream holds for all.
import { createConnection } from "node:net";
import { performance } from "node:perf_hooks";
import { ReviewError } from "./errors.js";
import { readFields } from "./strict-read.js";
import type { ReviewUsage } from "./client.js";

/** Decision 8: the review call's timeout, as the bootstrap runner (900 s). */
export const REVIEW_TIMEOUT_MS = 900_000;
const MAX_TIMER_MS = 2 ** 31 - 1;
/**
 * Design note "A late answer keeps what the service said" (Codex PR415-r1): when the answer timer fires after the write,
 * the call stops waiting for new work but reads the socket for this long more, so a refusal or a usage the service has
 * already queued is still read and judged (as `not_sent`, or as `timeout` carrying that usage), never dropped.
 */
export const DRAIN_MS = 2_000;
/** The longest answer read from the service, newline included; a longer answer is `error: too_large`. */
/**
 * Codex PR392-r1 (medium): the cap is derived from the largest verdict M3.4 accepts, so a valid paid verdict is never
 * `too_large`. Its strings hold at most 4 000 + 100 × (300 + 2 000 + 2 000) = 434 000 characters, and JSON writes one
 * character as at most 6 bytes (`\uXXXX`), so 2 604 000 bytes; 4 MiB leaves room for the keys and the numbers (the answer is exactly `ok`, `usage` and `verdict`;
 * the usage key, which M1.5's cost tags need, was added in c2-a).
 */
export const MAX_REPLY_BYTES = 4 * 1_048_576;
export function checkDeadline(d: unknown): number {
  if (typeof d !== "number" || !Number.isSafeInteger(d) || d < 0 || Object.is(d, -0)) throw new ReviewError("bad_input", "deadlineAt must be a non-negative integer epoch ms");
  return d;
}

export interface CallOptions { timeoutMs?: number; maxReplyBytes?: number; deadlineAt?: number; beforeSend?: () => Promise<boolean> }
/** Why a call ended with no answer to read. `timeout` carries the usage of a paid answer judged late. */
export type CallFailure =
  | { status: "error"; reason: "timeout"; usage: ReviewUsage }
  | { status: "error"; reason: "refused" | "not_sent" | "timeout" | "closed" | "too_large" | "bad_reply" };

/** Reads the options once; an unknown key, an accessor or a Proxy is `bad_input`. */
export function readCallOptions(opts: unknown): Map<string, unknown> {
  try { return readFields(opts, [], "opts", ["timeoutMs", "maxReplyBytes", "deadlineAt", "beforeSend"]); } catch (e) {
    if (e instanceof ReviewError) throw e;
    throw new ReviewError("bad_input", "reading opts threw");
  }
}

/**
 * Sends one request line and reads the whole answer stream until the service ends it: exactly one newline-terminated
 * JSON line with nothing after the newline, which `read` judges (`hadDeadline`: the request carried `deadlineAt`). `req`
 * is the caller's own checked copy. Never retries; every failure is an `error`. A bad option throws
 * `ReviewError("bad_input")` before anything is sent.
 */
export function callService<R extends { status: string; reason?: string }>(
  socketPath: string, req: { deadlineAt?: number }, o: Map<string, unknown>, read: (line: Buffer, hadDeadline: boolean) => R,
): Promise<R | CallFailure> {
  // A NUL is cut by the kernel and a unix socket path holds at most 107 bytes.
  if (typeof socketPath !== "string" || socketPath.length === 0 || socketPath.includes("\0") || Buffer.byteLength(socketPath) > 107) throw new ReviewError("bad_input", "socketPath must be a non-empty string");
  // A default applies only to an absent key: an own `timeoutMs: null` or `undefined` is checked, and refused.
  const rawTimeout: unknown = o.has("timeoutMs") ? o.get("timeoutMs") : REVIEW_TIMEOUT_MS;
  const rawMax: unknown = o.has("maxReplyBytes") ? o.get("maxReplyBytes") : MAX_REPLY_BYTES;
  // setTimeout fires at once for a delay over 2^31-1, NaN or < 1; a NaN cap would never trip.
  if (typeof rawTimeout !== "number" || !Number.isSafeInteger(rawTimeout) || rawTimeout < 1 || rawTimeout > MAX_TIMER_MS) throw new ReviewError("bad_input", "timeoutMs must be an integer in 1..2^31-1");
  if (typeof rawMax !== "number" || !Number.isSafeInteger(rawMax) || rawMax < 2 || rawMax > MAX_REPLY_BYTES) throw new ReviewError("bad_input", "maxReplyBytes must be an integer in 2..4 MiB");
  // M3.4-c2-a-v6-1 (design note "A side effect is gated only by what cannot change before it happens" (b)): an optional
  // absolute wall-clock send deadline (epoch ms, the run marker's `ts + REVIEW_TIMEOUT_MS`). A monotonic clock stops while
  // the host is suspended, so the request is written only while both the timer and `Date.now() < deadlineAt` allow it.
  // Infinity is only the default for an absent key: a present `deadlineAt` must be a safe integer (v6-1 pre-review, low).
  // Codex PR413-r2: the deadline has one source, the opts or the request, and the request line carries it, so the service
  // checks the same instant (`requestExpired`) after the write, where no stall on this side can reach.
  if (o.has("deadlineAt") && req.deadlineAt !== undefined) throw new ReviewError("bad_input", "deadlineAt is given in opts or in the request, not both");
  if (o.has("deadlineAt")) req.deadlineAt = checkDeadline(o.get("deadlineAt"));
  const deadlineAt = req.deadlineAt ?? Number.POSITIVE_INFINITY;
  // M3.4-c2-a-v6-2-i, design note "Every guard is evaluated after the last await before its act" (Codex PR423-r2 (2)): an
  // optional ownership check, awaited after the connect, as the last await before the write. The caller's own check before
  // the call is stale by the time an asynchronous connect completes; this one is not. Its answer is judged with both
  // deadlines again after it resolves, and nothing but synchronous code runs between them and the write. A hook that
  // answers anything but `true`, or throws, sends nothing (`not_sent`).
  const rawHook: unknown = o.has("beforeSend") ? o.get("beforeSend") : undefined;
  if (o.has("beforeSend") && typeof rawHook !== "function") throw new ReviewError("bad_input", "beforeSend must be a function");
  const beforeSend = rawHook as (() => Promise<boolean>) | undefined;
  const timeoutMs = rawTimeout;
  const maxReply = rawMax;
  return new Promise((resolve) => {
    let settled = false;
    // Design note "The reply has one buffer" (Codex PR397-r4): bytes are copied into one growing buffer, never kept as one
    // object per data event, so a reply cut into many tiny chunks costs the same memory as one whole-reply buffer: at most twice the cap.
    let buf = Buffer.alloc(0);
    let size = 0;
    let connected = false;
    // Codex PR403-r2: whether the request was handed to the socket. Any error before that sent nothing, so it is never a
    // paid outcome: `refused` for a refused connect, `not_sent` for everything else (a deadline, a close).
    let sent = false;
    // Design note "After the write, only the service's answer to that request decides spend" (a), Codex PR413-r3: the
    // connect is bounded from the call's start; once the request is written, the answer gets a fresh `timeoutMs` counted
    // from the write, so the service's immediate refusal of an expired request is always read before the timer ends the call.
    // Codex PR415-r1 (3): the clock is sampled, and the answer timer set, before the write, so nothing that stalls after
    // the write can give the answer a fresh window.
    let started = performance.now();
    // Design note "Every time limit is judged on every clock that bounds it" (a), Codex PR415-r3: a wall-clock sample is
    // taken beside the monotonic one. The monotonic clock stops while the host is suspended, but the marker lease that
    // lets a redelivery take over is sized on the wall clock, so the answer window is judged on both: the elapsed time is
    // the larger of the two (a wall clock stepped backwards never shortens it below the monotonic one).
    let startedWall = Date.now();
    const elapsedNow = (): number => Math.max(performance.now() - started, Date.now() - startedWall);
    // Set when the answer timer fires after the write: the call is late, and only the drain (DRAIN_MS) remains.
    let expired = false;
    // Codex PR413-r1: the request line is built before the connect, so at connect the deadline check is the last
    // statement before the write (no serialization, nothing that can stall, between the check and the send).
    const line = `${JSON.stringify(req)}\n`;
    const sock = createConnection({ path: socketPath });
    // Design note "The deadline is checked when the answer is judged" (Codex PR397-r1): a timer cannot fire while the end
    // handler decodes and checks a reply, so every outcome is judged against the clock too. Any result settled at or
    // after the deadline, a verdict included, is `timeout`.
    const finish = (r: R | CallFailure): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sock.destroy();
      const elapsed = elapsedNow();
      const late = expired || elapsed >= timeoutMs;
      if (!sent) return resolve(r.status === "error" && r.reason === "refused" ? r : { status: "error", reason: "not_sent" });
      // Codex PR415-r2 (design note "A late answer keeps what the service said" (d)): the drain is a fixed window,
      // `timeoutMs + DRAIN_MS` from the write's clock sample. An answer judged at or after its end is the plain `timeout`,
      // whatever it says, however late the timers ran.
      if (elapsed >= timeoutMs + DRAIN_MS) return resolve({ status: "error", reason: "timeout" });
      // Design note "A late answer keeps what the service said": the service's `deadline_passed` started nothing, so it
      // stays `not_sent` (never charged) even when judged late; a late answer that carried usage is `timeout` with it.
      if (!late || (r.status === "error" && r.reason === "not_sent")) return resolve(r);
      resolve("usage" in r ? { status: "error", reason: "timeout", usage: r.usage as ReviewUsage } : { status: "error", reason: "timeout" });
    };
    // The first timer bounds the connect; at the write it is replaced by one counted from the write (note (a)), so a
    // service that accepts and then stalls still ends.
    let timer = setTimeout(() => finish({ status: "error", reason: "timeout" }), timeoutMs);
    // Codex PR397-r2 (medium): the deadline is also checked before the request is sent, so a connect delivered after the
    // deadline (the event loop held both callbacks) never starts a paid review.
    const send = (): void => {
      if (settled) return;
      if (elapsedNow() >= timeoutMs || !(Date.now() < deadlineAt)) return finish({ status: "error", reason: "not_sent" });
      sent = true;
      clearTimeout(timer);
      started = performance.now();
      startedWall = Date.now();
      // PR415-r1 (1): the answer timer does not end the call; it marks it late and drains what is already queued.
      // PR415-r2: the drain timer is armed for what is left of the fixed window, never a fresh DRAIN_MS, so a late
      // callback cannot stretch the drain.
      // PR415-r3: each callback re-checks both clocks, so the call ends at the earlier of the two windows.
      // Codex PR418-r1: the drain callback re-checks them too, and ends the call only when the window has passed on the
      // clocks as they read then; a wall clock corrected back after the answer timer re-arms the drain for what is left.
      const drain = (): void => {
        const left = timeoutMs + DRAIN_MS - elapsedNow();
        if (left <= 0) return finish({ status: "error", reason: "timeout" });
        timer = setTimeout(drain, Math.ceil(left));
      };
      timer = setTimeout(() => {
        expired = true;
        drain();
      }, timeoutMs);
      sock.write(line);
    };
    sock.on("connect", () => {
      connected = true;
      if (!beforeSend) return send();
      if (elapsedNow() >= timeoutMs || !(Date.now() < deadlineAt)) return finish({ status: "error", reason: "not_sent" });
      let pending: Promise<boolean>;
      try { pending = Promise.resolve(beforeSend()); } catch { return finish({ status: "error", reason: "not_sent" }); }
      pending.then((ok) => (ok === true ? send() : finish({ status: "error", reason: "not_sent" })), () => finish({ status: "error", reason: "not_sent" }));
    });
    sock.on("error", (e: NodeJS.ErrnoException) => {
      const refused = e.code === "ECONNREFUSED" || e.code === "ENOENT" || e.code === "EACCES";
      finish({ status: "error", reason: refused && !connected ? "refused" : "closed" });
    });
    // Design note "The answer is the whole stream" (Codex PR394-r3): every byte the service sends is kept, up to the cap,
    // and nothing is judged until the service ends its side. Only then is the stream checked: it must be exactly one line,
    // its only newline the last byte. A PASS line followed by anything (an error line, a stray byte) is `bad_reply`.
    sock.on("data", (c: Buffer) => {
      size += c.length;
      if (size > maxReply) return finish({ status: "error", reason: "too_large" });
      if (size > buf.length) {
        const grown = Buffer.allocUnsafe(Math.min(maxReply, Math.max(size, buf.length * 2, 65536)));
        buf.copy(grown, 0, 0, size - c.length);
        buf = grown;
      }
      c.copy(buf, size - c.length);
    });
    // The service's end of stream is the end of the answer. A stream with a newline anywhere before its last byte holds
    // more than one line, or bytes after the line (`bad_reply`); one with no newline at all is a crashed or cut answer (`closed`).
    sock.on("end", () => {
      const all = buf.subarray(0, size);
      const nl = all.indexOf(0x0a);
      if (nl !== -1 && nl !== all.length - 1) return finish({ status: "error", reason: "bad_reply" });
      if (nl === -1) return finish({ status: "error", reason: "closed" });
      finish(read(all.subarray(0, nl), req.deadlineAt !== undefined));
    });
    sock.on("close", () => finish({ status: "error", reason: "closed" }));
  });
}
