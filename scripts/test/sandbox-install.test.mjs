// M3.1-c2-b-ii (docs/modules/M3.1.md, "One installer, idempotent, fail closed"): scripts/server/sandboxd/install.sh run
// against fake docker, systemctl, getent and groupadd binaries in a temporary root. The fake `docker cp` copies the
// package's real dist, so the catalogue is validated by the real readCatalogue.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, readlinkSync, cpSync, chmodSync, readdirSync, rmSync } from "node:fs";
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

const FAKE_DOCKER = `#!/usr/bin/env bash
echo "docker $*" >> "$T/log"
case "$1" in
  build) case "$*" in
      *sandboxd.Dockerfile*) [[ -n "\${FAIL_LAUNCHER:-}" ]] && exit 1; echo ${id("1")} ;;
      *proxy.Dockerfile*) [[ -n "\${FAIL_PROXY:-}" ]] && exit 1; echo "\${PROXY_ID:-${id("2")}}" ;;
      *role.Dockerfile*) [[ -n "\${FAIL_ROLE:-}" ]] && exit 1; echo ${id("3")} ;;
      *) exit 1 ;; esac ;;
  create) echo ${"d".repeat(64)} ;;
  cp) dest="\${@: -1}"; mkdir -p "$dest/dist"; cp -r "$DIST"/. "$dest/dist/"
      printf '#!/bin/sh\\nexec "%s" "$@"\\n' "$NODE" > "$dest/node"; chmod +x "$dest/node" ;;
  rm) [[ -n "\${FAIL_RM:-}" ]] && exit 1; exit 0 ;;
  network) [[ -n "\${FAIL_RM:-}" ]] && exit 1; exit 0 ;;
  *) exit 1 ;;
esac
`;
const FAKE_SYSTEMCTL = `#!/usr/bin/env bash
echo "systemctl $*" >> "$T/log"
case "$1" in is-active) [[ -f "$T/active" ]] ;; restart) touch "$T/active" ;; *) exit 0 ;; esac
`;

function setup({ pin = PIN, proxyPin = PROXY_PIN, catalogue } = {}) {
  const t = mkdtempSync(join(tmpdir(), "sandboxd-install-"));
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
  mkdirSync(join(t, "units")); mkdirSync(join(t, "devos"));
  return { t, src };
}
function run(s, sha = SHA, env = {}) {
  const r = spawnSync("bash", [INSTALL, s.src, sha], {
    encoding: "utf8",
    env: { PATH: `${join(s.t, "bin")}:${process.env.PATH}`, T: s.t, DIST, NODE: process.execPath, DEVOS_DIR: join(s.t, "devos"),
      UNIT_DIR: join(s.t, "units"), CHOWN: "true", ...env },
  });
  const log = existsSync(join(s.t, "log")) ? readFileSync(join(s.t, "log"), "utf8").trim().split("\n") : [];
  rmSync(join(s.t, "log"), { force: true });
  return { code: r.status, out: r.stdout.trim(), err: r.stderr, log };
}
const cat = (s) => JSON.parse(readFileSync(join(s.t, "devos/sandbox/catalogue.json"), "utf8"));
const current = (s) => readlinkSync(join(s.t, "devos/sandboxd/current"));
const unit = (s) => readFileSync(join(s.t, "units/devos-sandboxd.service"), "utf8");

test("c2-b-ii: a first install builds, pins by local id, writes the catalogue, installs the unit and starts it", () => {
  const s = setup();
  const r = run(s);
  assert.equal(r.code, 0, r.out + r.err);
  assert.equal(r.out, `sandboxd-install-ok ${SHA.slice(0, 7)} changed=1`);
  const c = cat(s);
  assert.deepEqual(c.images, { builder: id("3"), tester: id("3"), architect: id("3") });
  assert.equal(c.proxyImage, id("2"));
  assert.equal(current(s), join(s.t, "devos/sandboxd/releases", SHA));
  assert.ok(existsSync(join(s.t, "devos/sandboxd/releases", SHA, "dist/sandboxd-main.js")));
  assert.equal(unit(s), readFileSync(join(ROOT, "scripts/server/sandboxd/devos-sandboxd.service"), "utf8"));
  const steps = r.log.map((l) => l.split(" ").slice(0, 2).join(" "));
  assert.deepEqual(steps, ["getent group", "groupadd --system", "docker build", "docker create", "docker cp", "docker rm",
    "docker build", "docker build", "docker rm", "docker network", "systemctl daemon-reload", "systemctl enable", "systemctl restart"]);
  // Each build names its own Dockerfile and its pinned base; the launcher build takes only the `out` stage.
  const builds = r.log.filter((l) => l.startsWith("docker build"));
  assert.ok(builds[0].includes("sandboxd.Dockerfile") && builds[0].includes(`NODE_IMAGE=${PIN}`) && builds[0].includes("--target out"));
  assert.ok(builds[1].includes("proxy.Dockerfile") && builds[1].includes(`NODE_IMAGE=${PROXY_PIN}`));
  assert.ok(builds[2].includes("role.Dockerfile") && builds[2].includes(`NODE_IMAGE=${PIN}`));
  // The missing-object check names an object no run can have.
  assert.ok(r.log.includes(`docker rm -f devos-sb-install-check-${SHA}`) && r.log.includes(`docker network rm -f devos-sb-install-check-${SHA}`));
  assert.deepEqual(readdirSync(join(s.t, "devos/sandbox")), ["catalogue.json"]);
});

test("c2-b-ii: a second run with nothing changed changes nothing and does not restart", () => {
  const s = setup();
  assert.equal(run(s).code, 0);
  const r = run(s);
  assert.equal(r.code, 0, r.out);
  assert.equal(r.out, `sandboxd-install-ok ${SHA.slice(0, 7)} changed=0`);
  assert.ok(!r.log.some((l) => l.startsWith("systemctl restart") || l.startsWith("systemctl daemon-reload") || l.startsWith("groupadd")), r.log.join("\n"));
  assert.ok(!r.log.some((l) => l.startsWith("docker create") || l.startsWith("docker cp")), "an existing release is not copied again");
  // A stopped service is started even when nothing changed.
  rmSync(join(s.t, "active"));
  assert.ok(run(s).log.includes("systemctl restart devos-sandboxd.service"));
});

test("c2-b-ii: a failed step leaves the previous release, catalogue and unit in place and restarts nothing", () => {
  const s = setup();
  assert.equal(run(s).code, 0);
  const before = { cat: readFileSync(join(s.t, "devos/sandbox/catalogue.json"), "utf8"), cur: current(s), unit: unit(s) };
  // The launcher failure goes first: a later step's failure leaves a finished release directory (unused) behind.
  for (const [env, step] of [[{ FAIL_LAUNCHER: "1" }, "launcher-build"], [{ FAIL_ROLE: "1" }, "role-image"], [{ FAIL_PROXY: "1" }, "proxy-image"],
    [{ FAIL_RM: "1" }, "docker-missing"], [{ PROXY_ID: "sha256:not-an-id" }, "proxy-image"]]) {
    const r = run(s, SHA2, env);
    assert.equal(r.code, 1, step);
    assert.equal(r.out, `sandboxd-install-failed ${step}`);
    assert.equal(readFileSync(join(s.t, "devos/sandbox/catalogue.json"), "utf8"), before.cat, step);
    assert.equal(current(s), before.cur, step);
    assert.equal(unit(s), before.unit, step);
    assert.ok(!r.log.some((l) => l.startsWith("systemctl")), step);
    assert.deepEqual(readdirSync(join(s.t, "devos/sandbox")), ["catalogue.json"], step);
    assert.ok(!readdirSync(join(s.t, "devos/sandboxd/releases")).some((n) => n.startsWith(".stage")), step);
  }
  // An unused release directory is never current until a run that completes switches to it.
  assert.equal(run(s, SHA2).code, 0);
  assert.equal(current(s), join(s.t, "devos/sandboxd/releases", SHA2));
});

test("c2-b-ii: the catalogue is written only after readCatalogue accepts it", () => {
  const tpl = readFileSync(join(ROOT, "scripts/server/sandboxd/catalogue.json"), "utf8");
  for (const bad of [tpl.replace('"registry.npmjs.org"', '"*.npmjs.org"'), tpl.replace('"wallMinutes": 45', '"wallMinutes": 46'),
    tpl.replace('"proxyImage": "@PROXY_IMAGE@"', '"proxyImage": "@ROLE_IMAGE@"'), tpl.replace("@PROXY_IMAGE@", "@PROXY_IMAGE@@PROXY_IMAGE@"), "{"]) {
    const s = setup({ catalogue: bad });
    const r = run(s);
    assert.equal(r.code, 1);
    assert.equal(r.out, "sandboxd-install-failed catalogue");
    assert.ok(!existsSync(join(s.t, "devos/sandbox/catalogue.json")));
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
  const repoPinned = /@sha256:[0-9a-f]{64}$/.test(readFileSync(join(ROOT, "scripts/server/sandboxd/base-image"), "utf8").trim());
  assert.equal(run(s).code, repoPinned ? 0 : 1);
});

test("c2-b-ii: bad arguments install nothing", () => {
  const s = setup();
  for (const args of [[s.src, "abc"], [join(s.t, "nope"), SHA], [s.src, `${SHA}0`]]) {
    const r = run({ ...s, src: args[0] }, args[1]);
    assert.equal(r.code, 1);
    assert.equal(r.out, "sandboxd-install-failed usage");
    assert.deepEqual(r.log, []);
  }
});

test("c2-b-ii: the unit restarts for ever, runs one instance, keeps KillMode and makes the socket directory", () => {
  const u = readFileSync(join(ROOT, "scripts/server/sandboxd/devos-sandboxd.service"), "utf8");
  const lines = u.split("\n").filter((l) => l && !l.startsWith("#"));
  for (const want of ["After=docker.service", "Requires=docker.service", "StartLimitIntervalSec=0", "Restart=always", "RestartSec=5",
    "KillMode=control-group", "RuntimeDirectory=devos-sandbox", "RuntimeDirectoryMode=0750", "UMask=0077",
    "ExecStartPre=/bin/chgrp devos-sandbox /run/devos-sandbox",
    "ExecStart=/usr/bin/flock -n /run/lock/devos-sandboxd.lock /root/.devos/sandboxd/current/node /root/.devos/sandboxd/current/dist/sandboxd-main.js"]) {
    assert.ok(lines.includes(want), want);
  }
  assert.ok(!lines.some((l) => /^(User|Group)=(?!root$)/.test(l)), "the service runs as root");
});
