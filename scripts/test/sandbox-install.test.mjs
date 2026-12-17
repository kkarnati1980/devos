// M3.1 c2-b-ii-a-1b-i-s (docs/modules/M3.1.md, decisions A–D, AT16s): scripts/server/install-sandboxd.sh, the staging half
// of the installer, against a recording fake `docker` and `getfacl` under a temporary prefix. The fake `docker cp` copies the
// real node binary and the real built package, so the catalogue step runs the package's own readCatalogue. The stop, the
// unit, the swap, the start and the halt (AT16, AT16b) are c2-b-ii-a-1b-i-t's.
import { test as nodeTest, after } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { realpathSync, mkdtempSync, writeFileSync, readFileSync, chmodSync, existsSync, mkdirSync, renameSync, rmSync, symlinkSync, readlinkSync, statSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

// This suite runs in three parts side by side, because most of its time is waiting for stalls it makes on purpose, one after
// another (about 10 minutes on CI). This file is part 0; sandbox-install-1 and -2 import it with their own number. Every case
// belongs to exactly one part. **All of them: `node --test "scripts/test/sandbox-install*.test.mjs"`**, never this file alone.
const PARTS = 3;
const PART = globalThis.SANDBOX_INSTALL_PART ?? 0;
let cases = 0;
const test = (...args) => { if (cases++ % PARTS === PART) nodeTest(...args); };
nodeTest(`the installer suite's parts are all there (this is part ${PART} of 0 to ${PARTS - 1})`, () => {
  assert.ok(Number.isInteger(PART) && PART >= 0 && PART < PARTS);
  const dir = path.join(REPO, "scripts/test");
  for (let n = 1; n < PARTS; n++) {
    const code = readFileSync(path.join(dir, `sandbox-install-${n}.test.mjs`), "utf8").split("\n").filter((l) => l && !l.startsWith("//"));
    assert.deepEqual(code, [`globalThis.SANDBOX_INSTALL_PART = ${n};`, 'await import("./sandbox-install.test.mjs");']);
  }
  assert.ok(cases >= PARTS, "every part has cases");
});
const SCRIPT = path.join(REPO, "scripts/server/install-sandboxd.sh");
const PKG = path.join(REPO, "packages/sandbox");
const AGENT = "ghcr.io/devos/sandbox-agent@sha256:" + "a".repeat(64);
const EGRESS = "ghcr.io/devos/sandbox-egress@sha256:" + "b".repeat(64);
const REAL_MKDIR = spawnSync("sh", ["-c", "command -v mkdir"], { encoding: "utf8" }).stdout.trim();
const REAL_RM = spawnSync("sh", ["-c", "command -v rm"], { encoding: "utf8" }).stdout.trim();
const REAL_SLEEP = spawnSync("sh", ["-c", "command -v sleep"], { encoding: "utf8" }).stdout.trim();
const REAL_FIND = spawnSync("sh", ["-c", "command -v find"], { encoding: "utf8" }).stdout.trim();
const REAL_REALPATH = spawnSync("sh", ["-c", "command -v realpath"], { encoding: "utf8" }).stdout.trim();
const REAL_DIRNAME = spawnSync("sh", ["-c", "command -v dirname"], { encoding: "utf8" }).stdout.trim();
const REAL_STAT = spawnSync("sh", ["-c", "command -v stat"], { encoding: "utf8" }).stdout.trim();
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
# AT16x: the restart sweep's calls (its driver gives \`docker\` a clean environment, so the state is in files). \`orphans\`
# holds one line per labelled object, "<container|network> <id>"; \`stuck\` names ids whose removal fails.
orphans() { [ ! -f "${dir}/orphans" ] || sed -n "s/^$1 //p" "${dir}/orphans"; }
reap() { grep -qsxF "$1" "${dir}/stuck" && exit 1; sed -i "/ $1\$/d" "${dir}/orphans"; exit 0; }
case "$*" in
  "ps -a -q --no-trunc --filter label="*) orphans container; exit 0 ;;
  "network ls -q --no-trunc --filter label="*) orphans network; exit 0 ;;
  "inspect --type container --format "*|"network inspect --format "*) for id in "$@"; do :; done; echo "$id 11111111-1111-4111-8111-111111111111 \\"2026-12-01T00:00:00Z\\""; exit 0 ;;
esac
if [ -f "${dir}/orphans" ]; then for id in "$@"; do :; done; case "$*" in "rm -f $id"|"network rm -f $id") grep -qF " $id" "${dir}/orphans" && reap "$id" ;; esac; fi
# AT16o: \`images\` and \`extracts\` (files) are what Docker lists, one name per line, until a removal takes a name out;
# \`stuck\` names those whose removal fails. FAIL_LS: the two listings fail.
case "$*" in
  "image ls --format {{.Repository}}:{{.Tag}}") [ -n "$FAIL_LS" ] && exit 1; [ ! -f "${dir}/images" ] || cat "${dir}/images"; exit 0 ;;
  "ps -a --format {{.Names}}") [ -n "$FAIL_LS" ] && exit 1; [ ! -f "${dir}/extracts" ] || cat "${dir}/extracts"; exit 0 ;;
esac
for id in "$@"; do :; done
for f in images extracts; do if [ -f "${dir}/$f" ] && grep -qxF -- "$id" "${dir}/$f"; then case "$*" in "rmi $id"|"rm -f $id") grep -qsxF -- "$id" "${dir}/stuck" && exit 1; grep -vxF -- "$id" "${dir}/$f" > "${dir}/$f.new"; mv "${dir}/$f.new" "${dir}/$f"; exit 0 ;; esac; fi; done
# FAIL_RMI: \`rmi\` fails (a daemon outage at cleanup, Codex PR431-r1 (1)).
[ "$1" = rmi ] && [ -n "$FAIL_RMI" ] && exit 1
# FAIL_RMI_TAGS: only the \`rmi\` that names the agent tag fails (the release after a halt, Codex PR481-r1 (3)).
if [ "$1" = rmi ] && [ -n "$FAIL_RMI_TAGS" ]; then case "$*" in *sandbox-agent*) exit 1 ;; esac; fi
# TERM_AT_RMI: the first \`rmi\` of the build tag alone sends TERM to the installer, then does what the value says (\`keep\`:
# fails and removes nothing; \`gone\`: removes the tag). FAIL_RMI_BUILD: every later \`rmi\` of the build tag alone fails.
if [ "$1" = rmi ] && [ "$#" = 2 ]; then case "$2" in devos-sandboxd-build:*)
  if [ -n "$TERM_AT_RMI" ] && [ ! -e "${dir}/rmi-cut" ]; then
    : > "${dir}/rmi-cut"; c=$(cut -d' ' -f4 /proc/$PPID/stat); i=$(cut -d' ' -f4 /proc/$c/stat); kill -TERM "$i"; sleep 1
    [ "$TERM_AT_RMI" = keep ] && exit 1
  elif [ -n "$FAIL_RMI_BUILD" ]; then exit 1; fi ;;
esac; fi
# \`image ls -q --filter reference=<tag>\`: one id for a tag that was built and not removed, else nothing, exit 0. FAIL_LS fails it.
if [ "$1 $2 $3 $4" = "image ls -q --filter" ]; then
  [ -n "$FAIL_LS" ] && exit 1
  t="\${5#reference=}"; grep -q "^docker build .* -t $t " "${log}" && ! grep -qxF "$t" "${dir}/rmi.gone" 2>/dev/null && echo 0123456789ab
  exit 0
fi
# Like Docker, \`rmi\` of a tag already removed exits 1 (it still removes the others; pre-review of the PR481-r1 fix).
if [ "$1" = rmi ]; then shift; rc=0; for t in "$@"; do if grep -qxF "$t" "${dir}/rmi.gone" 2>/dev/null; then rc=1; else echo "$t" >> "${dir}/rmi.gone"; fi; done; exit $rc; fi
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
  writeFileSync(path.join(bin, "getfacl"), `#!/bin/sh\necho "getfacl $*" >> "${log}"\n[ -n "$ACL_RC" ] && exit "$ACL_RC"\nprintf '%s' "$ACL_OUT"\n`);
  // A fake systemctl and a fake busctl that only log and fail: the staging half never calls either (design note "The
  // interim run asks systemd nothing", w3-b2a6 round 3; every case checks the log has none).
  writeFileSync(path.join(bin, "systemctl"), `#!/bin/sh\necho "systemctl $*" >> "${log}"\nexit 1\n`);
  writeFileSync(path.join(bin, "busctl"), `#!/bin/sh\necho "busctl $*" >> "${log}"\nexit 1\n`);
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
  // KILL_AT_RM (Codex PR442-r3): every `rm` of a build directory first sends SIGTERM to its own parent and to every
  // ancestor up to the installer (w3-b2b-1a-i-b: `timeout`, the release's reporter coproc and the installer's EXIT trap
  // shell; in the staging run, the installer), a process-group signal reaching all of them, and to itself, then runs the
  // real rm. An `rm` run with the signal ignored survives it; one run with the signal at its default dies before removing
  // anything.
  // w3-b2b-1a-i-b (AT16w-1a-i-b): FD_LOG records the descriptors of the build-directory removal (`<log>.rm`), of its parent
  // `timeout` (`<log>.timeout`) and of the reporter coproc (`<log>.reporter`), and the installer's fd 8 target (`caller`),
  // each listed by \`ls\` in a child shell that makes the redirection itself, so no descriptor of the fake's own is among
  // them (Codex PR492-r1 (4)); SLOW_RM makes it take 2 s; FAIL_RM_BUILD makes it fail; KEEP_RM_BUILD (Codex PR491-r1 (1))
  // exits 0 but leaves the directory; RM_HANG (a file) makes it never end (it writes its pid there and becomes a \`sleep\`
  // that keeps every descriptor the removal had); RM_HANG_CLOSED does the same with its stdout closed first (Codex
  // PR492-r1 (1)); RM_HANG_TERM (Codex PR495-r2 (1)) first sends TERM to its parent \`timeout\`, then does the same with
  // TERM still ignored.
  writeFileSync(
    path.join(bin, "rm"),
    `#!/bin/sh
up() { cut -d' ' -f4 "/proc/$1/stat"; }
case "$*" in *"/builds/i-"*)
  if [ -n "$FD_LOG" ]; then
    # Codex PR499-r3: \`timeout\`'s parent is the removal coproc, whose parent is the reporter.
    t=$PPID; w=$(up "$(up "$t")"); i=$(up "$w")
    sh -c 'ls -l "/proc/$1/fd/" > "$2"' fds $$ "$FD_LOG.rm"
    sh -c 'ls -l "/proc/$1/fd/" > "$2"' fds "$t" "$FD_LOG.timeout"
    sh -c 'ls -l "/proc/$1/fd/" > "$2"' fds "$w" "$FD_LOG.reporter"
    printf '%s\\n' "$(tr '\\0' ' ' < /proc/$t/cmdline)" > "$FD_LOG.argv"
    printf '%s\\n' "$(readlink /proc/$i/fd/8)" > "$FD_LOG.caller"
  fi
  [ -n "$SLOW_RM" ] && ${REAL_SLEEP} 2
  [ -n "$RM_HANG" ] && { echo $$ > "$RM_HANG"; exec ${REAL_SLEEP} 600; }
  [ -n "$RM_HANG_CLOSED" ] && { echo $$ > "$RM_HANG_CLOSED"; exec ${REAL_SLEEP} 600 >&-; }
  [ -n "$RM_HANG_TERM" ] && { echo $$ > "$RM_HANG_TERM"; kill -TERM "$PPID"; exec ${REAL_SLEEP} 600; }
  [ -n "$FAIL_RM_BUILD" ] && exit 1
  [ -n "$KEEP_RM_BUILD" ] && exit 0
  [ -n "$RM_THEN_FAIL" ] && { ${REAL_RM} "$@"; exit 1; }
  if [ -n "$KILL_AT_RM" ]; then
    p=$PPID
    while [ "$p" -gt 1 ]; do
      # Codex PR495-r3: a group signal never reaches \`timeout\` (it leads its own group), so the walk passes it unsignalled.
      case "$(tr '\\0' ' ' < /proc/$p/cmdline)" in timeout*) ;; *install-sandboxd.sh*) kill -TERM "$p" 2>/dev/null ;; *) break ;; esac
      p=$(up "$p")
    done
    kill -TERM $$
  fi
  ;;
esac
exec ${REAL_RM} "$@"
`,
  );
  // A find that, with FAIL_FIND (Codex PR495-r2 (2)), fails the release's listing of \`builds\` with nothing printed, as a
  // lookup error (EIO) would; FAIL_FIND_LATE (pre-review low 1) prints the parent's line first and then fails, as a readdir
  // error after the start point would; every other call is the real find.
  writeFileSync(path.join(bin, "find"), `#!/bin/sh\ncase "$*" in "-P "*/builds" -maxdepth 1 -print") [ -n "$FAIL_FIND" ] && exit 1; [ -n "$FAIL_FIND_LATE" ] && { printf '%s\\n' "$2"; exit 1; }; [ -n "$FIND_HOLD" ] && { printf '%s\\n' "$2"; setsid ${REAL_SLEEP} 30 & exec ${REAL_SLEEP} 30; } ;; esac\nexec ${REAL_FIND} "$@"\n`);
  for (const f of ["docker", "getfacl", "systemctl", "busctl", "mkdir", "realpath", "dirname", "rm", "find"]) chmodSync(path.join(bin, f), 0o755);
  pre(prefix);
  // Codex PR428-r1 (3)/(4): every installer run has its own time limit, under the test's, and a run that hits it fails its
  // case by name (node:test's own limit cannot interrupt a synchronous body, so this one is the real bound).
  // STDOUT=full (Codex PR444-r1): stdout is a pipe whose reader stays open but never reads, filled before the installer runs.
  // ENV_AT_EXEC (pre-review of #447, low 3): variables given only to the installer's own shell (the harness's wrapper shell
  // must not trace its own commands onto a full pipe): `NAME=value ...`.
  // ARGS (w3-b2b-1): the installer's arguments (`["--install"]` for the installing run); none is the staging run. Codex
  // PR488-r3 (low): the full-pipe wrappers pass them on too (`"$@"`).
  // LIMIT_MS (w3-b2b-1a-i-b): a longer limit for the one case whose release waits out its own 68 s deadline (60 s before Codex PR499-r3).
  const { STDOUT, ENV_AT_EXEC, ARGS = [], LIMIT_MS = SPAWN_LIMIT_MS, ...rest } = env;
  // STDOUT=full-stderr: the same for stderr (and so for fd 8, which the installer duplicates from it).
  const wrap =
    STDOUT === "full"
      ? 'exec 1> >(exec sleep 30 >/dev/null 2>&1); head -c 300000 /dev/zero 2>/dev/null & sleep 1; exec bash "$0" "$@"'
      : STDOUT === "full-stderr"
        ? 'exec 2> >(exec sleep 30 >/dev/null 2>&1); head -c 300000 /dev/zero >&2 2>/dev/null & sleep 1; exec bash "$0" "$@"'
        : null;
  const execWrap = ENV_AT_EXEC && wrap ? wrap.replace('exec bash "$0"', `exec env ${ENV_AT_EXEC} bash "$0"`) : wrap;
  const r = spawnSync(REAL_BASH, execWrap ? ["-c", execWrap, SCRIPT, ...ARGS] : [SCRIPT, ...ARGS], {
    encoding: "utf8",
    timeout: LIMIT_MS,
    killSignal: "SIGKILL",
    env: { PATH: `${bin}:${process.env.PATH}`, SANDBOXD_PREFIX: prefix, DOCKER: path.join(bin, "docker"), GETFACL: path.join(bin, "getfacl"), ...rest },
  });
  if (r.error) throw new Error(`installer run did not finish within ${LIMIT_MS} ms (${r.error.code ?? r.error.message}): ${JSON.stringify(env)}`);
  const calls = existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
  const envs = existsSync(`${log}.env`) ? readFileSync(`${log}.env`, "utf8").trim().split("\n") : [];
  return { r, calls, envs, dir, prefix, root: path.join(prefix, "root/.devos/sandbox") };
}

/** M3.1 w3-b2a6 (design note "The interim run asks systemd nothing"): every systemctl or busctl call (AT16s: none). */
const changes = (s) => s.calls.filter((c) => c.startsWith("systemctl") || c.startsWith("busctl"));
/** Every entry under the install root (staging directories included: none may be left). */
function readdir(dir) {
  return existsSync(dir) ? spawnSync("ls", ["-A", dir], { encoding: "utf8" }).stdout.trim().split("\n").filter(Boolean) : [];
}
/** Nothing outside the install's own lock and root was made under the prefix: no unit, no socket directory, no `current`
 * link, and no build directory left (c2-b-ii-a-1b-i-v: at most the empty `builds` directory). */
function nothingInstalled(s, label) {
  assert.deepEqual(changes(s), [], `${label}: no systemctl or busctl call`);
  assert.ok(["", "builds"].includes(readdir(s.root).join(",")), `${label}: ${readdir(s.root)}`);
  assert.deepEqual(readdir(path.join(s.root, "builds")), [], label);
  assert.ok(!existsSync(path.join(s.prefix, "etc")), label);
  assert.deepEqual(readdir(path.join(s.prefix, "run")), [], label);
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
  assert.equal(calls.at(-1), `docker rmi devos-sandboxd-build:${build} ghcr.io/devos/sandbox-agent:${build} ghcr.io/devos/sandbox-egress:${build}`);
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
    assert.equal(rmi.length, 1, label);
    assert.ok(!rmi[0].includes(OLD), label);
    assert.match(rmi[0], /^docker rmi devos-sandboxd-build:i-[0-9]{14}-[0-9a-f]{8} ghcr\.io\/devos\/sandbox-agent:i-[0-9]{14}-[0-9a-f]{8} ghcr\.io\/devos\/sandbox-egress:i-[0-9]{14}-[0-9a-f]{8}$/, label);
    // The installed files and the build record are untouched.
    assert.equal(readFileSync(path.join(s.root, "node"), "utf8"), "old-node", label);
    assert.equal(readFileSync(path.join(s.root, "catalogue.json"), "utf8"), "old-catalogue", label);
    assert.equal(readFileSync(path.join(s.root, "installed-build"), "utf8"), `${OLD}\n`, label);
    assert.deepEqual(readdir(s.root), ["app", "builds", "catalogue.json", "installed-build", "node"], label);
    assert.deepEqual(readdir(path.join(s.root, "builds")), [], label);
    assert.deepEqual(changes(s), [], label);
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
    assert.deepEqual(changes(s), [], label);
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
  for (const l of assigns) assert.match(l, /\|\| (fail [a-z-]+|return 1)/, l);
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
    // w3-b2a5 (Codex PR473-r1): a sentinel byte written into a command or process substitution the installer itself reads
    // (never to stderr or stdout) is allowed too.
    // w3-b2b-1 (the installing run): since Codex PR501-r1 its reads, the proof's expected cmdline and the proof drop-in are
    // all \`bx\`'s (allowed below by exact line); none writes to stderr or stdout.
    // w3-b2b-1a-i-b (AT16w-1a-i-b): the release's `go` line and the reporter coproc's one status line are written only into
    // the release's own pipe, which is empty when written and read by the trap shell (never stderr or stdout).
    const releasePipe = [
      `      if [ "$_sbd_k" != 0123 ]; then printf 'nofd\\n'; exit 0; fi`,
      // Codex PR499-r1: the listing coproc's status line, written only into the reporter's own pipe.
      `        coproc _sbd_L { read -r _sbd_g || exit 0; [ "$_sbd_g" = go ] || exit 0; timeout -s KILL -k 1 3 find -P "$_sbd_f" -maxdepth 1 -print; printf 'e%d\\n' "$?"; }`,
      // Codex PR499-r2: the reporter's \`go\` to the listing coproc, written to its own dup of that coproc's write end.
      `          printf 'go\\n' >&"$_sbd_k"`,
      // Codex PR498-r5: the reporter's `r` (ready) line, written only into the release's pipe; Codex PR499-r3: now sent
      // only after the removal's own \`sh\` said it is ready under its running \`timeout\`, and \`nofd\` otherwise.
      `        printf 'r\\n'`,
      `        printf 'nofd\\n'`,
      // Codex PR499-r3, design note "The removal's bound starts before \`go\`": the removal coproc's ready line and status
      // line go only into the reporter's own pipe, and the reporter's \`go\` to it into its own dup of that pipe.
      `      coproc _sbd_R { exec 3<&-; timeout -s KILL -k 1 68 env --ignore-signal=INT,TERM,HUP sh -c 'printf "r\\n"; IFS= read -r _sbd_g || exit 1; [ "$_sbd_g" = go ] || exit 1; exec rm -rf -- "$1" </dev/null >&2' sh "$STAGE"; printf 'e%d\\n' "$?"; }`,
      `      printf 'go\\n' >&"$_sbd_l"`,
      // Codex PR495-r2 (2): the reporter's one status line goes only into the release's pipe.
      `        case $'\\n'"$_sbd_o"$'\\n' in *$'\\n'"$STAGE"$'\\n'*) printf 'x1\\n' ;; *) printf 'x0\\n' ;; esac`,
      `      else printf 'x1\\n'; fi`,
      // Codex PR498-r1: `go` goes to this shell's own dup of the coproc's write end.
      `        printf 'go\\n' >&"$_sbd_k"`,
      // Codex PR501-r1, design note "No step of the transaction or the halt waits for end-of-file on a pipe a killed child
      // can hold": \`bx\`'s status line goes only into its coproc's pipe, and its \`go\` into this shell's own dup of it.
      `      printf '\\ne%d\\n' "$?"`,
      `        printf 'go\\n' >&"$bk"`,
      // Codex PR503-r1 (1): the \`r\` (ready) line of the command's own \`sh\` goes only into the coproc's pipe.
      `      timeout -s KILL -k 1 "$bn" sh -c 'printf "r\\n"; IFS= read -r _sbd_g || exit 1; [ "$_sbd_g" = go ] || exit 1; exec "$@" </dev/null '"$be" sh "$@" 2>/dev/null`,
      // The proof's expected cmdline, written by \`bx\`'s \`sh\` into its own pipe to \`cmp\`, and the proof drop-in into its own temp file.
      `  bx 10 sh -c 'printf "%s\\0%s\\0" "$1/node" "$1/app/dist/sandboxd-main.js" | cmp -s - "$2"' sh "$NEWB" "$PROC/$pid/cmdline"`,
    ].includes(l) || /^  \{ fsx sh -c 'set -C; printf "\[Service\]\\n.*> "\$1"' sh "\$DROPIN_TMP" "\$NEWB" \\$/.test(l);
    assert.ok(releasePipe || /\$\(ix realpath -e "\$1" 2>\/dev\/null && printf x\)/.test(l) || l === `  printf '%s' "$pick"` || /\$\(timeout --kill-after=10 30 find -H "\$RUNDIR" -mindepth 1 -maxdepth 1 -printf x -quit 2>\/dev\/null\)/.test(l), l);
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
  assert.equal(all[1], '{ case $- in *x*) : "${2147483647:?}" ;; esac; case "${CUR@a}${MODE@a}${s@a}${seen@a}${AGENT@a}${AGENT_CFG@a}${B@a}${BUILD@a}${DOCKER@a}${DOCKER_CONFIG@a}${DOCKER_HOST@a}${DROPIN@a}${EGRESS@a}${EGRESS_CFG@a}${ENVS@a}${EXTRACT@a}${FUNCNEST@a}${GETFACL@a}${IFS@a}${LC_ALL@a}${LOCK@a}${NODE_ALPINE@a}${NODE_SLIM@a}${OUT@a}${P@a}${POSIXLY_CORRECT@a}${RELFAIL@a}${REPO@a}${ROOT@a}${RUNDIR@a}${SELF_DIR@a}${SOCKET@a}${SRC@a}${STAGE@a}${UNIT@a}${WANTS@a}${_sbd_L@a}${_sbd_L_PID@a}${_sbd_R@a}${_sbd_R_PID@a}${_sbd_b@a}${_sbd_bo@a}${_sbd_c@a}${_sbd_env@a}${_sbd_err@a}${_sbd_f@a}${_sbd_g@a}${_sbd_k@a}${_sbd_l@a}${_sbd_o@a}${_sbd_q@a}${_sbd_r@a}${_sbd_r_PID@a}${_sbd_t@a}${_sbd_x@a}${acl@a}${c@a}${line@a}${n@a}${out@a}${pick@a}${probe@a}${r@a}${t@a}${v@a}${DDIR_MADE@a}${LOCKF@a}${LOCKF_MADE@a}${CUR_MADE@a}${WANTS_MADE@a}${WDIR_MADE@a}${DROPIN_TMP@a}${FIRST@a}${HALT@a}${HALTED@a}${INSTALLED@a}${NEWB@a}${OWNED@a}${PROC@a}${SOCK@a}${UNIT_INO@a}${UNIT_TMP@a}${WANT_EXEC@a}${a@a}${dp@a}${end@a}${execs@a}${f@a}${inv@a}${k@a}${nd@a}${nf@a}${nm@a}${nn@a}${pid@a}${until_s@a}${BUILD_GONE@a}${BX_OUT@a}${BX_RC@a}${_sbd_X@a}${_sbd_X_PID@a}${bad@a}${be@a}${bk@a}${bn@a}${bo@a}${bq@a}${bt@a}${BX_RAW@a}${bp@a}${br@a}${BXQ@a}${BXK@a}${BXP@a}${BXD@a}${bw@a}${PREV@a}${OLD@a}${CUR_TMP@a}${b@a}${RAN@a}${SWEEP_DOCKER@a}" in *r*) : "${2147483647:?}" ;; esac; case "$(</proc/self/cmdline)" in "") : "${2147483647:?}" ;; esac; _sbd_env=$(</proc/self/environ) || : "${2147483647:?}"; case "$_sbd_env" in *BASH_FUNC_*) : "${2147483647:?}" ;; esac; _sbd_env=; unset -v _sbd_env; } 2>/dev/null >/dev/null || : "${2147483647:?}"');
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
  // w3-b2b-1a-i-b: `read`'s options may take a value (`-t 1`, `-u "$fd"`); the name is the first word after them.
  for (const m of code.matchAll(/(?:\bfor|\bread(?: -[a-z]+(?: (?:[0-9]+|"\$[A-Za-z_][A-Za-z0-9_]*"))?)*) +([A-Za-z_][A-Za-z0-9_]*)/g)) names.add(m[1]);
  for (const m of code.matchAll(/\bunset -v((?: +[A-Za-z_][A-Za-z0-9_]*)+)/g)) for (const n of m[1].trim().split(/ +/)) names.add(n);
  // w3-b2b-1a-i-b: `coproc NAME` assigns NAME (its fds) and NAME_PID.
  for (const m of code.matchAll(/\bcoproc +([A-Za-z_][A-Za-z0-9_]*)\b/g)) names.add(m[1]).add(`${m[1]}_PID`);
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

// M3.1 w3-b2a5, design note "The interim run changes no systemd state" (after the review-round limits on #463, #464, #468
// and #470): the pre-stop refusals of w3-b2a–a4 are kept as reads; the stop, the unit, the load and the halt are w3-b2b's.
const UNIT_REL = "etc/systemd/system/devos-sandboxd.service";
const DROPIN_REL = "run/systemd/system/devos-sandboxd.service.d/50-devos-install.conf";
const refused = (s, label) => {
  assert.equal(s.r.status, 1, `${label}: ${s.r.stdout}${s.r.stderr}`);
  assert.equal(s.r.stdout, "", label);
  assert.equal(s.r.stderr, "sandboxd-install-failed installed\n", label);
  assert.deepEqual(changes(s), [], `${label}: nothing stopped, loaded or changed`);
  // Codex PR476-r3 (medium), design note "A refusal comes before anything is staged" (w3-b2a7): the refusal comes before
  // the build directory, any Docker call and any tag, so a refused run has nothing of its own to release.
  assert.deepEqual(readdir(path.join(s.root, "builds")), [], `${label}: no build directory`);
  assert.deepEqual(s.calls.filter((c) => c.startsWith("docker")), [], `${label}: no Docker call, so no tag`);
};

test("w3-b2a6 (design note \"The interim run asks systemd nothing\"): a good run makes no systemctl or busctl call and installs nothing", { timeout: 60_000 }, () => {
  const s = setup();
  staged(s, "good");
  assert.deepEqual(changes(s), []);
  assert.match(s.calls.at(-1), /^docker rmi /);
  nothingInstalled(s, "good");
});

test("w3-b2a6 (AT16s, unchanged from main: \"makes no systemctl call\"): the script calls neither systemctl nor busctl, and has no unit-path scan", () => {
  const src = readFileSync(SCRIPT, "utf8").split("\n").filter((l) => !/^\s*#/.test(l));
  // w3-b2a7 (Codex PR476-r3): the `installed` refusal comes right after the getfacl check and before the build directory,
  // the cleanup trap and the first Docker call.
  const at = (re) => src.findIndex((l) => re.test(l));
  const refusal = at(/\|\| fail installed$/);
  assert.ok(refusal > at(/fail getfacl-missing$/), "after the getfacl check");
  assert.ok(refusal < at(/^cleanup\(\) \{$/) && refusal < at(/^\s*d \d+ /) && refusal < at(/\$ROOT\/builds/), "before anything is staged");
  // w3-b2b-1, design note "Staging is the default run; installing is asked for by name": the staging run (no argument)
  // still makes no systemctl or busctl call (AT16s, word for word). By source: every line that names either, or a manager
  // read, a load, a publish or an enable, is inside one of the installing run's functions or inside an
  // `if [ "$MODE" = install ]; then … fi` block; those functions are called only from such a block or from the halt,
  // which runs only with HALT=1, set only inside such a block. The staging cases prove the same by behaviour (no call).
  const SD = /\b(systemctl|busctl|SYSTEMCTL|BUSCTL|daemon-reload|disable|enable|is-active|LoadState|GetUnit|list-units|mktemp|install -T|ln -T|ln -sT)\b/;
  const fns = ["sc", "loaded_none", "held_none", "name_free", "fresh", "down", "ours", "points", "unit_own", "live", "same", "answers", "own", "halt", "cur_kept", "prior", "prior_reads", "alone", "stop_own", "drop_own", "sweep_runs"];
  let inFn = null, inMode = false;
  const callers = [];
  for (const l of src) {
    const def = l.match(/^([a-z_]+)\(\) \{/);
    if (def) inFn = def[1];
    if (/^if \[ "\$MODE" = install \]; then$/.test(l)) inMode = true;
    if (SD.test(l)) assert.ok((inFn && fns.includes(inFn)) || inMode, `outside the installing run: ${l}`);
    if (!(inFn && fns.includes(inFn)) && !inMode) for (const f of fns) if (new RegExp(`(^|[\\s;({!&|])${f}( |$|;|\\))`).test(l)) callers.push(l);
    if (inFn && (/^\}$/.test(l) || /^[a-z_]+\(\) \{.*\}$/.test(l))) inFn = null;
    if (inMode && /^fi$/.test(l)) inMode = false;
  }
  // Outside the installing run, only the EXIT trap names one of them: the halt, guarded by HALT.
  assert.deepEqual(callers, ['  [ "$HALT" != 1 ] || halt']);
  assert.equal(src.filter((l) => /\bHALT=1\b/.test(l)).length, 1);
  assert.ok(src.findIndex((l) => /\bHALT=1\b/.test(l)) > src.findIndex((l) => /^if \[ "\$MODE" = install \]; then$/.test(l)));
  // Pre-review of the 1a-ii rebuild: HALT and INSTALLED are set by one simple command (no trap can run between them).
  assert.deepEqual(src.filter((l) => /\b(HALT|INSTALLED)=1\b/.test(l)), ["  HALT=1 INSTALLED=1"]);
  // w3-b2b plan, design note "Ask the manager what it loaded; do not predict it": no walk of the unit paths at all.
  assert.ok(!src.some((l) => /\b(unit_free|hop|UnitPath)\b|find -L/.test(l)), "no unit-path scan");
  // `readlink` only ever reads the launcher's `/proc/<pid>/exe` (the start's proof) and, in `points` (w3-b2b-1b), the two
  // links the installing run makes at their fixed paths, and in `prior_reads` (w3-b2b-2) the build `current` names; never any
  // other unit path.
  assert.deepEqual(src.filter((l) => /\breadlink\b/.test(l)).map((l) => l.trim()), [
    'points() { fsx readlink -- "$1" && [ "$BX_RAW" = "$2"$\'\\n\' ]; }', 'fsx readlink -- "$CUR" || return 1', 'fsx readlink -- "$PROC/$pid/exe" || return 1']);
  const pointed = src.flatMap((l) => [...l.matchAll(/\bpoints ("[^"]*")/g)].map((m) => m[1]));
  assert.deepEqual([...new Set(pointed)].sort(), ['"$CUR"', '"$WANTS"'], "points reads only the two links");
});

test("w3-b2a5 (Codex PR463-r1 (1), PR463-r2 (3), PR463-r3, PR464-r1 (2)): an existing installation fails `installed` and is left exactly as it was", { timeout: 120_000 }, () => {
  const seedUnit = (prefix) => { mkdirSync(path.join(prefix, path.dirname(UNIT_REL)), { recursive: true }); writeFileSync(path.join(prefix, UNIT_REL), "old unit\n"); };
  const seedWants = (prefix) => { const w = path.join(prefix, "etc/systemd/system/multi-user.target.wants/devos-sandboxd.service"); mkdirSync(path.dirname(w), { recursive: true }); symlinkSync("/etc/systemd/system/devos-sandboxd.service", w); };
  for (const [env, pre, label] of [
    [{}, seedUnit, "a unit file"],
    [{}, (p) => { seedUnit(p); seedWants(p); }, "an enabled install"],
    [{}, seedWants, "a wants link"],
    [{}, (p) => { mkdirSync(path.join(p, path.dirname(UNIT_REL)), { recursive: true }); symlinkSync("/nowhere", path.join(p, UNIT_REL)); }, "a dangling link at the unit path"],
    [{}, (p) => { mkdirSync(path.join(p, path.dirname(DROPIN_REL)), { recursive: true }); writeFileSync(path.join(p, DROPIN_REL), "old drop-in\n"); }, "a drop-in alone"],
    [{}, (p) => { mkdirSync(path.join(p, path.dirname(DROPIN_REL)), { recursive: true }); symlinkSync("/nowhere", path.join(p, DROPIN_REL)); }, "a dangling drop-in link"],
  ]) check(env, pre, label);
});

function check(env, pre, label) {
    const s = setup(env, pre);
    refused(s, label);
    // Codex PR476-r1 (medium): every seeded entry must still exist with its content, not only when it happens to.
    if (label.includes("unit file") || label.includes("enabled")) assert.equal(readFileSync(path.join(s.prefix, UNIT_REL), "utf8"), "old unit\n", label);
    if (label.includes("wants") || label.includes("enabled")) assert.equal(readlinkSync(path.join(s.prefix, "etc/systemd/system/multi-user.target.wants/devos-sandboxd.service")), "/etc/systemd/system/devos-sandboxd.service", label);
    if (label.includes("drop-in alone")) assert.equal(readFileSync(path.join(s.prefix, DROPIN_REL), "utf8"), "old drop-in\n", label);
    if (label.includes("unit path")) assert.equal(readlinkSync(path.join(s.prefix, UNIT_REL)), "/nowhere", label);
    if (label.includes("drop-in link")) assert.equal(readlinkSync(path.join(s.prefix, DROPIN_REL)), "/nowhere", label);
}

test("w3-b2a5 (Codex PR468-r2 (1), PR468-r3 (1)): an entry at the socket path, or a RuntimeDirectory that holds anything or is not a real directory, fails `installed` and is kept", { timeout: 120_000 }, () => {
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
    refused(s, label);
    assert.equal(readFileSync(victim, "utf8"), "victim\n", label);
    if (kind === "file") assert.equal(readFileSync(sock(s.prefix), "utf8"), "old\n", label);
    else assert.equal(readlinkSync(sock(s.prefix)), kind === "link" ? victim : "/nowhere", label);
  }
  const full = setup({}, (p) => { mkdirSync(path.dirname(sock(p)), { recursive: true }); writeFileSync(path.join(path.dirname(sock(p)), "other"), "keep\n"); });
  refused(full, "a RuntimeDirectory with another file");
  assert.equal(readFileSync(path.join(full.prefix, "run/devos-sandbox/other"), "utf8"), "keep\n");
  const linked = setup({}, (p) => { mkdirSync(path.join(p, "elsewhere")); symlinkSync(path.join(p, "elsewhere"), path.join(p, "run/devos-sandbox")); });
  refused(linked, "a linked RuntimeDirectory");
  // Codex PR476-r1 (medium): the refused entries survive the run.
  assert.equal(readlinkSync(path.join(linked.prefix, "run/devos-sandbox")), path.join(linked.prefix, "elsewhere"));
  assert.ok(statSync(path.join(linked.prefix, "elsewhere")).isDirectory());
  const notDir = setup({}, (p) => { writeFileSync(path.join(p, "run/devos-sandbox"), "x\n"); });
  refused(notDir, "a RuntimeDirectory that is a file");
  assert.equal(readFileSync(path.join(notDir.prefix, "run/devos-sandbox"), "utf8"), "x\n");
  // An empty real RuntimeDirectory holds nothing to lose: the run stages and leaves it.
  const empty = setup({}, (p) => { mkdirSync(path.join(p, "run/devos-sandbox")); });
  assert.equal(empty.r.status, 0, `${empty.r.stdout}${empty.r.stderr}`);
  assert.ok(statSync(path.join(empty.prefix, "run/devos-sandbox")).isDirectory());
  assert.deepEqual(changes(empty), []);
});

test("w3-b2a5 (Codex PR473-r1 (low)): a RuntimeDirectory entry named only by line feeds counts", { timeout: 60_000 }, () => {
  const lf = setup({}, (p) => { mkdirSync(path.join(p, "run/devos-sandbox")); writeFileSync(path.join(p, "run/devos-sandbox/\n\n"), "keep\n"); });
  refused(lf, "a RuntimeDirectory entry named only by line feeds");
  assert.equal(readFileSync(path.join(lf.prefix, "run/devos-sandbox/\n\n"), "utf8"), "keep\n");
});

// ---------------------------------------------------------------------------------------------------------------------
// M3.1 w3-b2b-1 (AT16w-1), design note "Staging is the default run; installing is asked for by name": `--install` on a
// host with no installation. A stateful fake systemd under the prefix: `daemon-reload` loads the unit file and the
// install drop-in from the prefix; `start` runs a fake launcher (a real node process on the socket) and writes its
// `/proc` entry under `$P/proc`; `stop` ends it. Knobs: SD_FAIL (verbs that exit 1, separated by spaces), SD_LIST (the `list-units`
// answer), SD_HELD (a name `GetUnit` answers as held), SD_LIST_HANG and SD_GETUNIT (the
// read-hang and read-text cases of AT16w-1a-i-a, kept), SD_FOREIGN (an extra drop-in path in `DropInPaths`), SD_EXIT
// (the launcher exits right after it starts), SD_NOANSWER (the launcher closes without an answer), SD_EXE (the main
// PID's exe), SD_EXEC (the ExecStartEx answer). Pre-review of the PR503-r2 fix (one knob per clause of AT16w-1a):
// SD_FRAG and SD_NAMES (FragmentPath and Names), SD_FOREIGN_LATE (a drop-in listed only once the proof drop-in is gone),
// SD_RESTART (Restart while the proof drop-in is loaded), SD_RESTART_LATE (after it is gone), SD_INV (the invocation every
// state read after the first one answers), SD_SUB (SubState), SD_CMD (the main PID's first argument), SD_ANSWER (the
// launcher's bytes), SD_SWAP (the unit file is replaced at the start, which then fails), SD_LIST_LATE (`list-units` once
// anything was loaded).
/** Codex PR488-r2 (1): the one `list-units` read the installing run sends, argument for argument (as `$*` logs it). */
const LIST_ARGV = "list-units --all --plain --no-legend --no-pager --full devos-sandboxd*";
const LAUNCHER = `
const net = require("node:net");
const [sock] = process.argv.slice(2);
if (process.env.SD_EXIT) process.exit(1);
// SD_NOSOCK (Codex PR501-r1 (1)): the launcher runs but never makes its socket.
if (process.env.SD_NOSOCK) { setTimeout(() => process.exit(0), 120000); return; }
net.createServer((s) => { s.on("data", () => {}); s.on("end", () => { if (process.env.SD_NOANSWER) s.end(); else if (process.env.SD_ANSWER) s.end(Buffer.from(process.env.SD_ANSWER, "latin1")); else s.end('{"ok":false,"error":"bad_request"}\\n'); }); }).listen(sock);
setTimeout(() => process.exit(0), 120000);
`;
function fakeSystemd(p) {
  const dir = path.dirname(p);
  const bin = path.join(dir, "bin");
  const sd = path.join(dir, "sd");
  mkdirSync(sd);
  writeFileSync(path.join(sd, "launcher.cjs"), LAUNCHER);
  writeFileSync(path.join(bin, "systemctl"), `#!/bin/bash
P="${p}"; SD="${sd}"; LOG="${dir}/calls.log"
echo "systemctl $*" >> "$LOG"
U=/etc/systemd/system/devos-sandboxd.service
D=/run/systemd/system/devos-sandboxd.service.d/50-devos-install.conf
for a in "$@"; do for f in $SD_FAIL; do [ "$a" = "$f" ] && exit 1; done; done
# SD_LIST_HANG (Codex PR488-r1 pre-review, the PR473-r1 cases): the list-units read never answers.
# Codex PR488-r2 (1): only the exact read the installer must send gets SD_LIST; any other \`list-units\` (a dropped or changed
# pattern, a missing flag) gets units that are not the launcher's, so it fails \`installed\` even on a clean host.
loaded() { [ -f "$SD/loaded" ] && [ "$(cat "$SD/loaded")" = loaded ]; }
dropin() { [ -f "$SD/dropin" ]; }
active() { [ -f "$SD/pid" ] && kill -0 "$(cat "$SD/pid")" 2>/dev/null; }
case "$1" in
  list-units) [ -n "$SD_LIST_HANG" ] && exec ${REAL_SLEEP} 120
    # SD_LIST_SLOW (Codex PR506-r1 (2)): the first such read after a \`stop\` takes that many seconds.
    if [ -n "$SD_LIST_SLOW" ] && [ ! -e "$SD/slow" ] && grep -q '^systemctl stop' "$LOG"; then : > "$SD/slow"; ${REAL_SLEEP} "$SD_LIST_SLOW"; fi
    [ "$*" = "${LIST_ARGV}" ] || { printf 'ssh.service loaded active running OpenSSH\ncron.service loaded active running cron\n'; exit 0; }
    [ -z "$SD_LIST_LATE" ] || [ ! -f "$SD/loaded" ] || { printf '%s\\n' "$SD_LIST_LATE"; exit 0; }
    if loaded; then echo 'devos-sandboxd.service loaded active running DevOS sandbox launcher (devos-sandboxd)'; fi
    printf '%s' "$SD_LIST"; exit 0 ;;
  daemon-reload)
    if [ -f "$P$U" ]; then echo loaded > "$SD/loaded"; else echo not-found > "$SD/loaded"; fi
    if [ -f "$P$D" ]; then grep '^ExecStart=/' "$P$D" | sed 's/^ExecStart=//' > "$SD/dropin"; else rm -f "$SD/dropin"; fi
    exit 0 ;;
  is-active) if active; then echo active; exit 0; fi; if loaded; then echo inactive; else echo inactive; fi; exit 3 ;;
  start)
    loaded || exit 5
    dropin || exit 1
    ${REAL_STAT} -c %a "$P$U" > "$SD/mode"
    [ -z "$SD_SWAP" ] || { cp "$P$U" "$P$U.x"; mv -f "$P$U.x" "$P$U"; exit 1; }
    set -- $(cat "$SD/dropin")
    mkdir -p "$P/run/devos-sandbox"
    # systemd starts a service with no fd of the caller's: close every inherited fd above 2 first.
    for f in /proc/$$/fd/*; do n=\${f##*/}; [ "$n" -gt 2 ] 2>/dev/null && eval "exec $n>&-"; done 2>/dev/null
    node "$SD/launcher.cjs" "$P/run/devos-sandbox/sandbox.sock" </dev/null >/dev/null 2>&1 & pid=$!
    echo "$pid" > "$SD/pid"
    mkdir -p "$P/proc/$pid"
    ln -sfn "\${SD_EXE:-$7}" "$P/proc/$pid/exe"
    printf '%s\\0%s\\0' "$7" "$8" > "$P/proc/$pid/cmdline"; [ -z "$SD_CMD" ] || printf '%s\\0%s\\0' "$SD_CMD" "$8" > "$P/proc/$pid/cmdline"
    echo "${"c".repeat(32)}" > "$SD/inv"
    # The unit's \`flock\` creates the launcher lock file when it is absent (Codex PR484-r3 (2)).
    mkdir -p "$P/root/.devos"; [ -e "$P/root/.devos/sandboxd.lock" ] || : > "$P/root/.devos/sandboxd.lock"
    exit 0 ;;
  # SD_FAILED_HELD: the stopped unit stays in the manager's memory (failed) until \`reset-failed\`.
  # SD_STOP_FAILS: that many \`stop\` calls fail and stop nothing (w3-b2b-2). SD_STOP_ONCE: every \`stop\` after the first does.
  stop) if [ -n "$SD_STOP_ONCE" ]; then [ ! -e "$SD/stopped-once" ] || exit 1; : > "$SD/stopped-once"; fi
    if [ -n "$SD_STOP_FAILS" ]; then n=$(cat "$SD/stops" 2>/dev/null || echo 0); if [ "$n" -lt "$SD_STOP_FAILS" ]; then echo $((n + 1)) > "$SD/stops"; exit 1; fi; fi
    if [ -f "$SD/pid" ]; then kill "$(cat "$SD/pid")" 2>/dev/null; sleep 0.2; rm -f "$SD/pid"; fi; [ -n "$SD_KEEP_RUNDIR" ] || rm -rf "$P/run/devos-sandbox"; [ -z "$SD_FAILED_HELD" ] || : > "$SD/held"; exit 0 ;;
  # SD_ENABLE: nothing (exits 0 and makes no link), other (the link names another unit), late (makes it, then fails).
  enable) [ "$SD_ENABLE" = nothing ] && exit 0; [ "$SD_ENABLE" = other ] && U=/etc/systemd/system/other.service; mkdir -p "$P/etc/systemd/system/multi-user.target.wants"; ln -s "$U" "$P/etc/systemd/system/multi-user.target.wants/devos-sandboxd.service"; [ "$SD_ENABLE" = late ] && exit 1; exit 0 ;;
  # Like systemd, \`disable\` removes every link of the unit's name in the configuration, under any target (Codex PR481-r1 (1)).
  disable) rm -f "$P"/etc/systemd/system/*.wants/devos-sandboxd.service; exit 0 ;;
  # SD_GC: systemd already collected the unit, so the reset answers NoSuchUnit (Codex PR484-r3 (1)).
  reset-failed) rm -f "$SD/held"; [ -z "$SD_GC" ] || exit 1; exit 0 ;;
  show)
    case "$*" in
      # SD_DEP (w3-b2b-2): \`<Property>=<unit>\`, another unit that depends on the launcher. Like systemd, only what was asked is answered.
      *"-p RequiredBy"*) for a in "$@"; do case "$a" in show | -p | devos-*) ;; "$SD_MISS") [ -z "$SD_TWICE" ] || echo "$SD_TWICE=" ;; "\${SD_DEP%%=*}") echo "$SD_DEP" ;; WantedBy) echo WantedBy=multi-user.target ;; *) echo "$a=" ;; esac; done; exit 0 ;;
      *"-p FragmentPath"*) loaded || { printf 'FragmentPath=\\nDropInPaths=\\nNames=devos-sandboxd.service\\n'; exit 0; }
        d=""; dropin && d="$D"; [ -n "$SD_FOREIGN" ] && d="\${d:+$d }$SD_FOREIGN"
        dropin || d="$d$SD_FOREIGN_LATE"
        # SD_FOREIGN_NEW: a drop-in listed only while the proof drop-in is there, so only for the unit this run publishes.
        dropin && [ -n "$SD_FOREIGN_NEW" ] && d="$d $SD_FOREIGN_NEW"
        printf 'FragmentPath=%s\\nDropInPaths=%s\\nNames=%s\\n' "\${SD_FRAG:-$U}" "$d" "\${SD_NAMES:-devos-sandboxd.service}"; exit 0 ;;
      *"-p Restart --value"*) if dropin; then echo "\${SD_RESTART:-no}"; else echo "\${SD_RESTART_LATE:-always}"; fi; exit 0 ;;
      # SD_LOADSTATE (Codex PR503-r2): what the manager answers, and with which status, once the run's own unit file is gone.
      *"-p LoadState --value"*) if loaded; then echo loaded; exit 0; fi; printf '%b' "\${SD_LOADSTATE-not-found\\\\n}"; exit "\${SD_LOADSTATE_RC:-0}" ;;
      *"-p ActiveState"*) if active; then printf 'ActiveState=active\\nSubState=%s\\nMainPID=%s\\nInvocationID=%s\\n' "\${SD_SUB:-running}" "$(cat "$SD/pid")" "$(cat "$SD/inv")"; [ -z "$SD_INV" ] || echo "$SD_INV" > "$SD/inv"; else printf 'ActiveState=inactive\\nSubState=dead\\nMainPID=0\\nInvocationID=\\n'; fi; exit 0 ;;
    esac ;;
esac
exit 1
`);
  // Codex PR501-r1: STAT_HOLD, the first \`stat\` after the start exits but leaves a child holding its stdout (as a \`stat\`
  // left in uninterruptible I/O after \`timeout\`'s KILL would); SLEEP_HOLD, the socket wait's \`sleep 1\` never ends.
  writeFileSync(path.join(bin, "stat"), `#!/bin/bash
if [ -n "$STAT_HOLD" ] && [ -f "${sd}/pid" ] && [ ! -e "${sd}/stat-held" ]; then : > "${sd}/stat-held"; (exec ${REAL_SLEEP} 200) & exit 0; fi
exec ${REAL_STAT} "$@"
`);
  writeFileSync(path.join(bin, "sleep"), `#!/bin/bash
if [ -n "$SLEEP_HOLD" ] && [ "$*" = 1 ]; then : > "${sd}/sleep-held"; exec ${REAL_SLEEP} 300; fi
exec ${REAL_SLEEP} "$@"
`);
  for (const f of ["stat", "sleep"]) chmodSync(path.join(bin, f), 0o755);
  writeFileSync(path.join(bin, "busctl"), `#!/bin/bash
echo "busctl $*" >> "${dir}/calls.log"
[ "$SD_FAIL" = busctl ] && exit 1
case "$*" in
  *" GetUnit s "*) n="\${!#}"
    # SD_GETUNIT (Codex PR488-r1, the PR473-r2 cases): hang (the read never answers), other (the NoSuchUnit text names
    # another unit), exit0 (the expected NoSuchUnit text with exit 0).
    case "$SD_GETUNIT" in
      hang) exec ${REAL_SLEEP} 120 ;;
      other) echo "Call failed: Unit devos-sandboxd.other not loaded." >&2; exit 1 ;;
      exit0) echo "Call failed: Unit $n not loaded." >&2; exit 0 ;;
    esac
    { [ "$n" = "$SD_HELD" ] || { [ "$n" = devos-sandboxd.service ] && [ -f "${dir}/sd/held" ]; }; } && { echo "o \\"/org/freedesktop/systemd1/unit/x\\""; exit 0; }; echo "Call failed: Unit $n not loaded." >&2; exit 1 ;;
  *ExecStartEx*) if [ -n "$SD_EXEC" ]; then printf '%s\\n' "$SD_EXEC"; else printf '%s\\n' '{"type":"a(sasasttttuii)","data":[["/usr/bin/flock",["/usr/bin/flock","--nonblock","--no-fork","--conflict-exit-code","75","/root/.devos/sandboxd.lock","/root/.devos/sandbox/current/node","/root/.devos/sandbox/current/app/dist/sandboxd-main.js"],[],0,0,0,0,0,0,0]]}'; fi; exit 0 ;;
esac
exit 1
`);
}
/**
 * w3-b2b-2 (AT16w-2): a host with a good install made by the installer itself, its launcher running, then a second `--install`
 * on it. `between(p)` changes the host between the two runs; `s.old` is the first run's build. The calls of the first run
 * are dropped from the log, so `s.calls` is the second run's alone.
 */
function upgrade(env = {}, between = () => {}) {
  return install(env, (p) => {
    const dir = path.dirname(p);
    const bin = path.join(dir, "bin");
    const first = spawnSync(REAL_BASH, [SCRIPT, "--install"], { encoding: "utf8", timeout: SPAWN_LIMIT_MS, killSignal: "SIGKILL", env: { PATH: `${bin}:${process.env.PATH}`, SANDBOXD_PREFIX: p, DOCKER: path.join(bin, "docker"), GETFACL: path.join(bin, "getfacl") } });
    assert.equal(first.status, 0, first.stderr);
    for (const f of ["calls.log", "rmi.gone"]) rmSync(path.join(dir, f), { force: true });
    writeFileSync(path.join(dir, "first-pid"), readFileSync(path.join(dir, "sd/pid")));
    between(p);
  });
}
const firstPid = (s) => Number(readFileSync(path.join(s.dir, "first-pid"), "utf8"));
/** Whether a process still runs; one that ended but is not reaped yet (state Z) does not. */
const running = (pid) => { try { return !/^\d+ \(.*\) Z/s.test(readFileSync(`/proc/${pid}/stat`, "utf8")); } catch { return false; } };
/** Runs `--install` with the fake systemd; the fake launcher a good run leaves running is ended when the case ends. */
function install(env = {}, pre = () => {}) {
  // systemd's own unit directories exist on any host booted with systemd (Codex PR484-r2 (1)).
  const s = setup({ ARGS: ["--install"], ...env }, (p) => { fakeSystemd(p); for (const d of ["etc/systemd/system", "run/systemd/system"]) mkdirSync(path.join(p, d), { recursive: true }); pre(p); });
  const pidf = path.join(s.dir, "sd/pid");
  // Read before the clean-up kill below, so "nothing left running" is the halt's doing, not this helper's.
  s.wasAlive = alive(s);
  if (existsSync(pidf)) { try { process.kill(Number(readFileSync(pidf, "utf8")), "SIGKILL"); } catch {} }
  return s;
}
/**
 * w3-b2b-1b: a good `--install` keeps its build, so the cases about the halt and the release after it fail at `enable`, the
 * first step after the proved start and its read-backs (where 1a-ii stopped on purpose, `install-unfinished`).
 */
const halting = (env = {}, pre) => install({ ...env, SD_FAIL: ["enable", env.SD_FAIL].filter(Boolean).join(" ") }, pre);
const sdCalls = (s) => s.calls.filter((c) => c.startsWith("systemctl") || c.startsWith("busctl"));
const unitPath = (s) => path.join(s.prefix, "etc/systemd/system/devos-sandboxd.service");
const wantsPath = (s) => path.join(s.prefix, "etc/systemd/system/multi-user.target.wants/devos-sandboxd.service");
const dropinPath = (s) => path.join(s.prefix, "run/systemd/system/devos-sandboxd.service.d/50-devos-install.conf");

test("w3-b2b-1 (AT16w-1): `--install` on a clean host publishes the unit, proves the start by identity, enables it and makes `current`", { timeout: 120_000 }, () => {
  const s = install();
  assert.equal(s.r.status, 0, s.r.stderr);
  assert.equal(s.r.stderr, "");
  assert.equal(s.r.stdout, `sandboxd-install-ok agent=sha256:${"a".repeat(64)} egress=sha256:${"b".repeat(64)}\n`);
  const builds = readdir(path.join(s.root, "builds"));
  assert.equal(builds.length, 1);
  assert.equal(readlinkSync(path.join(s.root, "current")), `builds/${builds[0]}`);
  for (const f of ["node", "app/dist/sandboxd-main.js", "catalogue.json"]) assert.ok(existsSync(path.join(s.root, "current", f)), f);
  assert.equal(readFileSync(unitPath(s), "utf8"), readFileSync(path.join(REPO, "scripts/server/sandboxd/devos-sandboxd.service"), "utf8"));
  assert.equal(statSync(unitPath(s)).mode & 0o777, 0o644);
  assert.equal(readlinkSync(wantsPath(s)), "/etc/systemd/system/devos-sandboxd.service");
  assert.ok(!existsSync(dropinPath(s)), "the proof drop-in is gone");
  assert.deepEqual(readdir(path.join(s.prefix, "etc/systemd/system")).filter((n) => n.startsWith("devos-sandboxd.service.")), [], "no temp file left");
  assert.ok(s.wasAlive, "the launcher that was proved keeps running");
  const c = sdCalls(s);
  // The build tag is released; the two tags whose digests the catalogue pins are kept.
  assert.ok(s.calls.includes(`docker rmi devos-sandboxd-build:${builds[0]}`));
  assert.ok(!s.calls.some((x) => x.startsWith("docker rmi") && x.includes("sandbox-agent")));
  const at = (v) => c.indexOf(`systemctl ${v} devos-sandboxd.service`);
  assert.ok(at("start") >= 0 && at("enable --no-reload") > at("start"), "enabled only after the start");
  assert.ok(!c.some((x) => /^systemctl (stop|disable|reset-failed)/.test(x)), "nothing stopped or disabled");
  const full = install({ STDOUT: "full" });
  assert.equal(full.r.stderr, "", "a full stdout pipe does not fail a good install");
  assert.equal(readlinkSync(path.join(full.root, "current")), `builds/${readdir(path.join(full.root, "builds"))[0]}`);
});

// w3-b2b-1b: what a run that failed after its proved start may leave, and fakes that act in the `current` step's `ln`.
const CUR_LN = (p, body) => writeFileSync(path.join(path.dirname(p), "bin/ln"), `#!/bin/sh\ncase "$*" in "-sT -- builds/"*) ${body} ;; esac\nexec /bin/ln "$@"\n`, { mode: 0o755 });
const SD_PID = (p) => path.join(path.dirname(p), "sd/pid");
/** Shell text that sends TERM to the installer from a command `bx` runs: its parent is `timeout`, then the coproc. */
const TERM_UP = `c=$(cut -d' ' -f4 /proc/$PPID/stat); i=$(cut -d' ' -f4 /proc/$c/stat); kill -TERM "$i"`;
const nothingLeft = (s, label) => {
  for (const f of [unitPath(s), wantsPath(s), path.dirname(wantsPath(s)), path.join(s.root, "current")]) assert.ok(!existsSync(f) && !lexists(f), `${label}: ${f}`);
  assert.deepEqual(readdir(path.join(s.root, "builds")), [], `${label}: build released`);
  assert.ok(!s.wasAlive, `${label}: nothing left running`);
};
const HALTED_AFTER = (reason) => `sandboxd-install-failed ${reason}\nsandboxd-install-halted\n`;

test("w3-b2b-1 (AT16w-1): a failed `enable` halts and removes only the link, and the directory, that it made", { timeout: 120_000 }, () => {
  // `enable` made its link and then failed: the link, and the directory made for it, are the run's to remove.
  const late = install({ SD_ENABLE: "late" });
  assert.equal(late.r.stderr, HALTED_AFTER("enable"));
  nothingLeft(late, "late");
  // A link that names another unit is not this run's to remove, so the halt cannot prove itself and the build is kept.
  const other = install({ SD_ENABLE: "other" });
  assert.equal(other.r.stderr, "sandboxd-install-failed enable\nsandboxd-install-halt-unproven\n");
  assert.equal(readlinkSync(wantsPath(other)), "/etc/systemd/system/other.service");
  assert.equal(readdir(path.join(other.root, "builds")).length, 1);
  // The wants directory of a real host was there before the run, and stays.
  const kept = install({ SD_FAIL: "enable" }, (p) => mkdirSync(path.join(p, "etc/systemd/system/multi-user.target.wants"), { recursive: true }));
  assert.equal(kept.r.stderr, HALTED_AFTER("enable"));
  assert.ok(existsSync(path.dirname(wantsPath(kept))), "kept");
  // A wants directory that is a link is never written through.
  const linked = install({}, (p) => { mkdirSync(path.join(path.dirname(p), "elsewhere")); symlinkSync(path.join(path.dirname(p), "elsewhere"), path.join(p, "etc/systemd/system/multi-user.target.wants")); });
  assert.equal(linked.r.stderr, HALTED_AFTER("enable"));
  assert.deepEqual(readdir(path.join(linked.dir, "elsewhere")), []);
  assert.ok(!sdCalls(linked).some((x) => x.startsWith("systemctl enable")));
});

test("w3-b2b-1 (AT16w-1): a failed `current` step or last proof halts; an entry there that the run did not make is kept", { timeout: 120_000 }, () => {
  const taken = install({}, (p) => CUR_LN(p, `/bin/ln -s builds/theirs "$4"`));
  assert.equal(taken.r.stderr, "sandboxd-install-failed current\nsandboxd-install-halt-unproven\n");
  assert.equal(readlinkSync(path.join(taken.root, "current")), "builds/theirs");
  // `ln` made the link and then failed, or the launcher died while it ran: `current` goes with the rest.
  const cut = install({}, (p) => CUR_LN(p, `/bin/ln "$@"; exit 1`));
  assert.equal(cut.r.stderr, HALTED_AFTER("current"));
  nothingLeft(cut, "cut");
  const died = install({}, (p) => CUR_LN(p, `/bin/ln "$@"; kill -9 "$(cat "${SD_PID(p)}")"; rm -f "${SD_PID(p)}"; exit 0`));
  assert.equal(died.r.stderr, HALTED_AFTER("start-exited"));
  nothingLeft(died, "died");
});

test("w3-b2b-1 (AT16w-1): a signal from `enable` to the last proof halts with nothing left; one after it changes nothing", { timeout: 120_000 }, () => {
  // While `ln` makes `current`: the halt waits for it to end, then removes what it made.
  const ln = install({}, (p) => CUR_LN(p, `${TERM_UP}; sleep 2`));
  assert.equal(ln.r.stderr, HALTED_AFTER("interrupted"));
  nothingLeft(ln, "during `ln`");
  // While the wants link is read back, and while the last proof (the first `cmp` with `current` in place) runs.
  const fake = (p, name, when, act) => writeFileSync(path.join(path.dirname(p), "bin", name), `#!/bin/bash\nif ${when} && [ ! -e "${path.dirname(p)}/sent" ]; then : > "${path.dirname(p)}/sent"; ${act}; fi\nexec /usr/bin/${name} "$@"\n`, { mode: 0o755 });
  const wants = install({}, (p) => fake(p, "readlink", `[[ "$*" = *multi-user.target.wants* ]]`, TERM_UP));
  assert.ok(existsSync(path.join(wants.dir, "sent")));
  assert.equal(wants.r.stderr, HALTED_AFTER("interrupted"));
  nothingLeft(wants, "during the read-back");
  // `cmp` runs under bx's `sh`, one process further down.
  const last = install({}, (p) => fake(p, "cmp", `[ -L "${p}/root/.devos/sandbox/current" ]`, `t=$(cut -d' ' -f4 /proc/$PPID/stat); c=$(cut -d' ' -f4 /proc/$t/stat); i=$(cut -d' ' -f4 /proc/$c/stat); kill -TERM "$i"`));
  assert.ok(existsSync(path.join(last.dir, "sent")));
  assert.equal(last.r.stderr, HALTED_AFTER("interrupted"));
  nothingLeft(last, "during the last proof");
  // While the success line is written the install stands: the run still exits 0 and everything is kept.
  const done = install({}, (p) => fake(p, "printf", `[[ "$*" = *sandboxd-install-ok* ]]`, `i=$(cut -d' ' -f4 /proc/$PPID/stat); kill -TERM "$i"; /usr/bin/sleep 0.3`));
  assert.ok(existsSync(path.join(done.dir, "sent")));
  assert.equal(done.r.status, 0, done.r.stderr);
  assert.equal(done.r.stderr, "");
  assert.ok(done.r.stdout.startsWith("sandboxd-install-ok "));
  assert.equal(readlinkSync(path.join(done.root, "current")), `builds/${readdir(path.join(done.root, "builds"))[0]}`);
  assert.ok(done.wasAlive && existsSync(unitPath(done)) && lexists(wantsPath(done)), "unit, link and launcher stay");
});

test("w3-b2b-1a-ii (AT16w-1a): `--install` on a clean host publishes the unit and proves the start by identity and its read-backs; a failure right after them halts with nothing left and releases the build", { timeout: 120_000 }, () => {
  const s = halting();
  assert.equal(s.r.status, 1, s.r.stderr);
  assert.equal(s.r.stdout, "");
  assert.equal(s.r.stderr, "sandboxd-install-failed enable\nsandboxd-install-halted\n");
  assert.deepEqual(readdir(path.join(s.root, "builds")), [], "the build is released");
  for (const f of [unitPath(s), wantsPath(s), dropinPath(s), path.join(s.root, "current"), path.join(s.prefix, "run/devos-sandbox")]) assert.ok(!existsSync(f) && !lexists(f), f);
  assert.deepEqual(readdir(path.join(s.prefix, "etc/systemd/system")).filter((n) => n.startsWith("devos-sandboxd.service.")), [], "no temp file left");
  assert.ok(!existsSync(path.join(s.prefix, "run/systemd/system/devos-sandboxd.service.d")), "the drop-in directory this run made is removed");
  const c = sdCalls(s);
  // AT16w-1a-i-a: the manager's exact reads come first, all before anything is staged.
  assert.equal(c[0], `systemctl ${LIST_ARGV}`, "the exact list-units read, pattern included");
  for (const [i, t] of ["service", "socket", "timer", "path"].entries()) assert.ok(c[i + 1].startsWith("busctl --system call") && c[i + 1].endsWith(` GetUnit s devos-sandboxd.${t}`), c[i + 1]);
  assert.ok(s.calls.indexOf(c[4]) < s.calls.findIndex((x) => x.startsWith("docker build")), "the reads come before staging");
  // The manager is asked before anything is staged; the build tag is released before the publish.
  assert.ok(c[0].startsWith("systemctl list-units --all"), c[0]);
  assert.ok(s.calls.indexOf(c[0]) < s.calls.findIndex((x) => x.startsWith("docker build")));
  const b = s.calls.find((x) => x.startsWith("docker rmi devos-sandboxd-build:"));
  assert.ok(b && s.calls.indexOf(b) < s.calls.indexOf("systemctl daemon-reload"));
  for (const v of ["daemon-reload", "start devos-sandboxd.service", "stop devos-sandboxd.service"]) assert.ok(c.includes(`systemctl ${v}`), v);
  assert.ok(c.some((x) => x.startsWith("busctl") && x.includes("ExecStartEx")), "the ExecStartEx read-back ran");
  assert.ok(!c.some((x) => x.startsWith("systemctl disable")), "never a disable");
  assert.ok(!s.wasAlive, "nothing left running");
});

test("w3-b2b-1a-i (AT16w-1a-i-a, Codex PR481-r3 (2)): `--install` refuses an existing RuntimeDirectory, even an empty one, before anything is staged", { timeout: 60_000 }, () => {
  for (const [label, pre] of [["an empty directory", (p) => mkdirSync(path.join(p, "run/devos-sandbox"), { recursive: true })],
    ["a link", (p) => { mkdirSync(path.join(p, "run"), { recursive: true }); symlinkSync("/nonexistent", path.join(p, "run/devos-sandbox")); }]]) {
    const s = install({}, pre);
    assert.equal(s.r.status, 1, label);
    assert.equal(s.r.stderr, "sandboxd-install-failed installed\n", label);
    assert.ok(!s.calls.some((c) => c.startsWith("docker")), `${label}: no Docker call`);
    assert.ok(lexists(path.join(s.prefix, "run/devos-sandbox")) || existsSync(path.join(s.prefix, "run/devos-sandbox")), `${label}: left as it was`);
  }
  // The staging run keeps AT16s-i word for word: an empty RuntimeDirectory is not refused there.
  const st = setup({}, (p) => mkdirSync(path.join(p, "run/devos-sandbox"), { recursive: true }));
  assert.equal(st.r.status, 0, st.r.stderr);
});

test("w3-b2b-1a-ii (AT16w-1a, Codex PR484-r1 (1)): a RuntimeDirectory left after the stop keeps the halt unproven", { timeout: 60_000 }, () => {
  // systemd ignores a failed removal of the RuntimeDirectory on stop: the stop and not-found prove nothing about it.
  // A start that fails before the fake makes the directory leaves none: the halt proves itself.
  const s = install({ SD_FAIL: "start", SD_KEEP_RUNDIR: "1" });
  const g = halting({ SD_KEEP_RUNDIR: "1" });
  assert.equal(g.r.status, 1);
  assert.equal(g.r.stderr, "sandboxd-install-failed enable\nsandboxd-install-halt-unproven\n");
  assert.equal(readdir(path.join(g.root, "builds")).length, 1, "the build is kept");
  assert.ok(!g.calls.some((c) => c.startsWith("docker rmi") && c.includes("sandbox-agent")), "its tags are kept");
  assert.equal(s.r.stderr, "sandboxd-install-failed start\nsandboxd-install-halted\n", "no directory made, the halt proves itself");
});

test("w3-b2b-1a-i (AT16w-1a-i-a, Codex PR484-r1 (3), PR484-r2 (1)): a linked or missing unit directory, or a linked drop-in directory, is refused before anything is staged", { timeout: 60_000 }, () => {
  const other = (p) => { mkdirSync(path.join(p, "run/systemd/system/other.service.d"), { recursive: true }); return "other.service.d"; };
  for (const [label, pre] of [
    ["a linked drop-in directory", (p) => symlinkSync(other(p), path.join(p, "run/systemd/system/devos-sandboxd.service.d"))],
    ["a linked run/systemd/system", (p) => { mkdirSync(path.join(p, "run/x"), { recursive: true }); rmSync(path.join(p, "run/systemd/system"), { recursive: true }); symlinkSync("../x", path.join(p, "run/systemd/system")); }],
    ["a linked unit directory", (p) => { mkdirSync(path.join(p, "etc/x"), { recursive: true }); rmSync(path.join(p, "etc/systemd/system"), { recursive: true }); symlinkSync("../x", path.join(p, "etc/systemd/system")); }],
    ["no run/systemd/system", (p) => rmSync(path.join(p, "run/systemd/system"), { recursive: true })],
    ["no etc/systemd/system", (p) => rmSync(path.join(p, "etc/systemd/system"), { recursive: true })],
  ]) {
    const s = install({}, pre);
    assert.equal(s.r.status, 1, label);
    assert.equal(s.r.stderr, "sandboxd-install-failed installed\n", label);
    assert.ok(!s.calls.some((c) => c.startsWith("docker")), `${label}: no Docker call`);
    assert.ok(!existsSync(s.root) || readdir(path.join(s.root)).every((n) => n !== "builds"), `${label}: nothing staged`);
    assert.ok(!sdCalls(s).some((c) => /^systemctl (daemon-reload|start)/.test(c)), `${label}: nothing loaded`);
  }
});

/** Codex PR488-r2: one refusal case: `installed`, no Docker call, only the manager's reads, and `list-units` sent exactly. */
function refusedBeforeStaging(label, env, pre = () => {}) {
  const s = install(env, pre);
  assert.equal(s.r.status, 1, label);
  assert.equal(s.r.stderr, "sandboxd-install-failed installed\n", label);
  assert.ok(!s.calls.some((c) => c.startsWith("docker")), `${label}: no Docker call`);
  assert.ok(sdCalls(s).every((c) => c === `systemctl ${LIST_ARGV}` || / GetUnit s devos-sandboxd\.(service|socket|timer|path)$/.test(c)), `${label}: only the manager's exact reads`);
}

test("w3-b2b-1a-i (AT16w-1a-i-a): a unit the manager holds, a `current` link, or a manager read not proved fails `installed` before anything is staged", { timeout: 120_000 }, () => {
  const cases = [
    ["a listed unit", { SD_LIST: "devos-sandboxd.service loaded active running x\n" }, () => {}],
    // The PR473-r1 cases, carried forward: any unit the pattern lists, whatever its state or type, and a read that never answers.
    ["a listed not-found unit", { SD_LIST: "devos-sandboxd.service not-found inactive dead devos-sandboxd.service\n" }, () => {}],
    ["a listed masked unit", { SD_LIST: "devos-sandboxd.service masked inactive dead devos-sandboxd.service\n" }, () => {}],
    ["a listed failed unit", { SD_LIST: "devos-sandboxd.service loaded failed failed x\n" }, () => {}],
    ["a listed socket unit", { SD_LIST: "devos-sandboxd.socket loaded active listening x\n" }, () => {}],
    ["a held alias", { SD_HELD: "devos-sandboxd.socket" }, () => {}],
    ["a held timer", { SD_HELD: "devos-sandboxd.timer" }, () => {}],
    ["a held service", { SD_HELD: "devos-sandboxd.service" }, () => {}],
    ["a held path", { SD_HELD: "devos-sandboxd.path" }, () => {}],
    ["a failed list-units", { SD_FAIL: "list-units" }, () => {}],
    ["a failed GetUnit", { SD_FAIL: "busctl" }, () => {}],
    // Codex PR488-r1 (the PR473-r2 cases): a GetUnit that never answers (its time limit), a NoSuchUnit text naming another
    // unit, and the expected text with exit 0 are each a read not proved.
    ["a NoSuchUnit text for another unit", { SD_GETUNIT: "other" }, () => {}],
    ["the NoSuchUnit text with exit 0", { SD_GETUNIT: "exit0" }, () => {}],
    ["a current link", {}, (p) => { mkdirSync(path.join(p, "root/.devos/sandbox"), { recursive: true }); symlinkSync("builds/old", path.join(p, "root/.devos/sandbox/current")); }],
  ];
  for (const [label, env, pre] of cases) refusedBeforeStaging(label, env, pre);
});

// Codex PR488-r2 (low, floor-guard fg-2e884cd2d1): each read that never answers waits out its own time limit, so each has
// its own test within the 120 s ceiling.
test("w3-b2b-1a-i (AT16w-1a-i-a, the PR473-r1 case): a `list-units` read that never answers fails `installed` before anything is staged", { timeout: 120_000 }, () => {
  refusedBeforeStaging("a list-units that never answers", { SD_LIST_HANG: "1" });
});

test("w3-b2b-1a-i (AT16w-1a-i-a, Codex PR488-r1): a `GetUnit` read that never answers fails `installed` before anything is staged", { timeout: 120_000 }, () => {
  refusedBeforeStaging("a GetUnit that never answers", { SD_GETUNIT: "hang" });
});

test("w3-b2b-1a-ii (AT16w-1a, Codex PR484-r3 (1)): the reset is best effort; the halt is proved by the manager's reads", { timeout: 120_000 }, () => {
  // systemd collected the stopped unit before the reset (NoSuchUnit): the manager holds nothing, so the halt is proved.
  const g = halting({ SD_GC: "1" });
  assert.equal(g.r.stderr, "sandboxd-install-failed enable\nsandboxd-install-halted\n");
  assert.deepEqual(readdir(path.join(g.root, "builds")), []);
  // A failed unit the reset cleared: proved.
  const r = halting({ SD_FAILED_HELD: "1" });
  assert.equal(r.r.stderr, "sandboxd-install-failed enable\nsandboxd-install-halted\n");
  // A failed unit the manager still holds after a failed reset: `held_none` fails, so the halt is not proved.
  const h = halting({ SD_FAILED_HELD: "1", SD_FAIL: "reset-failed" });
  assert.equal(h.r.stderr, "sandboxd-install-failed enable\nsandboxd-install-halt-unproven\n");
  assert.equal(readdir(path.join(h.root, "builds")).length, 1, "the build is kept");
});

test("w3-b2b-1a-ii (AT16w-1a, Codex PR484-r3 (2)): the launcher lock file the proof start made is removed by the halt; one that was there is kept", { timeout: 120_000 }, () => {
  const s = halting();
  assert.equal(s.r.stderr, "sandboxd-install-failed enable\nsandboxd-install-halted\n");
  assert.ok(!existsSync(path.join(s.prefix, "root/.devos/sandboxd.lock")), "made by this run, removed");
  const k = halting({}, (p) => { mkdirSync(path.join(p, "root/.devos"), { recursive: true }); writeFileSync(path.join(p, "root/.devos/sandboxd.lock"), ""); });
  assert.equal(k.r.stderr, "sandboxd-install-failed enable\nsandboxd-install-halted\n");
  assert.ok(existsSync(path.join(k.prefix, "root/.devos/sandboxd.lock")), "not made by this run, kept");
});

test("w3-b2b-1a (AT16w-1a, Codex PR481-r3 (1)): a temp file whose creating step fails after it made the file is still the halt's to remove", { timeout: 60_000 }, () => {
  // A fake `cat` that fails after the shell's exclusive redirect has made the unit's temp file (as a `mktemp` that stalls
  // before printing did): the name was recorded before the step, so the halt removes it and proves itself.
  const s = install({}, (p) => {
    writeFileSync(path.join(path.dirname(p), "bin/cat"), `#!/bin/sh\ncase "$*" in *sandboxd/devos-sandboxd.service) exit 1 ;; esac\nexec /bin/cat "$@"\n`);
    chmodSync(path.join(path.dirname(p), "bin/cat"), 0o755);
  });
  assert.equal(s.r.status, 1);
  assert.equal(s.r.stderr, "sandboxd-install-failed unit\nsandboxd-install-halted\n");
  assert.deepEqual(readdir(path.join(s.prefix, "etc/systemd/system")).filter((n) => n.startsWith("devos-sandboxd.service")), [], "the temp file is removed");
  assert.deepEqual(readdir(path.join(s.root, "builds")), []);
});

test("w3-b2b-1a (AT16w-1a, Codex PR481-r3 (1)): by source, no name is learned from a command's output and every temp file is made exclusively", () => {
  const src = readFileSync(path.join(REPO, "scripts/server/install-sandboxd.sh"), "utf8").split("\n").filter((l) => !/^\s*#/.test(l)).join("\n");
  assert.ok(!/\bmktemp\b/.test(src), "no mktemp");
  assert.match(src, /\n  UNIT_TMP="\$UNIT\.\$BUILD\.tmp"\n  \{ fsx sh -c 'set -C; cat -- "\$1" > "\$2"' sh /);
  assert.match(src, /\n  DROPIN_TMP="\$DROPIN\.\$BUILD\.tmp"\n/);
  // Codex PR501-r1: the drop-in is written by \`bx\`'s own \`sh\`, still exclusively (\`set -C\`) into the recorded temp name.
  assert.match(src, /\n  \{ fsx sh -c 'set -C; printf "\[Service\]\\n[^']*" "\$2" "\$2" > "\$1"' sh "\$DROPIN_TMP" "\$NEWB" \\\n/);
});

test("w3-b2b-1a-i (AT16w-1a-i-a): an argument other than exactly `--install` fails `setup` with nothing made", { timeout: 60_000 }, () => {
  for (const ARGS of [["--Install"], ["--install", "--install"], ["install"], [""]]) {
    const s = setup({ ARGS });
    assert.equal(s.r.status, 1, JSON.stringify(ARGS));
    assert.equal(s.r.stderr, "sandboxd-install-failed setup\n", JSON.stringify(ARGS));
    assert.deepEqual(s.calls, [], JSON.stringify(ARGS));
    assert.ok(!existsSync(s.root), JSON.stringify(ARGS));
  }
});

test("w3-b2b-1a-i (AT16w-1a-i-a, Codex PR484-r1 (2)): by source, the staging steps after the lock are time-limited in the installing run", () => {
  const src = readFileSync(path.join(REPO, "scripts/server/install-sandboxd.sh"), "utf8");
  assert.match(src, /\nix\(\) \{ if \[ "\$MODE" = install \]; then timeout --kill-after=5 30 "\$@"; else "\$@"; fi; \}\n/);
  const after = [src.slice(src.indexOf("\nreal_is() {"), src.indexOf("\n", src.indexOf("\nreal_is() {") + 1)), src.slice(src.indexOf("flock -n 9"), src.indexOf('if [ "$MODE" = install ]; then\n  BUILD_GONE=2\n  bx 70 "$DOCKER" rmi'))].join("\n").split("\n").filter((l) => !/^\s*#/.test(l));
  assert.ok(after.some((l) => /realpath/.test(l)), "real_is is checked");
  assert.ok(after.some((l) => /\bchmod 0700 "\$STAGE\/node"/.test(l)), "the slice reaches the end of staging");
  // Codex PR486-r2 (3): the staging run's group lookup is main's line word for word (AT16s); it runs only when MODE is not
  // install, which the group test below proves by running the block.
  const stagingGroup = "    getent group devos-sandbox >/dev/null || groupadd --system devos-sandbox >/dev/null 2>&1 || fail group";
  assert.equal(after.filter((l) => l === stagingGroup).length, 1);
  for (const l of after.filter((x) => x !== stagingGroup)) for (const m of l.matchAll(/(^|[\s{(;&|!])(mkdir|chmod|od|tr|date|realpath|getent|groupadd)\s/g)) {
    const pre = l.slice(0, m.index + m[1].length);
    assert.ok(/(\bix |timeout --kill-after=\d+ \d+ )$/.test(pre), l);
  }
});

test("w3-b2b-1a-i (AT16w-1a-i-a, Codex PR484-r2 (3)): by source, the build id's two reads are judged one by one", () => {
  const src = readFileSync(path.join(REPO, "scripts/server/install-sandboxd.sh"), "utf8");
  assert.match(src, /\nt="\$\(ix date -u \+%Y%m%d%H%M%S\)" \|\| fail setup\nr="\$\(ix od -An -N4 -tx1 \/dev\/urandom \| ix tr -d ' \\n'\)" \|\| fail setup\nB="i-\$t-\$r"\n/);
});

function lexists(f) { try { readlinkSync(f); return true; } catch { return false; } }

test("w3-b2b-1a-i (AT16w-1a-i-a, AT16s, Codex PR486-r2 (3)): the group lookup is unchanged in the staging run; in `--install` only getent's exit 2 makes the group", { timeout: 60_000 }, () => {
  const src = readFileSync(path.join(REPO, "scripts/server/install-sandboxd.sh"), "utf8");
  assert.ok(src.includes("\n    getent group devos-sandbox >/dev/null || groupadd --system devos-sandbox >/dev/null 2>&1 || fail group\n"), "the staging run keeps main's line word for word");
  const start = src.indexOf('if [ -z "$P" ]; then\n  if [ "$MODE" = install ]; then');
  assert.ok(start > 0);
  const block = src.slice(start, src.indexOf("\nfi\n", start) + 4);
  const dir = mkdtempSync(path.join(os.tmpdir(), "devos-grp-"));
  made.push(dir);
  const bin = path.join(dir, "bin");
  mkdirSync(bin);
  const log = path.join(dir, "log");
  writeFileSync(path.join(bin, "getent"), `#!/bin/sh\necho "getent $*" >> "${log}"\n[ -n "$GETENT_HANG" ] && exec ${REAL_SLEEP} 60\nexit "$GETENT_RC"\n`);
  writeFileSync(path.join(bin, "groupadd"), `#!/bin/sh\necho "groupadd $*" >> "${log}"\nexit 0\n`);
  chmodSync(path.join(bin, "getent"), 0o755);
  chmodSync(path.join(bin, "groupadd"), 0o755);
  const run = (mode, env) => {
    rmSync(log, { force: true });
    const prog = `set -euo pipefail; P=""; MODE=${mode}; fail() { echo "fail $1"; exit 1; }\nix() { if [ "$MODE" = install ]; then timeout --kill-after=1 2 "$@"; else "$@"; fi; }\n${block}echo ok\n`;
    const r = spawnSync(REAL_BASH, ["-c", prog], { encoding: "utf8", timeout: 20_000, env: { PATH: `${bin}:${process.env.PATH}`, GETENT_RC: "0", ...env } });
    return { out: r.stdout.trim(), calls: existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [] };
  };
  assert.deepEqual(run("install", { GETENT_RC: "0" }), { out: "ok", calls: ["getent group devos-sandbox"] });
  assert.deepEqual(run("install", { GETENT_RC: "2" }), { out: "ok", calls: ["getent group devos-sandbox", "groupadd --system devos-sandbox"] });
  assert.deepEqual(run("install", { GETENT_RC: "1" }), { out: "fail group", calls: ["getent group devos-sandbox"] });
  assert.deepEqual(run("install", { GETENT_HANG: "1" }), { out: "fail group", calls: ["getent group devos-sandbox"] }, "a timed-out lookup never makes the group");
  // The staging run: main's behaviour (any failed lookup makes the group), with no time limit.
  assert.deepEqual(run("stage", { GETENT_RC: "1" }), { out: "ok", calls: ["getent group devos-sandbox", "groupadd --system devos-sandbox"] });
  assert.deepEqual(run("stage", { GETENT_RC: "0" }), { out: "ok", calls: ["getent group devos-sandbox"] });
  assert.ok(!/timeout/.test(block.split("\n").find((l) => l.includes("getent") && !l.includes("ix ")) ?? ""), "no time limit in the staging run");
});

test("w3-b2b-1a-i (AT16w-1a-i-a, AT16w-1a, Codex PR488-r3 (1)): `--install` never ends with only its expected reason while this run's tags or build directory remain; a release that fails is reported", { timeout: 120_000 }, () => {
  // w3-b2b-1a-ii: the installing run ends in the transaction. Before the publish, a failed `rmi` of the build tag fails
  // `cleanup`, as the staging run's does; after the proved halt a failed release of the build directory prints
  // `sandboxd-install-release-failed`. So `enable` with only the halt's line means everything was released.
  for (const [label, env, want, stageWant] of [
    ["a failed rmi", { FAIL_RMI: "1" }, "sandboxd-install-failed cleanup\n"],
    // Codex PR491-r1 (1): a build-directory removal that fails, or that exits 0 but leaves the directory, is reported; the
    // staging run keeps its AT16s removal and prints only `cleanup`.
    ["a failed build-directory removal", { FAIL_RM_BUILD: "1" }, "sandboxd-install-failed enable\nsandboxd-install-halted\nsandboxd-install-release-failed\n", "sandboxd-install-failed cleanup\n"],
    ["a removal that leaves the build directory", { KEEP_RM_BUILD: "1" }, "sandboxd-install-failed enable\nsandboxd-install-halted\nsandboxd-install-release-failed\n", "sandboxd-install-failed cleanup\n"],
    ["a good release", {}, "sandboxd-install-failed enable\nsandboxd-install-halted\n"],
  ]) {
    const st = setup(env);
    const s = halting(env);
    assert.equal(s.r.status, 1, label);
    assert.equal(s.r.stderr, want, label);
    if (want === "sandboxd-install-failed enable\nsandboxd-install-halted\n") assert.deepEqual(readdir(path.join(s.root, "builds")), [], `${label}: everything released`);
    if (stageWant || want.includes("cleanup")) assert.equal(st.r.stderr, stageWant ?? want, `${label}: the staging run reports cleanup too`);
  }
  // By source: the build tag's checked `rmi` comes before the first change the transaction makes, `enable` after
  // the proved start, and the installing run's only removal of a build is the EXIT trap's `release` (w3-b2b-1b: the tail is
  // the staging run's alone).
  const src = readFileSync(path.join(REPO, "scripts/server/install-sandboxd.sh"), "utf8").split("\n");
  const at = (re) => src.findIndex((l) => re.test(l));
  const rmiBuild = at(/^  bx 70 "\$DOCKER" rmi "devos-sandboxd-build:\$BUILD" \|\| \{ BUILD_GONE=0; fail cleanup; \}$/);
  const firstChange = at(/^  if \[ "\$DDIR_MADE" = 1 \]; then fsx mkdir/);
  const started = at(/^  answers \|\| fail start-unanswered$/);
  const unfinished = at(/^  sc enable --no-reload devos-sandboxd\.service \|\| fail enable$/);
  const rel = at(/^  \[ -z "\$RELFAIL" \] && release|^    if \[ -z "\$RELFAIL" \] && release; then return 0; fi$/);
  assert.ok(rmiBuild >= 0 && firstChange >= 0 && started >= 0 && unfinished >= 0 && rel >= 0, `rmiBuild=${rmiBuild} firstChange=${firstChange} started=${started} unfinished=${unfinished} rel=${rel}`);
  assert.ok(rmiBuild < firstChange && started < unfinished);
  assert.ok(!src.some((l) => l.includes("install-unfinished") && !l.trim().startsWith("#")), "no run ends unfinished on purpose any more");
  // Codex PR488-r3 (low): a full stdout pipe still runs the installing run.
  const f = halting({ STDOUT: "full" });
  assert.equal(f.r.stderr, "sandboxd-install-failed enable\nsandboxd-install-halted\n");
});

// ---------------------------------------------------------------------------------------------------------------------
// M3.1 w3-b2b-1a-i-b (AT16w-1a-i-b), design note "The trap shell makes no unbounded step and signals no process by number"
// (after the review-round limit on #492): the installing run's bounded, reported release of its build directory.
const scriptSrc = () => readFileSync(path.join(REPO, "scripts/server/install-sandboxd.sh"), "utf8");
const releaseBody = () => {
  const src = scriptSrc();
  return src.slice(src.indexOf("release() {\n"), src.indexOf("\n}\n", src.indexOf("release() {\n"))).split("\n").filter((l) => !/^\s*#/.test(l)).join("\n");
};
// The reporter coproc's body, and the rest of the release (this shell's own part).
const reporterBody = () => {
  const body = releaseBody();
  const a = body.indexOf("coproc _sbd_r {\n");
  const b = body.indexOf("\n    }\n", a);
  assert.ok(a >= 0 && b > a, "the release has one reporter coproc");
  return { reporter: body.slice(a + "coproc _sbd_r {\n".length, b), own: body.slice(0, a) + body.slice(b + "\n    }\n".length) };
};
// Codex PR495-r2 (1): each step is its \`timeout\`'s direct child with a kill-after, so a TERM sent to \`timeout\` is followed by
// KILL within 1 s; removal within 69 s (59 s before Codex PR499-r3), check within 4 s.
// Codex PR499-r3, design note "The removal's bound starts before \`go\`": the removal is launched under its running \`timeout\`
// before \`r\`, and its \`sh\` execs \`rm\` only after \`go\`; its verdict is \`timeout\`'s status line \`e0\`, read with a bound.
const RELEASE_RM = `printf 'go\\n' >&"$_sbd_l"\n      exec {_sbd_l}>&-\n      if read -r -t 75 -u "$_sbd_t" _sbd_o && [ "$_sbd_o" = e0 ]; then _sbd_g=0; fi\n      exec {_sbd_t}<&-\n      _sbd_o=""\n      _sbd_f="\${STAGE%/*}"`;
// Codex PR495-r2 (2): absence is proved only by a parent listing that exited 0, starts with the parent and lacks the path.
// Codex PR499-r1: the listing is read from the reporter's own coproc with a bounded builtin read, never by waiting for
// end-of-file in a command substitution, and proves only with its status line \`e0\`.
const RELEASE_OK = `if [ "$_sbd_g" = 0 ]; then\n        coproc _sbd_L { read -r _sbd_g || exit 0; [ "$_sbd_g" = go ] || exit 0; timeout -s KILL -k 1 3 find -P "$_sbd_f" -maxdepth 1 -print; printf 'e%d\\n' "$?"; }\n        _sbd_k=""\n        if [ -n "\${_sbd_L[0]-}" ] && [ -n "\${_sbd_L[1]-}" ] && exec {_sbd_q}<&"\${_sbd_L[0]-}" && exec {_sbd_k}>&"\${_sbd_L[1]-}"; then\n          printf 'go\\n' >&"$_sbd_k"\n          exec {_sbd_k}>&-\n          if IFS= read -r -d '' -t 5 -u "$_sbd_q" _sbd_o; then :; elif [ "$?" -gt 128 ]; then _sbd_o=""; fi\n        fi\n      fi\n      case "$_sbd_o" in *$'\\n'e0$'\\n') _sbd_o="\${_sbd_o%$'\\n'e0$'\\n'}" ;; *) _sbd_o="" ;; esac\n      if [ "$_sbd_g" = 0 ] && [ -n "$_sbd_o" ] && [ "\${_sbd_o%%$'\\n'*}" = "$_sbd_f" ]; then\n        case $'\\n'"$_sbd_o"$'\\n' in *$'\\n'"$STAGE"$'\\n'*) printf 'x1\\n' ;; *) printf 'x0\\n' ;; esac\n      else printf 'x1\\n'; fi`;

test("w3-b2b-1a-i-b (AT16w-1a-i-b, AT16v, Codex PR481-r3 (3), PR486-r1 (1)): a staging failure, or one after the proved start, releases the build directory through a removal that ignores the signals", { timeout: 120_000 }, () => {
  // KILL_AT_RM sends SIGTERM to \`rm\`, to the reporter and to the installer's EXIT trap shell, as a signal to the run's
  // process group would; \`timeout\` leads its own group, so it is passed over (Codex PR495-r3; a TERM sent to \`timeout\` by
  // pid fails the release closed, its own case below). \`rm\` runs with the signal ignored (\`env --ignore-signal\`) and the
  // others ignore it, so the removal empties \`builds\`, \`timeout\` exits 0 and the listing proves the release.
  const s = install({ FAIL: "build", KILL_AT_RM: "1" });
  assert.equal(s.r.status, 1);
  assert.equal(s.r.stderr, "sandboxd-install-failed build-launcher\n");
  assert.deepEqual(readdir(path.join(s.root, "builds")), [], "the build directory is removed");
  // w3-b2b-1a-ii (AT16w-1a): a failure after the proved start, where the halt's line comes before the release.
  const u = halting({ KILL_AT_RM: "1" });
  assert.equal(u.r.stderr, "sandboxd-install-failed enable\nsandboxd-install-halted\n");
  assert.deepEqual(readdir(path.join(u.root, "builds")), []);
  // By source: the one removal, with the signals ignored by `env` right before `rm`, bounded by its parent `timeout`.
  const { reporter } = reporterBody();
  assert.ok(reporter.includes(RELEASE_RM), reporter);
  // Codex PR495-r1 (2), r2, r3: the absence check is the reporter's, bounded on its own (4 s) after the removal's 69 s;
  // \`x0\` only when the removal's \`timeout\` exited 0 and the listing proved absence. \`rm\` stays \`timeout\`'s direct child:
  // uutils \`timeout -s KILL\` kills only that child.
  assert.ok(reporter.includes(RELEASE_OK), reporter);
  assert.equal((releaseBody().match(/\brm\b/g) || []).length, 1, "one rm");
  // Codex PR499-r2, design note "No coproc can end before its pipe ends are duplicated": every coproc of the release waits
  // for \`go\` on its stdin before its first external step, and its reader sends \`go\` only after duplicating both ends.
  const body = releaseBody();
  const starts = [...body.matchAll(/coproc (_sbd_[A-Za-z]+) \{/g)];
  assert.deepEqual(starts.map((m) => m[1]), ["_sbd_r", "_sbd_R", "_sbd_L"], "the release has exactly the reporter, removal and listing coprocs");
  // Codex PR499-r3: the removal coproc's first step is its bounding \`timeout\` (the timer must run before \`go\`); its \`sh\`
  // waits for \`go\` before the exec of \`rm\`, and its reader passes \`go\` on only after it got \`go\` itself.
  assert.ok(body.includes(`coproc _sbd_R { exec 3<&-; timeout -s KILL -k 1 68 env --ignore-signal=INT,TERM,HUP sh -c 'printf "r\\n"; IFS= read -r _sbd_g || exit 1; [ "$_sbd_g" = go ] || exit 1; exec rm -rf -- "$1" </dev/null >&2' sh "$STAGE"; printf 'e%d\\n' "$?"; }`), "the removal coproc");
  const rDups = 'exec {_sbd_t}<&"${_sbd_R[0]-}" && exec {_sbd_l}>&"${_sbd_R[1]-}"';
  assert.ok(body.indexOf(rDups) > 0 && body.indexOf(`printf 'go\\n' >&"$_sbd_l"`) > body.indexOf('[ "$_sbd_g" = go ] || exit 0'), "go is passed on only after go");
  for (const m of starts.filter((x) => x[1] !== "_sbd_R")) {
    // The removal coproc's launch is excluded: its \`timeout\` must start before \`go\`, and its \`sh\` waits for \`go\` (above).
    const rest = body.slice(m.index).replace(/coproc _sbd_R \{[^\n]*\n/, "");
    const firstStep = rest.search(/\btimeout\b/);
    const wait = rest.indexOf('read -r _sbd_g || exit 0');
    const isGo = rest.indexOf('[ "$_sbd_g" = go ] || exit 0');
    assert.ok(wait > 0 && isGo > wait && isGo < firstStep, `${m[1]} waits for go before its first external step`);
    const dups = `exec {_sbd_q}<&"\${${m[1]}[0]-}" && exec {_sbd_k}>&"\${${m[1]}[1]-}"`;
    const at = body.indexOf(dups);
    assert.ok(at > m.index, `${m[1]}'s reader dups both ends with defaults`);
    assert.ok(body.indexOf(`printf 'go\\n' >&"$_sbd_k"`, at) > at, `${m[1]}'s reader sends go to its own copy after the dups`);
  }
  // The staging run keeps its AT16s removal, and no run makes a FIFO.
  const st = setup({ FAIL: "build", FAIL_RM_BUILD: "1" });
  assert.equal(st.r.stderr, "sandboxd-install-failed build-launcher\n");
  assert.equal(readdir(path.join(st.root, "builds")).length, 1);
  assert.ok(!/mkfifo|\bWAKE\b/.test(scriptSrc()), "no FIFO");
});

test("w3-b2b-1a-i-b (AT16w-1a-i-b, Codex PR486-r1 (2)): a removal that fails prints `sandboxd-install-release-failed` after the run's own line", { timeout: 60_000 }, () => {
  // w3-b2b-1a-ii (AT16w-1a): with no staging failure the run ends in the transaction (a failed `enable`, then the
  // proved halt), and the EXIT trap's release after the halt is the one that fails and is reported.
  const s = halting({ FAIL_RM_BUILD: "1" });
  assert.equal(s.r.status, 1);
  assert.equal(s.r.stderr, "sandboxd-install-failed enable\nsandboxd-install-halted\nsandboxd-install-release-failed\n");
  assert.equal(readdir(path.join(s.root, "builds")).length, 1, "what it could not remove is still there, and said so");
  const f = install({ FAIL: "build", FAIL_RM_BUILD: "1" });
  assert.equal(f.r.stderr, "sandboxd-install-failed build-launcher\nsandboxd-install-release-failed\n");
  // Codex PR495-r3: a removal that removes the directory but exits non-zero fails \`cleanup\` and the release.
  const rf = install({ FAIL: "build", RM_THEN_FAIL: "1" });
  assert.equal(rf.r.stderr, "sandboxd-install-failed build-launcher\nsandboxd-install-release-failed\n");
  assert.deepEqual(readdir(path.join(rf.root, "builds")), [], "the directory is gone, yet the failed removal is reported");
  const rt = halting({ RM_THEN_FAIL: "1" });
  assert.equal(rt.r.stderr, "sandboxd-install-failed enable\nsandboxd-install-halted\nsandboxd-install-release-failed\n");
  // A removal that exits 0 but leaves the directory is caught by the absence check.
  const k = install({ FAIL: "build", KEEP_RM_BUILD: "1" });
  assert.equal(k.r.stderr, "sandboxd-install-failed build-launcher\nsandboxd-install-release-failed\n");
  // The staging run keeps its AT16s removal (no new line).
  const st = setup({ FAIL: "build", FAIL_RM_BUILD: "1" });
  assert.equal(st.r.stderr, "sandboxd-install-failed build-launcher\n");
});

test("w3-b2b-1a-i-b (AT16w-1a-i-b, Codex PR486-r2 (1), PR492-r2, PR492-r3 (1), (3)): a slow removal is waited for by a bounded builtin read; this shell signals nothing, waits on nothing and touches no path until the reporter's status", { timeout: 60_000 }, () => {
  const w = halting({ SLOW_RM: "1" });
  assert.equal(w.r.stderr, "sandboxd-install-failed enable\nsandboxd-install-halted\n");
  assert.deepEqual(readdir(path.join(w.root, "builds")), []);
  const { reporter, own } = reporterBody();
  // Codex PR492-r3 (3): no `kill` and no `wait` anywhere in the release; only `timeout`, `rm`'s unreaping parent, signals it.
  assert.ok(!/\bkill\b|\bwait\b/.test(reporter + own), "no signal by pid and no wait");
  // Codex PR492-r2 (2): no wall clock, no /proc/uptime, no pause loop.
  assert.ok(!/SECONDS|uptime|while/.test(own), own);
  // Codex PR492-r3 (1): this shell's own part opens no path until the status is read: its only redirections are the
  // dup of the coproc's read end, the `go` line to the coproc and the close of its copy; the absence check comes after.
  const ownLines = own.split("\n").map((l) => l.trim());
  const read = ownLines.indexOf('if read -r -t 120 -u "$_sbd_q" _sbd_l && [ "$_sbd_l" = x0 ]; then _sbd_x=0; fi');
  assert.ok(read >= 0, own);
  const before = ownLines.slice(ownLines.indexOf("_sbd_x=1"), read).join("\n");
  assert.ok(!/\/proc|\/dev\/|\$STAGE|\[ -[epL] /.test(before), before);
  assert.match(before, /if \[ -n "\$\{_sbd_r\[0\]-\}" \] && \[ -n "\$\{_sbd_r\[1\]-\}" \] && exec \{_sbd_q\}<&"\$\{_sbd_r\[0\]-\}" && exec \{_sbd_k\}>&"\$\{_sbd_r\[1\]-\}"; then\n\s*_sbd_l=""\n\s*if read -r -t 10 -u "\$_sbd_q" _sbd_l && \[ "\$_sbd_l" = r \]; then\n\s*printf 'go\\n' >&"\$_sbd_k"/);
  // Codex PR498-r1: bash may reap the reporter and unset `_sbd_r` at any point, so under `set -u` this shell never expands
  // an element of it without a default, and it closes both of its dups.
  // Pre-review low 1: any expansion of `_sbd_r` (bare, braced or indexed) without a `-` default is refused.
  assert.ok(!/\$_sbd_r\b|\$\{_sbd_r(\[[^\]]*\])?\}/.test(own), own);
  assert.ok(ownLines.includes('[ -z "$_sbd_k" ] || exec {_sbd_k}>&-') && ownLines.includes('[ -z "$_sbd_q" ] || exec {_sbd_q}<&-'), own);
  const check = ownLines.indexOf('if [ "$_sbd_x" = 0 ]; then');
  assert.ok(check > read, "the release is judged only on the reporter's status");
  // Codex PR498-r3, design note "The release is recorded as failed before bash forks for it": RELFAIL is set before the
  // reporter is forked and cleared only on `x0`, so a release that bash abandons after a failed `fork` is still one failed
  // try, which the EXIT trap reports without trying again.
  const relSet = ownLines.indexOf("RELFAIL=1");
  assert.ok(relSet > ownLines.indexOf("_sbd_x=1") && relSet < ownLines.indexOf("trap '' PIPE"), own);
  assert.deepEqual(ownLines.filter((l) => /RELFAIL=/.test(l)), ["RELFAIL=1", 'RELFAIL=""'], own);
  assert.ok(ownLines.indexOf('RELFAIL=""') > check, own);
  // Codex PR495-r1 (2): this shell makes no filesystem lookup of its own at all; the absence check is the reporter's.
  assert.ok(!/\[ (! )?-[epLdfrwx] /.test(own), own);
  // Codex PR495-r1 (1): the group redirects only fd 2 (already /dev/null), so bash saves no copy of the caller's stdout.
  assert.ok(!/\} 2>\/dev\/null >\/dev\/null/.test(releaseBody()), "no saved stdout");
  // Codex PR495-r1 (1): the reporter drops the install lock (fd 9), fd 8 and the trap's stderr fd with builtins first,
  // before it lists anything.
  const first = reporter.trim().split("\n").map((l) => l.trim());
  assert.deepEqual(first.slice(0, 3), ["exec 8>&- 9>&-", 'if [ -n "${_sbd_err-}" ]; then exec {_sbd_err}>&-; fi', "exec 3</dev/null"]);
  // Codex PR498-r5, design note "Nothing the reporter does after `go` is unbounded, and `go` is withheld unless the reporter
  // was ready in time": the listing and every fd change come before `r`; after `go` only the builtin dup of fd 3 and the
  // two bounded steps remain (no path, no glob, no loop).
  const list = first.indexOf("for _sbd_f in /proc/self/fd/*; do");
  const ready = first.indexOf("printf 'r\\n'");
  const go = first.indexOf("read -r _sbd_g || exit 0");
  // Codex PR499-r3: the removal coproc starts (its timer running) between the listing and \`r\`; \`r\` only when its \`sh\`
  // said it is ready, otherwise \`nofd\` and no \`go\` is ever read.
  const launch = first.findIndex((l) => l.startsWith("coproc _sbd_R { exec 3<&-; timeout -s KILL -k 1 68 env --ignore-signal=INT,TERM,HUP sh -c "));
  assert.ok(list > 2 && launch > list && ready > launch && go === ready + 5, reporter);
  assert.deepEqual(first.slice(ready + 1, go), ["else", "printf 'nofd\\n'", "exit 0", "fi"]);
  assert.equal(first[go + 1], '[ "$_sbd_g" = go ] || exit 0');
  assert.equal(first[go + 2], "exec <&3 3<&-");
  const after = first.slice(go + 1).join("\n");
  assert.ok(!/\/proc|\/dev\/|\bfor\b|\bwhile\b|\beval\b|\$\(/.test(after), after);
  assert.equal((after.match(/\btimeout\b/g) || []).length, 1, after);
  // This shell sends `go` only after `r` arrived within its 10 s read, and waits 120 s for the status after it.
  const rRead = ownLines.indexOf('if read -r -t 10 -u "$_sbd_q" _sbd_l && [ "$_sbd_l" = r ]; then');
  assert.ok(rRead >= 0 && ownLines[rRead + 1] === "printf 'go\\n' >&\"$_sbd_k\"" && read > rRead + 1, own);
});

// Codex PR486-r3, PR492-r1 (1), (2): a removal that never ends (also one that closes its stdout first), in the EXIT trap
// after a staging failure or after a proved halt, is killed by `timeout` at 68 s (60 s before Codex PR499-r3), never waited
// for by this shell, reported once, and leaves nothing running.
const hangCase = (env, want) => {
  const t0 = Date.now();
  const hangDir = mkdtempSync(path.join(os.tmpdir(), "devos-rmhang-"));
  made.push(hangDir);
  const pidFile = path.join(hangDir, "pid");
  const key = env.CLOSED ? "RM_HANG_CLOSED" : "RM_HANG";
  const { CLOSED, ...rest } = env;
  const s = halting({ ...rest, [key]: pidFile, LIMIT_MS: 100_000 });
  const took = Date.now() - t0;
  assert.equal(s.r.status, 1, s.r.stderr);
  assert.equal(s.r.stderr, want);
  assert.ok(took >= 55_000 && took < 90_000, `bounded at about 68 s, once: ${took} ms`);
  const pid = readFileSync(pidFile, "utf8").trim();
  assert.match(pid, /^[0-9]+$/);
  // Pre-review of 1a-i-b (low 4): a killed process may stay a zombie until it is reaped, so "gone" is no /proc entry or
  // state Z, read for up to 5 s.
  const gone = () => { try { return / Z /.test(readFileSync(`/proc/${pid}/stat`, "utf8").replace(/^.*\)/, "")); } catch { return true; } };
  const until = Date.now() + 5_000;
  while (!gone() && Date.now() < until) spawnSync(REAL_SLEEP, ["0.1"]);
  assert.ok(gone(), "no removal left running");
  assert.equal(readdir(path.join(s.root, "builds")).length, 1, "the directory it could not remove is still there, and said so");
};

test("w3-b2b-1a-i-b (AT16w-1a-i-b, Codex PR486-r3): a removal that never ends is killed at 68 s by `timeout` and reported", { timeout: 120_000 }, () => {
  hangCase({ FAIL: "build" }, "sandboxd-install-failed build-launcher\nsandboxd-install-release-failed\n");
});

test("w3-b2b-1a-i-b (AT16w-1a-i-b, Codex PR492-r1 (1)): a removal that closes its stdout and then never ends is killed at 68 s and reported", { timeout: 120_000 }, () => {
  hangCase({ FAIL: "build", CLOSED: "1" }, "sandboxd-install-failed build-launcher\nsandboxd-install-release-failed\n");
});

// w3-b2b-1a-ii (AT16w-1a): an installing run with no staging failure ends in the transaction, so its stalled removal is the
// EXIT trap's release after the proved halt. A good install keeps its build (w3-b2b-1b), so no tail release exists. The bound (once, about 68 s) and the report are unchanged.
test("w3-b2b-1a-i-b (AT16w-1a-i-b, AT16w-1a, Codex PR492-r1 (2)): a stalled removal after a failed step and the proved halt is bounded once and reported", { timeout: 120_000 }, () => {
  hangCase({}, "sandboxd-install-failed enable\nsandboxd-install-halted\nsandboxd-install-release-failed\n");
});

test("w3-b2b-1a-i-b (AT16w-1a-i-b, Codex PR495-r2 (1)): a TERM sent to `timeout` while `rm` hangs with TERM ignored is followed by KILL within 1 s; nothing is left running", { timeout: 60_000 }, () => {
  // Without \`-k\`, uutils 0.10.0 forwards the TERM (ignored) and then waits for \`rm\` with no bound, and GNU waits out the
  // whole 69 s: either fails the time check below.
  const t0 = Date.now();
  const hangDir = mkdtempSync(path.join(os.tmpdir(), "devos-rmterm-"));
  made.push(hangDir);
  const pidFile = path.join(hangDir, "pid");
  const s = install({ FAIL: "build", RM_HANG_TERM: pidFile, LIMIT_MS: 50_000 });
  const took = Date.now() - t0;
  assert.equal(s.r.status, 1, s.r.stderr);
  assert.equal(s.r.stderr, "sandboxd-install-failed build-launcher\nsandboxd-install-release-failed\n");
  assert.ok(took < 30_000, `KILL follows the forwarded TERM within the kill-after: ${took} ms`);
  const pid = readFileSync(pidFile, "utf8").trim();
  assert.match(pid, /^[0-9]+$/);
  const gone = () => { try { return / Z /.test(readFileSync(`/proc/${pid}/stat`, "utf8").replace(/^.*\)/, "")); } catch { return true; } };
  const until = Date.now() + 5_000;
  while (!gone() && Date.now() < until) spawnSync(REAL_SLEEP, ["0.1"]);
  assert.ok(gone(), "no removal left running");
  assert.equal(readdir(path.join(s.root, "builds")).length, 1, "the directory it could not remove is still there, and said so");
});

test("w3-b2b-1a-i-b (AT16w-1a-i-b, Codex PR495-r2 (2)): a failed absence lookup never proves the release, even after a removal that worked", { timeout: 60_000 }, () => {
  // The removal empties \`builds\`, but the parent listing fails (as on EIO): not proved, so the release fails and says so.
  const f = install({ FAIL: "build", FAIL_FIND: "1" });
  assert.equal(f.r.status, 1, f.r.stderr);
  assert.equal(f.r.stderr, "sandboxd-install-failed build-launcher\nsandboxd-install-release-failed\n");
  assert.deepEqual(readdir(path.join(f.root, "builds")), [], "the removal itself worked");
  // Pre-review low 1: a listing that printed the parent and then failed is judged on its exit status alone.
  const late = install({ FAIL: "build", FAIL_FIND_LATE: "1" });
  assert.equal(late.r.stderr, "sandboxd-install-failed build-launcher\nsandboxd-install-release-failed\n");
  assert.deepEqual(readdir(path.join(late.root, "builds")), []);
  // With no staging failure (w3-b2b-1a-ii): the release after the proved halt fails and is reported once.
  const t = halting({ FAIL_FIND: "1" });
  assert.equal(t.r.stderr, "sandboxd-install-failed enable\nsandboxd-install-halted\nsandboxd-install-release-failed\n");
  // Codex PR499-r1: a listing whose pipe stays open after \`timeout\`'s KILL (here a child that escaped into its own session
  // holds it, as a \`find\` left in uninterruptible I/O would) is read with the reporter's 5 s bound, not waited for until
  // end-of-file: the release fails within seconds, not after the 30 s the holder lives.
  const t1 = Date.now();
  const hold = install({ FAIL: "build", FIND_HOLD: "1" });
  assert.equal(hold.r.stderr, "sandboxd-install-failed build-launcher\nsandboxd-install-release-failed\n");
  assert.ok(Date.now() - t1 < 25_000, `the listing's read is bounded: ${Date.now() - t1} ms`);
  // By source: no negated file test is left as the proof.
  const { reporter } = reporterBody();
  assert.ok(!/\[ ! -[eL] /.test(reporter), reporter);
});

test("w3-b2b-1a-i-b (AT16w-1a-i-b, Codex PR486-r2 (2), PR492-r1 (4)): `rm` holds only fds 0 to 2 on /dev/null, `timeout` only the removal coproc's pipes and /dev/null, and the reporter only pipes of the release besides them", { timeout: 60_000 }, () => {
  const fdDir = mkdtempSync(path.join(os.tmpdir(), "devos-fd-"));
  made.push(fdDir);
  const fdLog = path.join(fdDir, "fds");
  // A staging failure, so the build directory's only removal is the EXIT trap's release.
  const s = install({ FAIL: "build", FD_LOG: fdLog });
  assert.equal(s.r.stderr, "sandboxd-install-failed build-launcher\n");
  const caller = readFileSync(`${fdLog}.caller`, "utf8").trim();
  assert.ok(caller.length > 0, "the installer's fd 8 was read");
  // Codex PR499-r3: \`rm\` is \`env\`, then \`sh\`, after their execs, so its parent is still the bounding \`timeout\`.
  assert.match(readFileSync(`${fdLog}.argv`, "utf8"), /^timeout -s KILL -k 1 68 env --ignore-signal=INT,TERM,HUP sh -c .*exec rm -rf -- "\$1" <\/dev\/null >&2 sh \S+\/builds\/i-\S+ $/m, "rm's parent is the bounding timeout");
  // `ls -l` lines: "... <fd> -> <target>".
  const fds = (who) => readFileSync(`${fdLog}.${who}`, "utf8").split("\n").map((l) => l.match(/ ([0-9]+) -> (.*)$/)).filter(Boolean).map(([, fd, target]) => `${fd} ${target}`);
  const fakeRm = realpathSync(path.join(s.dir, "bin", "rm"));
  // The fake's own script file, which /bin/sh opens to read itself, is the fake's, not the removal's.
  assert.deepEqual(fds("rm").filter((l) => !l.endsWith(` ${fakeRm}`)).sort(), ["0 /dev/null", "1 /dev/null", "2 /dev/null"]);
  // Codex PR495-r1: while `rm` runs, no command substitution is open, so `timeout` and the reporter hold what they did.
  // Codex PR499-r3: \`timeout\` holds the removal coproc's two pipe ends (its \`sh\` read \`go\` and wrote its ready line
  // there) and fd 2 on /dev/null; the reporter holds fds 0 and 2 on /dev/null, its pipe as fd 1, and otherwise only pipes
  // (its read end of the removal coproc, and bash's own ends of it until bash reaps it).
  const tmo = fds("timeout").sort();
  assert.equal(tmo.length, 3, tmo.join("\n"));
  assert.match(tmo[0], /^0 pipe:\[[0-9]+\]$/);
  assert.match(tmo[1], /^1 pipe:\[[0-9]+\]$/);
  assert.equal(tmo[2], "2 /dev/null");
  const rep = fds("reporter").sort((x, y) => Number(x.split(" ")[0]) - Number(y.split(" ")[0]));
  assert.ok(rep.length >= 4 && rep.length <= 6, rep.join("\n"));
  assert.equal(rep[0], "0 /dev/null");
  assert.match(rep[1], /^1 pipe:\[[0-9]+\]$/);
  assert.equal(rep[2], "2 /dev/null");
  for (const l of rep.slice(3)) assert.match(l, /^[0-9]+ pipe:\[[0-9]+\]$/, l);
  for (const l of [...fds("rm"), ...fds("timeout"), ...rep]) {
    assert.ok(!l.endsWith(` ${caller}`), l);
    assert.ok(!/sandboxd-install\.lock$/.test(l), l);
  }
});

test("w3-b2b-1a-i-b (AT16w-1a-i-b, Codex PR492-r3 (2)): a reporter that cannot list its own descriptors starts nothing and fails the release", { timeout: 60_000 }, () => {
  // The reporter's own body, run by bash with its fd listing pointed at a path that does not exist (as an unreadable
  // /proc/self/fd would leave the glob unexpanded): it prints `nofd` and never runs `timeout` or `rm`.
  const { reporter } = reporterBody();
  assert.equal((reporter.match(/\/proc\/self\/fd\/\*/g) || []).length, 1);
  const dir = mkdtempSync(path.join(os.tmpdir(), "devos-nofd-"));
  made.push(dir);
  const bin = path.join(dir, "bin");
  mkdirSync(bin);
  const log = path.join(dir, "calls");
  // Codex PR499-r3: the fake \`timeout\` logs and then runs its command (after \`-s KILL -k 1 <n>\`), so the removal
  // coproc's \`sh\` can say it is ready and wait for \`go\`; the fake \`env\` logs and runs that \`sh\` (after its
  // \`--ignore-signal\` argument); \`rm\` only logs.
  for (const f of ["timeout", "rm", "env"]) {
    writeFileSync(path.join(bin, f), f === "timeout" ? `#!/bin/sh\necho timeout >> "${log}"\nshift 5\nexec "$@"\n` : f === "env" ? `#!/bin/sh\necho env >> "${log}"\nshift\nexec "$@"\n` : `#!/bin/sh\necho ${f} >> "${log}"\n`);
    chmodSync(path.join(bin, f), 0o755);
  }
  const stage = path.join(dir, "stage");
  mkdirSync(stage);
  const run = (listing) =>
    spawnSync(REAL_BASH, ["-c", `set -euo pipefail\n${reporter.replace("/proc/self/fd/*", listing)}`], {
      input: "go\n",
      encoding: "utf8",
      timeout: 30_000,
      env: { PATH: `${bin}:/usr/bin:/bin`, STAGE: stage },
    });
  const bad = run(path.join(dir, "no-such-dir/*"));
  assert.equal(bad.stdout, "nofd\n", bad.stderr);
  assert.ok(!existsSync(log), "nothing started");
  // The same body with the real listing starts the bounded removal; the fakes exit 0 without removing and print no
  // `ok`, so the release is not proved (Codex PR495-r1 (2): only the bounded absence check proves it).
  const good = run("/proc/self/fd/*");
  assert.equal(good.stdout, "r\nx1\n", good.stderr);
  // The removal's \`timeout\` and \`env\` (both started before \`r\`), its \`rm\` only after \`go\`, then the listing's \`timeout\`.
  assert.deepEqual(readFileSync(log, "utf8").trim().split("\n"), ["timeout", "env", "rm", "timeout"]);
});

test("w3-b2b-1a-i-b (AT16w-1a-i-b, Codex PR498-r5): a reporter whose descriptor listing stalls gets no `go`: the release fails within its 10 s ready bound and nothing is removed, even once the reporter is ready", { timeout: 60_000 }, () => {
  // The real `release`, run by bash with the reporter's listing delayed 13 s (as a stalled /proc/self/fd read would be),
  // past this shell's 10 s wait for \`r\`; the shell then stays alive 5 s more, so the late reporter prints \`r\` and waits.
  const src = scriptSrc();
  const a = src.indexOf("release() {\n");
  const fn = src.slice(a, src.indexOf("\n}\n", a) + 3);
  const LISTING = "for _sbd_f in /proc/self/fd/*; do";
  assert.equal(fn.split(LISTING).length, 2);
  const dir = mkdtempSync(path.join(os.tmpdir(), "devos-lateready-"));
  made.push(dir);
  const bin = path.join(dir, "bin");
  mkdirSync(bin);
  const log = path.join(dir, "calls");
  // Codex PR499-r3: the fake \`timeout\` logs and then runs its command, so the late reporter's removal coproc really
  // starts its \`env\` and \`sh\`, which must then never get \`go\` (no \`rm\`).
  for (const f of ["timeout", "rm", "env", "find"]) {
    writeFileSync(path.join(bin, f), f === "timeout" ? `#!/bin/sh\necho timeout >> "${log}"\nshift 5\nexec "$@"\n` : f === "env" ? `#!/bin/sh\necho env >> "${log}"\nshift\nexec "$@"\n` : `#!/bin/sh\necho ${f} >> "${log}"\n`);
    chmodSync(path.join(bin, f), 0o755);
  }
  const stage = path.join(dir, "builds", "i-late");
  mkdirSync(stage, { recursive: true });
  const late = fn.replace(LISTING, `"$REAL_SLEEP" 13; echo listed >> "$LOG"; ${LISTING}`);
  const script = `set -u\nSTAGE='${stage}'\nRELFAIL=""\n_sbd_err=""\n${late}\nrc=0; release || rc=$?\nprintf 'rc=%s RELFAIL=%s\\n' "$rc" "$RELFAIL"\n"$REAL_SLEEP" 5\n`;
  const t0 = Date.now();
  const r = spawnSync(REAL_BASH, ["-c", script], {
    encoding: "utf8",
    timeout: 45_000,
    env: { PATH: `${bin}:/usr/bin:/bin`, REAL_SLEEP, LOG: log },
  });
  assert.equal(r.stdout, "rc=1 RELFAIL=1\n", r.stderr);
  const took = Date.now() - t0;
  assert.ok(took >= 14_000 && took < 30_000, `the release ended at its 10 s ready bound: ${took} ms`);
  spawnSync(REAL_SLEEP, ["1"]);
  // The late reporter listed its fds and launched the removal's \`timeout\` (whose \`sh\` waits for \`go\`), but no \`go\`
  // came: it read end-of-file, so its \`sh\` (run by \`env\`) did too, and \`rm\` never ran.
  assert.deepEqual(readFileSync(log, "utf8").trim().split("\n"), ["listed", "timeout", "env"]);
  assert.ok(existsSync(stage), "nothing was removed");
});

test("w3-b2b-1a-i-b (AT16w-1a-i-b, Codex PR499-r3, design note \"The removal's bound starts before `go`\"): a removal whose `timeout` starts late gets no `go` and never removes anything, even after the run has reported", { timeout: 90_000 }, () => {
  // The real \`release\`, with the removal's \`timeout\` whose exec stalls 20 s (as one held up by filesystem I/O would be).
  // Its \`sh\` is not ready within the reporter's 8 s, so the reporter prints \`nofd\`, no \`go\` is sent and the release
  // fails at its 10 s ready bound; when the stalled \`timeout\` finally starts, its \`sh\` reads end-of-file and \`rm\` never
  // runs, so the directory is still there after the run has reported and released the lock.
  const src = scriptSrc();
  const a = src.indexOf("release() {\n");
  const fn = src.slice(a, src.indexOf("\n}\n", a) + 3);
  const dir = mkdtempSync(path.join(os.tmpdir(), "devos-execstall-"));
  made.push(dir);
  const bin = path.join(dir, "bin");
  mkdirSync(bin);
  const realTimeout = spawnSync("sh", ["-c", "command -v timeout"], { encoding: "utf8" }).stdout.trim();
  writeFileSync(path.join(bin, "timeout"), `#!/bin/sh\ncase "$*" in *" sh -c "*) "${REAL_SLEEP}" 20 ;; esac\nexec "${realTimeout}" "$@"\n`);
  chmodSync(path.join(bin, "timeout"), 0o755);
  const stage = path.join(dir, "builds", "i-stall");
  mkdirSync(stage, { recursive: true });
  const script = `set -u\nSTAGE='${stage}'\nRELFAIL=""\n_sbd_err=""\n${fn}\nrc=0; release || rc=$?\nprintf 'rc=%s RELFAIL=%s\\n' "$rc" "$RELFAIL"\n`;
  const t0 = Date.now();
  const r = spawnSync(REAL_BASH, ["-c", script], { encoding: "utf8", timeout: 60_000, env: { PATH: `${bin}:/usr/bin:/bin` } });
  assert.equal(r.stdout, "rc=1 RELFAIL=1\n", r.stderr);
  const took = Date.now() - t0;
  assert.ok(took < 18_000, `the release ended at its ready bound: ${took} ms`);
  // Wait until well after the stalled \`timeout\` started its \`sh\` (20 s from its exec).
  spawnSync(REAL_SLEEP, ["15"]);
  assert.ok(existsSync(stage), "nothing was removed after the run reported");
});

test("w3-b2b-1a-i-b (AT16w-1a-i-b, Codex PR500-r1 (medium)): a removal whose exec stalls after `go` is killed by its running `timeout` and never removes anything, even after the run has reported", { timeout: 120_000 }, () => {
  // The real \`release\` with the real \`timeout\`, \`env\` and \`find\`; only \`rm\` is a fake whose start stalls 80 s after
  // \`go\` (as an exec held up by filesystem I/O would), then runs the real \`rm\`. The removal's timer has run since before
  // \`go\`, so it kills the stalled \`rm\` at 68 s: the reporter's 75 s read gets \`e137\`, the release fails, and when the
  // 80 s have passed nothing is left that could remove the directory.
  const src = scriptSrc();
  const a = src.indexOf("release() {\n");
  const fn = src.slice(a, src.indexOf("\n}\n", a) + 3);
  const dir = mkdtempSync(path.join(os.tmpdir(), "devos-rmstall-"));
  made.push(dir);
  const bin = path.join(dir, "bin");
  mkdirSync(bin);
  writeFileSync(path.join(bin, "rm"), `#!/bin/sh\n"${REAL_SLEEP}" 80\nexec "${REAL_RM}" "$@"\n`);
  chmodSync(path.join(bin, "rm"), 0o755);
  const stage = path.join(dir, "builds", "i-rmstall");
  mkdirSync(stage, { recursive: true });
  const script = `set -u\nSTAGE='${stage}'\nRELFAIL=""\n_sbd_err=""\n${fn}\nrc=0; release || rc=$?\nprintf 'rc=%s RELFAIL=%s\\n' "$rc" "$RELFAIL"\n`;
  const t0 = Date.now();
  const r = spawnSync(REAL_BASH, ["-c", script], { encoding: "utf8", timeout: 100_000, env: { PATH: `${bin}:/usr/bin:/bin` } });
  const took = Date.now() - t0;
  assert.equal(r.stdout, "rc=1 RELFAIL=1\n", r.stderr);
  assert.ok(took >= 60_000 && took < 85_000, `the release ended at the removal's running bound: ${took} ms`);
  // Wait until well after the stalled \`rm\` would have started the real removal (80 s after \`go\`).
  const left = 90_000 - took;
  if (left > 0) spawnSync(REAL_SLEEP, [String(Math.ceil(left / 1000))]);
  assert.ok(existsSync(stage), "nothing was removed after the run reported");
});
test("w3-b2b-1 (AT16w-1, AT16b): a failure after the unit is published halts; only what the run made is removed, and a proved halt releases the build", { timeout: 120_000 }, () => {
  const cases = [
    ["unit-foreign", { SD_FOREIGN: "/etc/systemd/system/devos-sandboxd.service.d/zz.conf" }],
    ["start", { SD_FAIL: "start" }],
    ["start-exited", { SD_EXIT: "1" }],
    ["start-unanswered", { SD_NOANSWER: "1" }],
    ["start-foreign", { SD_EXE: "/usr/bin/node" }],
    ["exec-start", { SD_EXEC: '{"type":"a(sasasttttuii)","data":[]}' }],
    ["enable", { SD_FAIL: "enable" }],
    ["enable", { SD_ENABLE: "nothing" }],
  ];
  for (const [reason, env] of cases) {
    // Codex PR481-r1 (1): an operator's dangling wants link under another target passes the refusal and is never touched.
    const s = install(env, (p) => {
      mkdirSync(path.join(p, "etc/systemd/system/graphical.target.wants"), { recursive: true });
      symlinkSync("/etc/systemd/system/devos-sandboxd.service", path.join(p, "etc/systemd/system/graphical.target.wants/devos-sandboxd.service"));
    });
    assert.equal(s.r.status, 1, reason);
    assert.equal(s.r.stderr, `sandboxd-install-failed ${reason}\nsandboxd-install-halted\n`, reason);
    assert.equal(readlinkSync(path.join(s.prefix, "etc/systemd/system/graphical.target.wants/devos-sandboxd.service")), "/etc/systemd/system/devos-sandboxd.service", `${reason}: operator link kept`);
    assert.ok(!sdCalls(s).some((c) => c.startsWith("systemctl disable")), `${reason}: no disable`);
    for (const f of [unitPath(s), wantsPath(s), dropinPath(s), path.join(s.root, "current")]) assert.ok(!existsSync(f) && !lexists(f), `${reason}: ${f}`);
    assert.deepEqual(readdir(path.join(s.root, "builds")), [], `${reason}: build released`);
    assert.ok(s.calls.some((c) => c.startsWith("docker rmi") && c.includes("sandbox-agent")), `${reason}: tags released`);
    assert.ok(!s.wasAlive, `${reason}: nothing left running`);
    // Design note "Ask the manager what it loaded; do not predict it": a foreign load is refused before anything starts.
    if (reason !== "unit-foreign") assert.ok(sdCalls(s).includes("systemctl reset-failed devos-sandboxd.service"), `${reason}: reset after the proved stop`);
    // Codex PR481-r2 (1): a unit proved ours is sent `stop` even when it reads down (a queued start job is cancelled only so);
    // one never proved ours (unit-foreign) is never sent one.
    assert.equal(sdCalls(s).includes("systemctl stop devos-sandboxd.service"), reason !== "unit-foreign", `${reason}: stop`);
    if (reason === "unit-foreign") assert.ok(!sdCalls(s).includes("systemctl start devos-sandboxd.service") && !sdCalls(s).some((c) => c.startsWith("systemctl reset-failed")), "never started, never reset");
  }
});

test("w3-b2b-1 (AT16w-1): a unit file already at the unit's path is never replaced: `ln -T` refuses and the halt leaves it", { timeout: 60_000 }, () => {
  // The AT16s-i refusal reads the fixed path first; this case swaps a file in after it (a fake `ln` that plants one).
  const s = install({}, (p) => {
    writeFileSync(path.join(path.dirname(p), "bin/ln"), `#!/bin/sh\ncase "$*" in "-T -- "*devos-sandboxd.service) printf 'theirs\\n' > "$4" ;; esac\nexec /bin/ln "$@"\n`);
    chmodSync(path.join(path.dirname(p), "bin/ln"), 0o755);
  });
  assert.equal(s.r.status, 1);
  // The file it did not make is left, so the name still loads after the halt's reload: the halt cannot prove it, says so,
  // and keeps the build (fail closed).
  assert.equal(s.r.stderr, "sandboxd-install-failed unit\nsandboxd-install-halt-unproven\n");
  assert.equal(readFileSync(unitPath(s), "utf8"), "theirs\n");
  assert.ok(!sdCalls(s).some((c) => /^systemctl (start|stop|enable|disable)/.test(c)));
  assert.equal(readdir(path.join(s.root, "builds")).length, 1, "the build is kept");
  assert.ok(!s.calls.some((c) => c.startsWith("docker rmi") && c.includes("sandbox-agent")), "its tags are kept");
});
test("w3-b2b-1a-ii (AT16b, AT16w-1a, Codex PR503-r2): the halt is proved only when the manager finds no unit file of the launcher's name any more", { timeout: 120_000 }, () => {
  // A package's unit in another path, which the run's unit hid: not in the manager's memory (`list-units` and `GetUnit`
  // answer as on a free host), but it still loads. Only exit 0 with exactly \`not-found\` is proof.
  for (const [label, env] of [["a unit left in another path", { SD_LOADSTATE: "loaded\\n" }], ["a masked name", { SD_LOADSTATE: "masked\\n" }], ["an empty answer", { SD_LOADSTATE: "" }],
    ["more than the one word", { SD_LOADSTATE: "not-found\\nloaded\\n" }], ["a failed read", { SD_LOADSTATE_RC: "1" }]]) {
    const s = install({ SD_FAIL: "start", ...env });
    assert.equal(s.r.status, 1, label);
    assert.equal(s.r.stderr, "sandboxd-install-failed start\nsandboxd-install-halt-unproven\n", label);
    assert.ok(!existsSync(unitPath(s)), `${label}: the run's own unit is still removed`);
    assert.equal(readdir(path.join(s.root, "builds")).length, 1, `${label}: the build is kept`);
    assert.ok(!s.calls.some((c) => c.startsWith("docker rmi") && c.includes("sandbox-agent")), `${label}: its tags are kept`);
  }
  // The read is the last thing the halt asks the manager, after the reload, and no run asks it before the halt.
  const s = install({ SD_FAIL: "start" });
  assert.equal(s.r.stderr, "sandboxd-install-failed start\nsandboxd-install-halted\n");
  const c = sdCalls(s);
  assert.equal(c.at(-1), "systemctl show -p LoadState --value devos-sandboxd.service");
  assert.equal(c.filter((x) => x.includes("LoadState")).length, 1);
  assert.ok(c.lastIndexOf("systemctl daemon-reload") < c.length - 1);
});
/** One failure after the publish per row: its own reason, a proved halt, nothing left running, the build released. */
function eachHalts(cases) {
  for (const [label, reason, env] of cases) {
    const s = install(env);
    assert.equal(s.r.status, 1, label);
    assert.equal(s.r.stderr, `sandboxd-install-failed ${reason}\nsandboxd-install-halted\n`, label);
    assert.ok(!s.wasAlive, `${label}: nothing left running`);
    assert.deepEqual(readdir(path.join(s.root, "builds")), [], `${label}: build released`);
  }
}
test("w3-b2b-1a-ii (AT16w-1a, pre-review of the PR503-r2 fix): each wrong answer of the manager, and another main program, fails the install with its own reason, and the halt is proved", { timeout: 120_000 }, () => {
  eachHalts([
    ["another unit file loaded", "unit-foreign", { SD_FRAG: "/usr/lib/systemd/system/devos-sandboxd.service" }],
    ["a second name", "unit-foreign", { SD_NAMES: "devos-sandboxd.service other.service" }],
    ["a drop-in seen only after the proof drop-in is gone", "unit-foreign", { SD_FOREIGN_LATE: "/etc/systemd/system/service.d/zz.conf" }],
    ["a restart policy during the proof", "restart-policy", { SD_RESTART: "always" }],
    ["no restart policy after it", "restart-policy", { SD_RESTART_LATE: "no" }],
    ["a second invocation", "start-exited", { SD_INV: "d".repeat(32) }],
    ["a unit that is not running", "start-exited", { SD_SUB: "start-post" }],
    ["another main program", "start-foreign", { SD_CMD: "/usr/bin/node" }],
  ]);
});
test("w3-b2b-1a-ii (AT16b, AT16w-1a, pre-review of the PR503-r2 fix): each wrong form of the launcher's answer fails `start-unanswered`; the unit file's mode is 0644", { timeout: 120_000 }, () => {
  eachHalts([
    ["an `ok` that is not a boolean", "start-unanswered", { SD_ANSWER: '{"ok":"no"}\n' }],
    ["an answer with no line end", "start-unanswered", { SD_ANSWER: '{"ok":false}' }],
    ["bytes after the answer", "start-unanswered", { SD_ANSWER: '{"ok":false}\n{"ok":false}\n' }],
    ["an answer that is not UTF-8", "start-unanswered", { SD_ANSWER: '{"ok":false,"error":"\xff"}\n' }],
    ["a byte-order mark before the answer", "start-unanswered", { SD_ANSWER: '\xef\xbb\xbf{"ok":false}\n' }],
  ]);
  assert.equal(readFileSync(path.join(install().dir, "sd/mode"), "utf8"), "644\n", "the unit file's mode");
});

test("w3-b2b-1a-ii (AT16b, AT16w-1a, pre-review of the PR503-r2 fix): a stop that fails, a unit file replaced by another, and a unit the manager still lists each keep the halt unproven", { timeout: 120_000 }, () => {
  const kept = (s, reason, label) => {
    assert.equal(s.r.status, 1, label);
    assert.equal(s.r.stderr, `sandboxd-install-failed ${reason}\nsandboxd-install-halt-unproven\n`, label);
    assert.equal(readdir(path.join(s.root, "builds")).length, 1, `${label}: the build is kept`);
    assert.ok(!s.calls.some((c) => c.startsWith("docker rmi") && c.includes("sandbox-agent")), `${label}: its tags are kept`);
  };
  const stop = install({ SD_FAIL: "stop", SD_NOANSWER: "1" });
  kept(stop, "start-unanswered", "a stop that fails");
  assert.ok(stop.wasAlive, "the launcher still runs");
  assert.ok(existsSync(path.join(stop.prefix, "root/.devos/sandboxd.lock")), "a running launcher keeps its lock file");
  const swap = install({ SD_SWAP: "1" });
  kept(swap, "start", "a replaced unit file");
  assert.ok(existsSync(unitPath(swap)), "the other file is left");
  assert.ok(!sdCalls(swap).includes("systemctl stop devos-sandboxd.service"), "no stop for a unit not proved ours");
  kept(install({ SD_LIST_LATE: "devos-sandboxd@x.service loaded failed failed x", SD_NOANSWER: "1" }), "start-unanswered", "a listed unit");
});
test("w3-b2b-1 (AT16w-1, Codex PR481-r2 (2, 3)): a failed halt reload keeps the halt unproven; a failed tag release still removes the build directory", { timeout: 120_000 }, () => {
  // Every daemon-reload fails before it reaches the manager: the unit was never loaded, so the manager's answers
  // (inactive, not-found) would pass, but without a reload that succeeded they prove nothing.
  const s = install({ SD_FAIL: "daemon-reload" });
  assert.equal(s.r.stderr, "sandboxd-install-failed daemon-reload\nsandboxd-install-halt-unproven\n");
  assert.equal(readdir(path.join(s.root, "builds")).length, 1, "the build is kept");
  const r = install({ SD_FAIL: "start", FAIL_RMI_TAGS: "1" });
  assert.equal(r.r.stderr, "sandboxd-install-failed start\nsandboxd-install-halted\nsandboxd-install-release-failed\n");
  assert.deepEqual(readdir(path.join(r.root, "builds")), [], "the build directory is still removed");
  // By source (rebuilt on 1a-i-b): after any halt that proved itself (HALTED 1, or 2 after a failed tag release) the build
  // directory goes through 1a-i-b's bounded `release` (AT16w-1a-i-b), and its line is printed at most once.
  const src = readFileSync(path.join(REPO, "scripts/server/install-sandboxd.sh"), "utf8");
  assert.match(src, /\n  if \[ "\$MODE" = install \]; then\n(\s*#.*\n)*    if \[ -z "\$RELFAIL" \] && release; then return 0; fi\n    \[ "\$HALTED" = 2 \] \|\| say "sandboxd-install-release-failed"\n    return 0\n  fi\n/);
});

test("w3-b2b-1 (AT16w-1, AT16v, pre-review of the PR481-r2 fix): a signal that reaches the bounded removal after a proved halt never stops it", { timeout: 120_000 }, () => {
  // KILL_AT_RM sends SIGTERM up the removal's ancestry, passing over `timeout` (1a-i-b's `release`): the coproc shells and
  // the trap shell ignore the signals (cleanup's `trap ''` is inherited), so the removal still empties the build directory
  // and the release is not reported as failed.
  const s = install({ SD_FAIL: "start", KILL_AT_RM: "1" });
  assert.equal(s.r.status, 1, s.r.stderr);
  assert.equal(s.r.stderr, "sandboxd-install-failed start\nsandboxd-install-halted\n");
  assert.deepEqual(readdir(path.join(s.root, "builds")), [], "the build directory is removed");
  assert.ok(!sdCalls(s).some((c) => c.startsWith("systemctl disable")));
});

// The group-lookup half of this case is AT16w-1a-i-a's (Codex PR486-r2 (3)): the staging run keeps main's line word for word
// and the installing run's lookup is `ix`-limited; both are proved by the AT16w-1a-i-a group and `ix` cases above.
test("w3-b2b-1a-ii (AT16w-1a, Codex PR501-r1 (2)): a `stat` that leaves its output pipe held never holds the halt; it reports and ends", { timeout: 120_000 }, () => {
  // The launcher closes without an answer, so the run fails `start-unanswered` and the halt's first read is `ours`'s
  // \`stat\`, which exits but leaves a child holding its stdout for 200 s. A \`$(...)\` read would wait for that child.
  const t0 = Date.now();
  const s = install({ SD_NOANSWER: "1", STAT_HOLD: "1", LIMIT_MS: 100_000 });
  const ms = Date.now() - t0;
  assert.equal(s.r.status, 1);
  assert.ok(existsSync(path.join(s.dir, "sd/stat-held")), "the held stat ran");
  // That `stat` proves nothing, so the unit is not proved ours: no `stop` is sent and the halt is unproven.
  assert.equal(s.r.stderr, "sandboxd-install-failed start-unanswered\nsandboxd-install-halt-unproven\n");
  assert.ok(!sdCalls(s).includes("systemctl stop devos-sandboxd.service"), "no stop for a unit not proved ours");
  assert.ok(ms < 90_000, `took ${ms} ms`);
});

test("w3-b2b-1a-ii (AT16w-1a, Codex PR501-r1 (1)): a socket wait whose `sleep` never ends fails `no-socket` and the halt is proved", { timeout: 120_000 }, () => {
  const t0 = Date.now();
  const s = install({ SD_NOSOCK: "1", SLEEP_HOLD: "1" });
  const ms = Date.now() - t0;
  assert.equal(s.r.status, 1);
  assert.ok(existsSync(path.join(s.dir, "sd/sleep-held")), "the held sleep ran");
  assert.equal(s.r.stderr, "sandboxd-install-failed no-socket\nsandboxd-install-halted\n");
  assert.ok(!s.wasAlive, "nothing left running");
  assert.ok(ms < 60_000, `took ${ms} ms`);
});

test("w3-b2b-1a-ii (AT16w-1a, Codex PR501-r1): by source, the transaction and the halt read no external command through `$(...)` and wait on none outside `bx`", () => {
  const src = scriptSrc();
  const code = (a, b) => src.slice(src.indexOf(a), src.indexOf(b)).split("\n").filter((l) => !/^\s*#/.test(l));
  const halt = code("\nhalt() {", "\nHALT=0\n");
  const helpers = code("\nloaded_none() {", "\nhalt() {");
  // The transaction ends where the install stands (w3-b2b-1b): after that line only the lock's release and `printf` remain.
  const tx = code('if [ "$MODE" = install ]; then\n  BUILD_GONE=2\n  bx 70 "$DOCKER" rmi "devos-sandboxd-build:$BUILD"', '\n  HALT=0 BUILD="" STAGE=""\n');
  assert.ok(halt.length > 10 && helpers.length > 30 && tx.length > 40, "slices found");
  for (const l of [...halt, ...helpers, ...tx]) {
    assert.ok(!/\$\((?!\()/.test(l.replace(/"\$\{[^}]*\}"/g, "")), `no command substitution: ${l}`);
    assert.ok(!/\btimeout\b/.test(l), `no direct timeout: ${l}`);
    assert.ok(!/(^|[;&|{] *)sleep\b/.test(l), `no unbounded sleep: ${l}`);
  }
  assert.match(src, /^sc\(\) \{ bx 120 systemctl "\$@"; \}$/m);
  assert.match(src, /^fsx\(\) \{ bx 30 "\$@"; \}$/m);
  // bx's coproc holds nothing of the run's lock, and the command waits for `go` inside its running `timeout` (PR503-r1).
  const bx = src.slice(src.indexOf("\nbx() {"), src.indexOf("\n}\n", src.indexOf("\nbx() {")));
  assert.ok(bx.indexOf("exec 8>&- 9>&-") > 0 && bx.indexOf("exec 8>&- 9>&-") < bx.indexOf("timeout -s KILL -k 1") && bx.indexOf("timeout -s KILL -k 1") < bx.indexOf('[ "$_sbd_g" = go ] || exit 1') && bx.indexOf('[ "$_sbd_g" = go ] || exit 1') < bx.indexOf('exec "$@"'), "closes the lock, starts the timer, then waits for go");
  assert.match(bx, /read -r -d '' -t "\$bt" -u "\$bq" bo/);
  // Design note "A bx child inherits no fd above 2" (CI on #501 `2159d40b`, pre-review low): the coproc closes every fd
  // above 2 from its own /proc/self/fd listing, before it waits for `go`.
  assert.match(bx, /for _sbd_f in \/proc\/self\/fd\/\*; do\n\s+_sbd_f="\$\{_sbd_f##\*\/\}"\n\s+case "\$_sbd_f" in 0 \| 1 \| 2\) _sbd_k="\$_sbd_k\$_sbd_f" ;; "" \| \*\[!0-9\]\*\) ;; \*\) _sbd_c="\$_sbd_c \$_sbd_f>&-" ;; esac\n\s+done\n\s+\[ "\$_sbd_k" = 012 \] \|\| exit 0\n\s+eval "exec 8>&- 9>&-\$_sbd_c"\n/);
  assert.ok(bx.indexOf('eval "exec 8>&- 9>&-$_sbd_c"') < bx.indexOf('[ "$_sbd_g" = go ] || exit 1'), "closes every fd above 2, then waits for go");
  // The only wait in bx is on its own coproc, after the status line is proved (never after a 255).
  const last255 = bx.lastIndexOf("return 255 ;; esac");
  assert.ok(last255 > 0 && bx.lastIndexOf("return 255") === last255 && last255 < bx.indexOf('wait "$bp"') && (bx.split("\n").filter((l) => !/^\s*#/.test(l)).join("\n").match(/\bwait\b/g) || []).length === 1, "reaps its coproc only after a proved result");
});

// Codex PR501-r2 (1) and PR503-r1, design notes "A coproc starts its command only on a `go` sent while the reader still
// waits" and "The command's timer runs before `go`, and an unreadable listing starts nothing": `bx`, taken from the
// installer's own source, run as it is and with three faults before the command is ready: the coproc stalls before it
// starts `timeout`, the exec of `timeout` itself stalls, and the fd listing does not expand. Each time `bx` returns 255
// inside its 10 s bound for `r` and sends no `go`, so the command (a `touch` of a marker) never starts, however late the
// stalled part goes on.
test("w3-b2b-1a-ii (AT16w-1a, Codex PR501-r2 (1), PR503-r1): a `bx` coproc that stalls or cannot list its fds before it is ready never starts its command", { timeout: 110_000 }, () => {
  const src = scriptSrc();
  const i = src.indexOf("\nbx() {");
  const fn = src.slice(i + 1, src.indexOf("\n}\n", i) + 2);
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "devos-bx-stall-")));
  try {
    writeFileSync(path.join(dir, "bx.sh"), fn);
    const REAL_TIMEOUT = spawnSync("sh", ["-c", "command -v timeout"], { encoding: "utf8" }).stdout.trim();
    mkdirSync(path.join(dir, "slow"));
    writeFileSync(path.join(dir, "slow/timeout"), `#!/bin/sh\n${REAL_SLEEP} 12\nexec ${REAL_TIMEOUT} "$@"\n`);
    chmodSync(path.join(dir, "slow/timeout"), 0o755);
    const faults = {
      plain: ["", 0],
      stalled: [`eval() { ${REAL_SLEEP} 12; builtin eval "$@"; }\n`, 16],
      exec: [`PATH="${dir}/slow:$PATH"\n`, 16],
      listing: ["set -f\n", 1],
    };
    for (const [name, [fault, wait]] of Object.entries(faults)) {
      const m = path.join(dir, name);
      const t0 = Date.now();
      const r = spawnSync("bash", ["-c", `${fault}. "$1"\nbx 5 touch -- "$2"\nrc=$?\nprintf 'rc=%s\\n' "$rc"\n${REAL_SLEEP} ${wait}\n[ -e "$2" ] && printf 'made\\n'\nexit 0`, "sh", path.join(dir, "bx.sh"), m], { encoding: "utf8", timeout: 50_000 });
      assert.equal(r.status, 0, name);
      assert.equal(r.stdout, name === "plain" ? "rc=0\nmade\n" : "rc=255\n", name);
      assert.ok(Date.now() - t0 < 40_000, `${name} took ${Date.now() - t0} ms`);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// Codex PR503-r1 (1): a command whose own start stalls after `go` is ended by the timer that already runs, inside the read.
test("w3-b2b-1a-ii (AT16w-1a, Codex PR503-r1 (1)): what stalls after `go` is killed by a timer that already ran", { timeout: 60_000 }, () => {
  const src = scriptSrc();
  const i = src.indexOf("\nbx() {");
  const fn = src.slice(i + 1, src.indexOf("\n}\n", i) + 2);
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "devos-bx-late-")));
  try {
    writeFileSync(path.join(dir, "bx.sh"), fn);
    const m = path.join(dir, "made");
    // `go` is held 2 s by this shell, so a 3 s bound that started before `r` ends a command that needs 2 s more.
    const r = spawnSync("bash", ["-c", `printf() { if [ "$1" = 'go\\n' ]; then ${REAL_SLEEP} 2; fi; builtin printf "$@"; }\n. "$1"\nbx 3 sh -c '${REAL_SLEEP} 2; : > "$1"' sh "$2"\nbuiltin printf 'rc=%s\\n' "$?"\n${REAL_SLEEP} 3\n[ -e "$2" ] && builtin printf 'made\\n'\nexit 0`, "sh", path.join(dir, "bx.sh"), m], { encoding: "utf8", timeout: 50_000 });
    // What `timeout` returns after its own KILL depends on the host (137 from GNU coreutils, 124 on GitHub's ubuntu-latest,
    // #503 `75e5bef0`), so the exact status expected is the one this host's `timeout` gives for the same kill.
    const ref = spawnSync("timeout", ["-s", "KILL", "-k", "1", "1", "sh", "-c", `exec ${REAL_SLEEP} 5`], { encoding: "utf8", timeout: 20_000 });
    const killed = ref.status ?? (ref.signal === "SIGKILL" ? 137 : null);
    assert.ok(killed === 124 || killed === 137, `this host's timeout reports a kill as ${ref.status}/${ref.signal}`);
    assert.equal(r.stdout, `rc=${killed}\n`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("w3-b2b-1a-ii (AT16w-1a, Codex PR501-r2): by source, `bx` sends `go` only after its coproc's `r`, and no Docker call of the installing run's transaction or trap bypasses `bx`", () => {
  const src = scriptSrc();
  const bx = src.slice(src.indexOf("\nbx() {"), src.indexOf("\n}\n", src.indexOf("\nbx() {")));
  const own = bx.split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
  const r = own.findIndex((l) => l.startsWith(`timeout -s KILL -k 1 "$bn" sh -c 'printf "r\\n"; IFS= read -r _sbd_g || exit 1; [ "$_sbd_g" = go ] || exit 1; exec "$@" </dev/null '"$be" sh "$@" 2>/dev/null`));
  assert.ok(r > 0 && own[r - 1] === 'eval "exec 8>&- 9>&-$_sbd_c"' && own[r - 2] === '[ "$_sbd_k" = 012 ] || exit 0' && own[r + 1] === `printf '\\ne%d\\n' "$?"`, "after its fds are proved and closed the coproc starts the timer, whose sh prints r, waits for go and execs the command");
  const ready = own.indexOf('if IFS= read -r -t 10 -u "$bq" br && [ "$br" = r ]; then');
  // Codex PR501-r3 (1): the in-flight record is set right before `go`, so a trap that interrupts the result's read finds it.
  assert.ok(ready > r && own[ready + 1] === 'BXQ="$bq" BXK="$bk" BXP="$bp" BXD=$((SECONDS + bt + 1))' && own[ready + 2] === `printf 'go\\n' >&"$bk"`, "go only after r was read within 10 s, right after the record");
  assert.equal(own.filter((l) => l.includes("printf 'go")).length, 1, "one go");
  // Codex PR501-r2 (2): the transaction starts with the build tag's `rmi` through `bx`, and in the installing run neither
  // the transaction nor the EXIT trap runs Docker through the foreground `d` helper.
  assert.match(src, /\nif \[ "\$MODE" = install \]; then\n  BUILD_GONE=2\n  bx 70 "\$DOCKER" rmi "devos-sandboxd-build:\$BUILD" \|\| \{ BUILD_GONE=0; fail cleanup; \}\n  BUILD_GONE=1\n/);
  const start = src.indexOf('if [ "$MODE" = install ]; then\n  BUILD_GONE=2\n  bx 70 "$DOCKER" rmi');
  const tx = src.slice(start, src.indexOf("\nfi\n", start)).split("\n").filter((l) => !/^\s*#/.test(l));
  assert.ok(tx.length > 40);
  for (const l of tx) assert.ok(!/(^|[\s;&|{(!])d [0-9]/.test(l), `no foreground d: ${l}`);
  const trap = src.slice(src.indexOf("\ncleanup() {"), src.indexOf("\n}\n", src.indexOf("\ncleanup() {"))).split("\n").filter((l) => !/^\s*#/.test(l));
  const ds = trap.filter((l) => /(^|[\s;&|{(!])d [0-9]/.test(l));
  assert.ok(ds.length >= 2);
  for (const l of ds) assert.match(l, /if \[ "\$MODE" = install \]; then bx 70 "\$DOCKER" [^;]*; else d 60 /, l);
});

// Codex PR501-r3 (1), design note "The halt starts only after the last started command is proved ended": a fake `mkdir`
// for the drop-in directory sends TERM to the installer (its grandparent: `timeout`'s parent is bx's coproc) after `go`,
// then takes 5 s before it makes the directory. The halt must wait for that `mkdir` and then remove the directory (proved
// `halted`, nothing made afterwards); it may never report `halted` while the `mkdir` can still make it.
test("w3-b2b-1a-ii (AT16w-1a, Codex PR501-r3 (1)): a TERM during a slow `mkdir` after `go` never halts before that `mkdir` has ended", { timeout: 120_000 }, () => {
  const s = install({}, (p) => {
    writeFileSync(path.join(path.dirname(p), "bin/mkdir"), `#!/bin/sh\ncase "$*" in "-- "*/devos-sandboxd.service.d) c=$(cut -d' ' -f4 /proc/$PPID/stat); i=$(cut -d' ' -f4 /proc/$c/stat); : > "${path.dirname(p)}/mkdir-slow"; kill -TERM "$i"; sleep 5 ;; esac\nexec /bin/mkdir "$@"\n`, { mode: 0o755 });
  });
  assert.equal(s.r.status, 1);
  assert.ok(existsSync(path.join(s.dir, "mkdir-slow")), "the slow mkdir ran");
  assert.equal(s.r.stderr, "sandboxd-install-failed interrupted\nsandboxd-install-halted\n");
  // Past the fake's 5 s: nothing the interrupted step started can still make the directory.
  spawnSync("sleep", ["6"]);
  assert.ok(!existsSync(path.join(s.prefix, "run/systemd/system/devos-sandboxd.service.d")), "the drop-in directory is gone");
  assert.ok(!sdCalls(s).includes("systemctl start devos-sandboxd.service"), "nothing started");
});

// Codex PR501-r3 (2), design note "No fixed path the run or its proof start touches may be a link": a dangling link at
// the launcher lock path is refused (`installed`) before anything is staged, and its target is never made.
test("w3-b2b-1a-ii (AT16w-1a, Codex PR501-r3 (2)): a link at the launcher lock path, dangling or not, is refused before anything is staged", { timeout: 60_000 }, () => {
  for (const dangling of [true, false]) {
    let target = "";
    const s = install({}, (p) => {
      mkdirSync(path.join(p, "root/.devos"), { recursive: true });
      target = path.join(path.dirname(p), "lock-target");
      if (!dangling) writeFileSync(target, "");
      symlinkSync(target, path.join(p, "root/.devos/sandboxd.lock"));
    });
    const label = dangling ? "dangling" : "to a file";
    assert.equal(s.r.status, 1, label);
    assert.equal(s.r.stderr, "sandboxd-install-failed installed\n", label);
    assert.ok(!s.calls.some((c) => c.startsWith("docker")), `${label}: no Docker call`);
    assert.equal(existsSync(target), !dangling, `${label}: the target is never made`);
    assert.equal(readlinkSync(path.join(s.prefix, "root/.devos/sandboxd.lock")), target, `${label}: the link is left as it was`);
  }
  // By source: the refusal predicate (also the halt's proof) names the launcher lock path.
  const src = scriptSrc();
  const fresh = src.slice(src.indexOf("\nfresh() {"), src.indexOf("\n}\n", src.indexOf("\nfresh() {")));
  assert.match(fresh, /\[ ! -L "\$LOCKF" \]/);
});

test("w3-b2b-1a-ii (AT16w-1a, pre-review of the PR481-r2 fix, low): by source, no unproved unit is reset", () => {
  const src = readFileSync(path.join(REPO, "scripts/server/install-sandboxd.sh"), "utf8").split("\n").filter((l) => !/^\s*#/.test(l));
  const resets = src.filter((l) => /reset-failed/.test(l));
  // The halt's, and (w3-b2b-2) the upgrade's: its unit was proved ours by `prior`, and only once it reads down.
  assert.equal(resets.length, 2);
  assert.match(resets[0], /^  if \[ "\$OWNED" = 1 \] && down; then sc reset-failed devos-sandboxd\.service; fi$/);
  const up = src.indexOf("    sc reset-failed devos-sandboxd.service || true");
  assert.deepEqual(src.slice(up - 3, up), ['  if [ "$OLD" = 1 ]; then', "    sc stop devos-sandboxd.service || true", "    down || fail stop"]);
  assert.ok(!src.some((l) => /^stopped\(\)/.test(l)), "no dead stop helper");
});

test("w3-b2b-1 (AT16w-1, Codex PR481-r1 (2)): a temp unit file this run made and could not remove keeps the halt unproven", { timeout: 60_000 }, () => {
  // A fake \`rm\` that cannot remove the unit's temp name (\`devos-sandboxd.service.<build>.tmp\`), after the publish and again
  // in the halt.
  const s = install({}, (p) => {
    writeFileSync(path.join(path.dirname(p), "bin/rm"), `#!/bin/sh\ncase "$*" in *devos-sandboxd.service.i-*.tmp) exit 1 ;; esac\nexec /bin/rm "$@"\n`);
    chmodSync(path.join(path.dirname(p), "bin/rm"), 0o755);
  });
  assert.equal(s.r.status, 1);
  assert.equal(s.r.stderr, "sandboxd-install-failed unit\nsandboxd-install-halt-unproven\n");
  const left = readdir(path.join(s.prefix, "etc/systemd/system")).filter((n) => /^devos-sandboxd\.service\.i-[0-9]{14}-[0-9a-f]{8}\.tmp$/.test(n));
  assert.equal(left.length, 1, "the temp file is still there");
  assert.ok(!existsSync(unitPath(s)) && !lexists(unitPath(s)), "the published unit is removed by its inode");
  assert.equal(readdir(path.join(s.root, "builds")).length, 1, "the build is kept");
  assert.ok(!s.calls.some((c) => c.startsWith("docker rmi") && c.includes("sandbox-agent")), "its tags are kept");
});

test("w3-b2b-1 (AT16w-1, Codex PR481-r1 (3)): a failed release after a proved halt prints `sandboxd-install-release-failed`", { timeout: 60_000 }, () => {
  const s = install({ SD_FAIL: "start", FAIL_RMI_TAGS: "1" });
  assert.equal(s.r.status, 1);
  assert.equal(s.r.stderr, "sandboxd-install-failed start\nsandboxd-install-halted\nsandboxd-install-release-failed\n");
  assert.ok(s.calls.some((c) => c.startsWith("docker rmi") && c.includes("sandbox-agent")), "the release was tried");
});

// Design note "The release is judged from the transaction's first step on": TERM while the transaction's first step runs.
const CUT_TEXT = "sandboxd-install-failed interrupted\n";
for (const [label, env, reported] of [
  ["everything released, the build tag by the cut `rmi`", { TERM_AT_RMI: "gone" }, false],
  ["everything released, the build tag by the trap", { TERM_AT_RMI: "keep" }, false],
  ["the agent and egress tags left", { TERM_AT_RMI: "gone", FAIL_RMI_TAGS: "1" }, true],
  ["the build tag alone left", { TERM_AT_RMI: "keep", FAIL_RMI_BUILD: "1" }, true],
  ["both releases failed: one line", { TERM_AT_RMI: "keep", FAIL_RMI_BUILD: "1", FAIL_RMI_TAGS: "1" }, true],
  ["a listing that fails proves nothing", { TERM_AT_RMI: "gone", FAIL_LS: "1" }, true],
]) test(`w3-b2b-2 (AT16w-1a, pre-review of the PR506-r1 fixes): TERM during the build tag's \`rmi\`, ${label}`, { timeout: 60_000 }, () => {
  const s = install(env);
  assert.ok(existsSync(path.join(s.dir, "rmi-cut")), "the signal was sent during that rmi");
  assert.equal(s.r.status, 1);
  assert.equal(s.r.stderr, CUT_TEXT + (reported ? "sandboxd-install-release-failed\n" : ""));
  assert.deepEqual(readdir(path.join(s.root, "builds")), [], "the build directory is removed");
  assert.deepEqual(sdCalls(s).filter((c) => /^systemctl (start|stop|enable|daemon-reload)/.test(c)), [], "nothing was started or stopped");
  const gone = existsSync(path.join(s.dir, "rmi.gone")) ? readFileSync(path.join(s.dir, "rmi.gone"), "utf8").trim().split("\n").map((t) => t.split(":")[0]).sort() : [];
  const all = ["devos-sandboxd-build", "ghcr.io/devos/sandbox-agent", "ghcr.io/devos/sandbox-egress"];
  assert.deepEqual(gone, all.filter((t) => !(t.startsWith("devos") ? env.FAIL_RMI_BUILD : env.FAIL_RMI_TAGS)));
});

test("w3-b2b-1 (AT16w-1, pre-review of the PR481-r1 fix): a build directory that cannot be removed after a proved halt prints `sandboxd-install-release-failed`", { timeout: 60_000 }, () => {
  const s = install({ SD_FAIL: "start" }, (p) => {
    writeFileSync(path.join(path.dirname(p), "bin/rm"), `#!/bin/sh\ncase "$*" in "-rf -- "*/builds/i-*) exit 1 ;; esac\nexec /bin/rm "$@"\n`);
    chmodSync(path.join(path.dirname(p), "bin/rm"), 0o755);
  });
  assert.equal(s.r.status, 1);
  assert.equal(s.r.stderr, "sandboxd-install-failed start\nsandboxd-install-halted\nsandboxd-install-release-failed\n");
  assert.equal(readdir(path.join(s.root, "builds")).length, 1);
});

test("w3-b2b-1 (AT16w-1, Codex PR481-r1 (4)): by source, every filesystem command of the installing run and its halt is time-limited", () => {
  const src = readFileSync(path.join(REPO, "scripts/server/install-sandboxd.sh"), "utf8");
  const halt = src.slice(src.indexOf("\nhalt() {"), src.indexOf("\n}\n", src.indexOf("\nhalt() {")));
  const start = src.indexOf('if [ "$MODE" = install ]; then\n  BUILD_GONE=2\n  bx 70 "$DOCKER" rmi');
  const run = src.slice(start, src.indexOf("\nfi\n", start));
  const helpers = ["ours", "own"].map((f) => { const i = src.indexOf(`\n${f}() {`); return src.slice(i, src.indexOf("\n}\n", i)); });
  assert.ok(halt.length > 100 && run.length > 1000 && helpers.every((h) => h.length > 20));
  const CMD = /(^|[\s{(;&|!])(mkdir|mktemp|install|stat|ln|mv|rm|rmdir|chmod|tee|readlink|realpath|cp|touch)\s/;
  for (const l of [halt, run, ...helpers].join("\n").split("\n").filter((x) => !/^\s*#/.test(x))) {
    const bare = l.replace(/\bfsx (mkdir|mktemp|install|stat|ln|mv|rm|rmdir|chmod|tee|readlink)\s/g, "").replace('[ "$MODE" = install ]', "");
    assert.ok(!CMD.test(bare), l);
  }
  // Codex PR501-r1: \`fsx\` is \`bx\`, whose command runs under \`timeout -s KILL -k 1\` and is read with a bound.
  assert.match(src, /\nfsx\(\) \{ bx 30 "\$@"; \}\n/);
  assert.match(src, /timeout -s KILL -k 1 "\$bn" sh -c 'printf "r\\n"; IFS= read -r _sbd_g \|\| exit 1; \[ "\$_sbd_g" = go \] \|\| exit 1; exec "\$@" <\/dev\/null '"\$be" sh "\$@" 2>\/dev\/null/);
  assert.match(src, /if \[ "\$1" = -e \]; then be='2>&1 >\/dev\/null'; shift; fi/, "the -e form captures only the command's stderr");
  assert.ok(!/\bsc disable\b/.test(src), "the halt sends no disable");
});

function alive(s) { const f = path.join(s.dir, "sd/pid"); if (!existsSync(f)) return false; try { process.kill(Number(readFileSync(f, "utf8")), 0); return true; } catch { return false; } }

// M3.1 w3-b2b-2 (AT16w-2), design note "An upgrade is the old install's removal, then a first install".
const currentOf = (s) => readlinkSync(path.join(s.root, "current"));
const buildsOf = (s) => readdir(path.join(s.root, "builds")).map((b) => `builds/${b}`);
/** The previous install's build, as the second run found it: `between` records what `current` named. */
const noteOld = (p) => writeFileSync(path.join(path.dirname(p), "old"), readlinkSync(path.join(p, "root/.devos/sandbox/current")));
const oldOf = (s) => readFileSync(path.join(s.dir, "old"), "utf8");
/** A failed upgrade after the stop: nothing installed or running, `current` back at the previous build, only that build kept. */
const haltedUpgrade = (s, reason) => {
  assert.equal(s.r.status, 1, reason);
  assert.equal(s.r.stdout, "", reason);
  assert.equal(s.r.stderr, HALTED_AFTER(reason));
  for (const f of [unitPath(s), wantsPath(s), dropinPath(s), path.join(s.prefix, "run/devos-sandbox")]) assert.ok(!existsSync(f) && !lexists(f), `${reason}: ${f}`);
  assert.equal(currentOf(s), oldOf(s), `${reason}: current names the previous build`);
  assert.deepEqual(buildsOf(s), [oldOf(s)], `${reason}: only the previous build is kept`);
  assert.deepEqual(readdir(s.root).sort(), ["builds", "current"], `${reason}: no temp link left`);
  assert.ok(!s.wasAlive && !running(firstPid(s)), `${reason}: nothing runs, nothing is started again`);
};
/** A refused or failed upgrade before the stop: the previous install is as it was and still running. */
const untouched = (s, label) => {
  assert.equal(currentOf(s), oldOf(s), label);
  assert.deepEqual(buildsOf(s), [oldOf(s)], label);
  assert.ok(existsSync(unitPath(s)), `${label}: unit`);
  assert.ok(s.wasAlive, `${label}: launcher still running`);
  assert.ok(!sdCalls(s).some((c) => /^systemctl (stop|start|enable|reset-failed|daemon-reload)/.test(c)), `${label}: nothing changed in systemd`);
};

test("w3-b2b-2 (AT16w-2): `--install` over a good install replaces the unit, proves the new build, switches `current` by a rename and keeps the previous build", { timeout: 120_000 }, () => {
  const s = upgrade({}, (p) => { noteOld(p); writeFileSync(path.join(p, "etc/systemd/system/devos-sandboxd.service"), "[Service]\n# an older version\n"); });
  assert.equal(s.r.status, 0, s.r.stderr);
  assert.equal(s.r.stderr, "");
  assert.ok(s.r.stdout.startsWith("sandboxd-install-ok "));
  assert.notEqual(currentOf(s), oldOf(s));
  assert.deepEqual(buildsOf(s).sort(), [oldOf(s), currentOf(s)].sort(), "the previous build is kept");
  assert.equal(readFileSync(unitPath(s), "utf8"), readFileSync(path.join(REPO, "scripts/server/sandboxd/devos-sandboxd.service"), "utf8"));
  assert.equal(readlinkSync(wantsPath(s)), "/etc/systemd/system/devos-sandboxd.service");
  assert.deepEqual(readdir(s.root).sort(), ["builds", "current"], "no temp link left");
  assert.ok(!running(firstPid(s)) && s.wasAlive, "the old launcher ended, the new one runs");
  const c = s.calls;
  const at = (v) => c.indexOf(`systemctl ${v} devos-sandboxd.service`);
  assert.ok(at("stop") > c.findLastIndex((x) => x.startsWith("docker build")), "stopped only after everything is built");
  assert.ok(at("stop") < at("start") && at("start") < at("enable --no-reload"));
  assert.equal(c.filter((x) => x === "systemctl stop devos-sandboxd.service").length, 1);
  assert.ok(c.slice(at("stop"), at("start")).some((x) => x.startsWith("getfacl -d ")), "/run's default ACL is read again after the stop");
  assert.ok(!c.some((x) => x.startsWith("docker rmi") && x.includes(oldOf(s).slice("builds/".length))), "the previous tags are kept");
});

test("w3-b2b-2 (AT16w-2): a failure before the stop leaves the previous install running as it was", { timeout: 120_000 }, () => {
  const b = upgrade({ FAIL_BUILD: "role.Dockerfile" }, noteOld);
  assert.equal(b.r.stderr, "sandboxd-install-failed build-role\n");
  untouched(b, "a failed build");
  // The install changed while the builds ran (a drop-in appeared): it is proved again right before the stop.
  const appeared = (p) => { noteOld(p); writeFileSync(path.join(path.dirname(p), "bin/getfacl"), `#!/bin/sh\nmkdir -p "${p}/run/systemd/system/devos-sandboxd.service.d"; : > "${p}/run/systemd/system/devos-sandboxd.service.d/50-devos-install.conf"\n`, { mode: 0o755 }); };
  const late = upgrade({}, appeared);
  assert.equal(late.r.stderr, "sandboxd-install-failed installed\n");
  untouched(late, "a drop-in that appeared");
  // Codex PR506-r1 (3): the build tag is gone by then, so tags that cannot be removed are reported, once.
  const tags = upgrade({ FAIL_RMI_TAGS: "1" }, appeared);
  assert.equal(tags.r.stderr, "sandboxd-install-failed installed\nsandboxd-install-release-failed\n");
  assert.deepEqual(buildsOf(tags), [oldOf(tags)], "its build directory is still removed");
  assert.ok(tags.wasAlive, "the previous launcher still runs");
});

// Each read of the unit file's inode is logged; the `n`th sends TERM to the installer, or fails.
const UNIT_STAT = (p, n = 0, act = "exit 1") => { const d = path.dirname(p); writeFileSync(path.join(d, "bin/stat"), `#!/bin/sh\ncase "$*" in "-c %i -- ${p}/etc/systemd/system/devos-sandboxd.service") echo "stat unit" >> "${d}/calls.log"; if [ "$(grep -c '^stat unit$' "${d}/calls.log")" = ${n} ]; then ${act}; fi ;; esac\nexec ${REAL_STAT} "$@"\n`, { mode: 0o755 }); };
test("w3-b2b-2 (AT16w-2, pre-review of the PR506-r1 fixes): nothing is read between the proof that the unit is ours and its `stop`, so no failure or signal before the `stop` takes the previous install down", { timeout: 120_000 }, () => {
  const s = upgrade({}, (p) => { noteOld(p); UNIT_STAT(p); });
  assert.equal(s.r.status, 0, s.r.stderr);
  const stop = s.calls.indexOf("systemctl stop devos-sandboxd.service");
  // Two reads for each of the two proofs; the last call of the second proof is the last one before the `stop`.
  assert.equal(s.calls.slice(0, stop).filter((c) => c === "stat unit").length, 4);
  assert.equal(s.calls[stop - 1], "stat unit");
  for (const [act, reason] of [["exit 1", "installed"], [`${TERM_UP}; sleep 1`, "interrupted"]]) {
    const cut = upgrade({}, (p) => { noteOld(p); UNIT_STAT(p, 4, act); });
    assert.equal(cut.r.stderr, `sandboxd-install-failed ${reason}\n`);
    untouched(cut, reason);
  }
});

test("w3-b2b-2 (AT16w-2): once the previous unit is removed, a unit not yet proved this run's is never sent `stop`", { timeout: 60_000 }, () => {
  const s = upgrade({ SD_FOREIGN_NEW: "/etc/systemd/system/service.d/zz.conf" }, noteOld);
  haltedUpgrade(s, "unit-foreign");
  assert.equal(sdCalls(s).filter((c) => c === "systemctl stop devos-sandboxd.service").length, 1, "only the previous install was stopped");
});

test("w3-b2b-1 (AT16w-1): `current` is read back: an `ln` that reports success and makes no link fails `current` and halts", { timeout: 60_000 }, () => {
  const s = install({}, (p) => writeFileSync(path.join(path.dirname(p), "bin/ln"), `#!/bin/sh\ncase "$*" in "-sT -- builds/"*) exit 0 ;; esac\nexec /bin/ln "$@"\n`, { mode: 0o755 }));
  assert.equal(s.r.stderr, HALTED_AFTER("current"));
  nothingLeft(s, "no link made");
});

test("w3-b2b-1 (AT16w-1): the install lock is free before the success line is written", { timeout: 60_000 }, () => {
  const s = install({}, (p) => writeFileSync(path.join(path.dirname(p), "bin/printf"), `#!/bin/sh\ncase "$*" in *sandboxd-install-ok*) if flock -n "${p}/root/.devos/sandboxd-install.lock" true; then echo free; else echo held; fi > "${path.dirname(p)}/lock-state" ;; esac\nexec /usr/bin/printf "$@"\n`, { mode: 0o755 }));
  assert.equal(s.r.status, 0, s.r.stderr);
  assert.ok(s.r.stdout.startsWith("sandboxd-install-ok "));
  assert.equal(readFileSync(path.join(s.dir, "lock-state"), "utf8"), "free\n");
});

for (const [env, reason, between] of [
    [{ SD_FAIL: "start" }, "start"],
    [{ SD_FAIL: "enable" }, "enable"],
    [{ SD_NOANSWER: "1" }, "start-unanswered"],
    // The rename onto `current` is made and then reported failed: it is switched back.
    [{}, "current", (p) => writeFileSync(path.join(path.dirname(p), "bin/mv"), `#!/bin/sh\n/bin/mv "$@" || exit $?\ncase "$*" in *current.i-*) [ -e "${path.dirname(p)}/cut" ] || { : > "${path.dirname(p)}/cut"; exit 1; } ;; esac\n`, { mode: 0o755 })],
    // The launcher dies while `current` is switched: the last proof fails.
    [{}, "start-exited", (p) => writeFileSync(path.join(path.dirname(p), "bin/mv"), `#!/bin/sh\n/bin/mv "$@" || exit $?\ncase "$*" in *current.i-*) if [ -f "${SD_PID(p)}" ]; then kill -9 "$(cat "${SD_PID(p)}")"; rm -f "${SD_PID(p)}"; fi ;; esac\n`, { mode: 0o755 })],
    // TERM during the switch.
    [{}, "interrupted", (p) => writeFileSync(path.join(path.dirname(p), "bin/mv"), `#!/bin/sh\ncase "$*" in *current.i-*) [ -e "${path.dirname(p)}/cut" ] || { : > "${path.dirname(p)}/cut"; ${TERM_UP}; } ;; esac\nexec /bin/mv "$@"\n`, { mode: 0o755 })],
]) test(`w3-b2b-2 (AT16w-2, AT16b): a failure after the stop (${Object.keys(env)[0] ?? "at the switch"}: ${reason}) halts: nothing is installed or started, and \`current\` names the previous build again`, { timeout: 60_000 }, () => {
  haltedUpgrade(upgrade(env, (p) => { noteOld(p); between?.(p); }), reason);
});

test("w3-b2b-2 (AT16w-2, AT16b): the halt stops and removes the unit before it renames `current` back", { timeout: 60_000 }, () => {
  // Each rename of `current` notes whether the unit file is there and whether the new launcher runs; the first is reported failed.
  const s = upgrade({}, (p) => { noteOld(p); const d = path.dirname(p); writeFileSync(path.join(d, "bin/mv"), `#!/bin/sh\ncase "$*" in *current.i-*) u=gone; [ -e "${p}/etc/systemd/system/devos-sandboxd.service" ] && u=unit; l=down; [ -f "${SD_PID(p)}" ] && kill -0 "$(cat "${SD_PID(p)}")" 2>/dev/null && l=up; echo "$u $l" >> "${d}/renames" ;; esac\n/bin/mv "$@" || exit $?\ncase "$*" in *current.i-*) [ -e "${d}/cut" ] || { : > "${d}/cut"; exit 1; } ;; esac\n`, { mode: 0o755 }); });
  haltedUpgrade(s, "current");
  assert.equal(readFileSync(path.join(s.dir, "renames"), "utf8"), "unit up\ngone down\n");
});

test("w3-b2b-2 (AT16w-2): `current` is switched only while it still names the previous build", { timeout: 60_000 }, () => {
  // `current` is pointed elsewhere between the temp link and the rename: it is not replaced, and the halt cannot prove it.
  const s = upgrade({}, (p) => { noteOld(p); writeFileSync(path.join(path.dirname(p), "bin/ln"), `#!/bin/sh\n/bin/ln "$@" || exit $?\ncase "$*" in *current.i-*) /bin/ln -sfnT builds/elsewhere "${p}/root/.devos/sandbox/current" ;; esac\n`, { mode: 0o755 }); });
  assert.equal(s.r.status, 1);
  assert.equal(s.r.stdout, "");
  assert.equal(s.r.stderr, "sandboxd-install-failed current\nsandboxd-install-halt-unproven\n");
  assert.equal(currentOf(s), "builds/elsewhere");
  assert.ok(!existsSync(unitPath(s)) && !s.wasAlive, "the unit is stopped and removed");
});

test("w3-b2b-2 (AT16w-2, AT16b): a stop that fails is never taken as done: the halt stops the unit itself, or says it could not", { timeout: 120_000 }, () => {
  // The first `stop` fails: the unit is still there for the halt to prove its own and stop.
  haltedUpgrade(upgrade({ SD_STOP_FAILS: "1" }, noteOld), "stop");
  // Every `stop` fails: the halt says so and nothing is started beside the launcher that still runs.
  const never = upgrade({ SD_STOP_FAILS: "9" }, noteOld);
  assert.equal(never.r.stderr, "sandboxd-install-failed stop\nsandboxd-install-halt-unproven\n");
  assert.ok(never.wasAlive && !sdCalls(never).some((c) => c.startsWith("systemctl start")));
  assert.equal(currentOf(never), oldOf(never));
});

test("w3-b2b-2 (AT16w-2): a halt whose own stop fails after the switch still puts `current` back, and is unproven", { timeout: 60_000 }, () => {
  // The previous install's `stop` works; the switch is made and then reported failed, and every later `stop` fails.
  const s = upgrade({ SD_STOP_ONCE: "1" }, (p) => { noteOld(p); const d = path.dirname(p); writeFileSync(path.join(d, "bin/mv"), `#!/bin/sh\n/bin/mv "$@" || exit $?\ncase "$*" in *current.i-*) readlink "${p}/root/.devos/sandbox/current" >> "${d}/switches"; [ -e "${d}/cut" ] || { : > "${d}/cut"; exit 1; } ;; esac\n`, { mode: 0o755 }); });
  assert.equal(s.r.status, 1);
  assert.equal(s.r.stdout, "");
  assert.equal(s.r.stderr, "sandboxd-install-failed current\nsandboxd-install-halt-unproven\n");
  const switches = readFileSync(path.join(s.dir, "switches"), "utf8").trim().split("\n");
  assert.equal(switches.length, 2, "switched to the new build, then back");
  assert.notEqual(switches[0], oldOf(s));
  assert.equal(currentOf(s), oldOf(s));
  assert.equal(buildsOf(s).length, 2, "the build that may still run is kept");
  assert.ok(s.wasAlive, "the new launcher still runs, which is why the halt is unproven");
});

test("w3-b2b-2 (AT16w-2, AT16b): a host that does not read free after the stop, a signal during the removal, and a default ACL found after the stop each halt", { timeout: 120_000 }, () => {
  // `stop` leaves the RuntimeDirectory: the host never reads as free again, so the halt is unproven and the build is kept.
  const dir = upgrade({ SD_KEEP_RUNDIR: "1" }, noteOld);
  assert.equal(dir.r.stderr, "sandboxd-install-failed stop\nsandboxd-install-halt-unproven\n");
  assert.equal(currentOf(dir), oldOf(dir));
  assert.equal(buildsOf(dir).length, 2);
  assert.ok(!sdCalls(dir).some((c) => c.startsWith("systemctl start")), "nothing started");
  // Codex PR506-r1 (2): the first read after the stop finds the host free, but only after the 10 s are over.
  const slow = upgrade({ SD_LIST_SLOW: "11" }, noteOld);
  haltedUpgrade(slow, "stop");
  assert.ok(existsSync(path.join(slow.dir, "sd/slow")), "the slow read ran");
  assert.ok(!sdCalls(slow).some((c) => c.startsWith("systemctl start")), "nothing started after a late read");
  // TERM while the previous wants link is removed: the halt finishes the removal.
  const sig = upgrade({}, (p) => { noteOld(p); const rm = path.join(path.dirname(p), "bin/rm"); writeFileSync(rm, readFileSync(rm, "utf8").replace("#!/bin/sh\n", `#!/bin/sh\ncase "$*" in *multi-user.target.wants*) [ -e "${path.dirname(p)}/sent" ] || { : > "${path.dirname(p)}/sent"; ${TERM_UP}; } ;; esac\n`), { mode: 0o755 }); });
  assert.ok(existsSync(path.join(sig.dir, "sent")));
  haltedUpgrade(sig, "interrupted");
  // A default ACL on /run that appears once the unit was stopped.
  const acl = upgrade({}, (p) => { noteOld(p); writeFileSync(path.join(path.dirname(p), "bin/getfacl"), `#!/bin/sh\ngrep -q 'systemctl stop' "${path.dirname(p)}/calls.log" && echo 'default:user:1000:rwx'\nexit 0\n`, { mode: 0o755 }); });
  haltedUpgrade(acl, "run-default-acl");
  // The same read failing once the unit was stopped.
  const blind = upgrade({}, (p) => { noteOld(p); writeFileSync(path.join(path.dirname(p), "bin/getfacl"), `#!/bin/sh\ngrep -q 'systemctl stop' "${path.dirname(p)}/calls.log" && exit 1\nexit 0\n`, { mode: 0o755 }); });
  haltedUpgrade(blind, "run-acl-unreadable");
  // A stopped unit the manager keeps as failed is reset, as in a first install's halt, and the upgrade goes on.
  const held = upgrade({ SD_FAILED_HELD: "1" }, noteOld);
  assert.equal(held.r.status, 0, held.r.stderr);
});

test("w3-b2b-2 (AT16w-2): `--install` after a halted or cut upgrade upgrades again from the build `current` names", { timeout: 120_000 }, () => {
  const gone = (p) => { noteOld(p); const sd = path.join(path.dirname(p), "sd"); process.kill(Number(readFileSync(path.join(sd, "pid"), "utf8")), "SIGKILL"); rmSync(path.join(sd, "pid")); rmSync(path.join(p, "run/devos-sandbox"), { recursive: true }); };
  const unit = (p) => path.join(p, "etc/systemd/system/devos-sandboxd.service");
  const wants = (p) => path.join(p, "etc/systemd/system/multi-user.target.wants/devos-sandboxd.service");
  // What a proved halt leaves: no unit, no link, `current` at the previous build.
  const halted = upgrade({}, (p) => { gone(p); rmSync(unit(p)); rmSync(wants(p)); rmSync(path.join(path.dirname(p), "sd/loaded")); });
  assert.equal(halted.r.status, 0, halted.r.stderr);
  assert.ok(!sdCalls(halted).some((c) => c.startsWith("systemctl stop")), "nothing to stop");
  // What a SIGKILL between the two removals leaves: the unit without its wants link.
  const cut = upgrade({}, (p) => { gone(p); rmSync(wants(p)); });
  assert.equal(cut.r.status, 0, cut.r.stderr);
  for (const s of [halted, cut]) {
    assert.deepEqual(buildsOf(s).sort(), [oldOf(s), currentOf(s)].sort());
    assert.ok(s.wasAlive && lexists(wantsPath(s)));
  }
});

{
  const cur = (p) => path.join(p, "root/.devos/sandbox/current");
  const relink = (p, to) => { rmSync(cur(p)); symlinkSync(to, cur(p)); };
  const sys = (p, f) => path.join(p, "etc/systemd/system", f);
  for (const [label, env, between] of [
    ["no `current`", {}, (p) => rmSync(cur(p))],
    ["`current` names no build id", {}, (p) => relink(p, "builds/old")],
    ["`current` names a build id and more", {}, (p) => relink(p, `${readlinkSync(cur(p))}\n`)],
    ["`current` names a missing build", {}, (p) => relink(p, "builds/i-20260101000000-00000000")],
    ["`current` is a directory", {}, (p) => { rmSync(cur(p)); mkdirSync(cur(p)); }],
    ["a build with no launcher", {}, (p) => rmSync(path.join(cur(p), "app/dist/sandboxd-main.js"))],
    ["a build that is a link", {}, (p) => { const b = path.join(p, "root/.devos/sandbox", readlinkSync(cur(p))); renameSync(b, `${b}.x`); symlinkSync(`${b}.x`, b); }],
    ["a linked unit", {}, (p) => { renameSync(sys(p, "devos-sandboxd.service"), path.join(p, "u")); symlinkSync(path.join(p, "u"), sys(p, "devos-sandboxd.service")); }],
    ["a wants link to another unit", {}, (p) => { const w = sys(p, "multi-user.target.wants/devos-sandboxd.service"); rmSync(w); symlinkSync("/etc/systemd/system/other.service", w); }],
    ["a drop-in systemd loaded", { SD_FOREIGN: "/etc/systemd/system/devos-sandboxd.service.d/x.conf" }, () => {}],
    ["a runtime drop-in", {}, (p) => { const d = path.join(p, "run/systemd/system/devos-sandboxd.service.d"); mkdirSync(d, { recursive: true }); writeFileSync(path.join(d, "50-devos-install.conf"), ""); }],
    ["a socket unit of the launcher's name", { SD_HELD: "devos-sandboxd.socket" }, () => {}],
    ["another unit the launcher's pattern lists", { SD_LIST: "devos-sandboxd-check.timer loaded active waiting x\n" }, () => {}],
    ["a timer unit of the launcher's name", { SD_HELD: "devos-sandboxd.timer" }, () => {}],
    ["a path unit of the launcher's name", { SD_HELD: "devos-sandboxd.path" }, () => {}],
    ...["RequiredBy", "RequisiteOf", "WantedBy", "BoundBy", "ConsistsOf", "TriggeredBy", "UpheldBy", "OnFailureOf"].map((k) => [`another unit in ${k}`, { SD_DEP: `${k}=other.service` }, () => {}]),
    ...["RequiredBy", "RequisiteOf", "WantedBy", "BoundBy", "ConsistsOf", "TriggeredBy", "UpheldBy", "OnFailureOf"].map((k) => [`an answer without ${k} (Codex PR506-r2)`, { SD_MISS: k }, () => {}]),
    ["an answer with RequiredBy twice and no RequisiteOf, still eight lines", { SD_MISS: "RequisiteOf", SD_TWICE: "RequiredBy" }, () => {}],
    ["no unit, but a socket is there", {}, (p) => { rmSync(sys(p, "devos-sandboxd.service")); rmSync(sys(p, "multi-user.target.wants/devos-sandboxd.service")); }],
]) test(`w3-b2b-2 (AT16w-2): not an install this installer made (${label}): refused before anything is staged, and left as it was`, { timeout: 60_000 }, () => {
    const s = upgrade(env, between);
    assert.equal(s.r.stderr, "sandboxd-install-failed installed\n", label);
    assert.ok(!s.calls.some((c) => c.startsWith("docker")), `${label}: no Docker call`);
    assert.ok(!sdCalls(s).some((c) => /^systemctl (stop|start|enable|reset-failed|daemon-reload)/.test(c)), `${label}: nothing changed in systemd`);
    assert.ok(s.wasAlive, `${label}: the launcher still runs`);
});
}

test("w3-b2b-2 (AT16s-i, unchanged): the staging run still refuses a good install, and never asks whether it can be upgraded", { timeout: 60_000 }, () => {
  const s = upgrade({ ARGS: [] }, noteOld);
  assert.equal(s.r.stderr, "sandboxd-install-failed installed\n");
  assert.deepEqual(sdCalls(s), []);
  untouched(s, "staging");
});

// M3.1 c2-b-ii-a-1b-ii (AT16x), design note "A launcher this install stopped has its runs reaped by this install".
const ORPHANS = [["container", "c".repeat(64)], ["container", "d".repeat(64)], ["network", "e".repeat(64)]];
const seedOrphans = (p) => writeFileSync(path.join(path.dirname(p), "orphans"), ORPHANS.map((o) => `${o.join(" ")}\n`).join(""));
const orphansLeft = (s) => readFileSync(path.join(s.dir, "orphans"), "utf8").trim().split("\n").filter(Boolean);
const sweeps = (s) => s.calls.filter((c) => c.startsWith("docker ps -a -q")).length;

test("c2-b-ii-a-1b-ii (AT16x): a halted upgrade reaps what the stopped launcher left running, after the proof and before its build is released", { timeout: 60_000 }, () => {
  const s = upgrade({ SD_FAIL: "start" }, (p) => { noteOld(p); seedOrphans(p); });
  haltedUpgrade(s, "start");
  assert.deepEqual(orphansLeft(s), []);
  assert.equal(sweeps(s), 1);
  assert.ok(s.calls.findIndex((c) => c.startsWith("docker ps -a -q")) > s.calls.lastIndexOf("systemctl stop devos-sandboxd.service"), "only after the last stop");
});

test("c2-b-ii-a-1b-ii (AT16x): an object that cannot be removed, or a sweep that cannot run, adds `sandboxd-install-unswept`; the others are still removed", { timeout: 60_000 }, () => {
  const stuck = upgrade({ SD_FAIL: "start" }, (p) => { noteOld(p); seedOrphans(p); writeFileSync(path.join(path.dirname(p), "stuck"), `${ORPHANS[0][1]}\n`); });
  assert.equal(stuck.r.stderr, "sandboxd-install-failed start\nsandboxd-install-halted\nsandboxd-install-unswept\n");
  assert.deepEqual(orphansLeft(stuck), [ORPHANS[0].join(" ")]);
  assert.deepEqual(buildsOf(stuck), [oldOf(stuck)], "the build is still released");
  const cannot = upgrade({ SD_FAIL: "start" }, (p) => { noteOld(p); seedOrphans(p); writeFileSync(path.join(path.dirname(p), "bin/env"), `#!/bin/sh\ncase "$1" in SWEEP_DOCKER=*) exit 127 ;; esac\nexec /usr/bin/env "$@"\n`, { mode: 0o755 }); });
  assert.equal(cannot.r.stderr, "sandboxd-install-failed start\nsandboxd-install-halted\nsandboxd-install-unswept\n");
  assert.equal(orphansLeft(cannot).length, ORPHANS.length);
  assert.deepEqual(buildsOf(cannot), [oldOf(cannot)], "the build is still released");
});

test("c2-b-ii-a-1b-ii (AT16x): an upgrade after a halt sweeps when it halts before its own start, so an unswept halt is tried again", { timeout: 60_000 }, () => {
  const s = upgrade({ SD_FOREIGN: "/etc/x.conf" }, (p) => {
    noteOld(p); seedOrphans(p);
    const sd = path.join(path.dirname(p), "sd");
    process.kill(Number(readFileSync(path.join(sd, "pid"), "utf8")), "SIGKILL");
    for (const f of [path.join(sd, "pid"), path.join(sd, "loaded"), path.join(p, "etc/systemd/system/devos-sandboxd.service"), path.join(p, "etc/systemd/system/multi-user.target.wants/devos-sandboxd.service")]) rmSync(f);
    rmSync(path.join(p, "run/devos-sandbox"), { recursive: true });
  });
  haltedUpgrade(s, "unit-foreign");
  assert.deepEqual(orphansLeft(s), []);
});

test("c2-b-ii-a-1b-ii (AT16x): no sweep while a launcher may still run, none when none ever ran, and none on a good upgrade", { timeout: 120_000 }, () => {
  const never = upgrade({ SD_STOP_FAILS: "9" }, (p) => { noteOld(p); seedOrphans(p); });
  assert.equal(never.r.stderr, "sandboxd-install-failed stop\nsandboxd-install-halt-unproven\n");
  // A first install that halts before its start (the unit is not the manager's only file).
  const early = install({ SD_FOREIGN: "/etc/x.conf" }, seedOrphans);
  assert.equal(early.r.stderr, HALTED_AFTER("unit-foreign"));
  // The new launcher runs the same sweep itself when it starts (AT9), so the installer leaves it to that.
  const good = upgrade({}, (p) => { noteOld(p); seedOrphans(p); });
  assert.equal(good.r.status, 0, good.r.stderr);
  for (const s of [never, early, good]) { assert.equal(sweeps(s), 0); assert.equal(orphansLeft(s).length, ORPHANS.length); }
});

test("c2-b-ii-a-1b-ii (AT16x): a first install that halts after its start sweeps too", { timeout: 60_000 }, () => {
  const s = install({ SD_FAIL: "enable" }, seedOrphans);
  assert.equal(s.r.stderr, HALTED_AFTER("enable"));
  assert.deepEqual(orphansLeft(s), []);
});

// M3.1 w3-c (AT16o), design note "Old builds go only after a good install, by this installer's own names".
const OLD_ID = "i-20260101000000-0a0b0c0d";
const OLD_ID2 = "i-20260202000000-1a1b1c1d";
const TAGS = ["devos-sandboxd-build", "ghcr.io/devos/sandbox-agent", "ghcr.io/devos/sandbox-egress"];
/** What older builds and killed runs leave, beside things that only look like it. */
const clutter = (p) => {
  noteOld(p);
  const dir = path.dirname(p);
  const root = path.join(p, "root/.devos/sandbox");
  const prev = readFileSync(path.join(dir, "old"), "utf8").slice("builds/".length);
  writeFileSync(path.join(dir, "images"), [...[OLD_ID, OLD_ID2, prev].flatMap((b) => TAGS.map((t) => `${t}:${b}`)), ...OTHERS].join("\n") + "\n");
  writeFileSync(path.join(dir, "extracts"), [`devos-sandboxd-extract-${OLD_ID}`, `devos-sandboxd-extract-${prev}`, `my-devos-sandboxd-extract-${OLD_ID}`, `devos-sandboxd-extract-${OLD_ID}-x`].join("\n") + "\n");
  for (const b of [OLD_ID, "i-mine", `${OLD_ID}.bak`]) { mkdirSync(path.join(root, "builds", b, "app"), { recursive: true }); writeFileSync(path.join(root, "builds", b, "app", "x"), "x"); }
  mkdirSync(path.join(dir, "outside"));
  writeFileSync(path.join(dir, "outside", "keep"), "x");
  symlinkSync(path.join(dir, "outside"), path.join(root, "builds", OLD_ID2));
  symlinkSync(`builds/${OLD_ID}`, path.join(root, `current.${OLD_ID}.tmp`));
  writeFileSync(path.join(root, "current.mine.tmp"), "x");
  writeFileSync(`${path.join(p, "etc/systemd/system/devos-sandboxd.service")}.${OLD_ID}.tmp`, "x");
};
const OTHERS = ["<none>:<none>", "ghcr.io/devos/sandbox-agent:latest", "ghcr.io/devos/sandbox-agent:i-mine", `ghcr.io/devos/sandbox-agent:${OLD_ID}-x`, `ghcr.io/devos/sandbox-agent-x:${OLD_ID}`, `example.org/ghcr.io/devos/sandbox-agent:${OLD_ID}`];
const listed = (s, f) => readFileSync(path.join(s.dir, f), "utf8").trim().split("\n");
const idOf = (b) => b.slice("builds/".length);

test("w3-c (AT16o): a good upgrade removes what older builds and killed runs left, and keeps this build, the previous one and everything not named by this installer", { timeout: 120_000 }, () => {
  const s = upgrade({}, clutter);
  assert.equal(s.r.status, 0, s.r.stderr);
  assert.equal(s.r.stderr, "");
  assert.ok(s.r.stdout.startsWith("sandboxd-install-ok "));
  const prev = idOf(oldOf(s));
  assert.deepEqual(listed(s, "images"), [...TAGS.map((t) => `${t}:${prev}`), ...OTHERS], "only the old builds' own tags went");
  assert.deepEqual(listed(s, "extracts"), [`devos-sandboxd-extract-${prev}`, `my-devos-sandboxd-extract-${OLD_ID}`, `devos-sandboxd-extract-${OLD_ID}-x`]);
  assert.deepEqual(readdir(path.join(s.root, "builds")).sort(), [idOf(currentOf(s)), prev, "i-mine", `${OLD_ID}.bak`, OLD_ID2].sort(), "a link of an old build's name is left alone");
  assert.ok(existsSync(path.join(s.dir, "outside", "keep")), "nothing behind a link is removed");
  assert.deepEqual(readdir(s.root).sort(), ["builds", "current", "current.mine.tmp"]);
  assert.ok(!existsSync(`${unitPath(s)}.${OLD_ID}.tmp`));
  // Only once the install stands: after the last proof (the last systemctl or busctl call, which follows the switch of
  // `current`), and with no forced image removal.
  const sweep = s.calls.findIndex((c) => c === "docker ps -a --format {{.Names}}");
  assert.ok(sweep > s.calls.findLastIndex((c) => /^(systemctl|busctl) /.test(c)) && s.calls.includes("systemctl enable --no-reload devos-sandboxd.service"));
  // No argument of any `rmi` is an option (a build id's random part can start with `f`, so `-f` is not searched inside one).
  assert.ok(!s.calls.some((c) => /^docker rmi(?: \S+)*? -/.test(c)));
  assert.ok(s.wasAlive, "the launcher still runs");
});

test("w3-c (AT16o): what cannot be removed is reported, never stops the rest and never fails the install", { timeout: 120_000 }, () => {
  const stuck = upgrade({ FAIL_RM_BUILD: "1" }, (p) => { clutter(p); writeFileSync(path.join(path.dirname(p), "stuck"), `devos-sandboxd-extract-${OLD_ID}\n${TAGS[1]}:${OLD_ID}\n`); });
  assert.equal(stuck.r.status, 0, stuck.r.stderr);
  assert.equal(stuck.r.stderr, "sandboxd-install-old-left\n");
  assert.ok(stuck.r.stdout.startsWith("sandboxd-install-ok "));
  const tags = listed(stuck, "images");
  assert.ok(tags.includes(`${TAGS[1]}:${OLD_ID}`) && !tags.includes(`${TAGS[0]}:${OLD_ID}`) && !tags.includes(`${TAGS[2]}:${OLD_ID}`) && !tags.some((t) => TAGS.some((r) => t === `${r}:${OLD_ID2}`)));
  assert.ok(existsSync(path.join(stuck.root, "builds", OLD_ID)));
  assert.deepEqual(readdir(stuck.root).sort(), ["builds", "current", "current.mine.tmp"], "the temp names still went");
  const blind = upgrade({ FAIL_LS: "1" }, clutter);
  assert.equal(blind.r.status, 0, blind.r.stderr);
  assert.equal(blind.r.stderr, "sandboxd-install-old-left\n");
  assert.ok(!existsSync(path.join(blind.root, "builds", OLD_ID)), "the build directory went although Docker listed nothing");
  assert.ok(listed(blind, "images").includes(`${TAGS[1]}:${OLD_ID}`));
});

test("w3-c (AT16o): an upgrade that fails sweeps nothing", { timeout: 120_000 }, () => {
  const s = upgrade({ SD_FAIL: "enable" }, clutter);
  assert.equal(s.r.status, 1);
  assert.ok(listed(s, "images").includes(`${TAGS[1]}:${OLD_ID}`) && existsSync(path.join(s.root, "builds", OLD_ID)));
  assert.equal(currentOf(s), oldOf(s));
});

test("w3-c (AT16o): a first install sweeps too, and a staging run sweeps nothing", { timeout: 120_000 }, () => {
  const seed = (p) => {
    const dir = path.dirname(p);
    writeFileSync(path.join(dir, "images"), `${TAGS[1]}:${OLD_ID}\nghcr.io/devos/sandbox-agent:latest\n`);
    mkdirSync(path.join(p, "root/.devos/sandbox/builds", OLD_ID), { recursive: true, mode: 0o700 });
  };
  const first = install({}, seed);
  assert.equal(first.r.status, 0, first.r.stderr);
  assert.equal(first.r.stderr, "");
  assert.deepEqual(listed(first, "images"), ["ghcr.io/devos/sandbox-agent:latest"]);
  assert.deepEqual(buildsOf(first), [currentOf(first)]);
  const run = setup({}, seed);
  assert.equal(run.r.status, 0, run.r.stderr);
  assert.ok(run.r.stdout.startsWith("sandboxd-install-staged "));
  assert.deepEqual(listed(run, "images"), [`${TAGS[1]}:${OLD_ID}`, "ghcr.io/devos/sandbox-agent:latest"]);
  assert.deepEqual(buildsOf(run), [`builds/${OLD_ID}`]);
});

test("w3-c (AT16o): no step of the sweep starts after 120 s, the listings included", { timeout: 30_000 }, () => {
  // The script's own two functions, with a `bx` that only logs when it was started and moves bash's clock on 70 s a call.
  const src = readFileSync(SCRIPT, "utf8");
  const fn = (f) => { const i = src.indexOf(`\n${f}() {`); return src.slice(i, src.indexOf(f === "is_old" ? "}\n" : "\n}\n", i) + 3); };
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "devos-sweep-")));
  made.push(root);
  mkdirSync(path.join(root, "builds", OLD_ID), { recursive: true });
  const go = (extracts) => spawnSync(REAL_BASH, ["-c", `${fn("is_old")}\n${fn("sweep_old")}
bx() { echo "$SECONDS $3" ; BX_OUT=""; [ "$3" != ps ] || BX_OUT="$EXTRACTS"; SECONDS=$((SECONDS + 70)); }
fsx() { bx 30 docker "$1"; }
SECONDS=0 ROOT="$R" CUR="$R/current" UNIT="$R/unit" DROPIN="$R/dropin" NEWB=/b/i-20260303000000-2a2b2c2d PREV="" DOCKER=docker
sweep_old; echo "rc $?"`], { encoding: "utf8", env: { PATH: process.env.PATH, R: root, EXTRACTS: extracts } }).stdout.trim().split("\n");
  const x = (id) => `devos-sandboxd-extract-${id}`;
  assert.deepEqual(go(x(OLD_ID)), ["0 ps", "70 rm", "rc 1"], "at 140 s neither the image listing nor a removal starts");
  assert.deepEqual(go(""), ["0 ps", "70 image", "rc 1"]);
});
