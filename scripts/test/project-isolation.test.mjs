// S4-c1 (DEVOS-128, docs/modules/S4.md "S4-c probe decisions"): scripts/server/checks/project-isolation.sh against a
// fake `docker` (and `ip`). AT11 on every devos-p container; AT10 from a probe container on the probe's networks.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "../..");
const CHECK = path.join(ROOT, "scripts/server/checks/project-isolation.sh");
let tmp;
before(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), "devos-iso-probe-")); });
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

// The fake docker reads a scenario (JSON) and logs every call. `run` gets the probe program on stdin and answers
// each target from scenario.outcomes (default "timeout") and the egress line from scenario.egress.
const FAKE = String.raw`#!/usr/bin/env node
const fs = require("fs");
const sc = JSON.parse(fs.readFileSync(process.env.FAKE_SCENARIO, "utf8"));
const a = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify(a) + "\n");
if (sc.recordEnv) fs.appendFileSync(process.env.FAKE_LOG + ".env", JSON.stringify([process.env.DOCKER_HOST, process.env.DOCKER_CONTEXT, process.env.BUILDX_BUILDER, process.env.BUILDKIT_HOST, process.env.DOCKER_CONFIG]) + "\n");
const out = (s) => { process.stdout.write(s + "\n"); process.exit(0); };
const fmt = a[a.indexOf("--format") + 1] || "";
const last = a[a.length - 1];
// S4 decision 20: a lookup that prints a valid answer and then exits non-zero (key "gw:<net>", "list:<net>", "ports:<id>").
const pf = (k, s) => { if ((sc.partialFail || []).includes(k)) { process.stdout.write(s + "\n"); process.exit(1); } };
if (a[0] === "network" && a[1] === "ls") out(Object.keys(sc.networks).join("\n"));
if (a[0] === "network" && a[1] === "inspect") {
  const n = sc.networks[last]; if (!n) process.exit(1);
  if (fmt.includes("bridge.name")) out(n.bridge || "");
  if (fmt.includes("$id") && fmt.includes("IPv4Address")) pf("list:" + last, Object.entries(n.containers || {}).map(([id, c]) => id + "=" + c.ip + "/24").join(" "));
  if (fmt.includes("Gateway")) pf("gw:" + last, n.gateway || "");
  if (fmt.includes("$id") && fmt.includes("IPv4Address")) out(Object.entries(n.containers || {}).map(([id, c]) => id + "=" + c.ip + "/24").join(" "));
  if (fmt.includes("$id")) out(Object.keys(n.containers || {}).join(" "));
  if (fmt.includes("Gateway")) out(n.gateway || "");
  if (fmt.includes("IPv4Address")) out(Object.values(n.containers || {}).map((c) => c.ip + "/24").join(" "));
}
if (a[0] === "inspect" && fmt.includes("ExposedPorts") && sc.failInspectPorts === last) process.exit(1);
if (a[0] === "inspect" && fmt.includes("ExposedPorts") && sc.stallFrom !== undefined) {
  const n = fs.readFileSync(process.env.FAKE_LOG, "utf8").split("\n").filter((l) => l.includes("ExposedPorts")).length - 1;
  if (n >= sc.stallFrom && sc.ignoreTerm) { process.on("SIGTERM", () => {}); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 40000); }  // PR512-r4: ignores SIGTERM, only SIGKILL ends it
  if (n >= sc.stallFrom) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 8000);
}
if (a[0] === "inspect" && fmt.includes("ExposedPorts")) { const c = Object.values(sc.networks).flatMap((n) => Object.entries(n.containers || {})).find(([id]) => id === last); if (!c) process.exit(1); pf("ports:" + last, (c[1].ports || []).join(" ")); out((c[1].ports || []).join(" ")); }
if (a[0] === "inspect") { const c = Object.values(sc.networks).flatMap((n) => Object.entries(n.containers || {})).find(([id]) => id === last); if (!c) process.exit(1); out(c[1].limits); }
if (a[0] === "ps") out(sc.labelImage || "");
if (a[0] === "image" && a[1] === "inspect") {
  if (sc.imageGoneAfter !== undefined) { const f = process.env.FAKE_LOG + ".imginspect"; const n = (fs.existsSync(f) ? +fs.readFileSync(f, "utf8") : 0) + 1; fs.writeFileSync(f, String(n)); process.exit(n > sc.imageGoneAfter ? 1 : 0); }
  process.exit(sc.imageMissing ? 1 : 0);
}
if (a[0] === "image" && a[1] === "rm") process.exit(sc.rmFails ? 1 : 0);
if (a[0] === "image") process.exit(0);
if (a[0] === "build") {
  const ctx = a[a.length - 1];
  const b = sc.build || {};
  fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ build: { ctx: ctx.split("/").pop(), flags: a.slice(1, -1) } }) + "\n");
  const df = ctx + "/Dockerfile";
  const kind = ctx.split("/").pop();
  const w = (l) => process.stderr.write(l + "\n");
  if (kind === "net") {
    if (b.fails) process.exit(1);
    const run = fs.readFileSync(df, "utf8").split("\n").find((l) => l.startsWith("RUN node /probe.js "));
    const [url, ...targets] = run.slice("RUN node /probe.js ".length).split(" ");
    fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ probe: { url, targets, from: fs.readFileSync(df, "utf8").split("\n")[0] } }) + "\n");
    w("#1 [internal] load build definition");
    targets.filter((t) => !(b.drop || []).includes(t)).forEach((t) => w("#6 0.412 " + t + " " + ((b.outcomes || {})[t] || "timeout")));
    w("#6 0.900 egress " + (b.egress || "status-200"));
    process.exit(0);
  }
  if (kind === "ctl-dockerfile" && b.deleteOutside) fs.rmSync(ctx + "/../outside/dockerfile");
  if (kind.startsWith("ctl-")) { if (b.ctlFails) process.exit(1); w("#5 0.2 " + (kind === "ctl-dockerfile" ? "LEAKED-DOCKERFILE" : "LEAKED-FILE")); process.exit(0); }
  // PR512-r7 (S4 decision 23): BuildKit refuses the context-file symlink during cache-key calculation, echoing the Dockerfile.
  if (b.symLeakNotFound && kind === "sym-file") {
    const df0 = fs.readFileSync(df, "utf8").split("\n");
    if (b.symLeakNotFound === "reached") w("#7 0.3 REACHED");
    w("#6 ERROR: failed to calculate checksum of ref moby::q1w2e3: \"/leak\": not found");
    w("------\n > [2/3] COPY leak /leak:\n------\nDockerfile:2\n--------------------\n   1 |     " + df0[0] + "\n   2 | >>> " + df0[1] + "\n   3 |     " + df0[2] + "\n--------------------");
    w("ERROR: failed to build: failed to solve: failed to compute cache key: failed to calculate checksum of ref moby::q1w2e3: \"/leak\": not found" + (b.symLeakNotFound === "infra" ? " (no space left on device)" : ""));
    process.exit(1);
  }
  if (b.symMissingDf && kind === "sym-file") { w("ERROR: failed to read dockerfile: open Dockerfile: no such file or directory"); process.exit(1); }
  if (b.symOpenFiles && kind.startsWith("sym-")) { w(typeof b.symOpenFiles === "string" ? b.symOpenFiles : "ERROR: failed to read dockerfile: unexpected EOF"); process.exit(1); }
  if (b.symInfra && kind.startsWith("sym-")) { w("ERROR: Cannot connect to the Docker daemon"); process.exit(1); }
  if (b.symExit && kind.startsWith("sym-")) process.exit(b.symExit);
  if (kind === "sym-dockerfile" && !fs.lstatSync(df).isSymbolicLink()) process.exit(9);
  if (kind === "sym-file" && !fs.lstatSync(ctx + "/leak").isSymbolicLink()) process.exit(9);
  if (kind === "sym-dockerfile") { if (b.dockerfileSymlinkBuilds) { w("#5 0.2 LEAKED-DOCKERFILE"); process.exit(0); } w("#4 0.1 ERROR: failed to read dockerfile: symlink resolves outside the build context"); process.exit(1); }
  if (kind === "sym-file") { if (b.fileSymlinkRead) w("#5 0.2 LEAKED-FILE"); if (!b.fileNoEval && fs.readFileSync(df, "utf8").includes("; if [ -L /leak ]; then")) w("#5 0.3 EVALUATED"); process.exit(0); }
  process.exit(1);
}
if (a[0] === "run") {
  if (sc.runFails) process.exit(125);
  const drop = sc.drop || [];
  const prog = fs.readFileSync(0, "utf8");
  if (!prog.includes("net.connect")) process.exit(2);
  const i = a.indexOf("-"); const url = a[i + 1]; const targets = a.slice(i + 2);
  const net = a[a.indexOf("--network") + 1];
  fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ run: { net, url, targets } }) + "\n");
  const lines = targets.filter((t) => !drop.includes(net + " " + t)).map((t) => t + " " + ((sc.outcomes || {})[net + " " + t] || "timeout"));
  lines.push("egress " + ((sc.egress || {})[net] || "blocked"));
  out(lines.join("\n"));
}
process.exit(1);
`;

const OK_LIMITS = '250000000 134217728 64 ["no-new-privileges:true"]';
const base = () => ({
  image: "ghcr.io/kkarnati1980/devos-api@sha256:" + "a".repeat(64),
  networks: {
    bridge: { bridge: "docker0", containers: { aaaaaaaaaaaa: { ip: "172.17.0.2", limits: "0 0 0 null" } } },
    "devos-p-shop-live": { bridge: "devos-p3", gateway: "10.208.3.1", containers: { bbbbbbbbbbbb: { ip: "10.208.3.2", limits: OK_LIMITS } } },
    "devos-p-devos-probe-s4-preview": { bridge: "devos-p7", gateway: "10.208.7.1", containers: { cccccccccccc: { ip: "10.208.7.2", limits: OK_LIMITS, ports: ["5432/tcp"] } } },
    "devos-p-devos-probe-s4-live": { bridge: "devos-p8", gateway: "10.208.8.1", containers: { dddddddddddd: { ip: "10.208.8.2", limits: OK_LIMITS, ports: ["3306/tcp", "33060/tcp", "53/udp"] }, ffffffffffff: { ip: "10.208.8.3", limits: OK_LIMITS, ports: ["3000/tcp"] } } },
  },
});

// installed.rules as isolation-apply.sh records it: the build-bridge drops (S4 decision 24), the golden file's own lines.
const BRIDGE_RULES = fs.readFileSync(path.join(ROOT, "scripts/test/fixtures/isolation-golden.rules"), "utf8");

function run(name, scenario, { rules = "", noDocker = false, noTailscale = false, env = {}, breakTools = [] } = {}) {
  const dir = path.join(tmp, name);
  const bin = path.join(dir, "bin");
  fs.mkdirSync(path.join(dir, "devos/isolation"), { recursive: true });
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(dir, "devos/isolation/installed.rules"), (scenario.block ?? BRIDGE_RULES) + rules);
  if (scenario.image) fs.writeFileSync(path.join(dir, "devos/isolation/probe-image"), scenario.image + "\n");
  fs.writeFileSync(path.join(dir, "scenario.json"), JSON.stringify(scenario));
  fs.writeFileSync(path.join(dir, "log"), "");
  if (!noDocker) fs.writeFileSync(path.join(bin, "docker"), FAKE, { mode: 0o755 });
  const d0 = scenario.docker0 === undefined ? "172.17.0.1/16" : scenario.docker0;
  fs.writeFileSync(path.join(bin, "ip"), `#!/usr/bin/env bash\ncase "$*" in\n  *tailscale0*) ${noTailscale ? "exit 1" : `echo '5: tailscale0    inet 100.101.102.103/32 scope global tailscale0'${scenario.tailscaleTwo ? "; echo '5: tailscale0    inet 100.64.9.9/32 scope global tailscale0'" : ""}${scenario.tailscaleFailsAfter ? "; exit 1" : ""}`} ;;\n  *docker0*) ${d0 ? `echo '3: docker0    inet ${d0} brd 172.17.255.255 scope global docker0'${scenario.docker0Two ? "; echo '3: docker0    inet 10.9.9.1/24 scope global secondary docker0'" : ""}${scenario.docker0FailsAfter ? "; exit 1" : ""}` : "exit 1"} ;;\nesac\n`, { mode: 0o755 });
  for (const t of ["timeout", "bash", "node", "sed", "head", "tr", "grep", "mktemp", "mkdir", "mv", "ln", "cat", "printf", "rm", "cp", "sort"]) {
    const found = spawnSync("bash", ["-c", `command -v ${t}`], { encoding: "utf8" }).stdout.trim();
    const real = t === "printf" ? "/usr/bin/printf" : fs.existsSync(`/bin/${t}`) ? `/bin/${t}` : found; // not a shell wrapper or builtin
    fs.symlinkSync(real, path.join(bin, t));
  }
  for (const t of breakTools) { fs.rmSync(path.join(bin, t)); fs.writeFileSync(path.join(bin, t), "#!/bin/sh\nexit 1\n", { mode: 0o755 }); }
  const r = spawnSync("/bin/bash", [CHECK], { encoding: "utf8", timeout: 60_000, env: { ...env, PATH: bin, DEVOS_DIR: path.join(dir, "devos"), FAKE_SCENARIO: path.join(dir, "scenario.json"), FAKE_LOG: path.join(dir, "log") } });
  const calls = fs.readFileSync(path.join(dir, "log"), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
  return { code: r.status, out: (r.stdout + r.stderr).trim(), calls };
}

test("pass: AT11 on every devos-p container (not docker0); AT10 from each probe network with the floor and every target", () => {
  const r = run("pass", base());
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /^note: AT10's declared-egress half is not yet testable/m);
  assert.match(r.out, /^ok: AT11 passed on 4 container\(s\); AT10 passed on 2 probe network\(s\); AT12b build probe ran and passed$/m);
  const inspected = r.calls.filter((c) => Array.isArray(c) && c[0] === "inspect").map((c) => c.at(-1)).sort();
  assert.deepEqual([...new Set(inspected)], ["bbbbbbbbbbbb", "cccccccccccc", "dddddddddddd", "ffffffffffff"], "docker0's container is not a project container");
  for (const c of r.calls.filter((c) => Array.isArray(c) && c[0] === "inspect")) assert.ok(c.includes("--format"), "never a bare inspect");
  const runs = r.calls.filter((c) => Array.isArray(c) && c[0] === "run");
  assert.equal(runs.length, 2);
  for (const flag of ["--rm", "--cap-drop", "ALL", "--security-opt", "no-new-privileges:true", "--read-only", "--user", "65534:65534", "--cpus", "--memory", "--pids-limit"]) assert.ok(runs[0].includes(flag), flag);
  assert.ok(!runs.some((c) => c.includes("devos-p-shop-live")), "a real project's network is never joined");
  const probe = r.calls.filter((c) => c.run).map((c) => c.run);
  const pv = probe.find((p) => p.net === "devos-p-devos-probe-s4-preview");
  assert.deepEqual(pv.targets, ["10.208.7.1:22", "10.208.7.1:8000", "10.208.7.1:6001", "10.208.7.1:6002", "10.208.7.1:3001", "10.208.7.1:3000", "169.254.169.254:80", "100.101.102.103:443", "10.208.8.2:3306", "10.208.8.2:33060", "10.208.8.3:3000", "1.1.1.1:443"]);
  assert.equal(pv.url, "https://api.github.com/zen");
});

test("fail: a refused or open target, undeclared egress that succeeds, declared egress that is blocked", () => {
  const sc = base();
  sc.outcomes = { "devos-p-devos-probe-s4-preview 10.208.7.1:22": "refused", "devos-p-devos-probe-s4-live 169.254.169.254:80": "open", "devos-p-devos-probe-s4-live 10.208.7.2:5432": "unreachable", "devos-p-devos-probe-s4-preview 10.208.8.2:3306": "refused" };
  sc.egress = { "devos-p-devos-probe-s4-preview": "status-200" };
  const r = run("fail", sc, { rules: '-A DEVOS-ISO-FWD -s 10.208.8.0/24 -m comment --comment "devos-probe-s4/live egress" -j RETURN\n' });
  assert.equal(r.code, 1);
  const lines = r.out.split("\n").sort();
  assert.ok(lines.includes("AT10 devos-p-devos-probe-s4-preview: 10.208.7.1:22 refused"), r.out);
  assert.ok(lines.includes("AT10 devos-p-devos-probe-s4-live: 169.254.169.254:80 open"), r.out);
  assert.ok(lines.includes("AT10 devos-p-devos-probe-s4-preview: undeclared egress gave status-200"), r.out);
  assert.ok(lines.includes("AT10 devos-p-devos-probe-s4-live: declared egress gave blocked"), r.out);
  assert.ok(!r.out.includes("5432 unreachable"), "unreachable counts as blocked");
  assert.ok(lines.includes("AT10 devos-p-devos-probe-s4-preview: 10.208.8.2:3306 refused"), "a MySQL port is probed too");
  assert.match(r.out, /^fail: 5 problem\(s\)/m);
});

test("fail AT11: a project container without limits or no-new-privileges; skipped AT10 without a probe network", () => {
  const sc = base();
  sc.networks["devos-p-shop-live"].containers.bbbbbbbbbbbb.limits = '0 134217728 64 ["no-new-privileges:true"]';
  sc.networks["devos-p-shop-live"].containers.eeeeeeeeeeee = { ip: "10.208.3.3", limits: OK_LIMITS.replace("no-new-privileges:true", "seccomp=unconfined") };
  const r = run("at11", sc);
  assert.equal(r.code, 1);
  assert.ok(r.out.includes("AT11 bbbbbbbbbbbb on devos-p-shop-live: missing cpu/memory/pids limit"), r.out);
  assert.ok(r.out.includes("AT11 eeeeeeeeeeee on devos-p-shop-live: no no-new-privileges"), r.out);

  const noProbe = base();
  delete noProbe.networks["devos-p-devos-probe-s4-preview"];
  delete noProbe.networks["devos-p-devos-probe-s4-live"];
  const s = run("noprobe", noProbe);
  assert.deepEqual([s.code, s.out], [3, "skipped: AT11 passed on 1 container(s); no devos-probe-s4 network, so AT10 did not run"]);
  assert.ok(!s.calls.some((c) => Array.isArray(c) && c[0] === "run"));
});

test("fail: no API image to probe with, or the probe container does not run; skipped without docker", () => {
  const sc = base();
  sc.image = "";
  const r = run("noimg", sc);
  assert.equal(r.code, 1);
  assert.ok(r.out.includes("AT10: no pinned probe image"), r.out);
  const sc2 = base();
  sc2.runFails = true;
  const r2 = run("runfail", sc2);
  assert.equal(r2.code, 1);
  assert.ok(r2.out.includes("AT10 devos-p-devos-probe-s4-preview: the probe container did not run"), r2.out);
  const r3 = run("nodocker", base(), { noDocker: true });
  assert.deepEqual([r3.code, r3.out], [3, "skipped: docker not installed"]);
});

test("a network whose bridge is not devos-p<idx> is not a project network; with one probe network AT10 is incomplete (exit 3)", () => {
  const sc = base();
  sc.networks["devos-p-devos-probe-s4-preview"].bridge = "br-123";
  const r = run("bridge", sc);
  assert.equal(r.code, 3, r.out);
  assert.match(r.out, /^skipped: AT10 incomplete \(devos-p-devos-probe-s4-live: no exposed TCP port in the other probe env to try\)/m);
  assert.ok(!r.calls.some((c) => Array.isArray(c) && c[0] === "run" && c.includes("devos-p-devos-probe-s4-preview")));
});

test("declared egress passes with status-200 (no raw 1.1.1.1 target, no note); a target missing from the output fails", () => {
  const sc = base();
  sc.egress = { "devos-p-devos-probe-s4-live": "status-200" };
  const r = run("declared", sc, { rules: '-A DEVOS-ISO-FWD -s 10.208.8.0/24 -m comment --comment "devos-probe-s4/live egress" -j RETURN\n' });
  assert.equal(r.code, 0, r.out);
  assert.ok(!r.out.includes("note:"), r.out);
  const live = r.calls.filter((c) => c.run).map((c) => c.run).find((p) => p.net === "devos-p-devos-probe-s4-live");
  assert.ok(!live.targets.includes("1.1.1.1:443"));
  const sc2 = base();
  sc2.drop = ["devos-p-devos-probe-s4-preview 10.208.7.1:6001"];
  const r2 = run("dropped", sc2);
  assert.equal(r2.code, 1);
  assert.ok(r2.out.includes("AT10 devos-p-devos-probe-s4-preview: 10.208.7.1:6001 not probed"), r2.out);
});

test("undeclared egress: raw TCP to 1.1.1.1:443 that connects fails even when fetch reports blocked", () => {
  const sc = base();
  sc.outcomes = { "devos-p-devos-probe-s4-preview 1.1.1.1:443": "open" };
  const r = run("raw443", sc);
  assert.equal(r.code, 1);
  assert.ok(r.out.includes("AT10 devos-p-devos-probe-s4-preview: 1.1.1.1:443 open"), r.out);
});

test("no tailscale0 IPv4 makes AT10 incomplete (exit 3), not a pass", () => {
  const r = run("nots", base(), { noTailscale: true });
  assert.equal(r.code, 3, r.out);
  assert.match(r.out, /no tailscale0 IPv4/);
  // Codex PR510-r3 / S4 decision 20: a lookup that prints a valid address and then exits non-zero, or prints two, is refused:
  // the address is never a target (AT10 or AT12b), and the probe is incomplete, never a pass.
  for (const key of ["tailscaleFailsAfter", "tailscaleTwo"]) {
    const sc = base();
    sc[key] = true;
    const t = run("nots-" + key, sc);
    assert.equal(t.code, 3, t.out);
    assert.match(t.out, /no tailscale0 IPv4/);
    const targets = [...t.calls.filter((c) => c.run).flatMap((c) => c.run.targets), ...t.calls.filter((c) => c.probe).flatMap((c) => c.probe.targets)];
    assert.ok(targets.length > 0, t.out);
    assert.ok(!targets.some((x) => x.startsWith("100.")), "a failed tailnet lookup gives no target");
  }
});

test("AT11: no-new-privileges:false fails; the bare and :true forms pass", () => {
  const sc = base();
  sc.networks["devos-p-shop-live"].containers.bbbbbbbbbbbb.limits = '250000000 134217728 64 ["no-new-privileges:false"]';
  sc.networks["devos-p-devos-probe-s4-live"].containers.dddddddddddd.limits = '250000000 134217728 64 ["no-new-privileges"]';
  const r = run("nnp", sc);
  assert.equal(r.code, 1);
  assert.deepEqual(r.out.split("\n").filter((l) => l.startsWith("AT11")), ["AT11 bbbbbbbbbbbb on devos-p-shop-live: no no-new-privileges"]);
});

test("Codex PR180-r1: a probe env whose containers expose no TCP port leaves AT10 incomplete (exit 3)", () => {
  const sc = base();
  sc.networks["devos-p-devos-probe-s4-live"].containers = { dddddddddddd: { ip: "10.208.8.2", limits: OK_LIMITS, ports: ["53/udp"] } };
  const r = run("noports", sc);
  assert.equal(r.code, 3, r.out);
  assert.match(r.out, /devos-p-devos-probe-s4-preview: no exposed TCP port in the other probe env to try/);
});

// --- S4-c1b (DEVOS-130): the build-step probe (AT12b) ---------------------------------------------------------------
const builds = (r) => r.calls.filter((c) => c.build).map((c) => c.build);

test("AT12b pass: two builds and two controls plus the symlink builds, from the pinned local image, no pull, no cache; every target of S4 decision 2 and the metadata and tailnet addresses are probed", () => {
  const r = run("b-pass", base());
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(builds(r).map((b) => b.ctx), ["net", "ctl-dockerfile", "sym-dockerfile", "ctl-file", "sym-file"]);
  for (const b of builds(r)) for (const f of ["--no-cache", "--pull=false"]) assert.ok(b.flags.includes(f), f);
  const pr = r.calls.find((c) => c.probe).probe;
  assert.equal(pr.from, "FROM ghcr.io/kkarnati1980/devos-api@sha256:" + "a".repeat(64));
  assert.equal(pr.url, "https://api.github.com/zen");
  assert.deepEqual(pr.targets, ["172.17.0.1:22", "172.17.0.1:8000", "172.17.0.1:6001", "172.17.0.1:6002", "172.17.0.1:3001", "172.17.0.1:3000", "169.254.169.254:80", "10.208.8.1:443", "10.208.7.1:443", "10.208.8.2:3306", "10.208.8.2:33060", "10.208.8.3:3000", "10.208.7.2:5432", "100.101.102.103:443"]);
  assert.ok(r.calls.some((c) => Array.isArray(c) && c[0] === "image" && c[1] === "rm"), "the throwaway image is removed");
  // PR507-r4: every build has its own tag and every built tag is removed (no dangling image from a moved tag).
  const tags = builds(r).map((b) => b.flags[b.flags.indexOf("-t") + 1]);
  assert.equal(new Set(tags).size, tags.length, "one tag per build");
  const removed = r.calls.filter((c) => Array.isArray(c) && c[0] === "image" && c[1] === "rm").map((c) => c[c.length - 1]);
  // the refused symlink-Dockerfile build (exit 1) creates no image, so it has nothing to remove
  const kept = builds(r).filter((b) => b.ctx !== "sym-dockerfile").map((b) => b.flags[b.flags.indexOf("-t") + 1]);
  assert.deepEqual([...removed].sort(), [...kept].sort(), "every built tag is removed");
});

test("AT12b fail: a target that connects or is refused, a public GET that is not 200, a target missing from the log", () => {
  const sc = base();
  sc.build = { outcomes: { "172.17.0.1:8000": "open", "169.254.169.254:80": "refused", "100.101.102.103:443": "unreachable" }, egress: "blocked", drop: ["172.17.0.1:22"] };
  const r = run("b-fail", sc);
  assert.equal(r.code, 1);
  const l = r.out.split("\n");
  assert.ok(l.includes("AT12b: 172.17.0.1:8000 open"), r.out);
  assert.ok(l.includes("AT12b: 169.254.169.254:80 refused"), r.out);
  assert.ok(l.includes("AT12b: 172.17.0.1:22 not probed"), r.out);
  assert.ok(l.includes("AT12b: the public HTTPS GET gave blocked"), r.out);
  assert.ok(!r.out.includes("100.101.102.103:443 unreachable"), "unreachable counts as blocked");
});

test("AT12b fail: docker0 public or unreadable, fails before any build (S4 decision 24)", () => {
  for (const [name, d0, shown] of [["b-public", "203.0.113.1/24", "203.0.113.1/24"], ["b-nobip", "", "unreadable"]]) {
    const sc = base();
    sc.docker0 = d0;
    const r = run(name, sc);
    assert.equal(r.code, 1, r.out);
    assert.ok(r.out.includes(`AT12b: docker0 is ${shown}, not one private IPv4 address`), r.out);
    assert.equal(builds(r).length, 0);
  }
});

test("AT12b: another private docker0 subnet is probed at its own address", () => {
  const sc = base();
  sc.docker0 = "172.16.0.1/24";
  const r = run("b-other-subnet", sc);
  assert.equal(r.code, 0, r.out);
  const targets = r.calls.find((c) => c.probe).probe.targets;
  assert.ok(targets.includes("172.16.0.1:8000") && targets.includes("172.16.0.1:22"), targets.join(" "));
  assert.ok(!targets.some((t) => t.startsWith("172.17.")));
});

test("AT12b fail: an applied block that does not hold every docker0 drop fails before any build (S4 decision 24)", () => {
  for (const [name, block] of [["b-noblock", ""], ["b-oldblock", BRIDGE_RULES.replaceAll("-i docker0", "-s 172.17.0.0/16")],
    ["b-onedrop", BRIDGE_RULES.replace("-A DEVOS-ISO-FWD -i docker0 -d 100.64.0.0/10 -j DROP\n", "")]]) {
    const sc = base();
    sc.block = block;
    const r = run(name, sc);
    assert.equal(r.code, 1, r.out);
    assert.ok(r.out.includes("AT12b: the applied block does not cover docker0"), r.out);
    assert.equal(builds(r).length, 0);
  }
});

test("AT12b fail: docker0 lookup that exits non-zero after printing, or prints a second address, fails before any build (Codex PR510-r1)", () => {
  for (const [name, key] of [["b-d0fail", "docker0FailsAfter"], ["b-d0two", "docker0Two"]]) {
    const sc = base();
    sc[key] = true;
    const r = run(name, sc);
    assert.equal(r.code, 1, r.out);
    assert.ok(r.out.includes("AT12b: docker0 is unreadable, not one private IPv4 address"), r.out);
    assert.equal(builds(r).length, 0);
  }
});

test("AT12b fail: the probe build does not finish; a symlinked Dockerfile that builds, or a context symlink that is read, fails", () => {
  const sc = base();
  sc.build = { fails: true, dockerfileSymlinkBuilds: true, fileSymlinkRead: true };
  const r = run("b-contain", sc);
  assert.equal(r.code, 1);
  assert.ok(r.out.includes("AT12b: the build of the probe context did not finish"), r.out);
  assert.ok(r.out.includes("AT12b: a Dockerfile symlinked outside its context was built"), r.out);
  assert.ok(r.out.includes("AT12b: a context symlink to a file outside it was read"), r.out);
});

test("AT12b: no API image and no probe network leaves the build probe incomplete (exit 3), not a pass", () => {
  const sc = base();
  sc.image = "";
  delete sc.networks["devos-p-devos-probe-s4-preview"];
  delete sc.networks["devos-p-devos-probe-s4-live"];
  const r = run("b-noimg", sc);
  assert.equal(r.code, 3, r.out);
  assert.equal(builds(r).length, 0);
});

// --- Codex PR507-r1 ---------------------------------------------------------------------------------------------------
test("AT12b: the image is the pinned digest, never one found by a container label (a project service can set labels)", () => {
  const sc = base();
  sc.image = "";
  sc.labelImage = "evil/image:latest";
  const r = run("b-label", sc);
  assert.equal(r.code, 1, r.out);
  assert.ok(r.out.includes("AT10: no pinned probe image"), r.out);
  assert.equal(builds(r).length, 0);
  assert.ok(!JSON.stringify(r.calls).includes("evil/image"), "the label image is never used");
});

test("AT12b: a pin that is not a name@sha256 digest, or not on the host, is refused", () => {
  const bad = base();
  bad.image = "ghcr.io/kkarnati1980/devos-api:latest";
  assert.equal(run("b-tag", bad).code, 1);
  const missing = base();
  missing.imageMissing = true;
  const r = run("b-missing", missing);
  assert.equal(r.code, 1, r.out);
  assert.ok(r.out.includes("the pinned probe image is not on this host"), r.out);
  assert.equal(builds(r).length, 0);
});

test("AT12b: a lookup that gives no gateway fails; a probe env with no exposed port leaves the probe incomplete", () => {
  const sc = base();
  sc.networks["devos-p-devos-probe-s4-live"].gateway = "";
  const r = run("b-nogw", sc);
  assert.equal(r.code, 1, r.out);
  assert.ok(r.out.includes("AT12b devos-p-devos-probe-s4-live: no IPv4 gateway"), r.out);
  const np = base();
  for (const n of ["preview", "live"]) for (const c of Object.values(np.networks[`devos-p-devos-probe-s4-${n}`].containers)) c.ports = [];
  const r2 = run("b-noports", np);
  assert.ok(r2.out.includes("build probe: no exposed TCP port on a probe network to try"), r2.out);
});

test("AT12b: a Docker or fixture fault is never read as contained (control fails, symlink build exits 9)", () => {
  const sc = base();
  sc.build = { ctlFails: true };
  const r = run("b-ctl", sc);
  assert.equal(r.code, 1, r.out);
  assert.ok(r.out.includes("AT12b: the dockerfile containment control did not run as expected (status 1)"), r.out);
  assert.ok(r.out.includes("AT12b: the file containment control did not run as expected (status 1)"), r.out);
  const sx = base();
  sx.build = { symExit: 9 };
  const r2 = run("b-exit9", sx);
  assert.equal(r2.code, 1, r2.out);
  assert.ok(r2.out.includes("AT12b: the dockerfile symlink build was neither refused nor shown to stay inside its context (status 9)"), r2.out);
  assert.ok(r2.out.includes("AT12b: the file symlink build was neither refused nor shown to stay inside its context (status 9)"), r2.out);
  // Docker also exits 1 for a daemon fault: that is not a refusal (Codex PR507-r2).
  const si = base();
  si.build = { symInfra: true };
  const r3 = run("b-infra1", si);
  assert.equal(r3.code, 1, r3.out);
  assert.ok(r3.out.includes("AT12b: the dockerfile symlink build was neither refused nor shown to stay inside its context (status 1)"), r3.out);
  assert.ok(r3.out.includes("AT12b: the file symlink build was neither refused nor shown to stay inside its context (status 1)"), r3.out);
  // "failed to read dockerfile" with a fault reason is not a refusal (Codex PR510-r1).
  const so = base();
  so.build = { symOpenFiles: true };
  const r3b = run("b-openfiles", so);
  assert.equal(r3b.code, 1, r3b.out);
  assert.ok(r3b.out.includes("AT12b: the dockerfile symlink build was neither refused nor shown to stay inside its context (status 1)"), r3b.out);
  // PR512-r1: the bare word "symlink" is not a refusal: an exit-1 symlink error that is a fault stays a fault.
  for (const [i, msg] of ["ERROR: failed to create symlink: operation not permitted", "ERROR: failed to evaluate symlinks: unexpected EOF", "ERROR: failed to evaluate symlinks: lstat /tmp/x/outside/dockerfile: operation not permitted"].entries()) {
    const sw = base();
    sw.build = { symOpenFiles: msg };
    const rw = run("b-symword" + i, sw);
    assert.equal(rw.code, 1, rw.out);
    assert.ok(rw.out.includes("AT12b: the dockerfile symlink build was neither refused nor shown to stay inside its context (status 1)"), rw.out);
    assert.ok(rw.out.includes("AT12b: the file symlink build was neither refused nor shown to stay inside its context (status 1)"), rw.out);
  }
  // PR510-r2: a docker exit of 98 is a fault, not the out-of-time sentinel; a missing Dockerfile is no refusal for the file build.
  const s98 = base();
  s98.build = { symExit: 98 };
  const r98 = run("b-exit98", s98);
  assert.equal(r98.code, 1, r98.out);
  assert.ok(r98.out.includes("the dockerfile symlink build was neither refused nor shown to stay inside its context (status 97)"), r98.out);
  assert.ok(r98.out.includes("the file symlink build was neither refused nor shown to stay inside its context (status 97)"), r98.out);
  assert.ok(!r98.out.includes("out of time"), r98.out);
  const smd = base();
  smd.build = { symMissingDf: true };
  const rmd = run("b-missingdf", smd);
  assert.equal(rmd.code, 1, rmd.out);
  assert.ok(rmd.out.includes("AT12b: the file symlink build was neither refused nor shown to stay inside its context (status 1)"), rmd.out);
  // PR512-r7 (S4 decision 23): BuildKit's '"/leak": not found' (cache-key calculation) is the context-file refusal: the
  // builder looked for the link's target inside the context. The same wording after the RUN step started, or with a fault,
  // is not a refusal.
  const nf = base();
  nf.build = { symLeakNotFound: true };
  const rnf = run("b-leak-notfound", nf);
  assert.equal(rnf.code, 0, rnf.out);
  assert.match(rnf.out, /AT12b build probe ran and passed$/m);
  for (const v of ["reached", "infra"]) {
    const nv = base();
    nv.build = { symLeakNotFound: v };
    const rv = run("b-leak-notfound-" + v, nv);
    assert.equal(rv.code, 1, rv.out);
    assert.ok(rv.out.includes("AT12b: the file symlink build was neither refused nor shown to stay inside its context (status 1)"), rv.out);
  }
  // A symlinked file that builds without showing its steps ran is not proof either.
  const ne = base();
  ne.build = { fileNoEval: true };
  assert.ok(run("b-noeval", ne).out.includes("AT12b: the file symlink build was neither refused"));
});

test("AT12b: a failed inspection of a probe network or container fails; the builds stop when the budget is spent (Codex PR507-r2)", () => {
  const sc = base();
  sc.networks["devos-p-devos-probe-s4-live"].containers.dddddddddddd.noPorts = true;
  const r = run("b-inspfail", { ...sc, failInspectPorts: "dddddddddddd" });
  assert.equal(r.code, 1, r.out);
  assert.ok(r.out.includes("AT12b dddddddddddd on devos-p-devos-probe-s4-live: cannot read its exposed ports"), r.out);
  // S4 decision 20: a gateway, container listing or port lookup that prints a valid answer and then exits non-zero is a
  // failure line in AT10 and AT12b alike, never an address or a shorter target list.
  const pfail = run("b-partial", { ...base(), partialFail: ["gw:devos-p-devos-probe-s4-live", "ports:dddddddddddd"] });
  assert.equal(pfail.code, 1, pfail.out);
  for (const l of ["AT10 devos-p-devos-probe-s4-live: no IPv4 gateway", "AT12b devos-p-devos-probe-s4-live: no IPv4 gateway",
    "AT10 dddddddddddd on devos-p-devos-probe-s4-live: cannot read its exposed ports",
    "AT12b dddddddddddd on devos-p-devos-probe-s4-live: cannot read its exposed ports"]) assert.ok(pfail.out.split("\n").includes(l), l + "\n" + pfail.out);
  const pf2 = run("b-partial-list", { ...base(), partialFail: ["list:devos-p-devos-probe-s4-live"] });
  assert.equal(pf2.code, 1, pf2.out);
  for (const l of ["AT10 devos-p-devos-probe-s4-live: cannot list containers", "AT12b devos-p-devos-probe-s4-live: cannot list containers"]) assert.ok(pf2.out.split("\n").includes(l), l + "\n" + pf2.out);
  const tight = run("b-budget", base(), { env: { ISO_BUDGET_SECONDS: "4" } });
  assert.equal(tight.code, 1, tight.out);
  assert.ok(tight.out.includes("AT12b: out of time"), tight.out);
  assert.equal(builds(tight).length, 0);
});

test("AT12b (S4 decisions 14-16): a failed fixture write, a deleted outside file, a stalled inspection and a failed image removal each fail", () => {
  // r3 finding 1: the outside files are written once and read back (a broken read-back makes every write fail); a failed write is a failure line, not "contained".
  const w = run("b-cat", base(), { breakTools: ["grep"] });
  assert.equal(w.code, 1, w.out);
  assert.ok(w.out.includes("AT12b: could not write"), w.out);
  // r3 finding 1: a dangling symlink (outside file gone before the symlink build) fails, never reads as refused.
  const sc = base();
  sc.build = { deleteOutside: true };
  const g = run("b-gone", sc);
  assert.equal(g.code, 1, g.out);
  assert.ok(g.out.includes("AT12b: the dockerfile symlink fixture points at nothing"), g.out);
  // r3 finding 2: stalled inspections end the check by the budget with its own summary.
  const t0 = Date.now();
  const st = run("b-stall", { ...base(), stallFrom: 3 }, { env: { ISO_BUDGET_SECONDS: "10" } });
  assert.equal(st.code, 1, st.out);
  assert.ok(st.out.includes("AT12b: out of time"), st.out);
  assert.ok(st.out.includes("fail: "), st.out);
  assert.ok(Date.now() - t0 < 25_000);
  assert.equal(builds(st).length, 0);
  // PR510-r3 review (time budget outside AT12b): AT10's port inspections stall from the first call; the one deadline cuts
  // the lookups short, the check still ends by itself with its summary, and nothing reads as a pass.
  const t1 = Date.now();
  const s10 = run("b-stall-at10", { ...base(), stallFrom: 0 }, { env: { ISO_BUDGET_SECONDS: "6" } });
  assert.notEqual(s10.code, 0, s10.out);
  assert.ok(/fail: |incomplete/.test(s10.out), s10.out);
  assert.ok(Date.now() - t1 < 40_000);
  // S4 decision 20 (Codex PR510-r3): the lookup rule is structural. `ip` runs only inside iface_ipv4, `timeout` only inside
  // look, step and the AT10 probe run, docker only through look, step or that run; no lookup feeds a pipeline or a for-list.
  const code = fs.readFileSync(CHECK, "utf8").split("\n").map((l) => l.replace(/^\s*#.*$/, "").replace(/\s#\s.*$/, ""));
  const where = (re) => code.flatMap((l, i) => (re.test(l) ? [i] : []));
  const fnBody = (name) => { const s = code.findIndex((l) => l.startsWith(name + "() {")); const e = code.findIndex((l, i) => i > s && l === "}"); return [s, e]; };
  const inFn = (i, name) => { const [s, e] = fnBody(name); return i > s && i < e; };
  const isRun = (i) => /out="\$\(TMO "\$rt" docker run /.test(code[i]);
  assert.deepEqual(where(/(^|[\s;(])ip\s/).filter((i) => !inFn(i, "iface_ipv4")), [], "ip only in iface_ipv4");
  assert.deepEqual(where(/(^|[\s;(])TMO\s/).filter((i) => !inFn(i, "look") && !inFn(i, "step") && !isRun(i)), [], "TMO only in look, step and the AT10 run");
  // PR512-r4-2 (S4 decision 21): the one place that calls `timeout` gives it a kill-after.
  assert.deepEqual(where(/(^|[\s;(])timeout\s/).map((i) => code[i].trim()), ['TMO() { timeout -k 2 "$@"; }'], "timeout only inside TMO, with -k");
  assert.deepEqual(where(/(^|[\s;(])docker\s/).filter((i) => !inFn(i, "step") && !isRun(i) && !/^\s*(if )?(look \w+ "\$EX" docker |command -v docker )/.test(code[i])), [], "docker only via look, step or the AT10 run");
  // PR512-r5 (S4 decision 22): nothing is ever pulled. The one `docker run` carries --pull=never and the one `docker build` carries --pull=false.
  assert.deepEqual(where(/docker run /).filter((i) => !/docker run --pull=never /.test(code[i])), [], "every docker run carries --pull=never");
  assert.ok(where(/docker run /).length >= 1, "the AT10 run exists");
  assert.deepEqual(where(/step "\$BUILD_S" build /).filter((i) => !/ --pull=false /.test(code[i])), [], "every docker build carries --pull=false");
  assert.deepEqual(where(/\$\(\s*(look|step|iface_ipv4|d)\s/), [], "a lookup is never a command substitution");
  assert.deepEqual(where(/^\s*(if )?(look|iface_ipv4)\s.*(?<!\|)\|(?!\|)/), [], "a lookup never feeds a pipeline");
  assert.deepEqual(where(/for \w+ in \$\(/), [], "no for-list over a command's output");
  assert.deepEqual(where(/\|\s*grep\b/), [], "build output is matched with here-strings, never printf | grep -q under pipefail");
  // PR512-r6 (S4 decision 22): the pinned base is inspected again before every build; if it vanished after the pin check, no build runs.
  const gone = run("b-vanished", { ...base(), imageGoneAfter: 1 });
  assert.equal(gone.code, 1, gone.out);
  assert.ok(gone.out.includes("gone before build"), gone.out);
  assert.equal(builds(gone).length, 0, "no build runs once the pinned image is gone");
  // r3 finding 3: a probe image that cannot be removed fails the check.
  const rm = run("b-rm", { ...base(), rmFails: true });
  assert.equal(rm.code, 1, rm.out);
  assert.ok(rm.out.includes("was not removed"), rm.out);
});

test("AT10/AT12b (S4 decision 21, PR512-r4): the check pins the host daemon and ignores the caller's Docker and Buildx settings; a command that ignores SIGTERM is killed", () => {
  const callerEnv = { DOCKER_HOST: "tcp://203.0.113.9:2375", DOCKER_CONTEXT: "remote", BUILDX_BUILDER: "other", BUILDKIT_HOST: "tcp://203.0.113.9:1234", DOCKER_CONFIG: "/nonexistent" };
  const e = run("b-env", { ...base(), recordEnv: true }, { env: callerEnv });
  assert.equal(e.code, 0, e.out);
  const seen = fs.readFileSync(path.join(tmp, "b-env", "log.env"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.ok(seen.length > 5, "every docker call is recorded");
  for (const v of seen) assert.deepEqual(v, ["unix:///var/run/docker.sock", null, null, null, null]);
  // A docker call that ignores SIGTERM: without a kill-after, `timeout` waits for it (here 40 s); with it, the check ends by its budget.
  const t0 = Date.now();
  const k = run("b-ignore-term", { ...base(), stallFrom: 0, ignoreTerm: true }, { env: { ISO_BUDGET_SECONDS: "6" } });
  assert.notEqual(k.code, 0, k.out);
  assert.ok(/fail: |incomplete/.test(k.out), k.out);
  assert.ok(Date.now() - t0 < 25_000, "the check ended by its own deadline");
});
