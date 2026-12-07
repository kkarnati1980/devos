#!/usr/bin/env bash
# DevOS — installer for the sandbox launcher devos-sandboxd (M3.1-c2-b-ii, DEVOS-290)
# Version: 1.0.0
# docs/modules/M3.1.md, design notes "The launcher runs on the host from a pinned build", "Images are pinned by their
# local id" and "One installer, idempotent, fail closed". Run by the server agent as root, from its checkout of a
# D1-passed SHA:
#   install.sh <checkout-dir> <sha>
# In order: the devos-sandbox group; the base-image pins; the launcher build, copied to releases/<content id> (the same
# source gives the same id, so a deploy that does not change the launcher neither copies nor restarts it); the proxy
# and role images, pinned by local id and tagged; catalogue.json (validated by readCatalogue of the release before it
# replaces the old one); the Docker missing-object check the sweep relies on; then the switch. A failure before the
# switch exits 1 with one "sandboxd-install-failed <step>" line and leaves the previous release, catalogue and unit in
# place. A failure during or after the switch leaves the marker sandboxd/restart-pending, so the next run reloads and
# restarts even if nothing else differs: the stored result is never "ok" while the old process serves new files.
# A second run with nothing changed changes nothing. Every external call has a timeout (ADR-0011). The two base-image
# pin files hold `unset` until the digests are recorded (DEVOS-290 checklist); until then every run fails `base-pin`
# and builds nothing. Never prints the model key or any env value.
set -euo pipefail
umask 077

SRC="${1:-}"; SHA="${2:-}"
DOCKER="${DOCKER:-docker}"
SYSTEMCTL="${SYSTEMCTL:-systemctl}"
GROUPADD="${GROUPADD:-groupadd}"
GETENT="${GETENT:-getent}"
CHOWN="${CHOWN:-chown}"
BUILD_TIMEOUT="${BUILD_TIMEOUT:-900}"
CALL_TIMEOUT="${CALL_TIMEOUT:-60}"
SYSTEMCTL_TIMEOUT="${SYSTEMCTL_TIMEOUT:-120}"
DIR="${DEVOS_DIR:-/root/.devos}"
UNIT_DIR="${UNIT_DIR:-/etc/systemd/system}"
SD="$DIR/sandboxd"
REL_ROOT="$SD/releases"
CUR="$SD/current"
PENDING="$SD/restart-pending"
CAT_DIR="$DIR/sandbox"
CAT="$CAT_DIR/catalogue.json"
UNIT="devos-sandboxd.service"
TMP="$(mktemp -d)"
CTR=""
STAGE=""
cleanup() {
  [[ -n "$CTR" ]] && timeout "$CALL_TIMEOUT" "$DOCKER" rm -f "$CTR" >/dev/null 2>&1 || true
  [[ -n "$STAGE" ]] && rm -rf "$STAGE"
  rm -rf "$TMP"
}
trap cleanup EXIT

fail() { rm -f "$CAT_DIR/.catalogue.json.new"; echo "sandboxd-install-failed $1"; exit 1; }
dk() { timeout "$CALL_TIMEOUT" "$DOCKER" "$@"; }
sc() { timeout "$SYSTEMCTL_TIMEOUT" "$SYSTEMCTL" "$@"; }
[[ -d "$SRC" && "$SHA" =~ ^[0-9a-f]{40}$ ]] || fail usage

# 1. The group the worker's socket access goes through (decision 1).
"$GETENT" group devos-sandbox >/dev/null 2>&1 || "$GROUPADD" --system devos-sandbox >/dev/null || fail group

# 2. The base images are pinned in the repo; without both pins nothing is built.
PIN="$(tr -d '[:space:]' < "$SRC/scripts/server/sandboxd/base-image" 2>/dev/null || true)"
[[ "$PIN" =~ ^node:22-bookworm-slim@sha256:[0-9a-f]{64}$ ]] || fail base-pin
PROXY_PIN="$(tr -d '[:space:]' < "$SRC/scripts/server/sandboxd/proxy-base-image" 2>/dev/null || true)"
[[ "$PROXY_PIN" =~ ^node:22-alpine@sha256:[0-9a-f]{64}$ ]] || fail base-pin

image_id() {  # dockerfile pin [target] -> prints the built image's local id (sha256:<64 hex>)
  local id
  timeout "$BUILD_TIMEOUT" "$DOCKER" build -q -f "$SRC/$1" --build-arg "NODE_IMAGE=$2" ${3:+--target "$3"} "$SRC" > "$TMP/id" 2>/dev/null || return 1
  id="$(tr -d '[:space:]' < "$TMP/id")"
  [[ "$id" =~ ^sha256:[0-9a-f]{64}$ ]] || return 1
  printf '%s' "$id"
}

# 3. The launcher build (cached by Docker), copied to the host under its content id. Only /node, /dist and
# /package.json are copied; the release is root-owned and not group- or world-writable, written under a temporary
# name and renamed.
OUT_ID="$(image_id packages/sandbox/sandboxd.Dockerfile "$PIN" out)" || fail launcher-build
REL="$REL_ROOT/${OUT_ID#sha256:}"
if [[ ! -d "$REL" ]]; then
  CTR="$(dk create "$OUT_ID" /node 2>/dev/null)" || fail launcher-copy
  [[ "$CTR" =~ ^[0-9a-f]{64}$ ]] || fail launcher-copy
  mkdir -p "$REL_ROOT" && chmod 0755 "$SD" "$REL_ROOT" || fail launcher-copy
  STAGE="$(mktemp -d "$REL_ROOT/.stage-XXXXXX")" || fail launcher-copy
  for p in node dist package.json; do dk cp "$CTR:/$p" "$STAGE/$p" >/dev/null 2>&1 || fail launcher-copy; done
  [[ -f "$STAGE/node" && -x "$STAGE/node" && -f "$STAGE/dist/sandboxd-main.js" && -f "$STAGE/dist/index.js" ]] || fail launcher-copy
  dk rm -f "$CTR" >/dev/null 2>&1 || true; CTR=""
  { "$CHOWN" -R 0:0 "$STAGE" && chmod -R go-w "$STAGE" && chmod 0755 "$STAGE" && mv -T "$STAGE" "$REL"; } || fail launcher-copy
  STAGE=""
fi

# 4. The proxy and role images, pinned by their local id. The tag keeps a dangling-image prune from removing them.
PROXY_ID="$(image_id packages/sandbox/proxy.Dockerfile "$PROXY_PIN")" || fail proxy-image
dk tag "$PROXY_ID" "devos/sandbox-egress:${PROXY_ID:7:12}" >/dev/null 2>&1 || fail proxy-image
ROLE_ID="$(image_id packages/sandbox/role.Dockerfile "$PIN")" || fail role-image
dk tag "$ROLE_ID" "devos/sandbox-role:${ROLE_ID:7:12}" >/dev/null 2>&1 || fail role-image

# 5. The catalogue: filled from the repo's template, accepted by readCatalogue of this release, written beside the old.
mkdir -p "$CAT_DIR" && chmod 0700 "$CAT_DIR" || fail catalogue
NEW="$CAT_DIR/.catalogue.json.new"
timeout "$CALL_TIMEOUT" "$REL/node" --input-type=module -e '
  const [tpl, out, role, proxy, dist] = process.argv.slice(1);
  const fs = await import("node:fs");
  const { readCatalogue } = await import(dist);
  const t = fs.readFileSync(tpl, "utf8");
  if (t.split("@ROLE_IMAGE@").length !== 4 || t.split("@PROXY_IMAGE@").length !== 2) process.exit(1);
  const c = JSON.parse(t.replaceAll("@ROLE_IMAGE@", role).replaceAll("@PROXY_IMAGE@", proxy));
  readCatalogue(c);
  fs.writeFileSync(out, JSON.stringify(c, null, 2) + "\n", { mode: 0o600 });
' "$SRC/scripts/server/sandboxd/catalogue.json" "$NEW" "$ROLE_ID" "$PROXY_ID" "$REL/dist/index.js" >/dev/null 2>&1 || fail catalogue

# 6. The sweep relies on `rm -f` and `network rm -f` of a missing object exiting 0 (c2 checklist).
MISSING="devos-sb-install-check-$SHA"
dk rm -f "$MISSING" >/dev/null 2>&1 || fail docker-missing
dk network rm -f "$MISSING" >/dev/null 2>&1 || fail docker-missing

# 7. Switch. The marker goes first when anything differs and is removed only after a successful restart, so a failure
# from here on is retried in full by the next run. Order: the release (its readCatalogue accepts the old catalogue
# too), the catalogue, the unit; then a daemon-reload, enable and restart.
changed=0
if [[ -e "$PENDING" || "$(readlink "$CUR" 2>/dev/null || true)" != "$REL" ]]; then changed=1; fi
if ! cmp -s "$NEW" "$CAT" || ! cmp -s "$SRC/scripts/server/sandboxd/$UNIT" "$UNIT_DIR/$UNIT"; then changed=1; fi
if [[ $changed -eq 1 ]]; then
  : > "$PENDING" || fail switch
  { ln -sfn "$REL" "$SD/.current.new" && mv -Tf "$SD/.current.new" "$CUR"; } || fail switch
  mv -f "$NEW" "$CAT" || fail catalogue
  { install -m 0644 "$SRC/scripts/server/sandboxd/$UNIT" "$UNIT_DIR/.$UNIT.new" && mv -f "$UNIT_DIR/.$UNIT.new" "$UNIT_DIR/$UNIT"; } || fail unit
  sc daemon-reload >/dev/null 2>&1 || fail unit
else
  rm -f "$NEW"
fi
sc enable "$UNIT" >/dev/null 2>&1 || fail enable
if [[ $changed -eq 1 ]] || ! sc is-active --quiet "$UNIT"; then
  sc restart "$UNIT" >/dev/null 2>&1 || fail restart
fi
rm -f "$PENDING"

# 8. Keep the current release and the newest other one (a fast rollback); remove the rest.
keep_prev="$(ls -1t "$REL_ROOT" 2>/dev/null | grep -Ex '[0-9a-f]{64}' | grep -vx "${REL##*/}" | head -n 1 || true)"
for d in "$REL_ROOT"/*; do
  n="${d##*/}"
  if [[ "$n" =~ ^[0-9a-f]{64}$ && "$n" != "${REL##*/}" && "$n" != "$keep_prev" ]]; then rm -rf "$d"; fi
done
echo "sandboxd-install-ok ${SHA:0:7} changed=$changed"
