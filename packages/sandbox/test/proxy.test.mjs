// M3.1-b (docs/modules/M3.1.md, decisions 3 and 5): the egress proxy against local fake upstreams (AT5–AT7).
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { once } from "node:events";
import { Duplex } from "node:stream";
import { connectServer, proxyConfig, clientHelloName, defaultDial } from "../dist/index.js";

/** A minimal TLS ClientHello record naming `sni` (or none), enough for the proxy's server_name check. */
function hello(sni, extra = [], tail = Buffer.alloc(0), after = Buffer.alloc(0), cs = Buffer.from([0x13, 0x01]), comp = Buffer.from([0]), sid = Buffer.alloc(0)) {
  const exts = [];
  if (sni !== null) {
    const n = Buffer.from(sni, "latin1");
    const body = Buffer.concat([Buffer.from([0, n.length + 3, 0]), Buffer.from([n.length >> 8, n.length & 255]), n]);
    body.writeUInt16BE(n.length + 3, 0);
    exts.push(Buffer.concat([Buffer.from([0, 0, body.length >> 8, body.length & 255]), body]));
  }
  for (const [type, data] of extra) exts.push(Buffer.concat([Buffer.from([type >> 8, type & 255, data.length >> 8, data.length & 255]), data]));
  const ext = Buffer.concat([...exts, tail]);
  const ch = Buffer.concat([Buffer.from([3, 3]), Buffer.alloc(32), Buffer.from([sid.length]), sid, Buffer.from([cs.length >> 8, cs.length & 255]), cs, Buffer.from([comp.length]), comp, Buffer.from([ext.length >> 8, ext.length & 255]), ext, after]);
  const hs = Buffer.concat([Buffer.from([1, 0, ch.length >> 8, ch.length & 255]), ch]);
  return Buffer.concat([Buffer.from([0x16, 3, 1, hs.length >> 8, hs.length & 255]), hs]);
}

const RUN = "11111111-2222-4333-8444-555555555555";
const TOKEN = "A".repeat(42) + "b";
const KEY = "sk-ant-api03-FAKEKEYFORTESTS0000000000";
const auth = (tok) => `Basic ${Buffer.from(`run:${tok}`).toString("base64")}`;
const PUBLIC = "93.184.216.34";

async function listen(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server.address().port;
}

/** A TCP echo upstream that counts its connections. */
async function echoUpstream() {
  const s = net.createServer((c) => { s.count += 1; c.on("error", () => {}); c.pipe(c); });
  s.count = 0;
  return { server: s, port: await listen(s) };
}

/** Send a raw CONNECT and return { status, socket } once the proxy's status line arrives. */
function connect(port, target, headers = {}, sockOpts = {}) {
  return new Promise((resolve, reject) => {
    const s = net.connect({ port, host: "127.0.0.1", ...sockOpts });
    let buf = "";
    s.on("error", reject);
    s.on("data", function onData(d) {
      buf += d.toString("latin1");
      const end = buf.indexOf("\r\n\r\n");
      if (end === -1) return;
      s.off("data", onData);
      resolve({ status: Number(buf.split(" ")[1]), head: buf.slice(0, end), socket: s });
    });
    s.on("end", () => { if (!buf.includes("\r\n\r\n")) resolve({ status: 0, head: buf, socket: s }); });
    const lines = [`CONNECT ${target} HTTP/1.1`, `Host: ${target}`, ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`)];
    s.write(lines.join("\r\n") + "\r\n\r\n");
  });
}

function proxy(extra = {}) {
  const logs = [];
  const looked = [];
  const up = extra.upstreamPort;
  const opts = {
    runId: RUN, token: TOKEN, hosts: ["listed.example", "internal.example", "mixed.example"], modelKey: KEY, log: (e) => logs.push(e),
    lookup: async (h) => {
      looked.push(h);
      return { "listed.example": [PUBLIC], "internal.example": ["10.0.0.5"], "mixed.example": [PUBLIC, "127.0.0.1"] }[h] ?? [];
    },
    dial: (_addr, port) => net.connect(up, "127.0.0.1"),
    ...extra,
  };
  return { opts, logs, looked };
}

test("AT5: CONNECT tunnels only to a listed host on 443 with the run's token", async () => {
  const echo = await echoUpstream();
  const dialled = [];
  const p = proxy({ upstreamPort: echo.port });
  p.opts.dial = (addr, port) => { dialled.push([addr, port]); return net.connect(echo.port, "127.0.0.1"); };
  const srv = connectServer(p.opts);
  const port = await listen(srv);
  try {
    const ok = await connect(port, "listed.example:443", { "Proxy-Authorization": auth(TOKEN) });
    assert.equal(ok.status, 200);
    const ch = hello("listed.example");
    ok.socket.write(ch);
    const [echoed] = await once(ok.socket, "data");
    assert.deepEqual(echoed, ch, "a ClientHello naming the CONNECT host is relayed");
    ok.socket.destroy();
    // Codex PR360-r1: a tunnel to a checked address relays only a ClientHello naming the CONNECT host itself.
    for (const bad of [hello("other.example"), hello(null), hello("listed.example", [[0xfe0d, Buffer.from([0])]]), Buffer.from("GET / HTTP/1.1\r\nHost: other.example\r\n\r\n")]) {
      const t2 = await connect(port, "listed.example:443", { "Proxy-Authorization": auth(TOKEN) });
      assert.equal(t2.status, 200);
      t2.socket.write(bad);
      await once(t2.socket, "close");
    }
    assert.deepEqual(clientHelloName(hello("a.example")), { name: "a.example" });
    assert.equal(clientHelloName(hello("a.example").subarray(0, 20)), "more");
    // Codex PR360-r2: an extension block that stops short of the handshake's end, or leaves 1-3 bytes that cannot form an
    // extension header, is malformed and refused even when it names the listed host.
    for (const n of [1, 2, 3]) assert.equal(clientHelloName(hello("a.example", [], Buffer.alloc(n))), null, `tail ${n}`);
    for (const n of [1, 4]) assert.equal(clientHelloName(hello("a.example", [], Buffer.alloc(0), Buffer.alloc(n))), null, `after ${n}`);
    assert.deepEqual(clientHelloName(hello("a.example", [[0x000a, Buffer.from([0, 2, 0, 0x1d])]])), { name: "a.example" });
    // Codex PR362-r2: an extension type that repeats is malformed, whatever the type.
    const groups = [0x000a, Buffer.from([0, 2, 0, 0x1d])];
    assert.equal(clientHelloName(hello("a.example", [groups, groups])), null, "a repeated supported_groups");
    // Codex PR362-r1: the vectors before the extensions are checked for shape, not only skipped by length.
    const none = Buffer.alloc(0);
    assert.equal(clientHelloName(hello("a.example", [], none, none, Buffer.alloc(0))), null, "an empty cipher-suite list");
    assert.equal(clientHelloName(hello("a.example", [], none, none, Buffer.from([0x13, 0x01, 0x13]))), null, "a half cipher suite");
    assert.equal(clientHelloName(hello("a.example", [], none, none, Buffer.from([0x13, 0x01]), Buffer.alloc(0))), null, "no compression method");
    assert.equal(clientHelloName(hello("a.example", [], none, none, Buffer.from([0x13, 0x01]), Buffer.from([0]), Buffer.alloc(33))), null, "a 33-byte session id");
    assert.deepEqual(clientHelloName(hello("a.example", [], none, none, Buffer.from([0x13, 0x01, 0x13, 0x02]), Buffer.from([0]), Buffer.alloc(32))), { name: "a.example" }, "a usual TLS 1.3 shape");
    assert.ok(p.logs.some((l) => l.reason === "sni"));
    assert.ok(dialled.length === 5 && dialled.every(([a, pt]) => a === PUBLIC && pt === 443), "the checked address is dialled, not the name");
    for (const [target, headers, status] of [
      ["unlisted.example:443", { "Proxy-Authorization": auth(TOKEN) }, 403],
      ["internal.example:443", { "Proxy-Authorization": auth(TOKEN) }, 403],
      ["mixed.example:443", { "Proxy-Authorization": auth(TOKEN) }, 403],
      ["listed.example:80", { "Proxy-Authorization": auth(TOKEN) }, 403],
      ["93.184.216.34:443", { "Proxy-Authorization": auth(TOKEN) }, 403],
      ["[::1]:443", { "Proxy-Authorization": auth(TOKEN) }, 403],
      ["listed.example:443", {}, 407],
      ["listed.example:443", { "Proxy-Authorization": auth("B".repeat(43)) }, 407],
      ["listed.example:443", { "Proxy-Authorization": auth(TOKEN + "x") }, 407],
      ["listed.example:443", { "Proxy-Authorization": `Basic ${Buffer.from(`user:${TOKEN}`).toString("base64")}` }, 407],
      ["listed.example:443", { "Proxy-Authorization": `Bearer ${TOKEN}` }, 407],
      // Codex PR362-r2 (low): only the canonical base64 spelling of the credential (padding included) is accepted.
      ["listed.example:443", { "Proxy-Authorization": auth(TOKEN).replace(/=+$/, "") }, 407],
    ]) {
      const r = await connect(port, target, headers);
      assert.equal(r.status, status, `${target} ${JSON.stringify(headers)}`);
      r.socket.destroy();
    }
    // Codex PR362-r1: a valid ClientHello arriving in one chunk with TLS 1.3 early-data records after it (more than one
    // record's worth in all) is relayed whole; the size limit is the first record's, not the chunk's.
    const early = await connect(port, "listed.example:443", { "Proxy-Authorization": auth(TOKEN) });
    const rec = (n) => Buffer.concat([Buffer.from([0x17, 3, 3, n >> 8, n & 255]), Buffer.alloc(n, 7)]);
    const burst = Buffer.concat([hello("listed.example"), rec(16384), rec(4000)]);
    early.socket.write(burst);
    let back = 0;
    for await (const d of early.socket) { back += d.length; if (back >= burst.length) break; }
    assert.equal(back, burst.length);
    early.socket.destroy();
    assert.equal(echo.server.count, 6, "only authorised, listed CONNECTs were dialled (two relayed, four refused at the ClientHello)");
    assert.ok(!p.looked.includes("unlisted.example"), "an unlisted name is never resolved");
    const reasons = p.logs.map((l) => `${l.host}:${l.port} ${l.decision} ${l.reason}`);
    assert.ok(reasons.includes("listed.example:443 allow listed"));
    assert.ok(reasons.includes("internal.example:443 deny internal-address"));
    assert.ok(reasons.includes("(unlisted):443 deny not-listed"));
    assert.ok(!reasons.some((r) => r.startsWith("unlisted.example")), "a refused name is never logged as sent");
    assert.ok(reasons.includes("listed.example:443 deny token"));
    for (const l of p.logs) assert.deepEqual(Object.keys(l).sort(), ["decision", "host", "port", "reason", "runId"]);
    assert.ok(!JSON.stringify(p.logs).includes(TOKEN), "no token in a log line");
    // Pre-review: a refused CONNECT socket is closed even when the client never closes its side.
    // Codex PR364-r1 (low): the client really allows half-open, so only the proxy's backstop (1 s) can close it. After
    // the proxy's FIN, TCP has no packet that tells a half-open peer of a later close, so the proxy's own count of open
    // sockets is what is checked: still open before the backstop, closed after it.
    const conns = () => new Promise((r) => srv.getConnections((_e, n) => r(n)));
    const held = await connect(port, "unlisted.example:443", { "Proxy-Authorization": auth(TOKEN) }, { allowHalfOpen: true });
    held.socket.on("end", () => {}); // keep our side open (half-open)
    await new Promise((r) => setTimeout(r, 500));
    assert.equal(await conns(), 1, "the refused socket is still open before the backstop");
    await new Promise((r) => setTimeout(r, 900));
    assert.equal(await conns(), 0, "the proxy's backstop closed the refused socket though the client never closed");
    held.socket.destroy();
    // A plain HTTP request through the proxy is refused.
    const res = await fetch(`http://127.0.0.1:${port}/`, { headers: { "proxy-authorization": auth(TOKEN) } });
    assert.equal(res.status, 405);
  } finally {
    srv.close();
    echo.server.close();
  }
});

test("b1 settings (pre-review, not AT6): the proxy's settings are checked before it listens, and the key comes from its file", () => {
  const env = { DEVOS_RUN_ID: RUN, DEVOS_PROXY_TOKEN: TOKEN, DEVOS_EGRESS_HOSTS: "registry.npmjs.org,api.example" };
  const cfg = proxyConfig(env, () => `${KEY}\n`);
  assert.deepEqual(proxyConfig({ ...env, DEVOS_EGRESS_HOSTS: "" }, () => KEY).hosts, [], "an empty variable is an empty list");
  assert.deepEqual(cfg, { runId: RUN, token: TOKEN, hosts: ["registry.npmjs.org", "api.example"], modelKey: KEY });
  for (const [e, read, reason] of [
    [{ ...env, DEVOS_RUN_ID: "x" }, () => KEY, "run id"],
    [{ ...env, DEVOS_PROXY_TOKEN: "short" }, () => KEY, "token"],
    [{ ...env, DEVOS_EGRESS_HOSTS: "Evil.example" }, () => KEY, "hosts"],
    [{ ...env, DEVOS_EGRESS_HOSTS: "10.0.0.1:443" }, () => KEY, "hosts"],
    // Codex PR362-r2 (low): an empty entry, a malformed name or an IP literal fails before anything listens.
    [{ ...env, DEVOS_EGRESS_HOSTS: "bad..example" }, () => KEY, "hosts"],
    [{ ...env, DEVOS_EGRESS_HOSTS: "a.example,,b.example" }, () => KEY, "hosts"],
    [{ ...env, DEVOS_EGRESS_HOSTS: "a.example," }, () => KEY, "hosts"],
    [{ ...env, DEVOS_EGRESS_HOSTS: "10.0.0.1" }, () => KEY, "hosts"],
    [{ ...env, DEVOS_EGRESS_HOSTS: "-a.example" }, () => KEY, "hosts"],
    [env, () => { throw new Error("EACCES"); }, "key file unreadable"],
    [env, () => "", "key file content"],
    [env, () => "sk ant", "key file content"],
    [env, () => "sk\u0000x", "key file content"],
    // Codex PR367-r1: only letters, digits, - and _, which JSON and SSE never escape, so the key scan sees every echo.
    [env, () => 'sk-ant-api03-"quoted"0000000000', "key file content"],
    [env, () => "sk-ant-api03-back\\slash000000000", "key file content"],
    [env, () => "sk-ant-api03-slash/plus+000000000", "key file content"],
    [env, () => "sk-ant-short", "key file content"],
  ]) {
    const r = proxyConfig(e, read);
    assert.deepEqual(r, { error: reason }, reason);
    assert.ok(!JSON.stringify(r).includes(TOKEN) && !JSON.stringify(r).includes(KEY));
  }
});

test("AT7 (CONNECT): every tunnel has a connect and an idle timeout, and nothing is retried", async () => {
  const fast = { connectTimeoutMs: 300, idleTimeoutMs: 300 };
  // A resolver that never answers is cut at the connect timeout.
  const p1 = proxy({ ...fast, lookup: () => new Promise(() => {}) });
  const s1 = connectServer(p1.opts);
  const port1 = await listen(s1);
  // An upstream that never completes the TCP connect is cut at the connect timeout.
  let dials = 0;
  const p2 = proxy({ ...fast, dial: () => { dials += 1; return new net.Socket(); } });
  const s2 = connectServer(p2.opts);
  const port2 = await listen(s2);
  // A tunnel whose upstream accepts and then stalls is closed at the idle timeout.
  const silent = net.createServer((c) => { silent.count += 1; c.on("error", () => {}); });
  silent.count = 0;
  const silentPort = await listen(silent);
  const p3 = proxy({ ...fast, upstreamPort: silentPort });
  const s3 = connectServer(p3.opts);
  const port3 = await listen(s3);
  try {
    let t = Date.now();
    const r1 = await connect(port1, "listed.example:443", { "Proxy-Authorization": auth(TOKEN) });
    assert.equal(r1.status, 502);
    assert.ok(Date.now() - t < 3000);
    r1.socket.destroy();
    assert.deepEqual(p1.logs.map((l) => `${l.decision} ${l.reason}`), ["deny lookup-timeout"], "a lookup timeout is logged as one");
    t = Date.now();
    const r2 = await connect(port2, "listed.example:443", { "Proxy-Authorization": auth(TOKEN) });
    assert.equal(r2.status, 502);
    assert.ok(Date.now() - t < 3000);
    assert.equal(dials, 1, "no retry after a connect timeout");
    r2.socket.destroy();
    const r3 = await connect(port3, "listed.example:443", { "Proxy-Authorization": auth(TOKEN) });
    assert.equal(r3.status, 200);
    t = Date.now();
    await once(r3.socket, "close");
    assert.ok(Date.now() - t < 3000, "an idle tunnel is closed");
    assert.equal(silent.count, 1, "no retry after an idle timeout");
    // Codex PR362-r2: a tunnel that goes idle before any ClientHello still gets exactly one decision line.
    assert.deepEqual(p3.logs.map((l) => `${l.decision} ${l.reason}`), ["deny sni"]);
    // So does one whose client leaves before sending a complete ClientHello.
    const r4 = await connect(port3, "listed.example:443", { "Proxy-Authorization": auth(TOKEN) });
    assert.equal(r4.status, 200);
    r4.socket.write(hello("listed.example").subarray(0, 20));
    await new Promise((r) => setTimeout(r, 50));
    r4.socket.destroy();
    await new Promise((r) => setTimeout(r, 100));
    assert.deepEqual(p3.logs.map((l) => `${l.decision} ${l.reason}`), ["deny sni", "deny sni"]);
  } finally {
    for (const s of [s1, s2, s3, silent]) s.close();
  }
});

test("AT5 (Codex PR362-r1): a clean upstream close never truncates a response still queued for a slow client", async () => {
  // An upstream that answers with one large chunk and closes cleanly at once: the chunk is still in the proxy's write
  // queue towards a client that is not reading yet when the upstream's close arrives. The old handler destroyed the
  // client there and dropped it; now the client is ended gracefully and gets every byte before the FIN.
  const SIZE = 6 * 1024 * 1024;
  const p = proxy();
  p.opts.dial = () => {
    const fake = new Duplex({
      allowHalfOpen: false,
      read() {},
      write(_chunk, _enc, cb) { if (!fake.answered) { fake.answered = true; fake.push(Buffer.alloc(SIZE, 1)); fake.push(null); } cb(); },
    });
    fake.setTimeout = () => fake;
    setImmediate(() => fake.emit("connect"));
    return fake;
  };
  const srv = connectServer(p.opts);
  const port = await listen(srv);
  try {
    const t = await connect(port, "listed.example:443", { "Proxy-Authorization": auth(TOKEN) });
    assert.equal(t.status, 200);
    t.socket.pause();
    t.socket.write(hello("listed.example"));
    await new Promise((r) => setTimeout(r, 300));
    let got = 0;
    t.socket.on("data", (d) => { got += d.length; });
    const ended = new Promise((r) => { t.socket.once("end", r); t.socket.once("close", r); });
    t.socket.resume();
    await ended;
    assert.equal(got, SIZE, "every byte the upstream sent reaches the client before the FIN");
    t.socket.destroy();
  } finally {
    srv.close();
  }
});

test("AT5 (design note \"Every dialled attempt has exactly one decision line\"): every way an attempt ends writes one line", async () => {
  const lines = (p) => p.logs.map((l) => `${l.decision} ${l.reason}`);
  const settle = () => new Promise((r) => setTimeout(r, 400));
  const authd = { "Proxy-Authorization": auth(TOKEN) };
  // A raw CONNECT whose client goes away (reset, or a half-open end) before any reply arrives.
  const leave = async (port, how) => {
    const s = net.connect(port, "127.0.0.1");
    s.on("error", () => {});
    await once(s, "connect");
    s.write(`CONNECT listed.example:443 HTTP/1.1\r\nHost: listed.example:443\r\nProxy-Authorization: ${auth(TOKEN)}\r\n\r\n`);
    await new Promise((r) => setTimeout(r, 50));
    if (how === "reset") s.resetAndDestroy(); else s.end();
  };
  const servers = [];
  try {
    // 1. The client leaves during a slow lookup: one line, and nothing is dialled.
    let dials = 0;
    const slowLookup = proxy({ lookup: () => new Promise((r) => setTimeout(() => r([PUBLIC]), 150)), dial: () => { dials += 1; return new net.Socket(); } });
    const s1 = connectServer(slowLookup.opts); servers.push(s1);
    const port1 = await listen(s1);
    await leave(port1, "reset");
    await settle();
    assert.deepEqual(lines(slowLookup), ["deny client-closed"]);
    assert.equal(dials, 0, "never dial for a client that has gone");
    // 2. The client resets while the dial is in flight; the upstream then connects, or refuses.
    for (const outcome of ["connect", "refuse"]) {
      const p = proxy();
      p.opts.dial = () => {
        const fake = new Duplex({ read() {}, write(_c, _e, cb) { cb(); } });
        fake.setTimeout = () => fake;
        setTimeout(() => (outcome === "connect" ? fake.emit("connect") : fake.destroy(new Error("ECONNREFUSED"))), 150);
        return fake;
      };
      const srv = connectServer(p.opts); servers.push(srv);
      const port = await listen(srv);
      await leave(port, "reset");
      await settle();
      assert.deepEqual(lines(p), ["deny client-closed"], outcome);
    }
    // 3. A half-open end with no data, during the lookup and after the 200.
    const halfLookup = proxy({ lookup: () => new Promise((r) => setTimeout(() => r([PUBLIC]), 150)) });
    const s3 = connectServer(halfLookup.opts); servers.push(s3);
    await leave(await listen(s3), "end");
    await settle();
    assert.deepEqual(lines(halfLookup), ["deny client-closed"]);
    const echo = await echoUpstream(); servers.push(echo.server);
    const halfOpen = proxy({ upstreamPort: echo.port });
    const s4 = connectServer(halfOpen.opts); servers.push(s4);
    const t4 = await connect(await listen(s4), "listed.example:443", authd);
    assert.equal(t4.status, 200);
    t4.socket.end();
    await settle();
    assert.deepEqual(lines(halfOpen), ["deny sni"]);
    // 4. The upstream closes before the ClientHello is checked.
    const closer = net.createServer((c) => { c.on("error", () => {}); c.end(); }); servers.push(closer);
    const upClose = proxy({ upstreamPort: await listen(closer) });
    const s5 = connectServer(upClose.opts); servers.push(s5);
    const t5 = await connect(await listen(s5), "listed.example:443", authd);
    assert.equal(t5.status, 200);
    t5.socket.on("error", () => {});
    await settle();
    assert.deepEqual(lines(upClose), ["deny sni"]);
    t5.socket.destroy();
  } finally {
    for (const s of servers) s.close();
  }
});

test("AT7 (design note \"One attempt, one state machine\", PR362-r3): the upstream is owned from the dial, and draining resets on progress", async () => {
  // 1. The client leaves while the dial is in flight: the pending upstream is destroyed at once, not when it connects.
  const pending = [];
  const p1 = proxy({ connectTimeoutMs: 5000 });
  p1.opts.dial = () => {
    const fake = new Duplex({ read() {}, write(_c, _e, cb) { cb(); } });
    fake.setTimeout = () => fake;
    pending.push(fake);
    return fake; // never connects
  };
  const s1 = connectServer(p1.opts);
  const port1 = await listen(s1);
  // 2. A slow but steadily reading client gets every byte after a clean upstream close, although draining takes many
  //    idle periods: the idle timer measures inactivity and is reset by each completed write.
  const SIZE = 24 * 1024 * 1024;
  const IDLE = 1000;
  const p2 = proxy({ idleTimeoutMs: IDLE });
  p2.opts.dial = () => {
    const fake = new Duplex({
      allowHalfOpen: true,
      read() {},
      write(_chunk, _enc, cb) { if (!fake.answered) { fake.answered = true; fake.push(Buffer.alloc(SIZE, 2)); fake.push(null); } cb(); },
    });
    fake.setTimeout = () => fake;
    setImmediate(() => fake.emit("connect"));
    return fake;
  };
  const s2 = connectServer(p2.opts);
  const port2 = await listen(s2);
  try {
    const s = net.connect(port1, "127.0.0.1");
    s.on("error", () => {});
    await once(s, "connect");
    s.write(`CONNECT listed.example:443 HTTP/1.1\r\nHost: listed.example:443\r\nProxy-Authorization: ${auth(TOKEN)}\r\n\r\n`);
    while (pending.length === 0) await new Promise((r) => setTimeout(r, 10));
    s.resetAndDestroy();
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(pending[0].destroyed, true, "the pending upstream is destroyed when the client leaves during the dial");
    assert.deepEqual(p1.logs.map((l) => `${l.decision} ${l.reason}`), ["deny client-closed"]);

    const t = await connect(port2, "listed.example:443", { "Proxy-Authorization": auth(TOKEN) });
    assert.equal(t.status, 200);
    t.socket.pause();
    t.socket.write(hello("listed.example"));
    let got = 0;
    let burst = 0;
    t.socket.on("data", (d) => { got += d.length; burst += d.length; if (burst >= 256 * 1024) t.socket.pause(); });
    const started = Date.now();
    const ended = new Promise((r) => { t.socket.once("end", r); t.socket.once("close", r); });
    // About 256 KiB every 40 ms: steady progress, far slower than the proxy writes, so the answer takes several idle
    // periods to drain (the kernel wakes a blocked writer only once about half its send buffer is free).
    const tick = setInterval(() => { burst = 0; t.socket.resume(); }, 40);
    await ended;
    clearInterval(tick);
    assert.equal(got, SIZE, "every byte reaches the slow client");
    assert.ok(Date.now() - started > 2 * IDLE, `draining outlived two idle periods (${Date.now() - started} ms)`);
    assert.deepEqual(p2.logs.map((l) => `${l.decision} ${l.reason}`), ["allow listed"]);
    t.socket.destroy();
  } finally {
    s1.close();
    s2.close();
  }
});

test("AT5 (pre-review b1b): a server that answers and ends while the client is still sending loses no response byte", async () => {
  // A real upstream that answers 8 MiB on the first bytes and ends its side at once, while the client keeps uploading:
  // through the proxy's default dial the client gets every byte, and the attempt still has exactly one line.
  const SIZE = 8 * 1024 * 1024;
  const up = net.createServer((c) => { c.on("error", () => {}); c.once("data", () => c.end(Buffer.alloc(SIZE, 3))); });
  const upPort = await listen(up);
  const p = proxy({ dial: () => defaultDial("127.0.0.1", upPort) });
  const srv = connectServer(p.opts);
  const port = await listen(srv);
  try {
    const t = await connect(port, "listed.example:443", { "Proxy-Authorization": auth(TOKEN) });
    assert.equal(t.status, 200);
    t.socket.on("error", () => {});
    t.socket.pause();
    t.socket.write(Buffer.concat([hello("listed.example"), Buffer.alloc(100 * 1024, 9)]));
    const more = setInterval(() => t.socket.write(Buffer.alloc(64 * 1024, 9)), 5);
    await new Promise((r) => setTimeout(r, 300));
    let got = 0;
    t.socket.on("data", (d) => { got += d.length; });
    const ended = new Promise((r) => { t.socket.once("end", r); t.socket.once("close", r); setTimeout(r, 20_000).unref(); });
    t.socket.resume();
    await ended;
    clearInterval(more);
    assert.equal(got, SIZE, "every response byte reaches the client");
    assert.deepEqual(p.logs.map((l) => `${l.decision} ${l.reason}`), ["allow listed"]);
    t.socket.destroy();
    // The same with an upstream whose write side ends with its read side (net.connect's default, allowHalfOpen false),
    // while a slice of the client's upload is still being written: the write that fails ends only the upload.
    const p2 = proxy();
    p2.opts.dial = () => {
      const fake = new Duplex({
        allowHalfOpen: false,
        read() {},
        write(_c, _e, cb) { if (!fake.answered) { fake.answered = true; fake.push(Buffer.alloc(SIZE, 3)); fake.push(null); setTimeout(cb, 50); } else cb(); },
      });
      // Pre-review b1b (low): record the fake's error, so the case proves the upload's write really failed.
      fake.on("error", (err) => { writeErrors.push(err.code ?? err.message); });
      fake.setTimeout = () => fake;
      setImmediate(() => fake.emit("connect"));
      return fake;
    };
    const writeErrors = [];
    const srv2 = connectServer(p2.opts);
    const t2 = await connect(await listen(srv2), "listed.example:443", { "Proxy-Authorization": auth(TOKEN) });
    t2.socket.on("error", () => {});
    t2.socket.pause();
    t2.socket.write(Buffer.concat([hello("listed.example"), Buffer.alloc(100 * 1024, 5)]));
    await new Promise((r) => setTimeout(r, 300));
    let got2 = 0;
    t2.socket.on("data", (d) => { got2 += d.length; });
    const ended2 = new Promise((r) => { t2.socket.once("end", r); t2.socket.once("close", r); setTimeout(r, 20_000).unref(); });
    t2.socket.resume();
    await ended2;
    assert.equal(got2, SIZE, "every response byte reaches the client after the upload's write fails");
    assert.ok(writeErrors.length > 0, "the upstream write failed during the upload");
    assert.deepEqual(p2.logs.map((l) => `${l.decision} ${l.reason}`), ["allow listed"]);
    t2.socket.destroy();
    srv2.close();
  } finally {
    srv.close();
    up.close();
  }
});

test("AT7 (pre-review b1b): a tunnel whose upstream stalls after a valid ClientHello is cut at the idle limit, not before", async () => {
  const IDLE = 400;
  const silent = net.createServer((c) => { silent.count += 1; c.on("error", () => {}); c.on("data", () => {}); });
  silent.count = 0;
  const silentPort = await listen(silent);
  const p = proxy({ idleTimeoutMs: IDLE, upstreamPort: silentPort });
  const srv = connectServer(p.opts);
  const port = await listen(srv);
  try {
    const t = await connect(port, "listed.example:443", { "Proxy-Authorization": auth(TOKEN) });
    assert.equal(t.status, 200);
    t.socket.on("error", () => {});
    t.socket.write(hello("listed.example"));
    const sent = Date.now();
    await once(t.socket, "close");
    const took = Date.now() - sent;
    assert.ok(took >= IDLE - 50, `cut at or after the idle limit (${took} ms)`);
    assert.ok(took < IDLE + 2000, `cut soon after the idle limit (${took} ms)`);
    assert.deepEqual(p.logs.map((l) => `${l.decision} ${l.reason}`), ["allow listed"], "relaying had started");
    assert.equal(silent.count, 1, "no retry after an idle timeout");
  } finally {
    srv.close();
    silent.close();
  }
});

test("AT5 (pre-review b1b): a client half-close while relaying reaches the upstream after every byte", async () => {
  const UPLOAD = 3 * 1024 * 1024;
  let resolveUp;
  const upDone = new Promise((r) => { resolveUp = r; });
  const up = net.createServer({ allowHalfOpen: true }, (c) => {
    let n = 0;
    c.on("error", () => {});
    c.on("data", (d) => { n += d.length; });
    c.on("end", () => { resolveUp(n); c.end("bye"); });
  });
  const upPort = await listen(up);
  const p = proxy({ dial: () => defaultDial("127.0.0.1", upPort) });
  const srv = connectServer(p.opts);
  const port = await listen(srv);
  try {
    const t = await connect(port, "listed.example:443", { "Proxy-Authorization": auth(TOKEN) });
    assert.equal(t.status, 200);
    t.socket.on("error", () => {});
    const first = hello("listed.example");
    let reply = "";
    t.socket.on("data", (d) => { reply += d.toString("latin1"); });
    const ended = new Promise((r) => { t.socket.once("end", r); setTimeout(r, 10_000).unref(); });
    t.socket.end(Buffer.concat([first, Buffer.alloc(UPLOAD, 7)]));
    const timeout = new Promise((r) => setTimeout(() => r(-1), 10_000).unref());
    assert.equal(await Promise.race([upDone, timeout]), first.length + UPLOAD, "the upstream gets every byte, then its EOF");
    await ended;
    assert.equal(reply, "bye", "the upstream's answer after the half-close still reaches the client");
    assert.deepEqual(p.logs.map((l) => `${l.decision} ${l.reason}`), ["allow listed"]);
    t.socket.destroy();
  } finally {
    srv.close();
    up.close();
  }
});

test("AT5 (pre-review b1b): an upstream that closes without an error before connecting is logged as connect-failed", async () => {
  const p = proxy();
  p.opts.dial = () => {
    const fake = new Duplex({ read() {}, write(_c, _e, cb) { cb(); } });
    fake.setTimeout = () => fake;
    setImmediate(() => fake.destroy());
    return fake;
  };
  const srv = connectServer(p.opts);
  try {
    const r = await connect(await listen(srv), "listed.example:443", { "Proxy-Authorization": auth(TOKEN) });
    assert.equal(r.status, 502);
    r.socket.destroy();
    assert.deepEqual(p.logs.map((l) => `${l.decision} ${l.reason}`), ["deny connect-failed"]);
  } finally {
    srv.close();
  }
});

test("AT7 (pre-review b1b): a draining client that never reads but keeps sending is cut by the backstop", async () => {
  const IDLE = 150;
  // The answer arrives as one chunk followed by its end, so the attempt is draining while most of it is still held.
  const SIZE = 32 * 1024 * 1024;
  const p = proxy({ idleTimeoutMs: IDLE });
  p.opts.dial = () => {
    const fake = new Duplex({
      allowHalfOpen: true,
      read() {},
      write(_chunk, _enc, cb) { if (!fake.answered) { fake.answered = true; fake.push(Buffer.alloc(SIZE, 4)); fake.push(null); } cb(); },
    });
    fake.on("error", () => {});
    fake.setTimeout = () => fake;
    setImmediate(() => fake.emit("connect"));
    return fake;
  };
  const srv = connectServer(p.opts);
  const port = await listen(srv);
  let drip = null;
  try {
    const t = await connect(port, "listed.example:443", { "Proxy-Authorization": auth(TOKEN) });
    assert.equal(t.status, 200);
    t.socket.on("error", () => {});
    t.socket.pause(); // never reads
    t.socket.write(hello("listed.example"));
    drip = setInterval(() => { if (!t.socket.destroyed) t.socket.write(Buffer.from([1])); }, IDLE / 3);
    const started = Date.now();
    const closed = await Promise.race([new Promise((r) => t.socket.once("close", () => r(true))), new Promise((r) => setTimeout(() => r(false), 10_000).unref())]);
    assert.equal(closed, true, "the tunnel is closed by the backstop");
    assert.ok(Date.now() - started < IDLE * 10 + 3000, `closed near the backstop (${Date.now() - started} ms)`);
    assert.deepEqual(p.logs.map((l) => `${l.decision} ${l.reason}`), ["allow listed"]);
    t.socket.destroy();
  } finally {
    if (drip !== null) clearInterval(drip);
    srv.close();
  }
});

test("AT5/AT7 (Codex PR364-r1): bytes before the 200, a half-close while draining, and an upload stalled while draining", async () => {
  // 1. A CONNECT whose own packet carries more than one record is refused before any lookup.
  const p1 = proxy();
  const s1 = connectServer(p1.opts);
  const port1 = await listen(s1);
  // 2. After the upstream has answered and ended, the client's half-close reaches the upstream as an end, not a teardown.
  const p2 = proxy();
  let upEnded = false;
  p2.opts.dial = () => {
    const fake = new Duplex({
      allowHalfOpen: true,
      read() {},
      write(_c, _e, cb) { if (!fake.answered) { fake.answered = true; fake.push(Buffer.from("answer")); fake.push(null); } cb(); },
      final(cb) { upEnded = true; cb(); },
    });
    fake.on("error", () => {});
    fake.setTimeout = () => fake;
    setImmediate(() => fake.emit("connect"));
    return fake;
  };
  const s2 = connectServer(p2.opts);
  const port2 = await listen(s2);
  // 3. After the upstream has answered and ended, an upload it stops reading is cut at the idle limit, not the backstop.
  const IDLE = 300;
  const p3 = proxy({ idleTimeoutMs: IDLE });
  let upGone = 0; // when the attempt released its upstream (the proxy's own end of the attempt)
  p3.opts.dial = () => {
    const fake = new Duplex({
      allowHalfOpen: true,
      read() {},
      write(_c, _e, cb) { if (!fake.answered) { fake.answered = true; fake.push(Buffer.from("answer")); fake.push(null); cb(); } }, // then never reads
      destroy(_e, cb) { upGone = Date.now(); cb(); },
    });
    fake.on("error", () => {});
    fake.setTimeout = () => fake;
    setImmediate(() => fake.emit("connect"));
    return fake;
  };
  const s3 = connectServer(p3.opts);
  const port3 = await listen(s3);
  try {
    const c = net.connect(port1, "127.0.0.1");
    c.on("error", () => {});
    await once(c, "connect");
    let reply = "";
    c.on("data", (d) => { reply += d.toString("latin1"); });
    c.write(Buffer.concat([Buffer.from(`CONNECT listed.example:443 HTTP/1.1\r\nHost: listed.example:443\r\nProxy-Authorization: ${auth(TOKEN)}\r\n\r\n`), Buffer.alloc(5 + 16384 + 1, 0x16)]));
    await new Promise((r) => { c.once("close", r); setTimeout(r, 3000).unref(); });
    assert.ok(!reply.startsWith("HTTP/1.1 200"), "no 200 for an oversized head");
    assert.deepEqual(p1.looked, [], "nothing resolved");
    assert.deepEqual(p1.logs.map((l) => `${l.decision} ${l.reason}`), ["deny sni"]);
    c.destroy();

    const t2 = await connect(port2, "listed.example:443", { "Proxy-Authorization": auth(TOKEN) }, { allowHalfOpen: true });
    t2.socket.on("error", () => {});
    t2.socket.write(hello("listed.example"));
    t2.socket.resume();
    await new Promise((r) => { t2.socket.once("end", r); setTimeout(r, 3000).unref(); });
    t2.socket.end(Buffer.from("more upload"));
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(upEnded, true, "the half-close while draining reached the upstream as an end");
    assert.deepEqual(p2.logs.map((l) => `${l.decision} ${l.reason}`), ["allow listed"]);
    t2.socket.destroy();

    // The client allows half-open, so the proxy's FIN after the answer does not end its upload.
    const t3 = await connect(port3, "listed.example:443", { "Proxy-Authorization": auth(TOKEN) }, { allowHalfOpen: true });
    t3.socket.on("error", () => {});
    t3.socket.on("end", () => {});
    t3.socket.resume();
    t3.socket.write(hello("listed.example"));
    await new Promise((r) => setTimeout(r, 100));
    const started = Date.now();
    t3.socket.write(Buffer.alloc(1024 * 1024, 8));
    // The client may not see the close (it already has the proxy's FIN), so the proxy's release of the upstream is timed.
    for (let i = 0; i < 100 && upGone === 0; i += 1) await new Promise((r) => setTimeout(r, 50));
    const took = (upGone || Date.now()) - started;
    t3.socket.destroy();
    assert.ok(upGone > started, "the attempt was still open when the upload started");
    assert.ok(took >= IDLE - 50 && took < IDLE * 10 - 500, `a stalled upload is cut near the idle limit, not the backstop (${took} ms)`);
    assert.deepEqual(p3.logs.map((l) => `${l.decision} ${l.reason}`), ["allow listed"]);
  } finally {
    for (const s of [s1, s2, s3]) s.close();
  }
});

test("AT7 (design note \"A tunnel is idle only when both directions are\", pre-review r2): an upload the upstream holds back does not cut a download that is still moving", async () => {
  const IDLE = 300;
  const p = proxy({ idleTimeoutMs: IDLE });
  let upGone = 0;
  let iv = null;
  p.opts.dial = () => {
    let first = true;
    const fake = new Duplex({
      read() {},
      // Takes the ClientHello, then streams 1 KiB every 20 ms and never takes another upload chunk.
      write(_c, _e, cb) { if (first) { first = false; cb(); iv = setInterval(() => fake.push(Buffer.alloc(1024, 1)), 20); } },
      destroy(_e, cb) { upGone = Date.now(); clearInterval(iv); cb(); },
    });
    fake.setTimeout = () => fake;
    setImmediate(() => fake.emit("connect"));
    return fake;
  };
  const srv = connectServer(p.opts);
  const port = await listen(srv);
  try {
    const t = await connect(port, "listed.example:443", { "Proxy-Authorization": auth(TOKEN) });
    t.socket.on("error", () => {});
    t.socket.write(hello("listed.example"));
    let got = 0;
    t.socket.on("data", (d) => { got += d.length; });
    await new Promise((r) => setTimeout(r, 100));
    t.socket.write(Buffer.alloc(4 * 1024 * 1024, 7));
    await new Promise((r) => setTimeout(r, IDLE * 5));
    assert.equal(upGone, 0, "the tunnel is still open after five idle periods while the download moves");
    const before = got;
    await new Promise((r) => setTimeout(r, 200));
    assert.ok(got > before, "the download is still arriving");
    // Once the download stops too, the tunnel is cut at about one idle period (by the client socket's own idle timer or
    // the stall timer, whichever fires first; while relaying they agree).
    clearInterval(iv);
    const stopped = Date.now();
    for (let i = 0; i < 100 && upGone === 0; i += 1) await new Promise((r) => setTimeout(r, 25));
    assert.ok(upGone - stopped >= IDLE - 50 && upGone - stopped < IDLE * 3, `cut ${upGone - stopped} ms after both directions stopped`);
    assert.deepEqual(p.logs.map((l) => `${l.decision} ${l.reason}`), ["allow listed"]);
    t.socket.destroy();
  } finally {
    clearInterval(iv);
    srv.close();
  }
});

test("AT5 (pre-review r2): a held upload while draining releases the upstream but never truncates a response the client is still reading", async () => {
  const IDLE = 300;
  const SIZE = 2 * 1024 * 1024;
  const p = proxy({ idleTimeoutMs: IDLE });
  let upGone = 0;
  p.opts.dial = () => {
    const fake = new Duplex({
      allowHalfOpen: true,
      read() {},
      // Answers the ClientHello with 2 MiB and ends; never takes another upload chunk.
      write(_c, _e, cb) { if (!fake.answered) { fake.answered = true; fake.push(Buffer.alloc(SIZE, 3)); fake.push(null); cb(); } },
      destroy(_e, cb) { upGone = Date.now(); cb(); },
    });
    fake.on("error", () => {});
    fake.setTimeout = () => fake;
    setImmediate(() => fake.emit("connect"));
    return fake;
  };
  const srv = connectServer(p.opts);
  const port = await listen(srv);
  try {
    const t = await connect(port, "listed.example:443", { "Proxy-Authorization": auth(TOKEN) }, { allowHalfOpen: true });
    let got = 0;
    let ended = false;
    let err = null;
    t.socket.on("error", (e) => { err = e.code; });
    t.socket.on("end", () => { ended = true; });
    t.socket.pause();
    t.socket.on("readable", () => {});
    t.socket.write(hello("listed.example"));
    // A slow reader (64 KiB every 50 ms) that keeps uploading once the answer starts.
    let sent = false;
    const iv = setInterval(() => {
      const c = t.socket.read(64 * 1024) ?? t.socket.read();
      if (c !== null) got += c.length;
      if (got > 0 && !sent) { sent = true; t.socket.write(Buffer.alloc(1024 * 1024, 9)); }
    }, 50);
    const start = Date.now();
    while (!ended && err === null && Date.now() - start < 8000) await new Promise((r) => setTimeout(r, 25));
    clearInterval(iv);
    assert.equal(err, null);
    assert.equal(got, SIZE, "every response byte arrived");
    assert.ok(ended, "then the proxy's end");
    assert.ok(upGone > 0, "the upstream, which no longer took the upload, was released");
    assert.deepEqual(p.logs.map((l) => `${l.decision} ${l.reason}`), ["allow listed"]);
    t.socket.destroy();
  } finally {
    srv.close();
  }
});

test("AT5 (Codex PR364-r2): a client that closes while draining still delivers its last upload chunk and half-close", async () => {
  const p = proxy();
  let upBytes = 0;
  let upEnded = false;
  let upGone = false;
  p.opts.dial = () => {
    const fake = new Duplex({
      allowHalfOpen: true,
      read() {},
      // Answers and ends at once; every later chunk is taken slowly (backpressure), so the client closes first.
      write(c, _e, cb) {
        if (!fake.answered) { fake.answered = true; fake.push(Buffer.from("answer")); fake.push(null); cb(); return; }
        setTimeout(() => { upBytes += c.length; cb(); }, 100);
      },
      final(cb) { upEnded = true; cb(); },
      destroy(_e, cb) { upGone = true; cb(); },
    });
    fake.on("error", () => {});
    fake.setTimeout = () => fake;
    setImmediate(() => fake.emit("connect"));
    return fake;
  };
  const srv = connectServer(p.opts);
  const port = await listen(srv);
  try {
    const t = await connect(port, "listed.example:443", { "Proxy-Authorization": auth(TOKEN) }, { allowHalfOpen: true });
    t.socket.on("error", () => {});
    t.socket.resume();
    t.socket.write(hello("listed.example"));
    await once(t.socket, "end"); // the proxy's FIN after the answer
    const N = 256 * 1024;
    t.socket.end(Buffer.alloc(N, 5)); // our FIN: both sides closed, so the proxy's client socket closes
    for (let i = 0; i < 80 && !upGone; i += 1) await new Promise((r) => setTimeout(r, 25));
    assert.equal(upBytes, N, "every upload byte reached the upstream");
    assert.equal(upEnded, true, "then the half-close");
    assert.deepEqual(p.logs.map((l) => `${l.decision} ${l.reason}`), ["allow listed"]);
  } finally {
    srv.close();
  }
});

test("AT7 (Codex PR364-r2): the lookup and the dial share one deadline, and a late lookup answer dials nothing", async () => {
  // A 300 ms lookup and a dial that never connects, with a 400 ms deadline: cut near 400 ms, not 300 + 400.
  const p1 = proxy({ connectTimeoutMs: 400, idleTimeoutMs: 400 });
  let dials1 = 0;
  p1.opts.lookup = () => new Promise((r) => setTimeout(() => r([PUBLIC]), 300));
  p1.opts.dial = () => { dials1 += 1; return new net.Socket(); };
  const s1 = connectServer(p1.opts);
  const port1 = await listen(s1);
  // A lookup answering at 400 ms with a 200 ms deadline.
  const p2 = proxy({ connectTimeoutMs: 200, idleTimeoutMs: 200 });
  let dials2 = 0;
  p2.opts.lookup = () => new Promise((r) => setTimeout(() => r([PUBLIC]), 400));
  p2.opts.dial = () => { dials2 += 1; return new net.Socket(); };
  const s2 = connectServer(p2.opts);
  const port2 = await listen(s2);
  try {
    const t = Date.now();
    const r1 = await connect(port1, "listed.example:443", { "Proxy-Authorization": auth(TOKEN) });
    const took = Date.now() - t;
    assert.equal(r1.status, 502);
    assert.ok(took < 650, `one shared deadline (${took} ms)`);
    assert.equal(dials1, 1);
    assert.deepEqual(p1.logs.map((l) => `${l.decision} ${l.reason}`), ["deny connect-timeout"]);
    r1.socket.destroy();
    const r2 = await connect(port2, "listed.example:443", { "Proxy-Authorization": auth(TOKEN) });
    assert.equal(r2.status, 502);
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(dials2, 0, "a lookup answer after the deadline starts no dial");
    assert.deepEqual(p2.logs.map((l) => `${l.decision} ${l.reason}`), ["deny lookup-timeout"]);
    r2.socket.destroy();
  } finally {
    s1.close();
    s2.close();
  }
});

test("AT7 (design note \"A deadline is checked, not only timed\", Codex PR364-r3): a ready answer that runs before an overdue timer starts nothing", async () => {
  const busy = (ms) => { const t = performance.now(); while (performance.now() - t < ms); };
  // The lookup blocks the event loop past the 100 ms deadline, then answers at once: its answer runs before the overdue timer.
  const p1 = proxy({ connectTimeoutMs: 100, idleTimeoutMs: 1000 });
  let dials1 = 0;
  p1.opts.lookup = () => { busy(150); return Promise.resolve([PUBLIC]); };
  p1.opts.dial = () => { dials1 += 1; return new net.Socket(); };
  const s1 = connectServer(p1.opts);
  const port1 = await listen(s1);
  // The dial blocks past the deadline and reports `connect` on the next tick, before the overdue timer.
  const p2 = proxy({ connectTimeoutMs: 100, idleTimeoutMs: 1000 });
  p2.opts.dial = () => {
    const sock = new net.Socket();
    busy(150);
    process.nextTick(() => sock.emit("connect"));
    return sock;
  };
  const s2 = connectServer(p2.opts);
  const port2 = await listen(s2);
  try {
    const r1 = await connect(port1, "listed.example:443", { "Proxy-Authorization": auth(TOKEN) });
    assert.equal(r1.status, 502);
    assert.equal(dials1, 0, "an answer past the deadline starts no dial");
    assert.deepEqual(p1.logs.map((l) => `${l.decision} ${l.reason}`), ["deny lookup-timeout"]);
    r1.socket.destroy();
    const r2 = await connect(port2, "listed.example:443", { "Proxy-Authorization": auth(TOKEN) });
    assert.equal(r2.status, 502, "a connect reported past the deadline sends no 200");
    assert.deepEqual(p2.logs.map((l) => `${l.decision} ${l.reason}`), ["deny connect-timeout"]);
    r2.socket.destroy();
  } finally {
    s1.close();
    s2.close();
  }
});

test("AT7 (Codex PR365-r1): once the response is flushed, an upstream with no upload is released at the idle limit, not the backstop", async () => {
  const IDLE = 300;
  // A real upstream that answers the ClientHello, ends its side, and keeps its read side open (half-open).
  let upClosed = 0;
  const up = net.createServer({ allowHalfOpen: true }, (c) => {
    c.on("error", () => {});
    c.once("data", () => c.end(Buffer.alloc(1024, 7)));
    c.on("close", () => { upClosed = Date.now(); });
  });
  const upPort = await listen(up);
  const p = proxy({ idleTimeoutMs: IDLE, dial: () => defaultDial("127.0.0.1", upPort) });
  const srv = connectServer(p.opts);
  const port = await listen(srv);
  try {
    const t = await connect(port, "listed.example:443", { "Proxy-Authorization": auth(TOKEN) }, { allowHalfOpen: true });
    t.socket.on("error", () => {});
    let got = 0;
    t.socket.on("data", (d) => { got += d.length; });
    const ended = once(t.socket, "end");
    t.socket.write(hello("listed.example"));
    await ended;
    const flushed = Date.now();
    // The client keeps its write side open and sends nothing more.
    while (upClosed === 0 && Date.now() - flushed < 5000) await new Promise((r) => setTimeout(r, 25));
    assert.equal(got, 1024, "the whole response arrived");
    assert.ok(upClosed > 0, "the upstream was released");
    assert.ok(upClosed - flushed < IDLE * 5, `released near the idle limit (${upClosed - flushed} ms), well before the ${IDLE * 10} ms backstop`);
    assert.deepEqual(p.logs.map((l) => `${l.decision} ${l.reason}`), ["allow listed"]);
    t.socket.destroy();
  } finally {
    srv.close();
    up.close();
  }
});
