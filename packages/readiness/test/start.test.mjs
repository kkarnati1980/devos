// S6-c2-b-3a acceptance tests AT22 and AT23 (docs/modules/S6.md): the scan service's start with the real Docker, and the
// proof of the build's network against a real iptables, in a network namespace of its own.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { install } from "../../../scripts/security/install-gitleaks.mjs";
import { project, root } from "./project.mjs";
import { bridgeGuarded, groupLimited, SLICE } from "../dist/host-proof.js";
import { askScans } from "../dist/scan-request.js";
import { githubRemote, readSecret } from "@devos/sandbox";
import { parseScanConfig, startScanService } from "../dist/start.js";

const house = fileURLToPath(new URL("../../..", import.meta.url));
const here = fileURLToPath(new URL(".", import.meta.url));
const asRoot = process.getuid() === 0 ? "" : "sudo -n ";
let gitleaks;
const open = [];
before(async () => { gitleaks = await install(); });
after(() => { for (const s of open) s.close(); });

let n = 0;
function program(body) {
  const file = join(root, `start-tool${n += 1}`);
  writeFileSync(file, `#!/bin/sh\n${body}\n`);
  chmodSync(file, 0o755);
  return file;
}

// ---- AT23: the proofs ----
const FWD = "DEVOS-ISO-FWD", IN = "DEVOS-ISO-IN", NET = "172.17.0.0/16";
/** As isolation-apply.sh v1.6.0 (DEVOS-130) writes them, with the pool rules that follow. */
const RULES = [
  `-A FORWARD -j ${FWD}`, `-A INPUT -j ${IN}`,
  `-A ${FWD} -s ${NET} -m conntrack --ctstate RELATED,ESTABLISHED -j RETURN`, `-A ${FWD} -s ${NET} -d ${NET} -j RETURN`,
  ...["100.64.0.0/10", "169.254.0.0/16", "127.0.0.0/8", "0.0.0.0/8", "224.0.0.0/4", "240.0.0.0/4"].map((c) => `-A ${FWD} -s ${NET} -d ${c} -j DROP`),
  `-A ${FWD} -s ${NET} -p udp --dport 53 -j RETURN`, `-A ${FWD} -s ${NET} -p tcp --dport 53 -j RETURN`,
  ...["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16"].map((c) => `-A ${FWD} -s ${NET} -d ${c} -j DROP`),
  `-A ${IN} -s ${NET} -m conntrack --ctstate RELATED,ESTABLISHED -j RETURN`,
  `-A ${IN} -s ${NET} -d 172.17.0.1 -p udp --dport 53 -j ACCEPT`, `-A ${IN} -s ${NET} -d 172.17.0.1 -p tcp --dport 53 -j ACCEPT`, `-A ${IN} -s ${NET} -j DROP`,
];
const POOL = [`-A ${FWD} ! -s 10.208.0.0/14 -j RETURN`, `-A ${FWD} -j DROP`, `-A ${IN} ! -s 10.208.0.0/14 -j RETURN`, `-A ${IN} -j DROP`];
/** The real program over a kernel table that holds `rules` and nothing else. */
function tables(rules) {
  const file = join(root, `rules${n += 1}`);
  writeFileSync(file, `*filter\n:${FWD} - [0:0]\n:${IN} - [0:0]\n${rules.join("\n")}\nCOMMIT\n`);
  return [program(`exec ${asRoot}unshare --net -- sh -c 'iptables-restore < "$0" && exec iptables "$@"' ${file} "$@"`)];
}
const bridge = (text) => program(`echo '${text}'`);
const BRIDGE = '[{"Subnet":"172.17.0.0/16","Gateway":"172.17.0.1"}] bridge false';

test("AT23: the build's network is guarded only while DEVOS-130's rules are in the kernel and decide first", async () => {
  const docker = bridge(BRIDGE), all = tables([...RULES, ...POOL]);
  // A wrong form here would make each case below pass for nothing.
  assert.equal(await bridgeGuarded({ docker, iptables: all }), true);
  for (const r of RULES) assert.equal(await bridgeGuarded({ docker, iptables: tables([...RULES.filter((x) => x !== r), ...POOL]) }), false, `without ${r}`);
  for (const first of [`-A FORWARD -o tailscale0 -j ACCEPT`, `-A INPUT -p tcp --dport 8000 -j ACCEPT`, `-A ${FWD} -d 10.0.0.5 -j RETURN`, `-A ${IN} -p tcp --dport 22 -j ACCEPT`]) {
    assert.equal(await bridgeGuarded({ docker, iptables: tables([first, ...RULES, ...POOL]) }), false, `after ${first}`);
    assert.equal(await bridgeGuarded({ docker, iptables: tables([...RULES, first, ...POOL]) }), true, `before ${first}`);
  }
  assert.equal(await bridgeGuarded({ docker, iptables: [program("exit 1")] }), false);
  // The rules name one network: a bridge elsewhere, or one with IPv6, is not held by them.
  for (const b of [BRIDGE.replace("172.17.0.0/16", "172.18.0.0/16"), BRIDGE.replace("0.1", "0.2"), BRIDGE.replace("false", "true"), BRIDGE.replace("}]", '},{"Subnet":"192.168.9.0/24"}]'), "null bridge false", ""]) {
    assert.equal(await bridgeGuarded({ docker: bridge(b), iptables: all }), false, b);
  }
  assert.equal(await bridgeGuarded({ docker: program(`echo '${BRIDGE}'; exit 1`), iptables: all }), false);
});

test("AT23: the real Docker says its bridge in the form that the proof reads", async () => {
  const said = execFileSync("docker", ["network", "inspect", "--format", "{{json .IPAM.Config}} {{.Driver}} {{.EnableIPv6}}", "bridge"], { encoding: "utf8" }).trim();
  assert.match(said, /^\[\{"Subnet":"[\d./]+"(,"IPRange":"[^"]*")?,"Gateway":"[\d.]+"\}\] bridge (true|false)$/);
});

test("AT23: the build's control group counts only with every limit, under systemd", async () => {
  const docker = program("echo systemd 2");
  const group = (files) => {
    const cgroups = mkdtempSync(join(root, "cgroups-"));
    if (files === null) return cgroups;
    mkdirSync(join(cgroups, SLICE));
    for (const [f, text] of Object.entries({ "memory.max": "4294967296\n", "memory.swap.max": "0\n", "cpu.max": "200000 100000\n", "pids.max": "2048\n", ...files })) if (text !== null) writeFileSync(join(cgroups, SLICE, f), text);
    return cgroups;
  };
  assert.equal(await groupLimited({ docker, cgroups: group({}) }), true);
  for (const f of [{ "memory.max": "max\n" }, { "memory.max": "4294971392\n" }, { "memory.swap.max": "max\n" }, { "memory.swap.max": "4096\n" }, { "cpu.max": "max 100000\n" }, { "cpu.max": "300000 100000\n" }, { "cpu.max": "\n" }, { "pids.max": "max\n" }, { "pids.max": "2049\n" }, { "pids.max": "\n" }]) {
    assert.equal(await groupLimited({ docker, cgroups: group(f) }), false, JSON.stringify(f));
  }
  for (const f of ["memory.max", "memory.swap.max", "cpu.max", "pids.max"]) await assert.rejects(groupLimited({ docker, cgroups: group({ [f]: null }) }), undefined, f);
  await assert.rejects(groupLimited({ docker, cgroups: group(null) }));
  for (const other of ["cgroupfs 2", "systemd 1", ""]) assert.equal(await groupLimited({ docker: program(`echo ${other}`), cgroups: group({}) }), false);
});

// ---- AT22: the start ----
const TOKEN = `ghs_${"a1".repeat(15)}`;
/**
 * The real Docker, but the images that are swept have a label of this test's own: other tests build scan images meanwhile.
 * The bridge is not this machine's, so the guard is never proved here and no test builds anything.
 */
const LABEL = `devos.scan-start-${process.pid}`;
const DOCKER = () => program(`[ "$1 $2" = "network inspect" ] && exit 1
[ "$1 $2" = "image inspect" ] && { shift 2; exec docker image inspect "$1" "$(echo "$2" | sed s/devos.scan/${LABEL}/)" "$3"; }
for a; do shift; [ "$a" = label=devos.scan ] && a=label=${LABEL}; set -- "$@" "$a"; done
exec docker "$@"`);
function host(more = {}) {
  const dir = mkdtempSync(join(root, "host-")), own = join(dir, "own"), tokenFile = join(dir, "token"), config = join(dir, "config.json");
  mkdirSync(join(dir, "api"), { mode: 0o700 });
  writeFileSync(tokenFile, `${TOKEN}\n`, { mode: 0o600 });
  writeFileSync(config, JSON.stringify({ socket: join(dir, "api", "socket", "scan.sock"), root: own, user: { uid: process.getuid() || 65534, gid: process.getgid() || 65534 }, github: { owner: "kk", tokenFile }, ...more }));
  return { dir, own, tokenFile, config, socket: join(dir, "api", "socket", "scan.sock") };
}
/** Starts it as the unit does, with `TMPDIR` as its own folder. */
async function start(h, { paths = {}, env = h.own, ...over } = {}) {
  const log = [], had = process.env.TMPDIR;
  process.env.TMPDIR = env;
  try {
    const server = await startScanService({ config: h.config, house, gitleaks, ...paths }, (l) => log.push(l), { docker: DOCKER(), iptables: ["/bin/false"], offline: [program('exec "$@"')], free: 1, unprivileged: true, ...over });
    open.push(server);
    return { server, log };
  } finally { if (had === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = had; }
}

test("AT22: the service starts whole: it clears what an earlier one left, listens on its socket and scans; a build waits for its guard", async () => {
  const h = host(), p = project();
  mkdirSync(join(h.own, "s6-job-old"), { recursive: true });
  chmodSync(h.own, 0o755);
  mkdirSync(join(h.dir, "api", "socket", ".sandboxd-bind-old"), { recursive: true });
  writeFileSync(h.socket, "left by a killed service");
  const image = (label, ...tag) => {
    const context = mkdtempSync(join(root, "left-"));
    writeFileSync(join(context, "Dockerfile"), `FROM scratch\nLABEL ${LABEL}=${label}\nCOPY Dockerfile /\n`);
    return execFileSync("docker", ["build", "-q", ...tag, context], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  };
  // One that a killed service left, and two of an app that uses the same label.
  const left = image(randomUUID()), theirs = [image("mine"), image(randomUUID(), "-t", `${LABEL}:kept`)];
  after(() => execFileSync("docker", ["image", "rm", "-f", ...theirs], { stdio: "ignore" }));
  const listed = () => execFileSync("docker", ["images", "-aq", "--no-trunc", "--filter", `label=${LABEL}`], { encoding: "utf8" }).split("\n").filter(Boolean).sort();
  assert.deepEqual(listed(), [left, ...theirs].sort());

  const { log } = await start(h, { service: { remoteOf: async () => ({ url: p.repo }), clone: { protocols: "file" }, programs: { offline: [program('exec "$@"')] } } });
  assert.deepEqual(log, [{ event: "scan-listening" }]);
  assert.deepEqual(listed(), [...theirs].sort());
  assert.equal(existsSync(join(h.own, "s6-job-old")), false);
  assert.equal(existsSync(join(h.dir, "api", "socket", ".sandboxd-bind-old")), false);
  assert.deepEqual([h.own, join(h.dir, "api", "socket"), h.socket].map((f) => statSync(f).mode & 0o777), [0o710, 0o755, 0o666]);

  const ask = async (id) => {
    const req = { project: "shop", sha: p.sha, since: null, checks: [{ id, module: "FLOOR", how: "auto" }], env: [], approved: [] };
    for (;;) {
      const a = await askScans(h.socket, req);
      if (a.state !== "running") return a;
      await new Promise((r) => setTimeout(r, 100));
    }
  };
  const a = await ask("F1-1");
  assert.deepEqual([a.state, a.results?.map((r) => [r.check, r.ok])], ["done", [["F1-1", true]]]);
  assert.deepEqual(await ask("F1-2"), { state: "outage", cause: "build" });
  assert.deepEqual(log.filter((l) => l.event === "scan-build-not-guarded"), [{ event: "scan-build-not-guarded", network: false, limits: false }]);
  const why = (l) => l.filter((x) => x.event === "scan-job" && x.state === "outage").map((x) => x.why);
  assert.deepEqual(why(log), ["the guard of the build's network is not proved"]);
  assert.doesNotMatch(JSON.stringify(log), new RegExp(TOKEN));
});

test("AT22: a build needs both proofs; each alone is an outage, and with both the build starts in the limited group", async () => {
  const p = project(), cgroups = mkdtempSync(join(root, "cgroups-"));
  mkdirSync(join(cgroups, SLICE));
  for (const [f, text] of Object.entries({ "memory.max": "4294967296", "memory.swap.max": "0", "cpu.max": "200000 100000", "pids.max": "2048" })) writeFileSync(join(cgroups, SLICE, f), text);
  const held = tables([...RULES, ...POOL]);
  for (const [network, limits] of [[true, false], [false, true], [true, true]]) {
    const h = host(), calls = join(h.dir, "calls");
    const docker = program(`echo "$@" >> ${calls}
case "$1 $2" in "network inspect") echo '${BRIDGE}';; "info --format") case "$3" in *Cgroup*) echo systemd 2;; *) echo /;; esac;; "buildx build") exit 1;; esac`);
    const { log } = await start(h, { docker, iptables: network ? held : ["/bin/false"], cgroups: limits ? cgroups : root, service: { remoteOf: async () => ({ url: p.repo }), clone: { protocols: "file" } } });
    const req = { project: "shop", sha: p.sha, since: null, checks: [{ id: "F1-2", module: "FLOOR", how: "auto" }], env: [], approved: [] };
    while ((await askScans(h.socket, req)).state === "running") await new Promise((r) => setTimeout(r, 50));
    const built = readFileSync(calls, "utf8").split("\n").filter((l) => l.startsWith("buildx build"));
    assert.deepEqual(log.filter((l) => l.event === "scan-build-not-guarded"), network && limits ? [] : [{ event: "scan-build-not-guarded", network, limits }]);
    assert.equal(built.length, network && limits ? 1 : 0);
    if (built.length > 0) assert.ok(built[0].includes(`--cgroup-parent ${SLICE} `));
  }
});

test("AT22: a start that is not whole says why in one word, and nothing listens", async () => {
  const refused = async (reason, h, more) => {
    await assert.rejects(start(h, more), { reason }, reason);
    assert.equal(existsSync(h.socket), false, reason);
  };
  const changed = (change) => { const h = host(); change(h); return h; };
  await refused("config", host({ extra: 1 }));
  await refused("config", host({ root: "/var/lib/../etc" }));
  await refused("config", host({ github: { owner: "kk/x", tokenFile: "/t" } }));
  for (const user of [{ uid: 0, gid: 1 }, { uid: 1, gid: 0 }, { uid: 1 }, { uid: "1", gid: 1 }]) await refused("config", host({ user }));
  await refused("token", changed((h) => chmodSync(h.tokenFile, 0o640)));
  await refused("token", changed((h) => writeFileSync(h.tokenFile, "two\nlines")));
  await refused("token", changed((h) => { const to = join(h.dir, "t2"); symlinkSync(h.tokenFile, to); writeFileSync(h.config, readFileSync(h.config, "utf8").replace(h.tokenFile, to)); }));
  await refused("files", host(), { paths: { house: root } });
  await refused("files", host(), { paths: { gitleaks: join(root, "none") } });
  await refused("root", changed((h) => symlinkSync(root, h.own)));
  await refused("tmpdir", host(), { env: root });
  await refused("tmpdir", host(), { free: 2 ** 60 });
  await refused("offline", host(), { offline: ["/bin/false"] });
  await refused("docker", host(), { docker: "/bin/false" });
  await refused("docker", host(), { docker: program("[ $1 = images ] && exit 1; echo /") });
  await refused("socket", changed((h) => symlinkSync(root, join(h.dir, "api", "socket"))));
  await refused("socket", changed((h) => chmodSync(join(h.dir, "api"), 0o755)));
  // A folder in memory would take the server's memory.
  const inMemory = mkdtempSync("/dev/shm/s6-start-");
  after(() => execFileSync("rm", ["-rf", inMemory]));
  await refused("tmpdir", host({ root: join(inMemory, "own") }), { env: join(inMemory, "own") });
  // An image that will not go only takes room.
  const stuck = await start(host(), { docker: program("[ $1 = images ] && echo sha256:1 && exit 0; [ $1 = info ] && echo / && exit 0; exit 1") });
  assert.deepEqual(stuck.log, [{ event: "scan-images-left", count: 1 }, { event: "scan-listening" }]);
});

test("AT22: git gets the project's address and the token in its environment only, read anew each time", async () => {
  const h = host(), { github } = parseScanConfig(readFileSync(h.config, "utf8"));
  const basic = (t) => `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${t}`).toString("base64")}`;
  const remote = githubRemote({ owner: github.owner, token: () => readSecret(github.tokenFile) });
  const r = await remote("shop");
  assert.equal(r.url, "https://github.com/kk/devos-shop.git");
  assert.deepEqual(r.env, { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader", GIT_CONFIG_VALUE_0: basic(TOKEN) });
  const next = `ghs_${"b2".repeat(15)}`;
  writeFileSync(h.tokenFile, next);
  assert.equal((await remote("shop")).env.GIT_CONFIG_VALUE_0, basic(next));
});

test("AT24: the scans that need no Docker run as their own account, which reaches neither Docker, the token nor the network", () => {
  // Only root may give a program another account: the server's service is root, and CI becomes root for this one program.
  const me = [process.execPath, join(here, "as-user.mjs"), gitleaks];
  const [cmd, ...args] = process.getuid() === 0 ? me : ["sudo", "-n", `PATH=${process.env.PATH}`, ...me];
  const said = execFileSync(cmd, args, { encoding: "utf8", timeout: 120_000, env: { ...process.env, NODE_TEST_CONTEXT: "" } });
  assert.match(said, /^as-user: ok$/m);
});
