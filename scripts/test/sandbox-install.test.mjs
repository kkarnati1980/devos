// M3.1-c2-b-ii (docs/modules/M3.1.md, "One installer, idempotent, fail closed"): scripts/server/sandboxd/install.sh run
// against fake docker, systemctl, getent and groupadd binaries in a temporary root. The fake `docker cp` copies the
// package's real dist, so the catalogue is validated by the real readCatalogue.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, readlinkSync, cpSync, chmodSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const INSTALL = join(ROOT, "scripts/server/sandboxd/install.sh");
const DIST = join(ROOT, "packages/sandbox/dist");
const SHA = "0123456789abcdef0123456789abcdef01234567";
const SHA2 = "fedcba9876543210fedcba9876543210fedcba98";
const id = (c) => `sha256:${c.repeat(64)}`;
const PIN = `node:22-bookworm-slim@sha256:${"b".repeat(64)}`;
const PROXY_PIN = `node:22-alpine@sha256:${"c".repeat(64)}`;
const dirs = [];
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

const FAKE_DOCKER = `#!/usr/bin/env bash
echo "docker $*" >> "$T/log"
case "$1" in
  build) case "$*" in
      *sandboxd.Dockerfile*) [[ -n "\${FAIL_LAUNCHER:-}" ]] && exit 1; echo "\${OUT_ID:-${id("1")}}" ;;
      *proxy.Dockerfile*) [[ -n "\${FAIL_PROXY:-}" ]] && exit 1; echo "\${PROXY_ID:-${id("2")}}" ;;
      *role.Dockerfile*) [[ -n "\${FAIL_ROLE:-}" ]] && exit 1; echo "\${ROLE_ID:-${id("3")}}" ;;
      *) exit 1 ;; esac ;;
  create) echo ${"d".repeat(64)} ;;
  tag) case "$3" in devos/sandbox-egress:*) [[ -n "\${FAIL_TAG:-}" ]] && exit 1 ;; devos/sandbox-role:*) [[ -n "\${FAIL_ROLE_TAG:-}" ]] && exit 1 ;; esac; exit 0 ;;
  cp) src="$2"; dest="$3"
      case "$src" in
        *:/CONTENT_ID) o="\${OUT_ID:-${id("1")}}"; echo "\${o#sha256:}" > "$dest" ;;
        *:/node) printf '#!/bin/sh\\nexec "%s" "$@"\\n' "$NODE" > "$dest"; chmod 0777 "$dest" ;;
        *:/dist) [[ -n "\${FAIL_CP_DIST:-}" ]] && exit 0; cp -r "$DIST" "$dest"; chmod -R a+w "$dest" ;;
        *:/package.json) cp "$DIST/../package.json" "$dest" ;;
        *) exit 1 ;; esac ;;
  rm) [[ -n "\${FAIL_RM:-}" && "$3" == devos-sb-install-check-* ]] && exit 1; exit 0 ;;
  network) [[ -n "\${FAIL_NET:-}" ]] && exit 1; exit 0 ;;
  *) exit 1 ;;
esac
`;
const FAKE_SYSTEMCTL = `#!/usr/bin/env bash
echo "systemctl $*" >> "$T/log"
[[ "\${FAIL_SC:-}" == "$1" ]] && exit 1
case "$1" in is-active) [[ -f "$T/active" ]] ;; restart) touch "$T/active" ;; *) exit 0 ;; esac
`;

function setup({ pin = PIN, proxyPin = PROXY_PIN, catalogue } = {}) {
  const t = mkdtempSync(join(tmpdir(), "sandboxd-install-"));
  dirs.push(t);
  const bin = join(t, "bin"); mkdirSync(bin);
  writeFileSync(join(bin, "docker"), FAKE_DOCKER); writeFileSync(join(bin, "systemctl"), FAKE_SYSTEMCTL);
  writeFileSync(join(bin, "getent"), `#!/usr/bin/env bash\necho "getent $*" >> "$T/log"\n[[ -f "$T/group" ]]\n`);
  writeFileSync(join(bin, "groupadd"), `#!/usr/bin/env bash\necho "groupadd $*" >> "$T/log"\ntouch "$T/group"\n`);
  for (const f of ["docker", "systemctl", "getent", "groupadd"]) chmodSync(join(bin, f), 0o755);
  const src = join(t, "src"); const sd = join(src, "scripts/server/sandboxd");
  mkdirSync(sd, { recursive: true }); mkdirSync(join(src, "packages/sandbox"), { recursive: true });
  for (const f of ["catalogue.json", "devos-sandboxd.service"]) cpSync(join(ROOT, "scripts/server/sandboxd", f), join(sd, f));
  if (catalogue) writeFileSync(join(sd, "catalogue.json"), catalogue);
  writeFileSync(join(sd, "base-image"), `${pin}\n`); writeFileSync(join(sd, "proxy-base-image"), `${proxyPin}\n`);
  mkdirSync(join(t, "units")); mkdirSync(join(t, "devos")); mkdirSync(join(t, "tmp"));
  return { t, src };
}
function run(s, sha = SHA, env = {}) {
  const r = spawnSync("bash", [INSTALL, s.src, sha], {
    encoding: "utf8",
    env: { PATH: `${join(s.t, "bin")}:${process.env.PATH}`, T: s.t, DIST, NODE: process.execPath, DEVOS_DIR: join(s.t, "devos"),
      UNIT_DIR: join(s.t, "units"), CHOWN: "true", TMPDIR: join(s.t, "tmp"), ...env },
  });
  const log = existsSync(join(s.t, "log")) ? readFileSync(join(s.t, "log"), "utf8").trim().split("\n") : [];
  rmSync(join(s.t, "log"), { force: true });
  assert.deepEqual(readdirSync(join(s.t, "tmp")), [], "the installer leaves no temporary directory");
  return { code: r.status, out: r.stdout.trim(), err: r.stderr, log };
}
const cat = (s) => JSON.parse(readFileSync(join(s.t, "devos/sandbox/catalogue.json"), "utf8"));
const current = (s) => readlinkSync(join(s.t, "devos/sandboxd/current"));
const rel = (s, c) => join(s.t, "devos/sandboxd/releases", c.repeat(64));
const unit = (s) => readFileSync(join(s.t, "units/devos-sandboxd.service"), "utf8");
const walk = (p) => [p, ...(statSync(p).isDirectory() ? readdirSync(p).flatMap((n) => walk(join(p, n))) : [])];

test("c2-b-ii: a first install builds, pins by local id, writes the catalogue, installs the unit and starts it", () => {
  const s = setup();
  const r = run(s);
  assert.equal(r.code, 0, r.out + r.err);
  assert.equal(r.out, `sandboxd-install-ok ${SHA.slice(0, 7)} changed=1`);
  const c = cat(s);
  assert.deepEqual(c.images, { builder: id("3"), tester: id("3"), architect: id("3") });
  assert.equal(c.proxyImage, id("2"));
  assert.equal(current(s), rel(s, "1"), "the release is keyed by the launcher build's content id");
  assert.deepEqual(readdirSync(rel(s, "1")).sort(), ["dist", "node", "package.json"]);
  // The root-run release has nothing group- or world-writable, even when the copied files were.
  for (const p of walk(rel(s, "1"))) assert.equal(statSync(p).mode & 0o022, 0, p);
  assert.equal(statSync(rel(s, "1")).mode & 0o777, 0o755);
  assert.equal(unit(s), readFileSync(join(ROOT, "scripts/server/sandboxd/devos-sandboxd.service"), "utf8"));
  const steps = r.log.map((l) => l.split(" ").slice(0, 2).join(" "));
  assert.deepEqual(steps, ["getent group", "groupadd --system", "docker build", "docker rm", "docker create", "docker cp", "docker cp", "docker cp", "docker cp", "docker rm",
    "docker build", "docker tag", "docker build", "docker tag", "docker rm", "docker network",
    "systemctl daemon-reload", "systemctl enable", "systemctl restart"]);
  const builds = r.log.filter((l) => l.startsWith("docker build"));
  assert.ok(builds[0].includes("sandboxd.Dockerfile") && builds[0].includes(`NODE_IMAGE=${PIN}`) && builds[0].includes("--target out"));
  assert.ok(builds[1].includes("proxy.Dockerfile") && builds[1].includes(`NODE_IMAGE=${PROXY_PIN}`));
  assert.ok(builds[2].includes("role.Dockerfile") && builds[2].includes(`NODE_IMAGE=${PIN}`));
  assert.ok(r.log.includes(`docker tag ${id("2")} devos/sandbox-egress:${"2".repeat(12)}`) && r.log.includes(`docker tag ${id("3")} devos/sandbox-role:${"3".repeat(12)}`));
  assert.ok(r.log.includes(`docker rm -f devos-sb-install-check-${SHA}`) && r.log.includes(`docker network rm -f devos-sb-install-check-${SHA}`));
  assert.deepEqual(readdirSync(join(s.t, "devos/sandbox")), ["catalogue.json"]);
  assert.deepEqual(readdirSync(join(s.t, "devos/sandboxd")).sort(), [".install.lock", "current", "install-build.log", "releases"]);
  assert.equal(statSync(join(s.t, "devos/sandboxd/install-build.log")).mode & 0o077, 0);
  // The copy container has a fixed name, removed before it is created and after the copy.
  assert.ok(r.log.includes("docker rm -f devos-sandboxd-install") && r.log.includes(`docker create --name devos-sandboxd-install ${id("1")} /node`));
});

test("c2-b-ii: a run with nothing changed, or a new SHA with the same launcher build, changes nothing and does not restart", () => {
  const s = setup();
  assert.equal(run(s).code, 0);
  for (const sha of [SHA, SHA2]) {
    const r = run(s, sha);
    assert.equal(r.code, 0, r.out);
    assert.equal(r.out, `sandboxd-install-ok ${sha.slice(0, 7)} changed=0`);
    assert.ok(!r.log.some((l) => /^(systemctl (restart|daemon-reload)|groupadd|docker cp \S+:\/(node|dist))/.test(l)), r.log.join("\n"));
  }
  assert.deepEqual(readdirSync(join(s.t, "devos/sandboxd/releases")), ["1".repeat(64)]);
  // Only the proxy image, only the role image, or only the unit changed: the new file is installed and the launcher restarts.
  for (const [env, edit, check] of [[{ PROXY_ID: id("a") }, null, () => assert.equal(cat(s).proxyImage, id("a"))],
    [{ PROXY_ID: id("a"), ROLE_ID: id("e") }, null, () => assert.equal(cat(s).images.tester, id("e"))],
    [{ PROXY_ID: id("a"), ROLE_ID: id("e") }, (u) => `${u}# changed\n`, () => assert.ok(unit(s).endsWith("# changed\n"))]]) {
    if (edit) { const f = join(s.src, "scripts/server/sandboxd/devos-sandboxd.service"); writeFileSync(f, edit(readFileSync(f, "utf8"))); }
    const r = run(s, SHA, env);
    assert.equal(r.out, `sandboxd-install-ok ${SHA.slice(0, 7)} changed=1`);
    assert.ok(r.log.includes("systemctl daemon-reload") && r.log.includes("systemctl restart devos-sandboxd.service"));
    assert.equal(current(s), rel(s, "1"));
    check();
  }
  // A stopped service is started even when nothing changed.
  rmSync(join(s.t, "active"));
  assert.ok(run(s, SHA, { PROXY_ID: id("a"), ROLE_ID: id("e") }).log.includes("systemctl restart devos-sandboxd.service"));
});

test("c2-b-ii: a failure before the switch leaves the previous release, catalogue and unit in place and restarts nothing", () => {
  const s = setup();
  assert.equal(run(s).code, 0);
  const before = { cat: readFileSync(join(s.t, "devos/sandbox/catalogue.json"), "utf8"), cur: current(s), unit: unit(s) };
  for (const [env, step] of [[{ FAIL_LAUNCHER: "1" }, "launcher-build"], [{ OUT_ID: id("4"), FAIL_CP_DIST: "1" }, "launcher-copy"],
    [{ OUT_ID: id("5"), FAIL_ROLE: "1" }, "role-image"], [{ OUT_ID: id("5"), FAIL_PROXY: "1" }, "proxy-image"],
    [{ OUT_ID: id("5"), FAIL_TAG: "1" }, "proxy-image"], [{ OUT_ID: id("5"), FAIL_ROLE_TAG: "1" }, "role-image"], [{ OUT_ID: id("5"), FAIL_RM: "1" }, "docker-missing"],
    [{ OUT_ID: id("5"), FAIL_NET: "1" }, "docker-missing"], [{ OUT_ID: id("5"), PROXY_ID: "sha256:not-an-id" }, "proxy-image"]]) {
    const r = run(s, SHA2, env);
    assert.equal(r.code, 1, step);
    assert.equal(r.out, `sandboxd-install-failed ${step}`);
    assert.equal(readFileSync(join(s.t, "devos/sandbox/catalogue.json"), "utf8"), before.cat, step);
    assert.equal(current(s), before.cur, step);
    assert.equal(unit(s), before.unit, step);
    assert.ok(!r.log.some((l) => l.startsWith("systemctl")), step);
    assert.deepEqual(readdirSync(join(s.t, "devos/sandbox")), ["catalogue.json"], step);
    assert.ok(!existsSync(join(s.t, "devos/sandboxd/restart-pending")), step);
    assert.ok(!readdirSync(join(s.t, "devos/sandboxd/releases")).some((n) => n.startsWith(".stage")), step);
  }
  assert.ok(!existsSync(rel(s, "4")), "a copy without dist is never a release");
});

test("c2-b-ii: a failure during or after the switch is retried in full by the next run", () => {
  for (const sc of ["daemon-reload", "enable", "restart"]) {
    const s = setup();
    assert.equal(run(s).code, 0);
    const r = run(s, SHA2, { OUT_ID: id("6"), FAIL_SC: sc });
    assert.equal(r.code, 1, sc);
    assert.equal(r.out, `sandboxd-install-failed ${sc === "daemon-reload" ? "unit" : sc}`);
    assert.ok(existsSync(join(s.t, "devos/sandboxd/restart-pending")), sc);
    const again = run(s, SHA2, { OUT_ID: id("6") });
    assert.equal(again.out, `sandboxd-install-ok ${SHA2.slice(0, 7)} changed=1`, sc);
    for (const want of ["systemctl daemon-reload", "systemctl restart devos-sandboxd.service"]) assert.ok(again.log.some((l) => l.startsWith(want)), `${sc}: ${want}`);
    assert.ok(!existsSync(join(s.t, "devos/sandboxd/restart-pending")), sc);
    assert.equal(current(s), rel(s, "6"), sc);
  }
});

test("c2-b-ii: only the current release and the one that served before it are kept", () => {
  const s = setup();
  for (const c of ["1", "7", "8", "9"]) assert.equal(run(s, SHA, { OUT_ID: id(c) }).code, 0, c);
  // A release copied by a run that failed later never served, so it is not the one kept.
  assert.equal(run(s, SHA, { OUT_ID: id("f"), FAIL_ROLE: "1" }).code, 1);
  assert.ok(existsSync(rel(s, "f")));
  mkdirSync(join(s.t, "devos/sandboxd/releases/.stage-left"));
  assert.equal(run(s, SHA, { OUT_ID: id("a") }).code, 0);
  assert.deepEqual(readdirSync(join(s.t, "devos/sandboxd/releases")).sort(), ["9".repeat(64), "a".repeat(64)], "a killed run's stage and the unserved release are removed");
  assert.equal(current(s), rel(s, "a"));
  // A run with nothing changed keeps the previous release too.
  assert.equal(run(s, SHA, { OUT_ID: id("a") }).out, `sandboxd-install-ok ${SHA.slice(0, 7)} changed=0`);
  assert.deepEqual(readdirSync(join(s.t, "devos/sandboxd/releases")).sort(), ["9".repeat(64), "a".repeat(64)]);
});

test("c2-b-ii: the catalogue is written only after readCatalogue accepts it", () => {
  const tpl = readFileSync(join(ROOT, "scripts/server/sandboxd/catalogue.json"), "utf8");
  for (const bad of [tpl.replace('"registry.npmjs.org"', '"*.npmjs.org"'), tpl.replace('"wallMinutes": 45', '"wallMinutes": 46'),
    tpl.replace('"proxyImage": "@PROXY_IMAGE@"', '"proxyImage": "@ROLE_IMAGE@"'), tpl.replace("@PROXY_IMAGE@", "@PROXY_IMAGE@@PROXY_IMAGE@"), "{"]) {
    const s = setup({ catalogue: bad });
    const r = run(s);
    assert.equal(r.code, 1);
    assert.equal(r.out, "sandboxd-install-failed catalogue");
    assert.deepEqual(readdirSync(join(s.t, "devos/sandbox")), []);
    assert.ok(!r.log.some((l) => l.startsWith("systemctl")));
  }
});

test("c2-b-ii: without a valid base-image pin nothing is built", () => {
  for (const [pin, proxyPin] of [["unset", PROXY_PIN], [PIN, "unset"], ["node:22-bookworm-slim", PROXY_PIN], [`node:22-bookworm-slim@sha256:${"B".repeat(64)}`, PROXY_PIN],
    [PIN, `node:22-bookworm-slim@sha256:${"c".repeat(64)}`], [`${PIN} --pull`, PROXY_PIN]]) {
    const s = setup({ pin, proxyPin });
    const r = run(s);
    assert.equal(r.code, 1);
    assert.equal(r.out, "sandboxd-install-failed base-pin");
    assert.ok(!r.log.some((l) => l.startsWith("docker")), pin);
  }
  // The repo's own pin files are checked the same way.
  const s = setup();
  for (const f of ["base-image", "proxy-base-image"]) cpSync(join(ROOT, "scripts/server/sandboxd", f), join(s.src, "scripts/server/sandboxd", f));
  const pinned = (f) => /@sha256:[0-9a-f]{64}$/.test(readFileSync(join(ROOT, "scripts/server/sandboxd", f), "utf8").trim());
  assert.equal(run(s).code, pinned("base-image") && pinned("proxy-base-image") ? 0 : 1);
});

test("c2-b-ii: bad arguments install nothing", () => {
  const s = setup();
  for (const [src, sha] of [[s.src, "abc"], [join(s.t, "nope"), SHA], [s.src, `${SHA}0`]]) {
    const r = run({ ...s, src }, sha);
    assert.equal(r.code, 1);
    assert.equal(r.out, "sandboxd-install-failed usage");
    assert.deepEqual(r.log, []);
  }
});

test("c2-b-ii: every external call of the installer has a timeout (ADR-0011)", () => {
  const src = readFileSync(INSTALL, "utf8").split("\n").filter((l) => !/^\s*#/.test(l)).join("\n");
  assert.equal(/"\$(DOCKER|SYSTEMCTL)"/.test(src.replace(/timeout -k 5 "\$\w+" "\$(DOCKER|SYSTEMCTL)"/g, "")), false, "a docker or systemctl call without timeout");
  assert.ok(/timeout -k 5 "\$CALL_TIMEOUT" "\$REL\/node"/.test(src));
});

test("c2-b-ii: a second installer while one runs installs nothing and touches nothing of the first", () => {
  const s = setup();
  assert.equal(run(s).code, 0);
  writeFileSync(join(s.t, "devos/sandbox/.catalogue.json.new"), "first run's file");
  // flock(1) holds the lock on its own descriptor while the second installer runs.
  const holder = spawnSync("flock", ["-n", join(s.t, "devos/sandboxd/.install.lock"), "bash", INSTALL, s.src, SHA],
    { encoding: "utf8", env: { PATH: `${join(s.t, "bin")}:${process.env.PATH}`, T: s.t, DIST, NODE: process.execPath, DEVOS_DIR: join(s.t, "devos"), UNIT_DIR: join(s.t, "units"), CHOWN: "true" } });
  assert.equal(holder.status, 1);
  assert.equal(holder.stdout.trim(), "sandboxd-install-failed busy");
  assert.equal(readFileSync(join(s.t, "devos/sandbox/.catalogue.json.new"), "utf8"), "first run's file");
});

test("c2-b-ii: the unit restarts for ever, runs one instance, keeps its directory and makes the key root", () => {
  const u = readFileSync(join(ROOT, "scripts/server/sandboxd/devos-sandboxd.service"), "utf8");
  const lines = u.split("\n").filter((l) => l && !l.startsWith("#"));
  for (const want of ["After=docker.service", "Requires=docker.service", "StartLimitIntervalSec=0", "Restart=always", "RestartSec=5",
    "KillMode=control-group", "RuntimeDirectory=devos-sandbox", "RuntimeDirectoryMode=0750", "RuntimeDirectoryPreserve=yes", "UMask=0077",
    "ExecStartPre=/bin/chgrp devos-sandbox /run/devos-sandbox",
    "ExecStartPre=/usr/bin/install -d -m 0711 -o root -g root /run/devos-sandbox/keys",
    "ExecStart=/usr/bin/flock -n /run/devos-sandboxd.lock /root/.devos/sandboxd/current/node /root/.devos/sandboxd/current/dist/sandboxd-main.js"]) {
    assert.ok(lines.includes(want), want);
  }
  assert.ok(!lines.some((l) => /^(User|Group)=(?!root$)/.test(l)), "the service runs as root");
});
