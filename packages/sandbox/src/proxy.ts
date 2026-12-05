// M3.1-b (docs/modules/M3.1.md, decisions 3 and 5): the per-run egress proxy. Two listeners:
// - CONNECT on PROXY_PORT: HTTPS tunnels to an exact host from the run's allow-list on 443 only, with the run's token in
//   `Proxy-Authorization`, resolved by the proxy, every address checked (egressDecision), dialled at a checked address.
// - The model route on MODEL_PORT: `POST /anthropic/<token>/v1/messages` and `.../v1/messages/count_tokens` only, sent
//   to https://api.anthropic.com with an allow-listed set of the sandbox's headers and the key from the proxy's file.
// Timeouts: 10 s to connect (lookup included), 30 s idle. Nothing is retried. Each decision is logged as
// `{runId, host, port, decision, reason}`: never a header, a token, a key or a body.
import { timingSafeEqual } from "node:crypto";
import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { canonicalHost, egressDecision, isBlockedAddress } from "./egress.js";

export const CONNECT_TIMEOUT_MS = 10_000;
export const IDLE_TIMEOUT_MS = 30_000;
/** The model API's request size limit; a larger body is refused with 413, never forwarded. */
export const MAX_MODEL_BODY = 32 * 2 ** 20;
export const MODEL_HOST = "api.anthropic.com";
const MODEL_PATHS = new Set(["/v1/messages", "/v1/messages/count_tokens"]);
/** The Agent SDK calls `/v1/messages?beta=true`; that is the only query string forwarded. */
const MODEL_QUERIES = new Set(["", "?beta=true"]);
/** The sandbox's request headers the model route forwards; every other one (`x-api-key`, `authorization`, cookies, proxy headers) is dropped. */
const FORWARD_HEADERS = Object.freeze(["accept", "anthropic-beta", "anthropic-version", "content-type", "user-agent"] as const);
/** Response headers never passed back to the sandbox (hop-by-hop, cookies). */
const DROP_RESPONSE = new Set(["connection", "keep-alive", "proxy-authenticate", "proxy-connection", "set-cookie", "te", "trailer", "transfer-encoding", "upgrade"]);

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
  /** Tests only: open the upstream model request (default: https to api.anthropic.com on a checked address). */
  modelRequest?: (path: string, headers: Record<string, string>) => http.ClientRequest | Promise<http.ClientRequest>;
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
  const decoded = Buffer.from(m[1] as string, "base64").toString("utf8");
  return decoded.startsWith("run:") && sameToken(decoded.slice(4), token);
}

const systemLookup = async (host: string): Promise<string[]> =>
  (await dns.promises.lookup(host, { all: true, verbatim: true })).map((a) => a.address);

/** A promise that rejects after `ms`, so a stalled resolver counts against the connect timeout. */
function within<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("timeout")), ms);
    p.then((v) => { clearTimeout(t); resolve(v); }, (e: unknown) => { clearTimeout(t); reject(e); });
  });
}

/**
 * Codex PR360-r1 (Goal 1): the name a tunnel's TLS ClientHello asks for. A checked address may serve other names, so a
 * tunnel relays only when the ClientHello's server_name is exactly the CONNECT host; a ClientHello without one, with
 * Encrypted ClientHello (0xfe0d), split over records or malformed is refused. Returns the name, null when it cannot be
 * read, or "more" when the record is not complete yet.
 */
export function clientHelloName(b: Buffer): string | null | "more" {
  if (b.length < 5) return "more";
  if (b[0] !== 0x16) return null;
  const recLen = b.readUInt16BE(3);
  if (recLen > 16384) return null;
  if (b.length < 5 + recLen) return "more";
  const r = b.subarray(5, 5 + recLen);
  if (r.length < 4 || r[0] !== 0x01) return null;
  const hsLen = (r[1] as number) * 65536 + r.readUInt16BE(2);
  if (4 + hsLen > r.length) return null; // a ClientHello split over records is refused
  let i = 4 + 2 + 32;
  const need = (n: number): boolean => i + n <= 4 + hsLen;
  if (!need(1)) return null;
  i += 1 + (r[i] as number);
  if (!need(2)) return null;
  i += 2 + r.readUInt16BE(i);
  if (!need(1)) return null;
  i += 1 + (r[i] as number);
  if (!need(2)) return null;
  const extEnd = i + 2 + r.readUInt16BE(i);
  i += 2;
  if (extEnd > 4 + hsLen) return null;
  let name: string | null = null;
  while (i + 4 <= extEnd) {
    const type = r.readUInt16BE(i);
    const len = r.readUInt16BE(i + 2);
    const start = i + 4;
    if (start + len > extEnd) return null;
    if (type === 0xfe0d) return null;
    if (type === 0x0000) {
      if (name !== null || len < 5) return null;
      const listLen = r.readUInt16BE(start);
      if (listLen !== len - 2 || r[start + 2] !== 0) return null;
      const nameLen = r.readUInt16BE(start + 3);
      if (5 + nameLen !== len) return null;
      name = r.subarray(start + 5, start + 5 + nameLen).toString("latin1");
    }
    i = start + len;
  }
  return name;
}

/** Reply on a raw client socket and close it (CONNECT refusals). */
function refuse(socket: net.Socket, status: number, text: string, extra = ""): void {
  if (socket.destroyed) return;
  socket.end(`HTTP/1.1 ${status} ${text}\r\n${extra}Content-Length: 0\r\nConnection: close\r\n\r\n`);
  // Pre-review: the server's sockets allow half-open, so a client that never closes would keep a refused socket open.
  setTimeout(() => socket.destroy(), 1000).unref();
}

/** The CONNECT listener (decision 3). */
export function connectServer(o: ProxyOptions): http.Server {
  const lookup = o.lookup ?? systemLookup;
  const dial = o.dial ?? ((address: string, port: number) => net.connect({ host: address, port }));
  const connectMs = o.connectTimeoutMs ?? CONNECT_TIMEOUT_MS;
  const idleMs = o.idleTimeoutMs ?? IDLE_TIMEOUT_MS;
  const server = http.createServer((_req, res) => {
    // Only CONNECT is served here; a plain HTTP request through the proxy is refused.
    res.writeHead(405, { connection: "close", "content-length": "0" }).end();
  });
  server.on("connect", (req: http.IncomingMessage, client: net.Socket, head: Buffer) => {
    client.on("error", () => client.destroy());
    const target = req.url ?? "";
    const colon = target.lastIndexOf(":");
    const host = colon > 0 ? target.slice(0, colon) : target;
    const portText = colon > 0 ? target.slice(colon + 1) : "";
    const port = /^[0-9]{1,5}$/.test(portText) ? Number(portText) : -1;
    // Codex PR360-r1 (low): a refused name is never logged as sent (it could carry a token); only a listed name is.
    const ch = canonicalHost(host);
    const logHost = ch !== null && o.hosts.includes(ch) ? ch : "(unlisted)";
    const deny = (status: number, text: string, reason: string, extra = ""): void => {
      o.log({ runId: o.runId, host: logHost, port, decision: "deny", reason });
      refuse(client, status, text, extra);
    };
    if (!connectAuthorised(req.headers["proxy-authorization"], o.token)) {
      deny(407, "Proxy Authentication Required", "token", 'Proxy-Authenticate: Basic realm="devos"\r\n');
      return;
    }
    // Name and port first, with no lookup: an unlisted name is never resolved.
    const pre = egressDecision(host, port, o.hosts, []);
    if (!pre.allow && pre.reason !== "no-address") { deny(403, "Forbidden", pre.reason); return; }
    const name = canonicalHost(host) as string;
    const started = Date.now();
    within(lookup(name), connectMs).then((addresses) => {
      const d = egressDecision(host, port, o.hosts, addresses);
      if (!d.allow) { deny(403, "Forbidden", d.reason); return; }
      // Decision 3: dial the address that was checked, so a second lookup cannot rebind the name.
      const upstream = dial(addresses[0] as string, port);
      const left = Math.max(1, connectMs - (Date.now() - started));
      const connectTimer = setTimeout(() => { upstream.destroy(); deny(502, "Bad Gateway", "connect-timeout"); }, left);
      upstream.on("error", () => {
        clearTimeout(connectTimer);
        if (!client.destroyed && client.bytesWritten === 0) deny(502, "Bad Gateway", "connect-failed");
        else client.destroy();
      });
      upstream.once("connect", () => {
        clearTimeout(connectTimer);
        if (client.destroyed) { upstream.destroy(); return; }
        // Idle timeout on both sides; either side closing or going idle ends the tunnel. No retry.
        for (const s of [client, upstream]) s.setTimeout(idleMs, () => { client.destroy(); upstream.destroy(); });
        client.on("close", () => upstream.destroy());
        upstream.on("close", () => client.destroy());
        client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        // Codex PR360-r1: nothing is relayed until the ClientHello names exactly the CONNECT host.
        let first = head;
        const check = (): void => {
          const sni = clientHelloName(first);
          if (sni === "more") return;
          client.off("data", onData);
          if (sni === null || canonicalHost(sni) !== name) {
            o.log({ runId: o.runId, host: name, port, decision: "deny", reason: "sni" });
            client.destroy();
            upstream.destroy();
            return;
          }
          o.log({ runId: o.runId, host: name, port, decision: "allow", reason: "listed" });
          upstream.write(first);
          client.pipe(upstream);
          upstream.pipe(client);
        };
        const onData = (d: Buffer): void => {
          first = Buffer.concat([first, d]);
          if (first.length > 5 + 16384) {
            client.off("data", onData);
            o.log({ runId: o.runId, host: name, port, decision: "deny", reason: "sni" });
            client.destroy();
            upstream.destroy();
            return;
          }
          check();
        };
        client.on("data", onData);
        if (first.length > 0) check();
      });
    }, () => deny(502, "Bad Gateway", "lookup-failed")).catch(() => { client.destroy(); });
  });
  return server;
}

/**
 * Pre-review (M3.1-b): the model API's address, resolved by the proxy and checked against F2 before any connection, so
 * the model route is dialled at a checked address exactly like a tunnel. Throws with the refusal reason.
 */
export async function resolveModelHost(lookupAll: (host: string) => Promise<string[]>, connectMs: number): Promise<string> {
  let addrs: string[];
  try {
    addrs = await within(lookupAll(MODEL_HOST), connectMs);
  } catch {
    throw new Error("lookup-failed");
  }
  if (!Array.isArray(addrs) || addrs.length === 0) throw new Error("no-address");
  if (addrs.some((a) => typeof a !== "string" || isBlockedAddress(a))) throw new Error("internal-address");
  return addrs[0] as string;
}

/** The default upstream: https to the checked address, with SNI and certificate checks for api.anthropic.com. */
function defaultModelRequest(lookupAll: (host: string) => Promise<string[]>, connectMs: number) {
  return async (path: string, headers: Record<string, string>): Promise<http.ClientRequest> => {
    const address = await resolveModelHost(lookupAll, connectMs);
    return https.request({ host: address, port: 443, method: "POST", path, headers: { ...headers, host: MODEL_HOST }, servername: MODEL_HOST, agent: false });
  };
}

/**
 * Pre-review (M3.1-b, Goal 1): the model route must not become a way to reach hosts off the run's allow-list. The
 * model API can fetch for a request (server tools such as web search, web fetch and code execution, MCP servers, URL
 * sources) or read workspace files (`file_id`), so a body asking for any of that is refused with 403. A tool is allowed
 * only when it is a client tool: no `type`, `custom`, or an Anthropic-defined client tool (`bash_*`, `text_editor_*`,
 * `computer_*`, `memory_*`), which the sandbox runs itself. Returns the refusal reason, or null.
 */
const CLIENT_TOOL_TYPE = /^(?:custom|bash_[0-9]+|text_editor_[0-9a-z_]+|computer_[0-9]+|memory_[0-9]+)$/;
/** Codex PR360-r1: at most this many JSON values and this nesting depth, checked on the text before it is parsed. */
export const MAX_BODY_VALUES = 1_000_000;
export const MAX_BODY_DEPTH = 64;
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
export function modelBodyRefusal(body: string): string | null {
  // Codex PR360-r1: the value count and depth are bounded on the text, so the parsed graph (and re-serialising it) stays
  // small and can never overflow the stack.
  if (!bodyShapeOk(body)) return "body";
  let v: unknown;
  try {
    v = JSON.parse(body);
  } catch {
    return "body";
  }
  if (typeof v !== "object" || v === null || Array.isArray(v)) return "body";
  const top = v as Record<string, unknown>;
  if ("mcp_servers" in top || "container" in top) return "server-side";
  if ("tools" in top) {
    if (!Array.isArray(top.tools)) return "body";
    for (const t of top.tools as unknown[]) {
      if (typeof t !== "object" || t === null || Array.isArray(t)) return "body";
      const type = (t as Record<string, unknown>).type;
      if (type !== undefined && !(typeof type === "string" && CLIENT_TOOL_TYPE.test(type))) return "server-tool";
    }
  }
  // Iterative walk (no recursion, so deep nesting cannot overflow the stack) over the content the API reads (messages
  // and system, not tool schemas or a tool call's own input): no URL or file source, no file id.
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
/** Model requests in flight per proxy; more is 429 (the proxy has 256 MB, and each body may be 32 MiB plus its copies). */
export const MAX_MODEL_INFLIGHT = 1;

/** The model route listener (decision 5). */
export function modelServer(o: ProxyOptions): http.Server {
  const connectMs = o.connectTimeoutMs ?? CONNECT_TIMEOUT_MS;
  const idleMs = o.idleTimeoutMs ?? IDLE_TIMEOUT_MS;
  const open = o.modelRequest ?? defaultModelRequest(o.lookup ?? systemLookup, connectMs);
  const prefix = "/anthropic/";
  let inflight = 0;
  return http.createServer((req, res) => {
    const deny = (status: number, reason: string): void => {
      o.log({ runId: o.runId, host: MODEL_HOST, port: 443, decision: "deny", reason });
      if (!res.headersSent) res.writeHead(status, { "content-type": "text/plain", connection: "close" });
      res.end();
      req.resume();
    };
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
    let done = false;
    let up: http.ClientRequest | null = null;
    let connectTimer: NodeJS.Timeout | undefined;
    const finish = (): void => { if (!done) { done = true; inflight -= 1; clearTimeout(connectTimer); } };
    const fail = (status: number, reason: string): void => {
      if (done) return;
      finish();
      up?.destroy();
      if (res.headersSent) { res.destroy(); o.log({ runId: o.runId, host: MODEL_HOST, port: 443, decision: "deny", reason }); }
      else deny(status, reason);
    };
    res.on("close", () => { if (!done) { finish(); up?.destroy(); } });
    // The body is read whole (at most 32 MiB) and inspected before anything is sent upstream; the sandbox's side is
    // idle-timed while it arrives (a listener on `res`, so Node does not just drop the socket).
    res.setTimeout(idleMs, () => fail(408, "idle-timeout"));
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_MODEL_BODY) { fail(413, "too-large"); req.destroy(); return; }
      chunks.push(chunk);
    });
    req.on("error", () => fail(400, "client-failed"));
    req.on("end", () => {
      if (done) return;
      res.setTimeout(0);
      const text = Buffer.concat(chunks).toString("utf8");
      chunks.length = 0;
      const refusal = modelBodyRefusal(text);
      if (refusal !== null) { fail(403, refusal); return; }
      // Pre-review: what was checked is exactly what is sent. The body goes upstream re-serialised from the parsed value,
      // so a duplicate key or any other form the API might read differently from JSON.parse cannot slip past the check.
      let body: Buffer;
      try {
        body = Buffer.from(JSON.stringify(JSON.parse(text)), "utf8");
      } catch {
        fail(400, "body");
        return;
      }
      const headers: Record<string, string> = {};
      for (const k of FORWARD_HEADERS) {
        const v = req.headers[k];
        if (typeof v === "string") headers[k] = v;
      }
      if (headers["anthropic-beta"] !== undefined) {
        const b = betaHeader(headers["anthropic-beta"]);
        if (b === null) delete headers["anthropic-beta"]; else headers["anthropic-beta"] = b;
      }
      headers["content-length"] = String(body.length);
      headers["x-api-key"] = o.modelKey;
      // Connect timeout (lookup included) until the upstream socket connects; then the idle timeout. No retry.
      connectTimer = setTimeout(() => fail(504, "connect-timeout"), connectMs);
      Promise.resolve().then(() => open(apiPath + query, headers)).then((r) => {
        if (done) { r.destroy(); return; }
        up = r;
        r.on("socket", (s: net.Socket) => {
          const connected = (): void => { clearTimeout(connectTimer); s.setTimeout(idleMs, () => fail(504, "idle-timeout")); };
          // TCP connect ends the connect phase; the TLS handshake then falls under the idle timeout.
          if (!s.connecting) connected(); else s.once("connect", connected);
        });
        r.on("error", () => fail(502, "upstream-failed"));
        r.on("response", (resp: http.IncomingMessage) => {
          clearTimeout(connectTimer);
          o.log({ runId: o.runId, host: MODEL_HOST, port: 443, decision: "allow", reason: "model-route" });
          const out: Record<string, string | string[]> = {};
          for (const [k, v] of Object.entries(resp.headers)) if (v !== undefined && !DROP_RESPONSE.has(k)) out[k] = v;
          try {
            res.writeHead(resp.statusCode ?? 502, out);
          } catch {
            fail(502, "upstream-failed");
            return;
          }
          resp.pipe(res);
          resp.on("end", finish);
          resp.on("error", () => fail(502, "upstream-failed"));
        });
        r.end(body);
      }).catch((e: unknown) => {
        const reason = e instanceof Error && ["internal-address", "no-address", "lookup-failed"].includes(e.message) ? e.message : "upstream-failed";
        fail(502, reason);
      });
    });
  });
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
  const hosts = (env.DEVOS_EGRESS_HOSTS ?? "").split(",").filter((h) => h !== "");
  if (hosts.some((h) => canonicalHost(h) !== h)) return { error: "hosts" };
  let modelKey: string;
  try {
    modelKey = readKey().trim();
  } catch {
    return { error: "key file unreadable" };
  }
  // A valid header value only, so a key can never make a request throw inside a handler.
  if (!/^[\x21-\x7e]{1,512}$/.test(modelKey)) return { error: "key file content" };
  return { runId, token, hosts, modelKey };
}
