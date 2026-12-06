// M3.1-b1a (docs/modules/M3.1.md, design note "Parse the ClientHello field by field, against the RFC"): the parser
// behind AT5's server_name check. Each case changes one field of an otherwise valid ClientHello.
import { test } from "node:test";
import assert from "node:assert/strict";
import { clientHelloName, CLIENT_HELLO_MAX_RECORD } from "../dist/index.js";

const u16 = (n) => Buffer.from([n >> 8, n & 255]);
const u24 = (n) => Buffer.from([n >> 16, (n >> 8) & 255, n & 255]);
const none = Buffer.alloc(0);

/** The server_name extension's data: a list of [nameType, nameBytes] entries (default: one host_name entry). */
function sniData(entries) {
  const list = Buffer.concat(entries.map(([t, n]) => Buffer.concat([Buffer.from([t]), u16(n.length), n])));
  return Buffer.concat([u16(list.length), list]);
}

/** A ClientHello record, built field by field; any field can be replaced. */
function hello(o = {}) {
  const f = {
    recType: 0x16, recVersion: 0x0301, hsType: 1, legacy: 0x0303, random: Buffer.alloc(32, 7), sid: Buffer.alloc(32, 1),
    suites: Buffer.from([0x13, 0x01, 0x13, 0x02]), comp: Buffer.from([0]), sni: "a.example", sniRaw: undefined,
    exts: [[0x000a, Buffer.from([0, 2, 0, 0x1d])], [0x002b, Buffer.from([2, 3, 4])]], extTail: none, bodyTail: none,
    recTail: none, hsLenDelta: 0, recLenOverride: undefined, ...o,
  };
  const exts = [];
  if (f.sniRaw !== undefined) exts.push([0x0000, f.sniRaw]);
  else if (f.sni !== null) exts.push([0x0000, sniData([[0, Buffer.from(f.sni, "latin1")]])]);
  exts.push(...f.exts);
  const ext = Buffer.concat([...exts.map(([t, d]) => Buffer.concat([u16(t), u16(d.length), d])), f.extTail]);
  const body = Buffer.concat([
    u16(f.legacy), f.random, Buffer.from([f.sid.length]), f.sid, u16(f.suites.length), f.suites,
    Buffer.from([f.comp.length]), f.comp, u16(ext.length), ext, f.bodyTail,
  ]);
  const hs = Buffer.concat([Buffer.from([f.hsType]), u24(body.length + f.hsLenDelta), body, f.recTail]);
  return Buffer.concat([Buffer.from([f.recType]), u16(f.recVersion), u16(f.recLenOverride ?? hs.length), hs]);
}

test("AT5 (b1a): a well-formed ClientHello yields its server_name, and only after the whole record has arrived", () => {
  const h = hello();
  assert.deepEqual(clientHelloName(h), { name: "a.example" });
  for (const v of [0x0301, 0x0302, 0x0303, 0x0304]) assert.deepEqual(clientHelloName(hello({ recVersion: v })), { name: "a.example" }, `record ${v}`);
  assert.deepEqual(clientHelloName(hello({ sid: none })), { name: "a.example" }, "an empty session id");
  // Codex PR363-r1 (low): a TLS 1.2 ClientHello (no supported_versions offering TLS 1.3) may offer other methods too.
  // Codex PR363-r2 (low): TLS 1.2 cipher suites too (0xc02f, 0x009c), so the fixture could really negotiate TLS 1.2.
  const tls12 = [[0x000a, Buffer.from([0, 2, 0, 0x1d])]];
  const suites12 = Buffer.from([0xc0, 0x2f, 0x00, 0x9c]);
  assert.deepEqual(clientHelloName(hello({ exts: tls12, suites: suites12, comp: Buffer.from([1, 0]) })), { name: "a.example" }, "null among other methods (TLS 1.2)");
  // Codex PR363-r2 (low): a handshake length that contradicts the record length is refused once its 4-byte header is in.
  for (const d of [-1, 1]) {
    const bad = hello({ hsLenDelta: d });
    assert.equal(clientHelloName(bad.subarray(0, 9)), null, `handshake length ${d > 0 ? "over" : "under"} the record, header only`);
  }
  // Codex PR363-r1: a complete ClientHello naming the host "more" is a name, never the incomplete-record answer.
  assert.deepEqual(clientHelloName(hello({ sni: "more" })), { name: "more" }, "a host named more");
  assert.deepEqual(clientHelloName(hello({ exts: [[0x0017, none], [0x000a, Buffer.from([0, 2, 0, 0x1d])]] })), { name: "a.example" }, "an extension with empty data (extended_master_secret)");
  assert.deepEqual(clientHelloName(hello({ sni: "A-1.Example.COM" })), { name: "A-1.Example.COM" }, "the name exactly as sent");
  for (let n = 0; n < h.length; n++) assert.equal(clientHelloName(h.subarray(0, n)), "more", `prefix ${n}`);
  // Bytes after the first record (TLS 1.3 early data, or anything) are never read.
  assert.deepEqual(clientHelloName(Buffer.concat([h, Buffer.from([0xff, 0, 0])])), { name: "a.example" });
});

test("AT5 (b1a): the record header is checked on every byte as it arrives", () => {
  assert.equal(clientHelloName(Buffer.from("G")), null, "plain HTTP is refused at its first byte");
  assert.equal(clientHelloName(Buffer.from([0x17])), null, "application data");
  assert.equal(clientHelloName(Buffer.from([0x16, 0x02])), null, "record major version 2");
  assert.equal(clientHelloName(Buffer.from([0x16, 0x04])), null, "record major version 4");
  for (const minor of [0x00, 0x05, 0xff]) assert.equal(clientHelloName(Buffer.from([0x16, 0x03, minor])), null, `record minor ${minor}`);
  assert.equal(clientHelloName(hello({ recVersion: 0x0300 })), null, "SSL 3.0");
  assert.equal(clientHelloName(hello({ recVersion: 0x0405 })), null, "an invalid record version");
  assert.equal(clientHelloName(Buffer.from([0x16, 3, 1, 0, 0])), null, "an empty record");
  assert.equal(clientHelloName(Buffer.from([0x16, 3, 1, 0, 3])), null, "a record too short for a handshake header");
  assert.equal(clientHelloName(Buffer.concat([Buffer.from([0x16, 3, 1]), u16(CLIENT_HELLO_MAX_RECORD + 1)])), null, "a record over 2^14");
  assert.equal(clientHelloName(Buffer.from([0x16, 3, 1, 0x41])), null, "a length over 2^14 is refused at its first byte");
  assert.equal(clientHelloName(Buffer.from([0x16, 3, 1, 0x40])), "more", "a first length byte of 0x40 may still be 2^14");
  assert.equal(clientHelloName(Buffer.from([0x16, 3, 1, 0, 0x40, 0x02])), null, "a ServerHello is refused at its sixth byte");
});

test("AT5 (b1a): the record holds exactly one ClientHello", () => {
  assert.equal(clientHelloName(hello({ hsType: 2 })), null, "handshake type 2");
  assert.equal(clientHelloName(hello({ hsLenDelta: 1 })), null, "a ClientHello longer than its record (split over records)");
  assert.equal(clientHelloName(hello({ recTail: Buffer.from([0x14, 0, 0, 0]) })), null, "a second message in the record");
  assert.equal(clientHelloName(hello({ hsLenDelta: -1, recTail: none })), null, "a handshake length one short");
});

test("AT5 (b1a): each field before the extensions is checked for its value and shape", () => {
  for (const v of [0x0301, 0x0302, 0x0304, 0x0300, 0x7f1c]) assert.equal(clientHelloName(hello({ legacy: v })), null, `legacy_version ${v}`);
  assert.equal(clientHelloName(hello({ random: Buffer.alloc(31) })), null, "31 bytes of random");
  assert.equal(clientHelloName(hello({ sid: Buffer.alloc(33) })), null, "a 33-byte session id");
  assert.equal(clientHelloName(hello({ suites: none })), null, "no cipher suite");
  assert.equal(clientHelloName(hello({ suites: Buffer.from([0x13, 0x01, 0x13]) })), null, "half a cipher suite");
  assert.equal(clientHelloName(hello({ comp: none })), null, "no compression method");
  assert.equal(clientHelloName(hello({ comp: Buffer.from([1]) })), null, "the null method not offered");
});

test("AT5 (b1a): the extension block fills the ClientHello exactly, and each extension once", () => {
  for (const n of [1, 2, 3]) assert.equal(clientHelloName(hello({ extTail: Buffer.alloc(n) })), null, `${n} leftover bytes`);
  for (const n of [1, 4]) assert.equal(clientHelloName(hello({ bodyTail: Buffer.alloc(n) })), null, `${n} bytes after the block`);
  assert.equal(clientHelloName(hello({ extTail: Buffer.from([0, 0x15, 0, 9, 0]) })), null, "an extension running past the block");
  const groups = [0x000a, Buffer.from([0, 2, 0, 0x1d])];
  assert.equal(clientHelloName(hello({ exts: [groups, groups] })), null, "a repeated supported_groups");
  assert.equal(clientHelloName(hello({ exts: [[0x0000, sniData([[0, Buffer.from("a.example")]])]] })), null, "a second server_name");
  assert.equal(clientHelloName(hello({ exts: [[0xfe0d, Buffer.from([0])]] })), null, "Encrypted ClientHello");
  assert.equal(clientHelloName(hello({ sni: null })), null, "no server_name");
});

test("AT5 (b1a): server_name is exactly one host_name entry holding one host name", () => {
  const n = (s) => Buffer.from(s, "latin1");
  assert.equal(clientHelloName(hello({ sniRaw: sniData([[0, n("a.example")], [0, n("b.example")]]) })), null, "two entries");
  assert.equal(clientHelloName(hello({ sniRaw: sniData([[1, n("a.example")]]) })), null, "a name type other than host_name");
  assert.equal(clientHelloName(hello({ sniRaw: none })), null, "an empty extension");
  assert.equal(clientHelloName(hello({ sniRaw: Buffer.concat([sniData([[0, n("a.example")]]), Buffer.from([0])]) })), null, "a byte after the list");
  const short = sniData([[0, n("a.example")]]);
  short.writeUInt16BE(short.length - 3, 0);
  assert.equal(clientHelloName(hello({ sniRaw: short })), null, "a list length one short");
  const long = sniData([[0, n("a.example")]]);
  long.writeUInt16BE(long.length - 4, 3);
  assert.equal(clientHelloName(hello({ sniRaw: long })), null, "a name length one long");
  const nameShort = sniData([[0, n("a.example")]]);
  nameShort.writeUInt16BE(nameShort.length - 6, 3);
  assert.equal(clientHelloName(hello({ sniRaw: nameShort })), null, "a name length one short (a byte left in the list)");
  for (const bad of ["", "a.example.", ".a.example", "a..example", "a_b.example", "a example", "a.example\u0000", "é.example", "a".repeat(254)]) {
    assert.equal(clientHelloName(hello({ sni: bad })), null, `name ${JSON.stringify(bad.slice(0, 20))}`);
  }
  assert.deepEqual(clientHelloName(hello({ sni: `${"a".repeat(63)}.${"b".repeat(63)}.${"c".repeat(63)}.${"d".repeat(61)}` })), { name: `${"a".repeat(63)}.${"b".repeat(63)}.${"c".repeat(63)}.${"d".repeat(61)}` }, "253 bytes");
});

test("AT5 (b1a): a ClientHello of the largest record size is read, and one over it is refused", () => {
  const pad = (size) => [[0x0015, Buffer.alloc(size)]];
  const base = hello({ exts: pad(0) }).length - 5;
  assert.deepEqual(clientHelloName(hello({ exts: pad(CLIENT_HELLO_MAX_RECORD - base) })), { name: "a.example" }, "exactly 2^14");
  assert.equal(clientHelloName(hello({ exts: pad(CLIENT_HELLO_MAX_RECORD - base + 1) })), null, "2^14 + 1");
});
