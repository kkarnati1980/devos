// M3.1 c2-b-ii-a (docs/modules/M3.1.md, decisions A–D): scripts/server/install-sandboxd.sh against a recording fake
// `docker` and `systemctl` under a temporary prefix. The fake `docker cp` copies the real node binary and the real built
// package, so the catalogue step runs the package's own readCatalogue.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { mkdtempSync, writeFileSync, readFileSync, chmodSync, existsSync, statSync, mkdirSync, rmSync, symlinkSync, lstatSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const SCRIPT = path.join(REPO, "scripts/server/install-sandboxd.sh");
const PKG = path.join(REPO, "packages/sandbox");
const AGENT = "ghcr.io/devos/sandbox-agent@sha256:" + "a".repeat(64);
const EGRESS = "ghcr.io/devos/sandbox-egress@sha256:" + "b".repeat(64);
/** One installer run's limit: well under each test's own (60–120 s), so a hang names its case. */
const SPAWN_LIMIT_MS = 45_000;

/** Every run's temporary directory (each holds a copy of node) is removed when the suite ends. */
const made = [];
after(() => {
  for (const d of made) {
    // A fake launcher a good install left running (it would exit on its own after 30 s).
    try { process.kill(Number(readFileSync(path.join(d, "server.pid"), "utf8")), "SIGKILL"); } catch {}
    rmSync(d, { recursive: true, force: true });
  }
});
/** One installer run under a fake docker and a fake systemctl. Every call is logged. Each switch is described where the fake
 * reads it: `FAIL` names a docker subcommand that exits 1, `FAIL_NET` fails `network …`, `FAIL_BUILD`, `FAIL_RMI` and the
 * `KILL_AT_*` switches fail or interrupt one call, `DIGESTS` shapes the repository digests (`none`, `alias`, …), and
 * `BAD_CONFIG`, `BAD_NODE`, `NO_MAIN` and `STUB_APP` shape the built image; the systemctl switches follow it. */
function setup(env = {}, pre = () => {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "devos-install-"));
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
# KILL_AT_OLD_RMI: the installer is sent SIGTERM while it releases the previous install's tags (after the record).
if [ "$1" = rmi ] && [ -n "$KILL_AT_OLD_RMI" ]; then case "$*" in *i-20261201000000-0000abcd*) kill -TERM "$(cut -d' ' -f4 /proc/$PPID/stat)"; sleep 1 ;; esac; fi
# KILL_AT_BUILD: SIGTERM to the installer during the first build, a call made under \`d … >/dev/null 2>&1\`.
if [ "$1" = build ] && [ -n "$KILL_AT_BUILD" ]; then kill -TERM "$(cut -d' ' -f4 /proc/$PPID/stat)"; sleep 1; fi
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
# Whether the proof marker exists at each reload made with no install drop-in (pre-review of the PR434-r2 fix, nit 3).
[ "$1" = daemon-reload ] && [ ! -e "${path.join(prefix, "run/systemd/system/devos-sandboxd.service.d/50-devos-install.conf")}" ] && [ -e "${dir}/active" ] && { [ -f "${path.join(prefix, "root/.devos/sandbox/start-proved")}" ] && echo 1 || echo 0; } >> "${dir}/mark-at-dropin-reload"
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
# Whether the proof marker was there when the start ran (Codex PR434-r2 (1)); MARK_TMP_AT_START puts a non-empty directory
# at the marker's temp path then, so the marker write after the proof fails.
if [ "$1" = start ]; then { [ -e "${path.join(prefix, "root/.devos/sandbox/start-proved")}" ] || [ -L "${path.join(prefix, "root/.devos/sandbox/start-proved")}" ]; } && echo 1 >> "${dir}/mark-at-start" || echo 0 >> "${dir}/mark-at-start"; fi
if [ "$1" = start ] && [ -n "$MARK_TMP_AT_START" ]; then mkdir -p "${path.join(prefix, "root/.devos/sandbox/start-proved.tmp/x")}"; fi
[ "$1" = start ] && [ -f "${path.join(prefix, "run/systemd/system/devos-sandboxd.service.d/50-devos-install.conf")}" ] && cp "${path.join(prefix, "run/systemd/system/devos-sandboxd.service.d/50-devos-install.conf")}" "${dir}/dropin-at-start"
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
  // A fake getfacl: prints ACL_OUT as /run's default ACL (none by default).
  // With -s (the RuntimeDirectory's extended entries, Codex PR426-r2 (1)) it prints RUNDIR_ACL_OUT instead.
  writeFileSync(path.join(bin, "getfacl"), `#!/bin/sh\necho "getfacl $*" >> "${log}"\n[ -n "$ACL_RC" ] && exit "$ACL_RC"\nif [ -n "$ACL_LATE" ] && [ "$1" = -d ]; then n=$(cat "${log}.acl" 2>/dev/null || echo 0); n=$((n+1)); echo $n > "${log}.acl"; [ $n -ge 2 ] && { printf 'default:user:nobody:rwx\\n'; exit 0; }; fi\n[ "$1" = -s ] && { printf '%s' "$RUNDIR_ACL_OUT"; exit 0; }\nprintf '%s' "$ACL_OUT"\n`);
  // A fake install(1): KILL_AT_INSTALL sends SIGTERM to the installer while it installs the unit inside a group whose
  // stderr goes to /dev/null (pre-review 3 of c2-b-ii-a-1b-i, medium); otherwise it is the real install.
  // It also records whether the proof marker was still there when the unit was installed (pre-review of the PR434-r2 fix, low 1).
  writeFileSync(path.join(bin, "install"), `#!/bin/sh\n[ -n "$KILL_AT_INSTALL" ] && kill -TERM "$PPID" && sleep 1\n{ [ -e "${path.join(prefix, "root/.devos/sandbox/start-proved")}" ] || [ -L "${path.join(prefix, "root/.devos/sandbox/start-proved")}" ]; } && echo 1 >> "${dir}/mark-at-unit-install" || echo 0 >> "${dir}/mark-at-unit-install"\nexec /usr/bin/install "$@"\n`);
  // A fake rm (Codex PR432-r2 (3)): STALE_STUCK makes the removal of the stale entry `.stage-STUCK0` fail, as an immutable
  // entry would; every other call is the real rm.
  writeFileSync(path.join(bin, "rm"), `#!/bin/sh\ncase "$*" in *.stage-STUCK0*) [ -n "$STALE_STUCK" ] && exit 1 ;; esac\nexec /usr/bin/rm "$@"\n`);
  for (const f of ["docker", "systemctl", "getfacl", "install", "rm"]) chmodSync(path.join(bin, f), 0o755);
  pre(prefix);
  // Codex PR428-r1 (3)/(4): every installer run has its own time limit, under the test's, and a run that hits it fails
  // its case by name instead of holding the worker (node:test's own limit cannot interrupt a synchronous body, so this one
  // is the real bound). STDERR (PR428-r1 (5)) runs the installer with stderr closed
  // (`closed`) or a pipe whose reader has gone (`broken`, so a write raises SIGPIPE).
  // STDOUT does the same for stdout (Codex PR428-r2 (2)).
  const { STDERR, STDOUT, ...rest } = env;
  // `out-full` (Codex PR432-r2 (2)): stdout is a pipe whose reader stays open but never reads, filled before the installer runs.
  const wrap = { "out-full": 'exec 1> >(exec sleep 30 >/dev/null 2>&1); head -c 300000 /dev/zero 2>/dev/null & sleep 1; exec bash "$0"', closed: 'exec 2>&-; exec bash "$0"', broken: 'exec 2> >(exec true); wait $!; exec bash "$0"', "out-closed": 'exec 1>&-; exec bash "$0"', "out-broken": 'exec 1> >(exec true); wait $!; exec bash "$0"' }[STDERR ?? (STDOUT && `out-${STDOUT}`)];
  const r = spawnSync("bash", wrap ? ["-c", wrap, SCRIPT] : [SCRIPT], {
    encoding: "utf8",
    timeout: SPAWN_LIMIT_MS,
    killSignal: "SIGKILL",
    env: { PATH: `${bin}:${process.env.PATH}`, SANDBOXD_PREFIX: prefix, DOCKER: path.join(bin, "docker"), SYSTEMCTL: path.join(bin, "systemctl"), GETFACL: path.join(bin, "getfacl"), SANDBOXD_SOCKET_WAIT: "2", ...rest },
  });
  if (r.error) throw new Error(`installer run did not finish within ${SPAWN_LIMIT_MS} ms (${r.error.code ?? r.error.message}): ${JSON.stringify(env)}`);
  const calls = existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
  const envs = existsSync(`${log}.env`) ? readFileSync(`${log}.env`, "utf8").trim().split("\n") : [];
  return { r, calls, envs, prefix, root: path.join(prefix, "root/.devos/sandbox"), unit: path.join(prefix, "etc/systemd/system/devos-sandboxd.service") };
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
  // The start comes last but for the reload that drops the install's `Restart=no` (Codex PR432-r1 (1)) and, once the proof
  // passed, the enable for boot (Codex PR434-r1 (2)); otherwise only state reads (`is-active`, `show`) follow it.
  assert.deepEqual(calls.filter((c) => c.startsWith("systemctl") && !/^systemctl (is-active|show) /.test(c)).slice(-3), ["systemctl start devos-sandboxd", "systemctl daemon-reload", "systemctl enable devos-sandboxd"]);
  assert.ok(at(/^systemctl start/) > at(/^systemctl daemon-reload/));
  // Codex PR434-r1 (1)/(2): a plain `start` (its job result counts), and `enable` only after the start proof.
  assert.ok(!calls.includes("systemctl enable --now devos-sandboxd"));
  assert.ok(at(/^systemctl enable devos-sandboxd$/) > at(/^systemctl start devos-sandboxd$/));
  assert.ok(!calls.some((c) => /^docker (push|pull)/.test(c)));
  const cat = JSON.parse(readFileSync(path.join(root, "catalogue.json"), "utf8"));
  assert.deepEqual(cat.images, { builder: AGENT, tester: AGENT, architect: AGENT });
  assert.equal(cat.proxyImage, EGRESS);
  assert.equal(statSync(path.join(root, "catalogue.json")).mode & 0o777, 0o600);
  assert.equal(statSync(root).mode & 0o777, 0o700);
  assert.ok(existsSync(path.join(root, "app/dist/sandboxd-main.js")));
  assert.equal(readFileSync(unit, "utf8"), readFileSync(path.join(REPO, "scripts/server/sandboxd/devos-sandboxd.service"), "utf8"));
  assert.deepEqual(readdir(root), ["app", "catalogue.json", "installed-build", "node", "start-proved"]);
  const build = /:(i-[0-9]{14}-[0-9a-f]{8}) /.exec(calls.find((c) => c.includes("role.Dockerfile")))[1];
  // The launcher's build is tagged under this run's own tag, extracted from it without a pull (Codex PR431-r1 (2)), and
  // released by one proved `rmi` before the stop (Codex PR431-r1 (1), kept for the full install); the image tags stay.
  assert.ok(calls.some((c) => new RegExp(`^docker build .*sandboxd\\.Dockerfile .* -t devos-sandboxd-build:${build} `).test(c)));
  assert.ok(calls.some((c) => c.startsWith("docker create --pull=never --name ") && c.endsWith(` devos-sandboxd-build:${build} /node`)));
  assert.ok(!calls.some((c) => c.includes("devos-sandboxd-build:local")));
  const rmis = calls.filter((c) => c.startsWith("docker rmi"));
  assert.deepEqual(rmis, [`docker rmi devos-sandboxd-build:${build}`]);
  assert.ok(at(/^docker rmi devos-sandboxd-build:/) < at(/^systemctl /));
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
  for (const [env, reason] of [[{ ACL_RC: "1" }, "run-acl-unreadable"], [{ NO_MAIN: "1" }, "extract"], [{ BAD_NODE: "1" }, "node-version"], [{ STUB_APP: "refuse" }, "catalogue"], [{ FAIL: "rm" }, "rm-missing"], [{ FAIL_NET: "1" }, "network-rm-missing"], [{ FAIL: "build" }, "build-launcher"], [{ FAIL: "create" }, "extract"], [{ FAIL: "cp" }, "extract"], [{ FAIL_BUILD: "proxy.Dockerfile" }, "build-proxy"], [{ FAIL_BUILD: "role.Dockerfile" }, "build-role"]]) {
    const { r, calls, root } = setup(env);
    assert.equal(r.status, 1, reason);
    assert.equal(r.stderr, `sandboxd-install-failed ${reason}\n`);
    assert.ok(!calls.some((c) => c.startsWith("systemctl")), reason);
    assert.ok(!existsSync(path.join(root, "catalogue.json")), reason);
    assert.deepEqual(readdir(root), [], reason);
  }
});

/** Every entry under the install root (staging directories included: none may be left). */
function readdir(dir) {
  return existsSync(dir) ? spawnSync("ls", ["-A", dir], { encoding: "utf8" }).stdout.trim().split("\n").filter(Boolean) : [];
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
  // The two catalogue images and the launcher's build image (pre-review of c2-b-ii-a-1b-i-s, low 2) carry this install's tag.
  assert.equal(builds.filter((c) => c.includes(`:${build} `)).length, 3);
  assert.ok(builds.some((c) => c.includes(` -t devos-sandboxd-build:${build} `)));
  // The launcher's build image is always released: no launcher runs from it.
  assert.ok(ok.calls.includes(`docker rmi devos-sandboxd-build:${build}`));
  // The previous install's tags are removed after the good install, and this install's kept.
  assert.ok(ok.calls.includes(`docker rmi ghcr.io/devos/sandbox-agent:${OLD} ghcr.io/devos/sandbox-egress:${OLD}`));
  assert.ok(!ok.calls.some((c) => c.startsWith("docker rmi ghcr.io/") && c.includes(build)));
  // A failed install (before or after the stop) removes only its own tags; the old ones and the record stay.
  for (const env of [{ BAD_CONFIG: "agent" }, { NO_SOCKET: "1" }]) {
    const bad = setup(env, seed);
    assert.equal(bad.r.status, 1);
    const rmi = bad.calls.filter((c) => c.startsWith("docker rmi ghcr.io/"));
    assert.equal(rmi.length, 1, JSON.stringify(env));
    assert.ok(!rmi[0].includes(OLD));
    assert.match(rmi[0], /^docker rmi ghcr\.io\/devos\/sandbox-agent:i-[0-9]{14}-[0-9a-f]{8} ghcr\.io\/devos\/sandbox-egress:i-/);
    assert.equal(readFileSync(path.join(bad.root, "installed-build"), "utf8").trim(), OLD);
  }
});

// Design note "A failed install never starts anything" (Codex PR426-r3, M3.1): every failure after the stop halts.
const OLD = "i-20261201000000-0000abcd";
function seedPrevious(prefix) {
  const root = path.join(prefix, "root/.devos/sandbox");
  mkdirSync(path.join(root, "app/dist"), { recursive: true });
  writeFileSync(path.join(root, "node"), "old-node");
  writeFileSync(path.join(root, "app/dist/sandboxd-main.js"), "old-app");
  writeFileSync(path.join(root, "catalogue.json"), "old-catalogue");
  writeFileSync(path.join(root, "installed-build"), `${OLD}\n`);
  // The previous install's proof marker (Codex PR434-r2 (1)).
  writeFileSync(path.join(root, "start-proved"), `${OLD}\n`);
  mkdirSync(path.join(prefix, "etc/systemd/system"), { recursive: true });
  writeFileSync(path.join(prefix, "etc/systemd/system/devos-sandboxd.service"), "old-unit");
}
const sysCalls = (calls) => calls.filter((c) => c.startsWith("systemctl"));
/** The halt starts nothing: at most the install's own one start, and never an enable (that follows only a proved start). */
const noRestart = (calls) => sysCalls(calls).filter((c) => c.startsWith("systemctl start")).length <= 1 && !sysCalls(calls).some((c) => c.startsWith("systemctl enable"));
const releasedOwnTags = (calls) => calls.some((c) => /^docker rmi ghcr\.io\/devos\/sandbox-agent:i-\d{14}-[0-9a-f]{8} /.test(c) && !c.includes(OLD));

test("c2-b-ii-a-1b (Codex PR426-r3): a failure after the start halts: stopped, disabled, unit removed, nothing restarted", { timeout: 120_000 }, () => {
  const blockRecord = (prefix) => mkdirSync(path.join(prefix, "root/.devos/sandbox/installed-build.tmp"), { recursive: true });
  const cases = [
    [{ NO_SOCKET: "1" }, "no-socket", () => {}],
    [{ SYSTEMCTL_FAIL: "start" }, "start", () => {}],
    [{ SYSTEMCTL_FAIL: "enable" }, "enable", () => {}],
    [{ ENABLE_NO_LINK: "1" }, "enable", () => {}],
    [{ SYSTEMCTL_FAIL: "daemon-reload" }, "daemon-reload", () => {}],
    [{ START_EXITS: "1" }, "start-exited", () => {}],
    [{ RESTART_AFTER_FIRST: "1" }, "start-exited", () => {}],
    [{}, "record", blockRecord],
  ];
  for (const previous of [false, true]) {
    for (const [env, reason, pre] of cases) {
      const tag = `${JSON.stringify(env)} ${reason} previous=${previous}`;
      const { r, calls, root, unit } = setup(env, (prefix) => { if (previous) seedPrevious(prefix); pre(prefix); });
      assert.equal(r.status, 1, tag);
      assert.equal(r.stderr, `sandboxd-install-failed ${reason}\nsandboxd-install-halted\n`, tag);
      const sc = sysCalls(calls);
      // One start (none before a failed reload); \`enable\` only once the start proof passed (Codex PR434-r1 (2)).
      assert.equal(sc.filter((c) => c.startsWith("systemctl start")).length, reason === "daemon-reload" ? 0 : 1, tag);
      assert.equal(sc.filter((c) => c.startsWith("systemctl enable")).length, ["enable", "record"].includes(reason) ? 1 : 0, tag);
      assert.deepEqual(sc.slice(-3), ["systemctl disable devos-sandboxd", "systemctl daemon-reload", "systemctl show -p LoadState --value devos-sandboxd"], tag);
      assert.ok(!existsSync(unit), tag);
      // Nothing is restored and no backup is kept.
      assert.ok(!readdir(root).some((n) => n.endsWith(".old")), tag);
      if (reason !== "daemon-reload") assert.notEqual(readFileSync(path.join(root, "catalogue.json"), "utf8"), "old-catalogue", tag);
      // The halt's stop was proved, so this install's own tags go; the previous install's record and tags are kept.
      assert.ok(releasedOwnTags(calls), tag);
      assert.ok(!calls.some((c) => c.startsWith("docker rmi") && c.includes(OLD)), tag);
      if (previous) assert.equal(readFileSync(path.join(root, "installed-build"), "utf8").trim(), OLD, tag);
      else assert.ok(!existsSync(path.join(root, "installed-build")), tag);
    }
  }
  // Pre-review of c2-b-ii-a-1b (low 4): a halt whose disable or reload fails still removes the unit, and starts nothing.
  for (const verb of ["disable", "daemon-reload"]) {
    const { r, calls, unit } = setup({ NO_SOCKET: "1", SYSTEMCTL_FAIL: verb }, seedPrevious);
    assert.equal(r.stderr, `sandboxd-install-failed ${verb === "disable" ? "no-socket" : "daemon-reload"}\nsandboxd-install-halted\n`, verb);
    assert.ok(!existsSync(unit), verb);
    assert.ok(noRestart(calls), verb);
  }
  // A signal during the start (the caller went away) halts like any other failure.
  const killed = setup({ NO_SOCKET: "1", KILL_AT_START: "1", SANDBOXD_SOCKET_WAIT: "30" }, seedPrevious);
  assert.equal(killed.r.status, 1);
  assert.equal(killed.r.stderr, "sandboxd-install-failed interrupted\nsandboxd-install-halted\n");
  assert.ok(!existsSync(killed.unit));
  assert.deepEqual(sysCalls(killed.calls).slice(-3), ["systemctl disable devos-sandboxd", "systemctl daemon-reload", "systemctl show -p LoadState --value devos-sandboxd"]);
  // The ceiling covers a restart sweep: 30 minutes, the c4 check's limit; a launcher that exits fails at once.
  assert.match(readFileSync(SCRIPT, "utf8"), /^SOCKET_WAIT="\$\{SANDBOXD_SOCKET_WAIT:-1800\}"$/m);
  const t0 = Date.now();
  const exited = setup({ START_EXITS: "1", SANDBOXD_SOCKET_WAIT: "60" });
  assert.equal(exited.r.stderr, "sandboxd-install-failed start-exited\nsandboxd-install-halted\n");
  assert.ok(Date.now() - t0 < 30_000);
});

test("c2-b-ii-a-1b (Codex PR424-r1 (4)): a stop that is not proved halts before the swap; a halt that cannot prove its stop keeps every tag and says so", { timeout: 120_000 }, () => {
  for (const env of [{ SYSTEMCTL_FAIL: "stop" }, { IS_ACTIVE: "none" }, { IS_ACTIVE: "unknown-state" }, { IS_ACTIVE: "deactivating" }, { IS_ACTIVE: "active" }]) {
    const tag = JSON.stringify(env);
    const { r, calls, root, unit } = setup(env, seedPrevious);
    assert.equal(r.status, 1, tag);
    assert.equal(r.stderr, "sandboxd-install-failed stop\nsandboxd-install-halt-unproven\n", tag);
    // Nothing was swapped, and nothing is started.
    assert.equal(readFileSync(path.join(root, "node"), "utf8"), "old-node", tag);
    assert.equal(readFileSync(path.join(root, "catalogue.json"), "utf8"), "old-catalogue", tag);
    assert.ok(!sysCalls(calls).some((c) => c.startsWith("systemctl enable") || c.startsWith("systemctl start")), tag);
    assert.ok(!existsSync(unit), tag);
    // The previous launcher may still run from its tags, so they are kept; no launcher ever ran from this install's own
    // tags (nothing was started), so the EXIT trap releases those.
    assert.ok(!calls.some((c) => c.startsWith("docker rmi") && c.includes(OLD)), tag);
    assert.ok(releasedOwnTags(calls), tag);
  }
  // A halt whose own stop fails keeps the tags too (FAIL_SECOND_STOP: the start-up's stop works, the halt's does not).
  const late = setup({ NO_SOCKET: "1", FAIL_SECOND_STOP: "1" }, seedPrevious);
  assert.equal(late.r.stderr, "sandboxd-install-failed no-socket\nsandboxd-install-halt-unproven\n");
  assert.ok(!late.calls.some((c) => c.startsWith("docker rmi ghcr.io/")));
  assert.ok(noRestart(late.calls));
  // A halt whose stop reports success while the launcher is still active has not proved it either.
  const sticky = setup({ NO_SOCKET: "1", STICKY_SECOND_STOP: "1" }, seedPrevious);
  assert.equal(sticky.r.stderr, "sandboxd-install-failed no-socket\nsandboxd-install-halt-unproven\n");
  assert.ok(!sticky.calls.some((c) => c.startsWith("docker rmi ghcr.io/")));
  // `failed` and `inactive` are stopped: the install goes ahead, after a stop of the loaded unit.
  for (const st of ["failed", "inactive"]) {
    const ok = setup({ IS_ACTIVE: st }, seedPrevious);
    assert.equal(ok.r.status, 0, ok.r.stderr);
    assert.ok(ok.calls.includes("systemctl stop devos-sandboxd"), st);
    assert.ok(!readdir(ok.root).some((n) => n.endsWith(".old")), st);
    assert.ok(ok.calls.some((c) => c.startsWith("docker rmi") && c.includes(OLD)), st);
  }
  // Pre-review of c2-b-ii-a-1b (medium 1): a launcher still running with its unit file gone (what a halt with an unproved
  // stop leaves) is stopped by the next install, never skipped as `not-found`.
  const orphan = setup({}, (prefix) => writeFileSync(path.join(path.dirname(prefix), "active"), ""));
  assert.equal(orphan.r.status, 0, orphan.r.stderr);
  assert.ok(orphan.calls.includes("systemctl stop devos-sandboxd"));
  const orphanHalt = setup({ SYSTEMCTL_FAIL: "stop" }, (prefix) => writeFileSync(path.join(path.dirname(prefix), "active"), ""));
  assert.equal(orphanHalt.r.stderr, "sandboxd-install-failed stop\nsandboxd-install-halt-unproven\n");
  assert.equal(orphanHalt.calls.filter((c) => c === "systemctl stop devos-sandboxd").length, 2, "the halt tries the stop too");
  // A fresh host has no unit loaded; its stop would fail, so it is skipped (only then).
  const fresh = setup();
  assert.equal(fresh.r.status, 0, fresh.r.stderr);
  assert.ok(!fresh.calls.includes("systemctl stop devos-sandboxd"));
  // A socket the stopped launcher left is never taken for the new launcher's.
  const stale = setup({ NO_SOCKET: "1" }, (prefix) => {
    seedPrevious(prefix);
    const sock = path.join(prefix, "run/devos-sandbox/sandbox.sock");
    mkdirSync(path.dirname(sock), { recursive: true });
    spawnSync("python3", ["-c", "import socket,sys; socket.socket(socket.AF_UNIX).bind(sys.argv[1])", sock]);
  });
  assert.equal(stale.r.stderr, "sandboxd-install-failed no-socket\nsandboxd-install-halted\n");
});

test("c2-b-ii-a-1b (Codex PR426-r2 (1)): a RuntimeDirectory left with extended ACL entries, or not a real directory, halts after the stop", { timeout: 120_000 }, () => {
  const withDir = (prefix) => { seedPrevious(prefix); mkdirSync(path.join(prefix, "run/devos-sandbox"), { recursive: true }); };
  const bad = setup({ RUNDIR_ACL_OUT: "user:nobody:rwx\n" }, withDir);
  assert.equal(bad.r.stderr, "sandboxd-install-failed run-dir-acl\nsandboxd-install-halted\n");
  assert.ok(bad.calls.some((c) => /^getfacl -s -c -p .*\/run\/devos-sandbox$/.test(c)));
  assert.ok(!sysCalls(bad.calls).some((c) => c.startsWith("systemctl enable") || c.startsWith("systemctl start")));
  const link = setup({}, (prefix) => { seedPrevious(prefix); symlinkSync(os.tmpdir(), path.join(prefix, "run/devos-sandbox")); });
  assert.equal(link.r.stderr, "sandboxd-install-failed run-dir\nsandboxd-install-halted\n");
  const clean = setup({}, withDir);
  assert.equal(clean.r.status, 0, clean.r.stderr);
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

test("c2-b-ii-a-1b (Codex PR428-r1 (1)): a build record path that is not a regular file is refused before the stop", { timeout: 60_000 }, () => {
  const cases = {
    directory: (prefix) => { seedPrevious(prefix); const rec = path.join(prefix, "root/.devos/sandbox/installed-build"); rmSync(rec); mkdirSync(rec); },
    symlink: (prefix) => { seedPrevious(prefix); const rec = path.join(prefix, "root/.devos/sandbox/installed-build"); rmSync(rec); writeFileSync(path.join(prefix, "elsewhere"), `${OLD}\n`); symlinkSync(path.join(prefix, "elsewhere"), rec); },
  };
  for (const [kind, pre] of Object.entries(cases)) {
    const { r, calls, root, unit } = setup({}, pre);
    assert.equal(r.status, 1, kind);
    // Refused before the stop: one fixed line, no halt, the service untouched, the previous files in place.
    assert.equal(r.stderr, "sandboxd-install-failed record\n", kind);
    assert.ok(!sysCalls(calls).some((c) => !/^systemctl (is-active|show) /.test(c)), kind);
    assert.equal(readFileSync(unit, "utf8"), "old-unit", kind);
    assert.equal(readFileSync(path.join(root, "catalogue.json"), "utf8"), "old-catalogue", kind);
    assert.ok(!calls.some((c) => c.startsWith("docker rmi") && c.includes(OLD)), kind);
  }
  // A directory that appears at the record's path after that check is never written into: the install halts.
  const late = setup({ RECORD_DIR_AT_START: "1" });
  assert.equal(late.r.stderr, "sandboxd-install-failed record\nsandboxd-install-halted\n");
  assert.deepEqual(readdir(path.join(late.root, "installed-build")), []);
  assert.ok(!existsSync(late.unit));
  // The record a good install writes is a regular file holding its build, never a link.
  const ok = setup({}, seedPrevious);
  assert.equal(ok.r.status, 0, ok.r.stderr);
  const rec = path.join(ok.root, "installed-build");
  assert.ok(statSync(rec).isFile() && !lstatSync(rec).isSymbolicLink());
  assert.match(readFileSync(rec, "utf8"), /^i-\d{14}-[0-9a-f]{8}\n$/);
  assert.ok(!existsSync(`${rec}.tmp`));
});

test("c2-b-ii-a-1b (Codex PR428-r1 (5)): a closed or broken stderr never skips the halt", { timeout: 60_000 }, () => {
  for (const STDERR of ["closed", "broken"]) {
    const { r, calls, unit } = setup({ NO_SOCKET: "1", STDERR }, seedPrevious);
    assert.equal(r.status, 1, STDERR);
    assert.ok(!existsSync(unit), STDERR);
    assert.deepEqual(sysCalls(calls).slice(-3), ["systemctl disable devos-sandboxd", "systemctl daemon-reload", "systemctl show -p LoadState --value devos-sandboxd"], STDERR);
    assert.ok(noRestart(calls), STDERR);
    assert.ok(releasedOwnTags(calls), STDERR);
  }
});

test("c2-b-ii-a-1b (Codex PR428-r2 (2)): once the record is written the install succeeds, whatever happens to stdout or a signal", { timeout: 60_000 }, () => {
  for (const STDOUT of ["closed", "broken"]) {
    const { r, unit } = setup({ STDOUT }, seedPrevious);
    assert.equal(r.status, 0, `${STDOUT}: ${r.stderr}`);
    assert.equal(r.stderr, "", STDOUT);
    assert.ok(existsSync(unit), STDOUT);
  }
  const killed = setup({ KILL_AT_OLD_RMI: "1" }, seedPrevious);
  assert.equal(killed.r.status, 0, killed.r.stderr);
  assert.match(killed.r.stdout, /^sandboxd-install-ok /);
  assert.ok(existsSync(killed.unit));
  assert.ok(!sysCalls(killed.calls).some((c) => c.startsWith("systemctl disable")));
});

test("c2-b-ii-a-1b-i (Codex PR428-r3 (1)): the halt reports `halted` only for the state it read back", { timeout: 120_000 }, () => {
  const wants = (unit) => path.join(path.dirname(unit), "multi-user.target.wants/devos-sandboxd.service");
  const gone = (p) => { try { lstatSync(p); return false; } catch { return true; } };
  // A proved halt leaves no unit file and no wants link, and reads back `LoadState` after its acts.
  const ok = setup({ NO_SOCKET: "1" }, seedPrevious);
  assert.equal(ok.r.stderr, "sandboxd-install-failed no-socket\nsandboxd-install-halted\n");
  assert.ok(gone(ok.unit) && gone(wants(ok.unit)));
  // `disable` failed: the halt removes the unit's own wants link itself, and the read-back proves it.
  const noDisable = setup({ NO_SOCKET: "1", SYSTEMCTL_FAIL: "disable" }, seedPrevious);
  assert.equal(noDisable.r.stderr, "sandboxd-install-failed no-socket\nsandboxd-install-halted\n");
  assert.ok(gone(noDisable.unit) && gone(wants(noDisable.unit)));
  // A malformed socket wait is refused before anything runs (low 4).
  for (const SANDBOXD_SOCKET_WAIT of ["1x", "08"]) {
    const badWait = setup({ SANDBOXD_SOCKET_WAIT }, seedPrevious);
    assert.equal(badWait.r.status, 1, SANDBOXD_SOCKET_WAIT);
    assert.equal(badWait.r.stderr, "sandboxd-install-failed setup\n", SANDBOXD_SOCKET_WAIT);
    assert.deepEqual(badWait.calls, [], SANDBOXD_SOCKET_WAIT);
  }
  // A socket path the halt cannot clear prints only fixed lines (low 2).
  const sockDir = setup({}, (prefix) => { seedPrevious(prefix); mkdirSync(path.join(prefix, "run/devos-sandbox/sandbox.sock/x"), { recursive: true }); });
  assert.equal(sockDir.r.stderr, "sandboxd-install-failed stop\nsandboxd-install-halted\n");
  // Anything the halt could not remove, or a read-back that is not a positive `not-found` (Codex PR430-r1 (1): an empty
  // answer, a failed or killed call, a unit still loadable from another path, a masked unit), is never `halted`.
  for (const env of [
    { NO_SOCKET: "1", SYSTEMCTL_FAIL: "disable", UNIT_STUCK: "1" },
    { NO_SOCKET: "1", UNIT_STUCK: "1" },
    { NO_SOCKET: "1", WANTS_STUCK: "1" },
    { NO_SOCKET: "1", LOAD_STATE: "" },
    { NO_SOCKET: "1", LOAD_STATE_RC: "1" },
    { NO_SOCKET: "1", LOAD_STATE: "loaded" },
    { NO_SOCKET: "1", LOAD_STATE: "masked" },
    { NO_SOCKET: "1", LOAD_STATE: "not-found-x" },
    { NO_SOCKET: "1", LOAD_STATE: "not-found " },
    { NO_SOCKET: "1", LOAD_STATE: "Not-found" },
    { NO_SOCKET: "1", FAIL_LATE_RELOAD: "1" },
    { NO_SOCKET: "1", LOAD_STATE_RC: "124" },
    { NO_SOCKET: "1", LOAD_STATE_RC: "137" },
  ]) {
    const tag = JSON.stringify(env);
    const { r, calls } = setup(env, seedPrevious);
    assert.equal(r.status, 1, tag);
    assert.equal(r.stderr, "sandboxd-install-failed no-socket\nsandboxd-install-halt-unproven\n", tag);
    assert.equal(sysCalls(calls).at(-1), "systemctl show -p LoadState --value devos-sandboxd", tag);
    assert.ok(noRestart(calls), tag);
  }
  // The halt runs no restart sweep in this part (c2-b-ii-a-1b-ii adds it): no listing of labelled objects.
  assert.ok(!ok.calls.some((c) => c.startsWith("docker ps") || c.startsWith("docker network ls")));
});

test("c2-b-ii-a-1b-i (Codex PR430-r1 (2)): a start is proved by the launcher's answer between two one-call snapshots", { timeout: 120_000 }, () => {
  const snap = "systemctl show -p ActiveState -p SubState -p MainPID -p InvocationID devos-sandboxd";
  // A good install: the launcher answered, and the last two state reads are one-call snapshots around that answer.
  const ok = setup({}, seedPrevious);
  assert.equal(ok.r.status, 0, ok.r.stderr);
  assert.ok(existsSync(path.join(ok.root, "../../../../answered")));
  const sc = sysCalls(ok.calls);
  // The two snapshots around the answer, then the drop-in's reload, its read-back and one more snapshot (Codex PR432-r1 (1)),
  // then the enable for boot and a last snapshot (Codex PR434-r1 (2)).
  assert.deepEqual(sc.slice(-7), [snap, snap, "systemctl daemon-reload", "systemctl show -p Restart --value devos-sandboxd", snap, "systemctl enable devos-sandboxd", snap]);
  assert.ok(!sc.some((c) => /NRestarts/.test(c)));
  // A restart counter carried over from before this start (Codex PR430-r2 (2)) never fails a healthy launcher.
  const carried = setup({ NRESTARTS: "3" }, seedPrevious);
  assert.equal(carried.r.status, 0, carried.r.stderr);
  assert.match(readFileSync(path.join(carried.root, "installed-build"), "utf8").trim(), /^i-\d{14}-[0-9a-f]{8}$/);
  assert.notEqual(readFileSync(path.join(carried.root, "installed-build"), "utf8").trim(), OLD);
  // The first snapshot follows the start at once, and a restart while the installer still waits for the socket fails it
  // there, before any socket exists (pre-review of the PR430-r2 fix, low 1).
  assert.equal(sc[sc.indexOf("systemctl start devos-sandboxd") + 1], snap);
  const waitRestart = setup({ SOCKET_DELAY: "3", RESTART_AFTER_FIRST: "1", SANDBOXD_SOCKET_WAIT: "20" }, seedPrevious);
  assert.equal(waitRestart.r.stderr, "sandboxd-install-failed start-exited\nsandboxd-install-halted\n");
  assert.ok(!existsSync(path.join(waitRestart.root, "../../../../answered")));
  // Caught by the loop's first poll: the first snapshot, then one more, and nothing waited for the socket.
  assert.equal(sysCalls(waitRestart.calls).filter((c) => c === snap).length, 2);
  const slow = setup({ SOCKET_DELAY: "2", SANDBOXD_SOCKET_WAIT: "20" }, seedPrevious);
  assert.equal(slow.r.status, 0, slow.r.stderr);
  // Codex PR430-r3 (2): the delayed start's own record, which names a new build, not the seeded previous one.
  assert.match(readFileSync(path.join(slow.root, "installed-build"), "utf8").trim(), /^i-\d{14}-[0-9a-f]{8}$/);
  assert.notEqual(readFileSync(path.join(slow.root, "installed-build"), "utf8").trim(), OLD);
  // A socket with no listener, an answer that is not the launcher's, a launcher that exited (restart delay), was replaced
  // or restarted after it answered, or a snapshot that failed: never recorded, always halted.
  for (const [env, reason] of [
    [{ SOCKET_SILENT: "1" }, "start-unanswered"],
    [{ SOCKET_GARBLED: "nope" }, "start-unanswered"],
    [{ SOCKET_GARBLED: '{"x":1}' }, "start-unanswered"],
    [{ SOCKET_GARBLED: "null" }, "start-unanswered"],
    // Codex PR434-r1 (3): one answer line is the whole answer; a second answer, trailing bytes or a non-object fail it.
    [{ SOCKET_GARBLED: '{"ok":false}\n{"ok":false}' }, "start-unanswered"],
    [{ SOCKET_GARBLED: '{"ok":false}\nx' }, "start-unanswered"],
    [{ SOCKET_GARBLED: '[{"ok":false}]' }, "start-unanswered"],
    // Codex PR434-r2 (2): bytes that are not UTF-8 inside a JSON string, and a leading byte-order mark, fail it.
    [{ SOCKET_HEX: Buffer.concat([Buffer.from('{"ok":false,"e":"'), Buffer.from([0xff]), Buffer.from('"}\n')]).toString("hex") }, "start-unanswered"],
    [{ SOCKET_HEX: Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('{"ok":false}\n')]).toString("hex") }, "start-unanswered"],
    [{ AFTER_ANSWER: "restart-delay" }, "start-exited"],
    [{ AFTER_ANSWER: "replaced" }, "start-exited"],
    [{ AFTER_ANSWER: "restarted" }, "start-exited"],
    [{ SNAPSHOT_RC: "1" }, "start-exited"],
    [{ RESTART_AFTER_FIRST: "1" }, "start-exited"],
  ]) {
    const tag = JSON.stringify(env);
    const { r, calls, root } = setup(env, seedPrevious);
    assert.equal(r.status, 1, tag);
    assert.equal(r.stderr, `sandboxd-install-failed ${reason}\nsandboxd-install-halted\n`, tag);
    assert.equal(readFileSync(path.join(root, "installed-build"), "utf8").trim(), OLD, tag);
    assert.ok(!calls.some((c) => c.startsWith("docker rmi") && c.includes(OLD)), tag);
    assert.ok(noRestart(calls), tag);
  }
});

test("c2-b-ii-a-1b-i (pre-review 3): a signal inside a redirected call still prints its fixed lines; no staging is left", { timeout: 120_000 }, () => {
  const stages = (root) => (existsSync(root) ? spawnSync("ls", ["-A", root], { encoding: "utf8" }).stdout.split("\n").filter((n) => n.startsWith(".stage-")) : []);
  // After the stop: the unit is installed inside `{ … } 2>/dev/null`.
  const late = setup({ KILL_AT_INSTALL: "1" }, seedPrevious);
  assert.equal(late.r.status, 1);
  assert.equal(late.r.stderr, "sandboxd-install-failed interrupted\nsandboxd-install-halted\n");
  assert.ok(!existsSync(late.unit));
  assert.deepEqual(stages(late.root), []);
  // Before the stop: a build runs under `d … >/dev/null 2>&1`; nothing is stopped.
  const early = setup({ KILL_AT_BUILD: "1" }, seedPrevious);
  assert.equal(early.r.status, 1);
  assert.equal(early.r.stderr, "sandboxd-install-failed interrupted\n");
  assert.ok(!sysCalls(early.calls).length);
  assert.deepEqual(stages(early.root), []);
  // A good install and an early failure leave no staging directory either.
  const good = setup({}, seedPrevious);
  assert.equal(good.r.status, 0, good.r.stderr);
  assert.deepEqual(stages(good.root), []);
  const noDigest = setup({ DIGESTS: "none" });
  assert.equal(noDigest.r.status, 1);
  assert.deepEqual(stages(noDigest.root), []);
});

/** Nothing was stopped, installed or started (the staging failures of c2-b-ii-a-1b-i-s): no systemctl call, no unit file,
 * an empty install root (staging directories included) and nothing under the prefix's `run`. */
function nothingInstalled(s, label) {
  assert.ok(!s.calls.some((c) => c.startsWith("systemctl")), label);
  assert.ok(!existsSync(s.unit), label);
  assert.deepEqual(readdir(s.root), [], label);
  assert.deepEqual(readdir(path.join(s.prefix, "run")), [], label);
}

test("c2-b-ii-a-1b-i-s (Codex PR430-r3 (1)): the digest is chosen by its repository, never by its position", { timeout: 120_000 }, () => {
  // An alias in another repository listed first: the catalogue repository's own digest is still the pin.
  const alias = setup({ DIGESTS: "alias" });
  assert.equal(alias.r.status, 0, alias.r.stderr);
  assert.match(alias.r.stdout, /^sandboxd-install-ok agent=sha256:a{64} egress=sha256:b{64}\n$/);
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

test("c2-b-ii-a-1b-i-s (pre-review, medium 1): the catalogue the built package checks names the pinned digests", { timeout: 60_000 }, () => {
  const s = setup({ STUB_APP: "record" });
  assert.equal(s.r.status, 0, s.r.stderr);
  const seen = JSON.parse(readFileSync(path.join(s.root, "../../../../catalogue-seen.json"), "utf8"));
  assert.deepEqual(seen.images, { builder: AGENT, tester: AGENT, architect: AGENT });
  assert.equal(seen.proxyImage, EGRESS);
});

test("c2-b-ii-a-1b-i-t (Codex PR431-r1 (1), kept): the launcher's build tag is proved released before the stop", { timeout: 60_000 }, () => {
  const s = setup({ FAIL_RMI: "1" });
  assert.equal(s.r.status, 1);
  assert.equal(s.r.stdout, "");
  assert.equal(s.r.stderr, "sandboxd-install-failed cleanup\n");
  // One proved removal, then the EXIT trap's best-effort retry; nothing is stopped or installed.
  assert.equal(s.calls.filter((c) => c.startsWith("docker rmi devos-sandboxd-build:i-")).length, 2);
  nothingInstalled(s, "rmi");
  // A good run removes the build tag once, before the stop, and the EXIT trap does not repeat it.
  const ok = setup();
  assert.equal(ok.r.status, 0, ok.r.stderr);
  assert.equal(ok.calls.filter((c) => c.startsWith("docker rmi devos-sandboxd-build:")).length, 1);
});

test("c2-b-ii-a-1b-i-t: stale staging a killed install left is swept before this run stages, and only under the install root", { timeout: 60_000 }, () => {
  const s = setup({}, (prefix) => {
    const root = path.join(prefix, "root/.devos/sandbox");
    mkdirSync(path.join(root, ".stage-AAAAAA/app"), { recursive: true });
    writeFileSync(path.join(root, ".stage-AAAAAA/app/x"), "x");
    // A symlink named like staging is removed as a link; what it points to is kept.
    mkdirSync(path.join(root, "../keep"), { recursive: true });
    writeFileSync(path.join(root, "../keep/y"), "y");
    symlinkSync(path.join(root, "../keep"), path.join(root, ".stage-BBBBBB"));
  });
  assert.equal(s.r.status, 0, s.r.stderr);
  // \`readdir\` hides staging names, so the two are checked by path (lstat: a link counts even if dangling).
  for (const n of [".stage-AAAAAA", ".stage-BBBBBB"]) assert.throws(() => lstatSync(path.join(s.root, n)), { code: "ENOENT" });
  assert.deepEqual(readdir(s.root), ["app", "catalogue.json", "installed-build", "node", "start-proved"]);
  assert.equal(readFileSync(path.join(s.root, "../keep/y"), "utf8"), "y");
});

test("c2-b-ii-a-1b-i-t (Codex PR432-r1 (2)): a default ACL on /run that appears during staging halts after the stop", { timeout: 60_000 }, () => {
  const s = setup({ ACL_LATE: "1" });
  assert.equal(s.r.status, 1);
  assert.equal(s.r.stderr, "sandboxd-install-failed run-default-acl\nsandboxd-install-halted\n");
  assert.equal(s.calls.filter((c) => /^getfacl -d -c -p .*\/run$/.test(c)).length, 2);
  const at = (re) => s.calls.findIndex((c) => re.test(c));
  assert.ok(at(/^systemctl stop /) < s.calls.findLastIndex((c) => /^getfacl -d /.test(c)));
  assert.ok(!s.calls.some((c) => c.startsWith("systemctl enable")));
});

test("c2-b-ii-a-1b-i-t (Codex PR432-r1 (4)): a malformed build record names no build, so no tag is released by it", { timeout: 120_000 }, () => {
  for (const body of [`${OLD}\0`, `${OLD.slice(0, 5)}\0${OLD.slice(5)}`, `${OLD}!\n`, `x${OLD}\n`, `${OLD}`, `${OLD}\n\n`, `${OLD.toUpperCase()}\n`]) {
    const s = setup({}, (prefix) => { seedPrevious(prefix); writeFileSync(path.join(prefix, "root/.devos/sandbox/installed-build"), body); });
    assert.equal(s.r.stderr, "", JSON.stringify(body));
    assert.equal(s.r.status, 0, s.r.stderr);
    assert.ok(!s.calls.some((c) => c.startsWith("docker rmi") && c.includes(OLD)), JSON.stringify(body));
  }
  // The well-formed record still releases the previous install's tags after a good install.
  const ok = setup({}, seedPrevious);
  assert.equal(ok.r.status, 0, ok.r.stderr);
  assert.ok(ok.calls.includes(`docker rmi ghcr.io/devos/sandbox-agent:${OLD} ghcr.io/devos/sandbox-egress:${OLD}`));
});

test("c2-b-ii-a-1b-i-t (Codex PR432-r1 (1)): no restart can pass for the first start: Restart=no holds for the whole proof", { timeout: 120_000 }, () => {
  const s = setup();
  assert.equal(s.r.status, 0, s.r.stderr);
  const dir = path.join(s.root, "../../../..");
  assert.equal(readFileSync(path.join(dir, "dropin-at-start"), "utf8"), "[Unit]\nConditionPathExists=\n\n[Service]\nRestart=no\nRestartForceExitStatus=\n");
  // Every snapshot of the proof saw the drop-in; only the two after its removal (around the enable) did not.
  const snaps = readFileSync(path.join(dir, "dropin-snaps"), "utf8").trim().split("\n");
  assert.ok(snaps.length >= 5);
  assert.deepEqual(snaps, [...Array(snaps.length - 2).fill("1"), "0", "0"]);
  // The policy is read back as `Restart=no` with no forced exit status before the start.
  assert.ok(s.calls.findIndex((c) => c === "systemctl show -p Restart -p RestartForceExitStatus devos-sandboxd") < s.calls.findIndex((c) => c.startsWith("systemctl start")));
  // A later-sorting drop-in that wins (Restart=always), or a forced exit status, halts before anything starts.
  for (const pre of ["Restart=always\\nRestartForceExitStatus=\\n", "RestartForceExitStatus=1\\nRestart=no\\n", "Restart=no\\n", ""]) {
    const won = setup({ PRE_POLICY: pre || "\\c" });
    assert.equal(won.r.status, 1, pre);
    assert.equal(won.r.stderr, "sandboxd-install-failed restart-policy\nsandboxd-install-halted\n", pre);
    assert.ok(!won.calls.some((c) => c.startsWith("systemctl enable") || c.startsWith("systemctl start")), pre);
  }
  assert.ok(!existsSync(path.join(s.root, "../../../run/systemd/system/devos-sandboxd.service.d/50-devos-install.conf")));
  const at = (re) => s.calls.findLastIndex((c) => re.test(c));
  // The drop-in goes only after the launcher answered, and the policy is read back as `always` before the record.
  assert.ok(at(/^systemctl show -p Restart --value /) > at(/^systemctl daemon-reload/));
  assert.ok(s.calls.findIndex((c) => /^systemctl show -p Restart --value /.test(c)) > s.calls.findIndex((c) => c.startsWith("systemctl start")));
  // A policy that does not read back as `always` halts and writes no record.
  const stuck = setup({ RESTART_POLICY: "no" });
  assert.equal(stuck.r.status, 1);
  assert.equal(stuck.r.stderr, "sandboxd-install-failed restart-policy\nsandboxd-install-halted\n");
  assert.ok(!existsSync(path.join(stuck.root, "installed-build")));
  assert.ok(!existsSync(path.join(stuck.root, "../../../run/systemd/system/devos-sandboxd.service.d/50-devos-install.conf")));
});

test("c2-b-ii-a-1b-i-t (Codex PR432-r2 (3)): a stale staging entry that cannot be removed fails setup with its fixed line", { timeout: 60_000 }, () => {
  const s = setup({ STALE_STUCK: "1" }, (prefix) => mkdirSync(path.join(prefix, "root/.devos/sandbox/.stage-STUCK0"), { recursive: true }));
  assert.equal(s.r.status, 1);
  assert.equal(s.r.stderr, "sandboxd-install-failed setup\n");
  assert.ok(!s.calls.some((c) => c.startsWith("systemctl ") || c.startsWith("docker build")));
});

test("c2-b-ii-a-1b-i-t (Codex PR432-r2 (2)): a full stdout pipe whose reader stays open never holds a good install", { timeout: 60_000 }, () => {
  const t0 = Date.now();
  const s = setup({ STDOUT: "full" });
  assert.equal(s.r.status, 0, s.r.stderr);
  assert.equal(s.r.stderr, "");
  // The reader holds the pipe for 30 s; a blocked builtin write would last that long.
  assert.ok(Date.now() - t0 < 20_000, `took ${Date.now() - t0} ms`);
  assert.ok(existsSync(path.join(s.root, "installed-build")));
});

test("c2-b-ii-a-1b-i-t (Codex PR434-r1 (2)): boot starts only a proved install: the wants link is gone from the stop to the proof", { timeout: 120_000 }, () => {
  // An upgrade whose previous install is enabled for boot: the link is removed before the swap, a start proof that fails
  // leaves none, and a good install makes it again only after the proof.
  const seedEnabled = (prefix) => {
    seedPrevious(prefix);
    const wants = path.join(prefix, "etc/systemd/system/multi-user.target.wants/devos-sandboxd.service");
    mkdirSync(path.dirname(wants), { recursive: true });
    symlinkSync(path.join(prefix, "etc/systemd/system/devos-sandboxd.service"), wants);
  };
  const wantsOf = (s) => path.join(path.dirname(s.unit), "multi-user.target.wants/devos-sandboxd.service");
  const bad = setup({ NO_SOCKET: "1" }, seedEnabled);
  assert.equal(bad.r.stderr, "sandboxd-install-failed no-socket\nsandboxd-install-halted\n");
  assert.throws(() => lstatSync(wantsOf(bad)));
  assert.ok(!bad.calls.some((c) => c.startsWith("systemctl enable")));
  // The link was already gone when the start ran (pre-review of the PR434-r1 fix, low 1).
  assert.equal(readFileSync(path.join(bad.root, "../../../../wants-at-start"), "utf8"), "0\n");
  const good = setup({}, seedEnabled);
  assert.equal(good.r.status, 0, good.r.stderr);
  assert.ok(lstatSync(wantsOf(good)).isSymbolicLink());
  const at = (re) => good.calls.findIndex((c) => re.test(c));
  assert.ok(at(/^systemctl enable devos-sandboxd$/) > at(/^systemctl show -p Restart --value /));
  // A link that cannot be removed (a directory there) fails `unit` before the swap, and the halt then reports it.
  const stuck = setup({}, (prefix) => { seedPrevious(prefix); mkdirSync(path.join(prefix, "etc/systemd/system/multi-user.target.wants/devos-sandboxd.service/x"), { recursive: true }); });
  assert.match(stuck.r.stderr, /^sandboxd-install-failed unit\n/);
  assert.ok(!stuck.calls.some((c) => c.startsWith("systemctl start") || c.startsWith("systemctl enable")));
  // Refused before the swap: the previous install's files are still in place.
  assert.equal(readFileSync(path.join(stuck.root, "node"), "utf8"), "old-node");
});

test("c2-b-ii-a-1b-i-t (Codex PR434-r2 (1)): boot starts only a proved install, by the unit's own condition, whatever links exist", { timeout: 120_000 }, () => {
  const mark = (s) => path.join(s.root, "start-proved");
  const dirOf = (s) => path.join(s.root, "../../../..");
  // The unit is started only while the marker exists, and the installer names the same path.
  const unitText = readFileSync(path.join(REPO, "scripts/server/sandboxd/devos-sandboxd.service"), "utf8");
  assert.deepEqual(unitText.split("\n").filter((l) => /^Condition/.test(l)), ["ConditionPathExists=/root/.devos/sandbox/start-proved"]);
  assert.match(readFileSync(SCRIPT, "utf8"), /^MARK="\$ROOT\/start-proved"$/m);
  // An upgrade: the previous install's marker is gone before the start (only the /run drop-in's reset lets the proof start
  // run), and written for this build only after the proof.
  const good = setup({}, seedPrevious);
  assert.equal(good.r.status, 0, good.r.stderr);
  assert.equal(readFileSync(path.join(dirOf(good), "mark-at-start"), "utf8"), "0\n");
  assert.equal(readFileSync(mark(good), "utf8"), readFileSync(path.join(good.root, "installed-build"), "utf8"));
  assert.ok(lstatSync(mark(good)).isFile());
  // The marker was already gone when the unit was replaced (before any file of the old install is replaced).
  assert.equal(readFileSync(path.join(dirOf(good), "mark-at-unit-install"), "utf8"), "0\n");
  // The marker is there before the drop-in goes (the reload that drops it already sees the marker).
  assert.equal(readFileSync(path.join(dirOf(good), "mark-at-dropin-reload"), "utf8"), "1\n");
  // A start proof that fails, or a failure after the marker is written, leaves no marker (the halt removes it).
  for (const env of [{ NO_SOCKET: "1" }, { SOCKET_GARBLED: "nope" }, { RESTART_POLICY: "no" }, { SYSTEMCTL_FAIL: "enable" }]) {
    const bad = setup(env, seedPrevious);
    assert.equal(bad.r.status, 1, JSON.stringify(env));
    assert.match(bad.r.stderr, /\nsandboxd-install-halted\n$/, JSON.stringify(env));
    assert.throws(() => lstatSync(mark(bad)), JSON.stringify(env));
  }
  // A marker that cannot be removed (a directory there) fails `unit` before the swap; nothing starts.
  const stuck = setup({}, (prefix) => { seedPrevious(prefix); rmSync(path.join(prefix, "root/.devos/sandbox/start-proved")); mkdirSync(path.join(prefix, "root/.devos/sandbox/start-proved/x"), { recursive: true }); });
  assert.match(stuck.r.stderr, /^sandboxd-install-failed unit\n/);
  assert.ok(!stuck.calls.some((c) => c.startsWith("systemctl start") || c.startsWith("systemctl enable")));
  assert.equal(readFileSync(path.join(stuck.root, "node"), "utf8"), "old-node");
  // A marker that cannot be written after the proof fails `proof-marker` and halts; nothing is enabled or recorded.
  const unwritable = setup({ MARK_TMP_AT_START: "1" }, seedPrevious);
  assert.equal(unwritable.r.stderr, "sandboxd-install-failed proof-marker\nsandboxd-install-halted\n");
  assert.ok(!unwritable.calls.some((c) => c.startsWith("systemctl enable")));
  assert.equal(readFileSync(path.join(unwritable.root, "installed-build"), "utf8").trim(), OLD);
});
