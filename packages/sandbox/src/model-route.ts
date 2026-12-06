// M3.1-b2 (docs/modules/M3.1.md, decision 5): the per-run egress proxy's model route, on MODEL_PORT.
// `POST /anthropic/<token>/v1/messages` and `.../v1/messages/count_tokens` only, sent to https://api.anthropic.com
// with an allow-listed set of the sandbox's headers and the key from the proxy's file. Connect timeout 10 s (lookup
// included), then 30 s idle. Nothing is retried. Each decision is logged as `{runId, host, port, decision, reason}`:
// never a header, a token, a key or a body.
import { isUtf8 } from "node:buffer";
import { timingSafeEqual } from "node:crypto";
import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import type net from "node:net";
import { performance } from "node:perf_hooks";
import { isBlockedAddress } from "./egress.js";

/** The model body limit (a quarter of the API's 32 MB, so repeated bodies stay under half the proxy's 512 MB); larger is 413. */
export const MAX_MODEL_BODY = 8 * 2 ** 20;
export const MODEL_HOST = "api.anthropic.com";
/** Model requests in flight per proxy; more is 429 (each body may be 8 MiB plus its copies). */
export const MAX_MODEL_INFLIGHT = 1;
/** Codex PR360-r1: at most this many JSON values and this nesting depth, checked on the text before it is parsed. */
export const MAX_BODY_VALUES = 200_000;
export const MAX_BODY_DEPTH = 64;
const MODEL_CONNECT_MS = 10_000;
const MODEL_IDLE_MS = 30_000;
const MODEL_PATHS = new Set(["/v1/messages", "/v1/messages/count_tokens"]);
/** The Agent SDK calls `/v1/messages?beta=true`; that is the only query string forwarded. */
const MODEL_QUERIES = new Set(["", "?beta=true"]);
/** The sandbox's request headers forwarded; every other one (`x-api-key`, `authorization`, cookies, proxy headers) is dropped. */
const FORWARD_HEADERS = Object.freeze(["accept", "anthropic-beta", "anthropic-version", "content-type", "user-agent"] as const);
/** Response headers never passed back (hop-by-hop, proxy, cookies); plus any the upstream's `Connection` header names. */
const DROP_RESPONSE = new Set(["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "proxy-connection", "set-cookie", "te", "trailer", "transfer-encoding", "upgrade"]);
/** The body buffer's first size when no Content-Length was declared (it doubles as needed). */
const BODY_START = 64 * 1024;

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
  if (!Array.isArray(addrs) || addrs.length === 0) throw new Error("no-address");
  if (addrs.some((a) => typeof a !== "string" || isBlockedAddress(a))) throw new Error("internal-address");
  return addrs[0] as string;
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

/**
 * Goal 1: the model route must not become a way to reach hosts off the run's allow-list. A body asking the API to
 * fetch (server tools, MCP servers, URL sources) or read workspace files (`file_id`) is refused with 403. A tool is
 * allowed only when it is a client tool: no `type`, `custom`, or `bash_*`, `text_editor_*`, `computer_*`, `memory_*`.
 */
const CLIENT_TOOL_TYPE = /^(?:custom|bash_[0-9]+|text_editor_[0-9a-z_]+|computer_[0-9]+|memory_[0-9]+)$/;
function bodyShapeOk(t: string): boolean {
  let values = 0;
  let depth = 0;
  let inStr = false;
  for (let i = 0; i < t.length; i++) {
    const c = t.charCodeAt(i);
    if (inStr) {
      if (c === 0x5c) i++;
      else if (c === 0x22) inStr = false;
      continue;
    }
    if (c === 0x22) inStr = true;
    else if (c === 0x5b || c === 0x7b) { depth++; values++; if (depth > MAX_BODY_DEPTH) return false; }
    else if (c === 0x5d || c === 0x7d) depth--;
    else if (c === 0x2c || c === 0x3a) values++;
    if (values > MAX_BODY_VALUES) return false;
  }
  return true;
}
/** The value count and depth are bounded on the text, so the parsed graph (and re-serialising it) stays small. */
export function parseModelBody(body: string): { value: Record<string, unknown> } | { refusal: string } {
  if (!bodyShapeOk(body)) return { refusal: "body" };
  let v: unknown;
  try {
    v = JSON.parse(body);
  } catch {
    return { refusal: "body" };
  }
  if (typeof v !== "object" || v === null || Array.isArray(v)) return { refusal: "body" };
  return { value: v as Record<string, unknown> };
}
export function modelBodyRefusal(body: string): string | null {
  const p = parseModelBody(body);
  return "refusal" in p ? p.refusal : valueRefusal(p.value);
}
function valueRefusal(top: Record<string, unknown>): string | null {
  if ("mcp_servers" in top || "container" in top) return "server-side";
  if ("tools" in top) {
    if (!Array.isArray(top.tools)) return "body";
    for (const t of top.tools as unknown[]) {
      if (typeof t !== "object" || t === null || Array.isArray(t)) return "body";
      const type = (t as Record<string, unknown>).type;
      if (type !== undefined && !(typeof type === "string" && CLIENT_TOOL_TYPE.test(type))) return "server-tool";
    }
  }
  // Iterative walk (no recursion) over what the API reads (messages and system, not tool schemas or a tool call's own
  // input): no URL or file source, no file id.
  const stack: unknown[] = [top.messages, top.system];
  while (stack.length > 0) {
    const x = stack.pop();
    if (typeof x !== "object" || x === null) continue;
    if (Array.isArray(x)) { for (const y of x) stack.push(y); continue; }
    const o = x as Record<string, unknown>;
    if (o.type === "tool_use") continue; // its input is the sandbox's own tool arguments, never fetched by the API
    if ("file_id" in o) return "file";
    const src = o.source;
    if (typeof src === "object" && src !== null && !Array.isArray(src)) {
      const st = (src as Record<string, unknown>).type;
      if (st === "url" || st === "file") return "url-source";
    }
    for (const k of Object.keys(o)) stack.push(o[k]);
  }
  return null;
}
/** `anthropic-beta` values that turn on fetching or file access by the API are removed before forwarding. */
const REFUSED_BETAS = /^(?:mcp-client|files-api|web-fetch|web-search|code-execution)/;
function betaHeader(v: string): string | null {
  const kept = v.split(",").map((x) => x.trim()).filter((x) => x !== "" && !REFUSED_BETAS.test(x));
  return kept.length > 0 ? kept.join(",") : null;
}

/** The checked body to send upstream, or a refusal reason; each stage drops the one before it. */
function checkedBody(raw: Buffer): Buffer | string {
  if (!isUtf8(raw)) return "body"; // a replacement character would make the text, and what is sent, larger
  const parsed = parseModelBody(raw.toString("utf8"));
  if ("refusal" in parsed) return parsed.refusal;
  const refusal = valueRefusal(parsed.value);
  if (refusal !== null) return refusal;
  // What was checked is exactly what is sent: re-serialised from the parsed value, so a duplicate key cannot slip past.
  const b = Buffer.from(JSON.stringify(parsed.value), "utf8");
  return b.length > MAX_MODEL_BODY ? "too-large" : b;
}

/** Response headers to pass back: hop-by-hop, proxy and cookie headers, and those named by `Connection`, are dropped. */
function responseHeaders(h: http.IncomingHttpHeaders): Record<string, string | string[]> {
  const drop = new Set(DROP_RESPONSE);
  const named = h.connection;
  if (typeof named === "string") for (const n of named.split(",")) drop.add(n.trim().toLowerCase());
  const out: Record<string, string | string[]> = {};
  for (const [k, v] of Object.entries(h)) if (v !== undefined && !drop.has(k)) out[k] = v;
  return out;
}

/**
 * Design note "The key never crosses back" (Codex PR366-r3): the body passed back to the sandbox is scanned for the key.
 * The last `len(key) - 1` bytes seen are held back until the next chunk or the end, so a key split across chunks is
 * never partly emitted; `push` returns null on a match, and nothing at or after it is emitted.
 */
export class KeyScan {
  private tail: Buffer = Buffer.alloc(0);
  constructor(private readonly key: Buffer) {}
  push(d: Buffer): Buffer | null {
    const w = this.tail.length > 0 ? Buffer.concat([this.tail, d]) : d;
    if (w.indexOf(this.key) !== -1) return null;
    const keep = Math.min(w.length, Math.max(0, this.key.length - 1));
    this.tail = Buffer.from(w.subarray(w.length - keep)); // a copy, so a large chunk is not retained
    return w.subarray(0, w.length - keep);
  }
  end(): Buffer {
    const t = this.tail;
    this.tail = Buffer.alloc(0);
    return t;
  }
}
/** A response header (name or any value) that carries the key, or a content encoding the scan cannot read. */
function headersLeakKey(h: http.IncomingHttpHeaders, key: string): boolean {
  const ce = h["content-encoding"];
  if (ce !== undefined && ce.trim().toLowerCase() !== "identity") return true;
  for (const [k, v] of Object.entries(h)) {
    if (k.includes(key)) return true;
    for (const x of Array.isArray(v) ? v : [v]) if (typeof x === "string" && x.includes(key)) return true;
  }
  return false;
}

type Ctx = { o: ModelRouteOptions; hosts: HostLookup; open: ModelRequestOpener; connectMs: number; idleMs: number };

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
  private decide(decision: "allow" | "deny", reason: string): void {
    if (this.decided) {
      // A response cut after its head (the key found in the body) writes one more line: the deny that ended it.
      if (decision === "deny" && reason === "key-in-response" && !this.cutLogged) {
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
    this.unhook();
    this.unhook = () => {};
    this.buf = Buffer.alloc(0);
    this.body = Buffer.alloc(0);
    this.headers = {};
    this.resp?.destroy();
    this.up?.destroy();
    this.releaseIfDone();
  }

  /** Refuse (before the response head) or cut (after it), log once, and close. */
  private fail(status: number, reason: string): void {
    if (this.closed) return;
    this.decide("deny", reason);
    const headersSent = this.res.headersSent;
    this.close();
    if (headersSent) { this.res.destroy(); return; }
    this.res.writeHead(status, { "content-type": "text/plain", connection: "close" });
    this.res.end();
    if (status === 413) {
      // The 413 is sent before the request is closed, so the client sees it.
      this.res.once("finish", () => { if (this.destroyTimer !== null) clearTimeout(this.destroyTimer); this.req.destroy(); });
      this.destroyTimer = setTimeout(() => this.req.destroy(), 1000).unref();
    } else this.req.resume();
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
    this.unwait = this.c.hosts.wait((a) => {
      this.unwait = () => {};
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
    if (this.closed) return; // the client left during the lookup: nothing is opened or sent
    if (performance.now() >= this.deadline) { this.fail(504, "connect-timeout"); return; }
    const body = this.body;
    this.body = Buffer.alloc(0);
    const r = this.c.open(this.apiPath, this.headers, address);
    this.upOpen = true;
    r.on("close", () => { this.upOpen = false; this.releaseIfDone(); });
    r.on("error", () => this.fail(502, "upstream-failed"));
    r.on("socket", (s: net.Socket) => this.guard(() => this.socket(s)));
    r.on("response", (resp: http.IncomingMessage) => this.guard(() => this.response(resp)));
    this.up = r;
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
    const key = this.c.o.modelKey;
    if (key.length === 0 || headersLeakKey(resp.headers, key)) { this.fail(502, "key-in-response"); return; }
    const scan = new KeyScan(Buffer.from(key, "utf8"));
    this.res.writeHead(resp.statusCode ?? 502, responseHeaders(resp.headers));
    this.decide("allow", "model-route");
    resp.on("data", (d: Buffer) => {
      if (this.closed) return;
      const out = scan.push(d);
      if (out === null) { this.fail(502, "key-in-response"); return; }
      if (out.length > 0 && !this.res.write(out)) { resp.pause(); this.res.once("drain", () => resp.resume()); }
    });
    resp.on("end", () => {
      if (this.closed) return;
      // Codex PR366-r2 (M2): the upstream is done and released, but the slot waits for the response's `close`; the last
      // bytes may still be queued behind a client that stopped reading, so the client is idle-timed again until then.
      this.close();
      this.res.setTimeout(this.c.idleMs, () => this.res.destroy());
      this.res.end(scan.end());
    });
  }
}

/** The model route listener (decision 5). */
export function modelServer(o: ModelRouteOptions): http.Server {
  let inflight = 0;
  const c: Ctx = {
    o,
    hosts: new HostLookup(o.lookup ?? systemLookup),
    open: o.modelRequest ?? defaultModelRequest,
    connectMs: o.connectTimeoutMs ?? MODEL_CONNECT_MS,
    idleMs: o.idleTimeoutMs ?? MODEL_IDLE_MS,
  };
  const prefix = "/anthropic/";
  return http.createServer((req, res) => {
    const deny = (status: number, reason: string): void => {
      o.log({ runId: o.runId, host: MODEL_HOST, port: 443, decision: "deny", reason });
      res.writeHead(status, { "content-type": "text/plain", connection: "close" });
      res.end();
      req.resume();
    };
    try {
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
      const release = (): void => { if (held) { held = false; inflight -= 1; } };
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
}
