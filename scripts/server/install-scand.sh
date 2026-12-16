#!/usr/bin/env bash
# S6-c2-b-3b (docs/modules/S6.md, decision 20): installs the host scan service from the commit that is checked out here (a
# D1-passed SHA). Run as root, after the host review service: bash scripts/server/install-scand.sh
# This half does only what needs Docker: it builds the commit and writes the build to a new directory. The rest is
# packages/readiness/src/install.ts, run from that build. Interrupted at any point, it is safe to run again.
set -uo pipefail
umask 022
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
fail() { echo "scand-install-failed $1 live=unchanged" >&2; exit 1; }
NODE_IMAGE='node:22-bookworm-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb'
# Not under /root: the scans run as an account of their own, which reads the build.
ROOT=/opt/devos-scan

[ "$(id -u)" = 0 ] || fail not-root
cd "$(dirname "${BASH_SOURCE[0]}")/../.." || fail source
SHA="$(git rev-parse --verify HEAD)" && [[ "$SHA" =~ ^[0-9a-f]{40}$ ]] || fail source
mkdir -p "$ROOT/builds" && chown root:root "$ROOT" "$ROOT/builds" && chmod 755 "$ROOT" "$ROOT/builds" || fail setup
# One install at a time. The lock is held until the program below ends.
exec 9>>"$ROOT/install.lock" && chmod 600 "$ROOT/install.lock" || fail setup
flock -n 9 || fail locked

ID="${SHA:0:12}-$(date +%s)"
OUT="$ROOT/builds/$ID"
# The commit itself is the build's context, so nothing uncommitted or untracked can get in.
git archive --format=tar "$SHA" \
  | timeout --kill-after=30 1800 docker build --quiet --build-arg "NODE_IMAGE=$NODE_IMAGE" -f scripts/server/scand/scand.Dockerfile --output "type=local,dest=$OUT" - >/dev/null \
  || { rm -rf -- "$OUT"; fail docker-build; }
"$OUT/bin/node" --version >/dev/null 2>&1 || { rm -rf -- "$OUT"; fail node; }
exec env -i PATH="$PATH" LC_ALL=C.UTF-8 "$OUT/bin/node" "$OUT/app/dist/install-main.js"
