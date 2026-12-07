#!/usr/bin/env bash
# DevOS — installer for the sandbox launcher devos-sandboxd (M3.1-c2-b-ii, DEVOS-290)
# Version: 1.0.0
# docs/modules/M3.1.md, design notes "The launcher runs on the host from a pinned build", "Images are pinned by their
# local id" and "One installer, idempotent, fail closed". Run by the server agent as root, from its checkout of a
# D1-passed SHA:
#   install.sh <checkout-dir> <sha>
# In order: the devos-sandbox group; the base-image pin; the launcher build copied to releases/<sha>; the proxy and
# role images, pinned by local id; catalogue.json (validated by readCatalogue before it replaces the old one); the
# Docker missing-object check the sweep relies on; the unit; a restart only when something changed. Any failed step
# exits 1 with one "sandboxd-install-failed <step>" line and leaves the previous release, catalogue and unit in place.
# A second run with nothing changed changes nothing. The two base-image pin files hold `unset` until the digests are
# recorded (DEVOS-290 checklist); until then every run fails `base-pin` and builds nothing. Never prints the model key or any env value.
set -euo pipefail
umask 077

SRC="${1:-}"; SHA="${2:-}"
DOCKER="${DOCKER:-docker}"
SYSTEMCTL="${SYSTEMCTL:-systemctl}"
GROUPADD="${GROUPADD:-groupadd}"
GETENT="${GETENT:-getent}"
CHOWN="${CHOWN:-chown}"
DIR="${DEVOS_DIR:-/root/.devos}"
UNIT_DIR="${UNIT_DIR:-/etc/systemd/system}"
REL_ROOT="$DIR/sandboxd/releases"
CUR="$DIR/sandboxd/current"
CAT_DIR="$DIR/sandbox"
CAT="$CAT_DIR/catalogue.json"
UNIT="devos-sandboxd.service"
TMP="$(mktemp -d)"
CTR=""
cleanup() { [[ -n "$CTR" ]] && "$DOCKER" rm -f "$CTR" >/dev/null 2>&1 || true; rm -rf "$TMP"; }
trap cleanup EXIT

fail() { echo "sandboxd-install-failed $1"; exit 1; }
[[ -d "$SRC" && "$SHA" =~ ^[0-9a-f]{40}$ ]] || fail usage

# 1. The group the worker's socket access goes through (decision 1).
"$GETENT" group devos-sandbox >/dev/null 2>&1 || "$GROUPADD" --system devos-sandbox >/dev/null || fail group

# 2. The base image is pinned in the repo; without a pin nothing is built (the same SHA always builds the same base).
PIN="$(tr -d '[:space:]' < "$SRC/scripts/server/sandboxd/base-image" 2>/dev/null || true)"
[[ "$PIN" =~ ^node:22-bookworm-slim@sha256:[0-9a-f]{64}$ ]] || fail base-pin
PROXY_PIN="$(tr -d '[:space:]' < "$SRC/scripts/server/sandboxd/proxy-base-image" 2>/dev/null || true)"
[[ "$PROXY_PIN" =~ ^node:22-alpine@sha256:[0-9a-f]{64}$ ]] || fail base-pin

image_id() {  # dockerfile build-arg -> prints the built image's local id (sha256:<64 hex>)
  local id
  "$DOCKER" build -q -f "$SRC/$1" --build-arg "NODE_IMAGE=$2" ${3:+--target "$3"} "$SRC" > "$TMP/id" 2>/dev/null || return 1
  id="$(tr -d '[:space:]' < "$TMP/id")"
  [[ "$id" =~ ^sha256:[0-9a-f]{64}$ ]] || return 1
  printf '%s' "$id"
}

# 3. The launcher build, copied to the host. A release directory is written once, under a temporary name, then renamed.
REL="$REL_ROOT/$SHA"
if [[ ! -d "$REL" ]]; then
  OUT_ID="$(image_id packages/sandbox/sandboxd.Dockerfile "$PIN" out)" || fail launcher-build
  CTR="$("$DOCKER" create "$OUT_ID" /node 2>/dev/null)" || fail launcher-copy
  [[ "$CTR" =~ ^[0-9a-f]{64}$ ]] || fail launcher-copy
  mkdir -p "$REL_ROOT" && chmod 0755 "$DIR/sandboxd" "$REL_ROOT" || fail launcher-copy
  STAGE="$(mktemp -d "$REL_ROOT/.stage-XXXXXX")" || fail launcher-copy
  if ! "$DOCKER" cp "$CTR:/." "$STAGE/" >/dev/null 2>&1 || [[ ! -x "$STAGE/node" || ! -f "$STAGE/dist/sandboxd-main.js" ]]; then
    rm -rf "$STAGE"; fail launcher-copy
  fi
  "$DOCKER" rm -f "$CTR" >/dev/null 2>&1 || true; CTR=""
  "$CHOWN" -R 0:0 "$STAGE" && chmod -R go-w "$STAGE" && chmod 0755 "$STAGE" && mv -T "$STAGE" "$REL" || { rm -rf "$STAGE"; fail launcher-copy; }
fi

# 4. The proxy and role images, pinned by their local id.
PROXY_ID="$(image_id packages/sandbox/proxy.Dockerfile "$PROXY_PIN")" || fail proxy-image
ROLE_ID="$(image_id packages/sandbox/role.Dockerfile "$PIN")" || fail role-image

# 5. The catalogue: filled from the repo's template, accepted by readCatalogue of this release, then renamed into place.
mkdir -p "$CAT_DIR" && chmod 0700 "$CAT_DIR" || fail catalogue
NEW="$CAT_DIR/.catalogue.json.new"
"$REL/node" --input-type=module -e '
  const [tpl, out, role, proxy, dist] = process.argv.slice(1);
  const fs = await import("node:fs");
  const { readCatalogue } = await import(dist);
  const t = fs.readFileSync(tpl, "utf8");
  if (t.split("@ROLE_IMAGE@").length !== 4 || t.split("@PROXY_IMAGE@").length !== 2) process.exit(1);
  const c = JSON.parse(t.replaceAll("@ROLE_IMAGE@", role).replaceAll("@PROXY_IMAGE@", proxy));
  readCatalogue(c);
  fs.writeFileSync(out, JSON.stringify(c, null, 2) + "\n", { mode: 0o600 });
' "$SRC/scripts/server/sandboxd/catalogue.json" "$NEW" "$ROLE_ID" "$PROXY_ID" "$REL/dist/index.js" >/dev/null 2>&1 \
  || { rm -f "$NEW"; fail catalogue; }

# 6. The sweep relies on `rm -f` and `network rm -f` of a missing object exiting 0 (c2 checklist).
MISSING="devos-sb-install-check-$SHA"
"$DOCKER" rm -f "$MISSING" >/dev/null 2>&1 || { rm -f "$NEW"; fail docker-missing; }
"$DOCKER" network rm -f "$MISSING" >/dev/null 2>&1 || { rm -f "$NEW"; fail docker-missing; }

# 7. Switch, each only when it differs, in an order where every intermediate state is one a restart can serve or
# refuses cleanly: the release first (its readCatalogue accepts the old catalogue too), then the catalogue, then the
# unit. Restart only when one of them changed, or when the service is not running.
changed=0
if [[ "$(readlink "$CUR" 2>/dev/null || true)" != "$REL" ]]; then
  ln -sfn "$REL" "$DIR/sandboxd/.current.new" && mv -Tf "$DIR/sandboxd/.current.new" "$CUR" || { rm -f "$NEW"; fail switch; }
  changed=1
fi
if cmp -s "$NEW" "$CAT"; then rm -f "$NEW"; else mv -f "$NEW" "$CAT" || fail catalogue; changed=1; fi
if ! cmp -s "$SRC/scripts/server/sandboxd/$UNIT" "$UNIT_DIR/$UNIT"; then
  install -m 0644 "$SRC/scripts/server/sandboxd/$UNIT" "$UNIT_DIR/.$UNIT.new" && mv -f "$UNIT_DIR/.$UNIT.new" "$UNIT_DIR/$UNIT" || fail unit
  "$SYSTEMCTL" daemon-reload >/dev/null 2>&1 || fail unit
  changed=1
fi
"$SYSTEMCTL" enable "$UNIT" >/dev/null 2>&1 || fail enable
if [[ $changed -eq 1 ]] || ! "$SYSTEMCTL" is-active --quiet "$UNIT"; then
  "$SYSTEMCTL" restart "$UNIT" >/dev/null 2>&1 || fail restart
fi
echo "sandboxd-install-ok ${SHA:0:7} changed=$changed"
