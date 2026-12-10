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
#      launcher is this build's own by `/proc/<pid>/exe` and `cmdline`, removes the drop-in, reads the effective command
#      back, enables the unit, then switches `current` to it by one rename and sweeps every other build directory
#      (AT16w). c2-b-ii-a-1b-i-w3-c adds the install record, its put-back, the release of the previous install's tags
#      and the sweep of stale `.stage-*` entries (M3.1, split plan after the review-round limit on #453).
# Every failure after the stop halts (AT16b): the unit is stopped, disabled and removed; `current` is never switched by a
# failed proof, so it keeps naming the last proved build. Success prints `sandboxd-install-ok agent=<digest> egress=<digest>`.
# Decision B: a /run that carries a default ACL, or a host without getfacl (or without busctl and its system bus), is refused before anything is built.
# Every failure prints one fixed line `sandboxd-install-failed <reason>` on stderr and exits 1, quoting nothing from Docker,
# with two exceptions: a caller's SHELLOPTS, BASH_XTRACEFD or BASH_ENV that is still exported after the drop below, and any
# function the caller exported, end the run with exit 1, no line and no child (design notes "No child runs before the
# caller's settings are verified gone" and "A caller's function never runs in place of the installer's own command", M3.1).
# A caller's glob settings (BASHOPTS, `noglob`, GLOBIGNORE) are reset at start-up and the seven options it names, `noglob`
# and GLOBIGNORE are read back; any still on fails `setup`.
# A caller's exported SHELLOPTS, BASH_XTRACEFD or BASH_ENV is dropped from the environment before any child runs (AT16v).
# SANDBOXD_PREFIX (which also prefixes /proc), DOCKER, SYSTEMCTL, GETFACL, BUSCTL and SANDBOXD_SOCKET_WAIT exist only for the test (scripts/test/sandbox-install.test.mjs); the server never sets
# them.

# Codex PR442-r1 and PR453-r4 (medium), design note "A guard is armed, and a read is checked, before the step it guards"
# (M3.1): the script's first command arms a self-contained trap (no function needed), so a signal before `fail` exists,
# during the start-up steps below, still prints the fixed line and exits 1 (ignoring SIGPIPE itself, so a
# dead stderr changes nothing; pre-review low). The trap shares its group with `set +xv` only (an exported `verbose` echoes only the
# lines read before it): the group's own fd 2 and fd 1 are /dev/null, so a caller's exported xtrace traces neither command
# to the real stderr (pre-review of #447, low 3), nor to stdout when an exported BASH_XTRACEFD names fd 1 (Codex PR456-r1,
# medium: bash writes its trace to that fd number, which the group points at /dev/null). Its `set +euxv` also drops an
# exported errexit and nounset until `set -euo pipefail` below (Codex PR456-r1, low 2). Codex PR456-r1 (low 1): the trap's
# line goes to a new fd that bash allocates for the group (`{_sbd_err}>&2`, 10 or above, never one the caller holds) and
# that stays open after it, the real stderr, so no window (in the group, or before `exec 8>&2`) writes to a caller's fd 8;
# the trap writes nothing when that dup failed (closed stderr). Codex PR444-r2: the line is written like every other one, by a time-limited external `printf` (the
# inner group's own fd 2, and so the shell's job-status line, is /dev/null), so a full stderr pipe cannot hold a signalled
# run either. No line the installer prints is a builtin write. The `fail` trap below replaces it. With a closed stderr
# bash itself opens the script read-only as fd 2, so the group's dup succeeds and the trap's write simply fails (no line,
# there is no stderr); if the dup ever fails, the second group arms the same trap without a line: exit 1 holds either
# way. `+o posix` (pre-review of the PR456-r1 fix, low): an exported posix mode would make a failed `exec` redirection
# (the lock) end the shell with no fixed line.
{ trap 'trap "" PIPE; set +u; { export -n SHELLOPTS BASH_XTRACEFD BASH_ENV; } 2>/dev/null || true; case "${SHELLOPTS@a}:${BASH_ENV@a}:${BASH_XTRACEFD@a}" in *x*) exit 1 ;; esac; if [ -n "${_sbd_err-}" ]; then { timeout --kill-after=1 5 printf "%s\n" "sandboxd-install-failed interrupted" >&"$_sbd_err" 8>&- 9>&-; } 2>/dev/null || true; fi; exit 1' INT TERM HUP; set +euxv +o posix; } {_sbd_err}>&2 2>/dev/null >/dev/null || { trap 'trap "" PIPE; exit 1' INT TERM HUP; set +euxv +o posix; } 2>/dev/null >/dev/null
# Pre-review 2 of the PR458-r2 fix (high), design note "A caller's function never runs in place of the installer's own
# command" (M3.1): bash imports every exported function (`BASH_FUNC_<name>%%`) before the first line, and a function named
# `exit`, `timeout`, `trap`, `exec`, `shopt` or any other command takes that command's place, so one failure could carry on
# to a switch, or a fixed line never be written. Shadowing cannot be closed one command at a time (`builtin`, `command`,
# `unset` and `enable` can be shadowed too), so any imported function refuses the run here, right after the first trap and
# before any child, by constructs no function can replace: the environment is read by `$(<file)` (no command) and the run
# ends by a failed `${…:?}` expansion, which ends a non-interactive shell whatever `exit` and `set` are. The group's fd 2 and
# fd 1 are /dev/null (the expansion's message, a caller's xtrace): exit 1, no line, no child. The first group's own
# commands (`trap`, `set`) may run a caller's function once, with its output on /dev/null and nothing the caller could not
# run itself. The refusal's variable is emptied by assignment first (an exported `_sbd_refuse` cannot turn it off,
# pre-review 3, medium), and an environment that reads back empty (no /proc) is refused too (pre-review 3, low).
{ _sbd_env=$(</proc/$$/environ); case "$_sbd_env" in ""|*BASH_FUNC_*) _sbd_refuse=; _sbd_r=${_sbd_refuse:?} ;; esac; unset -v _sbd_env; } 2>/dev/null >/dev/null
# Pre-review 3 of c2-b-ii-a-1b-i (medium): a trap runs with whatever redirections the interrupted function call or group
# has applied (`d … >/dev/null 2>&1`), so the fixed lines never go to fd 2 there: the script's own stderr is duplicated
# once, here, as fd 8, and `say` and the first trap write only to it (best effort: a closed stderr leaves no fd 8).
# (Bash, not in POSIX mode, keeps running when this redirection fails: a closed stderr leaves fd 8 unset.)
# A failed dup closes fd 8, so an fd 8 inherited from the caller is never written to (pre-review of w3-a, nit).
exec 8>&2 || exec 8>&-
# Pre-review of #447 (low 3), design note "The shell never writes to stderr": a caller's exported SHELLOPTS (`xtrace` writes a
# trace line for every command to the shell's own stderr, which can block on a full pipe) or BASH_ENV (sourced by every
# non-interactive bash) never reaches a child: both are dropped from the environment here, by builtins, with no re-exec
# (pre-review of w3-a, medium: a re-exec resets every caught signal, so a signal before the new shell's first command
# would end the run with no line). xtrace is already off (the first group). BASH_XTRACEFD is un-exported, never unset (an
# unset closes the fd it names). A readonly BASH_ENV cannot stop the group (errexit is off, `|| true`, Codex PR456-r1,
# low 2) and is still un-exported (`export -n` works on a readonly name), so no child sees it. Codex PR456-r2: the check
# that none of the three is still exported reads their attributes by parameter expansion (`${name@a}`, bash 4.4 or
# later), which runs no command and so has no exit status to lose; any `x` ends the run (exit 1, no line) before any child runs. The
# first trap also un-exports all three before its own `timeout` child, so a signal before this group leaks none of them
# either (Codex PR456-r2, medium). Codex PR456-r3 (medium), design note "No child runs before the caller's settings are
# verified gone" (M3.1): the drop itself can fail (an exported function can shadow `export`), so both the first trap and the
# check below read the attributes again after it, and if any of the three is still exported they exit 1 with no child at
# all, not even the time-limited `printf` (the only way to write a line without a builtin write). The trap's `set +u`
# lets it read an unset BASH_ENV after `set -euo pipefail`.
{ export -n SHELLOPTS BASH_XTRACEFD BASH_ENV || true; unset BASH_ENV || true; } 2>/dev/null
case "${SHELLOPTS@a}:${BASH_ENV@a}:${BASH_XTRACEFD@a}" in *x*) exit 1 ;; esac
set -euo pipefail
umask 077

# Pre-review of c2-b-ii-a-1b (medium 2): a write to a closed or dead stderr never changes the outcome: SIGPIPE is ignored
# for the whole script, and every fixed line is best effort.
trap '' PIPE
# fd 8, the script's own stderr copy, is made at the top (just after the first trap).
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
# w3-b: the first trap's own stderr copy (`_sbd_err`, fd 10 or above) has no use once `fail` replaces that trap, and it is
# closed here, so no child (above all one that outlives the run, as a test's fake launcher does) holds the caller's stderr.
[ -z "${_sbd_err-}" ] || { exec {_sbd_err}>&-; } 2>/dev/null || true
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
# Codex PR458-r1 (3), design note "No path operand can be read as an option": every path the installer passes to `rm`,
# `mv` or `ln` is built from `$P`, which is empty or absolute, so it starts with `/`. The one operand read from disk (the
# previous `current` link's target) and every `ln` take `--` before their operands.
case "$P" in ""|/*) ;; *) fail setup ;; esac
# Codex PR458-r2 (1), same design note: a caller's glob settings (an exported BASHOPTS with `failglob`, `nullglob` or
# `dotglob`, `nocasematch`, an exported `noglob`, a GLOBIGNORE) never reach the installer's own globs (the sweep of `builds`)
# or its children. Pre-review of the PR458-r2 fix (medium): the reset's result is read back by parameter expansion only
# (`$BASHOPTS` for the seven options it turns off, `$-` for `noglob`, `${GLOBIGNORE+x}`), and any of them still on fails
# `setup` before any child runs. (A shadowing function is refused at the top, above; the read-back is the second line.)
{ export -n BASHOPTS || true; shopt -u failglob nullglob nocaseglob dotglob globstar extglob nocasematch; set +f; unset GLOBIGNORE; } 2>/dev/null || fail setup
case ":$BASHOPTS:" in *:failglob:*|*:nullglob:*|*:nocaseglob:*|*:dotglob:*|*:globstar:*|*:extglob:*|*:nocasematch:*) fail setup ;; esac
case $- in *f*) fail setup ;; esac
case ${GLOBIGNORE+x} in x) fail setup ;; esac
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
# Codex PR458-r1 (1), design note "A guard is armed, and a read is checked, before the step it guards": an `is-active`
# answer counts only with its own exit status (3, or 4 for a unit systemd does not know, with `inactive` or `failed`). A
# query that timed out or was killed (124, 137) or failed in any other way is unproved, even when it printed a word first.
down() {
  local s rc
  s="$(timeout --kill-after=10 30 "$SYSTEMCTL" is-active devos-sandboxd 2>/dev/null 8>&- 9>&-)"; rc=$?
  case "$rc:$s" in 3:inactive|3:failed|4:inactive|4:failed) return 0 ;; *) return 1 ;; esac
}
stopped() {
  local load
  load="$(timeout --kill-after=10 30 "$SYSTEMCTL" show -p LoadState --value devos-sandboxd 2>/dev/null 8>&- 9>&-)" || load=unanswered
  load="${load//[^a-z-]/}"
  if [ "$load" = not-found ] && down; then return 0; fi
  sc stop devos-sandboxd || return 1
  down
}
# Design note "A failed install never starts anything" (AT16b), as 1b-i-w keeps it: every failure after the stop stops the
# unit, disables it and removes the unit, its wants link and the proof drop-in, then reports whether that was proved.
# As 1b-i-w amends it ("boot runs only the last proved build"): the halt never touches `current`, so it keeps naming the
# previous proved build (or nothing, on a first install).
halt() {
  trap '' INT TERM HUP
  HALT=0
  set +e
  local stop_ok=0 load rc
  # Codex PR453-r1 (1), design note "Every proof is read after the last change it depends on": the first stop is proved
  # while the unit and the proof drop-in are still loadable, so a dependency could start the launcher again before their
  # removal and reload. The stop is therefore proved a second time, after the last reload, and only then are this
  # install's build and tags released (INSTALLED=0) or the halt reported as clean.
  stopped && stop_ok=1
  sc disable devos-sandboxd
  # Pre-review of the PR458-r1 fix (nit 1): an older version's fixed `.tmp` file goes too. No glob is used here: a caller's
  # exported `failglob` would abandon the halt on a glob that matches nothing (pre-review 2 of that fix, medium).
  { rm -f "$UNIT" "$UNIT.tmp" "$WANTS" "$DROPIN" "$DROPIN.tmp" ${DROPIN_TMP:+"$DROPIN_TMP"} ${UNIT_TMP:+"$UNIT_TMP"} 8>&- 9>&-; } 2>/dev/null
  sc daemon-reload
  load="$(timeout --kill-after=10 30 "$SYSTEMCTL" show -p LoadState --value devos-sandboxd 2>/dev/null 8>&- 9>&-)"; rc=$?
  [ "$rc" = 0 ] || load=unanswered
  if [ "$stop_ok" = 1 ]; then down || stop_ok=0; fi
  # Same note (Codex PR450-r3 (2)): `halted` also needs the proof drop-in proved gone (a link included), so a drop-in the
  # removal could not take (a directory at its path) is never reported as a clean halt.
  # Codex PR453-r3 (1): this install's build and tags are released (INSTALLED=0) only on that same whole proof. A removal
  # that did not take, or a `LoadState` other than a positive `not-found` read after the halt's reload (a failed reload
  # keeps the cached unit `loaded`), can leave systemd's cached `ExecStart` naming this build, so a later dependency start
  # could run it: the build and its tags are then kept with the `halt-unproven` line. A `not-found` read is itself the
  # proof that no command is cached, so a reload that failed on a unit that was never loaded still proves the halt.
  if [ "$stop_ok" = 1 ] && [ ! -e "$UNIT" ] && [ ! -L "$UNIT" ] && [ ! -e "$WANTS" ] && [ ! -L "$WANTS" ] \
     && [ ! -e "$DROPIN" ] && [ ! -L "$DROPIN" ] && [ "$load" = not-found ]; then
    INSTALLED=0
    say "sandboxd-install-halted"
  else
    say "sandboxd-install-halt-unproven"
  fi
}
INSTALLED=0
KEEP=0
EXTRACT=""
DROPIN_TMP=""
UNIT_TMP=""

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

# Staging is this install's own build directory under `$ROOT/builds` (c2-b-ii-a-1b-i-v); made after the lock (a second
# install never removes the first one's staging).
cleanup() {
  # Pre-review of the #442 replacement (low 2): signals are ignored first, before anything else the EXIT trap does.
  trap '' INT TERM HUP
  # Pre-review of the PR428-r2 fix (low 1): nothing in the EXIT trap decides the exit status.
  set +e
  if [ "$HALT" = 1 ]; then say "sandboxd-install-failed unexpected-exit"; halt; fi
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
# Codex PR458-r2 (2): the unit's temp file is made by `mktemp` as the drop-in's is (PR458-r1 (2)); a directory planted at
# a fixed `.tmp` path would take `install`'s copy and then be renamed into the unit's place. `install -T` writes only that file.
UNIT_TMP="$(mktemp "$UNIT.XXXXXXXX" 2>/dev/null 8>&- 9>&-)" || fail unit
{ [ -f "$UNIT_TMP" ] && [ ! -L "$UNIT_TMP" ] && install -T -m 0644 "$REPO/scripts/server/sandboxd/devos-sandboxd.service" "$UNIT_TMP" 8>&- 9>&- \
  && [ -f "$UNIT_TMP" ] && [ ! -L "$UNIT_TMP" ] && mv -fT "$UNIT_TMP" "$UNIT" 8>&- 9>&-; } 2>/dev/null || fail unit
# Design note (c): the proof start runs this install's build, not `current`: the runtime drop-in empties `ExecStart=` and
# names the new build's paths (the same lock and flags as the unit), with `Restart=no` and an empty `RestartForceExitStatus=`
# ("No restart can pass for the first start", PR432-r1 (1)). It names no condition, so an operator's own conditions hold.
NEWB="/root/.devos/sandbox/builds/$BUILD"
# Pre-review of PR453 round 2 (medium): once the drop-in may be written, a dependency, timer or operator start runs this
# build, so its directory and tags are kept (INSTALLED) from here on unless the halt proves the stop after its last reload.
INSTALLED=1
# Codex PR458-r1 (2): the drop-in's temp file is made by `mktemp` (a new regular file, created exclusively, with a name
# systemd never loads because it does not end in `.conf`), so a link or FIFO planted at a fixed `.tmp` path is never
# followed or opened. It is filled, given mode 0644 and only then renamed over the drop-in; the halt removes it too.
{ mkdir -p "$(dirname "$DROPIN" 8>&- 9>&-)" 8>&- 9>&-; } 2>/dev/null || fail unit
DROPIN_TMP="$(mktemp "$DROPIN.XXXXXXXX" 2>/dev/null 8>&- 9>&-)" || fail unit
{ [ -f "$DROPIN_TMP" ] && [ ! -L "$DROPIN_TMP" ] \
  && printf '[Service]\nExecStart=\nExecStart=/usr/bin/flock --nonblock --no-fork --conflict-exit-code 75 /root/.devos/sandboxd.lock %s/node %s/app/dist/sandboxd-main.js\nRestart=no\nRestartForceExitStatus=\n' "$NEWB" "$NEWB" > "$DROPIN_TMP" \
  && chmod 0644 "$DROPIN_TMP" 8>&- 9>&- && mv -fT "$DROPIN_TMP" "$DROPIN" 8>&- 9>&-; } 2>/dev/null || fail unit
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
# Codex PR453-r4 (low), the same design note: the read's own exit status is checked first, so an answer of `always` from
# a query that then fails or times out proves nothing.
policy="$(timeout --kill-after=10 30 "$SYSTEMCTL" show -p Restart --value devos-sandboxd 2>/dev/null 8>&- 9>&-)" || fail restart-policy
[ "$policy" = always ] || fail restart-policy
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
# from here to the end, so a signal cannot split the switch and its proof. The previous target is read first (with a
# sentinel byte; empty on a first install). If the switch or its proof fails, `current` is put back (removed on a first
# install) before the halt, so whatever fails, the halt leaves `current` naming the previous proved build. Only once the switch holds is the build directory `current`'s, never removed by the EXIT trap.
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
  # link, `current.keep`, until the switch is proved, and the put-back renames it back. Any other kind of entry (a directory)
  # is refused here, before the switch, with nothing changed.
  { [ -f "$CUR" ] && ln -T -- "$CUR" "$CUR.keep" 8>&- 9>&-; } 2>/dev/null || fail current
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
    { rm -f "$CUR.tmp" 8>&- 9>&- && ln -s -- "$PREV_CUR" "$CUR.tmp" 8>&- 9>&- && mv -fT "$CUR.tmp" "$CUR" 8>&- 9>&-; } 2>/dev/null || true
    got="$(readlink "$CUR" 2>/dev/null 8>&- 9>&- && printf x)" || got=""
    [ "$got" = "$PREV_CUR"$'\n'x ] || { KEEP=1; return 1; }
  else
    { rm -f "$CUR" 8>&- 9>&-; } 2>/dev/null || true
    { [ ! -e "$CUR" ] && [ ! -L "$CUR" ]; } || { KEEP=1; return 1; }
  fi
  STAGE="$ROOT/builds/$BUILD"
}
{ rm -f "$CUR.tmp" 8>&- 9>&- && ln -s -- "builds/$BUILD" "$CUR.tmp" 8>&- 9>&- && mv -fT "$CUR.tmp" "$CUR" 8>&- 9>&-; } 2>/dev/null || { unswitch || fail current-unproven; fail current; }
cur="$(readlink "$CUR" 2>/dev/null 8>&- 9>&- && printf x)" && [ "$cur" = "builds/$BUILD"$'\n'x ] || { unswitch || fail current-unproven; fail current; }
# Codex PR450-r1 (2): `Restart=always` is back before the switch, so a restart between the last check above and the switch
# would run the previous `current`. The proved invocation is therefore proved still serving after the switch, by state
# (the first snapshot's main PID and invocation id) and by identity (this build's node and entry point); a restart before
# the switch changes the invocation id and fails `start-exited` here, `current` put back. A restart
# after this check runs `current`, which is now this build.
{ [ "$(live)" = "$FIRST" ] && own "$FIRST"; } || { unswitch || fail current-unproven; fail start-exited; }
STAGE=""
HALT=0
# Design note (f), best effort: every other entry under `builds` goes (an older proved build, or one a killed run left
# unproved), a link as a link. Releasing the previous install's tags needs its record, which is w3-c's.
for old in "$ROOT/builds"/* "$ROOT/builds"/.[!.]* "$ROOT/builds"/..?*; do
  [ "$old" = "$ROOT/builds/$BUILD" ] && continue
  [ -e "$old" ] || [ -L "$old" ] || continue
  if [ -d "$old" ] && [ ! -L "$old" ]; then { rm -rf "$old" 8>&- 9>&-; } 2>/dev/null || true; else { rm -f "$old" 8>&- 9>&-; } 2>/dev/null || true; fi
done
{ rm -f "$CUR.keep" 8>&- 9>&-; } 2>/dev/null || true
# Codex PR444-r1: nothing that can block runs while the install lock is held. The lock is released first (the run's work
# is done), and the success line is a time-limited external `printf` whose shell job-status line is covered too.
exec 9>&- || true
{ timeout --kill-after=1 5 printf '%s\n' "sandboxd-install-ok agent=${AGENT#*@} egress=${EGRESS#*@}" 8>&- 9>&-; } 2>/dev/null || true
exit 0
