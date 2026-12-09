#!/usr/bin/env bash
# M3.1 c2-b-ii-a (docs/modules/M3.1.md, decisions A–D, AT16, AT16b, AT16s, AT16v, AT16w): the sandbox launcher's installer
# on the DevOS host, from the checked-out, D1-passed SHA. Run as root, or by hand the same way:
#   1. one install at a time (flock), the devos-sandbox group, the Docker `rm -f` checks (decision D);
#   2. builds the launcher image from a base pinned by digest and extracts /node and /app into this install's own build
#      directory, `/root/.devos/sandbox/builds/<build>`, made new and never over a live one (A, AT16v);
#   3. builds the proxy image and the interim role image (role.Dockerfile, pinned base) and tags them in their catalogue
#      repositories under this install's own tag `:i-<build>` (C);
#   4. pins each name to the digest Docker reports for the local image in that name's own repository (design note "A digest
#      is chosen by its repository, never by its position", Codex PR430-r3), checks each image's config with the
#      launcher's checkImageConfig and the catalogue with the built package's own readCatalogue (C);
#   5. c2-b-ii-a-1b-i-w, design note "A start is proved to run the files it installs, and boot runs only the last proved
#      build" (M3.1, after PR434-r3): proves the stop, installs the unit (which runs `/root/.devos/sandbox/current`), starts
#      this build through a runtime drop-in that overrides only `ExecStart=` and the restart policy, proves the serving
#      launcher is this build's own by `/proc/<pid>/exe` and `cmdline`, then switches `current` to it by one rename,
#      removes the drop-in, enables the unit, writes the record, and sweeps every other build directory (AT16w).
# Every failure after the stop halts (AT16b): the unit is stopped, disabled and removed; `current` is never switched by a
# failed proof, so it keeps naming the last proved build. After a proved stop the halt runs this build's restart sweep in a
# process group of its own, killed as a whole when it ends (AT16r, c2-b-ii-a-1b-ii). Success prints `sandboxd-install-ok agent=<digest> egress=<digest>`.
# Decision B: a /run that carries a default ACL, or a host without getfacl (or without busctl and its system bus), is refused before anything is built.
# Every failure prints one fixed line `sandboxd-install-failed <reason>` on stderr and exits 1, quoting nothing from Docker.
# SANDBOXD_PREFIX (which also prefixes /proc), DOCKER, SYSTEMCTL, GETFACL, BUSCTL, SANDBOXD_SOCKET_WAIT and SANDBOXD_REAP_LIMIT exist only for the test (scripts/test/sandbox-install.test.mjs); the server never sets
# them.

# Pre-review of #447 (low 3), design note "The shell never writes to stderr": a caller's exported SHELLOPTS (`xtrace` writes a
# trace line for every command to the shell's own stderr, which can block on a full pipe) or BASH_ENV (sourced by every
# non-interactive bash) is dropped before anything else: the script re-execs itself once without them. The group's own fd 2 is
# /dev/null, so no trace line of the group (nor the shell's) reaches the real stderr, and the real stderr is carried to the
# new shell as fd 2 again (fd 3 is closed in it). A host without `env`, or an exec that fails, prints the fixed line by a
# time-limited external `printf` and exits 1. After the exec SHELLOPTS is no longer exported, so it cannot loop.
{ r=0; case "$(declare -p SHELLOPTS)" in "declare -"*x*" SHELLOPTS="*) r=1 ;; esac; [ -z "${BASH_ENV+x}" ] || r=1
  if [ "$r" = 1 ]; then
    if command -v env >/dev/null; then
      shopt -s execfail
      exec env -u SHELLOPTS -u BASH_ENV "$BASH" "${BASH_SOURCE[0]}" "$@" 2>&3 3>&-
      # Only a failed exec gets here, with the exec's redirections left in place (fd 2 the real stderr, fd 3 closed).
      { set +x; } 2>/dev/null
      timeout --kill-after=1 5 printf '%s\n' "sandboxd-install-failed setup" >&2
    else
      timeout --kill-after=1 5 printf '%s\n' "sandboxd-install-failed setup" >&3
    fi
    exit 1
  fi; unset r; } 3>&2 2>/dev/null
# Pre-review of #447 (low 1), same note: no child inherits the lock (fd 9) or the stderr copy (fd 8): every external command
# carries `8>&- 9>&-` on itself (the `flock` itself needs fd 9; `say`'s `printf` closes fd 8 after duplicating it). A group
# never closes them as a whole: a trap runs inside the group it interrupts, with its redirections, and `say` needs fd 8 there.
# Codex PR442-r1: the first command after that group arms a self-contained trap (no function needed), so a signal before `fail` exists
# still prints the fixed line and exits 1 (ignoring SIGPIPE itself, so a dead stderr changes nothing; pre-review low); the
# `fail` trap below replaces it. Codex PR444-r2: its line is written like every other one, by a time-limited external
# `printf` (fd 3 carries stderr into the group, whose own fd 2, and so the shell's job-status line, is /dev/null), so a
# full stderr pipe cannot hold a signalled run either. No line the installer prints is a builtin write.
trap 'trap "" PIPE; { timeout --kill-after=1 5 printf "%s\n" "sandboxd-install-failed interrupted" >&3 3>&- 8>&- 9>&-; } 3>&2 2>/dev/null || true; exit 1' INT TERM HUP
set -euo pipefail
umask 077

# Pre-review of c2-b-ii-a-1b (medium 2): a write to a closed or dead stderr never changes the outcome: SIGPIPE is ignored
# for the whole script, and every fixed line is best effort.
trap '' PIPE
# Pre-review 3 of c2-b-ii-a-1b-i (medium): a trap runs with whatever redirections the interrupted function call or group
# has applied (`d … >/dev/null 2>&1`), so the fixed lines never go to fd 2 there: the script's own
# stderr is duplicated once, here, as fd 8, and `say` writes only to it (best effort: a closed stderr leaves no fd 8).
# (Bash, not in POSIX mode, keeps running when this redirection fails: a closed stderr leaves fd 8 unset.)
exec 8>&2 || true
# Codex PR444-r1, same class (pre-review of its fix): `fail` calls `say` with INT, TERM and HUP ignored and, after the lock,
# with the install lock held, so a builtin `printf` to a full stderr pipe whose reader never reads could hold the run and
# the lock for ever. Every fixed line is therefore written by a time-limited external `printf` (`timeout` resets the
# child's TERM to default; `--kill-after` is the backstop). The group's `2>/dev/null` also covers the shell's own
# job-status line if the kill-after fires, which would otherwise be a blocking write to the same full stderr (pre-review
# low). Fixed lines stay best effort.
say() { { timeout --kill-after=1 5 printf '%s\n' "$1" >&8 8>&- 9>&-; } 2>/dev/null || true; }
HALT=0
# Pre-review 2 of c2-b-ii-a-1b-i (low 2): once a failure is being handled, no second signal can cut it short.
fail() { trap '' INT TERM HUP; say "sandboxd-install-failed $1"; [ "$HALT" = 0 ] || halt; exit 1; }
# Design note "One boundary for signals, one rule for paths" (a), after Codex PR437-r3 (1) and PR442-r1: the failing trap is
# armed as the script's first action, before any path, variable or environment step and before the lock, so no step of the installer runs outside a trap that prints a
# fixed line. It is never held or re-armed (design note "Cleanup is named before the step that makes it, and runs where
# no signal can stop it", below).
trap 'fail interrupted' INT TERM HUP
# Design note "The shell never writes to stderr" (Codex PR444-r3, after PR444-r1, its pre-review and PR444-r2): from here
# on the shell's own fd 2 is /dev/null, so nothing bash writes by itself (a job-status line for a signalled child, an
# errexit or redirection diagnostic) can block on a full stderr pipe. The real stderr lives only as fd 8, and only `say`
# (a time-limited external `printf`) writes there. `say`, `fail` and the failing trap are armed above, before this line, so
# no signal finds a trap whose line would go to /dev/null.
exec 2>/dev/null || fail setup

# Base images, resolved in CI on 8 Dec 2026 (M3.1 build record, c2-b-ii-a): multi-arch index digests.
readonly NODE_SLIM='node:22-bookworm-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb'
readonly NODE_ALPINE='node:22-alpine@sha256:4e5e4d771c83a7427bf92fa7706b43a3bb0e0374ff2583319a4af2e46e05e694'

P="${SANDBOXD_PREFIX:-}"
DOCKER="${DOCKER:-docker}"
SYSTEMCTL="${SYSTEMCTL:-systemctl}"
GETFACL="${GETFACL:-getfacl}"
BUSCTL="${BUSCTL:-busctl}"
SOCKET_WAIT="${SANDBOXD_SOCKET_WAIT:-1800}"
# Design note "No line the installer prints can block": the fixed line goes through `fail` (and so `say`), not a builtin write.
[[ "$SOCKET_WAIT" =~ ^(0|[1-9][0-9]{0,5})$ ]] || fail setup
SOCKET="$P/run/devos-sandbox/sandbox.sock"
UNIT="$P/etc/systemd/system/devos-sandboxd.service"
WANTS="$P/etc/systemd/system/multi-user.target.wants/devos-sandboxd.service"
# c2-b-ii-a-1b-i-w (design note "A start is proved to run the files it installs, and boot runs only the last proved build",
# (c)): the proof start's runtime drop-in. It overrides only `ExecStart=` and the restart policy; the unit's own conditions
# stay as the operator has them.
DROPIN="$P/run/systemd/system/devos-sandboxd.service.d/50-devos-install.conf"
# Same note (d): the proof reads the started launcher's identity from /proc (under the test prefix in tests).
PROC="$P/proc"
# Pre-review of the #442 replacement (nit 5): a killed `dirname` must not turn the repository into `/`; every command
# substitution here is checked by the installer itself (a substitution's subshell does not inherit the failing trap).
SELF_DIR="$(dirname "${BASH_SOURCE[0]}" 8>&- 9>&-)" || fail setup
REPO="$(cd "$SELF_DIR/../.." && pwd)" || fail setup
[[ "$REPO" == /* ]] || fail setup
ROOT="$P/root/.devos/sandbox"
CUR="$ROOT/current"
# Pre-review 1 (low): the lock lives in root's own directory, never in the world-writable /run/lock.
LOCK="$P/root/.devos/sandboxd-install.lock"
# The launcher's own lock (the unit's `flock`), which the halt's restart sweep holds for its whole run (1b-ii low 1).
RUNLOCK="$P/root/.devos/sandboxd.lock"
# Codex PR424-r1 (3), design note "The installer and the launcher name one daemon": every Docker call here uses the
# endpoint the launcher's driver pins (host.ts `DOCKER_HOST`), with an empty client configuration (no saved context, no
# injected proxies), so the images are built, inspected and tagged on the daemon the launcher runs them from. The test's
# fake docker ignores them.
# Codex PR424-r2 (3), same note: the client takes nothing from the caller's environment. Every inherited `DOCKER_*`,
# `BUILDX_*` and `BUILDKIT_*` variable is dropped (a `BUILDX_BUILDER` or `BUILDX_CONFIG` would send `docker build` to
# another builder), so buildx reads its builder from the empty client configuration below: the daemon's own default.
ENVS="$(compgen -e)" || fail setup
for v in $ENVS; do case "$v" in DOCKER_*|BUILDX_*|BUILDKIT_*) unset "$v" ;; esac; done
export DOCKER_HOST="unix:///var/run/docker.sock"

# Runs a Docker call with a time limit; its output is never printed (it could quote image config).
d() { local t="$1"; shift; timeout --kill-after=10 "$t" "$DOCKER" "$@" 8>&- 9>&-; }
sc() { timeout --kill-after=10 120 "$SYSTEMCTL" "$@" >/dev/null 2>&1 8>&- 9>&-; }
# The stop is proved: a unit that is not loaded and not running needs none; otherwise `stop` must leave it inactive or failed.
stopped() {
  local load state
  load="$(timeout --kill-after=10 30 "$SYSTEMCTL" show -p LoadState --value devos-sandboxd 2>/dev/null 8>&- 9>&-)" || load=unanswered
  load="${load//[^a-z-]/}"
  state="$(timeout --kill-after=10 30 "$SYSTEMCTL" is-active devos-sandboxd 2>/dev/null 8>&- 9>&-)" || true
  if [ "$load" = not-found ]; then case "$state" in inactive|failed) return 0 ;; esac; fi
  sc stop devos-sandboxd || return 1
  state="$(timeout --kill-after=10 30 "$SYSTEMCTL" is-active devos-sandboxd 2>/dev/null 8>&- 9>&-)" || true
  case "$state" in inactive|failed) return 0 ;; *) return 1 ;; esac
}
# c2-b-ii-a-1b-ii (Codex PR428-r2 (1) and PR428-r3 (2)), design note "A launcher this install stopped has its runs reaped by
# this install" as amended by "Nothing the halt starts outlives it" (M3.1): after a proved stop the halt runs this build's own
# restart sweep (every labelled container and network, at any age). The sweep's node runs in a process group made for it
# (`setsid`, which does not fork here: a background child of this non-interactive shell never leads a group), and its Docker
# calls stay in that group (`dockerCli`'s `inGroup`), so the whole group is killed when the sweep ends, whatever it left, and
# by a watchdog in a session of its own at REAP_LIMIT seconds, which also holds if this shell is killed outright. Exits 0
# only when every labelled object was listed and removed.
REAP_PG=""
REAP_W=""
# Pre-review of 1b-ii (low 2): job control stays off, so `setsid` never forks and `$!` names the sweep's own group.
set +m
REAP_LIMIT="${SANDBOXD_REAP_LIMIT:-600}"
reapkill() {
  [ -z "$REAP_PG" ] || kill -KILL -- "-$REAP_PG" 2>/dev/null 8>&- 9>&-
  [ -z "$REAP_W" ] || kill -KILL -- "-$REAP_W" 2>/dev/null 8>&- 9>&-
  [ -z "$REAP_W" ] || wait "$REAP_W" 2>/dev/null
  REAP_PG=""; REAP_W=""
}
reap() {
  local rc
  # OWN is this install's build directory, set once with STAGE; STAGE is cleared after the switch (the EXIT trap no longer
  # removes the directory), OWN never is.
  [ -n "$OWN" ] && [ -f "$OWN/node" ] && [ -f "$OWN/app/dist/index.js" ] || return 1
  # Pre-review of 1b-ii (low 1), design note "Nothing the halt starts outlives it": the sweep holds the launcher's own lock
  # (the unit's `flock --nonblock` on /root/.devos/sandboxd.lock) for its whole run, so no launcher can start and take runs
  # while the sweep removes labelled objects, and a launcher that still holds the lock (one this halt could not see) makes
  # the sweep refuse (exit 75, an incomplete sweep) rather than reap that launcher's runs. `--no-fork` execs node in place,
  # so node keeps leading its own group and session, and the lock dies with the group. The lock is never opened via a link.
  [ ! -L "$RUNLOCK" ] || return 1
  SWEEP_DOCKER="$DOCKER" setsid flock --nonblock --no-fork --conflict-exit-code 75 "$RUNLOCK" "$OWN/node" --input-type=module -e '
    // Pre-review of 1b-ii (low 2): the sweep runs only as the leader of its own group and session (setsid did not fork),
    // else the installer could not kill what it starts; any other layout is an incomplete sweep.
    const st = (await import("node:fs")).readFileSync("/proc/self/stat", "utf8").replace(/^.*\) /, "").split(" ");
    if (Number(st[2]) !== process.pid || Number(st[3]) !== process.pid) process.exit(4);
    const { restartSweep, dockerCli, SWEEP_LISTING_OUTPUT } = await import(process.argv[1]);
    const bin = process.env.SWEEP_DOCKER;
    const r = await restartSweep({ docker: dockerCli(bin, undefined, { inGroup: true }), sweepDocker: dockerCli(bin, SWEEP_LISTING_OUTPUT, { inGroup: true }), log: () => {} });
    process.exit(r.failed === 0 ? 0 : 3);
  ' "$OWN/app/dist/index.js" </dev/null >/dev/null 2>&1 8>&- 9>&- &
  REAP_PG=$!
  setsid bash -c 'sleep "$2"; kill -KILL -- "-$1"' reap-watchdog "$REAP_PG" "$REAP_LIMIT" </dev/null >/dev/null 2>&1 8>&- 9>&- &
  REAP_W=$!
  wait "$REAP_PG"; rc=$?
  reapkill
  [ "$rc" = 0 ]
}
# Design note "A failed install never starts anything" (AT16b), as 1b-i-w keeps it: every failure after the stop stops the
# unit, disables it and removes the unit, its wants link and the proof drop-in, then reports whether that was proved.
# As 1b-i-w amends it ("boot runs only the last proved build"): the halt never touches `current`, so it keeps naming the
# previous proved build (or nothing, on a first install).
halt() {
  trap '' INT TERM HUP
  HALT=0
  set +e
  local stop_ok=0 load rc state
  # Codex PR453-r1 (1), design note "Every proof is read after the last change it depends on": the first stop is proved
  # while the unit and the proof drop-in are still loadable, so a dependency could start the launcher again before their
  # removal and reload. The stop is therefore proved a second time, after the last reload, and only then are this
  # install's build and tags released (INSTALLED=0) or the halt reported as clean.
  stopped && stop_ok=1
  sc disable devos-sandboxd
  { rm -f "$UNIT" "$UNIT.tmp" "$WANTS" "$DROPIN" "$DROPIN.tmp" 8>&- 9>&-; } 2>/dev/null
  sc daemon-reload
  load="$(timeout --kill-after=10 30 "$SYSTEMCTL" show -p LoadState --value devos-sandboxd 2>/dev/null 8>&- 9>&-)"; rc=$?
  [ "$rc" = 0 ] || load=unanswered
  if [ "$stop_ok" = 1 ]; then
    state="$(timeout --kill-after=10 30 "$SYSTEMCTL" is-active devos-sandboxd 2>/dev/null 8>&- 9>&-)" || true
    case "$state" in inactive|failed) INSTALLED=0 ;; *) stop_ok=0 ;; esac
  fi
  # 1b-ii: the restart sweep runs only after the stop is proved after the last reload; a stop that is not proved sweeps
  # nothing, because that launcher may still run and still owns its runs.
  if [ "$stop_ok" = 1 ]; then reap || say "sandboxd-install-unswept"; fi
  # Same note (Codex PR450-r3 (2)): `halted` also needs the proof drop-in proved gone (a link included), so a drop-in the
  # removal could not take (a directory at its path) is never reported as a clean halt.
  if [ "$stop_ok" = 1 ] && [ ! -e "$UNIT" ] && [ ! -L "$UNIT" ] && [ ! -e "$WANTS" ] && [ ! -L "$WANTS" ] \
     && [ ! -e "$DROPIN" ] && [ ! -L "$DROPIN" ] && [ "$load" = not-found ]; then
    say "sandboxd-install-halted"
  else
    say "sandboxd-install-halt-unproven"
  fi
}
INSTALLED=0
KEEP=0
EXTRACT=""

[ -n "$P" ] || [ "$(id -u 8>&- 9>&-)" -eq 0 ] || fail not-root
# Pre-review of the PR424-r2 fix (low 2): every step has a failure handler, so every failure prints its fixed line.
# Pre-review of the #437 replacement (low 1): no directory is made through a link either, so each existing component above
# the install root is proved not to be a link before the `mkdir` (the real-path check below then proves the whole path).
for c in "$P/root" "$P/root/.devos" "$ROOT"; do [ ! -L "$c" ] || fail setup; done
mkdir -p "$(dirname "$LOCK" 8>&- 9>&-)" "$ROOT" 2>/dev/null 8>&- 9>&- || fail setup
# Same note (b): every path the installer acts on is proved with the launcher's own rule (`hostPaths` resolves the real path
# and requires the literal `/root/.devos/sandbox/builds/` prefix). A link anywhere above the install root (a linked `/root`,
# `/root/.devos` or install root) is refused here, before the lock is taken or anything is made through it.
# Codex PR440-r3, design note "A path read back from a command keeps its last byte" (M3.1): a command substitution strips
# every trailing newline, including newlines that belong to a name, so `realpath`'s answer is read with a sentinel byte
# after it and compared with the literal path, its one newline and the sentinel, byte for byte. A target named with a
# trailing newline then never matches the literal path.
real_is() { local r; r="$(realpath -e "$1" 2>/dev/null 8>&- 9>&- && printf x)" || return 1; [ "$r" = "$2"$'\n'x ]; }
real_is "$ROOT" "$ROOT" || fail setup
# Pre-review of the PR440-r1 fix (low): the lock is never opened through a link, and opening it truncates nothing.
[ ! -L "$LOCK" ] || fail setup
{ exec 9>>"$LOCK"; } 2>/dev/null || fail setup
flock -n 9 8>&- || fail locked
# Codex PR426-r1 (2): decision B needs getfacl; a host without it is refused before anything is created or probed.
command -v "$GETFACL" >/dev/null 2>&1 || fail getfacl-missing
# Codex PR450-r2: the effective command is read back over D-Bus with busctl (systemd's own tool); a host without it is
# refused here, before anything is built.
command -v "$BUSCTL" >/dev/null 2>&1 || fail busctl-missing
# Pre-review of the PR450-r2 fix (low 1): busctl needs the system bus (systemctl does not), so the bus is proved reachable,
# and its JSON layout is proved to be the one the read-back expects, here, before anything is built or stopped: systemd's
# `Version` in short JSON. `DBUS_SYSTEM_BUS_ADDRESS` is dropped (nit 3), so both reads go to the real system bus.
bv="$(timeout --kill-after=10 30 env -u DBUS_SYSTEM_BUS_ADDRESS "$BUSCTL" --json=short get-property org.freedesktop.systemd1 /org/freedesktop/systemd1 org.freedesktop.systemd1.Manager Version 2>/dev/null 8>&- 9>&-)" || fail busctl-missing
[ "${bv:0:20}" = '{"type":"s","data":"' ] || fail busctl-missing
# 1b-ii: the halt's sweep runs in a process group of its own (`setsid`), so a host without it is refused here, before
# anything is built or stopped; the limit (a test-only override) must be a whole number of seconds.
command -v setsid >/dev/null 2>&1 || fail setsid-missing
case "$REAP_LIMIT" in ""|*[!0-9]*|0*) fail setup ;; esac

# Staging is this install's own build directory under `$ROOT/builds` (c2-b-ii-a-1b-i-v); made after the lock (a second
# install never removes the first one's staging).
cleanup() {
  # Pre-review of the #442 replacement (low 2): signals are ignored first, before anything else the EXIT trap does.
  trap '' INT TERM HUP
  # Pre-review of the PR428-r2 fix (low 1): nothing in the EXIT trap decides the exit status.
  set +e
  if [ "$HALT" = 1 ]; then say "sandboxd-install-failed unexpected-exit"; halt; fi
  # 1b-ii: nothing the halt started outlives the installer (its sweep group and watchdog are killed here too).
  reapkill
  # Codex PR426-r3 (3): only a container this install created, by its own name, is removed.
  if [ -n "$EXTRACT" ]; then d 60 rm -f "$EXTRACT" >/dev/null 2>&1 || true; fi
  # Pre-review of c2-b-ii-a-1b-i-s (low 2): the launcher's build image is this run's own tag, released unless already proved gone.
  # 1b-i-w: the run's pinned tags stay only while its launcher may be serving them (from the start until a proved stop).
  # What is left goes in one `rmi`.
  if [ -n "$BUILD" ]; then
    local tags=()
    [ "$BUILD_TAG" = 1 ] && tags+=("devos-sandboxd-build:$BUILD")
    [ "$INSTALLED" = 1 ] || [ "$KEEP" = 1 ] || tags+=("ghcr.io/devos/sandbox-agent:$BUILD" "ghcr.io/devos/sandbox-egress:$BUILD")
    [ "${#tags[@]}" = 0 ] || d 60 rmi "${tags[@]}" >/dev/null 2>&1 || true
  fi
  # The staging directory (it holds the empty Docker client configuration) goes last, after the Docker calls above.
  # Design note "No line the installer prints can block" (pre-review low): the group's fd 2 also takes the shell's own
  # job-status line if `rm` alone is killed, which would otherwise be a blocking write with the signals ignored.
  # Pre-review of 1b-i-w (low 3): a build directory a launcher may still run from (a halt that could not prove its stop)
  # is kept, as its tags are.
  # A put-back that was not proved (KEEP) keeps them too: `current` may still name this build.
  [ -z "$STAGE" ] || [ "$INSTALLED" = 1 ] || [ "$KEEP" = 1 ] || { rm -rf "$STAGE" 8>&- 9>&-; } 2>/dev/null
}
# Pre-review 3 (low 2): the EXIT trap is set before the staging directory exists, so no early failure leaves it behind.
STAGE=""
OWN=""
BUILD=""
BUILD_TAG=1
trap cleanup EXIT
# Pre-review 3 (medium), design note "The live catalogue's names never move": each install tags its images under a tag of
# its own (`:i-<build>`), so the names the running launcher's catalogue pins (`name@sha256:<old>`) stay resolvable through
# a failed install; this install removes its own tags on exit. The same id names this install's build directory.
# The EXIT trap acts on STAGE and BUILD only once each is set: STAGE right before this run's `mkdir` of the build directory
# (its name proved absent), BUILD once DOCKER_CONFIG names its empty client configuration (no tag of this id can exist
# before), so a refused `builds`, a signal before that point or a failed client configuration makes no Docker call at all.
B="i-$(date -u +%Y%m%d%H%M%S 8>&- 9>&-)-$(od -An -N4 -tx1 /dev/urandom 8>&- 9>&- | tr -d ' \n' 8>&- 9>&-)" || fail setup
[[ "$B" =~ ^i-[0-9]{14}-[0-9a-f]{8}$ ]] || fail setup
# c2-b-ii-a-1b-i-v (a): `builds` must be root's own real directory (never a link that would put a build elsewhere), and the
# build directory is made by one plain `mkdir`, which fails on any existing entry, so no install ever writes into a live
# build or another install's staging. STAGE names it only once its name is proved absent under the install lock, so the
# EXIT trap never removes a directory another run made.
# Pre-review (nit): an existing `builds` must also be this user's own; its mode is set to 0700 by the `chmod` after the
# real-path check below (`mkdir -p -m` sets it only when it creates the directory; ShellCheck SC2174).
{ mkdir -p -m 0700 "$ROOT/builds" 8>&- 9>&- && [ -d "$ROOT/builds" ] && [ ! -L "$ROOT/builds" ] && [ -O "$ROOT/builds" ]; } 2>/dev/null || fail setup
# Same note (b): the build directory's parent has the real path the launcher requires, byte for byte, so any build this
# installer stages is one `hostPaths` accepts (a link swapped in above it since the first check is refused too).
# Codex PR440-r1 (medium): this check comes before the only change to an existing directory (the `chmod`), so a rejected
# linked path is never modified, its mode included.
# Codex PR440-r2, decision "A run is checked against the links each check can see; the launcher refuses the rest" (M3.1): a
# shell has no openat, so a link root swaps in above `builds` during the run can still get an empty `builds` (or lock file)
# made through it; a link present here is refused before the `chmod`, the build directory and every Docker call, and a
# build staged through a link swapped in later gets no catalogue from the launcher (`hostPaths`, AT8).
real_is "$ROOT/builds" "$P/root/.devos/sandbox/builds" || fail setup
chmod 0700 "$ROOT/builds" 2>/dev/null 8>&- 9>&- || fail setup
# Design note "Cleanup is named before the step that makes it, and runs where no signal can stop it" (M3.1, after the
# review-round limit on #442: PR437-r1 (3), PR442-r2 and PR442-r3 each found a way for a signal to leave the build
# directory, because its removal depended on which process a signal reached and when). The name is proved absent first
# (under the install lock, with a random id, so only this run can make it) and STAGE names it BEFORE the `mkdir`: however
# the `mkdir` ends (made, failed, killed after making the directory, or the installer signalled at any point), the EXIT
# trap owns the path. The EXIT trap ignores INT, TERM and HUP before it removes anything, and an ignored signal stays
# ignored in the commands it runs (`rm`), so no later signal can cut the removal short. No signal is ever held or
# re-armed here: the failing trap armed at the top stays in force.
[ ! -e "$ROOT/builds/$B" ] && [ ! -L "$ROOT/builds/$B" ] || fail setup
STAGE="$ROOT/builds/$B"
OWN="$STAGE"
mkdir -m 0700 "$STAGE" 2>/dev/null 8>&- 9>&- || fail setup
# PR424-r1 (3): an empty client configuration, inside the staging directory (removed on exit).
mkdir -m 0700 "$STAGE/docker-config" 2>/dev/null 8>&- 9>&- || fail setup
export DOCKER_CONFIG="$STAGE/docker-config"
# Codex PR437-r2 (1): BUILD, which arms the EXIT trap's `rmi`, is set only once the empty client configuration is in place
# (no tag of this id exists before the builds below), so no Docker call of this run ever uses a default configuration.
BUILD="$B"

# Decision D: the group, then the CLI's answer for a missing object.
if [ -z "$P" ]; then getent group devos-sandbox >/dev/null 8>&- 9>&- || groupadd --system devos-sandbox >/dev/null 2>&1 8>&- 9>&- || fail group; fi
probe="devos-check-$(od -An -N8 -tx1 /dev/urandom 8>&- 9>&- | tr -d ' \n' 8>&- 9>&-)" || fail setup
[[ "$probe" =~ ^devos-check-[0-9a-f]{16}$ ]] || fail setup
d 60 rm -f "$probe" >/dev/null 2>&1 || fail rm-missing
d 60 network rm -f "$probe" >/dev/null 2>&1 || fail network-rm-missing
# M3.1 decision 2's shared egress bridge is c2-b-ii-a-2's (Codex PR424-r3 split); the interim role image serves no run.
# Decision B (pre-review 1, medium): the socket directory is made fresh on /run, so a default ACL on /run would be inherited
# by it and hand the new socket to whoever it names. Codex PR426-r1 (2), "Nothing is acted on until it is proved": the
# absence of a default ACL must be read, so a host without getfacl is refused (`getfacl-missing`, install the `acl` package).
acl="$(timeout --kill-after=10 30 "$GETFACL" -d -c -p "$P/run" 2>/dev/null 8>&- 9>&-)" || fail run-acl-unreadable
# Pre-review of the #442 replacement (low 4): the whitespace is stripped in the shell itself, so no killed child can make
# a default ACL read as empty.
[ -z "${acl//[[:space:]]/}" ] || fail run-default-acl

# Decision A: the launcher's build, under this run's own tag, extracted.
d 1800 build -q -f "$REPO/packages/sandbox/sandboxd.Dockerfile" --build-arg "NODE_IMAGE=$NODE_SLIM" -t "devos-sandboxd-build:$BUILD" "$REPO" >/dev/null 2>&1 || fail build-launcher
# Codex PR426-r3 (3) and PR428-r1 (2): the extraction container's name is this install's own (`<build>` is unique), so it is
# recorded before `create`: a create that made the container but whose reply was lost (a timeout) still has it removed by
# the EXIT trap, and removing that name can only ever remove this install's container. Codex PR431-r1 (2): `--pull=never`,
# so a tag removed before the create (a prune) fails the extraction instead of sending Docker to a registry.
EXTRACT="devos-sandboxd-extract-$BUILD"
d 120 create --pull=never --name "$EXTRACT" "devos-sandboxd-build:$BUILD" /node >/dev/null 2>&1 || fail extract
d 300 cp "$EXTRACT:/node" "$STAGE/node" >/dev/null 2>&1 || fail extract
d 300 cp "$EXTRACT:/app" "$STAGE/app" >/dev/null 2>&1 || fail extract
d 60 rm -f "$EXTRACT" >/dev/null 2>&1 || fail extract
EXTRACT=""
[ -f "$STAGE/node" ] && [ -f "$STAGE/app/dist/sandboxd-main.js" ] || fail extract
chmod 0700 "$STAGE/node" 2>/dev/null 8>&- 9>&- || fail extract
timeout --kill-after=10 30 "$STAGE/node" --version >/dev/null 2>&1 8>&- 9>&- || fail node-version

# Decision C: the images, in their catalogue repositories under this install's own tag `:i-<build>` (local tags, never pushed
# or pulled; pre-review 3, "The live catalogue's names never move").
d 1800 build -q -f "$REPO/packages/sandbox/proxy.Dockerfile" --build-arg "NODE_IMAGE=$NODE_ALPINE" -t "ghcr.io/devos/sandbox-egress:$BUILD" "$REPO" >/dev/null 2>&1 || fail build-proxy
d 1800 build -q -f "$REPO/scripts/server/sandboxd/role.Dockerfile" --build-arg "NODE_IMAGE=$NODE_SLIM" -t "ghcr.io/devos/sandbox-agent:$BUILD" "$REPO/scripts/server/sandboxd" >/dev/null 2>&1 || fail build-role
# The digest of this install's own tag, in the catalogue's form `name@sha256:<digest>`.
# Codex PR430-r3 (1), design note "A digest is chosen by its repository, never by its position": an image tagged in more
# than one repository (an alias another repository holds) has one RepoDigests entry per repository, in no promised order,
# so every entry is read (one per line) and the one entry in this name's own repository is the pin. None, more than one,
# or one that is not `sha256:` and 64 hex digits is `no-local-digest`.
digest() {
  local out line pick="" n=0
  out="$(d 60 image inspect --format '{{range .RepoDigests}}{{println .}}{{end}}' "$1:$BUILD" 2>/dev/null)" || return 1
  while IFS= read -r line; do
    case "$line" in "$1"@*) n=$((n + 1)); pick="$line" ;; esac
  done <<<"$out"
  [ "$n" = 1 ] && [[ "$pick" == "$1@sha256:"* ]] && [[ "${pick#"$1@sha256:"}" =~ ^[0-9a-f]{64}$ ]] || return 1
  printf '%s' "$pick"
}
# Pre-review of the #442 replacement (medium 1): `digest` and `config` run in a command substitution, whose subshell
# has the default action for a signal; they only return a status, and the installer itself prints the fixed line, so a
# signal that reaches only the subshell is still one fixed line and exit 1, never a `set -e` exit.
AGENT="$(digest ghcr.io/devos/sandbox-agent)" || fail no-local-digest
EGRESS="$(digest ghcr.io/devos/sandbox-egress)" || fail no-local-digest
# Pre-review 1 (high): each pinned image's own config is checked with the launcher's `checkImageConfig` (the rule every run's
# preflight applies), so an image every run would refuse is never installed. The config is read by its digest name and
# never printed.
config() { d 60 image inspect --format '{{json .Config}}' "$1" 2>/dev/null; }
AGENT_CFG="$(config "$AGENT")" || fail image-config
EGRESS_CFG="$(config "$EGRESS")" || fail image-config
AGENT_CFG="$AGENT_CFG" EGRESS_CFG="$EGRESS_CFG" timeout --kill-after=10 30 "$STAGE/node" --input-type=module -e '
    const { checkImageConfig } = await import(process.argv[1]);
    checkImageConfig(process.env.AGENT_CFG, "sandbox");
    checkImageConfig(process.env.EGRESS_CFG, "proxy");
  ' "$STAGE/app/dist/index.js" >/dev/null 2>&1 8>&- 9>&- || fail image-config

# The catalogue, checked by the package it will be read by and written to staging (c2-b-ii-a-1b-i-w installs it).
AGENT="$AGENT" EGRESS="$EGRESS" SRC="$REPO/scripts/server/sandboxd/catalogue.json" OUT="$STAGE/catalogue.json" \
  timeout --kill-after=10 30 "$STAGE/node" --input-type=module -e '
    import { readFileSync, writeFileSync } from "node:fs";
    const { readCatalogue } = await import(process.argv[1]);
    const c = JSON.parse(readFileSync(process.env.SRC, "utf8"));
    for (const r of Object.keys(c.images)) { if (c.images[r] !== "ghcr.io/devos/sandbox-agent") process.exit(2); c.images[r] = process.env.AGENT; }
    if (c.proxyImage !== "ghcr.io/devos/sandbox-egress") process.exit(2);
    c.proxyImage = process.env.EGRESS;
    readCatalogue(c);
    writeFileSync(process.env.OUT, JSON.stringify(c, null, 2) + "\n", { mode: 0o600 });
  ' "$STAGE/app/dist/index.js" >/dev/null 2>&1 8>&- 9>&- || fail catalogue

# c2-b-ii-a-1b-i-w: the launcher's build image has served its purpose; its tag is released before the stop, so a failed
# `rmi` (a daemon outage) stops nothing (PR431-r1 (1), as 1b-i-t had it).
d 60 rmi "devos-sandboxd-build:$BUILD" >/dev/null 2>&1 || fail cleanup
BUILD_TAG=0

mkdir -p "$(dirname "$UNIT" 8>&- 9>&-)" 2>/dev/null 8>&- 9>&- || fail unit
# The previous install's record names the build whose tags this install releases once its own start is proved. A record
# names a build only when it is exactly the 26 bytes of one id and its newline (Codex PR432-r1 (4)); anything else is
# ignored, and a record that is not a plain file fails `record` before the stop.
REC="$ROOT/installed-build"
if [ -e "$REC" ] || [ -L "$REC" ]; then [ -f "$REC" ] && [ ! -L "$REC" ] || fail record; fi
PREV_BUILD=""
if [ -f "$REC" ]; then
  recsize="$(wc -c <"$REC" 2>/dev/null 8>&- 9>&-)" || fail record
  if [ "$recsize" = 26 ]; then PREV_BUILD="$(head -c 26 "$REC" 2>/dev/null 8>&- 9>&- | tr -d '\000' 8>&- 9>&-)" || fail record; fi
fi
[[ "$PREV_BUILD" =~ ^i-[0-9]{14}-[0-9a-f]{8}$ ]] && printf '%s\n' "$PREV_BUILD" | cmp -s - "$REC" 8>&- 9>&- || PREV_BUILD=""

# From the stop on, every failure halts (AT16b).
HALT=1
stopped || fail stop
# Decision B (AT16b): the RuntimeDirectory, if it is left, carries no extended ACL entry, and `/run` still has no default ACL.
RUNDIR="$P/run/devos-sandbox"
if [ -e "$RUNDIR" ] || [ -L "$RUNDIR" ]; then
  [ -d "$RUNDIR" ] && [ ! -L "$RUNDIR" ] || fail run-dir
  ext="$(timeout --kill-after=10 30 "$GETFACL" -s -c -p "$RUNDIR" 2>/dev/null 8>&- 9>&-)" || fail run-dir-acl-unreadable
  [ -z "${ext//[[:space:]]/}" ] || fail run-dir-acl
fi
acl="$(timeout --kill-after=10 30 "$GETFACL" -d -c -p "$P/run" 2>/dev/null 8>&- 9>&-)" || fail run-acl-unreadable
[ -z "${acl//[[:space:]]/}" ] || fail run-default-acl
{ rm -f "$SOCKET" 8>&- 9>&-; } 2>/dev/null || fail stop
# "Boot starts only a proved install" (PR434-r1 (2)): the wants link is gone, and proved gone, until the proof; `enable` runs
# after it.
{ rm -f "$WANTS" 8>&- 9>&- && [ ! -e "$WANTS" ] && [ ! -L "$WANTS" ]; } 2>/dev/null || fail unit
{ install -m 0644 "$REPO/scripts/server/sandboxd/devos-sandboxd.service" "$UNIT.tmp" 8>&- 9>&- && mv -f "$UNIT.tmp" "$UNIT" 8>&- 9>&-; } 2>/dev/null || fail unit
# Design note (c): the proof start runs this install's build, not `current`: the runtime drop-in empties `ExecStart=` and
# names the new build's paths (the same lock and flags as the unit), with `Restart=no` and an empty `RestartForceExitStatus=`
# ("No restart can pass for the first start", PR432-r1 (1)). It names no condition, so an operator's own conditions hold.
NEWB="/root/.devos/sandbox/builds/$BUILD"
# Pre-review of PR453 round 2 (medium): once the drop-in may be written, a dependency, timer or operator start runs this
# build, so its directory and tags are kept (INSTALLED) from here on unless the halt proves the stop after its last reload.
INSTALLED=1
{ mkdir -p "$(dirname "$DROPIN" 8>&- 9>&-)" 8>&- 9>&- \
  && printf '[Service]\nExecStart=\nExecStart=/usr/bin/flock --nonblock --no-fork --conflict-exit-code 75 /root/.devos/sandboxd.lock %s/node %s/app/dist/sandboxd-main.js\nRestart=no\nRestartForceExitStatus=\n' "$NEWB" "$NEWB" > "$DROPIN.tmp" \
  && mv -fT "$DROPIN.tmp" "$DROPIN" 8>&- 9>&-; } 2>/dev/null || fail unit
sc daemon-reload || fail daemon-reload
# The restart policy is read back by name before the start (PR432-r1 (1)): exactly one `Restart=no` and an empty
# `RestartForceExitStatus=`.
policy="$(timeout --kill-after=10 30 "$SYSTEMCTL" show -p Restart -p RestartForceExitStatus devos-sandboxd 2>/dev/null 8>&- 9>&-)" || fail restart-policy
pr="" pf="" nr=0 nf=0
while IFS= read -r line; do
  case "$line" in Restart=*) pr="${line#Restart=}"; nr=$((nr + 1)) ;; RestartForceExitStatus=*) pf="${line#*=}"; nf=$((nf + 1)) ;; esac
done <<<"$policy"
[ "$nr" = 1 ] && [ "$nf" = 1 ] && [ "$pr" = no ] && [ -z "$pf" ] || fail restart-policy
sc start devos-sandboxd || fail start
# One snapshot of the running invocation: active and running, a main PID and an invocation id.
live() {
  local out k v a="" s="" pid="" inv=""
  out="$(timeout --kill-after=10 30 "$SYSTEMCTL" show -p ActiveState -p SubState -p MainPID -p InvocationID devos-sandboxd 2>/dev/null 8>&- 9>&-)" || return 1
  while IFS='=' read -r k v; do
    case "$k" in ActiveState) a="$v" ;; SubState) s="$v" ;; MainPID) pid="$v" ;; InvocationID) inv="$v" ;; esac
  done <<<"$out"
  [ "$a" = active ] && [ "$s" = running ] && [[ "$pid" =~ ^[1-9][0-9]{0,9}$ ]] && [[ "$inv" =~ ^[0-9a-f]{32}$ ]] || return 1
  printf '%s %s' "$pid" "$inv"
}
# The launcher serves when it answers an empty request on its socket with exactly one line holding one JSON object with a
# boolean `ok` (PR434-r1 (3)), decoded strictly (PR434-r2 (2)). The new build's own node asks.
answers() {
  SOCK="$SOCKET" timeout --kill-after=10 30 "$STAGE/node" --input-type=module -e '
    import net from "node:net";
    const s = net.connect(process.env.SOCK);
    const parts = [];
    let n = 0;
    s.on("connect", () => s.end());
    s.on("data", (d) => { parts.push(d); n += d.length; if (n > 4096) process.exit(1); });
    s.on("error", () => process.exit(1));
    s.on("close", () => {
      let buf;
      try { buf = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Buffer.concat(parts)); } catch { process.exit(1); }
      const nl = buf.indexOf("\n");
      if (nl === -1 || nl !== buf.length - 1) process.exit(1);
      try { const v = JSON.parse(buf.slice(0, nl)); process.exit(v !== null && typeof v === "object" && !Array.isArray(v) && typeof v.ok === "boolean" ? 0 : 1); } catch { process.exit(1); }
    });
  ' >/dev/null 2>&1 8>&- 9>&-
}
# Design note (d): the serving launcher is this install's own by identity, not state. Its main PID's executable is the new
# build's node and its command line is exactly that node and the new build's entry point (`flock --no-fork` execs the
# command in place). A previous launcher adopted by `start` runs `current`'s files and fails `start-foreign`. Both are read
# with a sentinel byte after them and compared byte for byte (design note "A path read back from a command keeps its last
# byte").
own() {
  local pid="${1%% *}" exe
  exe="$(readlink "$PROC/$pid/exe" 2>/dev/null 8>&- 9>&- && printf x)" || return 1
  [ "$exe" = "$NEWB/node"$'\n'x ] || return 1
  printf '%s\0%s\0' "$NEWB/node" "$NEWB/app/dist/sandboxd-main.js" | cmp -s - "$PROC/$pid/cmdline" 8>&- 9>&-
}
until_s=$((SECONDS + SOCKET_WAIT))
FIRST="$(live)" || fail start-exited
until [ -S "$SOCKET" ]; do
  [ "$(live)" = "$FIRST" ] || fail start-exited
  [ "$SECONDS" -lt "$until_s" ] || fail no-socket
  sleep 1 8>&- 9>&- || fail no-socket
done
[ "$(live)" = "$FIRST" ] || fail start-exited
answers || fail start-unanswered
[ "$(live)" = "$FIRST" ] || fail start-exited
own "$FIRST" || fail start-foreign
[ "$(live)" = "$FIRST" ] || fail start-exited
# AT16b, as amended by Codex PR437-r2 (binding on 1b-i-w): every step that can still fail and needs no switch runs before
# it: the drop-in removed (and proved gone, a link included), `Restart=always` read back, `enable`.
{ rm -f "$DROPIN" 8>&- 9>&- && [ ! -e "$DROPIN" ] && [ ! -L "$DROPIN" ]; } 2>/dev/null || fail restart-policy
sc daemon-reload || fail restart-policy
[ "$(timeout --kill-after=10 30 "$SYSTEMCTL" show -p Restart --value devos-sandboxd 2>/dev/null 8>&- 9>&-)" = always ] || fail restart-policy
# Codex PR450-r1 (1): with the proof drop-in gone, an operator's own drop-in that resets `ExecStart=` (one the proof's
# `50-devos-install.conf` outranked) is in force again, so the effective command is read back before the switch.
# Design note "The effective command is read as data, never as display text" (Codex PR450-r2): `systemctl show` joins
# argv with spaces, so it cannot tell `--nonblock --no-fork` as one argument from two. The command is read instead as
# the unit's `ExecStartEx` property over D-Bus, in busctl's JSON, where every argv element is its own JSON string. The
# answer must be, byte for byte, one entry: path `/usr/bin/flock`, argv exactly the unit's 8 elements through `current`,
# and no flags (no `-`, `+`, `!`, `:` or `@` prefix), followed only by the entry's 7 run-time numbers. Any other answer
# (a second command, a split or joined argument, a flag, another form of output, a failed or slow call) fails
# `exec-start`, before the switch, and halts: an unexpected form fails closed.
WANT_EXEC='{"type":"a(sasasttttuii)","data":[["/usr/bin/flock",["/usr/bin/flock","--nonblock","--no-fork","--conflict-exit-code","75","/root/.devos/sandboxd.lock","/root/.devos/sandbox/current/node","/root/.devos/sandbox/current/app/dist/sandboxd-main.js"],[],'
EXEC_TAIL_RE='^-?[0-9]{1,20}(,-?[0-9]{1,20}){6}\]\]\}$'
execs="$(timeout --kill-after=10 30 env -u DBUS_SYSTEM_BUS_ADDRESS "$BUSCTL" --json=short get-property org.freedesktop.systemd1 /org/freedesktop/systemd1/unit/devos_2dsandboxd_2eservice org.freedesktop.systemd1.Service ExecStartEx 2>/dev/null 8>&- 9>&-)" || fail exec-start
[ "${execs:0:${#WANT_EXEC}}" = "$WANT_EXEC" ] && [[ "${execs:${#WANT_EXEC}}" =~ $EXEC_TAIL_RE ]] || fail exec-start
[ "$(live)" = "$FIRST" ] || fail start-exited
# Design note "Every proof is read after the last change it depends on" (Codex PR450-r3 (1)): a plain `enable` reloads
# systemd, after the read-back above, so a drop-in written in between would take effect unread. `--no-reload` makes
# `enable` change only the wants link; nothing reloads systemd between the read-back and the switch.
{ sc enable --no-reload devos-sandboxd && [ -L "$WANTS" ]; } || fail enable
[ "$(live)" = "$FIRST" ] || fail start-exited
# Design note (e): `current` is switched to the proved build by one rename of a fresh relative link, with signals held
# from here to the end, so a signal cannot split the switch and the record. The previous target is read first (with a
# sentinel byte; empty on a first install). The record is the only step after the switch; if it fails, `current` is put
# back (removed on a first install) before the halt, so whatever fails, the halt leaves `current` naming the previous
# proved build. Only once the switch holds is the build directory `current`'s, never removed by the EXIT trap.
trap '' INT TERM HUP
PREV_CUR=""
SAVED=0
# Pre-review 3 of 1b-i-w (nit 6) and pre-review 4 (medium 1, low 2): `current.keep` may hold an operator's only copy of a
# regular-file `current` (a put-back that failed, or a run killed after its switch), so nothing ever writes into it or
# deletes it unproved. A `current.keep` that is the same file as a regular-file `current` (a run killed between the
# link below and the switch) is only a second name of it and is dropped; any other entry at `current.keep` (a file, a
# directory, a link of any kind, whatever `current` is) fails `current` here, before the switch, with nothing changed.
if [ -f "$CUR" ] && [ ! -L "$CUR" ] && [ "$CUR" -ef "$CUR.keep" ] && [ ! -L "$CUR.keep" ]; then
  { rm -f "$CUR.keep" 8>&- 9>&-; } 2>/dev/null || fail current
fi
{ [ ! -e "$CUR.keep" ] && [ ! -L "$CUR.keep" ]; } || fail current
if [ -L "$CUR" ]; then
  PREV_CUR="$(readlink "$CUR" 2>/dev/null 8>&- 9>&- && printf x)" || fail current
  PREV_CUR="${PREV_CUR%x}"; PREV_CUR="${PREV_CUR%$'\n'}"
elif [ -e "$CUR" ]; then
  # Pre-review of #447 (nit): a `current` that is a regular file (not a link) is not lost by the put-back: it is kept as a hard
  # link, `current.keep`, until the record holds, and the put-back renames it back. Any other kind of entry (a directory)
  # is refused here, before the switch, with nothing changed.
  { [ -f "$CUR" ] && ln -T "$CUR" "$CUR.keep" 8>&- 9>&-; } 2>/dev/null || fail current
  SAVED=1
fi
# Pre-review 2 of 1b-i-w (medium 2): the put-back is checked like the switch. It runs with every step's failure caught
# (it is only ever called on the left of `||`, where errexit does not apply), then reads `current` back: the previous
# target byte for byte (sentinel byte), or nothing at all on a first install. Only a proved put-back hands the build
# directory to the EXIT trap; otherwise `current` may still name this build, so the build directory and its tags are
# kept (KEEP, set with INSTALLED above) and the failure is `current-unproven` in place of the step's own reason, before the halt.
unswitch() {
  local got=""
  if [ "$SAVED" = 1 ]; then
    # Pre-review 3 of 1b-i-w (low 1): when the switch never happened, `current` and `current.keep` are the same file, and GNU
    # mv refuses to rename a file onto itself; the put-back is then only the removal of the second name.
    if [ "$CUR" -ef "$CUR.keep" ] && [ ! -L "$CUR" ] && [ ! -L "$CUR.keep" ]; then
      { rm -f "$CUR.keep" 8>&- 9>&-; } 2>/dev/null || true
    else
      { mv -fT "$CUR.keep" "$CUR" 8>&- 9>&-; } 2>/dev/null || true
    fi
    { [ -f "$CUR" ] && [ ! -L "$CUR" ] && [ ! -e "$CUR.keep" ]; } || { KEEP=1; return 1; }
  elif [ -n "$PREV_CUR" ]; then
    { rm -f "$CUR.tmp" 8>&- 9>&- && ln -s "$PREV_CUR" "$CUR.tmp" 8>&- 9>&- && mv -fT "$CUR.tmp" "$CUR" 8>&- 9>&-; } 2>/dev/null || true
    got="$(readlink "$CUR" 2>/dev/null 8>&- 9>&- && printf x)" || got=""
    [ "$got" = "$PREV_CUR"$'\n'x ] || { KEEP=1; return 1; }
  else
    { rm -f "$CUR" 8>&- 9>&-; } 2>/dev/null || true
    { [ ! -e "$CUR" ] && [ ! -L "$CUR" ]; } || { KEEP=1; return 1; }
  fi
  STAGE="$ROOT/builds/$BUILD"
}
{ rm -f "$CUR.tmp" 8>&- 9>&- && ln -s "builds/$BUILD" "$CUR.tmp" 8>&- 9>&- && mv -fT "$CUR.tmp" "$CUR" 8>&- 9>&-; } 2>/dev/null || { unswitch || fail current-unproven; fail current; }
cur="$(readlink "$CUR" 2>/dev/null 8>&- 9>&- && printf x)" && [ "$cur" = "builds/$BUILD"$'\n'x ] || { unswitch || fail current-unproven; fail current; }
# Codex PR450-r1 (2): `Restart=always` is back before the switch, so a restart between the last check above and the switch
# would run the previous `current`. The proved invocation is therefore proved still serving after the switch, by state
# (the first snapshot's main PID and invocation id) and by identity (this build's node and entry point); a restart before
# the switch changes the invocation id and fails `start-exited` here, `current` put back, before the record. A restart
# after this check runs `current`, which is now this build.
{ [ "$(live)" = "$FIRST" ] && own "$FIRST"; } || { unswitch || fail current-unproven; fail start-exited; }
STAGE=""
# Codex PR453-r1 (2): a failed record step does not prove the rename did not happen (an `mv` killed after the rename took
# effect). The put-back reads the record: one that names this build is put back to the previous install's (removed when
# there was none) and proved; one that does not name this build was not changed. A put-back that cannot be proved keeps
# this build's directory and tags (KEEP) and fails `record-unproven`, so a build a record may name is never removed.
unrecord() {
  # Only a positive answer is proof. Our rename only ever leaves a regular file (never a link), so anything else at the
  # path (nothing, a link, a directory) was not renamed onto, nor is a regular file `cmp` answers "differs" (1) for; a read
  # error (2, or a killed `cmp`) proves nothing, so the build is kept.
  local c
  { [ ! -f "$REC" ] || [ -L "$REC" ]; } && return 0
  printf '%s\n' "$BUILD" | cmp -s - "$REC" 8>&- 9>&-; c=$?
  [ "$c" = 1 ] && return 0
  [ "$c" = 0 ] || { KEEP=1; STAGE="$ROOT/builds/$BUILD"; return 1; }
  if [ -n "$PREV_BUILD" ]; then
    { rm -f "$REC.tmp" 8>&- 9>&- && printf '%s\n' "$PREV_BUILD" > "$REC.tmp" && mv -fT "$REC.tmp" "$REC" 8>&- 9>&-; } 2>/dev/null || true
    { [ -f "$REC" ] && [ ! -L "$REC" ] && printf '%s\n' "$PREV_BUILD" | cmp -s - "$REC" 8>&- 9>&-; } && return 0
  else
    { rm -f "$REC" 8>&- 9>&-; } 2>/dev/null || true
    { [ ! -e "$REC" ] && [ ! -L "$REC" ]; } && return 0
  fi
  KEEP=1; STAGE="$ROOT/builds/$BUILD"; return 1
}
{ rm -f "$REC.tmp" 8>&- 9>&- && printf '%s\n' "$BUILD" > "$REC.tmp" && mv -fT "$REC.tmp" "$REC" 8>&- 9>&- && [ -f "$REC" ] && [ ! -L "$REC" ]; } 2>/dev/null || { unswitch || fail current-unproven; unrecord || fail record-unproven; fail record; }
HALT=0
# Design note (f), best effort: every other entry under `builds` goes (an older proved build, or one a killed run left
# unproved), a link as a link, and so do the previous install's tags.
for old in "$ROOT/builds"/* "$ROOT/builds"/.[!.]* "$ROOT/builds"/..?*; do
  [ "$old" = "$ROOT/builds/$BUILD" ] && continue
  [ -e "$old" ] || [ -L "$old" ] || continue
  if [ -d "$old" ] && [ ! -L "$old" ]; then { rm -rf "$old" 8>&- 9>&-; } 2>/dev/null || true; else { rm -f "$old" 8>&- 9>&-; } 2>/dev/null || true; fi
done
{ rm -f "$CUR.keep" 8>&- 9>&-; } 2>/dev/null || true
if [ -n "$PREV_BUILD" ] && [ "$PREV_BUILD" != "$BUILD" ]; then
  d 60 rmi "ghcr.io/devos/sandbox-agent:$PREV_BUILD" "ghcr.io/devos/sandbox-egress:$PREV_BUILD" >/dev/null 2>&1 || true
fi
# Codex PR444-r1: nothing that can block runs while the install lock is held. The lock is released first (the run's work
# is done), and the success line is a time-limited external `printf` whose shell job-status line is covered too.
exec 9>&- || true
{ timeout --kill-after=1 5 printf '%s\n' "sandboxd-install-ok agent=${AGENT#*@} egress=${EGRESS#*@}" 8>&- 9>&-; } 2>/dev/null || true
exit 0
