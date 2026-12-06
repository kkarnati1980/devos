// M3.1-b2-ii (docs/modules/M3.1.md, design note "The entry point is what the tests start", Codex PR374-r1): AT6 through
// the entry point. `startProxy` is what `proxy-main.ts` runs: it reads the key from its file and starts the CONNECT
// listener and the model route on their own ports.
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { once } from "node:events";
import { Duplex } from "node:stream";
import { mkdtempSync, writeFileSync, readFileSync, chmodSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { startProxy, KEY_FILE, MODEL_PORT, PROXY_PORT } from "../dist/index.js";

const RUN = "11111111-2222-4333-8444-555555555555";
const TOKEN = "A".repeat(42) + "b";
const FILE_KEY = "file-key-not-real-1234";
const PUBLIC = "93.184.216.34";
const auth = (tok) => `Basic ${Buffer.from(`run:${tok}`).toString("base64")}`;
const env = () => ({ DEVOS_RUN_ID: RUN, DEVOS_PROXY_TOKEN: TOKEN, DEVOS_EGRESS_HOSTS: "listed.example" });

function keyDir(content = `${FILE_KEY}\n`) {
  const dir = mkdtempSync(join(tmpdir(), "devos-key-"));
  const file = join(dir, "model-key");
  if (content !== null) writeFileSync(file, content);
  return { dir, file };
}

/**
 * Codex PR378-r2 (design note "A test's child is the test's to end"): a case's teardown never depends on the code under
 * test. It gives `close()` a bounded second, then closes both listeners (and their connections) itself, so a regression
 * that leaves a listener bound fails its case without keeping the worker alive.
 */
async function teardown(started) {
  // Pre-review (low): teardown never throws, so the sweep and fixture closes after it in each `t.after` always run, even
  // when `close()` throws synchronously or the returned object lacks a listener.
  try {
    if (started === null || started === undefined || "error" in started) return;
    await Promise.race([Promise.resolve().then(() => started.close()).catch(() => undefined), new Promise((r) => setTimeout(r, 1_000))]);
    for (const s of [started.proxy, started.model]) {
      s?.closeAllConnections?.();
      if (s?.listening) s.close();
    }
  } catch {
    // The sweep that follows reaches whatever is left.
  }
}

/**
 * Design note "Cleanup can reach what a start makes before it resolves" (Codex PR378-r3): a case takes this snapshot of
 * the process's servers and sockets before it calls `startProxy`, and its `t.after` (registered before that call) closes
 * every server bound and every socket opened since then. So a start that binds a listener and then stalls, or a rollback
 * that leaves one bound, is still closed when the case times out or fails, whatever `startProxy` returned or did not.
 * `_getActiveHandles` is Node's only way to reach a server the code under test did not return; it runs only in cleanup,
 * so a Node without it fails the case loudly (TypeError) rather than passing it.
 */
function listeningServers() {
  return new Set(process._getActiveHandles().filter((h) => h instanceof net.Server || h instanceof net.Socket));
}
function sweepSince(before) {
  // Sockets too (pre-review low): a socket that went through CONNECT is no longer tracked by `closeAllConnections`, so
  // every socket opened since the snapshot (a tunnel's proxy side, its dialled upstream, an echo server's accepted side) is
  // destroyed here, not left to the proxy's own idle timer.
  for (const h of process._getActiveHandles()) {
    if (before.has(h)) continue;
    if (h instanceof net.Socket) h.destroy();
    else if (h instanceof net.Server) {
      if (typeof h.closeAllConnections === "function") h.closeAllConnections();
      if (h.listening) h.close();
    }
  }
}

async function freePort() {
  const s = net.createServer();
  s.listen(0, "127.0.0.1");
  await once(s, "listening");
  const { port } = s.address();
  await new Promise((r) => s.close(r));
  return port;
}

async function fakeModel() {
  const seen = [];
  const s = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      seen.push({ url: req.url, headers: req.headers });
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{\"ok\":true}");
    });
  });
  s.listen(0, "127.0.0.1");
  await once(s, "listening");
  return { server: s, seen, port: s.address().port };
}

function rawConnect(port, headers = {}) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(port, "127.0.0.1");
    let buf = "";
    sock.on("data", (d) => {
      buf += d;
      const m = /^HTTP\/1\.1 (\d{3})/.exec(buf);
      if (m) { sock.destroy(); resolve(Number(m[1])); }
    });
    sock.on("error", reject);
    // Codex PR375-r1: a clean EOF or close before a status line settles too, so a regression that closes CONNECT without
    // its reply fails at once instead of leaving the test worker waiting.
    sock.on("end", () => reject(new Error(`closed before a status line: ${JSON.stringify(buf)}`)));
    sock.on("close", () => reject(new Error(`closed before a status line: ${JSON.stringify(buf)}`)));
    sock.setTimeout(5_000, () => { sock.destroy(); reject(new Error("no status line within 5s")); });
    const lines = ["CONNECT listed.example:443 HTTP/1.1", "Host: listed.example:443", ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`)];
    sock.write(`${lines.join("\r\n")}\r\n\r\n`);
  });
}

test("AT6: the entry point pins the container's key file and ports", { timeout: 20_000 }, () => {
  assert.equal(KEY_FILE, "/run/devos/model-key");
  assert.equal(MODEL_PORT, 8080);
  assert.equal(PROXY_PORT, 3128);
  const src = readFileSync(new URL("../src/proxy-main.ts", import.meta.url), "utf8");
  // Where the constants come from is pinned too (pre-review): no local KEY_FILE or port can stand in for them.
  assert.match(src, /^import \{ MODEL_PORT, PROXY_PORT \} from "\.\/plan\.js";$/m);
  assert.match(src, /^import \{ KEY_FILE, startProxy \} from "\.\/start-proxy\.js";$/m);
  assert.equal((src.match(/^import /gm) ?? []).length, 2, "proxy-main.ts imports only those two");
  assert.doesNotMatch(src, /\b(const|let|var)\s+(KEY_FILE|MODEL_PORT|PROXY_PORT)\b/, "no local stand-in for the constants");
  // Pre-review (low): every mention of startProxy is counted, so a second call in any spelling (`startProxy (`, nested
  // braces, an alias) fails here even where the call pattern below would not match it: one import, one call.
  const code = src.replace(/^\s*\/\/.*$/gm, "");
  assert.equal((code.match(/startProxy/g) ?? []).length, 2, "outside comments, startProxy appears only in its import and one call");
  const calls = src.match(/startProxy\(\{[^}]*\}\)/g) ?? [];
  assert.equal(calls.length, 1, "proxy-main.ts makes exactly one startProxy call");
  // Codex PR374-r2: the call is pinned exactly (whitespace aside), so `MODEL_PORT + 1` or `KEY_FILE + ".wrong"` fails.
  assert.equal(calls[0].replace(/\s+/g, " "), "startProxy({ env: process.env, keyFile: KEY_FILE, proxyPort: PROXY_PORT, modelPort: MODEL_PORT })");
  assert.doesNotMatch(calls[0], /lookup|dial|modelRequest|host:/, "no test-only option in the container's call");
  assert.match(src, /process\.exit\(1\)/, "a start failure exits 1");
});

test("AT6: with no host given, startProxy listens on 0.0.0.0, the container's network", { timeout: 20_000 }, async (t) => {
  // Pre-review (low): the entry point passes no host, so the default is what the image binds. A loopback default would
  // leave the sandbox unable to reach either listener, so the default itself is checked.
  const k = keyDir();
  const modelPort = await freePort();
  let proxyPort = await freePort();
  while (proxyPort === modelPort) proxyPort = await freePort();
  // Codex PR378-r3: cleanup is registered before the start, so a start that binds and then stalls is still closed.
  const before = listeningServers();
  let started = null;
  t.after(async () => {
    await teardown(started);
    sweepSince(before);
    rmSync(k.dir, { recursive: true, force: true });
  });
  started = await startProxy({ env: env(), keyFile: k.file, proxyPort, modelPort, log: () => {}, report: () => {} });
  assert.ok(!("error" in started), JSON.stringify(started));
  assert.equal(started.model.address().address, "0.0.0.0");
  assert.equal(started.proxy.address().address, "0.0.0.0");
});

test("AT6: startProxy reads the key from its file, serves the model route on its port and the CONNECT listener on its own", { timeout: 20_000 }, async (t) => {
  const fake = await fakeModel();
  const echo = net.createServer((c) => { c.on("error", () => {}); c.pipe(c); });
  echo.listen(0, "127.0.0.1");
  await once(echo, "listening");
  const k = keyDir();
  // Codex PR375-r1: cleanup is registered with t.after, which also runs when the test times out, so no listener or
  // fake server keeps the worker alive. A server closed here also ends its open connections.
  const before = listeningServers();
  let started = null;
  t.after(async () => {
    await teardown(started);
    sweepSince(before);
    fake.server.closeAllConnections();
    fake.server.close();
    echo.close();
    rmSync(k.dir, { recursive: true, force: true });
  });
  const e = env();
  const logs = [];
  // Two fixed, distinct ports (pre-review): each listener must be on the port it was given, not merely on some port.
  const modelPort = await freePort();
  let proxyPort = await freePort();
  while (proxyPort === modelPort) proxyPort = await freePort();
  const dialled = [];
  started = await startProxy({
    env: e, keyFile: k.file, proxyPort, modelPort, host: "127.0.0.1", log: (x) => logs.push(x), report: () => {},
    lookup: async () => [PUBLIC],
    dial: (addr, port) => { dialled.push([addr, port]); return net.connect(echo.address().port, "127.0.0.1"); },
    modelRequest: (path, headers) => http.request({ host: "127.0.0.1", port: fake.port, method: "POST", path, headers }),
  });
  {
    assert.ok(!("error" in started), JSON.stringify(started));
    assert.equal(e.DEVOS_PROXY_TOKEN, undefined, "the token is removed from the environment once read");
    assert.equal(started.model.address().port, modelPort, "the model route listens on modelPort");
    assert.equal(started.proxy.address().port, proxyPort, "the CONNECT listener listens on proxyPort");
    const res = await fetch(`http://127.0.0.1:${modelPort}/anthropic/${TOKEN}/v1/messages`, {
      method: "POST", body: JSON.stringify({ model: "m" }),
      headers: { "content-type": "application/json", "anthropic-version": "2023-06-01", "x-api-key": "sandbox-key" },
    });
    assert.equal(res.status, 200);
    await res.text();
    assert.equal(fake.seen.length, 1);
    assert.equal(fake.seen[0].headers["x-api-key"], FILE_KEY, "the upstream gets the key file's contents (trimmed)");
    // The CONNECT listener answers on its own port: without the run's token it is refused, with it a listed host is tunnelled.
    assert.equal(await rawConnect(proxyPort), 407);
    assert.equal(await rawConnect(proxyPort, { "Proxy-Authorization": auth(TOKEN + "x") }), 407);
    assert.equal(await rawConnect(proxyPort, { "Proxy-Authorization": auth(TOKEN) }), 200, "the run's token, read from the env, opens a tunnel");
    assert.deepEqual(dialled, [[PUBLIC, 443]]);
    // The model route is not served on the CONNECT port.
    const wrong = await fetch(`http://127.0.0.1:${proxyPort}/anthropic/${TOKEN}/v1/messages`, { method: "POST", body: "{}" }).catch(() => null);
    assert.ok(wrong === null || wrong.status !== 200, "the CONNECT port does not forward model calls");
    assert.equal(fake.seen.length, 1);
  }
});

test("AT6: a missing, unreadable or bad key file is a start failure with nothing listening", { timeout: 20_000 }, async (t) => {
  const cases = [["missing", null, "key file unreadable"], ["bad content", "has space\n", "key file content"]];
  if (process.getuid?.() !== 0) cases.push(["unreadable", `${FILE_KEY}\n`, "key file unreadable"]);
  for (const [name, content, reason] of cases) {
    await t.test(name, async (st) => {
      const k = keyDir(content);
      if (name === "unreadable") chmodSync(k.file, 0o000);
      const port = await freePort();
      // Pre-review (medium): a start that wrongly succeeds is closed again, so it fails this case instead of keeping
      // the worker alive.
      let r = null;
      const before = listeningServers();
      st.after(async () => {
        await teardown(r);
        sweepSince(before);
        rmSync(k.dir, { recursive: true, force: true });
      });
      r = await startProxy({ env: env(), keyFile: k.file, proxyPort: port, modelPort: 0, host: "127.0.0.1", report: () => {} });
      assert.deepEqual("error" in r ? r : { started: true }, { error: reason });
      // Nothing listens on the requested port: binding it succeeds.
      const probe = net.createServer().listen(port, "127.0.0.1");
      await once(probe, "listening");
      await new Promise((res) => probe.close(res));
    });
  }
});

test("AT6: a busy model port is a start failure that names the port, and the CONNECT listener is closed again", { timeout: 20_000 }, async (t) => {
  // Pre-review (medium): a rollback that leaves the CONNECT listener open fails the probe below. That listener is not
  // returned, so t.after finds any server still bound to proxyPort among the process's handles and closes it, and the
  // worker exits with the failure reported (Codex PR375-r2: no suite-wide force exit).
  const k = keyDir();
  const busy = net.createServer().listen(0, "127.0.0.1");
  await once(busy, "listening");
  const busyPort = busy.address().port;
  const proxyPort = await freePort();
  let r = null;
  const before = listeningServers(); // after `busy`, so the sweep leaves it to the line below
  t.after(async () => {
    await teardown(r);
    sweepSince(before);
    busy.close();
    rmSync(k.dir, { recursive: true, force: true });
  });
  r = await startProxy({ env: env(), keyFile: k.file, proxyPort, modelPort: busyPort, host: "127.0.0.1", report: () => {} });
  assert.deepEqual("error" in r ? r : { started: true }, { error: `port ${busyPort} EADDRINUSE` });
  const probe = net.createServer().listen(proxyPort, "127.0.0.1");
  await once(probe, "listening");
  await new Promise((res) => probe.close(res));
});

test("AT6: the built entry point exits 1 with one start-failed line when its key file is missing", { timeout: 20_000 }, async (t) => {
  // Pre-review pass 2 (low): the exit code is what the launcher reads, so it is checked by running `dist/proxy-main.js`.
  // The real KEY_FILE does not exist outside the proxy image, so a valid environment fails on the key file, before listening.
  const { existsSync } = await import("node:fs");
  // A precondition, not a skip (floor guard): the tests never run inside the proxy image, where the key file is mounted.
  assert.equal(existsSync(KEY_FILE), false, `${KEY_FILE} must not exist where the tests run`);
  const { spawn } = await import("node:child_process");
  // Codex PR374-r3 (low): a file path, not a URL pathname, so a checkout path with a space still loads.
  const child = spawn(process.execPath, [fileURLToPath(new URL("../dist/proxy-main.js", import.meta.url))], {
    env: { PATH: process.env.PATH ?? "", ...env() }, stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  let err = "";
  child.stdout.on("data", (d) => { out += d; });
  child.stderr.on("data", (d) => { err += d; });
  t.after(() => { if (child.exitCode === null) child.kill("SIGKILL"); });
  const [code] = await once(child, "close"); // close, not exit: stdio has delivered its last data (pre-review low)
  assert.equal(code, 1);
  assert.equal(err, `${JSON.stringify({ event: "egress-proxy-start-failed", reason: "key file unreadable" })}\n`);
  assert.equal(out, "");
});

test("AT6: the built entry point, started with its own constants, keeps both listeners serving", { timeout: 20_000 }, async (t) => {
  // Design note "The entry point's success path is run" (Codex PR374-r3): `dist/proxy-main.js` runs unchanged, on its own
  // ports 3128 and 8080. Only its fixed key path is redirected, by a test-only preload, to a fixture file. So an entry point
  // that exits or closes its listeners after a successful start, or listens on other ports, fails here.
  const { spawn } = await import("node:child_process");
  const canBind = (port) => new Promise((res) => {
    const s = net.createServer();
    s.once("error", () => res(false));
    s.listen(port, "0.0.0.0", () => s.close(() => res(true)));
  });
  // Preconditions, not skips (floor guard): the CI runner and this sandbox keep 3128 and 8080 free.
  assert.equal(await canBind(PROXY_PORT), true, `port ${PROXY_PORT} must be free where the tests run`);
  assert.equal(await canBind(MODEL_PORT), true, `port ${MODEL_PORT} must be free where the tests run`);
  const k = keyDir();
  const child = spawn(process.execPath, [
    "--import", fileURLToPath(new URL("./fixtures/key-redirect.mjs", import.meta.url)),
    fileURLToPath(new URL("../dist/proxy-main.js", import.meta.url)),
  ], { env: { PATH: process.env.PATH ?? "", ...env(), DEVOS_TEST_KEY_REDIRECT: k.file }, stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  let err = "";
  child.stdout.on("data", (d) => { out += d; });
  child.stderr.on("data", (d) => { err += d; });
  t.after(() => { if (child.exitCode === null) child.kill("SIGKILL"); rmSync(k.dir, { recursive: true, force: true }); });
  const up = (port) => new Promise((res) => {
    const c = net.connect(port, "127.0.0.1");
    c.once("connect", () => { c.destroy(); res(true); });
    c.once("error", () => res(false));
    c.setTimeout(1_000, () => { c.destroy(); res(false); });
  });
  for (let i = 0; i < 200 && !((await up(PROXY_PORT)) && (await up(MODEL_PORT))); i++) {
    assert.equal(child.exitCode, null, `the entry point exited at start: ${err}`);
    await new Promise((r) => setTimeout(r, 25));
  }
  // Still serving a while after the start, so an exit or close right after a successful start fails.
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(child.exitCode, null, `the entry point is still running (${err})`);
  assert.equal(err, "", "no start-failed line");
  assert.equal(await rawConnect(PROXY_PORT), 407, "the CONNECT listener answers on 3128");
  const wrong = await fetch(`http://127.0.0.1:${MODEL_PORT}/anthropic/${"B".repeat(43)}/v1/messages`, { method: "POST", body: "{}" });
  assert.equal(wrong.status, 403, "the model route answers on 8080 and checks the run's token");
  await wrong.text();
  const right = await fetch(`http://127.0.0.1:${MODEL_PORT}/anthropic/${TOKEN}/v1/models`);
  assert.equal(right.status, 404, "the run's token from the env passes the token check; an unlisted path is refused locally");
  await right.text();
  assert.equal(child.exitCode, null);
  child.kill("SIGTERM");
  await once(child, "close");
  assert.doesNotMatch(out + err, new RegExp(FILE_KEY), "the key never appears in the output");
});

test("AT6: an accept failure after start reports one line and the route keeps serving", { timeout: 20_000 }, async (t) => {
  const fake = await fakeModel();
  const k = keyDir();
  const reports = [];
  const before = listeningServers();
  let started = null;
  t.after(async () => {
    await teardown(started);
    sweepSince(before);
    fake.server.closeAllConnections();
    fake.server.close();
    rmSync(k.dir, { recursive: true, force: true });
  });
  started = await startProxy({
    env: env(), keyFile: k.file, proxyPort: 0, modelPort: 0, host: "127.0.0.1", log: () => {}, report: (l) => reports.push(l),
    lookup: async () => [PUBLIC],
    modelRequest: (path, headers) => http.request({ host: "127.0.0.1", port: fake.port, method: "POST", path, headers }),
  });
  {
    assert.ok(!("error" in started), JSON.stringify(started));
    const e = Object.assign(new Error("accept"), { code: "EMFILE" });
    started.model.emit("error", e);
    started.proxy.emit("error", e);
    assert.deepEqual(reports, Array(2).fill(JSON.stringify({ event: "egress-proxy-accept-failed", reason: "EMFILE" })));
    const res = await fetch(`http://127.0.0.1:${started.model.address().port}/anthropic/${TOKEN}/v1/messages`, {
      method: "POST", body: JSON.stringify({ model: "m" }), headers: { "content-type": "application/json", "anthropic-version": "2023-06-01" },
    });
    assert.equal(res.status, 200);
    await res.text();
  }
});

test("AT6: close() ends open connections instead of waiting for their clients", { timeout: 20_000 }, async (t) => {
  // Design note "Closing ends every connection" (Codex PR375-r1): a model upload that keeps sending within the idle limit
  // and an open CONNECT tunnel must not hold close() (or the start rollback, which uses the same close) open.
  const fake = await fakeModel();
  // The upstream side is watched too (pre-review low): close() must release the tunnel's dial. The model call has no
  // upstream yet, because the route sends a body upstream only once it has all of it (design note "The body has one buffer").
  const upstreams = [];
  fake.server.on("connection", (c) => upstreams.push(c));
  const echo = net.createServer((c) => { upstreams.push(c); c.on("error", () => {}); c.pipe(c); });
  echo.listen(0, "127.0.0.1");
  await once(echo, "listening");
  const k = keyDir();
  const clients = [];
  let timer = null;
  const before = listeningServers();
  let started = null;
  t.after(async () => {
    if (timer !== null) clearInterval(timer);
    for (const c of clients) c.destroy();
    await teardown(started);
    sweepSince(before);
    fake.server.closeAllConnections();
    fake.server.close();
    echo.close();
    rmSync(k.dir, { recursive: true, force: true });
  });
  started = await startProxy({
    env: env(), keyFile: k.file, proxyPort: 0, modelPort: 0, host: "127.0.0.1", log: () => {}, report: () => {},
    lookup: async () => [PUBLIC],
    dial: () => net.connect(echo.address().port, "127.0.0.1"),
    modelRequest: (path, headers) => http.request({ host: "127.0.0.1", port: fake.port, method: "POST", path, headers }),
  });
  assert.ok(!("error" in started), JSON.stringify(started));
  // An upload still in progress: a large declared body, one small chunk every 100 ms.
  const upload = net.connect(started.model.address().port, "127.0.0.1");
  clients.push(upload);
  upload.on("error", () => {});
  await once(upload, "connect");
  upload.write([
    `POST /anthropic/${TOKEN}/v1/messages HTTP/1.1`, "Host: 127.0.0.1", "content-type: application/json",
    "anthropic-version: 2023-06-01", "content-length: 1000000", "", "{",
  ].join("\r\n"));
  timer = setInterval(() => { upload.write(" "); }, 100);
  // An open tunnel: CONNECT answered 200, then left open.
  const tunnel = net.connect(started.proxy.address().port, "127.0.0.1");
  clients.push(tunnel);
  tunnel.on("error", () => {});
  tunnel.write(`CONNECT listed.example:443 HTTP/1.1\r\nHost: listed.example:443\r\nProxy-Authorization: ${auth(TOKEN)}\r\n\r\n`);
  const [head] = await once(tunnel, "data");
  assert.match(String(head), /^HTTP\/1\.1 200 /);
  await new Promise((r) => setTimeout(r, 300)); // the upload is flowing
  assert.equal(upload.destroyed, false);
  assert.equal(upstreams.length, 1, "the tunnel's dial is the one upstream connection; the upload is still being buffered");
  // Only `close` is awaited: a destroyed peer may be seen as a reset (ECONNRESET) or a FIN, and either ends the connection.
  const closed = (c) => new Promise((r) => { if (c.destroyed) r(); else c.once("close", () => r()); });
  const closedAll = Promise.all([closed(upload), closed(tunnel)]);
  const upstreamsClosed = Promise.all(upstreams.map(closed));
  const outcome = await Promise.race([started.close().then(() => "closed"), new Promise((r) => setTimeout(() => r("still waiting"), 3_000))]);
  clearInterval(timer);
  timer = null;
  assert.equal(outcome, "closed", "close() resolves without waiting for the clients");
  assert.equal(started.model.listening, false);
  assert.equal(started.proxy.listening, false);
  const ended = await Promise.race([closedAll.then(() => "ended"), new Promise((r) => setTimeout(() => r("open"), 3_000))]);
  assert.equal(ended, "ended", "both client connections were ended by close()");
  const released = await Promise.race([upstreamsClosed.then(() => "released"), new Promise((r) => setTimeout(() => r("held"), 3_000))]);
  assert.equal(released, "released", "the tunnel's upstream dial was released");
  started = null;
});

// A TLS ClientHello carrying `sni`, as in proxy.test.mjs.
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

test("AT6: close() also ends an upstream a draining attempt keeps writing after its client is gone", { timeout: 20_000 }, async (t) => {
  // Codex PR375-r2: in the draining state, an attempt whose upload is still queued upstream keeps the upstream open
  // after its client closes (proxy.ts, Codex PR364-r2). close() must end that upstream too, not only the client.
  const k = keyDir();
  let upGone = false;
  let writes = 0;
  let fake = null;
  let started = null;
  let client = null;
  const before = listeningServers();
  t.after(async () => {
    client?.destroy();
    fake?.destroy();
    await teardown(started);
    sweepSince(before);
    rmSync(k.dir, { recursive: true, force: true });
  });
  started = await startProxy({
    env: env(), keyFile: k.file, proxyPort: 0, modelPort: 0, host: "127.0.0.1", log: () => {}, report: () => {},
    lookup: async () => [PUBLIC],
    dial: () => {
      // Answers the ClientHello and ends (so the attempt drains), then never takes another upload chunk (so it stays queued).
      fake = new Duplex({
        allowHalfOpen: true,
        read() {},
        write(_c, _e, cb) { writes += 1; if (!fake.answered) { fake.answered = true; fake.push(Buffer.from("server-hello")); fake.push(null); cb(); } },
        destroy(_e, cb) { upGone = true; cb(); },
      });
      fake.on("error", () => {});
      fake.setTimeout = () => fake;
      setImmediate(() => fake.emit("connect"));
      return fake;
    },
  });
  assert.ok(!("error" in started), JSON.stringify(started));
  // Half-open, so the proxy's end after the answer does not end our side (which would end the upload and the attempt).
  client = net.connect({ port: started.proxy.address().port, host: "127.0.0.1", allowHalfOpen: true });
  client.on("error", () => {});
  client.write(`CONNECT listed.example:443 HTTP/1.1\r\nHost: listed.example:443\r\nProxy-Authorization: ${auth(TOKEN)}\r\n\r\n`);
  let got = "";
  client.on("data", (d) => { got += d; });
  for (let i = 0; i < 200 && !/^HTTP\/1\.1 200 /.test(got); i++) await new Promise((r) => setTimeout(r, 10));
  client.write(hello("listed.example"));
  for (let i = 0; i < 200 && !got.includes("server-hello"); i++) await new Promise((r) => setTimeout(r, 10));
  assert.ok(got.includes("server-hello"), "the tunnel relayed the upstream's answer");
  client.write(Buffer.alloc(64 * 1024, 9)); // an upload the upstream never takes: queued while draining
  await new Promise((r) => setTimeout(r, 100));
  for (let i = 0; i < 100 && writes < 2; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(writes, 2, "the upload reached the upstream, which has not taken it: it is queued");
  assert.equal(upGone, false, "the upstream is still open while the attempt drains");
  const outcome = await Promise.race([started.close().then(() => "closed"), new Promise((r) => setTimeout(() => r("still waiting"), 3_000))]);
  assert.equal(outcome, "closed");
  assert.equal(upGone, true, "by the time close() resolves, the upstream the draining attempt held is ended");
  started = null;
});

test("AT6: by the time close() resolves, a forwarded model call's upstream request has closed and its slot is released", { timeout: 20_000 }, async (t) => {
  // Design note "Closed means released" (Codex PR375-r3): the route releases its slot only once the upstream request has
  // emitted `close`, which comes after the client socket's own close; close() waits for that release, so the case checks
  // the end events themselves, not the `destroyed` flag (set as soon as teardown starts).
  const hang = http.createServer(() => { /* never answers */ });
  hang.listen(0, "127.0.0.1");
  await once(hang, "listening");
  const k = keyDir();
  const upReqs = [];
  let upClosed = 0;
  const before = listeningServers();
  let started = null;
  t.after(async () => {
    await teardown(started);
    sweepSince(before);
    hang.closeAllConnections();
    hang.close();
    rmSync(k.dir, { recursive: true, force: true });
  });
  started = await startProxy({
    env: env(), keyFile: k.file, proxyPort: 0, modelPort: 0, host: "127.0.0.1", log: () => {}, report: () => {},
    lookup: async () => [PUBLIC],
    modelRequest: (path, headers) => {
      const r = http.request({ host: "127.0.0.1", port: hang.address().port, method: "POST", path, headers });
      upReqs.push(r);
      r.once("close", () => { upClosed += 1; });
      return r;
    },
  });
  assert.ok(!("error" in started), JSON.stringify(started));
  const call = fetch(`http://127.0.0.1:${started.model.address().port}/anthropic/${TOKEN}/v1/messages`, {
    method: "POST", body: JSON.stringify({ model: "m" }), headers: { "content-type": "application/json", "anthropic-version": "2023-06-01" },
  }).catch(() => null);
  for (let i = 0; i < 200 && upReqs.length === 0; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(upReqs.length, 1, "the call was forwarded upstream");
  assert.equal(upReqs[0].destroyed, false);
  const outcome = await Promise.race([started.close().then(() => "closed"), new Promise((r) => setTimeout(() => r("still waiting"), 3_000))]);
  assert.equal(outcome, "closed");
  assert.equal(upClosed, 1, "the upstream request has emitted close before close() resolves");
  // whenIdle() of an idle route is already resolved, so it wins the race; a held slot never resolves and loses it.
  const model = started.model;
  const slot = await Promise.race([model.whenIdle().then(() => "free"), Promise.resolve().then(() => "held")]);
  assert.equal(slot, "free", "the route's in-flight slot is released before close() resolves");
  started = null;
  await call;
});

test("AT6: every startProxy case registers its sweep before it starts (design note \"Cleanup can reach what a start makes before it resolves\")", { timeout: 20_000 }, () => {
  // Codex PR378-r3: the class is cleanup registered after the start it cleans up. Each case that calls startProxy in this
  // file takes its snapshot and registers its sweep before the call, so a new case written the other way round fails here.
  const src = readFileSync(fileURLToPath(import.meta.url), "utf8");
  const cases = src.split(/\ntest\(/).slice(1).filter((c) => c.includes("await startProxy" + "({"));
  assert.ok(cases.length >= 8, `found ${cases.length} startProxy cases`);
  for (const c of cases) {
    const name = c.slice(0, 80);
    const start = c.indexOf("await startProxy" + "({");
    const snap = c.indexOf("listeningServers()");
    const sweep = c.indexOf("sweepSince(before)");
    assert.ok(snap !== -1 && snap < start, `snapshot before the start: ${name}`);
    assert.ok(sweep !== -1 && sweep < start, `sweep registered before the start: ${name}`);
  }
});
