#!/usr/bin/env bash
# M3.1 c2-b-ii-a (docs/modules/M3.1.md, decisions A–D): installs the sandbox launcher on the DevOS host from the checked-out,
# D1-passed SHA. Run as root by the server agent (decision E) with the service stopped, or by hand the same way.
#   1. one install at a time (flock), the devos-sandbox group, the Docker `rm -f` checks (decision D);
#   2. builds the launcher image from a base pinned by digest and extracts /node and /app into a staging directory (A);
#   3. builds the proxy image and the interim role image (role.Dockerfile, pinned base) and tags them in their catalogue
#      repositories under this install's own tag `:i-<build>` (C);
#   4. pins each name to the one digest Docker reports for the local image in that name's own repository (design note "A
#      digest is chosen by its repository, never by its position", Codex PR430-r3), checks each image's config with the launcher's
#      checkImageConfig, checks the catalogue with the built package's own
#      readCatalogue, and installs it 0600 by rename (C);
#   5. stops the service, installs the unit, swaps the staged files into place, starts the service, and waits a bounded
#      time for its socket. Design note "A failed install never starts anything" (Codex PR426-r3, M3.1): any failure after
#      the stop stops and disables the unit, removes it, prints `sandboxd-install-halted` (or, when it cannot prove that
#      state, `sandboxd-install-halt-unproven`) and exits 1; nothing is restored or restarted, and the next install of a
#      D1-passed SHA is the recovery.
# Decision B: a /run that carries a default ACL, or a host without getfacl, is refused before anything is built.
# Decision E (the server agent running this script) is c2-b-ii-c's; until it merges, root runs it by hand from a checkout
# of a D1-passed SHA.
# Every failure prints one fixed line `sandboxd-install-failed <reason>` on stderr and exits 1, quoting nothing from Docker;
# a failure after the stop adds a second fixed line, `sandboxd-install-halted` or `sandboxd-install-halt-unproven`.
# SANDBOXD_PREFIX, DOCKER, SYSTEMCTL, GETFACL and SANDBOXD_SOCKET_WAIT exist only for the test (scripts/test/sandbox-install.test.mjs); the server agent
# never sets them.
set -euo pipefail
umask 077

# Base images, resolved in CI on 8 Dec 2026 (M3.1 build record, c2-b-ii-a): multi-arch index digests.
readonly NODE_SLIM='node:22-bookworm-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb'
readonly NODE_ALPINE='node:22-alpine@sha256:4e5e4d771c83a7427bf92fa7706b43a3bb0e0374ff2583319a4af2e46e05e694'

P="${SANDBOXD_PREFIX:-}"
DOCKER="${DOCKER:-docker}"
SYSTEMCTL="${SYSTEMCTL:-systemctl}"
GETFACL="${GETFACL:-getfacl}"
# Codex PR424-r1 (5), design note "A start is judged by what the launcher did, not by a timer": the restart sweep has no
# fixed length (each Docker call has its own limit, and a failed sweep restarts the launcher), so a slow but healthy sweep
# is never cut. A launcher that exits or restarts fails the install at once; this ceiling (30 minutes, the c4 check's
# "active with no socket" limit) only bounds a start that neither exits nor serves.
SOCKET_WAIT="${SANDBOXD_SOCKET_WAIT:-1800}"
# Pre-review of c2-b-ii-a-1b-i (low 4): a malformed wait is refused before anything runs, never an arithmetic error later.
[[ "$SOCKET_WAIT" =~ ^(0|[1-9][0-9]{0,5})$ ]] || { printf '%s\n' "sandboxd-install-failed setup" >&2 2>/dev/null; exit 1; }
SOCKET="$P/run/devos-sandbox/sandbox.sock"
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
ROOT="$P/root/.devos/sandbox"
UNIT="$P/etc/systemd/system/devos-sandboxd.service"
# The link `systemctl enable` makes for the unit's `WantedBy=multi-user.target`; the halt proves it gone.
WANTS="$P/etc/systemd/system/multi-user.target.wants/devos-sandboxd.service"
# Codex PR432-r1 (1), design note "No restart can pass for the first start": a runtime drop-in (`Restart=no`) holds for the
# whole start proof, so the launcher this install starts is the only one there can be until the proof ends.
DROPIN="$P/run/systemd/system/devos-sandboxd.service.d/50-devos-install.conf"
# Codex PR434-r2 (1), design note "Boot starts only a proved install": the unit's `ConditionPathExists=` names this file
# (unprefixed, /root/.devos/sandbox/start-proved), so systemd starts the unit, however it was pulled in (a wants link, a
# `requires/` link, another unit's dependency), only while it exists. It is removed before anything of the old install is
# replaced and written only after this install's start proof passed.
MARK="$ROOT/start-proved"
# Pre-review 1 (low): the lock lives in root's own directory, never in the world-writable /run/lock.
LOCK="$P/root/.devos/sandboxd-install.lock"
# Codex PR424-r1 (3), design note "The installer and the launcher name one daemon": every Docker call here uses the
# endpoint the launcher's driver pins (host.ts `DOCKER_HOST`), with an empty client configuration (no saved context, no
# injected proxies), so the images are built, inspected and tagged on the daemon the launcher runs them from. The test's
# fake docker ignores them.
# Codex PR424-r2 (3), same note: the client takes nothing from the caller's environment. Every inherited `DOCKER_*`,
# `BUILDX_*` and `BUILDKIT_*` variable is dropped (a `BUILDX_BUILDER` or `BUILDX_CONFIG` would send `docker build` to
# another builder), so buildx reads its builder from the empty client configuration below: the daemon's own default.
for v in $(compgen -e); do case "$v" in DOCKER_*|BUILDX_*|BUILDKIT_*) unset "$v" ;; esac; done
export DOCKER_HOST="unix:///var/run/docker.sock"

# Set once the stop begins: from then on every failure halts the launcher before it exits.
HALT=0
# Pre-review of c2-b-ii-a-1b (medium 2): a write to a closed or dead stderr never decides whether the halt runs: SIGPIPE
# is ignored for the whole script, and every fixed line is best effort.
trap '' PIPE
# Pre-review 3 of c2-b-ii-a-1b-i (medium): a trap runs with whatever redirections the interrupted function call or group
# has applied (`d … >/dev/null 2>&1`, `swap 2>/dev/null`), so the fixed lines never go to fd 2 there: the script's own
# stderr is duplicated once, here, as fd 8, and `say` writes only to it (best effort: a closed stderr leaves no fd 8).
# (Bash, not in POSIX mode, keeps running when this redirection fails: a closed stderr leaves fd 8 unset.)
exec 8>&2 || true
# Codex PR432-r1 (3): a write to a full stderr pipe whose reader stays open would block a builtin `printf` for ever, before
# the halt; so each fixed line is written by an external printf under a time limit (best effort, as before).
say() { timeout --kill-after=1 5 printf '%s\n' "$1" >&8 2>/dev/null || true; }
# Pre-review 2 of c2-b-ii-a-1b-i (low 2): once a failure is being handled, no second signal can cut it short.
fail() { trap '' INT TERM HUP; say "sandboxd-install-failed $1"; [ "$HALT" = 0 ] || halt; exit 1; }
# Runs a Docker call with a time limit; its output is never printed (it could quote image config).
d() { local t="$1"; shift; timeout --kill-after=10 "$t" "$DOCKER" "$@"; }
# Pre-review 1 (low): every systemctl call has a time limit too.
sc() { timeout --kill-after=10 120 "$SYSTEMCTL" "$@" >/dev/null 2>&1; }
# The launcher is proved stopped: a state of exactly `inactive` or `failed` after a stop that succeeded. Pre-review of
# c2-b-ii-a-1b (medium 1): systemd keeps a running unit loaded after its file is gone (`not-found` and `active`, the state a
# halt with an unproved stop leaves), so the stop is skipped only for a unit that is `not-found` and already stopped (a
# fresh host, where `systemctl stop` of an unloaded unit fails).
stopped() {
  local load state
  load="$(timeout --kill-after=10 30 "$SYSTEMCTL" show -p LoadState --value devos-sandboxd 2>/dev/null | tr -cd 'a-z-' || true)"
  state="$(timeout --kill-after=10 30 "$SYSTEMCTL" is-active devos-sandboxd 2>/dev/null || true)"
  if [ "$load" = not-found ]; then case "$state" in inactive|failed) return 0 ;; esac; fi
  sc stop devos-sandboxd || return 1
  state="$(timeout --kill-after=10 30 "$SYSTEMCTL" is-active devos-sandboxd 2>/dev/null || true)"
  case "$state" in inactive|failed) return 0 ;; *) return 1 ;; esac
}
# Design note "A failed install never starts anything" (Codex PR426-r3; replaces the rollback of #424 and #426, whose every
# added proof opened a new path). After the stop, a failure is never repaired here: the unit is stopped, disabled and
# removed (so neither this script nor a reboot starts a launcher from files or a directory nobody proved), one more fixed
# line says so, and the next install of a D1-passed SHA is the recovery. The launcher holds no run across a restart
# (decision 8), so nothing on disk is worth restoring. Best effort: no step may end it (`set -e` is off; it exits next).
# Once a launcher may have run from this install's tags (`INSTALLED`, set just before the start), they are released only
# when the halt proves it stopped (`stopped`); otherwise they are kept. Before that point nothing ever ran from them (the
# only launcher is the previous one, on the previous install's tags, which a failure never releases), so the EXIT trap
# releases them whatever the halt proved (pre-review of c2-b-ii-a-1b, nit 5).
halt() {
  # Pre-review of c2-b-ii-a-1b (low 3): signals are ignored before HALT is cleared, so none can end the halt half-way.
  trap '' INT TERM HUP
  HALT=0
  set +e
  # Design note "The halt proves what it leaves" (Codex PR428-r3 (1), M3.1): the halt never reports what it only tried.
  # It acts (stop, disable, remove the unit file and its `multi-user.target.wants` link, reload), then reads back the
  # state it leaves: the stop proved (`stopped`), no unit file and no wants link at their paths (not even a dangling
  # link), and systemd itself answering, after the reload, that no unit of this name can be loaded. Only then is the
  # second fixed line `sandboxd-install-halted`; otherwise it is `sandboxd-install-halt-unproven` (the host needs the
  # operator before the next install, and the c4 health check reports it). The wants link is this unit's own
  # (WantedBy=multi-user.target), so the halt removes it itself when `disable` fails.
  # Codex PR430-r1 (1), design note "Only a positive answer is proof": `is-enabled` prints nothing on stdout both for a
  # unit with no file and for a lookup that failed (D-Bus, timeout), so its silence proves nothing. The read-back is
  # `show -p LoadState`, which must exit 0 and answer exactly `not-found`: systemd found no file for this name on any unit
  # path (/etc, /run, /usr/lib, a `link`ed file), so no enablement link anywhere can start it. Any other answer, an empty
  # one, a failed call, `loaded` or `masked`, is `halt-unproven`.
  # No restart sweep runs here (c2-b-ii-a-1b-i, M3.1 build record): decision C's interim role image serves no run, so a
  # stopped launcher leaves no live run; the halt's sweep, and the bound on everything it starts, are c2-b-ii-a-1b-ii's,
  # which lands before M3.2 makes runs servable.
  local stop_ok=0 load rc
  if stopped; then INSTALLED=0; stop_ok=1; fi
  sc disable devos-sandboxd
  rm -f "$UNIT" "$UNIT.tmp" "$WANTS" "$DROPIN" "$DROPIN.tmp" "$MARK" "$MARK.tmp" 2>/dev/null
  sc daemon-reload
  load="$(timeout --kill-after=10 30 "$SYSTEMCTL" show -p LoadState --value devos-sandboxd 2>/dev/null)"; rc=$?
  # Compared raw (pre-review of the PR430-r1 fix, low 2): only the exact answer counts, never one that normalises to it.
  [ "$rc" = 0 ] || load=unanswered
  if [ "$stop_ok" = 1 ] && [ ! -e "$UNIT" ] && [ ! -L "$UNIT" ] && [ ! -e "$WANTS" ] && [ ! -L "$WANTS" ] \
     && [ "$load" = not-found ]; then
    say "sandboxd-install-halted"
  else
    say "sandboxd-install-halt-unproven"
  fi
}
INSTALLED=0
EXTRACT=""

[ -n "$P" ] || [ "$(id -u)" -eq 0 ] || fail not-root
# Pre-review of the PR424-r2 fix (low 2): every step has a failure handler, so every failure prints its fixed line.
mkdir -p "$(dirname "$LOCK")" "$ROOT" 2>/dev/null || fail setup
{ exec 9>"$LOCK"; } 2>/dev/null || fail setup
flock -n 9 || fail locked
# Codex PR426-r1 (2): decision B needs getfacl; a host without it is refused before anything is created or probed.
command -v "$GETFACL" >/dev/null 2>&1 || fail getfacl-missing

# Staging lives beside the target so the final swap is a rename on one filesystem; made after the lock (a second install
# never removes the first one's staging).
cleanup() {
  # Pre-review of the PR428-r2 fix (low 1): nothing in the EXIT trap decides the exit status.
  set +e
  trap '' INT TERM HUP
  # Pre-review 3 (low 4): an exit after the stop that did not go through `fail` still halts.
  if [ "$HALT" = 1 ]; then say "sandboxd-install-failed unexpected-exit"; halt; fi
  # Codex PR426-r3 (3): only a container this install created, by its own name, is removed.
  if [ -n "$EXTRACT" ]; then d 60 rm -f "$EXTRACT" >/dev/null 2>&1 || true; fi
  # Pre-review of c2-b-ii-a-1b-i-s (low 2): the launcher's build image is this run's own tag; no launcher ever runs from it
  # (the launcher runs the extracted files), so it is always released (the success path releases it before the stop, proved).
  if [ -n "$BUILD" ] && [ "$BUILD_TAG" = 1 ]; then d 60 rmi "devos-sandboxd-build:$BUILD" >/dev/null 2>&1 || true; fi
  if [ "$INSTALLED" = 0 ] && [ -n "$BUILD" ]; then d 60 rmi "ghcr.io/devos/sandbox-agent:$BUILD" "ghcr.io/devos/sandbox-egress:$BUILD" >/dev/null 2>&1 || true; fi
  # Codex PR431-r1 (1): the staging directory (it holds the empty Docker client configuration) goes last, after the Docker
  # calls above.
  [ -z "$STAGE" ] || rm -rf "$STAGE" 2>/dev/null
}
# Pre-review 3 (low 2): the EXIT trap is set before the staging directory exists, so no early failure leaves it behind.
STAGE=""
BUILD=""
BUILD_TAG=1
trap cleanup EXIT
# Pre-review nit of c2-b-ii-a-1b-i-s: a SIGKILLed install leaves its `.stage-*` directory. The lock is held, so no other
# install's staging can exist: every stale one (a real directory, never a symlink, directly under the install root) is
# removed before this run makes its own; one that cannot be removed fails `setup` before anything is built or stopped.
for old in "$ROOT"/.stage-*; do
  [ -e "$old" ] || [ -L "$old" ] || continue
  # Codex PR432-r2 (3): a failed removal never ends the script under errexit; the check below reports it as `setup`.
  if [ -d "$old" ] && [ ! -L "$old" ]; then rm -rf "$old" 2>/dev/null || true; else rm -f "$old" 2>/dev/null || true; fi
  [ ! -e "$old" ] && [ ! -L "$old" ] || fail setup
done
STAGE="$(mktemp -d "$ROOT/.stage-XXXXXX" 2>/dev/null)" || fail setup
# PR424-r1 (3): an empty client configuration, inside the staging directory (removed on exit).
mkdir -m 0700 "$STAGE/docker-config" 2>/dev/null || fail setup
export DOCKER_CONFIG="$STAGE/docker-config"
# Pre-review 3 (medium), design note "The live catalogue's names never move": each install tags its images under a tag of
# its own (`:i-<build>`), so the names the running launcher's catalogue pins (`name@sha256:<old>`) stay resolvable through
# a failed install. The previous install's tags are removed only after a good install; a failed install
# removes its own tags here.
BUILD="i-$(date -u +%Y%m%d%H%M%S)-$(od -An -N4 -tx1 /dev/urandom | tr -d ' \n')" || fail setup
[[ "$BUILD" =~ ^i-[0-9]{14}-[0-9a-f]{8}$ ]] || fail setup
# Pre-review 2 (low): a signal is a failure too, so after the stop it halts like any other.
trap 'fail interrupted' INT TERM HUP

# Decision D: the group, then the CLI's answer for a missing object.
if [ -z "$P" ]; then getent group devos-sandbox >/dev/null || groupadd --system devos-sandbox >/dev/null 2>&1 || fail group; fi
probe="devos-check-$(od -An -N8 -tx1 /dev/urandom | tr -d ' \n')"
d 60 rm -f "$probe" >/dev/null 2>&1 || fail rm-missing
d 60 network rm -f "$probe" >/dev/null 2>&1 || fail network-rm-missing
# M3.1 decision 2's shared egress bridge is c2-b-ii-a-2's (Codex PR424-r3 split); the interim role image serves no run.
# Decision B (pre-review 1, medium): the socket directory is made fresh on /run, so a default ACL on /run would be inherited
# by it and hand the new socket to whoever it names. Codex PR426-r1 (2), "Nothing is acted on until it is proved": the
# absence of a default ACL must be read, so a host without getfacl is refused (`getfacl-missing`, install the `acl` package).
acl="$(timeout --kill-after=10 30 "$GETFACL" -d -c -p "$P/run" 2>/dev/null)" || fail run-acl-unreadable
[ -z "$(printf '%s' "$acl" | tr -d '[:space:]')" ] || fail run-default-acl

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
  out="$(d 60 image inspect --format '{{range .RepoDigests}}{{println .}}{{end}}' "$1:$BUILD" 2>/dev/null)" || fail no-local-digest
  while IFS= read -r line; do
    case "$line" in "$1"@*) n=$((n + 1)); pick="$line" ;; esac
  done <<<"$out"
  [ "$n" = 1 ] && [[ "$pick" == "$1@sha256:"* ]] && [[ "${pick#"$1@sha256:"}" =~ ^[0-9a-f]{64}$ ]] || fail no-local-digest
  printf '%s' "$pick"
}
AGENT="$(digest ghcr.io/devos/sandbox-agent)"
EGRESS="$(digest ghcr.io/devos/sandbox-egress)"
# Pre-review 1 (high): each pinned image's own config is checked with the launcher's `checkImageConfig` (the rule every run's
# preflight applies), so an image every run would refuse is never installed. The config is read by its digest name and
# never printed.
config() { d 60 image inspect --format '{{json .Config}}' "$1" 2>/dev/null || fail image-config; }
AGENT_CFG="$(config "$AGENT")"
EGRESS_CFG="$(config "$EGRESS")"
AGENT_CFG="$AGENT_CFG" EGRESS_CFG="$EGRESS_CFG" timeout --kill-after=10 30 "$STAGE/node" --input-type=module -e '
    const { checkImageConfig } = await import(process.argv[1]);
    checkImageConfig(process.env.AGENT_CFG, "sandbox");
    checkImageConfig(process.env.EGRESS_CFG, "proxy");
  ' "$STAGE/app/dist/index.js" >/dev/null 2>&1 || fail image-config

# The catalogue, checked by the package it will be read by, then installed by rename.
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

# Codex PR431-r1 (1), kept for the full install: the launcher's build tag is never run (the launcher runs the extracted
# files), so it is released here, before the stop, by one `rmi` that must exit 0 (`cleanup`, which halts nothing: HALT is
# still 0). The two image tags stay: the catalogue pins them.
d 60 rmi "devos-sandboxd-build:$BUILD" >/dev/null 2>&1 || fail cleanup
BUILD_TAG=0

# The stop, then the unit and the swap: the real entry point never runs beside a live launcher. From the stop on, a failure
# halts (see `halt`).
mkdir -p "$(dirname "$UNIT")" 2>/dev/null || fail unit
# Only a record in this script's own form names the previous install's tags (removed after a good install).
# Codex PR428-r1 (1): a record path that exists but is not a regular file (a directory, a symlink, anything else) is
# refused here, before the stop, so the record written at the end can only replace a file.
REC="$ROOT/installed-build"
if [ -e "$REC" ] || [ -L "$REC" ]; then [ -f "$REC" ] && [ ! -L "$REC" ] || fail record; fi
PREV_BUILD=""
# Codex PR432-r1 (4): the record names a build only when its whole content is exactly one build id and a newline (26
# bytes); nothing is stripped or cut to make it fit, so a malformed record names no build and no tag is released by it.
if [ -f "$REC" ]; then
  recsize="$(wc -c <"$REC" 2>/dev/null)" || fail record
  if [ "$recsize" = 26 ]; then PREV_BUILD="$(head -c 26 "$REC" 2>/dev/null | tr -d '\000')" || fail record; fi
fi
# Pre-review of the PR432-r1 fix (low 2): a command substitution drops NUL bytes, so the file is also compared byte for
# byte with the id it would name and a newline.
[[ "$PREV_BUILD" =~ ^i-[0-9]{14}-[0-9a-f]{8}$ ]] && printf '%s\n' "$PREV_BUILD" | cmp -s - "$REC" || PREV_BUILD=""
HALT=1
# Pre-review 2 (low) and Codex PR424-r1 (4): a stop that failed may leave the old launcher serving, and its socket would
# pass the check below; so a failed stop fails the install, and the state must then read exactly `inactive` or `failed`.
# See `stopped` for the one case the stop is skipped.
stopped || fail stop
# Codex PR426-r2 (1), decision B: systemd removes its RuntimeDirectory on stop but reuses one that is still there, ACL
# entries included. So after the proved stop that directory is either absent, or a real directory with no extended ACL
# entry (access or default; `getfacl -s` prints nothing for a base-only ACL); else the install halts.
RUNDIR="$P/run/devos-sandbox"
if [ -e "$RUNDIR" ] || [ -L "$RUNDIR" ]; then
  [ -d "$RUNDIR" ] && [ ! -L "$RUNDIR" ] || fail run-dir
  ext="$(timeout --kill-after=10 30 "$GETFACL" -s -c -p "$RUNDIR" 2>/dev/null)" || fail run-dir-acl-unreadable
  [ -z "$(printf '%s' "$ext" | tr -d '[:space:]')" ] || fail run-dir-acl
fi
# Codex PR432-r1 (2), decision B: `/run`'s default ACL is read again after the stop, right before systemd makes the
# RuntimeDirectory afresh from it (the check before the builds may be minutes old); a default ACL now halts.
acl="$(timeout --kill-after=10 30 "$GETFACL" -d -c -p "$P/run" 2>/dev/null)" || fail run-acl-unreadable
[ -z "$(printf '%s' "$acl" | tr -d '[:space:]')" ] || fail run-default-acl
# A socket the stopped launcher left is never taken for the new one's.
rm -f "$SOCKET" 2>/dev/null || fail stop
# Codex PR434-r2 (1), design note "Boot starts only a proved install": a link is only one of the ways a boot pulls a unit
# in (a `multi-user.target.requires/` link, or any other unit's `Wants=`/`Requires=`, would still start it), so the guard is
# the unit's own condition, not its links. The proof marker goes first, before the unit or a file of the old install is
# replaced, and is proved gone: from here until the proof passes, a boot that pulls the unit in by any path skips it (the
# `/run` drop-in that lets the proof start through the condition is dropped by the reboot).
{ rm -f "$MARK" "$MARK.tmp" && [ ! -e "$MARK" ] && [ ! -L "$MARK" ]; } 2>/dev/null || fail unit
# Codex PR434-r1 (2), kept: the wants link is this unit's own (WantedBy=multi-user.target); it is removed here and proved
# gone, and `enable` makes it again only after the proof.
{ rm -f "$WANTS" && [ ! -e "$WANTS" ] && [ ! -L "$WANTS" ]; } 2>/dev/null || fail unit
{ install -m 0644 "$REPO/scripts/server/sandboxd/devos-sandboxd.service" "$UNIT.tmp" && mv -f "$UNIT.tmp" "$UNIT"; } 2>/dev/null || fail unit
swap() {
  local f
  for f in node app catalogue.json; do rm -rf "${ROOT:?}/$f" && mv "$STAGE/$f" "$ROOT/$f" || return 1; done
  chmod 0700 "$ROOT"
}
swap 2>/dev/null || fail swap
# `RestartForceExitStatus=` (empty) too, since it restarts whatever `Restart=` says. Codex PR434-r2 (1): the empty
# `ConditionPathExists=` resets the unit's conditions for this start only (the drop-in is under /run, so no boot sees it):
# the proof start is the one start allowed before the marker exists.
{ mkdir -p "$(dirname "$DROPIN")" && printf '[Unit]\nConditionPathExists=\n\n[Service]\nRestart=no\nRestartForceExitStatus=\n' > "$DROPIN.tmp" && mv -fT "$DROPIN.tmp" "$DROPIN"; } 2>/dev/null || fail unit
sc daemon-reload || fail daemon-reload
# Pre-review of the PR432-r1 fix (medium): another drop-in that sorts later (an operator's `override.conf` in /etc, a
# type-wide `service.d/`) would win over this one, so the policy systemd will use is read back before the start: exactly
# `Restart=no` and an empty `RestartForceExitStatus`, else the install halts (nothing has started yet).
policy="$(timeout --kill-after=10 30 "$SYSTEMCTL" show -p Restart -p RestartForceExitStatus devos-sandboxd 2>/dev/null)" || fail restart-policy
# Read by name (systemd prints properties in its own order, not the order asked); each must appear exactly once.
pr="" pf="" nr=0 nf=0
while IFS= read -r line; do
  case "$line" in Restart=*) pr="${line#Restart=}"; nr=$((nr + 1)) ;; RestartForceExitStatus=*) pf="${line#*=}"; nf=$((nf + 1)) ;; esac
done <<<"$policy"
[ "$nr" = 1 ] && [ "$nf" = 1 ] && [ "$pr" = no ] && [ -z "$pf" ] || fail restart-policy
# PR424-r3 (2): from here a launcher may run from this install's tags, so the EXIT trap keeps them unless the halt proves
# that launcher stopped.
INSTALLED=1
# Codex PR434-r1 (1): `start` waits for the start job and exits non-zero when it fails (an `ExecStartPre` that refuses the
# directory, say); systemd 255's `enable --now` ignores that result, so the start and the enable are separate calls.
sc start devos-sandboxd || fail start
# The start is judged by the launcher's answer, between snapshots that name one invocation (it publishes its socket only
# after every start-up cleanup and the catalogue passed). Codex PR430-r1 (2), design note "A start is proved by the launcher's answer, between two snapshots": state read in
# separate calls can mix moments, and a socket file proves no listener. So `live` reads the unit's state in one `show`
# call and passes only `active`/`running` with a main PID and an invocation ID; the first snapshot, taken right after the
# start, names the launcher this install started; every later snapshot must name the same one (the same main PID, which
# the unit's `flock --no-fork` makes node itself, Codex PR430-r2 (1), and the same invocation ID, which systemd changes on
# every start, an automatic restart included); while it waits, any other answer (an exit, a restart delay, a restart)
# fails the install at once; and the launcher must answer a request on its socket (an empty request, which it refuses
# with a JSON answer: launcher.ts `server()`) between two such snapshots (`start-exited`, `start-unanswered`).
# Codex PR430-r2 (2): the restart counter is not read at all. systemd 255 keeps `NRestarts` across a stop made during a
# restart delay and across a reload, so a count says nothing about this start; the invocation ID does.
live() {
  local out k v a="" s="" pid="" inv=""
  out="$(timeout --kill-after=10 30 "$SYSTEMCTL" show -p ActiveState -p SubState -p MainPID -p InvocationID devos-sandboxd 2>/dev/null)" || return 1
  while IFS='=' read -r k v; do
    case "$k" in ActiveState) a="$v" ;; SubState) s="$v" ;; MainPID) pid="$v" ;; InvocationID) inv="$v" ;; esac
  done <<<"$out"
  [ "$a" = active ] && [ "$s" = running ] && [[ "$pid" =~ ^[1-9][0-9]{0,9}$ ]] && [[ "$inv" =~ ^[0-9a-f]{32}$ ]] || return 1
  printf '%s %s' "$pid" "$inv"
}
# The launcher's answer to an empty request: exactly one line, one JSON object with a boolean `ok`, read within 30 s. Nothing is printed.
answers() {
  SOCK="$SOCKET" timeout --kill-after=10 30 "$ROOT/node" --input-type=module -e '
    import net from "node:net";
    const s = net.connect(process.env.SOCK);
    const parts = [];
    let n = 0;
    s.on("connect", () => s.end());
    s.on("data", (d) => { parts.push(d); n += d.length; if (n > 4096) process.exit(1); });
    s.on("error", () => process.exit(1));
    s.on("close", () => {
      // Codex PR434-r2 (2): the bytes are decoded strictly, so invalid UTF-8 refuses the answer instead of becoming U+FFFD
      // (and a byte-order mark is kept, so JSON.parse refuses it too).
      let buf;
      try { buf = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Buffer.concat(parts)); } catch { process.exit(1); }
      // Codex PR434-r1 (3): exactly one line, the whole answer: nothing may follow its newline.
      const nl = buf.indexOf("\n");
      if (nl === -1 || nl !== buf.length - 1) process.exit(1);
      try { const v = JSON.parse(buf.slice(0, nl)); process.exit(v !== null && typeof v === "object" && !Array.isArray(v) && typeof v.ok === "boolean" ? 0 : 1); } catch { process.exit(1); }
    });
  ' >/dev/null 2>&1
}
# Pre-review of the PR424-r1 fix (low 4): the ceiling is wall seconds (`SECONDS`), however long each state read takes.
until_s=$((SECONDS + SOCKET_WAIT))
FIRST="$(live)" || fail start-exited
until [ -S "$SOCKET" ]; do
  [ "$(live)" = "$FIRST" ] || fail start-exited
  [ "$SECONDS" -lt "$until_s" ] || fail no-socket
  sleep 1 || fail no-socket
done
[ "$(live)" = "$FIRST" ] || fail start-exited
answers || fail start-unanswered
[ "$(live)" = "$FIRST" ] || fail start-exited
# Codex PR434-r2 (1): the proof passed, so the marker is written (temp file, then rename, proved a regular file). From here
# a boot, or a restart once the drop-in is gone, starts this proved install; a failure from here halts, which removes it.
{ rm -f "$MARK.tmp" && printf '%s\n' "$BUILD" > "$MARK.tmp" && mv -fT "$MARK.tmp" "$MARK" && [ -f "$MARK" ] && [ ! -L "$MARK" ]; } 2>/dev/null || fail proof-marker
# The proof is over: the drop-in goes, and after the reload systemd must answer `Restart=always` for the same launcher
# (a reload changes neither the main PID nor the invocation ID).
{ rm -f "$DROPIN" && [ ! -e "$DROPIN" ]; } 2>/dev/null || fail restart-policy
sc daemon-reload || fail restart-policy
[ "$(timeout --kill-after=10 30 "$SYSTEMCTL" show -p Restart --value devos-sandboxd 2>/dev/null)" = always ] || fail restart-policy
[ "$(live)" = "$FIRST" ] || fail start-exited
# Only now is the install enabled for boot (Codex PR434-r1 (2)); a failure halts, which disables it again.
{ sc enable devos-sandboxd && [ -L "$WANTS" ]; } || fail enable
[ "$(live)" = "$FIRST" ] || fail start-exited
# Codex PR424-r1 (6): the build record is part of the install: written (temp file, then rename) while a failure still
# halts, so no install reports success without it.
# Pre-review of the PR428-r1 fix (low 1): no signal lands between the record naming this build and `HALT=0`, so a halt
# never releases the tags the record names; a failure of the write itself still halts.
trap '' INT TERM HUP
# PR428-r1 (1): `mv -T` never moves the file into a directory at the record's path (it fails instead), and the temp path is
# removed first, so the write never follows what was left there.
{ rm -f "$REC.tmp" && printf '%s\n' "$BUILD" > "$REC.tmp" && mv -fT "$REC.tmp" "$REC" && [ -f "$REC" ] && [ ! -L "$REC" ]; } 2>/dev/null || fail record
HALT=0
# Codex PR428-r2 (2): from the record on, the install has succeeded and the launcher serves, so nothing may turn it into a
# failure: signals stay ignored to the end (the old-tag release is bounded by `d 60`), and the success line is best effort
# (a closed or broken stdout never makes the exit status 1). The exit status is the result; the line only reports it.
if [ -n "$PREV_BUILD" ] && [ "$PREV_BUILD" != "$BUILD" ]; then
  d 60 rmi "ghcr.io/devos/sandbox-agent:$PREV_BUILD" "ghcr.io/devos/sandbox-egress:$PREV_BUILD" >/dev/null 2>&1 || true
fi
# Codex PR432-r2 (2): the builtin `printf` would block for ever on a full stdout pipe whose reader stays open, with the
# install lock held; so the success line is written like the fixed lines, by an external printf under a time limit.
timeout --kill-after=1 5 printf '%s\n' "sandboxd-install-ok agent=${AGENT#*@} egress=${EGRESS#*@}" 2>/dev/null || true
exit 0
