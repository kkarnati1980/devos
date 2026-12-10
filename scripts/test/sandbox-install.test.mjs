// M3.1 c2-b-ii-a (docs/modules/M3.1.md, decisions A–D, AT16, AT16b, AT16s, AT16v, AT16w): scripts/server/install-sandboxd.sh
// against a recording fake `docker`, `systemctl` and `getfacl` and a fake /proc under a temporary prefix. The fake `docker cp`
// copies the real node binary and the real built package, so the catalogue step runs the package's own readCatalogue; the
// fake `systemctl start` runs a fake launcher on the socket and writes the started process's identity from the drop-in.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { realpathSync, mkdtempSync, writeFileSync, readFileSync, chmodSync, existsSync, mkdirSync, rmSync, symlinkSync, readlinkSync, statSync, lstatSync, linkSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const SCRIPT = path.join(REPO, "scripts/server/install-sandboxd.sh");
const PKG = path.join(REPO, "packages/sandbox");
const AGENT = "ghcr.io/devos/sandbox-agent@sha256:" + "a".repeat(64);
const EGRESS = "ghcr.io/devos/sandbox-egress@sha256:" + "b".repeat(64);
const REAL_MKDIR = spawnSync("sh", ["-c", "command -v mkdir"], { encoding: "utf8" }).stdout.trim();
const REAL_MV = spawnSync("sh", ["-c", "command -v mv"], { encoding: "utf8" }).stdout.trim();
const REAL_RM = spawnSync("sh", ["-c", "command -v rm"], { encoding: "utf8" }).stdout.trim();
const REAL_REALPATH = spawnSync("sh", ["-c", "command -v realpath"], { encoding: "utf8" }).stdout.trim();
const REAL_DIRNAME = spawnSync("sh", ["-c", "command -v dirname"], { encoding: "utf8" }).stdout.trim();
/** The shell is named by its path, so a case may run the installer with a PATH that has no `env`. */
const REAL_BASH = spawnSync("sh", ["-c", "command -v bash"], { encoding: "utf8" }).stdout.trim();
/** One installer run's limit: well under each test's own (60–120 s), so a hang names its case. */
const SPAWN_LIMIT_MS = 45_000;
/** A caller-defined `export` that always fails, so the start-up drop cannot clear the names (Codex PR456-r3). */
const FAILING_EXPORT = "BASH_FUNC_export%%=() { return 1; }";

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
  // Pre-review of #447 (low 1): every child the installer runs logs whether it inherited the install lock (fd 9) or the
  // stderr copy (fd 8); `fdlog` holds one `ok <name>` or `LEAK <name>` line per child.
  const fdchk = `{ [ -e /proc/$$/fd/8 ] || [ -e /proc/$$/fd/9 ]; } && echo "LEAK \${0##*/}" >> "${dir}/fdlog" || echo "ok \${0##*/}" >> "${dir}/fdlog"`;
  writeFileSync(path.join(bin, "docker"), `#!/bin/sh
${fdchk}
echo "docker $*" >> "${log}"
# SHELLOPTS, BASH_ENV and BASH_XTRACEFD are dropped before any child runs (pre-review of #447, low 3; Codex PR456-r1): the
# count of them in this call's environment.
env | grep -c '^\\(SHELLOPTS\\|BASH_ENV\\|BASH_XTRACEFD\\)=' >> "${dir}/shellenv"
echo "host=$DOCKER_HOST context=$DOCKER_CONTEXT config=$DOCKER_CONFIG others=$(env | sed -n 's/^\\(DOCKER_[A-Z_]*\\|BUILDX_[A-Z_]*\\|BUILDKIT_[A-Z_]*\\)=.*/\\1/p' | grep -vx 'DOCKER_HOST\\|DOCKER_CONFIG' | sort | tr '\\n' ,)" >> "${log}.env"
[ "$1" = "$FAIL" ] && exit 1
# FAIL_RMI: \`rmi\` fails (a daemon outage at cleanup, Codex PR431-r1 (1)).
[ "$1" = rmi ] && [ -n "$FAIL_RMI" ] && exit 1
# KILL_AT_OLD_RMI: the installer is sent SIGTERM while it releases the previous install's tags (after the record).
if [ "$1" = rmi ] && [ -n "$KILL_AT_OLD_RMI" ]; then case "$*" in *i-20261201000000-0000abcd*) kill -TERM "$(cut -d' ' -f4 /proc/$PPID/stat)"; sleep 1 ;; esac; fi
# KILL_SUBSHELL (pre-review of the #442 replacement, medium 1): SIGTERM only to the command-substitution subshell that runs
# \`digest\` (\`digest\`) or \`config\` (\`config\`): the parent of this call's \`timeout\`, never the installer itself.
if [ "$1" = image ] && [ -n "$KILL_SUBSHELL" ]; then case "$KILL_SUBSHELL:$4" in "digest:{{range"*|"config:{{json"*) kill -TERM "$(cut -d' ' -f4 /proc/$PPID/stat)"; sleep 1 ;; esac; fi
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
  // ACL_LATE (Codex PR432-r1 (2)): a default ACL from the second `-d` read on (the re-read after the stop); ACL_RC_LATE: that
  // second read fails.
  // With -s (the RuntimeDirectory's extended entries, Codex PR426-r2 (1)) it prints RUNDIR_ACL_OUT instead.
  writeFileSync(path.join(bin, "getfacl"), `#!/bin/sh\n${fdchk}\necho "getfacl $*" >> "${log}"\n[ -n "$ACL_RC" ] && exit "$ACL_RC"\nif [ "$1" = -d ] && { [ -n "$ACL_LATE" ] || [ -n "$ACL_RC_LATE" ]; }; then n=$(cat "${log}.acl" 2>/dev/null || echo 0); n=$((n+1)); echo $n > "${log}.acl"; if [ $n -ge 2 ]; then [ -n "$ACL_RC_LATE" ] && exit 1; printf 'default:user:nobody:rwx\\n'; exit 0; fi; fi\n[ "$1" = -s ] && { printf '%s' "$RUNDIR_ACL_OUT"; exit 0; }\nprintf '%s' "$ACL_OUT"\n`);
  // The fake launcher: answers each connection's empty request with launcher.ts's refusal, then marks `answered`.
  // It records its PID for the fake stop and exits on its own after 30 s, so no run of the suite leaves it behind.
  writeFileSync(path.join(dir, "launcher.mjs"), `import net from "node:net";
import { writeFileSync } from "node:fs";
const [sock, dir] = process.argv.slice(2);
const { pid } = process;
writeFileSync(dir + "/server.pid", String(pid));
setTimeout(() => process.exit(0), 30_000).unref();
net.createServer({ allowHalfOpen: true }, (s) => {
  s.on("error", () => {});
  // SOCKET_HEX (Codex PR434-r2 (2)): the answer's raw bytes, so bytes that are not UTF-8 can be sent.
  s.on("end", () => { writeFileSync(dir + "/answered", ""); s.end(process.env.SOCKET_HEX ? Buffer.from(process.env.SOCKET_HEX, "hex") : process.env.SOCKET_GARBLED ? process.env.SOCKET_GARBLED + "\\n" : '{"ok":false,"error":"bad_request"}\\n'); });
}).listen(sock);
`);
  // A fake busctl (Codex PR450-r2): the unit's effective `ExecStartEx` in busctl's JSON, built from the drop-in while it is
  // there, else the unit file's last `ExecStart=`, one JSON string per argv word. BUSCTL_OUT replaces the answer (an
  // operator's drop-in: a joined argument, two commands, a flag, another output form); BUSCTL_RC fails the call.
  writeFileSync(path.join(bin, "busctl"), `#!/bin/sh
${fdchk}
echo "busctl $*" >> "${log}"
# Pre-review of the PR450-r2 fix (low 1): busctl must never see DBUS_SYSTEM_BUS_ADDRESS (it would read another bus).
[ -z "\${DBUS_SYSTEM_BUS_ADDRESS+x}" ] || exit 9
# The preflight's bus probe (systemd's Version): BUS_RC fails it, BUS_OUT replaces its answer.
if [ "$4" = /org/freedesktop/systemd1 ]; then
  [ -n "$BUS_RC" ] && exit "$BUS_RC"
  [ -n "\${BUS_OUT+x}" ] && { printf '%s\\n' "$BUS_OUT"; exit 0; }
  printf '{"type":"s","data":"255.4-1ubuntu8.19"}\\n'; exit 0
fi
[ -n "$BUSCTL_RC" ] && exit "$BUSCTL_RC"
[ -n "\${BUSCTL_OUT+x}" ] && { printf '%s\\n' "$BUSCTL_OUT"; exit 0; }
f="${path.join(prefix, "run/systemd/system/devos-sandboxd.service.d/50-devos-install.conf")}"
[ -e "$f" ] || f="${path.join(prefix, "etc/systemd/system/devos-sandboxd.service")}"
v=$(grep '^ExecStart=.' "$f" | tail -n 1); v="\${v#ExecStart=}"
set -f; set -- $v; a=""
for w; do a="$a\${a:+,}\\"$w\\""; done
printf '{"type":"a(sasasttttuii)","data":[["%s",[%s],[],0,0,0,0,0,0,0]]}\\n' "$1" "$a"
`);
  // The fake service publishes its socket on `start` unless NO_SOCKET is set (a launcher that exits at once).
  writeFileSync(path.join(bin, "systemctl"), `#!/bin/sh
${fdchk}
echo "systemctl $*" >> "${log}"
[ "$1" = "$SYSTEMCTL_FAIL" ] && exit 1
if [ "$1" = is-active ]; then
  if [ -e "${dir}/active" ]; then st=active; else [ "$IS_ACTIVE" = none ] && exit 1; st="\${IS_ACTIVE:-inactive}"; fi
  # IS_ACTIVE_RC (Codex PR458-r1 (1)): the query prints its word and then ends with this status (124: timed out).
  printf '%s\n' "$st"; [ -n "$IS_ACTIVE_RC" ] && exit "$IS_ACTIVE_RC"; [ "$st" = active ] && exit 0; exit 3
fi
# FAIL_LATE_RELOAD: a reload after the unit file is gone fails; a reload that works then marks the unit unloadable.
if [ "$1" = daemon-reload ] && [ ! -e "${path.join(prefix, "etc/systemd/system/devos-sandboxd.service")}" ] && [ -e "${dir}/enabled" ]; then [ -n "$FAIL_LATE_RELOAD" ] && exit 1; touch "${dir}/reloaded"; [ -n "$ACTIVE_AFTER_HALT" ] && touch "${dir}/active"; fi
# ACTIVE_AFTER_HALT (Codex PR453-r1 (1)): a dependency starts the launcher again by the halt's reload (after its first stop proof).
# ACTIVE_AFTER_HALT=any: the same at a halt before anything started (the drop-in naming this build was already loaded).
if [ "$1" = daemon-reload ] && [ "$ACTIVE_AFTER_HALT" = any ] && [ ! -e "${path.join(prefix, "etc/systemd/system/devos-sandboxd.service")}" ]; then touch "${dir}/active"; fi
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
    # RESTART_RC (Codex PR453-r4, low): the answer is printed and the query then fails with this status.
    [ -n "$RESTART_POLICY" ] && { printf '%s\n' "$RESTART_POLICY"; exit "\${RESTART_RC:-0}"; }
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
  # RESTART_AT_SWITCH (Codex PR450-r1 (2)): systemd restarted the unit just before the switch (\`Restart=always\` was back),
  # so every snapshot from the switch's rename on shows a new invocation.
  # RESTART_AT_SWITCH=exe keeps the invocation and changes only the main PID's executable (the identity check alone).
  [ "$RESTART_AT_SWITCH" = 1 ] && [ -e "${dir}/mv-cur-n" ] && inv=${"d".repeat(32)}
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
# KILL_AT_ENABLE (pre-review of #447, L1 c): the installer is sent SIGTERM at the last step before the switch.
if [ "$1" = enable ] && [ -n "$KILL_AT_ENABLE" ]; then kill -TERM "$(cut -d' ' -f4 /proc/$PPID/stat)"; fi
# FAIL_SECOND_STOP: every stop after the first fails, and the launcher keeps running.
if [ "$1" = stop ] && [ -n "$FAIL_SECOND_STOP" ]; then [ -e "${dir}/stopped-once" ] && exit 1; touch "${dir}/stopped-once"; fi
# STICKY_SECOND_STOP: every stop after the first reports success, and the launcher keeps running.
if [ "$1" = stop ] && [ -n "$STICKY_SECOND_STOP" ]; then [ -e "${dir}/stopped-once" ] && exit 0; touch "${dir}/stopped-once"; fi
if [ "$1" = stop ]; then rm -f "${dir}/active"; [ -f "${dir}/server.pid" ] && kill "$(cat "${dir}/server.pid")" 2>/dev/null; rm -f "${dir}/server.pid"; fi
# RECORD_DIR_AT_START: a directory appears at the build record's path after the installer's early check (Codex PR428-r1 (1)).
if [ "$1" = start ] && [ -n "$RECORD_DIR_AT_START" ]; then rm -f "${path.join(prefix, "root/.devos/sandbox/installed-build")}"; mkdir -p "${path.join(prefix, "root/.devos/sandbox/installed-build/x")}"; fi
# ENABLE_NO_LINK: \`enable\` exits 0 and makes no wants link.
# A plain \`enable\` reloads systemd, as the real one does (Codex PR450-r3 (1)); only \`--no-reload\` skips it. The implicit
# reload is logged as its own line, so a case can prove no reload follows the ExecStartEx read-back.
if [ "$1" = enable ]; then case " $* " in *" --no-reload "*) ;; *) echo "systemctl daemon-reload (implicit, from enable)" >> "${log}" ;; esac; fi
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
# DROPIN_STUCK (Codex PR450-r3 (2)): once the start has read it, a non-empty directory replaces the proof drop-in, so
# \`rm -f\` fails there.
if [ "$1" = start ] && [ -n "$DROPIN_STUCK" ]; then rm -f "${path.join(prefix, "run/systemd/system/devos-sandboxd.service.d/50-devos-install.conf")}"; mkdir -p "${path.join(prefix, "run/systemd/system/devos-sandboxd.service.d/50-devos-install.conf")}/x"; fi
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
  writeFileSync(path.join(bin, "mkdir"), `#!/bin/sh\n${fdchk}\ncase "$*" in *"/builds/i-"*docker-config*) [ -n "$FAIL_MKDIR_CONFIG" ] && exit 1 ;; esac\n${REAL_MKDIR} "$@" || exit $?\n# MKDIR_KILLED (Codex PR442-r2): the build directory's mkdir is killed after it made the directory (exit 143, no signal to the installer; MKDIR_KILLED=group: the installer gets SIGTERM too, as from a process-group signal).\ncase "$*" in *"/builds/i-"*) [ -n "$MKDIR_KILLED" ] && case "$*" in *docker-config*) ;; *) [ "$MKDIR_KILLED" = group ] && kill -TERM "$PPID"; [ "$MKDIR_KILLED" = signal ] && kill -TERM $$; exit 143 ;; esac ;; esac\ncase "$*" in *"/builds/i-"*) [ -n "$KILL_AT_MKDIR" ] && case "$*" in *docker-config*) ;; *) kill -TERM "$PPID" ;; esac ;; esac\n# KILL_AT_ROOT: SIGTERM right after the first mkdir (before the lock). KILL_AT_BUILDS: right after builds is made, during its checks.\ncase "$*" in "-p -m 0700 "*/builds) [ -n "$KILL_AT_BUILDS" ] && kill -TERM "$PPID" ;; "-p "*/root/.devos/sandbox) [ -n "$KILL_AT_ROOT" ] && kill -TERM "$PPID" ;; esac\n# SWAP_AT: right after the first mkdir (root) or the builds mkdir (builds), the install root is moved and a link to it put in its place (a swap after the component checks: only the real-path rule sees it).\nR="${dir}/root/root/.devos/sandbox"\ncase "$SWAP_AT:$*" in "root:-p "*/root/.devos/sandbox|"builds:-p -m 0700 "*/builds) mv "$R" "$R.moved" && ln -s "$R.moved" "$R" ;; esac\n# SWAP_AT=root-nl (Codex PR440-r3): the same swap, to a target whose name ends in a newline.\ncase "$SWAP_AT:$*" in "root-nl:-p "*/root/.devos/sandbox) mv "$R" "$R\n" && ln -s "$R\n" "$R" ;; esac\nexit 0\n`);
  // A realpath that, with SWAP_AT=after-root-check, swaps a link in for the install root right after answering the root check
  // (Codex PR440-r2: the window before the builds mkdir). Every call is the real realpath.
  writeFileSync(path.join(bin, "realpath"), `#!/bin/sh\n${fdchk}\nR="${dir}/root/root/.devos/sandbox"\n# SWAP_AT=builds-nl (Codex PR440-r3): just before the builds real-path check (after its link checks), builds is moved to a\n# name ending in a newline and a link to it put in its place.\ncase "$SWAP_AT:$*" in "builds-nl:-e $R/builds") mv "$R/builds" "$R/builds\n" && ln -s "$R/builds\n" "$R/builds" ;; esac\n${REAL_REALPATH} "$@"; rc=$?\nR="${dir}/root/root/.devos/sandbox"\ncase "$SWAP_AT:$*" in "after-root-check:-e $R") mv "$R" "$R.moved" && ln -s "$R.moved" "$R" ;; esac\nexit $rc\n`);
  // A dirname that, with KILL_AT_DIRNAME, sends SIGTERM to the installer while it resolves its repository path (its first
  // step, inside a command substitution; Codex PR442-r1): the installer is the
  // topmost of the unbroken chain of processes running this script directly above it.
  writeFileSync(path.join(bin, "dirname"), `#!/bin/sh
${fdchk}
if [ -n "$KILL_AT_DIRNAME" ]; then
  p=$PPID; top=""
  while [ "$p" -gt 1 ]; do
    case "$(tr '\\0' ' ' < /proc/$p/cmdline 2>/dev/null)" in *"bash ${SCRIPT}"*) top=$p ;; *) break ;; esac
    p=$(cut -d' ' -f4 /proc/$p/stat)
  done
  [ -n "$top" ] && kill -TERM "$top"
fi
exec ${REAL_DIRNAME} "$@"
`);
  // FAIL_PUTBACK (pre-review 2 of 1b-i-w, medium 2): the put-back of `current` fails: the second rename onto `current`
  // (the first is the switch), and the removal of `current` itself (a first install's put-back).
  // KILL_AT_RM (Codex PR442-r3): every `rm` of a build directory first sends SIGTERM to the installer and to itself (a
  // process-group signal reaching the removal too), then runs the real rm. Every other call is real.
  writeFileSync(path.join(bin, "mv"), `#!/bin/sh\n${fdchk}\n${MV_FAULTS(dir)}\nif [ -n "$FAIL_PUTBACK" ]; then case "$*" in *"/current.tmp "*"/current") if [ -e "${dir}/mv-current-seen" ]; then exit 1; fi; : > "${dir}/mv-current-seen" ;; esac; fi\n# RECORD_MV_LATE (Codex PR453-r1 (2)): the record's rename takes effect and mv still fails (killed after the rename); =stuck: every later rename onto the record fails and changes nothing.\nif [ -n "$RECORD_MV_LATE" ]; then case "$*" in *"/installed-build.tmp "*"/installed-build") if [ -e "${dir}/rec-mv-seen" ]; then [ "$RECORD_MV_LATE" = stuck ] && exit 1; else : > "${dir}/rec-mv-seen"; ${REAL_MV} "$@"; exit 1; fi ;; esac; fi\nexec ${REAL_MV} "$@"\n`);
  writeFileSync(path.join(bin, "rm"), `#!/bin/sh\n${fdchk}\n${RM_FAULTS(dir, REAL_RM)}\nif [ -n "$FAIL_PUTBACK" ]; then case "$*" in *"/root/.devos/sandbox/current") exit 1 ;; esac; fi\n# STAGE_STUCK (Codex PR453-r3 (2)): the removal of a stale \`.stage-stuck\` entry fails and leaves it.\nif [ -n "$STAGE_STUCK" ]; then case "$*" in *"/.stage-stuck") exit 1 ;; esac; fi\nif [ -n "$KILL_AT_RM" ]; then case "$*" in *"/builds/i-"*) kill -TERM "$PPID" 2>/dev/null; kill -TERM $$ ;; esac; fi\nexec ${REAL_RM} "$@"\n`);
  // The other external commands the installer runs by name each check their descriptors, then run the real one.
  for (const f of ["timeout", "readlink", "chmod", "install", "ln", "wc", "head", "tr", "cmp", "od", "date", "sleep"]) {
    const real = spawnSync("sh", ["-c", `command -v ${f}`], { encoding: "utf8" }).stdout.trim();
    writeFileSync(path.join(bin, f), `#!/bin/sh\n${fdchk}\nexec ${real} "$@"\n`);
    chmodSync(path.join(bin, f), 0o755);
  }
  for (const f of ["docker", "getfacl", "busctl", "systemctl", "mkdir", "realpath", "dirname", "mv", "rm"]) chmodSync(path.join(bin, f), 0o755);
  pre(prefix);
  // Codex PR428-r1 (3)/(4): every installer run has its own time limit, under the test's, and a run that hits it fails its
  // case by name (node:test's own limit cannot interrupt a synchronous body, so this one is the real bound).
  // Ported from 1b-i-t (pre-review 2 of 1b-i-w, medium 1): STDERR (Codex PR428-r1 (5)) runs the installer with stderr
  // closed (`closed`) or a pipe whose reader has gone (`broken`, so a write raises SIGPIPE); STDOUT does the same for stdout
  // (Codex PR428-r2 (2)), and `full` (Codex PR432-r2 (2)) is a stdout pipe whose reader stays open but never reads, filled
  // before the installer runs; `full-stderr` (Codex PR444-r1, same class in `fail`) is the same for stderr, and so for fd 8.
  const { STDERR, STDOUT, ENV_AT_EXEC, ...rest } = env;
  const wrap = { "out-full": 'exec 1> >(exec sleep 30 >/dev/null 2>&1); head -c 300000 /dev/zero 2>/dev/null & sleep 1; exec bash "$0"', "out-full-stderr": 'exec 2> >(exec sleep 30 >/dev/null 2>&1); head -c 300000 /dev/zero >&2 2>/dev/null & sleep 1; exec bash "$0"', closed: 'exec 2>&-; exec bash "$0"', broken: 'exec 2> >(exec true); wait $!; exec bash "$0"', "out-closed": 'exec 1>&-; exec bash "$0"', "out-broken": 'exec 1> >(exec true); wait $!; exec bash "$0"' }[STDERR ?? (STDOUT && `out-${STDOUT}`)];
  // ENV_AT_EXEC (pre-review of #447, low 3): variables given only to the installer's own shell (the harness's wrapper shell
  // must not trace its own commands onto a full pipe): `NAME=value ...`.
  const execWrap = ENV_AT_EXEC && wrap ? wrap.replace('exec bash "$0"', `exec env ${ENV_AT_EXEC} bash "$0"`) : wrap;
  const r = spawnSync(REAL_BASH, execWrap ? ["-c", execWrap, SCRIPT] : [SCRIPT], {
    encoding: "utf8",
    timeout: SPAWN_LIMIT_MS,
    killSignal: "SIGKILL",
    env: { PATH: `${bin}:${process.env.PATH}`, SANDBOXD_PREFIX: prefix, DOCKER: path.join(bin, "docker"), SYSTEMCTL: path.join(bin, "systemctl"), GETFACL: path.join(bin, "getfacl"), BUSCTL: path.join(bin, "busctl"), SANDBOXD_SOCKET_WAIT: "2", ...rest },
  });
  if (r.error) throw new Error(`installer run did not finish within ${SPAWN_LIMIT_MS} ms (${r.error.code ?? r.error.message}): ${JSON.stringify(env)}`);
  const calls = existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
  const envs = existsSync(`${log}.env`) ? readFileSync(`${log}.env`, "utf8").trim().split("\n") : [];
  return { r, calls, envs, dir, prefix, root: path.join(prefix, "root/.devos/sandbox"), unit: path.join(prefix, "etc/systemd/system/devos-sandboxd.service") };
}

/** The `mv` fake's faults (pre-review of #447, L1): the first rename onto `current` is the switch (later ones are put-backs),
 * the one onto the build record is the record. SWITCH_LIES: the rename works and a link to another build is put in its place;
 * FAIL_SWITCH: it fails; KILL_AT_SWITCH / KILL_AT_RECORD: the named signal goes to the installer (this call's parent) first. */
function MV_FAULTS(dir) {
  return `case "$*" in
  *"/current.tmp "*"/current")
    n=$(cat "${dir}/mv-cur-n" 2>/dev/null || echo 0); n=$((n + 1)); echo $n > "${dir}/mv-cur-n"
    if [ "$n" = 1 ]; then
      [ -n "$KILL_AT_SWITCH" ] && { echo switch >> "${dir}/signalled"; kill -"$KILL_AT_SWITCH" "$PPID"; }
      [ -n "$FAIL_SWITCH" ] && exit 1
      [ "$RESTART_AT_SWITCH" = exe ] && ln -sfn /root/.devos/sandbox/current/node "${dir}/root/proc/4242/exe"
      if [ -n "$SWITCH_LIES" ]; then ${REAL_MV} "$@" || exit $?; ln -sfn builds/not-this-build "$3"; exit 0; fi
    fi ;;
  *"/installed-build.tmp "*"/installed-build") [ -n "$KILL_AT_RECORD" ] && { echo record >> "${dir}/signalled"; kill -"$KILL_AT_RECORD" "$PPID"; } ;;
esac`;
}
/** The rm fake's fault: DROPIN_RELINK=dangling|live puts a link at the proof drop-in's path right after its first removal. */
function RM_FAULTS(dir, realRm) {
  return `case "$*" in
  "-f "*"/50-devos-install.conf")
    if [ -n "$DROPIN_RELINK" ] && [ ! -e "${dir}/relinked" ]; then
      : > "${dir}/relinked"; ${realRm} "$@"
      if [ "$DROPIN_RELINK" = dangling ]; then ln -s "${dir}/no-such-target" "$2"; else ln -s "${dir}/launcher.mjs" "$2"; fi
      exit 0
    fi ;;
esac`;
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
 * directory, the only entry under `builds`; the unit is installed and enabled, the proof drop-in is
 * gone, and this run's image tags are kept (the launcher serves them). Returns the build id. */
function installed(s, label) {
  assert.equal(s.r.status, 0, `${label}: ${s.r.stderr}`);
  assert.match(s.r.stdout, /^sandboxd-install-ok agent=sha256:a{64} egress=sha256:b{64}\n$/, label);
  const build = /:(i-[0-9]{14}-[0-9a-f]{8}) /.exec(s.calls.find((c) => c.includes("role.Dockerfile")))[1];
  assert.equal(readlinkSync(path.join(s.root, "current")), `builds/${build}`, label);
  assert.deepEqual(readdir(path.join(s.root, "builds")), [build], label);
  assert.deepEqual(readdir(path.join(s.root, "builds", build)), ["app", "catalogue.json", "docker-config", "node"], label);
  // The install record is w3-c's (M3.1 split plan): w3-b never writes this build into one; a seeded record is left as it was.
  const rec = path.join(s.root, "installed-build");
  assert.ok(!existsSync(rec) || !readFileSync(rec, "utf8").includes(build), label);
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
  // Codex PR450-r2: no busctl means the effective command cannot be read as data: refused before anything runs.
  const noBus = setup({ BUSCTL: "/nonexistent/busctl" });
  assert.equal(noBus.r.status, 1);
  assert.equal(noBus.r.stderr, "sandboxd-install-failed busctl-missing\n");
  assert.ok(!noBus.calls.some((c) => c.startsWith("docker ")));
  nothingInstalled(noBus, "no busctl");
  // Pre-review of the PR450-r2 fix (low 1): a busctl that cannot reach the system bus, or answers in another layout, is
  // refused the same way, before anything is built or stopped.
  for (const env of [{ BUS_RC: "1" }, { BUS_OUT: "" }, { BUS_OUT: 's "255.4-1ubuntu8.19"' }, { BUS_OUT: '{ "type": "s", "data": "255" }' }]) {
    const t = setup(env);
    assert.equal(t.r.status, 1, JSON.stringify(env));
    assert.equal(t.r.stderr, "sandboxd-install-failed busctl-missing\n", JSON.stringify(env));
    assert.ok(!t.calls.some((c) => c.startsWith("docker ") || c.startsWith("systemctl ")), JSON.stringify(env));
    nothingInstalled(t, `bus ${JSON.stringify(env)}`);
  }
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
      // 1b-i-w3-b: a good run releases only its launcher build tag; the previous build's pinned tags go with w3-c's record.
      const build = installed(s, label);
      assert.deepEqual(rmi, [`docker rmi devos-sandboxd-build:${build}`], label);
      assert.equal(readFileSync(path.join(s.root, "installed-build"), "utf8"), `${OLD}\n`, label);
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

test("AT16v (Codex PR442-r2): a build directory `mkdir` killed after making the directory fails `setup` and leaves no build directory", { timeout: 60_000 }, () => {
  const s = setup({ MKDIR_KILLED: "1" });
  assert.equal(s.r.status, 1, s.r.stderr);
  assert.equal(s.r.stderr, "sandboxd-install-failed setup\n");
  assert.deepEqual(s.calls.filter((c) => c.startsWith("docker ")), []);
  nothingInstalled(s, "mkdir-killed");
  // The same failure with the installer signalled too (a signal to the whole process group): `interrupted`, and still no
  // build directory.
  const g = setup({ MKDIR_KILLED: "group" });
  assert.equal(g.r.status, 1, g.r.stderr);
  assert.equal(g.r.stderr, "sandboxd-install-failed interrupted\n");
  assert.deepEqual(g.calls.filter((c) => c.startsWith("docker ")), []);
  nothingInstalled(g, "mkdir-killed-group");
});

// Design note "Cleanup is named before the step that makes it, and runs where no signal can stop it" (M3.1, after the
// review-round limit on #442).
test("AT16v (Codex PR442-r3): a second signal that reaches the removal of the build directory never leaves it", { timeout: 120_000 }, () => {
  // The killed `mkdir` with a process-group signal, then the same signal again at the EXIT trap's removal.
  const g = setup({ MKDIR_KILLED: "group", KILL_AT_RM: "1" });
  assert.equal(g.r.status, 1, g.r.stderr);
  assert.equal(g.r.stderr, "sandboxd-install-failed interrupted\n");
  assert.deepEqual(g.calls.filter((c) => c.startsWith("docker ")), []);
  nothingInstalled(g, "mkdir-killed-group-rm");
  // 1b-i-w: a good run keeps its build directory (`current` names it); the sweep's removals, after the record, run with
  // the signals ignored, so a signalled removal changes nothing: the install succeeds.
  const ok = setup({ KILL_AT_RM: "1" }, seedPrevious);
  installed(ok, "sweep-rm");
  // A failure that ends through `fail` from a check (no local digest) while the same signal reaches the EXIT trap's
  // removal: one fixed line, exit 1, nothing left (a `fail` exit whose removal is signalled; pre-review of the #442
  // replacement, low 3).
  const nd = setup({ DIGESTS: "none", KILL_AT_RM: "1" });
  assert.equal(nd.r.status, 1, nd.r.stderr);
  assert.equal(nd.r.stderr, "sandboxd-install-failed no-local-digest\n");
  nothingInstalled(nd, "no-digest-rm");
  // By source: STAGE names the build directory before its `mkdir`, and no signal is ever held.
  const src = readFileSync(SCRIPT, "utf8");
  assert.ok(src.indexOf('STAGE="$ROOT/builds/$B"') < src.indexOf('mkdir -m 0700 "$STAGE"'));
  assert.ok(!/trap '[A-Z]+=1' INT TERM HUP/.test(src));
});

test("AT16s (pre-review of the #442 replacement, medium 1): a signal that reaches only a command substitution's subshell is one fixed line and exit 1", { timeout: 60_000 }, () => {
  for (const [kill, reason] of [["digest", "no-local-digest"], ["config", "image-config"]]) {
    const s = setup({ KILL_SUBSHELL: kill });
    assert.equal(s.r.status, 1, `${kill}: ${s.r.stderr}`);
    assert.equal(s.r.stderr, `sandboxd-install-failed ${reason}\n`, kill);
    nothingInstalled(s, kill);
  }
  // By source: no command substitution assigns a value without its own fixed failure.
  const src = readFileSync(SCRIPT, "utf8").split("\n").filter((l) => !/^\s*#/.test(l));
  const assigns = src.filter((l) => /(^|[\s;])[A-Za-z_]+="[^"]*\$\(/.test(l));
  assert.ok(assigns.length >= 8, `${assigns.length}`);
  // 1b-i-w: a read whose failure is itself an answer says so on its own line (`|| load=unanswered`, `|| true` for an
  // `is-active` whose non-zero status is an answer, or its status kept as `rc`); none can end the run through `set -e`.
  // Codex PR458-r1 (1): an `is-active` read is never `|| true` any more: its status is kept as `rc` and checked with it.
  // Pre-review of w3-b (low): only the stop proof's and the put-back's named reads may treat a failure as an answer.
  for (const l of assigns) {
    if (/\|\| (fail [a-z-]+|return 1)/.test(l)) continue;
    assert.match(l, /^\s*(load="\$\(.*\|\| load=unanswered|got="\$\(.*\|\| got=""|.*; rc=\$\?)$/, l);
  }
});

test("AT16v (Codex PR444-r1): a full stdout pipe whose reader stays open never holds a good run or its install lock", { timeout: 60_000 }, () => {
  const t0 = Date.now();
  const s = setup({ STDOUT: "full" });
  assert.equal(s.r.status, 0, s.r.stderr);
  assert.equal(s.r.stderr, "");
  // The reader holds the pipe for 30 s; a blocked write would last that long.
  assert.ok(Date.now() - t0 < 20_000, `took ${Date.now() - t0} ms`);
  // 1b-i-w3-b: a good run installs its own build (the installed record is w3-c's).
  // (stdout is the held pipe, so the success line itself is not read here.)
  const [build] = readdir(path.join(s.root, "builds"));
  assert.match(build, /^i-\d{14}-[0-9a-f]{8}$/);
  assert.equal(readlinkSync(path.join(s.root, "current")), `builds/${build}`);
  assert.ok(existsSync(s.unit));
  // By source: the lock is released before the success line, which a time-limited external printf writes.
  const src = readFileSync(SCRIPT, "utf8");
  const ok = src.indexOf("{ timeout --kill-after=1 5 printf '%s\\n' \"sandboxd-install-ok");
  assert.ok(ok > -1 && src.lastIndexOf("exec 9>&-", ok) > -1);
});

test("AT16v (Codex PR444-r1, same class in `fail`): a full stderr pipe whose reader stays open never holds a failing run or its install lock", { timeout: 60_000 }, () => {
  const t0 = Date.now();
  const s = setup({ STDOUT: "full-stderr", FAIL_BUILD: "proxy.Dockerfile" });
  assert.equal(s.r.status, 1);
  // The reader holds the pipe for 30 s; a blocked fixed line would last that long (5 s limit, 1 s kill-after).
  assert.ok(Date.now() - t0 < 20_000, `took ${Date.now() - t0} ms`);
  nothingInstalled(s, "stderr-full");
  // By source: `say` writes through a time-limited external printf.
  assert.match(readFileSync(SCRIPT, "utf8"), /^say\(\) \{ \{ timeout --kill-after=1 5 printf '%s\\n' "\$1" >&8 8>&- 9>&-; \} 2>\/dev\/null \|\| true; \}$/m);
});

test("AT16v (Codex PR444-r2): the startup trap's line is time-limited too, so a signal with a full stderr still exits 1 quickly", { timeout: 60_000 }, () => {
  const src = readFileSync(SCRIPT, "utf8");
  // Codex PR453-r4: the startup trap is armed by the script's first line (its group with `set +x`), and `exec 8>&2` follows.
  const first = src.split("\n").find((l) => l.startsWith("{ trap "));
  assert.ok(first);
  // The startup trap, run exactly as the script has it, then signalled after `exec 8>&2`: plain, full and closed stderr.
  const body = `${first}\nexec 8>&2 || true\nset -euo pipefail\ntrap '' PIPE\nkill -TERM $$\nsleep 30\nexit 0\n`;
  const run = (pre) => {
    const t0 = Date.now();
    const r = spawnSync("bash", ["-c", `${pre}exec bash -c "$0"`, body], { encoding: "utf8", timeout: SPAWN_LIMIT_MS, killSignal: "SIGKILL" });
    if (r.error) throw new Error(`startup-trap run did not finish: ${r.error.code ?? r.error.message}`);
    return { r, ms: Date.now() - t0 };
  };
  const plain = run("");
  assert.equal(plain.r.status, 1);
  assert.equal(plain.r.stderr, "sandboxd-install-failed interrupted\n");
  const full = run("exec 2> >(exec sleep 30 >/dev/null 2>&1); head -c 300000 /dev/zero >&2 2>/dev/null & sleep 1; ");
  assert.equal(full.r.status, 1);
  // The reader holds the pipe for 30 s; a blocked builtin write would last that long (5 s limit, 1 s kill-after).
  assert.ok(full.ms < 20_000, `took ${full.ms} ms`);
  const closed = run("exec 2>&-; ");
  assert.equal(closed.r.status, 1);
  // By source, the whole class: every `printf` outside a command substitution the installer reads itself is a
  // time-limited external one (the two exceptions write only into `$(…)`: `real_is`'s sentinel and `pick`'s answer).
  const lines = src.split("\n").filter((l) => !/^\s*#/.test(l) && /\bprintf\b/.test(l));
  for (const l of lines) {
    const bare = l.replace(/timeout --kill-after=1 5 printf/g, "");
    if (!/\bprintf\b/.test(bare)) continue;
    // 1b-i-w: the safe forms, none of which can block: a sentinel `printf x` inside `$(…)` (`realpath`/`readlink`); a short
    // `printf` piped into the installer's own `cmp -s -`; a `printf` into the drop-in's `mktemp` file (Codex PR458-r1 (2)); and a function's answer
    // (`digest`, `live`) whose function is only ever called inside `$(…)` (checked below).
    const safe = [/\$\((realpath -e|readlink) "[^"]+" 2>\/dev\/null 8>&- 9>&- && printf x\)/, /printf '[^']*' [^|>]*\| cmp -s - /, /printf '[^']*'( "\$[A-Z_]+")+ > "\$DROPIN_TMP" /, /^  printf '%s' "\$pick"$/, /^  printf '%s %s' "\$pid" "\$inv"$/];
    assert.ok(safe.some((re) => re.test(l)), l);
  }
  // `pick`'s answer is `digest`'s output, and `digest` is only ever called inside a command substitution.
  const calls = src.split("\n").filter((l) => !/^\s*#/.test(l) && /\bdigest ghcr/.test(l));
  assert.equal(calls.length, 2);
  // Every removal of the build directory runs in a group whose fd 2 is /dev/null (the shell's job-status line included).
  // 1b-i-w: every `rm` the installer runs itself (not a Docker `d … rm`) is the first command of such a group.
  const rms = src.split("\n").filter((l) => !/^\s*#/.test(l) && /(^|[^a-z-])rm -/.test(l.replace(/\bd \d+ (network )?rm -f/g, "")));
  assert.ok(rms.some((l) => /\{ rm -rf "\$STAGE" 8>&- 9>&-; \} 2>\/dev\/null/.test(l)));
  for (const l of rms) for (const m of l.replace(/\bd \d+ (network )?rm -f/g, "").matchAll(/(.)?\s*rm -/g)) assert.equal(m[1], "{", l);
  for (const l of calls) assert.match(l, /^[A-Z]+="\$\(digest ghcr\.io\/devos\/sandbox-(agent|egress)\)" \|\| fail no-local-digest$/);
  // 1b-i-w: `live` too is only ever called inside a command substitution.
  const lives = src.split("\n").filter((l) => !/^\s*#/.test(l) && /\blive\b/.test(l) && !/^live\(\) \{/.test(l));
  assert.ok(lives.length > 0);
  for (const l of lives) assert.ok(!/\blive\b/.test(l.replace(/\$\(live\)/g, "")), l);
});

test("AT16v (Codex PR444-r3, design note \"The shell never writes to stderr\"): a child killed by a real signal, with a full stderr, never holds the run", { timeout: 60_000 }, () => {
  // MKDIR_KILLED=signal: the build directory's mkdir makes the directory, then dies of SIGTERM, so bash has a job-status line.
  const plain = setup({ MKDIR_KILLED: "signal" });
  assert.equal(plain.r.status, 1);
  assert.equal(plain.r.stderr, "sandboxd-install-failed setup\n");
  nothingInstalled(plain, "mkdir-signal");
  const t0 = Date.now();
  const full = setup({ MKDIR_KILLED: "signal", STDOUT: "full-stderr" });
  assert.equal(full.r.status, 1);
  // The reader holds the pipe for 30 s; a blocked job-status line would last that long.
  assert.ok(Date.now() - t0 < 20_000, `took ${Date.now() - t0} ms`);
  nothingInstalled(full, "mkdir-signal-full");
  // By source: fd 2 goes to /dev/null right after fd 8, `say`, `fail` and the failing trap, and before any other step.
  const src = readFileSync(SCRIPT, "utf8");
  const at = (x) => src.indexOf(x);
  // Every anchor is present (pre-review of w3-b, medium: a missing anchor made the first link always true), in this order.
  const order = ["exec 8>&2 || exec 8>&-", "say() {", "fail() {", "trap 'fail interrupted' INT TERM HUP", "exec 2>/dev/null || fail setup", "P=\"${SANDBOXD_PREFIX"];
  for (const x of order) assert.ok(at(x) > -1, x);
  for (let i = 1; i < order.length; i++) assert.ok(at(order[i - 1]) < at(order[i]), `${order[i - 1]} before ${order[i]}`);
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

test("AT16v (Codex PR442-r1): a signal during the first steps (the repository path) fails `interrupted` with nothing made", { timeout: 60_000 }, () => {
  const s = setup({ KILL_AT_DIRNAME: "1" });
  assert.equal(s.r.signal, null);
  assert.equal(s.r.status, 1);
  assert.equal(s.r.stderr, "sandboxd-install-failed interrupted\n");
  assert.deepEqual(s.calls, []);
  assert.ok(!existsSync(s.root));
  // The first command of the script is the trap that needs no function (a signal before `fail` exists). Codex PR453-r4
  // (medium): it runs before the start-up group that drops SHELLOPTS and BASH_ENV; it shares its
  // one-line group only with `set +euxv` (fd 2 and fd 1 on /dev/null, Codex PR456-r1 medium; a new fd of bash's own, the
  // real stderr, for the trap's line, Codex PR456-r1 low 1).
  const code = readFileSync(SCRIPT, "utf8").split("\n").filter((l) => l && !l.startsWith("#") && l !== "#!/usr/bin/env bash");
  assert.match(code[0], /^\{ trap '.*sandboxd-install-failed interrupted.*exit 1' INT TERM HUP; set \+euxv \+o posix; \} \{_sbd_err\}>&2 2>\/dev\/null >\/dev\/null \|\| \{ trap 'trap "" PIPE; exit 1' INT TERM HUP; set \+euxv \+o posix; \} 2>\/dev\/null >\/dev\/null$/);
  // Its line goes only to that fd, and only when the group set it; it never tests or writes fd 8.
  assert.match(code[0], /if \[ -n "\$\{_sbd_err-\}" \]; then .*>&"\$_sbd_err" 8>&- 9>&-/);
  assert.ok(!/\/dev\/fd\/8|>&8/.test(code[0]));
  // fd 8 is made permanent on the very next line; the start-up group follows it.
  // Pre-review 2 of the PR458-r2 fix (high): the refusal of any imported function comes straight after the first trap.
  assert.equal(code[1], '{ _sbd_env=$(</proc/$$/environ); case "$_sbd_env" in ""|*BASH_FUNC_*) _sbd_refuse=; _sbd_r=${_sbd_refuse:?} ;; esac; unset -v _sbd_env; } 2>/dev/null >/dev/null');
  assert.equal(code[2], "exec 8>&2 || exec 8>&-");
  assert.ok(code[3] === "{ export -n SHELLOPTS BASH_XTRACEFD BASH_ENV || true; unset BASH_ENV || true; } 2>/dev/null");
  // Codex PR456-r2: the exported check reads attributes by expansion (no command, no exit status to lose).
  // Codex PR456-r3 (medium): a name still exported after the drop ends the run with exit 1 and no child, not even a line.
  assert.equal(code[4], 'case "${SHELLOPTS@a}:${BASH_ENV@a}:${BASH_XTRACEFD@a}" in *x*) exit 1 ;; esac');
  assert.equal(code[5], "set -euo pipefail");
  // The first trap un-exports all three, then re-reads them, before its own child (Codex PR456-r3, medium).
  assert.match(code[0], /^\{ trap 'trap "" PIPE; set \+u; \{ export -n SHELLOPTS BASH_XTRACEFD BASH_ENV; \} 2>\/dev\/null \|\| true; case "\$\{SHELLOPTS@a\}:\$\{BASH_ENV@a\}:\$\{BASH_XTRACEFD@a\}" in \*x\*\) exit 1 ;; esac; if /);
  // Nothing before `set -euo pipefail` arms another trap.
  assert.ok(!code.slice(1, code.indexOf("set -euo pipefail")).some((l) => /^\s*\{?\s*trap /.test(l)));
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
  // Its unit file (so the next install's stop is made and proved, AT16b).
  mkdirSync(path.join(prefix, "etc/systemd/system"), { recursive: true });
  writeFileSync(path.join(prefix, "etc/systemd/system/devos-sandboxd.service"), "old-unit");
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
  // The previous build is swept after the switch; releasing its pinned tags needs w3-c's record, so none is released.
  assert.ok(!existsSync(path.join(s.root, "builds", PREV)));
  assert.ok(!s.calls.some((c) => c.startsWith("docker rmi") && c.includes(PREV)));
});

const EXEC_ARGV = ["/usr/bin/flock", "--nonblock", "--no-fork", "--conflict-exit-code", "75", "/root/.devos/sandboxd.lock", "/root/.devos/sandbox/current/node", "/root/.devos/sandbox/current/app/dist/sandboxd-main.js"];
const EXEC_CMD = EXEC_ARGV.join(" ");
const BUSCTL_PROBE = "--json=short get-property org.freedesktop.systemd1 /org/freedesktop/systemd1 org.freedesktop.systemd1.Manager Version";
const BUSCTL_ARGS = "--json=short get-property org.freedesktop.systemd1 /org/freedesktop/systemd1/unit/devos_2dsandboxd_2eservice org.freedesktop.systemd1.Service ExecStartEx";
/** One ExecStartEx entry as busctl's JSON gives it: [path, argv, flags, 7 run-time numbers]. */
const execEntry = (argv = EXEC_ARGV, p = argv[0], flags = [], tail = [0, 0, 0, 0, 0, 0, 0]) => [p, argv, flags, ...tail];
const execJson = (...entries) => JSON.stringify({ type: "a(sasasttttuii)", data: entries });
const BAD_EXEC = [
  execJson(execEntry(["/usr/local/bin/other-launcher"])), // an operator's drop-in reset ExecStart
  execJson(execEntry(EXEC_ARGV.map((a) => a.replace("current", "builds/i-20261201000000-0000abcd")))), // a pinned build, not `current`
  execJson(execEntry([...EXEC_ARGV, "--x"])), // another command line
  // Codex PR450-r2: `--nonblock --no-fork` quoted as one argument (`systemctl show` printed it as the two).
  execJson(execEntry(["/usr/bin/flock", "--nonblock --no-fork", ...EXEC_ARGV.slice(3)])),
  execJson(execEntry([EXEC_ARGV.slice(0, 2).join(" "), ...EXEC_ARGV.slice(2)], "/usr/bin/flock")), // argv[0] joined with an argument
  execJson(execEntry([...EXEC_ARGV.slice(0, 7), `${EXEC_ARGV[7]} --x`])), // an extra argument inside the last element
  execJson(execEntry(EXEC_ARGV, "/bin/flock")), // another executable
  execJson(execEntry(EXEC_ARGV.filter((a) => a !== "--nonblock"))), // the unit's flags changed
  execJson(execEntry(), execEntry()), // two commands
  execJson(), // no command at all
  execJson(execEntry(EXEC_ARGV, EXEC_ARGV[0], ["ignore-failure"])), // a `-` prefix
  execJson(execEntry(EXEC_ARGV, EXEC_ARGV[0], ["privileged"])), // a `+` prefix
  execJson(execEntry(EXEC_ARGV, EXEC_ARGV[0], [], [0, 0, 0, 0, 0, 0])), // six run-time fields, not seven
  execJson(execEntry(EXEC_ARGV, EXEC_ARGV[0], [], [0, 0, 0, 0, 0, 0, 0, 0])), // eight
  execJson(execEntry(EXEC_ARGV, EXEC_ARGV[0], [], [0, 0, 0, 0, 0, 0, "x"])), // a field that is not a number
  JSON.stringify({ type: "a(sasbttttuii)", data: [[EXEC_ARGV[0], EXEC_ARGV, false, 0, 0, 0, 0, 0, 0, 0]] }), // the ExecStart form
  JSON.stringify({ type: "a(sasasttttuii)", data: [execEntry()] }, null, 1), // pretty, not short, JSON
  `${execJson(execEntry())}\n${execJson(execEntry())}`, // two answers
  `ExecStart={ path=/usr/bin/flock ; argv[]=${EXEC_CMD} ; ignore_errors=no ; start_time=[n/a] ; stop_time=[n/a] ; pid=0 ; code=(null) ; status=0/0 }`, // display text
  "", // nothing
];
/** Each wrong ExecStart answer halts with `exec-start`, before `enable` and the switch, and keeps what was there. */
function badExecStart(previous) {
  for (const [i, BUSCTL_OUT] of BAD_EXEC.entries()) {
    const tag = `${i} previous=${previous}`;
    const s = setup({ BUSCTL_OUT }, previous ? seedPrevious : () => {});
    assert.equal(s.r.status, 1, tag);
    assert.equal(s.r.stderr, "sandboxd-install-failed exec-start\nsandboxd-install-halted\n", tag);
    assert.ok(noRestart(s.calls), tag);
    assert.ok(!s.calls.some((c) => c.startsWith("systemctl enable")), tag);
    if (previous) {
      assert.equal(readlinkSync(path.join(s.root, "current")), `builds/${PREV}`, tag);
      assert.equal(readFileSync(path.join(s.root, "installed-build"), "utf8").trim(), PREV, tag);
    } else {
      assert.ok(!readdir(s.root).includes("current"), tag);
      assert.ok(!existsSync(path.join(s.root, "installed-build")), tag);
    }
    assert.ok(!s.calls.some((c) => c.startsWith("docker rmi") && c.includes(PREV)), tag);
  }
}
test("AT16w (Codex PR450-r1 (1)): once the proof drop-in is gone, the effective ExecStart must be the unit's own through `current`, else `exec-start` halts before the switch", { timeout: 120_000 }, () => {
  badExecStart(true);
  const rc = setup({ BUSCTL_RC: "1" }, seedPrevious);
  assert.equal(rc.r.stderr, "sandboxd-install-failed exec-start\nsandboxd-install-halted\n");
  assert.equal(readlinkSync(path.join(rc.root, "current")), `builds/${PREV}`);
  // The exact answer, with whatever run-time numbers follow the flags (a running process, uint64 timestamps), passes.
  const ok = setup({ BUSCTL_OUT: execJson(execEntry(EXEC_ARGV, EXEC_ARGV[0], [], [1765250400000000, 123456789, 0, 0, 4242, 0, 0])) }, seedPrevious);
  assert.equal(ok.r.status, 0, ok.r.stderr);
  // The read is one busctl call of the unit's ExecStartEx in short JSON, after the drop-in's removal and its reload, and
  // before `enable` and the switch.
  const at = (re) => ok.calls.findIndex((c) => re.test(c));
  assert.deepEqual(ok.calls.filter((c) => c.startsWith("busctl ")), [`busctl ${BUSCTL_PROBE}`, `busctl ${BUSCTL_ARGS}`]);
  assert.ok(at(/^busctl .* Version$/) < at(/^docker /));
  assert.ok(!ok.calls.some((c) => /^systemctl show -p ExecStart/.test(c)));
  assert.ok(at(/^busctl .* ExecStartEx$/) > at(/^systemctl show -p Restart --value /));
  assert.ok(at(/^busctl .* ExecStartEx$/) < at(/^systemctl enable /));
  // Codex PR450-r3 (1): `enable` runs with `--no-reload`, and no reload of any kind (an explicit one, or a plain
  // `enable`'s own) follows the read-back on a good install.
  assert.ok(ok.calls.includes("systemctl enable --no-reload devos-sandboxd"));
  assert.ok(!ok.calls.slice(at(/^busctl .* ExecStartEx$/)).some((c) => c.startsWith("systemctl daemon-reload")));
  // Both busctl calls drop DBUS_SYSTEM_BUS_ADDRESS (the fake fails if it sees it), so a set variable changes nothing.
  const envBus = setup({ DBUS_SYSTEM_BUS_ADDRESS: "unix:path=/nonexistent" }, seedPrevious);
  assert.equal(envBus.r.status, 0, envBus.r.stderr);
  assert.equal(envBus.calls.filter((c) => c.startsWith("busctl ")).length, 2);
  // The fake's own answer follows the unit file, so the merged unit's ExecStart is exactly the one required.
  const plain = setup({}, seedPrevious);
  assert.equal(plain.r.status, 0, plain.r.stderr);
  assert.match(readFileSync(path.join(REPO, "scripts/server/sandboxd/devos-sandboxd.service"), "utf8"), new RegExp(`^ExecStart=${EXEC_CMD.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}$`, "m"));
});

test("AT16w (Codex PR450-r1 (1)), first install: a wrong effective ExecStart halts with `exec-start` and leaves no `current` and no record", { timeout: 120_000 }, () => {
  badExecStart(false);
});

test("AT16w (Codex PR450-r1 (2)): the proved invocation is proved still serving after the switch; a restart before it puts `current` back and halts", { timeout: 120_000 }, () => {
  for (const mode of ["1", "exe"]) {
    for (const previous of [true, false]) {
      const tag = `${mode} previous=${previous}`;
      const s = setup({ RESTART_AT_SWITCH: mode }, previous ? seedPrevious : () => {});
      assert.equal(s.r.status, 1, tag);
      assert.equal(s.r.stderr, "sandboxd-install-failed start-exited\nsandboxd-install-halted\n", tag);
      // The switch happened (one rename onto `current`) and was put back before the halt; the record is untouched.
      if (previous) {
        assert.equal(readlinkSync(path.join(s.root, "current")), `builds/${PREV}`, tag);
        assert.equal(readFileSync(path.join(s.root, "installed-build"), "utf8").trim(), PREV, tag);
        assert.deepEqual(readdir(path.join(s.root, "builds")), [PREV], tag);
      } else {
        assert.ok(!readdir(s.root).includes("current"), tag);
        assert.ok(!existsSync(path.join(s.root, "installed-build")), tag);
        assert.deepEqual(readdir(path.join(s.root, "builds")), [], tag);
      }
      assert.ok(existsSync(path.join(s.dir, "mv-cur-n")), tag);
      assert.ok(!s.calls.some((c) => c.startsWith("docker rmi") && c.includes(PREV)), tag);
      assert.deepEqual(sysCalls(s.calls).slice(-4), ["systemctl disable devos-sandboxd", "systemctl daemon-reload", "systemctl show -p LoadState --value devos-sandboxd", "systemctl is-active devos-sandboxd"], tag);
    }
  }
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

test("AT16w: a failed proof or a failure before the switch halts and never switches `current`; a failure after the switch puts it back before the halt", { timeout: 120_000 }, () => {
  for (const env of [{ SOCKET_GARBLED: "not json" }, { START_EXITS: "1" }, { KILL_AT_START: "1" }]) {
    const s = setup(env, seedPrevious);
    const label = JSON.stringify(env);
    assert.equal(s.r.status, 1, label);
    assert.match(s.r.stderr, /^sandboxd-install-failed (start-unanswered|start-exited|interrupted)\nsandboxd-install-halted\n$/, label);
    assert.equal(readlinkSync(path.join(s.root, "current")), `builds/${PREV}`, label);
    assert.deepEqual(readdir(path.join(s.root, "builds")), [PREV], label);
  }
  // `enable` makes no wants link: it runs before the switch (AT16b, PR437-r2), so `current` is never switched.
  const late = setup({ ENABLE_NO_LINK: "1" }, seedPrevious);
  assert.equal(late.r.status, 1);
  assert.equal(late.r.stderr, "sandboxd-install-failed enable\nsandboxd-install-halted\n");
  assert.equal(readlinkSync(path.join(late.root, "current")), `builds/${PREV}`);
  assert.deepEqual(readdir(path.join(late.root, "builds")), [PREV]);
  // The check after the switch fails (a restart at the switch; the record is w3-c's): `current` is put back to the
  // previous build, or removed on a first install, before the halt; the new build directory is removed with its tags.
  for (const first of [false, true]) {
    const s = setup({ RESTART_AT_SWITCH: "1" }, first ? () => {} : seedPrevious);
    const label = first ? "first install" : "previous build";
    assert.equal(s.r.status, 1, label);
    assert.equal(s.r.stderr, "sandboxd-install-failed start-exited\nsandboxd-install-halted\n", label);
    if (first) assert.ok(!existsSync(path.join(s.root, "current")) && !readdir(s.root).includes("current"), label);
    else assert.equal(readlinkSync(path.join(s.root, "current")), `builds/${PREV}`, label);
    assert.deepEqual(readdir(path.join(s.root, "builds")), first ? [] : [PREV], label);
    assert.ok(s.calls.some((c) => /^docker rmi ghcr\.io\/devos\/sandbox-agent:i-\d{14}-[0-9a-f]{8} /.test(c) && !c.includes(PREV)), label);
  }
});

test("AT16w (pre-review 2, medium 2): a put-back of `current` that cannot be proved fails `current-unproven`, halts and keeps the build directory and its tags", { timeout: 120_000 }, () => {
  for (const first of [false, true]) {
    const s = setup({ RESTART_AT_SWITCH: "1", FAIL_PUTBACK: "1" }, first ? () => {} : seedPrevious);
    const label = first ? "first install" : "previous build";
    assert.equal(s.r.status, 1, label);
    assert.equal(s.r.stderr, "sandboxd-install-failed current-unproven\nsandboxd-install-halted\n", label);
    // `current` still names this run's build, so its directory and its pinned tags are kept.
    const builds = readdir(path.join(s.root, "builds"));
    const mine = builds.filter((b) => b !== PREV);
    assert.equal(mine.length, 1, `${label}: ${builds}`);
    assert.equal(readlinkSync(path.join(s.root, "current")), `builds/${mine[0]}`, label);
    assert.ok(existsSync(path.join(s.root, "builds", mine[0], "node")), label);
    assert.ok(!s.calls.some((c) => c.startsWith("docker rmi") && c.includes(`sandbox-agent:${mine[0]}`)), label);
    if (!first) assert.deepEqual(builds.sort(), [PREV, mine[0]].sort(), label);
  }
});

test("AT16w: a good install sweeps every other entry under `builds` (an unproved build, a stray file, a link as a link)", { timeout: 60_000 }, () => {
  let outside = "";
  const s = setup({}, (prefix) => {
    seedPrevious(prefix);
    const builds = path.join(prefix, "root/.devos/sandbox/builds");
    mkdirSync(path.join(builds, "i-20261202000000-0000beef", "app"), { recursive: true });
    writeFileSync(path.join(builds, ".hidden"), "x");
    writeFileSync(path.join(builds, "..dots"), "x");
    outside = path.join(prefix, "outside");
    mkdirSync(outside);
    writeFileSync(path.join(outside, "keep"), "keep");
    symlinkSync(outside, path.join(builds, "i-20261203000000-0000cafe"));
  });
  installed(s, "sweep");
  assert.equal(readFileSync(path.join(outside, "keep"), "utf8"), "keep");
});

// Ported from 1b-i-t (`5b34e97f`) onto the builds/current layout (pre-review of 1b-i-w, high 1): AT16 and AT16b.
const sysCalls = (calls) => calls.filter((c) => c.startsWith("systemctl"));
/** No second start and no enable: nothing was restarted after a halt. */
const noRestart = (calls) => sysCalls(calls).filter((c) => c.startsWith("systemctl start")).length <= 1 && !sysCalls(calls).some((c) => c.startsWith("systemctl enable"));
const releasedOwnTags = (calls) => calls.some((c) => /^docker rmi .*ghcr\.io\/devos\/sandbox-agent:i-\d{14}-[0-9a-f]{8} /.test(c) && !c.includes(PREV));

test("c2-b-ii-a-1b (Codex PR426-r3): a failure after the start halts: stopped, disabled, unit removed, nothing restarted", { timeout: 120_000 }, () => {
  const cases = [
    [{ NO_SOCKET: "1" }, "no-socket", () => {}],
    [{ SYSTEMCTL_FAIL: "start" }, "start", () => {}],
    [{ SYSTEMCTL_FAIL: "enable" }, "enable", () => {}],
    [{ ENABLE_NO_LINK: "1" }, "enable", () => {}],
    [{ SYSTEMCTL_FAIL: "daemon-reload" }, "daemon-reload", () => {}],
    [{ START_EXITS: "1" }, "start-exited", () => {}],
    [{ RESTART_AFTER_FIRST: "1" }, "start-exited", () => {}],
    [{ RESTART_AT_SWITCH: "1" }, "start-exited", () => {}],
  ];
  for (const previous of [false, true]) {
    for (const [env, reason, pre] of cases) {
      const tag = `${JSON.stringify(env)} ${reason} previous=${previous}`;
      const { r, calls, root, unit } = setup(env, (prefix) => { if (previous) seedPrevious(prefix); pre(prefix); });
      assert.equal(r.status, 1, tag);
      assert.equal(r.stderr, `sandboxd-install-failed ${reason}\nsandboxd-install-halted\n`, tag);
      const sc = sysCalls(calls);
      // One start (none before a failed reload); `enable` only once the start proof passed (Codex PR434-r1 (2)).
      assert.equal(sc.filter((c) => c.startsWith("systemctl start")).length, reason === "daemon-reload" ? 0 : 1, tag);
      assert.equal(sc.filter((c) => c.startsWith("systemctl enable")).length, reason === "enable" || env.RESTART_AT_SWITCH ? 1 : 0, tag);
      assert.deepEqual(sc.slice(-4), ["systemctl disable devos-sandboxd", "systemctl daemon-reload", "systemctl show -p LoadState --value devos-sandboxd", "systemctl is-active devos-sandboxd"], tag);
      assert.ok(!existsSync(unit), tag);
      // 1b-i-w: `current` names the previous proved build (none on a first install), and the new build directory is gone.
      if (previous) assert.equal(readlinkSync(path.join(root, "current")), `builds/${PREV}`, tag);
      else assert.ok(!readdir(root).includes("current"), tag);
      assert.deepEqual(readdir(path.join(root, "builds")), previous ? [PREV] : [], tag);
      // The halt's stop was proved, so this install's own tags go; the previous install's record and tags are kept.
      assert.ok(releasedOwnTags(calls), tag);
      assert.ok(!calls.some((c) => c.startsWith("docker rmi") && c.includes(PREV)), tag);
      if (previous) assert.equal(readFileSync(path.join(root, "installed-build"), "utf8").trim(), PREV, tag);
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
  assert.deepEqual(sysCalls(killed.calls).slice(-4), ["systemctl disable devos-sandboxd", "systemctl daemon-reload", "systemctl show -p LoadState --value devos-sandboxd", "systemctl is-active devos-sandboxd"]);
  // The ceiling covers a restart sweep: 30 minutes, the c4 check's limit; a launcher that exits fails at once.
  assert.match(readFileSync(SCRIPT, "utf8"), /^SOCKET_WAIT="\$\{SANDBOXD_SOCKET_WAIT:-1800\}"$/m);
  const t0 = Date.now();
  const exited = setup({ START_EXITS: "1", SANDBOXD_SOCKET_WAIT: "60" });
  assert.equal(exited.r.stderr, "sandboxd-install-failed start-exited\nsandboxd-install-halted\n");
  assert.ok(Date.now() - t0 < 30_000);
});

test("c2-b-ii-a-1b (Codex PR424-r1 (4)): a stop that is not proved halts before the swap; a halt that cannot prove its stop keeps every tag and says so", { timeout: 120_000 }, () => {
  // Codex PR458-r1 (1): an `inactive` or `failed` answer whose query timed out (124), was killed (137) or failed (1) is unproved.
  for (const env of [{ SYSTEMCTL_FAIL: "stop" }, { IS_ACTIVE: "none" }, { IS_ACTIVE: "unknown-state" }, { IS_ACTIVE: "deactivating" }, { IS_ACTIVE: "active" },
    { IS_ACTIVE_RC: "124" }, { IS_ACTIVE: "failed", IS_ACTIVE_RC: "137" }, { IS_ACTIVE_RC: "1" }, { IS_ACTIVE_RC: "0" }]) {
    const tag = JSON.stringify(env);
    const { r, calls, root, unit } = setup(env, seedPrevious);
    assert.equal(r.status, 1, tag);
    assert.equal(r.stderr, "sandboxd-install-failed stop\nsandboxd-install-halt-unproven\n", tag);
    // Nothing was switched, and nothing is started.
    assert.equal(readlinkSync(path.join(root, "current")), `builds/${PREV}`, tag);
    assert.ok(!sysCalls(calls).some((c) => c.startsWith("systemctl enable") || c.startsWith("systemctl start")), tag);
    assert.ok(!existsSync(unit), tag);
    // The previous launcher may still run from its tags, so they are kept; no launcher ever ran from this install's own
    // tags (nothing was started), so the EXIT trap releases those.
    assert.ok(!calls.some((c) => c.startsWith("docker rmi") && c.includes(PREV)), tag);
    assert.ok(releasedOwnTags(calls), tag);
  }
  // A halt whose own stop fails keeps the tags too (FAIL_SECOND_STOP: the start-up's stop works, the halt's does not).
  const late = setup({ NO_SOCKET: "1", FAIL_SECOND_STOP: "1" }, seedPrevious);
  assert.equal(late.r.stderr, "sandboxd-install-failed no-socket\nsandboxd-install-halt-unproven\n");
  assert.ok(!late.calls.some((c) => c.startsWith("docker rmi ghcr.io/")));
  assert.ok(noRestart(late.calls));
  // Pre-review of 1b-i-w (low 3): the build directory a launcher may still run from is kept with its tags; `current` is
  // never switched.
  assert.equal(readdir(path.join(late.root, "builds")).length, 2);
  assert.equal(readlinkSync(path.join(late.root, "current")), `builds/${PREV}`);
  // A halt whose stop reports success while the launcher is still active has not proved it either.
  const sticky = setup({ NO_SOCKET: "1", STICKY_SECOND_STOP: "1" }, seedPrevious);
  assert.equal(sticky.r.stderr, "sandboxd-install-failed no-socket\nsandboxd-install-halt-unproven\n");
  assert.ok(!sticky.calls.some((c) => c.startsWith("docker rmi ghcr.io/")));
  // `failed` and `inactive` are stopped: the install goes ahead, after a stop of the loaded unit.
  for (const st of ["failed", "inactive"]) {
    const ok = setup({ IS_ACTIVE: st }, seedPrevious);
    assert.equal(ok.r.status, 0, ok.r.stderr);
    assert.ok(ok.calls.includes("systemctl stop devos-sandboxd"), st);
    installed(ok, st);
    // Releasing the previous build's tags needs w3-c's record; w3-b releases none of them.
    assert.ok(!ok.calls.some((c) => c.startsWith("docker rmi") && c.includes(PREV)), st);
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
  const link = setup({}, (prefix) => { seedPrevious(prefix); symlinkSync(realpathSync(mkdtempSync(path.join(os.tmpdir(), "devos-rundir-link-"))), path.join(prefix, "run/devos-sandbox")); });
  assert.equal(link.r.stderr, "sandboxd-install-failed run-dir\nsandboxd-install-halted\n");
  const clean = setup({}, withDir);
  assert.equal(clean.r.status, 0, clean.r.stderr);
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
  // Codex PR450-r1: then the effective ExecStart read back (over busctl since PR450-r2, so not a systemctl call), and one
  // more snapshot after the switch.
  assert.deepEqual(sc.slice(-8), [snap, snap, "systemctl daemon-reload", "systemctl show -p Restart --value devos-sandboxd", snap, "systemctl enable --no-reload devos-sandboxd", snap, snap]);
  assert.ok(!sc.some((c) => /NRestarts/.test(c)));
  // A restart counter carried over from before this start (Codex PR430-r2 (2)) never fails a healthy launcher.
  const carried = setup({ NRESTARTS: "3" }, seedPrevious);
  assert.equal(carried.r.status, 0, carried.r.stderr);
  assert.notEqual(installed(carried, "carried"), PREV);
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
  // Codex PR430-r3 (2): the delayed start installs its own new build, not the seeded previous one.
  assert.notEqual(installed(slow, "slow"), PREV);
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
    assert.equal(readFileSync(path.join(root, "installed-build"), "utf8").trim(), PREV, tag);
    assert.ok(!calls.some((c) => c.startsWith("docker rmi") && c.includes(PREV)), tag);
    assert.ok(noRestart(calls), tag);
  }
});

test("c2-b-ii-a-1b-i-t (Codex PR432-r1 (1)): no restart can pass for the first start: Restart=no holds for the whole proof", { timeout: 120_000 }, () => {
  const s = setup();
  assert.equal(s.r.status, 0, s.r.stderr);
  const dir = path.join(s.root, "../../../..");
  // The drop-in's whole text is pinned by AT16w; here, that it sets Restart=no with no forced exit status.
  assert.match(readFileSync(path.join(dir, "dropin-at-start"), "utf8"), /\nRestart=no\nRestartForceExitStatus=\n$/);
  // Every snapshot of the proof saw the drop-in; only the three after its removal (around the enable, and after the
  // switch, Codex PR450-r1 (2)) did not.
  const snaps = readFileSync(path.join(dir, "dropin-snaps"), "utf8").trim().split("\n");
  assert.ok(snaps.length >= 6);
  assert.deepEqual(snaps, [...Array(snaps.length - 3).fill("1"), "0", "0", "0"]);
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
  // Codex PR453-r4 (low): `always` from a query that then fails proves nothing: it halts, with no enable and no record.
  const failed = setup({ RESTART_POLICY: "always", RESTART_RC: "1" });
  assert.equal(failed.r.status, 1);
  assert.equal(failed.r.stderr, "sandboxd-install-failed restart-policy\nsandboxd-install-halted\n");
  assert.ok(!failed.calls.some((c) => c.startsWith("systemctl enable")));
  assert.ok(!existsSync(path.join(failed.root, "installed-build")));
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
  assert.ok(at(/^systemctl enable --no-reload devos-sandboxd$/) > at(/^systemctl show -p Restart --value /));
  // A link that cannot be removed (a directory there) fails `unit` before the swap, and the halt then reports it.
  const stuck = setup({}, (prefix) => { seedPrevious(prefix); mkdirSync(path.join(prefix, "etc/systemd/system/multi-user.target.wants/devos-sandboxd.service/x"), { recursive: true }); });
  assert.match(stuck.r.stderr, /^sandboxd-install-failed unit\n/);
  assert.ok(!stuck.calls.some((c) => c.startsWith("systemctl start") || c.startsWith("systemctl enable")));
  // Refused before the start: `current` still names the previous build.
  assert.equal(readlinkSync(path.join(stuck.root, "current")), `builds/${PREV}`);
});

// Ported from 1b-i-t (`5b34e97f`) onto the builds/current layout (pre-review 2 of 1b-i-w, medium 1): AT16b's halt
// read-back, a dead stderr, the outcome after the record, and a full stdout pipe.

test("c2-b-ii-a-1b (Codex PR428-r1 (5)): a closed or broken stderr never skips the halt", { timeout: 60_000 }, () => {
  for (const STDERR of ["closed", "broken"]) {
    const { r, calls, unit, root } = setup({ NO_SOCKET: "1", STDERR }, seedPrevious);
    assert.equal(r.status, 1, STDERR);
    assert.ok(!existsSync(unit), STDERR);
    assert.deepEqual(sysCalls(calls).slice(-4), ["systemctl disable devos-sandboxd", "systemctl daemon-reload", "systemctl show -p LoadState --value devos-sandboxd", "systemctl is-active devos-sandboxd"], STDERR);
    assert.ok(noRestart(calls), STDERR);
    assert.ok(releasedOwnTags(calls), STDERR);
    assert.equal(readlinkSync(path.join(root, "current")), `builds/${PREV}`, STDERR);
  }
});

test("c2-b-ii-a-1b-i (Codex PR428-r3 (1)): the halt reports `halted` only for the state it read back", { timeout: 120_000 }, () => {
  const wants = (unit) => path.join(path.dirname(unit), "multi-user.target.wants/devos-sandboxd.service");
  const gone = (p) => { try { lstatSync(p); return false; } catch { return true; } };
  // A proved halt leaves no unit file and no wants link, and reads back `LoadState` after its acts.
  const ok = setup({ NO_SOCKET: "1" }, seedPrevious);
  assert.equal(ok.r.stderr, "sandboxd-install-failed no-socket\nsandboxd-install-halted\n");
  assert.ok(gone(ok.unit) && gone(wants(ok.unit)));
  assert.deepEqual(sysCalls(ok.calls).slice(-2), ["systemctl show -p LoadState --value devos-sandboxd", "systemctl is-active devos-sandboxd"]);
  // `disable` failed: the halt removes the unit's own wants link itself, and the read-back proves it.
  const noDisable = setup({ NO_SOCKET: "1", SYSTEMCTL_FAIL: "disable" }, seedPrevious);
  assert.equal(noDisable.r.stderr, "sandboxd-install-failed no-socket\nsandboxd-install-halted\n");
  assert.ok(gone(noDisable.unit) && gone(wants(noDisable.unit)));
  // Anything the halt could not remove, or a read-back that is not a positive `not-found` (Codex PR430-r1 (1): an empty
  // answer, a failed or killed call, a unit still loadable from another path, a masked unit), is never `halted`.
  for (const env of [
    { NO_SOCKET: "1", SYSTEMCTL_FAIL: "disable", UNIT_STUCK: "1" },
    { NO_SOCKET: "1", UNIT_STUCK: "1" },
    { NO_SOCKET: "1", WANTS_STUCK: "1" },
    { NO_SOCKET: "1", DROPIN_STUCK: "1" },
    { NO_SOCKET: "1", ACTIVE_AFTER_HALT: "1" },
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
    const { r, calls, root } = setup(env, seedPrevious);
    assert.equal(r.status, 1, tag);
    assert.equal(r.stderr, "sandboxd-install-failed no-socket\nsandboxd-install-halt-unproven\n", tag);
    assert.deepEqual(sysCalls(calls).slice(-2), ["systemctl show -p LoadState --value devos-sandboxd", "systemctl is-active devos-sandboxd"], tag);
    assert.ok(noRestart(calls), tag);
    assert.equal(readlinkSync(path.join(root, "current")), `builds/${PREV}`, tag);
    // Codex PR453-r3 (1): a halt that is not proved keeps this install's build and its tags, since systemd may still hold
    // a command naming them (a failed reload or removal, a unit still loadable).
    assert.ok(!releasedOwnTags(calls), tag);
    assert.equal(readdir(path.join(root, "builds")).length, 2, tag);
  }
});

test("c2-b-ii-a-1b-i-t (Codex PR432-r2 (2)): a full stdout pipe whose reader stays open never holds a good install", { timeout: 60_000 }, () => {
  const t0 = Date.now();
  const s = setup({ STDOUT: "full" }, seedPrevious);
  assert.equal(s.r.status, 0, s.r.stderr);
  assert.equal(s.r.stderr, "");
  // The reader holds the pipe for 30 s; a blocked builtin write would last that long.
  assert.ok(Date.now() - t0 < 20_000, `took ${Date.now() - t0} ms`);
  assert.match(readFileSync(path.join(s.root, "installed-build"), "utf8"), /^i-\d{14}-[0-9a-f]{8}\n$/);
});

// Ported from 1b-i-t (`5b34e97f`; pre-review 2 of 1b-i-w, medium 1): the three AT16b guards still without a case here.
test("c2-b-ii-a-1b-i-t (Codex PR432-r1 (2)), ported to 1b-i-w: a default ACL on /run that appears during staging, or that cannot be re-read, halts after the stop", { timeout: 60_000 }, () => {
  const s = setup({ ACL_LATE: "1" }, seedPrevious);
  assert.equal(s.r.status, 1);
  assert.equal(s.r.stderr, "sandboxd-install-failed run-default-acl\nsandboxd-install-halted\n");
  assert.equal(s.calls.filter((c) => /^getfacl -d -c -p .*\/run$/.test(c)).length, 2);
  assert.ok(s.calls.findIndex((c) => /^systemctl stop /.test(c)) < s.calls.findLastIndex((c) => /^getfacl -d /.test(c)));
  assert.ok(!s.calls.some((c) => c.startsWith("systemctl enable") || c.startsWith("systemctl start")));
  assert.equal(readlinkSync(path.join(s.root, "current")), `builds/${PREV}`);
  // Pre-review lows of #432 round 2: the re-read after the stop failing is its own reason, and halts too.
  const u = setup({ ACL_RC_LATE: "1" }, seedPrevious);
  assert.equal(u.r.status, 1);
  assert.equal(u.r.stderr, "sandboxd-install-failed run-acl-unreadable\nsandboxd-install-halted\n");
  assert.ok(!u.calls.some((c) => c.startsWith("systemctl enable") || c.startsWith("systemctl start")));
});

const gone = (p) => { try { lstatSync(p); return false; } catch { return true; } };
const CURRENT = (s) => path.join(s.root, "current");

test("AT16w (#447 L1 a): `current` is read back after the switch; a rename that leaves another target, or fails, is put back and halts", { timeout: 120_000 }, () => {
  for (const env of [{ SWITCH_LIES: "1" }, { FAIL_SWITCH: "1" }]) {
    for (const first of [false, true]) {
      const s = setup(env, first ? () => {} : seedPrevious);
      const label = `${JSON.stringify(env)} ${first ? "first install" : "previous build"}`;
      assert.equal(s.r.status, 1, label);
      assert.equal(s.r.stderr, "sandboxd-install-failed current\nsandboxd-install-halted\n", label);
      assert.equal(s.r.stdout, "", label);
      // `current` names the previous proved build, or nothing on a first install; never the new or the lied-about one.
      if (first) assert.ok(gone(CURRENT(s)), label);
      else assert.equal(readlinkSync(CURRENT(s)), `builds/${PREV}`, label);
      assert.deepEqual(readdir(path.join(s.root, "builds")), first ? [] : [PREV], label);
      assert.ok(first ? !existsSync(path.join(s.root, "installed-build")) : readFileSync(path.join(s.root, "installed-build"), "utf8") === `${PREV}\n`, label);
      assert.ok(!existsSync(s.unit), label);
      assert.ok(releasedOwnTags(s.calls), label);
    }
  }
});

test("AT16w (#447 L1 b): the drop-in is proved gone as a link too; a link left at its path halts before the switch", { timeout: 120_000 }, () => {
  // `dangling`: no target, so only the link test sees it; `live`: a link to a file that exists.
  for (const kind of ["dangling", "live"]) {
    const s = setup({ DROPIN_RELINK: kind }, seedPrevious);
    assert.equal(s.r.status, 1, kind);
    assert.equal(s.r.stderr, "sandboxd-install-failed restart-policy\nsandboxd-install-halted\n", kind);
    assert.ok(existsSync(path.join(s.dir, "relinked")), `${kind}: the link was placed`);
    assert.equal(readlinkSync(CURRENT(s)), `builds/${PREV}`, kind);
    assert.deepEqual(readdir(path.join(s.root, "builds")), [PREV], kind);
    assert.ok(gone(path.join(s.prefix, DROPIN_REL)), `${kind}: the halt removes the link`);
    assert.ok(!sysCalls(s.calls).some((c) => c.startsWith("systemctl enable")), kind);
  }
  // Codex PR450-r3 (2): a non-empty directory at the drop-in's path cannot be removed, by the step or by the halt, so the
  // halt is never reported as clean; nothing is enabled and `current` keeps the previous build.
  const stuck = setup({ DROPIN_STUCK: "1" }, seedPrevious);
  assert.equal(stuck.r.status, 1);
  assert.equal(stuck.r.stderr, "sandboxd-install-failed restart-policy\nsandboxd-install-halt-unproven\n");
  assert.ok(existsSync(path.join(stuck.prefix, DROPIN_REL, "x")));
  assert.equal(readlinkSync(CURRENT(stuck)), `builds/${PREV}`);
  assert.ok(!sysCalls(stuck.calls).some((c) => c.startsWith("systemctl enable")));
});

test("AT16w (#447 L1 c): a signal during the switch is held and the run ends consistent; one just before the hold fails `interrupted` with `current` kept", { timeout: 120_000 }, () => {
  for (const at of ["KILL_AT_SWITCH"]) { // KILL_AT_RECORD: the record is w3-c's
    for (const sig of ["TERM", "INT", "HUP"]) {
      const s = setup({ [at]: sig }, seedPrevious);
      const label = `${at} ${sig}`;
      assert.ok(existsSync(path.join(s.dir, "signalled")), `${label}: the signal was sent`);
      // The held signal changes nothing: the install completes and `current` names the new build.
      assert.equal(s.r.stderr, "", label);
      installed(s, label);
    }
  }
  // Just before the hold (the `enable` before the switch) the failing trap is still armed: `interrupted`, halted, `current`
  // keeps the previous build and the new build directory is gone.
  const s = setup({ KILL_AT_ENABLE: "1" }, seedPrevious);
  assert.equal(s.r.status, 1);
  assert.equal(s.r.stderr, "sandboxd-install-failed interrupted\nsandboxd-install-halted\n");
  assert.equal(readlinkSync(CURRENT(s)), `builds/${PREV}`);
  assert.deepEqual(readdir(path.join(s.root, "builds")), [PREV]);
  assert.ok(!existsSync(s.unit));
});

test("AT16w (#447 nit): a `current` that is a regular file is not lost by the put-back; a directory there is refused before the switch", { timeout: 120_000 }, () => {
  const rel = "root/.devos/sandbox/current";
  const seedFile = (prefix) => { mkdirSync(path.join(prefix, "root/.devos/sandbox"), { recursive: true }); writeFileSync(path.join(prefix, rel), "operator file\n"); };
  // The check after the switch fails (a restart at the switch): the file is back, byte for byte, and nothing of the
  // put-back is left.
  const s = setup({ RESTART_AT_SWITCH: "1" }, seedFile);
  assert.equal(s.r.status, 1);
  assert.equal(s.r.stderr, "sandboxd-install-failed start-exited\nsandboxd-install-halted\n");
  assert.ok(lstatSync(CURRENT(s)).isFile());
  assert.equal(readFileSync(CURRENT(s), "utf8"), "operator file\n");
  assert.ok(!readdir(s.root).includes("current.keep"), readdir(s.root).join(","));
  assert.deepEqual(readdir(path.join(s.root, "builds")), []);
  assert.ok(releasedOwnTags(s.calls));
  // A good run replaces it with the link and leaves no copy.
  const g = setup({}, seedFile);
  installed(g, "good over a file");
  assert.ok(!readdir(g.root).includes("current.keep"));
  // Pre-review 3 (low 1): the switch itself fails over a file: the put-back is proved (not `current-unproven`), and the file
  // is intact with no second name left.
  const f = setup({ FAIL_SWITCH: "1" }, seedFile);
  assert.equal(f.r.status, 1);
  assert.equal(f.r.stderr, "sandboxd-install-failed current\nsandboxd-install-halted\n");
  assert.ok(lstatSync(CURRENT(f)).isFile());
  assert.equal(readFileSync(CURRENT(f), "utf8"), "operator file\n");
  assert.ok(!readdir(f.root).includes("current.keep"), readdir(f.root).join(","));
  assert.deepEqual(readdir(path.join(f.root, "builds")), []);
  // Nit 6: a `current.keep` that is a second name of the file `current` (a run killed before its switch) does not block a run.
  const k = setup({}, (prefix) => { seedFile(prefix); linkSync(path.join(prefix, rel), path.join(prefix, rel + ".keep")); });
  installed(k, "good over a file with a stale second name");
  assert.ok(!readdir(k.root).includes("current.keep"));
  // Pre-review 4 (medium 1, low 2): any other entry at `current.keep` fails `current` before the switch, whatever `current`
  // is, and nothing is written into it, through it, or removed: another file, a directory, a link to a directory outside the
  // root, and a file next to a linked `current`.
  const outside = (prefix) => path.join(prefix, "outside");
  for (const [name, pre, check] of [
    ["another file", (p) => { seedFile(p); writeFileSync(path.join(p, rel + ".keep"), "other\n"); }, (o) => assert.equal(readFileSync(path.join(o.root, "current.keep"), "utf8"), "other\n")],
    ["a directory", (p) => { seedFile(p); mkdirSync(path.join(p, rel + ".keep")); }, (o) => assert.deepEqual(readdir(path.join(o.root, "current.keep")), [])],
    ["a link to an outside directory", (p) => { seedFile(p); mkdirSync(outside(p)); symlinkSync(outside(p), path.join(p, rel + ".keep")); }, (o) => assert.deepEqual(readdir(outside(o.prefix)), [])],
    ["a file next to a linked current", (p) => { seedPrevious(p); writeFileSync(path.join(p, rel + ".keep"), "operator file\n"); }, (o) => { assert.equal(readlinkSync(CURRENT(o)), `builds/${PREV}`); assert.equal(readFileSync(path.join(o.root, "current.keep"), "utf8"), "operator file\n"); }],
  ]) {
    const o = setup({}, pre);
    assert.equal(o.r.status, 1, name);
    assert.equal(o.r.stderr, "sandboxd-install-failed current\nsandboxd-install-halted\n", name);
    if (!name.includes("linked")) assert.equal(readFileSync(CURRENT(o), "utf8"), "operator file\n", name);
    check(o);
    assert.deepEqual(readdir(path.join(o.root, "builds")).filter((b) => b !== PREV), [], name);
  }
  // A directory at `current` is refused before the switch and left alone.
  const d = setup({}, (prefix) => { mkdirSync(path.join(prefix, rel, "x"), { recursive: true }); });
  assert.equal(d.r.status, 1);
  assert.equal(d.r.stderr, "sandboxd-install-failed current\nsandboxd-install-halted\n");
  assert.ok(lstatSync(CURRENT(d)).isDirectory() && existsSync(path.join(CURRENT(d), "x")));
  assert.deepEqual(readdir(path.join(d.root, "builds")), []);
  assert.ok(!existsSync(path.join(d.root, "installed-build")));
});

test("AT16v (#447 low 1, \"No line the installer prints can block\"): no child the installer runs inherits the install lock or the stderr copy", { timeout: 120_000 }, () => {
  const names = new Set();
  // A good run (with a previous build and a delayed socket, so every command runs), a halt after the start, and the put-back.
  for (const [env, pre] of [[{ SOCKET_DELAY: "1" }, seedPrevious], [{ ENABLE_NO_LINK: "1" }, seedPrevious], [{ RESTART_AT_SWITCH: "1" }, seedPrevious], [{ RESTART_AT_SWITCH: "1", FAIL_PUTBACK: "1" }, seedPrevious], [{ FAIL_BUILD: "proxy.Dockerfile" }, () => {}]]) {
    const s = setup(env, pre);
    const log = readFileSync(path.join(s.dir, "fdlog"), "utf8").trim().split("\n");
    const label = JSON.stringify(env);
    assert.deepEqual(log.filter((l) => l.startsWith("LEAK")), [], label);
    for (const l of log) names.add(l.replace(/^ok /, ""));
  }
  for (const n of ["docker", "systemctl", "getfacl", "timeout", "mkdir", "realpath", "dirname", "rm", "mv", "readlink", "chmod", "install", "ln", "head", "tr", "od", "date", "sleep"]) assert.ok(names.has(n), `${n} was checked: ${[...names]}`);
  // By source: the lock is opened without a close and every external call carries the closes (the flock itself needs fd 9).
  const src = readFileSync(SCRIPT, "utf8");
  assert.match(src, /^\{ exec 9>>"\$LOCK"; \} 2>\/dev\/null \|\| fail setup$/m);
  assert.match(src, /^flock -n 9 8>&- \|\| fail locked$/m);
  assert.match(src, /^d\(\) \{ local t="\$1"; shift; timeout --kill-after=10 "\$t" "\$DOCKER" "\$@" 8>&- 9>&-; \}$/m);
});

test("AT16v (#447 low 2): the shell's own stderr is /dev/null or the run fails `setup`; the line is `exec 2>/dev/null || fail setup`", () => {
  const src = readFileSync(SCRIPT, "utf8");
  const lines = src.split("\n").filter((l) => /^exec 2>/.test(l));
  assert.deepEqual(lines, ["exec 2>/dev/null || fail setup"]);
  assert.ok(!/exec 2>\/dev\/null \|\| true/.test(src));
});

test("AT16v (Codex PR453-r4, medium): with xtrace exported, a signal at the first child still fails `interrupted`, with no trace line", { timeout: 60_000 }, () => {
  // The start-up group runs only builtins now (pre-review of w3-a), so its window is covered by the source test above; the
  // first child (the repository path's `dirname`) signals the installer with SHELLOPTS=xtrace exported to it.
  const s = setup({ KILL_AT_DIRNAME: "1", SHELLOPTS: "xtrace" });
  assert.equal(s.r.signal, null);
  assert.equal(s.r.status, 1);
  assert.equal(s.r.stderr, "sandboxd-install-failed interrupted\n");
  assert.deepEqual(s.calls, []);
});


test("AT16v (Codex PR456-r1, medium): an exported BASH_XTRACEFD=1 with xtrace never writes a trace line to stdout, full or plain", { timeout: 120_000 }, () => {
  // Plain stdout: exactly the staged line, no trace line, nothing on stderr.
  const plain = setup({ SHELLOPTS: "xtrace", BASH_XTRACEFD: "1" });
  staged(plain, "xtrace to fd 1");
  assert.equal(plain.r.stderr, "");
  // A full stdout pipe whose reader stays open: a blocked trace write before the trap would last the reader's 30 s.
  const t0 = Date.now();
  const full = setup({ STDOUT: "full", ENV_AT_EXEC: "SHELLOPTS=xtrace BASH_XTRACEFD=1" });
  assert.ok(Date.now() - t0 < 20_000, `took ${Date.now() - t0} ms`);
  assert.equal(full.r.status, 0, full.r.stderr);
  assert.equal(full.r.stderr, "");
  // No child sees BASH_XTRACEFD (or SHELLOPTS) exported.
  assert.ok(readFileSync(path.join(plain.dir, "shellenv"), "utf8").trim().split("\n").every((n) => n === "0"));
});

test("AT16v (Codex PR456-r1, low 1): a signal between the first group and `exec 8>&2` never writes to a caller's fd 8", { timeout: 60_000 }, () => {
  const first = readFileSync(SCRIPT, "utf8").split("\n").find((l) => l.startsWith("{ trap "));
  const own = realpathSync(mkdtempSync(path.join(os.tmpdir(), "devos-fd8-")));
  made.push(own);
  const f8 = path.join(own, "fd8");
  // The caller holds fd 8 open on a file; the signal lands after the group and before `exec 8>&2`.
  const body = `${first}\nkill -TERM $$\nexec 8>&2 || exec 8>&-\nsleep 30\nexit 0\n`;
  const r = spawnSync("bash", ["-c", `exec 8>"${f8}"; exec bash -c "$0"`, body], { encoding: "utf8", timeout: SPAWN_LIMIT_MS, killSignal: "SIGKILL" });
  assert.equal(r.error, undefined);
  assert.equal(r.status, 1);
  assert.equal(r.stderr, "sandboxd-install-failed interrupted\n");
  assert.equal(readFileSync(f8, "utf8"), "");
});

test("AT16v (Codex PR456-r1, low 2; PR456-r2): a readonly BASH_ENV with errexit exported never stops the start-up or reaches a child", { timeout: 60_000 }, () => {
  const own = realpathSync(mkdtempSync(path.join(os.tmpdir(), "devos-bash-env-ro-")));
  made.push(own);
  const be = path.join(own, "env.sh");
  writeFileSync(be, "readonly BASH_ENV\n");
  // It cannot be unset, but it is un-exported, so the run stages and no child has it.
  const s = setup({ BASH_ENV: be, SHELLOPTS: "errexit:nounset" });
  staged(s, "readonly BASH_ENV");
  assert.equal(s.r.stderr, "");
  assert.ok(readFileSync(path.join(s.dir, "shellenv"), "utf8").trim().split("\n").every((n) => n === "0"));
});

test("AT16v (Codex PR456-r2, medium): a signal before the start-up group runs the first trap's child with none of the caller's shell settings", { timeout: 60_000 }, () => {
  const first = readFileSync(SCRIPT, "utf8").split("\n").find((l) => l.startsWith("{ trap "));
  const bin = realpathSync(mkdtempSync(path.join(os.tmpdir(), "devos-trapenv-")));
  made.push(bin);
  const realTimeout = spawnSync("sh", ["-c", "command -v timeout"], { encoding: "utf8" }).stdout.trim();
  // A `timeout` that records how many of the three it was given, then runs the real one.
  writeFileSync(path.join(bin, "timeout"), `#!/bin/sh\nenv | grep -c '^\\(SHELLOPTS\\|BASH_ENV\\|BASH_XTRACEFD\\)=' > "${bin}/count"\nexec ${realTimeout} "$@"\n`);
  chmodSync(path.join(bin, "timeout"), 0o755);
  const be = path.join(bin, "env.sh");
  writeFileSync(be, "");
  // The signal lands right after the first group, before the start-up group that drops them.
  const body = `${first}\nkill -TERM $$\nsleep 30\nexit 0\n`;
  const r = spawnSync("bash", ["-c", `exec env PATH="${bin}:$PATH" SHELLOPTS=xtrace BASH_ENV="${be}" BASH_XTRACEFD=2 bash -c "$0"`, body], { encoding: "utf8", timeout: SPAWN_LIMIT_MS, killSignal: "SIGKILL" });
  assert.equal(r.error, undefined);
  assert.equal(r.status, 1);
  assert.equal(r.stderr, "sandboxd-install-failed interrupted\n");
  assert.equal(readFileSync(path.join(bin, "count"), "utf8").trim(), "0");
});

test("AT16v (Codex PR456-r3, medium): a signal before the start-up group, with the drop failed, exits 1 with no child", { timeout: 60_000 }, () => {
  const first = readFileSync(SCRIPT, "utf8").split("\n").find((l) => l.startsWith("{ trap "));
  const bin = recordingTimeout();
  const body = `${first}\nkill -TERM $$\nsleep 30\nexit 0\n`;
  const r = spawnSync("bash", ["-c", `exec env PATH="${bin}:$PATH" SHELLOPTS=xtrace BASH_XTRACEFD=2 '${FAILING_EXPORT}' bash -c "$0"`, body], { encoding: "utf8", timeout: SPAWN_LIMIT_MS, killSignal: "SIGKILL" });
  assert.equal(r.error, undefined);
  assert.equal(r.status, 1);
  assert.equal(r.stderr, "");
  assert.ok(!existsSync(path.join(bin, "ran")), "no child ran with the settings exported");
});

test("AT16v (Codex PR456-r3, medium): settings still exported after the start-up drop end the run with exit 1, no line and no child", { timeout: 60_000 }, () => {
  const bin = recordingTimeout();
  const prefix = realpathSync(mkdtempSync(path.join(os.tmpdir(), "devos-dropfail-prefix-")));
  made.push(prefix);
  // PATH holds only the recording `timeout` (pre-review of w3-a2, low): if the run went on past the check, its first child
  // (`dirname`) would not be found and `fail setup` would start `timeout`, so any child at all is recorded.
  const bash = spawnSync("sh", ["-c", "command -v bash"], { encoding: "utf8" }).stdout.trim();
  const envBin = spawnSync("sh", ["-c", "command -v env"], { encoding: "utf8" }).stdout.trim();
  const r = spawnSync(envBin, ["-i", `PATH=${bin}`, `SANDBOXD_PREFIX=${prefix}`, `DOCKER=${bin}/docker`, "SHELLOPTS=xtrace", FAILING_EXPORT, bash, SCRIPT], { encoding: "utf8", timeout: SPAWN_LIMIT_MS, killSignal: "SIGKILL" });
  assert.equal(r.error, undefined);
  assert.equal(r.status, 1);
  assert.equal(r.stderr, "");
  assert.equal(r.stdout, "");
  assert.ok(!existsSync(path.join(bin, "ran")), "no child ran with the settings exported");
  assert.deepEqual(readdir(prefix), [], "nothing made");
});

test("AT16v (Codex PR456-r3, medium): every fixture in this file lives under its own mkdtemp directory", () => {
  const src = readFileSync(fileURLToPath(import.meta.url), "utf8");
  const rx = new RegExp(["process", "pid"].join("\\."));
  assert.ok(!rx.test(src), "no PID-named path");
  // The temp root appears only as the parent of a mkdtempSync call.
  const uses = src.split("\n").filter((l) => l.includes("os" + ".tmpdir()"));
  assert.ok(uses.length > 0);
  for (const l of uses) assert.match(l, new RegExp("mkdtempSync\\(path\\.join\\(os\\.tmpdir\\(\\), \"devos-[a-z0-9-]+-\"\\)\\)"), l.trim());
});

test("AT16v (pre-review of the PR456-r1 fix, low): with posix mode exported, a lock that cannot be opened still fails `setup` with its line", { timeout: 60_000 }, () => {
  // The lock path is a directory, so `exec 9>>"$LOCK"` fails; in posix mode that would end the shell with no line.
  const s = setup({ SHELLOPTS: "posix" }, (prefix) => mkdirSync(path.join(prefix, "root/.devos/sandboxd-install.lock"), { recursive: true }));
  assert.equal(s.r.status, 1);
  assert.equal(s.r.stderr, "sandboxd-install-failed setup\n");
  assert.ok(!s.calls.some((c) => c.startsWith("docker ")));
});

test("AT16v (#447 low 3): a caller's SHELLOPTS (xtrace) and BASH_ENV never reach the installer's children; a full stderr pipe holds nothing", { timeout: 120_000 }, () => {
  // xtrace on the installer's own shell only (not the harness's wrapper), with a full stderr pipe whose reader never reads.
  const t0 = Date.now();
  const full = setup({ STDOUT: "full-stderr", ENV_AT_EXEC: "SHELLOPTS=xtrace" });
  // The reader holds the pipe for 30 s; one blocked trace line would last that long.
  assert.ok(Date.now() - t0 < 20_000, `took ${Date.now() - t0} ms`);
  staged(full, "xtrace, full stderr");
  const counts = (s) => readFileSync(path.join(s.dir, "shellenv"), "utf8").trim().split("\n");
  assert.ok(counts(full).every((n) => n === "0"));
  // Plain stderr: exactly the expected output, no trace line at all.
  const plain = setup({ SHELLOPTS: "xtrace" });
  assert.equal(plain.r.stderr, "");
  staged(plain, "xtrace");
  assert.ok(counts(plain).every((n) => n === "0"));
  // BASH_ENV: the file is sourced once, by the installer's own shell at its start, and no child sees it.
  const own = realpathSync(mkdtempSync(path.join(os.tmpdir(), "devos-bash-env-")));
  made.push(own);
  const be = path.join(own, "env.sh");
  writeFileSync(be, `echo sourced >> "${be}.log"\n`);
  const b = setup({ BASH_ENV: be });
  staged(b, "BASH_ENV");
  assert.equal(readFileSync(`${be}.log`, "utf8"), "sourced\n");
  assert.ok(counts(b).every((n) => n === "0"));
});

test("AT16v (pre-review of w3-a, medium): SHELLOPTS and BASH_ENV are dropped by builtins, with no re-exec and no `env`", { timeout: 60_000 }, () => {
  // A PATH with `timeout` and `printf` only: no `env`, so a re-exec could not run; the run still drops both and, with xtrace
  // exported, prints no trace line: it fails at its first missing tool with one fixed line and no Docker call.
  const bin = realpathSync(mkdtempSync(path.join(os.tmpdir(), "devos-nopath-")));
  made.push(bin);
  for (const f of ["timeout", "printf"]) symlinkSync(spawnSync("sh", ["-c", `ls /usr/bin/${f} /bin/${f} 2>/dev/null | head -n 1`], { encoding: "utf8" }).stdout.trim(), path.join(bin, f));
  const s = setup({ SHELLOPTS: "xtrace", PATH: bin });
  assert.equal(s.r.status, 1);
  assert.equal(s.r.stderr, "sandboxd-install-failed setup\n");
  assert.deepEqual(s.calls, []);
  // By source: no `exec` of the script itself.
  assert.ok(!/\bexec env /.test(readFileSync(SCRIPT, "utf8").split("\n").filter((l) => !/^\s*#/.test(l)).join("\n")));
});

/** w3-b: a good run now installs (the staging-only end is gone), so the ported start-up cases check `installed`. */
function staged(s, label) {
  return installed(s, label);
}

function recordingTimeout() {
  const bin = realpathSync(mkdtempSync(path.join(os.tmpdir(), "devos-rec-timeout-")));
  made.push(bin);
  const realTimeout = spawnSync("sh", ["-c", "command -v timeout"], { encoding: "utf8" }).stdout.trim();
  writeFileSync(path.join(bin, "timeout"), `#!/bin/sh\necho ran >> "${bin}/ran"\nexec ${realTimeout} "$@"\n`);
  chmodSync(path.join(bin, "timeout"), 0o755);
  return bin;
}
// An exported function that shadows `export` makes the drop fail, so the three stay exported.

test("AT16w (Codex PR458-r1 (2)): a link or FIFO at the drop-in's old fixed `.tmp` path is never followed or opened; no temp file is left", { timeout: 120_000 }, () => {
  const plant = (prefix) => {
    seedPrevious(prefix);
    const d = path.dirname(path.join(prefix, DROPIN_REL));
    mkdirSync(d, { recursive: true });
    writeFileSync(path.join(prefix, "victim"), "untouched");
    symlinkSync(path.join(prefix, "victim"), path.join(d, "50-devos-install.conf.tmp"));
  };
  const left = (s) => readdir(path.dirname(path.join(s.prefix, DROPIN_REL))).filter((n) => n.startsWith("50-devos-install.conf.") && n !== "50-devos-install.conf.tmp");
  const t0 = Date.now();
  const ok = setup({}, plant);
  assert.equal(ok.r.status, 0, ok.r.stderr);
  assert.ok(Date.now() - t0 < 30_000);
  assert.equal(readFileSync(path.join(ok.prefix, "victim"), "utf8"), "untouched");
  const b = `/root/.devos/sandbox/builds/${installed(ok, "planted")}`;
  assert.equal(readFileSync(path.join(ok.dir, "dropin-at-start"), "utf8"),
    `[Service]\nExecStart=\nExecStart=/usr/bin/flock --nonblock --no-fork --conflict-exit-code 75 /root/.devos/sandboxd.lock ${b}/node ${b}/app/dist/sandboxd-main.js\nRestart=no\nRestartForceExitStatus=\n`);
  assert.deepEqual(left(ok), []);
  // A halt after the drop-in was written leaves no temp file either, and still never writes through the link.
  const halted = setup({ START_EXITS: "1" }, plant);
  assert.equal(halted.r.stderr, "sandboxd-install-failed start-exited\nsandboxd-install-halted\n");
  assert.equal(readFileSync(path.join(halted.prefix, "victim"), "utf8"), "untouched");
  assert.deepEqual(left(halted), []);
  // Pre-review of the PR458-r1 fix (low 1): a FIFO at the old fixed path itself is never opened (the old script blocked on it).
  const t1 = Date.now();
  const fifo = setup({}, (prefix) => {
    seedPrevious(prefix);
    const d = path.dirname(path.join(prefix, DROPIN_REL));
    mkdirSync(d, { recursive: true });
    assert.equal(spawnSync("mkfifo", [path.join(d, "50-devos-install.conf.tmp")]).status, 0);
  });
  assert.equal(fifo.r.status, 0, fifo.r.stderr);
  assert.ok(Date.now() - t1 < 30_000);
  // By source: the drop-in is written only into the `mktemp` file, and no redirection writes to a fixed `.tmp` path.
  const src = readFileSync(SCRIPT, "utf8").split("\n").filter((l) => !/^\s*#/.test(l));
  assert.ok(src.some((l) => /^DROPIN_TMP="\$\(mktemp "\$DROPIN\.XXXXXXXX" 2>\/dev\/null 8>&- 9>&-\)" \|\| fail unit$/.test(l)));
  for (const l of src) assert.ok(!/>\s*"[^"]*\.tmp"/.test(l), l);
});

test("AT16w (Codex PR458-r1 (3)): a previous `current` whose target starts with `-` is put back as that target, never read as an option", { timeout: 120_000 }, () => {
  const s = setup({ RESTART_AT_SWITCH: "1" }, (prefix) => {
    seedPrevious(prefix);
    const cur = path.join(prefix, "root/.devos/sandbox/current");
    rmSync(cur);
    symlinkSync(`-n${PREV}`, cur);
  });
  assert.equal(s.r.status, 1, s.r.stderr);
  assert.equal(s.r.stderr, "sandboxd-install-failed start-exited\nsandboxd-install-halted\n");
  assert.equal(readlinkSync(path.join(s.root, "current")), `-n${PREV}`);
  // By source: every `ln` takes `--`, and the prefix every other path is built from is empty or absolute.
  const src = readFileSync(SCRIPT, "utf8").split("\n").filter((l) => !/^\s*#/.test(l));
  const lns = src.filter((l) => /(^|[\s{&])ln -/.test(l));
  assert.equal(lns.length, 3);
  for (const l of lns) for (const m of l.matchAll(/\bln (-[a-zA-Z]+ )+(\S+)/g)) assert.equal(m[2], "--", l);
  assert.ok(src.includes('case "$P" in ""|/*) ;; *) fail setup ;; esac'));
  // A relative prefix (one that could start with `-`) is refused with `setup` before anything is made or run.
  for (const bad of ["-rel", "rel/x"]) {
    const r = setup({ SANDBOXD_PREFIX: bad });
    assert.equal(r.r.status, 1, bad);
    assert.equal(r.r.stderr, "sandboxd-install-failed setup\n", bad);
    assert.deepEqual(r.calls, [], bad);
  }
});

test("AT16v/AT16w (Codex PR458-r2 (1)): a caller's glob settings never cut the sweep short or end a good run", { timeout: 120_000 }, () => {
  for (const env of [{ BASHOPTS: "failglob" }, { BASHOPTS: "nullglob:dotglob" }, { SHELLOPTS: "noglob" }, { GLOBIGNORE: "*" }]) {
    const tag = JSON.stringify(env);
    const s = setup(env, seedPrevious);
    assert.equal(s.r.status, 0, `${tag}: ${s.r.stderr}`);
    assert.equal(s.r.stderr, "", tag);
    installed(s, tag);
    // The sweep ran: the previous build directory is gone.
    assert.ok(!existsSync(path.join(s.root, "builds", PREV)), tag);
  }
  const src = readFileSync(SCRIPT, "utf8").split("\n");
  assert.ok(src.includes('{ export -n BASHOPTS || true; shopt -u failglob nullglob nocaseglob dotglob globstar extglob nocasematch; set +f; unset GLOBIGNORE; } 2>/dev/null || fail setup'));
  // The reset comes before the first glob the installer expands.
  const reset = src.findIndex((l) => l.startsWith("{ export -n BASHOPTS"));
  const sweep = src.findIndex((l) => /^for old in "\$ROOT\/builds"\/\*/.test(l));
  assert.ok(reset > 0 && sweep > reset, `${reset} ${sweep}`);
});

test("AT16v (pre-review of the PR458-r2 fix): a glob reset skipped by a shadowing function never runs, and the reset is read back", { timeout: 120_000 }, () => {
  // An exported function that shadows `shopt` (or `unset`) would make the reset group succeed without resetting anything:
  // the run is refused at the top, exit 1, no line and no call.
  for (const env of [
    { "BASH_FUNC_shopt%%": "() { return 0; }", BASHOPTS: "failglob" },
    { "BASH_FUNC_shopt%%": "() { return 0; }", BASHOPTS: "nocasematch" },
    { "BASH_FUNC_unset%%": "() { return 0; }", GLOBIGNORE: "*" },
  ]) {
    const tag = JSON.stringify(env);
    const s = setup(env, seedPrevious);
    assert.equal(s.r.status, 1, `${tag}: ${s.r.stderr}`);
    assert.equal(s.r.stderr, "", tag);
    assert.equal(s.r.stdout, "", tag);
    assert.deepEqual(s.calls, [], tag);
    assert.equal(readlinkSync(path.join(s.root, "current")), `builds/${PREV}`, tag);
  }
  // By source: the three read-backs run no command, and come straight after the reset.
  const src = readFileSync(SCRIPT, "utf8").split("\n");
  const reset = src.findIndex((l) => l.startsWith("{ export -n BASHOPTS"));
  assert.ok(reset > 0);
  assert.equal(src[reset + 1], 'case ":$BASHOPTS:" in *:failglob:*|*:nullglob:*|*:nocaseglob:*|*:dotglob:*|*:globstar:*|*:extglob:*|*:nocasematch:*) fail setup ;; esac');
  assert.equal(src[reset + 2], "case $- in *f*) fail setup ;; esac");
  assert.equal(src[reset + 3], "case ${GLOBIGNORE+x} in x) fail setup ;; esac");
});

test("AT16v/AT16b (pre-review 2 of the PR458-r2 fix, high): any function the caller exports refuses the run before any child", { timeout: 120_000 }, () => {
  // `exit` shadowed let a failed build carry on to a switch; `timeout` dropped every fixed line; `trap` left a signal
  // unhandled; `exec` left fd 8 and the lock unopened. Each is refused at the top, with and without a failure to come.
  for (const name of ["exit", "timeout", "trap", "exec", "say"]) {
    for (const extra of [{}, { FAIL: "build" }, { KILL_AT_BUILD: "1" }]) {
      const env = { [`BASH_FUNC_${name}%%`]: "() { return 0; }", ...extra };
      const tag = JSON.stringify(env);
      const s = setup(env, seedPrevious);
      assert.equal(s.r.status, 1, `${tag}: ${s.r.stderr}`);
      assert.equal(s.r.stderr, "", tag);
      assert.equal(s.r.stdout, "", tag);
      assert.deepEqual(s.calls, [], tag);
      assert.equal(readlinkSync(path.join(s.root, "current")), `builds/${PREV}`, tag);
      assert.ok(existsSync(path.join(s.root, "builds", PREV)), tag);
    }
  }
  // Pre-review 3 (medium): an exported value for the refusal's own variable never turns the refusal off.
  const s = setup({ "BASH_FUNC_exit%%": "() { return 0; }", _sbd_refuse: "1", _sbd_refuse_imported_function: "1", FAIL: "build" }, seedPrevious);
  assert.equal(s.r.status, 1, s.r.stderr);
  assert.equal(s.r.stderr, "");
  assert.equal(s.r.stdout, "");
  assert.deepEqual(s.calls, []);
  assert.equal(readlinkSync(path.join(s.root, "current")), `builds/${PREV}`);
});

test("AT16w (Codex PR458-r2 (2)): a directory at the unit's old fixed `.tmp` path never takes the unit's copy or the unit's place", { timeout: 120_000 }, () => {
  for (const first of [true, false]) {
    const tag = first ? "first install" : "previous build";
    const s = setup({}, (prefix) => {
      if (!first) seedPrevious(prefix);
      const d = path.join(prefix, "etc/systemd/system/devos-sandboxd.service.tmp");
      mkdirSync(d, { recursive: true });
    });
    assert.equal(s.r.status, 0, `${tag}: ${s.r.stderr}`);
    installed(s, tag);
    assert.ok(statSync(s.unit).isFile() && !lstatSync(s.unit).isSymbolicLink(), tag);
    assert.equal((statSync(s.unit).mode & 0o777), 0o644, tag);
    assert.deepEqual(readdir(path.join(s.prefix, "etc/systemd/system/devos-sandboxd.service.tmp")), [], tag);
    const temps = readdir(path.join(s.prefix, "etc/systemd/system")).filter((n) => /^devos-sandboxd\.service\.(?!tmp$)/.test(n));
    assert.deepEqual(temps, [], tag);
  }
  const src = readFileSync(SCRIPT, "utf8").split("\n").filter((l) => !/^\s*#/.test(l));
  assert.ok(src.some((l) => /^UNIT_TMP="\$\(mktemp "\$UNIT\.XXXXXXXX" 2>\/dev\/null 8>&- 9>&-\)" \|\| fail unit$/.test(l)));
  for (const l of src) assert.ok(!/install [^|]*"\$UNIT\.tmp"/.test(l), l);
});
