// M3.4-c1 (docs/modules/M3.4.md, decision 8 and design note "One request, one answer, never a second paid review"):
// the API side of the host review service. The API never holds the OpenAI key: it sends one fixed request over a unix
// socket and reads one answer. A review is never retried after it started (it costs money); a refused, crashed,
// timed-out or malformed call is an `error` for that SHA.
import { createConnection } from "node:net";
import { ReviewError } from "./errors.js";
import { SHA, parseVerdict, type Verdict } from "./verdict.js";

/** Decision 8: the review call's timeout, as the bootstrap runner (900 s). */
export const REVIEW_TIMEOUT_MS = 900_000;
const MAX_TIMER_MS = 2 ** 31 - 1;
/** The longest answer read from the service, newline included; a longer answer is `error: too_large`. */
export const MAX_REPLY_BYTES = 1_048_576;
/** A project slug as M2.4 creates it. */
export const SLUG = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
/** A module contract path inside the project repo. */
export const CONTRACT_PATH = /^docs\/modules\/[A-Za-z0-9][A-Za-z0-9._-]{0,63}\.md$/;

/** The fixed request (decision 8). Part c1 sends `kind: "review"` only; challenge and tie-break come with part c2. */
export interface ReviewRequest { projectSlug: string; base: string; head: string; contract: string; kind: "review" }
export type ReviewErrorReason = "refused" | "timeout" | "closed" | "too_large" | "bad_reply" | "bad_verdict" | "service_error";
export type ReviewCallResult = { status: "verdict"; verdict: Verdict } | { status: "error"; reason: ReviewErrorReason };

function own(o: object, k: string): unknown {
  const d = Object.getOwnPropertyDescriptor(o, k);
  if (!d || !("value" in d)) throw new ReviewError("bad_input", `request.${k} must be an own data property`);
  return d.value;
}

/** Reads the request once into its own copy (M3.3 design note "One read per input value") and checks every field. */
export function parseReviewRequest(raw: unknown): ReviewRequest {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new ReviewError("bad_input", "request must be an object");
  const proto = Object.getPrototypeOf(raw);
  if (proto !== Object.prototype && proto !== null) throw new ReviewError("bad_input", "request must be a plain object");
  const keys = Reflect.ownKeys(raw);
  const want = ["projectSlug", "base", "head", "contract", "kind"];
  if (keys.length !== want.length || !want.every((k) => keys.includes(k))) throw new ReviewError("bad_input", "request keys must be exactly projectSlug, base, head, contract, kind");
  const [projectSlug, base, head, contract, kind] = want.map((k) => own(raw, k));
  if (typeof projectSlug !== "string" || !SLUG.test(projectSlug)) throw new ReviewError("bad_input", "bad projectSlug");
  if (typeof base !== "string" || !SHA.test(base)) throw new ReviewError("bad_input", "base must be 40 lower-case hex");
  if (typeof head !== "string" || !SHA.test(head)) throw new ReviewError("bad_input", "head must be 40 lower-case hex");
  if (base === head) throw new ReviewError("bad_input", "base and head are the same commit");
  if (typeof contract !== "string" || !CONTRACT_PATH.test(contract)) throw new ReviewError("bad_input", "contract must be docs/modules/<id>.md");
  if (kind !== "review") throw new ReviewError("bad_input", "kind must be review");
  return { projectSlug, base, head, contract, kind };
}

/**
 * Sends one request and reads one newline-terminated JSON answer: `{ok: true, verdict}` or `{ok: false, error}`.
 * The verdict must parse for exactly the requested head (`parseVerdict`). Never retries; every failure is an `error`.
 * Bad input throws `ReviewError("bad_input")` before anything is sent.
 */
export function requestReview(socketPath: string, raw: unknown, opts: { timeoutMs?: number; maxReplyBytes?: number } = {}): Promise<ReviewCallResult> {
  const req = parseReviewRequest(raw);
  if (typeof socketPath !== "string" || socketPath.length === 0) throw new ReviewError("bad_input", "socketPath must be a non-empty string");
  const timeoutMs = opts.timeoutMs ?? REVIEW_TIMEOUT_MS;
  const maxReply = opts.maxReplyBytes ?? MAX_REPLY_BYTES;
  // setTimeout fires at once for a delay over 2^31-1, NaN or < 1; a NaN cap would never trip.
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMER_MS) throw new ReviewError("bad_input", "timeoutMs must be an integer in 1..2^31-1");
  if (!Number.isSafeInteger(maxReply) || maxReply < 2) throw new ReviewError("bad_input", "maxReplyBytes must be an integer >= 2");
  return new Promise((resolve) => {
    let settled = false;
    const chunks: Buffer[] = [];
    let size = 0;
    const sock = createConnection({ path: socketPath });
    const finish = (r: ReviewCallResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sock.destroy();
      resolve(r);
    };
    // The timer covers the whole call, connect included, so a service that accepts and then stalls still ends.
    const timer = setTimeout(() => finish({ status: "error", reason: "timeout" }), timeoutMs);
    sock.on("connect", () => { sock.write(`${JSON.stringify(req)}\n`); });
    sock.on("error", (e: NodeJS.ErrnoException) => {
      const refused = e.code === "ECONNREFUSED" || e.code === "ENOENT" || e.code === "EACCES";
      finish({ status: "error", reason: refused && size === 0 ? "refused" : "closed" });
    });
    sock.on("data", (c: Buffer) => {
      const nl = c.indexOf(0x0a);
      const take = nl === -1 ? c : c.subarray(0, nl);
      size += take.length;
      if (size + (nl === -1 ? 0 : 1) > maxReply) return finish({ status: "error", reason: "too_large" });
      chunks.push(take);
      if (nl !== -1) finish(readAnswer(Buffer.concat(chunks), req.head));
    });
    // An answer must end in a newline; a close before it is a crashed or cut answer.
    sock.on("end", () => finish({ status: "error", reason: "closed" }));
    sock.on("close", () => finish({ status: "error", reason: "closed" }));
  });
}

function readAnswer(line: Buffer, head: string): ReviewCallResult {
  let v: unknown;
  try { v = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(line)); } catch { return { status: "error", reason: "bad_reply" }; }
  if (typeof v !== "object" || v === null || Array.isArray(v)) return { status: "error", reason: "bad_reply" };
  const a = v as Record<string, unknown>;
  const keys = Object.keys(a).sort().join(",");
  if (a.ok === false && keys === "error,ok" && typeof a.error === "string") return { status: "error", reason: "service_error" };
  if (a.ok !== true || keys !== "ok,verdict") return { status: "error", reason: "bad_reply" };
  try { return { status: "verdict", verdict: parseVerdict(a.verdict, head) }; } catch { return { status: "error", reason: "bad_verdict" }; }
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
  | { status: "stored"; verdict: Verdict["verdict"] }
  | { status: "error"; reason: ReviewErrorReason; retry: false }
  | { status: "error"; reason: "store_failed"; retry: false; unstored: { projectId: string; headSha: string; round: number; verdict: Verdict } };
const REASONS: readonly string[] = ["refused", "timeout", "closed", "too_large", "bad_reply", "bad_verdict", "service_error"];

/**
 * One review job (AT9): exactly one call with the fixed request, the verdict stored for that SHA and round. A call
 * error is returned as `error` with `retry: false` (decision 8: the run engine's dead-letter path takes it); the job
 * never calls the service a second time. A store failure after a verdict is also `error`, never a new review.
 */
export async function runReviewJob(deps: ReviewJobDeps, job: { projectId: string; round: number; request: unknown }): Promise<ReviewJobOutcome> {
  const req = parseReviewRequest(job.request);
  if (typeof job.projectId !== "string" || job.projectId.length === 0) throw new ReviewError("bad_input", "projectId must be a non-empty string");
  if (!Number.isSafeInteger(job.round) || job.round < 0) throw new ReviewError("bad_input", "round must be an integer >= 0");
  let res: ReviewCallResult;
  try { res = await deps.call(req); } catch { return { status: "error", reason: "closed", retry: false }; }
  if (typeof res !== "object" || res === null) return { status: "error", reason: "bad_reply", retry: false };
  if (res.status === "error") return { status: "error", reason: REASONS.includes(res.reason) ? res.reason : "bad_reply", retry: false };
  if (res.status !== "verdict") return { status: "error", reason: "bad_reply", retry: false };
  // The call is injected: its verdict is checked again for exactly this head before it is stored.
  let verdict: Verdict;
  try { verdict = parseVerdict(res.verdict, req.head); } catch { return { status: "error", reason: "bad_verdict", retry: false }; }
  const row = { projectId: job.projectId, headSha: req.head, round: job.round, verdict };
  try { await deps.record(row); } catch { return { status: "error", reason: "store_failed", retry: false, unstored: row }; }
  return { status: "stored", verdict: verdict.verdict };
}
