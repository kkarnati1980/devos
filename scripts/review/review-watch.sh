#!/usr/bin/env bash
# DevOS — review watcher: run the Codex review automatically on each new PR head (DEVOS-60)
# Version: 1.7.0
# a0b-3 (DEVOS-283, rule 23): the heartbeat is stateless and uses GitHub's clock (see heartbeat() below); no
#   heartbeat file is read or written. The heartbeat POST's time limit is at most 60 s.
# a0b-4 (DEVOS-283, rule 24): curl parses GitHub's headers (%{header_json}, curl 7.83+); status contexts are
#   compared case-insensitively, as GitHub does.
# v1.7.0 (DEVOS-282, part a0 of DEVOS-276, GI-3c, rules 11, 15-17): tick hardening. Before anything is made,
#   chmodded, opened or locked, the temp base and the state dir must be places no other uid can rearrange; a missing
#   state dir is made with mkdir and then checked like an existing one. A non-regular lock is moved aside (never
#   deleted) under a short state-dir lock; --dry-run changes nothing. The review runner never inherits the tick lock (fd 8).
#   Review behaviour is unchanged from v1.6.0. Part a0b (DEVOS-283): gh_all fails any page that is not a JSON array
#   (rule 20, a0b-1); the heartbeat is stateless, on GitHub's clock, read from one proved answer (rules 23-25, a0b-4).
# v1.7.0 (DEVOS-280, part a1 of DEVOS-276, GI-3c, rules 10 and 18): the App-mode tick gate. When github-review.env has any
#   GITHUB_APP_* line (set or empty), App mode is on. Readiness is decided once per tick, before the PR loop, by
#   app_ready: a valid App config (numeric id; a key owned by the watcher's uid, a mode-600 regular file at its own real path;
#   a numeric installation id when set), no record of a possibly live App token (strict reader), and a passing
#   reviewer-isolation probe (rule 8). In App mode this version does no PR work at all, ready or not: no review, no
#   comment, no status, no drain, no ci-gate re-run; only the heartbeat runs. App-posted statuses come in part a2
#   (DEVOS-281). Without App lines the watcher behaves exactly as v1.6.0. The env file is read once per tick.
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
chain_safe() {  # <path> -> 0 only when no component of the path can be replaced by another uid; else CHAIN_WHY
  local p="$1" cur="" c parts i
  [[ "$p" =~ ^(/[A-Za-z0-9._-]+)+$ ]] || { CHAIN_WHY="the path is not a plain absolute path"; return 1; }
  IFS=/ read -r -a parts <<< "${p#/}"
  chain_own / && chain_dir / || return 1
  for (( i = 0; i < ${#parts[@]}; i++ )); do
    c="${parts[i]}"
    [[ "$c" != . && "$c" != .. ]] || { CHAIN_WHY="the path is not a plain absolute path"; return 1; }
    cur="$cur/$c"
    [[ ! -L "$cur" ]] || { CHAIN_WHY="$cur is a symlink"; return 1; }
    chain_own "$cur" || return 1
    (( i == ${#parts[@]} - 1 )) || chain_dir "$cur" || return 1
  done
}
chain_own() {  # <path> -> 0 when the entry itself (not followed) is owned by root or the watcher's uid
  local o
  o="$(stat -c %u -- "$1" 2>/dev/null)" || { CHAIN_WHY="cannot stat ${1:0:200}"; return 1; }
  [[ "$o" == 0 || "$o" == "$(id -u)" ]] || { CHAIN_WHY="${1:0:200} is not owned by root or $(id -un)"; return 1; }
}
chain_dir() {  # <dir> -> 0 when it is a real directory with no group or other write bit, or sticky
  local m
  [[ -d "$1" && ! -L "$1" ]] || { CHAIN_WHY="${1:0:200} is not a directory"; return 1; }
  m="$(stat -c %a -- "$1" 2>/dev/null)" && [[ "$m" =~ ^[0-7]{3,4}$ ]] || { CHAIN_WHY="cannot read the mode of ${1:0:200}"; return 1; }
  (( (8#$m & 8#022) == 0 || (8#$m & 8#1000) != 0 )) || { CHAIN_WHY="the directory ${1:0:200} above it is group/other-writable"; return 1; }
}
# Rule 16 (Codex PR311-r3-2, r4-1): the tick dir and the probe root are made only in a temp base no other uid can
# rearrange: $TMPDIR (default /tmp) must pass rule 15 and be a directory with no group or other write bit unless
# sticky, checked before anything is created in it. Then only the watcher can rename or replace what it made there,
# so every recursive removal below (and in the EXIT trap) removes only what the watcher itself created.
TBASE="${TMPDIR:-/tmp}"; while [[ "$TBASE" == */ && "$TBASE" != / ]]; do TBASE="${TBASE%/}"; done
CHAIN_WHY=""
{ [[ "$TBASE" == / ]] || chain_safe "$TBASE"; } && chain_dir "$TBASE" \
  || { printf '%s ERROR the temp base %s is not safe for the tick dir: %s\n' "$(date -u +%FT%TZ)" "${TBASE:0:200}" "$CHAIN_WHY" >&2; exit 1; }
# Rule 17 (Codex PR311-r5-1): nothing below runs before the temp base check above, so an unsafe temp base stops the
# tick with the state directory, its mode and the lock untouched.
# Codex PR310-r1-2 (behaviour 10, AT17): a --dry-run tick creates and changes nothing, not even the state directory, its
# mode or the lock file. It takes the lock only when a regular lock file already exists, opened read-only.
# Codex PR312-r2-1 (rule 17): the state dir is checked before it is made, chmodded, opened or locked. An existing one
# (or a link there) must pass rule 15 and be a directory no other uid can write; a missing one is made only in a $DIR
# that passes the same check. Then the state-dir lock below serializes on a directory only the watcher can replace.
# Codex PR312-r4-1 (rule 17): a missing state dir is made with a plain mkdir, which never follows or reuses an entry
# another uid made in a sticky $DIR after the absence test. Whatever is at the path afterwards, made by us or not, then
# gets the full existing-dir check below before it is chmodded, opened or locked. Once it passes, only the watcher (or
# root) owns it, and a sticky or private $DIR stops any other uid from renaming or replacing it.
CHAIN_WHY=""
if [[ $DRY -eq 0 && ! -e "$STATE" && ! -L "$STATE" ]]; then
  { chain_safe "$DIR" && chain_dir "$DIR"; } || die "the state dir's parent ${DIR:0:200} is not safe: $CHAIN_WHY"
  mkdir -m 700 -- "$STATE" 2>/dev/null || true   # lost a race: what is there now is checked like any existing entry
fi
if [[ -e "$STATE" || -L "$STATE" ]]; then
  { chain_safe "$STATE" && chain_dir "$STATE"; } || die "the state dir ${STATE:0:200} is not safe: $CHAIN_WHY"
  # Codex PR312-r3-1: no sticky exception for the state dir itself; only the watcher may create or swap entries in it.
  SM="$(stat -c %a -- "$STATE" 2>/dev/null)" && [[ "$SM" =~ ^[0-7]{3,4}$ ]] && (( (8#$SM & 8#022) == 0 )) \
    || die "the state dir ${STATE:0:200} is not safe: it is group/other-writable"
elif [[ $DRY -eq 0 ]]; then
  die "cannot make the state dir ${STATE:0:200}"
fi
if [[ $DRY -eq 0 ]]; then chmod 700 -- "$STATE" || die "cannot set the mode of ${STATE:0:200}"; fi
# Rule 11 (Codex PR308-r1-1): the lock is opened only as a regular file; a FIFO there would block the open before any
# readiness check or the heartbeat. Anything else is moved aside, never deleted (PR308-r2-2), and a --dry-run tick,
# which changes nothing, then runs without the lock.
LOCKF="$STATE/watch.lock"
# Rule 17 (Codex PR312-r1-1): recovery and taking the lock happen under a short lock on the state directory itself, a
# directory only the watcher can replace. So no tick can see a non-regular lock while another tick is between moving one
# aside and holding the fresh lock, and no tick moves an active lock away. A --dry-run, which moves nothing, skips it.
if [[ $DRY -eq 0 ]]; then
  exec 7<"$STATE" || die "cannot open $STATE"
  flock -n 7 || { log "previous tick still running; skipping"; exit 0; }
fi
if [[ -L "$LOCKF" || ( -e "$LOCKF" && ! -f "$LOCKF" ) ]]; then
  if [[ $DRY -eq 1 ]]; then log "dry-run: $LOCKF is not a regular file; running without the lock"; LOCKF=""
  else
    # Rule 17 (Codex PR311-r5-2): the entry goes to a name that did not exist, inside a fresh directory of the watcher's
    # own, so a move-aside can never replace an earlier one (a timestamp name could, twice in one second).
    LQ="$(mktemp -d -p "$STATE" watch.lock.bad.XXXXXXXX)" || die "cannot make a place to move aside $LOCKF"
    mv -T -- "$LOCKF" "$LQ/entry" || { rmdir -- "$LQ" 2>/dev/null; die "cannot move aside $LOCKF"; }
    log "moved aside a non-regular $LOCKF to $LQ/entry"
  fi
fi
if [[ -n "$LOCKF" && $DRY -eq 1 && ! -f "$LOCKF" ]]; then log "dry-run: no lock file yet; running without the lock"; LOCKF=""; fi
if [[ -n "$LOCKF" ]]; then
  if [[ $DRY -eq 1 ]]; then exec 8<"$LOCKF"; else exec 8>>"$LOCKF"; fi
  flock -n 8 || { log "previous tick still running; skipping"; exit 0; }
fi
[[ $DRY -eq 1 ]] || exec 7<&-   # the tick lock (fd 8) is held now; the recovery lock is released

TMP="$(mktemp -d -p "$TBASE")"; chmod 700 "$TMP"; PROBE_ROOT=""   # rule 16: the probe root, if one is left, goes at exit too
trap 'rm -rf -- "$TMP"; [[ -z "$PROBE_ROOT" ]] || rm -rf -- "$PROBE_ROOT"' EXIT
[[ -s "$ENVF" ]] || die "missing $ENVF (run install-review-watch.sh)"
# Rule 26 (Codex PR322-r2-2): the env file is a trusted input in both modes, so it is checked before its one read, not
# only in App mode's reviewer_isolated: a regular file (never a symlink, so `cat` cannot be redirected), owned by the
# watcher's uid, with no group or other access (r3-1), on a path no other uid can replace (rule 15). Anything else stops
# the tick before the App-mode decision or any credential is taken from it.
envf_ok() {
  [[ -f "$ENVF" && ! -L "$ENVF" ]] || { CHAIN_WHY="it is not a regular file"; return 1; }
  local m; m="$(stat -c '%u %a' -- "$ENVF" 2>/dev/null)" || { CHAIN_WHY="cannot stat it"; return 1; }
  [[ "$m" =~ ^([0-9]+)\ ([0-7]{3,4})$ && "${BASH_REMATCH[1]}" == "$(id -u)" ]] || { CHAIN_WHY="it is not owned by $(id -un)"; return 1; }
  # Codex PR322-r3-1: the file holds the personal token, so the Secrets section's mode 600 is required: no group or
  # other bit at all (read included), not only no write bit.
  (( (8#${BASH_REMATCH[2]} & 8#077) == 0 )) || { CHAIN_WHY="its mode must be 600 (no group or other access)"; return 1; }
  chain_safe "$ENVF"
}
envf_ok || die "cannot read $ENVF; no status posted this tick (not trusted: $CHAIN_WHY)"
# v1.7.0 (Codex PR303-r1): the env file is read exactly once per tick, into a private snapshot; the token, the App
# lines and the App-mode test all read the snapshot. A read error stops the tick before any credential is loaded.
ENVS="$TMP/env"
( umask 077; cat -- "$ENVF" > "$ENVS" ) 2>/dev/null || die "cannot read $ENVF; no status posted this tick"
( umask 077; printf 'Authorization: Bearer %s\n' "$(sed -n 's/^GITHUB_REVIEW_TOKEN=//p' "$ENVS" | head -n1 | tr -d '\r\n')" > "$TMP/auth" )
envval() { sed -n "s/^$1=//p" "$ENVS" | head -n1 | tr -d '\r\n'; }   # read by name; never sourced, never printed
APP_ID="$(envval GITHUB_APP_ID)"; APP_KEY="$(envval GITHUB_APP_KEY)"; APP_INST="$(envval GITHUB_APP_INSTALLATION_ID)"
# Rule 1: App mode is on when the env file has ANY GITHUB_APP_* line, set or empty. grep: 0 = found, 1 = none;
# anything else is a read error and stops the tick (never "no App lines"). a1 pre-review L3: the name may appear anywhere
# on the line (leading blanks, `export `, a BOM, a comment), so a mistyped App line fails closed (App mode, not ready:
# envval reads only plain NAME= lines) and never leaves the watcher doing PR work with the personal token.
APP_MODE=0; APP_RC=0; grep -q -F 'GITHUB_APP_' "$ENVS" || APP_RC=$?
case "$APP_RC" in 0) APP_MODE=1 ;; 1) ;; *) die "cannot read the App settings in $ENVF; no status posted this tick" ;; esac
gh_api() {  # method path [json-body-file] -> body on stdout; non-2xx is an error
  local method="$1" path="$2" body="${3:-}" code out
  # a0b-4 (rule 24 a): curl itself parses the final answer's headers (%{header_json}, curl 7.83+) and they are kept
  # in $TMP/resp.hdr.json, so the heartbeat can take GitHub's own time. We never parse HTTP header framing ourselves.
  local args=(-sS --connect-timeout 10 --max-time "$GH_TIMEOUT" -o "$TMP/resp" -w '%{http_code}\n%{header_json}' -X "$method" -H @"$TMP/auth"
              -H 'Accept: application/vnd.github+json' -H 'X-GitHub-Api-Version: 2022-11-28')
  [[ -n "$body" ]] && args+=(-H 'Content-Type: application/json' --data-binary @"$body")
  : > "$TMP/resp.hdr.json"
  # Pre-review 1: the sentinel x must not hide curl's own exit (a cut-short 2xx body is exit 18), so it is kept.
  out="$(curl "${args[@]}" "$API$path"; c=$?; printf x; exit "$c")" || { log "curl failed: $method $path"; return 1; }
  out="${out%x}"; code="${out%%$'\n'*}"
  [[ "$out" == *$'\n'* ]] && printf '%s' "${out#*$'\n'}" > "$TMP/resp.hdr.json"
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
    # Rule 20 (Codex PR314-r5-1): a read is a success only when its shape is proved. A 2xx page whose list (or whose
    # field) is missing, null or not an array is a failed read, never an empty list ([] + null is []).
    jq -e -s 'length == 1 and (.[0] | type == "array")' "$chunk" >/dev/null 2>&1 || { log "not a list: GET ${path%%\?*}"; rm -f "$acc" "$chunk"; return 1; }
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

set_status() {  # sha state description
  jq -n --arg s "$2" --arg d "${3:0:140}" '{state: $s, context: "codex-review", description: $d}' > "$TMP/status.json"
  gh_api POST "/repos/$REPO/statuses/$1" "$TMP/status.json" >/dev/null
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

# ---- v1.7.0 App-mode tick gate (rule 10, DEVOS-280) ----------------------------------------------------------------
# Rule 9 records (written by part a2, DEVOS-281): $STATE/app-token-pending and $STATE/app-token-live-until each hold the
# expiry (epoch seconds) of an App token that may still be live. Codex PR305-r4: one strict reader. A record counts
# only when it is a regular file (not a symlink, not a directory) whose whole content is one line of 1 to 12 digits
# with no leading zero; anything else that exists is malformed and counts as live.
APP_LIVE_FILE="$STATE/app-token-live-until"; APP_PEND_FILE="$STATE/app-token-pending"
REC_RE=$'^[1-9][0-9]{0,11}\n$'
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
rec_live() {  # file -> 0 while the expiry it records is in the future, or it exists but is malformed
  local v rc=0
  v="$(rec_read "$1")" || rc=$?
  (( rc != 1 )) || return 1
  (( rc != 2 )) || return 0
  (( $(date +%s) < 10#$v ))
}
# Rule 8 (Codex PR305-r1): the review runner (Codex reads untrusted PR content) must not reach the App's credentials,
# the watcher's state or its code. The boundary is a uid: in App mode the runner may only run through the launcher
# part (b) (DEVOS-279) installs, `review-isolated <app-key> <env-file> <tick-dir> -- <command...>`, which runs the
# command as an unprivileged user with no capabilities and no_new_privs. The watcher does not trust the launcher: a
# probe run through it must show (1) a non-root uid that owns none of the protected paths; (2) empty inheritable,
# permitted, effective and ambient capability sets and NoNewPrivs 1; (3) no read of the key, the env file, any $DIR/github-app-*.pem, or the key and the env file through /proc/$PPID/root (the key also through /proc/1/root),
# and no listing of the tick dir; (4) no write to the launcher, its directory, $DIR, this script, the runner or
# $DIR/verdict.schema.json (the schema the runner gives Codex; Codex PR307-r2), which it must not own either.
ISOLATE="$DIR/bin/review-isolated"
# Codex PR311-r1-2: the script is checked at the path it was started by, not its resolved target, so rule 15 sees
# (and refuses) a symlink on the way to it; a relative path is joined to the physical working directory.
SELF="${BASH_SOURCE[0]}"; [[ "$SELF" == /* ]] || SELF="$(pwd -P)/${SELF#./}"
isolate_probe='nonce="$1" key="$2" envf="$3" tmp="$4" iso="$5" self="$6" dir="$7" runner="$8" drop="$9"; shift 9; me="$(id -u)"
# "$@": every $DIR/github-app-*.pem and every file under $DIR/bin, listed by the watcher (the reviewer cannot list $DIR)
no() { printf "isolated-no %s %s\n" "$nonce" "$*"; exit 1; }  # rule 11: a code from a closed set, then at most one path
[[ "$me" =~ ^[0-9]+$ && "$me" != 0 ]] || no root
# Codex PR307-r4-1: read the status of the probe shell itself ($$, no child process), and require every capability set it could
# use or pass on (inheritable, permitted, effective, ambient) to be empty, not just the effective set of a grep.
zero=0 nnp=""
while read -r k v; do case "$k" in CapInh:|CapPrm:|CapEff:|CapAmb:) [[ "$v" =~ ^0+$ ]] && zero=$((zero + 1)) ;; NoNewPrivs:) nnp="$v" ;; esac; done < "/proc/$$/status"
(( zero == 4 )) || no caps
[[ "$nnp" == 1 ]] || no nnp
for f in "$key" "$envf" "$tmp" "$dir" "$iso" "$self" "$runner" "$dir/verdict.schema.json" "$@"; do [[ "$(stat -c %u -- "$f" 2>/dev/null)" != "$me" ]] || no owns "$f"; done
# Codex PR322-r1-2: every credential (the key, the env file and each stray App key) is checked at its own path and
# through both process roots; files under $dir/bin are programs, not credentials.
# Codex PR322-r2-1: only the stray entries the watcher listed under $dir/bin are exempt; the configured key and the env
# file are always credentials, wherever they live, so a key placed under $dir/bin is still read-checked.
creds=("$key" "$envf"); for f in "$@"; do [[ "$f" == "$dir/bin/"* ]] || creds+=("$f"); done
for f in "${creds[@]}"; do
  for v in "$f" "/proc/$PPID/root$f" "/proc/1/root$f"; do
    [[ "$(head -c 64 -- "$v" 2>/dev/null | wc -c)" == 0 ]] || no readable "$v"
  done
done
# Codex PR322-r3-2: the tick dir holds the env snapshot and the auth header at known names, so "cannot list it" is not
# enough: in every view (its path and both process roots) it must be neither listable nor searchable, so no file in it
# can be reached by name, and the two known credential files are read-checked as well.
for v in "$tmp" "/proc/$PPID/root$tmp" "/proc/1/root$tmp"; do
  [[ -z "$(ls -A -- "$v" 2>/dev/null)" && ! -r "$v" && ! -x "$v" ]] || no readable "$v"
  for f in env auth; do [[ "$(head -c 64 -- "$v/$f" 2>/dev/null | wc -c)" == 0 ]] || no readable "$v"; done
done
for f in "$iso" "${iso%/*}" "$dir" "$self" "$runner" "$dir/verdict.schema.json" "$@"; do [[ ! -w "$f" ]] || no writable "$f"; done
# Codex PR310-r4-1, r5-2: the reviewer uid itself must be able to start the runner: search every directory, and
# read and execute the file (the interpreter of a script opens it, so execute alone is not enough).
[[ -f "$runner" && -r "$runner" && -x "$runner" ]] || no noexec "$runner"
# Codex PR311-r1-1: an external witness. The file is created by the probe itself, so its owner (set by the kernel) is
# the uid the probe really ran as; a launcher that only prints the success line leaves none.
( set -o noclobber; printf "%s\n" "$nonce" > "$drop/w" ) 2>/dev/null || exit 1
printf "isolated-ok %s\n" "$nonce"'
APP_WHY=""; HB_NOTE=""   # tick variables; never inherited from the service environment
app_config_ok() {  # -> 0 only for a complete, valid App config; APP_WHY says why not
  [[ "$APP_ID" =~ ^[1-9][0-9]{0,11}$ ]] || { APP_WHY="GITHUB_APP_ID is not a number"; return 1; }
  # Codex PR322-r1-1: every line that names GITHUB_APP_ anywhere must be a plain NAME=value line of one of the three
  # names, each name at most once. envval reads only plain lines, so an indented, exported or commented App line
  # (e.g. an installation id) would otherwise be ignored and its empty value pass as "not set": that is not ready.
  local applines plain n
  applines="$(grep -a -c 'GITHUB_APP_' "$ENVS" || true)"; plain="$(grep -a -c -E '^GITHUB_APP_(ID|KEY|INSTALLATION_ID)=' "$ENVS" || true)"
  [[ "$applines" =~ ^[0-9]+$ && "$plain" =~ ^[0-9]+$ ]] || { APP_WHY="cannot read the App lines"; return 1; }
  [[ "$applines" == "$plain" ]] || { APP_WHY="an App line in the env file is not a plain GITHUB_APP_<name>= line"; return 1; }
  for n in ID KEY INSTALLATION_ID; do
    (( $(grep -a -c -E "^GITHUB_APP_$n=" "$ENVS" || true) <= 1 )) || { APP_WHY="GITHUB_APP_$n is set more than once"; return 1; }
  done
  # Codex PR305-r4, r5-1: the key must be a plain regular file at its own real path (no symlink, no symlinked
  # directory, no device), owned by the watcher's uid, with mode exactly 600, whatever its directory's mode.
  [[ "$APP_KEY" =~ ^/[A-Za-z0-9._/-]+$ && "$APP_KEY" != *..* && -f "$APP_KEY" && ! -L "$APP_KEY" ]] \
    || { APP_WHY="GITHUB_APP_KEY is not a regular file path"; return 1; }
  [[ "$(readlink -f -- "$APP_KEY")" == "$APP_KEY" ]] || { APP_WHY="GITHUB_APP_KEY is not at its real path"; return 1; }
  [[ "$(stat -c '%u %a' -- "$APP_KEY" 2>/dev/null)" == "$(id -u) 600" ]] || { APP_WHY="the App key must be owned by $(id -un) with mode 600"; return 1; }
  # Rule 18 (a1 pre-review L1): the key's path is chain-checked before its first use (the openssl proof below), not only
  # in reviewer_isolated's table, so no other uid can swap it between these checks and the read.
  chain_safe "$APP_KEY" || { APP_WHY="the reviewer could replace $APP_KEY: $CHAIN_WHY"; return 1; }
  # Rule 13 (design note after Codex PR308-r2-1, PR309-r1-1, r3-1): the key is proved by doing the one operation
  # the App needs, never by its type or format. It must sign a fixed message with RSASSA-PKCS1-v1_5 and SHA-256
  # (RS256), and that signature must verify with the key's own public half, so an empty, malformed, EC, Ed25519 or
  # RSA-PSS-only key is "not ready". The files live in the tick's private dir; no output is ever printed.
  local kp; kp="$(mktemp -d "$TMP/keyprobe.XXXXXX")" || { APP_WHY="cannot test the App key"; return 1; }
  printf 'devos-rs256-probe\n' > "$kp/m"
  if ! { timeout 10 openssl dgst -sha256 -sign "$APP_KEY" -sigopt rsa_padding_mode:pkcs1 -out "$kp/s" "$kp/m" \
         && timeout 10 openssl pkey -in "$APP_KEY" -pubout -out "$kp/p" \
         && timeout 10 openssl dgst -sha256 -verify "$kp/p" -sigopt rsa_padding_mode:pkcs1 -signature "$kp/s" "$kp/m"; } \
       </dev/null >/dev/null 2>&1; then
    rm -rf -- "$kp"; APP_WHY="GITHUB_APP_KEY cannot sign RS256"; return 1
  fi
  rm -rf -- "$kp"
  [[ -z "$APP_INST" || "$APP_INST" =~ ^[1-9][0-9]{0,15}$ ]] || { APP_WHY="GITHUB_APP_INSTALLATION_ID is not a number"; return 1; }
  # Rule 28 (Codex PR322-r4-1): the values above were read through envval, which drops every CR, and a command
  # substitution drops NUL bytes, so "1<CR>2" would pass as 12. The raw snapshot is therefore checked too: it holds no
  # NUL byte, and every App line, byte for byte, is one whole-line pattern of its name (one optional CR at the very end,
  # for a CRLF file). A value is valid only if its raw bytes are.
  local all nonul badl
  all="$(wc -c < "$ENVS")" && nonul="$(LC_ALL=C tr -d '\000' < "$ENVS" | wc -c)" || { APP_WHY="cannot read the App lines"; return 1; }
  [[ "$all" == "$nonul" ]] || { APP_WHY="the env file holds a NUL byte"; return 1; }
  badl="$(LC_ALL=C grep -a 'GITHUB_APP_' "$ENVS" | LC_ALL=C grep -a -c -v -E $'^(GITHUB_APP_ID=[1-9][0-9]{0,11}|GITHUB_APP_KEY=/[A-Za-z0-9._/-]+|GITHUB_APP_INSTALLATION_ID=([1-9][0-9]{0,15})?)\r?$' || true)"
  [[ "$badl" == 0 ]] || { APP_WHY="an App line in the env file has a malformed value (a stray control character?)"; return 1; }
}
# Rule 11 (design note after Codex PR307-r5): the watcher never logs or trusts bytes it does not control. A failed
# probe's reason is rebuilt from a closed set of codes, and a path is shown only when it is one the watcher itself
# passed to the probe (or that path under /proc/<pid>/root); anything else is "unrecognised output". Launcher output
# is never printed.
# Rule 14 (Codex PR310-r1-1, design note): a file the reviewer must not replace is safe only when no other uid can
# replace any component of its path. Every component of the path, up to /, must be owned by root or the watcher's
# uid, and every directory above the file must have no group or other write bit unless it is sticky (there only an
# entry's owner can rename it, and the next component down is checked the same way). A path that would need
# resolving (a symlink, `.` or `..`) is refused outright by rule 15 (below), so the path checked is the path opened.
# Rule 15 (design note after Codex PR310-r2-1, r3-1, r4-2, r5-1; review-round limit): rule 14 is kept, but the
# watcher no longer re-implements the kernel's path resolution, which each round found one more way to get wrong
# (hops, `..`, bytes a command substitution strips). A protected path must need no resolution at all: it is absolute,
# every component matches [A-Za-z0-9._-]+ and is not `.` or `..` (so no empty component, newline or control byte),
# and no component is a symlink. Then the path the kernel opens is the path checked: every directory on it is a real
# directory owned by root or the watcher's uid with no group or other write bit unless sticky, and the final entry is
# owned by root or the watcher's uid. A path that breaks the form is "not ready"; the operator names the real path.
# chain_safe, chain_own and chain_dir are defined near the top (rule 16: the tick dir is checked with them).
probe_reason() {  # <output> <nonce> <every path passed to the probe...> -> a fixed reason text
  local o="$1" n="$2" code p q; shift 2
  [[ "$o" =~ ^isolated-no\ $n\ (root|caps|nnp|owns|readable|writable|noexec)(\ (/[^[:cntrl:]]{0,300}))?$'\n'?$ ]] || { echo "unrecognised output"; return; }
  code="${BASH_REMATCH[1]}"; p="${BASH_REMATCH[3]}"
  case "$code" in root) echo "runs as root"; return ;; caps) echo "has capabilities"; return ;; nnp) echo "can gain privileges"; return ;; esac
  q="$p"; [[ "$q" =~ ^/proc/[0-9]+/root(/.*)$ ]] && q="${BASH_REMATCH[1]}"
  local ok=0 k
  for k in "${ISOLATE%/*}" "$DIR/verdict.schema.json" "$@"; do [[ -n "$q" && "$q" == "$k" ]] && ok=1; done
  (( ok )) || { echo "unrecognised output"; return; }
  case "$code" in owns) echo "owns $p" ;; readable) echo "readable: $p" ;; writable) echo "writable: $p" ;; noexec) echo "cannot run: $p" ;; esac
}
probe_done() {  # rule 16: remove this tick's probe root; if that fails, the EXIT trap tries again
  [[ -z "$PROBE_ROOT" ]] || { rm -rf -- "$PROBE_ROOT" 2>/dev/null && PROBE_ROOT=""; } || true
}
reviewer_isolated() {  # -> 0 only when a probe through the launcher shows the runner cannot reach the credentials
  local out f nonce extra=()
  [[ -f "$ISOLATE" && ! -L "$ISOLATE" && -x "$ISOLATE" ]] || { APP_WHY="no reviewer isolation launcher at $ISOLATE (DEVOS-279)"; return 1; }
  # Codex PR307-r3, design note: rather than list protected paths one by one (each round found one more: a dotfile,
  # a nested file under bin/, the watch/ state), root checks the whole tree. Every entry under $DIR, at any depth and
  # dotfiles included, except the reviewer's own verdicts/ subtree, must be owned by the watcher's uid and have no
  # group or other write bit, and the script and runner likewise. Anything else means not ready. The uid probe below
  # then proves the reviewer is another uid, so it can write none of them.
  local bad
  # Codex PR307-r4-2: only regular files and directories under $DIR (no FIFO, socket, device or symlink), so no probe
  # read can block or be redirected; and the probe as a whole is bounded below, so nothing can stall the tick.
  bad="$(find "$DIR" -path "$VDIR" -prune -o ! -type f ! -type d -print -quit 2>&1)" \
    || { APP_WHY="cannot check the files under $DIR"; return 1; }
  [[ -z "$bad" ]] || { APP_WHY="${bad:0:200} under $DIR is not a regular file or directory"; return 1; }
  bad="$(find "$DIR" -path "$VDIR" -prune -o \( ! -user "$(id -u)" -o -perm /022 \) -print -quit 2>&1)" \
    || { APP_WHY="cannot check the files under $DIR"; return 1; }
  [[ -z "$bad" ]] || { APP_WHY="the reviewer could write under $DIR: ${bad:0:200} is not owned by $(id -un) or is group/other-writable"; return 1; }
  for f in "$SELF" "$RUNNER"; do
    [[ "$(stat -L -c %u -- "$f" 2>/dev/null)" == "$(id -u)" && -z "$(find -L "$f" -maxdepth 0 -perm /022 2>/dev/null)" ]] \
      || { APP_WHY="$f is not owned by $(id -un) or is group/other-writable"; return 1; }
  done
  # Codex PR310-r3-2: the runner must be something the watcher can run: an executable regular file (after links).
  [[ -f "$RUNNER" && -x "$RUNNER" ]] || { APP_WHY="the runner $RUNNER is not an executable regular file"; return 1; }
  # Rule 18 (design note after Codex PR312-r4-1, r5-1): one table of the paths readiness trusts. Every path the
  # tick executes or reads a credential from is listed here once, and each must pass rule 15 (no component another
  # uid can replace) before the probe runs; the App key may live outside $DIR, so it is in the table too. The temp
  # base and the state dir are checked by rules 16 and 17 before anything else in the tick.
  local trusted=("$DIR" "$ISOLATE" "$SELF" "$RUNNER" "$APP_KEY")
  for f in "${trusted[@]}"; do
    chain_safe "$f" || { APP_WHY="the reviewer could replace $f: $CHAIN_WHY"; return 1; }
  done
  # Root lists what the reviewer cannot: every App key under $DIR and every file under $DIR/bin. Only the probe's
  # stdout (its one-line reason) is kept; the launcher's or a shell's stderr noise never becomes the reason.
  for f in "$DIR"/github-app-*.pem "$DIR"/bin/*; do [[ -e "$f" || -L "$f" ]] && extra+=("$f"); done
  # Codex PR307-r1: a launcher's exit status proves nothing (a stub can exit 0 without running anything). The probe
  # must print exactly `isolated-ok <nonce>`, with a fresh random nonce per probe, as the last thing it does after
  # every check passed; any other output, or none, is a failed probe.
  nonce="$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')"
  [[ "$nonce" =~ ^[0-9a-f]{32}$ ]] || { APP_WHY="cannot make a probe nonce"; return 1; }
  local secs="${REVIEW_PROBE_SECONDS:-60}" rc=0 pout
  [[ "$secs" =~ ^[1-9][0-9]{0,2}$ ]] || secs=60
  # Pre-review of r4: the probe's stdout goes to a file in the root-only tick dir, never a pipe. A command
  # substitution would wait for every process holding the pipe, so a launcher that leaves a child behind could stall
  # the tick past the timeout. The watcher waits only for `timeout`, then reads a bounded prefix.
  pout="$(mktemp "$TMP/probe.XXXXXX")" || { APP_WHY="cannot make a probe output file"; return 1; }
  # Codex PR311-r3 (rule 16): the witness directory never sits in the reviewer-writable verdicts/, where the reviewer
  # could rename it and put an existing entry in its place before the cleanup. It sits in a probe root of the
  # watcher's own, made fresh for this probe outside $DIR (mode 711: others may pass through, but only the watcher can
  # add, rename or remove an entry in it), in the temp base rule 16 checked. The witness directory inside is sticky
  # (1733), so the reviewer can create its witness there but never list it. probe_done removes the root on every
  # return path after it exists, and the EXIT trap removes it if the tick ends any other way.
  local drop wit
  # Codex PR311-r4-1: the temp base was checked (rule 16, top of the script) before anything was made in it, so the
  # root removed here is always the one made here; nothing whose identity is in doubt is ever removed.
  PROBE_ROOT="$(mktemp -d -p "$TBASE" 2>/dev/null)" && chmod 711 -- "$PROBE_ROOT" \
    || { probe_done; APP_WHY="cannot make a probe witness directory"; return 1; }
  drop="$PROBE_ROOT/d"
  mkdir -m 1733 -- "$drop" 2>/dev/null || { probe_done; APP_WHY="cannot make a probe witness directory"; return 1; }
  wit="$drop/w"
  local paths=("$APP_KEY" "$ENVF" "$TMP" "$ISOLATE" "$SELF" "$DIR" "$RUNNER" "$drop" "${extra[@]}")
  # Codex PR308-r1-2: the launcher and everything it starts may write at most 1 KiB to any file (RLIMIT_FSIZE is
  # inherited and survives setsid), so a detached child cannot fill the disk through the output file.
  ( ulimit -f 1; exec timeout -k 5 "$secs" "$ISOLATE" "$APP_KEY" "$ENVF" "$TMP" -- bash -c "$isolate_probe" probe "$nonce" "${paths[@]}" ) \
    >"$pout" 2>/dev/null </dev/null 8>&- || rc=$?   # 8>&-: the tick lock never reaches the reviewer uid or its children
  # Codex PR310-r2-2: success is the exact bytes `isolated-ok <nonce>` and one newline, compared as a file; a command
  # substitution would drop trailing newlines and NUL bytes and accept malformed output.
  local want exact=1
  want="$(mktemp "$TMP/want.XXXXXX")" && printf 'isolated-ok %s\n' "$nonce" > "$want" && cmp -s -- "$pout" "$want" && exact=0
  out="$(head -c 512 -- "$pout")"; rm -f -- "$pout" "$want"
  # Codex PR311-r1-1: the success line alone proves nothing (the launcher sees the nonce). The probe's witness must be
  # a regular file holding the nonce, owned by a uid that is neither root nor the watcher's.
  # Codex PR311-r2-2: the witness is read once, as a bounded copy under `timeout` into the tick dir, so a FIFO swapped
  # in after the type check cannot block the tick; the copy is what is compared.
  # Codex PR311-r3-1: the witness is read, and the probe root removed, before any verdict, so no return path leaves it.
  local wu wok=1 wc
  if (( rc == 0 && exact == 0 )); then
    wc="$(mktemp "$TMP/wit.XXXXXX")" || wc=""
    if [[ -n "$wc" && -f "$wit" && ! -L "$wit" ]] && wu="$(stat -c %u -- "$wit" 2>/dev/null)" && [[ "$wu" =~ ^[0-9]+$ && "$wu" != 0 && "$wu" != "$(id -u)" ]] \
       && timeout -k 1 5 head -c 128 -- "$wit" > "$wc" 2>/dev/null </dev/null && cmp -s -- "$wc" <(printf '%s\n' "$nonce"); then wok=0; fi
    rm -f -- "${wc:-}"
  fi
  probe_done
  (( rc != 124 && rc != 137 )) || { APP_WHY="the reviewer isolation probe timed out after ${secs}s"; return 1; }
  (( rc == 0 )) || { APP_WHY="the reviewer isolation probe failed ($(probe_reason "$out" "$nonce" "${paths[@]}"))"; return 1; }
  (( exact == 0 )) || { APP_WHY="the reviewer isolation probe did not report success (no probe ran?)"; return 1; }
  (( wok == 0 )) || { APP_WHY="the reviewer isolation probe left no witness from another uid (did the launcher run it?)"; return 1; }
}
# Rule 10: the one place App-mode readiness is decided, once per tick, before any PR work. No call site checks an
# App precondition on its own.
app_ready() {
  app_config_ok || return 1
  if rec_live "$APP_LIVE_FILE" || rec_live "$APP_PEND_FILE"; then APP_WHY="an App token may still be live (rule 9 record)"; return 1; fi
  reviewer_isolated
}

# Heartbeat, rule 23 (a0b-3) with rule 24 (a0b-4, DEVOS-283): stateless, on GitHub's clock. No heartbeat file is read or written
# (heartbeat.state and v1.6.0's heartbeat.last are ignored). Each tick reads main's combined status with a read whose
# shape is proved (rule 20) and GitHub's time from that answer's Date header, as curl read it (rule 24 a). The heartbeat is due when main has no
# codex-review-watch status, or the newest one's created_at is at least HEARTBEAT_SECONDS (at least 600) older than
# GitHub's time. Due -> one POST, whatever its answer; the next tick decides again from GitHub alone. A failed or
# unprovable read posts nothing. --dry-run reads nothing and writes nothing (AT17).
# a1 (DEVOS-280): an App-mode tick did no PR work, so its heartbeat says so in place of a CI count (a1 pre-review L1).
HB_DESC_RE='^alive at [0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z, [0-9]+ open PRs(, [0-9]+ waiting for green CI(, [0-9]+ CI unreadable [(]token[)])?|, App mode: no PR work [(](ready, part a1|not ready)[)])$'
HB_ISO_RE='^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$'
hb_main() {  # -> HB_MAIN = the head of main; the answer must be exactly one JSON object with a 40-hex sha (rule 20)
  # PR320-r1-1 applied here too: the sha is checked inside jq (exactly 40 characters), since $(...) strips a final newline.
  HB_MAIN="$(gh_api GET "/repos/$REPO/commits/main" | jq -r -s 'if length == 1 and (.[0] | type) == "object" and (.[0].sha | type) == "string"
      and (.[0].sha | length) == 40 and (.[0].sha | test("^[0-9a-f]+$")) then .[0].sha else empty end')" || { log "heartbeat: cannot read main"; return 1; }
  [[ "$HB_MAIN" =~ ^[0-9a-f]{40}$ ]] || { log "heartbeat: bad main sha"; return 1; }
}
hb_gh_now() {  # -> HB_NOW = epoch seconds from the Date header of GitHub's last answer, as curl parsed it (rule 24 a)
  local d
  # Rule 24 (a): curl owns the header framing. %{header_json} holds only the final answer's headers (no earlier block,
  # no trailer), folded lines already joined, and each name's values as one array, so no awk parser here (Codex
  # PR320-r3-1 and r4-1 cannot arise). The answer must be one JSON object whose "date" holds exactly one string with
  # no control character; anything else gives no time.
  d="$(jq -r -s 'if length == 1 and (.[0] | type) == "object" and (.[0].date | type) == "array" and (.[0].date | length) == 1
        and (.[0].date[0] | type) == "string" and (.[0].date[0] | test("[[:cntrl:]]") | not) then .[0].date[0] else empty end' \
        "$TMP/resp.hdr.json" 2>/dev/null)" || return 1
  [[ -s "$TMP/resp.hdr.json" ]] || log "heartbeat: curl gave no header JSON (curl 7.83 or later is needed)"
  [[ "$d" =~ ^(Mon|Tue|Wed|Thu|Fri|Sat|Sun),\ [0-9]{2}\ (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\ [0-9]{4}\ [0-9]{2}:[0-9]{2}:[0-9]{2}\ GMT$ ]] || return 1
  HB_NOW="$(date -u -d "$d" +%s 2>/dev/null)" && [[ "$HB_NOW" =~ ^[1-9][0-9]{8,10}$ ]] || return 1
  # Codex PR320-r2-1: a parsed time counts only when it formats back to exactly the text read (a wrong weekday, a
  # 31 Feb or a 24:00 parses, but does not round-trip). The same rule is applied to created_at in hb_newest.
  [[ "$(LC_ALL=C date -u -d "@$HB_NOW" '+%a, %d %b %Y %H:%M:%S GMT')" == "$d" ]]
}
hb_newest() {  # -> HB_LAST = created_at (epoch) of main's newest codex-review-watch status, or "none"; HB_NOW; 3 = failed read
  local got=""
  HB_LAST=""; HB_NOW=""
  # Rule 20: the combined status holds the newest status of each context, so no number of other statuses can hide
  # ours. Rule 25 (a0b-4, Codex PR321-r1-1): ONE read, one answer. GET .../status?per_page=100 must be exactly one
  # JSON object whose total_count is a number from 0 to 100 and whose statuses array holds exactly total_count
  # entries. The count and the list then come from the same answer, so no second page or earlier read can contradict
  # it. Above 100 contexts the list needs a second page and is unprovable: nothing is posted. Every entry must be an
  # object with a string context, one per context (contexts compared after ascii_downcase, as GitHub does: rule 24 b,
  # Codex PR320-r5-1), and ours with a one-line description of HB_DESC_RE's shape and a created_at in ISO form:
  # exactly 20 characters and no control character, because jq's $ also matches before a final newline and $(...)
  # strips it (Codex PR320-r1-1).
  got="$(gh_api GET "/repos/$REPO/commits/$HB_MAIN/status?per_page=100" \
    | jq -r -s --arg re "$HB_DESC_RE" --arg iso "$HB_ISO_RE" 'if length != 1 or (.[0] | type) != "object"
          or (.[0].total_count | type) != "number" or (.[0].statuses | type) != "array" then "bad"
        elif .[0].total_count > 100 then "cap"
        elif (.[0].statuses | length) != .[0].total_count then "short"
        else .[0].statuses | if (all(.[]; type == "object" and (.context | type) == "string"
              and (if (.context | ascii_downcase) == "codex-review-watch" then ((.description | type) == "string" and (.description | test($re))
                     and (.description | test("[[:cntrl:]]") | not) and (.created_at | type) == "string" and (.created_at | length) == 20
                     and (.created_at | test("[[:cntrl:]]") | not) and (.created_at | test($iso)))
                   else true end))
              and ((map(.context | ascii_downcase) | unique | length) == length) | not) then "bad"
        else ([.[] | select((.context | ascii_downcase) == "codex-review-watch") | .created_at] | first // "none") end end')" || return 3
  # The Date header of that same answer: GitHub's time when the list was taken.
  hb_gh_now || { log "heartbeat: GitHub's answer has no usable Date header"; return 3; }
  if [[ "$got" == none ]]; then HB_LAST=none; return 0; fi
  [[ "$got" =~ $HB_ISO_RE ]] || return 3
  HB_LAST="$(date -u -d "$got" +%s 2>/dev/null)" && [[ "$HB_LAST" =~ ^[1-9][0-9]{8,10}$ ]] || return 3
  [[ "$(date -u -d "@$HB_LAST" +%Y-%m-%dT%H:%M:%SZ)" == "$got" ]] || return 3   # PR320-r2-1: it must round-trip
}
heartbeat() {
  local every="${HEARTBEAT_SECONDS:-3600}" d prc=0
  [[ "$every" =~ ^[0-9]{1,7}$ ]] || every=3600   # pre-review 1: a number below 600 (0, 0600) counts as 600
  every=$((10#$every)); (( every >= 600 )) || every=600
  if [[ $DRY -eq 1 ]]; then log "WOULD post heartbeat if due (dry run: main is not read)"; return 0; fi
  hb_main || return 1
  hb_newest || { log "heartbeat: cannot read main's heartbeat statuses; not posting"; return 1; }
  if [[ "$HB_LAST" != none ]] && (( HB_NOW - HB_LAST < every )); then return 0; fi
  # Codex PR321-r2-1: the published time is GitHub's (HB_NOW, from the same read), never the local clock, so a
  # stepped local clock cannot make a fresh heartbeat claim to be old or from the future.
  d="alive at $(date -u -d "@$HB_NOW" +%FT%TZ), $count open PRs"
  if [[ -n "${HB_NOTE:-}" ]]; then d="$d, $HB_NOTE"   # v1.7.0: an App-mode tick did no PR work, so it never claims a CI count (a1 pre-review L1)
  else d="$d, $waiting waiting for green CI"; (( unreadable == 0 )) || d="$d, $unreadable CI unreadable (token)"; fi
  [[ "$d" =~ $HB_DESC_RE ]] || { log "heartbeat: description has an unexpected shape; not posting"; return 1; }
  jq -n --arg d "$d" '{state: "success", context: "codex-review-watch", description: $d}' > "$TMP/heartbeat.json"
  # Rule 23's bound: the POST's time limit is at most 60 s, so no POST of ours is still open when the next tick reads.
  local GH_TIMEOUT=$(( GH_TIMEOUT < 60 ? GH_TIMEOUT : 60 ))
  gh_api POST "/repos/$REPO/statuses/$HB_MAIN" "$TMP/heartbeat.json" >/dev/null || prc=$?
  if (( prc != 0 )); then log "heartbeat: post failed; the next tick reads main and posts again if none landed"; return 1; fi
  log "heartbeat posted on main ${HB_MAIN:0:7}"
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

# Rule 10 (v1.7.0, DEVOS-280): in App mode the tick does no PR work at all in this version, ready or not; only the
# heartbeat runs (it reports liveness with the personal token, as before). App-posted statuses arrive with DEVOS-281.
if (( APP_MODE )); then
  HB_NOTE="App mode: no PR work"
  if app_ready; then HB_NOTE="$HB_NOTE (ready, part a1)"; log "App mode: ready; App-posted codex-review statuses arrive with DEVOS-281, so no PR work this tick"
  else HB_NOTE="$HB_NOTE (not ready)"; log "App mode: not ready: $APP_WHY; no PR work this tick"; fi
  heartbeat || true
  exit 0
fi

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

  log "PR #$pr ${sha:0:7}: reviewing as $label against $contract"
  set_status "$sha" pending "Codex review $label running" || true
  local started=$SECONDS elapsed
  set +e
  "$RUNNER" main "$sha" "$contract" "$label" > "$TMP/run.log" 2>&1 8>&-; rc=$?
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
      set_status "$sha" pending "Codex review $label could not run (attempt $fails of $REVIEW_RETRY_MAX); retry in $((wait / 60)) min" || true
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
    : > "$STATE/$sha.retry-closed"; log "${sha:0:7}: pending retry closed (no longer a PR head)"
  else log "${sha:0:7}: could not close the pending retry; will try again"; fi
done

heartbeat || true
