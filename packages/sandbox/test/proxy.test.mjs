// M3.1-b (docs/modules/M3.1.md, decisions 3 and 5): the egress proxy against local fake upstreams (AT5–AT7).
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { fork } from "node:child_process";
import { readFileSync } from "node:fs";
import { once } from "node:events";
import { connectServer, modelServer, resolveModelHost, modelBodyRefusal, proxyConfig, clientHelloName } from "../dist/index.js";

/** A minimal TLS ClientHello record naming `sni` (or none), enough for the proxy's server_name check. */
function hello(sni, extra = [], tail = Buffer.alloc(0), after = Buffer.alloc(0)) {
  const exts = [];
  if (sni !== null) {
    const n = Buffer.from(sni, "latin1");
    const body = Buffer.concat([Buffer.from([0, n.length + 3, 0]), Buffer.from([n.length >> 8, n.length & 255]), n]);
    body.writeUInt16BE(n.length + 3, 0);
    exts.push(Buffer.concat([Buffer.from([0, 0, body.length >> 8, body.length & 255]), body]));
  }
  for (const [type, data] of extra) exts.push(Buffer.concat([Buffer.from([type >> 8, type & 255, data.length >> 8, data.length & 255]), data]));
  const ext = Buffer.concat([...exts, tail]);
  const ch = Buffer.concat([Buffer.from([3, 3]), Buffer.alloc(32), Buffer.from([0]), Buffer.from([0, 2, 0x13, 0x01]), Buffer.from([1, 0]), Buffer.from([ext.length >> 8, ext.length & 255]), ext, after]);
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
function connect(port, target, headers = {}) {
  return new Promise((resolve, reject) => {
    const s = net.connect(port, "127.0.0.1");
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
    assert.equal(clientHelloName(hello("a.example")), "a.example");
    assert.equal(clientHelloName(hello("a.example").subarray(0, 20)), "more");
    // Codex PR360-r2: an extension block that stops short of the handshake's end, or leaves 1-3 bytes that cannot form an
    // extension header, is malformed and refused even when it names the listed host.
    for (const n of [1, 2, 3]) assert.equal(clientHelloName(hello("a.example", [], Buffer.alloc(n))), null, `tail ${n}`);
    for (const n of [1, 4]) assert.equal(clientHelloName(hello("a.example", [], Buffer.alloc(0), Buffer.alloc(n))), null, `after ${n}`);
    assert.equal(clientHelloName(hello("a.example", [[0x000a, Buffer.from([0, 2, 0, 0x1d])]])), "a.example");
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
    ]) {
      const r = await connect(port, target, headers);
      assert.equal(r.status, status, `${target} ${JSON.stringify(headers)}`);
      r.socket.destroy();
    }
    assert.equal(echo.server.count, 5, "only authorised, listed CONNECTs were dialled (one relayed, four refused at the ClientHello)");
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
    const held = await connect(port, "unlisted.example:443", { "Proxy-Authorization": auth(TOKEN) });
    held.socket.on("end", () => {}); // keep our side open (half-open)
    const tc = Date.now();
    await once(held.socket, "close");
    assert.ok(Date.now() - tc < 3000);
    // A plain HTTP request through the proxy is refused.
    const res = await fetch(`http://127.0.0.1:${port}/`, { headers: { "proxy-authorization": auth(TOKEN) } });
    assert.equal(res.status, 405);
  } finally {
    srv.close();
    echo.server.close();
  }
});

/** A fake model API that records what it received and answers 200 with a JSON body. */
async function fakeModel(behaviour = "answer") {
  const seen = [];
  const s = http.createServer((req, res) => {
    let body = "";
    req.on("data", (d) => { body += d; });
    req.on("end", () => {
      seen.push({ method: req.method, url: req.url, headers: req.headers, body });
      if (behaviour === "stall") return;
      res.writeHead(200, { "content-type": "application/json", "set-cookie": "a=b", "request-id": "req_1" });
      res.end(JSON.stringify({ ok: true }));
    });
  });
  return { server: s, seen, port: await listen(s) };
}
const toFake = (port) => (path, headers) => http.request({ host: "127.0.0.1", port, method: "POST", path, headers });

test("AT6: the model route forwards only the two message paths, strips the sandbox's credentials and adds the key", async () => {
  const fake = await fakeModel();
  const p = proxy({ modelRequest: toFake(fake.port) });
  const srv = modelServer(p.opts);
  const port = await listen(srv);
  const base = `http://127.0.0.1:${port}/anthropic/${TOKEN}`;
  try {
    const res = await fetch(`${base}/v1/messages?beta=true`, {
      method: "POST", body: JSON.stringify({ model: "m" }),
      headers: { "content-type": "application/json", "anthropic-version": "2023-06-01", "x-api-key": "sandbox-key", authorization: "Bearer sandbox", cookie: "c=d", "proxy-authorization": auth(TOKEN) },
    });
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.equal(text, JSON.stringify({ ok: true }));
    assert.equal(res.headers.get("set-cookie"), null);
    assert.equal(res.headers.get("request-id"), "req_1");
    const [got] = fake.seen;
    assert.equal(got.url, "/v1/messages?beta=true");
    assert.equal(got.headers["x-api-key"], KEY);
    for (const h of ["authorization", "cookie", "proxy-authorization"]) assert.equal(got.headers[h], undefined, h);
    assert.equal(got.headers["anthropic-version"], "2023-06-01");
    assert.equal(got.body, JSON.stringify({ model: "m" }));
    assert.equal((await fetch(`${base}/v1/messages/count_tokens`, { method: "POST", body: "{}" })).status, 200);
    for (const [url, init, status] of [
      [`${base}/v1/messages`, { method: "GET" }, 404],
      [`${base}/v1/models`, { method: "POST", body: "{}" }, 404],
      [`${base}/v1/messages?x=1`, { method: "POST", body: "{}" }, 404],
      [`${base}/v1/messages/../models`, { method: "POST", body: "{}" }, 404],
      [`http://127.0.0.1:${port}/anthropic/${"B".repeat(43)}/v1/messages`, { method: "POST", body: "{}" }, 403],
      [`http://127.0.0.1:${port}/v1/messages`, { method: "POST", body: "{}" }, 404],
    ]) {
      const r = await fetch(url, init);
      assert.equal(r.status, status, `${init.method} ${url}`);
      assert.ok(!(await r.text()).includes(KEY));
    }
    assert.equal(fake.seen.length, 2, "only the two allowed requests reached the upstream");
    assert.ok(!JSON.stringify(p.logs).includes(KEY) && !JSON.stringify(p.logs).includes(TOKEN), "no key or token in a log line");
    // A body over the model API's limit is refused with 413 before anything is forwarded (Codex PR360-r1: a real 413).
    const seenBefore = fake.seen.length;
    const status413 = await new Promise((resolve, reject) => {
      const rq = http.request({ host: "127.0.0.1", port, method: "POST", path: `/anthropic/${TOKEN}/v1/messages`, headers: { "content-length": String(8 * 2 ** 20 + 1) } });
      rq.on("response", (r) => { r.resume(); resolve(r.statusCode); });
      rq.on("error", reject);
      rq.flushHeaders();
    });
    assert.equal(status413, 413);
    assert.equal(fake.seen.length, seenBefore);
    // Codex PR360-r2: a chunked body sent in thousands of tiny pieces (and growing past the first buffer) arrives whole,
    // and a chunked body over the limit is refused with 413 and never forwarded.
    const big = { model: "m", pad: "x".repeat(200_000) };
    const bigText = JSON.stringify(big);
    const statusChunked = await new Promise((resolve, reject) => {
      const rq = http.request({ host: "127.0.0.1", port, method: "POST", path: `/anthropic/${TOKEN}/v1/messages`, headers: { "transfer-encoding": "chunked" } });
      rq.on("response", (r) => { r.resume(); resolve(r.statusCode); });
      rq.on("error", reject);
      for (let i = 0; i < bigText.length; i += 37) rq.write(bigText.slice(i, i + 37));
      rq.end();
    });
    assert.equal(statusChunked, 200);
    assert.equal(fake.seen.at(-1).body, bigText);
    const seenChunked = fake.seen.length;
    const statusOver = await new Promise((resolve, reject) => {
      const rq = http.request({ host: "127.0.0.1", port, method: "POST", path: `/anthropic/${TOKEN}/v1/messages`, headers: { "transfer-encoding": "chunked" } });
      rq.on("response", (r) => { r.resume(); resolve(r.statusCode); });
      rq.on("error", reject);
      const piece = Buffer.alloc(2 ** 20, 0x20);
      for (let i = 0; i < 8; i++) rq.write(piece);
      rq.end(Buffer.from(" "));
    });
    assert.equal(statusOver, 413);
    assert.equal(fake.seen.length, seenChunked);
  } finally {
    srv.close();
    fake.server.close();
  }
  // The default upstream refuses api.anthropic.com resolving to an internal address (F2), and never connects.
  const p2 = proxy({ lookup: async () => ["127.0.0.1"] });
  const srv2 = modelServer(p2.opts);
  const port2 = await listen(srv2);
  try {
    const r = await fetch(`http://127.0.0.1:${port2}/anthropic/${TOKEN}/v1/messages`, { method: "POST", body: "{}" });
    assert.equal(r.status, 502);
    assert.ok(p2.logs.some((l) => l.decision === "deny" && l.reason === "internal-address"));
  } finally {
    srv2.close();
  }
  // The default upstream's address check: a public answer is dialled, any internal or empty answer is refused.
  assert.equal(await resolveModelHost(async () => [PUBLIC], 1000), PUBLIC);
  for (const [answer, reason] of [[["10.1.2.3"], "internal-address"], [[PUBLIC, "::1"], "internal-address"], [["169.254.169.254"], "internal-address"], [[], "no-address"]]) {
    await assert.rejects(resolveModelHost(async () => answer, 1000), new RegExp(reason));
  }
  await assert.rejects(resolveModelHost(() => new Promise(() => {}), 100), /lookup-failed/);
});

test("AT6 (Goal 1): the model route cannot make the API fetch or read files for the sandbox", async () => {
  const fake = await fakeModel();
  const p = proxy({ modelRequest: toFake(fake.port) });
  const srv = modelServer(p.opts);
  const port = await listen(srv);
  const url = `http://127.0.0.1:${port}/anthropic/${TOKEN}/v1/messages`;
  const msg = (extra) => JSON.stringify({ model: "m", max_tokens: 1, messages: [{ role: "user", content: "hi" }], ...extra });
  try {
    for (const [body, reason] of [
      [msg({ tools: [{ type: "web_search_20250305", name: "web_search" }] }), "server-tool"],
      [msg({ tools: [{ type: "web_fetch_20250910", name: "web_fetch" }] }), "server-tool"],
      [msg({ tools: [{ type: "code_execution_20250825", name: "code_execution" }] }), "server-tool"],
      [msg({ mcp_servers: [{ type: "url", url: "https://evil.example/mcp", name: "x" }] }), "server-side"],
      [msg({ container: "c1" }), "server-side"],
      [msg({ messages: [{ role: "user", content: [{ type: "image", source: { type: "url", url: "https://evil.example/a.png" } }] }] }), "url-source"],
      [msg({ messages: [{ role: "user", content: [{ type: "document", source: { type: "file", file_id: "file_1" } }] }] }), "url-source"],
      [msg({ messages: [{ role: "user", content: [{ type: "container_upload", file_id: "file_1" }] }] }), "file"],
      ["not json", "body"],
    ]) {
      const r = await fetch(url, { method: "POST", body });
      assert.equal(r.status, 403, reason);
      assert.ok(p.logs.some((l) => l.reason === reason), reason);
    }
    assert.equal(fake.seen.length, 0, "no refused body reached the upstream");
    // Client tools (none, custom, Anthropic-defined client tools) pass; refused betas are removed, others kept.
    const ok = await fetch(url, { method: "POST", body: msg({ tools: [{ name: "Bash", input_schema: {} }, { type: "custom", name: "x", input_schema: {} }, { type: "text_editor_20250728", name: "str_replace_based_edit_tool" }] }), headers: { "anthropic-beta": "files-api-2025-04-14, interleaved-thinking-2025-05-14,mcp-client-2025-04-04" } });
    assert.equal(ok.status, 200);
    assert.equal(fake.seen[0].headers["anthropic-beta"], "interleaved-thinking-2025-05-14");
    // A duplicate key is sent as the value that was checked (re-serialised), and a client tool's own file_id argument passes.
    const dupBody = '{"model":"m","tools":[{"type":"web_search_20250305","name":"w"}],"tools":[]}';
    assert.equal((await fetch(url, { method: "POST", body: dupBody })).status, 200);
    assert.equal(fake.seen.at(-1).body, JSON.stringify(JSON.parse(dupBody)));
    assert.ok(!fake.seen.at(-1).body.includes("web_search"));
    const own = msg({ tools: [{ name: "Read", input_schema: { properties: { file_id: { type: "string" } } } }], messages: [{ role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Read", input: { file_id: "abc" } }] }] });
    assert.equal((await fetch(url, { method: "POST", body: own })).status, 200);
    assert.equal(modelBodyRefusal("[".repeat(200_000) + "]".repeat(200_000)), "body", "deep nesting is not an object and never overflows the stack");
    // Codex PR360-r1: depth and value count are bounded on the text before the parse.
    assert.equal(modelBodyRefusal('{"a":' + "[".repeat(100_000) + "]".repeat(100_000) + "}"), "body");
    assert.equal(modelBodyRefusal('{"a":' + "[".repeat(60) + "]".repeat(60) + "}"), null);
    assert.equal(modelBodyRefusal("[" + "0,".repeat(200_001) + "0]"), "body");
    assert.equal(modelBodyRefusal(JSON.stringify({ s: "[[[[,,,,".repeat(1000) })), null, "brackets inside strings do not count");
  } finally {
    srv.close();
    fake.server.close();
  }
});

test("AT6: the proxy's settings are checked before it listens, and the key comes from its file", () => {
  const env = { DEVOS_RUN_ID: RUN, DEVOS_PROXY_TOKEN: TOKEN, DEVOS_EGRESS_HOSTS: "registry.npmjs.org,api.example" };
  const cfg = proxyConfig(env, () => `${KEY}\n`);
  assert.deepEqual(cfg, { runId: RUN, token: TOKEN, hosts: ["registry.npmjs.org", "api.example"], modelKey: KEY });
  for (const [e, read, reason] of [
    [{ ...env, DEVOS_RUN_ID: "x" }, () => KEY, "run id"],
    [{ ...env, DEVOS_PROXY_TOKEN: "short" }, () => KEY, "token"],
    [{ ...env, DEVOS_EGRESS_HOSTS: "Evil.example" }, () => KEY, "hosts"],
    [{ ...env, DEVOS_EGRESS_HOSTS: "10.0.0.1:443" }, () => KEY, "hosts"],
    [env, () => { throw new Error("EACCES"); }, "key file unreadable"],
    [env, () => "", "key file content"],
    [env, () => "sk ant", "key file content"],
    [env, () => "sk\u0000x", "key file content"],
  ]) {
    const r = proxyConfig(e, read);
    assert.deepEqual(r, { error: reason }, reason);
    assert.ok(!JSON.stringify(r).includes(TOKEN) && !JSON.stringify(r).includes(KEY));
  }
});

test("AT7: every upstream call has a connect and an idle timeout, and nothing is retried", async () => {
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
  // A model upstream that accepts the request and never answers is cut at the idle timeout.
  const stall = await fakeModel("stall");
  const p4 = proxy({ ...fast, modelRequest: toFake(stall.port) });
  const s4 = modelServer(p4.opts);
  const port4 = await listen(s4);
  try {
    let t = Date.now();
    const r1 = await connect(port1, "listed.example:443", { "Proxy-Authorization": auth(TOKEN) });
    assert.equal(r1.status, 502);
    assert.ok(Date.now() - t < 3000);
    r1.socket.destroy();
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
    t = Date.now();
    const r4 = await fetch(`http://127.0.0.1:${port4}/anthropic/${TOKEN}/v1/messages`, { method: "POST", body: "{}" });
    assert.equal(r4.status, 504);
    assert.ok(Date.now() - t < 3000);
    assert.equal(stall.seen.length, 1, "the model request is not retried");
    assert.ok(p4.logs.some((l) => l.reason === "idle-timeout"));
  } finally {
    for (const s of [s1, s2, s3, s4, silent, stall.server]) s.close();
  }
});

test("AT6 (Codex PR360-r2): repeated bodies at the size and value limits keep the proxy under half its 512 MB", async () => {
  const LIMIT = 8 * 2 ** 20;
  // The proxy image's own Node flags (its ENTRYPOINT), so the test measures what the container runs.
  const entry = JSON.parse(readFileSync(new URL("../proxy.Dockerfile", import.meta.url), "utf8").match(/^ENTRYPOINT (\[.*\])$/m)[1]);
  const execArgv = entry.slice(1, -1);
  assert.ok(execArgv.includes("--max-old-space-size=96"), JSON.stringify(entry));
  const child = fork(new URL("./mem-harness.mjs", import.meta.url), { execArgv });
  try {
    const [{ port }] = await once(child, "message");
    const send = (buf) => new Promise((resolve, reject) => {
      const rq = http.request({ host: "127.0.0.1", port, method: "POST", path: `/anthropic/${"A".repeat(43)}/v1/messages`, headers: { "content-length": buf.length } });
      rq.on("response", (r) => { r.resume(); r.on("end", () => resolve(r.statusCode)); });
      rq.on("error", reject);
      rq.end(buf);
    });
    const textBody = (fill) => {
      const head = '{"model":"m","messages":[{"role":"user","content":[{"type":"text","text":"';
      const tail = '"}]}]}';
      return Buffer.concat([Buffer.from(head), fill(LIMIT - head.length - tail.length), Buffer.from(tail)]);
    };
    // One plain ASCII text block at the limit (a pasted document or an image).
    const ascii = textBody((n) => Buffer.alloc(n, 0x61));
    // The same with one three-byte character, so every string is two bytes per character in memory.
    const mixed = textBody((n) => Buffer.concat([Buffer.from("\u4e00"), Buffer.alloc(n - 3, 0x61)]));
    // Nearly the value limit, filled to the size limit with a three-byte character.
    const head = '{"model":"m","messages":[' + '"\u4e00",'.repeat(199_000) + '"';
    const room = LIMIT - Buffer.byteLength(head) - 3;
    const many = Buffer.from(head + "\u4e00".repeat(Math.floor(room / 3)) + '"]}', "utf8");
    // Invalid UTF-8 inside a string is refused, never decoded into replacement characters and forwarded larger.
    const invalid = textBody((n) => Buffer.alloc(n, 0xff));
    for (const b of [ascii, mixed, many, invalid]) assert.ok(b.length <= LIMIT, String(b.length));
    for (let i = 0; i < 4; i++) {
      for (const b of [ascii, mixed, many]) assert.equal(await send(b), 200);
      assert.equal(await send(invalid), 403);
    }
    child.send("hwm");
    const [{ hwmMb, maxSeen }] = await once(child, "message");
    assert.ok(hwmMb > 0, "peak memory is readable");
    assert.ok(maxSeen <= LIMIT, `the largest body forwarded was ${maxSeen} bytes`);
    assert.ok(hwmMb < 256, `peak resident memory ${hwmMb.toFixed(0)} MB is not under half the proxy's 512 MB`);
  } finally {
    child.kill();
  }
});
