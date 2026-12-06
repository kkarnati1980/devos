// M3.1-b1a (docs/modules/M3.1.md, design note "Parse the ClientHello field by field, against the RFC"): the name a
// tunnel's first TLS record asks for. The CONNECT listener (part b1b) relays a tunnel only when this returns exactly the
// CONNECT host. Every field of the record and the ClientHello is read in order and checked against RFC 8446 §4.1.2 and
// §5.1 (with RFC 5246 §7.4.1.2 and RFC 6066 §3); a field is never skipped by its declared length alone. Anything this
// parser does not accept is refused (null): the proxy fails closed.

/** The largest TLS plaintext record (RFC 8446 §5.1): 2^14 bytes after the 5-byte header. */
export const CLIENT_HELLO_MAX_RECORD = 16384;

const RECORD_HANDSHAKE = 0x16;
const HANDSHAKE_CLIENT_HELLO = 0x01;
const LEGACY_VERSION = 0x0303;
const EXT_SERVER_NAME = 0x0000;
const EXT_ECH = 0xfe0d;
const NAME_TYPE_HOST = 0x00;
const MAX_HOST_NAME = 253;

/** A cursor over one ClientHello body that only moves forward and never reads past its end. */
class Reader {
  private i = 0;
  constructor(private readonly b: Buffer) {}
  left(): number { return this.b.length - this.i; }
  u8(): number | null { return this.left() >= 1 ? (this.b[this.i++] as number) : null; }
  u16(): number | null {
    if (this.left() < 2) return null;
    const v = this.b.readUInt16BE(this.i);
    this.i += 2;
    return v;
  }
  bytes(n: number): Buffer | null {
    if (n < 0 || this.left() < n) return null;
    const v = this.b.subarray(this.i, this.i + n);
    this.i += n;
    return v;
  }
  /** A vector with a 1- or 2-byte length prefix, its length within [min, max]. */
  vector(prefix: 1 | 2, min: number, max: number): Buffer | null {
    const n = prefix === 1 ? this.u8() : this.u16();
    if (n === null || n < min || n > max) return null;
    return this.bytes(n);
  }
}

/** A host name as RFC 6066 §3 sends it: ASCII letters, digits, `-` and `.`, 1-253 bytes, no empty label, no trailing dot. */
function hostName(b: Buffer): string | null {
  if (b.length < 1 || b.length > MAX_HOST_NAME) return null;
  const s = b.toString("latin1");
  if (!/^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*$/.test(s)) return null;
  return s;
}

/** The server_name extension (RFC 6066 §3): exactly one entry, of type host_name, filling the extension exactly. */
function serverName(data: Buffer): string | null {
  const r = new Reader(data);
  const list = r.vector(2, 1, 0xffff);
  if (list === null || r.left() !== 0) return null;
  const l = new Reader(list);
  if (l.u8() !== NAME_TYPE_HOST) return null;
  const name = l.vector(2, 1, MAX_HOST_NAME);
  if (name === null || l.left() !== 0) return null;
  return hostName(name);
}

/** The result of reading a tunnel's first record. A name is always wrapped, so no name can be mistaken for "more". */
export type ClientHelloResult = { name: string } | "more" | null;

/** The ClientHello body (RFC 8446 §4.1.2), field by field; returns the server_name, or null. */
function clientHelloBody(body: Buffer): string | null {
  const r = new Reader(body);
  if (r.u16() !== LEGACY_VERSION) return null;
  if (r.bytes(32) === null) return null; // random
  if (r.vector(1, 0, 32) === null) return null; // legacy_session_id
  const suites = r.vector(2, 2, 0xfffe);
  if (suites === null || suites.length % 2 !== 0) return null;
  const compression = r.vector(1, 1, 0xff);
  if (compression === null || !compression.includes(0)) return null; // the null method must be offered (RFC 5246)
  const extensions = r.vector(2, 0, 0xffff);
  if (extensions === null || r.left() !== 0) return null; // the extension block ends exactly at the body's end
  const e = new Reader(extensions);
  const seen = new Set<number>();
  let name: string | null = null;
  while (e.left() > 0) {
    const type = e.u16();
    const data = type === null ? null : e.vector(2, 0, 0xffff);
    if (type === null || data === null) return null; // 1-3 leftover bytes, or an extension running past the block
    if (type === EXT_ECH || seen.has(type)) return null; // no Encrypted ClientHello; each type at most once (§4.2)
    seen.add(type);
    if (type === EXT_SERVER_NAME) {
      name = serverName(data);
      if (name === null) return null;
    }
  }
  return name;
}

/**
 * The server_name of the first TLS record in `b`, which must be one whole ClientHello (RFC 8446 §5.1, §4.1.2).
 * - `"more"`: the bytes so far are a valid start of such a record, but it is not complete yet.
 * - `null`: refused. The record header is not a handshake record of version 0x0301-0x0304 with a length of 4-16384, the
 *   record does not hold exactly one ClientHello, a field is malformed, the server_name is missing or not one host
 *   name, an extension repeats, or the ClientHello offers Encrypted ClientHello.
 * - `{ name }`: the host name, exactly as sent (the caller compares it with the CONNECT host). Codex PR363-r1: the name
 *   is wrapped, so a complete ClientHello naming the host `more` can never read as an incomplete record.
 * Bytes after the first record are never read: the caller relays them unchanged.
 */
export function clientHelloName(b: Buffer): ClientHelloResult {
  // The header is judged on every byte as it arrives, so a stream that cannot become a ClientHello is refused early.
  if (b.length >= 1 && b[0] !== RECORD_HANDSHAKE) return null;
  if (b.length >= 2 && b[1] !== 0x03) return null;
  if (b.length >= 3 && ((b[2] as number) < 0x01 || (b[2] as number) > 0x04)) return null;
  if (b.length >= 4 && (b[3] as number) > CLIENT_HELLO_MAX_RECORD >> 8) return null; // over 2^14 already
  if (b.length < 5) return "more";
  const recLen = b.readUInt16BE(3);
  if (recLen < 4 || recLen > CLIENT_HELLO_MAX_RECORD) return null;
  if (b.length >= 6 && b[5] !== HANDSHAKE_CLIENT_HELLO) return null;
  // Codex PR363-r2 (low): the handshake header's length must fill the record exactly, so a contradiction is refused as
  // soon as the 4-byte header is in, not after the whole record has arrived.
  if (b.length >= 9 && b.readUIntBE(6, 3) !== recLen - 4) return null;
  if (b.length < 5 + recLen) return "more";
  const r = new Reader(b.subarray(5, 5 + recLen));
  if (r.u8() !== HANDSHAKE_CLIENT_HELLO) return null;
  const hi = r.u8();
  const lo = r.u16();
  if (hi === null || lo === null) return null;
  // One ClientHello fills the record exactly: a ClientHello split over records, or a record carrying more, is refused.
  const body = r.bytes(hi * 65536 + lo);
  if (body === null || r.left() !== 0) return null;
  const name = clientHelloBody(body);
  return name === null ? null : { name };
}
