// M3.1 c2-b-ii-a (docs/modules/M3.1.md, decisions A–D, AT16, AT16b, AT16s, AT16v, AT16w): scripts/server/install-sandboxd.sh
// against a recording fake `docker`, `systemctl` and `getfacl` and a fake /proc under a temporary prefix. The fake `docker cp`
// copies the real node binary and the real built package, so the catalogue step runs the package's own readCatalogue; the
// fake `systemctl start` runs a fake launcher on the socket and writes the started process's identity from the drop-in.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { realpathSync, mkdtempSync, writeFileSync, readFileSync, chmodSync, existsSync, mkdirSync, rmSync, symlinkSync, readlinkSync, statSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const SCRIPT = path.join(REPO, "scripts/server/install-sandboxd.sh");
const PKG = path.join(REPO, "packages/sandbox");
const AGENT = "ghcr.io/devos/sandbox-agent@sha256:" + "a".repeat(64);
const EGRESS = "ghcr.io/devos/sandbox-egress@sha256:" + "b".repeat(64);
const REAL_MKDIR = spawnSync("sh", ["-c", "command -v mkdir"], { encoding: "utf8" }).stdout.trim();
const REAL_REALPATH = spawnSync("sh", ["-c", "command -v realpath"], { encoding: "utf8" }).stdout.trim();
/** One installer run's limit: well under each test's own (60–120 s), so a hang names its case. */
const SPAWN_LIMIT_MS = 45_000;

/** Every run's temporary directory (each holds a copy of node) is removed when the suite ends. */
const made = [];
after(() => {
  for (const d of made) rmSync(d, { recursive: true, force: true });
});
/** A fake docker: every call is logged; `FAIL` names a subcommand that exits 1, `FAIL_BUILD` a Dockerfile whose build fails, `FAIL_NET` fails `network …`, `BAD_CONFIG` an image whose config every run refuses, `DIGESTS` the RepoDigests answer. */
function setup(env = {}, pre = () => {}) {
  // Design note "One boundary for signals, one rule for paths" (b): the installer requires its install root's real path to
  // be the literal one, so the prefix itself is a real path (a linked temporary directory would fail every run).
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "devos-install-")));
  made.push(dir);
  const bin = path.join(dir, "bin");
  mkdirSync(bin);
  const log = path.join(dir, "calls.log");
  writeFileSync(path.join(bin, "docker"), `#!/bin/sh
echo "docker $*" >> "${log}"
echo "host=$DOCKER_HOST context=$DOCKER_CONTEXT config=$DOCKER_CONFIG others=$(env | sed -n 's/^\\(DOCKER_[A-Z_]*\\|BUILDX_[A-Z_]*\\|BUILDKIT_[A-Z_]*\\)=.*/\\1/p' | grep -vx 'DOCKER_HOST\\|DOCKER_CONFIG' | sort | tr '\\n' ,)" >> "${log}.env"
[ "$1" = "$FAIL" ] && exit 1
# FAIL_RMI: \`rmi\` fails (a daemon outage at cleanup, Codex PR431-r1 (1)).
[ "$1" = rmi ] && [ -n "$FAIL_RMI" ] && exit 1
# KILL_AT_BUILD: SIGTERM to the installer during the first build, a call made under \`d … >/dev/null 2>&1\`.
if [ "$1" = build ] && [ -n "$KILL_AT_BUILD" ]; then kill -TERM "$(cut -d' ' -f4 /proc/$PPID/stat)"; sleep 1; fi
if [ "$1" = build ] && [ -n "$FAIL_BUILD" ]; then case "$*" in *"$FAIL_BUILD"*) exit 1 ;; esac; fi
[ "$1" = network ] && [ -n "$FAIL_NET" ] && exit 1
case "$1" in
  cp)
    case "$2" in
      # BAD_NODE: the extracted /node does not run. NO_MAIN: /app has no launcher entry point. STUB_APP: /app's index.js is a
      # stub whose readCatalogue refuses (\`refuse\`) or records the catalogue it was given (\`record\`).
      *:/node) if [ -n "$BAD_NODE" ]; then printf '#!/bin/sh\nexit 1\n' > "$3"; else cp "${process.execPath}" "$3"; fi ;;
      *:/app) mkdir -p "$3" && cp -r "${PKG}/dist" "$3/dist" && cp "${PKG}/package.json" "$3/"
        [ -n "$NO_MAIN" ] && rm -f "$3/dist/sandboxd-main.js"
        case "$STUB_APP" in
          refuse) printf 'export function checkImageConfig() {}\nexport function readCatalogue() { throw new Error("refused"); }\n' > "$3/dist/index.js" ;;
          record) printf 'import { writeFileSync } from "node:fs";\nexport function checkImageConfig() {}\nexport function readCatalogue(c) { writeFileSync("${dir}/catalogue-seen.json", JSON.stringify(c)); }\n' > "$3/dist/index.js" ;;
        esac ;;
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
    # RepoDigests, one per line (the installer's \`{{range .RepoDigests}}{{println .}}{{end}}\`). DIGESTS: \`none\` (an image
    # ID only, no repository digest), \`alias\` (an alias in another repository first, Codex PR430-r3 (1)), \`two\` (two
    # digests in this repository), \`short\` (not 64 hex digits), \`prefix\` (a repository whose name only starts with this one).
    case "$5" in
      ghcr.io/devos/sandbox-agent:i-*) own="${AGENT}"; repo=ghcr.io/devos/sandbox-agent ;;
      ghcr.io/devos/sandbox-egress:i-*) own="${EGRESS}"; repo=ghcr.io/devos/sandbox-egress ;;
      *) exit 1 ;;
    esac
    case "$DIGESTS" in
      none) printf '\n' ;;
      alias) printf 'example.org/mirror/other@sha256:%s\n%s\n' "${"d".repeat(64)}" "$own" ;;
      two) printf '%s\n%s@sha256:%s\n' "$own" "$repo" "${"e".repeat(64)}" ;;
      short) printf '%s@sha256:abc\n' "$repo" ;;
      prefix) printf '%s-x@sha256:%s\n' "$repo" "${"f".repeat(64)}" ;;
      *) printf '%s\n' "$own" ;;
    esac ;;
esac
exit 0
`);
  const prefix = path.join(dir, "root");
  const sock = path.join(prefix, "run/devos-sandbox/sandbox.sock");
  mkdirSync(path.join(prefix, "run"), { recursive: true });
  // A fake getfacl: prints ACL_OUT as /run's default ACL (none by default); ACL_RC makes it fail.
  // With -s (the RuntimeDirectory's extended entries, Codex PR426-r2 (1)) it prints RUNDIR_ACL_OUT instead.
  writeFileSync(path.join(bin, "getfacl"), `#!/bin/sh\necho "getfacl $*" >> "${log}"\n[ -n "$ACL_RC" ] && exit "$ACL_RC"\n[ "$1" = -s ] && { printf '%s' "$RUNDIR_ACL_OUT"; exit 0; }\nprintf '%s' "$ACL_OUT"\n`);
  // The fake launcher: answers each connection's empty request with launcher.ts's refusal, then marks `answered`.
  // It records its PID for the fake stop and exits on its own after 30 s, so no run of the suite leaves it behind.
  writeFileSync(path.join(dir, "launcher.mjs"), `import net from "node:net";
import { writeFileSync } from "node:fs";
const [sock, dir] = process.argv.slice(2);
writeFileSync(dir + "/server.pid", String(process.pid));
setTimeout(() => process.exit(0), 30_000).unref();
net.createServer({ allowHalfOpen: true }, (s) => {
  s.on("error", () => {});
  // SOCKET_HEX (Codex PR434-r2 (2)): the answer's raw bytes, so bytes that are not UTF-8 can be sent.
  s.on("end", () => { writeFileSync(dir + "/answered", ""); s.end(process.env.SOCKET_HEX ? Buffer.from(process.env.SOCKET_HEX, "hex") : process.env.SOCKET_GARBLED ? process.env.SOCKET_GARBLED + "\\n" : '{"ok":false,"error":"bad_request"}\\n'); });
}).listen(sock);
`);
  // The fake service publishes its socket on `start` unless NO_SOCKET is set (a launcher that exits at once).
  writeFileSync(path.join(bin, "systemctl"), `#!/bin/sh
echo "systemctl $*" >> "${log}"
[ "$1" = "$SYSTEMCTL_FAIL" ] && exit 1
if [ "$1" = is-active ]; then
  if [ -e "${dir}/active" ]; then st=active; else [ "$IS_ACTIVE" = none ] && exit 1; st="\${IS_ACTIVE:-inactive}"; fi
  printf '%s\n' "$st"; [ "$st" = active ] && exit 0; exit 3
fi
# FAIL_LATE_RELOAD: a reload after the unit file is gone fails; a reload that works then marks the unit unloadable.
if [ "$1" = daemon-reload ] && [ ! -e "${path.join(prefix, "etc/systemd/system/devos-sandboxd.service")}" ] && [ -e "${dir}/enabled" ]; then [ -n "$FAIL_LATE_RELOAD" ] && exit 1; touch "${dir}/reloaded"; fi
[ "$1" = disable ] && rm -f "${path.join(prefix, "etc/systemd/system/multi-user.target.wants/devos-sandboxd.service")}"
if [ "$1" = show ]; then
  # Restart (Codex PR432-r1 (1)): \`no\` while the install's runtime drop-in is there; RESTART_POLICY forces the answer.
  # The read before the start asks for both properties (not \`--value\`); PRE_POLICY replaces that answer (an operator's
  # later-sorting drop-in), in systemd's own order.
  if [ "$3" = Restart ] && [ "$4" = -p ]; then
    [ -n "$PRE_POLICY" ] && { printf '%b' "$PRE_POLICY"; exit 0; }
    if [ -e "${path.join(prefix, "run/systemd/system/devos-sandboxd.service.d/50-devos-install.conf")}" ]; then printf 'RestartForceExitStatus=\nRestart=no\n'; else printf 'RestartForceExitStatus=\nRestart=always\n'; fi
    exit 0
  fi
  if [ "$3" = Restart ]; then
    [ -n "$RESTART_POLICY" ] && { printf '%s\n' "$RESTART_POLICY"; exit 0; }
    [ -e "${path.join(prefix, "run/systemd/system/devos-sandboxd.service.d/50-devos-install.conf")}" ] && echo no || echo always
    exit 0
  fi
  # LoadState (Codex PR430-r1 (1)): \`not-found\` while the unit has no file. LOAD_STATE / LOAD_STATE_RC force the answer the
  # halt reads back once its removal is done (the unit was enabled and its file is gone).
  if [ "$3" = LoadState ]; then
    if [ ! -e "${path.join(prefix, "etc/systemd/system/devos-sandboxd.service")}" ] && [ -e "${dir}/enabled" ]; then
      [ -n "$LOAD_STATE_RC" ] && exit "$LOAD_STATE_RC"
      [ -n "\${LOAD_STATE+x}" ] && { printf '%s\n' "$LOAD_STATE"; exit 0; }
    fi
    # An enabled unit whose file is gone stays loaded until a reload succeeds (pre-review of the PR430-r1 fix, low 1).
    [ -e "${path.join(prefix, "etc/systemd/system/devos-sandboxd.service")}" ] || { [ -e "${dir}/enabled" ] && [ ! -e "${dir}/reloaded" ]; } && echo loaded || echo not-found
    exit 0
  fi
  # The one-call snapshot (Codex PR430-r1 (2)), in systemd's order, not the order asked. AFTER_ANSWER changes it once the
  # launcher has answered: \`restart-delay\` (it exited; systemd waits RestartSec), \`replaced\` (another main PID),
  # \`restarted\` (a new invocation). RESTART_AFTER_FIRST gives every snapshot after the first a new invocation (a restart
  # while the installer waits). NRESTARTS is a counter carried over from before (Codex PR430-r2 (2)), which proves nothing.
  # SNAPSHOT_RC makes the call fail.
  [ -n "$SNAPSHOT_RC" ] && exit "$SNAPSHOT_RC"
  # Whether the install's drop-in was in place at each snapshot (pre-review of the PR432-r1 fix, low 3).
  [ -e "${path.join(prefix, "run/systemd/system/devos-sandboxd.service.d/50-devos-install.conf")}" ] && echo 1 >> "${dir}/dropin-snaps" || echo 0 >> "${dir}/dropin-snaps"
  if [ -e "${dir}/active" ]; then a=active; ss=running; pid=4242; else a=inactive; ss=dead; pid=0; fi
  n="\${NRESTARTS:-0}"
  inv=${"a".repeat(32)}
  [ -n "$RESTART_AFTER_FIRST" ] && [ -e "${dir}/snapped" ] && inv=${"b".repeat(32)}
  touch "${dir}/snapped"
  if [ -e "${dir}/answered" ]; then
    case "$AFTER_ANSWER" in restart-delay) a=activating; ss=auto-restart; pid=0 ;; replaced) pid=4343 ;; restarted) inv=${"c".repeat(32)} ;; esac
  fi
  printf 'MainPID=%s\nNRestarts=%s\nActiveState=%s\nSubState=%s\nInvocationID=%s\n' "$pid" "$n" "$a" "$ss" "$inv"
  exit 0
fi
# systemctl stop of a unit that is not loaded fails (exit 5), as on a fresh host; a unit whose file is gone but that still
# runs stays loaded in systemd, and its stop works.
[ "$1" = stop ] && [ ! -e "${path.join(prefix, "etc/systemd/system/devos-sandboxd.service")}" ] && [ ! -e "${dir}/active" ] && exit 5
# KILL_AT_START: the installer is sent SIGTERM while it starts the unit (its caller went away).
if [ "$1" = start ] && [ -n "$KILL_AT_START" ]; then kill -TERM "$(cut -d' ' -f4 /proc/$PPID/stat)"; fi
# FAIL_SECOND_STOP: every stop after the first fails, and the launcher keeps running.
if [ "$1" = stop ] && [ -n "$FAIL_SECOND_STOP" ]; then [ -e "${dir}/stopped-once" ] && exit 1; touch "${dir}/stopped-once"; fi
# STICKY_SECOND_STOP: every stop after the first reports success, and the launcher keeps running.
if [ "$1" = stop ] && [ -n "$STICKY_SECOND_STOP" ]; then [ -e "${dir}/stopped-once" ] && exit 0; touch "${dir}/stopped-once"; fi
if [ "$1" = stop ]; then rm -f "${dir}/active"; [ -f "${dir}/server.pid" ] && kill "$(cat "${dir}/server.pid")" 2>/dev/null; rm -f "${dir}/server.pid"; fi
# RECORD_DIR_AT_START: a directory appears at the build record's path after the installer's early check (Codex PR428-r1 (1)).
if [ "$1" = start ] && [ -n "$RECORD_DIR_AT_START" ]; then mkdir -p "${path.join(prefix, "root/.devos/sandbox/installed-build")}"; fi
# ENABLE_NO_LINK: \`enable\` exits 0 and makes no wants link.
[ "$1" = enable ] && [ -n "$ENABLE_NO_LINK" ] && exit 0
if [ "$1" = enable ]; then mkdir -p "$(dirname "${path.join(prefix, "etc/systemd/system/multi-user.target.wants/devos-sandboxd.service")}")" && ln -sfn "${path.join(prefix, "etc/systemd/system/devos-sandboxd.service")}" "${path.join(prefix, "etc/systemd/system/multi-user.target.wants/devos-sandboxd.service")}"; fi
# UNIT_STUCK / WANTS_STUCK: a non-empty directory replaces the unit file / the wants link at start, so \`rm -f\` fails there.
if [ "$1" = start ] && [ -n "$UNIT_STUCK" ]; then rm -f "${path.join(prefix, "etc/systemd/system/devos-sandboxd.service")}"; mkdir -p "${path.join(prefix, "etc/systemd/system/devos-sandboxd.service")}/x"; fi
if [ "$1" = start ] && [ -n "$WANTS_STUCK" ]; then rm -f "${path.join(prefix, "etc/systemd/system/multi-user.target.wants/devos-sandboxd.service")}"; mkdir -p "${path.join(prefix, "etc/systemd/system/multi-user.target.wants/devos-sandboxd.service")}/x"; fi
# \`enabled\` marks the unit loaded in systemd (started or enabled): its LoadState then outlives its file until a reload.
{ [ "$1" = enable ] || [ "$1" = start ]; } && touch "${dir}/enabled"
# Whether the unit's wants link was there when the start ran (Codex PR434-r1 (2)).
if [ "$1" = start ]; then { [ -e "${path.join(prefix, "etc/systemd/system/multi-user.target.wants/devos-sandboxd.service")}" ] || [ -L "${path.join(prefix, "etc/systemd/system/multi-user.target.wants/devos-sandboxd.service")}" ]; } && echo 1 >> "${dir}/wants-at-start" || echo 0 >> "${dir}/wants-at-start"; fi
# at the marker's temp path then, so the marker write after the proof fails.
[ "$1" = start ] && [ -f "${path.join(prefix, "run/systemd/system/devos-sandboxd.service.d/50-devos-install.conf")}" ] && cp "${path.join(prefix, "run/systemd/system/devos-sandboxd.service.d/50-devos-install.conf")}" "${dir}/dropin-at-start"
# The started launcher's identity (1b-i-w, design note (d)): /proc/4242/exe and cmdline under the prefix, read from the
# drop-in's ExecStart (the new build's node and entry point, as \`flock --no-fork\` execs them). FOREIGN=current gives the
# previous launcher's files (\`current\`'s), FOREIGN=argv another command line, FOREIGN=exe-nl an exe name ending in a newline (the
# command line stays the new build's own, so only the exe check refuses it).
if [ "$1" = start ] && [ -z "$START_EXITS" ]; then
  B=$(grep -o 'builds/i-[0-9]*-[0-9a-f]*/node' "${path.join(prefix, "run/systemd/system/devos-sandboxd.service.d/50-devos-install.conf")}" 2>/dev/null | head -n 1); B="\${B%/node}"
  E="/root/.devos/sandbox/$B/node"; M="/root/.devos/sandbox/$B/app/dist/sandboxd-main.js"
  case "$FOREIGN" in current) E=/root/.devos/sandbox/current/node; M=/root/.devos/sandbox/current/app/dist/sandboxd-main.js ;; exe-nl) E="$E
" ;; esac
  mkdir -p "${path.join(prefix, "proc/4242")}" && rm -f "${path.join(prefix, "proc/4242/exe")}" && ln -s "$E" "${path.join(prefix, "proc/4242/exe")}"
  C="\${E%
}"
  if [ "$FOREIGN" = argv ]; then printf '%s\\0%s\\0--x\\0' "$C" "$M"; else printf '%s\\0%s\\0' "$C" "$M"; fi > "${path.join(prefix, "proc/4242/cmdline")}"
fi
# The fake launcher (Codex PR430-r1 (2)) listens on the socket and answers an empty request as launcher.ts does;
# SOCKET_SILENT binds the socket and closes it (a socket file with no listener), SOCKET_GARBLED is the answer line instead.
if [ "$1" = start ] && [ -z "$START_EXITS" ]; then
  touch "${dir}/active"
  if [ -n "$SOCKET_SILENT" ]; then
    mkdir -p "${path.dirname(sock)}" && python3 -c 'import socket,sys; socket.socket(socket.AF_UNIX).bind(sys.argv[1])' "${sock}"
  elif [ -z "$NO_SOCKET" ]; then
    mkdir -p "${path.dirname(sock)}"
    setsid sh -c 'sleep "\${SOCKET_DELAY:-0}"; exec "$0" "$@"' "${process.execPath}" "${path.join(dir, "launcher.mjs")}" "${sock}" "${dir}" </dev/null >/dev/null 2>&1 8>&- 9>&- &
    # SOCKET_DELAY: the listener comes up after \`start\` returns, so the installer's wait loop runs.
    [ -n "$SOCKET_DELAY" ] || { i=0; while [ ! -S "${sock}" ] && [ "$i" -lt 400 ]; do sleep 0.05; i=$((i + 1)); done; }
  fi
fi
exit 0
`);
  // A mkdir that, with KILL_AT_MKDIR, sends SIGTERM to the installer right after it made a build directory (Codex PR437-r1
  // (3): the window before STAGE names it). Every other call is the real mkdir.
  writeFileSync(path.join(bin, "mkdir"), `#!/bin/sh\ncase "$*" in *"/builds/i-"*docker-config*) [ -n "$FAIL_MKDIR_CONFIG" ] && exit 1 ;; esac\n${REAL_MKDIR} "$@" || exit $?\ncase "$*" in *"/builds/i-"*) [ -n "$KILL_AT_MKDIR" ] && case "$*" in *docker-config*) ;; *) kill -TERM "$PPID" ;; esac ;; esac\n# KILL_AT_ROOT: SIGTERM right after the first mkdir (before the lock). KILL_AT_BUILDS: right after builds is made, during its checks.\ncase "$*" in "-p -m 0700 "*/builds) [ -n "$KILL_AT_BUILDS" ] && kill -TERM "$PPID" ;; "-p "*/root/.devos/sandbox) [ -n "$KILL_AT_ROOT" ] && kill -TERM "$PPID" ;; esac\n# SWAP_AT: right after the first mkdir (root) or the builds mkdir (builds), the install root is moved and a link to it put in its place (a swap after the component checks: only the real-path rule sees it).\nR="${dir}/root/root/.devos/sandbox"\ncase "$SWAP_AT:$*" in "root:-p "*/root/.devos/sandbox|"builds:-p -m 0700 "*/builds) mv "$R" "$R.moved" && ln -s "$R.moved" "$R" ;; esac\n# SWAP_AT=root-nl (Codex PR440-r3): the same swap, to a target whose name ends in a newline.\ncase "$SWAP_AT:$*" in "root-nl:-p "*/root/.devos/sandbox) mv "$R" "$R\n" && ln -s "$R\n" "$R" ;; esac\nexit 0\n`);
  // A realpath that, with SWAP_AT=after-root-check, swaps a link in for the install root right after answering the root check
  // (Codex PR440-r2: the window before the builds mkdir). Every call is the real realpath.
  writeFileSync(path.join(bin, "realpath"), `#!/bin/sh\nR="${dir}/root/root/.devos/sandbox"\n# SWAP_AT=builds-nl (Codex PR440-r3): just before the builds real-path check (after its link checks), builds is moved to a\n# name ending in a newline and a link to it put in its place.\ncase "$SWAP_AT:$*" in "builds-nl:-e $R/builds") mv "$R/builds" "$R/builds\n" && ln -s "$R/builds\n" "$R/builds" ;; esac\n${REAL_REALPATH} "$@"; rc=$?\nR="${dir}/root/root/.devos/sandbox"\ncase "$SWAP_AT:$*" in "after-root-check:-e $R") mv "$R" "$R.moved" && ln -s "$R.moved" "$R" ;; esac\nexit $rc\n`);
  for (const f of ["docker", "getfacl", "systemctl", "mkdir", "realpath"]) chmodSync(path.join(bin, f), 0o755);
  pre(prefix);
  // Codex PR428-r1 (3)/(4): every installer run has its own time limit, under the test's, and a run that hits it fails its
  // case by name (node:test's own limit cannot interrupt a synchronous body, so this one is the real bound).
  const r = spawnSync("bash", [SCRIPT], {
    encoding: "utf8",
    timeout: SPAWN_LIMIT_MS,
    killSignal: "SIGKILL",
    env: { PATH: `${bin}:${process.env.PATH}`, SANDBOXD_PREFIX: prefix, DOCKER: path.join(bin, "docker"), SYSTEMCTL: path.join(bin, "systemctl"), GETFACL: path.join(bin, "getfacl"), SANDBOXD_SOCKET_WAIT: "2", ...env },
  });
  if (r.error) throw new Error(`installer run did not finish within ${SPAWN_LIMIT_MS} ms (${r.error.code ?? r.error.message}): ${JSON.stringify(env)}`);
  const calls = existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
  const envs = existsSync(`${log}.env`) ? readFileSync(`${log}.env`, "utf8").trim().split("\n") : [];
  return { r, calls, envs, dir, prefix, root: path.join(prefix, "root/.devos/sandbox"), unit: path.join(prefix, "etc/systemd/system/devos-sandboxd.service") };
}

/** Every entry under the install root (staging directories included: none may be left). */
function readdir(dir) {
  return existsSync(dir) ? spawnSync("ls", ["-A", dir], { encoding: "utf8" }).stdout.trim().split("\n").filter(Boolean) : [];
}
/** Nothing outside the install's own lock and root was made under the prefix: no unit, no socket directory, no `current`
 * link, and no build directory left (c2-b-ii-a-1b-i-v: at most the empty `builds` directory). */
function nothingInstalled(s, label) {
  assert.ok(!s.calls.some((c) => c.startsWith("systemctl")), label);
  assert.ok(["", "builds"].includes(readdir(s.root).join(",")), `${label}: ${readdir(s.root)}`);
  assert.deepEqual(readdir(path.join(s.root, "builds")), [], label);
  assert.ok(!existsSync(path.join(s.prefix, "etc")), label);
  assert.deepEqual(readdir(path.join(s.prefix, "run")), [], label);
}

/** AT16w (c2-b-ii-a-1b-i-w): a good run installed its own build and nothing else. `current` is a relative link to its build
 * directory, the only entry under `builds`; the record names it; the unit is installed and enabled, the proof drop-in is
 * gone, and this run's image tags are kept (the launcher serves them). Returns the build id. */
function installed(s, label) {
  assert.equal(s.r.status, 0, `${label}: ${s.r.stderr}`);
  assert.match(s.r.stdout, /^sandboxd-install-ok agent=sha256:a{64} egress=sha256:b{64}\n$/, label);
  const build = /:(i-[0-9]{14}-[0-9a-f]{8}) /.exec(s.calls.find((c) => c.includes("role.Dockerfile")))[1];
  assert.equal(readlinkSync(path.join(s.root, "current")), `builds/${build}`, label);
  assert.deepEqual(readdir(path.join(s.root, "builds")), [build], label);
  assert.deepEqual(readdir(path.join(s.root, "builds", build)), ["app", "catalogue.json", "docker-config", "node"], label);
  assert.equal(readFileSync(path.join(s.root, "installed-build"), "utf8"), `${build}\n`, label);
  assert.ok(existsSync(s.unit), label);
  assert.ok(existsSync(path.join(s.prefix, "etc/systemd/system/multi-user.target.wants/devos-sandboxd.service")), label);
  assert.ok(!existsSync(path.join(s.prefix, "run/systemd/system/devos-sandboxd.service.d/50-devos-install.conf")), label);
  assert.ok(!s.calls.some((c) => c.startsWith("docker rmi") && c.includes(`sandbox-agent:${build}`)), label);
  return build;
}

test("c2-b-ii-a-1b-i-w: a good run builds from the pinned bases, pins the local digests, checks the catalogue and installs its own build", { timeout: 60_000 }, () => {
  const s = setup();
  const { r, calls } = s;
  assert.equal(r.stderr, "");
  const build = installed(s, "good");
  // The bases are passed by digest, never by tag.
  assert.ok(calls.some((c) => /^docker build .*sandboxd\.Dockerfile --build-arg NODE_IMAGE=node:22-bookworm-slim@sha256:[0-9a-f]{64} /.test(c)));
  assert.ok(calls.some((c) => /^docker build .*proxy\.Dockerfile --build-arg NODE_IMAGE=node:22-alpine@sha256:[0-9a-f]{64} /.test(c)));
  assert.ok(calls.some((c) => /^docker build .*sandboxd\/role\.Dockerfile --build-arg NODE_IMAGE=node:22-bookworm-slim@sha256:[0-9a-f]{64} -t ghcr\.io\/devos\/sandbox-agent:i-[0-9]{14}-[0-9a-f]{8} /.test(c)));
  // Every repository digest is read, and each pinned image's config is checked by its digest name.
  assert.ok(calls.some((c) => /^docker image inspect --format \{\{range \.RepoDigests\}\}\{\{println \.\}\}\{\{end\}\} ghcr\.io\/devos\/sandbox-agent:i-/.test(c)));
  assert.ok(calls.includes(`docker image inspect --format {{json .Config}} ${AGENT}`));
  assert.ok(calls.includes(`docker image inspect --format {{json .Config}} ${EGRESS}`));
  // Decision D before any build.
  const at = (re) => calls.findIndex((c) => re.test(c));
  assert.ok(at(/^docker rm -f devos-check-/) < at(/^docker build/));
  assert.ok(at(/^docker network rm -f devos-check-/) < at(/^docker build/));
  assert.ok(!calls.some((c) => /^docker (push|pull)/.test(c)));
  // 1b-i-w: only the launcher's build tag is released, by one `rmi` before the first systemctl call; the pinned tags stay.
  assert.deepEqual(calls.filter((c) => c.startsWith("docker rmi")), [`docker rmi devos-sandboxd-build:${build}`]);
  assert.ok(at(/^docker rmi devos-sandboxd-build:/) < at(/^systemctl /));
  // The launcher's build is tagged under this run's own tag too, and extracted from it (pre-review low 2).
  assert.ok(calls.some((c) => new RegExp(`^docker build .*sandboxd\\.Dockerfile .* -t devos-sandboxd-build:${build} `).test(c)));
  // Codex PR431-r1 (2): the extraction never pulls.
  assert.ok(calls.some((c) => c.startsWith("docker create --pull=never --name ") && c.endsWith(` devos-sandboxd-build:${build} /node`)));
  assert.ok(!calls.some((c) => c.includes("devos-sandboxd-build:local")));
  // Pre-review 1 (low): the install lock is in root's own directory, not /run/lock.
  assert.ok(existsSync(path.join(s.root, "../sandboxd-install.lock")));
  assert.ok(!existsSync(path.join(s.prefix, "run/lock")));
});

test("c2-b-ii-a-1b-i-s (Codex PR430-r3 (1)): the digest is chosen by its repository, never by its position", { timeout: 120_000 }, () => {
  // An alias in another repository listed first: the catalogue repository's own digest is still the pin.
  const alias = setup({ DIGESTS: "alias" });
  installed(alias, "alias");
  assert.ok(alias.calls.includes(`docker image inspect --format {{json .Config}} ${AGENT}`));
  assert.ok(!alias.calls.some((c) => c.includes("example.org/mirror")));
  // No digest, two digests in the repository, a malformed one, or one only in a repository whose name starts with this one:
  // refused, nothing installed.
  for (const which of ["none", "two", "short", "prefix"]) {
    const s = setup({ DIGESTS: which });
    assert.equal(s.r.status, 1, which);
    assert.equal(s.r.stderr, "sandboxd-install-failed no-local-digest\n", which);
    assert.equal(s.r.stdout, "", which);
    assert.ok(!s.calls.some((c) => c.includes("{{json .Config}}")), which);
    nothingInstalled(s, which);
  }
});

test("c2-b-ii-a: each failing step stops the install with its own fixed reason and installs nothing", { timeout: 120_000 }, () => {
  for (const [env, reason] of [[{ ACL_RC: "1" }, "run-acl-unreadable"], [{ NO_MAIN: "1" }, "extract"], [{ BAD_NODE: "1" }, "node-version"], [{ STUB_APP: "refuse" }, "catalogue"], [{ FAIL: "rm" }, "rm-missing"], [{ FAIL_NET: "1" }, "network-rm-missing"], [{ FAIL: "build" }, "build-launcher"], [{ FAIL: "create" }, "extract"], [{ FAIL: "cp" }, "extract"], [{ FAIL_BUILD: "proxy.Dockerfile" }, "build-proxy"], [{ FAIL_BUILD: "role.Dockerfile" }, "build-role"]]) {
    const s = setup(env);
    assert.equal(s.r.status, 1, reason);
    assert.equal(s.r.stderr, `sandboxd-install-failed ${reason}\n`);
    nothingInstalled(s, reason);
  }
});

test("c2-b-ii-a (pre-review 1, high): an image whose config every run would refuse is never staged", { timeout: 120_000 }, () => {
  for (const which of ["agent", "egress"]) {
    const s = setup({ BAD_CONFIG: which });
    assert.equal(s.r.status, 1, which);
    assert.equal(s.r.stderr, "sandboxd-install-failed image-config\n", which);
    nothingInstalled(s, which);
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
  for (const e of envs) assert.match(e, /^host=unix:\/\/\/var\/run\/docker\.sock context= config=\/.*\/root\/\.devos\/sandbox\/builds\/i-[0-9]{14}-[0-9a-f]{8}\/docker-config others=$/);
});

test("c2-b-ii-a (pre-review 1, medium): a /run with a default ACL is refused before anything is built", { timeout: 60_000 }, () => {
  const s = setup({ ACL_OUT: "user::rwx\ngroup:staff:rwx\nmask::rwx\nother::---\n" });
  assert.equal(s.r.status, 1);
  assert.equal(s.r.stderr, "sandboxd-install-failed run-default-acl\n");
  assert.ok(s.calls.some((c) => /^getfacl -d -c -p .*\/run$/.test(c)));
  assert.ok(!s.calls.some((c) => c.startsWith("docker build")));
  nothingInstalled(s, "acl");
  // Codex PR426-r1 (2): no getfacl on the host means the absence of an ACL cannot be proved: refused before anything runs.
  const none = setup({ GETFACL: "/nonexistent/getfacl" });
  assert.equal(none.r.status, 1);
  assert.equal(none.r.stderr, "sandboxd-install-failed getfacl-missing\n");
  assert.ok(!none.calls.some((c) => c.startsWith("docker ")));
  nothingInstalled(none, "no getfacl");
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

test("c2-b-ii-a-1b-i-s (pre-review 3, medium): a run never moves the names a live catalogue pins; the flat files are never touched; old tags go only after a good install", { timeout: 120_000 }, () => {
  const OLD = "i-20261201000000-0000abcd";
  const seed = (prefix) => {
    const root = path.join(prefix, "root/.devos/sandbox");
    mkdirSync(path.join(root, "app"), { recursive: true });
    writeFileSync(path.join(root, "node"), "old-node");
    writeFileSync(path.join(root, "catalogue.json"), "old-catalogue");
    writeFileSync(path.join(root, "installed-build"), `${OLD}\n`);
  };
  for (const env of [{}, { BAD_CONFIG: "agent" }, { DIGESTS: "two" }]) {
    const s = setup(env, seed);
    const label = JSON.stringify(env);
    // Every build is tagged under this run's own tag, never the bare names; only this run's own tags are removed.
    const builds = s.calls.filter((c) => c.startsWith("docker build"));
    assert.ok(builds.every((c) => !/ -t ghcr\.io\/devos\/sandbox-(agent|egress) /.test(c)), label);
    const rmi = s.calls.filter((c) => c.startsWith("docker rmi"));
    // The previous flat files (no merged installer writes them) are never touched by a good or a failed run.
    assert.equal(readFileSync(path.join(s.root, "node"), "utf8"), "old-node", label);
    assert.equal(readFileSync(path.join(s.root, "catalogue.json"), "utf8"), "old-catalogue", label);
    if (!Object.keys(env).length) {
      // 1b-i-w: a good run releases its launcher build tag, then, after its record, the previous build's pinned tags.
      const build = installed(s, label);
      assert.deepEqual(rmi, [`docker rmi devos-sandboxd-build:${build}`, `docker rmi ghcr.io/devos/sandbox-agent:${OLD} ghcr.io/devos/sandbox-egress:${OLD}`], label);
      assert.deepEqual(readdir(s.root), ["app", "builds", "catalogue.json", "current", "installed-build", "node"], label);
      continue;
    }
    assert.equal(rmi.length, 1, label);
    assert.ok(!rmi[0].includes(OLD), label);
    assert.match(rmi[0], /^docker rmi devos-sandboxd-build:i-[0-9]{14}-[0-9a-f]{8} ghcr\.io\/devos\/sandbox-agent:i-[0-9]{14}-[0-9a-f]{8} ghcr\.io\/devos\/sandbox-egress:i-[0-9]{14}-[0-9a-f]{8}$/, label);
    // A failed staging run leaves the build record untouched and installs nothing.
    assert.equal(readFileSync(path.join(s.root, "installed-build"), "utf8"), `${OLD}\n`, label);
    assert.deepEqual(readdir(s.root), ["app", "builds", "catalogue.json", "installed-build", "node"], label);
    assert.deepEqual(readdir(path.join(s.root, "builds")), [], label);
    assert.ok(!s.calls.some((c) => c.startsWith("systemctl")), label);
  }
});

test("c2-b-ii-a-1b (Codex PR426-r3 (3)): only the extraction container this install created is removed", { timeout: 120_000 }, () => {
  const extractRm = (calls) => calls.filter((c) => /^docker rm -f devos-sandboxd-extract/.test(c));
  // A failure before the create removes no container by that name.
  const early = setup({ FAIL_BUILD: "sandboxd.Dockerfile" });
  assert.equal(early.r.status, 1);
  assert.deepEqual(extractRm(early.calls), []);
  // Codex PR428-r1 (2): a create that fails (its reply lost, or a timeout after Docker made the container) still has this
  // install's own name removed by the EXIT trap: exactly the name the create used.
  const lost = setup({ FAIL: "create" });
  assert.equal(lost.r.stderr, "sandboxd-install-failed extract\n");
  const lostName = /--name (devos-sandboxd-extract-i-\d{14}-[0-9a-f]{8}) /.exec(lost.calls.find((c) => c.startsWith("docker create")))?.[1];
  assert.ok(lostName);
  assert.deepEqual(extractRm(lost.calls), [`docker rm -f ${lostName}`]);
  // A good install names the container after its own build and removes exactly that one, once.
  const ok = setup();
  assert.equal(ok.r.status, 0, ok.r.stderr);
  const create = ok.calls.find((c) => c.startsWith("docker create"));
  const name = /--name (devos-sandboxd-extract-i-\d{14}-[0-9a-f]{8}) /.exec(create)?.[1];
  assert.ok(name, create);
  assert.deepEqual(extractRm(ok.calls), [`docker rm -f ${name}`]);
  // A failed copy removes it from the EXIT trap.
  const cp = setup({ FAIL: "cp" });
  assert.equal(cp.r.stderr, "sandboxd-install-failed extract\n");
  assert.equal(extractRm(cp.calls).length, 1);
  assert.match(extractRm(cp.calls)[0], /^docker rm -f devos-sandboxd-extract-i-\d{14}-[0-9a-f]{8}$/);
});

test("c2-b-ii-a-1b-i (pre-review 3): a signal inside a redirected call still prints its fixed line; nothing is left", { timeout: 60_000 }, () => {
  // A build runs under `d … >/dev/null 2>&1`.
  const s = setup({ KILL_AT_BUILD: "1" });
  assert.equal(s.r.status, 1);
  assert.equal(s.r.stderr, "sandboxd-install-failed interrupted\n");
  nothingInstalled(s, "signal");
});

test("c2-b-ii-a-1b-i-s (pre-review, medium 1): the catalogue the built package checks names the pinned digests", { timeout: 60_000 }, () => {
  const s = setup({ STUB_APP: "record" });
  assert.equal(s.r.status, 0, s.r.stderr);
  const seen = JSON.parse(readFileSync(path.join(s.root, "../../../../catalogue-seen.json"), "utf8"));
  assert.deepEqual(seen.images, { builder: AGENT, tester: AGENT, architect: AGENT });
  assert.equal(seen.proxyImage, EGRESS);
  installed(s, "record");
});

test("c2-b-ii-a-1b-i-s (Codex PR431-r1 (1)): success is reported only after this run's tags are proved removed", { timeout: 60_000 }, () => {
  const s = setup({ FAIL_RMI: "1" });
  assert.equal(s.r.status, 1);
  assert.equal(s.r.stdout, "");
  assert.equal(s.r.stderr, "sandboxd-install-failed cleanup\n");
  // One proved removal, then the EXIT trap's best-effort retry; no staging directory is left.
  assert.equal(s.calls.filter((c) => c.startsWith("docker rmi devos-sandboxd-build:i-")).length, 2);
  nothingInstalled(s, "rmi");
  // A good run's last call is that one removal: the EXIT trap has nothing left to do.
  const ok = setup();
  assert.equal(ok.r.status, 0, ok.r.stderr);
  assert.equal(ok.calls.filter((c) => c.startsWith("docker rmi")).length, 1);
});

// AT16v (c2-b-ii-a-1b-i-v, design note "A start is proved to run the files it installs, and boot runs only the last proved
// build", M3.1 after PR434-r3): each install stages into its own build directory, never over a live one.
test("AT16v/AT16w: a run stages into its own build directory, named by its own build id, which `current` names once the start is proved", { timeout: 60_000 }, () => {
  const s = setup();
  assert.equal(s.r.status, 0, s.r.stderr);
  const tag = /:(i-[0-9]{14}-[0-9a-f]{8}) /.exec(s.calls.find((c) => c.includes("role.Dockerfile")))[1];
  const dirs = new Set(s.envs.map((e) => /\/root\/\.devos\/sandbox\/builds\/(i-[0-9]{14}-[0-9a-f]{8})\/docker-config /.exec(e)?.[1]));
  assert.deepEqual([...dirs], [tag]);
  // The copy went into that directory (the fake `docker cp` writes where it is told).
  assert.ok(s.calls.some((c) => c.endsWith(`/root/.devos/sandbox/builds/${tag}/node`) && c.startsWith("docker cp ")));
  assert.ok(s.calls.some((c) => c.endsWith(`/root/.devos/sandbox/builds/${tag}/app`) && c.startsWith("docker cp ")));
  assert.equal(installed(s, "good"), tag);
});

test("AT16v: a `builds` that is a link or not a directory is refused before anything is built, and nothing is written through it", { timeout: 120_000 }, () => {
  for (const kind of ["link", "file", "dangling"]) {
    let elsewhere = "";
    const s = setup({}, (prefix) => {
      const root = path.join(prefix, "root/.devos/sandbox");
      mkdirSync(root, { recursive: true });
      elsewhere = path.join(prefix, "elsewhere");
      if (kind === "link") { mkdirSync(elsewhere); symlinkSync(elsewhere, path.join(root, "builds")); }
      if (kind === "dangling") symlinkSync(elsewhere, path.join(root, "builds"));
      if (kind === "file") writeFileSync(path.join(root, "builds"), "x");
    });
    assert.equal(s.r.status, 1, kind);
    assert.equal(s.r.stderr, "sandboxd-install-failed setup\n", kind);
    assert.ok(!s.calls.some((c) => c.startsWith("docker ")), kind);
    if (kind === "link") assert.deepEqual(readdir(elsewhere), [], kind);
    if (kind === "dangling") assert.ok(!existsSync(elsewhere), kind);
  }
  // An existing `builds` with a wider mode is narrowed to 0700 before anything is staged in it.
  const wide = setup({}, (prefix) => mkdirSync(path.join(prefix, "root/.devos/sandbox/builds"), { recursive: true, mode: 0o777 }));
  assert.equal(wide.r.status, 0, wide.r.stderr);
  assert.equal(statSync(path.join(wide.root, "builds")).mode & 0o777, 0o700);
});

test("AT16v/AT16w: a failed run never touches another build directory or `current`; a good run switches `current` and sweeps the rest", { timeout: 120_000 }, () => {
  const OLD = "i-20261201000000-00000000";
  const seed = (prefix) => {
    const old = path.join(prefix, "root/.devos/sandbox/builds", OLD);
    mkdirSync(path.join(old, "app"), { recursive: true });
    writeFileSync(path.join(old, "node"), "old-node");
    writeFileSync(path.join(old, "catalogue.json"), "old-catalogue");
    symlinkSync(old, path.join(prefix, "root/.devos/sandbox/current"));
  };
  for (const env of [{}, { FAIL: "cp" }, { BAD_CONFIG: "agent" }, { KILL_AT_BUILD: "1" }]) {
    const s = setup(env, seed);
    const label = JSON.stringify(env);
    if (!Object.keys(env).length) { installed(s, label); continue; }
    assert.equal(s.r.status, 1, `${label}: ${s.r.stderr}`);
    assert.deepEqual(readdir(path.join(s.root, "builds")), [OLD], label);
    assert.deepEqual(readdir(path.join(s.root, "builds", OLD)), ["app", "catalogue.json", "node"], label);
    assert.equal(readFileSync(path.join(s.root, "builds", OLD, "node"), "utf8"), "old-node", label);
    assert.equal(readlinkSync(path.join(s.root, "current")), path.join(s.root, "builds", OLD), label);
    assert.ok(!s.calls.some((c) => c.startsWith("systemctl")), label);
  }
});

test("AT16v (Codex PR437-r1 (3)): a signal right after the build directory is made fails `interrupted` and leaves no build directory", { timeout: 60_000 }, () => {
  const s = setup({ KILL_AT_MKDIR: "1" });
  assert.equal(s.r.status, 1, s.r.stderr);
  assert.equal(s.r.stderr, "sandboxd-install-failed interrupted\n");
  // Codex PR437-r2 (1): no Docker call at all (the EXIT trap's `rmi` is armed only once DOCKER_CONFIG is set).
  assert.deepEqual(s.calls.filter((c) => c.startsWith("docker ")), []);
  nothingInstalled(s, "mkdir-window");
  // A failed client configuration (the fake mkdir fails its docker-config call) makes no Docker call either.
  const cfg = setup({ FAIL_MKDIR_CONFIG: "1" });
  assert.equal(cfg.r.stderr, "sandboxd-install-failed setup\n");
  assert.deepEqual(cfg.calls.filter((c) => c.startsWith("docker ")), []);
  nothingInstalled(cfg, "docker-config");
});

// Design note "One boundary for signals, one rule for paths" (M3.1, after Codex PR437-r3).
test("AT16v (Codex PR437-r3 (1)): a signal before the lock or during the `builds` checks fails `interrupted` with nothing left", { timeout: 60_000 }, () => {
  for (const env of [{ KILL_AT_ROOT: "1" }, { KILL_AT_BUILDS: "1" }]) {
    const label = JSON.stringify(env);
    const s = setup(env);
    assert.equal(s.r.signal, null, label);
    assert.equal(s.r.status, 1, label);
    assert.equal(s.r.stdout, "", label);
    assert.equal(s.r.stderr, "sandboxd-install-failed interrupted\n", label);
    assert.deepEqual(s.calls.filter((c) => c.startsWith("docker ")), [], label);
    nothingInstalled(s, label);
  }
});

test("AT16v (Codex PR437-r3 (2)): a linked install root, `/root/.devos` or `/root` is refused before anything is built or written through it", { timeout: 120_000 }, () => {
  for (const level of ["root/.devos/sandbox", "root/.devos", "root"]) {
    let elsewhere = "";
    const s = setup({}, (prefix) => {
      elsewhere = path.join(prefix, "elsewhere");
      mkdirSync(elsewhere);
      const at = path.join(prefix, level);
      mkdirSync(path.dirname(at), { recursive: true });
      rmSync(at, { recursive: true, force: true });
      symlinkSync(elsewhere, at);
    });
    assert.equal(s.r.status, 1, level);
    assert.equal(s.r.stderr, "sandboxd-install-failed setup\n", level);
    assert.ok(!s.calls.some((c) => c.startsWith("docker ")), level);
    // Nothing at all was made through the link (pre-review low 1): no directory, no lock, no `builds`.
    assert.deepEqual(readdir(elsewhere), [], level);
  }
});

test("AT16v (pre-review 2, low): a link swapped in above `builds` after the component checks is refused by the real-path rule", { timeout: 60_000 }, () => {
  // Codex PR440-r2: a swap right after the root real-path check, with no builds in the target (the run's own mkdir -p
  // makes it there): the run is refused before anything is staged or sent to Docker, and at most an empty builds is left.
  {
    const s = setup({ SWAP_AT: "after-root-check" });
    assert.ok(existsSync(s.root + ".moved"), "the swap happened after the root check passed");
    assert.equal(s.r.status, 1);
    assert.equal(s.r.stderr, "sandboxd-install-failed setup\n");
    assert.ok(!s.calls.some((c) => c.startsWith("docker ")));
    assert.ok(["", "builds"].includes(readdir(s.root + ".moved").join(",")));
    assert.deepEqual(readdir(path.join(s.root + ".moved", "builds")), []);
  }
  for (const at of ["root", "builds"]) {
    // Codex PR440-r1 (medium): for the swap at the builds mkdir, builds already exists with a wider mode, so a chmod
    // through the link would show.
    const s = setup({ SWAP_AT: at }, (prefix) => { if (at === "builds") mkdirSync(path.join(prefix, "root/.devos/sandbox/builds"), { recursive: true, mode: 0o755 }); });
    assert.equal(s.r.status, 1, at);
    assert.equal(s.r.stderr, "sandboxd-install-failed setup\n", at);
    assert.ok(!s.calls.some((c) => c.startsWith("docker ")), at);
    // A swap at the first mkdir is refused before the lock: nothing at all is made through the link.
    if (at === "root") assert.deepEqual(readdir(s.root + ".moved"), [], at);
    else {
      assert.deepEqual(readdir(path.join(s.root + ".moved", "builds")), [], at);
      assert.equal(statSync(path.join(s.root + ".moved", "builds")).mode & 0o777, 0o755, "a rejected path is never modified");
    }
  }
});

test("AT16v (Codex PR440-r3): a link to a target whose name ends in a newline is refused by the real-path rule", { timeout: 60_000 }, () => {
  // A command substitution strips trailing newlines; the real path is read with a sentinel, so `sandbox\n` or `builds\n`
  // never passes for the literal path.
  for (const at of ["root-nl", "builds-nl"]) {
    const s = setup({ SWAP_AT: at }, (prefix) => { if (at === "builds-nl") mkdirSync(path.join(prefix, "root/.devos/sandbox/builds"), { recursive: true, mode: 0o755 }); });
    const target = at === "root-nl" ? s.root + "\n" : path.join(s.root, "builds\n");
    assert.ok(existsSync(target), `${at}: the swap happened`);
    assert.equal(s.r.status, 1, at);
    assert.equal(s.r.stderr, "sandboxd-install-failed setup\n", at);
    assert.ok(!s.calls.some((c) => c.startsWith("docker ")), at);
    if (at === "root-nl") assert.deepEqual(readdir(target), [], at);
    else {
      assert.deepEqual(readdir(target), [], at);
      assert.equal(statSync(target).mode & 0o777, 0o755, "a rejected path is never modified");
    }
  }
});

test("AT16v (pre-review of the PR440-r1 fix, low): a linked install lock is refused and its target is left as it was", { timeout: 60_000 }, () => {
  let target = "";
  const s = setup({}, (prefix) => {
    target = path.join(prefix, "lock-target");
    writeFileSync(target, "keep");
    mkdirSync(path.join(prefix, "root/.devos"), { recursive: true });
    symlinkSync(target, path.join(prefix, "root/.devos/sandboxd-install.lock"));
  });
  assert.equal(s.r.status, 1);
  assert.equal(s.r.stderr, "sandboxd-install-failed setup\n");
  assert.ok(!s.calls.some((c) => c.startsWith("docker ")));
  assert.equal(readFileSync(target, "utf8"), "keep");
});

const PREV = "i-20261201000000-0000abcd";
/** A previous proved install: its build directory, `current` naming it (relative, as the installer makes it), its record. */
function seedPrevious(prefix) {
  const root = path.join(prefix, "root/.devos/sandbox");
  mkdirSync(path.join(root, "builds", PREV, "app"), { recursive: true });
  writeFileSync(path.join(root, "builds", PREV, "node"), "old-node");
  symlinkSync(`builds/${PREV}`, path.join(root, "current"));
  writeFileSync(path.join(root, "installed-build"), `${PREV}\n`);
}
const DROPIN_REL = "run/systemd/system/devos-sandboxd.service.d/50-devos-install.conf";

test("AT16w: the proof start runs this install's build through a drop-in that overrides only ExecStart= and the restart policy", { timeout: 60_000 }, () => {
  const s = setup({}, seedPrevious);
  const build = installed(s, "good");
  const b = `/root/.devos/sandbox/builds/${build}`;
  assert.equal(readFileSync(path.join(s.dir, "dropin-at-start"), "utf8"),
    `[Service]\nExecStart=\nExecStart=/usr/bin/flock --nonblock --no-fork --conflict-exit-code 75 /root/.devos/sandboxd.lock ${b}/node ${b}/app/dist/sandboxd-main.js\nRestart=no\nRestartForceExitStatus=\n`);
  // The drop-in was in place for every snapshot up to the switch, and gone after it.
  const snaps = readFileSync(path.join(s.dir, "dropin-snaps"), "utf8").trim().split("\n");
  assert.ok(snaps.length >= 4 && snaps[0] === "1" && snaps.at(-1) === "0", snaps.join(","));
  // The previous build is swept, and its pinned tags released, only after the record.
  assert.ok(!existsSync(path.join(s.root, "builds", PREV)));
  assert.equal(s.calls.at(-1), `docker rmi ghcr.io/devos/sandbox-agent:${PREV} ghcr.io/devos/sandbox-egress:${PREV}`);
});

test("AT16w: a start that is not this install's own (a previous launcher, another command line, a newline-named exe) fails `start-foreign` and halts; `current` keeps the previous build", { timeout: 120_000 }, () => {
  for (const foreign of ["current", "argv", "exe-nl"]) {
    const s = setup({ FOREIGN: foreign }, seedPrevious);
    assert.equal(s.r.status, 1, foreign);
    assert.equal(s.r.stderr, "sandboxd-install-failed start-foreign\nsandboxd-install-halted\n", foreign);
    assert.equal(s.r.stdout, "", foreign);
    assert.equal(readlinkSync(path.join(s.root, "current")), `builds/${PREV}`, foreign);
    assert.deepEqual(readdir(path.join(s.root, "builds")), [PREV], foreign);
    assert.equal(readFileSync(path.join(s.root, "installed-build"), "utf8"), `${PREV}\n`, foreign);
    assert.ok(!existsSync(s.unit), foreign);
    assert.ok(!existsSync(path.join(s.prefix, DROPIN_REL)), foreign);
    // No enable, and this run's tags are released once its stop is proved; the previous build's are kept.
    assert.ok(!s.calls.some((c) => c.startsWith("systemctl enable")), foreign);
    assert.ok(s.calls.some((c) => /^docker rmi ghcr\.io\/devos\/sandbox-agent:i-\d{14}-[0-9a-f]{8} /.test(c) && !c.includes(PREV)), foreign);
    assert.ok(!s.calls.some((c) => c.startsWith("docker rmi") && c.includes(PREV)), foreign);
  }
});

test("AT16w: a failed proof halts and never switches `current`; a failure after the switch halts and leaves `current` on the proved build", { timeout: 120_000 }, () => {
  for (const env of [{ SOCKET_GARBLED: "not json" }, { START_EXITS: "1" }, { KILL_AT_START: "1" }]) {
    const s = setup(env, seedPrevious);
    const label = JSON.stringify(env);
    assert.equal(s.r.status, 1, label);
    assert.match(s.r.stderr, /^sandboxd-install-failed (start-unanswered|start-exited|interrupted)\nsandboxd-install-halted\n$/, label);
    assert.equal(readlinkSync(path.join(s.root, "current")), `builds/${PREV}`, label);
    assert.deepEqual(readdir(path.join(s.root, "builds")), [PREV], label);
  }
  // `enable` makes no wants link: the proof passed, so `current` names the new build, which is kept; the halt still runs.
  const late = setup({ ENABLE_NO_LINK: "1" }, seedPrevious);
  assert.equal(late.r.status, 1);
  assert.equal(late.r.stderr, "sandboxd-install-failed enable\nsandboxd-install-halted\n");
  const build = /:(i-[0-9]{14}-[0-9a-f]{8}) /.exec(late.calls.find((c) => c.includes("role.Dockerfile")))[1];
  assert.equal(readlinkSync(path.join(late.root, "current")), `builds/${build}`);
  assert.deepEqual(readdir(path.join(late.root, "builds")).sort(), [PREV, build].sort());
  assert.equal(readFileSync(path.join(late.root, "installed-build"), "utf8"), `${PREV}\n`);
});

test("AT16w: a good install sweeps every other entry under `builds` (an unproved build, a stray file, a link as a link)", { timeout: 60_000 }, () => {
  let outside = "";
  const s = setup({}, (prefix) => {
    seedPrevious(prefix);
    const builds = path.join(prefix, "root/.devos/sandbox/builds");
    mkdirSync(path.join(builds, "i-20261202000000-0000beef", "app"), { recursive: true });
    writeFileSync(path.join(builds, ".hidden"), "x");
    outside = path.join(prefix, "outside");
    mkdirSync(outside);
    writeFileSync(path.join(outside, "keep"), "keep");
    symlinkSync(outside, path.join(builds, "i-20261203000000-0000cafe"));
  });
  installed(s, "sweep");
  assert.equal(readFileSync(path.join(outside, "keep"), "utf8"), "keep");
});
