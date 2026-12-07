// M3.4-c1 (docs/modules/M3.4.md, decision 8 and design note "One request, one answer, never a second paid review"):
// the API side of the host review service. The API never holds the OpenAI key: it sends one fixed request over a unix
// socket and reads one answer. A review is never retried after it started (it costs money); a refused, crashed,
// timed-out or malformed call is an `error` for that SHA.
import { createConnection } from "node:net";
import { types } from "node:util";
import { ReviewError } from "./errors.js";
import { SHA_PATTERN, parseVerdict, type Verdict } from "./verdict.js";

/** Decision 8: the review call's timeout, as the bootstrap runner (900 s). */
export const REVIEW_TIMEOUT_MS = 900_000;
const MAX_TIMER_MS = 2 ** 31 - 1;
/** The longest answer read from the service, newline included; a longer answer is `error: too_large`. */
export const MAX_REPLY_BYTES = 1_048_576;
/** A project slug as M2.4 creates it. */
export const SLUG_PATTERN = "^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$";
/** A module contract path inside the project repo. */
export const CONTRACT_PATH_PATTERN = "^docs/modules/[A-Za-z0-9][A-Za-z0-9._-]{0,63}\\.md$";
// Design note "No exported value is validation state": only pattern strings are exported; validation uses these
// private RegExps, which no importer can recompile.
const SLUG_RE = new RegExp(SLUG_PATTERN);
const CONTRACT_RE = new RegExp(CONTRACT_PATH_PATTERN);
const SHA_RE = new RegExp(SHA_PATTERN);

/** The fixed request (decision 8). Part c1 sends `kind: "review"` only; challenge and tie-break come with part c2. */
export interface ReviewRequest { projectSlug: string; base: string; head: string; contract: string; kind: "review" }
export type ReviewErrorReason = "refused" | "timeout" | "closed" | "too_large" | "bad_reply" | "bad_verdict" | "service_error";
/** M3.4-c2 (design note "A review is a run"): the tokens the call spent, so M1.5 telemetry can tag them (AT11). */
/** `inputTokens` excludes cached input (as M1.5's Codex adapter); cached input is `cacheReadTokens` only. */
export interface ReviewUsage { model: string; inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number }
/** A `bad_verdict` answer still carries the usage the service reported: that review was paid for (c2-a pre-review). */
export type ReviewCallResult =
  | { status: "verdict"; verdict: Verdict; usage: ReviewUsage }
  | { status: "error"; reason: "bad_verdict"; usage: ReviewUsage }
  | { status: "error"; reason: ReviewErrorReason };
const USAGE_KEYS = ["model", "inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens"] as const;

/**
 * Reads a usage object once into its own copy: exactly the five keys, `model` 1..100 characters, every count a
 * non-negative safe integer. Anything else throws `ReviewError("bad_input")`; callers turn that into `bad_reply`,
 * because a review whose spend cannot be tagged would hide its cost.
 */
export function parseUsage(raw: unknown): ReviewUsage {
  let vals: unknown[];
  try { vals = readExact(raw, USAGE_KEYS, "usage"); } catch (e) {
    if (e instanceof ReviewError) throw e;
    throw new ReviewError("bad_input", "reading usage threw");
  }
  const [model, ...counts] = vals;
  if (typeof model !== "string" || model.length === 0 || model.length > 100) throw new ReviewError("bad_input", "usage.model must be 1..100 characters");
  if (!counts.every((n) => typeof n === "number" && Number.isSafeInteger(n) && n >= 0)) throw new ReviewError("bad_input", "usage counts must be non-negative integers");
  const [inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens] = counts as number[];
  return { model, inputTokens: inputTokens!, outputTokens: outputTokens!, cacheReadTokens: cacheReadTokens!, cacheWriteTokens: cacheWriteTokens! };
}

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

/** Reads the request once into its own copy (M3.3 design note "One read per input value") and checks every field. */
export function parseReviewRequest(raw: unknown): ReviewRequest {
  try { return readRequest(raw); } catch (e) {
    if (e instanceof ReviewError) throw e;
    throw new ReviewError("bad_input", "reading the request threw");
  }
}

function readRequest(raw: unknown): ReviewRequest {
  const [projectSlug, base, head, contract, kind] = readExact(raw, ["projectSlug", "base", "head", "contract", "kind"], "request");
  if (typeof projectSlug !== "string" || !SLUG_RE.test(projectSlug)) throw new ReviewError("bad_input", "bad projectSlug");
  if (typeof base !== "string" || !SHA_RE.test(base)) throw new ReviewError("bad_input", "base must be 40 lower-case hex");
  if (typeof head !== "string" || !SHA_RE.test(head)) throw new ReviewError("bad_input", "head must be 40 lower-case hex");
  if (base === head) throw new ReviewError("bad_input", "base and head are the same commit");
  if (typeof contract !== "string" || !CONTRACT_RE.test(contract)) throw new ReviewError("bad_input", "contract must be docs/modules/<id>.md");
  if (kind !== "review") throw new ReviewError("bad_input", "kind must be review");
  return { projectSlug, base, head, contract, kind };
}

/**
 * Sends one request and reads one newline-terminated JSON answer: `{ok: true, verdict}` or `{ok: false, error}`.
 * The verdict must parse for exactly the requested head (`parseVerdict`). Never retries; every failure is an `error`.
 * Bad input throws `ReviewError("bad_input")` before anything is sent.
 */
export function requestReview(socketPath: string, raw: unknown, opts: { timeoutMs?: number; maxReplyBytes?: number } = {}): Promise<ReviewCallResult> {
  if (typeof opts !== "object" || opts === null || types.isProxy(opts)) throw new ReviewError("bad_input", "opts must be an object");
  const req = parseReviewRequest(raw);
  return callService(socketPath, req, opts).then((r) => ("error" in r ? { status: "error", reason: r.error } : readAnswer(r.line, req.head)));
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

function readAnswer(line: Buffer, head: string): ReviewCallResult {
  let v: unknown;
  try { v = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(line)); } catch { return { status: "error", reason: "bad_reply" }; }
  if (typeof v !== "object" || v === null || Array.isArray(v)) return { status: "error", reason: "bad_reply" };
  const a = v as Record<string, unknown>;
  const keys = Object.keys(a).sort().join(",");
  if (a.ok === false && keys === "error,ok" && typeof a.error === "string") return { status: "error", reason: "service_error" };
  if (a.ok !== true || keys !== "ok,usage,verdict") return { status: "error", reason: "bad_reply" };
  let usage: ReviewUsage;
  try { usage = parseUsage(a.usage); } catch { return { status: "error", reason: "bad_reply" }; }
  try { return { status: "verdict", verdict: parseVerdict(a.verdict, head), usage }; } catch { return { status: "error", reason: "bad_verdict", usage }; }
}

/** What the review job needs: the call and the M3.4-b store. */
export interface ReviewJobDeps {
  call: (req: ReviewRequest) => Promise<ReviewCallResult>;
  record: (row: { projectId: string; headSha: string; round: number; verdict: Verdict }) => Promise<unknown>;
}
/**
 * `store_failed` carries the paid verdict and its key, so the dead-letter path (part c2) retries the store, never the
 * review: a lost verdict would leave the head unreviewed and `nextStep` would ask for a second paid review.
 */
export type ReviewJobOutcome =
  | { status: "stored"; verdict: Verdict["verdict"]; usage: ReviewUsage }
  | { status: "error"; reason: ReviewErrorReason | "bad_call"; retry: false; usage?: ReviewUsage }
  | { status: "error"; reason: "store_failed"; retry: false; usage: ReviewUsage; unstored: { projectId: string; headSha: string; round: number; verdict: Verdict } };
const REASONS: readonly string[] = ["refused", "timeout", "closed", "too_large", "bad_reply", "bad_verdict", "service_error"];

/**
 * One review job (AT9): exactly one call with the fixed request, the verdict stored for that SHA and round. A call
 * error is returned as `error` with `retry: false` (decision 8: the run engine's dead-letter path takes it); the job
 * never calls the service a second time. A store failure after a verdict is also `error`, never a new review.
 */
export async function runReviewJob(deps: ReviewJobDeps, job: { projectId: string; round: number; request: unknown }): Promise<ReviewJobOutcome> {
  // One read per input value: projectId, round and request are read once, from own data properties, into locals.
  let projectId: unknown, round: unknown, request: unknown;
  try {
    [projectId, round, request] = readExact(job, ["projectId", "round", "request"], "job");
  } catch (e) {
    if (e instanceof ReviewError) throw e;
    throw new ReviewError("bad_input", "reading the job threw");
  }
  const req = parseReviewRequest(request);
  if (typeof projectId !== "string" || projectId.length === 0) throw new ReviewError("bad_input", "projectId must be a non-empty string");
  if (typeof round !== "number" || !Number.isSafeInteger(round) || round < 0) throw new ReviewError("bad_input", "round must be an integer >= 0");
  let res: ReviewCallResult;
  // The call gets a frozen copy; the head that is checked and stored is this const, never re-read after the call.
  const head = req.head;
  try { res = await deps.call(Object.freeze({ ...req })); } catch (e) {
    // `bad_call`: the call refused its own input before sending (requestReview's `bad_input`); still no retry.
    return { status: "error", reason: e instanceof ReviewError && e.code === "bad_input" ? "bad_call" : "closed", retry: false };
  }
  // The injected result is read once, inside a try: an accessor, a Proxy, a throwing read or an unknown shape is
  // `bad_reply`, never a throw (a thrown job could be retried by the run engine, a second paid review).
  let status: unknown, reason: unknown, rawVerdict: unknown, rawUsage: unknown;
  try {
    const st = readExact(res, ["status"], "result", ["reason", "verdict", "usage"]);
    [status, reason, rawVerdict, rawUsage] = st;
  } catch { return { status: "error", reason: "bad_reply", retry: false }; }
  if (status === "error" && rawVerdict === undefined && rawUsage === undefined) return { status: "error", reason: typeof reason === "string" && REASONS.includes(reason) ? (reason as ReviewErrorReason) : "bad_reply", retry: false };
  // Only a `bad_verdict` error carries usage (the service ran Codex but its verdict did not parse).
  if (status === "error" && reason === "bad_verdict" && rawVerdict === undefined) {
    try { return { status: "error", reason: "bad_verdict", retry: false, usage: parseUsage(rawUsage) }; } catch { return { status: "error", reason: "bad_reply", retry: false }; }
  }
  if (status !== "verdict" || reason !== undefined) return { status: "error", reason: "bad_reply", retry: false };
  // The spend is read once into its own copy before the verdict; a verdict without valid usage is `bad_reply`.
  let usage: ReviewUsage;
  try { usage = parseUsage(rawUsage); } catch { return { status: "error", reason: "bad_reply", retry: false }; }
  // The call is injected: its verdict is checked again for exactly this head before it is stored.
  let verdict: Verdict;
  // The verdict is turned into plain data first (each property read once by one serialisation; a Proxy is refused),
  // and only that copy is parsed for exactly `head` and stored.
  try {
    if (types.isProxy(rawVerdict)) throw new ReviewError("bad_verdict", "verdict must not be a Proxy");
    verdict = parseVerdict(JSON.parse(JSON.stringify(rawVerdict ?? null)) as unknown, head);
  } catch { return { status: "error", reason: "bad_verdict", retry: false, usage }; }
  const row = { projectId, headSha: head, round, verdict };
  try { await deps.record(row); } catch { return { status: "error", reason: "store_failed", retry: false, usage, unstored: row }; }
  return { status: "stored", verdict: verdict.verdict, usage };
}
