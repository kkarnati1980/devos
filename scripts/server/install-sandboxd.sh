#!/usr/bin/env bash
{ _sbd_bo=$BASHOPTS POSIXLY_CORRECT=y trap 'set +xu; LC_ALL=C; trap "" PIPE INT TERM HUP; { _sbd_t=$(</proc/self/environ); } 2>/dev/null || exit 1; case "$_sbd_t" in *BASH_FUNC_*) exit 1 ;; esac; _sbd_t=; { export -n SHELLOPTS BASH_XTRACEFD BASH_ENV POSIXLY_CORRECT _sbd_bo _sbd_t _sbd_env; } 2>/dev/null || true; { unset -v _sbd_t _sbd_env; } 2>/dev/null || true; case "${SHELLOPTS@a}:${BASH_ENV@a}:${BASH_XTRACEFD@a}" in *x*) exit 1 ;; esac; if [ -n "${_sbd_err-}" ]; then { timeout --kill-after=1 5 printf "%s\n" "sandboxd-install-failed interrupted" >&"$_sbd_err" 8>&- 9>&-; } 2>/dev/null || true; fi; exit 1' INT TERM HUP; exec {_sbd_err}>&"$_sbd_err"; LC_ALL=C; set +euxv; } {_sbd_err}>&2 2>/dev/null >/dev/null || { _sbd_bo=$BASHOPTS POSIXLY_CORRECT=y trap 'trap "" PIPE; exit 1' INT TERM HUP; LC_ALL=C; set +euxv; } 2>/dev/null >/dev/null
# Design note "Nothing is read before the first command but the shebang" (M3.1, Codex PR460-r2, medium): the first
# command (the trap group above) is line 2, and every comment, the header included, comes after it. An exported `verbose`
# echoes each line bash reads to the caller's stderr until that group's `set +euxv`; with the notes first, 10 KiB of
# comments were echoed before the trap was armed, so a stderr pipe whose reader never drains could stall the run with no
# trap. Now only the shebang and the trap line itself (under 1 KiB) can be echoed, less than main's 5 KiB.
# Pre-review of the PR459-r3 fix (low): the first trap's action ignores INT, TERM and HUP before anything else it does, so
# a second signal during its `timeout` child cannot print `interrupted` twice.
# M3.1 c2-b-ii-a (docs/modules/M3.1.md, decisions A–D): the staging half of the sandbox launcher's installer on the DevOS
# host, from the checked-out, D1-passed SHA (c2-b-ii-a-1b-i-s; the stop, the unit, the swap, the start and the halt are
# c2-b-ii-a-1b-i-w's, split after the review-round limits on #430 and #434). Run as root, or by hand the same way:
#   1. one install at a time (flock), the devos-sandbox group, the Docker `rm -f` checks (decision D);
#   2. builds the launcher image from a base pinned by digest and extracts /node and /app into a staging directory (A);
#   3. builds the proxy image and the interim role image (role.Dockerfile, pinned base) and tags them in their catalogue
#      repositories under this install's own tag `:i-<build>` (C);
#   4. pins each name to the digest Docker reports for the local image in that name's own repository (design note "A digest
#      is chosen by its repository, never by its position", Codex PR430-r3), checks each image's config with the
#      launcher's checkImageConfig and the catalogue with the built package's own readCatalogue (C).
# c2-b-ii-a-1b-i-v, design note "A start is proved to run the files it installs, and boot runs only the last proved build"
# (M3.1, after PR434-r3): the staging directory is this install's own build directory, `/root/.devos/sandbox/builds/<build>`
# (node, app, catalogue.json), made new and never over a live one; the unit runs `/root/.devos/sandbox/current`, the link
# c2-b-ii-a-1b-i-w switches to a build only after its start proof.
# M3.1 w3-b2a (design note "An interim run loads nothing that names its build"): the launcher's build tag is released (one
# `rmi` that exits 0), a host with any installation (any entry named for the unit in any path the manager's own
# `UnitPath` names, a unit systemd has loaded or running) is refused (`installed`), then the stop is proved (`down`: an `is-active` answer counts only with its own
# status) and the unit alone is staged by `mktemp` + `install -T` and loaded. No drop-in is written (the proof drop-in
# naming a build is w3-b2b's, written right before its proof start), and the unit runs only `current`, the last proved
# build (AT16v), so nothing loaded can run this unproved build. systemd's own view of the loaded unit must be this run's
# file alone (FragmentPath, no DropInPaths, no other Names; else `unit-foreign`, w3-b2a3). The run then takes the unit down again by the halt's own proved
# teardown (stop proved after the last reload, every file gone, LoadState `not-found`); it never starts or enables anything
# and never touches `current`. On a proved teardown it prints `sandboxd-install-staged agent=<digest> egress=<digest>` and
# exits 0; an unproved teardown fails `halt-unproven`. Nothing can have run from this install, so its build directory and
# tags are always released. Every failure from the stop on prints its line and then halts (`-halted` or `-halt-unproven`).
# Decision B: a /run that carries a default ACL, or a host without getfacl, is refused before anything is built.
# Every failure prints one fixed line `sandboxd-install-failed <reason>` on stderr and exits 1, quoting nothing from Docker,
# with one exception: a caller's SHELLOPTS, BASH_XTRACEFD or BASH_ENV that is still exported after the drop below ends the
# run with exit 1, no line and no child (design note "No child runs before the caller's settings are verified gone", M3.1).
# A caller's exported SHELLOPTS, BASH_XTRACEFD or BASH_ENV is dropped from the environment before any child runs (AT16v).
# Two more refusals of an unclean caller (M3.1 w3-b1, after the review-round limit on #458): any function the caller exports
# (`BASH_FUNC_<name>%%`) ends the run like a still-exported SHELLOPTS (exit 1, no line, no child), and any shell option that a
# clean `bash` run would not have (`$SHELLOPTS` other than the one clean string, a `$BASHOPTS` entry outside the allow-list,
# or GLOBIGNORE set) fails `setup` before any child runs. Nothing is reset: the run refuses and names `setup`.
# SANDBOXD_PREFIX, DOCKER, GETFACL and SYSTEMCTL exist only for the test (scripts/test/sandbox-install.test.mjs); the server never sets
# them.

# Pre-review 2 of the PR458-r2 fix (high), design note "A caller's function never runs in place of the installer's own
# command" (M3.1): bash imports every exported function (`BASH_FUNC_<name>%%`) before the first line, and a function named
# `exit`, `timeout`, `trap`, `exec`, `set` or any other command takes that command's place. Shadowing cannot be closed one
# command at a time (`builtin`, `command`, `unset` and `enable` can be shadowed too), so any imported function refuses the
# run by constructs no function can replace: the environment is read by `$(<file)` (no command) and the run ends by a
# failed `${…:?}` expansion (it fails while the arguments of `:` are expanded, before `:` itself, shadowed or not, could
# run), which ends a non-interactive shell whatever `exit` and `set` are. w3-b1 pre-review (high): this was the script's
# FIRST line (Codex PR459-r2: now second, after the first trap line run under POSIX mode), before the first trap group, because that group's `trap` and `set` are commands too, and a caller's `trap`
# function run there could make the refusal's own variables readonly, or define aliases, and so switch the refusal off
# (reproduced: a failed build carried on to `sandboxd-install-staged`, exit 0). The refusal's end uses no variable: the
# expansion is of positional parameter 2147483647, which no caller and no function can set (the one variable, the
# environment's copy, is explained below). The group's fd 2 and fd 1 are
# /dev/null (the expansion's message, the null-byte warning, a caller's xtrace): exit 1, no line, no child. Before the
# environment is judged, `/proc/self/cmdline` (never empty while /proc is mounted; `self`, never `$$`: in a PID namespace
# without its own /proc, `$$` names another process whose environ cannot be read, which read back empty and passed, w3-b1
# pre-review 2, medium; a process can always read its own) must read back non-empty, so a missing
# /proc refuses (fail closed) while a truly empty environment (`env -i bash install-sandboxd.sh`) runs (w3-b1 pre-review,
# low). w3-b1 pre-review 3 (medium): with an open-file limit of 6 or less bash cannot save fd 1 and fd 2 for the group and
# skips it whole; the `||` arm then ends the run by the same failed expansion (bash's own diagnostic is the one line written),
# so the refusal fails closed (a clean group always ends with status 0). w3-b1 pre-review 4 (high): `case` matches in the
# locale bash took from the caller (LC_ALL, LC_CTYPE, LANG, LOCPATH); in a double-byte locale such as GBK a lead byte at the
# end of the previous entry joins the `B` of `BASH_FUNC_` (the NULs between entries are dropped) and the match failed, so
# the first line sets `LC_ALL=C` just after the trap (an assignment, not a command: no function can stand in; bash re-runs setlocale on it).
# It stays C for the whole shell (children inherit it only if the caller exported LC_ALL); every fixed line and match here is ASCII. (Codex PR459-r2: the trade-off once recorded here, a signal during the reads with no trap, is gone: the trap
# line now comes first, under POSIX mode; see its note below.)
# Codex PR459-r1 (medium): the environment's read is checked by its own status, not by what it printed: a denied open of
# `/proc/self/environ` alone (an LSM rule) made the substitution empty and the match passed. It is now a plain assignment
# (a substitution's failure is the assignment's status; no command runs, and no function exists yet to stand in, since
# nothing has run before this line) whose failure ends the run by the same failed expansion. The variable is assigned
# here, never read from the caller (an imported value is overwritten; bash imports no `readonly` attribute), and is
# emptied and unset before the group ends (`unset` is the builtin there: an imported function would already have ended
# the run). `$(<file)` reports only a failed open: a file that reads back empty without error (/dev/null bind-mounted
# over it), or a read refused after a good open, stays the recorded limit.
# Codex PR459-r2 (2 mediums), design note "Special builtins before any caller's function" (M3.1): the trap is armed
# first again, as AT16v requires, and the refusal below runs after it. Codex PR459-r3 (medium), design note "The first
# command is the trap; POSIX mode comes in its own prefix" (M3.1): `_sbd_bo=$BASHOPTS` and `POSIXLY_CORRECT=y` are prefix
# assignments of the `trap` command itself, not statements before it, so no assignment runs before the first command and
# a signal can find no window with no trap (PR459-r3: three statement assignments ran first). Bash performs a simple
# command's prefix assignments before it looks the command up, so the second turns on POSIX mode in time, and in POSIX
# mode bash finds a special builtin (`trap`, `set`, `exit`, `export`, `unset`, `:`) before any function: an imported
# `trap` or `set` function cannot stand in for them here (checked on bash 5.2 with imported `trap` and `set` functions:
# neither runs, and the builtin's trap is set). In POSIX mode a special builtin's prefix assignments persist and are
# exported: POSIXLY_CORRECT is unset and `_sbd_bo` un-exported on the line after the refusal, and the first trap un-exports
# both before its own `timeout` child (pre-review of the PR459-r3 fix, low), so no child inherits either. Codex PR460-r1
# (medium): the environment copies (`_sbd_t`, the refusal's `_sbd_env`) are exported under a caller's `allexport` (or an
# exported name), so a signal during the refusal handed the whole environment to that child in one variable; the trap
# now un-exports and unsets both before it, whatever line the signal interrupted.
# `LC_ALL=C` is a plain assignment just after the trap (and the trap's action sets it first), so the refusal and the
# trap's match run in the C locale. An inherited xtrace traces the trap line to the group's /dev/null, or, with
# BASH_XTRACEFD above 2, to the caller's own fd: the trap's text and the caller's own `$BASHOPTS`, never an environment
# value. `set +euxv` therefore really turns xtrace off before the environment is read (PR459-r2 (1): the read's assignment
# was traced, values included, to a caller's BASH_XTRACEFD). A signal in the window before the refusal runs this trap:
# it turns xtrace off, reads the environment by its own status, and ends with exit 1, no line and no external command, if the read
# fails or any function was imported (`timeout` and `[` are not special builtins); otherwise it writes the fixed line.
# POSIX mode is turned off just after the refusal (an exported posix mode would make a failed `exec` redirection end
# the shell with no line), and POSIXLY_CORRECT is unset so no child inherits it.
# Codex PR460-r3 (medium), design note "A BASH_ENV that pins a name the script sets is refused" (M3.1): a BASH_ENV file runs before line 1 and can mark readonly a name this script assigns, which turned a run that
# staged into a silent end. The run now refuses that caller on purpose: the refusal below first reads the readonly attribute of every name the script assigns or
# unsets by name (`${name@a}`, parameter expansion, no command; the list is checked against the script by the test) and refuses the run
# (exit 1, no line, no child) if any is readonly. Before it, a readonly `_sbd_bo` or `LC_ALL` already ends the shell at the
# first line (a failed assignment in POSIX mode, exit 1, no line, no child), a readonly `_sbd_err` skips the first group
# (its second arm runs), and a readonly POSIXLY_CORRECT leaves POSIX mode off; each of those ends here too. BASH_ENV itself
# is not on the list (it is only un-exported, never assigned, so a readonly BASH_ENV still stages, AT16v PR456-r1).
# Recorded limits (pre-review of this fix): a signal between the first line and this check runs the first trap, which
# prints its true `interrupted` line; a readonly `_` or a readonly DOCKER_*/BUILDX_*/BUILDKIT_* name ends the run with
# bash's own diagnostic and nothing made; and a BASH_ENV file can still define functions or aliases, disable builtins
# (`enable -n`) or give a name another attribute (`declare -u`, `-i`, `-n`): that is the caller's own code.
# The imported-function refusal (its notes are above it, after the first line). Codex PR459-r2 (1): it also refuses a run whose
# xtrace is still on (only if the first line's groups could not run), so the environment is never traced.
{ case $- in *x*) : "${2147483647:?}" ;; esac; case "${AGENT@a}${AGENT_CFG@a}${B@a}${BUILD@a}${DOCKER@a}${DOCKER_CONFIG@a}${DOCKER_HOST@a}${DROPIN@a}${EGRESS@a}${EGRESS_CFG@a}${ENVS@a}${EXTRACT@a}${FUNCNEST@a}${GETFACL@a}${HALT@a}${IFS@a}${LC_ALL@a}${LOCK@a}${NODE_ALPINE@a}${NODE_SLIM@a}${OUT@a}${P@a}${POSIXLY_CORRECT@a}${REPO@a}${ROOT@a}${RUNDIR@a}${SELF_DIR@a}${SOCKET@a}${SRC@a}${STAGE@a}${SYSTEMCTL@a}${UNIT@a}${UNIT_INO@a}${UNIT_MINE@a}${UNIT_MKT@a}${UNIT_TMP@a}${WANTS@a}${_sbd_b@a}${_sbd_bo@a}${_sbd_env@a}${_sbd_err@a}${_sbd_o@a}${_sbd_t@a}${acl@a}${c@a}${ext@a}${line@a}${load@a}${n@a}${out@a}${own@a}${pick@a}${pre@a}${probe@a}${r@a}${rc@a}${rl@a}${s@a}${stop_ok@a}${t@a}${up@a}${ups@a}${v@a}" in *r*) : "${2147483647:?}" ;; esac; case "$(</proc/self/cmdline)" in "") : "${2147483647:?}" ;; esac; _sbd_env=$(</proc/self/environ) || : "${2147483647:?}"; case "$_sbd_env" in *BASH_FUNC_*) : "${2147483647:?}" ;; esac; _sbd_env=; unset -v _sbd_env; } 2>/dev/null >/dev/null || : "${2147483647:?}"
# POSIX mode ends here (see the first line): after the refusal no function exists, so the order no longer matters.
# Pre-review of the PR459-r2 fix (medium): turning POSIX mode on also turns `inherit_errexit` on, and turning it off does
# not; and turning it off resets `expand_aliases` and may rewrite `$BASHOPTS`. So the first line saves `$BASHOPTS` as
# bash started (`_sbd_bo`, an assignment; an imported value is overwritten), `inherit_errexit` is turned off here unless
# that saved string names it, and the option check below judges the saved string, so every option the caller set still
# fails `setup` as before. (low, recorded limit) A
# caller's BASH_ENV file runs before line 1 and can define aliases, which POSIX mode expands on the lines up to here; an
# alias that keeps POSIX mode on is still caught by the `$SHELLOPTS` check below (`setup`), and BASH_ENV is the caller's
# own code anyway (it can also define functions no environment read sees; not new here).
{ unset -v POSIXLY_CORRECT; export -n _sbd_bo; set +o posix; case ":$_sbd_bo:" in *:inherit_errexit:*) ;; *) shopt -u inherit_errexit ;; esac; } 2>/dev/null >/dev/null
# Codex PR442-r1 and PR453-r4 (medium), design note "A guard is armed, and a read is checked, before the step it guards"
# (M3.1): the script's first line (Codex PR459-r2, under POSIX mode, before the refusal) arms a self-contained trap (no function needed), so a signal before `fail` exists,
# during the start-up steps below, still prints the fixed line and exits 1 (ignoring SIGPIPE itself, so a
# dead stderr changes nothing; pre-review low). The trap shares its group with `set +xv` only (an exported `verbose` echoes only the
# lines read before it): the group's own fd 2 and fd 1 are /dev/null, so a caller's exported xtrace traces neither command
# to the real stderr (pre-review of #447, low 3), nor to stdout when an exported BASH_XTRACEFD names fd 1 (Codex PR456-r1,
# medium: bash writes its trace to that fd number, which the group points at /dev/null). Its `set +euxv` also drops an
# exported errexit and nounset until `set -euo pipefail` below (Codex PR456-r1, low 2). Codex PR456-r1 (low 1): the trap's
# line goes to a new fd that bash allocates for the group (`{_sbd_err}>&2`, 10 or above, never one the caller holds) and
# that stays open after it, the real stderr, so no window (in the group, or before `exec 8>&2`) writes to a caller's fd 8;
# the trap writes nothing when that dup failed (closed stderr). Codex PR461-r3 (medium): inside the group, `exec {_sbd_err}>&"$_sbd_err"` remakes that fd with `exec`, because an
# exported `varredir_close` closes a group's `{var}` fd when the group ends; the AT16v-b1 option case tries every option. Codex PR444-r2: the line is written like every other one, by a time-limited external `printf` (the
# inner group's own fd 2, and so the shell's job-status line, is /dev/null), so a full stderr pipe cannot hold a signalled
# run either. No line the installer prints is a builtin write. The `fail` trap below replaces it. With a closed stderr
# bash itself opens the script read-only as fd 2, so the group's dup succeeds and the trap's write simply fails (no line,
# there is no stderr); if the dup ever fails, the second group arms the same trap without a line: exit 1 holds either
# way. `+o posix` (pre-review of the PR456-r1 fix, low; now the line just after the refusal): an exported posix mode would make a failed `exec` redirection
# (the lock) end the shell with no fixed line.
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
say() { { timeout --kill-after=1 5 printf '%s\n' "$1" >&8; } 2>/dev/null || true; }
# Pre-review 2 of c2-b-ii-a-1b-i (low 2): once a failure is being handled, no second signal can cut it short.
# M3.1 w3-b2a: from the stop on (HALT=1), every failure runs the halt after its own line (design note "A failed install
# never starts anything", AT16b).
HALT=0
fail() { trap '' INT TERM HUP; say "sandboxd-install-failed $1"; [ "$HALT" = 0 ] || halt; exit 1; }
# Design note "One boundary for signals, one rule for paths" (a), after Codex PR437-r3 (1) and PR442-r1: the failing trap is
# armed as the script's first action after the imported-function refusal, before any path, variable or environment step and before the lock, so no step of the installer runs outside a trap that prints a
# fixed line. It is never held or re-armed (design note "Cleanup is named before the step that makes it, and runs where
# no signal can stop it", below).
# Codex PR459-r1 (medium): FUNCNEST (and BASH_COMPAT) is checked here, after `fail` is defined and before the trap that
# calls it is armed, so no signal ever runs `fail` under a caller's nesting limit (with FUNCNEST=1 the trap's `fail` lost
# its `say` call and its `exit 1`, and the run reached the later refusal). Until this line a signal runs the first,
# self-contained trap, which calls no function. See the option check below for why each is refused.
case "${FUNCNEST+x}${BASH_COMPAT+x}" in "") ;; *) unset -v FUNCNEST; fail setup ;; esac
trap 'fail interrupted' INT TERM HUP
# Design note "The shell never writes to stderr" (Codex PR444-r3, after PR444-r1, its pre-review and PR444-r2): from here
# on the shell's own fd 2 is /dev/null, so nothing bash writes by itself (a job-status line for a signalled child, an
# errexit or redirection diagnostic) can block on a full stderr pipe. The real stderr lives only as fd 8, and only `say`
# (a time-limited external `printf`) writes there. `say`, `fail` and the failing trap are armed above, before this line, so
# no signal finds a trap whose line would go to /dev/null.
exec 2>/dev/null || true

# Design note "The shell's options are a fixed set, read back whole, never a list of known-bad ones" (M3.1, w3-b1; removes the
# class that Codex PR458-r2 (1), the pre-reviews of its fix and PR458-r3 each hit one member of: `failglob`, `noglob`,
# `nocasematch`, a shadowed `shopt`, `noclobber`). A caller can export SHELLOPTS (every `set -o` option) and BASHOPTS (every
# `shopt` option); bash turns each named option on before the first line, and un-exporting the name later leaves it on.
# Here, before any child and before any path is used, the whole option state is compared with a clean run's, by parameter
# expansion and `case` only (no command, so no caller's function can stand in for a check; the imported-function refusal
# above is first anyway). (a) `$SHELLOPTS` must be exactly the string bash gives a clean `bash script` after the start-up
# above (`set +euxv +o posix`, then `set -euo pipefail`): any other `set -o` option (`noclobber`, `noglob`,
# `notify`, `physical`, `privileged`, `keyword`, `allexport`, …;
# `noexec` and `onecmd` act before any line can check them and stay the recorded limits of the PR456 pre-reviews) fails `setup`, with no list to keep. (b) Every
# `$BASHOPTS` entry must be one a clean non-interactive bash 4.4–5.2 has on by default; each allowed name is removed from
# the colon-framed string and anything left (`failglob`, `nullglob`, `dotglob`, `extglob`, `globstar`, `nocaseglob`,
# `nocasematch`, `extdebug`, `lastpipe`, `inherit_errexit`, …) fails `setup`. (c) GLOBIGNORE set fails `setup`.
# Limit: a bash release that turns a new `shopt` option on by default is refused (`setup`, nothing made) until it is added
# to the allow-list; the refusal is fail-closed and names its step.
# w3-b1 pre-review (medium): bash also imports FUNCNEST (a function nesting limit: with FUNCNEST=1 the call from `fail` to
# `say` aborts `fail` before its `exit 1`, so every failure carried on to a success line) and BASH_COMPAT (a compatibility
# level that `$BASHOPTS` does not show above 4.4). Either set fails `setup`; FUNCNEST is dropped first (a builtin, no
# function runs before it) so that `fail` itself can run. That check sits just before `trap 'fail interrupted'` above
# (Codex PR459-r1), so neither the trap nor any refusal here ever calls `fail` under it.
case "$SHELLOPTS" in braceexpand:errexit:hashall:interactive-comments:nounset:pipefail) ;; *) fail setup ;; esac
_sbd_b=":$_sbd_bo:"
for _sbd_o in checkwinsize cmdhist complete_fullquote extquote force_fignore globasciiranges globskipdots hostcomplete interactive_comments patsub_replacement progcomp promptvars sourcepath; do _sbd_b="${_sbd_b//:$_sbd_o:/:}"; done
case "$_sbd_b" in :|::) ;; *) fail setup ;; esac
case "${GLOBIGNORE+x}" in x) fail setup ;; esac
unset -v _sbd_b _sbd_o _sbd_bo

# Base images, resolved in CI on 8 Dec 2026 (M3.1 build record, c2-b-ii-a): multi-arch index digests.
readonly NODE_SLIM='node:22-bookworm-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb'
readonly NODE_ALPINE='node:22-alpine@sha256:4e5e4d771c83a7427bf92fa7706b43a3bb0e0374ff2583319a4af2e46e05e694'

P="${SANDBOXD_PREFIX:-}"
DOCKER="${DOCKER:-docker}"
GETFACL="${GETFACL:-getfacl}"
SYSTEMCTL="${SYSTEMCTL:-systemctl}"
# Pre-review of the #442 replacement (nit 5): a killed `dirname` must not turn the repository into `/`; every command
# substitution here is checked by the installer itself (a substitution's subshell does not inherit the failing trap).
SELF_DIR="$(dirname "${BASH_SOURCE[0]}")" || fail setup
REPO="$(cd "$SELF_DIR/../.." && pwd)" || fail setup
[[ "$REPO" == /* ]] || fail setup
ROOT="$P/root/.devos/sandbox"
# Pre-review 1 (low): the lock lives in root's own directory, never in the world-writable /run/lock.
LOCK="$P/root/.devos/sandboxd-install.lock"
# M3.1 w3-b2a: the launcher's socket, its unit, the unit's wants link and the runtime proof drop-in (w3-b2b writes it;
# w3-b2a only refuses a host that has one).
SOCKET="$P/run/devos-sandbox/sandbox.sock"
RUNDIR="$P/run/devos-sandbox"
UNIT="$P/etc/systemd/system/devos-sandboxd.service"
WANTS="$P/etc/systemd/system/multi-user.target.wants/devos-sandboxd.service"
DROPIN="$P/run/systemd/system/devos-sandboxd.service.d/50-devos-install.conf"
UNIT_TMP=""
# Codex PR470-r1 (1), design note "The unit is published exclusively, and only a published unit is removed" (w3-b2a4):
# UNIT_MINE is 1 from just before this run links its temp file at the unit path; UNIT_INO is that file's device
# and inode, read from the temp file this run made (never from the unit path).
UNIT_MINE=0
UNIT_INO=""
# Codex PR470-r2 (2): UNIT_MKT is 1 from just before this run's `mktemp` of the unit temp file; only then can a temp file be
# this run's.
UNIT_MKT=0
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
d() { local t="$1"; shift; timeout --kill-after=10 "$t" "$DOCKER" "$@"; }
sc() { timeout --kill-after=10 120 "$SYSTEMCTL" "$@" >/dev/null 2>&1; }
# M3.1 w3-b2a (Codex PR458-r1 (1), design note "A guard is armed, and a read is checked, before the step it guards"): the
# stop is proved by one function. An `is-active` answer counts only with its own exit status (3, or 4 for a unit systemd
# does not know, with `inactive` or `failed`). A query that timed out or was killed (124, 137) or failed in any other way
# is unproved, even when it printed a word first.
down() {
  local s rc
  s="$(timeout --kill-after=10 30 "$SYSTEMCTL" is-active devos-sandboxd 2>/dev/null)"; rc=$?
  case "$rc:$s" in 3:inactive|3:failed|4:inactive|4:failed) return 0 ;; *) return 1 ;; esac
}
# A unit proved down needs no stop, loaded or not; otherwise `stop` must leave it inactive or failed.
# Codex PR468-r1 (2): a unit proved down is never sent `stop`, loaded or not: a stop job on an inactive unit still
# propagates to every unit bound to it (`PartOf=`, `BindsTo=`, `Requires=` in another unit's own file), so it could stop
# a service this run never touched. Only a unit not proved down is stopped, and the stop is then proved.
stopped() {
  if down; then return 0; fi
  sc stop devos-sandboxd || return 1
  down
}
# Design note "A failed install never starts anything" (AT16b), as 1b-i-w keeps it: the unit is stopped and the unit and
# its temp file are removed (w3-b2a writes no drop-in, and never removes one it did not write).
# Design note "The teardown undoes only what this run did, by names it fixed before acting" (Codex PR464-r1 (1), (3)): the
# run never enables, so it never disables (`systemctl disable` removes any link whose name or target names the unit, also
# one reached through a link outside the unit paths, which is not this run's); the wants link is only proved absent. A unit
# temp file whose `mktemp` was killed before it printed its name is still removed: `unit_free` proved no entry named for the
# unit existed before the stop, so every `devos-sandboxd.service.XXXXXXXX` file left in the unit's directory is this run's.
# The stop is proved a second time after the last reload (Codex PR453-r1 (1)); the halt is proved only when that proof,
# the removals and a positive `not-found` LoadState all hold (Codex PR450-r3 (2), PR453-r3 (1)). Returns 0 only then.
# No glob is used (a caller's `failglob` is refused at start-up, but no removal here depends on it).
unstage() {
  local stop_ok=0 load rc rl=1 own=0
  # Codex PR470-r2 (1), design note "The teardown acts only on what this run made, proved at the moment it acts": the
  # unit is this run's only while the entry at the unit path is the file this run published (UNIT_MINE, a regular file
  # with UNIT_INO, still held by the temp name). Only then is a stop sent; otherwise the run published nothing there, or
  # its file was replaced, and a launcher running now is another installation's: it is only read (`down`), never stopped,
  # and a running one leaves the halt unproved.
  # Pre-review of the PR470-r2 fix (medium): the unit systemd holds under the name must also come from that file (its
  # FragmentPath, read with exit 0), so a launcher another installation put in a higher-ranked unit path is never stopped.
  if [ "$UNIT_MINE" = 1 ] && [ -f "$UNIT" ] && [ ! -L "$UNIT" ] && [ "$(stat -c %d:%i -- "$UNIT" 2>/dev/null)" = "$UNIT_INO" ] \
     && [ "$(timeout --kill-after=10 30 "$SYSTEMCTL" show -p FragmentPath --value devos-sandboxd 2>/dev/null)" = "$UNIT" ]; then own=1; fi
  if [ "$own" = 1 ]; then stopped && stop_ok=1; else down && stop_ok=1; fi
  # Codex PR470-r1 (1), design note "The unit is published exclusively, and only a published unit is removed": the unit
  # path is removed only when this run published it there and it is still the same file (device and inode, not a link);
  # an entry another process put there (before the publish, or in place of this run's file after it) is left as it is,
  # and the proof below then fails (`halt-unproven`). The temp name is removed only after it, so the inode compared is
  # still held by this run's own link.
  if [ "$UNIT_MINE" = 1 ] && [ -f "$UNIT" ] && [ ! -L "$UNIT" ] && [ "$(stat -c %d:%i -- "$UNIT" 2>/dev/null)" = "$UNIT_INO" ]; then
    { rm -f "$UNIT"; } 2>/dev/null
  fi
  { rm -f ${UNIT_TMP:+"$UNIT_TMP"}; } 2>/dev/null
  # Codex PR470-r2 (2): the sweep runs only for a temp file whose name this run never learned (its `mktemp` ran and was
  # killed before printing it); a run that never ran `mktemp`, or knows its temp name, removes no other temp-named file.
  if [ "$UNIT_MKT" = 1 ] && [ -z "$UNIT_TMP" ] && [ -d "${UNIT%/*}" ]; then
    timeout --kill-after=10 30 find -H "${UNIT%/*}" -mindepth 1 -maxdepth 1 -type f -name 'devos-sandboxd.service.????????' -delete >/dev/null 2>&1
  fi
  # Codex PR463-r1 (2): the reads below prove the halt only after a reload that succeeded; a failed or timed-out reload
  # leaves systemd's cached unit in place, whatever the files on disk say.
  if sc daemon-reload; then rl=0; fi
  load="$(timeout --kill-after=10 30 "$SYSTEMCTL" show -p LoadState --value devos-sandboxd 2>/dev/null)"; rc=$?
  [ "$rc" = 0 ] || load=unanswered
  if [ "$stop_ok" = 1 ]; then down || stop_ok=0; fi
  # Codex PR463-r3 (3): the unit's temp file, if one is still named, is proved gone too. Codex PR468-r2 (1): no entry is
  # left at the socket path (it was proved absent before the stop; systemd removes the RuntimeDirectory with the stop), and
  # one that is there is never removed, only reported unproved.
  if [ "$stop_ok" = 1 ] && [ ! -e "$UNIT" ] && [ ! -L "$UNIT" ] && [ ! -e "$WANTS" ] && [ ! -L "$WANTS" ] \
     && { [ -z "$UNIT_TMP" ] || { [ ! -e "$UNIT_TMP" ] && [ ! -L "$UNIT_TMP" ]; }; } && [ "$rl" = 0 ] && [ "$load" = not-found ] \
     && [ ! -e "$SOCKET" ] && [ ! -L "$SOCKET" ] && { [ "$UNIT_MKT" = 0 ] || tmp_gone; } && rundir_empty; then
    return 0
  fi
  return 1
}
# Codex PR464-r2 (1): no `devos-sandboxd.service.XXXXXXXX` entry is left in the unit's directory, proved by a search that
# itself succeeded (a `find` that fails or times out is not proof, whatever it printed).
tmp_gone() {
  local r
  [ -e "${UNIT%/*}" ] || [ -L "${UNIT%/*}" ] || return 0
  r="$(timeout --kill-after=10 30 find -H "${UNIT%/*}" -mindepth 1 -maxdepth 1 -name 'devos-sandboxd.service.????????' -print -quit 2>/dev/null)" || return 1
  [ -z "$r" ]
}
# Design note "The run owns the unit's name everywhere systemd looks, or touches nothing" (Codex PR463-r3): returns 0 only
# when no entry whose name starts with the unit's (the unit, `devos-sandboxd.service.d`, a dependency link), and no link
# whose target names the unit (an alias; `systemctl disable` removes links by name or by target, at any depth), exists at
# any depth in any system unit path. A path that is there but cannot be searched is not proof (`find`
# fails, or `-exec false` reports a match); every link is followed (`-L`: a linked path such as `/lib` -> `usr/lib`, and a
# linked directory inside a path, as systemd follows a linked `.wants` directory); a link loop makes `find` fail.
# Codex PR464-r1 (2): the prefix drop-in directories systemd also merges into this unit (`devos-.service.d`, and
# `service.d` for every service) count as entries named for the unit, so an override there is refused too.
# Codex PR464-r2 (2): a link is judged by where it finally leads, not by its own target text: every link in a unit path is
# resolved to its last component (`realpath -m`, through any chain of links, inside or outside the unit paths), and one
# that ends at a name of the unit (another service name that would load the staged file) fails `installed` too. A
# resolution that fails or times out is not proof. Pre-review of the PR464-r2 fix (low): the walk follows linked
# directories too (`-L`, as systemd does for a linked `.wants` directory), and every entry, not only links, is resolved,
# so an entry named for the unit inside a linked directory is found; a link loop makes `find` fail, which is not proof.
# Codex PR464-r3 (1), design note "The unit paths are systemd's own answer" (w3-b2a3): the paths searched are the ones
# the running manager itself loads units from (`systemctl show -p UnitPath`, the Manager's `UnitPath` property, which
# includes every directory a `SYSTEMD_UNIT_PATH` in its own environment adds), never a list written here. An answer that
# is missing, empty (no path), failed or timed out, or holds any entry that is not an absolute path (a path with a space
# would split into one), is not proof.
unit_free() {
  local r t up ups
  up="$(timeout --kill-after=10 30 "$SYSTEMCTL" show -p UnitPath --value 2>/dev/null)" || return 1
  case "$up" in *$'\n'*|*$'\t'*) return 1 ;; esac
  IFS=' ' read -r -a ups <<<"$up" || return 1
  [ "${#ups[@]}" -gt 0 ] || return 1
  # Pre-review of w3-b2a4 (low): every unit named for the launcher counts (`devos-sandboxd.*`), not only the service's own
  # entries, because a `.socket`, `.timer` or `.path` of that name activates the service by default.
  # Codex PR468-r1 (1): the unit's own directory is always searched too, whatever the manager answers, because the halt
  # removes every `devos-sandboxd.service.XXXXXXXX` file there: none may exist before this run.
  set -- "${ups[@]}" "${UNIT%/*}"
  for t in "$@"; do case "$t" in /*) ;; *) return 1 ;; esac; done
  while [ "$#" -gt 0 ]; do
    if [ -e "$1" ] || [ -L "$1" ]; then
      timeout --kill-after=10 30 find -L "$1" \( -name 'devos-sandboxd.*' -o -name 'devos-.service.d' -o -name 'service.d' \) -exec false {} + >/dev/null 2>&1 || return 1
      # Re-review of the pre-review fix (low): under `-L` a link's own target text is tested only when it is broken, so the
      # alias test by target text keeps its own walk without `-L`.
      timeout --kill-after=10 30 find -H "$1" -lname '*devos-sandboxd.service' -exec false {} + >/dev/null 2>&1 || return 1
      r="$(timeout --kill-after=10 30 find -L "$1" -mindepth 1 -exec realpath -m -- {} + 2>/dev/null)" || return 1
      while IFS= read -r t; do
        case "${t##*/}" in devos-sandboxd.*|devos-.service.d|service.d) return 1 ;; esac
      done <<<"$r"
    fi
    shift
  done
}
# Codex PR468-r3 (1), design note "Everything systemd may remove for the unit is proved empty or absent before the load"
# (w3-b2a4): once the staged unit is loaded, a dependency may start it, and systemd removes its RuntimeDirectory when that
# start is torn down (`RuntimeDirectoryPreserve=no`), whatever is inside. So a real directory at the RuntimeDirectory's
# path that holds any entry is an existing installation's and fails `installed` before the stop, kept as it was. An empty
# directory holds nothing to lose; a link or a non-directory there is left to the post-stop `run-dir` check, which fails
# before anything is loaded. A search that fails or times out is not proof.
rundir_empty() {
  local r
  { [ -e "$RUNDIR" ] || [ -L "$RUNDIR" ]; } || return 0
  { [ -d "$RUNDIR" ] && [ ! -L "$RUNDIR" ]; } || return 0
  r="$(timeout --kill-after=10 30 find -H "$RUNDIR" -mindepth 1 -maxdepth 1 -print -quit 2>/dev/null)" || return 1
  [ -z "$r" ]
}
# Codex PR470-r2 (3), same note: the RuntimeDirectory's path holds nothing systemd could remove that is not this run's:
# it is absent, or a real directory with no entry. Checked again just before the load (the pre-stop check alone left the
# window of the post-stop checks). The halt's proof requires a real directory there to hold no entry (`rundir_empty`; an
# entry there is never removed, only reported unproved; a link or non-directory was already refused by `run-dir`).
rundir_clear() {
  { [ ! -e "$RUNDIR" ] && [ ! -L "$RUNDIR" ]; } && return 0
  [ -d "$RUNDIR" ] && [ ! -L "$RUNDIR" ] && rundir_empty
}
# The three reads behind `unit-foreign` (see where it is called).
unit_own() {
  local v
  v="$(timeout --kill-after=10 30 "$SYSTEMCTL" show -p FragmentPath --value devos-sandboxd 2>/dev/null)" || return 1
  [ "$v" = "$UNIT" ] || return 1
  v="$(timeout --kill-after=10 30 "$SYSTEMCTL" show -p DropInPaths --value devos-sandboxd 2>/dev/null)" || return 1
  [ -z "$v" ] || return 1
  v="$(timeout --kill-after=10 30 "$SYSTEMCTL" show -p Names --value devos-sandboxd 2>/dev/null)" || return 1
  [ "$v" = devos-sandboxd.service ]
}
halt() {
  trap '' INT TERM HUP
  HALT=0
  set +e
  if unstage; then say "sandboxd-install-halted"; else say "sandboxd-install-halt-unproven"; fi
}
EXTRACT=""

[ -n "$P" ] || [ "$(id -u)" -eq 0 ] || fail not-root
# Pre-review of the PR424-r2 fix (low 2): every step has a failure handler, so every failure prints its fixed line.
# Pre-review of the #437 replacement (low 1): no directory is made through a link either, so each existing component above
# the install root is proved not to be a link before the `mkdir` (the real-path check below then proves the whole path).
for c in "$P/root" "$P/root/.devos" "$ROOT"; do [ ! -L "$c" ] || fail setup; done
mkdir -p "$(dirname "$LOCK")" "$ROOT" 2>/dev/null || fail setup
# Same note (b): every path the installer acts on is proved with the launcher's own rule (`hostPaths` resolves the real path
# and requires the literal `/root/.devos/sandbox/builds/` prefix). A link anywhere above the install root (a linked `/root`,
# `/root/.devos` or install root) is refused here, before the lock is taken or anything is made through it.
# Codex PR440-r3, design note "A path read back from a command keeps its last byte" (M3.1): a command substitution strips
# every trailing newline, including newlines that belong to a name, so `realpath`'s answer is read with a sentinel byte
# after it and compared with the literal path, its one newline and the sentinel, byte for byte. A target named with a
# trailing newline then never matches the literal path.
real_is() { local r; r="$(realpath -e "$1" 2>/dev/null && printf x)" || return 1; [ "$r" = "$2"$'\n'x ]; }
real_is "$ROOT" "$ROOT" || fail setup
# Pre-review of the PR440-r1 fix (low): the lock is never opened through a link, and opening it truncates nothing.
[ ! -L "$LOCK" ] || fail setup
{ exec 9>>"$LOCK"; } 2>/dev/null || fail setup
flock -n 9 || fail locked
# Codex PR426-r1 (2): decision B needs getfacl; a host without it is refused before anything is created or probed.
command -v "$GETFACL" >/dev/null 2>&1 || fail getfacl-missing

# Staging is this install's own build directory under `$ROOT/builds` (c2-b-ii-a-1b-i-v); made after the lock (a second
# install never removes the first one's staging).
cleanup() {
  # Pre-review of the #442 replacement (low 2): signals are ignored first, before anything else the EXIT trap does.
  trap '' INT TERM HUP
  # Pre-review of the PR428-r2 fix (low 1): nothing in the EXIT trap decides the exit status.
  set +e
  # M3.1 w3-b2a: an exit between the stop and the end that `fail` did not handle still halts, after its own line.
  if [ "$HALT" = 1 ]; then say "sandboxd-install-failed unexpected-exit"; halt; fi
  # Codex PR426-r3 (3): only a container this install created, by its own name, is removed.
  if [ -n "$EXTRACT" ]; then d 60 rm -f "$EXTRACT" >/dev/null 2>&1 || true; fi
  # Pre-review of c2-b-ii-a-1b-i-s (low 2): the launcher's build image is this run's own tag too, released with the others.
  # M3.1 w3-b2a: nothing can run from this install (no drop-in names it), so its tags are always released here.
  if [ -n "$BUILD" ]; then d 60 rmi "devos-sandboxd-build:$BUILD" "ghcr.io/devos/sandbox-agent:$BUILD" "ghcr.io/devos/sandbox-egress:$BUILD" >/dev/null 2>&1 || true; fi
  # The staging directory (it holds the empty Docker client configuration) goes last, after the Docker calls above.
  # Design note "No line the installer prints can block" (pre-review low): the group's fd 2 also takes the shell's own
  # job-status line if `rm` alone is killed, which would otherwise be a blocking write with the signals ignored.
  [ -z "$STAGE" ] || { rm -rf "$STAGE"; } 2>/dev/null
}
# Pre-review 3 (low 2): the EXIT trap is set before the staging directory exists, so no early failure leaves it behind.
STAGE=""
BUILD=""
trap cleanup EXIT
# Pre-review 3 (medium), design note "The live catalogue's names never move": each install tags its images under a tag of
# its own (`:i-<build>`), so the names the running launcher's catalogue pins (`name@sha256:<old>`) stay resolvable through
# a failed install; this install removes its own tags on exit. The same id names this install's build directory.
# The EXIT trap acts on STAGE and BUILD only once each is set: STAGE right before this run's `mkdir` of the build directory
# (its name proved absent), BUILD once DOCKER_CONFIG names its empty client configuration (no tag of this id can exist
# before), so a refused `builds`, a signal before that point or a failed client configuration makes no Docker call at all.
B="i-$(date -u +%Y%m%d%H%M%S)-$(od -An -N4 -tx1 /dev/urandom | tr -d ' \n')" || fail setup
[[ "$B" =~ ^i-[0-9]{14}-[0-9a-f]{8}$ ]] || fail setup
# c2-b-ii-a-1b-i-v (a): `builds` must be root's own real directory (never a link that would put a build elsewhere), and the
# build directory is made by one plain `mkdir`, which fails on any existing entry, so no install ever writes into a live
# build or another install's staging. STAGE names it only once its name is proved absent under the install lock, so the
# EXIT trap never removes a directory another run made.
# Pre-review (nit): an existing `builds` must also be this user's own; its mode is set to 0700 by the `chmod` after the
# real-path check below (`mkdir -p -m` sets it only when it creates the directory; ShellCheck SC2174).
{ mkdir -p -m 0700 "$ROOT/builds" && [ -d "$ROOT/builds" ] && [ ! -L "$ROOT/builds" ] && [ -O "$ROOT/builds" ]; } 2>/dev/null || fail setup
# Same note (b): the build directory's parent has the real path the launcher requires, byte for byte, so any build this
# installer stages is one `hostPaths` accepts (a link swapped in above it since the first check is refused too).
# Codex PR440-r1 (medium): this check comes before the only change to an existing directory (the `chmod`), so a rejected
# linked path is never modified, its mode included.
# Codex PR440-r2, decision "A run is checked against the links each check can see; the launcher refuses the rest" (M3.1): a
# shell has no openat, so a link root swaps in above `builds` during the run can still get an empty `builds` (or lock file)
# made through it; a link present here is refused before the `chmod`, the build directory and every Docker call, and a
# build staged through a link swapped in later gets no catalogue from the launcher (`hostPaths`, AT8).
real_is "$ROOT/builds" "$P/root/.devos/sandbox/builds" || fail setup
chmod 0700 "$ROOT/builds" 2>/dev/null || fail setup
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
mkdir -m 0700 "$STAGE" 2>/dev/null || fail setup
# PR424-r1 (3): an empty client configuration, inside the staging directory (removed on exit).
mkdir -m 0700 "$STAGE/docker-config" 2>/dev/null || fail setup
export DOCKER_CONFIG="$STAGE/docker-config"
# Codex PR437-r2 (1): BUILD, which arms the EXIT trap's `rmi`, is set only once the empty client configuration is in place
# (no tag of this id exists before the builds below), so no Docker call of this run ever uses a default configuration.
BUILD="$B"

# Decision D: the group, then the CLI's answer for a missing object.
if [ -z "$P" ]; then getent group devos-sandbox >/dev/null || groupadd --system devos-sandbox >/dev/null 2>&1 || fail group; fi
probe="devos-check-$(od -An -N8 -tx1 /dev/urandom | tr -d ' \n')" || fail setup
[[ "$probe" =~ ^devos-check-[0-9a-f]{16}$ ]] || fail setup
d 60 rm -f "$probe" >/dev/null 2>&1 || fail rm-missing
d 60 network rm -f "$probe" >/dev/null 2>&1 || fail network-rm-missing
# M3.1 decision 2's shared egress bridge is c2-b-ii-a-2's (Codex PR424-r3 split); the interim role image serves no run.
# Decision B (pre-review 1, medium): the socket directory is made fresh on /run, so a default ACL on /run would be inherited
# by it and hand the new socket to whoever it names. Codex PR426-r1 (2), "Nothing is acted on until it is proved": the
# absence of a default ACL must be read, so a host without getfacl is refused (`getfacl-missing`, install the `acl` package).
acl="$(timeout --kill-after=10 30 "$GETFACL" -d -c -p "$P/run" 2>/dev/null)" || fail run-acl-unreadable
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
chmod 0700 "$STAGE/node" 2>/dev/null || fail extract
timeout --kill-after=10 30 "$STAGE/node" --version >/dev/null 2>&1 || fail node-version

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
  ' "$STAGE/app/dist/index.js" >/dev/null 2>&1 || fail image-config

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
  ' "$STAGE/app/dist/index.js" >/dev/null 2>&1 || fail catalogue

# M3.1 w3-b2a (split plan replacing #458): the stop, proved; the unit staged by `mktemp` + `install -T`. From the stop on,
# every failure halts (HALT=1).
# AT16b (Codex PR463-r2 (1)): the launcher's build tag is released by one `rmi` that must exit 0 before the stop (and
# before any systemctl call), so a Docker failure here fails `cleanup` with nothing stopped. The extraction is done.
d 60 rmi "devos-sandboxd-build:$BUILD" >/dev/null 2>&1 || fail cleanup
# Codex PR463-r1 (1), PR463-r2 (3), design note "An interim run loads nothing that names its build" (M3.1, 12 Dec 2026):
# until w3-b2b brings the proof start and the put-back, the interim run never touches an existing installation. A unit
# file, wants link or runtime drop-in (a link included), or a launcher systemd still has loaded or running fails `installed`
# before the stop, with nothing stopped, removed or written (AT16s: installed files are left untouched).
# Codex PR463-r3 (1) and (2), design note "The run owns the unit's name everywhere systemd looks, or touches nothing": any
# entry named for the unit anywhere systemd reads units (a unit file, a `.d` override directory, a link in any target's
# `.wants`, `.requires` or `.upholds` directory, dangling or not, in every system unit path) fails `installed` too.
# Codex PR468-r2 (1), design note "The run removes only what it proved its own before the stop" (w3-b2a3): an entry at
# the launcher's socket path (a socket, a file or a link) is an existing installation's too, so it fails `installed` here,
# kept as it was; the run then never removes it (no `rm` of the socket path anywhere), and the halt only proves it absent.
{ [ ! -e "$UNIT" ] && [ ! -L "$UNIT" ] && [ ! -e "$WANTS" ] && [ ! -L "$WANTS" ] && [ ! -e "$DROPIN" ] && [ ! -L "$DROPIN" ] \
  && [ ! -e "$SOCKET" ] && [ ! -L "$SOCKET" ] && rundir_empty && unit_free; } || fail installed
pre="$(timeout --kill-after=10 30 "$SYSTEMCTL" show -p LoadState --value devos-sandboxd 2>/dev/null)" || fail installed
[ "${pre//[^a-z-]/}" = not-found ] && down || fail installed
HALT=1
stopped || fail stop
# Decision B (AT16b): the RuntimeDirectory, if it is left, carries no extended ACL entry, and `/run` still has no default ACL.
if [ -e "$RUNDIR" ] || [ -L "$RUNDIR" ]; then
  [ -d "$RUNDIR" ] && [ ! -L "$RUNDIR" ] || fail run-dir
  ext="$(timeout --kill-after=10 30 "$GETFACL" -s -c -p "$RUNDIR" 2>/dev/null)" || fail run-dir-acl-unreadable
  [ -z "${ext//[[:space:]]/}" ] || fail run-dir-acl
fi
acl="$(timeout --kill-after=10 30 "$GETFACL" -d -c -p "$P/run" 2>/dev/null)" || fail run-acl-unreadable
[ -z "${acl//[[:space:]]/}" ] || fail run-default-acl
# "Boot starts only a proved install" (PR434-r1 (2)): the wants link is gone, and proved gone, until the proof.
# Codex PR470-r1 (1), same note: the wants link was proved absent before the stop and is never removed here; one that
# appeared since is another process's, so the run fails `installed` and leaves it.
{ [ ! -e "$WANTS" ] && [ ! -L "$WANTS" ]; } || fail installed
# Codex PR458-r2 (2): the unit's temp file is made by `mktemp` (a new regular file, created exclusively), so a directory
# planted at a fixed `.tmp` path can never take `install`'s copy and be renamed into the unit's place. `install -T` writes
# only that file, which is checked to be a regular file (not a link) before and after, then published at the unit path by an exclusive hard link (below).
{ mkdir -p "$(dirname "$UNIT")"; } 2>/dev/null || fail unit
UNIT_MKT=1
UNIT_TMP="$(mktemp "$UNIT.XXXXXXXX" 2>/dev/null)" || fail unit
# Codex PR470-r1 (1), design note "The unit is published exclusively, and only a published unit is removed": the unit is
# published by `ln -T` (a hard link, made by link(2), which fails when any entry already has the name), never by a rename
# over it, so an entry another process put at the unit path after the pre-stop check is never overwritten: the link fails
# and the run fails `installed`. UNIT_INO is read from this run's temp file before the link. The temp name is kept until the teardown, after the unit path: while it holds the file, the
# file's inode can never be freed and given to another file, so an entry at the unit path with UNIT_INO is this run's
# own file (systemd loads a unit only by its unit name, never a `.XXXXXXXX` name).
{ [ -f "$UNIT_TMP" ] && [ ! -L "$UNIT_TMP" ] && install -T -m 0644 "$REPO/scripts/server/sandboxd/devos-sandboxd.service" "$UNIT_TMP" \
  && [ -f "$UNIT_TMP" ] && [ ! -L "$UNIT_TMP" ]; } 2>/dev/null || fail unit
UNIT_INO="$(stat -c %d:%i -- "$UNIT_TMP" 2>/dev/null)" && [ -n "$UNIT_INO" ] || fail unit
# Pre-review of this fix (low): UNIT_MINE is set before the link, so a signal that lands while a successful `ln` runs still
# leaves the halt free to remove this run's file; a failed link stays safe, because the inode comparison then fails (the
# temp name still holds UNIT_INO, so no other file can have it).
# Pre-review of the PR470-r2 fix (medium): just before the publish the name is proved free again in systemd itself
# (LoadState `not-found`, read with exit 0, and the launcher down); a unit another installation loaded or started since
# the pre-stop checks fails `installed`, and the halt never stops it.
load="$(timeout --kill-after=10 30 "$SYSTEMCTL" show -p LoadState --value devos-sandboxd 2>/dev/null)" || fail installed
[ "$load" = not-found ] && down || fail installed
UNIT_MINE=1
{ ln -T -- "$UNIT_TMP" "$UNIT"; } 2>/dev/null || fail installed
# Codex PR463-r2 (2), design note "An interim run loads nothing that names its build": no proof drop-in is written here.
# The unit's one `ExecStart` runs `current` (AT16v), the last proved build, never this one, so a dependency, timer or
# operator start of the loaded unit can run only what boot would run; the teardown then proves it stopped.
rundir_clear || fail installed
sc daemon-reload || fail daemon-reload
# Codex PR464-r3, design note "The unit paths are systemd's own answer": after the load, systemd's own view of the unit
# must be this run's file alone: its fragment is the staged unit, it merges no drop-in from anywhere (a `.d` directory,
# a prefix or `service.d` drop-in, an alias's drop-in), and it has no name but its own (no alias reaches it). Each read
# must exit 0 and answer exactly; anything else fails `unit-foreign`, which halts.
unit_own || fail unit-foreign
# Interim end of w3-b2a (decision recorded in M3.1, 12 Dec 2026): nothing is started yet (the proof start, read-backs and
# switch are w3-b2b's), so the staged unit is taken down again by the halt's own proved teardown. Only a proved teardown
# (stop proved after the last reload, every file gone, LoadState `not-found`) lets the run report it staged; otherwise
# the run fails `halt-unproven` (the build and tags are released either way: nothing could run from them).
# Pre-review of w3-b2a (medium): HALT stays 1 through the teardown, so a signal during it still halts (its `fail` runs
# the same proved teardown again, which is idempotent, and reports `interrupted`).
# Codex PR464-r1 (4): no signal is ignored or held here (design note "Cleanup is named before the step that makes it"): a
# signal during the normal teardown fails the run `interrupted` instead of letting it report `staged`. HALT is cleared only
# after a proved teardown; on an unproved one the signals are ignored first, then HALT is cleared and the run fails once.
if unstage; then HALT=0; else trap '' INT TERM HUP; HALT=0; fail halt-unproven; fi

# c2-b-ii-a-1b-i-s ends here (see the header): nothing is installed. Codex PR431-r1 (1): success is reported only once what
# this run staged is proved gone: this run's other two tags removed by one `rmi` that exits 0 (the build tag went before
# the stop; the empty client configuration in the staging directory still exists), then the staging directory removed;
# otherwise the run fails `cleanup` (and the EXIT trap tries again, best effort). The EXIT trap then has nothing left.
d 60 rmi "ghcr.io/devos/sandbox-agent:$BUILD" "ghcr.io/devos/sandbox-egress:$BUILD" >/dev/null 2>&1 || fail cleanup
BUILD=""
# Same design note (Codex PR442-r3): the last removal, like the EXIT trap's, runs with INT, TERM and HUP ignored (and so
# ignored in `rm` too), so no signal can leave half a build directory; from here the run only reports and exits 0.
trap '' INT TERM HUP
{ rm -rf "$STAGE"; } 2>/dev/null && [ ! -e "$STAGE" ] || fail cleanup
STAGE=""
# Codex PR444-r1: nothing that can block runs with the signals ignored while the install lock is held. The lock is released
# first (the run's work is done), and the success line is written by a time-limited external `printf` (as 1b-i-t had it,
# PR432-r2 (2)), so a full stdout pipe whose reader never reads cannot hold the run or the lock.
exec 9>&- || true
{ timeout --kill-after=1 5 printf '%s\n' "sandboxd-install-staged agent=${AGENT#*@} egress=${EGRESS#*@}"; } 2>/dev/null || true
exit 0
