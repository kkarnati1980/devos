// M3.1-b2-ii (docs/modules/M3.1.md, design note "The entry point is what the tests start", Codex PR374-r1): AT6 through
// the entry point. `startProxy` is what `proxy-main.ts` runs: it reads the key from its file and starts the CONNECT
// listener and the model route on their own ports.
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { once } from "node:events";
import { mkdtempSync, writeFileSync, readFileSync, chmodSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
    const lines = ["CONNECT listed.example:443 HTTP/1.1", "Host: listed.example:443", ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`)];
    sock.write(`${lines.join("\r\n")}\r\n\r\n`);
  });
}

test("AT6: the entry point pins the container's key file and ports", () => {
  assert.equal(KEY_FILE, "/run/devos/model-key");
  assert.equal(MODEL_PORT, 8080);
  assert.equal(PROXY_PORT, 3128);
  const src = readFileSync(new URL("../src/proxy-main.ts", import.meta.url), "utf8");
  const calls = src.match(/startProxy\(\{[^}]*\}\)/g) ?? [];
  assert.equal(calls.length, 1, "proxy-main.ts makes exactly one startProxy call");
  for (const part of ["env: process.env", "keyFile: KEY_FILE", "proxyPort: PROXY_PORT", "modelPort: MODEL_PORT"]) {
    assert.ok(calls[0].includes(part), `the call passes ${part}`);
  }
  assert.doesNotMatch(calls[0], /lookup|dial|modelRequest|host:/, "no test-only option in the container's call");
  assert.match(src, /process\.exit\(1\)/, "a start failure exits 1");
});

test("AT6: startProxy reads the key from its file, serves the model route on its port and the CONNECT listener on its own", async () => {
  const fake = await fakeModel();
  const k = keyDir();
  const e = env();
  const logs = [];
  const started = await startProxy({
    env: e, keyFile: k.file, proxyPort: 0, modelPort: 0, host: "127.0.0.1", log: (x) => logs.push(x), report: () => {},
    lookup: async () => [PUBLIC],
    modelRequest: (path, headers) => http.request({ host: "127.0.0.1", port: fake.port, method: "POST", path, headers }),
  });
  try {
    assert.ok(!("error" in started), JSON.stringify(started));
    assert.equal(e.DEVOS_PROXY_TOKEN, undefined, "the token is removed from the environment once read");
    const modelPort = started.model.address().port;
    const proxyPort = started.proxy.address().port;
    assert.notEqual(modelPort, proxyPort);
    const res = await fetch(`http://127.0.0.1:${modelPort}/anthropic/${TOKEN}/v1/messages`, {
      method: "POST", body: JSON.stringify({ model: "m" }),
      headers: { "content-type": "application/json", "anthropic-version": "2023-06-01", "x-api-key": "sandbox-key" },
    });
    assert.equal(res.status, 200);
    await res.text();
    assert.equal(fake.seen.length, 1);
    assert.equal(fake.seen[0].headers["x-api-key"], FILE_KEY, "the upstream gets the key file's contents (trimmed)");
    // The CONNECT listener answers on its own port: without the run's token it is refused, with it it is checked.
    assert.equal(await rawConnect(proxyPort), 407);
    assert.equal(await rawConnect(proxyPort, { "Proxy-Authorization": auth(TOKEN + "x") }), 407);
    // The model route is not served on the CONNECT port.
    const wrong = await fetch(`http://127.0.0.1:${proxyPort}/anthropic/${TOKEN}/v1/messages`, { method: "POST", body: "{}" }).catch(() => null);
    assert.ok(wrong === null || wrong.status !== 200, "the CONNECT port does not forward model calls");
    assert.equal(fake.seen.length, 1);
  } finally {
    if (!("error" in started)) await started.close();
    fake.server.close();
    rmSync(k.dir, { recursive: true, force: true });
  }
});

test("AT6: a missing, unreadable or bad key file is a start failure with nothing listening", async (t) => {
  const cases = [["missing", null, "key file unreadable"], ["bad content", "has space\n", "key file content"]];
  if (process.getuid?.() !== 0) cases.push(["unreadable", `${FILE_KEY}\n`, "key file unreadable"]);
  for (const [name, content, reason] of cases) {
    await t.test(name, async () => {
      const k = keyDir(content);
      if (name === "unreadable") chmodSync(k.file, 0o000);
      const port = await freePort();
      try {
        const r = await startProxy({ env: env(), keyFile: k.file, proxyPort: port, modelPort: 0, host: "127.0.0.1", report: () => {} });
        assert.deepEqual(r, { error: reason });
        // Nothing listens on the requested port: binding it succeeds.
        const probe = net.createServer().listen(port, "127.0.0.1");
        await once(probe, "listening");
        await new Promise((res) => probe.close(res));
      } finally {
        rmSync(k.dir, { recursive: true, force: true });
      }
    });
  }
});

test("AT6: a busy model port is a start failure that names the port, and the CONNECT listener is closed again", async () => {
  const k = keyDir();
  const busy = net.createServer().listen(0, "127.0.0.1");
  await once(busy, "listening");
  const busyPort = busy.address().port;
  const proxyPort = await freePort();
  try {
    const r = await startProxy({ env: env(), keyFile: k.file, proxyPort, modelPort: busyPort, host: "127.0.0.1", report: () => {} });
    assert.deepEqual(r, { error: `port ${busyPort} EADDRINUSE` });
    const probe = net.createServer().listen(proxyPort, "127.0.0.1");
    await once(probe, "listening");
    await new Promise((res) => probe.close(res));
  } finally {
    busy.close();
    rmSync(k.dir, { recursive: true, force: true });
  }
});
