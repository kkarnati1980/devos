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
import { canonicalHost, egressDecision } from "./egress.js";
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
  // Codex PR362-r1: each vector before the extensions is checked for its shape, not only skipped by its length: a
  // session id of at most 32 bytes, a nonempty cipher-suite list of whole two-byte entries, and at least one
  // compression method, each ending inside the declared handshake.
  if (!need(1)) return null;
  const sidLen = r[i] as number;
  if (sidLen > 32 || !need(1 + sidLen)) return null;
  i += 1 + sidLen;
  if (!need(2)) return null;
  const csLen = r.readUInt16BE(i);
  if (csLen === 0 || csLen % 2 !== 0 || !need(2 + csLen)) return null;
  i += 2 + csLen;
  if (!need(1)) return null;
  const compLen = r[i] as number;
  if (compLen === 0 || !need(1 + compLen)) return null;
  i += 1 + compLen;
  if (!need(2)) return null;
  const extEnd = i + 2 + r.readUInt16BE(i);
  i += 2;
  // Codex PR360-r2: the extension block ends exactly where the declared handshake ends.
  if (extEnd !== 4 + hsLen) return null;
  let name: string | null = null;
  // Codex PR362-r2: an extension type may appear at most once (RFC 8446 §4.2); a repeat of any type is malformed.
  const seen = new Set<number>();
  while (i + 4 <= extEnd) {
    const type = r.readUInt16BE(i);
    const len = r.readUInt16BE(i + 2);
    const start = i + 4;
    if (start + len > extEnd) return null;
    if (type === 0xfe0d || seen.has(type)) return null;
    seen.add(type);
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
  // Codex PR360-r2: every extension byte is consumed; one to three leftover bytes cannot form an extension header.
  if (i !== extEnd) return null;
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
    // Design note "Every dialled attempt has exactly one decision line" (Codex PR362-r2, and pre-review of r3): one
    // owner per CONNECT attempt, from the moment it arrives. `decide` writes the attempt's only line; every path that
    // ends the attempt goes through it, and a second call does nothing.
    let decided = false;
    let relaying = false;
    // What a client leaving before the ClientHello check is logged as: `client-closed` while the proxy resolves or
    // dials, `sni` once the tunnel is open and the ClientHello is awaited.
    let leftReason = "client-closed";
    const decide = (decision: "allow" | "deny", reason: string): void => {
      if (decided) return;
      decided = true;
      o.log({ runId: o.runId, host: logHost, port, decision, reason });
    };
    const deny = (status: number, text: string, reason: string, extra = ""): void => {
      decide("deny", reason);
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
    // From here the attempt is in flight: a client that leaves (closes, or ends its half-open side) before the
    // ClientHello is checked ends it with one line, also during the lookup and the dial.
    client.on("close", () => { if (!relaying) decide("deny", leftReason); });
    client.on("end", () => { if (leftReason === "client-closed") { decide("deny", leftReason); client.destroy(); } });
    within(lookup(name), connectMs).then((addresses) => {
      if (client.destroyed) return; // the close handler has logged it; never dial for a client that has gone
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
        leftReason = "sni";
        // Idle timeout on both sides; either side closing or going idle ends the tunnel. No retry.
        // Codex PR362-r2: a tunnel that goes idle before its ClientHello was checked is logged as refused (`sni`), so
        // every dialled attempt has exactly one decision line; once relaying, the allow line was already written.
        // The same holds when either side closes before the check.
        const undecided = (): void => { if (!relaying) decide("deny", "sni"); };
        for (const s of [client, upstream]) s.setTimeout(idleMs, () => {
          undecided();
          client.destroy();
          upstream.destroy();
        });
        client.on("close", () => { undecided(); upstream.destroy(); });
        // The listener's sockets allow half-open, so a client that leaves before its ClientHello is checked sends only
        // an end; that ends the attempt (logged) at once rather than at the idle timeout. Once relaying, the pipe owns it.
        client.on("end", () => { if (relaying) return; undecided(); client.destroy(); upstream.destroy(); });
        // Codex PR362-r1: once relaying, a clean upstream close ends the client gracefully, so the response bytes still
        // queued under backpressure are flushed before the FIN (the pipe has already called end()). The client is
        // destroyed only after an error, before relaying, or if the flush does not finish within the idle timeout.
        upstream.on("close", (hadError: boolean) => {
          undecided();
          if (hadError || !relaying) { client.destroy(); return; }
          client.end();
          setTimeout(() => client.destroy(), idleMs).unref();
        });
        client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        // Codex PR360-r1: nothing is relayed until the ClientHello names exactly the CONNECT host.
        let first = head;
        const check = (): void => {
          const sni = clientHelloName(first);
          if (sni === "more") return;
          client.off("data", onData);
          if (sni === null || canonicalHost(sni) !== name) {
            decide("deny", "sni");
            client.destroy();
            upstream.destroy();
            return;
          }
          decide("allow", "listed");
          relaying = true;
          upstream.write(first);
          client.pipe(upstream);
          upstream.pipe(client);
        };
        const onData = (d: Buffer): void => {
          first = Buffer.concat([first, d]);
          // Codex PR362-r1: the size limit is the first record's, not the TCP chunk's. The record is parsed first;
          // bytes after a complete first record (TLS 1.3 early data, say) are relayed with it. Only an incomplete first
          // record can still be waiting. The buffering limit is clientHelloName's own check (a declared record length
          // over 16384 is refused at once), so the guard below cannot fire today; it is kept only as a defensive
          // backstop in case that parser check ever changes.
          check();
          if (relaying || client.destroyed) return;
          if (first.length > 5 + 16384) {
            client.off("data", onData);
            decide("deny", "sni");
            client.destroy();
            upstream.destroy();
          }
        };
        client.on("data", onData);
        if (first.length > 0) check();
      });
    }, () => deny(502, "Bad Gateway", "lookup-failed")).catch(() => { decide("deny", "internal"); client.destroy(); });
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
  // A valid header value only, so a key can never make a request throw inside a handler.
  if (!/^[\x21-\x7e]{1,512}$/.test(modelKey)) return { error: "key file content" };
  return { runId, token, hosts, modelKey };
}
