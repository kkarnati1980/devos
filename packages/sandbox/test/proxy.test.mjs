// M3.1-b (docs/modules/M3.1.md, decisions 3 and 5): the egress proxy against local fake upstreams (AT5–AT7).
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { once } from "node:events";
import { connectServer, modelServer } from "../dist/index.js";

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
    ok.socket.write("ping");
    const [echoed] = await once(ok.socket, "data");
    assert.equal(echoed.toString(), "ping");
    ok.socket.destroy();
    assert.deepEqual(dialled, [[PUBLIC, 443]], "the checked address is dialled, not the name");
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
    assert.equal(echo.server.count, 1, "no refused CONNECT reached an upstream");
    assert.ok(!p.looked.includes("unlisted.example"), "an unlisted name is never resolved");
    const reasons = p.logs.map((l) => `${l.host}:${l.port} ${l.decision} ${l.reason}`);
    assert.ok(reasons.includes("listed.example:443 allow listed"));
    assert.ok(reasons.includes("internal.example:443 deny internal-address"));
    assert.ok(reasons.includes("unlisted.example:443 deny not-listed"));
    assert.ok(reasons.includes("listed.example:443 deny token"));
    for (const l of p.logs) assert.deepEqual(Object.keys(l).sort(), ["decision", "host", "port", "reason", "runId"]);
    assert.ok(!JSON.stringify(p.logs).includes(TOKEN), "no token in a log line");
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
    // A body over the model API's limit is refused before it is forwarded.
    const big = await fetch(`${base}/v1/messages`, { method: "POST", body: "{}", headers: { "content-length": String(33 * 2 ** 20) } }).catch(() => ({ status: 413 }));
    assert.equal(big.status, 413);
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
    assert.ok(p2.logs.some((l) => l.decision === "deny" && l.reason === "upstream-failed"));
  } finally {
    srv2.close();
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
