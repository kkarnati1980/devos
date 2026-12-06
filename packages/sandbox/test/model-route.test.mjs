// M3.1-b2 (docs/modules/M3.1.md, decision 5): the model route against local fake upstreams (AT6, AT7).
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { once } from "node:events";
import { Duplex } from "node:stream";
import { fork } from "node:child_process";
import { readFileSync } from "node:fs";
import { modelServer, resolveModelHost } from "../dist/index.js";

const RUN = "11111111-2222-4333-8444-555555555555";
const TOKEN = "A".repeat(42) + "b";
const KEY = "test-key-not-real-0000";
const auth = (tok) => `Basic ${Buffer.from(`run:${tok}`).toString("base64")}`;
const PUBLIC = "93.184.216.34";

async function listen(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server.address().port;
}

function proxy(extra = {}) {
  const logs = [];
  const opts = { runId: RUN, token: TOKEN, modelKey: KEY, log: (e) => logs.push(e), lookup: async () => [PUBLIC], ...extra };
  return { opts, logs };
}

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
  assert.equal(await resolveModelHost(async () => [PUBLIC]), PUBLIC);
  for (const [answer, reason] of [[["10.1.2.3"], "internal-address"], [[PUBLIC, "::1"], "internal-address"], [["169.254.169.254"], "internal-address"], [[], "no-address"]]) {
    await assert.rejects(resolveModelHost(async () => answer), new RegExp(reason));
  }
  await assert.rejects(resolveModelHost(async () => { throw new Error("x"); }), /lookup-failed/);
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
  } finally {
    srv.close();
    fake.server.close();
  }
});

test("AT6/AT7 (design note \"One owner per model call\", PR360-r3): a client that leaves during the lookup crashes nothing and frees the slot", async () => {
  const fake = await fakeModel();
  let answer;
  let opened = 0;
  let served = false;
  const p = proxy({
    // The first lookup answers only after the client has left; a request opened then would fail at once (port 1).
    lookup: async () => { if (!served) await new Promise((r) => { answer = r; }); return [PUBLIC]; },
    modelRequest: (path, headers) => {
      opened += 1;
      return http.request({ host: "127.0.0.1", port: served ? fake.port : 1, method: "POST", path, headers });
    },
  });
  const srv = modelServer(p.opts);
  const port = await listen(srv);
  try {
    const rq = http.request({ host: "127.0.0.1", port, method: "POST", path: `/anthropic/${TOKEN}/v1/messages` });
    rq.on("error", () => {});
    rq.end("{}");
    while (answer === undefined) await new Promise((r) => setTimeout(r, 10));
    rq.destroy();
    await new Promise((r) => setTimeout(r, 50));
    answer();
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(opened, 0, "nothing is opened for a call whose client has left");
    // The slot is free again: the next request is served, not 429.
    served = true;
    const next = await fetch(`http://127.0.0.1:${port}/anthropic/${TOKEN}/v1/messages`, { method: "POST", body: "{}" });
    assert.equal(next.status, 200, "the in-flight slot was released");
    await next.text();
    assert.equal(fake.seen.length, 1, "only the second body reached the upstream; the abandoned one was never sent");
    // Codex PR366-r1 (low): the abandoned call still writes its one decision line.
    assert.deepEqual(p.logs.map((l) => `${l.decision} ${l.reason}`), ["deny client-closed", "allow model-route"]);
  } finally {
    srv.close();
    fake.server.close();
  }
});

test("AT6/AT7 (Codex PR366-r2 M1): a stalled lookup is shared, so abandoned calls add no lookups and are not kept", async () => {
  const fake = await fakeModel();
  let lookups = 0;
  let answer;
  let opened = 0;
  const p = proxy({
    lookup: () => { lookups += 1; return new Promise((r) => { answer = () => r([PUBLIC]); }); },
    modelRequest: (path, headers) => { opened += 1; return toFake(fake.port)(path, headers); },
  });
  const srv = modelServer(p.opts);
  const port = await listen(srv);
  try {
    // Five clients each send a body and leave while the resolver is stalled: each frees the slot for the next.
    for (let i = 0; i < 5; i++) {
      const rq = http.request({ host: "127.0.0.1", port, method: "POST", path: `/anthropic/${TOKEN}/v1/messages` });
      const status = new Promise((resolve) => { rq.on("response", (r) => { r.resume(); resolve(r.statusCode); }); rq.on("error", () => resolve("left")); });
      rq.end("{}");
      while (lookups === 0) await new Promise((r) => setTimeout(r, 10));
      await new Promise((r) => setTimeout(r, 50));
      rq.destroy();
      assert.equal(await status, "left", `call ${i} was not refused (no 429): the slot was free`);
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(lookups, 1, "the abandoned calls share the one pending lookup and start no more");
    // A live call waits on the same lookup and is served when it answers; nothing was opened for the abandoned ones.
    const live = fetch(`http://127.0.0.1:${port}/anthropic/${TOKEN}/v1/messages`, { method: "POST", body: "{}" });
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(lookups, 1);
    answer();
    const r = await live;
    assert.equal(r.status, 200);
    await r.text();
    assert.equal(opened, 1, "only the live call opened an upstream request");
    assert.equal(fake.seen.length, 1);
    assert.deepEqual(p.logs.map((l) => `${l.decision} ${l.reason}`), [...Array(5).fill("deny client-closed"), "allow model-route"]);
  } finally {
    srv.close();
    fake.server.close();
  }
});

test("AT7 (Codex PR366-r2 M2): a client that stops reading keeps the slot until it is cut at the idle limit", async () => {
  // The upstream's whole 32 MiB answer arrives in one piece, so the upstream ends while most of it is still queued
  // behind the stalled client: only the response's close may free the slot.
  const big = Buffer.alloc(32 * 2 ** 20, 0x61);
  let opens = 0;
  const upstream = () => {
    const payload = opens++ === 0 ? big : Buffer.from("{}");
    let answered = false;
    const d = new Duplex({
      read() {},
      write(_c, _e, cb) {
        cb();
        if (!answered) { answered = true; setImmediate(() => { d.push(Buffer.concat([Buffer.from(`HTTP/1.1 200 OK\r\ncontent-length: ${payload.length}\r\nconnection: close\r\n\r\n`), payload])); d.push(null); }); }
      },
    });
    for (const m of ["setTimeout", "setNoDelay", "setKeepAlive", "ref", "unref"]) d[m] = () => d;
    d.connecting = false;
    return d;
  };
  const p = proxy({ idleTimeoutMs: 400, modelRequest: (path, headers) => http.request({ method: "POST", path, headers, createConnection: upstream }) });
  const srv = modelServer(p.opts);
  const port = await listen(srv);
  const sock = net.connect(port, "127.0.0.1");
  try {
    await once(sock, "connect");
    sock.pause(); // never reads its response
    sock.write(`POST /anthropic/${TOKEN}/v1/messages HTTP/1.1\r\nhost: x\r\ncontent-length: 2\r\n\r\n{}`);
    while (opens === 0) await new Promise((r) => setTimeout(r, 10));
    await new Promise((r) => setTimeout(r, 150));
    const busy = await fetch(`http://127.0.0.1:${port}/anthropic/${TOKEN}/v1/messages`, { method: "POST", body: "{}" });
    assert.equal(busy.status, 429, "the slot is held while the stalled client's response is undelivered");
    await busy.text();
    // The response stays queued behind the stalled client until its idle timer (re-armed when the upstream ended) cuts
    // it; only then is the slot free again. The timer restarts on any progress, so allow a few idle periods.
    const start = Date.now();
    let next;
    for (;;) {
      next = await fetch(`http://127.0.0.1:${port}/anthropic/${TOKEN}/v1/messages`, { method: "POST", body: "{}" });
      if (next.status !== 429 || Date.now() - start > 5000) break;
      await next.text();
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(next.status, 200, "the stalled client was cut at the idle limit and the slot freed");
    assert.equal(await next.text(), "{}");
    const lines = p.logs.map((l) => `${l.decision} ${l.reason}`);
    assert.equal(lines[0], "allow model-route");
    assert.equal(lines.at(-1), "allow model-route");
    // Codex PR369-r1 (low): the cut after the head writes its own line.
    const mid = lines.slice(1, -1);
    assert.equal(mid.filter((l) => l === "deny idle-timeout").length, 1, JSON.stringify(lines));
    assert.ok(mid.every((l) => l === "deny busy" || l === "deny idle-timeout") && lines.length >= 4, JSON.stringify(lines));
  } finally {
    sock.destroy();
    srv.close();
  }
});

test("AT7 (design note \"Every wait on the client is idle-timed\"): a client that stops reading while the upstream finishes and closes is cut at the idle limit", { timeout: 20_000 }, async () => {
  // The upstream sends 32 MiB, then (once the response is paused for the stalled client) its last chunk and its close.
  // A paused response never emits `end`, so only the delivery timer, armed while paused, can free the slot.
  // Both with and without a client that keeps sending while it reads nothing (design note "Delivery is timed by delivery").
  for (const drip of [false, true]) {
    const big = Buffer.alloc(32 * 2 ** 20, 0x61);
    let opens = 0;
    const upstream = () => {
      const first = opens++ === 0;
      let answered = false;
      const d = new Duplex({
        allowHalfOpen: false,
        read() {},
        write(_c, _e, cb) {
          cb();
          if (answered) return;
          answered = true;
          setImmediate(() => {
            if (!first) { d.push(Buffer.from("HTTP/1.1 200 OK\r\ncontent-length: 2\r\nconnection: close\r\n\r\n{}")); d.push(null); return; }
            d.push(Buffer.concat([Buffer.from(`HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\nconnection: close\r\n\r\n${big.length.toString(16)}\r\n`), big, Buffer.from("\r\n")]));
            setTimeout(() => { d.push(Buffer.from(`400\r\n${"b".repeat(1024)}\r\n0\r\n\r\n`)); d.push(null); }, 100);
          });
        },
      });
      for (const m of ["setTimeout", "setNoDelay", "setKeepAlive", "ref", "unref"]) d[m] = () => d;
      d.connecting = false;
      return d;
    };
    const p = proxy({ idleTimeoutMs: 300, modelRequest: (path, headers) => http.request({ method: "POST", path, headers, createConnection: upstream }) });
    const srv = modelServer(p.opts);
    const port = await listen(srv);
    const sock = net.connect(port, "127.0.0.1");
    sock.on("error", () => {});
    let dripTimer = null;
    try {
      await once(sock, "connect");
      sock.pause(); // never reads its response
      sock.write(`POST /anthropic/${TOKEN}/v1/messages HTTP/1.1\r\nhost: x\r\ncontent-length: 2\r\n\r\n{}`);
      if (drip) {
        // Codex PR369-r2 / pre-review low: inbound bytes (a pipelined body, a byte every 100 ms) must not keep the wait open.
        sock.write(`POST /anthropic/${TOKEN}/v1/messages HTTP/1.1\r\nhost: x\r\ncontent-length: 1000000\r\n\r\n`);
        dripTimer = setInterval(() => { if (!sock.destroyed) sock.write("x"); }, 100);
      }
      while (opens === 0) await new Promise((r) => setTimeout(r, 10));
      const start = Date.now();
      let next;
      for (;;) {
        next = await fetch(`http://127.0.0.1:${port}/anthropic/${TOKEN}/v1/messages`, { method: "POST", body: "{}" });
        if (next.status !== 429 || Date.now() - start > 4000) break;
        await next.text();
        await new Promise((r) => setTimeout(r, 100));
      }
      assert.equal(next.status, 200, `drip=${drip}: the stalled client was cut and the slot freed (it was held for the rest of the run before)`);
      assert.equal(await next.text(), "{}");
      assert.ok(p.logs.some((l) => l.reason === "busy"), `drip=${drip}: the slot was held while the client was stalled`);
    } finally {
      if (dripTimer !== null) clearInterval(dripTimer);
      sock.destroy();
      srv.close();
    }
  }
});

test("AT7 (design note \"The slot is held until everything the call started has ended\"): the slot waits for the upstream request's close", async () => {
  // The first upstream connection takes 500 ms to finish closing once destroyed; the call's slot must wait for it.
  let opens = 0;
  let closedAt = 0;
  const upstream = () => {
    const first = opens++ === 0;
    let answered = false;
    const d = new Duplex({
      read() {},
      write(_c, _e, cb) {
        cb();
        if (first || answered) return; // the first never answers
        answered = true;
        setImmediate(() => { d.push(Buffer.from("HTTP/1.1 200 OK\r\ncontent-length: 2\r\nconnection: close\r\n\r\n{}")); d.push(null); });
      },
      destroy(err, cb) { if (first) setTimeout(() => { closedAt = Date.now(); cb(err); }, 500); else cb(err); },
    });
    for (const m of ["setTimeout", "setNoDelay", "setKeepAlive", "ref", "unref"]) d[m] = () => d;
    d.connecting = false;
    return d;
  };
  const p = proxy({ modelRequest: (path, headers) => http.request({ method: "POST", path, headers, createConnection: upstream }) });
  const srv = modelServer(p.opts);
  const port = await listen(srv);
  try {
    const sock = net.connect(port, "127.0.0.1");
    await once(sock, "connect");
    sock.write(`POST /anthropic/${TOKEN}/v1/messages HTTP/1.1\r\nhost: x\r\ncontent-length: 2\r\n\r\n{}`);
    while (opens === 0) await new Promise((r) => setTimeout(r, 10));
    sock.destroy(); // the client leaves while the upstream request is open
    await new Promise((r) => setTimeout(r, 100));
    const busy = await fetch(`http://127.0.0.1:${port}/anthropic/${TOKEN}/v1/messages`, { method: "POST", body: "{}" });
    assert.equal(busy.status, 429, "the upstream request has not closed yet");
    await busy.text();
    while (closedAt === 0) await new Promise((r) => setTimeout(r, 20));
    await new Promise((r) => setTimeout(r, 50));
    const ok = await fetch(`http://127.0.0.1:${port}/anthropic/${TOKEN}/v1/messages`, { method: "POST", body: "{}" });
    assert.equal(ok.status, 200);
    assert.equal(await ok.text(), "{}");
  } finally {
    srv.close();
  }
});

test("AT7 (pre-review r3): a pipelined call after a refusal frees the slot when the connection closes", async () => {
  const fake = await fakeModel();
  const p = proxy({ modelRequest: toFake(fake.port) });
  const srv = modelServer(p.opts);
  const port = await listen(srv);
  const sock = net.connect(port, "127.0.0.1");
  try {
    await once(sock, "connect");
    sock.on("error", () => {});
    sock.resume();
    // The refusal closes the connection while the pipelined call's response is still queued without a socket.
    sock.write(`POST /nope HTTP/1.1\r\nhost: x\r\ncontent-length: 0\r\n\r\nPOST /anthropic/${TOKEN}/v1/messages HTTP/1.1\r\nhost: x\r\ncontent-length: 2\r\n\r\n{}`);
    await once(sock, "close");
    await new Promise((r) => setTimeout(r, 100));
    const next = await fetch(`http://127.0.0.1:${port}/anthropic/${TOKEN}/v1/messages`, { method: "POST", body: "{}" });
    assert.equal(next.status, 200, "the pipelined call released the slot when its connection closed");
    await next.text();
  } finally {
    sock.destroy();
    srv.close();
    fake.server.close();
  }
});

test("AT7 (design note \"A deadline is checked, not only timed\"): a lookup that answers past the deadline opens nothing", async () => {
  let opened = 0;
  const p = proxy({
    connectTimeoutMs: 100,
    // The answer comes after the deadline but before the overdue timer can run (the event loop is blocked).
    lookup: async () => { const t = Date.now(); while (Date.now() - t < 200); return [PUBLIC]; },
    modelRequest: (path, headers) => { opened += 1; return http.request({ host: "127.0.0.1", port: 1, method: "POST", path, headers }); },
  });
  const srv = modelServer(p.opts);
  const port = await listen(srv);
  try {
    const r = await fetch(`http://127.0.0.1:${port}/anthropic/${TOKEN}/v1/messages`, { method: "POST", body: "{}" });
    assert.equal(r.status, 504);
    await r.text();
    assert.equal(opened, 0, "nothing is opened past the deadline");
    assert.deepEqual(p.logs.map((l) => `${l.decision} ${l.reason}`), ["deny connect-timeout"]);
  } finally {
    srv.close();
  }
});

test("AT6 (design note \"One owner per model call\"): an upstream that fails on the next tick is a 502, never a crash", async () => {
  const p = proxy({ modelRequest: (path, headers) => http.request({ host: "127.0.0.1", port: 1, method: "POST", path, headers }) });
  const srv = modelServer(p.opts);
  const port = await listen(srv);
  try {
    for (let i = 0; i < 3; i++) {
      const r = await fetch(`http://127.0.0.1:${port}/anthropic/${TOKEN}/v1/messages`, { method: "POST", body: "{}" });
      assert.equal(r.status, 502, "each call ends and frees the slot");
    }
    assert.deepEqual(p.logs.map((l) => l.reason), ["upstream-failed", "upstream-failed", "upstream-failed"]);
  } finally {
    srv.close();
  }
});

test("AT6 (Codex PR366-r3, design note \"The key never crosses back\"): an upstream that echoes the key never hands it to the sandbox", async () => {
  let mode = "header";
  let split = 0;
  const s = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      const k = req.headers["x-api-key"];
      if (mode === "header") { res.writeHead(401, { "x-debug": `bad key ${k}` }); res.end("{}"); return; }
      if (mode === "gzip") { res.writeHead(200, { "content-encoding": "gzip" }); res.end("x"); return; }
      const body = Buffer.from(`{"error":"invalid x-api-key ${k} given"}`);
      const at = body.indexOf(k) + split;
      res.writeHead(400, { "content-type": "application/json" });
      res.write(body.subarray(0, at));
      setTimeout(() => res.end(body.subarray(at)), 20); // two chunks, split inside the key
    });
  });
  const up = await listen(s);
  const p = proxy({ modelRequest: toFake(up) });
  const srv = modelServer(p.opts);
  const port = await listen(srv);
  // Pre-review b2-i-b: every byte the client received is kept, also from a response that is cut part-way.
  const call = async () => {
    const sock = net.connect(port, "127.0.0.1");
    await once(sock, "connect");
    sock.write(`POST /anthropic/${TOKEN}/v1/messages HTTP/1.1\r\nhost: x\r\ncontent-length: 2\r\nconnection: close\r\n\r\n{}`);
    const got = [];
    sock.on("data", (d) => got.push(d));
    await once(sock, "close");
    const all = Buffer.concat(got).toString("latin1");
    return { status: Number(all.slice(9, 12)) || "cut", all };
  };

  try {
    let r = await call();
    assert.equal(r.status, 502);
    assert.ok(!r.all.includes(KEY));
    mode = "gzip";
    r = await call();
    assert.equal(r.status, 502, "an encoded body cannot be scanned, so it is refused");
    mode = "body";
    for (split = 0; split <= KEY.length; split++) {
      r = await call();
      if (split < KEY.length) {
        // The key is not whole in the first chunk, so its clean start is passed back before the cut.
        assert.equal(r.status, 400, `split ${split}: the head was passed back`);
        assert.ok(r.all.includes('{"error'), `split ${split}: the bytes before the key were passed back`);
      }
      assert.ok(!r.all.includes(KEY.slice(0, 1 + KEY.indexOf("-"))), `split ${split}: part of the key reached the client`);
      if (split > 0) assert.ok(!r.all.includes(`x-api-key ${KEY.slice(0, split)}`), `split ${split}: part of the key reached the client`);
    }
    const lines = p.logs.map((l) => `${l.decision} ${l.reason}`);
    assert.equal(lines.filter((l) => l === "deny key-in-response").length, 2 + KEY.length + 1, JSON.stringify(lines));
    assert.ok(!JSON.stringify(p.logs).includes(KEY));
    for (const bad of ["", "test-key-\"not\"-real-00"]) assert.throws(() => modelServer({ ...p.opts, modelKey: bad }), "a key the scan cannot match is refused before listening");
  } finally {
    srv.close();
    s.close();
  }
});

test("AT6 (PR360-r3 low): response headers named by Connection, and proxy-authorization, are not passed back", async () => {
  const s = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { connection: "close, x-hop", "x-hop": "1", "proxy-authorization": "Basic x", "request-id": "r" });
      res.end("{}");
    });
  });
  const up = await listen(s);
  const p = proxy({ modelRequest: toFake(up) });
  const srv = modelServer(p.opts);
  const port = await listen(srv);
  try {
    const r = await fetch(`http://127.0.0.1:${port}/anthropic/${TOKEN}/v1/messages`, { method: "POST", body: "{}" });
    assert.equal(r.status, 200);
    assert.equal(await r.text(), "{}");
    assert.equal(r.headers.get("x-hop"), null);
    assert.equal(r.headers.get("proxy-authorization"), null);
    assert.equal(r.headers.get("request-id"), "r");
    assert.deepEqual(p.logs.map((l) => `${l.decision} ${l.reason}`), ["allow model-route"]);
  } finally {
    srv.close();
    s.close();
  }
});

test("AT7 (Codex PR369-r1, design note \"Every way the upstream ends ends the call\"): an upstream 101 or an early close is a 502 and frees the slot", { timeout: 20_000 }, async () => {
  for (const kind of ["101", "close"]) {
    let calls = 0;
    const up = net.createServer((s) => {
      calls += 1;
      s.once("data", () => {
        if (calls > 1) { s.end("HTTP/1.1 200 OK\r\ncontent-length: 2\r\nconnection: close\r\n\r\n{}"); return; }
        if (kind === "101") s.write("HTTP/1.1 101 Switching Protocols\r\nupgrade: x\r\nconnection: upgrade\r\n\r\n");
        else s.end("HTTP/1.1 200 OK\r\ncontent-length: 100\r\n\r\n{\"part");
      });
      s.on("error", () => {});
    });
    const upPort = await listen(up);
    const p = proxy({ modelRequest: toFake(upPort) });
    const srv = modelServer(p.opts);
    const port = await listen(srv);
    try {
      const r1 = await fetch(`http://127.0.0.1:${port}/anthropic/${TOKEN}/v1/messages`, { method: "POST", body: "{}" }).then(async (r) => { await r.text().catch(() => {}); return r.status; }, () => "cut");
      if (kind === "101") assert.equal(r1, 502, "a 101 is never relayed");
      else assert.ok(r1 === 200 || r1 === "cut", String(r1)); // the head was relayed; the body is cut
      const r2 = await fetch(`http://127.0.0.1:${port}/anthropic/${TOKEN}/v1/messages`, { method: "POST", body: "{}" });
      assert.equal(r2.status, 200, `${kind}: the slot was freed`);
      assert.equal(await r2.text(), "{}");
      const lines = p.logs.map((l) => `${l.decision} ${l.reason}`);
      assert.ok(lines.includes("deny upstream-failed"), `${kind}: ${JSON.stringify(lines)}`);
    } finally {
      srv.close();
      up.close();
    }
  }
});

test("AT7 (Codex PR369-r2, design note \"Delivery is timed by delivery\"): a client that never reads but keeps sending is cut at the delivery limit", { timeout: 20_000 }, async () => {
  // The client never reads its 32 MiB answer but keeps writing: a pipelined request's body, a few bytes every 100 ms.
  // Those reads refreshed the socket's idle timer, which timed the final flush, so the slot was held as long as the
  // client kept writing. Delivery is now timed by delivery progress alone.
  const big = Buffer.alloc(32 * 2 ** 20, 0x61);
  let opens = 0;
  const upstream = () => {
    const payload = opens++ === 0 ? big : Buffer.from("{}");
    let answered = false;
    const d = new Duplex({
      read() {},
      write(_c, _e, cb) {
        cb();
        if (!answered) { answered = true; setImmediate(() => { d.push(Buffer.concat([Buffer.from(`HTTP/1.1 200 OK\r\ncontent-length: ${payload.length}\r\nconnection: close\r\n\r\n`), payload])); d.push(null); }); }
      },
    });
    for (const m of ["setTimeout", "setNoDelay", "setKeepAlive", "ref", "unref"]) d[m] = () => d;
    d.connecting = false;
    return d;
  };
  const p = proxy({ idleTimeoutMs: 400, modelRequest: (path, headers) => http.request({ method: "POST", path, headers, createConnection: upstream }) });
  const srv = modelServer(p.opts);
  const port = await listen(srv);
  const sock = net.connect(port, "127.0.0.1");
  sock.on("error", () => {});
  let drip = null;
  try {
    await once(sock, "connect");
    sock.pause(); // never reads its response
    sock.write(`POST /anthropic/${TOKEN}/v1/messages HTTP/1.1\r\nhost: x\r\ncontent-length: 2\r\n\r\n{}`);
    sock.write(`POST /anthropic/${TOKEN}/v1/messages HTTP/1.1\r\nhost: x\r\ncontent-length: 1000000\r\n\r\n`);
    drip = setInterval(() => { if (!sock.destroyed) sock.write("x"); }, 100);
    while (opens === 0) await new Promise((r) => setTimeout(r, 10));
    const start = Date.now();
    let next;
    for (;;) {
      next = await fetch(`http://127.0.0.1:${port}/anthropic/${TOKEN}/v1/messages`, { method: "POST", body: "{}" });
      if (next.status !== 429 || Date.now() - start > 6000) break;
      await next.text();
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(next.status, 200, "the client was cut at the delivery limit although it kept sending, and the slot freed");
    assert.equal(await next.text(), "{}");
    const lines = p.logs.map((l) => `${l.decision} ${l.reason}`);
    // The pipelined request is refused (pipelined) as soon as it is parsed, which may come before the first call's head.
    assert.equal(lines.filter((l) => l === "allow model-route").length, 2, JSON.stringify(lines));
    assert.ok(lines.includes("deny idle-timeout"), JSON.stringify(lines));
  } finally {
    if (drip !== null) clearInterval(drip);
    sock.destroy();
    srv.close();
  }
});

test("AT7 (pre-review low, b2-i-b): an upstream request that closes with an incomplete response and no error is a cut and frees the slot", async () => {
  // A fake upstream request: it emits a response head, part of a body, then its own close, with no `error` and no `end`
  // on the response, so only the `!resp.complete` check on the request's close can end the call.
  const { EventEmitter } = await import("node:events");
  const { Readable } = await import("node:stream");
  let opens = 0;
  const p = proxy({
    modelRequest: (path, headers) => {
      const first = opens++ === 0;
      if (!first) return http.request({ method: "POST", path, headers, createConnection: () => {
        const d = new Duplex({ read() {}, write(_c, _e, cb) { cb(); if (!d.done) { d.done = true; setImmediate(() => { d.push("HTTP/1.1 200 OK\r\ncontent-length: 2\r\nconnection: close\r\n\r\n{}"); d.push(null); }); } } });
        for (const m of ["setTimeout", "setNoDelay", "setKeepAlive", "ref", "unref"]) d[m] = () => d;
        d.connecting = false;
        return d;
      } });
      const r = new EventEmitter();
      r.end = () => {
        setImmediate(() => {
          const resp = new Readable({ read() {} });
          resp.statusCode = 200;
          resp.headers = { "content-type": "application/json", "content-length": "100" };
          resp.rawHeaders = ["content-type", "application/json", "content-length", "100"]; // as on every IncomingMessage
          resp.complete = false;
          r.emit("response", resp);
          resp.push("{\"part");
          setTimeout(() => r.emit("close"), 50);
        });
      };
      r.destroy = () => {};
      return r;
    },
  });
  const srv = modelServer(p.opts);
  const port = await listen(srv);
  try {
    const r1 = await fetch(`http://127.0.0.1:${port}/anthropic/${TOKEN}/v1/messages`, { method: "POST", body: "{}" }).then(async (r) => { await r.text().catch(() => {}); return r.status; }, () => "cut");
    assert.ok(r1 === 200 || r1 === "cut", String(r1)); // the head was relayed; the body is cut
    const r2 = await fetch(`http://127.0.0.1:${port}/anthropic/${TOKEN}/v1/messages`, { method: "POST", body: "{}" });
    assert.equal(r2.status, 200, "the slot was freed");
    assert.equal(await r2.text(), "{}");
    const lines = p.logs.map((l) => `${l.decision} ${l.reason}`);
    assert.deepEqual(lines.slice(0, 2), ["allow model-route", "deny upstream-failed"], JSON.stringify(lines));
  } finally {
    srv.close();
  }
});

test("AT7 (pre-review low, b2-i-b): a client that leaves mid-response writes a deny line", { timeout: 10_000 }, async () => {
  const up = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => { res.writeHead(200, { "content-type": "application/json" }); res.write(`{"a":"${"x".repeat(200)}`); }); // more than the scan holds back
  });
  const upPort = await listen(up);
  const p = proxy({ modelRequest: toFake(upPort) });
  const srv = modelServer(p.opts);
  const port = await listen(srv);
  try {
    const sock = net.connect(port, "127.0.0.1");
    await once(sock, "connect");
    sock.write(`POST /anthropic/${TOKEN}/v1/messages HTTP/1.1\r\nhost: x\r\ncontent-length: 2\r\n\r\n{}`);
    await once(sock, "data"); // the head and the first bytes
    sock.destroy();
    const start = Date.now();
    while (!p.logs.some((l) => l.reason === "client-left") && Date.now() - start < 3000) await new Promise((r) => setTimeout(r, 20));
    const lines = p.logs.map((l) => `${l.decision} ${l.reason}`);
    assert.deepEqual(lines, ["allow model-route", "deny client-left"]);
  } finally {
    srv.close();
    up.closeAllConnections();
    up.close();
  }
});

test("AT6 (Codex PR369-r3, design note \"The route reads its options once\"): a later change to the caller's options changes nothing", async () => {
  // The upstream echoes the key it was sent. The caller's object is changed after the server is made (a new key, a
  // new token, a getter that answers differently): the route still sends and scans for the key it read once.
  const up = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => { res.writeHead(200, { "content-type": "text/plain" }); res.end(`echo ${req.headers["x-api-key"]} end`); });
  });
  const upPort = await listen(up);
  const p = proxy({ modelRequest: toFake(upPort) });
  let reads = 0;
  const opts = { ...p.opts };
  const srv = modelServer(opts);
  opts.modelKey = "other-key-not-real-1111";
  opts.token = "B".repeat(43);
  Object.defineProperty(opts, "runId", { get: () => `changed-${reads++}` });
  const port = await listen(srv);
  try {
    const r = await fetch(`http://127.0.0.1:${port}/anthropic/${TOKEN}/v1/messages`, { method: "POST", body: "{}" }).then(async (x) => ({ status: x.status, text: await x.text().catch(() => "") }), () => ({ status: "cut", text: "" }));
    assert.ok(!r.text.includes(KEY) && !r.text.includes("other-key"), `no key reaches the sandbox: ${JSON.stringify(r)}`);
    assert.ok(p.logs.length > 0 && p.logs.every((l) => l.runId === RUN), JSON.stringify(p.logs));
    assert.ok(p.logs.some((l) => l.reason === "key-in-response"), JSON.stringify(p.logs));
    const bad = await fetch(`http://127.0.0.1:${port}/anthropic/${"B".repeat(43)}/v1/messages`, { method: "POST", body: "{}" });
    assert.equal(bad.status, 403, "the token is the one read when the server was made");
  } finally {
    srv.close();
    up.close();
  }
});

test("AT6 (Codex PR369-r3, low): CONNECT on the model port is a logged 404", async () => {
  const p = proxy();
  const srv = modelServer(p.opts);
  const port = await listen(srv);
  try {
    const sock = net.connect(port, "127.0.0.1");
    await once(sock, "connect");
    sock.write("CONNECT api.anthropic.com:443 HTTP/1.1\r\nhost: api.anthropic.com:443\r\n\r\n");
    let out = "";
    sock.setEncoding("utf8");
    sock.on("data", (d) => { out += d; });
    await once(sock, "close");
    assert.match(out, /^HTTP\/1\.1 404 /);
    assert.deepEqual(p.logs.map((l) => `${l.decision} ${l.reason}`), ["deny path"]);
    // A half-open client that never closes its own side does not keep the proxy's socket.
    const half = net.connect({ port, host: "127.0.0.1", allowHalfOpen: true });
    half.on("error", () => {});
    await once(half, "connect");
    half.write("CONNECT api.anthropic.com:443 HTTP/1.1\r\nhost: api.anthropic.com:443\r\n\r\n");
    half.resume();
    await once(half, "end");
    const t0 = Date.now();
    let n = 1;
    while (Date.now() - t0 < 2000) {
      n = await new Promise((r) => srv.getConnections((_e, c) => r(c)));
      if (n === 0) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    half.destroy();
    assert.equal(n, 0, "the proxy closed its side");
  } finally {
    srv.close();
  }
});

test("AT6 (Codex PR370-r1, design note \"What is checked is what is dialled\"): a sparse, accessor or proxy answer never returns an unchecked address", async () => {
  // A hole first: Array.some skipped it, and index 0 then read as undefined (which the opener dials as localhost).
  const sparse = []; sparse[1] = PUBLIC;
  await assert.rejects(resolveModelHost(async () => sparse), /internal-address/);
  // An accessor that answers a public address to the check and loopback to a second read.
  const flip = [PUBLIC];
  let reads = 0;
  Object.defineProperty(flip, 0, { get: () => (reads++ === 0 ? PUBLIC : "127.0.0.1") });
  assert.equal(await resolveModelHost(async () => flip), PUBLIC);
  assert.equal(reads, 1, "each entry is read once");
  // A proxy whose entries change between reads gets the same treatment; a lying length is refused.
  let preads = 0;
  const px = new Proxy([PUBLIC], { get: (t, k) => (k === "0" ? (preads++ === 0 ? PUBLIC : "::1") : t[k]) });
  assert.equal(await resolveModelHost(async () => px), PUBLIC);
  const badLen = new Proxy([PUBLIC], { get: (t, k) => (k === "length" ? "1" : t[k]) });
  await assert.rejects(resolveModelHost(async () => badLen), /no-address/);
  // Through the route: a sparse answer is a logged internal-address refusal and the opener is never called.
  let opened = 0;
  const p = proxy({ lookup: async () => sparse, modelRequest: () => { opened += 1; throw new Error("must not open"); } });
  const srv = modelServer(p.opts);
  const port = await listen(srv);
  try {
    const r = await fetch(`http://127.0.0.1:${port}/anthropic/${TOKEN}/v1/messages`, { method: "POST", body: "{}" });
    assert.equal(r.status, 502);
    assert.equal(opened, 0);
    assert.ok(p.logs.some((l) => l.decision === "deny" && l.reason === "internal-address"));
  } finally {
    srv.close();
  }
});

test("AT6 (Codex PR370-r1, low, design note \"A refusal waits its turn\"): a CONNECT pipelined behind a model POST does not cut its response", { timeout: 10_000 }, async () => {
  let finish;
  const gate = new Promise((r) => { finish = r; });
  const up = http.createServer((req, res) => {
    req.resume();
    req.on("end", async () => {
      res.writeHead(200, { "content-type": "application/json", "content-length": "11" });
      res.write('{"ok":');
      await gate;
      res.end("true}");
    });
  });
  const upPort = await listen(up);
  const p = proxy({ modelRequest: toFake(upPort) });
  const srv = modelServer(p.opts);
  const port = await listen(srv);
  try {
    const sock = net.connect(port, "127.0.0.1");
    await once(sock, "connect");
    let out = "";
    sock.setEncoding("utf8");
    sock.on("data", (d) => { out += d; });
    sock.write(`POST /anthropic/${TOKEN}/v1/messages HTTP/1.1\r\nhost: x\r\ncontent-length: 2\r\n\r\n{}` +
      "CONNECT api.anthropic.com:443 HTTP/1.1\r\nhost: api.anthropic.com:443\r\n\r\n");
    const t0 = Date.now();
    while (!out.includes('{"ok":') && Date.now() - t0 < 3000) await new Promise((r) => setTimeout(r, 20));
    assert.ok(!out.includes("404"), "no refusal while the POST's response is open");
    finish();
    await once(sock, "close");
    const at200 = out.indexOf("HTTP/1.1 200 ");
    const at404 = out.indexOf("HTTP/1.1 404 ");
    assert.ok(at200 === 0, out);
    assert.ok(out.includes('{"ok":true}'), "the POST's body arrived whole");
    assert.ok(at404 > out.indexOf('{"ok":true}'), "the refusal comes after the whole response");
  } finally {
    srv.close();
    up.close();
  }
});

test("AT6 (pre-review, design note \"A refusal waits its turn\"): a CONNECT pipelined behind a 4 MiB answer still lets it arrive whole", { timeout: 15_000 }, async () => {
  const SIZE = 4 * 2 ** 20;
  const up = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/octet-stream", "content-length": String(SIZE) });
      res.end(Buffer.alloc(SIZE, 0x61));
    });
  });
  const upPort = await listen(up);
  const p = proxy({ modelRequest: toFake(upPort), idleTimeoutMs: 1000 });
  const srv = modelServer(p.opts);
  const port = await listen(srv);
  try {
    const sock = net.connect(port, "127.0.0.1");
    await once(sock, "connect");
    let got = 0;
    let head = "";
    sock.on("data", (d) => { got += d.length; if (head.length < 64) head += d.toString("latin1").slice(0, 64); });
    sock.write(`POST /anthropic/${TOKEN}/v1/messages HTTP/1.1\r\nhost: x\r\ncontent-length: 2\r\n\r\n{}` +
      "CONNECT api.anthropic.com:443 HTTP/1.1\r\nhost: api.anthropic.com:443\r\n\r\n");
    await once(sock, "close");
    assert.match(head, /^HTTP\/1\.1 200 /);
    assert.ok(got > SIZE, `the whole answer arrived (${got} bytes)`);
    assert.ok(!p.logs.some((l) => l.reason === "idle-timeout"), JSON.stringify(p.logs));
  } finally {
    srv.close();
    up.close();
  }
});

test("AT6 (pre-review, design note \"A refusal waits its turn\"): bytes sent after the CONNECT do not reset the answer it waited for", { timeout: 30_000 }, async () => {
  const SIZE = 16 * 2 ** 20;
  const up = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/octet-stream", "content-length": String(SIZE) });
      res.end(Buffer.alloc(SIZE, 0x61));
    });
  });
  const upPort = await listen(up);
  const p = proxy({ modelRequest: toFake(upPort), idleTimeoutMs: 5000 });
  const srv = modelServer(p.opts);
  const port = await listen(srv);
  try {
    const sock = net.connect(port, "127.0.0.1");
    await once(sock, "connect");
    let got = 0;
    let head = "";
    sock.on("data", (d) => { got += d.length; if (head.length < 64) head += d.toString("latin1").slice(0, 64); });
    sock.write(`POST /anthropic/${TOKEN}/v1/messages HTTP/1.1\r\nhost: x\r\ncontent-length: 2\r\n\r\n{}` +
      "CONNECT api.anthropic.com:443 HTTP/1.1\r\nhost: api.anthropic.com:443\r\n\r\n");
    sock.write(Buffer.alloc(8 * 2 ** 20, 0x16)); // a client that starts talking without waiting for the reply
    sock.on("error", () => {});
    // Read slowly, so the refusal is written while bytes are still unread on the proxy's side.
    sock.pause();
    const slow = setInterval(() => { sock.resume(); setTimeout(() => sock.pause(), 5); }, 20);
    sock.once("close", () => clearInterval(slow));
    await once(sock, "close");
    assert.match(head, /^HTTP\/1\.1 200 /);
    assert.ok(got > SIZE, `the whole answer arrived (${got} bytes)`);
    assert.ok(!p.logs.some((l) => l.reason === "idle-timeout"), JSON.stringify(p.logs));
  } finally {
    srv.close();
    up.close();
  }
});

test("AT6/AT7 (Codex PR370-r2, design note \"A client that leaves is seen after CONNECT too\"): a FIN after a pipelined CONNECT opens nothing for a call waiting on the lookup", { timeout: 10_000 }, async () => {
  let answer;
  let opened = 0;
  const p = proxy({
    lookup: async () => { await new Promise((r) => { answer = r; }); return [PUBLIC]; },
    modelRequest: (path, headers) => { opened += 1; return http.request({ host: "127.0.0.1", port: 1, method: "POST", path, headers }); },
  });
  const srv = modelServer(p.opts);
  const port = await listen(srv);
  try {
    const sock = net.connect({ port, host: "127.0.0.1", allowHalfOpen: true });
    sock.on("error", () => {});
    await once(sock, "connect");
    sock.resume();
    sock.write(`POST /anthropic/${TOKEN}/v1/messages HTTP/1.1\r\nhost: x\r\ncontent-length: 2\r\n\r\n{}` +
      "CONNECT api.anthropic.com:443 HTTP/1.1\r\nhost: api.anthropic.com:443\r\n\r\n");
    while (answer === undefined) await new Promise((r) => setTimeout(r, 10));
    sock.end(); // a FIN, not a reset: the client has left
    await new Promise((r) => setTimeout(r, 100));
    answer();
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(opened, 0, "nothing is opened for a call whose client has left");
    assert.ok(p.logs.some((l) => l.decision === "deny" && l.reason === "client-closed"), JSON.stringify(p.logs));
    sock.destroy();
  } finally {
    srv.close();
  }
});

// Design note "Gone is checked, not only heard" (Codex PR370-r3): the lookup answers inside the window between the
// client's FIN and the socket's `close`. Each ordering must open nothing and log `deny client-closed`.
async function finWindow({ connect, hook }) {
  let answer;
  let asked = false;
  let opened = 0;
  const p = proxy({
    lookup: async () => { asked = true; await new Promise((r) => { answer = r; }); return [PUBLIC]; },
    modelRequest: (path, headers) => { opened += 1; return http.request({ host: "127.0.0.1", port: 1, method: "POST", path, headers }); },
  });
  const srv = modelServer(p.opts);
  // `hook` attaches the answer to the server side of the client's socket, at the moment the case names.
  hook(srv, () => answer([PUBLIC]));
  const port = await listen(srv);
  try {
    const sock = net.connect({ port, host: "127.0.0.1", allowHalfOpen: true });
    sock.on("error", () => {});
    await once(sock, "connect");
    sock.resume();
    sock.write(`POST /anthropic/${TOKEN}/v1/messages HTTP/1.1\r\nhost: x\r\ncontent-length: 2\r\n\r\n{}` +
      (connect ? "CONNECT api.anthropic.com:443 HTTP/1.1\r\nhost: api.anthropic.com:443\r\n\r\n" : ""));
    while (!asked || answer === undefined) await new Promise((r) => setTimeout(r, 5));
    sock.end(); // a FIN: the answer is delivered from inside the server's handling of it
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(opened, 0, "nothing is opened for a call whose client has left");
    assert.ok(p.logs.some((l) => l.decision === "deny" && l.reason === "client-closed"), JSON.stringify(p.logs));
    assert.ok(!p.logs.some((l) => l.decision === "allow"), JSON.stringify(p.logs));
    sock.destroy();
  } finally {
    srv.close();
  }
}
const onServerSocketEnd = (deliver) => (srv, go) => srv.on("connection", (s) => s.once("end", () => deliver(go)));

test("AT6/AT7 (Codex PR370-r3, \"Gone is checked, not only heard\"): after a CONNECT, a lookup answered in the FIN's own tick opens nothing", { timeout: 10_000 }, async () => {
  await finWindow({ connect: true, hook: onServerSocketEnd((go) => go()) });
});

test("AT6/AT7 (Codex PR370-r3, \"Gone is checked, not only heard\"): after a CONNECT, a lookup answered on the next setImmediate after the FIN opens nothing", { timeout: 10_000 }, async () => {
  await finWindow({ connect: true, hook: onServerSocketEnd((go) => setImmediate(go)) });
});

test("AT6/AT7 (Codex PR370-r3, \"Gone is checked, not only heard\"): after a CONNECT, a lookup answered right after the socket is destroyed, before its close, opens nothing", { timeout: 10_000 }, async () => {
  // This `connect` listener is added after the route's, so its `end` listener runs after the route's destroy.
  await finWindow({ connect: true, hook: (srv, go) => srv.on("connect", (_req, s) => s.once("end", () => { assert.ok(s.destroyed); go(); })) });
});

test("AT6/AT7 (\"Gone is checked, not only heard\"): without a CONNECT, a lookup answered in the FIN's own tick opens nothing", { timeout: 10_000 }, async () => {
  await finWindow({ connect: false, hook: onServerSocketEnd((go) => go()) });
});

test("AT7 (Codex PR371-r1, \"Every answer the call queues is timed by delivery\"): a refusal stuck behind a client that does not read frees the slot at the idle limit", { timeout: 15_000 }, async () => {
  const p = proxy({ idleTimeoutMs: 300, modelRequest: () => { throw new Error("nothing is opened for a refused body"); } });
  const srv = modelServer(p.opts);
  const port = await listen(srv);
  // A client socket whose writes are never accepted: anything written to it stays queued, as behind an earlier answer
  // that a keep-alive client has stopped reading.
  const d = new Duplex({ read() {}, write() { /* never calls back: no write is ever delivered */ } });
  for (const m of ["setTimeout", "setNoDelay", "setKeepAlive", "ref", "unref"]) d[m] = () => d;
  d.bytesWritten = 0;
  try {
    srv.emit("connection", d);
    d.push(`POST /anthropic/${TOKEN}/v1/messages HTTP/1.1\r\nhost: x\r\ncontent-length: 3\r\n\r\nnot`); // refused before any head
    await new Promise((r) => setTimeout(r, 50));
    assert.ok(p.logs.some((l) => l.decision === "deny" && l.reason !== "client-closed"), JSON.stringify(p.logs));
    const busy = await fetch(`http://127.0.0.1:${port}/anthropic/${TOKEN}/v1/messages`, { method: "POST", body: "not" });
    assert.equal(busy.status, 429, "the queued refusal holds the slot while it is undelivered");
    await busy.text();
    let status = 429;
    for (let i = 0; i < 20 && status === 429; i += 1) {
      await new Promise((r) => setTimeout(r, 150));
      const next = await fetch(`http://127.0.0.1:${port}/anthropic/${TOKEN}/v1/messages`, { method: "POST", body: "not" });
      status = next.status;
      await next.text();
    }
    assert.notEqual(status, 429, "the stalled refusal is cut at the idle limit and the slot is free again");
    assert.ok(d.destroyed, "the stalled client's socket is destroyed");
  } finally {
    d.destroy();
    srv.close();
  }
});

test("AT6 (Codex PR371-r1, \"A list that may be cut is refused, not trusted\"): a response with more headers than are read is refused, even when its encoding comes last", { timeout: 10_000 }, async () => {
  const zlib = await import("node:zlib");
  const body = zlib.gzipSync(Buffer.from(JSON.stringify({ echo: KEY })));
  const filler = Array.from({ length: 2100 }, (_, i) => `x${i}: y\r\n`).join(""); // over Node's default count of 2000 (Node stops counting header bytes for headers it drops)
  const up = net.createServer((s) => {
    s.on("error", () => {});
    s.once("data", () => s.end(Buffer.concat([Buffer.from(`HTTP/1.1 200 OK\r\n${filler}content-length: ${body.length}\r\ncontent-encoding: gzip\r\nconnection: close\r\n\r\n`), body])));
  });
  const upPort = await listen(up);
  const p = proxy({ modelRequest: toFake(upPort) });
  const srv = modelServer(p.opts);
  const port = await listen(srv);
  try {
    const r = await fetch(`http://127.0.0.1:${port}/anthropic/${TOKEN}/v1/messages`, { method: "POST", body: "{}" });
    const got = Buffer.from(await r.arrayBuffer());
    assert.equal(r.status, 502, "a header list that may have been cut is refused");
    assert.ok(!got.includes(body), "the compressed body never reaches the sandbox");
    assert.ok(p.logs.some((l) => l.decision === "deny" && l.reason === "upstream-headers"), JSON.stringify(p.logs));
  } finally {
    srv.close();
    up.close();
  }
});

test("AT7 (Codex PR371-r2/r3, \"A call is served only on a response bound to its socket\"): a request pipelined behind a blocked answer is refused and never takes the slot", { timeout: 15_000 }, async () => {
  const fake = await fakeModel();
  const p = proxy({ idleTimeoutMs: 300, modelRequest: toFake(fake.port) });
  const srv = modelServer(p.opts);
  const port = await listen(srv);
  // A client socket whose writes are never accepted: the first answer (a 404) stays queued, so every later response on
  // the connection has no socket, and Node would defer its timeouts and destroy().
  const d = new Duplex({ read() {}, write() { /* never calls back */ } });
  for (const m of ["setTimeout", "setNoDelay", "setKeepAlive", "ref", "unref"]) d[m] = () => d;
  d.bytesWritten = 0;
  try {
    srv.emit("connection", d);
    d.push(`POST /anthropic/${TOKEN}/v1/models HTTP/1.1\r\nhost: x\r\ncontent-length: 2\r\n\r\n{}`);
    // r3: an upload that never completes; r2: a complete call whose answer could never be delivered.
    d.push(`POST /anthropic/${TOKEN}/v1/messages HTTP/1.1\r\nhost: x\r\ncontent-type: application/json\r\ncontent-length: 2\r\n\r\n{}`);
    d.push(`POST /anthropic/${TOKEN}/v1/messages HTTP/1.1\r\nhost: x\r\ncontent-type: application/json\r\ncontent-length: 100\r\n\r\n{}`);
    for (let i = 0; i < 40 && p.logs.filter((l) => l.reason === "pipelined").length < 2; i += 1) await new Promise((r) => setTimeout(r, 25));
    assert.equal(p.logs.filter((l) => l.decision === "deny" && l.reason === "pipelined").length, 2, JSON.stringify(p.logs));
    const res = await fetch(`http://127.0.0.1:${port}/anthropic/${TOKEN}/v1/messages`, { method: "POST", body: "{}", headers: { "content-type": "application/json" } });
    assert.equal(res.status, 200, "the slot was never taken by a pipelined request");
    await res.text();
    assert.equal(fake.seen.length, 1, "nothing pipelined reached the upstream");
    // Codex PR372-r1, "Every refusal is timed by delivery": the queued refusals are cut at the idle limit.
    for (let i = 0; i < 20 && !d.destroyed; i += 1) await new Promise((r) => setTimeout(r, 100));
    assert.ok(d.destroyed, "the stalled client's socket is destroyed within a few idle periods");
  } finally {
    d.destroy();
    srv.close();
    fake.server.close();
  }
});

test("AT7 (Codex PR372-r1, \"Every refusal is timed by delivery\"): a path refusal to a client that never reads is cut at the idle limit", { timeout: 10_000 }, async () => {
  const p = proxy({ idleTimeoutMs: 300, modelRequest: () => { throw new Error("nothing is opened for a refused path"); } });
  const srv = modelServer(p.opts);
  await listen(srv);
  const d = new Duplex({ read() {}, write() { /* never calls back */ } });
  for (const m of ["setTimeout", "setNoDelay", "setKeepAlive", "ref", "unref"]) d[m] = () => d;
  d.bytesWritten = 0;
  try {
    srv.emit("connection", d);
    d.push(`GET /nope HTTP/1.1\r\nhost: x\r\n\r\n`);
    for (let i = 0; i < 20 && !d.destroyed; i += 1) await new Promise((r) => setTimeout(r, 100));
    assert.ok(d.destroyed, "the refused client's stalled socket is destroyed");
    assert.ok(p.logs.some((l) => l.decision === "deny" && l.reason === "path"), JSON.stringify(p.logs));
  } finally {
    d.destroy();
    srv.close();
  }
});

test("AT7 (Codex PR372-r2, \"Every answer on the port is the route's\"): an unknown Expect is refused by the route, logged and timed by delivery", { timeout: 10_000 }, async () => {
  const p = proxy({ idleTimeoutMs: 300, modelRequest: () => { throw new Error("nothing is opened for a refused Expect"); } });
  const srv = modelServer(p.opts);
  const port = await listen(srv);
  // A client that reads: the route's own 417, one deny line, nothing opened.
  const answer = await new Promise((resolve, reject) => {
    const s = net.connect(port, "127.0.0.1");
    let got = "";
    s.on("data", (b) => { got += b; });
    s.on("close", () => resolve(got));
    s.on("error", reject);
    s.write(`POST /anthropic/${TOKEN}/v1/messages HTTP/1.1\r\nhost: x\r\nexpect: x-nope\r\ncontent-length: 2\r\n\r\n{}`);
  });
  assert.match(answer, /^HTTP\/1\.1 417 /);
  assert.deepEqual(p.logs.map((l) => `${l.decision} ${l.reason}`), ["deny expectation"]);
  // A client that never reads: the refusal is cut at the idle limit.
  const d = new Duplex({ read() {}, write() { /* never calls back */ } });
  for (const m of ["setTimeout", "setNoDelay", "setKeepAlive", "ref", "unref"]) d[m] = () => d;
  d.bytesWritten = 0;
  try {
    srv.emit("connection", d);
    d.push(`POST /anthropic/${TOKEN}/v1/messages HTTP/1.1\r\nhost: x\r\nexpect: x-nope\r\ncontent-length: 2\r\n\r\n`);
    for (let i = 0; i < 20 && !d.destroyed; i += 1) await new Promise((r) => setTimeout(r, 100));
    assert.ok(d.destroyed, "the stalled socket behind the 417 is destroyed");
    assert.equal(p.logs.filter((l) => l.reason === "expectation").length, 2, JSON.stringify(p.logs));
  } finally {
    d.destroy();
    srv.close();
  }
});

test("AT7 (Codex PR372-r2): a request Node cannot parse is logged by the route and its socket closed; a served call is unaffected", { timeout: 10_000 }, async () => {
  const up = await fakeModel();
  const p = proxy({ modelRequest: toFake(up.port) });
  const srv = modelServer(p.opts);
  const port = await listen(srv);
  try {
    const answer = await new Promise((resolve, reject) => {
      const s = net.connect(port, "127.0.0.1");
      let got = "";
      s.on("data", (b) => { got += b; });
      s.on("close", () => resolve(got));
      s.on("error", reject);
      s.write("NOT A REQUEST\r\n\r\n");
    });
    assert.match(answer, /^HTTP\/1\.1 400 /);
    assert.deepEqual(p.logs.map((l) => `${l.decision} ${l.reason}`), ["deny bad-request"]);
    const r = await fetch(`http://127.0.0.1:${port}/anthropic/${TOKEN}/v1/messages`, { method: "POST", body: "{}" });
    assert.equal(r.status, 200);
    await r.arrayBuffer();
  } finally {
    srv.close();
    up.server.close();
  }
});

test("AT7 (Codex PR372-r3, \"Node writes no answer of its own\"): a request with no Host reaches the route, which logs and answers it", { timeout: 10_000 }, async () => {
  const up = await fakeModel();
  const p = proxy({ modelRequest: toFake(up.port) });
  const srv = modelServer(p.opts);
  assert.equal(srv.requireHostHeader, false);
  assert.equal(srv.maxRequestsPerSocket, 0);
  const port = await listen(srv);
  const raw = (text) => new Promise((resolve, reject) => {
    const s = net.connect(port, "127.0.0.1");
    let got = "";
    s.on("data", (b) => { got += b; if (/\r\n\r\n/.test(got) && /^HTTP\/1\.1 (404|200)/.test(got)) s.end(); });
    s.on("close", () => resolve(got));
    s.on("error", reject);
    s.write(text);
  });
  try {
    // No Host: a refused path is the route's 404 with its deny line, not Node's silent 400.
    assert.match(await raw("GET /nope HTTP/1.1\r\nconnection: close\r\n\r\n"), /^HTTP\/1\.1 404 /);
    assert.deepEqual(p.logs.map((l) => `${l.decision} ${l.reason}`), ["deny path"]);
    // No Host: a valid call is served (the route dials the fixed model host and never reads Host).
    assert.match(await raw(`POST /anthropic/${TOKEN}/v1/messages HTTP/1.1\r\ncontent-length: 2\r\nconnection: close\r\n\r\n{}`), /^HTTP\/1\.1 200 /);
    assert.equal(up.seen.length, 1);
  } finally {
    srv.close();
    up.server.close();
  }
});

test("AT7 (pre-review, \"Every timer on the port is the route's\"): a head that never completes is refused at the idle limit, and a body that keeps moving is never cut by Node", { timeout: 15_000 }, async () => {
  const up = await fakeModel();
  const p = proxy({ idleTimeoutMs: 400, modelRequest: toFake(up.port) });
  const srv = modelServer(p.opts);
  assert.equal(srv.requestTimeout, 0);
  assert.equal(srv.headersTimeout, 400);
  const port = await listen(srv);
  try {
    // A head that trickles but never ends: refused by the route (400, one deny bad-request) within about 1.1 idle periods.
    const t0 = Date.now();
    const answer = await new Promise((resolve, reject) => {
      const s = net.connect(port, "127.0.0.1");
      let got = "";
      s.on("data", (b) => { got += b; });
      s.on("close", () => { clearInterval(drip); resolve(got); });
      s.on("error", () => {});
      s.write("POST /anthropic/");
      const drip = setInterval(() => { if (!s.destroyed) s.write("a"); }, 100);
      setTimeout(() => reject(new Error("head never refused")), 5000).unref();
    });
    const took = Date.now() - t0;
    assert.match(answer, /^HTTP\/1\.1 400 /);
    assert.ok(took >= 350 && took < 1500, `head refused after ${took} ms`);
    assert.deepEqual(p.logs.map((l) => `${l.decision} ${l.reason}`), ["deny bad-request"]);
    p.logs.length = 0;
    // A body sent one byte every 150 ms for about 1.8 s (over four idle periods in total, never one idle period
    // without progress) is served whole: no Node timer cuts a request that is still moving.
    const body = "{\"a\":\"xxxxxxxx\"}";
    const served = await new Promise((resolve, reject) => {
      const s = net.connect(port, "127.0.0.1");
      let got = "";
      s.on("data", (b) => { got += b; if (/^HTTP\/1\.1 \d{3} /.test(got) && /\r\n\r\n/.test(got)) s.end(); });
      s.on("close", () => resolve(got));
      s.on("error", reject);
      s.write(`POST /anthropic/${TOKEN}/v1/messages HTTP/1.1\r\nhost: x\r\ncontent-length: ${body.length}\r\nconnection: close\r\n\r\n`);
      let i = 0;
      const drip = setInterval(() => { if (s.destroyed) { clearInterval(drip); return; } s.write(body[i]); i += 1; if (i === body.length) clearInterval(drip); }, 150);
    });
    assert.match(served, /^HTTP\/1\.1 200 /);
    assert.equal(up.seen.length, 1);
    assert.equal(p.logs.filter((l) => l.decision === "deny").length, 0);
  } finally {
    srv.close();
    up.server.close();
  }
});

test("AT7 (model route): the upstream call has a connect and an idle timeout, and nothing is retried", { timeout: 20_000 }, async (t) => {
  const fast = { connectTimeoutMs: 300, idleTimeoutMs: 300 };
  // A model upstream that accepts the request and never answers is cut at the idle timeout.
  const stall = await fakeModel("stall");
  t.after(() => { stall.server.closeAllConnections(); stall.server.close(); });
  const p4 = proxy({ ...fast, modelRequest: toFake(stall.port) });
  const s4 = modelServer(p4.opts);
  const port4 = await listen(s4);
  t.after(() => { s4.closeAllConnections(); s4.close(); });
  // A resolver that never answers is cut at the connect timeout.
  const p5 = proxy({ ...fast, lookup: () => new Promise(() => {}) });
  const s5 = modelServer(p5.opts);
  const port5 = await listen(s5);
  t.after(() => { s5.closeAllConnections(); s5.close(); });
  // An upstream whose TCP connect never completes (its socket stays connecting) is cut at the connect timeout.
  let opens = 0;
  const p6 = proxy({
    ...fast,
    modelRequest: (path, headers) => {
      opens += 1;
      return http.request({ method: "POST", path, headers, createConnection: () => { const s = new net.Socket(); s.connecting = true; return s; } });
    },
  });
  const s6 = modelServer(p6.opts);
  const port6 = await listen(s6);
  t.after(() => { s6.closeAllConnections(); s6.close(); });
  let start = Date.now();
  const r6 = await fetch(`http://127.0.0.1:${port6}/anthropic/${TOKEN}/v1/messages`, { method: "POST", body: "{}", signal: AbortSignal.timeout(5_000) });
  assert.equal(r6.status, 504);
  let took = Date.now() - start;
  assert.ok(took >= 250 && took < 3000, `connect cut after ${took} ms`);
  assert.equal(opens, 1, "no retry after a connect timeout");
  assert.deepEqual(p6.logs.map((l) => `${l.decision} ${l.reason}`), ["deny connect-timeout"]);
  start = Date.now();
  const r4 = await fetch(`http://127.0.0.1:${port4}/anthropic/${TOKEN}/v1/messages`, { method: "POST", body: "{}", signal: AbortSignal.timeout(5_000) });
  assert.equal(r4.status, 504);
  took = Date.now() - start;
  assert.ok(took >= 250 && took < 3000, `idle cut after ${took} ms`);
  assert.equal(stall.seen.length, 1, "the model request is not retried");
  assert.deepEqual(p4.logs.map((l) => `${l.decision} ${l.reason}`), ["deny idle-timeout"]);
  start = Date.now();
  const r5 = await fetch(`http://127.0.0.1:${port5}/anthropic/${TOKEN}/v1/messages`, { method: "POST", body: "{}", signal: AbortSignal.timeout(5_000) });
  assert.equal(r5.status, 504);
  took = Date.now() - start;
  assert.ok(took >= 250 && took < 3000, `lookup cut after ${took} ms`);
  assert.deepEqual(p5.logs.map((l) => `${l.decision} ${l.reason}`), ["deny connect-timeout"]);
});

// Design note "A test's child is the test's to end" (Codex PR375-r3): node:test's timeout does not interrupt a pending
// await, so a `finally` after one never runs if the child stops answering. The child is killed by `t.after`, which runs
// when the case ends for any reason (a timeout included), and every wait on it is bounded and fails if it exits.
const childReply = (child, what, ms) => new Promise((resolve, reject) => {
  const done = (fn, v) => { clearTimeout(timer); child.off("message", onMsg); child.off("exit", onExit); fn(v); };
  const onMsg = (m) => done(resolve, m);
  const onExit = (code) => done(reject, new Error(`the memory harness exited while waiting for ${what} (${code})`));
  const timer = setTimeout(() => done(reject, new Error(`the memory harness did not report ${what} within ${ms} ms`)), ms);
  child.on("message", onMsg);
  child.once("exit", onExit);
});

test("AT6 (Codex PR360-r2): repeated bodies at the size and value limits keep the proxy under half its 512 MB", { timeout: 60_000 }, async (t) => {
  const LIMIT = 8 * 2 ** 20;
  // The proxy image's own Node flags (its ENTRYPOINT), so the test measures what the container runs.
  const entry = JSON.parse(readFileSync(new URL("../proxy.Dockerfile", import.meta.url), "utf8").match(/^ENTRYPOINT (\[.*\])$/m)[1]);
  const execArgv = entry.slice(1, -1);
  assert.ok(execArgv.includes("--max-old-space-size=96"), JSON.stringify(entry));
  const child = fork(new URL("./mem-harness.mjs", import.meta.url), { execArgv });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); });
  // A harness that exits at startup, or never reports its port, fails the case instead of leaving it waiting.
  const { port } = await childReply(child, "its port", 10_000);
  const send = (buf) => new Promise((resolve, reject) => {
    const rq = http.request({ host: "127.0.0.1", port, method: "POST", path: `/anthropic/${"A".repeat(43)}/v1/messages`, headers: { "content-length": buf.length } });
    rq.on("response", (r) => { r.resume(); r.on("end", () => resolve(r.statusCode)); });
    rq.on("error", reject);
    rq.setTimeout(10_000, () => rq.destroy(new Error("the memory harness did not answer within 10 s")));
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
  // Each request above and this report are bounded (one 8 MiB body takes well under a second), so a harness that stops answering fails the case.
  child.send("hwm");
  const { hwmMb, maxSeen } = await childReply(child, "its peak memory", 10_000);
  assert.ok(hwmMb > 0, "peak memory is readable");
  assert.ok(maxSeen <= LIMIT, `the largest body forwarded was ${maxSeen} bytes`);
  assert.ok(hwmMb < 256, `peak resident memory ${hwmMb.toFixed(0)} MB is not under half the proxy's 512 MB`);
});
