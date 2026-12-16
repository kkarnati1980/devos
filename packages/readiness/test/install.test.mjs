// S6-c2-b-3b acceptance test AT25 (docs/modules/S6.md): the scan service's install against a temporary root. The commands
// are a fake host; the files, links and the token are real. The shared steps, the switch and the way back have their own
// tests in packages/review-host/test/install.test.mjs.
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, readlinkSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { root } from "./project.mjs";
import { installScand, stepInSlice } from "../dist/install.js";
import { parseScanConfig } from "../dist/start.js";

const repo = fileURLToPath(new URL("../../..", import.meta.url));
const [A, B] = ["a", "b"].map((x, i) => `${x.repeat(12)}-170000000${i}`);
const IMAGE = `node:22-bookworm-slim@sha256:${"0".repeat(64)}`;
const TOKEN = "root/.devos/review/keys/github";
const put = (file, text, mode = 0o644) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text, { mode }); chmodSync(file, mode); };
let n = 0;

function makeHost() {
  const dir = join(root, `host${n += 1}`), at = (p) => join(dir, p);
  const h = { at, calls: [], asked: [], user: null, groups: "993", starts: {}, fail: null, sliced: true, limited: true, invocation: 0, journal: "", running: null };
  for (const f of ["usr/bin/flock", "usr/bin/git", "usr/bin/docker", "usr/bin/unshare", "usr/bin/setpriv", "usr/sbin/iptables"]) put(at(f), "");
  put(at(TOKEN), `ghs_${"a1".repeat(15)}\n`, 0o600);
  mkdirSync(at("etc/systemd/system"), { recursive: true });
  const link = (l) => { try { return readlinkSync(at(`opt/devos-scan/${l}`)); } catch { return null; } };
  const run = async (argv) => {
    const c = argv.join(" ");
    h.calls.push(c);
    if (h.fail?.(c)) throw new Error("secret detail");
    if (c === "getent passwd") return h.user ?? "";
    if (c === "getent passwd devos-scanner") return h.user;
    if (argv[0] === "useradd") { h.user = "devos-scanner:x:992:993::/nonexistent:/usr/sbin/nologin\n"; return ""; }
    if (c === "id --groups devos-scanner") return `${h.groups}\n`;
    if (argv[0] === "journalctl") return h.journal;
    if (c === "systemctl restart devos-scand.service") { h.running = link("current").slice(7); h.invocation += 1; h.journal = h.starts[h.running] ?? '{"event":"scan-images-left","count":1}\n{"event":"scan-listening"}\n'; return ""; }
    if (c.startsWith("systemctl show")) return `${h.invocation.toString(16).padStart(32, "0")}\n`;
    if (c === "systemctl stop devos-scand.service") { h.running = null; return ""; }
    assert.ok(["systemctl daemon-reload", "systemctl start devosscan.slice", "systemctl enable devos-scand.service"].includes(c), c);
    return "";
  };
  h.install = (id) => {
    const b = at(`opt/devos-scan/builds/${id}`);
    for (const f of ["devos-scand.service", "devosscan.slice"]) put(join(b, "unit", f), readFileSync(join(repo, "scripts/server/scand", f)));
    put(join(b, "settings.json"), readFileSync(join(repo, "scripts/server/reviewd/settings.json")));
    put(join(b, "base-image"), `${IMAGE}\n`);
    chmodSync(b, 0o700); // as Docker leaves it
    return installScand({ id, host: dir, run, pollMs: 1, startMs: 200, limited: async () => h.limited, sliced: async (image) => { h.asked.push([image, h.calls.at(-1)]); return h.sliced; } });
  };
  h.state = () => ({ current: link("current"), proved: link("proved"), running: h.running, builds: readdirSync(at("opt/devos-scan/builds")) });
  return h;
}
const serves = (id) => ({ current: `builds/${id}`, proved: `builds/${id}`, running: id, builds: [id] });
const refused = (p, reason, live) => assert.rejects(p, (e) => { assert.deepEqual([e.name, e.reason, e.live, e.message], ["InstallError", reason, live, `scand-install-${reason}`]); return true; });

test("AT25: an install makes the account, the configuration and the slice, proves the slice, and only then switches", async () => {
  const h = makeHost();
  await h.install(A);
  assert.deepEqual(h.state(), serves(A));
  const file = h.at(`opt/devos-scan/builds/${A}/config.json`), c = parseScanConfig(readFileSync(file, "utf8"));
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(statSync(dirname(file)).mode & 0o777, 0o755, "the scans' account enters the build");
  assert.deepEqual(c, { socket: "/var/lib/devos-scan-api/socket/scan.sock", root: "/var/lib/devos-scan", user: { uid: 992, gid: 993 }, github: { owner: "kkarnati1980", tokenFile: `/${TOKEN}` } });
  for (const f of ["devos-scand.service", "devosscan.slice"]) assert.equal(readFileSync(h.at(`etc/systemd/system/${f}`), "utf8"), readFileSync(join(repo, "scripts/server/scand", f), "utf8"));
  assert.deepEqual(h.asked, [[IMAGE, "systemctl start devosscan.slice"]]);
  assert.ok(h.calls.indexOf("systemctl start devosscan.slice") < h.calls.indexOf("systemctl restart devos-scand.service"));
  assert.ok(!readFileSync(file, "utf8").includes("ghs_"));
  await h.install(B);
  assert.deepEqual(h.state(), serves(B));
  assert.equal(h.calls.filter((x) => x.startsWith("useradd")).length, 1);
});

test("AT25: whatever is missing or wrong stops the install before the switch, with its own word", async () => {
  for (const [reason, spoil] of [
    ["missing-setpriv", (h) => rmSync(h.at("usr/bin/setpriv"))],
    ["missing-iptables", (h) => rmSync(h.at("usr/sbin/iptables"))],
    ["token", (h) => rmSync(h.at(TOKEN))],
    ["token", (h) => chmodSync(h.at(TOKEN), 0o640)],
    ["token", (h) => put(h.at(TOKEN), "two\nlines_of_a_token_0123456789", 0o600)],
    ["accounts", (h) => { h.groups = "993 998"; }], // Docker's group, for one
    ["accounts", (h) => { h.fail = (c) => c.startsWith("getent"); }],
    ["config", (h) => { h.user = "devos-scanner:x:0:0::/:/bin/sh\n"; h.groups = "0"; }],
    ["slice", (h) => { h.sliced = false; }],
    ["slice", (h) => { h.limited = false; }],
    ["slice", (h) => { h.fail = (c) => c === "systemctl start devosscan.slice"; }],
  ]) {
    const h = makeHost();
    await h.install(A);
    spoil(h);
    await refused(h.install(B), reason, "unchanged");
    assert.deepEqual(h.state(), serves(A), reason);
    assert.equal(h.calls.filter((c) => c === "systemctl restart devos-scand.service").length, 1, reason);
  }
});

test("AT25: a build whose service does not start is undone", async () => {
  const h = makeHost();
  h.starts[A] = h.starts[B] = '{"event":"scan-start-failed","reason":"offline"}\n';
  await refused(h.install(A), "start-offline", "none");
  assert.deepEqual(h.state(), { current: null, proved: null, running: null, builds: [] });
  delete h.starts[A];
  await h.install(A);
  await refused(h.install(B), "start-offline", "previous");
  assert.deepEqual(h.state(), serves(A));
});

test("AT25: a build's step counts as held only when it was seen running in the slice and the build ended well", async () => {
  /** A Docker whose step shows up in `proc` with this group, as the kernel writes it. */
  const told = async (group, { exit = 0, word = '$(sed -n \'s/.*"\\(devos-scan-[^"]*\\)"\\]$/\\1/p\' "$dir/Dockerfile")' } = {}) => {
    const proc = join(root, `proc${n += 1}`), docker = join(root, `docker${n}`);
    mkdirSync(join(proc, "41"), { recursive: true });
    mkdirSync(join(proc, "self"));
    put(join(proc, "41", "cmdline"), "/bin/sh\0-c\0");
    put(docker, `#!/bin/sh\nfor dir; do :; done\necho "$@" > ${proc}/args\n${group === null ? "" : `mkdir ${proc}/t && echo '${group}' > ${proc}/t/cgroup && printf '/bin/sh\\0-c\\0sleep 1; :\\0%s\\0' "${word}" > ${proc}/t/cmdline && mv ${proc}/t ${proc}/42`}\nsleep 0.5\nexit ${exit}\n`, 0o755);
    const held = await stepInSlice(IMAGE, { docker, proc });
    const args = readFileSync(join(proc, "args"), "utf8").trim();
    assert.match(args, /--cgroup-parent devosscan\.slice --output type=cacheonly /);
    assert.equal(existsSync(args.split(" ").at(-1)), false, "nothing is left");
    return held;
  };
  assert.equal(await told("0::/devosscan.slice/docker-1.scope"), true);
  assert.equal(await told("0::/system.slice/docker-1.scope"), false);
  assert.equal(await told("0::/devosscan.slices/x"), false);
  assert.equal(await told("0::/devosscan.slice/x", { exit: 1 }), false);
  assert.equal(await told("0::/devosscan.slice/x", { word: "devos-scan-other" }), false);
  assert.equal(await told(null), false);
  assert.equal(await stepInSlice("node:22", { docker: "/none" }), false);
});
