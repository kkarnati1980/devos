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
# Until c2-b-ii-a-1b-i-w merges, the script stops there: it touches no systemd unit, no installed file and no `current`
# link, prints `sandboxd-install-staged agent=<digest> egress=<digest>` and exits 0, and its EXIT trap removes the build
# directory, the extraction container and this install's own tags (nothing ever ran from them).
# M3.1 w3-b2a5, design note "The interim run changes no systemd state" (after the review-round limits on #463, #464, #468
# and #470, each of which found one more way an interim stage-and-teardown meets systemd state it did not make): before it
# creates or builds anything, the run refuses a host with an installation it can see without a scan (`installed`: the unit file, wants
# link or runtime drop-in at their fixed paths, an entry at the socket path, or a RuntimeDirectory with any entry). It does so by filesystem
# reads alone: it makes no systemctl or busctl call at all (AT16s, unchanged from main), and it writes nothing under any unit
# path or /run. The manager's reads (`list-units`, `GetUnit`), the unit-path scan (w3-b2a6, "The unit-path scan belongs to
# the transaction it guards"), the stop, the unit, the load, the proof start and the halt all move to w3-b2b, as one locked
# transaction.
# M3.1 w3-b2b-1 (AT16w-1a-i-a, AT16w-1a), design note "Staging is the default run; installing is asked for by name": all of the above is
# the run with no argument. `--install` is the installing run: on a host with no installation it also asks the manager
# (before staging), then publishes, loads, proves the start, enables the unit and makes `current` (AT16w-1), and halts on
# any failure after the publish (see the transaction below). An upgrade over a previous install is w3-b2b-2's.
# Decision B: a /run that carries a default ACL, or a host without getfacl, is refused before anything is built.
# Every failure prints one fixed line `sandboxd-install-failed <reason>` on stderr and exits 1, quoting nothing from Docker,
# with one exception: a caller's SHELLOPTS, BASH_XTRACEFD or BASH_ENV that is still exported after the drop below ends the
# run with exit 1, no line and no child (design note "No child runs before the caller's settings are verified gone", M3.1).
# A caller's exported SHELLOPTS, BASH_XTRACEFD or BASH_ENV is dropped from the environment before any child runs (AT16v).
# Two more refusals of an unclean caller (M3.1 w3-b1, after the review-round limit on #458): any function the caller exports
# (`BASH_FUNC_<name>%%`) ends the run like a still-exported SHELLOPTS (exit 1, no line, no child), and any shell option that a
# clean `bash` run would not have (`$SHELLOPTS` other than the one clean string, a `$BASHOPTS` entry outside the allow-list,
# or GLOBIGNORE set) fails `setup` before any child runs. Nothing is reset: the run refuses and names `setup`.
# SANDBOXD_PREFIX, DOCKER and GETFACL exist only for the test (scripts/test/sandbox-install.test.mjs); the server never sets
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
# `_sbd_L_PID`, `_sbd_R_PID` and `_sbd_r_PID` are assigned by `coproc` inside `release`; this check only reads their
# attributes (Codex PR499-r3 low, ShellCheck SC2154).
# shellcheck disable=SC2154
{ case $- in *x*) : "${2147483647:?}" ;; esac; case "${CUR@a}${MODE@a}${s@a}${seen@a}${AGENT@a}${AGENT_CFG@a}${B@a}${BUILD@a}${DOCKER@a}${DOCKER_CONFIG@a}${DOCKER_HOST@a}${DROPIN@a}${EGRESS@a}${EGRESS_CFG@a}${ENVS@a}${EXTRACT@a}${FUNCNEST@a}${GETFACL@a}${IFS@a}${LC_ALL@a}${LOCK@a}${NODE_ALPINE@a}${NODE_SLIM@a}${OUT@a}${P@a}${POSIXLY_CORRECT@a}${RELFAIL@a}${REPO@a}${ROOT@a}${RUNDIR@a}${SELF_DIR@a}${SOCKET@a}${SRC@a}${STAGE@a}${UNIT@a}${WANTS@a}${_sbd_L@a}${_sbd_L_PID@a}${_sbd_R@a}${_sbd_R_PID@a}${_sbd_b@a}${_sbd_bo@a}${_sbd_c@a}${_sbd_env@a}${_sbd_err@a}${_sbd_f@a}${_sbd_g@a}${_sbd_k@a}${_sbd_l@a}${_sbd_o@a}${_sbd_q@a}${_sbd_r@a}${_sbd_r_PID@a}${_sbd_t@a}${_sbd_x@a}${acl@a}${c@a}${line@a}${n@a}${out@a}${pick@a}${probe@a}${r@a}${t@a}${v@a}${DDIR_MADE@a}${LOCKF@a}${LOCKF_MADE@a}${CUR_MADE@a}${WANTS_MADE@a}${WDIR_MADE@a}${DROPIN_TMP@a}${FIRST@a}${HALT@a}${HALTED@a}${INSTALLED@a}${NEWB@a}${OWNED@a}${PROC@a}${SOCK@a}${UNIT_INO@a}${UNIT_TMP@a}${WANT_EXEC@a}${a@a}${dp@a}${end@a}${execs@a}${f@a}${inv@a}${k@a}${nd@a}${nf@a}${nm@a}${nn@a}${pid@a}${until_s@a}${BUILD_GONE@a}${BX_OUT@a}${BX_RC@a}${_sbd_X@a}${_sbd_X_PID@a}${bad@a}${be@a}${bk@a}${bn@a}${bo@a}${bq@a}${bt@a}${BX_RAW@a}${bp@a}${br@a}${BXQ@a}${BXK@a}${BXP@a}${BXD@a}${bw@a}${PREV@a}${OLD@a}${CUR_TMP@a}${b@a}${RAN@a}${SWEEP_DOCKER@a}" in *r*) : "${2147483647:?}" ;; esac; case "$(</proc/self/cmdline)" in "") : "${2147483647:?}" ;; esac; _sbd_env=$(</proc/self/environ) || : "${2147483647:?}"; case "$_sbd_env" in *BASH_FUNC_*) : "${2147483647:?}" ;; esac; _sbd_env=; unset -v _sbd_env; } 2>/dev/null >/dev/null || : "${2147483647:?}"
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
fail() { trap '' INT TERM HUP; say "sandboxd-install-failed $1"; exit 1; }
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
# M3.1 w3-b2b-1, design note "Staging is the default run; installing is asked for by name": no argument is the staging run
# (AT16s and AT16s-i, unchanged); exactly `--install` is the installing run (AT16w-1a-i-a); anything else fails `setup`.
MODE=stage
case "$#:${1-}" in 0:) ;; 1:--install) MODE=install ;; *) fail setup ;; esac

# Base images, resolved in CI on 8 Dec 2026 (M3.1 build record, c2-b-ii-a): multi-arch index digests.
readonly NODE_SLIM='node:22-bookworm-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb'
readonly NODE_ALPINE='node:22-alpine@sha256:4e5e4d771c83a7427bf92fa7706b43a3bb0e0374ff2583319a4af2e46e05e694'

P="${SANDBOXD_PREFIX:-}"
DOCKER="${DOCKER:-docker}"
GETFACL="${GETFACL:-getfacl}"
PROC="$P/proc"
LOCKF="$P/root/.devos/sandboxd.lock"
# Pre-review of the #442 replacement (nit 5): a killed `dirname` must not turn the repository into `/`; every command
# substitution here is checked by the installer itself (a substitution's subshell does not inherit the failing trap).
SELF_DIR="$(dirname "${BASH_SOURCE[0]}")" || fail setup
REPO="$(cd "$SELF_DIR/../.." && pwd)" || fail setup
[[ "$REPO" == /* ]] || fail setup
ROOT="$P/root/.devos/sandbox"
# Pre-review 1 (low): the lock lives in root's own directory, never in the world-writable /run/lock.
LOCK="$P/root/.devos/sandboxd-install.lock"
# M3.1 w3-b2a5: the launcher's socket and RuntimeDirectory, its unit, the unit's wants link and the runtime proof drop-in
# (w3-b2b writes the unit and the drop-in; this run only refuses a host that has any of them).
SOCKET="$P/run/devos-sandbox/sandbox.sock"
RUNDIR="$P/run/devos-sandbox"
UNIT="$P/etc/systemd/system/devos-sandboxd.service"
WANTS="$P/etc/systemd/system/multi-user.target.wants/devos-sandboxd.service"
DROPIN="$P/run/systemd/system/devos-sandboxd.service.d/50-devos-install.conf"
CUR="$ROOT/current"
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
# Design note "The unit-path scan belongs to the transaction it guards" (w3-b2a6, after the review-round limit on #473):
# the walk of every unit path for an entry or link named for the launcher (`unit_free`, `hop`, the manager's `UnitPath`
# read) is not run here. This run writes nothing under any unit path or /run and makes no state-changing systemd call, so
# installed files are left untouched by construction, and a scan made here would prove nothing for w3-b2b, which must scan
# again inside its lock right before it acts. The scan, its cases and the PR473-r3 findings move to w3-b2b. Design note
# "The interim run asks systemd nothing" (w3-b2a6 round 3): the manager's reads (`list-units` by pattern, `GetUnit` by
# name) go too, with their cases, so AT16s keeps main's "makes no systemctl call" unchanged; w3-b2b asks the manager
# inside its own lock, where the answer is used. What stays are the fixed-path refusals below.
# Codex PR468-r3 (1): a real directory at the RuntimeDirectory's path that holds any entry is an existing installation's
# (systemd would remove it with the unit's stop). Absent, or a real directory with no entry, passes; a link or a
# non-directory there fails (nothing an interim run can prove is its own). A search that fails or times out is not proof.
rundir_clear() {
  local r
  { [ ! -e "$RUNDIR" ] && [ ! -L "$RUNDIR" ]; } && return 0
  { [ -d "$RUNDIR" ] && [ ! -L "$RUNDIR" ]; } || return 1
  # Codex PR473-r1 (low): a fixed byte per entry, so an entry whose name is only line feeds still counts.
  r="$(timeout --kill-after=10 30 find -H "$RUNDIR" -mindepth 1 -maxdepth 1 -printf x -quit 2>/dev/null)" || return 1
  [ -z "$r" ]
}
# M3.1 w3-b2b-1, the installing run (`--install`, AT16w-1a-i-a, AT16w-1a): a first install on a host with no installation. Threat model
# (design note "The installer's threat model is written down", M3.1): root on the DevOS host under the install lock; it
# does not defend against another root process changing units, /run or /root/.devos while the lock is held. Every
# systemctl and busctl call is time-limited, and every read is judged by its own status before it is compared.
sc() { bx 120 systemctl "$@"; }
# Codex PR481-r1 (4): the installing run's own filesystem commands are time-limited too (the threat model's "every external
# call time-limited"), so a stalled filesystem cannot hold the install lock, or a halt with the signals ignored, for ever.
fsx() { bx 30 "$@"; }
# Codex PR484-r1 (2): the staging steps the installing run shares with the default run are time-limited in the installing
# run too (the threat model's "every external call time-limited"); the default run keeps AT16s's calls unchanged.
ix() { if [ "$MODE" = install ]; then timeout --kill-after=5 30 "$@"; else "$@"; fi; }
# Design note "No step of the transaction or the halt waits for end-of-file on a pipe a killed child can hold" (Codex
# PR501-r1, M3.1): `timeout`'s KILL ends a child only once the kernel lets it go, so a `stat` (or any command) left in
# uninterruptible I/O keeps its stdout open, and a `$(...)` that reads it, or a bash `wait` on `timeout` (which waits for
# that child), never returns. `bx <n> [-e] <command...>` is the only way the transaction and the halt run an external
# command: it runs `timeout -s KILL -k 1 <n> <command>` in the coproc `_sbd_X` (which first closes fds 8 and 9, the install
# lock, and the trap's stderr fd, so a stuck child holds nothing of the run's; then waits for `go`, as every coproc of the
# release does, so a reap before the dups changes nothing), with stdin /dev/null and stderr /dev/null (`-e`: stderr is the
# output and stdout /dev/null), followed by its status line `e<n>`. Design note "A captured stderr is the command's, never
# `timeout`'s" (CI on ubuntu-26.04, #501 `1291d92c`): with `-e` only the command's own stderr reaches the pipe (an `sh -c`
# that `exec`s it with `2>&1 >/dev/null`); `timeout` itself keeps the plain form's layout (stderr /dev/null), which 26.04
# bounds correctly, and nothing it prints joins an exact-form read. The plain form runs its command the same way (an `sh -c`
# that `exec`s it), because CI on 26.04 (`771c40e8`) proves only that shape for the real file commands of the publish. This shell reads it with one builtin
# `read -d '' -t <n+5>`: only end-of-file with the status line last proves the result; a read that times out, or a
# coproc whose ends were already gone, is status 255 with no output. `BX_OUT` holds the output with its trailing newlines
# removed (as `$(...)` would), `BX_RAW` the exact output (pre-review low: reads that must match a form byte
# for byte use it), `BX_RC` and the return status are the command's own. A stuck child is left to init.
# Design note "A bx child inherits no fd above 2" (CI on #501 `2159d40b`, STAT_HOLD): the first line's group redirection
# `{_sbd_err}>&2` leaves its own fd (10) open in the shell after the group, without close-on-exec, so closing fds 8, 9 and
# `_sbd_err` was not enough: a child left holding its stdout also held a copy of the caller's stderr, and a caller waiting
# for that stream to close waited for the child. The coproc `_sbd_X` therefore lists its own `/proc/self/fd` (the same
# listing the release coproc `_sbd_r` uses) and closes every fd above 2 before it waits for `go`; the command gets the
# pipe, /dev/null and nothing else.
# Design note "A coproc starts its command only on a `go` sent while the reader still waits" (Codex PR501-r2 (1)): the
# coproc prints `r` once its fds are closed, and this shell sends `go` only after it has read that `r` within 10 s; with no
# `r` in time it sends nothing and returns 255, so a coproc that stalled before `r` never finds a buffered `go` and never
# starts its command after the halt or the release (it exits on end-of-file, or waits with nothing of the run's). A `go`
# is therefore only ever sent while this shell's bounded read of the result is about to start. bx's whole bound is
# 10 s for `r`, then <n>+5 s for the result.
# Design note "The command's timer runs before `go`, and an unreadable listing starts nothing" (Codex PR503-r1; it
# supersedes the order in the notes above): the coproc starts `timeout -s KILL -k 1 <n>` first, and its child `sh` prints
# `r`, waits for `go` and only then `exec`s the command, as the release's removal does. So a stalled exec of `timeout`
# gives no `r` and gets no `go`, and whatever stalls after `go` is inside a timer that already runs and ends before this
# shell's <n>+5 s read: no command can begin after its step was reported. <n> now includes the moment between `r` and `go`.
# The coproc also proves its fd listing: without fds 0, 1 and 2 in it (the glob did not expand), it exits before `r`.
# Design note "The halt starts only after the last started command is proved ended" (Codex PR501-r3 (1)): a `go` makes a
# command run that this shell then only reads about, and a signal's trap (`fail interrupted`, then the EXIT trap's halt)
# can run in the middle of that read. So, right before `go`, bx records its in-flight read in the globals BXQ (read fd),
# BXK (write fd), BXP (coproc pid) and BXD (deadline in SECONDS: the read's bound plus 1 s), and clears them only after the
# result is proved (end-of-file with the status line last). `bx_settle`, the halt's first step, finishes a recorded read
# within what is left of that bound; while a record stays unproved, bx starts nothing (it returns 255), so at most one
# command of the run is ever in flight, and the halt is `halt-unproven` without touching the host.
BXQ=""
BXK=""
BXP=""
BXD=0
bx() {
  local bn="$1" be="" bq="" bk="" bo="" bp="" br="" bt
  shift
  [ -z "$BXQ" ] || return 255
  if [ "$1" = -e ]; then be='2>&1 >/dev/null'; shift; fi
  bt=$((bn + 5))
  BX_OUT=""
  BX_RAW=""
  BX_RC=255
  {
    coproc _sbd_X {
      exec 8>&- 9>&-
      if [ -n "${_sbd_err-}" ]; then exec {_sbd_err}>&-; fi
      _sbd_c=""
      _sbd_k=""
      for _sbd_f in /proc/self/fd/*; do
        _sbd_f="${_sbd_f##*/}"
        case "$_sbd_f" in 0 | 1 | 2) _sbd_k="$_sbd_k$_sbd_f" ;; "" | *[!0-9]*) ;; *) _sbd_c="$_sbd_c $_sbd_f>&-" ;; esac
      done
      [ "$_sbd_k" = 012 ] || exit 0
      eval "exec 8>&- 9>&-$_sbd_c"
      timeout -s KILL -k 1 "$bn" sh -c 'printf "r\n"; IFS= read -r _sbd_g || exit 1; [ "$_sbd_g" = go ] || exit 1; exec "$@" </dev/null '"$be" sh "$@" 2>/dev/null
      printf '\ne%d\n' "$?"
    }
    bp="${_sbd_X_PID-}"
    if [ -n "${_sbd_X[0]-}" ] && [ -n "${_sbd_X[1]-}" ] && exec {bq}<&"${_sbd_X[0]-}" && exec {bk}>&"${_sbd_X[1]-}"; then
      if IFS= read -r -t 10 -u "$bq" br && [ "$br" = r ]; then
        BXQ="$bq" BXK="$bk" BXP="$bp" BXD=$((SECONDS + bt + 1))
        printf 'go\n' >&"$bk"
        IFS= read -r -d '' -t "$bt" -u "$bq" bo; [ "$?" = 1 ] || bo=""
      fi
    fi
  } 2>/dev/null
  case "$bo" in *$'\n'e[0-9]$'\n' | *$'\n'e[0-9][0-9]$'\n' | *$'\n'e[0-9][0-9][0-9]$'\n') ;; *)
    # A `go` was sent and its result is not proved: the record and both fds stay for `bx_settle`.
    [ -n "$BXQ" ] && return 255
    { [ -z "$bk" ] || exec {bk}>&-; [ -z "$bq" ] || exec {bq}<&-; } 2>/dev/null
    return 255 ;; esac
  # The result is proved, so the record goes first: a signal between the two lines must not find it naming a closed fd.
  BXQ="" BXK="" BXP="" BXD=0
  { exec {bk}>&- {bq}<&-; } 2>/dev/null
  # Design note "A coproc is reaped before the next one starts" (CI on ubuntu-26.04, #501 `771c40e8`/`b182e999`): end-of-file
  # with the status line last means the coproc wrote its last byte and closed its end, so it has exited; waiting for that
  # pid returns at once and the next `coproc _sbd_X` never starts while this one exists. Never waited after a 255; a read
  # that stops at a NUL (status 0, not end-of-file) proves nothing and is a 255, so the wait always follows a true end-of-file.
  [ -z "$bp" ] || wait "$bp" 2>/dev/null
  bo="${bo%$'\n'}"
  BX_RC="${bo##*$'\n'e}"
  bo="${bo%$'\n'e*}"
  BX_RAW="$bo"
  BX_OUT="${bo%"${bo##*[!$'\n']}"}"
  return "$BX_RC"
}
# The halt's first step (same design note): a recorded read is finished here. The write end is closed first, so a command's `sh`
# that never got its `go` reads end-of-file and exits without starting anything; then this shell reads the coproc's
# output to end-of-file within what is left of the recorded bound (at least 1 s). End-of-file proves that the coproc and
# every child holding its output pipe (the command itself) have ended; a read that times out proves nothing, and the
# record stays, so `bx` starts nothing more and the halt is unproven. Only builtins run here.
bx_settle() {
  local bo bw
  [ -n "$BXQ" ] || return 0
  # Pre-review low: `read -u` on a closed fd also returns 1, so the recorded fd must be open for 1 to mean end-of-file.
  [ -e "/proc/self/fd/$BXQ" ] || return 1
  {
    if [ -n "$BXK" ]; then exec {BXK}>&-; fi
    BXK=""
    if [ -n "${_sbd_X[1]-}" ]; then bw="${_sbd_X[1]}"; exec {bw}>&-; fi
    while :; do
      bw=$((BXD - SECONDS))
      [ "$bw" -ge 1 ] || bw=1
      IFS= read -r -d '' -t "$bw" -u "$BXQ" bo
      case "$?" in
        0) [ "$SECONDS" -lt "$BXD" ] || return 1 ;;
        1) break ;;
        *) return 1 ;;
      esac
    done
    exec {BXQ}<&-
    # Design note "A coproc is reaped before the next one starts": end-of-file proved it has exited, so this returns at once.
    if [ -n "$BXP" ]; then wait "$BXP"; fi
  } 2>/dev/null
  BXQ="" BXP="" BXD=0
}
loaded_none() {
  bx 30 systemctl list-units --all --plain --no-legend --no-pager --full 'devos-sandboxd*' || return 1
  [ -z "$BX_RAW" ]
}
held_none() {
  local t
  for t in "$@"; do
    bx 30 -e env -u DBUS_SYSTEM_BUS_ADDRESS busctl --system call org.freedesktop.systemd1 /org/freedesktop/systemd1 org.freedesktop.systemd1.Manager GetUnit s "devos-sandboxd.$t"
    [ "$BX_RC:$BX_RAW" = "1:Call failed: Unit devos-sandboxd.$t not loaded."$'\n' ] || return 1
  done
}
# Design note "The halt proves the refusal's state again, by reads, not by command results" (w3-b2b-1a-ii, Codex PR484-r3):
# the installing run's refusal is one predicate, read before staging and read again as the halt's proof. Every fixed path
# absent (the drop-in directory only never a link), systemd's own unit directories real, and the manager holding nothing.
# Design note "No fixed path the run or its proof start touches may be a link" (Codex PR501-r3 (2)): the launcher lock
# file, which the proof start's `flock` opens (and creates when absent), is never a link, dangling or not; the unit, wants,
# drop-in, socket and RuntimeDirectory paths already are never links. Being part of `fresh`, this is refused (`installed`)
# before anything is staged, and re-read by the halt's `halted` proof.
fresh() {
  [ ! -e "$UNIT" ] && [ ! -L "$UNIT" ] && [ ! -e "$WANTS" ] && [ ! -L "$WANTS" ] && [ ! -e "$DROPIN" ] && [ ! -L "$DROPIN" ] \
    && [ ! -e "$SOCKET" ] && [ ! -L "$SOCKET" ] && cur_kept && [ ! -e "$RUNDIR" ] && [ ! -L "$RUNDIR" ] \
    && [ -d "${UNIT%/*}" ] && [ ! -L "${UNIT%/*}" ] && [ -d "${DROPIN%/*/*}" ] && [ ! -L "${DROPIN%/*/*}" ] && [ ! -L "${DROPIN%/*}" ] \
    && [ ! -L "$LOCKF" ] && loaded_none && held_none service socket timer path
}
# AT16b (design note "The halt asks whether the name can still load", Codex PR503-r2): whether no unit file of the launcher's
# name is left in any of the manager's own paths. `held_none` says only that none is in memory: a unit in another path (a
# package's, which the run's unit in /etc hid) is not held once ours is gone, and would still start. Only the halt reads
# this: the question makes the manager load the name, which the refusal before staging must not do (AT16w-1a-i-a).
name_free() {
  bx 30 systemctl show -p LoadState --value devos-sandboxd.service || return 1
  [ "$BX_RAW" = $'not-found\n' ]
}
gone() { [ -z "$1" ] || { [ ! -e "$1" ] && [ ! -L "$1" ]; }; }
# w3-b2b-2 (AT16w-2): with no previous install (PREV empty) `current` is absent; with one it still names that build.
cur_kept() { if [ -n "$PREV" ]; then points "$CUR" "$PREV"; else gone "$CUR"; fi; }
down() {
  bx 30 systemctl is-active devos-sandboxd.service
  case "$BX_RC:$BX_RAW" in $'3:inactive\n' | $'3:failed\n' | $'4:inactive\n' | $'4:failed\n') return 0 ;; *) return 1 ;; esac
}
ours() {
  { [ -f "$UNIT" ] && [ ! -L "$UNIT" ] && [ -n "$UNIT_INO" ]; } || return 1
  fsx stat -c %i -- "$UNIT" || return 1
  [ "$BX_OUT" = "$UNIT_INO" ]
}
# AT16w-1: whether $1 is a link whose text is exactly $2 (BX_RAW keeps every byte, a trailing newline of the name included).
points() { fsx readlink -- "$1" && [ "$BX_RAW" = "$2"$'\n' ]; }
# M3.1 w3-b2b-2 (AT16w-2), design note "An upgrade is the old install's removal, then a first install": whether this host
# holds an installation this installer made, by reads alone. `current` is the record: an install makes it last, after its
# proof, so it names `builds/<a build id of this script's form>`, a real directory that holds the launcher. With it, either
# - nothing else is there (`fresh`, with `current` kept): what a halted upgrade leaves; or
# - the unit is a regular file at its one path, the manager's unit of that name is that file with no drop-in and no other
#   name (`unit_own`), the wants link is absent or points at it, no socket, timer or path unit has the launcher's name, and
#   no other unit would keep the name in the manager once the launcher is gone (`alone`).
# Anything else is not an install to upgrade, and the refusal below judges it as before. Sets PREV (what `current` names),
# OLD (1: a unit to stop and remove) and UNIT_INO (that unit's file); on a refusal all three are cleared.
prior() {
  PREV="" OLD=0 UNIT_INO=""
  prior_reads || { PREV="" OLD=0 UNIT_INO=""; return 1; }
}
prior_reads() {
  local t b
  [ -L "$CUR" ] || return 1
  fsx readlink -- "$CUR" || return 1
  t="${BX_RAW%$'\n'}"
  [[ "$t" =~ ^builds/i-[0-9]{14}-[0-9a-f]{8}$ ]] && [ "$BX_RAW" = "$t"$'\n' ] || return 1
  b="$ROOT/$t"
  [ -d "${b%/*}" ] && [ ! -L "${b%/*}" ] && [ -d "$b" ] && [ ! -L "$b" ] \
    && [ -f "$b/node" ] && [ -f "$b/app/dist/sandboxd-main.js" ] && [ -f "$b/catalogue.json" ] || return 1
  PREV="$t"
  if [ ! -e "$UNIT" ] && [ ! -L "$UNIT" ]; then fresh; return; fi
  [ -f "$UNIT" ] && [ ! -L "$UNIT" ] && [ ! -L "${UNIT%/*}" ] && gone "$DROPIN" && [ -d "${DROPIN%/*/*}" ] \
    && [ ! -L "${DROPIN%/*/*}" ] && [ ! -L "${DROPIN%/*}" ] && [ ! -L "$LOCKF" ] && [ ! -L "${WANTS%/*}" ] || return 1
  gone "$WANTS" || points "$WANTS" "${UNIT#"$P"}" || return 1
  fsx stat -c %i -- "$UNIT" || return 1
  UNIT_INO="$BX_OUT" OLD=1
  alone && held_none socket timer path && unit_own ""
}
# Pre-review of w3-b2b-2 (medium 2): a host that could never read free after the stop is refused while its launcher still
# runs. The manager lists no unit by the launcher's pattern but the launcher itself (none, when it is stopped and not
# loaded), and no unit requires, wants, binds, triggers or upholds it, or starts it on failure, but the target its own link names.
alone() {
  local line seen=" " n=0
  bx 30 systemctl list-units --all --plain --no-legend --no-pager --full 'devos-sandboxd*' || return 1
  case "$BX_OUT" in "") ;; *$'\n'*) return 1 ;; "devos-sandboxd.service "*) ;; *) return 1 ;; esac
  bx 30 systemctl show -p RequiredBy -p RequisiteOf -p WantedBy -p BoundBy -p ConsistsOf -p TriggeredBy -p UpheldBy -p OnFailureOf devos-sandboxd.service || return 1
  while IFS= read -r line; do
    case "$line" in "RequiredBy=" | "RequisiteOf=" | "WantedBy=" | "WantedBy=multi-user.target" | "BoundBy=" | "ConsistsOf=" | "TriggeredBy=" | "UpheldBy=" | "OnFailureOf=") ;; *) return 1 ;; esac
    case "$seen" in *" ${line%%=*} "*) return 1 ;; esac
    seen="$seen${line%%=*} " n=$((n + 1))
  done <<<"$BX_OUT"
  # Each of the eight exactly once: an answer that leaves one out proves nothing about it (Codex PR506-r2, low).
  [ "$n" = 8 ]
}
unit_own() {
  local out line f="" dp="" nm="" nf=0 nd=0 nn=0
  bx 30 systemctl show -p FragmentPath -p DropInPaths -p Names devos-sandboxd.service || return 1
  out="$BX_OUT"
  while IFS= read -r line; do
    case "$line" in
      "FragmentPath="*) f="${line#*=}"; nf=$((nf + 1)) ;;
      "DropInPaths="*) dp="${line#*=}"; nd=$((nd + 1)) ;;
      "Names="*) nm="${line#*=}"; nn=$((nn + 1)) ;;
      *) return 1 ;;
    esac
  done <<<"$out"
  [ "$nf:$nd:$nn" = 1:1:1 ] && [ "$f" = "${UNIT#"$P"}" ] && [ "$dp" = "$1" ] && [ "$nm" = devos-sandboxd.service ] && ours
}
live() {
  local out k v a="" s="" pid="" inv=""
  bx 30 systemctl show -p ActiveState -p SubState -p MainPID -p InvocationID devos-sandboxd.service || return 1
  out="$BX_OUT"
  while IFS='=' read -r k v; do
    case "$k" in ActiveState) a="$v" ;; SubState) s="$v" ;; MainPID) pid="$v" ;; InvocationID) inv="$v" ;; esac
  done <<<"$out"
  [ "$a" = active ] && [ "$s" = running ] && [[ "$pid" =~ ^[1-9][0-9]{0,9}$ ]] && [[ "$inv" =~ ^[0-9a-f]{32}$ ]] || return 1
  BX_OUT="$pid $inv"
}
same() { live && [ "$BX_OUT" = "$FIRST" ]; }
answers() {
  bx 30 env SOCK="$SOCKET" "$STAGE/node" --input-type=module -e '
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
  '
}
own() {
  local pid="${FIRST%% *}"
  fsx readlink -- "$PROC/$pid/exe" || return 1
  [ "$BX_RAW" = "$NEWB/node"$'\n' ] || return 1
  bx 10 sh -c 'printf "%s\0%s\0" "$1/node" "$1/app/dist/sandboxd-main.js" | cmp -s - "$2"' sh "$NEWB" "$PROC/$pid/cmdline"
}
# The steps that take down a unit of the run's: both are the halt's, and `drop_own` is also (w3-b2b-2) the upgrade's for the
# previous install, whose unit `prior` proved ours. No step's status is judged here; the caller proves the result by reads
# (`down`, `fresh`). They are two functions, because the upgrade sends its own `stop` and proves the unit down before its file
# goes: the file is what proves the unit ours, so a halt after a failed stop can still send its own (pre-review of w3-b2b-2, medium 1).
stop_own() {
  # Codex PR481-r2 (1), design note "The halt stops its own unit even when it reads down": a unit proved ours is always
  # sent `stop` (a queued start job is cancelled only so); a unit not proved ours is never sent one.
  if [ "$OWNED" = 1 ] && ours; then sc stop devos-sandboxd.service; fi
  # Codex PR484-r3 (1): `reset-failed` is best effort. systemd may already have collected the stopped unit (NoSuchUnit);
  # either way `held_none` in the proof below reads whether the manager still holds it.
  if [ "$OWNED" = 1 ] && down; then sc reset-failed devos-sandboxd.service; fi
  return 0
}
drop_own() {
  # Codex PR481-r1 (1): no `disable` (it removes every link of the unit's name, an operator's included). AT16w-1: the wants
  # link at the one path the refusal read empty is removed only when the run recorded it before `enable`, and only while it
  # points at the unit; its directory only when the run recorded that absent too, and only empty.
  if [ "$WANTS_MADE" = 1 ] && points "$WANTS" "${UNIT#"$P"}"; then fsx rm -f -- "$WANTS"; fi
  ours && fsx rm -f -- "$UNIT"
  return 0
}
# M3.1 c2-b-ii-a-1b-ii (AT16x), design note "A launcher this install stopped has its runs reaped by this install" (Codex
# PR428-r2 (1), r3 (2)): a stopped launcher's sandboxes run on in Docker with no wall-clock limit, and after a halt no next
# launcher starts to reap them. So a proved halt runs the restart sweep of the build this run staged: every container and
# network with the run label, whatever its age, each Docker call with its own limit. Passes only when nothing failed.
# One `bx` call, so it is bounded as a whole, holds none of the run's descriptors and is in a
# process group of its own (node itself ignores no signal: one sent to it ends the sweep, which is then `unswept`). `index.js` does not
# export the sweep, so the two modules are named.
sweep_runs() {
  bx 600 env SWEEP_DOCKER="$DOCKER" "$STAGE/node" --input-type=module -e '
    const { restartSweep } = await import(process.argv[1] + "/launcher.js");
    const { dockerCli, SWEEP_LISTING_OUTPUT } = await import(process.argv[1] + "/host.js");
    const bin = process.env.SWEEP_DOCKER;
    const r = await restartSweep({ docker: dockerCli(bin), sweepDocker: dockerCli(bin, SWEEP_LISTING_OUTPUT), log: () => {} });
    process.exit(r.failed === 0 ? 0 : 1);
  ' "$STAGE/app/dist"
}
# M3.1 w3-c (AT16o), design note "Old builds go only after a good install, by this installer's own names": whether `$1` is a
# build id of this script's form that is neither the build just installed nor the one it replaced.
is_old() { [[ "$1" =~ ^i-[0-9]{14}-[0-9a-f]{8}$ ]] && [ "$1" != "${NEWB##*/}" ] && [ "builds/$1" != "$PREV" ]; }
# Removes what older builds, and runs that a SIGKILL or a power cut ended, left behind: their extraction containers, image
# tags, build directories and temp names. Called once the install stands, with the install lock still held, so no other run
# owns any of it. Each name must be a fixed prefix and an old build id in full; anything else is left alone. Every step is a
# `bx` call and none starts after 120 s, so the lock is held for a bounded time. A step that fails never stops the next and
# never fails the install: it returns 1, and the next good install tries again. The one exception is a step not proved ended
# (a child the KILL could not end): `bx` then starts nothing more, so the rest is left too. Tags are removed without `-f`, so an image
# a container still uses is kept.
sweep_old() {
  local n t bad=0 end=$((SECONDS + 120))
  bx 70 "$DOCKER" ps -a --format '{{.Names}}' || { bad=1; BX_OUT=""; }
  for n in $BX_OUT; do
    case "$n" in devos-sandboxd-extract-*) ;; *) continue ;; esac
    is_old "${n#devos-sandboxd-extract-}" || continue
    { [ "$SECONDS" -lt "$end" ] && bx 70 "$DOCKER" rm -f "$n"; } || bad=1
  done
  { [ "$SECONDS" -lt "$end" ] && bx 70 "$DOCKER" image ls --format '{{.Repository}}:{{.Tag}}'; } || { bad=1; BX_OUT=""; }
  for n in $BX_OUT; do
    case "${n%:*}" in devos-sandboxd-build | ghcr.io/devos/sandbox-agent | ghcr.io/devos/sandbox-egress) ;; *) continue ;; esac
    is_old "${n##*:}" || continue
    { [ "$SECONDS" -lt "$end" ] && bx 70 "$DOCKER" rmi "$n"; } || bad=1
  done
  for n in "$ROOT"/builds/i-*; do
    is_old "${n##*/}" && [ -d "$n" ] && [ ! -L "$n" ] || continue
    { [ "$SECONDS" -lt "$end" ] && fsx rm -rf -- "$n" && [ ! -e "$n" ]; } || bad=1
  done
  for n in "$CUR".i-*.tmp "$UNIT".i-*.tmp "$DROPIN".i-*.tmp; do
    t="${n%.tmp}"
    is_old "${t##*.}" && { [ -f "$n" ] || [ -L "$n" ]; } || continue
    { [ "$SECONDS" -lt "$end" ] && fsx rm -f -- "$n" && [ ! -e "$n" ] && [ ! -L "$n" ]; } || bad=1
  done
  return "$bad"
}
# The halt (design note "The halt proves the refusal's state again, by reads, not by command results"):
# it stops only a unit proved ours and removes only what this run made; a command's exit status decides only whether to
# try a step, never whether the halt is proved. It is `halted` only when, after a reload that succeeded, the unit reads
# down, the installing run's refusal (`fresh`) passes again, every path the run recorded as made is gone and no unit file
# of the launcher's name is left for the manager to load (`name_free`); otherwise
# `halt-unproven`, and the build and its tags are kept (a unit may still name them).
halt() {
  trap '' INT TERM HUP
  HALT=0
  set +e
  # Codex PR501-r3 (1): nothing of the halt runs, and no path is read, before the last started command is proved ended.
  if ! bx_settle; then say "sandboxd-install-halt-unproven"; return 0; fi
  stop_own
  drop_own
  if [ "$WDIR_MADE" = 1 ] && [ -d "${WANTS%/*}" ] && [ ! -L "${WANTS%/*}" ]; then fsx rmdir -- "${WANTS%/*}"; fi
  fsx rm -f -- "$DROPIN" ${UNIT_TMP:+"$UNIT_TMP"} ${DROPIN_TMP:+"$DROPIN_TMP"}
  if [ "$DDIR_MADE" = 1 ] && [ -d "${DROPIN%/*}" ] && [ ! -L "${DROPIN%/*}" ]; then fsx rmdir -- "${DROPIN%/*}"; fi
  # AT16w-1: `current` only when recorded, and only while it points at this run's build; another's keeps `fresh` unproved.
  # AT16w-2: over a previous install it is put back, by rename, to the build it named; that build is not started (AT16b).
  if [ "$CUR_MADE" = 1 ] && points "$CUR" "builds/$BUILD"; then
    if [ -z "$PREV" ]; then fsx rm -f -- "$CUR"; else fsx ln -sfT -- "$PREV" "$CUR_TMP" && fsx mv -fT -- "$CUR_TMP" "$CUR"; fi
  fi
  if [ -n "$CUR_TMP" ]; then fsx rm -f -- "$CUR_TMP"; fi
  # Codex PR484-r3 (2): the launcher lock file the proof start made (recorded before the start) is removed only once the
  # unit reads down, so a launcher still holding it never loses it.
  if [ "$LOCKF_MADE" = 1 ] && down && [ -f "$LOCKF" ] && [ ! -L "$LOCKF" ]; then fsx rm -f -- "$LOCKF"; fi
  # Codex PR481-r2 (2): without a reload that succeeded, the manager's answers may predate the removals.
  # Codex PR503-r2, AT16b: `name_free` is read last, after `fresh`'s reads of what the manager holds, because it makes the
  # manager look the name up again.
  if sc daemon-reload && down && fresh && gone "$UNIT_TMP" && gone "$DROPIN_TMP" && gone "$CUR_TMP" \
     && { [ "$DDIR_MADE" != 1 ] || gone "${DROPIN%/*}"; } && { [ "$LOCKF_MADE" != 1 ] || gone "$LOCKF"; } \
     && { [ "$WDIR_MADE" != 1 ] || gone "${WANTS%/*}"; } \
     && name_free && [ -z "$BXQ" ]; then
    INSTALLED=0
    HALTED=1
    say "sandboxd-install-halted"
    # AT16x: only after the proof (a launcher that may still run owns its runs), and only when one may have run.
    if [ "$RAN" = 1 ]; then sweep_runs || say "sandboxd-install-unswept"; fi
  else
    say "sandboxd-install-halt-unproven"
  fi
}
HALT=0
HALTED=0
DDIR_MADE=0
LOCKF_MADE=0
WANTS_MADE=0
WDIR_MADE=0
CUR_MADE=0
CUR_TMP=""
PREV=""
OLD=0
RAN=0
BUILD_GONE=0
INSTALLED=0
OWNED=0
UNIT_INO=""
UNIT_TMP=""
DROPIN_TMP=""
FIRST=""
NEWB=""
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
# Codex PR484-r1 (2), pre-review of its fix: `realpath` goes through `ix` too (time-limited in the installing run).
real_is() { local r; r="$(ix realpath -e "$1" 2>/dev/null && printf x)" || return 1; [ "$r" = "$2"$'\n'x ]; }
real_is "$ROOT" "$ROOT" || fail setup
# Pre-review of the PR440-r1 fix (low): the lock is never opened through a link, and opening it truncates nothing.
[ ! -L "$LOCK" ] || fail setup
{ exec 9>>"$LOCK"; } 2>/dev/null || fail setup
flock -n 9 || fail locked
# Codex PR426-r1 (2): decision B needs getfacl; a host without it is refused before anything is created or probed.
command -v "$GETFACL" >/dev/null 2>&1 || fail getfacl-missing

# M3.1 w3-b2a5, design note "The interim run changes no systemd state" (Codex PR463-r1 (1), PR463-r2 (3), PR468-r2 (1),
# PR468-r3 (1), kept as reads): until w3-b2b brings the stop, the load, the proof start and the put-back as one locked
# transaction, a host with any installation is refused before the run reports staged: a unit file, wants link or runtime
# drop-in (a link included), an entry at the socket path and a RuntimeDirectory with any entry all fail `installed`,
# with nothing stopped, removed or written (AT16s: installed files are left untouched). These are filesystem reads; the run
# makes no systemctl or busctl call. The manager's reads and the scan of every unit path are w3-b2b's (w3-b2a6 notes above).
# Codex PR476-r3 (medium), design note "A refusal comes before anything is staged" (w3-b2a7): the refusal runs right after
# the lock and the getfacl check, before the build directory, any Docker call or any tag exists, so a refused run has
# nothing of its own to release and cannot leave a tag or a staged build behind whatever Docker answers.
# w3-b2b-2 (AT16w-2): the installing run first asks whether this is an install it can upgrade; the staging run never does.
if [ "$MODE" = install ]; then
  prior || true
fi
[ -n "$PREV" ] || { [ ! -e "$UNIT" ] && [ ! -L "$UNIT" ] && [ ! -e "$WANTS" ] && [ ! -L "$WANTS" ] && [ ! -e "$DROPIN" ] && [ ! -L "$DROPIN" ] \
  && [ ! -e "$SOCKET" ] && [ ! -L "$SOCKET" ] && rundir_clear; } || fail installed
# The installing run (AT16w-1a-i-a) also refuses, before anything is staged, a `current` link left by an earlier install and
# any unit of the launcher's name the manager holds (`list-units --all` by pattern loads nothing; `GetUnit` resolves every
# name a loaded unit holds, aliases included, and loads nothing; only systemd's NoSuchUnit answer passes).
# w3-b2b-1a, design note "The installing run names everything before it makes it" (b), Codex PR481-r3 (2): the installing
# run also requires the RuntimeDirectory itself to be absent, not merely empty, so whatever systemd removes when it stops the
# unit is a directory this run's own start made.
if [ "$MODE" = install ]; then
  # Codex PR484-r2 (1): systemd's own unit directories `etc/systemd/system` and `run/systemd/system` must already exist (they
  # always do on a host booted with systemd), so the only directory the run may make is the drop-in's, which it records.
  # Codex PR484-r1 (3): the directories the unit and the proof drop-in are written into are never links (systemd follows a
  # linked drop-in directory, so a link would load the proof drop-in into another unit's configuration).
  [ -n "$PREV" ] || fresh || fail installed
fi

# Staging is this install's own build directory under `$ROOT/builds` (c2-b-ii-a-1b-i-v); made after the lock (a second
# install never removes the first one's staging).
# w3-b2b-1a-i-b (AT16w-1a-i-b), design note "The trap shell makes no unbounded step and signals no process by number"
# (M3.1, after the review-round limit on #492; it replaces the FIFO and the /proc polling of "The trap shell never blocks on
# the removal" and "... `rm` is judged only once it is reaped"; extended by the PR495-r1 note below). The installing run's
# build directory is released by one `rm`, run as `timeout -s KILL 60 env --ignore-signal=INT,TERM,HUP rm -rf -- "$STAGE"`,
# then proved by an absence check bounded on its own (`timeout -s KILL 4 sh -c '[ ! -e "$1" ] ...'`):
# - Only `timeout` ever signals `rm`, and it is `rm`'s parent, which has not reaped it, so the pid it signals is always
#   `rm`'s (Codex PR492-r3 (3)); `rm` is its direct child because uutils `timeout -s KILL` kills only that child, not its
#   group (CI on #495 head 5ffe8352); this shell sends no signal and calls no `wait`.
# - `timeout` (no --foreground) puts itself and `rm` in a process group of their own, so no signal to the run's group
#   reaches them; `env --ignore-signal` sets INT, TERM and HUP ignored before `exec rm`, so `rm` runs with them ignored as
#   before (Codex PR486-r1 (1)); a TERM sent to `timeout` itself is passed on as TERM, which `rm` ignores.
# - The three run in a coproc (the "reporter"), started with INT, TERM, HUP and PIPE ignored. It first waits for this
#   shell's `go` line (so it cannot end, and bash cannot close the coproc's fds, before this shell has its own copy of the
#   read end), then lists its own fds from /proc/self/fd and fails closed when that list does not show fds 0, 1 and 2
#   (Codex PR492-r3 (2)): it prints `nofd` and starts nothing. Otherwise it closes every fd but its stdout (the pipe to
#   this shell); `timeout`, `env` and `rm` hold only fds 0 to 2 on /dev/null, and the check's `timeout` and `sh` only those
#   and the substitution pipe. It prints `x0` on `sh`'s `ok`, else `x1`.
# - This shell's only filesystem-free wait is the builtin `read -t 65` on its copy of the pipe (Codex PR492-r3 (1): no
#   lookup or open of any path before or during the bound; bash's `read -t` is one relative `pselect` timeout, which a
#   step of the wall clock does not move, Codex PR492-r2 (2)). `rm` is bounded at 60 s by `timeout`; the 5 s more cover
#   the reporter. At 60 s `timeout -s KILL` kills its own process group, itself included (pre-review low 1), so the
#   reporter prints `x1` at once; a `rm` left in uninterruptible I/O is left to init holding nothing of the run's, and the
#   run reports and exits and the lock is released. The group's own `2>/dev/null` opens only /dev/null.
# Design note "The proof of the release is made inside its bound, and never rests on `timeout`'s status" (Codex PR495-r1):
# - The reporter's first statements close fds 8 and 9 and the trap's stderr fd by builtin `exec`, before it waits for `go`
#   or touches any path, so a stall in its fd listing holds neither the install lock nor the caller's stderr (r1 (1)); the
#   group below redirects only fd 2 (already /dev/null), so bash keeps no saved copy of the caller's stdout to inherit.
# - The absence check runs in the reporter, as `sh -c` under its own `timeout -s KILL 4`, after the removal's `timeout`
#   has ended; it prints `ok` only when nothing is left, so every filesystem step of the release is bounded (60 s + 4 s,
#   inside this shell's 65 s read) and this shell makes none (r1 (2)). `rm`'s own status is not used: the absence is the
#   proof, and a `rm` that a uutils `timeout` left running after a TERM holds nothing of the run's and cannot recreate it.
# - The reporter prints `x0` only on that `ok` and ignores `timeout`'s exit status: after a TERM sent to `timeout`, GNU
#   returns the child's status and uutils coreutils 143 (r1 (3)).
# Design note "Every bounded step of the release is its `timeout`'s direct child with a kill-after, and absence is proved
# only by a listing that succeeded" (Codex PR495-r2):
# - A TERM sent to `timeout` itself makes uutils 0.10.0 forward it and then wait for its child with no bound unless
#   `--kill-after` is set (r2 (1)); the reporter and `rm` ignore TERM, so it would never end. Both steps therefore run as
#   `timeout -s KILL -k 1 <n>`: a forwarded TERM is followed by KILL to the direct child within 1 s, under GNU and uutils
#   alike. The removal is `-k 1 58` (it ends within 59 s however `timeout` is signalled), the check `-k 1 3` (within 4 s),
#   so the release ends within 63 s, well inside this shell's read (120 s since Codex PR498-r4, which also covers bash's fork retries; pre-review low 5). Each external step is `timeout`'s direct child, since
#   uutils `timeout -s KILL` kills only that child.
# - The absence check is no longer a negated file test, which also succeeds when the lookup fails (EIO; r2 (2)). It is a
#   listing of the build directory's parent by `find -P <parent> -maxdepth 1 -print`; the release is proved only when that
#   listing exits 0 (a lookup or readdir error is a non-zero exit even after the parent's line was printed), its first
#   line is the parent itself (a `find` that printed nothing proves nothing) and no line is the build directory's own path.
#   A failed, killed or empty listing is `x1`. Recorded limit (threat model): a `builds` swapped for a link after the
#   real-path checks is printed by `find -P` but not listed; only another root process under the install lock can do
#   that, which is out of scope (pre-review low 2).
# The notes above this one that name `timeout -s KILL 60`, `timeout -s KILL 4 sh -c '[ ! -e ...'`, `sh`'s `ok` or "5 s
# more" describe earlier rounds; where they differ from this note, this note and the code below are current.
# Design note "The removal's verdict is `timeout`'s status 0 and the listing's proof together; a `timeout` that was itself
# signalled fails closed" (Codex PR495-r3): `x0` needs both the removal's `timeout` to exit 0 (so a `rm` that fails, even
# after the directory is gone, fails `cleanup` as AT16w-1a-i-a requires) and the listing's proof. A TERM reaches `timeout`
# only when sent to its pid (it leads a process group of its own); while `rm` still runs that gives `x1`, and a `rm` that
# ignores it and finishes gives GNU's 0 (a proved removal) or uutils' 143 (fails closed), never a false success.
# `_sbd_g` (the `go` line, no longer needed) holds the removal's verdict, so no new name is assigned.
# Design note "The trap shell's read outlasts the reporter's worst case, bash's fork retries included" (Codex PR498-r4):
# the reporter's own forks can each be delayed by bash's retry (at most 15 s, after which the reporter is abandoned, ends,
# and the read sees end-of-file at once). After `go` the reporter forks the removal's `timeout` (up to 15 s, then at most
# 59 s) and the listing's command substitution (up to 15 s, plus 15 s if its child forks again, then at most 4 s): at most
# 108 s. The read waits 120 s (it was 65 s, which a delayed start of the removal could outlast, so the run could report and
# release the lock while a killable `rm` was still running). So the read ends before the reporter only when the reporter is
# itself stuck in a builtin, which never happens, or when its `rm` is left by `timeout` in uninterruptible I/O (left to
# init, as before). Older notes that say 65 s mean this read.
# `release` returns 0 only when the reporter printed `x0`; otherwise it returns 1 with RELFAIL set. RELFAIL is set before the
# reporter is forked and cleared only on `x0` (Codex PR498-r3), so a release that bash abandons is still one failed try.
# Design note "The release is recorded as failed before bash forks for it" (Codex PR498-r3): when `fork` fails, bash 5.2 retries
# with sleeps of 1, 2, 4 and 8 s (`make_child`, FORKSLEEP_MAX 16) and then throws to top level: the non-interactive shell
# abandons the current command and the run, and runs the EXIT trap (a trap abandoned the same way ends the shell). So:
# - a release abandoned in a run's tail would reach the EXIT trap with RELFAIL already set, which prints
#   `sandboxd-install-release-failed` without trying again (since w3-b2b-1b only the EXIT trap releases);
# - the release holds the lock at most 15 s longer than the 120 s read (no reporter exists during the retry, so nothing of
#   the run's is left running); each later external step (`say`) has its own bound plus the same retry; then the shell exits
#   and the lock is released;
# - recorded limit: an EXIT-trap release abandoned this way prints no line, as every line of the installer is written by an
#   external `timeout printf` (`say`), which needs a fork too; under process exhaustion the installer can print nothing, and
#   its exit status (not 0) is the only report. Nothing is left running and the lock is released.
# Design note "Nothing the reporter does after `go` is unbounded, and `go` is withheld unless the reporter was ready in time"
# (Codex PR498-r5, after the review-round limit on #498): the reporter's /proc/self/fd listing is a filesystem step with no
# bound of its own, and it ran after `go`, inside the 120 s read, so a stalled listing could hold the run past it. Now:
# - The reporter does all its descriptor work before `go`: it closes fds 8, 9 and the trap's stderr fd, opens fd 3 on
#   /dev/null (the later stdin of `timeout`, `env` and `rm`), lists /proc/self/fd and fails closed with `nofd` unless the
#   list shows exactly fds 0 to 3 kept, closes every other fd, and only then prints `r` and waits for `go`.
# - This shell waits for `r` with a builtin `read -t 10` on its copy of the pipe; only a reporter that printed `r` in time
#   gets `go`. A reporter that is late, or prints anything else, never gets `go`: the release fails closed (RELFAIL stays
#   set, `release-failed` is printed) and nothing is removed, since a reporter that becomes ready later reads end-of-file
#   once this shell exits, or a line other than `go`, and exits without starting anything.
# - After `go` the reporter makes only builtin steps (the dup `exec <&3 3<&-`, which opens no path) and the two bounded
#   steps (the removal's stdout is now a dup of fd 2, already /dev/null, instead of an open of /dev/null), whose worst case with bash's fork retries is the 108 s above. So every step of the release is bounded: at most
#   15 s of fork retries for the reporter, 10 s before `go` (the reporter holds neither the lock nor the caller's stderr by
#   then) and 120 s after it, so the release holds the lock at most 145 s (pre-review low 1; older notes' "135 s" and
#   "15 s longer than the 120 s read" predate the 10 s ready wait). `trap '' PIPE` above is not scoped by the group: PIPE
#   stays ignored for the rest of the run, so a later `say` into a broken pipe fails with EPIPE (still `|| true`; low 2).
# Design note "The reporter reads the listing with a bound of its own, never by waiting for end-of-file" (Codex PR499-r1):
# a command substitution waits for end-of-file on its pipe, and a `find` left in uninterruptible I/O after `timeout`'s
# KILL keeps that pipe's write end open, so `$(...)` could hold the reporter past its 108 s. The listing now runs in a
# coproc of the reporter's own (`_sbd_L`), as `timeout -s KILL -k 1 3 find ...` followed by its status line `e<n>`, and
# the reporter reads it with one builtin `read -d '' -t 5` (end-of-file or 5 s, whichever comes first; no path is opened,
# the pipe comes from bash). The listing proves the release only when the read ends with the line `e0` (so `find` exited
# 0 and everything it printed was read); a failed or partial listing, or a read that times out before the line `e0`
# was read, is `x1` (pre-review low 1 of PR499-r2: a read that times out after `e0` keeps the complete listing and proves). Worst case after `go`: 15 s +
# 59 s for the removal, 15 s of fork retries for the listing's coproc and the 5 s read, at most 94 s, inside the 120 s
# read. A `find` stuck in uninterruptible I/O is left to init holding nothing of the run's, as a stuck `rm` is.
# Design note "No coproc can end before its pipe ends are duplicated" (Codex PR499-r2): bash reaps a finished coproc and
# closes its `NAME[0]`/`NAME[1]` between any two commands, so a coproc that may finish on its own before the reader dups
# its read end (the listing could print `e0` and exit at once) can turn a proved release into an empty read and a false
# `x1`. Every coproc of the release therefore waits for `go` on its stdin before doing anything that can end it: the
# reporter (`_sbd_r`, since PR498-r5) and now the listing (`_sbd_L`). Its reader dups both ends once, with defaults, then
# writes `go` to its own copy, closes that copy and reads only from its own copy of the read end, so a reap after the dups
# changes nothing. A coproc whose ends were already gone (the dup fails) is never sent `go`; it reads end-of-file when
# the reporter exits and ends without starting `find`, and the release is `x1` (fails closed, as before). The bounds are
# unchanged: the listing's `timeout` starts only after `go`, and the reporter's read of it is still the 5 s builtin read.
# Recorded limit (pre-review low 3): under process exhaustion the listing's fork of `timeout` after `go` can be delayed by
# bash's retries (up to 15 s), past the 5 s read, so a release that worked reports `x1` (`release-failed`): a false
# failure that fails closed and stays inside every bound, never a false success.
# Design note "The removal's bound starts before `go`" (Codex PR499-r3, after the review-round limit on #499; M3.1): the
# removal is launched as the coproc `_sbd_R` under `timeout -s KILL -k 1 68` before the reporter prints `r`; its `sh` says
# it is ready (so the timer runs) and execs `rm` only after the reporter passes `go` on. `env --ignore-signal` runs
# before `sh` (the ignored dispositions survive both execs), so `sh` and then `rm` stay `timeout`'s direct child and the
# script has no `exec env` (AT16v). A stalled exec after `go`
# is inside a timer that already runs and ends before the trap shell's 120 s read (the reporter reads the removal's status
# with `read -t 75`; then at most 15 s of fork retries and the 5 s listing read: 95 s), and a KILL pending when the exec
# returns ends it before `rm` runs, so no removal can begin after the run has reported and unlocked. A removal coproc whose
# reporter never got `go` reads end-of-file and ends. Older notes' "`timeout -s KILL -k 1 58`" and "59 s" mean this step
# (now 68 s, within 69 s), and their worst cases after `go` (63 s, 94 s, 108 s) are superseded by the 95 s above; the
# trap shell's 120 s read, its 10 s ready wait and the 145 s lock bound are unchanged (the reporter's 8 s wait for the
# removal's `r` comes before its own `r`, inside the 10 s; a late one fails closed).
# The descriptors these older notes give (`timeout`, `env` and `rm` on fds 0 to 2 of /dev/null; fd 3 as their later
# stdin) are superseded too: the removal coproc closes fd 3, its `timeout` (and `env` and `sh` before their execs) holds
# that coproc's two pipe ends and fd 2 on /dev/null, and `rm` alone holds fds 0 to 2 on /dev/null (pre-review lows).
# Recorded limit (pre-review low 3): GNU `timeout` arms its timer in the parent after `fork`, so the child can print `r`
# and the reporter forward `go` a scheduling tick before the timer runs; nothing blocks in that window, so it is a CPU
# scheduling delay, not an unbounded step.
release() {
  # Pre-review of the PR492-r1 fix (low 1): a run that failed before its build directory was made has nothing to release.
  if [ -z "$STAGE" ]; then return 0; fi
  _sbd_x=1
  _sbd_q=""
  # Codex PR498-r3, design note "The release is recorded as failed before bash forks for it": bash retries a failed `fork`
  # (sleeps of 1, 2, 4 and 8 s) and then abandons the whole run and exits (measured on bash 5.2.21: the EXIT trap runs, and
  # a trap abandoned the same way ends the shell), so nothing after `coproc` may be needed to record the failure.
  RELFAIL=1
  {
    trap '' PIPE
    coproc _sbd_r {
      exec 8>&- 9>&-
      if [ -n "${_sbd_err-}" ]; then exec {_sbd_err}>&-; fi
      exec 3</dev/null
      _sbd_c=""
      _sbd_k=""
      for _sbd_f in /proc/self/fd/*; do
        _sbd_f="${_sbd_f##*/}"
        case "$_sbd_f" in 0 | 1 | 2 | 3) _sbd_k="$_sbd_k$_sbd_f" ;; "" | *[!0-9]*) ;; *) _sbd_c="$_sbd_c $_sbd_f>&-" ;; esac
      done
      if [ "$_sbd_k" != 0123 ]; then printf 'nofd\n'; exit 0; fi
      eval "exec 8>&- 9>&-$_sbd_c"
      coproc _sbd_R { exec 3<&-; timeout -s KILL -k 1 68 env --ignore-signal=INT,TERM,HUP sh -c 'printf "r\n"; IFS= read -r _sbd_g || exit 1; [ "$_sbd_g" = go ] || exit 1; exec rm -rf -- "$1" </dev/null >&2' sh "$STAGE"; printf 'e%d\n' "$?"; }
      _sbd_t=""
      _sbd_l=""
      if [ -n "${_sbd_R[0]-}" ] && [ -n "${_sbd_R[1]-}" ] && exec {_sbd_t}<&"${_sbd_R[0]-}" && exec {_sbd_l}>&"${_sbd_R[1]-}" && read -r -t 8 -u "$_sbd_t" _sbd_g && [ "$_sbd_g" = r ]; then
        printf 'r\n'
      else
        printf 'nofd\n'
        exit 0
      fi
      read -r _sbd_g || exit 0
      [ "$_sbd_g" = go ] || exit 0
      exec <&3 3<&-
      _sbd_o=""
      _sbd_g=1
      printf 'go\n' >&"$_sbd_l"
      exec {_sbd_l}>&-
      if read -r -t 75 -u "$_sbd_t" _sbd_o && [ "$_sbd_o" = e0 ]; then _sbd_g=0; fi
      exec {_sbd_t}<&-
      _sbd_o=""
      _sbd_f="${STAGE%/*}"
      if [ "$_sbd_g" = 0 ]; then
        coproc _sbd_L { read -r _sbd_g || exit 0; [ "$_sbd_g" = go ] || exit 0; timeout -s KILL -k 1 3 find -P "$_sbd_f" -maxdepth 1 -print; printf 'e%d\n' "$?"; }
        _sbd_k=""
        if [ -n "${_sbd_L[0]-}" ] && [ -n "${_sbd_L[1]-}" ] && exec {_sbd_q}<&"${_sbd_L[0]-}" && exec {_sbd_k}>&"${_sbd_L[1]-}"; then
          printf 'go\n' >&"$_sbd_k"
          exec {_sbd_k}>&-
          # Codex PR500-r1 (low): a read that timed out proves nothing, even if what it got so far ends in `e0` (a name
          # ending in a newline and `e0` could supply that suffix); only end-of-file (status 1) keeps the listing.
          if IFS= read -r -d '' -t 5 -u "$_sbd_q" _sbd_o; then :; elif [ "$?" -gt 128 ]; then _sbd_o=""; fi
        fi
      fi
      case "$_sbd_o" in *$'\n'e0$'\n') _sbd_o="${_sbd_o%$'\n'e0$'\n'}" ;; *) _sbd_o="" ;; esac
      if [ "$_sbd_g" = 0 ] && [ -n "$_sbd_o" ] && [ "${_sbd_o%%$'\n'*}" = "$_sbd_f" ]; then
        case $'\n'"$_sbd_o"$'\n' in *$'\n'"$STAGE"$'\n'*) printf 'x1\n' ;; *) printf 'x0\n' ;; esac
      else printf 'x1\n'; fi
    }
    # Codex PR498-r1: bash may reap the reporter and unset `_sbd_r` between any two commands, so the array is expanded
    # only with a default and only to dup both ends once; `go` is written to this shell's own copy (`_sbd_k`, otherwise
    # unused outside the reporter). A vanished reporter fails a dup or the read, so the release is reported as unproved.
    _sbd_k=""
    if [ -n "${_sbd_r[0]-}" ] && [ -n "${_sbd_r[1]-}" ] && exec {_sbd_q}<&"${_sbd_r[0]-}" && exec {_sbd_k}>&"${_sbd_r[1]-}"; then
      _sbd_l=""
      if read -r -t 10 -u "$_sbd_q" _sbd_l && [ "$_sbd_l" = r ]; then
        printf 'go\n' >&"$_sbd_k"
        _sbd_l=""
        if read -r -t 120 -u "$_sbd_q" _sbd_l && [ "$_sbd_l" = x0 ]; then _sbd_x=0; fi
      fi
    fi
    [ -z "$_sbd_k" ] || exec {_sbd_k}>&-
    [ -z "$_sbd_q" ] || exec {_sbd_q}<&-
  } 2>/dev/null
  if [ "$_sbd_x" = 0 ]; then
    RELFAIL=""
    STAGE=""
    return 0
  fi
  return 1
}
cleanup() {
  # Pre-review of the #442 replacement (low 2): signals are ignored first, before anything else the EXIT trap does.
  trap '' INT TERM HUP
  # Pre-review of the PR428-r2 fix (low 1): nothing in the EXIT trap decides the exit status.
  set +e
  # Pre-review low (Codex PR501-r3 (1) class): a step interrupted before HALT=1 (the transaction's first `rmi`) is settled
  # first too, so the trap's own `bx` calls below can still run once it is proved ended.
  [ "$MODE" != install ] || bx_settle
  # w3-b2b-1: the halt runs first; a build a unit may still name (not proved halted) is kept with its tags.
  [ "$HALT" != 1 ] || halt
  [ "$INSTALLED" = 0 ] || return 0
  # Codex PR426-r3 (3): only a container this install created, by its own name, is removed.
  if [ -n "$EXTRACT" ]; then if [ "$MODE" = install ]; then bx 70 "$DOCKER" rm -f "$EXTRACT" || true; else d 60 rm -f "$EXTRACT" >/dev/null 2>&1 || true; fi; fi
  # Nothing ever runs from this install's tags in c2-b-ii-a-1b-i-s, so they are always released.
  # Pre-review of c2-b-ii-a-1b-i-s (low 2): the launcher's build image is this run's own tag too, released with the others.
  if [ -n "$BUILD" ] && [ "$BUILD_GONE" = 2 ]; then
    # Design note "The release is judged from the transaction's first step on" (b), (c): a signal cut the build tag's `rmi`,
    # so whether that tag is gone is unknown. The other two go by one `rmi`, judged by its status; the build tag by its own,
    # which also fails for a name already gone, so a read that lists the tag judges it: only exit 0 with no output is gone.
    bx 70 "$DOCKER" rmi "ghcr.io/devos/sandbox-agent:$BUILD" "ghcr.io/devos/sandbox-egress:$BUILD" || HALTED=2
    bx 70 "$DOCKER" rmi "devos-sandboxd-build:$BUILD" || true
    { bx 30 "$DOCKER" image ls -q --filter "reference=devos-sandboxd-build:$BUILD" && [ -z "$BX_RAW" ]; } || HALTED=2
    [ "$HALTED" != 2 ] || say "sandboxd-install-release-failed"
  elif [ -n "$BUILD" ]; then
    # Codex PR481-r1 (3): after a proved halt the release is checked. A failed `rmi` (a daemon timeout or outage) prints
    # the fixed line `sandboxd-install-release-failed`, so a halt never looks complete while this run's tags remain.
    # Pre-review of the PR481-r1 fix (medium): the installing run already released the build tag, and `docker rmi` exits 1
    # for a name it no longer has, so that tag is never named twice (a proved release would read as a failed one).
    if [ "$BUILD_GONE" = 1 ]; then set -- "ghcr.io/devos/sandbox-agent:$BUILD" "ghcr.io/devos/sandbox-egress:$BUILD"
    else set -- "devos-sandboxd-build:$BUILD" "ghcr.io/devos/sandbox-agent:$BUILD" "ghcr.io/devos/sandbox-egress:$BUILD"; fi
    # Codex PR501-r2 (2), same class: in the installing run the release's `rmi` runs through `bx` too, so a Docker client
    # stuck after its KILL never keeps the install lock (fd 9) past this run.
    if [ "$MODE" = install ]; then bx 70 "$DOCKER" rmi "$@"; else d 60 rmi "$@" >/dev/null 2>&1; fi
    if [ "$?" = 0 ]; then :
    # Codex PR506-r1 (3): the same line when the transaction had begun (the build tag is gone) but had nothing to halt yet: a
    # previous install that no longer reads as ours, or a signal, right before the stop.
    elif [ "$HALTED" = 1 ] || [ "$BUILD_GONE" = 1 ]; then say "sandboxd-install-release-failed"; HALTED=2; fi
  fi
  # The staging directory (it holds the empty Docker client configuration) goes last, after the Docker calls above.
  # Design note "No line the installer prints can block" (pre-review low): the group's fd 2 also takes the shell's own
  # job-status line if `rm` alone is killed, which would otherwise be a blocking write with the signals ignored.
  # w3-b2b-1a-i-b (AT16w-1a-i-b): in the installing run every removal of the build directory is `release` above, bounded
  # and reported (design note "The trap shell makes no unbounded step and signals no process by number", M3.1). Since w3-b2b-1b this is the only
  # release of a run (a good install keeps its build); RELFAIL still keeps one that was tried from being tried twice.
  if [ "$MODE" = install ]; then
    # w3-b2b-1a-ii: a failed tag release after a proved halt (HALTED=2) has already printed this line, so it is printed
    # at most once.
    if [ -z "$RELFAIL" ] && release; then return 0; fi
    [ "$HALTED" = 2 ] || say "sandboxd-install-release-failed"
    return 0
  fi
  [ -z "$STAGE" ] || { rm -rf "$STAGE"; } 2>/dev/null
}
# Pre-review 3 (low 2): the EXIT trap is set before the staging directory exists, so no early failure leaves it behind.
STAGE=""
RELFAIL=""
BUILD=""
trap cleanup EXIT
# Pre-review 3 (medium), design note "The live catalogue's names never move": each install tags its images under a tag of
# its own (`:i-<build>`), so the names the running launcher's catalogue pins (`name@sha256:<old>`) stay resolvable through
# a failed install; this install removes its own tags on exit. The same id names this install's build directory.
# The EXIT trap acts on STAGE and BUILD only once each is set: STAGE right before this run's `mkdir` of the build directory
# (its name proved absent), BUILD once DOCKER_CONFIG names its empty client configuration (no tag of this id can exist
# before), so a refused `builds`, a signal before that point or a failed client configuration makes no Docker call at all.
# Codex PR484-r2 (3): each read is judged by its own status (a line with two substitutions keeps only the last one's).
t="$(ix date -u +%Y%m%d%H%M%S)" || fail setup
r="$(ix od -An -N4 -tx1 /dev/urandom | ix tr -d ' \n')" || fail setup
B="i-$t-$r"
[[ "$B" =~ ^i-[0-9]{14}-[0-9a-f]{8}$ ]] || fail setup
# c2-b-ii-a-1b-i-v (a): `builds` must be root's own real directory (never a link that would put a build elsewhere), and the
# build directory is made by one plain `mkdir`, which fails on any existing entry, so no install ever writes into a live
# build or another install's staging. STAGE names it only once its name is proved absent under the install lock, so the
# EXIT trap never removes a directory another run made.
# Pre-review (nit): an existing `builds` must also be this user's own; its mode is set to 0700 by the `chmod` after the
# real-path check below (`mkdir -p -m` sets it only when it creates the directory; ShellCheck SC2174).
{ ix mkdir -p -m 0700 "$ROOT/builds" && [ -d "$ROOT/builds" ] && [ ! -L "$ROOT/builds" ] && [ -O "$ROOT/builds" ]; } 2>/dev/null || fail setup
# Same note (b): the build directory's parent has the real path the launcher requires, byte for byte, so any build this
# installer stages is one `hostPaths` accepts (a link swapped in above it since the first check is refused too).
# Codex PR440-r1 (medium): this check comes before the only change to an existing directory (the `chmod`), so a rejected
# linked path is never modified, its mode included.
# Codex PR440-r2, decision "A run is checked against the links each check can see; the launcher refuses the rest" (M3.1): a
# shell has no openat, so a link root swaps in above `builds` during the run can still get an empty `builds` (or lock file)
# made through it; a link present here is refused before the `chmod`, the build directory and every Docker call, and a
# build staged through a link swapped in later gets no catalogue from the launcher (`hostPaths`, AT8).
real_is "$ROOT/builds" "$P/root/.devos/sandbox/builds" || fail setup
ix chmod 0700 "$ROOT/builds" 2>/dev/null || fail setup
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
ix mkdir -m 0700 "$STAGE" 2>/dev/null || fail setup
# PR424-r1 (3): an empty client configuration, inside the staging directory (removed on exit).
ix mkdir -m 0700 "$STAGE/docker-config" 2>/dev/null || fail setup
export DOCKER_CONFIG="$STAGE/docker-config"
# Codex PR437-r2 (1): BUILD, which arms the EXIT trap's `rmi`, is set only once the empty client configuration is in place
# (no tag of this id exists before the builds below), so no Docker call of this run ever uses a default configuration.
BUILD="$B"

# Decision D: the group, then the CLI's answer for a missing object.
# Codex PR481-r2 (3): both are time-limited (the threat model's "every external call time-limited").
# Codex PR486-r2 (3): the staging run keeps main's lookup word for word (AT16s); the installing run time-limits both through
# `ix`, and only `getent`'s own "not found" (exit 2) leads to `groupadd`. Any other status (a time limit, a failed
# lookup) fails `group`, so a slow name service never makes a group that may already exist.
if [ -z "$P" ]; then
  if [ "$MODE" = install ]; then
    c=0
    ix getent group devos-sandbox >/dev/null 2>&1 || c=$?
    case "$c" in 0) ;; 2) ix groupadd --system devos-sandbox >/dev/null 2>&1 || fail group ;; *) fail group ;; esac
  else
    getent group devos-sandbox >/dev/null || groupadd --system devos-sandbox >/dev/null 2>&1 || fail group
  fi
fi
probe="devos-check-$(ix od -An -N8 -tx1 /dev/urandom | ix tr -d ' \n')" || fail setup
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
ix chmod 0700 "$STAGE/node" 2>/dev/null || fail extract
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

# c2-b-ii-a-1b-i-s ends here (see the header): nothing is installed. Codex PR431-r1 (1): success is reported only once what
# this run staged is proved gone: this run's three tags removed by one `rmi` that exits 0 (while the empty client
# configuration in the staging directory still exists), then the staging directory removed; otherwise the run fails
# `cleanup` (and the EXIT trap tries again, best effort). The EXIT trap then has nothing left.
# M3.1 w3-b2b-1 (AT16w-1): the installing run's transaction on a host with no installation. Codex PR501-r2 (2): its first
# step, the build tag's `rmi`, runs through `bx` like every other step, so a Docker client stuck after its KILL holds
# neither the install lock (fd 9) nor anything else of the run's. The build tag goes first
# (nothing runs from it); the agent and egress tags stay with the install, since its catalogue pins their digests.
# Design note "The release is judged from the transaction's first step on" (pre-review of the PR506-r1 fixes, M3.1):
# BUILD_GONE is 2 while that `rmi` runs and 1 once it is proved, so a signal in between finds a transaction that has begun
# and the EXIT trap reports a release it cannot finish. A plain failure is not that: it puts 0 back and prints only `cleanup`.
if [ "$MODE" = install ]; then
  BUILD_GONE=2
  bx 70 "$DOCKER" rmi "devos-sandboxd-build:$BUILD" || { BUILD_GONE=0; fail cleanup; }
  BUILD_GONE=1
  NEWB="/root/.devos/sandbox/builds/$BUILD"
  # AT16w-2: the previous install is proved again right before anything of it is touched (the builds took minutes); until
  # `HALT=1` a failure leaves it running as it was. Its unit and wants link are then the run's to take down, so a failure
  # or a signal at any later step halts, and the halt finishes the same removal.
  if [ -n "$PREV" ]; then
    prior || fail installed
    # AT16x: a launcher of that install has run; what an earlier halt could not reap may be there still, unit or no unit.
    RAN=1
    OWNED="$OLD" WANTS_MADE="$OLD"
  fi
  # Pre-review of the 1a-ii rebuild: HALT and INSTALLED are set by one simple command, so no signal's trap can run between
  # them (bash runs traps only between commands): the EXIT trap sees both or neither.
  HALT=1 INSTALLED=1
  # AT16w-2: after this block the host reads as one with no installation but for `current`, so every step below is a first
  # install's. systemd drops a stopped unit from memory in its own time, so the proof is read again for up to 10 s.
  if [ "$OLD" = 1 ]; then
    # Design note "The upgrade's first step past the point of no return is the stop itself" (pre-review of PR506-r1's fixes):
    # `prior` has just proved the unit ours, its file last, so nothing is read between that proof and the `stop`: a read
    # here could fail, or be cut by a signal, and the halt would take down a launcher nothing had stopped.
    sc stop devos-sandboxd.service || true
    down || fail stop
    sc reset-failed devos-sandboxd.service || true
    drop_own || true
    sc daemon-reload || fail daemon-reload
    until_s=$((SECONDS + 10))
    # Codex PR506-r1 (2): a free host counts only when its reads ended in time, so the deadline is judged after every read.
    until fresh && [ "$SECONDS" -lt "$until_s" ]; do
      [ "$SECONDS" -lt "$until_s" ] || fail stop
      bx 2 sleep 1 || fail stop
    done
    OWNED=0 WANTS_MADE=0 UNIT_INO=""
    # AT16b: `/run`'s default ACL is read again after the stop, since the next start makes the RuntimeDirectory anew.
    bx 30 "$GETFACL" -d -c -p "$P/run" || fail run-acl-unreadable
    [ -z "${BX_RAW//[[:space:]]/}" ] || fail run-default-acl
  fi
  # Pre-review of w3-b2b-1a (medium): the drop-in's directory is a path this run may make, so whether it makes it is
  # recorded before the `mkdir`; the halt removes it (empty only, `rmdir`) and the `halted` proof requires it gone.
  [ -e "${DROPIN%/*}" ] || [ -L "${DROPIN%/*}" ] || DDIR_MADE=1
  if [ "$DDIR_MADE" = 1 ]; then fsx mkdir -- "${DROPIN%/*}" || fail unit; fi
  { [ -d "${UNIT%/*}" ] && [ ! -L "${UNIT%/*}" ] && [ -d "${DROPIN%/*}" ] && [ ! -L "${DROPIN%/*}" ] && [ ! -L "${DROPIN%/*/*}" ]; } || fail unit
  # Design note "The installing run names everything before it makes it" (a), Codex PR481-r3 (1): every temp name is the
  # run's own (`<path>.<build>.tmp`, never a unit type or a `.conf`), proved absent, recorded before the step that creates
  # it, and created exclusively (`set -C`: O_EXCL), so no name is learned from a command's output and the halt can always
  # name what this run may have made.
  { [ ! -e "$UNIT.$BUILD.tmp" ] && [ ! -L "$UNIT.$BUILD.tmp" ] && [ ! -e "$DROPIN.$BUILD.tmp" ] && [ ! -L "$DROPIN.$BUILD.tmp" ]; } || fail unit
  UNIT_TMP="$UNIT.$BUILD.tmp"
  { fsx sh -c 'set -C; cat -- "$1" > "$2"' sh "$REPO/scripts/server/sandboxd/devos-sandboxd.service" "$UNIT_TMP" \
    && fsx chmod 0644 -- "$UNIT_TMP" && [ -f "$UNIT_TMP" ] && [ ! -L "$UNIT_TMP" ]; } 2>/dev/null || fail unit
  fsx stat -c %i -- "$UNIT_TMP" || fail unit
  UNIT_INO="$BX_OUT"
  fsx ln -T -- "$UNIT_TMP" "$UNIT" || fail unit
  ours || fail unit
  { fsx rm -f -- "$UNIT_TMP" && [ ! -e "$UNIT_TMP" ] && [ ! -L "$UNIT_TMP" ]; } 2>/dev/null || fail unit
  UNIT_TMP=""
  DROPIN_TMP="$DROPIN.$BUILD.tmp"
  # The drop-in is written by a time-limited `sh` that opens it exclusively (Codex PR501-r1: run by `bx`, so its own
  # `printf` writes the text and nothing of this shell's waits on a pipe).
  { fsx sh -c 'set -C; printf "[Service]\nExecStart=\nExecStart=/usr/bin/flock --nonblock --no-fork --conflict-exit-code 75 /root/.devos/sandboxd.lock %s/node %s/app/dist/sandboxd-main.js\nRestart=no\nRestartForceExitStatus=\n" "$2" "$2" > "$1"' sh "$DROPIN_TMP" "$NEWB" \
    && fsx chmod 0644 -- "$DROPIN_TMP" && [ -f "$DROPIN_TMP" ] && [ ! -L "$DROPIN_TMP" ] && fsx mv -fT -- "$DROPIN_TMP" "$DROPIN"; } 2>/dev/null || fail unit
  DROPIN_TMP=""
  sc daemon-reload || fail daemon-reload
  # Design note "Ask the manager what it loaded; do not predict it": systemd's own answer must name this run's unit file,
  # this run's drop-in only, and one name; anything else (a unit another path shadows it with, a foreign drop-in, an
  # alias) fails `unit-foreign` before anything starts.
  unit_own "${DROPIN#"$P"}" || fail unit-foreign
  OWNED=1
  bx 30 systemctl show -p Restart --value devos-sandboxd.service || fail restart-policy
  [ "$BX_OUT" = no ] || fail restart-policy
  # Codex PR484-r3 (2): the proof start's `flock` creates the launcher lock file when it is absent, so the run records
  # that before the start; the halt removes it only when recorded.
  [ -e "$LOCKF" ] || [ -L "$LOCKF" ] || LOCKF_MADE=1
  RAN=1
  sc start devos-sandboxd.service || fail start
  live || fail start-exited
  FIRST="$BX_OUT"
  until_s=$((SECONDS + 600))
  until [ -S "$SOCKET" ]; do
    same || fail start-exited
    [ "$SECONDS" -lt "$until_s" ] || fail no-socket
    # Codex PR501-r1 (1): the pause is bounded too; a `sleep` that does not end in time fails `no-socket`.
    bx 2 sleep 1 || fail no-socket
  done
  same || fail start-exited
  answers || fail start-unanswered
  same || fail start-exited
  own || fail start-foreign
  { fsx rm -f -- "$DROPIN" && [ ! -e "$DROPIN" ] && [ ! -L "$DROPIN" ]; } 2>/dev/null || fail restart-policy
  sc daemon-reload || fail daemon-reload
  unit_own "" || fail unit-foreign
  bx 30 systemctl show -p Restart --value devos-sandboxd.service || fail restart-policy
  [ "$BX_OUT" = always ] || fail restart-policy
  WANT_EXEC='{"type":"a(sasasttttuii)","data":[["/usr/bin/flock",["/usr/bin/flock","--nonblock","--no-fork","--conflict-exit-code","75","/root/.devos/sandboxd.lock","/root/.devos/sandbox/current/node","/root/.devos/sandbox/current/app/dist/sandboxd-main.js"],[],'
  bx 30 env -u DBUS_SYSTEM_BUS_ADDRESS busctl --json=short get-property org.freedesktop.systemd1 /org/freedesktop/systemd1/unit/devos_2dsandboxd_2eservice org.freedesktop.systemd1.Service ExecStartEx || fail exec-start
  execs="$BX_OUT"
  [ "${execs:0:${#WANT_EXEC}}" = "$WANT_EXEC" ] && [[ "${execs:${#WANT_EXEC}}" =~ ^-?[0-9]{1,20}(,-?[0-9]{1,20}){6}\]\]\}$ ]] || fail exec-start
  same || fail start-exited
  # w3-b2b-1b (AT16w-1): enable, `current`, and one last proof. Every name is recorded before the step that makes it, so a
  # step cut at its limit, or a signal, leaves nothing the halt cannot name. `--no-reload`: boot reads the link itself.
  [ -e "${WANTS%/*}" ] || [ -L "${WANTS%/*}" ] || WDIR_MADE=1
  [ ! -L "${WANTS%/*}" ] || fail enable
  WANTS_MADE=1
  sc enable --no-reload devos-sandboxd.service || fail enable
  points "$WANTS" "${UNIT#"$P"}" || fail enable
  same || fail start-exited
  # `ln -T` without `-f` never replaces an entry. The unit names `current`, so the next start, at boot or after an exit,
  # runs exactly the build whose start was proved.
  CUR_MADE=1
  if [ -z "$PREV" ]; then fsx ln -sT -- "builds/$BUILD" "$CUR" || fail current
  else
    # AT16w-2: switched by one rename, so `current` always names a proved build; only while it names the previous one.
    { [ ! -e "$CUR.$BUILD.tmp" ] && [ ! -L "$CUR.$BUILD.tmp" ]; } || fail current
    CUR_TMP="$CUR.$BUILD.tmp"
    { fsx ln -sT -- "builds/$BUILD" "$CUR_TMP" && points "$CUR" "$PREV" && fsx mv -fT -- "$CUR_TMP" "$CUR"; } || fail current
  fi
  points "$CUR" "builds/$BUILD" || fail current
  { same && own; } || fail start-exited
  # The install stands: from here nothing halts or releases it. Until this line a signal is `interrupted` and halts. The build
  # directory and the agent and egress tags stay (the catalogue pins their digests), so this run never reaches the tail.
  trap '' INT TERM HUP
  HALT=0 BUILD="" STAGE=""
  # AT16o: bounded, with the lock still held; what it could not remove is reported and left to the next good install.
  sweep_old || say "sandboxd-install-old-left"
  # Codex PR444-r1, as in the tail: the lock first, then the success line under a limit.
  exec 9>&- || true
  { timeout --kill-after=1 5 printf '%s\n' "sandboxd-install-ok agent=${AGENT#*@} egress=${EGRESS#*@}"; } 2>/dev/null || true
  exit 0
fi

d 60 rmi "devos-sandboxd-build:$BUILD" "ghcr.io/devos/sandbox-agent:$BUILD" "ghcr.io/devos/sandbox-egress:$BUILD" >/dev/null 2>&1 || fail cleanup
BUILD=""
# Same design note (Codex PR442-r3): the last removal, like the EXIT trap's, runs with INT, TERM and HUP ignored (and so
# ignored in `rm` too), so no signal can leave half a build directory; from here the run only reports and exits 0.
trap '' INT TERM HUP
# w3-b2b-1b: only the staging run reaches this tail; an installing run ends in the transaction above, with its build kept
# (AT16w-1) or released by the EXIT trap's `release`.
{ rm -rf "$STAGE"; } 2>/dev/null && [ ! -e "$STAGE" ] || fail cleanup
STAGE=""
# Codex PR444-r1: nothing that can block runs with the signals ignored while the install lock is held. The lock is released
# first (the run's work is done), and the success line is written by a time-limited external `printf` (as 1b-i-t had it,
# PR432-r2 (2)), so a full stdout pipe whose reader never reads cannot hold the run or the lock.
exec 9>&- || true
{ timeout --kill-after=1 5 printf '%s\n' "sandboxd-install-staged agent=${AGENT#*@} egress=${EGRESS#*@}"; } 2>/dev/null || true
exit 0
