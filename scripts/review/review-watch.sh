#!/usr/bin/env bash
# DevOS — review watcher: run the Codex review automatically on each new PR head (DEVOS-60)
# Version: 1.8.0
# v1.8.0 (DEVOS-296, decision 0042): a head that only merges main into a head this watcher already passed keeps that
#   PASS without a paid review, when git proves it (try_carry). Any doubt or failure means a normal review.
# a0b-3 (DEVOS-283, rule 23): the heartbeat is stateless and uses GitHub's clock (see heartbeat() below); no
#   heartbeat file is read or written. The heartbeat POST's time limit is at most 60 s.
# a0b-4 (DEVOS-283, rule 24): curl parses GitHub's headers (%{header_json}, curl 7.83+); status contexts are
#   compared case-insensitively, as GitHub does.
# v1.7.0 (DEVOS-282, part a0 of DEVOS-276, GI-3c, rules 11, 15-17): tick hardening. Before anything is made,
#   chmodded, opened or locked, the temp base and the state dir must be places no other uid can rearrange; a missing
#   state dir is made with mkdir and then checked like an existing one. A non-regular lock is moved aside (never
#   deleted) under a short state-dir lock; --dry-run changes nothing. The review runner never inherits the tick lock (fd 8).
#   Review and heartbeat behaviour are unchanged from v1.6.0 (the heartbeat's rule 19 is part a0b, DEVOS-283).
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
MIRROR="$DIR/mirror.git"   # DEVOS-296: bare objects only; PR code is never checked out or run here
CARRY_REMOTE="${CARRY_REMOTE:-git@github.com:$REPO.git}"   # read with the review runner's read-only deploy key
REVIEW_AUTHORS="${REVIEW_AUTHORS:-kkarnati1980}"   # space-separated GitHub logins whose PRs are reviewed
trusted_pr() {  # one PR object on stdin -> 0 only when its head is in $REPO and its author is on REVIEW_AUTHORS
  jq -e --arg r "$REPO" --arg a " $REVIEW_AUTHORS " \
    '((.head.repo.full_name // "") == $r) and ((.user.login // "") as $u | $u != "" and ($u | test("^[A-Za-z0-9-]+$"))
      and ($a | contains(" " + $u + " ")))' >/dev/null
}
die() { log "ERROR $*"; exit 1; }
# Rule 45 (Codex PR332-r2-1, PR332-r4-1): the number checks read a number's exact decimal value from jq's text, which
# only a jq that keeps decimal values gives (jq 1.6, or a 1.7 build without decimal support, rounds a number such as
# 4503599627370496.1 when it parses the page). So the property itself is probed at start, before any request: jq must
# print that number back unchanged, or the watcher stops. No version string is trusted. (Ubuntu 24.04's apt jq 1.7.1,
# ADR-0002, keeps it.)
JQP="$(printf '%s' '4503599627370496.1' | jq -r tostring 2>/dev/null)" || JQP=""
[[ "$JQP" == "4503599627370496.1" ]] \
  || die "this jq rounds numbers (rule 45: a jq that keeps decimal values, such as Ubuntu 24.04's jq 1.7.1, is required); 4503599627370496.1 came back as '${JQP:-nothing}'"
# Rule 47 (PR333-r3-1): the strict-JSON validator. Every lenient form any parser here accepts is refused: a leading zero
# or other non-RFC 8259 number, NaN or Infinity, a repeated member name at any depth, bad UTF-8 or a BOM, a lone
# surrogate escape or noncharacter, a number outside the IEEE double range (rule 48: decided on the token's exact decimal
# value, in either form), control characters in strings, and anything after the one value.
STRICT_JSON_PY='
import json, sys
def no_dup(pairs):
    keys = [k for k, _ in pairs]
    if len(set(keys)) != len(keys): raise ValueError("repeated member name")
    return dict(pairs)
def bad_const(c): raise ValueError("not a JSON number: " + c)
from decimal import Decimal
DMAX = Decimal(sys.float_info.max)   # exact: a float converts to Decimal with no rounding
DMIN = Decimal(5e-324)               # exact: the smallest subnormal, 2**-1074
def in_range(x):
    # Rule 48 (design note after PR333-r5): the range is decided on the token text exact decimal value, for both
    # number forms, never after a conversion (int is exact and unbounded, float rounds). copy_abs and the comparisons are
    # exact; no context rounding is applied anywhere.
    d = Decimal(x)
    if not d.is_finite(): raise ValueError("not a JSON number")
    m = d.copy_abs()
    if m > DMAX or (m != 0 and m < DMIN): raise ValueError("number outside the IEEE double range")
    return d
def bad_char(o): return 0xD800 <= o <= 0xDFFF or 0xFDD0 <= o <= 0xFDEF or (o & 0xFFFE) == 0xFFFE
def no_surrogate(v):
    if isinstance(v, str):
        if any(bad_char(ord(ch)) for ch in v): raise ValueError("lone surrogate or noncharacter")
    elif isinstance(v, dict):
        for k, x in v.items(): no_surrogate(k); no_surrogate(x)
    elif isinstance(v, list):
        for x in v: no_surrogate(x)
with open(sys.argv[1], "rb") as f: raw = f.read()
text = raw.decode("utf-8", "strict")
no_surrogate(json.loads(text, object_pairs_hook=no_dup, parse_constant=bad_const, parse_float=in_range, parse_int=in_range, strict=True))
'
# The validator itself is probed at start, before any request and before any file is made (it reads stdin): it must
# accept a plain answer and refuse 01, a repeated member name and NaN.
SJ1=0; printf '%s' '{"total_count":1,"a":[1,"x"]}' | python3 -I -c "$STRICT_JSON_PY" /dev/stdin >/dev/null 2>&1 || SJ1=$?
SJ2=0; printf '%s' '{"total_count":01}' | python3 -I -c "$STRICT_JSON_PY" /dev/stdin >/dev/null 2>&1 || SJ2=$?
SJ3=0; printf '%s' '{"x":{"a":1},"x":{"b":2}}' | python3 -I -c "$STRICT_JSON_PY" /dev/stdin >/dev/null 2>&1 || SJ3=$?
SJ4=0; printf '%s' '{"x":NaN}' | python3 -I -c "$STRICT_JSON_PY" /dev/stdin >/dev/null 2>&1 || SJ4=$?   # pre-review L3
(( SJ1 == 0 && SJ2 != 0 && SJ3 != 0 && SJ4 != 0 )) \
  || die "no working strict-JSON validator (rule 47: python3 is required; installed by install-review-watch.sh)"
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
# Rule 16 (Codex PR311-r3-2, r4-1): the tick dir is made only in a temp base no other uid can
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

TMP="$(mktemp -d -p "$TBASE")"; chmod 700 "$TMP"; trap 'rm -rf -- "$TMP"' EXIT   # rule 16: made only in a safe temp base
[[ -s "$ENVF" ]] || die "missing $ENVF (run install-review-watch.sh)"
( umask 077; printf 'Authorization: Bearer %s\n' "$(sed -n 's/^GITHUB_REVIEW_TOKEN=//p' "$ENVF" | head -n1 | tr -d '\r\n')" > "$TMP/auth" )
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
cap() {  # <var> <cmd...> -> var = cmd's stdout when cmd exits 0; otherwise var = "" and cap returns cmd's status
  # a1-1a pre-review 1: never `unset` the caller's variable (that would drop its `local` and write a global); the
  # caller declares it local, and a non-zero return always means "no value".
  local __o __rc=0
  __o="$("${@:2}")" || __rc=$?
  if (( __rc != 0 )); then printf -v "$1" '%s' ""; return "$__rc"; fi
  printf -v "$1" '%s' "$__o"
}
strict_json() {  # <file> -> 0 only when the bytes are one I-JSON value (RFC 8259 and RFC 7493), rule 47
  # PR333-r3-1: jq's parser is lenient (it reads 01 as 1, nan as null, keeps the last of two members with one name and
  # turns bad UTF-8 into U+FFFD), so jq never decides whether an answer is JSON. Python's json module, with its
  # lenient extensions turned off, is the validator; jq reads the page only after it passes.
  python3 -I -c "$STRICT_JSON_PY" "$1" 2>/dev/null
}
gh_all() {  # path key [strict] -> the joined list. strict (a1-1a-i-A, Codex PR331-r1-1): the answer must be complete:
  # each page carries the same numeric total_count, the joined list has exactly that many entries, and a list that
  # would need more than 30 pages is a failed read, never a silently cut-short one. A list that reaches its total on a
  # full page ends there (PR331-r2-1: exactly 3,000 entries is complete within the limit).
  local path="$1" key="$2" strict="${3:-}" page=1 n acc chunk total="" t
  acc="$(mktemp "$TMP/all.XXXXXX")"; chunk="$(mktemp "$TMP/page.XXXXXX")"
  printf '[]' > "$acc"
  while :; do
    gh_api GET "${path}&per_page=100&page=${page}" > "$chunk" || { rm -f "$acc" "$chunk"; return 1; }
    if [[ -n "$strict" ]]; then
      # Rule 47 (Codex PR333-r1 to r3): a strict page is checked as bytes before jq reads it as values: one I-JSON
      # value (valid UTF-8, RFC 8259 grammar, no repeated member name, no lone surrogate), or the list is unreadable.
      strict_json "$chunk" || { log "not strict JSON (rule 47): GET ${path%%\?*}"; rm -f "$acc" "$chunk"; return 1; }
      # Rule 45 (see RUN_DEF): total_count's jq 1.7 text is plain digits, so its value is exactly that integer (no sign,
      # point or exponent); any other text, such as 1.000, is not an answer GitHub gives, so the list is unreadable.
      t="$(jq -e '.total_count | select(type == "number" and (tostring | test("^(0|[1-9][0-9]{0,15})$")))' "$chunk" 2>/dev/null)" && [[ "$t" =~ ^(0|[1-9][0-9]{0,15})$ ]] \
        && [[ -z "$total" || "$t" == "$total" ]] || { log "no consistent total_count: GET ${path%%\?*}"; rm -f "$acc" "$chunk"; return 1; }
      total="$t"
      # Codex PR331-r3-1: the 30-page limit is a bound on the answer, not on the loop: a total over 3,000 is refused
      # before any join, and below a page is never longer than the 100 entries asked for.
      (( total <= 3000 )) || { log "list longer than 30 pages: GET ${path%%\?*}"; rm -f "$acc" "$chunk"; return 1; }
    fi
    if [[ -n "$key" ]]; then jq -c ".${key}" "$chunk" > "$chunk.k" && mv "$chunk.k" "$chunk" || { rm -f "$acc" "$chunk"; return 1; }; fi
    # Rule 20 (Codex PR314-r5-1): a read is a success only when its shape is proved. A 2xx page whose list (or whose
    # field) is missing, null or not an array is a failed read, never an empty list ([] + null is []).
    jq -e -s 'length == 1 and (.[0] | type == "array")' "$chunk" >/dev/null 2>&1 || { log "not a list: GET ${path%%\?*}"; rm -f "$acc" "$chunk"; return 1; }
    jq -c -s '.[0] + .[1]' "$acc" "$chunk" > "$acc.n" && mv "$acc.n" "$acc" || { rm -f "$acc" "$chunk"; return 1; }
    n="$(jq 'length' "$chunk")"
    if [[ -n "$strict" ]] && (( n > 100 )); then log "page longer than 100 entries: GET ${path%%\?*}"; rm -f "$acc" "$chunk"; return 1; fi
    if (( n < 100 )); then break; fi
    # Codex PR331-r2-1: in strict mode the list ends when it holds total_count entries, so a complete list of exactly
    # 30 full pages (3,000 entries) is read whole; only a list still short of its total after page 30 is refused.
    if [[ -n "$strict" ]] && (( $(jq 'length' "$acc") >= total )); then break; fi
    if (( page >= 30 )); then
      [[ -z "$strict" ]] || { log "list longer than 30 pages: GET ${path%%\?*}"; rm -f "$acc" "$chunk"; return 1; }
      break
    fi
    page=$((page + 1))
  done
  if [[ -n "$strict" ]]; then
    n="$(jq 'length' "$acc")" && [[ "$n" == "$total" ]] || { log "list length is not its total_count: GET ${path%%\?*}"; rm -f "$acc" "$chunk"; return 1; }
  fi
  cat "$acc"; rm -f "$acc" "$chunk"
}

FG_WF=".github/workflows/floor-guard.yml"   # DEVOS-195: matched by file path, never by workflow name
# Rule 41 (design note after Codex PR330-r3): one definition of a complete workflow-run answer. Part A uses it for the
# run list in ci_green; part B (#330 split) also uses it for the single-run read in rerun_cigate. Every field a decision uses is present, key
# included, in its documented form: an integer id, a status from GitHub's list and, once completed, one of its
# conclusions (null before). ci_green also needs workflow_id and path to group and match runs; workflow_id is a positive
# integer. Rule 42 (design note after Codex PR330-r5-1): the latest run of a workflow is the one with the highest id
# (GitHub allocates run ids in increasing order, and a re-run keeps its id), so order comes from an integer the list
# already proves, never from a formatted string. created_at is not read, so it is not checked. Rule 43 (design note
# after Codex PR331-r4-1): a run answer is about the SHA asked for: every listed run's head_sha equals that SHA, so the
# query filter is proved, never trusted. Identity is part of completeness: what a decision is about is checked like
# what it reads. Rule 44 (design note after Codex PR331-r5): a number used as an identity is a safe integer
# (1..2^53-1), so jq neither rounds it nor prints it in E notation; and an answer must be consistent with itself:
# workflow_id and path name one workflow both ways (one path per workflow_id, one workflow_id per path), or the
# list is unreadable.
# Rule 45 (design note after Codex PR332-r1, restated after PR332-r3): a number the workflow-run reads use (a run id,
# a workflow_id, the strict list's total_count) counts only when the decimal value GitHub sent is exactly the integer
# used. jq 1.7 keeps a number's decimal value (not its bytes) and its text for it is plain digits exactly when that
# value is an integer with no fraction or exponent left: 1e0, 1.0e1 and 0.1e1 are exactly 1, 10 and 1 and print so,
# while 4503599627370496.1 prints its fraction. So the test is: jq's text is plain digits (no leading zero, at most 16)
# and, for ids, the value is 1..2^53-1. Forms that are integers but print otherwise (1.000, 100E1, 1E+1) are refused;
# that fails closed, and GitHub sends none of them. The bytes are never the test, and neither is a double check
# (`. == floor` passes 4503599627370496.1). This needs a jq that keeps decimal values, which the watcher probes at start (PR332-r4-1).
# (hb_newest's total_count is a DEVOS-280 follow-up.)
RUN_DEF='def safe_id: type == "number" and (tostring | test("^[1-9][0-9]{0,15}$")) and . <= 9007199254740991;
  def run_ok: type == "object" and (.id | safe_id)
    and (.status | type) == "string"
    and (.status | IN("requested", "queued", "pending", "waiting", "in_progress", "completed"))
    and has("conclusion")
    and ((.status == "completed" and (.conclusion | IN("success", "failure", "neutral", "cancelled", "skipped",
            "timed_out", "action_required", "stale", "startup_failure")))
         or (.status != "completed" and .conclusion == null));
  def list_run_ok: run_ok and (.workflow_id | safe_id)
    and (.path | type) == "string" and (.path | length) > 0 and (.path | test("[[:cntrl:]]") | not)
    and .head_sha == $sha;'
CG_WF=".github/workflows/ci-gate.yml"
ci_green() {  # sha -> 0 green; 1 not green; 3 cannot read workflow runs (token lacks Actions: Read);
              # 4 reviewable: every red run is floor-guard or ci-gate with conclusion failure, floor-guard among them
  # All DevOS CI is GitHub Actions. Take the latest run of each workflow for this SHA (all pages); every one
  # must have completed with success/skipped/neutral, and there must be at least one.
  local runs
  runs="$(gh_all "/repos/$REPO/actions/runs?head_sha=$1" workflow_runs strict)" || return 3   # PR331-r1-1: complete or nothing
  # Rule 41 (Codex PR330-r3-2): the list decides only when every run in it is a complete answer (RUN_DEF). One run with
  # a missing id, workflow_id, path, status or conclusion makes the whole list unreadable (3), so no
  # grouping, match or "no failed ci-gate run" is ever drawn from a partial answer. PR331-r1-2: run ids are unique in
  # the list; two snapshots of one run (pages read while it was re-run) make it ambiguous, so it is unreadable too.
  jq -e --arg sha "$1" "$RUN_DEF"' all(.[]; list_run_ok) and (map(.id) | unique | length) == length
      and ([.[] | [.workflow_id, .path]] | unique | (map(.[0]) | unique | length) == length and (map(.[1]) | unique | length) == length)' <<<"$runs" >/dev/null || { log "${1:0:7}: the workflow-run list is not a complete answer"; return 3; }
  if jq -e '[group_by(.workflow_id)[] | max_by(.id)] as $latest
         | ($latest | length) > 0 and all($latest[]; .status == "completed"
           and (.conclusion == "success" or .conclusion == "skipped" or .conclusion == "neutral"))' \
     <<<"$runs" >/dev/null; then return 0; fi
  # DEVOS-195: a head held only by the floor guard (and the ci-gate aggregator that reflects it) is reviewed, so
  # Codex can write FLOOR-GUARD KEEP lines. Any other red, or any unfinished run, still waits.
  if jq -e --arg fg "$FG_WF" --arg cg "$CG_WF" '[group_by(.workflow_id)[] | max_by(.id)] as $latest
         | [$latest[] | select((.status == "completed"
             and (.conclusion == "success" or .conclusion == "skipped" or .conclusion == "neutral")) | not)] as $red
         | all($red[]; .status == "completed" and .conclusion == "failure" and (.path == $fg or .path == $cg))
           and any($red[]; .path == $fg)' <<<"$runs" >/dev/null; then
    # The failed ci-gate run to re-run after a PASS with Keeps (none when ci-gate is not red).
    # Rule 34 (PR324-r4 sweep): ci_green runs under `set +e`, so the id is taken by cap (jq's own first(), no pipe) and
    # its write is checked; a failure is an unreadable head (3), never a head with no ci-gate run to re-run.
    # Rule 41 (Codex PR330-r3-2): no `// empty`. "No failed ci-gate run" is an empty match list, and a matched run
    # without an integer id is an error (3), so a partial answer can never read as "none". Rule 44 (pre-review of
    # a1-1a-i-A2): `+ 0` makes jq print the id in canonical form; jq 1.7 keeps a number's source text, so 100E1 or
    # 1.000 would otherwise be recorded as written and build a wrong re-run path.
    local cg
    cap cg jq -r --arg cg "$CG_WF" '[[group_by(.workflow_id)[] | max_by(.id)][]
         | select(.path == $cg and .conclusion == "failure")]
         | if length == 0 then "" elif (.[0].id | type) == "number" and (.[0].id | . == floor and . > 0)
           then (.[0].id + 0 | tostring) else error("ci-gate run without an id") end' <<<"$runs" || return 3
    printf '%s' "$cg" > "$TMP/cigate.$1" || return 3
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
  # Pre-review L1: a run that is no longer failed (re-run by hand and green, say) is never POSTed again; a run still in
  # progress is read again each tick and decided only once it has finished (rule 41 below).
  # a1-1a-i-B1 (DEVOS-280; the rerun_cigate half of rules 41, 43, 45 and 47): the single-run answer is a proof only
  # when it is read whole. It is kept as bytes in a file (never a shell variable or a pipe), accepted by the strict-JSON
  # validator (rule 47), and only then read by jq from that file. It must be one complete run by RUN_DEF, the same
  # definition ci_green uses (rule 41: a documented status and, once completed, a documented conclusion, key present),
  # and it must be the run asked for (rule 43), compared as jq's canonical integer text (rule 45: safe_id refuses 777.0).
  # Any other answer is read again next tick: never POSTed, never marked done.
  local rj conc
  rj="$(mktemp "$TMP/run.XXXXXX")" || { log "${sha:0:7}: cannot make a place for ci-gate run $id; retry next tick"; return 0; }
  gh_api GET "/repos/$REPO/actions/runs/$id" > "$rj" || { rm -f "$rj"; log "${sha:0:7}: cannot read ci-gate run $id; retry next tick"; return 0; }
  strict_json "$rj" || { rm -f "$rj"; log "${sha:0:7}: ci-gate run $id is not strict JSON (rule 47); retry next tick"; return 0; }
  cap conc jq -r -s --arg id "$id" "$RUN_DEF"' if length == 1 and (.[0] | run_ok) and (.[0].id | tostring) == $id
      then .[0] | "\(.status) \(.conclusion)" else "bad" end' "$rj" \
    || { rm -f "$rj"; log "${sha:0:7}: cannot read ci-gate run $id; retry next tick"; return 0; }
  rm -f "$rj"
  [[ "$conc" != bad ]] || { log "${sha:0:7}: ci-gate run $id is not a complete answer (status, conclusion, id); retry next tick"; return 0; }
  # Rule 41 (Codex PR330-r4-1): only a final answer is a conclusion. A run that is not completed proves neither "failed"
  # nor "not failed", so it is read again next tick and never marked done.
  if [[ "$conc" != completed\ * ]]; then
    log "${sha:0:7}: ci-gate run $id is '$conc' (not finished); read again next tick"
    return 0
  fi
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
#   <sha>.pr / .label / .contract   PR number, review label and contract, written (record) before a verdict can be stored
#   <sha>.msg                the comment to publish (could-not-run report, or built from the stored verdict by publish)
#   <sha>.state              final status to publish: "<success|failure|error> <description>"
#   <sha>.commented, <sha>.statused   publication steps that succeeded (each done exactly once)
#   <sha>.published          both done; <sha>.done is the v1.0.x equivalent
#   <sha>.fails, <sha>.retry_at   v1.5.0: failed attempts so far, and the epoch before which no retry runs
#   <sha>.retry-closed       v1.5.0: the pending retry of a superseded SHA was closed with an error status
# Codex PR529-r3 (medium): a publication is pending when <sha>.pr exists, <sha>.published does not, and there is a stored
# verdict or a <sha>.msg. The message is only derived from these records, so publish can build it on any later tick.
record() {  # pr sha label contract -> each non-empty value replaces its record whole; the PR number comes last
  local sha="$2" kv old
  # Codex PR530-r1 (medium): a record that already names another PR is never taken over, so a pending verdict stays with
  # the PR it was reviewed for (behaviour 13). The caller sees the failure and does not publish under the other PR.
  # A record without a stored verdict or message is a stale one from a stopped tick and is replaced.
  if [[ -n "$1" && -s "$STATE/$sha.pr" ]] && pending_report "$sha"; then
    old="$(cat "$STATE/$sha.pr")" || return 1; [[ "$old" == "$1" ]] || return 2
  fi
  for kv in "contract=$4" "label=$3" "pr=$1"; do
    [[ -n "${kv#*=}" ]] || continue
    echo "${kv#*=}" > "$STATE/$sha.${kv%%=*}.tmp" && mv "$STATE/$sha.${kv%%=*}.tmp" "$STATE/$sha.${kv%%=*}" || return 1
  done
}
# Codex PR530-r2-1/2 (medium): 0 when <sha> has a pending publication (stored verdict or message) recorded for a PR other
# than $2. The loop then leaves it to the drain, which publishes it to its own PR in the same tick.
owned_elsewhere() {  # sha pr
  local own
  [[ -s "$STATE/$1.pr" ]] && pending_report "$1" || return 1
  own="$(cat "$STATE/$1.pr" 2>/dev/null)" || return 0  # unreadable: left to the drain, which skips it until the record can be read
  [[ "$own" != "$2" ]]
}
forget() { rm -f "${STATE:?}/${1:?}.pr" "${STATE:?}/${1:?}.label" "${STATE:?}/${1:?}.contract"; }  # sha: no verdict of ours was stored
next_round() {  # pr -> 1 + this PR's heads that have a result; a record left by a stopped tick does not count
  local f sha n=1
  for f in "$STATE"/*.pr; do
    [[ -f "$f" && "$(cat "$f")" == "$1" ]] || continue
    sha="${f##*/}"; sha="${sha%.pr}"
    if pending_report "$sha" || published "$sha"; then n=$((n + 1)); fi
  done
  echo "$n"
}
published() { [[ -e "$STATE/$1.published" || -e "$STATE/$1.done" ]]; }
# DEVOS-296 (pre-review M1): 0 when <sha> has a result to publish: a stored verdict, a message, or an error state whose message was
# lost (publish rebuilds it). Every pending check uses this one helper, so a lost message never makes a head look unreviewed.
pending_report() {  # sha
  [[ -s "$VDIR/$1.json" || -s "$STATE/$1.msg" ]] && return 0
  # Codex PR546-r1 (Opus pre-review): a state that exists but cannot be read counts as pending (publish defers), never as "no report".
  [[ -s "$STATE/$1.state" ]] || return 1
  local st; st="$(cat "$STATE/$1.state" 2>/dev/null)" || return 0
  [[ "$st" == error* ]]
}
already_commented() {  # pr sha -> 0 posted; 1 not on the PR; 2 cannot read the comments (do not POST this tick)
  # Only a comment by the watcher's own account counts (REVIEW_BOT_LOGIN, default the repo owner whose token posts),
  # so another user's copy of the first line can never stand in for the verdict.
  local pr="$1" sha="$2" head cs
  head="$(head -n1 "$STATE/$sha.msg")" || return 2
  cs="$(gh_all "/repos/$REPO/issues/$pr/comments?per_page=100" '')" || return 2
  # Codex PR52-r5: gh_all stops at 30 pages; a list that reached the cap may be truncated, so it proves nothing.
  (( $(jq 'length' <<<"$cs") < 3000 )) || return 2
  jq -e --arg h "$head" --arg c "- **Commit:** \`$sha\`" --arg bot "${REVIEW_BOT_LOGIN:-kkarnati1980}" \
    'any(.[]; ((.user.login // "") == $bot) and ((.body // "") | startswith($h) and contains($c)))' <<<"$cs" >/dev/null && return 0
  return 1
}

publish() {  # pr sha -> 0 when comment and final status are both posted (retried on later ticks otherwise)
  local pr="$1" sha="$2" st desc
  if [[ ! -s "$STATE/$sha.msg" || ! -s "$STATE/$sha.state" ]]; then
    # Codex PR543-r3 (and the Opus pre-review): a could-not-run report is final. Its state is stored first (by rename), then its message
    # (by rename). Whichever of the two is missing is rebuilt here from the other, and verdict_msg never runs while either exists as a
    # could-not-run record, so one stopped or failed write can never let a stored whole PASS replace the report (both renames failing in one tick is the documented limit; see the contract).
    local lbl="PR$pr-manual"; [[ -s "$STATE/$sha.label" ]] && { lbl="$(cat "$STATE/$sha.label")" || return 1; }
    # Codex PR546-r1 (medium): the records are read once, each read is checked, and a failed read defers publication to a later tick;
    # it is never taken for "not a could-not-run report" (that would let a stored whole PASS replace the final report).
    local has_msg=0 has_state=0 msg_head="" state_txt="" cnr=0
    if [[ -s "$STATE/$sha.msg" ]]; then has_msg=1; msg_head="$(head -n1 "$STATE/$sha.msg")" || { log "PR #$pr ${sha:0:7}: report message unreadable; retried next tick"; return 1; }; fi
    if [[ -s "$STATE/$sha.state" ]]; then has_state=1; state_txt="$(cat "$STATE/$sha.state")" || { log "PR #$pr ${sha:0:7}: report state unreadable; retried next tick"; return 1; }; fi
    if [[ $has_msg -eq 1 ]]; then
      [[ "$msg_head" == *' — could not run (exit '* ]] && cnr=1
    fi
    if [[ $has_msg -eq 1 && $has_state -eq 0 && $cnr -eq 1 ]]; then
      echo "error Codex review could not run ($lbl)" > "$STATE/$sha.state.tmp" && mv "$STATE/$sha.state.tmp" "$STATE/$sha.state" || return 1
    elif [[ $has_msg -eq 0 && $has_state -eq 1 && "$state_txt" == error* ]]; then
      { printf '### Codex review %s — could not run (exit unknown)\n\n- **Commit:** `%s`\n\nThe review did not complete and its first report was lost before it was stored. It will not be retried again for this commit; push a new commit, or run the installer with RETRY_FAILED=1.\n' "$lbl" "$sha"; } > "$STATE/$sha.msg.tmp" \
        && mv "$STATE/$sha.msg.tmp" "$STATE/$sha.msg" || return 1
    else
    [[ -s "$VDIR/$sha.json" ]] || { log "PR #$pr ${sha:0:7}: nothing to publish"; return 1; }
    verdict_msg "$pr" "$sha" || { log "PR #$pr ${sha:0:7}: no message could be built from the stored verdict; retried next tick"; return 1; }
    fi
  fi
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

verdict_msg() {  # pr sha -> 0, 1 (not built yet, retried) or 3 (the copy of the verdict could not be read or is not whole); writes <sha>.msg and <sha>.state from the stored verdict and the records; publish calls it, and review_one once after a failed runner
  local sha="$2" label="PR$1-manual" contract=unknown v from vf="$TMP/vm.$2.json"
  if [[ -e "$STATE/$sha.label" ]]; then label="$(cat "$STATE/$sha.label")" || return 1; fi
  if [[ -e "$STATE/$sha.contract" ]]; then contract="$(cat "$STATE/$sha.contract")" || return 1; fi
  # Codex PR520-r3 (high): one copy of the stored verdict, so the status, the verdict, the summary and the findings come from
  # the same bytes even if a manual review rewrites the file while this runs. Nothing below reopens "$vf".
  cp "$VDIR/$sha.json" "$vf" || return 1
  # A copy that is not a whole verdict (a writer is mid-way) makes no message; the next tick publishes the stored one.
  jq -e '.verdict == "PASS" or .verdict == "CHANGES_REQUESTED"' "$vf" >/dev/null 2>&1 || return 3
  # Codex PR529-r2 (medium): publish calls this function in an `||` list, where errexit is off (rule 5), so every read and write checks
  # its own status. Every value comes from the copy first; nothing is written until all of them are in hand, and each file
  # is written to a temp name and renamed, so a failed step leaves no message and no state and the next tick retries.
  local summary table="" parent="" nfind
  v="$(jq -r .verdict "$vf")" || return 3
  [[ "$v" == PASS || "$v" == CHANGES_REQUESTED ]] || return 3
  from="$(jq -r '.carriedFrom // ""' "$vf")" || return 3
  summary="$(jq -r .summary "$vf")" || return 3
  nfind="$(jq '.findings | length' "$vf")" || return 3
  [[ "$nfind" =~ ^[0-9]+$ ]] || return 3
  if (( nfind > 0 )); then
    table="$(jq -r '.findings[] | "| \(.severity) | `\(.file):\(.line)` | \(.evidence | gsub("\\|"; "\\\\|") | gsub("\n"; " ")) | \(.consequence | gsub("\\|"; "\\\\|") | gsub("\n"; " ")) |"' "$vf")" || return 3
  fi
  if [[ -n "$from" ]]; then parent="$(jq -r .mergeParent "$vf")" || return 3; fi
  # Codex PR529-r1-2 (medium) and its pre-review: a PR<n>-r<k> label belongs only to a verdict this watcher stored, decided from
  # the copied bytes and not from the caller: the copy is a carry (it has carriedFrom) or it is the one the watcher's own review
  # recorded (<sha>.reviewed). Any other verdict (a manual one that replaced the file, seen whole or after a half-written copy
  # on an earlier tick) is published as PR<n>-manual, and the label record is dropped.
  local sum have
  sum="$(sha256sum < "$vf")" || return 1
  have=""
  if [[ -e "$STATE/$sha.reviewed" ]]; then have="$(cat "$STATE/$sha.reviewed")" || return 1; fi
  if [[ -z "$from" && "$sum" != "$have" ]]; then label="${label%-manual}"; label="${label%-r*}-manual"; rm -f "$STATE/$sha.label"; fi
  {
    printf '### Codex review %s — **%s**\n\n' "$label" "$v"
    printf -- '- **Commit:** `%s`\n- **Contract:** `%s`\n- **Summary:** %s\n\n' "$sha" "$contract" "$summary"
    if (( nfind > 0 )); then
      printf '| Severity | File:line | Evidence | Consequence |\n|---|---|---|---|\n%s\n\n' "$table"
    fi
    if [[ -n "$from" ]]; then
      printf 'No new Codex review ran (decision 0042): this head only merges main (`%s`) into `%s`, which passed. Summary and findings are copied from that review.\n\n' "$parent" "$from"
    fi
    printf 'Merge gate (D1): green CI **and** a PASS on this exact SHA. Verdict stored on the server as `verdicts/%s.json`.\n' "$sha"
  } | redact > "$STATE/$sha.msg.tmp" || { rm -f "$STATE/$sha.msg.tmp"; return 1; }
  # DEVOS-296: the description starts "Codex PASS (PR<n>-r<k>)" as for a review, so every reader takes it unchanged.
  if [[ "$v" == "PASS" ]]; then echo "success Codex PASS ($label)${from:+ carried from ${from:0:7} (clean merge of main)}" > "$STATE/$sha.state.tmp" || return 1
  else echo "failure Codex CHANGES_REQUESTED ($label)" > "$STATE/$sha.state.tmp" || return 1; fi
  # State first, then the message: the message is what makes a head publishable, so it comes last.
  mv "$STATE/$sha.state.tmp" "$STATE/$sha.state" && mv "$STATE/$sha.msg.tmp" "$STATE/$sha.msg" || return 1
}

# DEVOS-296 (decision 0042): <sha> keeps the PASS of its first parent H1 only when all of these hold: two parents H1 and
# M; H1 has a PASS this watcher reviewed (not itself carried) and published for this PR; M is in main; merging H1 and M
# gives exactly <sha>'s tree with no conflict; and <sha> changes no file against main that H1 did not. The PR's base is
# checked by the caller. It runs under `if`, where errexit is off, so every step returns on failure.
passed_here() {  # pr sha -> 0 when this watcher reviewed <sha> for this PR, passed it and published that
  local pr="$1" sha="$2"
  [[ -s "$VDIR/$sha.json" && -e "$STATE/$sha.published" && "$(cat "$STATE/$sha.pr" 2>/dev/null)" == "$pr" ]] || return 1
  # Codex PR530-r1: the label that was published must name this PR too (PR<n>-r<k>), not only the PR record.
  [[ "$(cat "$STATE/$sha.label" 2>/dev/null)" == "PR${pr}-r"[0-9]* ]] || return 1
  [[ "$(cat "$STATE/$sha.state" 2>/dev/null)" == "success Codex PASS ("* ]] || return 1
  [[ -s "$STATE/$sha.reviewed" && "$(sha256sum < "$VDIR/$sha.json")" == "$(cat "$STATE/$sha.reviewed")" ]] || return 1
  jq -e '.verdict == "PASS" and (has("carriedFrom") | not)' "$VDIR/$sha.json" >/dev/null 2>&1
}
# One budget for all carry work in a tick (all candidates together), so carry plus the one review stays inside the
# service's limit. The key is the runner's read-only deploy key, never whatever else root holds.
CARRY_BUDGET="${CARRY_BUDGET:-120}"; [[ "$CARRY_BUDGET" =~ ^[0-9]{1,3}$ ]] && (( 10#$CARRY_BUDGET <= 120 )) || CARRY_BUDGET=120
carry_spent=0
carry_left() { echo $(( 10#$CARRY_BUDGET - carry_spent - (SECONDS - carry_from) )); }
mgit() {
  local left; left="$(carry_left)"
  (( left > 0 )) || return 1
  GIT_TERMINAL_PROMPT=0 GIT_SSH_COMMAND="ssh -i ${DEVOS_SSH_KEY:-/root/.ssh/devos_ro} -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=accept-new" \
    timeout -k 5 "$left" git --git-dir="$MIRROR" "$@" 7>&- 8>&-
}
changed_files() {  # head outfile -> the files <head> changes since its merge base with main, NUL-ended and sorted
  local base
  base="$(mgit merge-base "$1" refs/carry/main)" || return 1
  mgit diff --no-renames --name-only -z "$base" "$1" > "$TMP/carry.diff" || return 1
  LC_ALL=C sort -z "$TMP/carry.diff" > "$2"
}
carry_one() {  # pr sha contract -> 0 carried (recorded and published); 1 review normally
  local pr="$1" sha="$2" contract="$3" line h1 m tree want f label any=0
  for f in "$STATE"/*.pr; do   # no PASS of this PR stored -> nothing to carry, and nothing is fetched
    (( $(carry_left) > 0 )) || return 1
    [[ -f "$f" && "$(cat "$f")" == "$pr" ]] || continue
    f="${f##*/}"; passed_here "$pr" "${f%.pr}" && { any=1; break; }
  done
  (( any )) || return 1
  (( $(carry_left) > 0 )) || return 1
  [[ -d "$MIRROR" ]] || timeout "$(carry_left)" git init -q --bare "$MIRROR" >/dev/null 2>&1 || { log "PR #$pr: carry: cannot make the mirror"; return 1; }
  mgit fetch -q --no-tags "$CARRY_REMOTE" +refs/heads/main:refs/carry/main "+refs/pull/$pr/head:refs/carry/head" >/dev/null 2>&1 \
    || { log "PR #$pr ${sha:0:7}: carry: fetch failed; normal review"; return 1; }
  [[ "$(mgit rev-parse --verify -q refs/carry/head)" == "$sha" ]] || return 1
  line="$(mgit rev-list --parents -n 1 "$sha")" || return 1
  [[ "$line" =~ ^$sha\ ([0-9a-f]{40})\ ([0-9a-f]{40})$ ]] || return 1
  h1="${BASH_REMATCH[1]}"; m="${BASH_REMATCH[2]}"
  passed_here "$pr" "$h1" || return 1
  # Codex PR520-r2 (high): one immutable snapshot of H1's verdict. It is copied once, and the digest the watcher stored at
  # review time and the PASS shape are checked on the copy, so a manual review that rewrites $VDIR/$h1.json later cannot
  # change what is carried. Everything below reads the snapshot, never $VDIR/$h1.json.
  cp "$VDIR/$h1.json" "$TMP/h1.snap" || return 1
  [[ "$(sha256sum < "$TMP/h1.snap")" == "$(cat "$STATE/$h1.reviewed" 2>/dev/null)" ]] || return 1
  jq -e '.verdict == "PASS" and (has("carriedFrom") | not)' "$TMP/h1.snap" >/dev/null 2>&1 || return 1
  mgit merge-base --is-ancestor "$m" refs/carry/main || return 1
  tree="$(mgit merge-tree --write-tree "$h1" "$m")" || return 1   # exit 1 = conflict
  want="$(mgit rev-parse --verify -q "$sha^{tree}")" || return 1
  [[ "${tree%%$'\n'*}" == "$want" ]] || return 1
  changed_files "$sha" "$TMP/carry.new" && changed_files "$h1" "$TMP/carry.old" || return 1
  LC_ALL=C comm -z -23 "$TMP/carry.new" "$TMP/carry.old" > "$TMP/carry.extra" || return 1
  [[ ! -s "$TMP/carry.extra" ]] || return 1

  label="PR${pr}-r$(next_round "$pr")"
  jq --arg s "$sha" --arg h "$h1" --arg m "$m" --arg at "$(date -u +%FT%TZ)" '. + {sha: $s, carriedFrom: $h, mergeParent: $m, carriedAt: $at}' \
    "$TMP/h1.snap" > "$TMP/carry.json" || return 1
  # Codex PR520-r2 (medium): every write that takes time comes before the last budget check, and ln, the commit point,
  # follows it at once. Label and PR first: if the tick dies after the verdict is stored, the next one publishes it under
  # this label. A budget spent at any step removes those records again, so a normal review starts clean.
  record "$pr" "$sha" "$label" "$contract" || { [[ $? -eq 2 ]] || forget "$sha"; return 1; }  # 2: another PR's pending records stay
  cp "$TMP/carry.json" "$VDIR/$sha.json.tmp" || { rm -f "${VDIR:?}/${sha:?}.json.tmp"; forget "$sha"; return 1; }
  if ! (( $(carry_left) > 0 )); then
    rm -f "${VDIR:?}/${sha:?}.json.tmp"; forget "$sha"
    log "PR #$pr ${sha:0:7}: carry: budget spent; normal review"; return 1
  fi
  # ln never replaces: a verdict a manual review stored while we were checking wins.
  ln "$VDIR/$sha.json.tmp" "$VDIR/$sha.json" 2>/dev/null || { rm -f "${VDIR:?}/${sha:?}.json.tmp"; forget "$sha"; return 1; }
  rm -f "$VDIR/$sha.json.tmp"
  tried[$sha]=1
  log "PR #$pr ${sha:0:7}: PASS carried from ${h1:0:7} (clean merge of main) as $label"
  if publish "$pr" "$sha"; then rerun_cigate "$sha"; fi
  return 0
}

try_carry() {  # pr sha contract -> carry_one, charged against the tick's carry budget
  local rc=0
  carry_from=$SECONDS
  carry_one "$@" || rc=$?
  carry_spent=$(( carry_spent + SECONDS - carry_from ))
  return $rc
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
  if [[ -s "$STATE/$sha.msg" ]] || { ! [[ -s "$VDIR/$sha.json" ]] && pending_report "$sha"; }; then
    if owned_elsewhere "$sha" "$pr"; then log "PR #$pr ${sha:0:7}: pending publication belongs to PR #$(cat "$STATE/$sha.pr"); left to the drain"; continue; fi
    tried[$sha]=1
    if [[ $DRY -eq 1 ]]; then log "PR #$pr ${sha:0:7}: WOULD retry publication"; continue; fi
    if publish "$pr" "$sha"; then log "PR #$pr ${sha:0:7}: publication completed"; rerun_cigate "$sha"; fi
    continue
  fi
  # A stored verdict without a message (e.g. from a manual run): build the message and publish it. An empty
  # file is no verdict, as before v1.8.0. One that cannot be read as a verdict publishes nothing and is left untouched.
  if [[ -s "$VDIR/$sha.json" ]]; then
    if owned_elsewhere "$sha" "$pr"; then log "PR #$pr ${sha:0:7}: pending publication belongs to PR #$(cat "$STATE/$sha.pr"); left to the drain"; continue; fi
    tried[$sha]=1
    if [[ $DRY -eq 1 ]]; then log "PR #$pr ${sha:0:7}: WOULD publish the stored verdict"; continue; fi
    # Recorded before publishing, so the drain can finish it later; a contract recorded with the review is kept.
    known="$contract"; if [[ -s "$STATE/$sha.contract" ]]; then known=""; fi
    record "$pr" "$sha" "" "$known" || { log "PR #$pr ${sha:0:7}: cannot record the PR number; retried next tick"; continue; }
    if publish "$pr" "$sha"; then log "PR #$pr ${sha:0:7}: stored verdict published"; fi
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
  if [[ $ci -eq 3 ]]; then log "PR #$pr ${sha:0:7}: cannot read workflow runs - the token needs 'Actions: Read' (or the answer was incomplete; see the line above)"; unreadable=$((unreadable + 1)); continue; fi
  # Pre-review L1: a head that is green (or red for another reason) carries no stale floor-guard marker.
  if [[ $ci -ne 4 && $ci -ne 3 && $DRY -eq 0 ]]; then rm -f "$STATE/$sha.fgred"; fi
  if [[ $ci -eq 4 ]]; then
    log "PR #$pr ${sha:0:7}: only floor-guard/ci-gate red; reviewable for FLOOR-GUARD KEEP lines"
    if [[ $DRY -eq 0 ]]; then
      if [[ -s "$TMP/cigate.$sha" ]]; then cp "$TMP/cigate.$sha" "$STATE/$sha.fgred"; else echo none > "$STATE/$sha.fgred"; fi
    fi
  elif [[ $ci -ne 0 ]]; then log "PR #$pr ${sha:0:7}: CI not green yet"; waiting=$((waiting + 1)); continue; fi

  # DEVOS-296: a clean merge of main over a passed head needs no review, so it never takes the tick's one review.
  # Only a fully green head: one with the floor guard red is reviewed, so Codex can judge its hits (DEVOS-195).
  if [[ $DRY -eq 0 && $ci -eq 0 ]] && jq -e ".[$i].base.ref == \"main\"" <<<"$prs" >/dev/null && try_carry "$pr" "$sha" "$contract" </dev/null; then continue; fi
  # Codex PR520-r3 (medium): a verdict that appeared while the carry ran (a manual review won the race) is never reviewed over.
  # It is published by the stored-verdict branch above on the next tick, under its own label.
  # Its PR is recorded now, so the drain publishes it if this head is superseded first (PR529-r3).
  if [[ $DRY -eq 0 && -s "$VDIR/$sha.json" ]]; then tried[$sha]=1; record "$pr" "$sha" "" "$contract" || true; log "PR #$pr ${sha:0:7}: a verdict was stored while the carry ran; it is published next, no review"; continue; fi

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
  local pr="$1" sha="$2" contract="$3" label rc
  label="PR${pr}-r$(next_round "$pr")"
  if [[ $DRY -eq 1 ]]; then log "PR #$pr ${sha:0:7}: WOULD review as $label against $contract"; return 0; fi
  # Recorded before the runner can store a verdict, so a tick stopped at any later point leaves one the drain can publish (PR529-r3).
  record "$pr" "$sha" "$label" "$contract" || { log "PR #$pr ${sha:0:7}: cannot record the review; not started, retried next tick"; return 0; }
  # Codex PR520-r3 (the same rule as after the carry): a verdict stored since this head was queued is published, never reviewed over.
  if [[ -s "$VDIR/$sha.json" ]]; then tried[$sha]=1; log "PR #$pr ${sha:0:7}: a verdict was stored while the head waited; it is published next, no review"; return 0; fi

  log "PR #$pr ${sha:0:7}: reviewing as $label against $contract"
  set_status "$sha" pending "Codex review $label running" || true
  # Codex PR529-r1-1 (medium): set_status can take up to 30 s, so the stored-verdict check is repeated after it, right before the runner.
  if [[ -s "$VDIR/$sha.json" ]]; then tried[$sha]=1; log "PR #$pr ${sha:0:7}: a verdict was stored while the status was set; it is published next, no review"; return 0; fi
  local started=$SECONDS elapsed
  set +e
  "$RUNNER" main "$sha" "$contract" "$label" > "$TMP/run.log" 2>&1 8>&-; rc=$?
  set -e
  local ok=0 fails=0 wait
  # Only this line makes a verdict carryable (behaviour 13) and keeps its PR<n>-r<k> label: a manual run's verdict never gets it.
  if [[ $rc -eq 0 || $rc -eq 2 ]] && [[ -s "$VDIR/$sha.json" ]]; then ok=1; sha256sum < "$VDIR/$sha.json" > "$STATE/$sha.reviewed"; fi
  elapsed=$(( SECONDS - started ))
  redact < "$TMP/run.log" > "$TMP/run.safe"
  if grep -q "another review is running" "$TMP/run.safe"; then
    log "PR #$pr: runner busy (manual review in progress); retry next tick"
    set_status "$sha" pending "Codex review queued (runner busy)" || true
    return 0
  fi
  # Codex PR530-r3: only a file that reads as a verdict is published here. Any other file takes the could-not-run path below,
  # as before v1.8.0, and is left untouched. If jq itself fails, the result is an error status, never a PASS.
  # PR546-r1 (Opus pre-review): never over an existing state record (a final could-not-run report whose read failed once).
  if (( ! ok )) && [[ ! -s "$STATE/$sha.state" ]] && jq -e '.verdict == "PASS" or .verdict == "CHANGES_REQUESTED"' "$VDIR/$sha.json" >/dev/null 2>&1; then
    # The runner failed, but a verdict is stored: it is published (as manual), not hidden behind a could-not-run report.
    # Codex PR543-r1, r2 (medium): the message is built first, here, because publish also fails when a POST fails, and that case
    # must stay pending. verdict_msg returns 3 only when it cannot read the verdict (a jq read or check failed): then nothing is published and
    # the head gets the could-not-run report below. Any other failure of it (a rename, a write) stays pending for the drain.
    local vrc=0
    verdict_msg "$pr" "$sha" || vrc=$?
    if (( vrc != 3 )); then
      tried[$sha]=1; log "PR #$pr ${sha:0:7}: runner failed (exit $rc), but a verdict is stored; it is published"
      if publish "$pr" "$sha"; then rerun_cigate "$sha"; fi
      return 0
    fi
    log "PR #$pr ${sha:0:7}: runner failed (exit $rc) and the stored verdict could not be read; reported as a failed run"
  fi
  if (( ! ok )); then
    fails="$(cat "$STATE/$sha.fails" 2>/dev/null || true)"; [[ "$fails" =~ ^[0-9]{1,3}$ ]] || fails=0
    fails=$((fails + 1))
    # A file left behind means Codex ran, so the failure is final at once, like a slow one (no second paid review).
    if (( fails < REVIEW_RETRY_MAX && elapsed < REVIEW_RETRY_FAST )) && [[ ! -s "$VDIR/$sha.json" ]]; then
      # DEVOS-172: not final yet. No comment, no .pr/.label (the round number is kept for the retry).
      forget "$sha"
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
  if (( ok )); then
    log "PR #$pr ${sha:0:7}: $(jq -r .verdict "$VDIR/$sha.json")"
  else
    # Codex PR543-r3: the state first (by rename: it is the one durable record that the run is a final error), then the message (by
    # rename); publish rebuilds whichever is missing.
    echo "error Codex review could not run ($label)" > "$STATE/$sha.state.tmp" && mv "$STATE/$sha.state.tmp" "$STATE/$sha.state" || log "PR #$pr ${sha:0:7}: error state not stored; publish rebuilds it from the message"
    {
      # Codex PR52-r2: the commit line makes a runner-failure report recognisable on a retry too (DEVOS-106).
      printf '### Codex review %s — could not run (exit %s)\n\n- **Commit:** `%s`\n- **Attempts:** %s of %s\n\nNo verdict was stored. Last lines of the runner log:\n\n```\n' "$label" "$rc" "$sha" "$fails" "$REVIEW_RETRY_MAX"
      tail -n 15 "$TMP/run.safe"
      printf '```\nIt will not be retried again for this commit; push a new commit, or run the installer with RETRY_FAILED=1.\n'
    } > "$STATE/$sha.msg.tmp"
    mv "$STATE/$sha.msg.tmp" "$STATE/$sha.msg"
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
# moved to a newer head or closed. It goes through the PR records (<sha>.pr), not the messages: a stored verdict whose
# message was never built is pending too, and publish builds it (PR529-r3).
for f in "$STATE"/*.pr; do
  [[ -e "$f" ]] || continue
  sha="${f##*/}"; sha="${sha%.pr}"
  [[ -n "${tried[$sha]:-}" ]] && continue
  published "$sha" && continue
  pending_report "$sha" || continue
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
  [[ -s "$STATE/$sha.pr" ]] && pending_report "$sha" && continue
  if [[ $DRY -eq 1 ]]; then log "${sha:0:7}: WOULD close the pending retry (no longer a PR head)"; continue; fi
  if set_status "$sha" error "Codex review could not run; not retried: no longer a PR head"; then
    : > "$STATE/$sha.retry-closed"; log "${sha:0:7}: pending retry closed (no longer a PR head)"
  else log "${sha:0:7}: could not close the pending retry; will try again"; fi
done

# Heartbeat, rule 23 (a0b-3) with rule 24 (a0b-4, DEVOS-283): stateless, on GitHub's clock. No heartbeat file is read or written
# (heartbeat.state and v1.6.0's heartbeat.last are ignored). Each tick reads main's combined status with a read whose
# shape is proved (rule 20) and GitHub's time from that answer's Date header, as curl read it (rule 24 a). The heartbeat is due when main has no
# codex-review-watch status, or the newest one's created_at is at least HEARTBEAT_SECONDS (at least 600) older than
# GitHub's time. Due -> one POST, whatever its answer; the next tick decides again from GitHub alone. A failed or
# unprovable read posts nothing. --dry-run reads nothing and writes nothing (AT17).
HB_DESC_RE='^alive at [0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z, [0-9]+ open PRs, [0-9]+ waiting for green CI(, [0-9]+ CI unreadable [(]token[)])?$'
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
  d="alive at $(date -u -d "@$HB_NOW" +%FT%TZ), $count open PRs, $waiting waiting for green CI"
  (( unreadable == 0 )) || d="$d, $unreadable CI unreadable (token)"
  [[ "$d" =~ $HB_DESC_RE ]] || { log "heartbeat: description has an unexpected shape; not posting"; return 1; }
  jq -n --arg d "$d" '{state: "success", context: "codex-review-watch", description: $d}' > "$TMP/heartbeat.json"
  # Rule 23's bound: the POST's time limit is at most 60 s, so no POST of ours is still open when the next tick reads.
  local GH_TIMEOUT=$(( GH_TIMEOUT < 60 ? GH_TIMEOUT : 60 ))
  gh_api POST "/repos/$REPO/statuses/$HB_MAIN" "$TMP/heartbeat.json" >/dev/null || prc=$?
  if (( prc != 0 )); then log "heartbeat: post failed; the next tick reads main and posts again if none landed"; return 1; fi
  log "heartbeat posted on main ${HB_MAIN:0:7}"
}
heartbeat || true
