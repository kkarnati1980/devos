// M3.4-c3-a (docs/modules/M3.4.md, design note "The host service answers once and says when nothing started"): the socket
// side of the host review service. It reads one request, decides whether the paid call may start, runs it through an
// injected runner and writes one answer. It holds no key and starts no process; the runners (c3-b) do.
import { createServer, type Server, type Socket } from "node:net";
import { performance } from "node:perf_hooks";
import { OneBuffer } from "./bytes.js";
import { DEADLINE_PASSED, parseReviewRequest, parseUsage, requestExpired, type ReviewRequest, type ReviewUsage } from "./client.js";
import { readJsonText } from "./json-text.js";
import { readExact } from "./strict-read.js";
import { MAX_DISPUTES, parseTieBreakRequest, type TieBreakRequest } from "./tiebreak.js";
import { MAX_REPLY_BYTES } from "./transport.js";

/**
 * What a runner is given besides the request. It must end its process when `signal` aborts. It prepares first (a checkout
 * takes time), so it calls `mayStart` again as the last thing before it starts the model, with no await in between; when
 * that is false it starts nothing and throws `NotStarted`.
 */
export interface RunOptions { signal: AbortSignal; timeoutMs: number; mayStart: () => boolean }
/** A runner's word that it never started the model, so nothing was paid for. `why` is a fixed code, for the log only. */
export class NotStarted extends Error {
  readonly why: string;
  constructor(why = "not_started") { super("review-serve-not_started"); this.name = "NotStarted"; this.why = /^[a-z0-9_]{1,40}$/.test(why) ? why : "not_started"; }
}
/**
 * The model's answer as it came, with the tokens it cost. The service does not judge it: the client checks it against its
 * own request, so a bad answer still reports its usage.
 */
export interface ReviewRunners {
  review(req: ReviewRequest, o: RunOptions): Promise<{ usage: ReviewUsage; verdict: unknown }>;
  tieBreak(req: TieBreakRequest, o: RunOptions): Promise<{ usage: ReviewUsage; head: string; rulings: unknown }>;
}
export interface ServeOptions {
  runners: ReviewRunners;
  /** Calls at a time; at least the worker's own number (default 2). One more is answered as not started, never queued. */
  concurrency?: number;
  /** The longest a runner may take. The client waits 900 s from its write, so a finished call is never read as late. */
  runTimeoutMs?: number;
  /** The longest a client may take to send its line, and to read the answer. */
  ioTimeoutMs?: number;
  /** How long a stopped runner has to end its process; then the client gets its answer anyway (default 10 s). */
  stopGraceMs?: number;
  /** One line per request: ids, a fixed outcome and the time. Never a request's or an answer's text. */
  log?: (line: { kind: string; head: string; outcome: string; ms: number; why?: string }) => void;
  now?: () => number;
}

/** "Timer margin" (M3.4, part c1): Codex is stopped after 840 s, inside the client's 900 s. */
export const RUN_TIMEOUT_MS = 840_000;
export const STOP_GRACE_MS = 10_000;
/** The largest request the rules allow: 100 disputes of at most 6 300 characters and two short fields, each at most 6 bytes of JSON, and the keys. */
export const MAX_REQUEST_BYTES = 6 * 1_048_576;
/** Request, disputes, dispute; the request's 7 commas with `deadlineAt`, 99 between disputes and 6 in each. */
const REQUEST_BOUNDS = { depth: 3, containers: 2 + MAX_DISPUTES, separators: 7 + (MAX_DISPUTES - 1) + 6 * MAX_DISPUTES, length: MAX_REQUEST_BYTES } as const;

type Request = ReviewRequest | TieBreakRequest;
/** The fixed error codes of an answer. Only `deadline_passed` means that nothing was started (and so nothing was paid). */
export type ServeError = typeof DEADLINE_PASSED | "bad_request" | "run_failed" | "run_timeout" | "too_large";

/** Reads one request line by the client's own parsers; anything else is `bad_request`. */
export function parseLine(line: Buffer): Request | null {
  try {
    const v = readJsonText(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(line), REQUEST_BOUNDS);
    return (v as { kind?: unknown } | null)?.kind === "tie-break" ? parseTieBreakRequest(v) : parseReviewRequest(v);
  } catch { return null; }
}

/** `why` (a runner's `NotStarted` code) goes to the log, never to the client. */
type Outcome = { answer: Record<string, unknown> } | { error: ServeError; why?: string };

/** Nothing was started. Only a request that carried a deadline can be told so (the client believes it for no other). */
const notStarted = (req: Request): ServeError => (req.deadlineAt === undefined ? "run_failed" : DEADLINE_PASSED);

/** Runs one call inside its time. A runner that ignores the abort is left behind after `STOP_GRACE_MS`; its slot is kept until it ends. */
async function runOnce(o: ServeOptions, req: Request, client: AbortSignal, mayStart: () => boolean, release: () => void): Promise<Outcome> {
  const timeoutMs = o.runTimeoutMs ?? RUN_TIMEOUT_MS;
  const stop = new AbortController();
  let late = false;
  const started = performance.now();
  const timer = setTimeout(() => { late = true; stop.abort(); }, timeoutMs);
  const gone = (): void => stop.abort();
  client.addEventListener("abort", gone, { once: true });
  if (client.aborted) stop.abort();
  const opts: RunOptions = { signal: stop.signal, timeoutMs, mayStart: () => !stop.signal.aborted && performance.now() - started < timeoutMs && mayStart() };
  // The run's limit is judged where the model would start, on the monotonic clock, not only by the timer, which a busy
  // event loop can run late (design note "A client leaves once, and its run hears it first", point 2).
  const run = (async (): Promise<Record<string, unknown>> => {
    if (req.kind === "tie-break") {
      const [usage, head, rulings] = readExact(await o.runners.tieBreak(req, opts), ["usage", "head", "rulings"], "run");
      return { ok: true, head: head ?? null, rulings: rulings ?? null, usage: parseUsage(usage) };
    }
    const [usage, verdict] = readExact(await o.runners.review(req, opts), ["usage", "verdict"], "run");
    // Null, not undefined: JSON would drop the key, and the client would not read the usage of an answer of another shape.
    return { ok: true, verdict: verdict ?? null, usage: parseUsage(usage) };
  })();
  void run.catch(() => {}).finally(release);
  let grace: NodeJS.Timeout | undefined;
  const givenUp = new Promise<null>((resolve) => {
    const start = (): void => { grace = setTimeout(() => resolve(null), o.stopGraceMs ?? STOP_GRACE_MS); };
    if (stop.signal.aborted) start(); else stop.signal.addEventListener("abort", start, { once: true });
  });
  try {
    const answer = await Promise.race([run, givenUp]);
    // A run that still answered after its time was paid for, so its answer is given with its usage.
    return answer === null ? { error: late ? "run_timeout" : "run_failed" } : { answer };
  } catch (e) {
    if (e instanceof NotStarted) return { error: notStarted(req), why: e.why };
    return { error: late ? "run_timeout" : "run_failed" };
  } finally {
    clearTimeout(timer);
    clearTimeout(grace);
    client.removeEventListener("abort", gone);
  }
}

/** The service's socket server; the caller listens on the socket path and sets its owner and mode. */
export function createReviewServer(o: ServeOptions): Server {
  const limit = o.concurrency ?? 2;
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error("review-serve-bad_concurrency");
  const io = o.ioTimeoutMs ?? 10_000;
  const now = o.now ?? Date.now;
  let active = 0;
  const expired = (req: Request): boolean => requestExpired(req as ReviewRequest, now());
  const log = (l: Parameters<NonNullable<ServeOptions["log"]>>[0]): void => { try { o.log?.(l); } catch { /* a log never changes an answer */ } };

  /** The decision to start is the last thing before the start, with no await between them. */
  const serve = async (line: Buffer, client: AbortSignal): Promise<string> => {
    const t0 = performance.now();
    const req = parseLine(line);
    let out: Outcome;
    if (!req) out = { error: "bad_request" };
    else if (expired(req) || active >= limit || client.aborted) out = { error: notStarted(req) };
    else {
      active++;
      out = await runOnce(o, req, client, () => !expired(req), () => { active--; });
    }
    let text = "";
    // An answer JSON cannot write (nested too deep) is a failed run, not a lost connection.
    if ("answer" in out) { try { text = JSON.stringify(out.answer); } catch { out = { error: "run_failed" }; } }
    if ("answer" in out && Buffer.byteLength(text) + 1 > MAX_REPLY_BYTES) out = { error: "too_large" };
    if ("error" in out) text = JSON.stringify({ ok: false, error: out.error });
    log({ kind: req?.kind ?? "unknown", head: req?.head ?? "", outcome: "error" in out ? out.error : "answered", ms: Math.round(performance.now() - t0), ...("error" in out && out.why !== undefined ? { why: out.why } : {}) });
    return text;
  };

  return createServer((sock: Socket) => {
    const gone = new AbortController();
    // Design note "The reply has one buffer" (Codex PR559-r1): the request line is one growing buffer, never one object per
    // chunk, so what it costs depends on its length alone.
    const line = new OneBuffer(MAX_REQUEST_BYTES);
    let taken = false;
    // Design note "A client leaves once, and its run hears it first" (Codex PR558-r3): every way a connection ends goes
    // through `leave`, which stops the run before it closes the socket, so no `mayStart` can say yes after the service has
    // seen the client go.
    const leave = (): void => { gone.abort(); sock.destroy(); };
    // One timer for the whole line, so a client that sends a byte now and then cannot hold a connection.
    let timer = setTimeout(leave, io);
    const reply = (text: string): void => {
      if (sock.destroyed) return;
      timer = setTimeout(leave, io);
      // One line, then the end of the stream (design note "The answer is the whole stream").
      sock.end(`${text}\n`);
    };
    sock.on("data", (c: Buffer) => {
      if (taken) return void leave(); // nothing may follow the line
      const nl = c.indexOf(0x0a);
      if ((nl !== -1 && nl !== c.length - 1) || !line.push(c)) {
        taken = true;
        clearTimeout(timer);
        log({ kind: "unknown", head: "", outcome: "bad_request", ms: 0 });
        return reply(JSON.stringify({ ok: false, error: "bad_request" }));
      }
      if (nl === -1) return;
      taken = true;
      clearTimeout(timer);
      // A client that left right after its line may not be seen as gone yet; the runner's own `mayStart` then is false.
      void serve(line.bytes().subarray(0, line.size - 1), gone.signal).then(reply, leave);
    });
    // c1's client never ends its side before it has the answer, so an ended stream is a client that has gone: its run is
    // stopped, since nobody would read what it costs.
    sock.on("end", leave);
    sock.on("error", leave);
    sock.on("close", () => { clearTimeout(timer); gone.abort(); });
  });
}
