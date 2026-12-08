#!/usr/bin/env bash
# M3.1 c2-b-ii-a (docs/modules/M3.1.md, decisions A–D): installs the sandbox launcher on the DevOS host from the checked-out,
# D1-passed SHA. Run as root by the server agent (decision E) with the service stopped, or by hand the same way.
#   1. one install at a time (flock), the devos-sandbox group, the Docker `rm -f` checks (decision D);
#   2. builds the launcher image from a base pinned by digest and extracts /node and /app into a staging directory (A);
#   3. builds the proxy image and the interim role image (role.Dockerfile, pinned base) and tags them with their catalogue
#      names (C);
#   4. pins each name to the digest Docker reports for the local image, checks each image's config with the launcher's
#      checkImageConfig, checks the catalogue with the built package's own
#      readCatalogue, and installs it 0600 by rename (C);
#   5. installs the unit, swaps the staged files into place, and starts the service.
# Every failure prints one fixed line `sandboxd-install-failed <reason>` on stderr and exits 1, quoting nothing from Docker.
# SANDBOXD_PREFIX, DOCKER and SYSTEMCTL exist only for the test (scripts/test/sandbox-install.test.mjs); the server agent
# never sets them.
set -euo pipefail
umask 077

# Base images, resolved in CI on 8 Dec 2026 (M3.1 build record, c2-b-ii-a): multi-arch index digests.
readonly NODE_SLIM='node:22-bookworm-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb'
readonly NODE_ALPINE='node:22-alpine@sha256:4e5e4d771c83a7427bf92fa7706b43a3bb0e0374ff2583319a4af2e46e05e694'

P="${SANDBOXD_PREFIX:-}"
DOCKER="${DOCKER:-docker}"
SYSTEMCTL="${SYSTEMCTL:-systemctl}"
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
ROOT="$P/root/.devos/sandbox"
UNIT="$P/etc/systemd/system/devos-sandboxd.service"
# Pre-review 1 (low): the lock lives in root's own directory, never in the world-writable /run/lock.
LOCK="$P/root/.devos/sandboxd-install.lock"
EXTRACT="devos-sandboxd-extract"

fail() { echo "sandboxd-install-failed $1" >&2; exit 1; }
# Runs a Docker call with a time limit; its output is never printed (it could quote image config).
d() { local t="$1"; shift; timeout --kill-after=10 "$t" "$DOCKER" "$@"; }

[ -n "$P" ] || [ "$(id -u)" -eq 0 ] || fail not-root
mkdir -p "$(dirname "$LOCK")" "$ROOT"
exec 9>"$LOCK"
flock -n 9 || fail locked

# Staging lives beside the target so the final swap is a rename on one filesystem; made after the lock (a second install
# never removes the first one's staging).
STAGE="$(mktemp -d "$ROOT/.stage-XXXXXX")"
cleanup() { rm -rf "$STAGE"; d 60 rm -f "$EXTRACT" >/dev/null 2>&1 || true; }
trap cleanup EXIT

# Decision D: the group, then the CLI's answer for a missing object.
if [ -z "$P" ]; then getent group devos-sandbox >/dev/null || groupadd --system devos-sandbox || fail group; fi
probe="devos-check-$(od -An -N8 -tx1 /dev/urandom | tr -d ' \n')"
d 60 rm -f "$probe" >/dev/null 2>&1 || fail rm-missing
d 60 network rm -f "$probe" >/dev/null 2>&1 || fail network-rm-missing

# Decision A: the launcher's build, extracted.
d 1800 build -q -f "$REPO/packages/sandbox/sandboxd.Dockerfile" --build-arg "NODE_IMAGE=$NODE_SLIM" -t devos-sandboxd-build:local "$REPO" >/dev/null 2>&1 || fail build-launcher
d 60 rm -f "$EXTRACT" >/dev/null 2>&1 || true
d 120 create --name "$EXTRACT" devos-sandboxd-build:local /node >/dev/null 2>&1 || fail extract
d 300 cp "$EXTRACT:/node" "$STAGE/node" >/dev/null 2>&1 || fail extract
d 300 cp "$EXTRACT:/app" "$STAGE/app" >/dev/null 2>&1 || fail extract
d 60 rm -f "$EXTRACT" >/dev/null 2>&1 || fail extract
[ -f "$STAGE/node" ] && [ -f "$STAGE/app/dist/sandboxd-main.js" ] || fail extract
chmod 0700 "$STAGE/node"
timeout 30 "$STAGE/node" --version >/dev/null 2>&1 || fail node-version

# Decision C: the images, under their catalogue names (local tags, never pushed or pulled).
d 1800 build -q -f "$REPO/packages/sandbox/proxy.Dockerfile" --build-arg "NODE_IMAGE=$NODE_ALPINE" -t ghcr.io/devos/sandbox-egress "$REPO" >/dev/null 2>&1 || fail build-proxy
d 1800 build -q -f "$REPO/scripts/server/sandboxd/role.Dockerfile" --build-arg "NODE_IMAGE=$NODE_SLIM" -t ghcr.io/devos/sandbox-agent "$REPO" >/dev/null 2>&1 || fail build-role
digest() {
  local out
  out="$(d 60 image inspect --format '{{index .RepoDigests 0}}' "$1" 2>/dev/null)" || fail no-local-digest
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

# The unit, then the swap (the service is stopped first: the real entry point never runs beside a live launcher).
"$SYSTEMCTL" stop devos-sandboxd >/dev/null 2>&1 || true
mkdir -p "$(dirname "$UNIT")"
install -m 0644 "$REPO/scripts/server/sandboxd/devos-sandboxd.service" "$UNIT.tmp" && mv -f "$UNIT.tmp" "$UNIT" || fail unit
rm -rf "$ROOT/node.old" "$ROOT/app.old"
[ ! -e "$ROOT/node" ] || mv "$ROOT/node" "$ROOT/node.old"
[ ! -e "$ROOT/app" ] || mv "$ROOT/app" "$ROOT/app.old"
mv "$STAGE/node" "$ROOT/node" && mv "$STAGE/app" "$ROOT/app" && mv -f "$STAGE/catalogue.json" "$ROOT/catalogue.json" || fail swap
chmod 0700 "$ROOT"
"$SYSTEMCTL" daemon-reload >/dev/null 2>&1 || fail daemon-reload
"$SYSTEMCTL" enable --now devos-sandboxd >/dev/null 2>&1 || fail start
rm -rf "$ROOT/node.old" "$ROOT/app.old"
echo "sandboxd-install-ok agent=${AGENT#*@} egress=${EGRESS#*@}"
