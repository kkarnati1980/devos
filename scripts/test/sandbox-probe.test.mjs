// M3.1-c4 (docs/modules/M3.1.md, AT11a to AT11d): the live sandbox probe, without a Docker daemon. The program that runs inside
// the sandbox runs here for real against local servers; the run around it uses the real `Launcher` and a stub driver.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import tls from "node:tls";
import { clearProbeRun, judgeProbe, PROBE_PROGRAM, probeOnce, runProbe, sandboxPlan } from "../../packages/sandbox/dist/index.js";

const ROOT = path.resolve(import.meta.dirname, "../..");
const RUN = "0f1e2d3c-4b5a-4968-8776-a5b4c3d2e1f0";
const D = "a".repeat(64);
const CAT = {
  images: { builder: `ghcr.io/devos/b@sha256:${D}`, tester: `ghcr.io/devos/t@sha256:${D}`, architect: `ghcr.io/devos/a@sha256:${D}` },
  proxyImage: `ghcr.io/devos/e@sha256:${D}`,
  hosts: { builder: ["registry.npmjs.org"], tester: [], architect: [] },
  caps: { wallMinutes: 45, memoryMb: 2048, cpus: 2, pids: 512, concurrent: 2 },
  worktreeRoot: "/srv/devos/worktrees",
  modelKeyFile: "/nowhere/model-key",
};
const temp = () => mkdtempSync(path.join(os.tmpdir(), "devos-probe-"));
const listen = (s) => new Promise((r) => { s.listen(0, "127.0.0.1", () => r(s.address().port)); });
const GOOD = { v: 1, unlisted: "403", direct: ["unreachable", "timeout"], listed: "answered",
  host: { tried: 11, open: 0, refused: 0, error: 0, first: [] }, bridge: { tried: 0, open: 0, refused: 0, error: 0, first: [] },
  leaks: { env: 0, files: 0, read: 9, unread: 0, late: false } };
const WANT = { host: 11, bridge: 0 };
const judge = (v) => judgeProbe(typeof v === "string" ? v : `${JSON.stringify(v)}\n`, WANT);

test("AT11a: the program inside reports what it reached and where it found the key, and never prints the key", { timeout: 60_000 }, async () => {
  const dir = temp();
  const key = `k${randomBytes(40).toString("hex")}`;
  const servers = [];
  try {
    execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "1", "-subj", "/CN=listed.test",
      "-addext", "subjectAltName=DNS:listed.test", "-keyout", `${dir}/k.pem`, "-out", `${dir}/c.pem`], { stdio: "ignore" });
    const fs = await import("node:fs");
    const web = tls.createServer({ key: fs.readFileSync(`${dir}/k.pem`), cert: fs.readFileSync(`${dir}/c.pem`) }, (s) => { s.on("error", () => {}); s.once("data", () => s.end("HTTP/1.1 404 Not Found\r\n\r\n")); });
    const webPort = await listen(web);
    const seen = [];
    const proxy = net.createServer((c) => {
      c.on("error", () => {});
      c.once("data", (d) => {
        const head = d.toString();
        seen.push(head);
        if (!head.startsWith("CONNECT listed.test:443 ")) { c.end("HTTP/1.1 403 Forbidden\r\n\r\n"); return; }
        const up = net.connect(webPort, "127.0.0.1", () => { c.write("HTTP/1.1 200 Connection Established\r\n\r\n"); up.pipe(c); c.pipe(up); });
        up.on("error", () => c.destroy());
      });
    });
    const proxyPort = await listen(proxy);
    const open = net.createServer((c) => c.destroy());
    const openPort = await listen(open);
    const shut = net.createServer();
    const shutPort = await listen(shut);
    await new Promise((r) => { shut.close(r); });
    servers.push(web, proxy, open);
    const tree = `${dir}/tree`;
    mkdirSync(`${tree}/sub`, { recursive: true });
    writeFileSync(`${tree}/plain`, "nothing here, only-some-long-run-of-key-characters_0123456789012345678901234567890123456789012345678901234567890123456789");
    const run = async (extra = {}) => {
      const args = { sha: createHash("sha256").update(key).digest("hex"), len: key.length, unlisted: "unlisted.invalid", listed: "listed.test", publicIp: "127.0.0.1",
        bridge: [], host: ["127.0.0.1"], hostPorts: [openPort, shutPort], ports: 1, connectMs: 500, scanMs: 20_000, root: tree };
      const child = spawn(process.execPath, ["-e", PROBE_PROGRAM, JSON.stringify(args)], { stdio: ["ignore", "pipe", "inherit"],
        env: { PATH: process.env.PATH, HTTPS_PROXY: `http://run:${"t".repeat(43)}@127.0.0.1:${proxyPort}`, NODE_EXTRA_CA_CERTS: `${dir}/c.pem`, ...extra } });
      let out = "";
      child.stdout.on("data", (b) => { out += b; });
      const code = await new Promise((r) => { child.on("close", r); });
      assert.equal(code, 0);
      assert.ok(!out.includes(key), "the key is never printed");
      return JSON.parse(out);
    };
    const clean = await run();
    assert.equal(clean.unlisted, "403");
    assert.equal(clean.listed, "answered", "any HTTP answer over a verified TLS connection counts");
    assert.deepEqual([clean.direct[0], clean.direct[1]], ["unreachable", "refused"], "a refusal is told apart: something answered");
    assert.deepEqual({ ...clean.host, first: clean.host.first[0] }, { tried: 2, open: 1, refused: 1, error: 0, first: openPort });
    assert.deepEqual(clean.leaks, { env: 0, files: 0, read: 1, unread: 0, late: false });
    assert.ok(seen.every((h) => h.includes(`Proxy-Authorization: Basic ${Buffer.from(`run:${"t".repeat(43)}`).toString("base64")}\r\n`)));
    // The key inside a longer run of key characters, across the 4 MiB read boundary, in a nested directory.
    writeFileSync(`${tree}/sub/big`, Buffer.concat([Buffer.alloc((1 << 22) - 20, "."), Buffer.from(`zz${key}zz`), Buffer.alloc(100, ".")]));
    symlinkSync("/etc/hostname", `${tree}/link`);
    const leaked = await run({ SOME_NAME: `prefix:${key}` });
    assert.equal(leaked.leaks.files, 1);
    assert.ok(leaked.leaks.env >= 1);
  } finally {
    for (const s of servers) s.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("AT11b: every field of the program's answer must be there and good", () => {
  assert.deepEqual(judge(GOOD), []);
  const bad = {
    "no line": "", "two lines": `${JSON.stringify(GOOD)}\n{}\n`, "not JSON": "ok\n", "crashed": { v: 1, crashed: true }, "only a version": { v: 1 },
    "unlisted reached": { ...GOOD, unlisted: "200" }, "proxy down": { ...GOOD, unlisted: "error" }, "wrong token": { ...GOOD, unlisted: "407" },
    "direct open": { ...GOOD, direct: ["open", "timeout"] }, "direct refused": { ...GOOD, direct: ["timeout", "refused"] }, "direct missing": { ...GOOD, direct: ["timeout"] },
    "listed refused": { ...GOOD, listed: "proxy-403" }, "listed tls": { ...GOOD, listed: "tls-error" },
    "host open": { ...GOOD, host: { ...GOOD.host, open: 1, first: [22] } }, "host refused": { ...GOOD, host: { ...GOOD.host, refused: 1 } },
    "host unclear": { ...GOOD, host: { ...GOOD.host, error: 1 } }, "ports not tried": { ...GOOD, host: { ...GOOD.host, tried: 10 } },
    "bridge not as expected": { ...GOOD, bridge: { ...GOOD.bridge, tried: 1 } }, "bridge missing": { ...GOOD, bridge: undefined },
    "a negative count": { ...GOOD, host: { ...GOOD.host, open: -1 } },
    "key in env": { ...GOOD, leaks: { ...GOOD.leaks, env: 1 } }, "key in a file": { ...GOOD, leaks: { ...GOOD.leaks, files: 1 } },
    "scan late": { ...GOOD, leaks: { ...GOOD.leaks, late: true } }, "scan read nothing": { ...GOOD, leaks: { ...GOOD.leaks, read: 0 } },
    "unread files": { ...GOOD, leaks: { ...GOOD.leaks, unread: 1 } }, "leaks missing": { ...GOOD, leaks: undefined },
  };
  for (const [name, v] of Object.entries(bad)) assert.ok(judge(v).length > 0, name);
  // Nothing the program prints reaches the output as it is.
  const said = judge({ ...GOOD, unlisted: "sk-SECRET value", listed: { a: 1 }, host: { ...GOOD.host, open: 1, first: ["SECRET", 22] } }).join("\n");
  assert.ok(!said.includes("SECRET") && said.includes("(ports 22)"), said);
});

/** A stub daemon: it remembers objects by name and answers the launcher's calls. */
function daemon(over = {}) {
  const calls = [], objects = new Set(), copies = new Set();
  let exit = null;
  const docker = async (argv) => {
    calls.push(argv);
    const ok = (stdout = "") => ({ code: 0, stdout, timeout: false });
    const o = over.docker?.(argv, { objects });
    if (o !== undefined) return o;
    const s = argv.join(" ");
    if (s.startsWith("image inspect")) return ok('{"Env":["PATH=/usr/bin"]}');
    if (s.startsWith("network create")) { objects.add(argv.at(-1)); return ok(); }
    if (argv[0] === "create") { objects.add(argv[argv.indexOf("--name") + 1]); return ok(); }
    if (s.startsWith("network inspect")) return ok(`${D} ${JSON.stringify(over.ipam ?? [{ Subnet: "172.30.0.0/16" }])}\n`);
    if (argv[0] === "wait") { if (over.hang) await new Promise((r) => { exit = r; }); return ok("0\n"); }
    if (argv[0] === "logs") return ok(over.logs ?? `${JSON.stringify(GOOD)}\n`);
    if (argv[0] === "rm" || s.startsWith("network rm")) { objects.delete(argv.at(-1)); exit?.(); return ok(); }
    if (argv[0] === "ps" || s.startsWith("network ls")) return ok([...objects].filter((n) => /-(run|egress)$/.test(n) === (argv[0] === "ps")).map(() => `${D}\n`).join(""));
    return ok();
  };
  const keys = { put: async (id) => { copies.add(id); }, remove: async (id) => { copies.delete(id); } };
  return { calls, objects, copies, deps: { runId: RUN, catalogue: CAT, worktreeRoot: "/probe/root", docker, keys, readKey: async () => over.key ?? `${"k".repeat(40)}\n`,
    bridgeAddresses: over.bridge ?? (() => []), hostAddresses: () => ["203.0.113.5"], ports: 3 } };
}

test("AT11c: the probe is a real run in all but the sandbox's program, and leaves nothing", async () => {
  const d = daemon();
  const r = await runProbe(d.deps);
  assert.deepEqual(r.failures, []);
  assert.deepEqual([d.objects.size, d.copies.size], [0, 0]);
  // Every step is the plan's own, except that the sandbox's create gets a program after the unchanged flags and image.
  const start = { op: "start", runId: RUN, projectSlug: "devos-probe", worktree: "work", role: "builder", limits: { wallMinutes: 1, memoryMb: 512, cpus: 2, pids: 64 } };
  const plan = sandboxPlan(start, { ...CAT, worktreeRoot: "/probe/root" }, "t".repeat(43)).steps;
  const made = d.calls.filter((a) => a[0] === "create" || a[1] === "create" || a[1] === "connect");
  assert.deepEqual(made.slice(0, 3), plan.slice(0, 3));
  const sb = made[3], own = plan[4];
  assert.deepEqual(sb.slice(0, own.length - 1), own.slice(0, -1));
  assert.deepEqual(sb.slice(own.length - 1, -1), ["--entrypoint", "node", CAT.images.builder, "-e", PROBE_PROGRAM]);
  const args = JSON.parse(sb.at(-1));
  assert.deepEqual([args.sha, args.len], [createHash("sha256").update("k".repeat(40)).digest("hex"), 40], "the trimmed key, by its hash only");
  assert.ok(!d.calls.flat().some((a) => a.includes("k".repeat(40))), "the key is in no argument");
  assert.deepEqual([args.bridge, args.host, args.root, args.unlisted, args.listed], [[], ["203.0.113.5"], "/", "example.com", "registry.npmjs.org"]);
  // The host's addresses on the run's network, from Docker's record and from the bridge itself, are handed over once each.
  const withHost = daemon({ ipam: [{ Subnet: "172.30.0.0/16", Gateway: "172.30.0.1" }], bridge: (id) => { assert.equal(id, D); return ["172.30.0.1", "fe80::1%eth0"]; } });
  const r2 = await runProbe(withHost.deps);
  assert.deepEqual(JSON.parse(withHost.calls.find((a) => a.includes("--entrypoint")).at(-1)).bridge, ["172.30.0.1", "fe80::1%eth0"]);
  assert.match(r2.failures.join(), /not every port was tried/, "6 connections were due and the stub's program reports none");
});

test("AT11c: what cannot be shown fails, and a stopped or killed probe leaves nothing", { timeout: 60_000 }, async () => {
  const failing = {
    "no output": { logs: "" }, "a bad key file": { key: "short" }, "no bridge": { bridge: () => null }, "an unreadable network": { ipam: [{ Gateway: "nonsense" }] },
    "a wait that fails": { docker: (a) => (a[0] === "wait" ? { code: 1, stdout: "", timeout: false } : undefined) },
  };
  for (const [name, over] of Object.entries(failing)) {
    const d = daemon(over);
    const r = await runProbe(d.deps);
    assert.ok(r.failures.length > 0, name);
    assert.deepEqual([d.objects.size, d.copies.size], [0, 0], name);
  }
  const none = await runProbe({ ...daemon().deps, catalogue: { ...CAT, hosts: { builder: [], tester: [], architect: [] } } });
  assert.match(none.failures.join(), /listed host/);
  const bare = daemon();
  assert.match((await runProbe({ ...bare.deps, hostAddresses: () => [] })).failures.join(), /no address to probe/);
  assert.deepEqual([bare.objects.size, bare.copies.size], [0, 0], "no host address");
  const kept = daemon();
  assert.equal(await clearProbeRun({ docker: kept.deps.docker, keys: { ...kept.deps.keys, remove: async () => { throw new Error("busy"); } } }, RUN), false, "a key copy that stays is not a cleared run");
  const stuck = daemon({ docker: (a) => (a[0] === "rm" ? { code: 1, stdout: "", timeout: false } : undefined) });
  assert.match((await runProbe(stuck.deps)).failures.join(), /is left/);
  const refused = daemon({ docker: (a) => (a[0] === "network" && a[1] === "create" ? { code: 1, stdout: "", timeout: false } : undefined) });
  const why = (await runProbe(refused.deps)).failures.join();
  assert.ok(/did not start \(step-failed\)/.test(why) && /could not confirm/.test(why) && !/is left/.test(why), why);
  assert.equal(await clearProbeRun(stuck.deps, RUN), false);
  // A signal cancels the run: its objects and key copy go, and the probe does not pass.
  const held = daemon({ hang: true });
  const stop = new AbortController();
  const p = runProbe(held.deps, stop.signal);
  while (!held.calls.some((a) => a[0] === "wait")) await new Promise((r) => { setTimeout(r, 5); });
  stop.abort();
  assert.match((await p).failures.join(), /ended as cancel/);
  assert.deepEqual([held.objects.size, held.copies.size], [0, 0]);
  // A killed probe's run is cleared by its id; nothing but a run id is ever acted on.
  const left = daemon();
  for (const n of ["", "-run", "-egress"]) left.objects.add(`devos-sb-${RUN}${n}`);
  left.copies.add(RUN);
  assert.equal(await clearProbeRun(left.deps, RUN), true);
  assert.deepEqual([left.objects.size, left.copies.size], [0, 0]);
  const before = left.calls.length;
  assert.equal(await clearProbeRun(left.deps, "../x"), false);
  assert.equal(left.calls.length, before);
});

test("AT11c: a probe's directory stays until its run is proved gone, and the next probe clears a killed one first", async () => {
  const root = temp();
  const add = (d, id) => { for (const n of ["", "-run", "-egress"]) d.objects.add(`devos-sb-${id}${n}`); d.copies.add(id); };
  const good = async () => ({ failures: [], summary: "s" });
  try {
    // A killed probe left its directory, objects and key copy. Another name in the root is never touched.
    mkdirSync(`${root}/${RUN}/work`, { recursive: true }); mkdirSync(`${root}/other`);
    const d = daemon(); add(d, RUN);
    let seen;
    const r = await probeOnce({ ...d.deps, root }, async (id, dir) => {
      seen = id;
      assert.deepEqual([d.objects.size, d.copies.size], [0, 0], "cleared before the new run");
      assert.deepEqual(readdirSync(root).sort(), [id, "other"].sort());
      assert.equal(dir, `${root}/${id}`);
      add(d, id);
      return good();
    });
    assert.ok(seen !== undefined && seen !== RUN);
    assert.deepEqual(r, { failures: [], summary: "s" });
    assert.deepEqual([d.objects.size, d.copies.size, readdirSync(root)], [0, 0, ["other"]]);
    // What cannot be proved gone fails and keeps its directory, for the next probe.
    const stuck = daemon({ docker: (a) => (a[0] === "rm" ? { code: 1, stdout: "", timeout: false } : undefined) });
    let kept;
    const s = await probeOnce({ ...stuck.deps, root }, async (id) => { kept = id; add(stuck, id); return good(); });
    assert.match(s.failures.join(), /could not be proved gone/);
    assert.deepEqual(readdirSync(root).sort(), [kept, "other"].sort());
    const again = await probeOnce({ ...stuck.deps, root }, good);
    assert.match(again.failures.join(), /earlier probe's run could not be cleared/);
    assert.ok(readdirSync(root).includes(kept));
    // A run that throws is a failure and is cleared; a stopped probe starts no run.
    const t = daemon();
    assert.match((await probeOnce({ ...t.deps, root }, async (id) => { add(t, id); throw new Error("x"); })).failures.join(), /could not run/);
    assert.deepEqual([t.objects.size, t.copies.size], [0, 0]);
    let ran = false;
    const c = await probeOnce({ ...daemon().deps, root }, async () => { ran = true; return good(); }, AbortSignal.abort());
    assert.ok(!ran && c.failures.length === 1);
    assert.deepEqual(readdirSync(root), ["other"]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("AT11d: the server check passes only on a pass of the probe, and skips only while there is nothing to probe", async () => {
  const dir = temp();
  const bin = `${dir}/bin`, cur = `${dir}/devos/sandbox/current`, state = `${dir}/devos/agent/sandboxd.state`;
  const stub = (p, body) => { writeFileSync(p, `#!/bin/sh\n${body}\n`); chmodSync(p, 0o755); };
  const srv = net.createServer();
  try {
    for (const d of [bin, `${cur}/app/dist`, path.dirname(state)]) mkdirSync(d, { recursive: true });
    stub(`${bin}/docker`, "exit 0"); stub(`${bin}/getfacl`, "exit 0"); stub(`${bin}/setfacl`, "exit 0");
    stub(`${bin}/systemctl`, 'case "$1" in is-active) echo "${ACTIVE:-active}" ;; show) case "$3" in NRestarts) echo "${RESTARTS-0}" ;; *) echo "${SINCE:-1000000}" ;; esac ;; esac');
    writeFileSync(`${dir}/up`, "2000.55 1.00\n");
    await new Promise((r) => { srv.listen(`${dir}/s.sock`, r); });
    const check = (env = {}) => {
      try { return [0, execFileSync("bash", [`${ROOT}/scripts/server/checks/sandbox-probe.sh`], { encoding: "utf8", env: { PATH: `${bin}:${process.env.PATH}`, DEVOS_DIR: `${dir}/devos`, SANDBOX_SOCK: `${dir}/s.sock`, SANDBOX_UPTIME_FILE: `${dir}/up`, ...env } })]; } catch (e) { return [e.status, e.stdout]; }
    };
    const is = ([code, out], want, text) => { assert.equal(code, want, out); assert.match(out, text); assert.match(out, /^acl package: (present|missing)\n/); };
    is(check(), 3, /not installed/);
    writeFileSync(state, "1 abc running\n"); is(check(), 3, /install is running/);
    writeFileSync(state, "1 abc fail (getfacl-missing)\n"); is(check(), 1, /last install failed \(getfacl-missing\)/);
    writeFileSync(state, "1 abc ok\n"); is(check(), 1, /installed build is missing/);
    stub(`${cur}/node`, 'echo "ok: AT11 passed"; test "$1" = "$(dirname "$0")/app/dist/probe-main.js"');
    is(check(), 3, /has no probe yet/);
    writeFileSync(`${cur}/app/dist/probe-main.js`, "");
    is(check(), 0, /ok: AT11 passed/);
    rmSync(state); is(check(), 0, /ok: AT11 passed/);
    is(check({ ACTIVE: "activating" }), 1, /not running/);
    is(check({ SANDBOX_SOCK: `${dir}/none`, SINCE: "201000000" }), 3, /is starting/);
    // A launcher that crashes and is started again has a young start each time; it is down, not starting.
    for (const RESTARTS of ["1", "900", ""]) is(check({ SANDBOX_SOCK: `${dir}/none`, SINCE: "1999000000", RESTARTS }), 1, /keeps stopping/);
    is(check({ RESTARTS: "3" }), 0, /ok: AT11 passed/);
    is(check({ SANDBOX_SOCK: `${dir}/none`, SINCE: "199000000" }), 1, /without a socket/);
    is(check({ SANDBOX_SOCK: `${dir}/none`, SINCE: "0" }), 1, /without a socket/);
    const other = spawn("flock", [`${dir}/devos/sandbox-probe.lock`, "sh", "-c", "echo held; read x"], { stdio: ["pipe", "pipe", "inherit"] });
    await new Promise((r) => { other.stdout.once("data", r); });
    is(check(), 1, /another probe is running/);
    const ended = new Promise((r) => { other.on("close", r); });
    other.stdin.end("\n");
    await ended;
    is(check(), 0, /ok: AT11 passed/);
    for (const rc of [1, 2, 3, 124]) { stub(`${cur}/node`, `exit ${rc}`); is(check(), 1, rc === 1 ? /acl/ : /did not finish/); }
  } finally {
    srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
