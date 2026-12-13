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
# M3.1 w3-b2b-1 (AT16w-1a-i, AT16w-1a), design note "Staging is the default run; installing is asked for by name": all of the above is
# the run with no argument. `--install` is the installing run: on a host with no installation it also asks the manager
# (before staging), then publishes, loads and proves the start, and halts on any failure after the publish (see the
# transaction below); in w3-b2b-1a-ii it then halts on purpose (`install-unfinished`), and enabling and `current` are
# w3-b2b-1b's. An upgrade over a previous install is w3-b2b-2's.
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
{ case $- in *x*) : "${2147483647:?}" ;; esac; case "${CUR@a}${DDIR_MADE@a}${LOCKF@a}${LOCKF_MADE@a}${DROPIN_TMP@a}${FIRST@a}${HALT@a}${HALTED@a}${INSTALLED@a}${MODE@a}${NEWB@a}${OWNED@a}${PROC@a}${SOCK@a}${UNIT_INO@a}${UNIT_TMP@a}${WANT_EXEC@a}${a@a}${dp@a}${exe@a}${execs@a}${f@a}${i@a}${inv@a}${k@a}${nd@a}${nf@a}${nm@a}${nn@a}${pid@a}${policy@a}${s@a}${until_s@a}${AGENT@a}${AGENT_CFG@a}${B@a}${BUILD@a}${BUILD_GONE@a}${DOCKER@a}${DOCKER_CONFIG@a}${DOCKER_HOST@a}${DROPIN@a}${EGRESS@a}${EGRESS_CFG@a}${ENVS@a}${EXTRACT@a}${FUNCNEST@a}${GETFACL@a}${IFS@a}${LC_ALL@a}${LOCK@a}${NODE_ALPINE@a}${NODE_SLIM@a}${OUT@a}${P@a}${POSIXLY_CORRECT@a}${REPO@a}${ROOT@a}${RUNDIR@a}${SELF_DIR@a}${SOCKET@a}${SRC@a}${STAGE@a}${UNIT@a}${WANTS@a}${_sbd_b@a}${_sbd_bo@a}${_sbd_c@a}${_sbd_d@a}${_sbd_e@a}${_sbd_env@a}${_sbd_err@a}${_sbd_f@a}${_sbd_o@a}${_sbd_p@a}${_sbd_rc@a}${_sbd_t@a}${_sbd_w@a}${acl@a}${c@a}${line@a}${n@a}${out@a}${pick@a}${probe@a}${r@a}${t@a}${v@a}" in *r*) : "${2147483647:?}" ;; esac; case "$(</proc/self/cmdline)" in "") : "${2147483647:?}" ;; esac; _sbd_env=$(</proc/self/environ) || : "${2147483647:?}"; case "$_sbd_env" in *BASH_FUNC_*) : "${2147483647:?}" ;; esac; _sbd_env=; unset -v _sbd_env; } 2>/dev/null >/dev/null || : "${2147483647:?}"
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
# (AT16s and AT16s-i, unchanged); exactly `--install` is the installing run (AT16w-1a-i); anything else fails `setup`.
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
# M3.1 w3-b2b-1, the installing run (`--install`, AT16w-1a-i, AT16w-1a): a first install on a host with no installation. Threat model
# (design note "The installer's threat model is written down", M3.1): root on the DevOS host under the install lock; it
# does not defend against another root process changing units, /run or /root/.devos while the lock is held. Every
# systemctl and busctl call is time-limited, and every read is judged by its own status before it is compared.
sc() { timeout --kill-after=10 120 systemctl "$@" >/dev/null 2>&1; }
# Codex PR481-r1 (4): the installing run's own filesystem commands are time-limited too (the threat model's "every external
# call time-limited"), so a stalled filesystem cannot hold the install lock, or a halt with the signals ignored, for ever.
fsx() { timeout --kill-after=5 30 "$@"; }
# Codex PR484-r1 (2): the staging steps the installing run shares with the default run are time-limited in the installing
# run too (the threat model's "every external call time-limited"); the default run keeps AT16s's calls unchanged.
ix() { if [ "$MODE" = install ]; then timeout --kill-after=5 30 "$@"; else "$@"; fi; }
loaded_none() {
  local s
  s="$(timeout --kill-after=10 30 systemctl list-units --all --plain --no-legend --no-pager --full 'devos-sandboxd*' 2>/dev/null && printf x)" || return 1
  [ "$s" = x ]
}
held_none() {
  local t s
  for t in service socket timer path; do
    s="$(timeout --kill-after=10 30 env -u DBUS_SYSTEM_BUS_ADDRESS busctl --system call org.freedesktop.systemd1 /org/freedesktop/systemd1 org.freedesktop.systemd1.Manager GetUnit s "devos-sandboxd.$t" 2>&1 >/dev/null; printf 'x%d' "$?")" || return 1
    [ "$s" = "Call failed: Unit devos-sandboxd.$t not loaded."$'\n'"x1" ] || return 1
  done
}
# Design note "The halt proves the refusal's state again, by reads, not by command results" (w3-b2b-1a-ii, Codex PR484-r3):
# the installing run's refusal is one predicate, read before staging and read again as the halt's proof. Every fixed path
# absent (the drop-in directory only never a link), systemd's own unit directories real, and the manager holding nothing.
fresh() {
  [ ! -e "$UNIT" ] && [ ! -L "$UNIT" ] && [ ! -e "$WANTS" ] && [ ! -L "$WANTS" ] && [ ! -e "$DROPIN" ] && [ ! -L "$DROPIN" ] \
    && [ ! -e "$SOCKET" ] && [ ! -L "$SOCKET" ] && [ ! -e "$CUR" ] && [ ! -L "$CUR" ] && [ ! -e "$RUNDIR" ] && [ ! -L "$RUNDIR" ] \
    && [ -d "${UNIT%/*}" ] && [ ! -L "${UNIT%/*}" ] && [ -d "${DROPIN%/*/*}" ] && [ ! -L "${DROPIN%/*/*}" ] && [ ! -L "${DROPIN%/*}" ] \
    && loaded_none && held_none
}
gone() { [ -z "$1" ] || { [ ! -e "$1" ] && [ ! -L "$1" ]; }; }
down() {
  local s
  s="$(timeout --kill-after=10 30 systemctl is-active devos-sandboxd.service 2>/dev/null; printf ' %d' "$?")" || return 1
  case "$s" in $'inactive\n 3'|$'failed\n 3'|$'inactive\n 4'|$'failed\n 4') return 0 ;; *) return 1 ;; esac
}
ours() {
  local i
  { [ -f "$UNIT" ] && [ ! -L "$UNIT" ] && [ -n "$UNIT_INO" ]; } || return 1
  i="$(fsx stat -c %i -- "$UNIT" 2>/dev/null)" || return 1
  [ "$i" = "$UNIT_INO" ]
}
unit_own() {
  local out line f="" dp="" nm="" nf=0 nd=0 nn=0
  out="$(timeout --kill-after=10 30 systemctl show -p FragmentPath -p DropInPaths -p Names devos-sandboxd.service 2>/dev/null)" || return 1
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
  out="$(timeout --kill-after=10 30 systemctl show -p ActiveState -p SubState -p MainPID -p InvocationID devos-sandboxd.service 2>/dev/null)" || return 1
  while IFS='=' read -r k v; do
    case "$k" in ActiveState) a="$v" ;; SubState) s="$v" ;; MainPID) pid="$v" ;; InvocationID) inv="$v" ;; esac
  done <<<"$out"
  [ "$a" = active ] && [ "$s" = running ] && [[ "$pid" =~ ^[1-9][0-9]{0,9}$ ]] && [[ "$inv" =~ ^[0-9a-f]{32}$ ]] || return 1
  printf '%s %s' "$pid" "$inv"
}
same() { local n; n="$(live)" || return 1; [ "$n" = "$FIRST" ]; }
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
  ' >/dev/null 2>&1
}
own() {
  local pid="${FIRST%% *}" exe
  exe="$(fsx readlink -- "$PROC/$pid/exe" 2>/dev/null && printf x)" || return 1
  [ "$exe" = "$NEWB/node"$'\n'x ] || return 1
  printf '%s\0%s\0' "$NEWB/node" "$NEWB/app/dist/sandboxd-main.js" | timeout --kill-after=5 10 cmp -s - "$PROC/$pid/cmdline"
}
# The halt of a first install (design note "The halt proves the refusal's state again, by reads, not by command results"):
# it stops only a unit proved ours and removes only what this run made; a command's exit status decides only whether to
# try a step, never whether the halt is proved. It is `halted` only when, after a reload that succeeded, the unit reads
# down, the installing run's refusal (`fresh`) passes again and every path the run recorded as made is gone; otherwise
# `halt-unproven`, and the build and its tags are kept (a unit may still name them).
halt() {
  trap '' INT TERM HUP
  HALT=0
  set +e
  # Codex PR481-r2 (1), design note "The halt stops its own unit even when it reads down": a unit proved ours is always
  # sent `stop` (a queued start job is cancelled only so); a unit not proved ours is never sent one.
  if [ "$OWNED" = 1 ] && ours; then sc stop devos-sandboxd.service; fi
  # Codex PR484-r3 (1): `reset-failed` is best effort. systemd may already have collected the stopped unit (NoSuchUnit);
  # either way `held_none` in the proof below reads whether the manager still holds it.
  if [ "$OWNED" = 1 ] && down; then sc reset-failed devos-sandboxd.service; fi
  # Codex PR481-r1 (1): no `disable` (it removes every link of the unit's name, an operator's included).
  ours && fsx rm -f -- "$UNIT" 2>/dev/null
  fsx rm -f -- "$DROPIN" ${UNIT_TMP:+"$UNIT_TMP"} ${DROPIN_TMP:+"$DROPIN_TMP"} 2>/dev/null
  if [ "$DDIR_MADE" = 1 ] && [ -d "${DROPIN%/*}" ] && [ ! -L "${DROPIN%/*}" ]; then fsx rmdir -- "${DROPIN%/*}" 2>/dev/null; fi
  # Codex PR484-r3 (2): the launcher lock file the proof start made (recorded before the start) is removed only once the
  # unit reads down, so a launcher still holding it never loses it.
  if [ "$LOCKF_MADE" = 1 ] && down && [ -f "$LOCKF" ] && [ ! -L "$LOCKF" ]; then fsx rm -f -- "$LOCKF" 2>/dev/null; fi
  # Codex PR481-r2 (2): without a reload that succeeded, the manager's answers may predate the removals.
  if sc daemon-reload && down && fresh && gone "$UNIT_TMP" && gone "$DROPIN_TMP" \
     && { [ "$DDIR_MADE" != 1 ] || gone "${DROPIN%/*}"; } && { [ "$LOCKF_MADE" != 1 ] || gone "$LOCKF"; }; then
    INSTALLED=0
    HALTED=1
    say "sandboxd-install-halted"
  else
    say "sandboxd-install-halt-unproven"
  fi
}
HALT=0
HALTED=0
DDIR_MADE=0
LOCKF_MADE=0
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
{ [ ! -e "$UNIT" ] && [ ! -L "$UNIT" ] && [ ! -e "$WANTS" ] && [ ! -L "$WANTS" ] && [ ! -e "$DROPIN" ] && [ ! -L "$DROPIN" ] \
  && [ ! -e "$SOCKET" ] && [ ! -L "$SOCKET" ] && rundir_clear; } || fail installed
# The installing run (AT16w-1) also refuses, before anything is staged, a `current` link left by an earlier install and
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
  fresh || fail installed
fi

# Staging is this install's own build directory under `$ROOT/builds` (c2-b-ii-a-1b-i-v); made after the lock (a second
# install never removes the first one's staging).
cleanup() {
  # Pre-review of the #442 replacement (low 2): signals are ignored first, before anything else the EXIT trap does.
  trap '' INT TERM HUP
  # Pre-review of the PR428-r2 fix (low 1): nothing in the EXIT trap decides the exit status.
  set +e
  # w3-b2b-1: the halt runs first; a build a unit may still name (not proved halted) is kept with its tags.
  [ "$HALT" != 1 ] || halt
  [ "$INSTALLED" = 0 ] || return 0
  # Codex PR426-r3 (3): only a container this install created, by its own name, is removed.
  if [ -n "$EXTRACT" ]; then d 60 rm -f "$EXTRACT" >/dev/null 2>&1 || true; fi
  # Nothing ever runs from this install's tags in c2-b-ii-a-1b-i-s, so they are always released.
  # Pre-review of c2-b-ii-a-1b-i-s (low 2): the launcher's build image is this run's own tag too, released with the others.
  if [ -n "$BUILD" ]; then
    # Codex PR481-r1 (3): after a proved halt the release is checked. A failed `rmi` (a daemon timeout or outage) prints
    # the fixed line `sandboxd-install-release-failed`, so a halt never looks complete while this run's tags remain.
    # Pre-review of the PR481-r1 fix (medium): the installing run already released the build tag, and `docker rmi` exits 1
    # for a name it no longer has, so that tag is never named twice (a proved release would read as a failed one).
    if [ "$BUILD_GONE" = 1 ]; then set -- "ghcr.io/devos/sandbox-agent:$BUILD" "ghcr.io/devos/sandbox-egress:$BUILD"
    else set -- "devos-sandboxd-build:$BUILD" "ghcr.io/devos/sandbox-agent:$BUILD" "ghcr.io/devos/sandbox-egress:$BUILD"; fi
    if d 60 rmi "$@" >/dev/null 2>&1; then :
    elif [ "$HALTED" = 1 ]; then say "sandboxd-install-release-failed"; HALTED=2; fi
  fi
  # The staging directory (it holds the empty Docker client configuration) goes last, after the Docker calls above.
  # Design note "No line the installer prints can block" (pre-review low): the group's fd 2 also takes the shell's own
  # job-status line if `rm` alone is killed, which would otherwise be a blocking write with the signals ignored.
  # w3-b2b-1a-i, design note "The installing run names everything before it makes it, and releases everything under a
  # bound" (c), Codex PR481-r3 (3): in the installing run every release of the build directory is bounded and
  # signal-ignoring (a staging failure included); the staging run keeps its AT16s removal.
  # w3-b2b-1a-ii: after a proved halt (HALTED != 0) the build directory is part of the release too; a failed tag release
  # (HALTED=2) has already printed its line, so the line is printed at most once.
  if { [ "$HALTED" != 0 ] || [ "$MODE" = install ]; } && [ -n "$STAGE" ]; then
    # Codex PR486-r1 (1), design note "A bounded removal starts with the signals already ignored": no process stands
    # between this shell and `rm`. Under `timeout`, the child starts with INT, TERM and HUP at their defaults (timeout
    # handles them itself) until its own `trap` runs, so a signal in that window ended the removal before it began. Here
    # `rm` is this shell's own child and inherits the signals this trap already ignores, so no signal sent to it or to
    # this shell can stop it; a watchdog of this shell's own sends KILL after 120 s, which bounds it.
    # Codex PR486-r1 (2): a release that fails (an error, the time limit, or anything left at the path) prints the fixed
    # line `sandboxd-install-release-failed` after the run's own line, so the operator sees it; the exit status stays the
    # run's (nothing in the EXIT trap decides it).
    # Codex PR486-r2 (1), design note "The release is judged by `rm` alone; the deadline is this shell's own clock": the
    # watchdog `sleep` only wakes this shell. Whenever it ends (its time is up, it failed, or `wait` named nothing),
    # this shell reads its own clock (SECONDS) and kills `rm` only once the 120 s deadline has passed; before that it
    # starts a new watchdog for the time left. So a watchdog that fails early never kills a healthy removal, and the
    # removal stays bounded. The release is judged only from `rm`'s own reaped status (`wait` on its pid, which bash
    # keeps even once reaped) and the path check below; `_sbd_d` is read as `${_sbd_d-}` (an unset name never aborts).
    # Codex PR486-r2 (2), same note: `rm` and every watchdog start with only fds 0, 1 and 2 (both on /dev/null), so a child
    # left behind by a killed run holds none of the caller's descriptors. Naming fds one by one missed one (the start-up
    # group's `{_sbd_err}>&2` fd stays open beside the `exec` copy that `_sbd_err` names, because bash never closes a
    # `{name}` fd itself), so this shell closes in each child every fd it has open itself, read from /proc/self/fd
    # (a glob, expanded by this shell; only digit names are used), plus fd 8 and the lock fd 9 by name. `{_sbd_err}` is
    # not named: when the start-up group could not make it, the name is empty and the redirection would stop `rm`.
    _sbd_rc=1
    _sbd_d=""
    _sbd_w=""
    _sbd_e=$((SECONDS + 120))
    _sbd_c=""
    for _sbd_f in /proc/self/fd/*; do
      _sbd_f="${_sbd_f##*/}"
      case "$_sbd_f" in 0 | 1 | 2 | "" | *[!0-9]*) ;; *) _sbd_c="$_sbd_c $_sbd_f>&-" ;; esac
    done
    {
      eval "rm -rf -- \"\$STAGE\" 8>&- 9>&-$_sbd_c &"
      _sbd_p=$!
      while :; do
        _sbd_d=$((_sbd_e - SECONDS))
        if [ "$_sbd_d" -le 0 ]; then kill -KILL "$_sbd_p"; break; fi
        eval "sleep \"\$_sbd_d\" 8>&- 9>&-$_sbd_c &"
        _sbd_w=$!
        _sbd_d=""
        wait -n -p _sbd_d "$_sbd_p" "$_sbd_w"
        [ "${_sbd_d-}" != "$_sbd_p" ] || break
        kill -KILL "$_sbd_w"
        wait "$_sbd_w"
        _sbd_w=""
        kill -0 "$_sbd_p" || break
      done
      [ -z "$_sbd_w" ] || { kill -KILL "$_sbd_w"; wait "$_sbd_w"; }
      wait "$_sbd_p"
      _sbd_rc=$?
    } 2>/dev/null >/dev/null
    { [ "$_sbd_rc" = 0 ] && [ ! -e "$STAGE" ] && [ ! -L "$STAGE" ]; } || { [ "$HALTED" = 2 ] || say "sandboxd-install-release-failed"; }
    return 0
  fi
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
# M3.1 w3-b2b-1 (AT16w-1): the installing run's transaction on a host with no installation. The build tag goes first
# (nothing runs from it); the agent and egress tags stay with the install, since its catalogue pins their digests.
if [ "$MODE" = install ]; then
  d 60 rmi "devos-sandboxd-build:$BUILD" >/dev/null 2>&1 || fail cleanup
  BUILD_GONE=1
  NEWB="/root/.devos/sandbox/builds/$BUILD"
  HALT=1
  INSTALLED=1
  # Pre-review of w3-b2b-1a (medium): the drop-in's directory is a path this run may make, so whether it makes it is
  # recorded before the `mkdir`; the halt removes it (empty only, `rmdir`) and the `halted` proof requires it gone.
  [ -e "${DROPIN%/*}" ] || [ -L "${DROPIN%/*}" ] || DDIR_MADE=1
  if [ "$DDIR_MADE" = 1 ]; then fsx mkdir -- "${DROPIN%/*}" 2>/dev/null || fail unit; fi
  { [ -d "${UNIT%/*}" ] && [ ! -L "${UNIT%/*}" ] && [ -d "${DROPIN%/*}" ] && [ ! -L "${DROPIN%/*}" ] && [ ! -L "${DROPIN%/*/*}" ]; } || fail unit
  # Design note "The installing run names everything before it makes it" (a), Codex PR481-r3 (1): every temp name is the
  # run's own (`<path>.<build>.tmp`, never a unit type or a `.conf`), proved absent, recorded before the step that creates
  # it, and created exclusively (`set -C`: O_EXCL), so no name is learned from a command's output and the halt can always
  # name what this run may have made.
  { [ ! -e "$UNIT.$BUILD.tmp" ] && [ ! -L "$UNIT.$BUILD.tmp" ] && [ ! -e "$DROPIN.$BUILD.tmp" ] && [ ! -L "$DROPIN.$BUILD.tmp" ]; } || fail unit
  UNIT_TMP="$UNIT.$BUILD.tmp"
  { fsx sh -c 'set -C; cat -- "$1" > "$2"' sh "$REPO/scripts/server/sandboxd/devos-sandboxd.service" "$UNIT_TMP" \
    && fsx chmod 0644 -- "$UNIT_TMP" && [ -f "$UNIT_TMP" ] && [ ! -L "$UNIT_TMP" ]; } 2>/dev/null || fail unit
  UNIT_INO="$(fsx stat -c %i -- "$UNIT_TMP" 2>/dev/null)" || fail unit
  fsx ln -T -- "$UNIT_TMP" "$UNIT" 2>/dev/null || fail unit
  ours || fail unit
  { fsx rm -f -- "$UNIT_TMP" && [ ! -e "$UNIT_TMP" ] && [ ! -L "$UNIT_TMP" ]; } 2>/dev/null || fail unit
  UNIT_TMP=""
  DROPIN_TMP="$DROPIN.$BUILD.tmp"
  # The drop-in is written by a time-limited `sh` that opens it exclusively; the text is far below a pipe's buffer, so the
  # shell's own `printf` into the pipe never blocks.
  { printf '[Service]\nExecStart=\nExecStart=/usr/bin/flock --nonblock --no-fork --conflict-exit-code 75 /root/.devos/sandboxd.lock %s/node %s/app/dist/sandboxd-main.js\nRestart=no\nRestartForceExitStatus=\n' "$NEWB" "$NEWB" | fsx sh -c 'set -C; cat > "$1"' sh "$DROPIN_TMP" \
    && fsx chmod 0644 -- "$DROPIN_TMP" && [ -f "$DROPIN_TMP" ] && [ ! -L "$DROPIN_TMP" ] && fsx mv -fT -- "$DROPIN_TMP" "$DROPIN"; } 2>/dev/null || fail unit
  DROPIN_TMP=""
  sc daemon-reload || fail daemon-reload
  # Design note "Ask the manager what it loaded; do not predict it": systemd's own answer must name this run's unit file,
  # this run's drop-in only, and one name; anything else (a unit another path shadows it with, a foreign drop-in, an
  # alias) fails `unit-foreign` before anything starts.
  unit_own "${DROPIN#"$P"}" || fail unit-foreign
  OWNED=1
  policy="$(timeout --kill-after=10 30 systemctl show -p Restart --value devos-sandboxd.service 2>/dev/null)" || fail restart-policy
  [ "$policy" = no ] || fail restart-policy
  # Codex PR484-r3 (2): the proof start's `flock` creates the launcher lock file when it is absent, so the run records
  # that before the start; the halt removes it only when recorded.
  [ -e "$LOCKF" ] || [ -L "$LOCKF" ] || LOCKF_MADE=1
  sc start devos-sandboxd.service || fail start
  FIRST="$(live)" || fail start-exited
  until_s=$((SECONDS + 600))
  until [ -S "$SOCKET" ]; do
    same || fail start-exited
    [ "$SECONDS" -lt "$until_s" ] || fail no-socket
    sleep 1 || fail no-socket
  done
  same || fail start-exited
  answers || fail start-unanswered
  same || fail start-exited
  own || fail start-foreign
  { fsx rm -f -- "$DROPIN" && [ ! -e "$DROPIN" ] && [ ! -L "$DROPIN" ]; } 2>/dev/null || fail restart-policy
  sc daemon-reload || fail daemon-reload
  unit_own "" || fail unit-foreign
  policy="$(timeout --kill-after=10 30 systemctl show -p Restart --value devos-sandboxd.service 2>/dev/null)" || fail restart-policy
  [ "$policy" = always ] || fail restart-policy
  WANT_EXEC='{"type":"a(sasasttttuii)","data":[["/usr/bin/flock",["/usr/bin/flock","--nonblock","--no-fork","--conflict-exit-code","75","/root/.devos/sandboxd.lock","/root/.devos/sandbox/current/node","/root/.devos/sandbox/current/app/dist/sandboxd-main.js"],[],'
  execs="$(timeout --kill-after=10 30 env -u DBUS_SYSTEM_BUS_ADDRESS busctl --json=short get-property org.freedesktop.systemd1 /org/freedesktop/systemd1/unit/devos_2dsandboxd_2eservice org.freedesktop.systemd1.Service ExecStartEx 2>/dev/null)" || fail exec-start
  [ "${execs:0:${#WANT_EXEC}}" = "$WANT_EXEC" ] && [[ "${execs:${#WANT_EXEC}}" =~ ^-?[0-9]{1,20}(,-?[0-9]{1,20}){6}\]\]\}$ ]] || fail exec-start
  same || fail start-exited
  # w3-b2b-1a-ii ends here (split at the review-round limit, Codex PR481-r3): the start is proved and read back, and the run
  # halts on purpose with a fixed reason, so a merged 1a never leaves a started, unenabled unit behind. Enabling the unit,
  # `current` and `sandboxd-install-ok` are w3-b2b-1b's.
  fail install-unfinished
fi

d 60 rmi "devos-sandboxd-build:$BUILD" "ghcr.io/devos/sandbox-agent:$BUILD" "ghcr.io/devos/sandbox-egress:$BUILD" >/dev/null 2>&1 || fail cleanup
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
