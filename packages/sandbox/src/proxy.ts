// M3.1-b (docs/modules/M3.1.md, decisions 3 and 5): the per-run egress proxy. Two listeners:
// - CONNECT on PROXY_PORT: HTTPS tunnels to an exact host from the run's allow-list on 443 only, with the run's token in
//   `Proxy-Authorization`, resolved by the proxy, every address checked (egressDecision), dialled at a checked address.
// - The model route on MODEL_PORT (part b2, not in this file yet): `POST /anthropic/<token>/v1/messages` and `.../v1/messages/count_tokens` only, sent
//   to https://api.anthropic.com with an allow-listed set of the sandbox's headers and the key from the proxy's file.
// Timeouts: 10 s to connect (lookup included), 30 s idle. Nothing is retried. Each decision is logged as
// `{runId, host, port, decision, reason}`: never a header, a token, a key or a body.
import { timingSafeEqual } from "node:crypto";
import dns from "node:dns";
import http from "node:http";
import net from "node:net";
import { performance } from "node:perf_hooks";
import { CLIENT_HELLO_MAX_RECORD, clientHelloName } from "./client-hello.js";
import { canonicalHost, egressDecision } from "./egress.js";
import { MODEL_KEY_SHAPE } from "./model-check.js";
import { HOST } from "./schema.js";
/** The catalogue's host-name rule (schema.ts), copied once from its frozen export; validation reads only this copy. */
const CATALOGUE_HOST = new RegExp(HOST.source);

export const CONNECT_TIMEOUT_MS = 10_000;
export const IDLE_TIMEOUT_MS = 30_000;
export type ProxyLog = { runId: string; host: string; port: number; decision: "allow" | "deny"; reason: string };
export interface ProxyOptions {
  runId: string;
  /** The per-run proxy token (32 random bytes, base64url; made by the launcher). */
  token: string;
  /** The run's allow-list of exact host names (canonical, from the catalogue). */
  hosts: readonly string[];
  /** The model API key, read by the caller from the per-run key file. */
  modelKey: string;
  log: (entry: ProxyLog) => void;
  /** Tests only: resolve a name (default: the system resolver, every address). */
  lookup?: (host: string) => Promise<string[]>;
  /** Tests only: open the TCP connection to a checked address (default: net.connect). */
  dial?: (address: string, port: number) => net.Socket;
  connectTimeoutMs?: number;
  idleTimeoutMs?: number;
}

/** Constant-time comparison of a presented token with the run's token. */
function sameToken(presented: string, token: string): boolean {
  const a = Buffer.from(presented, "utf8");
  const b = Buffer.from(token, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

/** `Proxy-Authorization: Basic base64("run:<token>")`, exactly; anything else is not the run's token. */
function connectAuthorised(header: string | string[] | undefined, token: string): boolean {
  if (typeof header !== "string") return false;
  const m = /^Basic ([A-Za-z0-9+/]+={0,2})$/.exec(header);
  if (m === null) return false;
  const raw = Buffer.from(m[1] as string, "base64");
  // Codex PR362-r2 (low): the credential must be the canonical base64 spelling (padding included); Node's decoder also
  // accepts other spellings of the same bytes, which the contract refuses with 407.
  if (raw.toString("base64") !== m[1]) return false;
  const decoded = raw.toString("utf8");
  return decoded.startsWith("run:") && sameToken(decoded.slice(4), token);
}

const systemLookup = async (host: string): Promise<string[]> =>
  (await dns.promises.lookup(host, { all: true, verbatim: true })).map((a) => a.address);

/** Reply on a raw client socket and end it (CONNECT refusals). Returns the backstop timer that destroys it. */
function refuse(socket: net.Socket, status: number, text: string, extra = ""): NodeJS.Timeout | null {
  if (socket.destroyed) return null;
  socket.end(`HTTP/1.1 ${status} ${text}\r\n${extra}Content-Length: 0\r\nConnection: close\r\n\r\n`);
  // Pre-review: the server's sockets allow half-open, so a client that never closes would keep a refused socket open.
  return setTimeout(() => socket.destroy(), 1000).unref();
}

/**
 * One direction of a tunnel. Each chunk is written in slices of at most 64 KiB, one at a time (the next only after the
 * previous write has completed, so Node never merges them into one writev), with `from` paused meanwhile: each
 * completed slice is progress that resets the receiving socket's idle timer, and at most one chunk is held per
 * direction. The relay never ends `to`; `whenIdle` runs a callback once nothing is held (at once if nothing is).
 */
const RELAY_SLICE = 64 * 1024;
class Relay {
  private held = 0;
  private stopped = false;
  private idle: (() => void) | null = null;
  /**
   * `onThrow` is the attempt's `internal()`: a throw on a relay path closes that attempt only (pre-review b1b).
   * `onProgress` runs whenever what this relay holds changes, a slice completes or the relay stops; the attempt's one stall timer
   * (design note "A tunnel is idle only when both directions are", Codex PR364-r1) is re-armed from it.
   */
  constructor(private readonly from: net.Socket, private readonly to: net.Socket, private readonly onThrow: () => void, private readonly onProgress: () => void) {
    from.on("data", (d: Buffer) => this.guard(() => this.send(d)));
  }
  /** Whether a chunk is waiting to be written (a stopped relay holds nothing). */
  holding(): boolean { return this.held > 0 && !this.stopped; }
  private guard(f: () => void): void {
    try { f(); } catch { this.onThrow(); }
  }
  /** This direction is over (its receiver has gone): nothing more is written, and what `from` sends is discarded. */
  stop(): void {
    this.stopped = true;
    this.idle = null;
    this.from.resume();
    this.onProgress();
  }
  /** Whether this direction still carries data (not stopped). */
  live(): boolean { return !this.stopped; }
  send(d: Buffer): void {
    if (d.length === 0 || this.stopped) return;
    this.held += 1;
    this.from.pause();
    this.onProgress();
    const next = (i: number): void => {
      // A destroyed receiver leaves the chunk held; the attempt ends on that socket's close or error, stopping this relay.
      if (this.to.destroyed || this.stopped) return;
      if (i >= d.length) {
        this.held -= 1;
        this.onProgress(); // the chunk is written (also the progress of its last slice)
        if (this.held === 0) {
          this.from.resume();
          const cb = this.idle;
          this.idle = null;
          cb?.();
        }
        return;
      }
      if (i > 0) this.onProgress(); // a completed slice is progress
      this.to.write(d.subarray(i, i + RELAY_SLICE), (err) => { if (!err) this.guard(() => next(i + RELAY_SLICE)); });
    };
    next(0);
  }
  whenIdle(cb: () => void): void {
    if (this.stopped) return;
    if (this.held === 0) this.guard(cb);
    else this.idle = () => this.guard(cb);
  }
}

type State = "checking" | "resolving" | "dialling" | "awaiting-hello" | "relaying" | "draining" | "done";
type Event =
  | { t: "lookup-ok"; addresses: string[] } | { t: "lookup-failed" } | { t: "connect-timeout" }
  | { t: "up-connect" } | { t: "up-end" } | { t: "up-close"; hadError: boolean } | { t: "up-error" }
  | { t: "client-data"; d: Buffer } | { t: "client-end" } | { t: "client-finish" } | { t: "drain-backstop" } | { t: "client-close" } | { t: "client-error" } | { t: "idle" } | { t: "stall" };

/**
 * Design note "One attempt, one state machine" (DEVOS-289 b1b, after PR362-r3): one CONNECT is one `Attempt`. It owns
 * its client, its upstream (from the moment `dial` returns), every timer and its one decision line. Every event goes
 * through `on(event)`, which reads the state; entering `done` destroys everything the attempt owns, so no socket, timer
 * or listener outlives it and no path can write a second line or none.
 * States: checking → resolving → dialling → awaiting-hello → relaying → draining → done.
 */
class Attempt {
  private state: State = "checking";
  private upstream: net.Socket | null = null;
  private decided = false;
  private connectTimer: NodeJS.Timeout | null = null;
  /** Design note "A deadline is checked, not only timed": the monotonic end of the lookup-and-connect budget. */
  private deadline = Infinity;
  private refuseTimer: NodeJS.Timeout | null = null;
  private drainTimer: NodeJS.Timeout | null = null;
  private stallTimer: NodeJS.Timeout | null = null;
  private clientGone = false;
  /** Draining, and the whole response and FIN are in the client's kernel buffer (`client-finish`). */
  private clientFlushed = false;
  private first: Buffer;
  private toUp: Relay | null = null;
  private toClient: Relay | null = null;
  private readonly name: string;
  private readonly logHost: string;

  constructor(
    private readonly o: Required<Pick<ProxyOptions, "runId" | "hosts" | "log">> & { lookup: (h: string) => Promise<string[]>; dial: (a: string, p: number) => net.Socket; connectMs: number; idleMs: number },
    private readonly client: net.Socket,
    private readonly host: string,
    private readonly port: number,
    head: Buffer,
  ) {
    this.first = head;
    // Codex PR360-r1 (low): a refused name is never logged as sent (it could carry a token); only a listed name is.
    const ch = canonicalHost(host);
    this.logHost = ch !== null && o.hosts.includes(ch) ? ch : "(unlisted)";
    this.name = ch ?? "";
    client.on("data", (d: Buffer) => this.on({ t: "client-data", d }));
    client.on("end", () => this.on({ t: "client-end" }));
    client.on("finish", () => this.on({ t: "client-finish" }));
    client.on("close", () => this.on({ t: "client-close" }));
    client.on("error", () => this.on({ t: "client-error" }));
  }

  /** The attempt's only decision line; a second call does nothing. */
  private decide(decision: "allow" | "deny", reason: string): void {
    if (this.decided) return;
    this.decided = true;
    this.o.log({ runId: this.o.runId, host: this.logHost, port: this.port, decision, reason });
  }

  /** Refuse with an HTTP reply (before the 200) and end the attempt. */
  private refuse(status: number, text: string, reason: string, extra = ""): void {
    this.decide("deny", reason);
    this.refuseTimer = refuse(this.client, status, text, extra);
    this.finish(false);
  }

  /** Enter `done`: everything the attempt owns is released. `destroyClient` is false only after a refusal reply. */
  private finish(destroyClient = true): void {
    if (this.state === "done") return;
    // An attempt that ends without a decision: before the 200 the client left; after it, the ClientHello never passed.
    this.decide("deny", this.state === "checking" || this.state === "resolving" || this.state === "dialling" ? "client-closed" : "sni");
    this.state = "done";
    if (this.connectTimer !== null) clearTimeout(this.connectTimer);
    this.connectTimer = null;
    if (this.drainTimer !== null) clearTimeout(this.drainTimer);
    this.drainTimer = null;
    this.first = Buffer.alloc(0);
    this.toUp?.stop();
    this.toClient?.stop();
    if (this.stallTimer !== null) clearTimeout(this.stallTimer);
    this.stallTimer = null;
    if (this.upstream !== null) {
      this.upstream.destroy();
    }
    if (destroyClient) this.client.destroy();
  }

  /** Called once by the server: the token, then the name and port with no lookup (an unlisted name is never resolved). */
  gate(authorization: string | string[] | undefined, token: string): void {
    try {
      if (!connectAuthorised(authorization, token)) {
        this.refuse(407, "Proxy Authentication Required", "token", 'Proxy-Authenticate: Basic realm="devos"\r\n');
        return;
      }
      const pre = egressDecision(this.host, this.port, this.o.hosts, []);
      if (!pre.allow && pre.reason !== "no-address") { this.refuse(403, "Forbidden", pre.reason); return; }
      // Codex PR364-r1: the server's `head` is bounded before any lookup, like every later byte before the 200.
      this.held();
      if (this.state === "done") return;
      this.start();
    } catch {
      this.internal();
    }
  }

  /**
   * Resolve within the connect timeout; the result comes back as an event. The timeout is the attempt's own timer
   * (cleared when it ends; pre-review b1b). A system lookup itself cannot be cancelled: a late answer is ignored, and
   * the cap on concurrent tunnels that bounds stalled lookups is M3.1-c's (DEVOS-289 checklist).
   */
  private start(): void {
    this.state = "resolving";
    // Codex PR364-r2/r3, design note "A deadline is checked, not only timed": one deadline for the lookup and the dial
    // together, taken once here from the monotonic clock. Every step that would start work checks it (`overdue()`), so
    // the order in which a ready answer and an overdue timer run cannot matter; the timer only makes sure a check runs.
    this.deadline = performance.now() + this.o.connectMs;
    this.connectTimer = setTimeout(() => this.on({ t: "connect-timeout" }), this.o.connectMs);
    this.o.lookup(this.name).then(
      (addresses) => this.on({ t: "lookup-ok", addresses }),
      () => this.on({ t: "lookup-failed" }),
    ).catch(() => this.internal());
  }

  /** Whether the lookup-and-connect deadline has passed (checked before each step that would start work). */
  private overdue(): boolean {
    return performance.now() >= this.deadline;
  }

  /** An unexpected throw closes this attempt only, never the process. */
  internal(): void {
    this.decide("deny", "internal");
    this.finish();
  }

  on(e: Event): void {
    try {
      this.step(e);
    } catch {
      this.internal();
    }
  }

  private step(e: Event): void {
    const s = this.state;
    if (s === "done") {
      if (e.t === "client-close" && this.refuseTimer !== null) clearTimeout(this.refuseTimer);
      return;
    }
    // Codex PR364-r2: while draining, the client's close can come (after both FINs) while its last upload chunk is
    // still being written upstream; that upload and the half-close are delivered first, then the upstream's close, a
    // stall or the backstop ends the attempt.
    if (e.t === "client-close" && s === "draining" && this.toUp?.holding()) {
      this.clientGone = true;
      const up = this.upstream as net.Socket;
      this.toUp.whenIdle(() => { if (!up.destroyed) up.end(); });
      return;
    }
    // Otherwise a client that goes away ends the attempt in every state; while draining, its close is the normal end.
    if (e.t === "client-close" || e.t === "client-error") { this.finish(); return; }
    switch (e.t) {
      case "lookup-ok": {
        if (s !== "resolving") return;
        const d = egressDecision(this.host, this.port, this.o.hosts, e.addresses);
        if (!d.allow) { this.refuse(403, "Forbidden", d.reason); return; }
        // A ready answer can run before an overdue timer (a delayed event loop): past the deadline it dials nothing.
        // Checked on the line before the dial (Codex PR365-r1, low), after the address check.
        if (this.overdue()) { this.refuse(502, "Bad Gateway", "lookup-timeout"); return; }
        this.state = "dialling";
        // Decision 3: dial the address that was checked, so a second lookup cannot rebind the name. The upstream is
        // owned from this line: every listener is attached before it can emit anything.
        const up = this.o.dial(e.addresses[0] as string, this.port);
        this.upstream = up;
        up.on("connect", () => this.on({ t: "up-connect" }));
        up.on("end", () => this.on({ t: "up-end" }));
        up.on("close", (hadError: boolean) => this.on({ t: "up-close", hadError }));
        up.on("error", () => this.on({ t: "up-error" }));
        return;
      }
      case "lookup-failed":
        if (s === "resolving") this.refuse(502, "Bad Gateway", "lookup-failed");
        return;
      case "connect-timeout":
        // The one deadline of `start()`: the dial has no timer of its own. Reached while resolving, it is logged as a
        // lookup timeout (pre-review b1b, low); while dialling, as a connect timeout.
        if (s === "resolving") this.refuse(502, "Bad Gateway", "lookup-timeout");
        else if (s === "dialling") this.refuse(502, "Bad Gateway", "connect-timeout");
        return;
      case "up-error":
        if (s === "dialling") this.refuse(502, "Bad Gateway", "connect-failed");
        // Pre-review b1b (medium): once the upstream has ended cleanly, an error writing to it (the client still
        // sending after the server finished) ends only the client-to-upstream direction; the response keeps draining.
        else if (s === "draining" && !this.clientGone) this.toUp?.stop();
        else this.finish();
        return;
      case "up-connect": {
        if (s !== "dialling") return;
        // Likewise a connect that is reported after the deadline sends no 200.
        if (this.overdue()) { this.refuse(502, "Bad Gateway", "connect-timeout"); return; }
        if (this.connectTimer !== null) clearTimeout(this.connectTimer);
        this.connectTimer = null;
        this.state = "awaiting-hello";
        const up = this.upstream as net.Socket;
        // Idle timeout on both sides from here; Node resets a socket's timer on every read and every write dispatch,
        // so it measures inactivity, also while draining.
        for (const sock of [this.client, up]) sock.setTimeout(this.o.idleMs, () => this.on({ t: "idle" }));
        this.client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        this.held(); // bytes sent before the 200 (the server's `head` included) are checked and bounded like later ones
        return;
      }
      case "client-data":
        if (s === "relaying" || s === "draining") return; // the relay carries data
        // Before relaying, bytes are kept for the ClientHello check, at most one whole record plus its header; a
        // ClientHello is refused by its declared length long before that, so this bound only stops a client that
        // sends early, before the 200.
        this.first = Buffer.concat([this.first, e.d]);
        this.held();
        return;
      case "client-end":
        // Pass the half-close on, after what the client sent has been written; also while draining (Codex PR364-r1),
        // unless the upload has stopped because the upstream has gone.
        if (s === "relaying" || s === "draining") {
          const up = this.upstream as net.Socket;
          if (this.toUp?.live()) this.toUp.whenIdle(() => { if (!up.destroyed) up.end(); });
          return;
        }
        this.finish(); // a client that leaves before relaying ends the attempt at once
        return;
      case "up-end":
        if (s === "relaying") {
          // Codex PR362-r1/r3: a clean upstream close ends the client gracefully; bytes still queued are flushed, and
          // the client's idle timer (reset on write progress) bounds a client that stops reading.
          this.state = "draining";
          // The upstream has nothing more to send, so its idle timer stops; the client's measures the drain.
          this.upstream?.setTimeout(0);
          // Pre-review b1b (low): the backstop of 10 idle periods starts here, not at `finish`, so a client that never
          // reads but keeps sending (discarded once the upload is stopped, yet resetting its idle timer) is still bounded.
          this.drainTimer = setTimeout(() => this.on({ t: "drain-backstop" }), this.o.idleMs * 10);
          this.toClient?.whenIdle(() => { if (!this.client.destroyed) this.client.end(); });
          return;
        }
        if (s === "awaiting-hello") this.finish();
        return;
      case "up-close":
        // Pre-review b1b (nit): an upstream that closes without an error before connecting is a failed connect too.
        if (s === "dialling") { this.refuse(502, "Bad Gateway", "connect-failed"); return; }
        if (s === "draining" && this.clientGone) { this.finish(); return; } // nothing is left to deliver either way
        if (s === "draining") { this.toUp?.stop(); return; } // the client's own close (or the backstop) ends the attempt
        if (s === "relaying" && !e.hadError) return; // the end event has moved the attempt on
        this.finish();
        return;
      case "client-finish":
        // Draining, and every byte and the FIN are now in the kernel, which delivers them as the client reads; the
        // proxy can no longer see that progress, and destroying the socket would discard them. So the idle timers stop
        // and the backstop of 10 idle periods (started on entering draining) bounds a client that never reads or
        // closes; its own close ends the attempt.
        if (s !== "draining") return;
        this.client.setTimeout(0);
        // Codex PR365-r1 (medium): the upstream may still take uploads, so it keeps an idle timer (reset by every upload
        // write); when it fires, the upload stops and the upstream is released, and the client is left to its own close
        // or the backstop like any flushed client. So an upstream is never held past one idle period with nothing moving.
        this.clientFlushed = true;
        this.upstream?.setTimeout(this.o.idleMs);
        return;
      case "stall":
        // Pre-review r2 (medium): while draining, an upload the ended upstream no longer takes stops only the upload and
        // releases the upstream; the response may still be in the client's kernel buffer, so the client is left to its
        // own close, its idle timer and the drain backstop, like any draining client. Otherwise a stall is idle.
        if (s === "draining" && !this.toClient?.holding() && !this.clientGone) {
          this.toUp?.stop();
          this.upstream?.destroy();
          return;
        }
        this.finish();
        return;
      case "idle":
        if (s === "draining" && this.clientFlushed && !this.clientGone) {
          this.toUp?.stop();
          this.upstream?.destroy();
          return;
        }
        this.finish();
        return;
      case "drain-backstop":
        this.finish();
        return;
    }
  }

  /**
   * The bytes held before relaying: once the 200 is sent, a complete first record decides (early data after it
   * included); in any state, more than one whole record plus its header is `deny sni`.
   */
  private held(): void {
    if (this.state === "awaiting-hello" && this.first.length > 0) this.check();
    if (this.state !== "relaying" && this.state !== "done" && this.first.length > 5 + CLIENT_HELLO_MAX_RECORD) {
      this.decide("deny", "sni");
      this.finish();
    }
  }

  /**
   * Design note "A tunnel is idle only when both directions are" (Codex PR364-r1, pre-review r2). One stall timer per
   * attempt: armed while either relay holds a chunk, re-armed on any progress in either direction, so a held chunk
   * cuts the tunnel only when nothing has moved either way for one idle period. It covers what the sockets' own idle
   * timers cannot see (a socket's timer is reset by its other direction, and both are off once the client's FIN is in
   * the kernel), without cutting a full-duplex tunnel whose other direction is still moving.
   */
  private progress(): void {
    if (this.stallTimer !== null) clearTimeout(this.stallTimer);
    this.stallTimer = null;
    if (this.state === "done" || !(this.toUp?.holding() || this.toClient?.holding())) return;
    this.stallTimer = setTimeout(() => this.on({ t: "stall" }), this.o.idleMs);
  }

  /** Codex PR360-r1: nothing is relayed until the ClientHello names exactly the CONNECT host (`clientHelloName`, b1a). */
  private check(): void {
    const sni = clientHelloName(this.first);
    if (sni === "more") return;
    if (sni === null || canonicalHost(sni.name) !== this.name) { this.decide("deny", "sni"); this.finish(); return; }
    this.decide("allow", "listed");
    this.state = "relaying";
    const up = this.upstream as net.Socket;
    const first = this.first;
    this.first = Buffer.alloc(0);
    // The whole buffer is relayed, so bytes after the first record (TLS 1.3 early data) go with it. The ends are passed
    // on by the state machine, not by the relays.
    this.toUp = new Relay(this.client, up, () => this.internal(), () => this.progress());
    this.toClient = new Relay(up, this.client, () => this.internal(), () => this.progress());
    this.toUp.send(first);
  }
}

/**
 * The default dial. Half-open is allowed (pre-review b1b, medium): an upstream's FIN is passed on to the client by the
 * attempt, instead of Node ending the proxy's write side by itself while the client may still be sending.
 */
export function defaultDial(address: string, port: number): net.Socket {
  return net.connect({ host: address, port, allowHalfOpen: true });
}

/** The CONNECT listener (decision 3). */
export function connectServer(o: ProxyOptions): http.Server {
  const opts = {
    runId: o.runId, hosts: o.hosts, log: o.log,
    lookup: o.lookup ?? systemLookup,
    dial: o.dial ?? defaultDial,
    connectMs: o.connectTimeoutMs ?? CONNECT_TIMEOUT_MS,
    idleMs: o.idleTimeoutMs ?? IDLE_TIMEOUT_MS,
  };
  const server = http.createServer((_req, res) => {
    // Only CONNECT is served here; a plain HTTP request through the proxy is refused.
    res.writeHead(405, { connection: "close", "content-length": "0" }).end();
  });
  server.on("connect", (req: http.IncomingMessage, client: net.Socket, head: Buffer) => {
    const target = req.url ?? "";
    const colon = target.lastIndexOf(":");
    const host = colon > 0 ? target.slice(0, colon) : target;
    const portText = colon > 0 ? target.slice(colon + 1) : "";
    const port = /^[0-9]{1,5}$/.test(portText) ? Number(portText) : -1;
    new Attempt(opts, client, host, port, head).gate(req.headers["proxy-authorization"], o.token);
  });
  return server;
}
/** Pre-review: the container's settings, checked before anything listens. Returns the reason for a bad value. */
export interface ProxyConfig { runId: string; token: string; hosts: string[]; modelKey: string }
const UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const TOKEN_SHAPE = /^[A-Za-z0-9_-]{43}$/;
export function proxyConfig(env: Record<string, string | undefined>, readKey: () => string): ProxyConfig | { error: string } {
  const runId = env.DEVOS_RUN_ID ?? "";
  const token = env.DEVOS_PROXY_TOKEN ?? "";
  if (!UUID_SHAPE.test(runId)) return { error: "run id" };
  if (!TOKEN_SHAPE.test(token)) return { error: "token" };
  // Codex PR362-r2 (low): the list is exact catalogue host names, comma-separated, with no empty entry (an empty list is
  // an empty variable); a malformed name such as `bad..example` or an IP literal fails before anything listens.
  const hostText = env.DEVOS_EGRESS_HOSTS ?? "";
  const hosts = hostText === "" ? [] : hostText.split(",");
  if (hosts.some((h) => !CATALOGUE_HOST.test(h) || /^[0-9.]+$/.test(h) || canonicalHost(h) !== h)) return { error: "hosts" };
  let modelKey: string;
  try {
    modelKey = readKey().trim();
  } catch {
    return { error: "key file unreadable" };
  }
  // Letters, digits, - and _ only (Codex PR367-r1): a valid header value that JSON and SSE never escape, so the model
  // route's key scan matches every echo of it.
  if (!MODEL_KEY_SHAPE.test(modelKey)) return { error: "key file content" };
  return { runId, token, hosts, modelKey };
}
