// M3.4-c1 (docs/modules/M3.4.md, decision 8 and design note "One request, one answer, never a second paid review"):
// the API side of the host review service. The API never holds the OpenAI key: it sends one fixed request over a unix
// socket and reads one answer. A review is never retried after it started (it costs money); a refused, crashed,
// timed-out or malformed call is an `error` for that SHA.
import { createConnection } from "node:net";
import { performance } from "node:perf_hooks";
import { ReviewError } from "./errors.js";
import { SHA_PATTERN, parseVerdict, type Verdict } from "./verdict.js";
import { CONTRACT_PATH_PATTERN } from "./prompt.js";
import { readJsonText } from "./json-text.js";
import { readExact, readFields } from "./strict-read.js";

export { CONTRACT_PATH_PATTERN };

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
/**
 * The answer's schema sizes (design note "JSON text is bounded before it is parsed"): answer, verdict, findings and a
 * finding are 4 levels; 104 objects and arrays (the usage object included); at most 508 commas (2 in the answer, 4 in
 * the usage, 3 in the verdict, 99 between 100 findings and 4 in each finding).
 */
const ANSWER_BOUNDS = { depth: 4, containers: 104, separators: 508, length: MAX_REPLY_BYTES } as const;
/**
 * A project slug that can exist (Codex PR392-r2 pre-review, medium: the client's own rule disagreed with its neighbours):
 * the database's `project_slug_format` (`^[a-z0-9-]{2,40}$`, also the provision routes and M3.4-b's store) narrowed by
 * M2.4's first-character rule (`^[a-z0-9]`), so every slug a project row can hold and M2.4 can provision is accepted, and
 * a leading hyphen (which the host service would pass to git) never is.
 */
export const SLUG_PATTERN = "^[a-z0-9][a-z0-9-]{1,39}$";
// Design note "No exported value is validation state": only pattern strings are exported; validation uses these
// private RegExps, which no importer can recompile.
const SLUG_RE = new RegExp(SLUG_PATTERN);
const CONTRACT_RE = new RegExp(CONTRACT_PATH_PATTERN);
const SHA_RE = new RegExp(SHA_PATTERN);
/** M3.4-b's store rules for a verdict's key (`checkVerdictInput`): a lower-case uuid project and a round below 1000. */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MAX_ROUND = 1000;

/**
 * The fixed request (decision 8). Part c1 sends `kind: "review"` only; challenge and tie-break come with part c2.
 * Codex PR413-r2 (design note "A side effect is gated only by what cannot change before it happens" (c)): an optional
 * `deadlineAt` (epoch ms) travels on the wire, so the host service, the last actor before the paid Codex call, refuses a
 * request that arrives after it (`requestExpired`), whatever stalled the client between its own check and its write.
 */
export interface ReviewRequest { projectSlug: string; base: string; head: string; contract: string; kind: "review"; deadlineAt?: number }
/** The one answer the host service gives to an expired request; it started nothing, so the client reports `not_sent`. */
export const DEADLINE_PASSED = "deadline_passed";
/** `not_sent`: the call ended before its request was written (a deadline passed, or the socket closed first): nothing was sent. */
export type ReviewErrorReason = "refused" | "not_sent" | "timeout" | "closed" | "too_large" | "bad_reply" | "bad_verdict" | "service_error";
/** M3.4-c2 (design note "A review is a run"): the tokens the call spent, so M1.5 telemetry can tag them (AT11). */
/** `inputTokens` excludes cached input (as M1.5's Codex adapter); cached input is `cacheReadTokens` only. */
export interface ReviewUsage { model: string; inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number }
/** A `bad_verdict` answer still carries the usage the service reported: that review was paid for (c2-a pre-review). */
/**
 * Codex PR415-r1: a paid answer judged late is `timeout` with the usage it carried (the spend is real and is tagged), so
 * `timeout` may carry `usage`; without one (nothing was read) it is the plain `timeout`.
 */
export type ReviewCallResult =
  | { status: "verdict"; verdict: Verdict; usage: ReviewUsage }
  | { status: "error"; reason: "bad_verdict" | "timeout"; usage: ReviewUsage }
  | { status: "error"; reason: Exclude<ReviewErrorReason, "bad_verdict"> };
const USAGE_KEYS = ["model", "inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens"] as const;

/**
 * Reads a usage object once into its own copy with the strict reader: exactly the five keys, `model` 1..100 characters,
 * every count a non-negative safe integer (never -0). Anything else throws `ReviewError("bad_input")`; callers turn that
 * into `bad_reply`, because a review whose spend cannot be tagged would hide its cost.
 */
/** The largest token count M1.5's int4 columns hold. */
export const MAX_TOKENS = 2_147_483_647;
/** A usage model name: 1–100 characters from the set provider model ids use. */
const MODEL_RE = /^[A-Za-z0-9._:\/-]{1,100}$/;

export function parseUsage(raw: unknown): ReviewUsage {
  let vals: unknown[];
  try { vals = readExact(raw, USAGE_KEYS, "usage"); } catch (e) {
    if (e instanceof ReviewError) throw e;
    throw new ReviewError("bad_input", "reading usage threw");
  }
  const [model, ...counts] = vals;
  // A model is a name, not text: the characters provider model ids use, so it is a valid Postgres text value (no NUL)
  // and safe in a log line (design note "Every value written is one the store holds").
  if (typeof model !== "string" || !MODEL_RE.test(model)) throw new ReviewError("bad_input", "usage.model must be 1..100 of A-Z a-z 0-9 . _ : / -");
  // M1.5 stores token counts as int4 (run_telemetry, cost_entry), and telemetry's contextTokens is input + cache read:
  // a count the store would refuse is refused here, before the verdict is stored, so a paid review is never untagged.
  if (!counts.every((n) => typeof n === "number" && Number.isSafeInteger(n) && n >= 0 && n <= MAX_TOKENS && !Object.is(n, -0))) throw new ReviewError("bad_input", `usage counts must be integers in 0..${MAX_TOKENS}`);
  const [inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens] = counts as number[];
  if (inputTokens! + cacheReadTokens! > MAX_TOKENS) throw new ReviewError("bad_input", "usage inputTokens + cacheReadTokens is too large");
  return Object.freeze({ model, inputTokens: inputTokens!, outputTokens: outputTokens!, cacheReadTokens: cacheReadTokens!, cacheWriteTokens: cacheWriteTokens! });
}

/** Reads the request once into its own copy (M3.3 design note "One read per input value") and checks every field. */
export function parseReviewRequest(raw: unknown): ReviewRequest {
  try { return readRequest(raw); } catch (e) {
    if (e instanceof ReviewError) throw e;
    throw new ReviewError("bad_input", "reading the request threw");
  }
}

const REQUEST_KEYS = ["projectSlug", "base", "head", "contract", "kind"] as const;

function readRequest(raw: unknown): ReviewRequest {
  const f = readFields(raw, REQUEST_KEYS, "request", ["deadlineAt"]);
  const [projectSlug, base, head, contract, kind] = REQUEST_KEYS.map((k) => f.get(k));
  if (!isSlug(projectSlug)) throw new ReviewError("bad_input", "bad projectSlug");
  const req: ReviewRequest = { projectSlug, ...checkCommit(base, head, contract, kind) };
  // Presence is an own key: a present `deadlineAt` is a safe-integer epoch ms (never -0); `undefined` or null is refused.
  if (f.has("deadlineAt")) req.deadlineAt = checkDeadline(f.get("deadlineAt"));
  return req;
}

function checkDeadline(d: unknown): number {
  if (typeof d !== "number" || !Number.isSafeInteger(d) || d < 0 || Object.is(d, -0)) throw new ReviewError("bad_input", "deadlineAt must be a non-negative integer epoch ms");
  return d;
}

/**
 * Codex PR413-r2: the host service's gate, called on the parsed request with its own clock immediately before it starts
 * Codex (M3.4-c3). True when the request carries a `deadlineAt` that is not in the future; the service then answers exactly
 * `{"ok":false,"error":"deadline_passed"}` and starts nothing. A request with no `deadlineAt` never expires.
 */
export function requestExpired(req: ReviewRequest, now: number): boolean {
  return req.deadlineAt !== undefined && !(now < req.deadlineAt);
}

const isSlug = (s: unknown): s is string => typeof s === "string" && SLUG_RE.test(s);

/** The request's fields other than the project: which commit is reviewed, against which contract, for which kind. */
function checkCommit(base: unknown, head: unknown, contract: unknown, kind: unknown): Omit<ReviewRequest, "projectSlug"> {
  if (typeof base !== "string" || !SHA_RE.test(base)) throw new ReviewError("bad_input", "base must be 40 lower-case hex");
  if (typeof head !== "string" || !SHA_RE.test(head)) throw new ReviewError("bad_input", "head must be 40 lower-case hex");
  if (base === head) throw new ReviewError("bad_input", "base and head are the same commit");
  if (typeof contract !== "string" || !CONTRACT_RE.test(contract)) throw new ReviewError("bad_input", "contract must be docs/modules/<id>.md");
  if (kind !== "review") throw new ReviewError("bad_input", "kind must be review");
  return { base, head, contract, kind };
}

/**
 * Sends one request and reads the whole answer stream until the service ends it: exactly one newline-terminated JSON
 * line, `{ok: true, verdict}` or `{ok: false, error}`, with nothing after the newline.
 * The verdict must parse for exactly the requested head (`parseVerdict`). Never retries; every failure is an `error`.
 * Bad input throws `ReviewError("bad_input")` before anything is sent.
 */
export function requestReview(socketPath: string, raw: unknown, opts: { timeoutMs?: number; maxReplyBytes?: number; deadlineAt?: number; beforeSend?: () => Promise<boolean> } = {}): Promise<ReviewCallResult> {
  let o: Map<string, unknown>;
  try { o = readFields(opts, [], "opts", ["timeoutMs", "maxReplyBytes", "deadlineAt", "beforeSend"]); } catch (e) {
    if (e instanceof ReviewError) throw e;
    throw new ReviewError("bad_input", "reading opts threw");
  }
  const req = parseReviewRequest(raw);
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
    const finish = (r: ReviewCallResult): void => {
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
      resolve("usage" in r ? { status: "error", reason: "timeout", usage: r.usage } : { status: "error", reason: "timeout" });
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
      finish(readAnswer(all.subarray(0, nl), req.head, req.deadlineAt !== undefined));
    });
    sock.on("close", () => finish({ status: "error", reason: "closed" }));
  });
}

/** (b): an answer is checked against the request that was sent; `deadline_passed` fits only a request that carried `deadlineAt`. */
function readAnswer(line: Buffer, head: string, hadDeadline: boolean): ReviewCallResult {
  let v: unknown;
  try {
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(line);
    // The answer schema is at most 4 levels deep: answer, verdict, findings, finding.
    v = readJsonText(text, ANSWER_BOUNDS);
  } catch { return { status: "error", reason: "bad_reply" }; }
  if (typeof v !== "object" || v === null || Array.isArray(v)) return { status: "error", reason: "bad_reply" };
  const a = v as Record<string, unknown>;
  const keys = Object.keys(a).sort().join(",");
  if (a.ok === false && keys === "error,ok" && a.error === DEADLINE_PASSED) return hadDeadline ? { status: "error", reason: "not_sent" } : { status: "error", reason: "bad_reply" };
  if (a.ok === false && keys === "error,ok" && typeof a.error === "string") return { status: "error", reason: "service_error" };
  if (a.ok !== true || keys !== "ok,usage,verdict") return { status: "error", reason: "bad_reply" };
  let usage: ReviewUsage;
  try { usage = parseUsage(a.usage); } catch { return { status: "error", reason: "bad_reply" }; }
  // The verdict inside the answer is an object, never JSON text (which `parseVerdict` would decode a second time).
  if (typeof a.verdict === "string") return { status: "error", reason: "bad_verdict", usage };
  try { return { status: "verdict", verdict: parseVerdict(a.verdict, head), usage }; } catch { return { status: "error", reason: "bad_verdict", usage }; }
}

/**
 * What the review job needs: the project lookup, the call and the M3.4-b store. `slugOf` answers the slug of the project
 * row with that id (c2 wires it to the projects table); it is the only source of the slug the call sends.
 */
export interface ReviewJobDeps {
  slugOf: (projectId: string) => Promise<string>;
  call: (req: ReviewRequest) => Promise<ReviewCallResult>;
  record: (row: { projectId: string; headSha: string; round: number; verdict: Verdict }) => Promise<unknown>;
}
/** The job's commit: the request without a project, which the job names once, by `projectId`. */
/** No `deadlineAt`: a job's deadline travels only through `deps.call`'s opts (v6-1 pre-review, low). */
export type ReviewJobCommit = Omit<ReviewRequest, "projectSlug" | "deadlineAt">;
/**
 * `store_failed` carries the paid verdict and its key, so the dead-letter path (part c2) retries the store, never the
 * review: a lost verdict would leave the head unreviewed and `nextStep` would ask for a second paid review.
 * `lookup_failed` is the only outcome with `retry: true`: the project lookup failed before anything was sent, so no
 * review was paid for and running the job again is safe. `bad_project` (the lookup answered a slug that no project row
 * can hold) is also before the call, and a retry would get the same answer.
 */
export type ReviewJobOutcome =
  | { status: "stored"; verdict: Verdict["verdict"]; usage: ReviewUsage }
  | { status: "error"; reason: "bad_verdict" | "timeout"; retry: false; usage: ReviewUsage }
  | { status: "error"; reason: Exclude<ReviewErrorReason, "bad_verdict"> | "bad_call" | "bad_project"; retry: false }
  | { status: "error"; reason: "lookup_failed"; retry: true }
  | { status: "error"; reason: "store_failed"; retry: false; usage: ReviewUsage; unstored: { projectId: string; headSha: string; round: number; verdict: Verdict } };
// v6-1 pre-review (medium): `bad_verdict` is a paid outcome and always carries its usage (the three-key path above), so a
// two-key `bad_verdict` with no usage is `bad_reply`, never a paid error without its spend.
const REASONS: readonly string[] = ["refused", "not_sent", "timeout", "closed", "too_large", "bad_reply", "service_error"];

/**
 * One review job (AT9): exactly one call with the fixed request, the verdict stored for that SHA and round. A call
 * error is returned as `error` with `retry: false` (decision 8: the run engine's dead-letter path takes it); the job
 * never calls the service a second time. A store failure after a verdict is also `error`, never a new review.
 *
 * Design note "One project identity per job" (Codex PR396-r3): the job names its project once, by `projectId` (the key
 * the verdict is stored under). The job's `request` has no `projectSlug`; the slug the call sends is resolved from that
 * id by `deps.slugOf`, once, before the paid call, so the project reviewed and the project the verdict is stored for can
 * never be two different projects.
 */
export async function runReviewJob(deps: ReviewJobDeps, job: { projectId: string; round: number; request: ReviewJobCommit }): Promise<ReviewJobOutcome> {
  // One read per input value: projectId, round and request are read once, from own data properties, into locals.
  let projectId: unknown, round: unknown, commit: ReviewJobCommit;
  try {
    const [p, r, request] = readExact(job, ["projectId", "round", "request"], "job");
    projectId = p;
    round = r;
    commit = checkCommit(...(readExact(request, ["base", "head", "contract", "kind"], "request") as [unknown, unknown, unknown, unknown]));
  } catch (e) {
    if (e instanceof ReviewError) throw e;
    throw new ReviewError("bad_input", "reading the job threw");
  }
  // Codex PR392-r1 (medium): the job's key is checked with M3.4-b's store rules before the paid call, so a key the store
  // would refuse never spends a review (a store failure must only ever be a store that was down).
  if (typeof projectId !== "string" || !UUID_RE.test(projectId)) throw new ReviewError("bad_input", "projectId must be a lower-case uuid");
  if (typeof round !== "number" || !Number.isSafeInteger(round) || round < 0 || Object.is(round, -0) || round >= MAX_ROUND) throw new ReviewError("bad_input", `round must be an integer in 0..${MAX_ROUND - 1}`);
  // The slug comes from the project row with this id, read once; nothing has been sent yet.
  let slug: unknown;
  try { slug = await deps.slugOf(projectId); } catch { return { status: "error", reason: "lookup_failed", retry: true }; }
  if (!isSlug(slug)) return { status: "error", reason: "bad_project", retry: false };
  const req: ReviewRequest = { projectSlug: slug, ...commit };
  let res: ReviewCallResult;
  // The call gets a frozen copy; the head that is checked and stored is this const, never re-read after the call.
  const head = req.head;
  try { res = await deps.call(Object.freeze({ ...req })); } catch (e) {
    // `bad_call`: the call refused its own input before sending (requestReview's `bad_input`); still no retry.
    // Codex PR392-r1 (medium): judging the rejection may itself throw (a Proxy, a throwing `code` getter); it never escapes.
    let refused = false;
    try { refused = e instanceof ReviewError && e.code === "bad_input"; } catch { refused = false; }
    return { status: "error", reason: refused ? "bad_call" : "closed", retry: false };
  }
  // The injected result is read once, inside a try: an accessor, a Proxy, a throwing read or an unknown shape is
  // `bad_reply`, never a throw (a thrown job could be retried by the run engine, a second paid review).
  // The shape is exact per status, by own key (design note "Presence is an own key, never a value"): an error result has
  // exactly `status` and `reason` (plus `usage` for `bad_verdict`, and for a late paid `timeout`), a verdict result exactly `status`, `verdict` and `usage`. An own `reason: undefined` beside a
  // verdict is an extra key, so `bad_reply`.
  let r: Map<string, unknown>;
  // M3.4-c2-a: a verdict result also has exactly `usage`; a `bad_verdict` error carries `usage` (that review was paid for).
  try { r = readFields(res, ["status"], "result", ["reason", "verdict", "usage"]); } catch { return { status: "error", reason: "bad_reply", retry: false }; }
  const status = r.get("status");
  // Codex PR415-r1 (2): a late paid answer (`timeout` with usage) keeps its spend, like `bad_verdict`.
  const paidReason = r.get("reason");
  if (status === "error" && r.size === 3 && (paidReason === "bad_verdict" || paidReason === "timeout") && r.has("usage")) {
    try { return { status: "error", reason: paidReason, retry: false, usage: parseUsage(r.get("usage")) }; } catch { return { status: "error", reason: "bad_reply", retry: false }; }
  }
  if (status === "error" && r.size === 2 && r.has("reason")) {
    const reason = r.get("reason");
    return { status: "error", reason: typeof reason === "string" && REASONS.includes(reason) ? (reason as Exclude<ReviewErrorReason, "bad_verdict">) : "bad_reply", retry: false };
  }
  if (status !== "verdict" || r.size !== 3 || !r.has("verdict") || !r.has("usage")) return { status: "error", reason: "bad_reply", retry: false };
  // The spend is read once into its own frozen copy before the verdict; a verdict without valid usage is `bad_reply`.
  let usage: ReviewUsage;
  try { usage = parseUsage(r.get("usage")); } catch { return { status: "error", reason: "bad_reply", retry: false }; }
  const rawVerdict = r.get("verdict");
  // The call is injected: its verdict is checked again for exactly this head before it is stored.
  let verdict: Verdict;
  // The verdict is copied by the strict reader first (each own data property read once; a Proxy, an accessor, JSON text
  // or an extra key, even one holding `undefined`, is refused), and only that copy is parsed for exactly `head` and stored.
  try {
    if (typeof rawVerdict === "string") throw new ReviewError("bad_verdict", "an injected verdict is an object, never JSON text");
    verdict = parseVerdict(rawVerdict, head);
  } catch { return { status: "error", reason: "bad_verdict", retry: false, usage }; }
  // Pre-review of the PR396-r3 fix (medium, same class as "parseVerdict validates its own copy"): `record` is injected, so
  // it gets a deeply frozen copy of the row, and `store_failed` carries another fresh copy built from this job's locals.
  // Nothing `record` does to its argument can change the key or the verdict that c2's store retry writes.
  const rowOf = (): { projectId: string; headSha: string; round: number; verdict: Verdict } => ({
    projectId, headSha: head, round,
    verdict: { verdict: verdict.verdict, sha: verdict.sha, summary: verdict.summary, findings: verdict.findings.map((f) => ({ ...f })) },
  });
  const frozen = rowOf();
  frozen.verdict.findings.forEach((f) => Object.freeze(f));
  Object.freeze(frozen.verdict.findings);
  Object.freeze(frozen.verdict);
  Object.freeze(frozen);
  // Built before `record` runs, so nothing `record` changes (its argument or a shared prototype) can reach this copy.
  const unstored = rowOf();
  try { await deps.record(frozen); } catch { return { status: "error", reason: "store_failed", retry: false, usage, unstored }; }
  return { status: "stored", verdict: verdict.verdict, usage };
}
