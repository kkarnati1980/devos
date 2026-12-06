// M3.1-b2 (docs/modules/M3.1.md, decision 5): the per-run egress proxy's model route, on MODEL_PORT.
// `POST /anthropic/<token>/v1/messages` and `.../v1/messages/count_tokens` only, sent to https://api.anthropic.com
// with an allow-listed set of the sandbox's headers and the key from the proxy's file. Connect timeout 10 s (lookup
// included), then 30 s idle. Nothing is retried. Each decision is logged as `{runId, host, port, decision, reason}`:
// never a header, a token, a key or a body.
import { timingSafeEqual } from "node:crypto";
import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import type net from "node:net";
import { performance } from "node:perf_hooks";
import { isBlockedAddress } from "./egress.js";
import { MAX_MODEL_BODY, betaHeader, isModelKey, checkedBody, headersLeakKey, KeyScan, responseHeaders } from "./model-check.js";

export const MODEL_HOST = "api.anthropic.com";
/** Model requests in flight per proxy; more is 429 (each body may be 8 MiB plus its copies). */
export const MAX_MODEL_INFLIGHT = 1;
const MODEL_CONNECT_MS = 10_000;
const MODEL_IDLE_MS = 30_000;
const MODEL_PATHS = new Set(["/v1/messages", "/v1/messages/count_tokens"]);
/** The Agent SDK calls `/v1/messages?beta=true`; that is the only query string forwarded. */
const MODEL_QUERIES = new Set(["", "?beta=true"]);
/** The sandbox's request headers forwarded; every other one (`x-api-key`, `authorization`, cookies, proxy headers) is dropped. */
const FORWARD_HEADERS = Object.freeze(["accept", "anthropic-beta", "anthropic-version", "content-type", "user-agent"] as const);
/** The body buffer's first size when no Content-Length was declared (it doubles as needed). */
const BODY_START = 64 * 1024;
/** Upstream response headers read; a response with this many or more may have been cut by Node and is refused. */
const MAX_UPSTREAM_HEADERS = 200;

type Log = (entry: { runId: string; host: string; port: number; decision: "allow" | "deny"; reason: string }) => void;
/**
 * Opens the upstream request for a checked body at the checked address, synchronously, so the caller attaches every
 * listener on the line it returns (before the request can emit, even on the next tick). Tests inject one.
 */
export type ModelRequestOpener = (path: string, headers: Record<string, string>, address: string) => http.ClientRequest;
export interface ModelRouteOptions {
  runId: string;
  /** The per-run proxy token. */
  token: string;
  /** The model API key, read by the caller from the per-run key file. */
  modelKey: string;
  log: Log;
  /** Tests only: resolve a name (default: the system resolver, every address). */
  lookup?: (host: string) => Promise<string[]>;
  /** Tests only: open the upstream model request (default: https to api.anthropic.com at the checked address). */
  modelRequest?: ModelRequestOpener;
  connectTimeoutMs?: number;
  idleTimeoutMs?: number;
}

/** Constant-time comparison of a presented token with the run's token. */
function sameToken(presented: string, token: string): boolean {
  const a = Buffer.from(presented, "utf8");
  const b = Buffer.from(token, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

const systemLookup = async (host: string): Promise<string[]> =>
  (await dns.promises.lookup(host, { all: true, verbatim: true })).map((a) => a.address);

/**
 * The model API's address, resolved by the proxy and checked against F2 before any connection, so the model route is
 * dialled at a checked address exactly like a tunnel. Throws with the refusal reason. The caller's deadline bounds it.
 */
export async function resolveModelHost(lookupAll: (host: string) => Promise<string[]>): Promise<string> {
  let addrs: unknown;
  try {
    addrs = await lookupAll(MODEL_HOST);
  } catch {
    throw new Error("lookup-failed");
  }
  // Design note "What is checked is what is dialled" (Codex PR370-r1): each entry is read exactly once, by index, into a
  // copy the route owns, and the address returned is that copy's checked value. A hole reads as undefined and is
  // refused; an accessor or proxy that answers differently on a second read is never read a second time.
  if (!Array.isArray(addrs)) throw new Error("no-address");
  const n: unknown = addrs.length;
  if (typeof n !== "number" || !Number.isInteger(n) || n <= 0) throw new Error("no-address");
  const checked: string[] = [];
  for (let i = 0; i < n; i += 1) {
    const a: unknown = addrs[i];
    if (typeof a !== "string" || isBlockedAddress(a)) throw new Error("internal-address");
    checked.push(a);
  }
  const first = checked[0];
  if (first === undefined) throw new Error("no-address");
  return first;
}

type Answer = { address: string } | { reason: string };
const LOOKUP_REASONS = new Set(["internal-address", "no-address", "lookup-failed"]);
/**
 * Design note "The slot is held until everything the call started has ended" (Codex PR366-r2, M1): a system lookup
 * cannot be cancelled, so the proxy owns the model host's lookup, not a call. At most one is in flight per proxy; calls
 * wait on it through a waiter they remove when they close, so an abandoned call is not kept alive by a stalled
 * resolver, and a stall never adds lookups (which share the thread pool with the CONNECT listener's).
 */
class HostLookup {
  private readonly waiters = new Set<(a: Answer) => void>();
  private pending = false;
  constructor(private readonly lookupAll: (host: string) => Promise<string[]>) {}
  /** Adds a waiter (starting the lookup if none is in flight); returns the function that removes it. */
  wait(w: (a: Answer) => void): () => void {
    this.waiters.add(w);
    if (!this.pending) {
      this.pending = true;
      resolveModelHost(this.lookupAll).then(
        (address) => this.settle({ address }),
        (e: unknown) => this.settle({ reason: e instanceof Error && LOOKUP_REASONS.has(e.message) ? e.message : "upstream-failed" }),
      );
    }
    return () => { this.waiters.delete(w); };
  }
  private settle(a: Answer): void {
    this.pending = false;
    const ws = [...this.waiters];
    this.waiters.clear();
    for (const w of ws) { try { w(a); } catch { /* each waiter guards itself; one cannot stop the others */ } }
  }
}

/** The default upstream: https to the checked address, with SNI and certificate checks for api.anthropic.com. */
const defaultModelRequest: ModelRequestOpener = (path, headers, address) =>
  https.request({ host: address, port: 443, method: "POST", path, headers: { ...headers, host: MODEL_HOST }, servername: MODEL_HOST, agent: false });


/** `left`: sockets whose client sent a FIN after a pipelined CONNECT (set before the socket is destroyed). */
type Ctx = { o: ModelRouteOptions; hosts: HostLookup; open: ModelRequestOpener; connectMs: number; idleMs: number; left: WeakSet<net.Socket> };

/**
 * Design note "One owner per model call" (DEVOS-289 b2, after PR360-r3): one model request is one `ModelCall`. It owns
 * the in-flight slot, its body buffer, its timers, its upstream request (every listener attached on the line it is
 * received, before it can emit, also when the call has already ended and it is destroyed at once) and the listeners it
 * adds to the upstream socket. Its one `close()` releases all of them; no other code touches them. Its one decision
 * line is written by `decide`.
 *
 * Design note "The slot is held until everything the call started has ended" (Codex PR366-r2): `close()` ends the
 * call's interest, but the in-flight slot is freed only when the work it started has ended too: the upstream request
 * (its `close`) and the client response (its `close`, after the last byte is flushed or the socket is gone). The lookup
 * is the proxy's (`HostLookup`), so a call is never held by it. While the response is still being delivered after the
 * upstream ended, the client is idle-timed again, so a client that stops reading is cut at the idle limit.
 */
class ModelCall {
  private closed = false;
  private decided = false;
  /** The upstream request is open (opened and not yet `close`d), or the client response is (not yet `close`d). */
  private upOpen = false;
  private resOpen = true;
  private unwait: () => void = () => {};
  private buf: Buffer;
  /** The checked body, held by the call (never by a callback) so `close()` drops it even while a lookup is pending. */
  private body: Buffer = Buffer.alloc(0);
  private headers: Record<string, string> = {};
  private size = 0;
  private up: http.ClientRequest | null = null;
  private resp: http.IncomingMessage | null = null;
  private connectTimer: NodeJS.Timeout | null = null;
  private destroyTimer: NodeJS.Timeout | null = null;
  private deadline = Infinity;
  private unhook: () => void = () => {};
  private readonly onClientIdle = (): void => this.fail(408, "idle-timeout");
  /**
   * Design note "Delivery is timed by delivery" (Codex PR369-r2): a wait on a client that is not reading (the response
   * paused for it, or the final flush after the upstream ended) is timed by this timer, never by the socket's idle
   * timer, which inbound bytes (a pipelined request) refresh. It is refreshed only by delivery progress: bytes handed
   * from the socket's buffer to the kernel (`bytesWritten - writableLength`). No progress in one idle period cuts it.
   */
  private deliveryTimer: NodeJS.Timeout | null = null;
  private delivered = 0;

  constructor(private readonly c: Ctx, private readonly release: () => void, private readonly req: http.IncomingMessage, private readonly res: http.ServerResponse, private readonly apiPath: string, declared: number | null) {
    // A declared length sizes the first buffer up to 1 MiB only, so a length that is never sent holds little.
    this.buf = Buffer.allocUnsafe(Math.min(declared ?? BODY_START, 2 ** 20) || BODY_START);
    // The response has ended when it emits `close`, or when the client's connection closes: a pipelined request's
    // response is queued without a socket and never emits `close` if the connection ends first (pre-review, r3).
    const sock = req.socket;
    const resEnded = (): void => {
      if (!this.resOpen) return;
      this.resOpen = false;
      sock.removeListener("close", resEnded);
      this.stopDelivery();
      // Pre-review low (b2-i-b): a client that leaves before the whole response was handed over is logged.
      if (this.allowed && !this.res.writableFinished) this.decide("deny", "client-left");
      this.close();
      this.releaseIfDone();
    };
    res.on("close", resEnded);
    sock.on("close", resEnded);
    if (sock.destroyed) process.nextTick(resEnded);
    res.setTimeout(c.idleMs, this.onClientIdle); // the sandbox's side is idle-timed while its body arrives
    req.on("data", (chunk: Buffer) => this.guard(() => this.data(chunk)));
    req.on("error", () => this.fail(400, "client-failed"));
    req.on("end", () => this.guard(() => this.send()));
  }

  private guard(f: () => void): void {
    try { f(); } catch { this.fail(502, "internal"); }
  }

  /** Set once a cut after the response head has written its line (the head's `allow` line came first). */
  private cutLogged = false;
  /** The response head was relayed (`allow`); only then can a client leave mid-response. */
  private allowed = false;
  private decide(decision: "allow" | "deny", reason: string): void {
    if (this.decided) {
      // A response cut after its head writes one more line: the deny that ended it (the key in the body, an idle client
      // or upstream, an upstream failure). A client that closes after its answer is the normal end, not a cut (Codex PR369-r1).
      if (decision === "deny" && reason !== "client-closed" && !this.cutLogged) {
        this.cutLogged = true;
        this.c.o.log({ runId: this.c.o.runId, host: MODEL_HOST, port: 443, decision, reason });
      }
      return;
    }
    this.decided = true;
    this.c.o.log({ runId: this.c.o.runId, host: MODEL_HOST, port: 443, decision, reason });
  }

  /** The slot is freed once, when the call is closed and its upstream request and client response have both ended. */
  private releaseIfDone(): void {
    if (this.closed && !this.upOpen && !this.resOpen) this.release();
  }

  /** The one release: the lookup waiter, timers, listeners on the upstream socket, buffers, the upstream request and response. */
  private close(): void {
    if (this.closed) return;
    this.closed = true;
    // Codex PR366-r1 (low): every call writes one line; a client that leaves before any decision is `client-closed`.
    this.decide("deny", "client-closed");
    this.unwait();
    this.unwait = () => {};
    if (this.connectTimer !== null) clearTimeout(this.connectTimer);
    this.connectTimer = null;
    this.res.setTimeout(0);
    this.res.removeListener("timeout", this.onClientIdle);
    this.stopDelivery();
    this.unhook();
    this.unhook = () => {};
    this.buf = Buffer.alloc(0);
    this.body = Buffer.alloc(0);
    this.headers = {};
    this.resp?.destroy();
    this.up?.destroy();
    this.releaseIfDone();
  }

  /**
   * Design note "Gone is checked, not only heard" (Codex PR370-r3): a call never decides to open or send anything from
   * events alone, because the event that says the client left (`close`) can arrive after the step that needed it. Just
   * before taking the lookup's answer, opening the upstream or sending the body, it reads the client's state directly:
   * the socket destroyed, its read side ended (a FIN) or its write side ended (the server is closing it), the response
   * destroyed, or the socket marked as left by the CONNECT handler. (Not `req.destroyed`: a request auto-destroys once
   * its body is read, while its client is still there.)
   */
  private clientGone(): boolean {
    const s = this.req.socket;
    return this.closed || !this.resOpen || s.destroyed || s.readableEnded || s.writableEnded || this.res.destroyed || this.c.left.has(s);
  }

  /** Delivered bytes so far: those the socket has handed to the kernel (its own buffer excluded). */
  private progress(): number {
    const s = this.req.socket;
    return s.bytesWritten - s.writableLength;
  }

  /** Starts timing a wait on delivery (once; a running timer keeps its period). `onStall` cuts the call. */
  private watchDelivery(onStall: () => void): void {
    if (this.deliveryTimer !== null) return;
    this.delivered = this.progress();
    const check = (): void => {
      const now = this.progress();
      if (!Number.isFinite(now) || now === this.delivered) { this.deliveryTimer = null; onStall(); return; }
      this.delivered = now;
      this.deliveryTimer = setTimeout(check, this.c.idleMs);
    };
    this.deliveryTimer = setTimeout(check, this.c.idleMs);
  }

  private stopDelivery(): void {
    if (this.deliveryTimer !== null) clearTimeout(this.deliveryTimer);
    this.deliveryTimer = null;
  }

  /**
   * Design note "A cut ends the connection, not only the response" (Codex PR371-r2): a pipelined response queued behind
   * an earlier one has no socket yet, and Node holds its `destroy()` back until it gets one, so destroying the response
   * alone can leave the slot held. Every cut therefore goes through here and destroys the connection too.
   */
  private cut(): void {
    this.res.destroy();
    this.req.socket.destroy();
  }

  /** Refuse (before the response head) or cut (after it), log once, and close. */
  private fail(status: number, reason: string): void {
    if (this.closed) return;
    this.decide("deny", reason);
    const headersSent = this.res.headersSent;
    this.close();
    if (headersSent) { this.cut(); return; }
    this.res.writeHead(status, { "content-type": "text/plain", connection: "close" });
    this.res.end();
    if (status === 413) {
      // The 413 is sent before the request is closed, so the client sees it.
      this.res.once("finish", () => { if (this.destroyTimer !== null) clearTimeout(this.destroyTimer); this.req.destroy(); });
      this.destroyTimer = setTimeout(() => this.req.destroy(), 1000).unref();
    } else this.req.resume();
    // Design note "Every answer the call queues is timed by delivery" (Codex PR371-r1): the refusal is queued behind
    // whatever the socket still holds (an earlier answer a client has stopped reading), and the slot waits for its
    // `close`. So it is timed like any other delivery: no progress in one idle period destroys the socket.
    if (this.resOpen) this.watchDelivery(() => this.cut());
  }

  /** Design note "The body has one buffer": every chunk is copied into one growing buffer and never retained. */
  private data(chunk: Buffer): void {
    if (this.closed) return;
    if (this.size + chunk.length > MAX_MODEL_BODY) { this.fail(413, "too-large"); return; }
    if (this.size + chunk.length > this.buf.length) {
      const grown = Buffer.allocUnsafe(Math.min(MAX_MODEL_BODY, Math.max(this.buf.length * 2, this.size + chunk.length)));
      this.buf.copy(grown, 0, 0, this.size);
      this.buf = grown;
    }
    chunk.copy(this.buf, this.size);
    this.size += chunk.length;
  }

  private send(): void {
    if (this.closed) return;
    this.res.setTimeout(0);
    this.res.removeListener("timeout", this.onClientIdle);
    const raw = this.buf.subarray(0, this.size);
    this.buf = Buffer.alloc(0);
    const body = checkedBody(raw);
    if (typeof body === "string") { this.fail(body === "too-large" ? 413 : 403, body); return; }
    const headers: Record<string, string> = {};
    for (const k of FORWARD_HEADERS) {
      const v = this.req.headers[k];
      if (typeof v === "string") headers[k] = v;
    }
    if (headers["anthropic-beta"] !== undefined) {
      const b = betaHeader(headers["anthropic-beta"]);
      if (b === null) delete headers["anthropic-beta"]; else headers["anthropic-beta"] = b;
    }
    headers["content-length"] = String(body.length);
    headers["x-api-key"] = this.c.o.modelKey;
    headers["accept-encoding"] = "identity"; // "The key never crosses back": the scan reads the body as sent
    // Design note "A deadline is checked, not only timed": one deadline for the lookup and the TCP connect, taken once
    // from the monotonic clock; the timer only makes sure a check runs. No retry.
    this.deadline = performance.now() + this.c.connectMs;
    this.connectTimer = setTimeout(() => this.fail(504, "connect-timeout"), this.c.connectMs);
    // Codex PR366-r1 (medium): the body and headers are held by the call, never by a callback; `close()` drops them.
    // Codex PR366-r2 (M1): the lookup is the proxy's; `close()` removes this call's waiter, so nothing keeps it.
    this.body = body;
    this.headers = headers;
    if (this.clientGone()) { this.close(); return; } // no lookup is started for a client that has already left
    this.unwait = this.c.hosts.wait((a) => {
      this.unwait = () => {};
      if (this.clientGone()) { this.close(); return; } // "Gone is checked, not only heard": nothing answers a gone client
      if ("address" in a) this.guard(() => this.upstream(a.address));
      else if (performance.now() >= this.deadline) this.fail(504, "connect-timeout"); // a late failure is a timeout too
      else this.fail(502, a.reason);
    });
  }

  /**
   * Opens and owns the upstream request: it is created only for a live call within the deadline, and every listener
   * is attached on the line `open` returns, before it can emit anything (an error or `socket` on the next tick).
   */
  private upstream(address: string): void {
    if (this.clientGone()) { this.close(); return; } // the client left during the lookup: nothing is opened or sent
    if (performance.now() >= this.deadline) { this.fail(504, "connect-timeout"); return; }
    const body = this.body;
    this.body = Buffer.alloc(0);
    const r = this.c.open(this.apiPath, this.headers, address);
    this.upOpen = true;
    // Design note "Every way the upstream ends ends the call" (Codex PR369-r1): an upstream request that closes before
    // its response head, or before the whole response arrived, fails the call. A 101 is taken (so Node hands over the
    // socket) and destroyed, never relayed. Otherwise nothing would be left to time the call and the slot stays held.
    r.on("close", () => {
      this.upOpen = false;
      if (!this.closed && (this.resp === null || !this.resp.complete)) this.fail(502, "upstream-failed");
      this.releaseIfDone();
    });
    r.on("upgrade", (_u: http.IncomingMessage, s: net.Socket) => { s.destroy(); this.fail(502, "upstream-failed"); });
    r.on("error", () => this.fail(502, "upstream-failed"));
    r.on("socket", (s: net.Socket) => this.guard(() => this.socket(s)));
    r.on("response", (resp: http.IncomingMessage) => this.guard(() => this.response(resp)));
    // Design note "A list that may be cut is refused, not trusted" (Codex PR371-r1): Node drops response headers past
    // the request's header-count limit, so the encoding and key checks could read a cut list. The limit is set here
    // (before the socket is assigned, which is when Node reads it) and a response that reaches it is refused.
    r.maxHeadersCount = MAX_UPSTREAM_HEADERS;
    this.up = r;
    if (this.clientGone()) { this.close(); return; } // checked again before the body is sent (close() destroys `r`)
    r.end(body);
  }

  private socket(s: net.Socket): void {
    const onIdle = (): void => this.fail(504, "idle-timeout");
    const connected = (): void => {
      if (this.closed) return;
      if (performance.now() >= this.deadline) { this.fail(504, "connect-timeout"); return; }
      if (this.connectTimer !== null) clearTimeout(this.connectTimer);
      this.connectTimer = null;
      s.setTimeout(this.c.idleMs, onIdle); // TCP connect ends the connect phase; the TLS handshake falls under idle
    };
    this.unhook = () => { s.removeListener("connect", connected); s.removeListener("timeout", onIdle); s.setTimeout(0); };
    if (this.closed) { this.unhook(); return; }
    if (!s.connecting) connected(); else s.once("connect", connected);
  }

  private response(resp: http.IncomingMessage): void {
    resp.on("error", () => this.fail(502, "upstream-failed"));
    if (this.closed) { resp.destroy(); return; }
    this.resp = resp;
    if (this.connectTimer !== null) clearTimeout(this.connectTimer);
    this.connectTimer = null;
    const raw: unknown = resp.rawHeaders;
    if (!Array.isArray(raw) || raw.length >= 2 * MAX_UPSTREAM_HEADERS) { this.fail(502, "upstream-headers"); return; }
    const key = this.c.o.modelKey;
    if (headersLeakKey(resp.headers, key)) { this.fail(502, "key-in-response"); return; }
    const scan = new KeyScan(key);
    this.res.writeHead(resp.statusCode ?? 502, responseHeaders(resp.headers));
    this.decide("allow", "model-route");
    this.allowed = true;
    // Pre-review (#373, low): the upstream response's events go through `guard` like every other event of the call, so
    // an unexpected throw fails this one call (`internal`) instead of escaping into the HTTP parser.
    resp.on("data", (d: Buffer) => this.guard(() => {
      if (this.closed) return;
      const out = scan.push(d);
      if (out === null) { this.fail(502, "key-in-response"); return; }
      if (out.length > 0 && !this.res.write(out)) {
        // While paused, the call waits on the client alone: the upstream may already have sent its last bytes and closed
        // (its paused response then never emits `end`), so delivery is timed until it drains.
        resp.pause();
        this.watchDelivery(() => this.fail(504, "idle-timeout"));
        // Pre-review (b2-i-b r2): after a pipelined CONNECT, Node's upgrade path removes the listener that turns the
        // socket's `drain` into the response's, so the call waits on both; whichever comes first resumes it, and a
        // resume that is early only pauses again on the next write.
        const sock = this.req.socket;
        let resumed = false;
        const drained = (): void => {
          if (resumed) return; // Node may emit both in one tick; the first one resumes (pre-review nit).
          resumed = true;
          this.res.removeListener("drain", drained);
          sock.removeListener("drain", drained);
          if (this.closed) return;
          this.stopDelivery();
          resp.resume();
        };
        this.res.once("drain", drained);
        sock.once("drain", drained);
      }
    }));
    resp.on("end", () => this.guard(() => {
      if (this.closed) return;
      // Codex PR366-r2 (M2): the upstream is done and released, but the slot waits for the response's `close`; the last
      // bytes may still be queued behind a client that stopped reading, so delivery is timed until then (design note
      // "Delivery is timed by delivery", Codex PR369-r2: never by the socket's idle timer, which inbound bytes refresh).
      // The scan's tail is taken before `close()`, so a throw from it still fails the call through `guard` (pre-review L1).
      const last = scan.end();
      this.close();
      this.res.end(last);
      if (this.resOpen) this.watchDelivery(() => { this.decide("deny", "idle-timeout"); this.cut(); });
    }));
  }
}

/**
 * The model route listener (decision 5).
 *
 * Design note "The route reads its options once" (Codex PR369-r3): every option is read once, here, into a frozen
 * copy that the route owns; the caller's object is never read again. The key the upstream is sent and the key both
 * response scans look for are therefore the same value by construction, whatever later happens to the caller's object
 * (a changed property, a getter that answers differently on each read).
 */
/**
 * The model route's server. Design note "Closed means released" (Codex PR375-r3): `whenIdle()` resolves once no call
 * holds the in-flight slot, that is once every call's upstream request and client response have closed, so a caller
 * that closes the route waits for the route's own end, not for a socket flag.
 */
export type ModelServer = http.Server & { whenIdle(): Promise<void> };

export function modelServer(options: ModelRouteOptions): ModelServer {
  const o: Readonly<ModelRouteOptions> = Object.freeze({
    runId: String(options.runId),
    token: String(options.token),
    modelKey: String(options.modelKey),
    log: options.log,
    lookup: options.lookup,
    modelRequest: options.modelRequest,
    connectTimeoutMs: options.connectTimeoutMs,
    idleTimeoutMs: options.idleTimeoutMs,
  });
  // A key the scan cannot match in every echo (or none) is a misconfiguration, refused before anything listens.
  if (!isModelKey(o.modelKey)) throw new Error("modelServer: the model key must be letters, digits, - and _");
  let inflight = 0;
  let idleWaiters: (() => void)[] = [];
  const whenIdle = (): Promise<void> => (inflight === 0 ? Promise.resolve() : new Promise<void>((r) => { idleWaiters.push(r); }));
  const c: Ctx = {
    o,
    hosts: new HostLookup(o.lookup ?? systemLookup),
    open: o.modelRequest ?? defaultModelRequest,
    connectMs: o.connectTimeoutMs ?? MODEL_CONNECT_MS,
    idleMs: o.idleTimeoutMs ?? MODEL_IDLE_MS,
    left: new WeakSet<net.Socket>(),
  };
  // Design note "A refusal waits its turn" (Codex PR370-r1, low): Node can emit `connect` for a CONNECT pipelined behind
  // a model POST on the same socket. Its raw 404 must not cut into that response, so each socket counts its open
  // responses, and the refusal is written only once the last one has finished (or at once when none is open).
  const sockets = new WeakMap<net.Socket, { open: number; refuse: (() => void) | null }>();
  const track = (req: http.IncomingMessage, res: http.ServerResponse): void => {
    let st = sockets.get(req.socket);
    if (st === undefined) { st = { open: 0, refuse: null }; sockets.set(req.socket, st); }
    const s = st;
    s.open += 1;
    let counted = true;
    const done = (): void => {
      if (!counted) return;
      counted = false;
      s.open -= 1;
      if (s.open === 0 && s.refuse !== null) { const r = s.refuse; s.refuse = null; r(); }
    };
    res.once("finish", done);
    res.once("close", done);
  };
  const prefix = "/anthropic/";
  // Design note "Every answer on the port is the route's" (Codex PR372-r2): Node answers some requests itself, outside the
  // request handler (a 417 for an `Expect` it does not know, a 400/408/431 for a request it cannot parse). Such an answer
  // skips the route's log line and its delivery timer. So the route takes every one of those events: an unknown `Expect`
  // is refused like any other request (logged, timed by delivery), and a request Node cannot parse is logged and its
  // socket destroyed, as Node itself would.
  const refuse = (req: http.IncomingMessage, res: http.ServerResponse, status: number, reason: string): void => {
    o.log({ runId: o.runId, host: MODEL_HOST, port: 443, decision: "deny", reason });
    res.writeHead(status, { "content-type": "text/plain", connection: "close" });
    res.end();
    req.resume();
    // Design note "Every refusal is timed by delivery" (Codex PR372-r1): a refusal holds no slot, but it can queue
    // behind an answer the client has stopped reading, and `connection: close` only takes effect once it is written.
    // So it is timed like every other delivery: no progress on the socket in one idle period destroys the socket.
    // A refusal queued behind an earlier answer (pipelined) is timed from when Node binds it to the socket: until
    // then the earlier answer is the one being delivered, and its own timers bound the wait.
    if (res.socket === null) res.once("socket", () => timeRefusal(req, res));
    else timeRefusal(req, res);
  };
  const timeRefusal = (req: http.IncomingMessage, res: http.ServerResponse): void => {
    const sock = req.socket;
    const progress = (): number => sock.bytesWritten - sock.writableLength;
    let seen = progress();
    let timer: ReturnType<typeof setTimeout> | null = null;
    const check = (): void => {
      const now = progress();
      if (!Number.isFinite(now) || now === seen) { timer = null; res.destroy(); sock.destroy(); return; }
      seen = now;
      timer = setTimeout(check, c.idleMs);
      timer.unref();
    };
    if (!sock.destroyed) {
      timer = setTimeout(check, c.idleMs);
      timer.unref();
      sock.once("close", () => { if (timer !== null) clearTimeout(timer); timer = null; });
    }
  };
  // Design note "Node writes no answer of its own" (Codex PR372-r3): Node's own answers come from its settings as well as
  // its events. Each setting that makes Node answer by itself is turned off here, so every request reaches the route's
  // handler (or `checkExpectation`, `connect`, `clientError` below): `requireHostHeader` (Node's 400 for an HTTP/1.1
  // request with no Host; the route never reads Host, it dials the fixed model host); `maxRequestsPerSocket` (Node's 503
  // once a socket passes it) is left at its default 0, no limit, and the test pins that.
  // Design note "Every timer on the port is the route's" (pre-review of the replacement): Node's own request timers are
  // the route's too. `requestTimeout` (Node's 300 s on the whole request, which would cut a body that is still moving)
  // is off: a call's body is bounded by its own idle timer, a refusal's by its delivery timer. The head (before any
  // handler runs) is bounded by `headersTimeout` set to the route's idle limit, checked every tenth of it, so a head
  // that has not arrived within about 1.1 idle periods is refused through `clientError` (`deny bad-request`).
  const server = http.createServer({
    requireHostHeader: false,
    requestTimeout: 0,
    headersTimeout: c.idleMs,
    connectionsCheckingInterval: Math.max(1, Math.floor(c.idleMs / 10)),
  }, (req, res) => {
    track(req, res);
    const deny = (status: number, reason: string): void => refuse(req, res, status, reason);
    try {
      // Design note "A call is served only on a response bound to its socket" (Codex PR371-r3): Node queues a pipelined
      // request's response without a socket until every earlier response on the connection has finished, and defers
      // everything set on it (`setTimeout`, `destroy()`) until then. A call that held the slot on such a response would
      // be timed by nothing. So a request whose response has no socket is refused before it can take the slot: the
      // refusal holds no slot, and is delivered (then the connection closed, or cut by its own delivery timer) after the earlier answer,
      // which keeps its own timers. The SDK clients never pipeline.
      if (res.socket === null) { deny(400, "pipelined"); return; }
      const url = req.url ?? "";
      const q = url.indexOf("?");
      const path = q === -1 ? url : url.slice(0, q);
      const query = q === -1 ? "" : url.slice(q);
      if (!path.startsWith(prefix)) { deny(404, "path"); return; }
      const rest = path.slice(prefix.length);
      const slash = rest.indexOf("/");
      if (slash <= 0 || !sameToken(rest.slice(0, slash), o.token)) { deny(403, "token"); return; }
      const apiPath = rest.slice(slash);
      if (req.method !== "POST" || !MODEL_PATHS.has(apiPath) || !MODEL_QUERIES.has(query)) { deny(404, "path"); return; }
      const declared = req.headers["content-length"];
      if (declared !== undefined && !(/^[0-9]{1,10}$/.test(declared) && Number(declared) <= MAX_MODEL_BODY)) { deny(413, "too-large"); return; }
      if (inflight >= MAX_MODEL_INFLIGHT) { deny(429, "busy"); return; }
      inflight += 1;
      // Each call's release runs once, whoever calls it (its close(), or the catch below if the constructor throws).
      let held = true;
      const release = (): void => {
        if (!held) return;
        held = false;
        inflight -= 1;
        if (inflight === 0) { const w = idleWaiters; idleWaiters = []; for (const r of w) r(); }
      };
      try {
        new ModelCall(c, release, req, res, apiPath + query, declared === undefined ? null : Number(declared));
      } catch (e) {
        release();
        throw e;
      }
    } catch {
      if (!res.headersSent) deny(500, "internal");
    }
  });
  // Codex PR372-r2: an `Expect` other than `100-continue` would get Node's own 417; the route refuses it instead.
  server.on("checkExpectation", (req: http.IncomingMessage, res: http.ServerResponse) => {
    track(req, res);
    try {
      refuse(req, res, 417, "expectation");
    } catch {
      res.destroy();
    }
  });
  // A request Node cannot parse (or whose head times out) would get Node's own 400/408/431 and a destroyed socket. The
  // route logs it and destroys the socket the same way; any other socket error (a reset, EPIPE) is not a refusal and is not logged.
  server.on("clientError", (err: NodeJS.ErrnoException, sock: net.Socket) => {
    // Only a request Node refused is logged (a parse error or a head that timed out); a socket error is not a refusal.
    const refused = typeof err.code === "string" && (err.code.startsWith("HPE_") || err.code === "ERR_HTTP_REQUEST_TIMEOUT");
    if (refused && !sock.destroyed) {
      o.log({ runId: o.runId, host: MODEL_HOST, port: 443, decision: "deny", reason: "bad-request" });
      // Never into an answer still being sent on this socket (Node writes its own 400 only when none is).
      const st = sockets.get(sock);
      if (sock.writable && (st === undefined || st.open === 0)) sock.write("HTTP/1.1 400 Bad Request\r\ncontent-length: 0\r\nconnection: close\r\n\r\n");
    }
    sock.destroy();
  });
  // Codex PR369-r3 (low): Node hands CONNECT to its own event, never to the request handler; it is a path refusal too.
  server.on("connect", (_req: http.IncomingMessage, sock: net.Socket) => {
    o.log({ runId: o.runId, host: MODEL_HOST, port: 443, decision: "deny", reason: "path" });
    sock.on("error", () => sock.destroy());
    // Pre-review (b2-i-b r2): read and discard whatever follows the CONNECT, so no unread bytes are left when the socket
    // is closed (unread bytes make the close an RST that drops the tail of the response the refusal waited for).
    sock.resume();
    // Design note "A client that leaves is seen after CONNECT too" (Codex PR370-r2): Node removes its own `end` handler
    // when it hands the socket to `connect`, and that handler is what turns a client's FIN into the abort a call
    // watches for. Without it a call still waiting on the lookup would open the upstream for a client that left. A FIN
    // here is the client leaving, exactly as on a plain socket, so the socket is destroyed and every call on it closes.
    // Design note "Gone is checked, not only heard": the mark is set before the destroy, so a call that checks its client
    // between the FIN and the socket's `close` sees it as gone.
    sock.once("end", () => { c.left.add(sock); sock.destroy(); });
    const refuse = (): void => {
      if (sock.destroyed) return;
      // Destroyed once written: a half-open client that never closes its side must not keep the socket (pre-review).
      sock.end("HTTP/1.1 404 Not Found\r\ncontent-type: text/plain\r\ncontent-length: 0\r\nconnection: close\r\n\r\n", () => sock.destroy());
      setTimeout(() => sock.destroy(), 1000).unref();
    };
    // An open response on this socket is bounded by its own call's connect and idle timers, so the wait always ends.
    const st = sockets.get(sock);
    if (st !== undefined && st.open > 0) st.refuse = refuse;
    else refuse();
  });
  return Object.assign(server, { whenIdle });
}
