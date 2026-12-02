#!/usr/bin/env bash
# DevOS — review watcher: run the Codex review automatically on each new PR head (DEVOS-60)
# Version: 1.7.0
# v1.7.0 (DEVOS-276, GI-3c): App mode. When github-review.env has any GITHUB_APP_* line (complete: an App id and a mode-600
#   PEM key path, or no `codex-review` status is posted), every `codex-review` status is posted with a short-lived installation token of that GitHub App (an RS256
#   JWT signed with openssl, swapped for a token scoped to this repo and statuses: write), so the `main` ruleset can
#   pin `codex-review` to the App and GitHub refuses one posted by anyone else. Reads, comments, the heartbeat and
#   the ci-gate re-run keep the personal token. A configured but broken App fails closed: the status is not posted
#   (publication is retried on later ticks) and is never posted with the personal token instead.
# v1.6.0 (DEVOS-195): a head whose only red runs are the floor-guard and ci-gate workflows (matched by file path,
#   conclusion failure, floor-guard among them) is reviewed, so Codex can write FLOOR-GUARD KEEP lines. After a
#   PASS with a KEEP line on such a head, the failed ci-gate run is re-run once (token needs Actions: write;
#   a refused POST is logged and retried on later ticks). Any other red or unfinished run still waits. --dry-run writes no state (Codex PR121-r1).
# v1.5.0 (DEVOS-172): a review that could not run (runner exit without a stored verdict, e.g. "Quota exceeded")
# is retried with a bounded back-off instead of being final for that SHA. Attempt k failing (k < REVIEW_RETRY_MAX,
# default 3) stores <sha>.fails=k and <sha>.retry_at = now + REVIEW_RETRY_BASE * 2^(k-1) seconds (default 600,
# capped at REVIEW_RETRY_CAP, default 3600) and sets `codex-review` = pending; no comment is posted and the round
# number is not used up. The head is a candidate again once retry_at has passed. Only the last attempt posts the
# "could not run" report and the final `error` status, as before. Only a FAST failure is retried (the runner ran
# under REVIEW_RETRY_FAST seconds, default 120: quota, auth, fetch errors, before Codex answers). A slow failure
# (Codex ran, then timed out or its verdict failed validation) was a paid run, so it stays final at once
# (pre-review finding 1, review cost rule). A pending retry whose SHA is no longer any open PR's head is closed
# with an `error` status, so no stale "retry in …" status is left behind.
# v1.4.1 (DEVOS-106): a verdict comment whose POST timed out on our side is not posted again if GitHub completed
# it: before a retry, the PR's comments are read, and one with the same first line and commit counts as posted.
# v1.4.0 (DEVOS-116): the longest-waiting head is reviewed first. A head's first-green time is stored
# (<sha>.green) and the tick reviews the candidate with the oldest one (then the lower PR number), instead of
# the first one in GitHub's newest-first list, so older PRs no longer starve. Still one review per tick.
# v1.3.0 (DEVOS-105, after the DEVOS-101 stall): heartbeat. About once an hour (HEARTBEAT_SECONDS, default 3600)
# a completed tick sets the commit status `codex-review-watch` = success on the head of main, with the time, the
# open-PR count and how many wait for green CI. A heartbeat older than 2 hours means the watcher is down, which the
# runners can see without server access. A failed heartbeat post never fails the tick; --dry-run posts nothing.
# Every GitHub call now has a timeout (ADR-0011: connect 10 s, total GH_TIMEOUT, default 30 s).
# v1.2.0 (DEVOS-115, 12 Nov 2026): the repo is public, so only PRs whose head is in kkarnati1980/devos and
# whose author is on REVIEW_AUTHORS (default: kkarnati1980) are reviewed or published on. A fork or
# stranger's PR is logged once per head as "external PR, not reviewed" and nothing is posted on it.
# v1.1.3 (DEVOS-113): gh_all merges list pages through temp files, never as a jq argument (128 KiB limit).
# v1.1.2 (Codex PR9-r4): a stored manual verdict records its PR number before publishing, so the drain can
# complete it after the PR moves on.
# v1.1.1 (Codex PR9-r3): pending publications are drained for every stored SHA, including ones a PR has
# moved past; at most one review runs per tick, so the runner's 900 s limit always fits inside the service's
# 1200 s TimeoutStartSec; verdict comments are redacted like runner logs.
# v1.1.0 (Codex PR9-r2): publication is tracked per SHA (comment and status separately) and retried on
# later ticks until both succeed, so a transient API failure never loses a verdict; open PRs and workflow
# runs are read across all pages.
# v1.0.2: CI state comes from the Actions API (workflow runs for the head SHA, latest run per workflow);
# fine-grained personal tokens cannot hold Checks: Read, so the check-runs API is not used. Needs Actions: Read.
# v1.0.1 (first server run, 5 Nov 2026): log() writes to stderr, so API errors are visible instead of being
# captured into variables; an unreadable check-runs API is reported as a token problem, not as "CI not green".
#
# Runs on the DevOS server from a systemd timer (installed by install-review-watch.sh). Each tick:
#   1. lists open, non-draft PRs on kkarnati1980/devos whose head is in that repo and whose author is on
#      REVIEW_AUTHORS (v1.2.0); any other PR is logged once and nothing is posted on it;
#   2. for each PR whose head SHA has no stored verdict yet, and whose CI check runs have all
#      completed successfully per the Actions API (Codex never sees failing code — PRD build loop step 4), reads the
#      contract path from the PR body line `Review-Contract: docs/modules/<id>.md`;
#   3. runs /root/.devos/bin/review-commit.sh main <sha> <contract> PR<n>-r<k> (unchanged M0.3 runner:
#      read-only deploy key, pristine checkout, schema-validated verdict per SHA);
#   4. posts the verdict as a PR comment and sets the commit status `codex-review` on that SHA.
# D1 is unchanged: Codex reviews the exact SHA; merging still needs green CI + PASS on that SHA.
#
# Usage:  review-watch.sh [--dry-run]     (--dry-run: report what would be reviewed, change nothing)
# Token:  /root/.devos/github-review.env (600), GITHUB_REVIEW_TOKEN=..., fine-grained, devos repo only:
#         Pull requests RW, Commit statuses RW, Actions R, Contents R, Metadata R. Read with sed, never sourced,
#         passed to curl via a 600 header file, never printed.
#         App mode (v1.7.0): GITHUB_APP_ID=<digits>, GITHUB_APP_KEY=/root/.devos/github-app-<id>.pem (600) and optionally
#         GITHUB_APP_INSTALLATION_ID=<digits> in the same file; `codex-review` is then posted by the App.
set -euo pipefail

REPO="kkarnati1980/devos"
API="${GITHUB_API:-https://api.github.com}"
DIR="${DEVOS_DIR:-/root/.devos}"
RUNNER="${REVIEW_RUNNER:-$DIR/bin/review-commit.sh}"
VDIR="$DIR/verdicts"
STATE="$DIR/watch"
ENVF="$DIR/github-review.env"
DRY=0; [[ "${1:-}" == "--dry-run" ]] && DRY=1
GH_TIMEOUT="${GH_TIMEOUT:-30}"; [[ "$GH_TIMEOUT" =~ ^[1-9][0-9]{0,3}$ ]] || GH_TIMEOUT=30

REVIEW_RETRY_MAX="${REVIEW_RETRY_MAX:-3}";   [[ "$REVIEW_RETRY_MAX" =~ ^[1-9]$ ]] || REVIEW_RETRY_MAX=3
REVIEW_RETRY_BASE="${REVIEW_RETRY_BASE:-600}"; [[ "$REVIEW_RETRY_BASE" =~ ^[1-9][0-9]{0,4}$ ]] || REVIEW_RETRY_BASE=600
REVIEW_RETRY_FAST="${REVIEW_RETRY_FAST:-120}"; [[ "$REVIEW_RETRY_FAST" =~ ^[0-9]{1,4}$ ]] || REVIEW_RETRY_FAST=120
REVIEW_RETRY_CAP="${REVIEW_RETRY_CAP:-3600}";  [[ "$REVIEW_RETRY_CAP" =~ ^[1-9][0-9]{0,5}$ ]] || REVIEW_RETRY_CAP=3600
log() { printf '%s %s\n' "$(date -u +%FT%TZ)" "$*" >&2; }
REVIEW_AUTHORS="${REVIEW_AUTHORS:-kkarnati1980}"   # space-separated GitHub logins whose PRs are reviewed
trusted_pr() {  # one PR object on stdin -> 0 only when its head is in $REPO and its author is on REVIEW_AUTHORS
  jq -e --arg r "$REPO" --arg a " $REVIEW_AUTHORS " \
    '((.head.repo.full_name // "") == $r) and ((.user.login // "") as $u | $u != "" and ($u | test("^[A-Za-z0-9-]+$"))
      and ($a | contains(" " + $u + " ")))' >/dev/null
}
die() { log "ERROR $*"; exit 1; }
install -d -m 700 "$STATE"
exec 8>"$STATE/watch.lock"
flock -n 8 || { log "previous tick still running; skipping"; exit 0; }

umask 077   # Codex PR301-r2: every file the watcher writes (responses, state) is mode 600
TMP="$(mktemp -d)"; chmod 700 "$TMP"; trap 'rm -rf "$TMP"' EXIT
[[ -s "$ENVF" ]] || die "missing $ENVF (run install-review-watch.sh)"
# Codex PR303-r1: the env file is read exactly once per tick, into a private snapshot, and every setting (the token
# and the App lines) comes from that snapshot. A read error stops the tick before any credential is loaded, so the
# token and the App-mode test can never come from two different reads of the file (fail closed).
ENVS="$TMP/env"
cat -- "$ENVF" > "$ENVS" 2>/dev/null || die "cannot read $ENVF; no status posted this tick"
( umask 077; printf 'Authorization: Bearer %s\n' "$(sed -n 's/^GITHUB_REVIEW_TOKEN=//p' "$ENVS" | head -n1 | tr -d '\r\n')" > "$TMP/auth" )
# v1.7.0 (DEVOS-276): App mode settings, read by name like the token; never sourced, never printed.
envval() { sed -n "s/^$1=//p" "$ENVS" | head -n1 | tr -d '\r\n'; }
APP_ID="$(envval GITHUB_APP_ID)"; APP_KEY="$(envval GITHUB_APP_KEY)"; APP_INST="$(envval GITHUB_APP_INSTALLATION_ID)"
# Codex PR301-r4: App mode is on when the env file has ANY GITHUB_APP_* line, set or empty. An incomplete App config
# then fails closed in app_mint (no status is posted); it never falls back to the personal token.
# grep: 0 = a line was found, 1 = none; anything else is a read error and stops the tick (never "no App lines").
APP_MODE=0; APP_RC=0; grep -q -E '^GITHUB_APP_' "$ENVS" || APP_RC=$?
case "$APP_RC" in 0) APP_MODE=1 ;; 1) ;; *) die "cannot read the App settings in $ENVF; no status posted this tick" ;; esac
# Codex PR303-r2: GH_AUTH selects the header file for one call only (a command prefix). An inherited value from the
# service environment is dropped here, and gh_api accepts only the watcher's own header files, so no outside value
# can ever pick the identity a request is sent under.
unset GH_AUTH
gh_api() {  # method path [json-body-file] -> body on stdout; non-2xx is an error. GH_AUTH: header file (default: token)
  local method="$1" path="$2" body="${3:-}" code
  case "${GH_AUTH:-}" in ""|"$TMP/jwtauth"|"$TMP/appauth") ;; *) log "refusing an unknown auth header file: $method $path"; return 1 ;; esac
  local args=(-sS --connect-timeout 10 --max-time "$GH_TIMEOUT" -o "$TMP/resp" -w '%{http_code}' -X "$method" -H @"${GH_AUTH:-$TMP/auth}"
              -H 'Accept: application/vnd.github+json' -H 'X-GitHub-Api-Version: 2022-11-28')
  [[ -n "$body" ]] && args+=(-H 'Content-Type: application/json' --data-binary @"$body")
  GH_LAST_CODE=""   # rule 9: the HTTP status of the last request, empty when no complete response arrived
  code="$(curl "${args[@]}" "$API$path")" || { log "curl failed: $method $path"; return 1; }
  [[ "$code" =~ ^[0-9]{3}$ ]] && GH_LAST_CODE="$code"
  [[ "$code" =~ ^2 ]] || { log "HTTP $code: $method $path"; return 1; }
  cat "$TMP/resp"
}
redact() { sed -E 's/(sk-[A-Za-z0-9_*.-]{6})[A-Za-z0-9_*.-]*/\1[redacted]/g; s/(gh[pousr]_|github_pat_)[A-Za-z0-9_]+/\1[redacted]/g'; }

# All pages of a list endpoint. path must already contain '?'. key: JSON field holding the array ('' = top level).
# v1.1.3: pages are merged through temp files, never passed as a jq argument. A page larger than the kernel's
# per-argument limit (128 KiB; 15 open PRs with long bodies on 11 Nov) made `jq --argjson` fail with
# "Argument list too long", the list came back empty, and no PR was reviewed (DEVOS-113).
gh_all() {
  local path="$1" key="$2" page=1 n acc chunk
  acc="$(mktemp "$TMP/all.XXXXXX")"; chunk="$(mktemp "$TMP/page.XXXXXX")"
  printf '[]' > "$acc"
  while :; do
    gh_api GET "${path}&per_page=100&page=${page}" > "$chunk" || { rm -f "$acc" "$chunk"; return 1; }
    if [[ -n "$key" ]]; then jq -c ".${key}" "$chunk" > "$chunk.k" && mv "$chunk.k" "$chunk" || { rm -f "$acc" "$chunk"; return 1; }; fi
    jq -c -s '.[0] + .[1]' "$acc" "$chunk" > "$acc.n" && mv "$acc.n" "$acc" || { rm -f "$acc" "$chunk"; return 1; }
    n="$(jq 'length' "$chunk")"
    if (( n < 100 )) || (( page >= 30 )); then break; fi
    page=$((page + 1))
  done
  cat "$acc"; rm -f "$acc" "$chunk"
}

FG_WF=".github/workflows/floor-guard.yml"   # DEVOS-195: matched by file path, never by workflow name
CG_WF=".github/workflows/ci-gate.yml"
ci_green() {  # sha -> 0 green; 1 not green; 3 cannot read workflow runs (token lacks Actions: Read);
              # 4 reviewable: every red run is floor-guard or ci-gate with conclusion failure, floor-guard among them
  # All DevOS CI is GitHub Actions. Take the latest run of each workflow for this SHA (all pages); every one
  # must have completed with success/skipped/neutral, and there must be at least one.
  local runs
  runs="$(gh_all "/repos/$REPO/actions/runs?head_sha=$1" workflow_runs)" || return 3
  if jq -e '[group_by(.workflow_id)[] | max_by(.created_at)] as $latest
         | ($latest | length) > 0 and all($latest[]; .status == "completed"
           and (.conclusion == "success" or .conclusion == "skipped" or .conclusion == "neutral"))' \
     <<<"$runs" >/dev/null; then return 0; fi
  # DEVOS-195: a head held only by the floor guard (and the ci-gate aggregator that reflects it) is reviewed, so
  # Codex can write FLOOR-GUARD KEEP lines. Any other red, or any unfinished run, still waits.
  if jq -e --arg fg "$FG_WF" --arg cg "$CG_WF" '[group_by(.workflow_id)[] | max_by(.created_at)] as $latest
         | [$latest[] | select((.status == "completed"
             and (.conclusion == "success" or .conclusion == "skipped" or .conclusion == "neutral")) | not)] as $red
         | all($red[]; .status == "completed" and .conclusion == "failure" and (.path == $fg or .path == $cg))
           and any($red[]; .path == $fg)' <<<"$runs" >/dev/null; then
    # The failed ci-gate run to re-run after a PASS with Keeps (none when ci-gate is not red).
    jq -r --arg cg "$CG_WF" '[group_by(.workflow_id)[] | max_by(.created_at)][]
         | select(.path == $cg and .conclusion == "failure") | .id' <<<"$runs" | head -n1 > "$TMP/cigate.$1"
    return 4
  fi
  return 1
}

# DEVOS-195: after a PASS whose Summary has FLOOR-GUARD KEEP lines on a head reviewed with the floor guard red,
# re-run that head's whole ci-gate run once (needs Actions: write). DEVOS-243: the whole run (/rerun), never
# rerun-failed-jobs, so the kk-answers job (DEVOS-239) runs again and reads KK's current answers instead of
# handing ci-gate its earlier, successful output. ci-gate passes only if the Keeps are valid
# (GI-1d). A failed POST is retried on later ticks; <sha>.cigate-rerun marks it done.
rerun_cigate() {  # sha
  local sha="$1" id
  [[ -s "$STATE/$sha.fgred" && ! -e "$STATE/$sha.cigate-rerun" && -s "$VDIR/$sha.json" ]] || return 0
  [[ "$(jq -r .verdict "$VDIR/$sha.json")" == "PASS" ]] || return 0
  # A here-string, not a pipe: grep -q exiting early must not fail a pipefail pipeline (pre-review L2).
  grep -q 'FLOOR-GUARD KEEP ' <<<"$(jq -r .summary "$VDIR/$sha.json")" || return 0
  id="$(cat "$STATE/$sha.fgred")"
  [[ "$id" =~ ^[0-9]{1,20}$ ]] || { log "${sha:0:7}: no ci-gate run to re-run"; [[ $DRY -eq 1 ]] || touch "$STATE/$sha.cigate-rerun"; return 0; }
  # Pre-review L1: a run that is no longer failed (re-run by hand, or in progress) is never POSTed again.
  local conc
  conc="$(gh_api GET "/repos/$REPO/actions/runs/$id" | jq -r '"\(.status) \(.conclusion)"')" || { log "${sha:0:7}: cannot read ci-gate run $id; retry next tick"; return 0; }
  if [[ "$conc" != "completed failure" ]]; then
    log "${sha:0:7}: ci-gate run $id is '$conc', not failed; no re-run needed"
    [[ $DRY -eq 1 ]] || touch "$STATE/$sha.cigate-rerun"
    return 0
  fi
  if [[ $DRY -eq 1 ]]; then log "${sha:0:7}: WOULD re-run ci-gate run $id"; return 0; fi
  printf '{}' > "$TMP/rerun.json"
  if gh_api POST "/repos/$REPO/actions/runs/$id/rerun" "$TMP/rerun.json" >/dev/null; then
    touch "$STATE/$sha.cigate-rerun"; log "${sha:0:7}: re-ran ci-gate run $id after a PASS with FLOOR-GUARD KEEP"
  else
    log "${sha:0:7}: ci-gate re-run failed (the token needs 'Actions: Read and write'); retry next tick"
  fi
}

# v1.7.0 (DEVOS-276, GI-3c): the App's installation token, minted for each codex-review post into $TMP/appauth (mode 600).
# GitHub App auth: a JWT (RS256, iss = App id, iat 60 s back for clock drift, exp 9 min ahead; GitHub allows 10)
# signed with the App's private key, then POST /app/installations/<id>/access_tokens, narrowed to this repo and
# statuses: write. The JWT and the token only ever live in mode-600 files under the mode-700 $TMP.
b64url() { openssl base64 -A | tr '+/' '-_' | tr -d '='; }
# Codex PR303-r2: `app_mint` runs in an `||`/`&&` list, where Bash ignores errexit, so (1) every step in it checks its
# own status, (2) the attempt marker is written BEFORE the mint, so a tick mints at most once whatever happens, and
# (3) the header is written to a temp file and renamed into place, and it counts only when its bytes are exactly the
# header that was minted: Codex PR303-r3, a shape check cannot tell a shortened token or trailing bytes from the
# real one, so the mint keeps the SHA-256 of the exact header (in memory only, never the token) and every use
# compares the file against it. Any difference, of any length or content, means no App token this tick.
APP_HDR_SUM=""
# Codex PR305-r2: a token GitHub issued that may still be live (its revoke failed, or the watcher refused or could not
# store it, so it cannot be revoked) is recorded in $STATE/app-token-live-until with its expiry (GitHub: 1 hour; 65
# minutes are kept). No review runs until that time has passed, on this tick or any later one.
APP_LIVE_FILE="$STATE/app-token-live-until"
app_unrevoked() { rec_write "$APP_LIVE_FILE" "$(( $(date +%s) + 3900 ))" || { log "App mode: cannot record a live token; stopping the tick"; exit 1; }; }
# Rule 9 (Codex PR305-r3): the record is written AHEAD of the token exchange, not after a detected failure. Before
# the POST that can issue a token, $STATE/app-token-pending gets that token's expiry (now + 65 minutes); it is
# removed only after GitHub has confirmed the revoke (DELETE /installation/token returned 2xx) and the header file
# is gone. So any token whose revoke was not confirmed (an exchange that timed out after GitHub issued it, a crash
# or kill between issue and revoke, a failed revoke, a failed write of any record) leaves a live record behind. If
# the pending record cannot be written, no exchange is attempted. A pending record from an earlier attempt is
# folded into app-token-live-until (the later expiry wins) before it is overwritten, so it is never lost.
APP_PEND_FILE="$STATE/app-token-pending"
# Codex PR305-r4: one strict reader and one verified writer for both records, so no caller parses or writes one by
# hand. A record counts only when it is a regular file (not a symlink, not a directory) whose whole content is one
# line of 1 to 12 digits; anything else that exists is malformed and counts as live. A write goes to a fresh temp
# file in $STATE, is renamed with `mv -T` (never into a directory standing at the record's path), and is read back
# through the same reader; a write counts only when the read-back value is the value written.
REC_RE=$'^[1-9][0-9]{0,11}\n$'   # no leading zero, so bash arithmetic never reads a record as octal
rec_read() {  # file -> prints the expiry; 1 when absent; 2 when it exists but is malformed or unreadable
  local c
  [[ -e "$1" || -L "$1" ]] || return 1
  [[ -f "$1" && ! -L "$1" ]] || return 2
  c="$(head -c 32 -- "$1" 2>/dev/null && printf x)" || return 2
  c="${c%x}"
  [[ "$c" =~ $REC_RE ]] || return 2
  # Command substitution drops NUL bytes: the file's own size must equal what was read, so a NUL never passes.
  [[ "$(stat -c %s -- "$1" 2>/dev/null)" == "${#c}" ]] || return 2
  printf '%s' "${c%$'\n'}"
}
rec_write() {  # file value -> 0 only when the record at file now reads back as value
  local tmpf v rc=0
  tmpf="$(mktemp -- "$STATE/.rec.XXXXXX" 2>/dev/null)" || return 1
  # sync: the write-ahead record is on disk before the exchange, so a power loss cannot drop it.
  if printf '%s\n' "$2" > "$tmpf" && sync -- "$tmpf" && mv -fT -- "$tmpf" "$1" 2>/dev/null && sync -- "$STATE"; then
    v="$(rec_read "$1")" || rc=$?
    (( rc == 0 )) && [[ "$v" == "$2" ]] && return 0
  fi
  rm -f -- "$tmpf"; return 1
}
rec_live() {  # file -> 0 while the expiry it records is in the future, or it exists but is malformed
  local v rc=0
  v="$(rec_read "$1")" || rc=$?
  (( rc != 1 )) || return 1
  (( rc != 2 )) || return 0
  (( $(date +%s) < 10#$v ))
}
rec_or_live() {  # file -> the expiry it records; 0 when absent; now + 65 min when malformed
  local v rc=0
  v="$(rec_read "$1")" || rc=$?
  case "$rc" in 0) printf '%s' "$v" ;; 1) printf 0 ;; *) printf '%s' "$(( $(date +%s) + 3900 ))" ;; esac
}
app_token_live() { rec_live "$APP_LIVE_FILE" || rec_live "$APP_PEND_FILE"; }   # -> 0 while a token may still be valid
app_pending_begin() {  # -> 0 once the write-ahead record for the token about to be issued is durable; 1: do not mint
  local old cur
  if [[ -e "$APP_PEND_FILE" || -L "$APP_PEND_FILE" ]]; then
    old="$(rec_or_live "$APP_PEND_FILE")"; cur="$(rec_or_live "$APP_LIVE_FILE")"
    (( 10#$old > 10#$cur )) || old="$cur"
    rec_write "$APP_LIVE_FILE" "$old" || { log "App mode: cannot fold an earlier pending token record; not minting"; return 1; }
  fi
  rec_write "$APP_PEND_FILE" "$(( $(date +%s) + 3900 ))" || { log "App mode: cannot write the pending token record; not minting"; return 1; }
}
app_hdr_ok() { [[ -n "$APP_HDR_SUM" && -f "$TMP/appauth" ]] && [[ "$(sha256sum < "$TMP/appauth" | cut -d' ' -f1)" == "$APP_HDR_SUM" ]]; }
app_iso_ok() { if [[ -z "$ISO_OK" ]]; then if reviewer_isolated; then ISO_OK=1; else ISO_OK=0; fi; fi; [[ "$ISO_OK" == 1 ]]; }  # cached per tick
ISO_OK=""   # Codex PR305-r2: the probe's result for this tick, so no App token is ever minted while isolation is broken
app_token() {  # -> 0 with a fresh, valid $TMP/appauth; 1 (logged) when the App is misconfigured, GitHub refuses or a write fails
  # Codex PR305-r1: a token is minted for each status post and dropped (revoked, deleted) right after it, so no token
  # exists while the review runner runs. A failed mint marks the tick: no further mint is tried until the next tick.
  if [[ -e "$TMP/appmint-failed" ]]; then return 1; fi
  app_iso_ok || { : > "$TMP/appmint-failed"; return 1; }
  : > "$TMP/appmint-failed" || { log "App mode: cannot write the attempt marker"; return 1; }
  app_mint || { APP_HDR_SUM=""; rm -f "$TMP/appauth" "$TMP/appauth.new" "$TMP/jwtauth"; return 1; }
  app_hdr_ok || { app_unrevoked; APP_HDR_SUM=""; rm -f "$TMP/appauth"; log "App mode: the installation token header is not well formed"; return 1; }
  rm -f "$TMP/appmint-failed"
}
app_drop() {  # revoke the installation token (best effort; it would expire within the hour) and delete its header
  local revoked=0
  if app_hdr_ok; then
    if GH_AUTH="$TMP/appauth" gh_api DELETE "/installation/token" >/dev/null; then revoked=1
    else app_unrevoked; log "App mode: could not revoke the installation token; no review until it expires"; fi
  fi
  rm -f "$TMP/appauth" "$TMP/resp"; APP_HDR_SUM=""
  [[ ! -e "$TMP/appauth" ]] || return 1
  # Rule 9: only a confirmed revoke, with the header gone, clears the write-ahead record.
  if (( revoked )); then rm -f -- "$APP_PEND_FILE" || { log "App mode: cannot clear the pending token record; stopping the tick"; exit 1; }; fi
}
# Rule 8 (Codex PR305-r1): the review runner (Codex reads untrusted PR content) must not be able to read or reach the
# App's credentials, the watcher's state or its code. A mount namespace alone is not enough: a root runner keeps
# CAP_SYS_ADMIN (it can unmount) and can read the watcher's files through /proc/<pid>/root. So the boundary is a
# **uid**: App mode runs the runner only through the launcher part (b) (DEVOS-279) installs at $DIR/bin/review-isolated,
# `review-isolated <app-key> <env-file> <tick-dir> -- <command...>`, which runs the command as a dedicated unprivileged
# user with no capabilities and no_new_privs. The watcher does not trust the launcher's word: before each review it
# runs a probe through the same launcher, and the probe must show (1) a non-root uid that owns none of the key, the
# env file, the tick dir, $DIR, the launcher or this script; (2) CapEff 0 and NoNewPrivs 1; (3) no read of the key,
# the env file, any $DIR/github-app-*.pem, or the same paths through /proc/<parent>/root, and no listing of the tick
# dir; (4) no write to the launcher, its directory, $DIR or this script. No launcher, a symlink, or any failed check
# means no review, no token and no status this tick (fail closed; no round is used, so it is retried).
ISOLATE="$DIR/bin/review-isolated"; ISO_KEY=/dev/null
SELF="$(readlink -f -- "${BASH_SOURCE[0]}")"
isolate_probe='key="$1" envf="$2" tmp="$3" iso="$4" self="$5" dir="$6" runner="$7"; shift 7; me="$(id -u)"
# "$@": every $DIR/github-app-*.pem and every file under $DIR/bin, listed by the watcher (the reviewer cannot list $DIR)
no() { echo "$*"; exit 1; }
[[ "$me" =~ ^[0-9]+$ && "$me" != 0 ]] || no "runs as root"
grep -Eq "^CapEff:[[:space:]]*0+$" /proc/self/status || no "has capabilities"
grep -Eq "^NoNewPrivs:[[:space:]]*1$" /proc/self/status || no "can gain privileges"
for f in "$key" "$envf" "$tmp" "$dir" "$iso" "$self" "$runner" "$dir/verdict.schema.json" "$@"; do [[ "$(stat -c %u -- "$f" 2>/dev/null)" != "$me" ]] || no "owns $f"; done
for f in "$key" "$envf" "/proc/$PPID/root$key" "/proc/$PPID/root$envf" "/proc/1/root$key" "$@"; do
  [[ "$f" == /dev/null || "$f" == "$dir/bin/"* || "$(head -c 64 -- "$f" 2>/dev/null | wc -c)" == 0 ]] || no "readable: $f"
done
[[ -z "$(ls -A -- "$tmp" 2>/dev/null)" && -z "$(ls -A -- "/proc/$PPID/root$tmp" 2>/dev/null)" ]] || no "readable: $tmp"
for f in "$iso" "${iso%/*}" "$dir" "$self" "$runner" "$dir/verdict.schema.json" "$@"; do [[ ! -w "$f" ]] || no "writable: $f"; done
exit 0'
reviewer_isolated() {  # -> 0 only when a probe through the launcher shows the runner cannot reach the credentials
  local out f extra=()
  [[ -f "$ISOLATE" && ! -L "$ISOLATE" && -x "$ISOLATE" ]] || { ISO_OK=0; log "App mode: no reviewer isolation launcher at $ISOLATE (DEVOS-279); not reviewing"; return 1; }
  # A key setting that names no file: the probe still proves every $DIR/github-app-*.pem unreadable.
  # Codex PR305-r4: a key setting that names something which exists but is not a plain regular file at its own real
  # path (a symlink, a path through a symlinked directory, a device, a directory, a path the checks reject) could
  # hide a readable key from the probe, so it stops the review. Only a setting that names nothing at all (empty or
  # missing: no key can be read through it) falls back to /dev/null; the $DIR keys are probed either way.
  ISO_KEY=/dev/null
  if [[ -n "$APP_KEY" && ( -e "$APP_KEY" || -L "$APP_KEY" ) ]]; then
    [[ "$APP_KEY" =~ ^/[A-Za-z0-9._/-]+$ && "$APP_KEY" != *..* && -f "$APP_KEY" && ! -L "$APP_KEY" && "$(readlink -f -- "$APP_KEY")" == "$APP_KEY" ]] \
      || { ISO_OK=0; log "App mode: GITHUB_APP_KEY is not a plain file at its real path; not reviewing"; return 1; }
    ISO_KEY="$APP_KEY"
  fi
  # Root lists what the reviewer cannot: every App key under $DIR (a key setting that names no file still leaves the
  # real key protected) and every file under $DIR/bin (code root runs; the runner itself is checked by its path).
  for f in "$DIR"/github-app-*.pem "$DIR"/bin/*; do [[ -e "$f" || -L "$f" ]] && extra+=("$f"); done
  out="$("$ISOLATE" "$ISO_KEY" "$ENVF" "$TMP" -- bash -c "$isolate_probe" probe "$ISO_KEY" "$ENVF" "$TMP" "$ISOLATE" "$SELF" "$DIR" "$RUNNER" "${extra[@]}" 2>&1)" \
    || { ISO_OK=0; log "App mode: the reviewer isolation probe failed (${out:0:200}); not reviewing"; return 1; }
  [[ "$ISO_OK" != 0 ]] || return 1   # a failed probe earlier in the tick stands
  ISO_OK=1
}
app_mint() {
  [[ "$APP_ID" =~ ^[1-9][0-9]{0,11}$ ]] || { log "App mode: GITHUB_APP_ID is not a number"; return 1; }
  [[ "$APP_KEY" =~ ^/[A-Za-z0-9._/-]+$ && "$APP_KEY" != *..* && -f "$APP_KEY" && -r "$APP_KEY" ]] || { log "App mode: GITHUB_APP_KEY is not a readable file path"; return 1; }
  [[ "$(stat -c %a "$APP_KEY")" == 600 ]] || { log "App mode: the App key file must have mode 600"; return 1; }
  [[ -z "$APP_INST" || "$APP_INST" =~ ^[1-9][0-9]{0,15}$ ]] || { log "App mode: GITHUB_APP_INSTALLATION_ID is not a number"; return 1; }
  local now hdr pl sig inst repo_name="${REPO#*/}"
  now="$(date +%s)"
  hdr="$(printf '{"alg":"RS256","typ":"JWT"}' | b64url)"
  pl="$(printf '{"iat":%d,"exp":%d,"iss":"%s"}' "$((now - 60))" "$((now + 540))" "$APP_ID" | b64url)"
  sig="$(printf '%s.%s' "$hdr" "$pl" | openssl dgst -sha256 -binary -sign "$APP_KEY" 2>/dev/null | b64url)"
  [[ -n "$sig" ]] || { log "App mode: cannot sign the JWT with the App key"; return 1; }
  ( umask 077; printf 'Authorization: Bearer %s.%s.%s\n' "$hdr" "$pl" "$sig" > "$TMP/jwtauth" ) || { log "App mode: cannot write the JWT header"; return 1; }
  inst="$APP_INST"
  if [[ -z "$inst" ]]; then
    # Rule 7: the id is checked by jq on the decoded JSON value; only its digits ever reach the shell.
    inst="$(set -o pipefail; GH_AUTH="$TMP/jwtauth" gh_api GET "/repos/$REPO/installation" | jq -er '.id | select(type == "number" and . >= 1 and . < 1e16 and . == floor) | tostring' 2>/dev/null)" || { rm -f "$TMP/jwtauth"; log "App mode: the App is not installed on $REPO (or the JWT was refused)"; return 1; }
    [[ "$inst" =~ ^[1-9][0-9]{0,15}$ ]] || { rm -f "$TMP/jwtauth"; log "App mode: bad installation id"; return 1; }
  fi
  jq -n --arg r "$repo_name" '{repositories: [$r], permissions: {statuses: "write"}}' > "$TMP/tokreq.json" || { rm -f "$TMP/jwtauth"; log "App mode: cannot write the token request"; return 1; }
  # Codex PR303-r5, rule 7: the token never passes through a shell variable. Command substitution drops NUL bytes
  # and trailing newlines, so a value checked there is not the value GitHub sent. jq checks the decoded JSON string
  # itself (a string of 20 to 4096 visible ASCII characters, no space or control character; rule 6 assumes no
  # other format) and writes the header line; `tee` stores that exact byte stream and `sha256sum` fingerprints the
  # same stream (rule 5). No regex anchors are used, because Oniguruma's `^`/`$` also match at a newline.
  app_pending_begin || { rm -f "$TMP/jwtauth"; return 1; }   # rule 9: write-ahead, before any token can exist
  # Not in a subshell, so GH_LAST_CODE survives: only a complete 4xx answer proves GitHub issued no token (rule 9).
  local om rc=0; om="$(umask)"; umask 077
  GH_AUTH="$TMP/jwtauth" gh_api POST "/app/installations/$inst/access_tokens" "$TMP/tokreq.json" > "$TMP/tokresp" || rc=$?
  umask "$om"
  if (( rc != 0 )); then
    rm -f "$TMP/jwtauth" "$TMP/tokresp" "$TMP/resp"
    if [[ "$GH_LAST_CODE" =~ ^4[0-9][0-9]$ ]]; then rm -f -- "$APP_PEND_FILE" || { log "App mode: cannot clear the pending token record; stopping the tick"; exit 1; }
    else log "App mode: the token exchange ended without a clear answer; a token may have been issued, so no review until it expires"; fi
    log "App mode: no installation token (check the App's 'Commit statuses: Read and write' permission)"; return 1
  fi
  rm -f "$TMP/jwtauth" "$TMP/resp"
  APP_HDR_SUM="$(set -o pipefail; umask 077; jq -n -j '[inputs] | if length != 1 then error("not one JSON text") else .[0].token end | if type == "string" and length >= 20 and length <= 4096 and (explode | all(. >= 33 and . <= 126)) then "Authorization: Bearer \(.)\n" else error("unsafe token") end' "$TMP/tokresp" 2>/dev/null | tee "$TMP/appauth.new" | sha256sum | cut -d' ' -f1)" || APP_HDR_SUM=""
  rm -f "$TMP/tokresp"
  [[ "$APP_HDR_SUM" =~ ^[0-9a-f]{64}$ ]] || { app_unrevoked; APP_HDR_SUM=""; rm -f "$TMP/appauth.new"; log "App mode: no installation token (check the App's 'Commit statuses: Read and write' permission)"; return 1; }
  mv -f -- "$TMP/appauth.new" "$TMP/appauth" || { app_unrevoked; log "App mode: cannot store the installation token"; return 1; }
}

set_status() {  # sha state description
  jq -n --arg s "$2" --arg d "${3:0:140}" '{state: $s, context: "codex-review", description: $d}' > "$TMP/status.json"
  if (( APP_MODE )); then
    # GI-3c: in App mode `codex-review` is only ever posted by the App, never with the personal token as a fallback.
    app_token || { log "codex-review status not posted: App mode is set but no App token"; return 1; }
    local rc=0
    GH_AUTH="$TMP/appauth" gh_api POST "/repos/$REPO/statuses/$1" "$TMP/status.json" >/dev/null || rc=$?
    app_drop || { log "App mode: cannot delete the installation token header; stopping the tick"; exit 1; }
    return "$rc"
  else
    gh_api POST "/repos/$REPO/statuses/$1" "$TMP/status.json" >/dev/null
  fi
}

comment() {  # pr markdown-file
  jq -Rs '{body: .}' "$2" > "$TMP/comment.json"
  gh_api POST "/repos/$REPO/issues/$1/comments" "$TMP/comment.json" >/dev/null
}

# Per-SHA state in $STATE:
#   <sha>.pr / <sha>.label   PR number and review label, written when the review runs
#   <sha>.msg                the comment to publish (verdict or could-not-run report)
#   <sha>.state              final status to publish: "<success|failure|error> <description>"
#   <sha>.commented, <sha>.statused   publication steps that succeeded (each done exactly once)
#   <sha>.published          both done; <sha>.done is the v1.0.x equivalent
#   <sha>.fails, <sha>.retry_at   v1.5.0: failed attempts so far, and the epoch before which no retry runs
#   <sha>.retry-closed       v1.5.0: the pending retry of a superseded SHA was closed with an error status
published() { [[ -e "$STATE/$1.published" || -e "$STATE/$1.done" ]]; }
already_commented() {  # pr sha -> 0 posted; 1 not on the PR; 2 cannot read the comments (do not POST this tick)
  # Only a comment by the watcher's own account counts (REVIEW_BOT_LOGIN, default the repo owner whose token posts),
  # so another user's copy of the first line can never stand in for the verdict.
  local pr="$1" sha="$2" head cs
  head="$(head -n1 "$STATE/$sha.msg")"
  cs="$(gh_all "/repos/$REPO/issues/$pr/comments?per_page=100" '')" || return 2
  # Codex PR52-r5: gh_all stops at 30 pages; a list that reached the cap may be truncated, so it proves nothing.
  (( $(jq 'length' <<<"$cs") < 3000 )) || return 2
  jq -e --arg h "$head" --arg c "- **Commit:** \`$sha\`" --arg bot "${REVIEW_BOT_LOGIN:-kkarnati1980}" \
    'any(.[]; ((.user.login // "") == $bot) and ((.body // "") | startswith($h) and contains($c)))' <<<"$cs" >/dev/null && return 0
  return 1
}

publish() {  # pr sha -> 0 when comment and final status are both posted (retried on later ticks otherwise)
  local pr="$1" sha="$2" st desc
  [[ -s "$STATE/$sha.msg" && -s "$STATE/$sha.state" ]] || { log "PR #$pr ${sha:0:7}: nothing to publish"; return 1; }
  # Codex PR305-r3, behaviour 12: in App mode nothing is published (no comment, no status) while reviewer isolation
  # is not proven this tick. Every path that publishes (a stored verdict, a retry, the drain) comes through here.
  if (( APP_MODE )) && ! app_iso_ok; then log "PR #$pr ${sha:0:7}: App mode without working reviewer isolation; publication left for a later tick"; return 1; fi
  local seen=1
  if [[ ! -e "$STATE/$sha.commented" && -e "$STATE/$sha.comment-tried" ]]; then
    set +e; already_commented "$pr" "$sha"; seen=$?; set -e
    if [[ $seen -eq 0 ]]; then
      # DEVOS-106: an earlier POST timed out on our side but GitHub completed it; never post the verdict twice.
      log "PR #$pr ${sha:0:7}: verdict comment already on the PR (earlier POST completed after its timeout)"
      touch "$STATE/$sha.commented"
    elif [[ $seen -eq 2 ]]; then
      log "PR #$pr ${sha:0:7}: cannot check the PR's comments; comment retry deferred to the next tick"
    fi
  fi
  if [[ ! -e "$STATE/$sha.commented" && $seen -ne 2 ]]; then
    : > "$STATE/$sha.comment-tried"
    if comment "$pr" "$STATE/$sha.msg"; then touch "$STATE/$sha.commented"; else log "PR #$pr ${sha:0:7}: comment failed; will retry"; fi
  fi
  if [[ ! -e "$STATE/$sha.statused" ]]; then
    read -r st desc < "$STATE/$sha.state"
    if set_status "$sha" "$st" "$desc"; then touch "$STATE/$sha.statused"; else log "PR #$pr ${sha:0:7}: status failed; will retry"; fi
  fi
  if [[ -e "$STATE/$sha.commented" && -e "$STATE/$sha.statused" ]]; then touch "$STATE/$sha.published"; return 0; fi
  return 1
}

verdict_msg() {  # sha label contract -> writes <sha>.msg and <sha>.state from the stored verdict
  local sha="$1" label="$2" contract="$3" v
  v="$(jq -r .verdict "$VDIR/$sha.json")"
  {
    printf '### Codex review %s — **%s**\n\n' "$label" "$v"
    printf -- '- **Commit:** `%s`\n- **Contract:** `%s`\n- **Summary:** %s\n\n' "$sha" "$contract" "$(jq -r .summary "$VDIR/$sha.json")"
    if [[ "$(jq '.findings | length' "$VDIR/$sha.json")" -gt 0 ]]; then
      printf '| Severity | File:line | Evidence | Consequence |\n|---|---|---|---|\n'
      jq -r '.findings[] | "| \(.severity) | `\(.file):\(.line)` | \(.evidence | gsub("\\|"; "\\\\|") | gsub("\n"; " ")) | \(.consequence | gsub("\\|"; "\\\\|") | gsub("\n"; " ")) |"' "$VDIR/$sha.json"
      printf '\n'
    fi
    printf 'Merge gate (D1): green CI **and** a PASS on this exact SHA. Verdict stored on the server as `verdicts/%s.json`.\n' "$sha"
  } | redact > "$STATE/$sha.msg"
  if [[ "$v" == "PASS" ]]; then echo "success Codex PASS ($label)" > "$STATE/$sha.state"
  else echo "failure Codex CHANGES_REQUESTED ($label)" > "$STATE/$sha.state"; fi
}

waiting=0           # PRs whose CI is not green yet (heartbeat)
unreadable=0        # PRs whose workflow runs could not be read (heartbeat)
tick_now="$(date +%s)" # DEVOS-116 pre-review: one clock read per tick, so heads first seen green together tie
cands=()            # DEVOS-116: green, unreviewed heads: "<first-green epoch> <pr> <sha> <contract>"
declare -A tried=() # SHAs whose publication was attempted this tick
declare -A heads=() # DEVOS-172: head SHAs of open, trusted PRs this tick
prs="$(gh_all "/repos/$REPO/pulls?state=open" '')" || die "cannot list PRs"
count="$(jq 'length' <<<"$prs")"
log "open PRs: $count"

for i in $(seq 0 $((count - 1))); do
  pr="$(jq -r ".[$i].number" <<<"$prs")"
  sha="$(jq -r ".[$i].head.sha" <<<"$prs")"
  draft="$(jq -r ".[$i].draft" <<<"$prs")"
  contract="$(jq -r ".[$i].body // \"\"" <<<"$prs" | sed -n 's/^[[:space:]]*Review-Contract:[[:space:]]*\(docs\/[A-Za-z0-9._/-]*\.md\)[[:space:]]*$/\1/p' | head -n1)"
  [[ "$sha" =~ ^[0-9a-f]{40}$ ]] || { log "PR #$pr: bad head sha"; continue; }
  # DEVOS-115: never review, publish or drain for a PR from a fork or an author not on REVIEW_AUTHORS.
  if ! jq -c ".[$i]" <<<"$prs" | trusted_pr; then
    if [[ ! -e "$STATE/$sha.external" ]]; then
      log "PR #$pr ${sha:0:7}: external PR, not reviewed"
      [[ $DRY -eq 1 ]] || : > "$STATE/$sha.external"
    fi
    continue
  fi
  heads[$sha]=1
  if [[ "$draft" == "true" ]]; then log "PR #$pr ${sha:0:7}: draft, skipped"; continue; fi
  if published "$sha"; then log "PR #$pr ${sha:0:7}: already reviewed and published"; rerun_cigate "$sha"; continue; fi

  # Reviewed (or could not run) earlier, but publication is incomplete: publish again, never re-review.
  if [[ -s "$STATE/$sha.msg" ]]; then
    tried[$sha]=1
    if [[ $DRY -eq 1 ]]; then log "PR #$pr ${sha:0:7}: WOULD retry publication"; continue; fi
    if publish "$pr" "$sha"; then log "PR #$pr ${sha:0:7}: publication completed"; rerun_cigate "$sha"; fi
    continue
  fi
  # A stored verdict without a message (e.g. from a manual run): build the message and publish it.
  if [[ -s "$VDIR/$sha.json" ]]; then
    tried[$sha]=1
    if [[ $DRY -eq 1 ]]; then log "PR #$pr ${sha:0:7}: WOULD publish the stored verdict"; continue; fi
    label="$(cat "$STATE/$sha.label" 2>/dev/null || echo "PR${pr}-manual")"
    echo "$pr" > "$STATE/$sha.pr"   # recorded before publishing, so the drain can finish it later
    verdict_msg "$sha" "$label" "${contract:-unknown}"
    publish "$pr" "$sha" && log "PR #$pr ${sha:0:7}: stored verdict published"
    continue
  fi

  # Codex PR301-r4: a pending retry status that could not be posted is replayed before the contract, CI and
  # back-off checks, so an unreadable or re-running CI never holds it back for the whole back-off (AT23).
  if [[ -s "$STATE/$sha.pending-unposted" && ! -e "$STATE/$sha.retry-closed" && $DRY -eq 0 ]]; then
    if set_status "$sha" pending "$(cat "$STATE/$sha.pending-unposted")"; then rm -f "$STATE/$sha.pending-unposted"; log "PR #$pr ${sha:0:7}: pending retry status posted"; fi
  fi
  if [[ -z "$contract" || "$contract" == *..* ]]; then
    log "PR #$pr ${sha:0:7}: no valid 'Review-Contract: docs/....md' line"
    if [[ ! -e "$STATE/$sha.nocontract" && $DRY -eq 0 ]]; then
      printf '**Codex review watcher:** this PR body has no `Review-Contract: docs/modules/<id>.md` line, so it was not reviewed. Add the line; the next commit or tick picks it up.\n' > "$TMP/c.md"
      comment "$pr" "$TMP/c.md" && touch "$STATE/$sha.nocontract"
    fi
    continue
  fi
  set +e; ci_green "$sha"; ci=$?; set -e
  if [[ $ci -eq 3 ]]; then log "PR #$pr ${sha:0:7}: cannot read workflow runs - the token needs 'Actions: Read'"; unreadable=$((unreadable + 1)); continue; fi
  # Pre-review L1: a head that is green (or red for another reason) carries no stale floor-guard marker.
  if [[ $ci -ne 4 && $ci -ne 3 && $DRY -eq 0 ]]; then rm -f "$STATE/$sha.fgred"; fi
  if [[ $ci -eq 4 ]]; then
    log "PR #$pr ${sha:0:7}: only floor-guard/ci-gate red; reviewable for FLOOR-GUARD KEEP lines"
    if [[ $DRY -eq 0 ]]; then
      if [[ -s "$TMP/cigate.$sha" ]]; then cp "$TMP/cigate.$sha" "$STATE/$sha.fgred"; else echo none > "$STATE/$sha.fgred"; fi
    fi
  elif [[ $ci -ne 0 ]]; then log "PR #$pr ${sha:0:7}: CI not green yet"; waiting=$((waiting + 1)); continue; fi

  # DEVOS-172: a head whose review could not run waits for its back-off. A value further ahead than the cap
  # (clock stepped back, or a bad file) never blocks it for longer than the cap.
  retry_at="$(cat "$STATE/$sha.retry_at" 2>/dev/null || true)"
  if [[ "$retry_at" =~ ^[0-9]{1,12}$ ]] && (( retry_at > tick_now && retry_at <= tick_now + REVIEW_RETRY_CAP )); then
    log "PR #$pr ${sha:0:7}: review could not run earlier; retry after $(date -u -d "@$retry_at" +%FT%TZ)"
    continue
  fi
  # DEVOS-116: green and unreviewed. Remember when this SHA was first seen green (kept across ticks), and
  # review the longest-waiting candidate after the loop, not the first one GitHub happens to list.
  since="$(cat "$STATE/$sha.green" 2>/dev/null || true)"
  # A missing, malformed or future value (clock stepped back) is replaced by this tick's time.
  if [[ ! "$since" =~ ^[0-9]{1,12}$ ]] || (( since > tick_now )); then
    since="$tick_now"
    [[ $DRY -eq 1 ]] || echo "$since" > "$STATE/$sha.green"
  fi
  cands+=("$since $pr $sha $contract")
done

review_one() {  # pr sha contract
  local pr="$1" sha="$2" contract="$3" round=1 label rc f
  for f in "$STATE"/*.pr; do
    if [[ -f "$f" && "$(cat "$f")" == "$pr" ]]; then round=$((round + 1)); fi
  done
  label="PR${pr}-r${round}"
  if [[ $DRY -eq 1 ]]; then log "PR #$pr ${sha:0:7}: WOULD review as $label against $contract"; return 0; fi

  if (( APP_MODE )) && app_token_live; then log "PR #$pr ${sha:0:7}: an App token may still be live; review left for a later tick"; return 0; fi
  if (( APP_MODE )) && ! reviewer_isolated; then return 0; fi   # rule 8: retried on a later tick
  log "PR #$pr ${sha:0:7}: reviewing as $label against $contract"
  set_status "$sha" pending "Codex review $label running" || true
  # Rule 8: a token GitHub issued that could not be revoked may still be live; never run the reviewer beside it.
  if app_token_live; then log "PR #$pr ${sha:0:7}: an App token may still be live; review left for a later tick"; return 0; fi
  local started=$SECONDS elapsed
  set +e
  local launch=()   # rule 8: in App mode the runner runs only inside the reviewer isolation
  if (( APP_MODE )); then launch=("$ISOLATE" "$ISO_KEY" "$ENVF" "$TMP" --); fi
  "${launch[@]}" "$RUNNER" main "$sha" "$contract" "$label" > "$TMP/run.log" 2>&1; rc=$?
  set -e
  elapsed=$(( SECONDS - started ))
  redact < "$TMP/run.log" > "$TMP/run.safe"
  if grep -q "another review is running" "$TMP/run.safe"; then
    log "PR #$pr: runner busy (manual review in progress); retry next tick"
    set_status "$sha" pending "Codex review queued (runner busy)" || true
    return 0
  fi
  local ok=0 fails=0 wait
  [[ $rc -eq 0 || $rc -eq 2 ]] && [[ -s "$VDIR/$sha.json" ]] && ok=1
  if (( ! ok )); then
    fails="$(cat "$STATE/$sha.fails" 2>/dev/null || true)"; [[ "$fails" =~ ^[0-9]{1,3}$ ]] || fails=0
    fails=$((fails + 1))
    if (( fails < REVIEW_RETRY_MAX && elapsed < REVIEW_RETRY_FAST )); then
      # DEVOS-172: not final yet. No comment, no .pr/.label (the round number is kept for the retry).
      wait=$(( REVIEW_RETRY_BASE << (fails - 1) )); (( wait <= REVIEW_RETRY_CAP )) || wait=$REVIEW_RETRY_CAP
      echo "$fails" > "$STATE/$sha.fails"
      echo "$(( $(date +%s) + wait ))" > "$STATE/$sha.retry_at"
      # Codex PR94-r2: a new pending retry needs its own close if the SHA is superseded again later.
      rm -f "$STATE/$sha.retry-closed"
      # Codex PR301-r2: a pending post that fails (e.g. the App token is briefly unavailable) is kept and re-posted on
      # later ticks during the back-off, instead of being lost for the whole window.
      printf 'Codex review %s could not run (attempt %s of %s); retry in %s min\n' "$label" "$fails" "$REVIEW_RETRY_MAX" "$((wait / 60))" > "$STATE/$sha.pending-unposted"
      if set_status "$sha" pending "$(cat "$STATE/$sha.pending-unposted")"; then rm -f "$STATE/$sha.pending-unposted"; fi
      log "PR #$pr ${sha:0:7}: runner failed (exit $rc) after ${elapsed}s, attempt $fails of $REVIEW_RETRY_MAX; retry in ${wait}s"
      return 0
    fi
    (( elapsed < REVIEW_RETRY_FAST )) || log "PR #$pr ${sha:0:7}: runner failed after ${elapsed}s (Codex may have run): final, not retried"
    echo "$fails" > "$STATE/$sha.fails"
    (( fails <= REVIEW_RETRY_MAX )) || fails=$REVIEW_RETRY_MAX  # report never reads "2 of 1" after a lowered max
  fi
  tried[$sha]=1
  echo "$pr" > "$STATE/$sha.pr"
  echo "$label" > "$STATE/$sha.label"
  if (( ok )); then
    verdict_msg "$sha" "$label" "$contract"
    log "PR #$pr ${sha:0:7}: $(jq -r .verdict "$VDIR/$sha.json")"
  else
    {
      # Codex PR52-r2: the commit line makes a runner-failure report recognisable on a retry too (DEVOS-106).
      printf '### Codex review %s — could not run (exit %s)\n\n- **Commit:** `%s`\n- **Attempts:** %s of %s\n\nNo verdict was stored. Last lines of the runner log:\n\n```\n' "$label" "$rc" "$sha" "$fails" "$REVIEW_RETRY_MAX"
      tail -n 15 "$TMP/run.safe"
      printf '```\nIt will not be retried again for this commit; push a new commit, or run the installer with RETRY_FAILED=1.\n'
    } > "$STATE/$sha.msg"
    echo "error Codex review could not run ($label)" > "$STATE/$sha.state"
    log "PR #$pr ${sha:0:7}: runner failed (exit $rc)"
  fi
  if publish "$pr" "$sha"; then rerun_cigate "$sha"; fi
}

# DEVOS-116: one review per tick (runner limit 900 s < service limit 1200 s), oldest first-green time first,
# then the lower PR number. Every other candidate waits for a later tick.
if (( ${#cands[@]} > 0 )); then
  first=1
  while read -r since pr sha contract; do
    # stdin is the candidate list: the runner and publish must never read it.
    if (( first )); then first=0; review_one "$pr" "$sha" "$contract" </dev/null
    else log "PR #$pr ${sha:0:7}: queued for the next tick (one review per tick, oldest first)"; fi
  done < <(printf '%s\n' "${cands[@]}" | sort -k1,1n -k2,2n)
fi

# Drain: a SHA reviewed earlier whose comment or status never posted is published even if its PR has since
# moved to a newer head or closed. The PR number comes from <sha>.pr, recorded when the review ran.
for m in "$STATE"/*.msg; do
  [[ -e "$m" ]] || continue
  sha="$(basename "$m" .msg)"
  [[ -n "${tried[$sha]:-}" ]] && continue
  published "$sha" && continue
  pr="$(cat "$STATE/$sha.pr" 2>/dev/null || true)"
  [[ "$pr" =~ ^[0-9]+$ ]] || { log "${sha:0:7}: pending publication has no PR number; skipped"; continue; }
  if [[ $DRY -eq 1 ]]; then log "PR #$pr ${sha:0:7}: WOULD retry publication (no longer the PR head)"; continue; fi
  if publish "$pr" "$sha"; then log "PR #$pr ${sha:0:7}: publication completed (no longer the PR head)"; fi
done

# DEVOS-172: a non-final retry whose SHA is no longer the head of any open PR is never retried; close its pending
# status so no stale "retry in …" is left (done once, marker <sha>.retry-closed). A later reappearance as a head
# would make it a candidate again and the status is overwritten by that review.
for f in "$STATE"/*.retry_at; do
  [[ -e "$f" ]] || continue
  sha="$(basename "$f" .retry_at)"
  [[ "$sha" =~ ^[0-9a-f]{40}$ ]] || continue
  [[ -n "${heads[$sha]:-}" || -s "$STATE/$sha.msg" || -e "$STATE/$sha.retry-closed" ]] && continue
  if [[ $DRY -eq 1 ]]; then log "${sha:0:7}: WOULD close the pending retry (no longer a PR head)"; continue; fi
  if set_status "$sha" error "Codex review could not run; not retried: no longer a PR head"; then
    : > "$STATE/$sha.retry-closed"; rm -f "$STATE/$sha.pending-unposted"   # Codex PR301-r3: never replayed after a close
    log "${sha:0:7}: pending retry closed (no longer a PR head)"
  else log "${sha:0:7}: could not close the pending retry; will try again"; fi
done

# Heartbeat (v1.2.0): at most one per HEARTBEAT_SECONDS; a failure is logged and retried on the next tick.
heartbeat() {
  local every="${HEARTBEAT_SECONDS:-3600}" now last main
  [[ "$every" =~ ^(0|[1-9][0-9]*)$ ]] || every=3600
  now="$(date -u +%s)"
  last="$(cat "$STATE/heartbeat.last" 2>/dev/null || echo 0)"
  [[ "$last" =~ ^(0|[1-9][0-9]*)$ ]] || last=0
  (( last <= now )) || last=0   # a clock step back or a bad value never silences the heartbeat
  (( now - last >= every )) || return 0
  if [[ $DRY -eq 1 ]]; then log "WOULD post heartbeat"; return 0; fi
  main="$(gh_api GET "/repos/$REPO/commits/main" | jq -r '.sha // empty')" || { log "heartbeat: cannot read main"; return 1; }
  [[ "$main" =~ ^[0-9a-f]{40}$ ]] || { log "heartbeat: bad main sha"; return 1; }
  local d; d="alive at $(date -u +%FT%TZ), $count open PRs, $waiting waiting for green CI"
  (( unreadable == 0 )) || d="$d, $unreadable CI unreadable (token)"
  jq -n --arg d "$d" \
    '{state: "success", context: "codex-review-watch", description: $d}' > "$TMP/heartbeat.json"
  gh_api POST "/repos/$REPO/statuses/$main" "$TMP/heartbeat.json" >/dev/null || { log "heartbeat: post failed; will retry"; return 1; }
  echo "$now" > "$STATE/heartbeat.last" || { log "heartbeat: cannot write state"; return 1; }
  log "heartbeat posted on main ${main:0:7}"
}
heartbeat || true
