#!/usr/bin/env bash
# M3.1 c2-b-ii-a (docs/modules/M3.1.md, decisions A–D): installs the sandbox launcher on the DevOS host from the checked-out,
# D1-passed SHA. Run as root by the server agent (decision E) with the service stopped, or by hand the same way.
#   1. one install at a time (flock), the devos-sandbox group, the Docker `rm -f` checks (decision D);
#   2. builds the launcher image from a base pinned by digest and extracts /node and /app into a staging directory (A);
#   3. builds the proxy image and the interim role image (role.Dockerfile, pinned base) and tags them in their catalogue
#      repositories under this install's own tag `:i-<build>` (C);
#   4. pins each name to the digest Docker reports for the local image, checks each image's config with the launcher's
#      checkImageConfig, checks the catalogue with the built package's own
#      readCatalogue, and installs it 0600 by rename (C);
#   5. installs the unit, swaps the staged files into place, starts the service, and waits a bounded time for its socket;
#      any failure after the stop restores the previous unit, files and catalogue and restarts them (pre-review 1, medium).
# Decision B: a /run that carries a default ACL, or a host without getfacl, is refused before anything is built.
# Decision E (the server agent running this script) is c2-b-ii-c's; until it merges, root runs it by hand from a checkout
# of a D1-passed SHA.
# Every failure prints one fixed line `sandboxd-install-failed <reason>` on stderr and exits 1, quoting nothing from Docker;
# a rollback that cannot prove the new launcher stopped adds a second fixed line, `sandboxd-install-rollback-unproven`.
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
SOCKET="$P/run/devos-sandbox/sandbox.sock"
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
ROOT="$P/root/.devos/sandbox"
UNIT="$P/etc/systemd/system/devos-sandboxd.service"
# Pre-review 1 (low): the lock lives in root's own directory, never in the world-writable /run/lock.
LOCK="$P/root/.devos/sandboxd-install.lock"
EXTRACT="devos-sandboxd-extract"
# Codex PR424-r1 (3), design note "The installer and the launcher name one daemon": every Docker call here uses the
# endpoint the launcher's driver pins (host.ts `DOCKER_HOST`), with an empty client configuration (no saved context, no
# injected proxies), so the images are built, inspected and tagged on the daemon the launcher runs them from. The test's
# fake docker ignores them.
# Codex PR424-r2 (3), same note: the client takes nothing from the caller's environment. Every inherited `DOCKER_*`,
# `BUILDX_*` and `BUILDKIT_*` variable is dropped (a `BUILDX_BUILDER` or `BUILDX_CONFIG` would send `docker build` to
# another builder), so buildx reads its builder from the empty client configuration below: the daemon's own default.
for v in $(compgen -e); do case "$v" in DOCKER_*|BUILDX_*|BUILDKIT_*) unset "$v" ;; esac; done
export DOCKER_HOST="unix:///var/run/docker.sock"

# Set once the service is stopped: from then on every failure restores the previous install before it exits.
ROLLBACK=0
fail() { echo "sandboxd-install-failed $1" >&2; [ "$ROLLBACK" = 0 ] || rollback; exit 1; }
# Runs a Docker call with a time limit; its output is never printed (it could quote image config).
d() { local t="$1"; shift; timeout --kill-after=10 "$t" "$DOCKER" "$@"; }
# Pre-review 1 (low): every systemctl call has a time limit too.
sc() { timeout --kill-after=10 120 "$SYSTEMCTL" "$@" >/dev/null 2>&1; }
# Pre-review 1 (medium): `enable --now` of a Type=simple unit succeeds even when the launcher exits at once, so a failure
# after the stop puts back what ran before: the unit, node, app and catalogue kept as `.old`, then a restart. A host with
# no previous install is left stopped and disabled, so a broken launcher never restart-loops. Best effort: it never fails.
# Pre-review of c2-b-ii-a-1 (lows 2, 5): an unproven rollback leaves a mark the next install refuses to run past
# (`previous-unproven`), so it never takes the unproven files for the previous install; the operator clears the host and
# the mark. The tags are kept only when a launcher may have run from them (`INSTALLED`, set just before the start).
# Codex PR426-r2 (2): the mark is written before the stop (see `ROLLBACK=1`) and removed only by a good install or a fully
# proved rollback, so a mark that cannot be written here never leaves an unproven host unmarked; this write only repeats it.
unproven() { { : > "$ROOT/rollback-unproven"; } 2>/dev/null; echo "sandboxd-install-rollback-unproven" >&2; }
rollback() {
  ROLLBACK=0
  # Pre-review 3 (low): a second signal never stops the rollback half-way.
  trap '' INT TERM HUP
  # Pre-review 2 (low): best effort means no step may end it, so `set -e` is off for the rest of the script (it exits next).
  set +e
  # Codex PR424-r3 (2), design note "The installer trusts only what it owns and has proved after its last act": files are
  # moved back only once the replacement launcher is proved stopped: a stop that succeeded (skipped only for a unit systemd
  # reads as `not-found`) and a state read as exactly `inactive` or `failed`. Without that proof nothing is moved, this
  # install's tags are kept (a launcher may run from them), and one more fixed line says so; the operator takes over.
  local f load state
  load="$(timeout --kill-after=10 30 "$SYSTEMCTL" show -p LoadState --value devos-sandboxd 2>/dev/null | tr -cd 'a-z-')"
  if [ "$load" != not-found ] && ! sc stop devos-sandboxd; then
    unproven; return 0
  fi
  state="$(timeout --kill-after=10 30 "$SYSTEMCTL" is-active devos-sandboxd 2>/dev/null)"
  case "$state" in inactive|failed) ;; *) unproven; return 0 ;; esac
  # Codex PR426-r1 (1), design note "Nothing is acted on until it is proved": every restore must succeed before this
  # install's tags are released or anything is started. A failed restore (catalogue, app, node, build record or unit) is
  # unproven: the host is marked, nothing restarts, and the tags are kept whenever a launcher may have run from them
  # (`INSTALLED`, set just before the start).
  local ok=1
  for f in node app catalogue.json; do
    if [ -e "$ROOT/$f.old" ]; then { rm -rf "${ROOT:?}/$f" && mv "$ROOT/$f.old" "$ROOT/$f"; } || ok=0; fi
  done
  # Codex PR424-r1 (6): the build record goes back with the files it describes.
  if [ "$RECORD_SAVED" = 1 ]; then
    if [ -e "$ROOT/installed-build.old" ]; then mv -f "$ROOT/installed-build.old" "$ROOT/installed-build" || ok=0; else rm -f "$ROOT/installed-build" || ok=0; fi
  fi
  if [ -e "$UNIT.old" ]; then mv -f "$UNIT.old" "$UNIT" || ok=0; fi
  if [ "$ok" != 1 ]; then unproven; return 0; fi
  sc daemon-reload || true
  # Proved stopped and every restore done: no launcher runs from this install's tags, so the EXIT trap removes them (on a
  # first install the new files stay on disk with the unit disabled; c2-b-ii-a-2 removes them).
  INSTALLED=0
  # Pre-review of the PR426-r2 fix (medium): the old launcher is never restarted into a RuntimeDirectory the check refused
  # (`RUNDIR_BAD`, set only by a refusal): the files are restored and the service stays stopped until the operator clears
  # the directory. A rollback that never reached the check restarts as before.
  if [ -e "$ROOT/node" ] && [ "$HAD_PREVIOUS" = 1 ] && [ "$RUNDIR_BAD" = 0 ]; then sc start devos-sandboxd || true
  elif [ "$RUNDIR_BAD" = 0 ] || [ "$HAD_PREVIOUS" != 1 ]; then sc disable devos-sandboxd || true; fi
  # Fully proved: the mark written before the stop goes (if it cannot be removed, the next install refuses: fail closed).
  rm -f "$ROOT/rollback-unproven" 2>/dev/null || true
}
HAD_PREVIOUS=0
RECORD_SAVED=0
RUNDIR_BAD=0

[ -n "$P" ] || [ "$(id -u)" -eq 0 ] || fail not-root
# Pre-review of the PR424-r2 fix (low 2): every step has a failure handler, so every failure prints its fixed line.
mkdir -p "$(dirname "$LOCK")" "$ROOT" || fail setup
exec 9>"$LOCK" || fail setup
flock -n 9 || fail locked
[ ! -e "$ROOT/rollback-unproven" ] || fail previous-unproven
# Codex PR426-r1 (2): decision B needs getfacl; a host without it is refused before anything is created or probed.
command -v "$GETFACL" >/dev/null 2>&1 || fail getfacl-missing

# Staging lives beside the target so the final swap is a rename on one filesystem; made after the lock (a second install
# never removes the first one's staging).
STAGE="$(mktemp -d "$ROOT/.stage-XXXXXX")" || fail setup
# PR424-r1 (3): an empty client configuration, inside the staging directory (removed on exit).
mkdir -m 0700 "$STAGE/docker-config" || fail setup
export DOCKER_CONFIG="$STAGE/docker-config"
# Pre-review 3 (medium), design note "The live catalogue's names never move": each install tags its images under a tag of
# its own (`:i-<build>`), so the names the running launcher's catalogue pins (`name@sha256:<old>`) stay resolvable through
# a failed install and a rollback. The previous install's tags are removed only after a good install; a failed install
# removes its own tags here.
BUILD="i-$(date -u +%Y%m%d%H%M%S)-$(od -An -N4 -tx1 /dev/urandom | tr -d ' \n')"
INSTALLED=0
cleanup() {
  rm -rf "$STAGE"; d 60 rm -f "$EXTRACT" >/dev/null 2>&1 || true
  if [ "$INSTALLED" = 0 ]; then d 60 rmi "ghcr.io/devos/sandbox-agent:$BUILD" "ghcr.io/devos/sandbox-egress:$BUILD" >/dev/null 2>&1 || true; fi
}
trap cleanup EXIT
# Pre-review 2 (low): a signal is a failure too, so after the stop it rolls back like any other.
trap 'fail interrupted' INT TERM HUP

# Decision D: the group, then the CLI's answer for a missing object.
if [ -z "$P" ]; then getent group devos-sandbox >/dev/null || groupadd --system devos-sandbox || fail group; fi
probe="devos-check-$(od -An -N8 -tx1 /dev/urandom | tr -d ' \n')"
d 60 rm -f "$probe" >/dev/null 2>&1 || fail rm-missing
d 60 network rm -f "$probe" >/dev/null 2>&1 || fail network-rm-missing
# M3.1 decision 2's shared egress bridge is c2-b-ii-a-2's (Codex PR424-r3 split); the interim role image serves no run.
# Decision B (pre-review 1, medium): the socket directory is made fresh on /run, so a default ACL on /run would be inherited
# by it and hand the new socket to whoever it names. Codex PR426-r1 (2), "Nothing is acted on until it is proved": the
# absence of a default ACL must be read, so a host without getfacl is refused (`getfacl-missing`, install the `acl` package).
acl="$(timeout 30 "$GETFACL" -d -c -p "$P/run" 2>/dev/null)" || fail run-acl-unreadable
[ -z "$(printf '%s' "$acl" | tr -d '[:space:]')" ] || fail run-default-acl

# Decision A: the launcher's build, extracted.
d 1800 build -q -f "$REPO/packages/sandbox/sandboxd.Dockerfile" --build-arg "NODE_IMAGE=$NODE_SLIM" -t devos-sandboxd-build:local "$REPO" >/dev/null 2>&1 || fail build-launcher
d 60 rm -f "$EXTRACT" >/dev/null 2>&1 || true
d 120 create --name "$EXTRACT" devos-sandboxd-build:local /node >/dev/null 2>&1 || fail extract
d 300 cp "$EXTRACT:/node" "$STAGE/node" >/dev/null 2>&1 || fail extract
d 300 cp "$EXTRACT:/app" "$STAGE/app" >/dev/null 2>&1 || fail extract
d 60 rm -f "$EXTRACT" >/dev/null 2>&1 || fail extract
[ -f "$STAGE/node" ] && [ -f "$STAGE/app/dist/sandboxd-main.js" ] || fail extract
chmod 0700 "$STAGE/node" || fail extract
timeout 30 "$STAGE/node" --version >/dev/null 2>&1 || fail node-version

# Decision C: the images, in their catalogue repositories under this install's own tag `:i-<build>` (local tags, never pushed
# or pulled; pre-review 3, "The live catalogue's names never move").
d 1800 build -q -f "$REPO/packages/sandbox/proxy.Dockerfile" --build-arg "NODE_IMAGE=$NODE_ALPINE" -t "ghcr.io/devos/sandbox-egress:$BUILD" "$REPO" >/dev/null 2>&1 || fail build-proxy
d 1800 build -q -f "$REPO/scripts/server/sandboxd/role.Dockerfile" --build-arg "NODE_IMAGE=$NODE_SLIM" -t "ghcr.io/devos/sandbox-agent:$BUILD" "$REPO/scripts/server/sandboxd" >/dev/null 2>&1 || fail build-role
# The digest of this install's own tag, in the catalogue's form `name@sha256:<digest>`.
digest() {
  local out
  out="$(d 60 image inspect --format '{{index .RepoDigests 0}}' "$1:$BUILD" 2>/dev/null)" || fail no-local-digest
  case "$out" in "$1"@sha256:*) printf '%s' "$out" ;; *) fail no-local-digest ;; esac
}
AGENT="$(digest ghcr.io/devos/sandbox-agent)"
EGRESS="$(digest ghcr.io/devos/sandbox-egress)"
# Pre-review 1 (high): each pinned image's own config is checked with the launcher's `checkImageConfig` (the rule every run's
# preflight applies), so an image every run would refuse is never installed. The config is read by its digest name and
# never printed.
config() { d 60 image inspect --format '{{json .Config}}' "$1" 2>/dev/null || fail image-config; }
AGENT_CFG="$(config "$AGENT")"
EGRESS_CFG="$(config "$EGRESS")"
AGENT_CFG="$AGENT_CFG" EGRESS_CFG="$EGRESS_CFG" timeout 30 "$STAGE/node" --input-type=module -e '
    const { checkImageConfig } = await import(process.argv[1]);
    checkImageConfig(process.env.AGENT_CFG, "sandbox");
    checkImageConfig(process.env.EGRESS_CFG, "proxy");
  ' "$STAGE/app/dist/index.js" >/dev/null 2>&1 || fail image-config

# The catalogue, checked by the package it will be read by, then installed by rename.
AGENT="$AGENT" EGRESS="$EGRESS" SRC="$REPO/scripts/server/sandboxd/catalogue.json" OUT="$STAGE/catalogue.json" \
  timeout 30 "$STAGE/node" --input-type=module -e '
    import { readFileSync, writeFileSync } from "node:fs";
    const { readCatalogue } = await import(process.argv[1]);
    const c = JSON.parse(readFileSync(process.env.SRC, "utf8"));
    for (const r of Object.keys(c.images)) { if (c.images[r] !== "ghcr.io/devos/sandbox-agent") process.exit(2); c.images[r] = process.env.AGENT; }
    if (c.proxyImage !== "ghcr.io/devos/sandbox-egress") process.exit(2);
    c.proxyImage = process.env.EGRESS;
    readCatalogue(c);
    writeFileSync(process.env.OUT, JSON.stringify(c, null, 2) + "\n", { mode: 0o600 });
  ' "$STAGE/app/dist/index.js" >/dev/null 2>&1 || fail catalogue

# The unit, then the swap (the service is stopped first: the real entry point never runs beside a live launcher). From the
# stop on, a failure rolls back (see `rollback`).
# Codex PR424-r2 (1)/(2), design note "Nothing the rollback trusts is made after the stop": the stale backups are removed
# and the unit's backup is made whole (temp file, then rename) while the previous launcher still runs, so a failure here
# stops nothing, and the rollback never moves a partial copy over a good unit.
rm -rf "$ROOT/node.old" "$ROOT/app.old" "$ROOT/catalogue.json.old" "$UNIT.old" "$UNIT.old.tmp" 2>/dev/null || fail backup
mkdir -p "$(dirname "$UNIT")" || fail unit
if [ -e "$UNIT" ]; then { cp -p "$UNIT" "$UNIT.old.tmp" && mv -f "$UNIT.old.tmp" "$UNIT.old"; } 2>/dev/null || fail backup; fi
# Pre-review 3 (low): a previous install is one that succeeded (its build record), not merely files a failed one left.
PREV_BUILD=""
if [ -f "$ROOT/installed-build" ]; then PREV_BUILD="$(head -c 64 "$ROOT/installed-build" | tr -cd 'a-z0-9-')" || fail record; HAD_PREVIOUS=1; fi
# Pre-review 4 (low 4): only a record in this script's own form names tags to remove.
[[ "$PREV_BUILD" =~ ^i-[0-9]{14}-[0-9a-f]{8}$ ]] || PREV_BUILD=""
# Codex PR426-r2 (2), design note "Nothing is acted on until it is proved": the recovery mark is written and read back
# before the stop, so every later failure (a restore that fails, a crash, a mark write that would fail by then) leaves the
# host marked, and the next install refuses (`previous-unproven`) instead of deleting the backups it would need.
{ : > "$ROOT/rollback-unproven"; } 2>/dev/null && [ -f "$ROOT/rollback-unproven" ] || fail mark
ROLLBACK=1
# Pre-review 2 (low) and Codex PR424-r1 (4): a stop that failed (a hung stop job cut by its timeout) may leave the old
# launcher serving, and its socket would pass the check below. So a failed stop fails the install, and the state must then
# read exactly `inactive` or `failed` (an unknown unit, a fresh host, reads `inactive`); no answer, or any other, fails it.
# Pre-review of the PR424-r1 fix (high): a fresh host has no unit loaded, and `systemctl stop` of a unit that is not
# loaded fails; so the stop is skipped only when systemd reads the unit as `not-found`. Any other answer, none included,
# needs a stop that succeeds.
load="$(timeout --kill-after=10 30 "$SYSTEMCTL" show -p LoadState --value devos-sandboxd 2>/dev/null | tr -cd 'a-z-' || true)"
[ "$load" = not-found ] || sc stop devos-sandboxd || fail stop
state="$(timeout --kill-after=10 30 "$SYSTEMCTL" is-active devos-sandboxd 2>/dev/null || true)"
case "$state" in inactive|failed) ;; *) fail stop ;; esac
# Codex PR426-r2 (1), decision B: systemd removes its RuntimeDirectory on stop (`RuntimeDirectoryPreserve=no`) but reuses
# one that is still there, ACL entries included. So after the proved stop that directory is either absent, or a real
# directory with no extended ACL entry (access or default; `getfacl -s` prints nothing for a base-only ACL); else refused.
RUNDIR="$P/run/devos-sandbox"
if [ -e "$RUNDIR" ] || [ -L "$RUNDIR" ]; then
  RUNDIR_BAD=1
  [ -d "$RUNDIR" ] && [ ! -L "$RUNDIR" ] || fail run-dir
  ext="$(timeout 30 "$GETFACL" -s -c -p "$RUNDIR" 2>/dev/null)" || fail run-dir-acl-unreadable
  [ -z "$(printf '%s' "$ext" | tr -d '[:space:]')" ] || fail run-dir-acl
  RUNDIR_BAD=0
fi
# A socket the stopped launcher left is never taken for the new one's (removed only once its directory is proved).
rm -f "$SOCKET" || fail stop
{ install -m 0644 "$REPO/scripts/server/sandboxd/devos-sandboxd.service" "$UNIT.tmp" && mv -f "$UNIT.tmp" "$UNIT"; } || fail unit
# Pre-review 1 (low): one guarded swap step; every move in it is undone by the rollback.
swap() {
  local f
  for f in node app catalogue.json; do
    if [ -e "$ROOT/$f" ]; then mv "$ROOT/$f" "$ROOT/$f.old" || return 1; fi
  done
  mv "$STAGE/node" "$ROOT/node" && mv "$STAGE/app" "$ROOT/app" && mv "$STAGE/catalogue.json" "$ROOT/catalogue.json" && chmod 0700 "$ROOT"
}
swap || fail swap
sc daemon-reload || fail daemon-reload
# PR424-r3 (2): from here a launcher may run from this install's tags, so the EXIT trap keeps them unless a rollback proves
# that launcher stopped.
INSTALLED=1
sc enable --now devos-sandboxd || fail start
# The start is judged by its socket: the launcher publishes it only after every start-up cleanup and the catalogue passed.
# PR424-r1 (5): while it waits, a launcher that is no longer active, or that systemd restarted (a start that failed and
# exited), fails the install at once. That `NRestarts` counts from this explicit start is an assumption, not verified here:
# it is checked live at the first install (M3.1 build record); if it is wrong, an upgrade fails closed, never falsely ok.
restarts() { timeout --kill-after=10 30 "$SYSTEMCTL" show -p NRestarts --value devos-sandboxd 2>/dev/null | tr -cd '0-9'; }
# Pre-review of the PR424-r1 fix (low 4): the ceiling is wall seconds (`SECONDS`), however long each state read takes.
until_s=$((SECONDS + SOCKET_WAIT))
until [ -S "$SOCKET" ]; do
  [ "$(timeout --kill-after=10 30 "$SYSTEMCTL" is-active devos-sandboxd 2>/dev/null || true)" = active ] || fail start-exited
  [ "$(restarts)" = 0 ] || fail start-exited
  [ "$SECONDS" -lt "$until_s" ] || fail no-socket
  sleep 1 || fail no-socket
done
# The socket is the new launcher's only while that launcher is still the one running.
[ "$(timeout --kill-after=10 30 "$SYSTEMCTL" is-active devos-sandboxd 2>/dev/null || true)" = active ] && [ "$(restarts)" = 0 ] || fail start-exited
# Codex PR424-r1 (6): the build record is part of the install. It is written while a failure still rolls back (the previous
# record kept as `.old` and put back by the rollback), so no install reports success without it, and a later upgrade
# always knows the launcher it would restore.
# Pre-review of the PR424-r1 fix (low 6): the previous record is copied whole (temp file, then rename) before the rollback
# is told to put it back, so no signal in between can delete a good record or restore a partial copy over it.
# Pre-review of the PR424-r2 fix (medium 1): this removal runs after the stop, so a failure here rolls back too.
rm -f "$ROOT/installed-build.old" "$ROOT/installed-build.old.tmp" 2>/dev/null || fail record
if [ -e "$ROOT/installed-build" ]; then
  { cp -p "$ROOT/installed-build" "$ROOT/installed-build.old.tmp" && mv -f "$ROOT/installed-build.old.tmp" "$ROOT/installed-build.old"; } 2>/dev/null || fail record
fi
RECORD_SAVED=1
{ printf '%s\n' "$BUILD" > "$ROOT/installed-build.tmp" && mv -f "$ROOT/installed-build.tmp" "$ROOT/installed-build"; } 2>/dev/null || fail record
ROLLBACK=0
# A good install removes the recovery mark (if it cannot, the next install refuses: fail closed).
rm -f "$ROOT/rollback-unproven" 2>/dev/null || true
rm -rf "$ROOT/node.old" "$ROOT/app.old" "$ROOT/catalogue.json.old" "$UNIT.old" "$ROOT/installed-build.old" || true
if [ -n "$PREV_BUILD" ] && [ "$PREV_BUILD" != "$BUILD" ]; then
  d 60 rmi "ghcr.io/devos/sandbox-agent:$PREV_BUILD" "ghcr.io/devos/sandbox-egress:$PREV_BUILD" >/dev/null 2>&1 || true
fi
echo "sandboxd-install-ok agent=${AGENT#*@} egress=${EGRESS#*@}"
