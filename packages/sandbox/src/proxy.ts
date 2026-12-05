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
  modelRequest?: (path: string, headers: Record<string, string>) => http.ClientRequest;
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

/** Reply on a raw client socket and close it (CONNECT refusals). */
function refuse(socket: net.Socket, status: number, text: string, extra = ""): void {
  if (!socket.destroyed) socket.end(`HTTP/1.1 ${status} ${text}\r\n${extra}Content-Length: 0\r\nConnection: close\r\n\r\n`);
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
    const logHost = canonicalHost(host) ?? "(invalid)";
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
        o.log({ runId: o.runId, host: name, port, decision: "allow", reason: "listed" });
        // Idle timeout on both sides; either side closing or going idle ends the tunnel. No retry.
        for (const s of [client, upstream]) s.setTimeout(idleMs, () => { client.destroy(); upstream.destroy(); });
        client.on("close", () => upstream.destroy());
        upstream.on("close", () => client.destroy());
        client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head.length > 0) upstream.write(head);
        client.pipe(upstream);
        upstream.pipe(client);
      });
    }, () => deny(502, "Bad Gateway", "lookup-failed"));
  });
  return server;
}

/** The default upstream: https to api.anthropic.com, on an address that passed F2's check, with the connect timeout. */
function defaultModelRequest(lookupAll: (host: string) => Promise<string[]>, connectMs: number) {
  return (path: string, headers: Record<string, string>): http.ClientRequest =>
    https.request({
      host: MODEL_HOST, port: 443, method: "POST", path, headers, servername: MODEL_HOST, agent: false, timeout: connectMs,
      lookup: (hostname: string, _opts: unknown, cb: (err: Error | null, address: string, family: number) => void) => {
        within(lookupAll(hostname), connectMs).then((addrs) => {
          if (addrs.length === 0 || addrs.some((a) => isBlockedAddress(a))) cb(new Error("internal-address"), "", 4);
          else cb(null, addrs[0] as string, net.isIP(addrs[0] as string));
        }, (e: unknown) => cb(e instanceof Error ? e : new Error("lookup-failed"), "", 4));
      },
    } as https.RequestOptions);
}

/** The model route listener (decision 5). */
export function modelServer(o: ProxyOptions): http.Server {
  const connectMs = o.connectTimeoutMs ?? CONNECT_TIMEOUT_MS;
  const idleMs = o.idleTimeoutMs ?? IDLE_TIMEOUT_MS;
  const open = o.modelRequest ?? defaultModelRequest(o.lookup ?? systemLookup, connectMs);
  const prefix = "/anthropic/";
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
    const headers: Record<string, string> = {};
    for (const k of FORWARD_HEADERS) {
      const v = req.headers[k];
      if (typeof v === "string") headers[k] = v;
    }
    if (declared !== undefined) headers["content-length"] = declared;
    headers["x-api-key"] = o.modelKey;
    const up = open(apiPath + query, headers);
    let done = false;
    const fail = (status: number, reason: string): void => {
      if (done) return;
      done = true;
      up.destroy();
      if (res.headersSent) { res.destroy(); o.log({ runId: o.runId, host: MODEL_HOST, port: 443, decision: "deny", reason }); }
      else deny(status, reason);
    };
    // Connect timeout (lookup included) until the upstream socket connects; then the idle timeout. No retry.
    const connectTimer = setTimeout(() => fail(504, "connect-timeout"), connectMs);
    up.on("socket", (s: net.Socket) => {
      const connected = (): void => { clearTimeout(connectTimer); s.setTimeout(idleMs, () => fail(504, "idle-timeout")); };
      // TCP connect ends the connect phase; the TLS handshake then falls under the idle timeout.
      if (!s.connecting) connected(); else s.once("connect", connected);
    });
    up.on("error", () => { clearTimeout(connectTimer); fail(502, "upstream-failed"); });
    up.on("response", (r: http.IncomingMessage) => {
      clearTimeout(connectTimer);
      o.log({ runId: o.runId, host: MODEL_HOST, port: 443, decision: "allow", reason: "model-route" });
      const out: Record<string, string | string[]> = {};
      for (const [k, v] of Object.entries(r.headers)) if (v !== undefined && !DROP_RESPONSE.has(k)) out[k] = v;
      res.writeHead(r.statusCode ?? 502, out);
      r.pipe(res);
      r.on("end", () => { done = true; });
      r.on("error", () => fail(502, "upstream-failed"));
    });
    // The sandbox's side is idle-timed while its body arrives (a listener on `res`, so Node does not just drop the socket);
    // once the body is complete, the upstream's idle timeout governs the exchange.
    res.setTimeout(idleMs, () => fail(408, "idle-timeout"));
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_MODEL_BODY) { fail(413, "too-large"); return; }
      up.write(chunk);
    });
    req.on("end", () => { res.setTimeout(0); if (!done) up.end(); });
    req.on("error", () => fail(400, "client-failed"));
    res.on("close", () => { if (!done) { done = true; up.destroy(); } });
  });
}
