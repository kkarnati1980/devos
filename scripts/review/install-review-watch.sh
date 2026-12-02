#!/usr/bin/env bash
# DevOS — install the review watcher on the DevOS server (DEVOS-60)
# Version: 1.2.0
# v1.2.0 (DEVOS-276, GI-3c): APP_ID=<digits> APP_KEY_FILE=<downloaded .pem> switches the watcher to App mode: the key
#   is checked, moved to /root/.devos/github-app-<id>.pem (600; the download is shredded), GITHUB_APP_ID/GITHUB_APP_KEY
#   go into github-review.env, and a JWT probe proves the App is installed on the repo and names its bot login.
# v1.1.1 (DEVOS-172): RETRY_FAILED=1 also clears the watcher's retry counters (fails, retry_at).
# v1.1.0: RETRY_FAILED=1 also clears the v1.1.0 per-SHA publication state (msg, state, commented, statused,
# published, label) of SHAs whose review could not run.
# v1.0.3 (first live tick, 5 Nov): the service runs with User=root, HOME=/root and a normal PATH. Under systemd's
# bare environment the runner's SSH fetch failed (Permission denied (publickey)), and codex needs HOME for its
# login. RETRY_FAILED=1 clears done-markers of SHAs whose review could not run, so they are reviewed again.
# v1.0.2: CI state is read via the Actions API (fine-grained tokens cannot hold Checks); probe Actions: Read.
# v1.0.1: the token check covers every read the watcher needs (pulls, check runs, statuses) and names the
# missing permission; Checks: Read added to the required list.
# Run as root from a checkout of this repo (interactive only for the first-time hidden token prompt):
#   ssh -t root@devos 'cd /root/devos-review && bash scripts/review/install-review-watch.sh'
# ROTATE_TOKEN=1 re-prompts. INTERVAL=3min sets the timer period. APP_ID=... APP_KEY_FILE=... sets up App mode.
# Installs: /root/.devos/bin/{review-commit.sh,review-watch.sh}, /root/.devos/github-review.env (600),
#           systemd devos-review-watch.service + .timer. Prints evidence; changes nothing else.
set -euo pipefail
DIR=/root/.devos
ENVF="$DIR/github-review.env"
SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
INTERVAL="${INTERVAL:-3min}"
pass() { printf '  \033[1;32mPASS\033[0m %s\n' "$*"; }
fail() { printf '  \033[1;31mFAIL\033[0m %s\n' "$*" >&2; exit 1; }
[[ "${EUID}" -eq 0 ]] || fail "run as root"
[[ -f "$SRC/review-watch.sh" && -f "$SRC/review-commit.sh" ]] || fail "run from a repo checkout"
[[ -s "$DIR/verdict.schema.json" ]] || fail "M0.3 review setup missing ($DIR/verdict.schema.json)"
command -v codex >/dev/null || fail "codex CLI missing (M0.3)"
apt-get install -y -qq jq curl >/dev/null

echo "==> 1/4 scripts"
install -d -m 700 "$DIR" "$DIR/bin"
install -m 700 "$SRC/review-commit.sh" "$DIR/bin/review-commit.sh"
install -m 700 "$SRC/review-watch.sh" "$DIR/bin/review-watch.sh"
bash -n "$DIR/bin/review-watch.sh" && pass "scripts installed to $DIR/bin"

echo "==> 2/4 GitHub token (hidden)"
if [[ ! -s "$ENVF" || "${ROTATE_TOKEN:-0}" == 1 ]]; then
  echo "  Fine-grained token, repository kkarnati1980/devos ONLY:"
  echo "  Pull requests: Read and write · Commit statuses: Read and write · Actions: Read · Contents: Read · Metadata: Read"
  read -rsp "  Paste the token (input hidden), then Enter: " T; echo
  [[ "$T" =~ ^(github_pat_|ghp_)[A-Za-z0-9_]{20,}$ ]] || { unset T; fail "that does not look like a GitHub token"; }
  # v1.2.0: App lines already in the file are kept when the token is rotated.
  ( umask 077; { printf 'GITHUB_REVIEW_TOKEN=%s\n' "$T"; grep -E '^GITHUB_APP_(ID|KEY|INSTALLATION_ID)=' "$ENVF" 2>/dev/null || true; } > "$ENVF.new" )
  mv "$ENVF.new" "$ENVF"; unset T
fi
chmod 600 "$ENVF"
TMP="$(mktemp -d)"; chmod 700 "$TMP"; trap 'rm -rf "$TMP"' EXIT
( umask 077; printf 'Authorization: Bearer %s\n' "$(sed -n 's/^GITHUB_REVIEW_TOKEN=//p' "$ENVF" | head -n1 | tr -d '\r\n')" > "$TMP/auth" )
probe() {  # path permission-name -> 200 or fail naming the missing permission
  local c
  c="$(curl -sS -o "$TMP/r" -w '%{http_code}' -H @"$TMP/auth" -H 'Accept: application/vnd.github+json' "https://api.github.com/repos/kkarnati1980/devos$1")"
  [[ "$c" == 200 ]] || fail "token cannot read $1 (HTTP $c) - add '$2' to the token (GitHub token settings, Edit; the token value stays the same)"
}
probe "/pulls?state=open" "Pull requests: Read and write"
n="$(jq length "$TMP/r")"
probe "/commits/main" "Contents: Read"
head="$(jq -r .sha "$TMP/r")"
probe "/actions/runs?head_sha=$head&per_page=1" "Actions: Read"
probe "/commits/$head/statuses" "Commit statuses: Read and write"
pass "token can read PRs ($n open), commits, workflow runs and statuses; file mode $(stat -c %a "$ENVF")"
echo "  (write access to comments and statuses is proven by the first real review, AT8)"

echo "==> 2b/4 GitHub App for codex-review (DEVOS-276)"
# Pre-review: the candidate id and key are probed first; nothing is written unless every probe passes.
envget() { sed -n "s/^$1=//p" "$ENVF" | head -n1 | tr -d '\r\n'; }
AID="$(envget GITHUB_APP_ID)"; KEYSRC="$(envget GITHUB_APP_KEY)"; AINST="$(envget GITHUB_APP_INSTALLATION_ID)"
if [[ -n "${APP_ID:-}${APP_KEY_FILE:-}" ]]; then
  [[ "${APP_ID:-}" =~ ^[1-9][0-9]{0,11}$ ]] || fail "APP_ID must be the App ID number from the App's settings page"
  [[ -f "${APP_KEY_FILE:-}" && ! -L "${APP_KEY_FILE:-}" ]] || fail "APP_KEY_FILE must be the path of the downloaded .pem file itself (not a link)"
  openssl pkey -in "$APP_KEY_FILE" -noout 2>/dev/null || fail "that file is not a private key (download it again from the App's settings page)"
  AID="$APP_ID"; KEYSRC="$APP_KEY_FILE"; AINST=""   # new App lines replace the old ones, installation id included
elif [[ -n "$AID$KEYSRC$AINST" ]]; then
  # Codex PR301-r1: a re-install checks the configuration the watcher will actually use, with the watcher's own rules.
  [[ "$AID" =~ ^[1-9][0-9]{0,11}$ ]] || fail "GITHUB_APP_ID in $ENVF is not a number: re-run with APP_ID and APP_KEY_FILE"
  [[ "$KEYSRC" =~ ^/[A-Za-z0-9._/-]+$ && "$KEYSRC" != *..* && -f "$KEYSRC" ]] || fail "GITHUB_APP_KEY in $ENVF is not a key file: re-run with APP_ID and APP_KEY_FILE"
  [[ "$(stat -c %a "$KEYSRC")" == 600 ]] || fail "the App key $KEYSRC must have mode 600 (the watcher refuses it): chmod 600 $KEYSRC"
  [[ -z "$AINST" || "$AINST" =~ ^[1-9][0-9]{0,15}$ ]] || fail "GITHUB_APP_INSTALLATION_ID in $ENVF is not a number"
fi
if [[ -n "$AID" ]]; then
  b64url() { openssl base64 -A | tr '+/' '-_' | tr -d '='; }
  now="$(date +%s)"
  jwt="$(printf '{"alg":"RS256","typ":"JWT"}' | b64url).$(printf '{"iat":%d,"exp":%d,"iss":"%s"}' "$((now - 60))" "$((now + 540))" "$AID" | b64url)"
  jwt="$jwt.$(printf '%s' "$jwt" | openssl dgst -sha256 -binary -sign "$KEYSRC" | b64url)"
  ( umask 077; printf 'Authorization: Bearer %s\n' "$jwt" > "$TMP/jwt" ); jwt=""
  c="$(curl -sS --max-time 30 -o "$TMP/app" -w '%{http_code}' -H @"$TMP/jwt" -H 'Accept: application/vnd.github+json' https://api.github.com/app)"
  [[ "$c" == 200 ]] || fail "GitHub refused the App key (HTTP $c): check the App ID and download a new private key; nothing was changed"
  slug="$(jq -r '.slug // empty' "$TMP/app")"
  c="$(curl -sS --max-time 30 -o "$TMP/inst" -w '%{http_code}' -H @"$TMP/jwt" -H 'Accept: application/vnd.github+json' https://api.github.com/repos/kkarnati1980/devos/installation)"
  rm -f "$TMP/jwt"
  [[ "$c" == 200 ]] || fail "the App is not installed on kkarnati1980/devos (HTTP $c): open the App's page, Install App, choose devos; nothing was changed"
  [[ "$(jq -r '.permissions.statuses // empty' "$TMP/inst")" == write ]] || fail "the App needs 'Commit statuses: Read and write' (App settings, Permissions); nothing was changed"
  [[ -z "$AINST" || "$(jq -r '.id // empty' "$TMP/inst")" == "$AINST" ]] || fail "GITHUB_APP_INSTALLATION_ID in $ENVF is not this App's installation on devos: re-run with APP_ID and APP_KEY_FILE"
  if [[ -n "${APP_KEY_FILE:-}" ]]; then
    # Codex PR301-r3: the key and the env lines switch together. The key goes to a per-App path through a rename, so
    # the active key is never overwritten by another App's; the env file then switches by rename; only after that
    # is the old App's key removed. An interruption at any point leaves a matching id and key in the env file. A tick
    # that read the old lines just before the switch may fail to mint once: no status is posted, and the next tick
    # publishes it (fail closed, behaviour 12).
    OLDKEY="$(envget GITHUB_APP_KEY)"
    APPKEY="$DIR/github-app-$APP_ID.pem"
    if [[ ! "$APP_KEY_FILE" -ef "$APPKEY" ]]; then   # same inode (Codex PR301-r1: hard links), not path strings
      install -m 600 "$APP_KEY_FILE" "$APPKEY.tmp" && mv -f "$APPKEY.tmp" "$APPKEY"
    fi
    chmod 600 "$APPKEY"
    ( umask 077; grep -v -E '^GITHUB_APP_(ID|KEY|INSTALLATION_ID)=' "$ENVF" > "$ENVF.new" || true
      printf 'GITHUB_APP_ID=%s\nGITHUB_APP_KEY=%s\n' "$APP_ID" "$APPKEY" >> "$ENVF.new" ); mv "$ENVF.new" "$ENVF"; chmod 600 "$ENVF"
    if [[ "$(realpath "$APP_KEY_FILE")" != "$(realpath "$APPKEY")" ]]; then
      if [[ "$APP_KEY_FILE" -ef "$APPKEY" ]]; then rm -f "$APP_KEY_FILE"   # a second hard link to the installed key: never shred (PR301-r2)
      else shred -u "$APP_KEY_FILE" 2>/dev/null || rm -f "$APP_KEY_FILE"; fi
    fi
    if [[ -n "$OLDKEY" && -f "$OLDKEY" && ! "$OLDKEY" -ef "$APPKEY" && "$OLDKEY" == "$DIR"/github-app*.pem ]]; then
      shred -u "$OLDKEY" 2>/dev/null || rm -f "$OLDKEY"   # the previous App's key, no longer named in the env file
    fi
    pass "App key stored as $APPKEY (mode $(stat -c %a "$APPKEY")); the downloaded copy is removed"
  fi
  pass "App mode on: codex-review is posted by ${slug}[bot] (send Claude this name)"
else
  echo "  App mode off: codex-review is posted with the personal token"
fi
if [[ "${RETRY_FAILED:-0}" == 1 ]]; then
  for f in "$DIR"/watch/*.done "$DIR"/watch/*.msg "$DIR"/watch/*.fails; do
    [[ -e "$f" ]] || continue
    sha="$(basename "${f%.*}")"
    [[ -s "$DIR/verdicts/$sha.json" ]] && continue
    [[ -e "$DIR/watch/$sha.pr" || -e "$DIR/watch/$sha.done" || -e "$DIR/watch/$sha.msg" || -e "$DIR/watch/$sha.fails" ]] || continue
    rm -f "$DIR/watch/$sha".{done,pr,label,msg,state,commented,statused,published,fails,retry_at,retry-closed}
    echo "  cleared failed attempt for ${sha:0:7}"
  done
fi
echo "==> 3/4 dry run"
"$DIR/bin/review-watch.sh" --dry-run 2>&1 | sed "s/^/  /"

echo "==> 4/4 systemd timer (every $INTERVAL)"
cat > /etc/systemd/system/devos-review-watch.service <<UNIT
[Unit]
Description=DevOS review watcher (Codex review on new PR heads)
After=network-online.target
[Service]
Type=oneshot
User=root
Environment=HOME=/root
Environment=PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
WorkingDirectory=/root
ExecStart=$DIR/bin/review-watch.sh
TimeoutStartSec=1200
UNIT
cat > /etc/systemd/system/devos-review-watch.timer <<UNIT
[Unit]
Description=Run the DevOS review watcher every $INTERVAL
[Timer]
OnBootSec=2min
OnUnitActiveSec=$INTERVAL
Persistent=true
[Install]
WantedBy=timers.target
UNIT
systemctl daemon-reload
systemctl enable --now devos-review-watch.timer >/dev/null
echo "  service-environment check (deploy-key fetch as the service would run it):"
if systemd-run --quiet --wait --pipe --collect -p User=root -E HOME=/root \
     -E PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin \
     /usr/bin/env GIT_SSH_COMMAND="ssh -i /root/.ssh/devos_ro -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new" \
     git -C /root/devos-review fetch -q origin > "$TMP/fetch.log" 2>&1; then
  pass "deploy-key fetch works under systemd"
else
  sed 's/^/    /' "$TMP/fetch.log"
  ls -l /root/.ssh/devos_ro /root/.ssh/known_hosts 2>&1 | sed 's/^/    /'
  fail "deploy-key fetch fails under systemd - send this output to Claude"
fi
systemctl list-timers devos-review-watch.timer --no-pager | sed 's/^/  /'
pass "timer enabled; logs: journalctl -u devos-review-watch -n 50"
echo "Uninstall: systemctl disable --now devos-review-watch.timer"
