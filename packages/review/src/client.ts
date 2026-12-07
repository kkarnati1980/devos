// M3.4-c1 (docs/modules/M3.4.md, decision 8 and design note "One request, one answer, never a second paid review"):
// the API side of the host review service. The API never holds the OpenAI key: it sends one fixed request over a unix
// socket and reads one answer. A review is never retried after it started (it costs money); a refused, crashed,
// timed-out or malformed call is an `error` for that SHA.
import { createConnection } from "node:net";
import { types } from "node:util";
import { ReviewError } from "./errors.js";
import { SHA_PATTERN, parseVerdict, type Verdict } from "./verdict.js";
import { CONTRACT_PATH_PATTERN } from "./prompt.js";

export { CONTRACT_PATH_PATTERN };

/** Decision 8: the review call's timeout, as the bootstrap runner (900 s). */
export const REVIEW_TIMEOUT_MS = 900_000;
const MAX_TIMER_MS = 2 ** 31 - 1;
/** The longest answer read from the service, newline included; a longer answer is `error: too_large`. */
/**
 * Codex PR392-r1 (medium): the cap is derived from the largest verdict M3.4 accepts, so a valid paid verdict is never
 * `too_large`. Its strings hold at most 4 000 + 100 × (300 + 2 000 + 2 000) = 434 000 characters, and JSON writes one
 * character as at most 6 bytes (`\uXXXX`), so 2 604 000 bytes; 4 MiB leaves room for the keys and the numbers (c1's answer is exactly `ok` and `verdict`; the usage
 * key, which M1.5's cost tags need, is added to the answer and to `readAnswer` together in c2).
 */
export const MAX_REPLY_BYTES = 4 * 1_048_576;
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

/** The fixed request (decision 8). Part c1 sends `kind: "review"` only; challenge and tie-break come with part c2. */
export interface ReviewRequest { projectSlug: string; base: string; head: string; contract: string; kind: "review" }
export type ReviewErrorReason = "refused" | "timeout" | "closed" | "too_large" | "bad_reply" | "bad_verdict" | "service_error";
export type ReviewCallResult = { status: "verdict"; verdict: Verdict } | { status: "error"; reason: ReviewErrorReason };

function own(o: object, k: string, what = "request"): unknown {
  const d = Object.getOwnPropertyDescriptor(o, k);
  if (!d || !("value" in d)) throw new ReviewError("bad_input", `${what}.${k} must be an own data property`);
  return d.value;
}

/**
 * Design note "Presence is an own key, never a value" (Codex PR392-r3, both mediums): every input object (the request,
 * the options, the job and the injected call result) is read by this one strict reader. It returns a map holding exactly
 * the keys that are own data properties of `raw`, each read once. A key is present when it is an own key, whatever its
 * value: `undefined` and `null` are present values, checked like any other, and a default applies only to a key that is
 * absent from the map. No caller ever tests presence by value (`?? default`, `=== undefined`).
 */
function readFields(raw: unknown, required: readonly string[], what: string, optional: readonly string[] = []): Map<string, unknown> {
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
function readExact(raw: unknown, keys: readonly string[], what: string): unknown[] {
  const m = readFields(raw, keys, what);
  return keys.map((k) => m.get(k));
}

const VERDICT_KEYS = ["verdict", "sha", "summary", "findings"] as const;
const FINDING_KEYS = ["severity", "file", "line", "evidence", "consequence"] as const;
const MAX_FINDINGS = 100;
/**
 * Codex PR394-r1 (both mediums), design note "Presence is an own key, never a value", applied inside the verdict: the
 * verdict from the socket or the injected call is copied by the same strict reader before `parseVerdict` sees it. It
 * must be a plain object (never JSON text, which `parseVerdict` would decode), with exactly the verdict keys as own data
 * properties (an own key holding `undefined` is an extra key, never dropped by a serialisation), `findings` a real array
 * of at most 100 own elements and nothing else, and each finding a plain object with exactly the finding keys. Any other
 * shape throws, and the caller turns that into `bad_verdict`.
 */
function verdictData(raw: unknown): unknown {
  const v = readFields(raw, VERDICT_KEYS, "verdict");
  const f = v.get("findings");
  if (!Array.isArray(f) || types.isProxy(f) || Object.getPrototypeOf(f) !== Array.prototype) throw new ReviewError("bad_verdict", "findings must be an array");
  const n = own(f, "length", "findings");
  if (typeof n !== "number" || n > MAX_FINDINGS || Reflect.ownKeys(f).length !== n + 1) throw new ReviewError("bad_verdict", "findings must hold at most 100 elements and nothing else");
  const findings: unknown[] = [];
  for (let i = 0; i < n; i++) {
    const m = readFields(own(f, String(i), "findings"), FINDING_KEYS, "finding");
    findings.push(Object.fromEntries(FINDING_KEYS.map((k) => [k, m.get(k)])));
  }
  return { verdict: v.get("verdict"), sha: v.get("sha"), summary: v.get("summary"), findings };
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
 * Sends one request and reads the whole answer stream until the service ends it: exactly one newline-terminated JSON
 * line, `{ok: true, verdict}` or `{ok: false, error}`, with nothing after the newline.
 * The verdict must parse for exactly the requested head (`parseVerdict`). Never retries; every failure is an `error`.
 * Bad input throws `ReviewError("bad_input")` before anything is sent.
 */
export function requestReview(socketPath: string, raw: unknown, opts: { timeoutMs?: number; maxReplyBytes?: number } = {}): Promise<ReviewCallResult> {
  let o: Map<string, unknown>;
  try { o = readFields(opts, [], "opts", ["timeoutMs", "maxReplyBytes"]); } catch (e) {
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
  const timeoutMs = rawTimeout;
  const maxReply = rawMax;
  return new Promise((resolve) => {
    let settled = false;
    const chunks: Buffer[] = [];
    let size = 0;
    let connected = false;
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
    sock.on("connect", () => { connected = true; sock.write(`${JSON.stringify(req)}\n`); });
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
      chunks.push(c);
    });
    // The service's end of stream is the end of the answer. A stream with a newline anywhere before its last byte holds
    // more than one line, or bytes after the line (`bad_reply`); one with no newline at all is a crashed or cut answer (`closed`).
    sock.on("end", () => {
      const all = Buffer.concat(chunks, size);
      const nl = all.indexOf(0x0a);
      if (nl !== -1 && nl !== all.length - 1) return finish({ status: "error", reason: "bad_reply" });
      if (nl === -1) return finish({ status: "error", reason: "closed" });
      finish(readAnswer(all.subarray(0, nl), req.head));
    });
    sock.on("close", () => finish({ status: "error", reason: "closed" }));
  });
}

/**
 * Codex PR394-r2 (medium), design note "Presence is an own key, never a value", applied to the wire: `JSON.parse` keeps
 * the last of two equal member names, so `{"ok":false,"ok":true,...}` would read as one success. The answer is first
 * scanned (it is valid JSON by then, so the scan only tracks strings, nesting and number tokens) and any object that names a member
 * twice, at any depth (the answer or the verdict inside it), makes the answer `bad_reply`. Names are compared decoded,
 * so `"ok"` and `"\u006fk"` are the same name. The same scan also checks every number token outside strings (design
 * note "A number is read from its text, never from its value", below).
 */
function badWireShape(text: string): boolean {
  const stack: (Set<string> | null)[] = [];
  let i = 0;
  while (i < text.length) {
    const c = text.charAt(i);
    if (c === "{") { stack.push(new Set()); i++; continue; }
    if (c === "[") { stack.push(null); i++; continue; }
    if (c === "}" || c === "]") { stack.pop(); i++; continue; }
    if (c === "\"") {
      let j = i + 1;
      while (text[j] !== "\"") j += text[j] === "\\" ? 2 : 1;
      const top = stack.at(-1);
      // A string directly followed (after whitespace) by a colon is a member name of the innermost object.
      let k = j + 1;
      while (k < text.length && (text[k] === " " || text[k] === "\t" || text[k] === "\n" || text[k] === "\r")) k++;
      if (top && text[k] === ":") {
        const name = JSON.parse(text.slice(i, j + 1)) as string;
        if (top.has(name)) return true;
        top.add(name);
      }
      i = j + 1;
      continue;
    }
    // Design note "A number is read from its text, never from its value" (Codex PR396-r1): JSON.parse turns `-1e-400`
    // into -0 and `1e-400` into 0, values that look like a valid line. The only number M3.4's answer holds is a
    // finding's line, so every number token on the wire must be written as a plain non-negative integer: no sign,
    // fraction, exponent or leading zero. Anything else makes the answer `bad_reply` before its value is ever read.
    if (c === "-" || (c >= "0" && c <= "9")) {
      let j = i;
      while (j < text.length && /[-+.eE0-9]/.test(text.charAt(j))) j++;
      if (!/^(?:0|[1-9][0-9]*)$/.test(text.slice(i, j))) return true;
      i = j;
      continue;
    }
    i++;
  }
  return false;
}

function readAnswer(line: Buffer, head: string): ReviewCallResult {
  let v: unknown;
  try {
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(line);
    v = JSON.parse(text);
    if (badWireShape(text)) return { status: "error", reason: "bad_reply" };
  } catch { return { status: "error", reason: "bad_reply" }; }
  if (typeof v !== "object" || v === null || Array.isArray(v)) return { status: "error", reason: "bad_reply" };
  const a = v as Record<string, unknown>;
  const keys = Object.keys(a).sort().join(",");
  if (a.ok === false && keys === "error,ok" && typeof a.error === "string") return { status: "error", reason: "service_error" };
  if (a.ok !== true || keys !== "ok,verdict") return { status: "error", reason: "bad_reply" };
  try { return { status: "verdict", verdict: parseVerdict(verdictData(a.verdict), head) }; } catch { return { status: "error", reason: "bad_verdict" }; }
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
  | { status: "error"; reason: ReviewErrorReason | "bad_call"; retry: false }
  | { status: "error"; reason: "store_failed"; retry: false; unstored: { projectId: string; headSha: string; round: number; verdict: Verdict } };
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
  // Codex PR392-r1 (medium): the job's key is checked with M3.4-b's store rules before the paid call, so a key the store
  // would refuse never spends a review (a store failure must only ever be a store that was down).
  if (typeof projectId !== "string" || !UUID_RE.test(projectId)) throw new ReviewError("bad_input", "projectId must be a lower-case uuid");
  if (typeof round !== "number" || !Number.isSafeInteger(round) || round < 0 || round >= MAX_ROUND) throw new ReviewError("bad_input", `round must be an integer in 0..${MAX_ROUND - 1}`);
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
  // exactly `status` and `reason`, a verdict result exactly `status` and `verdict`. An own `reason: undefined` beside a
  // verdict is an extra key, so `bad_reply`.
  let r: Map<string, unknown>;
  try { r = readFields(res, ["status"], "result", ["reason", "verdict"]); } catch { return { status: "error", reason: "bad_reply", retry: false }; }
  const status = r.get("status");
  if (status === "error" && r.size === 2 && r.has("reason")) {
    const reason = r.get("reason");
    return { status: "error", reason: typeof reason === "string" && REASONS.includes(reason) ? (reason as ReviewErrorReason) : "bad_reply", retry: false };
  }
  if (status !== "verdict" || r.size !== 2 || !r.has("verdict")) return { status: "error", reason: "bad_reply", retry: false };
  const rawVerdict = r.get("verdict");
  // The call is injected: its verdict is checked again for exactly this head before it is stored.
  let verdict: Verdict;
  // The verdict is copied by the strict reader first (each own data property read once; a Proxy, an accessor, JSON text
  // or an extra key, even one holding `undefined`, is refused), and only that copy is parsed for exactly `head` and stored.
  try {
    verdict = parseVerdict(verdictData(rawVerdict), head);
  } catch { return { status: "error", reason: "bad_verdict", retry: false }; }
  const row = { projectId, headSha: head, round, verdict };
  try { await deps.record(row); } catch { return { status: "error", reason: "store_failed", retry: false, unstored: row }; }
  return { status: "stored", verdict: verdict.verdict };
}
