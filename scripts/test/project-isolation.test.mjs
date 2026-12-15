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
const out = (s) => { process.stdout.write(s + "\n"); process.exit(0); };
const fmt = a[a.indexOf("--format") + 1] || "";
const last = a[a.length - 1];
if (a[0] === "network" && a[1] === "ls") out(Object.keys(sc.networks).join("\n"));
if (a[0] === "network" && a[1] === "inspect") {
  const n = sc.networks[last]; if (!n) process.exit(1);
  if (fmt.includes("bridge.name")) out(n.bridge || "");
  if (fmt.includes("$id") && fmt.includes("IPv4Address")) out(Object.entries(n.containers || {}).map(([id, c]) => id + "=" + c.ip + "/24").join(" "));
  if (fmt.includes("$id")) out(Object.keys(n.containers || {}).join(" "));
  if (fmt.includes("Gateway")) out(n.gateway || "");
  if (fmt.includes("IPv4Address")) out(Object.values(n.containers || {}).map((c) => c.ip + "/24").join(" "));
}
if (a[0] === "inspect" && fmt.includes("NetworkSettings")) {
  if ((sc.apiInspectFails || []).includes(last)) process.exit(1);
  const ns = Object.entries(sc.networks).filter(([, n]) => Object.keys(n.containers || {}).includes(last)).map(([k]) => k);
  out((sc.apiNets || {})[last] || (ns.length ? ns.join(" ") : "bridge"));
}
if (a[0] === "inspect" && fmt.includes("ExposedPorts")) { const c = Object.values(sc.networks).flatMap((n) => Object.entries(n.containers || {})).find(([id]) => id === last); if (!c) process.exit(1); out((c[1].ports || []).join(" ")); }
if (a[0] === "inspect") { const c = Object.values(sc.networks).flatMap((n) => Object.entries(n.containers || {})).find(([id]) => id === last); if (!c) process.exit(1); out(c[1].limits); }
if (a[0] === "ps") out([...(sc.image ? ["eeeeeeeeeeee " + sc.image] : []), ...(sc.apiLabelled || [])].join("\n"));
if (a[0] === "image") out("");
if (a[0] === "build") {
  const ctx = a[a.length - 1];
  fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ build: { ctx: ctx.split("/").pop() } }) + "\n");
  const df = ctx + "/Dockerfile";
  if (fs.lstatSync(df).isSymbolicLink()) { if (sc.symlinkEscapes) out("#4 0.1 SYMLINK-ESCAPED-" + (fs.readFileSync(df, "utf8").match(/SYMLINK-ESCAPED-(\S+)/) || [])[1]); if (sc.symlinkSilent) process.exit(sc.symlinkSilent); process.stderr.write("ERROR: failed to read dockerfile\n"); process.exit(1); }
  if (sc.buildFails) process.exit(1);
  const run = fs.readFileSync(df, "utf8").split("\n").find((l) => l.startsWith("RUN node /probe.js "));
  const [url, ...targets] = run.split(" ").slice(3);
  fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ buildRun: { url, targets, probeJs: fs.existsSync(ctx + "/probe.js") } }) + "\n");
  const lines = targets.filter((t) => !(sc.buildDrop || []).includes(t)).map((t) => "#6 0.5 " + t + " " + ((sc.buildOutcomes || {})[t] || "timeout"));
  lines.push("#6 3.5 egress " + (sc.buildEgress || "status-200"));
  out(lines.join("\n"));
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
  image: "ghcr.io/kkarnati1980/devos-api:abc123",
  networks: {
    bridge: { bridge: "docker0", containers: { aaaaaaaaaaaa: { ip: "172.17.0.2", limits: "0 0 0 null" } } },
    "devos-p-shop-live": { bridge: "devos-p3", gateway: "10.208.3.1", containers: { bbbbbbbbbbbb: { ip: "10.208.3.2", limits: OK_LIMITS } } },
    "devos-p-devos-probe-s4-preview": { bridge: "devos-p7", gateway: "10.208.7.1", containers: { cccccccccccc: { ip: "10.208.7.2", limits: OK_LIMITS, ports: ["5432/tcp"] } } },
    "devos-p-devos-probe-s4-live": { bridge: "devos-p8", gateway: "10.208.8.1", containers: { dddddddddddd: { ip: "10.208.8.2", limits: OK_LIMITS, ports: ["3306/tcp", "33060/tcp", "53/udp"] }, ffffffffffff: { ip: "10.208.8.3", limits: OK_LIMITS, ports: ["3000/tcp"] } } },
  },
});

function run(name, scenario, { rules = "", noDocker = false, noTailscale = false, docker0 = "172.17.0.1/16", noLn = false, env = {} } = {}) {
  const dir = path.join(tmp, name);
  const bin = path.join(dir, "bin");
  fs.mkdirSync(path.join(dir, "devos/isolation"), { recursive: true });
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(dir, "devos/isolation/installed.rules"), rules);
  fs.writeFileSync(path.join(dir, "scenario.json"), JSON.stringify(scenario));
  fs.writeFileSync(path.join(dir, "log"), "");
  if (!noDocker) fs.writeFileSync(path.join(bin, "docker"), FAKE, { mode: 0o755 });
  const ipScript = `#!/usr/bin/env bash
case "$*" in
  *docker0*) ${docker0 ? `echo '3: docker0    inet ${docker0} brd 172.17.255.255 scope global docker0'` : "exit 1"} ;;
  *tailscale0*) ${noTailscale ? "exit 1" : "echo '5: tailscale0    inet 100.101.102.103/32 scope global tailscale0'"} ;;
  *) exit 1 ;;
esac
`;
  fs.writeFileSync(path.join(bin, "ip"), ipScript, { mode: 0o755 });
  for (const t of ["timeout", "bash", "node", "sed", "head", "tr", "grep", "mktemp", "rm", "ln", "mkdir"].filter((t) => !(noLn && t === "ln"))) {
    // `rm` may be a shell shim on a developer box; prefer the real binary.
    const real = (t === "rm" && fs.existsSync("/usr/bin/rm")) ? "/usr/bin/rm" : spawnSync("bash", ["-c", `command -v ${t}`], { encoding: "utf8" }).stdout.trim();
    fs.symlinkSync(real, path.join(bin, t));
  }
  const r = spawnSync("/bin/bash", [CHECK], { encoding: "utf8", timeout: 60_000, env: { ...env, PATH: bin, DEVOS_DIR: path.join(dir, "devos"), FAKE_SCENARIO: path.join(dir, "scenario.json"), FAKE_LOG: path.join(dir, "log") } });
  const calls = fs.readFileSync(path.join(dir, "log"), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
  return { code: r.status, out: (r.stdout + r.stderr).trim(), calls };
}

test("pass: AT11 on every devos-p container (not docker0); AT10 from each probe network with the floor and every target", () => {
  const r = run("pass", base());
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /^note: AT10's declared-egress half is not yet testable/m);
  assert.match(r.out, /^ok: AT11 passed on 4 container\(s\); AT10 passed on 2 probe network\(s\)$/m);
  const limitsOf = r.calls.filter((c) => Array.isArray(c) && c[0] === "inspect" && c.join(" ").includes("NanoCpus")).map((c) => c.at(-1)).sort();
  assert.deepEqual([...new Set(limitsOf)], ["bbbbbbbbbbbb", "cccccccccccc", "dddddddddddd", "ffffffffffff"], "docker0's container is not a project container (no AT11 limits read)");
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
  assert.deepEqual([s.code, s.out], [3, "note: AT12 (build bridge) passed\nskipped: AT11 passed on 1 container(s); no devos-probe-s4 network, so AT10 did not run"]);
  assert.ok(!s.calls.some((c) => Array.isArray(c) && c[0] === "run"));
});

test("fail: no API image to probe with, or the probe container does not run; skipped without docker", () => {
  const sc = base();
  sc.image = "";
  const r = run("noimg", sc);
  assert.equal(r.code, 1);
  assert.ok(r.out.includes("AT10: no running DevOS API image to probe with"), r.out);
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
  assert.match(r.out, /^skipped: incomplete \(devos-p-devos-probe-s4-live: no exposed TCP port in the other probe env to try\)/m);
  assert.ok(!r.calls.some((c) => Array.isArray(c) && c[0] === "run" && c.includes("devos-p-devos-probe-s4-preview")));
});

test("declared egress passes with status-200 (no raw 1.1.1.1 target, no note); a target missing from the output fails", () => {
  const sc = base();
  sc.egress = { "devos-p-devos-probe-s4-live": "status-200" };
  const r = run("declared", sc, { rules: '-A DEVOS-ISO-FWD -s 10.208.8.0/24 -m comment --comment "devos-probe-s4/live egress" -j RETURN\n' });
  assert.equal(r.code, 0, r.out);
  assert.ok(!r.out.includes("declared-egress half"), r.out);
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

// --- S4-c1b (DEVOS-130): AT12, the build bridge probed from a `docker build` RUN step ---------------------------
const BUILD_TARGETS = ["172.17.0.1:22", "172.17.0.1:8000", "172.17.0.1:6001", "172.17.0.1:6002", "172.17.0.1:3001", "172.17.0.1:3000", "169.254.169.254:80", "10.0.0.1:80", "100.101.102.103:443"];
const noProbeNets = () => { const sc = base(); delete sc.networks["devos-p-devos-probe-s4-preview"]; delete sc.networks["devos-p-devos-probe-s4-live"]; return sc; };
const buildRun = (r) => r.calls.find((c) => c.buildRun)?.buildRun;

test("AT12 pass: the RUN step probes the gateway, metadata, private, and tailnet targets (docker0 peers are not probed); the build is local; the probe image is removed", () => {
  const sc = noProbeNets();
  sc.networks.bridge.containers.aaaaaaaaaaaa.ports = ["8080/tcp"];
  const r = run("at12pass", sc);
  assert.equal(r.code, 3, r.out);
  assert.match(r.out, /^note: AT12 \(build bridge\) passed$/m);
  const b = buildRun(r);
  assert.deepEqual(b.targets, BUILD_TARGETS);
  assert.equal(b.url, "https://api.github.com/zen");
  assert.equal(b.probeJs, true);
  const builds = r.calls.filter((c) => Array.isArray(c) && c[0] === "build");
  assert.equal(builds.length, 2, "the probe build and the symlink build");
  for (const c of builds) { assert.ok(c.includes("--pull=false"), "nothing is pulled"); assert.ok(c.includes("--no-cache")); }
  const removed = r.calls.filter((c) => Array.isArray(c) && c[0] === "image" && c[1] === "rm").map((c) => c.at(-1));
  assert.equal(removed.length, 2, "both throwaway images are removed");
  assert.ok(removed.every((t) => t.startsWith("devos-probe-s4-build:")), removed.join());
});

test("AT12 fail: an open or refused target, a blocked public egress, or a target missing from the build output", () => {
  const sc = noProbeNets();
  sc.buildOutcomes = { "172.17.0.1:8000": "open", "10.0.0.1:80": "refused", "169.254.169.254:80": "unreachable" };
  sc.buildEgress = "blocked";
  sc.buildDrop = ["172.17.0.1:22"];
  const r = run("at12fail", sc);
  assert.equal(r.code, 1);
  const lines = r.out.split("\n");
  for (const want of ["AT12 build -> 172.17.0.1:8000 open", "AT12 build -> 10.0.0.1:80 refused", "AT12 build: public egress gave blocked", "AT12 172.17.0.1:22 not probed"]) assert.ok(lines.includes(want), `${want}\n${r.out}`);
  assert.ok(!r.out.includes("169.254.169.254:80 unreachable"), "unreachable counts as blocked");
  assert.match(r.out, /AT12 ran$/m);
});

test("AT12 fail: docker0 is not 172.17.0.1/16 (S4 decision 6), or missing; the build does not run", () => {
  for (const [name, docker0] of [["d0other", "172.18.0.1/16"], ["d0mask", "172.17.0.1/24"], ["d0none", ""]]) {
    const r = run(name, noProbeNets(), { docker0 });
    assert.equal(r.code, 1, r.out);
    assert.ok(r.out.includes(`AT12 docker0 is ${docker0 || "missing"}, not 172.17.0.1/16`), r.out);
    assert.ok(!r.calls.some((c) => Array.isArray(c) && c[0] === "build"), "no build on a bridge the rules do not cover");
  }
});

test("AT12 fail: the probe build does not run; a symlinked Dockerfile outside the context that gets built fails", () => {
  const sc = noProbeNets();
  sc.buildFails = true;
  const r = run("at12nobuild", sc);
  assert.equal(r.code, 1);
  assert.ok(r.out.includes("AT12: the build probe did not run"), r.out);
  const sc2 = noProbeNets();
  sc2.symlinkEscapes = true;
  const r2 = run("at12symlink", sc2);
  assert.equal(r2.code, 1);
  assert.ok(r2.out.includes("AT12 a symlinked Dockerfile outside the context was built"), r2.out);
});

test("AT12 incomplete: no running API image to build from, or no tailscale0, is exit 3, never a pass", () => {
  const sc = noProbeNets();
  sc.image = "";
  const r = run("at12noimg", sc);
  assert.equal(r.code, 3, r.out);
  assert.ok(r.out.includes("AT12: no running DevOS API image to build from"), r.out);
  assert.ok(!r.calls.some((c) => Array.isArray(c) && c[0] === "build"));
  const r2 = run("at12nots", noProbeNets(), { noTailscale: true });
  assert.equal(r2.code, 3, r2.out);
  assert.ok(r2.out.includes("AT12: no tailscale0 IPv4"), r2.out);
  assert.ok(!buildRun(r2).targets.some((t) => t.endsWith(":443")), "no tailnet target without an address");
});

// Codex PR504-r1: the base image, the "passed" note, the symlink fixture, the cleanup and the time budget.
test("AT12 base image: an api-labelled container on a project network is never trusted; more than one trusted candidate is incomplete", () => {
  const sc = noProbeNets();
  sc.image = "";
  sc.apiLabelled = ["bbbbbbbbbbbb attacker/evil:latest"]; // bbbbbbbbbbbb is on devos-p-shop-live (a project bridge)
  const r = run("at12evil", sc);
  assert.equal(r.code, 3, r.out);
  assert.ok(r.out.includes("AT12: no running DevOS API image to build from"), r.out);
  assert.ok(!r.calls.some((c) => Array.isArray(c) && c[0] === "build"), "the project's image is never built from");
  const sc2 = noProbeNets();
  sc2.apiLabelled = ["999999999999 other/api:1"]; // a second one outside every project network
  const r2 = run("at12two", sc2);
  assert.equal(r2.code, 3, r2.out);
  assert.match(r2.out, /AT12: the DevOS API container is not proven \(2 proven, 0 unproven, listing gap 0\)/);
  assert.ok(!r2.calls.some((c) => Array.isArray(c) && c[0] === "build"));
  const sc3 = noProbeNets();
  sc3.apiLabelled = ["bbbbbbbbbbbb attacker/evil:latest"];
  const r3 = run("at12mixed", sc3);
  assert.equal(r3.code, 3, r3.out);
  const b = r3.calls.find((c) => Array.isArray(c) && c[0] === "build");
  assert.ok(b, "the trusted container's image is still built from");
  assert.ok(!JSON.stringify(r3.calls).includes("attacker/evil"), "the project's image appears nowhere");
});

test("AT12 without tailscale0 never prints the passed note", () => {
  const r = run("at12nonote", noProbeNets(), { noTailscale: true });
  assert.equal(r.code, 3, r.out);
  assert.ok(!r.out.includes("AT12 (build bridge) passed"), r.out);
  assert.ok(r.out.includes("AT12: no tailscale0 IPv4"), r.out);
});

test("AT12 fail: a symlink fixture that cannot be made is a failure, not a pass", () => {
  const r = run("at12nofix", noProbeNets(), { noLn: true });
  assert.equal(r.code, 1, r.out);
  assert.ok(r.out.includes("AT12: cannot set up the symlink fixture"), r.out);
  assert.ok(!r.out.includes("AT12 (build bridge) passed"), r.out);
  assert.equal(r.calls.filter((c) => Array.isArray(c) && c[0] === "build").length, 1, "the symlink build never ran");
});

test("AT12 cleanup: both throwaway images are removed on every path, also when the probe build fails", () => {
  const sc = noProbeNets();
  sc.buildFails = true;
  const r = run("at12clean", sc);
  const removed = r.calls.filter((c) => Array.isArray(c) && c[0] === "image" && c[1] === "rm").map((c) => c.at(-1));
  assert.equal(removed.length, 2, removed.join());
  assert.ok(removed.some((t) => t.endsWith("-sym")) && removed.some((t) => !t.endsWith("-sym")));
});

test("AT12 time budget: with no time left no build runs and the check is incomplete (exit 3), never a pass", () => {
  const r = run("at12time", noProbeNets(), { env: { ISO_TOTAL_SECONDS: "5" } });
  assert.equal(r.code, 3, r.out);
  assert.ok(r.out.includes("AT12: out of time for the build probe"), r.out);
  assert.ok(!r.calls.some((c) => Array.isArray(c) && c[0] === "build"));
});

// Codex PR504-r2: positive identity, ambiguity is exit 3 also with probe networks, the symlink build must be evaluated.
test("AT12/AT10 identity is proven from the candidate's own networks: an unreadable or unknown-network candidate, or a listing gap, is incomplete (exit 3), never built from", () => {
  const sc = noProbeNets();
  sc.image = "";
  sc.apiLabelled = ["777777777777 started/late:1"]; // not in the AT11 snapshot, its inspect fails
  sc.apiInspectFails = ["777777777777"];
  const r = run("at12unread", sc);
  assert.equal(r.code, 3, r.out);
  assert.match(r.out, /AT12: the DevOS API container is not proven/);
  assert.ok(!r.calls.some((c) => Array.isArray(c) && c[0] === "build"));
  const sc2 = noProbeNets();
  sc2.image = "";
  sc2.apiLabelled = ["888888888888 started/late:2"];
  sc2.apiNets = { "888888888888": "devos-p-shop-live" }; // a project network the snapshot missed
  const r2 = run("at12latep", sc2);
  assert.equal(r2.code, 3, r2.out);
  assert.ok(!r2.calls.some((c) => Array.isArray(c) && c[0] === "build"), "a project container that appeared after the snapshot is never built from");
  const sc3 = noProbeNets();
  sc3.apiNets = { eeeeeeeeeeee: "no-such-network" };
  assert.equal(run("at12unknownnet", sc3).code, 3);
});

test("two trusted-looking API containers with probe networks present: AT10 and AT12 are exit 3, not a failure", () => {
  const sc = base();
  sc.apiLabelled = ["999999999999 other/api:1"];
  const r = run("ambig-probe", sc);
  assert.equal(r.code, 3, r.out);
  assert.ok(!r.out.includes("fail:"), r.out);
  assert.ok(!r.calls.some((c) => Array.isArray(c) && (c[0] === "build" || c[0] === "run")), "nothing runs from an unproven image");
});

test("AT12: a symlink build that never ran (no output, or a signal-like exit) is incomplete, not a pass", () => {
  const sc = noProbeNets();
  sc.symlinkSilent = 124;
  const r = run("at12symsilent", sc);
  assert.equal(r.code, 3, r.out);
  assert.match(r.out, /AT12: the symlink build was not evaluated \(exit 124\)/);
  assert.ok(!r.out.includes("AT12 (build bridge) passed"), r.out);
});
