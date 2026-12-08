// M3.1 c2-b-ii-a (docs/modules/M3.1.md, decisions A–D): scripts/server/install-sandboxd.sh against a recording fake
// `docker` and `systemctl` under a temporary prefix. The fake `docker cp` copies the real node binary and the real built
// package, so the catalogue step runs the package's own readCatalogue.
import { test } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { mkdtempSync, writeFileSync, readFileSync, chmodSync, existsSync, statSync, mkdirSync, rmSync, symlinkSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const SCRIPT = path.join(REPO, "scripts/server/install-sandboxd.sh");
const PKG = path.join(REPO, "packages/sandbox");
const AGENT = "ghcr.io/devos/sandbox-agent@sha256:" + "a".repeat(64);
const EGRESS = "ghcr.io/devos/sandbox-egress@sha256:" + "b".repeat(64);

/** A fake docker: every call is logged; `FAIL` names a subcommand that exits 1, `FAIL_NET` fails `network …`, and `DIGESTS=none` reports an image ID only. */
function setup(env = {}, pre = () => {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "devos-install-"));
  const bin = path.join(dir, "bin");
  mkdirSync(bin);
  const log = path.join(dir, "calls.log");
  writeFileSync(path.join(bin, "docker"), `#!/bin/sh
echo "docker $*" >> "${log}"
echo "host=$DOCKER_HOST context=$DOCKER_CONTEXT config=$DOCKER_CONFIG others=$(env | sed -n 's/^\\(DOCKER_[A-Z_]*\\|BUILDX_[A-Z_]*\\|BUILDKIT_[A-Z_]*\\)=.*/\\1/p' | grep -vx 'DOCKER_HOST\\|DOCKER_CONFIG' | sort | tr '\\n' ,)" >> "${log}.env"
[ "$1" = "$FAIL" ] && exit 1
if [ "$1" = build ] && [ -n "$FAIL_BUILD" ]; then case "$*" in *"$FAIL_BUILD"*) exit 1 ;; esac; fi
[ "$1" = network ] && [ -n "$FAIL_NET" ] && exit 1
if [ "$1" = network ] && [ "$5" = devos-sb-egress ]; then
  case "$4" in
    "{{.Name}}") { [ "$FAKE_EGRESS" != missing ] || [ -e "${dir}/egress" ]; } && echo devos-sb-egress && exit 0; exit 1 ;;
    "{{json .}}") [ "$EGRESS_JSON" = none ] && exit 0; def='{"Name":"devos-sb-egress","EnableIPv4":true}'; printf '%s\n' "\${EGRESS_JSON:-$def}"; exit 0 ;;
    *) [ "$EGRESS_SHAPE" = none ] && exit 0; def='bridge false {"com.docker.network.bridge.enable_icc":"false"} 172.18.0.0/16,'; printf '%s\n' "\${EGRESS_SHAPE:-$def}"; exit 0 ;;
  esac
fi
[ "$1" = network ] && [ "$2" = create ] && touch "${dir}/egress"
case "$1" in
  cp)
    case "$2" in
      *:/node) cp "${process.execPath}" "$3" ;;
      *:/app) mkdir -p "$3" && cp -r "${PKG}/dist" "$3/dist" && cp "${PKG}/package.json" "$3/" ;;
    esac ;;
  image)
    if [ "$4" = "{{json .Config}}" ]; then
      case "$5" in
        ghcr.io/devos/sandbox-agent@*) [ "$BAD_CONFIG" = agent ] && echo '{"Env":["PATH=/usr/bin","NODE_ENV=production"]}' || echo '{"Env":["PATH=/usr/local/bin:/usr/bin","NODE_VERSION=22.11.0","YARN_VERSION=1.22.22"],"Volumes":null}' ;;
        ghcr.io/devos/sandbox-egress@*) [ "$BAD_CONFIG" = egress ] && echo '{"Env":["PATH=/usr/bin"],"Volumes":{"/data":{}}}' || echo '{"Env":["PATH=/usr/local/bin:/usr/bin","NODE_VERSION=22.11.0"],"Volumes":null}' ;;
        *) exit 1 ;;
      esac
      exit 0
    fi
    [ "$DIGESTS" = none ] && { echo "sha256:${"c".repeat(64)}"; exit 0; }
    case "$5" in
      ghcr.io/devos/sandbox-agent:i-*) echo "${AGENT}" ;;
      ghcr.io/devos/sandbox-egress:i-*) echo "${EGRESS}" ;;
    esac ;;
esac
exit 0
`);
  const prefix = path.join(dir, "root");
  const sock = path.join(prefix, "run/devos-sandbox/sandbox.sock");
  mkdirSync(path.join(prefix, "run"), { recursive: true });
  // The fake service publishes its socket on `enable` unless NO_SOCKET is set (a launcher that exits at once).
  writeFileSync(path.join(bin, "systemctl"), `#!/bin/sh
echo "systemctl $*" >> "${log}"
[ "$1" = "$SYSTEMCTL_FAIL" ] && exit 1
if [ "$1" = stop ] && [ -n "$MARK_AT_STOP" ] && [ -e "${path.join(prefix, "root/.devos/sandbox/rollback-unproven")}" ]; then echo "mark-present-at-stop" >> "${log}"; fi
if [ "$1" = is-active ]; then
  if [ -e "${dir}/active" ]; then st=active; else [ "$IS_ACTIVE" = none ] && exit 1; st="\${IS_ACTIVE:-inactive}"; fi
  printf '%s\n' "$st"; [ "$st" = active ] && exit 0; exit 3
fi
if [ "$1" = show ]; then
  case "$3" in
    LoadState) [ -e "${path.join(prefix, "etc/systemd/system/devos-sandboxd.service")}" ] && echo loaded || echo not-found ;;
    *) printf '%s\n' "\${NRESTARTS:-0}" ;;
  esac
  exit 0
fi
# systemctl stop of a unit that is not loaded fails (exit 5), as on a fresh host.
[ "$1" = stop ] && [ ! -e "${path.join(prefix, "etc/systemd/system/devos-sandboxd.service")}" ] && exit 5
# FAIL_SECOND_STOP: every stop after the first reports failure (though the launcher did stop: only the answer is lost).
if [ "$1" = stop ] && [ -n "$FAIL_SECOND_STOP" ]; then [ -e "${dir}/stopped-once" ] && { rm -f "${dir}/active"; exit 1; }; touch "${dir}/stopped-once"; fi
[ "$1" = stop ] && rm -f "${dir}/active"
if [ "$1" = enable ] && [ -z "$START_EXITS" ]; then
  touch "${dir}/active"
  [ -n "$NO_SOCKET" ] || { mkdir -p "${path.dirname(sock)}" && python3 -c 'import socket,sys; socket.socket(socket.AF_UNIX).bind(sys.argv[1])' "${sock}"; }
fi
exit 0
`);
  // A fake cp (Codex PR424-r2 (2)): with FAIL_BACKUP set, a copy to a `.old.tmp` path writes part of the file and fails.
  writeFileSync(path.join(bin, "cp"), `#!/bin/sh
for a; do last="$a"; done
if [ -n "$FAIL_BACKUP" ]; then case "$last" in *.old.tmp) printf 'part' > "$last"; exit 1 ;; esac; fi
exec /bin/cp "$@"
`);
  chmodSync(path.join(bin, "cp"), 0o755);
  // A fake mv (Codex PR426-r1 (1)): with FAIL_RESTORE set, moving FROM a file whose name ends in FAIL_RESTORE (a restore
  // of a backup) fails; making the backup (a move TO that name) still works.
  writeFileSync(path.join(bin, "mv"), `#!/bin/sh
if [ -n "$FAIL_RESTORE" ]; then src=""; for a; do case "$a" in -*) ;; *) src="$a"; break ;; esac; done; case "$src" in *"$FAIL_RESTORE") exit 1 ;; esac; fi
exec /bin/mv "$@"
`);
  chmodSync(path.join(bin, "mv"), 0o755);
  // A fake getfacl: prints ACL_OUT as /run's default ACL (none by default).
  // With -s (the RuntimeDirectory's extended entries, Codex PR426-r2 (1)) it prints RUNDIR_ACL_OUT instead.
  writeFileSync(path.join(bin, "getfacl"), `#!/bin/sh\necho "getfacl $*" >> "${log}"\n[ "$1" = -s ] && { printf '%s' "$RUNDIR_ACL_OUT"; exit 0; }\nprintf '%s' "$ACL_OUT"\n`);
  for (const f of ["docker", "systemctl", "getfacl"]) chmodSync(path.join(bin, f), 0o755);
  pre(prefix);
  const r = spawnSync("bash", [SCRIPT], {
    encoding: "utf8",
    env: { PATH: `${bin}:${process.env.PATH}`, SANDBOXD_PREFIX: prefix, DOCKER: path.join(bin, "docker"), SYSTEMCTL: path.join(bin, "systemctl"), GETFACL: path.join(bin, "getfacl"), SANDBOXD_SOCKET_WAIT: "2", ...env },
  });
  const calls = existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
  const envs = existsSync(`${log}.env`) ? readFileSync(`${log}.env`, "utf8").trim().split("\n") : [];
  return { r, calls, envs, root: path.join(prefix, "root/.devos/sandbox"), unit: path.join(prefix, "etc/systemd/system/devos-sandboxd.service") };
}

test("c2-b-ii-a: a good install builds from the pinned bases, pins the local digests and starts the unit last", { timeout: 60_000 }, () => {
  const { r, calls, root, unit } = setup();
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^sandboxd-install-ok agent=sha256:a{64} egress=sha256:b{64}\n$/);
  // The bases are passed by digest, never by tag.
  assert.ok(calls.some((c) => /^docker build .*sandboxd\.Dockerfile --build-arg NODE_IMAGE=node:22-bookworm-slim@sha256:[0-9a-f]{64} /.test(c)));
  assert.ok(calls.some((c) => /^docker build .*proxy\.Dockerfile --build-arg NODE_IMAGE=node:22-alpine@sha256:[0-9a-f]{64} /.test(c)));
  assert.ok(calls.some((c) => /^docker build .*sandboxd\/role\.Dockerfile --build-arg NODE_IMAGE=node:22-bookworm-slim@sha256:[0-9a-f]{64} -t ghcr\.io\/devos\/sandbox-agent:i-[0-9]{14}-[0-9a-f]{8} /.test(c)));
  // Each pinned image's config is checked by its digest name, before the catalogue is written.
  assert.ok(calls.includes(`docker image inspect --format {{json .Config}} ${AGENT}`));
  assert.ok(calls.includes(`docker image inspect --format {{json .Config}} ${EGRESS}`));
  // Decision D before any build; the stop before the swap, the start last.
  const at = (re) => calls.findIndex((c) => re.test(c));
  assert.ok(at(/^docker rm -f devos-check-/) < at(/^docker build/));
  assert.ok(at(/^docker network rm -f devos-check-/) < at(/^docker build/));
  // No systemctl call (the unit's load-state read, then its stop when loaded: a fresh host has none, pre-review of the
  // PR424-r1 fix, high) comes before the images are checked.
  assert.ok(at(/^systemctl /) > at(/^docker image inspect/));
  // The start is the last call that changes the service; only state reads (`is-active`, `show`) follow it (PR424-r1 (4)/(5)).
  assert.equal(calls.filter((c) => c.startsWith("systemctl") && !/^systemctl (is-active|show) /.test(c)).at(-1), "systemctl enable --now devos-sandboxd");
  assert.ok(at(/^systemctl enable/) > at(/^systemctl daemon-reload/));
  assert.ok(!calls.some((c) => /^docker (push|pull)/.test(c)));
  const cat = JSON.parse(readFileSync(path.join(root, "catalogue.json"), "utf8"));
  assert.deepEqual(cat.images, { builder: AGENT, tester: AGENT, architect: AGENT });
  assert.equal(cat.proxyImage, EGRESS);
  assert.equal(statSync(path.join(root, "catalogue.json")).mode & 0o777, 0o600);
  assert.equal(statSync(root).mode & 0o777, 0o700);
  assert.ok(existsSync(path.join(root, "app/dist/sandboxd-main.js")));
  assert.equal(readFileSync(unit, "utf8"), readFileSync(path.join(REPO, "scripts/server/sandboxd/devos-sandboxd.service"), "utf8"));
  assert.deepEqual(readdir(root), ["app", "catalogue.json", "installed-build", "node"]);
  // Pre-review 1 (low): the install lock is in root's own directory, not /run/lock.
  assert.ok(existsSync(path.join(root, "../sandboxd-install.lock")));
  assert.ok(!existsSync(path.join(root, "../../../run/lock")));
});

test("c2-b-ii-a: a Docker that reports no local digest fails with a fixed line and installs nothing", { timeout: 60_000 }, () => {
  const { r, calls, root, unit } = setup({ DIGESTS: "none" });
  assert.equal(r.status, 1);
  assert.equal(r.stderr, "sandboxd-install-failed no-local-digest\n");
  assert.ok(!existsSync(path.join(root, "catalogue.json")));
  assert.ok(!existsSync(unit));
  assert.ok(!calls.some((c) => c.startsWith("systemctl")));
  assert.deepEqual(readdir(root), []);
});

test("c2-b-ii-a: each failing step stops the install with its own fixed reason, before the service is touched", { timeout: 120_000 }, () => {
  for (const [env, reason] of [[{ FAIL: "rm" }, "rm-missing"], [{ FAIL_NET: "1" }, "network-rm-missing"], [{ FAIL: "build" }, "build-launcher"], [{ FAIL: "create" }, "extract"], [{ FAIL: "cp" }, "extract"], [{ FAIL_BUILD: "proxy.Dockerfile" }, "build-proxy"], [{ FAIL_BUILD: "role.Dockerfile" }, "build-role"]]) {
    const { r, calls, root } = setup(env);
    assert.equal(r.status, 1, reason);
    assert.equal(r.stderr, `sandboxd-install-failed ${reason}\n`);
    assert.ok(!calls.some((c) => c.startsWith("systemctl")), reason);
    assert.ok(!existsSync(path.join(root, "catalogue.json")), reason);
    assert.deepEqual(readdir(root), [], reason);
  }
});

test("c2-b-ii-a: a unit that does not start is reported, and the catalogue it was given stays checked", { timeout: 60_000 }, () => {
  const { r, calls, root } = setup({ SYSTEMCTL_FAIL: "enable" });
  assert.equal(r.status, 1);
  assert.equal(r.stderr, "sandboxd-install-failed start\n");
  assert.ok(existsSync(path.join(root, "catalogue.json")));
  // Pre-review 1 (medium): a fresh install that does not start is left stopped and disabled, never restart-looping.
  assert.equal(calls.filter((c) => c.startsWith("systemctl")).at(-1), "systemctl disable devos-sandboxd");
});

function readdir(dir) {
  return existsSync(dir) ? spawnSync("ls", ["-A", dir], { encoding: "utf8" }).stdout.trim().split("\n").filter(Boolean).filter((n) => !n.startsWith(".stage-")) : [];
}

test("c2-b-ii-a (pre-review 1, high): an image whose config every run would refuse is never installed", { timeout: 120_000 }, () => {
  for (const which of ["agent", "egress"]) {
    const { r, calls, root, unit } = setup({ BAD_CONFIG: which });
    assert.equal(r.status, 1, which);
    assert.equal(r.stderr, "sandboxd-install-failed image-config\n", which);
    assert.ok(!existsSync(path.join(root, "catalogue.json")), which);
    assert.ok(!existsSync(unit), which);
    assert.ok(!calls.some((c) => c.startsWith("systemctl")), which);
    assert.deepEqual(readdir(root), [], which);
  }
});

test("c2-b-ii-a (pre-review 1, high): the interim role image declares no ENV or VOLUME and builds from a pinned base", () => {
  const df = readFileSync(path.join(REPO, "scripts/server/sandboxd/role.Dockerfile"), "utf8");
  const lines = df.split("\n").filter((l) => l.trim() && !l.startsWith("#"));
  assert.ok(!lines.some((l) => /^\s*(ENV|VOLUME)\b/i.test(l)));
  assert.ok(lines.some((l) => /node:22-bookworm-slim@sha256:\*/.test(l)));
});

test("c2-b-ii-a (Codex PR424-r1 (1), high): the interim role image fails closed: its entry point exits 78 with one fixed line", () => {
  const df = readFileSync(path.join(REPO, "scripts/server/sandboxd/role.Dockerfile"), "utf8");
  const lines = df.split("\n").filter((l) => l.trim() && !l.startsWith("#"));
  // Nothing of M0.5's runner (which reads a key from /run/secrets) is in the image.
  assert.ok(!lines.some((l) => /^\s*(COPY|ADD)\b/i.test(l)));
  const ep = lines.filter((l) => /^ENTRYPOINT /.test(l));
  assert.equal(ep.length, 1);
  const argv = JSON.parse(ep[0].slice("ENTRYPOINT ".length));
  assert.equal(argv[0], "node");
  // The entry point itself is run (with this node, as the image's node would run it), with the sandbox env a run gets.
  const r = spawnSync(process.execPath, argv.slice(1), { encoding: "utf8", env: { HOME: "/tmp", ANTHROPIC_BASE_URL: "http://egress:8080/anthropic/t" } });
  assert.equal(r.status, 78);
  assert.equal(r.stderr, "sandbox-role-not-installed\n");
  assert.equal(r.stdout, "");
});

test("c2-b-ii-a (Codex PR424-r2 (3)): no inherited builder or BuildKit setting reaches the Docker client", { timeout: 60_000 }, () => {
  const { r, envs } = setup({ BUILDX_BUILDER: "remote", BUILDX_CONFIG: "/tmp/elsewhere", BUILDKIT_HOST: "tcp://remote.example:1234", DOCKER_API_VERSION: "1.24" });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(envs.length > 5);
  for (const e of envs) assert.match(e, / others=$/);
});

test("c2-b-ii-a (Codex PR424-r1 (3)): every Docker call names the launcher's daemon with an empty client configuration", { timeout: 60_000 }, () => {
  const { r, envs } = setup({ DOCKER_HOST: "tcp://remote.example:2375", DOCKER_CONTEXT: "remote" });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(envs.length > 5);
  for (const e of envs) assert.match(e, /^host=unix:\/\/\/var\/run\/docker\.sock context= config=\/.*\/root\/\.devos\/sandbox\/\.stage-[^/]+\/docker-config others=$/);
});

test("c2-b-ii-a (Codex PR424-r1 (4)): a failed stop, or a state that is not plainly stopped, fails the install and restores the previous one", { timeout: 120_000 }, () => {
  const seed = (prefix) => {
    const root = path.join(prefix, "root/.devos/sandbox");
    mkdirSync(path.join(root, "app"), { recursive: true });
    writeFileSync(path.join(root, "node"), "old-node");
    writeFileSync(path.join(root, "catalogue.json"), "old-catalogue");
    writeFileSync(path.join(root, "installed-build"), "i-20261201000000-0000abcd\n");
    // A loaded unit: its stop must succeed.
    mkdirSync(path.join(prefix, "etc/systemd/system"), { recursive: true });
    writeFileSync(path.join(prefix, "etc/systemd/system/devos-sandboxd.service"), "old-unit");
  };
  for (const env of [{ SYSTEMCTL_FAIL: "stop" }, { IS_ACTIVE: "none" }, { IS_ACTIVE: "unknown-state" }, { IS_ACTIVE: "deactivating" }]) {
    const { r, calls, root } = setup(env, seed);
    assert.equal(r.status, 1, JSON.stringify(env));
    // Codex PR424-r3 (2): the launcher is not proved stopped, so the rollback moves nothing and says so on a second line.
    assert.equal(r.stderr, "sandboxd-install-failed stop\nsandboxd-install-rollback-unproven\n", JSON.stringify(env));
    assert.equal(readFileSync(path.join(root, "node"), "utf8"), "old-node");
    assert.equal(readFileSync(path.join(root, "catalogue.json"), "utf8"), "old-catalogue");
    assert.ok(!calls.includes("systemctl enable --now devos-sandboxd"), JSON.stringify(env));
  }
  // `failed` and `inactive` are stopped: the install goes ahead, after a stop of the loaded unit.
  for (const st of ["failed", "inactive"]) {
    const ok = setup({ IS_ACTIVE: st }, seed);
    assert.equal(ok.r.status, 0, ok.r.stderr);
    assert.ok(ok.calls.includes("systemctl stop devos-sandboxd"), st);
  }
  // Pre-review of this fix (high): a fresh host has no unit loaded; its stop would fail, so it is skipped (only then).
  const fresh = setup();
  assert.equal(fresh.r.status, 0, fresh.r.stderr);
  assert.ok(fresh.calls.includes("systemctl show -p LoadState --value devos-sandboxd"));
  assert.ok(!fresh.calls.includes("systemctl stop devos-sandboxd"));
  // A socket the stopped launcher left is never taken for the new launcher's.
  const stale = setup({ NO_SOCKET: "1" }, (prefix) => {
    seed(prefix);
    const sock = path.join(prefix, "run/devos-sandbox/sandbox.sock");
    mkdirSync(path.dirname(sock), { recursive: true });
    spawnSync("python3", ["-c", "import socket,sys; socket.socket(socket.AF_UNIX).bind(sys.argv[1])", sock]);
    assert.ok(statSync(sock).isSocket());
  });
  assert.equal(stale.r.status, 1);
  assert.equal(stale.r.stderr, "sandboxd-install-failed no-socket\n");
});

test("c2-b-ii-a (Codex PR424-r1 (5)): a launcher that exits or restarts fails at once; a healthy start is not cut by a short timer", { timeout: 120_000 }, () => {
  const t0 = Date.now();
  const exited = setup({ START_EXITS: "1", SANDBOXD_SOCKET_WAIT: "60" });
  assert.equal(exited.r.status, 1);
  assert.equal(exited.r.stderr, "sandboxd-install-failed start-exited\n");
  assert.ok(Date.now() - t0 < 30_000);
  const restarted = setup({ NRESTARTS: "1" });
  assert.equal(restarted.r.status, 1);
  assert.equal(restarted.r.stderr, "sandboxd-install-failed start-exited\n");
  assert.ok(restarted.calls.includes("systemctl show -p NRestarts --value devos-sandboxd"));
  // The ceiling covers a restart sweep: 30 minutes, the c4 check's limit.
  assert.match(readFileSync(SCRIPT, "utf8"), /^SOCKET_WAIT="\$\{SANDBOXD_SOCKET_WAIT:-1800\}"$/m);
});

test("c2-b-ii-a (Codex PR424-r1 (6)): a build record that cannot be written fails the install, and the rollback keeps the previous record", { timeout: 120_000 }, () => {
  const blockRecord = (prefix) => mkdirSync(path.join(prefix, "root/.devos/sandbox/installed-build.tmp"), { recursive: true });
  // A first install: no success without the record; left stopped and disabled.
  const first = setup({}, blockRecord);
  assert.equal(first.r.status, 1);
  assert.equal(first.r.stderr, "sandboxd-install-failed record\n");
  assert.ok(!existsSync(path.join(first.root, "installed-build")));
  assert.equal(first.calls.filter((c) => c.startsWith("systemctl")).at(-1), "systemctl disable devos-sandboxd");
  // An upgrade: the previous files and record come back and the previous launcher is restarted.
  const OLD = "i-20261201000000-0000abcd";
  const up = setup({}, (prefix) => {
    const root = path.join(prefix, "root/.devos/sandbox");
    mkdirSync(path.join(root, "app"), { recursive: true });
    writeFileSync(path.join(root, "node"), "old-node");
    writeFileSync(path.join(root, "catalogue.json"), "old-catalogue");
    writeFileSync(path.join(root, "installed-build"), `${OLD}\n`);
    blockRecord(prefix);
  });
  assert.equal(up.r.status, 1);
  assert.equal(up.r.stderr, "sandboxd-install-failed record\n");
  assert.equal(readFileSync(path.join(up.root, "installed-build"), "utf8").trim(), OLD);
  assert.equal(readFileSync(path.join(up.root, "node"), "utf8"), "old-node");
  assert.ok(!existsSync(path.join(up.root, "installed-build.old")));
  assert.equal(up.calls.filter((c) => c.startsWith("systemctl")).at(-1), "systemctl start devos-sandboxd");
  assert.ok(!up.calls.some((c) => c.startsWith("docker rmi") && c.includes(OLD)));
});

test("c2-b-ii-a (pre-review 1, medium): a /run with a default ACL is refused before anything is built", { timeout: 60_000 }, () => {
  const { r, calls, root, unit } = setup({ ACL_OUT: "user::rwx\ngroup:staff:rwx\nmask::rwx\nother::---\n" });
  assert.equal(r.status, 1);
  assert.equal(r.stderr, "sandboxd-install-failed run-default-acl\n");
  assert.ok(calls.some((c) => /^getfacl -d -c -p .*\/run$/.test(c)));
  assert.ok(!calls.some((c) => c.startsWith("docker build") || c.startsWith("systemctl")));
  assert.ok(!existsSync(unit));
  assert.deepEqual(readdir(root), []);
  // Codex PR426-r1 (2): no getfacl on the host means the absence of an ACL cannot be proved: refused before anything runs.
  const none = setup({ GETFACL: "/nonexistent/getfacl" });
  assert.equal(none.r.status, 1);
  assert.equal(none.r.stderr, "sandboxd-install-failed getfacl-missing\n");
  assert.ok(!none.calls.some((c) => c.startsWith("docker build") || c.startsWith("systemctl")));
  assert.deepEqual(readdir(none.root), []);
});

test("c2-b-ii-a (pre-review 1, medium): a started service that never publishes its socket fails the install", { timeout: 60_000 }, () => {
  const { r, calls } = setup({ NO_SOCKET: "1" });
  assert.equal(r.status, 1);
  assert.equal(r.stderr, "sandboxd-install-failed no-socket\n");
  const sc = calls.filter((c) => c.startsWith("systemctl"));
  assert.deepEqual(sc.slice(-2), ["systemctl daemon-reload", "systemctl disable devos-sandboxd"]);
});

test("c2-b-ii-a (pre-review 1, medium): a failed upgrade restores the previous unit, files and catalogue and restarts them", { timeout: 60_000 }, () => {
  const seed = (prefix) => {
    const root = path.join(prefix, "root/.devos/sandbox");
    mkdirSync(path.join(root, "app/dist"), { recursive: true });
    writeFileSync(path.join(root, "node"), "old-node");
    writeFileSync(path.join(root, "app/dist/sandboxd-main.js"), "old-app");
    writeFileSync(path.join(root, "catalogue.json"), "old-catalogue");
    writeFileSync(path.join(root, "installed-build"), "i-20261201000000-0000abcd\n");
    mkdirSync(path.join(prefix, "etc/systemd/system"), { recursive: true });
    writeFileSync(path.join(prefix, "etc/systemd/system/devos-sandboxd.service"), "old-unit");
  };
  for (const env of [{ NO_SOCKET: "1" }, { SYSTEMCTL_FAIL: "enable" }, { SYSTEMCTL_FAIL: "daemon-reload" }]) {
    const { r, calls, root, unit } = setup(env, seed);
    assert.equal(r.status, 1, JSON.stringify(env));
    assert.equal(readFileSync(path.join(root, "node"), "utf8"), "old-node");
    assert.equal(readFileSync(path.join(root, "app/dist/sandboxd-main.js"), "utf8"), "old-app");
    assert.equal(readFileSync(path.join(root, "catalogue.json"), "utf8"), "old-catalogue");
    assert.equal(readFileSync(unit, "utf8"), "old-unit");
    assert.equal(calls.filter((c) => c.startsWith("systemctl")).at(-1), "systemctl start devos-sandboxd");
    assert.deepEqual(readdir(root), ["app", "catalogue.json", "installed-build", "node"]);
    assert.ok(!existsSync(`${unit}.old`));
  }
  // A good upgrade replaces all three and keeps no `.old` copy.
  const ok = setup({}, seed);
  assert.equal(ok.r.status, 0, ok.r.stderr);
  assert.notEqual(readFileSync(path.join(ok.root, "catalogue.json"), "utf8"), "old-catalogue");
  assert.deepEqual(readdir(ok.root), ["app", "catalogue.json", "installed-build", "node"]);
  assert.ok(!existsSync(`${ok.unit}.old`));
});

test("c2-b-ii-a (pre-review 2, low): a launcher still running after the stop fails the install and restores the previous one", { timeout: 60_000 }, () => {
  const seed = (prefix) => {
    const root = path.join(prefix, "root/.devos/sandbox");
    mkdirSync(path.join(root, "app"), { recursive: true });
    writeFileSync(path.join(root, "node"), "old-node");
    writeFileSync(path.join(root, "catalogue.json"), "old-catalogue");
    writeFileSync(path.join(root, "installed-build"), "i-20261201000000-0000abcd\n");
  };
  const { r, calls, root } = setup({ IS_ACTIVE: "active" }, seed);
  assert.equal(r.status, 1);
  assert.equal(r.stderr, "sandboxd-install-failed stop\nsandboxd-install-rollback-unproven\n");
  assert.equal(readFileSync(path.join(root, "node"), "utf8"), "old-node");
  assert.equal(readFileSync(path.join(root, "catalogue.json"), "utf8"), "old-catalogue");
  assert.ok(!calls.includes("systemctl enable --now devos-sandboxd"));
});

/** The paths a .dockerignore excludes (its `!` lines re-include exact paths only), enough for this repo's file. */
function ignored(rel, patterns) {
  let out = false;
  for (const raw of patterns) {
    const neg = raw.startsWith("!");
    const pat = neg ? raw.slice(1) : raw;
    const segs = rel.split("/");
    const hit = pat.startsWith("**/") ? segs.includes(pat.slice(3)) : rel === pat || rel.startsWith(`${pat}/`);
    if (hit) out = !neg;
  }
  return out;
}

test("c2-b-ii-a (pre-review 2, high): every COPY source of the three images is in the build context the installer passes", () => {
  const script = readFileSync(SCRIPT, "utf8");
  const builds = [...script.matchAll(/build -q -f "\$REPO\/([^"]+)" .* -t \S+ "\$REPO(\/[^"]*)?"/g)];
  assert.equal(builds.length, 3);
  for (const [, dockerfile, ctxRel] of builds) {
    const ctx = path.join(REPO, ctxRel ?? "");
    const own = path.join(ctx, ".dockerignore");
    const patterns = existsSync(own) ? readFileSync(own, "utf8").split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#")) : [];
    const df = readFileSync(path.join(REPO, dockerfile), "utf8");
    for (const m of df.matchAll(/^COPY (?!--from)(.+)$/gm)) {
      const srcs = m[1].trim().split(/\s+/).slice(0, -1);
      for (const src of srcs) {
        assert.ok(existsSync(path.join(ctx, src)), `${dockerfile}: ${src} is not in its context`);
        assert.ok(!ignored(src, patterns), `${dockerfile}: ${src} is excluded by ${own}`);
      }
    }
  }
});

test("c2-b-ii-a (pre-review 3, medium): an install never moves the names the live catalogue pins; old tags go only after a good install", { timeout: 120_000 }, () => {
  const OLD = "i-20261201000000-0000abcd";
  const seed = (prefix) => {
    const root = path.join(prefix, "root/.devos/sandbox");
    mkdirSync(path.join(root, "app"), { recursive: true });
    writeFileSync(path.join(root, "node"), "old-node");
    writeFileSync(path.join(root, "catalogue.json"), "old-catalogue");
    writeFileSync(path.join(root, "installed-build"), `${OLD}\n`);
  };
  // Every build is tagged under its own install tag, never the bare names.
  const ok = setup({}, seed);
  assert.equal(ok.r.status, 0, ok.r.stderr);
  const builds = ok.calls.filter((c) => c.startsWith("docker build"));
  assert.ok(builds.every((c) => !/ -t ghcr\.io\/devos\/sandbox-(agent|egress) /.test(c)));
  const build = readFileSync(path.join(ok.root, "installed-build"), "utf8").trim();
  assert.match(build, /^i-[0-9]{14}-[0-9a-f]{8}$/);
  assert.ok(builds.filter((c) => c.includes(`:${build} `)).length === 2);
  // The previous install's tags are removed after the good install, and this install's kept.
  assert.ok(ok.calls.includes(`docker rmi ghcr.io/devos/sandbox-agent:${OLD} ghcr.io/devos/sandbox-egress:${OLD}`));
  assert.ok(!ok.calls.some((c) => c.startsWith("docker rmi") && c.includes(build)));
  // A failed install (before or after the stop) removes only its own tags; the old ones and the record stay.
  for (const env of [{ BAD_CONFIG: "agent" }, { NO_SOCKET: "1" }]) {
    const bad = setup(env, seed);
    assert.equal(bad.r.status, 1);
    const rmi = bad.calls.filter((c) => c.startsWith("docker rmi"));
    assert.equal(rmi.length, 1, JSON.stringify(env));
    assert.ok(!rmi[0].includes(OLD));
    assert.match(rmi[0], /^docker rmi ghcr\.io\/devos\/sandbox-agent:i-[0-9]{14}-[0-9a-f]{8} ghcr\.io\/devos\/sandbox-egress:i-/);
    assert.equal(readFileSync(path.join(bad.root, "installed-build"), "utf8").trim(), OLD);
  }
});

test("c2-b-ii-a (Codex PR424-r2 (1)/(2)): the backups the rollback trusts are made whole before the stop", { timeout: 120_000 }, () => {
  const seed = (prefix) => {
    const root = path.join(prefix, "root/.devos/sandbox");
    mkdirSync(path.join(root, "app/dist"), { recursive: true });
    writeFileSync(path.join(root, "node"), "old-node");
    writeFileSync(path.join(root, "app/dist/sandboxd-main.js"), "old-app");
    writeFileSync(path.join(root, "catalogue.json"), "old-catalogue");
    writeFileSync(path.join(root, "installed-build"), "i-20261201000000-0000abcd\n");
    mkdirSync(path.join(prefix, "etc/systemd/system"), { recursive: true });
    writeFileSync(path.join(prefix, "etc/systemd/system/devos-sandboxd.service"), "old-unit");
    // A stale backup a crashed earlier install left behind.
    writeFileSync(path.join(prefix, "etc/systemd/system/devos-sandboxd.service.old"), "stale-unit");
  };
  // (1) A stale backup is replaced before the stop, so a failed start restores the unit that ran, never the stale one.
  // (A failed stop now moves nothing at all: PR424-r3 (2), tested below.)
  const stop = setup({ NO_SOCKET: "1" }, seed);
  assert.equal(stop.r.status, 1);
  assert.equal(stop.r.stderr, "sandboxd-install-failed no-socket\n");
  assert.equal(readFileSync(stop.unit, "utf8"), "old-unit");
  assert.ok(!existsSync(`${stop.unit}.old`));
  // (1) With no unit installed, a stale backup is removed too: a failed start never puts it in place of the new unit.
  const fresh = setup({ NO_SOCKET: "1" }, (prefix) => {
    mkdirSync(path.join(prefix, "etc/systemd/system"), { recursive: true });
    writeFileSync(path.join(prefix, "etc/systemd/system/devos-sandboxd.service.old"), "stale-unit");
  });
  assert.equal(fresh.r.status, 1);
  assert.equal(fresh.r.stderr, "sandboxd-install-failed no-socket\n");
  assert.notEqual(readFileSync(fresh.unit, "utf8"), "stale-unit");
  assert.ok(!existsSync(`${fresh.unit}.old`));
  // (2) A backup that cannot be written whole fails before anything is stopped, and the unit is never replaced by it.
  const part = setup({ FAIL_BACKUP: "1" }, seed);
  assert.equal(part.r.status, 1);
  assert.equal(part.r.stderr, "sandboxd-install-failed backup\n");
  assert.equal(readFileSync(part.unit, "utf8"), "old-unit");
  assert.ok(!part.calls.some((c) => /^systemctl (stop|enable|start|disable|daemon-reload)/.test(c)));
  assert.equal(readFileSync(path.join(part.root, "node"), "utf8"), "old-node");
  assert.equal(readFileSync(path.join(part.root, "catalogue.json"), "utf8"), "old-catalogue");
});

test("c2-b-ii-a (pre-review of the PR424-r2 fix, medium 1): a record backup that cannot be cleared after the stop rolls back", { timeout: 60_000 }, () => {
  const { r, calls, root, unit } = setup({}, (prefix) => {
    const root = path.join(prefix, "root/.devos/sandbox");
    mkdirSync(path.join(root, "app/dist"), { recursive: true });
    writeFileSync(path.join(root, "node"), "old-node");
    writeFileSync(path.join(root, "app/dist/sandboxd-main.js"), "old-app");
    writeFileSync(path.join(root, "catalogue.json"), "old-catalogue");
    writeFileSync(path.join(root, "installed-build"), "i-20261201000000-0000abcd\n");
    // A directory where the record backup goes: `rm -f` of it fails.
    mkdirSync(path.join(root, "installed-build.old/x"), { recursive: true });
    mkdirSync(path.join(prefix, "etc/systemd/system"), { recursive: true });
    writeFileSync(path.join(prefix, "etc/systemd/system/devos-sandboxd.service"), "old-unit");
  });
  assert.equal(r.status, 1);
  assert.equal(r.stderr, "sandboxd-install-failed record\n");
  assert.equal(readFileSync(path.join(root, "node"), "utf8"), "old-node");
  assert.equal(readFileSync(path.join(root, "catalogue.json"), "utf8"), "old-catalogue");
  assert.equal(readFileSync(path.join(root, "installed-build"), "utf8"), "i-20261201000000-0000abcd\n");
  assert.equal(readFileSync(unit, "utf8"), "old-unit");
  assert.equal(calls.filter((c) => c.startsWith("systemctl")).at(-1), "systemctl start devos-sandboxd");
});

test("c2-b-ii-a-1 (Codex PR424-r3 (2)): a rollback that cannot prove the new launcher stopped moves nothing and keeps its tags", { timeout: 60_000 }, () => {
  const seed = (prefix) => {
    const root = path.join(prefix, "root/.devos/sandbox");
    mkdirSync(path.join(root, "app/dist"), { recursive: true });
    writeFileSync(path.join(root, "node"), "old-node");
    writeFileSync(path.join(root, "app/dist/sandboxd-main.js"), "old-app");
    writeFileSync(path.join(root, "catalogue.json"), "old-catalogue");
    writeFileSync(path.join(root, "installed-build"), "i-20261201000000-0000abcd\n");
    mkdirSync(path.join(prefix, "etc/systemd/system"), { recursive: true });
    writeFileSync(path.join(prefix, "etc/systemd/system/devos-sandboxd.service"), "old-unit");
  };
  // The new launcher starts and never serves; the rollback's stop then fails (the fake fails every stop after the first).
  const { r, calls, root, unit } = setup({ NO_SOCKET: "1", FAIL_SECOND_STOP: "1" }, seed);
  assert.equal(r.status, 1);
  assert.equal(r.stderr, "sandboxd-install-failed no-socket\nsandboxd-install-rollback-unproven\n");
  // The new files stay in place under the launcher that may run from them; nothing old is moved over them.
  assert.notEqual(readFileSync(path.join(root, "catalogue.json"), "utf8"), "old-catalogue");
  assert.notEqual(readFileSync(unit, "utf8"), "old-unit");
  assert.ok(existsSync(path.join(root, "catalogue.json.old")));
  // This install's tags are kept (the EXIT trap removes none), and the old launcher is not restarted.
  assert.ok(!calls.some((c) => /^docker rmi .*:i-/.test(c)));
  assert.ok(!calls.includes("systemctl start devos-sandboxd"));
  // The next install refuses to run past an unproven rollback, before it builds or stops anything.
  assert.ok(existsSync(path.join(root, "rollback-unproven")));
  const next = setup({}, (prefix) => { seed(prefix); writeFileSync(path.join(prefix, "root/.devos/sandbox/rollback-unproven"), ""); });
  assert.equal(next.r.status, 1);
  assert.equal(next.r.stderr, "sandboxd-install-failed previous-unproven\n");
  assert.ok(!next.calls.some((c) => c.startsWith("docker build") || c.startsWith("systemctl")));
  // A proved stop still restores the previous install and removes this install's tags.
  const ok = setup({ NO_SOCKET: "1" }, seed);
  assert.equal(ok.r.stderr, "sandboxd-install-failed no-socket\n");
  assert.equal(readFileSync(path.join(ok.root, "catalogue.json"), "utf8"), "old-catalogue");
  assert.ok(ok.calls.some((c) => /^docker rmi ghcr\.io\/devos\/sandbox-agent:i-[0-9]{14}-[0-9a-f]{8} /.test(c)));
});

test("c2-b-ii-a-1 (Codex PR424-r3 (3)): the unit's one-instance lock is in root's own directory, never in /run/lock or the RuntimeDirectory", () => {
  const unitText = readFileSync(path.join(REPO, "scripts/server/sandboxd/devos-sandboxd.service"), "utf8");
  const exec = unitText.split("\n").filter((l) => l.startsWith("ExecStart="));
  assert.equal(exec.length, 1);
  assert.match(exec[0], /^ExecStart=\/usr\/bin\/flock --nonblock --conflict-exit-code 75 \/root\/\.devos\/sandboxd\.lock /);
  // Pre-review of c2-b-ii-a-1 (medium): systemd removes the RuntimeDirectory on every stop, so a lock there excludes nothing.
  assert.ok(!exec[0].includes("/run/"));
  assert.ok(!unitText.split("\n").filter((l) => !l.startsWith("#")).some((l) => l.includes("/run/lock")));
  assert.ok(unitText.split("\n").includes("RuntimeDirectory=devos-sandbox"));
});

test("c2-b-ii-a-1 (Codex PR426-r1 (1)): a rollback whose restore fails releases no tag and restarts nothing", { timeout: 120_000 }, () => {
  const seed = (prefix) => {
    const root = path.join(prefix, "root/.devos/sandbox");
    mkdirSync(path.join(root, "app/dist"), { recursive: true });
    writeFileSync(path.join(root, "node"), "old-node");
    writeFileSync(path.join(root, "app/dist/sandboxd-main.js"), "old-app");
    writeFileSync(path.join(root, "catalogue.json"), "old-catalogue");
    writeFileSync(path.join(root, "installed-build"), "i-20261201000000-0000abcd\n");
    mkdirSync(path.join(prefix, "etc/systemd/system"), { recursive: true });
    writeFileSync(path.join(prefix, "etc/systemd/system/devos-sandboxd.service"), "old-unit");
  };
  // The stop is proved, then one restore fails: the catalogue, the launcher binary or the unit.
  for (const fail of ["catalogue.json.old", "node.old", "devos-sandboxd.service.old"]) {
    const { r, calls, root } = setup({ NO_SOCKET: "1", FAIL_RESTORE: fail }, seed);
    assert.equal(r.status, 1, fail);
    assert.equal(r.stderr, "sandboxd-install-failed no-socket\nsandboxd-install-rollback-unproven\n", fail);
    assert.ok(existsSync(path.join(root, "rollback-unproven")), fail);
    // The tags stay (the files on disk may pin them) and the old launcher is not started.
    assert.ok(!calls.some((c) => /^docker rmi .*:i-/.test(c)), fail);
    assert.ok(!calls.includes("systemctl start devos-sandboxd"), fail);
  }
});

test("c2-b-ii-a-1 (Codex PR426-r2 (1)): a RuntimeDirectory left with extended ACL entries is refused after the stop, and rolled back", { timeout: 120_000 }, () => {
  const seed = (prefix) => {
    const root = path.join(prefix, "root/.devos/sandbox");
    mkdirSync(path.join(root, "app/dist"), { recursive: true });
    writeFileSync(path.join(root, "node"), "old-node");
    writeFileSync(path.join(root, "app/dist/sandboxd-main.js"), "old-app");
    writeFileSync(path.join(root, "catalogue.json"), "old-catalogue");
    writeFileSync(path.join(root, "installed-build"), "i-20261201000000-0000abcd\n");
    mkdirSync(path.join(prefix, "etc/systemd/system"), { recursive: true });
    writeFileSync(path.join(prefix, "etc/systemd/system/devos-sandboxd.service"), "old-unit");
    // systemd would reuse this directory: it survived the stop.
    mkdirSync(path.join(prefix, "run/devos-sandbox"), { recursive: true });
  };
  const bad = setup({ RUNDIR_ACL_OUT: "user::rwx\nuser:mallory:--x\ngroup::r-x\nmask::r-x\nother::---\ndefault:user:mallory:rw-\n" }, seed);
  assert.equal(bad.r.status, 1);
  assert.equal(bad.r.stderr, "sandboxd-install-failed run-dir-acl\n");
  assert.ok(bad.calls.some((c) => /^getfacl -s -c -p .*\/run\/devos-sandbox$/.test(c)));
  assert.ok(!bad.calls.some((c) => c.startsWith("systemctl enable")));
  // Pre-review of the fix (medium): the old launcher is never restarted into the refused directory.
  assert.ok(!bad.calls.includes("systemctl start devos-sandboxd"));
  // The proved rollback restores the previous install and removes the mark written before the stop.
  assert.equal(readFileSync(path.join(bad.root, "catalogue.json"), "utf8"), "old-catalogue");
  assert.ok(!existsSync(path.join(bad.root, "rollback-unproven")));
  // A symlink in its place is refused (and nothing is removed through it).
  const link = setup({}, (prefix) => { seed(prefix); rmSync(path.join(prefix, "run/devos-sandbox"), { recursive: true }); mkdirSync(path.join(prefix, "elsewhere")); writeFileSync(path.join(prefix, "elsewhere/sandbox.sock"), "x"); symlinkSync(path.join(prefix, "elsewhere"), path.join(prefix, "run/devos-sandbox")); });
  assert.equal(link.r.stderr, "sandboxd-install-failed run-dir\n");
  assert.ok(existsSync(path.join(link.root, "../../../elsewhere/sandbox.sock")));
  assert.ok(!link.calls.includes("systemctl start devos-sandboxd"));
  // A surviving directory with base entries only is accepted.
  const ok = setup({}, seed);
  assert.equal(ok.r.status, 0, ok.r.stderr);
});

test("c2-b-ii-a-1 (Codex PR426-r2 (2)): the recovery mark is written before the stop, so a failed restore leaves the host marked whatever a late mark write does", { timeout: 120_000 }, () => {
  const seed = (prefix) => {
    const root = path.join(prefix, "root/.devos/sandbox");
    mkdirSync(path.join(root, "app/dist"), { recursive: true });
    writeFileSync(path.join(root, "node"), "old-node");
    writeFileSync(path.join(root, "app/dist/sandboxd-main.js"), "old-app");
    writeFileSync(path.join(root, "catalogue.json"), "old-catalogue");
    writeFileSync(path.join(root, "installed-build"), "i-20261201000000-0000abcd\n");
    mkdirSync(path.join(prefix, "etc/systemd/system"), { recursive: true });
    writeFileSync(path.join(prefix, "etc/systemd/system/devos-sandboxd.service"), "old-unit");
  };
  // The mark exists when the stop runs.
  const seen = setup({ NO_SOCKET: "1", FAIL_RESTORE: "catalogue.json.old", MARK_AT_STOP: "1" }, seed);
  assert.equal(seen.r.status, 1);
  assert.ok(existsSync(path.join(seen.root, "rollback-unproven")));
  assert.ok(seen.calls.includes("mark-present-at-stop"), "the mark was on disk before the stop");
  // A good install leaves no mark.
  const good = setup({}, seed);
  assert.equal(good.r.status, 0, good.r.stderr);
  assert.ok(!existsSync(path.join(good.root, "rollback-unproven")));
});
