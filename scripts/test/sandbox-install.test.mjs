// M3.1 c2-b-ii-a-1b-i-s (docs/modules/M3.1.md, decisions A–D, AT16s): scripts/server/install-sandboxd.sh, the staging half
// of the installer, against a recording fake `docker` and `getfacl` under a temporary prefix. The fake `docker cp` copies the
// real node binary and the real built package, so the catalogue step runs the package's own readCatalogue. The stop, the
// unit, the swap, the start and the halt (AT16, AT16b) are c2-b-ii-a-1b-i-t's.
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
const REAL_RM = spawnSync("sh", ["-c", "command -v rm"], { encoding: "utf8" }).stdout.trim();
const REAL_REALPATH = spawnSync("sh", ["-c", "command -v realpath"], { encoding: "utf8" }).stdout.trim();
const REAL_DIRNAME = spawnSync("sh", ["-c", "command -v dirname"], { encoding: "utf8" }).stdout.trim();
const REAL_MKTEMP = spawnSync("sh", ["-c", "command -v mktemp"], { encoding: "utf8" }).stdout.trim();
const REAL_FIND = spawnSync("sh", ["-c", "command -v find"], { encoding: "utf8" }).stdout.trim();
/** One installer run's limit: well under each test's own (60–120 s), so a hang names its case. */
const SPAWN_LIMIT_MS = 45_000;
// The installer runs under the real bash by its path, so a case may give it a PATH without bash (#447 low 3).
const REAL_BASH = spawnSync("sh", ["-c", "command -v bash"], { encoding: "utf8" }).stdout.trim();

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
# SHELLOPTS, BASH_ENV and BASH_XTRACEFD are dropped before any child runs (pre-review of #447, low 3; Codex PR456-r1): the
# count of them in this call's environment.
env | grep -c '^\\(SHELLOPTS\\|BASH_ENV\\|BASH_XTRACEFD\\)=' >> "${dir}/shellenv"
echo "host=$DOCKER_HOST context=$DOCKER_CONTEXT config=$DOCKER_CONFIG others=$(env | sed -n 's/^\\(DOCKER_[A-Z_]*\\|BUILDX_[A-Z_]*\\|BUILDKIT_[A-Z_]*\\)=.*/\\1/p' | grep -vx 'DOCKER_HOST\\|DOCKER_CONFIG' | sort | tr '\\n' ,)" >> "${log}.env"
[ "$1" = "$FAIL" ] && exit 1
# FAIL_RMI: \`rmi\` fails (a daemon outage at cleanup, Codex PR431-r1 (1)).
[ "$1" = rmi ] && [ -n "$FAIL_RMI" ] && exit 1
# FAIL_RMI_LATE (Codex PR468-r3, low): only the final \`rmi\` (this run's agent and egress tags) fails.
[ "$1" = rmi ] && [ -n "$FAIL_RMI_LATE" ] && case "$*" in *sandbox-agent:*) exit 1 ;; esac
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
  mkdirSync(path.join(prefix, "run"), { recursive: true });
  // A fake getfacl: prints ACL_OUT as /run's default ACL (none by default); ACL_RC makes it fail.
  // With -s (the RuntimeDirectory's extended entries, Codex PR426-r2 (1)) it prints RUNDIR_ACL_OUT instead.
  // UNIT_AT_ACL (Codex PR470-r1 (1)): another process installs a unit at the unit path during the post-stop /run ACL check
  // (the second \`-d\` read; the first is the pre-stop one; UNIT_AT_ACL=s: at the RuntimeDirectory's \`-s\` read instead),
  // after the pre-stop absence check and before the publish.
  // WANTS_AT_ACL: the same, for a wants link (to a file outside the unit paths).
  writeFileSync(path.join(bin, "getfacl"), `#!/bin/sh\necho "getfacl $*" >> "${log}"\nlate=""; if [ "$1" = -d ]; then [ -e "${dir}/acl-d-seen" ] && late=1; touch "${dir}/acl-d-seen"; fi\n[ "$1" = -s ] && [ "$UNIT_AT_ACL" = s ] && late=1\nif [ -n "$late" ] && [ -n "$UNIT_AT_ACL" ]; then ${REAL_MKDIR} -p "${path.join(dir, "root/etc/systemd/system")}" && echo foreign > "${path.join(dir, "root/etc/systemd/system/devos-sandboxd.service")}"; fi\n# ACTIVE_AT_ACL, TMP_AT_ACL, RUNDIR_AT_ACL (Codex PR470-r2): at the same read, another installation's launcher starts, a\n# temp-named file appears in the unit's directory, or a file appears in the RuntimeDirectory.\nif [ -n "$late" ] && [ -n "$ACTIVE_AT_ACL" ]; then touch "${dir}/active"; fi\nif [ -n "$late" ] && [ -n "$TMP_AT_ACL" ]; then ${REAL_MKDIR} -p "${path.join(dir, "root/etc/systemd/system")}" && echo other > "${path.join(dir, "root/etc/systemd/system/devos-sandboxd.service.ABCDEFGH")}"; fi\nif [ -n "$late" ] && [ -n "$RUNDIR_AT_ACL" ]; then ${REAL_MKDIR} -p "${path.join(dir, "root/run/devos-sandbox")}" && echo other > "${path.join(dir, "root/run/devos-sandbox/other")}"; fi\nif [ -n "$late" ] && [ -n "$WANTS_AT_ACL" ]; then ${REAL_MKDIR} -p "${path.join(dir, "root/etc/systemd/system/multi-user.target.wants")}" && ln -s /elsewhere "${path.join(dir, "root/etc/systemd/system/multi-user.target.wants/devos-sandboxd.service")}"; fi\n[ -n "$ACL_RC" ] && exit "$ACL_RC"\n[ "$1" = -s ] && { printf '%s' "$RUNDIR_ACL_OUT"; exit 0; }\nprintf '%s' "$ACL_OUT"\n`);
  // M3.1 w3-b2a: a fake systemctl. The unit is loaded while its file exists or it runs (\`active\` in the case directory;
  // ACTIVE=1 seeds a running launcher). Each daemon-reload copies the unit and drop-in it would load (\`seen-unit\`,
  // \`seen-dropin\`, first reload only). SYSTEMCTL_FAIL fails one verb. IS_ACTIVE / IS_ACTIVE_RC: the word and status the
  // query ends with when the unit is not running (Codex PR458-r1 (1)). STICKY_STOP: \`stop\` exits 0 and the launcher keeps
  // running. ACTIVE_AT_LOAD: a dependency starts the launcher at the reload that loads the staged unit. ACTIVE_AFTER_RELOAD: a dependency starts the launcher again at a reload once the unit file is gone (PR453-r1
  // (1)). LOAD_STATE / LOAD_STATE_RC force the LoadState answer once the staged unit was loaded and its file is gone.
  const unitF = path.join(dir, "root/etc/systemd/system/devos-sandboxd.service");
  const dropF = path.join(dir, "root/run/systemd/system/devos-sandboxd.service.d/50-devos-install.conf");
  writeFileSync(path.join(bin, "systemctl"), `#!/bin/sh
echo "systemctl $*" >> "${log}"
[ "$1" = "$SYSTEMCTL_FAIL" ] && exit 1
U="${unitF}"; D="${dropF}"
case "$1" in
  is-active)
    if [ -e "${dir}/active" ]; then echo active; exit 0; fi
    # KILL_AT_TEARDOWN (Codex PR464-r1 (4); PR468-r1 (2): no stop is sent to a unit proved down, so the signal comes at the
    # teardown's first stop proof): SIGTERM to the installer once, at the first \`is-active\` after the staged unit loaded.
    if [ -n "$KILL_AT_TEARDOWN" ] && [ -e "${dir}/seen-unit" ] && [ ! -e "${dir}/killed" ]; then touch "${dir}/killed"; p=$PPID; top=""; while [ "$p" -gt 1 ]; do case "$(tr '\\0' ' ' < /proc/$p/cmdline 2>/dev/null)" in *"bash ${SCRIPT}"*) top=$p ;; esac; p=$(cut -d' ' -f4 /proc/$p/stat); done; [ -n "$top" ] && kill -TERM "$top"; fi
    printf '%s\\n' "\${IS_ACTIVE:-inactive}"; [ -n "$IS_ACTIVE_RC" ] && exit "$IS_ACTIVE_RC"; exit 3 ;;
  show)
    # Codex PR464-r3: the manager's own unit paths (UNIT_PATH replaces the list; EXTRA_UNIT_PATH adds one, as a
    # SYSTEMD_UNIT_PATH in the manager's environment would; UNIT_PATH_RC fails the read), and its view of the loaded unit
    # (FRAGMENT, DROPIN_PATHS, NAMES; the defaults are this run's file alone).
    case "$3" in
      UnitPath)
        [ -n "$UNIT_PATH_RC" ] && exit "$UNIT_PATH_RC"
        if [ -n "\${UNIT_PATH+x}" ]; then printf '%s\\n' "$UNIT_PATH"; exit 0; fi
        R="${path.join(dir, "root")}"
        printf '%s\\n' "$R/etc/systemd/system.control $R/run/systemd/system.control $R/run/systemd/transient $R/run/systemd/generator.early $R/etc/systemd/system $R/etc/systemd/system.attached $R/run/systemd/system $R/run/systemd/system.attached $R/run/systemd/generator $R/usr/local/lib/systemd/system $R/lib/systemd/system $R/usr/lib/systemd/system $R/run/systemd/generator.late\${EXTRA_UNIT_PATH:+ $R/$EXTRA_UNIT_PATH}"; exit 0 ;;
      FragmentPath) [ -n "$FRAGMENT_RC" ] && exit "$FRAGMENT_RC"; if [ -n "\${FRAGMENT+x}" ]; then printf '%s\\n' "$FRAGMENT"; elif [ -e "$U" ]; then printf '%s\\n' "$U"; else echo; fi; exit 0 ;;
      DropInPaths) [ -n "$DROPIN_PATHS_RC" ] && exit "$DROPIN_PATHS_RC"; printf '%s\\n' "$DROPIN_PATHS"; exit 0 ;;
      Names) [ -n "$NAMES_RC" ] && { printf '%s\\n' devos-sandboxd.service; exit "$NAMES_RC"; }; printf '%s\\n' "\${NAMES:-devos-sandboxd.service}"; exit 0 ;;
    esac
    if [ ! -e "$U" ] && [ -e "${dir}/seen-unit" ]; then
      [ -n "$LOAD_STATE_RC" ] && exit "$LOAD_STATE_RC"
      [ -n "$LOAD_STATE" ] && { printf '%s\\n' "$LOAD_STATE"; exit 0; }
    fi
    # Pre-review of w3-b2a (low): once the staged unit was loaded and its file is gone, a launcher a dependency started
    # again reads \`not-found\` while it runs (as on real systemd), so only the stop proof can catch it.
    # PRE_LOAD_STATE: the answer before anything is staged (a unit loaded from elsewhere, e.g. a vendor unit under /lib).
    [ -n "$PRE_LOAD_STATE" ] && [ ! -e "${dir}/seen-unit" ] && { printf '%s\\n' "$PRE_LOAD_STATE"; exit 0; }
    # Codex PR463-r1 (2): a unit systemd loaded stays loaded, its file gone or not, until a reload succeeds.
    { [ -e "$U" ] || { [ -e "${dir}/seen-unit" ] && [ ! -e "${dir}/reloaded" ]; } || { [ -e "${dir}/active" ] && [ ! -e "${dir}/seen-unit" ]; }; } && echo loaded || echo not-found; exit 0 ;;
  start|enable|restart) exit 1 ;;
  stop)
    { [ -e "$U" ] || [ -e "${dir}/active" ]; } || exit 5
    [ -n "$STICKY_STOP" ] && exit 0
    rm -f "${dir}/active"; exit 0 ;;
  daemon-reload)
    # FAIL_LATE_RELOAD: only a reload after the staged unit was loaded and its file removed fails.
    [ -n "$FAIL_LATE_RELOAD" ] && [ ! -e "$U" ] && [ -e "${dir}/seen-unit" ] && exit 1
    # KILL_AT_RELOAD: SIGTERM to the installer during the reload that loads the staged unit and drop-in.
    if [ -n "$KILL_AT_RELOAD" ] && [ -e "$U" ] && [ ! -e "${dir}/seen-unit" ]; then cp "$U" "${dir}/seen-unit"; kill -TERM "$(cut -d' ' -f4 /proc/$PPID/stat)"; sleep 1; exit 0; fi
    if [ -e "$U" ] && [ ! -e "${dir}/seen-unit" ]; then
      cp "$U" "${dir}/seen-unit"; [ -e "$D" ] && cp "$D" "${dir}/seen-dropin"
      # ACTIVE_AT_LOAD (Codex PR468-r2 (2)): a dependency starts the launcher at the reload that loads the staged unit, so the
      # teardown's first stop proof finds it running.
      [ -n "$ACTIVE_AT_LOAD" ] && touch "${dir}/active"
      # UNIT_SWAP_AT_LOAD (Codex PR470-r1 (1)): once the staged unit is loaded, another process replaces the file at the unit
      # path with its own (a new file, so a new inode).
      [ -n "$UNIT_SWAP_AT_LOAD" ] && rm -f "$U" && echo foreign > "$U"
      # TMP_AT_LOAD (pre-review of the PR470-r2 fix): another process makes a temp-named file in the unit's directory.
      [ -n "$TMP_AT_LOAD" ] && echo other > "$U.ABCDEFGH"
      # SOCKET_AT_LOAD (Codex PR468-r2 (1)): an entry appears at the socket path while the staged unit is loaded.
      [ -n "$SOCKET_AT_LOAD" ] && ${REAL_MKDIR} -p "${path.join(dir, "root/run/devos-sandbox")}" && echo late > "${path.join(dir, "root/run/devos-sandbox/sandbox.sock")}"
      # WANTS_STUCK: a non-empty directory appears at the wants path once the staged unit is loaded, so \`rm -f\` fails there.
      [ -n "$WANTS_STUCK" ] && mkdir -p "${path.join(dir, "root/etc/systemd/system/multi-user.target.wants/devos-sandboxd.service/x")}"
    fi
    [ ! -e "$U" ] && [ -e "${dir}/seen-unit" ] && touch "${dir}/reloaded"
    [ ! -e "$U" ] && [ -n "$ACTIVE_AFTER_RELOAD" ] && touch "${dir}/active"
    exit 0 ;;
  disable) rm -f "${path.join(dir, "root/etc/systemd/system/multi-user.target.wants/devos-sandboxd.service")}"; exit 0 ;;
esac
exit 1
`);
  // A mkdir that, with KILL_AT_MKDIR, sends SIGTERM to the installer right after it made a build directory (Codex PR437-r1
  // (3): the window before STAGE names it). Every other call is the real mkdir.
  writeFileSync(path.join(bin, "mkdir"), `#!/bin/sh\ncase "$*" in *"/builds/i-"*docker-config*) [ -n "$FAIL_MKDIR_CONFIG" ] && exit 1 ;; esac\n${REAL_MKDIR} "$@" || exit $?\n# MKDIR_KILLED (Codex PR442-r2): the build directory's mkdir is killed after it made the directory (exit 143, no signal to the installer; MKDIR_KILLED=group: the installer gets SIGTERM too, as from a process-group signal).\ncase "$*" in *"/builds/i-"*) [ -n "$MKDIR_KILLED" ] && case "$*" in *docker-config*) ;; *) [ "$MKDIR_KILLED" = group ] && kill -TERM "$PPID"; [ "$MKDIR_KILLED" = signal ] && kill -TERM $$; exit 143 ;; esac ;; esac\ncase "$*" in *"/builds/i-"*) [ -n "$KILL_AT_MKDIR" ] && case "$*" in *docker-config*) ;; *) kill -TERM "$PPID" ;; esac ;; esac\n# KILL_AT_ROOT: SIGTERM right after the first mkdir (before the lock). KILL_AT_BUILDS: right after builds is made, during its checks.\ncase "$*" in "-p -m 0700 "*/builds) [ -n "$KILL_AT_BUILDS" ] && kill -TERM "$PPID" ;; "-p "*/root/.devos/sandbox) [ -n "$KILL_AT_ROOT" ] && kill -TERM "$PPID" ;; esac\n# SWAP_AT: right after the first mkdir (root) or the builds mkdir (builds), the install root is moved and a link to it put in its place (a swap after the component checks: only the real-path rule sees it).\nR="${dir}/root/root/.devos/sandbox"\ncase "$SWAP_AT:$*" in "root:-p "*/root/.devos/sandbox|"builds:-p -m 0700 "*/builds) mv "$R" "$R.moved" && ln -s "$R.moved" "$R" ;; esac\n# SWAP_AT=root-nl (Codex PR440-r3): the same swap, to a target whose name ends in a newline.\ncase "$SWAP_AT:$*" in "root-nl:-p "*/root/.devos/sandbox) mv "$R" "$R\n" && ln -s "$R\n" "$R" ;; esac\nexit 0\n`);
  // A realpath that, with SWAP_AT=after-root-check, swaps a link in for the install root right after answering the root check
  // (Codex PR440-r2: the window before the builds mkdir). Every call is the real realpath.
  writeFileSync(path.join(bin, "realpath"), `#!/bin/sh\nR="${dir}/root/root/.devos/sandbox"\n# SWAP_AT=builds-nl (Codex PR440-r3): just before the builds real-path check (after its link checks), builds is moved to a\n# name ending in a newline and a link to it put in its place.\ncase "$SWAP_AT:$*" in "builds-nl:-e $R/builds") mv "$R/builds" "$R/builds\n" && ln -s "$R/builds\n" "$R/builds" ;; esac\n${REAL_REALPATH} "$@"; rc=$?\nR="${dir}/root/root/.devos/sandbox"\ncase "$SWAP_AT:$*" in "after-root-check:-e $R") mv "$R" "$R.moved" && ln -s "$R.moved" "$R" ;; esac\nexit $rc\n`);
  // A dirname that, with KILL_AT_DIRNAME, sends SIGTERM to the installer while it resolves its repository path (its first
  // step, inside a command substitution; Codex PR442-r1): the installer is the
  // topmost of the unbroken chain of processes running this script directly above it.
  writeFileSync(path.join(bin, "dirname"), `#!/bin/sh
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
  // KILL_AT_RM (Codex PR442-r3): every `rm` of a build directory first sends SIGTERM to the installer and to itself (a
  // process-group signal reaching the removal too), then runs the real rm. An `rm` the installer runs with the signal
  // ignored survives it; one run with the signal at its default dies before removing anything.
  writeFileSync(path.join(bin, "rm"), `#!/bin/sh\nif [ -n "$KILL_AT_RM" ]; then case "$*" in *"/builds/i-"*) kill -TERM "$PPID" 2>/dev/null; kill -TERM $$ ;; esac; fi\nexec ${REAL_RM} "$@"\n`);
  // MKTEMP_KILLED (Codex PR464-r1 (3)): the unit's `mktemp` makes its file and is killed before it prints the name.
  writeFileSync(path.join(bin, "mktemp"), `#!/bin/sh\nif [ -n "$MKTEMP_KILLED" ]; then case "$*" in *devos-sandboxd.service.XXXXXXXX) ${REAL_MKTEMP} "$@" >/dev/null; exit 137 ;; esac; fi\nexec ${REAL_MKTEMP} "$@"\n`);
  // FIND_TMP_FAILS (Codex PR464-r2 (1)): the halt's search for a leftover unit temp file fails without printing anything.
  writeFileSync(path.join(bin, "find"), `#!/bin/sh\nif [ -n "$FIND_TMP_FAILS" ]; then case "$*" in *"-print -quit") exit 1 ;; esac; fi\nexec ${REAL_FIND} "$@"\n`);
  for (const f of ["docker", "getfacl", "systemctl", "mkdir", "realpath", "dirname", "rm", "mktemp", "find"]) chmodSync(path.join(bin, f), 0o755);
  if (env.ACTIVE) writeFileSync(path.join(dir, "active"), "");
  pre(prefix);
  // Codex PR428-r1 (3)/(4): every installer run has its own time limit, under the test's, and a run that hits it fails its
  // case by name (node:test's own limit cannot interrupt a synchronous body, so this one is the real bound).
  // STDOUT=full (Codex PR444-r1): stdout is a pipe whose reader stays open but never reads, filled before the installer runs.
  // ENV_AT_EXEC (pre-review of #447, low 3): variables given only to the installer's own shell (the harness's wrapper shell
  // must not trace its own commands onto a full pipe): `NAME=value ...`.
  const { STDOUT, ENV_AT_EXEC, ...rest } = env;
  // STDOUT=full-stderr: the same for stderr (and so for fd 8, which the installer duplicates from it).
  const wrap =
    STDOUT === "full"
      ? 'exec 1> >(exec sleep 30 >/dev/null 2>&1); head -c 300000 /dev/zero 2>/dev/null & sleep 1; exec bash "$0"'
      : STDOUT === "full-stderr"
        ? 'exec 2> >(exec sleep 30 >/dev/null 2>&1); head -c 300000 /dev/zero >&2 2>/dev/null & sleep 1; exec bash "$0"'
        : null;
  const execWrap = ENV_AT_EXEC && wrap ? wrap.replace('exec bash "$0"', `exec env ${ENV_AT_EXEC} bash "$0"`) : wrap;
  const r = spawnSync(REAL_BASH, execWrap ? ["-c", execWrap, SCRIPT] : [SCRIPT], {
    encoding: "utf8",
    timeout: SPAWN_LIMIT_MS,
    killSignal: "SIGKILL",
    env: { PATH: `${bin}:${process.env.PATH}`, SANDBOXD_PREFIX: prefix, DOCKER: path.join(bin, "docker"), GETFACL: path.join(bin, "getfacl"), SYSTEMCTL: path.join(bin, "systemctl"), ...rest },
  });
  if (r.error) throw new Error(`installer run did not finish within ${SPAWN_LIMIT_MS} ms (${r.error.code ?? r.error.message}): ${JSON.stringify(env)}`);
  const calls = existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
  const envs = existsSync(`${log}.env`) ? readFileSync(`${log}.env`, "utf8").trim().split("\n") : [];
  return { r, calls, envs, dir, prefix, root: path.join(prefix, "root/.devos/sandbox") };
}

/** Every entry under the install root (staging directories included: none may be left). */
function readdir(dir) {
  return existsSync(dir) ? spawnSync("ls", ["-A", dir], { encoding: "utf8" }).stdout.trim().split("\n").filter(Boolean) : [];
}
/** Nothing outside the install's own lock and root was made under the prefix: no unit, no socket directory, no `current`
 * link, and no build directory left (c2-b-ii-a-1b-i-v: at most the empty `builds` directory). */
function nothingInstalled(s, label) {
  // Pre-review of w3-b2a (medium): a run that failed before the stop made no systemctl call at all (AT16s).
  // `cleanup` is the one failure after the proved teardown with no halt line of its own.
  if (s.r.status !== 0 && !/sandboxd-install-halt|^sandboxd-install-failed cleanup\n$/.test(s.r.stderr)) assert.ok(!s.calls.some((c) => c.startsWith("systemctl")), `${label}: no systemctl call`);
  assert.ok(["", "builds"].includes(readdir(s.root).join(",")), `${label}: ${readdir(s.root)}`);
  assert.deepEqual(readdir(path.join(s.root, "builds")), [], label);
  // M3.1 w3-b2a: a run may stage the unit and drop-in and take them down again; no file or link is left under etc or run.
  assert.deepEqual(filesUnder(path.join(s.prefix, "etc")), [], label);
  assert.deepEqual(filesUnder(path.join(s.prefix, "run")), [], label);
}
/** Every file, link or other non-directory entry under `dir`, relative to it. */
function filesUnder(dir) {
  if (!existsSync(dir)) return [];
  // Codex PR464-r3 (low): a `find` that fails is never read as "nothing here".
  const r = spawnSync("find", [dir, "-mindepth", "1", "!", "-type", "d", "-printf", "%P\\n"], { encoding: "utf8" });
  assert.equal(r.status, 0, `find under ${dir}: ${r.stderr}`);
  return r.stdout.trim().split("\n").filter(Boolean);
}

test("c2-b-ii-a-1b-i-s: a good staging run builds from the pinned bases, pins the local digests, checks the catalogue and installs nothing", { timeout: 60_000 }, () => {
  const s = setup();
  const { r, calls } = s;
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stderr, "");
  assert.match(r.stdout, /^sandboxd-install-staged agent=sha256:a{64} egress=sha256:b{64}\n$/);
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
  // Nothing is installed or started, and nothing staged is left: the staging directory, the extraction container and this
  // run's own tags are removed on exit.
  nothingInstalled(s, "good");
  const build = /:(i-[0-9]{14}-[0-9a-f]{8}) /.exec(calls.find((c) => c.includes("role.Dockerfile")))[1];
  // AT16b (Codex PR463-r2 (1)): the launcher's build tag is released by its own `rmi` before any systemctl call (so before
  // the stop); the other two tags are released last.
  assert.equal(calls.at(-1), `docker rmi ghcr.io/devos/sandbox-agent:${build} ghcr.io/devos/sandbox-egress:${build}`);
  const rmiBuild = calls.indexOf(`docker rmi devos-sandboxd-build:${build}`);
  assert.ok(rmiBuild > 0 && rmiBuild < calls.findIndex((c) => c.startsWith("systemctl")), "build tag released before the stop");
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
  assert.equal(alias.r.status, 0, alias.r.stderr);
  assert.match(alias.r.stdout, /^sandboxd-install-staged agent=sha256:a{64} egress=sha256:b{64}\n$/);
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

test("c2-b-ii-a-1b-i-s (pre-review 3, medium): a staging run never moves the names a live catalogue pins, and leaves what is installed alone", { timeout: 120_000 }, () => {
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
    // M3.1 w3-b2a: a good run releases the build tag before the stop and the other two last; a failed one, all three on exit.
    assert.equal(rmi.length, label === "{}" ? 2 : 1, label);
    for (const c of rmi) {
      assert.ok(!c.includes(OLD), label);
      assert.match(c, /^docker rmi( (devos-sandboxd-build|ghcr\.io\/devos\/sandbox-(agent|egress)):i-[0-9]{14}-[0-9a-f]{8})+$/, label);
    }
    // The installed files and the build record are untouched.
    assert.equal(readFileSync(path.join(s.root, "node"), "utf8"), "old-node", label);
    assert.equal(readFileSync(path.join(s.root, "catalogue.json"), "utf8"), "old-catalogue", label);
    assert.equal(readFileSync(path.join(s.root, "installed-build"), "utf8"), `${OLD}\n`, label);
    assert.deepEqual(readdir(s.root), ["app", "builds", "catalogue.json", "installed-build", "node"], label);
    assert.deepEqual(readdir(path.join(s.root, "builds")), [], label);
    // M3.1 w3-b2a: a run may stop and stage, but nothing is ever started or enabled before w3-b2b.
    assert.ok(!s.calls.some((c) => /^systemctl (start|enable|restart)/.test(c)), label);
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
  nothingInstalled(s, "record");
});

test("c2-b-ii-a-1b-i-s (Codex PR431-r1 (1)): success is reported only after this run's tags are proved removed", { timeout: 60_000 }, () => {
  const s = setup({ FAIL_RMI: "1" });
  assert.equal(s.r.status, 1);
  assert.equal(s.r.stdout, "");
  assert.equal(s.r.stderr, "sandboxd-install-failed cleanup\n");
  // One proved removal (the build tag's, AT16b: before the stop, so nothing is stopped and no systemctl call is made),
  // then the EXIT trap's best-effort retry; no staging directory is left.
  assert.equal(s.calls.filter((c) => c.startsWith("docker rmi devos-sandboxd-build:i-")).length, 2);
  assert.ok(!s.calls.some((c) => c.startsWith("systemctl")), "no systemctl call");
  nothingInstalled(s, "rmi");
  // Codex PR468-r3 (low): only the final removal fails, after a proved teardown: `cleanup`, no halt line, nothing left.
  const late = setup({ FAIL_RMI_LATE: "1" });
  assert.equal(late.r.status, 1, "the final rmi fails");
  assert.equal(late.r.stdout, "", "the final rmi fails");
  assert.equal(late.r.stderr, "sandboxd-install-failed cleanup\n", "the final rmi fails");
  assert.ok(late.calls.includes("systemctl daemon-reload"), "the final rmi fails after the teardown");
  nothingInstalled(late, "the final rmi fails");
  // A good run's last call is the second proved removal: the EXIT trap has nothing left to do.
  const ok = setup();
  assert.equal(ok.r.status, 0, ok.r.stderr);
  assert.equal(ok.calls.filter((c) => c.startsWith("docker rmi")).length, 2);
  assert.match(ok.calls.at(-1), /^docker rmi ghcr\.io\/devos\/sandbox-agent:i-\S+ ghcr\.io\/devos\/sandbox-egress:i-\S+$/);
});

// AT16v (c2-b-ii-a-1b-i-v, design note "A start is proved to run the files it installs, and boot runs only the last proved
// build", M3.1 after PR434-r3): each install stages into its own build directory, never over a live one.
test("AT16v: a run stages into its own build directory, named by its own build id, and leaves no build and no `current` link", { timeout: 60_000 }, () => {
  const s = setup();
  assert.equal(s.r.status, 0, s.r.stderr);
  const tag = /:(i-[0-9]{14}-[0-9a-f]{8}) /.exec(s.calls.find((c) => c.includes("role.Dockerfile")))[1];
  const dirs = new Set(s.envs.map((e) => /\/root\/\.devos\/sandbox\/builds\/(i-[0-9]{14}-[0-9a-f]{8})\/docker-config /.exec(e)?.[1]));
  assert.deepEqual([...dirs], [tag]);
  // The copy went into that directory (the fake `docker cp` writes where it is told).
  assert.ok(s.calls.some((c) => c.endsWith(`/root/.devos/sandbox/builds/${tag}/node`) && c.startsWith("docker cp ")));
  assert.ok(s.calls.some((c) => c.endsWith(`/root/.devos/sandbox/builds/${tag}/app`) && c.startsWith("docker cp ")));
  assert.ok(!existsSync(path.join(s.root, "current")));
  nothingInstalled(s, "good");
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

test("AT16v: another build directory and the `current` link are never touched, by a good run or a failed one", { timeout: 120_000 }, () => {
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
    assert.equal(s.r.status, Object.keys(env).length ? 1 : 0, `${label}: ${s.r.stderr}`);
    assert.deepEqual(readdir(path.join(s.root, "builds")), [OLD], label);
    assert.deepEqual(readdir(path.join(s.root, "builds", OLD)), ["app", "catalogue.json", "node"], label);
    assert.equal(readFileSync(path.join(s.root, "builds", OLD, "node"), "utf8"), "old-node", label);
    assert.equal(readlinkSync(path.join(s.root, "current")), path.join(s.root, "builds", OLD), label);
    // M3.1 w3-b2a: a run may stop and stage, but nothing is ever started or enabled before w3-b2b.
    assert.ok(!s.calls.some((c) => /^systemctl (start|enable|restart)/.test(c)), label);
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
  // A good run whose own final removal is signalled: that removal runs with the signal ignored too, so it survives it,
  // and the run, whose work is done, reports success with nothing left.
  const ok = setup({ KILL_AT_RM: "1" });
  assert.equal(ok.r.status, 0, ok.r.stderr);
  assert.equal(ok.r.stderr, "");
  assert.match(ok.r.stdout, /^sandboxd-install-staged agent=sha256:a{64} egress=sha256:b{64}\n$/);
  nothingInstalled(ok, "final-rm");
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
  // M3.1 w3-b2a (Codex PR458-r1 (1)): a read whose own status is the answer keeps it (`; rc=$?`) and is judged by it, or
  // names an unanswered read (`|| load=unanswered`).
  for (const l of assigns) assert.match(l, /\|\| (fail [a-z-]+|return 1|load=unanswered)|; rc=\$\?$/, l);
});

test("AT16v (Codex PR444-r1): a full stdout pipe whose reader stays open never holds a good run or its install lock", { timeout: 60_000 }, () => {
  const t0 = Date.now();
  const s = setup({ STDOUT: "full" });
  assert.equal(s.r.status, 0, s.r.stderr);
  assert.equal(s.r.stderr, "");
  // The reader holds the pipe for 30 s; a blocked write would last that long.
  assert.ok(Date.now() - t0 < 20_000, `took ${Date.now() - t0} ms`);
  nothingInstalled(s, "stdout-full");
  // By source: the lock is released before the success line, which a time-limited external printf writes.
  const src = readFileSync(SCRIPT, "utf8");
  assert.ok(src.indexOf("exec 9>&-") > -1 && src.indexOf("exec 9>&-") < src.indexOf("{ timeout --kill-after=1 5 printf '%s\\n' \"sandboxd-install-staged"));
});

test("AT16v (Codex PR444-r1, same class in `fail`): a full stderr pipe whose reader stays open never holds a failing run or its install lock", { timeout: 60_000 }, () => {
  const t0 = Date.now();
  const s = setup({ STDOUT: "full-stderr", FAIL_BUILD: "proxy.Dockerfile" });
  assert.equal(s.r.status, 1);
  // The reader holds the pipe for 30 s; a blocked fixed line would last that long (5 s limit, 1 s kill-after).
  assert.ok(Date.now() - t0 < 20_000, `took ${Date.now() - t0} ms`);
  nothingInstalled(s, "stderr-full");
  // By source: `say` writes through a time-limited external printf.
  assert.match(readFileSync(SCRIPT, "utf8"), /^say\(\) \{ \{ timeout --kill-after=1 5 printf '%s\\n' "\$1" >&8; \} 2>\/dev\/null \|\| true; \}$/m);
});

test("AT16v (Codex PR444-r2): the startup trap's line is time-limited too, so a signal with a full stderr still exits 1 quickly", { timeout: 60_000 }, () => {
  const src = readFileSync(SCRIPT, "utf8");
  // Codex PR453-r4: the startup trap is armed by the script's first line (its group with `set +x`), and `exec 8>&2` follows.
  const first = src.split("\n").find((l) => l.startsWith("{ _sbd_bo=$BASHOPTS POSIXLY_CORRECT=y trap "));
  assert.ok(first);
  // The startup trap, run exactly as the script has it, then signalled after `exec 8>&2`: plain, full and closed stderr.
  const body = `${first}\nexec 8>&2 || exec 8>&-\nset -euo pipefail\ntrap '' PIPE\nkill -TERM $$\nsleep 30\nexit 0\n`;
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
    assert.ok(/\$\(realpath -e "\$1" 2>\/dev\/null && printf x\)/.test(l) || l === `  printf '%s' "$pick"`, l);
  }
  // `pick`'s answer is `digest`'s output, and `digest` is only ever called inside a command substitution.
  const calls = src.split("\n").filter((l) => !/^\s*#/.test(l) && /\bdigest ghcr/.test(l));
  assert.equal(calls.length, 2);
  // Every removal of the build directory runs in a group whose fd 2 is /dev/null (the shell's job-status line included).
  const rms = src.split("\n").filter((l) => !/^\s*#/.test(l) && /rm -rf "\$STAGE"/.test(l));
  assert.equal(rms.length, 2);
  for (const l of rms) assert.match(l, /\{ rm -rf "\$STAGE"; \} 2>\/dev\/null/, l);
  for (const l of calls) assert.match(l, /^[A-Z]+="\$\(digest ghcr\.io\/devos\/sandbox-(agent|egress)\)" \|\| fail no-local-digest$/);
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
  assert.ok(at("exec 8>&2 || exec 8>&-") < at("say() {") && at("say() {") < at("fail() {") && at("fail() {") < at("trap 'fail interrupted' INT TERM HUP") && at("trap 'fail interrupted' INT TERM HUP") < at("exec 2>/dev/null || true") && at("exec 2>/dev/null || true") < at("P=\"${SANDBOXD_PREFIX"));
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
  const all = readFileSync(SCRIPT, "utf8").split("\n").filter((l) => l && !l.startsWith("#") && l !== "#!/usr/bin/env bash");
  // Codex PR459-r2 (2 mediums), design note "Special builtins before any caller's function": the first line arms the trap
  // under POSIX mode (special builtins before any function), so xtrace is off before any read; the imported-function
  // refusal is the second line (PR459-r1: the environment's read judged by its own status) and refuses a run still traced;
  // POSIX mode ends on the third.
  assert.equal(all[1], '{ case $- in *x*) : "${2147483647:?}" ;; esac; case "${AGENT@a}${AGENT_CFG@a}${B@a}${BUILD@a}${DOCKER@a}${DOCKER_CONFIG@a}${DOCKER_HOST@a}${DROPIN@a}${EGRESS@a}${EGRESS_CFG@a}${ENVS@a}${EXTRACT@a}${FUNCNEST@a}${GETFACL@a}${HALT@a}${IFS@a}${LC_ALL@a}${LOCK@a}${NODE_ALPINE@a}${NODE_SLIM@a}${OUT@a}${P@a}${POSIXLY_CORRECT@a}${REPO@a}${ROOT@a}${RUNDIR@a}${SELF_DIR@a}${SOCKET@a}${SRC@a}${STAGE@a}${SYSTEMCTL@a}${UNIT@a}${UNIT_INO@a}${UNIT_MINE@a}${UNIT_MKT@a}${UNIT_TMP@a}${WANTS@a}${_sbd_b@a}${_sbd_bo@a}${_sbd_env@a}${_sbd_err@a}${_sbd_o@a}${_sbd_t@a}${acl@a}${c@a}${ext@a}${line@a}${load@a}${n@a}${out@a}${own@a}${pick@a}${pre@a}${probe@a}${r@a}${rc@a}${rl@a}${s@a}${stop_ok@a}${t@a}${up@a}${ups@a}${v@a}" in *r*) : "${2147483647:?}" ;; esac; case "$(</proc/self/cmdline)" in "") : "${2147483647:?}" ;; esac; _sbd_env=$(</proc/self/environ) || : "${2147483647:?}"; case "$_sbd_env" in *BASH_FUNC_*) : "${2147483647:?}" ;; esac; _sbd_env=; unset -v _sbd_env; } 2>/dev/null >/dev/null || : "${2147483647:?}"');
  assert.equal(all[2], '{ unset -v POSIXLY_CORRECT; export -n _sbd_bo; set +o posix; case ":$_sbd_bo:" in *:inherit_errexit:*) ;; *) shopt -u inherit_errexit ;; esac; } 2>/dev/null >/dev/null');
  const code = [all[0], ...all.slice(3)];
  assert.match(code[0], /^\{ _sbd_bo=\$BASHOPTS POSIXLY_CORRECT=y trap '.*sandboxd-install-failed interrupted.*exit 1' INT TERM HUP; exec \{_sbd_err\}>&\"\$_sbd_err\"; LC_ALL=C; set \+euxv; \} \{_sbd_err\}>&2 2>\/dev\/null >\/dev\/null \|\| \{ _sbd_bo=\$BASHOPTS POSIXLY_CORRECT=y trap 'trap "" PIPE; exit 1' INT TERM HUP; LC_ALL=C; set \+euxv; \} 2>\/dev\/null >\/dev\/null$/);
  // Its line goes only to that fd, and only when the group set it; it never tests or writes fd 8.
  assert.match(code[0], /if \[ -n "\$\{_sbd_err-\}" \]; then .*>&"\$_sbd_err" 8>&- 9>&-/);
  assert.ok(!/\/dev\/fd\/8|>&8/.test(code[0]));
  // fd 8 is made permanent on the very next line; the start-up group follows it.
  assert.equal(code[1], "exec 8>&2 || exec 8>&-");
  assert.ok(code[2] === "{ export -n SHELLOPTS BASH_XTRACEFD BASH_ENV || true; unset BASH_ENV || true; } 2>/dev/null");
  // Codex PR456-r2: the exported check reads attributes by expansion (no command, no exit status to lose).
  // Codex PR456-r3 (medium): a name still exported after the drop ends the run with exit 1 and no child, not even a line.
  assert.equal(code[3], 'case "${SHELLOPTS@a}:${BASH_ENV@a}:${BASH_XTRACEFD@a}" in *x*) exit 1 ;; esac');
  assert.equal(code[4], "set -euo pipefail");
  // The first trap un-exports all three, then re-reads them, before its own child (Codex PR456-r3, medium).
  // Codex PR459-r2: before anything else the trap turns xtrace off and, while a function may still be imported, ends with
  // exit 1 and no child (a failed read included).
  assert.match(code[0], /^\{ _sbd_bo=\$BASHOPTS POSIXLY_CORRECT=y trap 'set \+xu; LC_ALL=C; trap "" PIPE INT TERM HUP; \{ _sbd_t=\$\(<\/proc\/self\/environ\); \} 2>\/dev\/null \|\| exit 1; case "\$_sbd_t" in \*BASH_FUNC_\*\) exit 1 ;; esac; _sbd_t=; \{ export -n SHELLOPTS BASH_XTRACEFD BASH_ENV POSIXLY_CORRECT _sbd_bo _sbd_t _sbd_env; \} 2>\/dev\/null \|\| true; \{ unset -v _sbd_t _sbd_env; \} 2>\/dev\/null \|\| true; case "\$\{SHELLOPTS@a\}:\$\{BASH_ENV@a\}:\$\{BASH_XTRACEFD@a\}" in \*x\*\) exit 1 ;; esac; if /);
  // Nothing before `set -euo pipefail` arms another trap.
  assert.ok(!code.slice(1, code.indexOf("set -euo pipefail")).some((l) => /^\s*\{?\s*trap /.test(l)));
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
  const first = readFileSync(SCRIPT, "utf8").split("\n").find((l) => l.startsWith("{ _sbd_bo=$BASHOPTS POSIXLY_CORRECT=y trap "));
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
  const first = readFileSync(SCRIPT, "utf8").split("\n").find((l) => l.startsWith("{ _sbd_bo=$BASHOPTS POSIXLY_CORRECT=y trap "));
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

/** A bin directory of its own whose `timeout` records that it ran, then runs the real one. */
function recordingTimeout() {
  const bin = realpathSync(mkdtempSync(path.join(os.tmpdir(), "devos-rec-timeout-")));
  made.push(bin);
  const realTimeout = spawnSync("sh", ["-c", "command -v timeout"], { encoding: "utf8" }).stdout.trim();
  writeFileSync(path.join(bin, "timeout"), `#!/bin/sh\necho ran >> "${bin}/ran"\nexec ${realTimeout} "$@"\n`);
  chmodSync(path.join(bin, "timeout"), 0o755);
  return bin;
}
// An exported function that shadows `export` makes the drop fail, so the three stay exported.
const FAILING_EXPORT = "BASH_FUNC_export%%=() { return 1; }";

test("AT16v (Codex PR456-r3, medium): a signal before the start-up group, with the drop failed, exits 1 with no child", { timeout: 60_000 }, () => {
  const first = readFileSync(SCRIPT, "utf8").split("\n").find((l) => l.startsWith("{ _sbd_bo=$BASHOPTS POSIXLY_CORRECT=y trap "));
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

// Codex PR461-r1 (medium): the two PR456-r3 cases above shadow `export` by an imported function, which the w3-b1 refusal
// now ends first, so they no longer reach the drop's verification. A BASH_ENV file can define the same function without
// exporting it (no `BASH_FUNC_` entry, no readonly name), so the run reaches the drop, the drop fails, and the verification
// alone must end the run with exit 1, no line, no child and nothing made.
test("AT16v (Codex PR461-r1, medium): a drop that a BASH_ENV function defeats is still caught by the verification, with no child", { timeout: 60_000 }, () => {
  const bin = recordingTimeout();
  const prefix = realpathSync(mkdtempSync(path.join(os.tmpdir(), "devos-dropfail-be-prefix-")));
  made.push(prefix);
  const be = path.join(bin, "env.sh");
  writeFileSync(be, "export() { return 1; }\n");
  const bash = spawnSync("sh", ["-c", "command -v bash"], { encoding: "utf8" }).stdout.trim();
  const envBin = spawnSync("sh", ["-c", "command -v env"], { encoding: "utf8" }).stdout.trim();
  for (const extra of [["SHELLOPTS=xtrace"], ["SHELLOPTS=xtrace", "BASH_XTRACEFD=2"]]) {
    const r = spawnSync(envBin, ["-i", `PATH=${bin}`, `SANDBOXD_PREFIX=${prefix}`, `DOCKER=${bin}/docker`, `BASH_ENV=${be}`, ...extra, bash, SCRIPT], { encoding: "utf8", timeout: SPAWN_LIMIT_MS, killSignal: "SIGKILL" });
    assert.equal(r.error, undefined);
    assert.equal(r.status, 1, extra.join(" "));
    assert.equal(r.stderr, "", extra.join(" "));
    assert.equal(r.stdout, "", extra.join(" "));
    assert.ok(!existsSync(path.join(bin, "ran")), `${extra.join(" ")}: no child ran with the settings exported`);
    assert.deepEqual(readdir(prefix), [], "nothing made");
  }
  // The case reaches the verification: it is the drop group and the check line that the script holds.
  const code = readFileSync(SCRIPT, "utf8").split("\n");
  assert.ok(code.includes('case "${SHELLOPTS@a}:${BASH_ENV@a}:${BASH_XTRACEFD@a}" in *x*) exit 1 ;; esac'));
});

// Pre-review of the PR461-r1 fix (medium): the PR456-r3 signal case above also ends at the first trap's own
// `BASH_FUNC_` check now, so the trap's re-check after a failed `export -n` needs a BASH_ENV case of its own. After line 3
// turns POSIX mode off, a non-exported `export` function defeats the trap's drop; a signal then must still end the run with
// exit 1, no line and no child.
test("AT16v (pre-review of the PR461-r1 fix, medium): a signal after a BASH_ENV function defeats the first trap's drop exits 1 with no child", { timeout: 60_000 }, () => {
  const code = readFileSync(SCRIPT, "utf8").split("\n").filter((l) => l && !l.startsWith("#"));
  const upTo = code.indexOf("exec 8>&2 || exec 8>&-");
  assert.ok(upTo > 2, "the start-up lines end at the fd 8 copy");
  const bin = recordingTimeout();
  const be = path.join(bin, "env.sh");
  writeFileSync(be, "export() { return 1; }\n");
  const body = path.join(bin, "startup.sh");
  writeFileSync(body, `${code.slice(0, upTo + 1).join("\n")}\nkill -TERM $$\nsleep 30\nexit 0\n`);
  const bash = spawnSync("sh", ["-c", "command -v bash"], { encoding: "utf8" }).stdout.trim();
  const envBin = spawnSync("sh", ["-c", "command -v env"], { encoding: "utf8" }).stdout.trim();
  for (const extra of [["SHELLOPTS=xtrace"], ["SHELLOPTS=xtrace", "BASH_XTRACEFD=2"]]) {
    const r = spawnSync(envBin, ["-i", `PATH=${bin}:${process.env.PATH}`, `BASH_ENV=${be}`, ...extra, bash, body], { encoding: "utf8", timeout: SPAWN_LIMIT_MS, killSignal: "SIGKILL" });
    assert.equal(r.error, undefined);
    assert.equal(r.status, 1, extra.join(" "));
    assert.equal(r.stderr, "", extra.join(" "));
    assert.equal(r.stdout, "", extra.join(" "));
    assert.ok(!existsSync(path.join(bin, "ran")), `${extra.join(" ")}: no child ran with the settings exported`);
  }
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

/** A run that staged: exit 0 and only the staged line on stdout. */
function staged(s, label) {
  assert.equal(s.r.status, 0, `${label}: ${s.r.stderr}`);
  assert.match(s.r.stdout, /^sandboxd-install-staged agent=sha256:a{64} egress=sha256:b{64}\n$/, label);
}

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

// M3.1 w3-b1, design note "A caller's function never runs in place of the installer's own command" (pre-reviews 2 and 3 of
// the PR458-r2 fix): any function the caller exports refuses the run before any child, with no line and nothing made.
test("AT16v (w3-b1, pre-review 2 of the PR458-r2 fix, high): any function the caller exports refuses the run before any child", { timeout: 120_000 }, () => {
  const OLD = "i-20261201000000-00000000";
  const seed = (prefix) => {
    const old = path.join(prefix, "root/.devos/sandbox/builds", OLD);
    mkdirSync(path.join(old, "app"), { recursive: true });
    writeFileSync(path.join(old, "node"), "old-node");
    symlinkSync(old, path.join(prefix, "root/.devos/sandbox/current"));
  };
  // `exit` shadowed would carry a failed step on; `timeout` would drop every fixed line; `trap` would leave a signal
  // unhandled; `exec` would leave fd 8 and the lock unopened; `shopt`/`unset` would skip a reset.
  for (const name of ["exit", "timeout", "trap", "exec", "say", "shopt", "unset"]) {
    for (const extra of [{}, { FAIL: "build" }, { KILL_AT_BUILD: "1" }]) {
      const env = { [`BASH_FUNC_${name}%%`]: "() { return 0; }", ...extra };
      const tag = JSON.stringify(env);
      const s = setup(env, seed);
      assert.equal(s.r.status, 1, `${tag}: ${s.r.stderr}`);
      assert.equal(s.r.stderr, "", tag);
      assert.equal(s.r.stdout, "", tag);
      assert.deepEqual(s.calls, [], tag);
      assert.deepEqual(readdir(s.root), ["builds", "current"], tag);
      assert.deepEqual(readdir(path.join(s.root, "builds")), [OLD], tag);
      assert.equal(readlinkSync(path.join(s.root, "current")), path.join(s.root, "builds", OLD), tag);
      assert.ok(!existsSync(path.join(s.prefix, "root/.devos/sandboxd-install.lock")), tag);
    }
  }
  // w3-b1 pre-review (high): a caller's `trap` or `set` function that makes variables readonly and leaves a no-op `exit`
  // behind, or turns on aliases, never gets to run before the refusal.
  for (const env of [
    { "BASH_FUNC_trap%%": '() { builtin trap "$@"; readonly _sbd_env=clean _sbd_refuse=1 _sbd_r=1; eval "exit() { return 0; }"; }', FAIL: "build" },
    { "BASH_FUNC_set%%": '() { readonly _sbd_refuse=1; eval "exit() { return 0; }"; builtin set "$@"; }', FAIL: "build" },
    { "BASH_FUNC_set%%": '() { builtin shopt -s expand_aliases; alias "{"="false && {"; eval "exit() { return 0; }"; case "$*" in -euo*) builtin shopt -u expand_aliases; builtin unalias "{";; esac; builtin set "$@"; }', FAIL: "build" },
  ]) {
    const s = setup(env, seed);
    const tag = Object.keys(env)[0];
    assert.equal(s.r.status, 1, `${tag}: ${s.r.stderr}`);
    assert.equal(s.r.stderr, "", tag);
    assert.equal(s.r.stdout, "", tag);
    assert.deepEqual(s.calls, [], tag);
  }
  // w3-b1 pre-review (low): a truly empty environment is not refused (it reaches the installer's own checks).
  const prefix = realpathSync(mkdtempSync(path.join(os.tmpdir(), "devos-emptyenv-")));
  made.push(prefix);
  const envBin = spawnSync("sh", ["-c", "command -v env"], { encoding: "utf8" }).stdout.trim();
  const r = spawnSync(envBin, ["-i", REAL_BASH, "-c", `${refusalLine()}\necho reached`], { encoding: "utf8", timeout: SPAWN_LIMIT_MS });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, "reached\n");
});

// The script's own first command line (the imported-function refusal), read from the script so no test copies it by hand.
function refusalLine() {
  // Codex PR459-r2: the refusal is the second code line, after the first trap line (run under POSIX mode).
  const line = readFileSync(SCRIPT, "utf8").split("\n").filter((l) => l && !l.startsWith("#"))[1];
  assert.ok(line.startsWith("{ case $- in *x*) "), line);
  return line;
}

// Codex PR459-r1 (medium): a read of the environment that fails (an LSM rule that denies `environ` only) refuses the run;
// it is judged by the read's own status, never by the empty text it leaves. The script's line is run with its environment
// path pointed at a stand-in: a path whose open fails, an unreadable file, a clean file and one holding a function.
test("AT16v-b1 (Codex PR459-r1, medium): a failed read of the environment refuses the run; a clean one does not", { timeout: 60_000 }, () => {
  const line = refusalLine();
  assert.equal(line.split("/proc/self/environ").length, 2, "one environment read");
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "devos-environ-")));
  made.push(dir);
  const clean = path.join(dir, "clean");
  writeFileSync(clean, "PATH=/usr/bin\0HOME=/root\0");
  const withFn = path.join(dir, "fn");
  writeFileSync(withFn, "PATH=/usr/bin\0BASH_FUNC_exit%%=() { return 0; }\0");
  const envBin = spawnSync("sh", ["-c", "command -v env"], { encoding: "utf8" }).stdout.trim();
  // Run as a script file, as the installer is (`bash -c` ends a failed expansion with another status).
  let k = 0;
  const run = (stand) => {
    const file = path.join(dir, `line-${k++}.sh`);
    writeFileSync(file, `${line.replace("/proc/self/environ", stand)}\necho reached\n`);
    chmodSync(file, 0o755);
    return spawnSync(envBin, ["-i", REAL_BASH, file], { encoding: "utf8", timeout: SPAWN_LIMIT_MS });
  };
  // A missing path fails at open, as a denied `environ` does (EACCES); an unreadable file is also tried when not root.
  const denied = path.join(dir, "denied");
  writeFileSync(denied, "PATH=/usr/bin\0");
  chmodSync(denied, 0o000);
  const cases = [[path.join(dir, "missing"), false], [clean, true], [withFn, false]];
  if (process.getuid() !== 0) cases.push([denied, false]);
  for (const [stand, ok] of cases) {
    const r = run(stand);
    assert.equal(r.error, undefined, stand);
    assert.equal(r.status, ok ? 0 : 1, `${stand}: ${r.stderr}`);
    assert.equal(r.stdout, ok ? "reached\n" : "", stand);
  }
  // The copy of the environment is never left behind for a later step or a child.
  const r = spawnSync(envBin, ["-i", "_sbd_env=caller", REAL_BASH, "-c", `${line}\necho "[\${_sbd_env-unset}]"; env | grep -c '^_sbd_env=' || true`], { encoding: "utf8", timeout: SPAWN_LIMIT_MS });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, "[unset]\n0\n");
});

// Design note "The shell's options are a fixed set, read back whole, never a list of known-bad ones" (M3.1, w3-b1; Codex
// PR458-r2 (1), the pre-reviews of its fix and PR458-r3): any option a clean run would not have fails `setup`, before any
// child and before anything is made.
test("AT16v (w3-b1, Codex PR458-r3 and its class): any shell option a clean run would not have fails `setup` with nothing made", { timeout: 120_000 }, () => {
  const refused = [
    { SHELLOPTS: "noclobber" }, { SHELLOPTS: "noglob" }, { SHELLOPTS: "notify:physical" }, { SHELLOPTS: "keyword" },
    { SHELLOPTS: "allexport" }, { SHELLOPTS: "privileged" }, { SHELLOPTS: "posix" }, { SHELLOPTS: "noclobber:xtrace" },
    { BASHOPTS: "failglob" }, { BASHOPTS: "nullglob:dotglob" }, { BASHOPTS: "nocasematch" }, { BASHOPTS: "nocaseglob" },
    { BASHOPTS: "extglob" }, { BASHOPTS: "globstar" }, { BASHOPTS: "lastpipe" }, { BASHOPTS: "inherit_errexit" },
    { BASHOPTS: "expand_aliases" }, { BASHOPTS: "checkwinsize:failglob:sourcepath" }, { GLOBIGNORE: "*" }, { GLOBIGNORE: "" },
    // w3-b1 pre-review (medium): FUNCNEST=1 made every `fail` carry on to a success line; BASH_COMPAT is not in BASHOPTS.
    { FUNCNEST: "1" }, { FUNCNEST: "1", FAIL: "build" }, { FUNCNEST: "1", SHELLOPTS: "noclobber" }, { FUNCNEST: "5" }, { BASH_COMPAT: "51" },
  ];
  for (const env of refused) {
    const tag = JSON.stringify(env);
    const s = setup(env);
    assert.equal(s.r.status, 1, tag);
    assert.equal(s.r.stderr, "sandboxd-install-failed setup\n", tag);
    assert.equal(s.r.stdout, "", tag);
    assert.deepEqual(s.calls, [], tag);
    assert.ok(!existsSync(s.root), tag);
    assert.ok(!existsSync(path.join(s.prefix, "root")), tag);
  }
  // What a clean run already has, and the settings the start-up turns off itself, still install.
  for (const env of [{ BASHOPTS: "checkwinsize:sourcepath:promptvars" }, { SHELLOPTS: "xtrace:errexit:nounset:verbose" }, { SHELLOPTS: "braceexpand:hashall" }]) {
    const s = setup(env);
    assert.equal(s.r.status, 0, `${JSON.stringify(env)}: ${s.r.stderr}`);
    assert.match(s.r.stdout, /^sandboxd-install-staged agent=sha256:[0-9a-f]{64} egress=sha256:[0-9a-f]{64}\n$/);
  }
  // By source: the whole-set check runs before the first child (`dirname`) and reads by expansion and `case` only.
  const code = readFileSync(SCRIPT, "utf8").split("\n").filter((l) => l && !l.startsWith("#"));
  const at = (x) => code.findIndex((l) => l.startsWith(x));
  // Codex PR459-r1 (medium): FUNCNEST is checked after `fail` exists and just before the trap that calls `fail` is armed.
  const nest = at('case "${FUNCNEST+x}${BASH_COMPAT+x}" in "") ;; *) unset -v FUNCNEST; fail setup ;; esac');
  assert.ok(nest > at("fail() {"), "after fail is defined");
  assert.equal(code[nest + 1], "trap 'fail interrupted' INT TERM HUP");
  assert.equal(code.filter((l) => l.includes("${FUNCNEST+x}")).length, 1, "one FUNCNEST check (the refusal reads only its readonly attribute)");
  const first = at('case "$SHELLOPTS" in braceexpand:errexit:hashall:interactive-comments:nounset:pipefail) ;; *) fail setup ;; esac');
  assert.equal(code[first - 1], "exec 2>/dev/null || true");
  assert.ok(first > at("exec 2>/dev/null || true") && first > at("trap 'fail interrupted' INT TERM HUP"), "after fail and its trap");
  assert.ok(first < at('SELF_DIR="$(dirname'), "before the first child");
  // Pre-review of the PR459-r2 fix: the string judged is `$BASHOPTS` as bash started, saved on the first line.
  assert.equal(code[first + 1], '_sbd_b=":$_sbd_bo:"');
  assert.match(code[first + 2], /^for _sbd_o in checkwinsize cmdhist complete_fullquote extquote force_fignore globasciiranges globskipdots hostcomplete interactive_comments patsub_replacement progcomp promptvars sourcepath; do _sbd_b="\$\{_sbd_b\/\/:\$_sbd_o:\/:\}"; done$/);
  assert.equal(code[first + 3], 'case "$_sbd_b" in :|::) ;; *) fail setup ;; esac');
  assert.equal(code[first + 4], 'case "${GLOBIGNORE+x}" in x) fail setup ;; esac');
  for (const l of code.slice(at("exec 2>/dev/null || true"), first)) assert.ok(!/\$\(|`/.test(l), `no child before the check: ${l}`);
});

// Codex PR459-r2 (2 mediums), design note "Special builtins before any caller's function" (M3.1).
test("AT16v-b1 (Codex PR459-r2 (1)): an inherited xtrace with its own trace fd never traces an environment value", { timeout: 60_000 }, () => {
  const all = readFileSync(SCRIPT, "utf8").split("\n").filter((l) => l && !l.startsWith("#") && l !== "#!/usr/bin/env bash");
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "devos-xtracefd-")));
  made.push(dir);
  const file = path.join(dir, "first.sh");
  writeFileSync(file, `${all.slice(0, 3).join("\n")}\necho reached\n`);
  const trace = path.join(dir, "trace");
  const marker = "devos-trace-marker-7f3a";
  for (const fns of [[], ["BASH_FUNC_set%%=() { builtin set \"$@\"; builtin set -x; }"]]) {
    const r = spawnSync("bash", ["-c", `exec 5>"${trace}"; exec env SHELLOPTS=xtrace BASH_XTRACEFD=5 DEVOS_MARK=${marker} "$@" bash "$0"`, file, ...fns], { encoding: "utf8", timeout: SPAWN_LIMIT_MS, killSignal: "SIGKILL" });
    assert.equal(r.error, undefined);
    assert.ok(!readFileSync(trace, "utf8").includes(marker), `${fns}: ${readFileSync(trace, "utf8")}`);
    // A clean run reaches the next line; an imported `set` function is never run in place of `set` and is refused.
    assert.equal(r.stdout, fns.length ? "" : "reached\n", String(fns));
    assert.equal(r.status, fns.length ? 1 : 0, `${fns}: ${r.stderr}`);
  }
});

test("AT16v-b1 (Codex PR459-r2 (2)): a signal right after the first line, before the refusal, fails `interrupted`; with an imported function it is exit 1 and no child", { timeout: 60_000 }, () => {
  const first = readFileSync(SCRIPT, "utf8").split("\n").find((l) => l && !l.startsWith("#") && l !== "#!/usr/bin/env bash");
  assert.ok(first.startsWith("{ _sbd_bo=$BASHOPTS POSIXLY_CORRECT=y trap "), first);
  // Clean: the fixed line and exit 1, even though the refusal has not run yet.
  const clean = spawnSync("bash", ["-c", `${first}\nkill -TERM $$\nsleep 30\nexit 0\n`], { encoding: "utf8", timeout: SPAWN_LIMIT_MS, killSignal: "SIGKILL" });
  assert.equal(clean.error, undefined);
  assert.equal(clean.status, 1);
  assert.equal(clean.stderr, "sandboxd-install-failed interrupted\n");
  // With imported `trap`, `set`, `exit` or `timeout` functions: under POSIX mode the special builtins are the ones run,
  // and the trap ends with exit 1 before its child (no line, no `timeout`).
  for (const name of ["trap", "set", "exit", "timeout"]) {
    const bin = recordingTimeout();
    const r = spawnSync("bash", ["-c", `exec env PATH="${bin}:$PATH" 'BASH_FUNC_${name}%%=() { echo fn-${name}; return 0; }' bash -c "$0"`, `${first}\nkill -TERM $$\nsleep 30\nexit 0\n`], { encoding: "utf8", timeout: SPAWN_LIMIT_MS, killSignal: "SIGKILL" });
    assert.equal(r.error, undefined, name);
    assert.equal(r.status, 1, `${name}: ${r.stderr}`);
    assert.equal(r.stderr, "", name);
    assert.equal(r.stdout, "", name);
    assert.ok(!existsSync(path.join(bin, "ran")), `${name}: no child`);
  }
});

// Pre-review of the PR459-r2 fix (medium): POSIX mode on the first line leaves no option behind; after the start-up lines a
// clean run's `shopt -p` and `set +o` are a clean bash's, and a caller's `inherit_errexit` still reaches the option check.
test("AT16v-b1 (pre-review of the PR459-r2 fix, medium): the start-up lines leave the shell's options as a clean run has them", { timeout: 60_000 }, () => {
  const all = readFileSync(SCRIPT, "utf8").split("\n").filter((l) => l && !l.startsWith("#") && l !== "#!/usr/bin/env bash");
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "devos-opts-")));
  made.push(dir);
  const file = path.join(dir, "first.sh");
  writeFileSync(file, `${all.slice(0, 3).join("\n")}\nshopt -p; set +o; echo "[$BASHOPTS]"; echo "[\${POSIXLY_CORRECT-unset}]"\n`);
  const want = spawnSync("bash", ["-c", 'shopt -p; set +o; echo "[$BASHOPTS]"; echo "[${POSIXLY_CORRECT-unset}]"', file], { encoding: "utf8" });
  const got = spawnSync("bash", [file], { encoding: "utf8", timeout: SPAWN_LIMIT_MS });
  assert.equal(got.status, 0, got.stderr);
  // `bash -c` and `bash file` differ only in `set +o` lines that the start-up sets itself (errexit, nounset, xtrace, verbose are off in both).
  assert.equal(got.stdout, want.stdout);
  const caller = spawnSync("bash", [file], { encoding: "utf8", timeout: SPAWN_LIMIT_MS, env: { ...process.env, BASHOPTS: "inherit_errexit" } });
  assert.match(caller.stdout, /shopt -s inherit_errexit/);
  assert.match(caller.stdout, /\[.*inherit_errexit.*\]/);
  const s = setup({ BASHOPTS: "inherit_errexit" });
  assert.equal(s.r.stderr, "sandboxd-install-failed setup\n");
});

// Codex PR459-r3 (medium), design note "The first command is the trap; POSIX mode comes in its own prefix": nothing runs
// before the first command, and the first command is `trap` itself. The POSIX-mode assignment and the `$BASHOPTS` copy
// are its own prefix assignments, so no statement precedes it in either group; under imported `trap` and `set` functions
// the builtin's trap is the one set; neither prefix variable reaches a child after the start-up lines.
// Codex PR460-r2 (medium), design note "Nothing is read before the first command but the shebang": an exported `verbose`
// echoes every line bash reads until the first line's `set +euxv`, so the trap group is line 2 and every comment follows it.
// Pre-review of the PR459-r3 fix (low): the first trap ignores INT, TERM and HUP before anything else, so a second signal
// while its `timeout` child writes the line cannot run the trap again (two `interrupted` lines before).
test("AT16v-b1 (pre-review of the PR459-r3 fix): a second signal during the first trap's line prints `interrupted` once", { timeout: 60_000 }, () => {
  const first = readFileSync(SCRIPT, "utf8").split("\n")[1];
  const bin = realpathSync(mkdtempSync(path.join(os.tmpdir(), "devos-2sig-")));
  made.push(bin);
  // A `timeout` that sends HUP to the shell running the trap, then does the real work.
  writeFileSync(path.join(bin, "timeout"), `#!/bin/sh\nkill -HUP $PPID\nsleep 0.3\nexec "${spawnSync("bash", ["-c", "command -v timeout"], { encoding: "utf8" }).stdout.trim()}" "$@"\n`, { mode: 0o755 });
  const r = spawnSync("bash", ["-c", `exec env PATH="${bin}:$PATH" bash -c "$0"`, `${first}\nkill -TERM $$\nsleep 30\nexit 0\n`], { encoding: "utf8", timeout: SPAWN_LIMIT_MS, killSignal: "SIGKILL" });
  assert.equal(r.error, undefined);
  assert.equal(r.status, 1);
  assert.equal(r.stderr, "sandboxd-install-failed interrupted\n");
});

test("AT16v-b1 (Codex PR460-r2): with `verbose` exported, only the shebang and the first command are echoed before the trap", { timeout: 60_000 }, () => {
  const lines = readFileSync(SCRIPT, "utf8").split("\n");
  assert.equal(lines[0], "#!/usr/bin/env bash");
  assert.ok(lines[1].startsWith("{ _sbd_bo=$BASHOPTS POSIXLY_CORRECT=y trap "), lines[1]);
  const s = setup({ SHELLOPTS: "verbose" });
  assert.equal(s.r.status, 0, s.r.stderr);
  assert.match(s.r.stdout, /^sandboxd-install-staged agent=sha256:[0-9a-f]{64} egress=sha256:[0-9a-f]{64}\n$/);
  // Exactly the two lines read before verbose goes off, well under a small pipe buffer (main echoed about 5 KiB).
  assert.equal(s.r.stderr, `${lines[0]}\n${lines[1]}\n`);
  assert.ok(Buffer.byteLength(s.r.stderr) < 2048, `${Buffer.byteLength(s.r.stderr)} bytes`);
});

test("AT16v-b1 (Codex PR459-r3): the first command is the trap, with POSIX mode in its own prefix; nothing leaks to a child", { timeout: 60_000 }, () => {
  const all = readFileSync(SCRIPT, "utf8").split("\n").filter((l) => l && !l.startsWith("#") && l !== "#!/usr/bin/env bash");
  // Both groups open with the trap command (prefix assignments only, no `;` before `trap`).
  const groups = all[0].split(" {_sbd_err}>&2 2>/dev/null >/dev/null || ");
  assert.equal(groups.length, 2);
  for (const g of groups) assert.match(g, /^\{ _sbd_bo=\$BASHOPTS POSIXLY_CORRECT=y trap '/);
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "devos-first-")));
  made.push(dir);
  const file = path.join(dir, "first.sh");
  writeFileSync(file, `${all[0]}\ntrap -p TERM >&2\n${all.slice(1, 3).join("\n")}\nenv >&2\n`);
  for (const name of ["", "trap", "set"]) {
    const env = { PATH: process.env.PATH };
    if (name) env[`BASH_FUNC_${name}%%`] = `() { echo fn-${name}; }`;
    const r = spawnSync("bash", [file], { encoding: "utf8", timeout: SPAWN_LIMIT_MS, killSignal: "SIGKILL", env });
    assert.equal(r.error, undefined, name);
    assert.ok(!r.stdout.includes("fn-") && !r.stderr.includes("fn-"), `${name}: the caller's function never ran`);
    assert.match(r.stderr, /^trap -- '.*sandboxd-install-failed interrupted.*' (SIG)?TERM$/m, name);
    if (name) { assert.equal(r.status, 1, name); continue; }
    // Clean: the start-up lines ran; no prefix variable is exported to a child.
    assert.equal(r.status, 0, r.stderr);
    assert.doesNotMatch(r.stderr, /^(_sbd_bo|POSIXLY_CORRECT)=/m);
  }
  // A signal right after the first line runs the first trap's own `timeout` child: it inherits neither prefix variable
  // (pre-review of the PR459-r3 fix, low).
  const bin = realpathSync(mkdtempSync(path.join(os.tmpdir(), "devos-env-timeout-")));
  made.push(bin);
  const realTimeout = spawnSync("sh", ["-c", "command -v timeout"], { encoding: "utf8" }).stdout.trim();
  writeFileSync(path.join(bin, "timeout"), `#!/bin/sh\nenv > "${bin}/env"\nexec ${realTimeout} "$@"\n`);
  chmodSync(path.join(bin, "timeout"), 0o755);
  const sig = spawnSync("bash", ["-c", `${all[0]}\nkill -TERM $$\nsleep 30\nexit 0\n`], { encoding: "utf8", timeout: SPAWN_LIMIT_MS, killSignal: "SIGKILL", env: { PATH: `${bin}:${process.env.PATH}` } });
  assert.equal(sig.status, 1);
  assert.equal(sig.stderr, "sandboxd-install-failed interrupted\n");
  const childEnv = readFileSync(path.join(bin, "env"), "utf8");
  assert.doesNotMatch(childEnv, /^(_sbd_bo|POSIXLY_CORRECT)=/m);
  // Codex PR460-r1 (medium): a signal while the refusal holds its copy of the environment, under a caller's `allexport`
  // or with `_sbd_env` already exported, never hands that copy to the trap's child. The refusal's line is cut right after
  // its environment assignment, where the signal is sent (SHELLOPTS=allexport stays on: `set +euxv` keeps it).
  const cut = all[1].indexOf(' || : "${2147483647:?}"; case "$_sbd_env"');
  assert.ok(cut > 0, all[1]);
  const upToCopy = `${all[1].slice(0, cut)}; kill -TERM $$; sleep 30; } 2>/dev/null >/dev/null`;
  for (const extra of [{ SHELLOPTS: "allexport" }, { _sbd_env: "caller", _sbd_t: "caller" }]) {
    rmSync(path.join(bin, "env"), { force: true });
    const r = spawnSync("bash", ["-c", `${all[0]}\n${upToCopy}\nexit 0\n`], { encoding: "utf8", timeout: SPAWN_LIMIT_MS, killSignal: "SIGKILL", env: { PATH: `${bin}:${process.env.PATH}`, MARKER_SECRET: "m4rk3r", ...extra } });
    assert.equal(r.status, 1, JSON.stringify(extra));
    assert.equal(r.stderr, "sandboxd-install-failed interrupted\n", JSON.stringify(extra));
    const e = readFileSync(path.join(bin, "env"), "utf8");
    assert.doesNotMatch(e, /^(_sbd_env|_sbd_t)=/m, JSON.stringify(extra));
    assert.equal((e.match(/m4rk3r/g) || []).length, 1, "the caller's own variable only, never a copy");
  }
});

// w3-b1 pre-review 3 (medium): an open-file limit that stops bash saving fd 1 and fd 2 for the refusal's group never turns
// the refusal off; the line fails closed.
test("AT16v (w3-b1, pre-review 3, medium): with a low open-file limit an exported function is still refused, with nothing made", { timeout: 60_000 }, () => {
  for (const n of [6, 5]) {
    const prefix = realpathSync(mkdtempSync(path.join(os.tmpdir(), "devos-lowfd-")));
    made.push(prefix);
    const log = path.join(prefix, "calls.log");
    const fake = path.join(prefix, "docker");
    writeFileSync(fake, `#!/bin/sh\necho "docker $*" >> "${log}"\nexit 1\n`);
    chmodSync(fake, 0o755);
    const envBin = spawnSync("sh", ["-c", "command -v env"], { encoding: "utf8" }).stdout.trim();
    const sub = path.join(prefix, "p");
    mkdirSync(sub);
    const r = spawnSync(envBin, ["-i", `PATH=${process.env.PATH}`, `SANDBOXD_PREFIX=${sub}`, `DOCKER=${fake}`, `GETFACL=${fake}`, "BASH_FUNC_exit%%=() { return 0; }", REAL_BASH, "-c", `ulimit -n ${n}; exec "${REAL_BASH}" "$0"`, SCRIPT], { encoding: "utf8", timeout: SPAWN_LIMIT_MS, killSignal: "SIGKILL" });
    assert.equal(r.error, undefined, String(n));
    assert.equal(r.status, 1, `${n}: ${r.stderr}`);
    assert.equal(r.stdout, "", String(n));
    assert.ok(!r.stderr.includes("sandboxd-install"), `${n}: ${r.stderr}`);
    assert.ok(!existsSync(log), `${n}: no Docker call`);
    assert.deepEqual(readdir(sub), [], `${n}: nothing made`);
  }
});

// Codex PR460-r3 (medium), design note "A BASH_ENV that pins a name the script sets is refused" (M3.1): the names
// the refusal reads for a readonly attribute are exactly the names the script assigns (read from the script itself).
function assignedNames(src) {
  const code = src.split("\n").filter((l) => !/^\s*#/.test(l)).join("\n");
  const names = new Set();
  // Codex PR461-r2 (medium): text inside a double-quoted string on its line (an odd count of unescaped `"` before it) is
  // never an assignment (the staged line's `agent=` and `egress=` labels).
  const quoted = (m) => {
    const before = code.slice(code.lastIndexOf("\n", m.index) + 1, m.index);
    return (before.replace(/\\./g, "").match(/"/g) || []).length % 2 === 1;
  };
  for (const m of code.matchAll(/(?:^|[;{( ]|local |declare [-a-z]* )([A-Za-z_][A-Za-z0-9_]*)(?:\[[^\]]*\])?\+?=/gm)) if (!quoted(m)) names.add(m[1]);
  for (const m of code.matchAll(/\{([A-Za-z_][A-Za-z0-9_]*)\}[<>]/g)) names.add(m[1]);
  for (const m of code.matchAll(/(?:\bfor|\bread(?: -[a-z]+)*) +([A-Za-z_][A-Za-z0-9_]*)/g)) names.add(m[1]);
  for (const m of code.matchAll(/\bunset -v((?: +[A-Za-z_][A-Za-z0-9_]*)+)/g)) for (const n of m[1].trim().split(/ +/)) names.add(n);
  for (const w of ["local", "declare"]) names.delete(w);
  return [...names].sort();
}

test("AT16v-b2 (Codex PR460-r3, medium): the refusal reads the readonly attribute of every name the script assigns", () => {
  const src = readFileSync(SCRIPT, "utf8");
  const line = refusalLine();
  const m = line.match(/case "((?:\$\{[A-Za-z_][A-Za-z0-9_]*@a\})+)" in \*r\*\) : "\$\{2147483647:\?\}" ;; esac;/);
  assert.ok(m, "a readonly check in the refusal line");
  assert.ok(line.indexOf(m[0]) < line.indexOf("/proc/self/cmdline"), "before the environment reads");
  const checked = [...m[1].matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*)@a\}/g)].map((x) => x[1]).sort();
  assert.deepEqual(checked, assignedNames(src));
  assert.ok(!checked.includes("BASH_ENV"), "BASH_ENV is un-exported, never assigned");
  // Codex PR461-r2 (medium): the staged line's labels are not names the script assigns.
  for (const label of ["agent", "egress"]) assert.ok(!checked.includes(label), label);
});

test("AT16v-b2 (Codex PR460-r3, medium): a BASH_ENV that makes any assigned name readonly is refused with exit 1 and no child; a harmless one stages", { timeout: 120_000 }, () => {
  const own = realpathSync(mkdtempSync(path.join(os.tmpdir(), "devos-bash-env-names-")));
  made.push(own);
  for (const name of assignedNames(readFileSync(SCRIPT, "utf8"))) {
    const be = path.join(own, `${name}.sh`);
    writeFileSync(be, `readonly ${name}\n`);
    const s = setup({ BASH_ENV: be });
    assert.equal(s.r.status, 1, `${name}: ${s.r.stdout}${s.r.stderr}`);
    assert.equal(s.r.stdout, "", name);
    assert.ok(!/sandboxd-install-/.test(s.r.stderr), `${name}: no fixed line`);
    // Only bash's own diagnostic of the failed redirection, for the first group's fd variable (recorded limit).
    if (name !== "_sbd_err") assert.equal(s.r.stderr, "", name);
    assert.deepEqual(s.calls, [], `${name}: no child`);
    assert.ok(!existsSync(path.join(s.prefix, "root")), `${name}: nothing made`);
  }
  // Codex PR461-r2 (medium): a name the script never assigns or unsets (the staged line's labels) may be readonly.
  const labels = path.join(own, "labels.sh");
  writeFileSync(labels, "readonly agent egress\n");
  staged(setup({ BASH_ENV: labels }), "readonly agent and egress");
  const ok = path.join(own, "harmless.sh");
  writeFileSync(ok, "harmless=1\n");
  staged(setup({ BASH_ENV: ok }), "harmless BASH_ENV");
});

test("AT16v-b2 (Codex PR460-r3, low): a lock that cannot be opened fails `setup` with its line, and the same run without it stages", { timeout: 120_000 }, () => {
  const lock = (prefix) => mkdirSync(path.join(prefix, "root/.devos/sandboxd-install.lock"), { recursive: true });
  const s = setup({}, lock);
  assert.equal(s.r.status, 1);
  assert.equal(s.r.stderr, "sandboxd-install-failed setup\n");
  assert.ok(!s.calls.some((c) => c.startsWith("docker ")));
  // The only difference is the lock path, so the lock is the step that failed.
  staged(setup({}), "no lock directory");
  assert.ok(readFileSync(SCRIPT, "utf8").split("\n").includes('{ exec 9>>"$LOCK"; } 2>/dev/null || fail setup'), "the lock's open fails `setup`");
});

// Design note "Every shell option a caller can export is tried in the start-up window" (M3.1, Codex PR461-r3, medium):
// the class is a caller's exported option changing what the first group leaves behind before the option check runs.
// Rather than one case per option, every option this bash knows (`shopt` and `set -o`, read from bash itself) is exported
// alone into a copy of the script that, right after the first group, records whether the trap's fd is still open and
// then signals itself. Each run must leave that fd open and print exactly the `interrupted` line last, exit 1, and make
// nothing. `noexec` and `onecmd` run no command after the first, so they print nothing and make nothing (recorded limit).
test("AT16v-b1 (Codex PR461-r3, medium): under every exported shell option, a signal right after the first group keeps the trap's fd and fails `interrupted`", { timeout: 120_000 }, () => {
  const own = realpathSync(mkdtempSync(path.join(os.tmpdir(), "devos-opts-")));
  made.push(own);
  const lines = readFileSync(SCRIPT, "utf8").split("\n");
  assert.match(lines[1], /^\{ _sbd_bo=\$BASHOPTS POSIXLY_CORRECT=y trap /, "line 2 is the first group");
  const copy = path.join(own, "install.sh");
  writeFileSync(copy, [lines[0], lines[1], '[ -e /proc/$$/fd/$_sbd_err ] && _o=fd-open; echo "${_o-fd-closed}" >&2; kill -TERM $$', ...lines.slice(2)].join("\n"));
  const calls = path.join(own, "calls.log");
  const stub = path.join(own, "stub");
  writeFileSync(stub, `#!/bin/sh\necho "$0 $*" >> "${calls}"\nexit 1\n`);
  chmodSync(stub, 0o755);
  // The stub is proved to record, so an empty log means no call.
  spawnSync(stub, ["probe"]);
  assert.ok(existsSync(calls), "the stub records its calls");
  rmSync(calls);
  const names = (cmd) => spawnSync(REAL_BASH, ["-c", cmd], { encoding: "utf8" }).stdout.split("\n").filter(Boolean).map((l) => l.split(/\s+/)[0]);
  const specs = [...names("shopt").map((o) => ["BASHOPTS", o]), ...names("set -o").map((o) => ["SHELLOPTS", o])];
  assert.ok(specs.some(([, o]) => o === "varredir_close"), "the option of PR461-r3 is in the list");
  assert.ok(specs.length > 60, `every option: ${specs.length}`);
  for (const [v, o] of specs) {
    const prefix = path.join(own, `p-${o}`);
    mkdirSync(prefix);
    // Codex PR462-r1 (medium): the run is confined like every other case: SANDBOXD_PREFIX (the installer's own prefix
    // variable) and recording stubs for DOCKER and GETFACL, so a run that got past the signal could touch neither the host
    // nor its Docker daemon, and the stubs' log proves no such child ran.
    const r = spawnSync(REAL_BASH, [copy], { encoding: "utf8", timeout: SPAWN_LIMIT_MS, env: { PATH: process.env.PATH, SANDBOXD_PREFIX: prefix, DOCKER: stub, GETFACL: stub, [v]: o } });
    const label = `${v}=${o}: ${r.status} ${r.stderr}`;
    assert.equal(r.stdout, "", label);
    if (o === "noexec" || o === "onecmd") {
      assert.ok(!/sandboxd-install-|fd-/.test(r.stderr), label);
    } else {
      assert.equal(r.status, 1, label);
      assert.deepEqual(r.stderr.split("\n").slice(-3), ["fd-open", "sandboxd-install-failed interrupted", ""], label);
    }
    assert.deepEqual(readdir(prefix), [], `${label}: nothing made`);
    assert.ok(!existsSync(calls), `${label}: no Docker or getfacl call`);
  }
});

// M3.1 w3-b2a (split plan replacing #458; design note "An interim run loads nothing that names its build"): the stop proof, the
// unit staged by `mktemp` + `install -T` (no drop-in), and the proved teardown that ends the run until w3-b2b.
const UNIT_REL = "etc/systemd/system/devos-sandboxd.service";
const DROPIN_REL = "run/systemd/system/devos-sandboxd.service.d/50-devos-install.conf";
const sys = (s) => s.calls.filter((c) => c.startsWith("systemctl"));
const buildId = (s) => s.calls.map((c) => c.match(/-t devos-sandboxd-build:(i-\d{14}-[0-9a-f]{8}) /)).find(Boolean)?.[1];
const failedHalt = (s, reason, halt, label) => {
  assert.equal(s.r.status, 1, `${label}: ${s.r.stdout}${s.r.stderr}`);
  assert.equal(s.r.stdout, "", label);
  assert.equal(s.r.stderr, `sandboxd-install-failed ${reason}\nsandboxd-install-${halt}\n`, label);
  assert.ok(!s.calls.some((c) => /^systemctl (start|enable|restart)/.test(c)), `${label}: nothing started`);
};

test("w3-b2a: a good run proves the stop, stages and loads the unit alone (no drop-in), then takes it down by a proved teardown", { timeout: 60_000 }, () => {
  const s = setup();
  staged(s, "good");
  assert.equal(s.r.stderr, "");
  const b = buildId(s);
  assert.ok(b, "build id");
  // What the reload saw: the repository's unit, byte for byte, and no drop-in (Codex PR463-r2 (2): nothing loaded names
  // this build; the unit runs only `current`, the last proved build, AT16v).
  assert.equal(readFileSync(path.join(s.dir, "seen-unit"), "utf8"), readFileSync(path.join(REPO, "scripts/server/sandboxd/devos-sandboxd.service"), "utf8"));
  assert.ok(!existsSync(path.join(s.dir, "seen-dropin")), "no drop-in loaded");
  assert.ok(!s.calls.some((c) => c.includes(b) && c.startsWith("systemctl")), "no systemctl call names the build");
  // A fresh host: the unit is not loaded and not running, so the first proof needs no `stop`; the teardown stops the
  // staged (loaded) unit, proves the stop again after its last reload and reads LoadState back.
  assert.deepEqual(sys(s), [
    "systemctl show -p UnitPath --value",
    "systemctl show -p LoadState --value devos-sandboxd",
    "systemctl is-active devos-sandboxd",
    "systemctl is-active devos-sandboxd",
    // Pre-review of the PR470-r2 fix (medium): the name is proved free in systemd again just before the publish.
    "systemctl show -p LoadState --value devos-sandboxd",
    "systemctl is-active devos-sandboxd",
    "systemctl daemon-reload",
    "systemctl show -p FragmentPath --value devos-sandboxd",
    "systemctl show -p DropInPaths --value devos-sandboxd",
    "systemctl show -p Names --value devos-sandboxd",
    // The teardown reads the fragment before it decides the unit is this run's.
    "systemctl show -p FragmentPath --value devos-sandboxd",
    // Codex PR468-r1 (2): the staged unit is proved down, so no `stop` is sent (it would reach units bound to it).
    "systemctl is-active devos-sandboxd",
    "systemctl daemon-reload",
    "systemctl show -p LoadState --value devos-sandboxd",
    "systemctl is-active devos-sandboxd",
  ]);
  nothingInstalled(s, "good");
});

test("w3-b2a (Codex PR463-r1 (1), PR463-r2 (3)): an existing installation (a unit file, a wants link, a drop-in, a loaded or running launcher) fails `installed` and is left exactly as it was", { timeout: 120_000 }, () => {
  const seedUnit = (prefix) => { mkdirSync(path.join(prefix, path.dirname(UNIT_REL)), { recursive: true }); writeFileSync(path.join(prefix, UNIT_REL), "old unit\n"); };
  const seedWants = (prefix) => { const w = path.join(prefix, "etc/systemd/system/multi-user.target.wants/devos-sandboxd.service"); mkdirSync(path.dirname(w), { recursive: true }); symlinkSync("/etc/systemd/system/devos-sandboxd.service", w); };
  for (const [env, pre, label] of [
    [{ ACTIVE: "1" }, () => {}, "a running launcher"],
    [{}, seedUnit, "a unit file"],
    [{ ACTIVE: "1" }, (p) => { seedUnit(p); seedWants(p); }, "an enabled, running install"],
    [{}, seedWants, "a wants link"],
    [{ PRE_LOAD_STATE: "loaded" }, () => {}, "a unit loaded from elsewhere, not running"],
    [{}, (p) => { mkdirSync(path.join(p, path.dirname(DROPIN_REL)), { recursive: true }); writeFileSync(path.join(p, DROPIN_REL), "old drop-in\n"); }, "a drop-in alone"],
    [{}, (p) => { mkdirSync(path.join(p, path.dirname(DROPIN_REL)), { recursive: true }); symlinkSync("/nowhere", path.join(p, DROPIN_REL)); }, "a dangling drop-in link"],
    // Codex PR463-r3 (1), (2): any entry named for the unit anywhere systemd reads units.
    [{}, (p) => { const d = path.join(p, "etc/systemd/system/default.target.requires"); mkdirSync(d, { recursive: true }); symlinkSync("/etc/systemd/system/devos-sandboxd.service", path.join(d, "devos-sandboxd.service")); }, "a dangling requires link in another target"],
    [{}, (p) => { const d = path.join(p, "etc/systemd/system/devos-sandboxd.service.d"); mkdirSync(d, { recursive: true }); writeFileSync(path.join(d, "override.conf"), "[Service]\nExecStart=\nExecStart=/bin/true\n"); }, "an override in /etc"],
    [{}, (p) => { const d = path.join(p, "usr/lib/systemd/system"); mkdirSync(d, { recursive: true }); writeFileSync(path.join(d, "devos-sandboxd.service"), "vendor\n"); }, "a vendor unit file"],
    [{}, (p) => { const d = path.join(p, "usr/lib/systemd/system/devos-sandboxd.service.d"); mkdirSync(d, { recursive: true }); symlinkSync("usr/lib", path.join(p, "lib")); }, "an override directory reached through a linked /lib"],
    [{}, (p) => { const d = path.join(p, "run/systemd/generator.late/multi-user.target.wants"); mkdirSync(d, { recursive: true }); symlinkSync("/x", path.join(d, "devos-sandboxd.service")); }, "a generator's dependency link"],
    // Pre-review of w3-b2a2 (medium): `systemctl disable` also removes an alias (a link whose target names the unit) and a
    // link at any depth; (low) the two `system.attached` paths are unit paths too.
    [{}, (p) => { const d = path.join(p, "etc/systemd/system"); mkdirSync(d, { recursive: true }); symlinkSync("/etc/systemd/system/devos-sandboxd.service", path.join(d, "sandbox-alias.service")); }, "a dangling alias link"],
    [{}, (p) => { const d = path.join(p, "etc/systemd/system/a/b"); mkdirSync(d, { recursive: true }); symlinkSync("/x", path.join(d, "devos-sandboxd.service")); }, "a link three levels down"],
    [{}, (p) => { const d = path.join(p, "run/systemd/system.attached/devos-sandboxd.service.d"); mkdirSync(d, { recursive: true }); }, "an override directory in system.attached"],
    // Codex PR464-r1 (2): the prefix drop-in directories systemd merges into this unit too.
    [{}, (p) => { const d = path.join(p, "etc/systemd/system/devos-.service.d"); mkdirSync(d, { recursive: true }); writeFileSync(path.join(d, "x.conf"), "[Service]\nExecStart=\nExecStart=/bin/true\n"); }, "a prefix drop-in for devos-"],
    [{}, (p) => { const d = path.join(p, "run/systemd/system/service.d"); mkdirSync(d, { recursive: true }); writeFileSync(path.join(d, "x.conf"), "[Service]\nExecStart=\nExecStart=/bin/true\n"); }, "a drop-in for every service"],
  ]) {
    const s = setup(env, pre);
    assert.equal(s.r.status, 1, label);
    assert.equal(s.r.stdout, "", label);
    assert.equal(s.r.stderr, "sandboxd-install-failed installed\n", label);
    assert.ok(!s.calls.some((c) => /^systemctl (stop|disable|daemon-reload|start|enable|restart)/.test(c)), `${label}: nothing stopped or changed`);
    if (env.ACTIVE) assert.ok(existsSync(path.join(s.dir, "active")), `${label}: still running`);
    if (existsSync(path.join(s.prefix, UNIT_REL))) assert.equal(readFileSync(path.join(s.prefix, UNIT_REL), "utf8"), "old unit\n", label);
    if (label.includes("wants") || label.includes("enabled")) assert.equal(readlinkSync(path.join(s.prefix, "etc/systemd/system/multi-user.target.wants/devos-sandboxd.service")), "/etc/systemd/system/devos-sandboxd.service", label);
    assert.ok(!existsSync(path.join(s.dir, "seen-unit")), `${label}: nothing staged`);
    assert.deepEqual(readdir(path.join(s.root, "builds")), [], `${label}: build released`);
    if (label.includes("drop-in alone")) assert.equal(readFileSync(path.join(s.prefix, DROPIN_REL), "utf8"), "old drop-in\n", label);
    if (label.includes("drop-in link")) assert.equal(readlinkSync(path.join(s.prefix, DROPIN_REL)), "/nowhere", label);
  }
});

test("w3-b2a (Codex PR458-r1 (1)): an `is-active` answer counts only with its own status; a launcher not proved down fails `installed` and stages nothing", { timeout: 120_000 }, () => {
  const cases = [
    [{ IS_ACTIVE_RC: "124" }, "inactive, then timed out"],
    [{ IS_ACTIVE: "failed", IS_ACTIVE_RC: "137" }, "failed, then killed"],
    [{ IS_ACTIVE_RC: "1" }, "inactive with status 1"],
    [{ IS_ACTIVE_RC: "0" }, "inactive with status 0"],
    [{ IS_ACTIVE: "activating" }, "activating"],
    [{ SYSTEMCTL_FAIL: "is-active" }, "no answer"],
    [{ SYSTEMCTL_FAIL: "show" }, "no LoadState answer"],
  ];
  for (const [env, label] of cases) {
    const s = setup(env);
    assert.equal(s.r.status, 1, label);
    assert.equal(s.r.stderr, "sandboxd-install-failed installed\n", label);
    assert.ok(!s.calls.some((c) => /^systemctl (stop|disable|daemon-reload|start|enable)/.test(c)), label);
    assert.ok(!existsSync(path.join(s.dir, "seen-unit")), `${label}: nothing loaded`);
    assert.deepEqual(filesUnder(path.join(s.prefix, "etc")), [], label);
    assert.deepEqual(filesUnder(path.join(s.prefix, "run")), [], label);
  }
});

test("w3-b2a (Codex PR458-r2 (2), PR463-r3): the unit's temp file is made by mktemp; a directory, link or FIFO at the old fixed `.tmp` path is never written through", { timeout: 120_000 }, () => {
  for (const kind of ["dir", "link", "fifo"]) {
    let victim;
    const s = setup({}, (prefix) => {
      mkdirSync(path.join(prefix, path.dirname(UNIT_REL)), { recursive: true });
      victim = path.join(prefix, "victim");
      writeFileSync(victim, "victim\n");
      const t = path.join(prefix, `${UNIT_REL}.tmp`);
      if (kind === "link") symlinkSync(victim, t);
      if (kind === "fifo") spawnSync("mkfifo", [t]);
      if (kind === "dir") mkdirSync(t);
    });
    // Design note "The run owns the unit's name everywhere systemd looks, or touches nothing": an entry named for the unit
    // is refused before anything is stopped or written, so the planted entry is never written through.
    assert.equal(s.r.status, 1, kind);
    assert.equal(s.r.stderr, "sandboxd-install-failed installed\n", kind);
    assert.equal(readFileSync(victim, "utf8"), "victim\n", kind);
    assert.ok(!existsSync(path.join(s.dir, "seen-unit")), `${kind}: nothing loaded`);
    if (kind === "dir") assert.deepEqual(readdir(path.join(s.prefix, `${UNIT_REL}.tmp`)), [], `${kind}: the planted directory is left empty`);
    assert.deepEqual(readdir(path.join(s.prefix, path.dirname(UNIT_REL))), [path.basename(`${UNIT_REL}.tmp`)], kind);
  }
  const src = readFileSync(SCRIPT, "utf8").split("\n").filter((l) => !/^\s*#/.test(l));
  assert.ok(!src.some((l) => /\.tmp"/.test(l)), "no fixed `.tmp` path");
  assert.ok(src.some((l) => l.includes('UNIT_TMP="$(mktemp "$UNIT.XXXXXXXX"')), "unit temp by mktemp");
  assert.ok(src.some((l) => l.includes("install -T -m 0644")), "install -T");
  // Design note "An interim run loads nothing that names its build": the only lines naming the drop-in are the start-up readonly
  // check, its path and the refusal; nothing writes or removes it.
  assert.equal(src.filter((l) => l.includes("$DROPIN") || l.includes("DROPIN=")).length, 2, "the drop-in is only refused, never written or removed");
});

test("w3-b2a: a failure after the unit is loaded halts; nothing can have run from this install, so its build and tags are always released", { timeout: 120_000 }, () => {
  // Codex PR463-r1 (2): a halt whose reload failed is never proved, whatever the files and LoadState say.
  const s = setup({ SYSTEMCTL_FAIL: "daemon-reload" });
  failedHalt(s, "daemon-reload", "halt-unproven", "reload fails");
  const late = setup({ FAIL_LATE_RELOAD: "1" });
  assert.equal(late.r.status, 1, "the teardown's reload fails");
  assert.equal(late.r.stderr, "sandboxd-install-failed halt-unproven\n", "the teardown's reload fails");
  for (const [env, label] of [
    [{ ACTIVE_AFTER_RELOAD: "1" }, "a dependency starts the launcher at the teardown's reload"],
    [{ LOAD_STATE: "loaded" }, "the unit stays loaded"],
    [{ LOAD_STATE_RC: "1" }, "LoadState unanswered"],
  ]) {
    const t = setup(env);
    assert.equal(t.r.status, 1, label);
    assert.equal(t.r.stdout, "", label);
    assert.equal(t.r.stderr, "sandboxd-install-failed halt-unproven\n", label);
    assert.ok(!t.calls.some((c) => /^systemctl (start|enable|restart)/.test(c)), `${label}: nothing started`);
  }
  for (const t of [s, late]) {
    const b = buildId(t);
    assert.deepEqual(readdir(path.join(t.root, "builds")), [], `${b}: the build is released`);
    assert.ok(t.calls.some((c) => c.startsWith("docker rmi") && c.includes(`ghcr.io/devos/sandbox-agent:${b}`)), `${b}: its tags are released`);
  }
});

test("w3-b2a3 (Codex PR468-r2 (2), AT16b): a launcher running at the teardown's first stop proof is stopped and the stop proved; a stop that leaves it running is `halt-unproven`", { timeout: 120_000 }, () => {
  const s = setup({ ACTIVE_AT_LOAD: "1" });
  assert.equal(s.r.status, 0, `${s.r.stdout}${s.r.stderr}`);
  assert.match(s.r.stdout, /^sandboxd-install-staged /);
  assert.ok(s.calls.includes("systemctl stop devos-sandboxd"), "the running launcher is sent a stop");
  const stopAt = s.calls.indexOf("systemctl stop devos-sandboxd");
  assert.ok(s.calls.slice(stopAt + 1).includes("systemctl is-active devos-sandboxd"), "the stop is proved after it was sent");
  assert.ok(!existsSync(path.join(s.dir, "active")), "the launcher is down");
  nothingInstalled(s, "active at the load");
  const t = setup({ ACTIVE_AT_LOAD: "1", STICKY_STOP: "1" });
  assert.equal(t.r.status, 1, "a stop that exits 0 with the launcher still up");
  assert.equal(t.r.stdout, "", "sticky stop");
  assert.equal(t.r.stderr, "sandboxd-install-failed halt-unproven\n", "sticky stop");
  assert.ok(t.calls.includes("systemctl stop devos-sandboxd"), "sticky stop: a stop was sent");
  assert.ok(!t.calls.some((c) => /^systemctl (start|enable|restart)/.test(c)), "sticky stop: nothing started");
});

test("w3-b2a3 (Codex PR468-r2 (1)): an entry at the socket path fails `installed`, kept as it was; the run never removes the socket path, and one left after the teardown leaves the halt unproved", { timeout: 120_000 }, () => {
  const sock = (p) => path.join(p, "run/devos-sandbox/sandbox.sock");
  for (const [kind, label] of [["file", "a regular file"], ["link", "a link"], ["dangling", "a dangling link"]]) {
    let victim;
    const s = setup({}, (p) => {
      mkdirSync(path.dirname(sock(p)), { recursive: true });
      victim = path.join(p, "victim");
      writeFileSync(victim, "victim\n");
      if (kind === "file") writeFileSync(sock(p), "old\n");
      if (kind === "link") symlinkSync(victim, sock(p));
      if (kind === "dangling") symlinkSync("/nowhere", sock(p));
    });
    assert.equal(s.r.status, 1, label);
    assert.equal(s.r.stderr, "sandboxd-install-failed installed\n", label);
    assert.ok(!s.calls.some((c) => /^systemctl (stop|disable|daemon-reload|start|enable|restart)/.test(c)), `${label}: nothing stopped or changed`);
    assert.equal(readFileSync(victim, "utf8"), "victim\n", label);
    if (kind === "file") assert.equal(readFileSync(sock(s.prefix), "utf8"), "old\n", label);
    else assert.equal(readlinkSync(sock(s.prefix)), kind === "link" ? victim : "/nowhere", label);
  }
  // Codex PR468-r3 (1), design note "Everything systemd may remove for the unit is proved empty or absent before the
  // load": a RuntimeDirectory that holds any entry fails `installed`, kept as it was; a search that fails is not proof.
  const full = setup({}, (p) => { mkdirSync(path.dirname(sock(p)), { recursive: true }); writeFileSync(path.join(path.dirname(sock(p)), "other"), "keep\n"); });
  assert.equal(full.r.status, 1, "a RuntimeDirectory with another file");
  assert.equal(full.r.stderr, "sandboxd-install-failed installed\n", "a RuntimeDirectory with another file");
  assert.ok(!full.calls.some((c) => /^systemctl (stop|disable|daemon-reload|start|enable|restart)/.test(c)), "a RuntimeDirectory with another file: nothing stopped or loaded");
  assert.equal(readFileSync(path.join(path.dirname(sock(full.prefix)), "other"), "utf8"), "keep\n", "the other file is kept");
  const blind = setup({ FIND_TMP_FAILS: "1" }, (p) => mkdirSync(path.dirname(sock(p)), { recursive: true }));
  assert.equal(blind.r.stderr, "sandboxd-install-failed installed\n", "an empty RuntimeDirectory that cannot be searched");
  assert.ok(!blind.calls.some((c) => /^systemctl (stop|daemon-reload)/.test(c)), "unsearchable: nothing stopped or loaded");
  const empty = setup({}, (p) => mkdirSync(path.dirname(sock(p)), { recursive: true }));
  assert.equal(empty.r.status, 0, `an empty RuntimeDirectory holds nothing to lose: ${empty.r.stderr}`);
  assert.deepEqual(readdir(path.dirname(sock(empty.prefix))), [], "the empty RuntimeDirectory is kept, empty");
  // Pre-review of w3-b2a4 (low): a timer, socket or path unit named for the launcher activates it, so it fails `installed`.
  for (const kind of ["timer", "socket", "path"]) {
    const u = setup({}, (p) => { const d = path.join(p, "etc/systemd/system"); mkdirSync(d, { recursive: true }); writeFileSync(path.join(d, `devos-sandboxd.${kind}`), "[Unit]\n"); });
    assert.equal(u.r.stderr, "sandboxd-install-failed installed\n", `a devos-sandboxd.${kind}`);
    assert.ok(!u.calls.some((c) => /^systemctl (stop|daemon-reload)/.test(c)), `${kind}: nothing stopped or loaded`);
    assert.equal(readFileSync(path.join(u.prefix, `etc/systemd/system/devos-sandboxd.${kind}`), "utf8"), "[Unit]\n", `${kind}: kept`);
  }
  const late = setup({ SOCKET_AT_LOAD: "1" });
  assert.equal(late.r.status, 1, "an entry left at the socket path");
  assert.equal(late.r.stderr, "sandboxd-install-failed halt-unproven\n", "an entry left at the socket path");
  assert.equal(readFileSync(sock(late.prefix), "utf8"), "late\n", "the late entry is kept");
  const src = readFileSync(SCRIPT, "utf8").split("\n").filter((l) => !/^\s*#/.test(l));
  assert.ok(!src.some((l) => /\brm\b[^#]*\$SOCKET/.test(l)), "no rm of the socket path");
});

test("w3-b2a (decision B, AT16b): a RuntimeDirectory left with extended ACL entries, or not a real directory, fails after the stop and halts", { timeout: 120_000 }, () => {
  const acl = setup({ RUNDIR_ACL_OUT: "user:nobody:rwx\n" }, (prefix) => mkdirSync(path.join(prefix, "run/devos-sandbox")));
  failedHalt(acl, "run-dir-acl", "halted", "extended ACL");
  const link = setup({}, (prefix) => symlinkSync(path.join(prefix, "run"), path.join(prefix, "run/devos-sandbox")));
  failedHalt(link, "run-dir", "halted", "a link");
});

test("w3-b2a (pre-review, medium 1): a signal while the staged unit is loaded halts; the interim teardown clears HALT only after its proof", { timeout: 60_000 }, () => {
  const s = setup({ KILL_AT_RELOAD: "1" });
  failedHalt(s, "interrupted", "halted", "signal at the reload");
  nothingInstalled(s, "signal at the reload");
  const src = readFileSync(SCRIPT, "utf8").split("\n");
  // Codex PR464-r1 (4): HALT is cleared only after a proved teardown, or with the signals ignored on the way to `fail`.
  const i = src.indexOf("if unstage; then HALT=0; else trap '' INT TERM HUP; HALT=0; fail halt-unproven; fi");
  assert.ok(i > 1, "the interim teardown");
  const before = src.slice(0, i).filter((l) => l && !/^\s*#/.test(l)).pop();
  assert.notEqual(before, "HALT=0", "HALT is not cleared before the teardown");
});

test("w3-b2a (pre-review, low 5): a wants path the teardown cannot remove leaves the halt unproved", { timeout: 60_000 }, () => {
  const s = setup({ WANTS_STUCK: "1" });
  assert.equal(s.r.status, 1);
  assert.equal(s.r.stderr, "sandboxd-install-failed halt-unproven\n");
  // Nothing could have run from this install (no drop-in names it), so its build is released even here.
  assert.deepEqual(readdir(path.join(s.root, "builds")), []);
});

test("w3-b2a2 (Codex PR464-r1 (1), PR464-r2 (2)): a link that leads to the unit through any chain fails `installed`; the run never disables", { timeout: 120_000 }, () => {
  for (const [via, label] of [["opt/x", "through a link outside the unit paths"], ["opt/y", "through two outside links"]]) {
    const s = setup({}, (p) => {
      const d = path.join(p, "etc/systemd/system");
      mkdirSync(d, { recursive: true });
      mkdirSync(path.join(p, "opt"));
      symlinkSync("/etc/systemd/system/devos-sandboxd.service", path.join(p, "opt/x"));
      symlinkSync(path.join(p, "opt/x"), path.join(p, "opt/y"));
      symlinkSync(path.join(p, via), path.join(d, "sandbox-alias.service"));
    });
    assert.equal(s.r.status, 1, `${label}: ${s.r.stdout}${s.r.stderr}`);
    assert.equal(s.r.stderr, "sandboxd-install-failed installed\n", label);
    assert.ok(!s.calls.some((c) => /^systemctl (stop|disable|daemon-reload|start|enable|restart)/.test(c)), `${label}: nothing stopped or changed`);
    assert.equal(readlinkSync(path.join(s.prefix, "etc/systemd/system/sandbox-alias.service")), path.join(s.prefix, via), label);
    assert.equal(readlinkSync(path.join(s.prefix, "opt/x")), "/etc/systemd/system/devos-sandboxd.service", label);
    assert.ok(!existsSync(path.join(s.dir, "seen-unit")), `${label}: nothing staged`);
  }
  // A link in a unit path that leads elsewhere is not the unit's: a good run stages beside it and leaves it.
  const ok = setup({}, (p) => { const d = path.join(p, "etc/systemd/system"); mkdirSync(d, { recursive: true }); symlinkSync("/dev/null", path.join(d, "other.service")); });
  assert.equal(ok.r.status, 0, `${ok.r.stdout}${ok.r.stderr}`);
  assert.equal(readlinkSync(path.join(ok.prefix, "etc/systemd/system/other.service")), "/dev/null");
  assert.ok(!ok.calls.some((c) => /^systemctl (disable|enable)/.test(c)), "no disable or enable");
  assert.ok(!readFileSync(SCRIPT, "utf8").split("\n").some((l) => !/^\s*#/.test(l) && /\bdisable\b/.test(l)), "no line disables");
});

test("w3-b2a2 (Codex PR464-r2 (1)): the halt is unproved when the temp-file search itself fails", { timeout: 60_000 }, () => {
  const s = setup({ MKTEMP_KILLED: "1", FIND_TMP_FAILS: "1" });
  failedHalt(s, "unit", "halt-unproven", "temp search fails");
  const src = readFileSync(SCRIPT, "utf8");
  assert.ok(src.includes(`r="$(timeout --kill-after=10 30 find -H "\${UNIT%/*}" -mindepth 1 -maxdepth 1 -name 'devos-sandboxd.service.????????' -print -quit 2>/dev/null)" || return 1`), "the search's own status is checked");
});

test("w3-b2a2 (Codex PR464-r1 (3)): a unit `mktemp` killed before it printed its name fails `unit` and its file is still removed; the halt is proved", { timeout: 60_000 }, () => {
  const s = setup({ MKTEMP_KILLED: "1" });
  failedHalt(s, "unit", "halted", "mktemp killed");
  nothingInstalled(s, "mktemp killed");
  assert.deepEqual(readdir(path.join(s.prefix, path.dirname(UNIT_REL))), [], "no temp file left");
});

test("w3-b2a2 (Codex PR464-r1 (4)): a signal during the normal teardown is not lost: the teardown is proved, then the run fails `interrupted`", { timeout: 60_000 }, () => {
  const s = setup({ KILL_AT_TEARDOWN: "1" });
  failedHalt(s, "interrupted", "halted", "signal at the teardown");
  nothingInstalled(s, "signal at the teardown");
  assert.ok(existsSync(path.join(s.dir, "killed")), "the signal came during the teardown");
  assert.ok(!sys(s).includes("systemctl stop devos-sandboxd"), "no stop sent to a unit proved down");
});

test("w3-b2a2 (pre-review of the PR464-r2 fix, lows): a linked unit directory still has its temp file swept and proved; an entry inside a linked `.wants` directory fails `installed`", { timeout: 120_000 }, () => {
  const s = setup({ MKTEMP_KILLED: "1" }, (p) => { mkdirSync(path.join(p, "etc/systemd/real"), { recursive: true }); symlinkSync("real", path.join(p, "etc/systemd/system")); });
  failedHalt(s, "unit", "halted", "linked unit directory");
  assert.deepEqual(readdir(path.join(s.prefix, "etc/systemd/real")), [], "no temp file left behind the link");
  const w = setup({}, (p) => {
    const out = path.join(p, "opt/wants");
    mkdirSync(out, { recursive: true });
    symlinkSync("/x", path.join(out, "devos-sandboxd.service"));
    mkdirSync(path.join(p, "etc/systemd/system"), { recursive: true });
    symlinkSync(out, path.join(p, "etc/systemd/system/default.target.wants"));
  });
  assert.equal(w.r.status, 1, `${w.r.stdout}${w.r.stderr}`);
  assert.equal(w.r.stderr, "sandboxd-install-failed installed\n");
  assert.equal(readlinkSync(path.join(w.prefix, "opt/wants/devos-sandboxd.service")), "/x");
  assert.ok(!w.calls.some((c) => /^systemctl (stop|disable|daemon-reload|start|enable|restart)/.test(c)), "nothing stopped or changed");
});

test("w3-b2a2 (re-review of the pre-review fix, low): a link whose own target names the unit fails `installed` even when it resolves to another existing file", { timeout: 60_000 }, () => {
  const s = setup({}, (p) => {
    mkdirSync(path.join(p, "etc/systemd/system"), { recursive: true });
    mkdirSync(path.join(p, "etc/systemd/o"));
    symlinkSync("/dev/null", path.join(p, "etc/systemd/o/devos-sandboxd.service"));
    symlinkSync("../o/devos-sandboxd.service", path.join(p, "etc/systemd/system/a.service"));
  });
  assert.equal(s.r.status, 1, `${s.r.stdout}${s.r.stderr}`);
  assert.equal(s.r.stderr, "sandboxd-install-failed installed\n");
  assert.equal(readlinkSync(path.join(s.prefix, "etc/systemd/system/a.service")), "../o/devos-sandboxd.service");
});

// Codex PR464-r3 (1), design note "The unit paths are systemd's own answer" (w3-b2a3): the paths searched are the running
// manager's own (`show -p UnitPath`), never a list in the script; and after the load, systemd's own view of the unit must be
// this run's file alone.
test("w3-b2a3 (Codex PR464-r3 (1)): an entry named for the unit in a unit path the manager adds (SYSTEMD_UNIT_PATH) fails `installed`; an unproved UnitPath answer fails `installed` too", { timeout: 120_000 }, () => {
  // EXTRA_UNIT_PATH names a directory under the case's own prefix, added to the manager's answer.
  for (const [rel, seed, label] of [
    ["opt/units", (d) => writeFileSync(path.join(d, "devos-sandboxd.service"), "extra\n"), "a unit file in an extra unit path"],
    ["opt/units", (d) => { mkdirSync(path.join(d, "devos-sandboxd.service.d")); writeFileSync(path.join(d, "devos-sandboxd.service.d/x.conf"), "[Service]\nExecStart=\nExecStart=/bin/true\n"); }, "an override in an extra unit path"],
    ["opt/units", (d) => { mkdirSync(path.join(d, "x.target.wants")); symlinkSync("/x", path.join(d, "x.target.wants/devos-sandboxd.service")); }, "a dependency link in an extra unit path"],
  ]) {
    const s = setup({ EXTRA_UNIT_PATH: rel }, (p) => { const d = path.join(p, rel); mkdirSync(d, { recursive: true }); seed(d); });
    assert.equal(s.r.status, 1, label);
    assert.equal(s.r.stderr, "sandboxd-install-failed installed\n", label);
    assert.ok(!s.calls.some((c) => /^systemctl (stop|disable|daemon-reload|start|enable|restart)/.test(c)), `${label}: nothing stopped or changed`);
    assert.ok(!existsSync(path.join(s.dir, "seen-unit")), `${label}: nothing staged`);
    assert.ok(filesUnder(path.join(s.prefix, rel)).length > 0, `${label}: left as it was`);
  }
  for (const [env, label] of [
    [{ UNIT_PATH_RC: "1" }, "UnitPath unanswered"],
    [{ UNIT_PATH_RC: "124" }, "UnitPath timed out"],
    [{ UNIT_PATH: "" }, "UnitPath empty"],
    [{ UNIT_PATH: "relative/system" }, "a relative unit path"],
    // Pre-review of w3-b2a3 (low 2): an answer with a line break or tab is refused before it is split.
    [{ UNIT_PATH: "/nonexistent-devos-a\n/nonexistent-devos-b" }, "a UnitPath answer with a line break"],
    [{ UNIT_PATH: "/nonexistent-devos-a\t/nonexistent-devos-b" }, "a UnitPath answer with a tab"],
  ]) {
    const s = setup(env);
    assert.equal(s.r.status, 1, label);
    assert.equal(s.r.stderr, "sandboxd-install-failed installed\n", label);
    assert.ok(!s.calls.some((c) => /^systemctl (stop|disable|daemon-reload|start|enable|restart)/.test(c)), `${label}: nothing stopped or changed`);
    assert.ok(!existsSync(path.join(s.dir, "seen-unit")), `${label}: nothing staged`);
  }
});

test("w3-b2a3 (Codex PR464-r3): after the load, a unit systemd reads from elsewhere, with a drop-in, or under another name fails `unit-foreign` and halts with nothing left", { timeout: 120_000 }, () => {
  for (const [env, label] of [
    [{ FRAGMENT: "/usr/lib/systemd/system/devos-sandboxd.service" }, "another fragment"],
    [{ FRAGMENT_RC: "1" }, "FragmentPath unanswered"],
    [{ DROPIN_PATHS: "/etc/systemd/system/service.d/x.conf" }, "a merged drop-in"],
    [{ NAMES: "devos-sandboxd.service sandbox-alias.service" }, "an alias name"],
    // Pre-review of w3-b2a3 (low 1): each read counts only with its own status, even when its words look right.
    [{ DROPIN_PATHS_RC: "1" }, "DropInPaths unanswered"],
    [{ NAMES_RC: "124" }, "Names timed out"],
  ]) {
    const s = setup(env);
    failedHalt(s, "unit-foreign", "halted", label);
    assert.ok(existsSync(path.join(s.dir, "seen-unit")), `${label}: the unit was loaded`);
    nothingInstalled(s, label);
  }
});

test("w3-b2a3 (Codex PR468-r1 (1)): a file named like the unit's temp file in the unit's own directory fails `installed` and is kept, even when the manager's unit paths leave that directory out", { timeout: 60_000 }, () => {
  const s = setup({ UNIT_PATH: "/nonexistent-devos-a" }, (p) => { const d = path.join(p, path.dirname(UNIT_REL)); mkdirSync(d, { recursive: true }); writeFileSync(path.join(d, "devos-sandboxd.service.ABCDEFGH"), "not this run's\n"); });
  assert.equal(s.r.status, 1);
  assert.equal(s.r.stderr, "sandboxd-install-failed installed\n");
  assert.ok(!s.calls.some((c) => /^systemctl (stop|disable|daemon-reload|start|enable|restart)/.test(c)), "nothing stopped or changed");
  assert.equal(readFileSync(path.join(s.prefix, path.dirname(UNIT_REL), "devos-sandboxd.service.ABCDEFGH"), "utf8"), "not this run's\n");
});

test("w3-b2a4 (Codex PR470-r1 (1), AT16s): the unit is published exclusively, and only the unit this run published is removed", { timeout: 120_000 }, () => {
  const unit = (p) => path.join(p, UNIT_REL);
  // A unit another process installs after the pre-stop check is never overwritten: the publish fails `installed`, the halt
  // leaves the unit as it is and so cannot prove itself.
  const s = setup({ UNIT_AT_ACL: "1" });
  assert.equal(s.r.status, 1, `${s.r.stdout}${s.r.stderr}`);
  assert.equal(s.r.stderr, "sandboxd-install-failed installed\nsandboxd-install-halt-unproven\n");
  assert.equal(readFileSync(unit(s.prefix), "utf8"), "foreign\n", "the other process's unit is kept");
  assert.equal(s.calls.filter((c) => c === "systemctl daemon-reload").length, 1, "only the halt's own reload: nothing of this run was loaded");
  assert.ok(!s.calls.some((c) => /^systemctl (start|enable|restart|disable)/.test(c)), "nothing started or disabled");
  assert.deepEqual(readdir(path.dirname(unit(s.prefix))), ["devos-sandboxd.service"], "this run's temp file is gone");
  // A halt before the publish (a failed post-stop ACL check) leaves a unit that appeared since alone.
  const t = setup({ UNIT_AT_ACL: "s", RUNDIR_ACL_OUT: "user:nobody:rwx\n" }, (p) => mkdirSync(path.join(p, "run/devos-sandbox"), { recursive: true }));
  assert.equal(t.r.status, 1);
  assert.equal(t.r.stderr, "sandboxd-install-failed run-dir-acl\nsandboxd-install-halt-unproven\n");
  assert.equal(readFileSync(unit(t.prefix), "utf8"), "foreign\n", "a halt before the publish removes no unit");
  // A wants link that appears after the pre-stop check is never removed: the run fails `installed` and keeps it.
  const w = setup({ WANTS_AT_ACL: "1" });
  assert.equal(w.r.status, 1);
  assert.equal(w.r.stderr, "sandboxd-install-failed installed\nsandboxd-install-halt-unproven\n");
  assert.equal(readlinkSync(path.join(w.prefix, "etc/systemd/system/multi-user.target.wants/devos-sandboxd.service")), "/elsewhere");
  assert.ok(!existsSync(unit(w.prefix)), "no unit was published");
  // A file that replaced this run's unit after the publish is not this run's (another inode): the teardown leaves it.
  const x = setup({ UNIT_SWAP_AT_LOAD: "1" });
  assert.equal(x.r.status, 1);
  assert.equal(x.r.stdout, "");
  assert.equal(x.r.stderr, "sandboxd-install-failed halt-unproven\n");
  assert.equal(readFileSync(unit(x.prefix), "utf8"), "foreign\n", "the replacing file is kept");
  // The normal run publishes by a hard link and removes the unit it published.
  const ok = setup({});
  assert.equal(ok.r.status, 0, `${ok.r.stdout}${ok.r.stderr}`);
  nothingInstalled(ok, "normal run");
  const src = readFileSync(SCRIPT, "utf8").split("\n").filter((l) => !/^\s*#/.test(l));
  assert.ok(!src.some((l) => /\bmv\b/.test(l)), "no rename onto the unit path");
  assert.ok(src.some((l) => l.includes('ln -T -- "$UNIT_TMP" "$UNIT"')), "published by an exclusive link");
  assert.ok(!src.some((l) => /rm -f "\$WANTS"/.test(l)), "the wants link is never removed");
  assert.equal(src.filter((l) => /rm -f "\$UNIT"/.test(l)).length, 1, "one removal of the unit path, guarded");
});

test("w3-b2a4 (Codex PR470-r2, AT16s): the teardown acts only on what this run made, proved at the moment it acts", { timeout: 120_000 }, () => {
  // (1) Another installation's unit and running launcher appear before the publish: the run never stops it.
  const s = setup({ UNIT_AT_ACL: "1", ACTIVE_AT_ACL: "1" });
  assert.equal(s.r.status, 1, `${s.r.stdout}${s.r.stderr}`);
  assert.equal(s.r.stderr, "sandboxd-install-failed installed\nsandboxd-install-halt-unproven\n");
  assert.ok(!s.calls.includes("systemctl stop devos-sandboxd"), "no stop is sent to a launcher this run did not publish");
  assert.ok(existsSync(path.join(s.dir, "active")), "the other installation's launcher still runs");
  assert.equal(readFileSync(path.join(s.prefix, UNIT_REL), "utf8"), "foreign\n");
  // (2) A temp-named file that appears before this run's `mktemp` is never swept.
  const t = setup({ TMP_AT_ACL: "1", WANTS_AT_ACL: "1" });
  assert.equal(t.r.stderr, "sandboxd-install-failed installed\nsandboxd-install-halt-unproven\n");
  assert.equal(readFileSync(path.join(t.prefix, `${UNIT_REL}.ABCDEFGH`), "utf8"), "other\n", "the other temp-named file is kept");
  // (3) A file that appears in the RuntimeDirectory after the pre-stop check is refused before the load and kept.
  const r = setup({ RUNDIR_AT_ACL: "1" });
  assert.equal(r.r.status, 1);
  assert.equal(r.r.stdout, "");
  assert.equal(r.r.stderr, "sandboxd-install-failed installed\nsandboxd-install-halt-unproven\n");
  assert.equal(readFileSync(path.join(r.prefix, "run/devos-sandbox/other"), "utf8"), "other\n", "kept");
  assert.equal(r.calls.filter((c) => c === "systemctl daemon-reload").length, 1, "only the halt's reload: the staged unit was never loaded");
  assert.ok(!existsSync(path.join(r.prefix, UNIT_REL)), "this run's own unit is removed");
});

test("w3-b2a4 (pre-review of the PR470-r2 fix): a launcher systemd holds from another unit path is never stopped; a temp-named file made after this run's `mktemp` is never swept", { timeout: 120_000 }, () => {
  // Another installation loads and starts the unit from a higher-ranked path before the publish: refused before the link.
  const s = setup({ ACTIVE_AT_ACL: "1", FRAGMENT: "/run/systemd/system/devos-sandboxd.service" });
  assert.equal(s.r.stderr, "sandboxd-install-failed installed\nsandboxd-install-halt-unproven\n");
  assert.ok(!s.calls.includes("systemctl stop devos-sandboxd"), "no stop before the publish");
  assert.ok(existsSync(path.join(s.dir, "active")), "the other launcher still runs");
  assert.ok(!existsSync(path.join(s.prefix, UNIT_REL)), "nothing published");
  // The same, started at the load: systemd's fragment is not this run's file, so the teardown only reads it.
  const t = setup({ ACTIVE_AT_LOAD: "1", FRAGMENT: "/run/systemd/system/devos-sandboxd.service" });
  assert.equal(t.r.stderr, "sandboxd-install-failed unit-foreign\nsandboxd-install-halt-unproven\n");
  assert.ok(!t.calls.includes("systemctl stop devos-sandboxd"), "no stop of a launcher from another fragment");
  assert.ok(existsSync(path.join(t.dir, "active")), "the other launcher still runs");
  // A temp-named file made after this run's `mktemp` (its name known) is kept, and the halt is not proved.
  const u = setup({ TMP_AT_LOAD: "1" });
  assert.equal(u.r.stderr, "sandboxd-install-failed halt-unproven\n");
  assert.equal(readFileSync(path.join(u.prefix, `${UNIT_REL}.ABCDEFGH`), "utf8"), "other\n", "kept");
});
