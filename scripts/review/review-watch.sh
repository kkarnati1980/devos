#!/usr/bin/env bash
# DevOS — review watcher: run the Codex review automatically on each new PR head (DEVOS-60)
# Version: 1.7.0
# a0b-3 (DEVOS-283, rule 23): the heartbeat is stateless and uses GitHub's clock (see heartbeat() below); no
#   heartbeat file is read or written. The heartbeat POST's time limit is at most 60 s.
# a0b-4 (DEVOS-283, rule 24): curl parses GitHub's headers (%{header_json}, curl 7.83+); status contexts are
#   compared case-insensitively, as GitHub does.
# a1-1a-i (DEVOS-280, part a1 of DEVOS-276, rules 32-36): hardening only, no App-mode code. Every value used as proof
#   is taken by cap with its status checked; every function called under ||, && or if checks each read and write itself;
#   ci-gate alone decides a FLOOR-GUARD KEEP (rule 40 a: the watcher only starts its re-run); the drain reaches every
#   stored verdict; a proof is a complete read (rule 40 b).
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
# Rule 32 (design note after Codex PR323-r5-1; part a1-1a of DEVOS-280): no command substitution is ever compared or
# tested inside [[ ]], (( )) or a case word, because that discards the command's exit status. A value used as proof is
# first taken by cap (or a plain assignment followed by `|| ...`), whose status is checked, and only then compared.
cap() {  # <var> <cmd...> -> var = cmd's stdout when cmd exits 0; otherwise var = "" and cap returns cmd's status
  # a1-1a pre-review 1: never `unset` the caller's variable (that would drop its `local` and write a global); the
  # caller declares it local, and a non-zero return always means "no value".
  local __o __rc=0
  __o="$("${@:2}")" || __rc=$?
  if (( __rc != 0 )); then printf -v "$1" '%s' ""; return "$__rc"; fi
  printf -v "$1" '%s' "$__o"
}
# The watcher's own uid and login, read once and checked (rule 32): every ownership test compares with MY_UID.
cap MY_UID id -u && [[ "$MY_UID" =~ ^[0-9]+$ ]] || { log "cannot read the watcher's uid; no status posted this tick"; exit 1; }
cap MY_USER id -un || MY_USER="uid $MY_UID"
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
  [[ "$o" =~ ^[0-9]+$ && ( "$o" == 0 || "$o" == "$MY_UID" ) ]] || { CHAIN_WHY="${1:0:200} is not owned by root or $MY_USER"; return 1; }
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
# Rule 42 (design note after Codex PR330-r5-2): every per-SHA record (`<sha>.*` in the state dir) and every stored
# verdict (`<sha>.json` in verdicts/) is a regular file, never a directory, symlink or other entry. The watcher only
# ever creates regular files there, so anything else is a damaged state dir: it is checked once per tick, under the lock
# and before any read or write, and the tick stops with no request at all (the heartbeat then goes stale, which is the
# alarm). No record test below (`-s`, `-e`, a read or an `mv`) has to tell a file from a directory on its own. Records
# are also installed with `mv -fT`, which never moves a file into a directory of the same name.
REC_RE='.*/[0-9a-f]{40}\.[^/]*'
for d in "$STATE" "$VDIR"; do
  [[ -e "$d" || -L "$d" ]] || continue
  [[ -d "$d" && ! -L "$d" ]] || die "${d:0:200} is not a directory; no status posted this tick"
  cap badrec find "$d" -mindepth 1 -maxdepth 1 -regextype posix-extended -regex "$REC_RE" ! -type f -print -quit \
    || die "cannot list ${d:0:200}; no status posted this tick"
  [[ -z "$badrec" ]] || die "${badrec:0:200} is not a regular file (damaged state); no status posted this tick"
done
[[ -s "$ENVF" ]] || die "missing $ENVF (run install-review-watch.sh)"
# Rule 33 (a1-1a-i; Codex PR323-r3-1): the token is read by a plain assignment whose own status is checked (pipefail),
# never inside an argument of another command, so a failed read stops the tick and can never reach the auth header. The
# first match is taken by sed's own `q`, never by `| head -n1`, so no stage can be killed by SIGPIPE (Codex PR323-r1-1).
GH_TOKEN_VAL="$(sed -n '/^GITHUB_REVIEW_TOKEN=/{s/^GITHUB_REVIEW_TOKEN=//p;q;}' "$ENVF" | tr -d '\r\n')" || die "cannot read $ENVF; no status posted this tick"
( umask 077; printf 'Authorization: Bearer %s\n' "$GH_TOKEN_VAL" > "$TMP/auth" ) || die "cannot write the request header; no status posted this tick"
unset GH_TOKEN_VAL
gh_api() {  # method path [json-body-file] -> body on stdout; non-2xx is an error
  local method="$1" path="$2" body="${3:-}" code out
  # a0b-4 (rule 24 a): curl itself parses the final answer's headers (%{header_json}, curl 7.83+) and they are kept
  # in $TMP/resp.hdr.json, so the heartbeat can take GitHub's own time. We never parse HTTP header framing ourselves.
  local args=(-sS --connect-timeout 10 --max-time "$GH_TIMEOUT" -o "$TMP/resp" -w '%{http_code}\n%{header_json}' -X "$method" -H @"$TMP/auth"
              -H 'Accept: application/vnd.github+json' -H 'X-GitHub-Api-Version: 2022-11-28')
  [[ -n "$body" ]] && args+=(-H 'Content-Type: application/json' --data-binary @"$body")
  : > "$TMP/resp.hdr.json" || { log "cannot reset the header file: $method $path"; return 1; }   # rule 34
  # Pre-review 1: the sentinel x must not hide curl's own exit (a cut-short 2xx body is exit 18), so it is kept.
  out="$(curl "${args[@]}" "$API$path"; c=$?; printf x; exit "$c")" || { log "curl failed: $method $path"; return 1; }
  out="${out%x}"; code="${out%%$'\n'*}"
  if [[ "$out" == *$'\n'* ]]; then printf '%s' "${out#*$'\n'}" > "$TMP/resp.hdr.json" || { log "cannot store the answer's headers: $method $path"; return 1; }; fi
  [[ "$code" =~ ^2 ]] || { log "HTTP $code: $method $path"; return 1; }
  cat "$TMP/resp"
}
redact() { sed -E 's/(sk-[A-Za-z0-9_*.-]{6})[A-Za-z0-9_*.-]*/\1[redacted]/g; s/(gh[pousr]_|github_pat_)[A-Za-z0-9_]+/\1[redacted]/g'; }

# All pages of a list endpoint. path must already contain '?'. key: JSON field holding the array ('' = top level).
# v1.1.3: pages are merged through temp files, never passed as a jq argument. A page larger than the kernel's
# per-argument limit (128 KiB; 15 open PRs with long bodies on 11 Nov) made `jq --argjson` fail with
# "Argument list too long", the list came back empty, and no PR was reviewed (DEVOS-113).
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
  # Rule 34 (Codex PR324-r3-1): gh_all runs in a conditional context (`|| die`), where errexit is off, so every step's
  # status is checked here explicitly, and the result's status is cat's, never the cleanup's.
  acc="$(mktemp "$TMP/all.XXXXXX")" && chunk="$(mktemp "$TMP/page.XXXXXX")" && printf '[]' > "$acc" || return 1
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
    cap n jq 'length' "$chunk" && [[ "$n" =~ ^[0-9]+$ ]] || { rm -f "$acc" "$chunk"; return 1; }
    if [[ -n "$strict" ]] && (( n > 100 )); then log "page longer than 100 entries: GET ${path%%\?*}"; rm -f "$acc" "$chunk"; return 1; fi
    if (( n < 100 )); then break; fi
    # Codex PR331-r2-1: in strict mode the list ends when it holds total_count entries, so a complete list of exactly
    # 30 full pages (3,000 entries) is read whole; only a list still short of its total after page 30 is refused.
    if [[ -n "$strict" ]]; then
      cap n jq 'length' "$acc" && [[ "$n" =~ ^[0-9]+$ ]] || { rm -f "$acc" "$chunk"; return 1; }
      if (( n >= total )); then break; fi
    fi
    if (( page >= 30 )); then
      [[ -z "$strict" ]] || { log "list longer than 30 pages: GET ${path%%\?*}"; rm -f "$acc" "$chunk"; return 1; }
      break
    fi
    page=$((page + 1))
  done
  if [[ -n "$strict" ]]; then
    cap n jq 'length' "$acc" && [[ "$n" == "$total" ]] || { log "list length is not its total_count: GET ${path%%\?*}"; rm -f "$acc" "$chunk"; return 1; }
  fi
  local rc=0; cat "$acc" || rc=$?
  rm -f "$acc" "$chunk"; return "$rc"
}

FG_WF=".github/workflows/floor-guard.yml"   # DEVOS-195: matched by file path, never by workflow name
# Rule 41 (design note after Codex PR330-r3): one definition of a complete workflow-run answer, used by every read of
# a run (the list in ci_green and the single run in rerun_cigate). Every field a decision uses is present, key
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
  # Rule 49 (c): the verdict and the summary that start a re-run come from one read of the stored verdict.
  local vs="$TMP/rerun-verdict.$sha"; cat -- "$VDIR/$sha.json" > "$vs" || return 0
  local v; cap v jq -r .verdict "$vs" && [[ "$v" == "PASS" ]] || return 0   # rule 32
  # Rule 33 (Codex PR324-r2-1): the summary is read by cap (jq's status checked) and matched by bash itself, so no
  # command whose status could be lost (grep -q, a pipe) decides that a Keep exists.
  local summ; cap summ jq -r .summary "$vs" || return 0
  # Rule 40 (a) (design note after Codex PR326-r5): the gate decides, the watcher only starts it. ci-gate, with the
  # base's floor guard and applyDispositions, is the only decider of a Keep; the watcher parses none and reads no hit
  # list. Any "FLOOR-GUARD KEEP" text in the stored Summary (a superset of every Keep the gate can honour) starts one
  # re-run; a spurious one costs one ci-gate run, which fails again. Matched by bash on a checked read (rule 33).
  [[ "$summ" == *'FLOOR-GUARD KEEP'* ]] || return 0
  # Rule 34 (PR324-r4 sweep): the run id is read by cap; an unreadable marker is retried next tick, never taken as "none".
  cap id cat -- "$STATE/$sha.fgred" || { log "${sha:0:7}: cannot read the ci-gate run id; retry next tick"; return 0; }
  [[ "$id" =~ ^[0-9]{1,20}$ ]] || { log "${sha:0:7}: no ci-gate run to re-run"; [[ $DRY -eq 1 ]] || touch "$STATE/$sha.cigate-rerun" || log "${sha:0:7}: cannot mark the re-run done"; return 0; }
  # Pre-review L1: a run that is no longer failed (re-run by hand, or in progress) is never POSTed again.
  # Rule 37 (Codex PR326-r1-3): the run's own run_attempt is the proof that a re-run landed. Before the POST the watcher
  # records the attempt it saw in <sha>.cigate-attempt (no record, no POST); the done marker is written only after
  # GitHub accepted the POST. A tick that finds a record and no done marker (the service stopped, or the marker write
  # failed) reads the run again: a higher run_attempt means the re-run landed (done, no POST); the same attempt, still
  # failed, means it never did, so it is POSTed again. A stop between the record and the POST can no longer lose it.
  local info conc att
  # Rule 40 (b) (Codex PR326-r5-2): a proof is a complete read. The run proves something only when its status, its
  # conclusion (a string once completed, null before; Codex PR330-r1-2: the key itself must be present, since jq reads
  # a missing key as null) and its run_attempt are all present in their documented form;
  # any other answer is read again next tick, never taken as "not failed".
  # Rule 47 (Codex PR333-r1 to r4; the B half): the single-run answer is kept as bytes in a file, accepted by the
  # strict-JSON validator, and only then read by jq from that file; it never passes through a shell variable.
  local rj
  rj="$(mktemp "$TMP/run.XXXXXX")" || { log "${sha:0:7}: cannot make a place for ci-gate run $id; retry next tick"; return 0; }
  gh_api GET "/repos/$REPO/actions/runs/$id" > "$rj" || { rm -f "$rj"; log "${sha:0:7}: cannot read ci-gate run $id; retry next tick"; return 0; }
  strict_json "$rj" || { rm -f "$rj"; log "${sha:0:7}: ci-gate run $id is not strict JSON (rule 47); retry next tick"; return 0; }
  # Codex PR330-r2-1: status and conclusion must be documented GitHub values; a completed run has a conclusion.
  # Rule 41: the same RUN_DEF as ci_green, plus run_attempt, and the run must be the one asked for (rule 43). Rule 45:
  # run_ok's safe_id already refuses an id whose jq text is not a canonical integer (777.0), so the text
  # compared here is canonical; `+ 0` is only a backstop.
  cap info jq -r -s --arg id "$id" "$RUN_DEF"' if length == 1 and (.[0] | run_ok) and (.[0].id + 0 | tostring) == $id
      and (.[0].run_attempt | type) == "number" and (.[0].run_attempt | . == floor)
    then .[0] | "\(.status) \(.conclusion) \(.run_attempt)" else "bad" end' "$rj" \
    || { rm -f "$rj"; log "${sha:0:7}: cannot read ci-gate run $id; retry next tick"; return 0; }
  rm -f "$rj"
  conc="${info% *}"; att="${info##* }"
  [[ "$info" != bad && "$att" =~ ^[1-9][0-9]{0,5}$ ]] || { log "${sha:0:7}: ci-gate run $id is not a complete answer (status, conclusion, run_attempt); retry next tick"; return 0; }
  if [[ -e "$STATE/$sha.cigate-attempt" ]]; then
    # Pre-push review 1 and 3: the record is "<run id> <attempt>", written whole by a temp file and mv, and the POST
    # follows only a write that succeeded. A record that reads but is malformed, or names another run, therefore proves
    # no POST went out and counts as no record; only a read that fails defers to the next tick.
    local seen rec; cap rec cat -- "$STATE/$sha.cigate-attempt" || { log "${sha:0:7}: cannot read the recorded re-run attempt; retry next tick"; return 0; }
    seen=""; [[ "$rec" =~ ^([0-9]{1,20})\ ([1-9][0-9]{0,5})$ && "${BASH_REMATCH[1]}" == "$id" ]] && seen="${BASH_REMATCH[2]}"
    [[ -n "$seen" ]] || log "${sha:0:7}: the recorded re-run attempt is malformed or names another run; treated as no record"
    if [[ -n "$seen" ]] && (( att > seen )); then
      log "${sha:0:7}: ci-gate run $id is on attempt $att (recorded $seen); the earlier re-run landed"
      [[ $DRY -eq 1 ]] || touch "$STATE/$sha.cigate-rerun" || log "${sha:0:7}: cannot mark the re-run done"
      return 0
    fi
  fi
  # Codex PR330-r4-1 (rule 41): only a final answer is a conclusion. A run that is not completed at the attempt we
  # know of proves neither a landed re-run (that needs a higher run_attempt, above) nor "not failed", so it is read
  # again next tick and never marked done.
  if [[ "$conc" != completed\ * ]]; then
    log "${sha:0:7}: ci-gate run $id is '$conc' (not finished); read again next tick"
    return 0
  fi
  if [[ "$conc" != "completed failure" ]]; then
    log "${sha:0:7}: ci-gate run $id is '$conc', not failed; no re-run needed"
    [[ $DRY -eq 1 ]] || touch "$STATE/$sha.cigate-rerun" || log "${sha:0:7}: cannot mark the re-run done"
    return 0
  fi
  if [[ $DRY -eq 1 ]]; then log "${sha:0:7}: WOULD re-run ci-gate run $id"; return 0; fi
  printf '{}' > "$TMP/rerun.json" || { log "${sha:0:7}: cannot write the re-run request; retry next tick"; return 0; }
  # Rule 37 (replaces pre-review finding 1's marker-first order): the attempt record is written and checked ahead of the
  # POST, so a record that cannot be written means no POST, and a POST whose answer or done marker is lost is proved
  # by run_attempt on the next tick, never by a marker written before the request went out.
  printf '%s %s' "$id" "$att" > "$STATE/$sha.cigate-attempt.tmp" && mv -fT -- "$STATE/$sha.cigate-attempt.tmp" "$STATE/$sha.cigate-attempt" \
    || { log "${sha:0:7}: cannot record the re-run attempt; retry next tick"; return 0; }
  if gh_api POST "/repos/$REPO/actions/runs/$id/rerun" "$TMP/rerun.json" >/dev/null; then
    log "${sha:0:7}: re-ran ci-gate run $id after a PASS with FLOOR-GUARD KEEP"
    touch "$STATE/$sha.cigate-rerun" || log "${sha:0:7}: cannot mark the re-run done; the next tick reads run_attempt"
  else
    log "${sha:0:7}: ci-gate re-run failed (the token needs 'Actions: Read and write'); retry next tick"
  fi
}

set_status() {  # sha state description
  # Rule 34 (Codex PR324-r4-2 sweep): called under `if` and `|| true`, so the body write is checked before the POST.
  jq -n --arg s "$2" --arg d "${3:0:140}" '{state: $s, context: "codex-review", description: $d}' > "$TMP/status.json" \
    || { log "cannot write the status request"; return 1; }
  gh_api POST "/repos/$REPO/statuses/$1" "$TMP/status.json" >/dev/null
}

# Rule 37 (Codex PR326-r1-2): a final status whose POST may have landed (curl, the answer or a local write failed after
# the request went out) is looked up before it is POSTed again: 0 = a codex-review status by the watcher's account with
# this state and description is on the commit; 1 = none is; 2 = the read proves nothing (no POST this tick).
status_landed() {  # sha state description
  local list got
  # Codex PR326-r2-1: only a status the watcher's own account created counts (REVIEW_BOT_LOGIN, as for comments and as
  # ADR-0015's creator check on the release path), so another account's identical status never ends the retry. The
  # combined status carries no creator, so the commit's status list is read.
  # Rule 39 ("landed means newest"): GitHub lists a commit's statuses newest first, and the commit's codex-review state
  # is its newest codex-review status, so only the FIRST codex-review entry decides: ours with this state and
  # description proves the POST landed; anything else (an older match under a newer pending one included) does not.
  # Rule 40 (b) (Codex PR326-r5-1): a proof is a complete read. The list is read with gh_all across pages, so newer
  # statuses of other contexts cannot push codex-review off a single page; only a list that reaches gh_all's page cap
  # with no codex-review entry proves nothing (logged, no POST this tick).
  list="$(gh_all "/repos/$REPO/commits/$1/statuses?" '')" || return 2
  cap got jq -r --arg s "$2" --arg d "${3:0:140}" --arg bot "${REVIEW_BOT_LOGIN:-kkarnati1980}" \
    'if (all(.[]; type == "object" and (.context | type) == "string") | not) then "bad"
     else ([.[] | select((.context | ascii_downcase) == "codex-review")] | first) as $n
       | if $n == null then (if length >= 3000 then "cap" else "no" end)
         # Codex PR330-r1-1 (rule 40 b): the newest entry decides only when it is complete: state and description strings
         # and a creator with a string login. An incomplete newest entry proves nothing (no POST this tick).
         elif (($n.state | type) != "string" or ($n.description | type) != "string" or ($n.creator | type) != "object"
               or ($n.creator.login | type) != "string") then "bad"
         elif $n.state == $s and $n.description == $d and (($n.creator | type) == "object") and ($n.creator.login == $bot)
         then "yes" else "no" end end' <<<"$list" || return 2
  [[ "$got" != cap ]] || log "${1:0:7}: the status list reached the page cap with no codex-review status, so whether the final status landed cannot be proved"
  case "$got" in yes) return 0 ;; no) return 1 ;; *) return 2 ;; esac
}

comment() {  # pr markdown-file
  jq -Rs '{body: .}' "$2" > "$TMP/comment.json" || { log "cannot write the comment request"; return 1; }   # rule 34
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
  # Rule 34 (PR324-r4 sweep): the first line is read by cap; an unreadable or empty one cannot prove anything (2).
  cap head head -n1 -- "$STATE/$sha.msg" && [[ -n "$head" ]] || return 2
  cs="$(gh_all "/repos/$REPO/issues/$pr/comments?per_page=100" '')" || return 2
  # Codex PR52-r5: gh_all stops at 30 pages; a list that reached the cap may be truncated, so it proves nothing.
  local nc rc=0; cap nc jq 'length' <<<"$cs" && [[ "$nc" =~ ^[0-9]+$ ]] && (( nc < 3000 )) || return 2   # rule 32
  # Rule 41 (PR330-r3 sweep): "not on the PR" is drawn only from a complete list. Every comment must carry a string
  # body and a user that is null (a deleted account) or has a string login; any other entry proves nothing (2), so a
  # partial answer can never lead to a second verdict comment.
  jq -e 'all(.[]; type == "object" and (.body | type) == "string" and has("user")
      and (.user == null or ((.user | type) == "object" and (.user.login | type) == "string")))' <<<"$cs" >/dev/null || return 2
  jq -e --arg h "$head" --arg c "- **Commit:** \`$sha\`" --arg bot "${REVIEW_BOT_LOGIN:-kkarnati1980}" \
    'any(.[]; .user != null and .user.login == $bot and (.body | startswith($h) and contains($c)))' <<<"$cs" >/dev/null || rc=$?
  # Rule 34: jq -e is 1 only for "not found"; any other failure proves nothing, so no comment is POSTed this tick.
  case "$rc" in 0) return 0 ;; 1) return 1 ;; *) return 2 ;; esac
}

# Rule 49 (design note after Codex PR335-r1): a publication is built from one read of each record it uses, and each
# read is checked whole. (a) The PR a verdict goes to is <sha>.pr, recorded once when the review (or the first
# publication of a manual verdict) began; no path overwrites it, and no path publishes to any other PR. (b) The status
# record is one complete line of a form the watcher writes. (c) The stored verdict is read once into a snapshot; the
# check and every value of the message come from that snapshot.
STATE_RE='^(success Codex PASS|failure Codex CHANGES_REQUESTED|error Codex review could not run) [(][^[:cntrl:]()]+[)]$'
read_state() {  # sha -> REC_ST, REC_DESC from <sha>.state; non-zero = no complete record (rule 49 b)
  local sha="$1" rec snap="$TMP/state-read.$1"
  REC_ST=""; REC_DESC=""
  # One read: the record is copied once, and only the copy is examined.
  cat -- "$STATE/$sha.state" > "$snap" || return 1
  cap rec cat -- "$snap" || return 1
  [[ "$rec" =~ $STATE_RE ]] || return 1
  # $(...) drops final newlines and NUL bytes, so the copy must be byte for byte the one line read plus its newline:
  # a second line, a missing newline or a NUL byte is not a record the watcher wrote.
  printf '%s\n' "$rec" > "$snap.line" && cmp -s -- "$snap" "$snap.line" || return 1
  REC_ST="${rec%% *}"; REC_DESC="${rec#* }"
}
rec_pr() {  # sha -> REC_PR = the PR recorded in <sha>.pr; 0 recorded, 1 none recorded, 2 unreadable or malformed (rule 49 a)
  local sha="$1" snap="$TMP/pr-read.$1" v
  REC_PR=""
  [[ -e "$STATE/$sha.pr" ]] || return 1
  # Codex PR335-r2-1: checked whole, as rule 49 (b) checks the status record. One copy is read, and it must be byte for
  # byte the number plus one newline, so `401` followed by blank lines or a NUL byte is a damaged record (2).
  cat -- "$STATE/$sha.pr" > "$snap" || return 2
  cap v cat -- "$snap" && [[ "$v" =~ ^[1-9][0-9]{0,9}$ ]] || return 2
  printf '%s\n' "$v" > "$snap.line" && cmp -s -- "$snap" "$snap.line" || return 2
  REC_PR="$v"
}

publish() {  # pr sha -> 0 when comment and final status are both posted (retried on later ticks otherwise)
  local pr="$1" sha="$2" st desc
  [[ -s "$STATE/$sha.msg" && -s "$STATE/$sha.state" ]] || { log "PR #$pr ${sha:0:7}: nothing to publish"; return 1; }
  # Rule 42 (PR330-r5-2): the status to publish is read and checked before anything is posted, so a comment never goes
  # out for a verdict whose status record cannot be read (rule 34: an unreadable record is retried, never guessed).
  # Rule 49 (b) (Codex PR335-r1-2): the record is read once, whole, and must be exactly one line in a form the
  # watcher itself writes (state, then a non-empty description with no control character). A bare state, an empty
  # description or a second line is an incomplete record: nothing is posted, and the next tick retries.
  read_state "$sha" || { log "PR #$pr ${sha:0:7}: cannot read the status to publish; will retry"; return 1; }
  st="$REC_ST"; desc="$REC_DESC"
  local seen=1
  if [[ ! -e "$STATE/$sha.commented" && -e "$STATE/$sha.comment-tried" ]]; then
    set +e; already_commented "$pr" "$sha"; seen=$?; set -e
    if [[ $seen -eq 0 ]]; then
      # DEVOS-106: an earlier POST timed out on our side but GitHub completed it; never post the verdict twice.
      log "PR #$pr ${sha:0:7}: verdict comment already on the PR (earlier POST completed after its timeout)"
      touch "$STATE/$sha.commented" || { log "PR #$pr ${sha:0:7}: cannot mark the comment posted; will retry"; return 1; }   # rule 34: never fall through to a POST
    elif [[ $seen -eq 2 ]]; then
      log "PR #$pr ${sha:0:7}: cannot check the PR's comments; comment retry deferred to the next tick"
    fi
  fi
  if [[ ! -e "$STATE/$sha.commented" && $seen -ne 2 ]]; then
    # Rule 34: no POST unless the attempt is recorded, so a lost answer is always checked before a second POST.
    : > "$STATE/$sha.comment-tried" || { log "PR #$pr ${sha:0:7}: cannot record the comment attempt; will retry"; return 1; }
    if comment "$pr" "$STATE/$sha.msg"; then touch "$STATE/$sha.commented" || { log "PR #$pr ${sha:0:7}: cannot mark the comment posted; the next tick finds it on the PR"; return 1; }; else log "PR #$pr ${sha:0:7}: comment failed; will retry"; fi
  fi
  if [[ ! -e "$STATE/$sha.statused" ]]; then
    local landed=1
    if [[ -e "$STATE/$sha.status-tried" ]]; then
      set +e; status_landed "$sha" "$st" "$desc"; landed=$?; set -e
      case "$landed" in
        0) log "PR #$pr ${sha:0:7}: final status already on the commit (an earlier POST landed)"
           touch "$STATE/$sha.statused" || { log "PR #$pr ${sha:0:7}: cannot mark the status posted; will retry"; return 1; } ;;
        2) log "PR #$pr ${sha:0:7}: cannot check the commit's statuses; status retry deferred to the next tick"; return 1 ;;
      esac
    fi
    if [[ $landed -ne 0 ]]; then
      # Rule 37: no POST unless the attempt is recorded, so a POST whose outcome was lost is looked up, never repeated.
      : > "$STATE/$sha.status-tried" || { log "PR #$pr ${sha:0:7}: cannot record the status attempt; will retry"; return 1; }
      if set_status "$sha" "$st" "$desc"; then touch "$STATE/$sha.statused" || log "PR #$pr ${sha:0:7}: cannot mark the status posted; the next tick finds it on the commit"; else log "PR #$pr ${sha:0:7}: status failed; will retry"; fi
    fi
  fi
  if [[ -e "$STATE/$sha.commented" && -e "$STATE/$sha.statused" ]]; then touch "$STATE/$sha.published" || return 1; return 0; fi
  return 1
}

# Rule 39 (Codex PR326-r4-3, "one finish step"): every path that publishes a verdict ends here, so none can skip the
# ci-gate re-run: the head loop's retry and stored-verdict branches, review_one, and the drain. rerun_cigate is a
# no-op unless the SHA was reviewed with only floor-guard/ci-gate red, its verdict is a PASS and its Summary has
# FLOOR-GUARD KEEP text (rule 40 a); it is also called for a SHA already published whose re-run is still pending (head loop, drain).
finish() {  # pr sha -> 0 when publication is complete (the re-run then follows); 1 = publication retried later
  publish "$1" "$2" || return 1
  rerun_cigate "$2"
  return 0
}

verdict_msg() {  # sha label contract -> writes <sha>.msg and <sha>.state from the stored verdict; non-zero = nothing written
  # Rules 33 and 34 (PR324-r4 sweep): every value is taken by cap before use (none embedded in printf's arguments),
  # each write is checked, and the message is built in the tick dir. <sha>.state is moved into place first and
  # <sha>.msg last, so a partial run leaves no message: the next tick rebuilds both from the stored verdict.
  # Codex PR330-r1-3 (SC2318): out and sout are set after sha, never in the same `local`.
  local sha="$1" label="$2" contract="$3" v summ nf out sout vsnap
  out="$TMP/msg.$sha"; sout="$TMP/state.$sha"; vsnap="$TMP/verdict.$sha"
  # Rule 49 (c) (Codex PR335-r1-3): the stored verdict is read once, into a snapshot in the tick dir; the check below
  # and every value of the message and the status come from that one copy, so a verdict replaced mid-build can never
  # mix with the one that was checked.
  cat -- "$VDIR/$sha.json" > "$vsnap" || { log "${sha:0:7}: cannot read the stored verdict"; return 1; }
  # Rule 41 (PR330-r3 sweep; Codex PR330-r4-3): a stored verdict is published only when every value the message uses
  # passes the value checks of the runner's own schema check (M0.3 review-commit.sh): a verdict of exactly PASS or CHANGES_REQUESTED, a non-blank summary, and
  # findings whose severity is high, medium or low, whose file, evidence and consequence are non-blank strings and
  # whose line is an integer from 0; a PASS has no high or medium finding and a CHANGES_REQUESTED has at least one.
  # Anything else is never published (as CHANGES_REQUESTED or otherwise); it waits, with a journal line. The key set
  # and the sha field are not checked again: the message uses neither, and only the runner writes the file.
  jq -e -s 'def nonblank: type == "string" and test("[^[:space:]]");
    length == 1 and (.[0] | type == "object" and (.verdict | IN("PASS", "CHANGES_REQUESTED"))
      and (.summary | nonblank) and (.findings | type) == "array"
      and all(.findings[]; type == "object" and (.severity | IN("high", "medium", "low")) and (.file | nonblank)
        and (.evidence | nonblank) and (.consequence | nonblank)
        and (.line | type) == "number" and (.line | . == floor and . >= 0))
      # No `as` binding inside the `and` chain: jq 1.6 (CI) and 1.7 parse its precedence differently.
      and ((.verdict == "PASS" and all(.findings[]; .severity == "low"))
           or (.verdict == "CHANGES_REQUESTED" and any(.findings[]; .severity == "high" or .severity == "medium"))))' "$vsnap" >/dev/null \
    || { log "${sha:0:7}: the stored verdict is not complete; not published"; return 1; }
  cap v jq -r .verdict "$vsnap" || { log "${sha:0:7}: cannot read the stored verdict"; return 1; }
  cap summ jq -r .summary "$vsnap" || { log "${sha:0:7}: cannot read the stored summary"; return 1; }
  cap nf jq '.findings | length' "$vsnap" && [[ "$nf" =~ ^[0-9]+$ ]] || { log "${sha:0:7}: cannot count the findings"; return 1; }
  {
    printf '### Codex review %s — **%s**\n\n' "$label" "$v" \
      && printf -- '- **Commit:** `%s`\n- **Contract:** `%s`\n- **Summary:** %s\n\n' "$sha" "$contract" "$summ" \
      && if (( nf > 0 )); then
           printf '| Severity | File:line | Evidence | Consequence |\n|---|---|---|---|\n' \
             && jq -r '.findings[] | "| \(.severity) | `\(.file):\(.line)` | \(.evidence | gsub("\\|"; "\\\\|") | gsub("\n"; " ")) | \(.consequence | gsub("\\|"; "\\\\|") | gsub("\n"; " ")) |"' "$vsnap" \
             && printf '\n'
         fi \
      && printf 'Merge gate (D1): green CI **and** a PASS on this exact SHA. Verdict stored on the server as `verdicts/%s.json`.\n' "$sha"
  } > "$out" || { log "${sha:0:7}: cannot build the verdict message"; return 1; }
  if [[ "$v" == "PASS" ]]; then printf 'success Codex PASS (%s)\n' "$label" > "$sout"
  else printf 'failure Codex CHANGES_REQUESTED (%s)\n' "$label" > "$sout"; fi || { log "${sha:0:7}: cannot write the status to publish"; return 1; }
  redact < "$out" > "$out.safe" || { log "${sha:0:7}: cannot redact the verdict message"; return 1; }
  mv -fT -- "$sout" "$STATE/$sha.state" && mv -fT -- "$out.safe" "$STATE/$sha.msg" \
    || { log "${sha:0:7}: cannot store the verdict message"; return 1; }
}


waiting=0           # PRs whose CI is not green yet (heartbeat)
unreadable=0        # PRs whose workflow runs could not be read (heartbeat)
tick_now="$(date +%s)" # DEVOS-116 pre-review: one clock read per tick, so heads first seen green together tie
cands=()            # DEVOS-116: green, unreviewed heads: "<first-green epoch> <pr> <sha> <contract>"
declare -A tried=() # SHAs whose publication was attempted this tick
declare -A heads=() # DEVOS-172: head SHAs of open, trusted PRs this tick
prs="$(gh_all "/repos/$REPO/pulls?state=open" '')" || die "cannot list PRs"
# Rule 41: the PR list decides only when every PR in it carries, key included, each field the loop reads: an integer
# number, a head with a string sha and a repo key (null for a deleted fork), a user key, a boolean draft and a body that
# is a string or null; a repo and a user are null or carry their name. A PR without its body would otherwise read as
# "no Review-Contract line" and get a comment, and one without its repo name would be marked external for good.
jq -e 'all(.[]; type == "object" and (.number | type) == "number" and (.number | . == floor and . > 0)
    and (.head | type) == "object" and (.head.sha | type) == "string" and (.head | has("repo"))
    and (.head.repo == null or ((.head.repo | type) == "object" and (.head.repo.full_name | type) == "string"))
    and has("user") and (.user == null or ((.user | type) == "object" and (.user.login | type) == "string"))
    and (.draft | type) == "boolean" and has("body") and ((.body | type) == "string" or .body == null))' <<<"$prs" >/dev/null \
  || die "the PR list is not a complete answer"
count="$(jq 'length' <<<"$prs")"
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
  local back; LC_ALL=C cap back date -u -d "@$HB_NOW" '+%a, %d %b %Y %H:%M:%S GMT' && [[ "$back" == "$d" ]]   # rule 32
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
  local back; cap back date -u -d "@$HB_LAST" +%Y-%m-%dT%H:%M:%SZ && [[ "$back" == "$got" ]] || return 3   # PR320-r2-1: it must round-trip; rule 32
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
  # Rule 33 (Codex PR324-r2-2): the time is taken by cap, never embedded in a larger string, so a date that prints a
  # good-looking time and then fails posts nothing.
  local ts; cap ts date -u -d "@$HB_NOW" +%FT%TZ && [[ "$ts" =~ $HB_ISO_RE ]] || { log "heartbeat: cannot format GitHub's time; not posting"; return 1; }
  d="alive at $ts, $count open PRs"
  d="$d, $waiting waiting for green CI"; (( unreadable == 0 )) || d="$d, $unreadable CI unreadable (token)"
  [[ "$d" =~ $HB_DESC_RE ]] || { log "heartbeat: description has an unexpected shape; not posting"; return 1; }
  # Codex PR324-r4-2 (rule 34): heartbeat runs under `|| true`, so the body write is checked; a failed write posts nothing.
  jq -n --arg d "$d" '{state: "success", context: "codex-review-watch", description: $d}' > "$TMP/heartbeat.json" \
    || { log "heartbeat: cannot write the request; not posting"; return 1; }
  # Rule 23's bound: the POST's time limit is at most 60 s, so no POST of ours is still open when the next tick reads.
  local GH_TIMEOUT=$(( GH_TIMEOUT < 60 ? GH_TIMEOUT : 60 ))
  gh_api POST "/repos/$REPO/statuses/$HB_MAIN" "$TMP/heartbeat.json" >/dev/null || prc=$?
  if (( prc != 0 )); then log "heartbeat: post failed; the next tick reads main and posts again if none landed"; return 1; fi
  log "heartbeat posted on main ${HB_MAIN:0:7}"
}
log "open PRs: $count"


for i in $(seq 0 $((count - 1))); do
  pr="$(jq -r ".[$i].number" <<<"$prs")"
  sha="$(jq -r ".[$i].head.sha" <<<"$prs")"
  draft="$(jq -r ".[$i].draft" <<<"$prs")"
  # Rule 41 (pre-push review 4): the body is read by cap, so a jq failure stops here instead of reading as "no line".
  # A null body (validated above) is a PR with no description, which really has no Review-Contract line.
  cap prbody jq -r ".[$i].body // \"\"" <<<"$prs" || die "cannot read PR #$pr's body"
  # Rule 30 (pre-review a1-1a-i-B M1): the first match is taken by sed's own q, from a here-string, so no pipeline stage
  # can die of SIGPIPE on a long body (a writer whose reader already exited stopped the whole tick under errexit).
  contract="$(sed -n '/^[[:space:]]*Review-Contract:[[:space:]]*\(docs\/[A-Za-z0-9._/-]*\.md\)[[:space:]]*$/{s//\1/p;q;}' <<<"$prbody")"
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
  if published "$sha"; then log "PR #$pr ${sha:0:7}: already reviewed and published"; tried[$sha]=1; rerun_cigate "$sha"; continue; fi

  # Rule 49 (a) (Codex PR335-r1-1): a verdict goes only to the PR recorded for its SHA. When another PR shares this
  # head (two PRs on one commit, or a new PR on a SHA whose first PR closed before publication), this PR publishes
  # nothing and leaves the SHA untried, so the recorded PR's own turn in this loop, or the drain, publishes it there.
  # An unreadable record publishes nowhere this tick.
  own=1   # pre-push review L1: set on every pass, so a verdict stored mid-tick never meets an unset or stale value
  if [[ -s "$STATE/$sha.msg" || -s "$VDIR/$sha.json" ]]; then
    set +e; rec_pr "$sha"; own=$?; set -e
    if [[ $own -eq 2 ]]; then tried[$sha]=1; log "PR #$pr ${sha:0:7}: cannot read the PR its verdict belongs to; retry next tick"; continue; fi
    if [[ $own -eq 0 && "$REC_PR" != "$pr" ]]; then log "PR #$pr ${sha:0:7}: verdict belongs to PR #$REC_PR; not published here"; continue; fi
  fi

  # Reviewed (or could not run) earlier, but publication is incomplete: publish again, never re-review.
  if [[ -s "$STATE/$sha.msg" ]]; then
    tried[$sha]=1   # rule 49 a: a message with no PR record (from before records were kept) goes to the PR it heads
    if [[ $DRY -eq 1 ]]; then log "PR #$pr ${sha:0:7}: WOULD retry publication"; continue; fi
    if finish "$pr" "$sha"; then log "PR #$pr ${sha:0:7}: publication completed"; fi
    continue
  fi
  # A stored verdict without a message (e.g. from a manual run): build the message and publish it.
  if [[ -s "$VDIR/$sha.json" ]]; then
    tried[$sha]=1
    if [[ $DRY -eq 1 ]]; then log "PR #$pr ${sha:0:7}: WOULD publish the stored verdict"; continue; fi
    # Rule 41 (Codex PR330-r3-1, as the drain does under rule 36): a recorded label that exists is read, or the
    # publication is deferred; only a label that was never recorded (a manual run) is PR<n>-manual.
    label="PR${pr}-manual"
    if [[ -e "$STATE/$sha.label" ]]; then
      cap label cat -- "$STATE/$sha.label" && [[ -n "$label" ]] || { log "PR #$pr ${sha:0:7}: cannot read its review label; retry next tick"; continue; }
    fi
    # Codex PR326-r3-2: the contract recorded at review time (before the runner ran) is the one the verdict names;
    # the PR body's current line is used, and recorded, only when no review record exists (a manual run).
    local_contract=""
    if [[ -e "$STATE/$sha.contract" ]]; then
      cap local_contract cat -- "$STATE/$sha.contract" && [[ -n "$local_contract" ]] \
        || { log "PR #$pr ${sha:0:7}: cannot read the recorded contract; retry next tick"; continue; }
    else
      local_contract="${contract:-unknown}"
      echo "$local_contract" > "$STATE/$sha.contract" || { log "PR #$pr ${sha:0:7}: cannot record the contract; retry next tick"; continue; }   # rule 36
    fi
    # Rule 49 (a): the PR number is recorded only when none exists, never overwritten, so the drain finishes it there.
    if [[ $own -eq 1 ]]; then
      echo "$pr" > "$STATE/$sha.pr" || { log "PR #$pr ${sha:0:7}: cannot record the PR number; retry next tick"; continue; }
    fi
    verdict_msg "$sha" "$label" "$local_contract" || { log "PR #$pr ${sha:0:7}: stored verdict not published; retry next tick"; continue; }
    if finish "$pr" "$sha"; then log "PR #$pr ${sha:0:7}: stored verdict published"; fi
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
  if [[ $ci -eq 3 ]]; then log "PR #$pr ${sha:0:7}: cannot read workflow runs (the token needs 'Actions: Read', or the answer was incomplete)"; unreadable=$((unreadable + 1)); continue; fi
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
  # Rule 41: a back-off record that exists is read, or the head waits a tick; an unreadable one never means "no back-off".
  retry_at=""
  if [[ -e "$STATE/$sha.retry_at" ]]; then
    cap retry_at cat -- "$STATE/$sha.retry_at" || { log "PR #$pr ${sha:0:7}: cannot read its retry time; retry next tick"; continue; }
  fi
  if [[ "$retry_at" =~ ^[0-9]{1,12}$ ]] && (( retry_at > tick_now && retry_at <= tick_now + REVIEW_RETRY_CAP )); then
    log "PR #$pr ${sha:0:7}: review could not run earlier; retry after $(date -u -d "@$retry_at" +%FT%TZ)"
    continue
  fi
  # DEVOS-116: green and unreviewed. Remember when this SHA was first seen green (kept across ticks), and
  # review the longest-waiting candidate after the loop, not the first one GitHub happens to list.
  # Rule 41: the only fallback left on a record read. <sha>.green only orders candidates (oldest first); it never
  # decides whether, how or as what a head is reviewed or published, so an unreadable one just means "first seen now".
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
  local fp
  for f in "$STATE"/*.pr; do
    [[ -f "$f" ]] || continue
    # Rule 32 (a1-1a pre-review 3): an unreadable round file never undercounts the round (a reused label); the PR is
    # skipped this tick and tried again on the next one.
    cap fp cat -- "$f" || { log "PR #$pr: cannot read ${f##*/}; no review this tick"; return 0; }
    # Codex PR326-r2-2: this SHA's own record is written before its runner runs, so it never counts as an earlier round.
    [[ "$f" == "$STATE/$sha.pr" ]] && continue
    # Rule 38 (Codex PR326-r3-1): a round is a SHA that was reviewed, so a .pr counts only beside its stored verdict, a
    # message, or a finished publication. A record left by a busy runner, a retry or a stop before the runner stored
    # anything is never a round.
    local fs="${f%.pr}"; fs="${fs##*/}"
    [[ -s "$VDIR/$fs.json" || -s "$STATE/$fs.msg" || -e "$STATE/$fs.published" || -e "$STATE/$fs.done" ]] || continue
    [[ "$fp" == "$pr" ]] && round=$((round + 1))
  done
  label="PR${pr}-r${round}"
  if [[ $DRY -eq 1 ]]; then log "PR #$pr ${sha:0:7}: WOULD review as $label against $contract"; return 0; fi

  # Codex PR326-r2-2 (rule 36): the PR number, label and contract are recorded, and checked, before the runner can
  # store a verdict, so a stop (or a failed write) after the runner never leaves a verdict the drain cannot reach.
  # No record, no review this tick. A non-final runner failure removes them again (no publication for a retry).
  { echo "$pr" > "$STATE/$sha.pr" && echo "$label" > "$STATE/$sha.label" && echo "$contract" > "$STATE/$sha.contract"; } \
    || { log "PR #$pr ${sha:0:7}: cannot record the review's PR, label and contract; no review this tick"; return 0; }
  log "PR #$pr ${sha:0:7}: reviewing as $label against $contract"
  set_status "$sha" pending "Codex review $label running" || true
  local started=$SECONDS elapsed
  set +e
  "$RUNNER" main "$sha" "$contract" "$label" > "$TMP/run.log" 2>&1 8>&-; rc=$?
  set -e
  elapsed=$(( SECONDS - started ))
  redact < "$TMP/run.log" > "$TMP/run.safe"
  # Rule 33: the only grep -q left; a match only holds the review back (fail safe), it never authorises an action.
  if grep -q "another review is running" "$TMP/run.safe"; then
    log "PR #$pr: runner busy (manual review in progress); retry next tick"
    rm -f -- "$STATE/$sha.pr" "$STATE/$sha.label" "$STATE/$sha.contract" || log "PR #$pr ${sha:0:7}: cannot remove the review records"   # PR326-r3-1
    set_status "$sha" pending "Codex review queued (runner busy)" || true
    return 0
  fi
  local ok=0 fails=0 wait
  [[ $rc -eq 0 || $rc -eq 2 ]] && [[ -s "$VDIR/$sha.json" ]] && ok=1
  if (( ! ok )); then
    # Rule 41: a failure count that exists but cannot be read counts as spent (final), never as 0, so it can never
    # buy another paid review; a count that was never written is 0.
    fails=0
    if [[ -e "$STATE/$sha.fails" ]]; then
      cap fails cat -- "$STATE/$sha.fails" && [[ "$fails" =~ ^[0-9]{1,3}$ ]] || { log "PR #$pr ${sha:0:7}: cannot read its failure count; counted as final"; fails=$REVIEW_RETRY_MAX; }
    fi
    fails=$((10#$fails))
    fails=$((fails + 1))
    if (( fails < REVIEW_RETRY_MAX && elapsed < REVIEW_RETRY_FAST )); then
      # DEVOS-172: not final yet. No comment, no .pr/.label (the round number is kept for the retry): the records
      # written before the runner are removed, so the drain never publishes for a review that is to be retried.
      rm -f -- "$STATE/$sha.pr" "$STATE/$sha.label" "$STATE/$sha.contract" || log "PR #$pr ${sha:0:7}: cannot remove the review records"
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
  tried[$sha]=1   # rule 36: <sha>.pr, .label and .contract were recorded before the runner ran
  if (( ok )); then
    verdict_msg "$sha" "$label" "$contract" || { log "PR #$pr ${sha:0:7}: verdict stored; publication retried next tick"; return 0; }
    log "PR #$pr ${sha:0:7}: verdict message built"
  else
    {
      # Codex PR52-r2: the commit line makes a runner-failure report recognisable on a retry too (DEVOS-106).
      printf '### Codex review %s — could not run (exit %s)\n\n- **Commit:** `%s`\n- **Attempts:** %s of %s\n\nNo verdict was stored. Last lines of the runner log:\n\n```\n' "$label" "$rc" "$sha" "$fails" "$REVIEW_RETRY_MAX"
      tail -n 15 "$TMP/run.safe"
      printf '```\nIt will not be retried again for this commit; push a new commit, or run the installer with RETRY_FAILED=1.\n'
    } > "$TMP/msg.$sha"
    # Rule 34 (PR324-r4 sweep): <sha>.state first, <sha>.msg last (moved into place), so no message waits without a status.
    echo "error Codex review could not run ($label)" > "$STATE/$sha.state"
    mv -fT -- "$TMP/msg.$sha" "$STATE/$sha.msg"
    log "PR #$pr ${sha:0:7}: runner failed (exit $rc)"
  fi
  finish "$pr" "$sha" || true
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
# Rule 36 (Codex PR324-r5-1): the drain lists every <sha>.pr, not only <sha>.msg, so a stored verdict whose message
# could not be built is still reached: its message is rebuilt from the stored verdict, as the head loop does.
for f in "$STATE"/*.pr; do
  [[ -e "$f" ]] || continue
  sha="$(basename "$f" .pr)"
  [[ "$sha" =~ ^[0-9a-f]{40}$ ]] || continue
  [[ -n "${tried[$sha]:-}" ]] && continue
  # Rule 39: a published SHA whose ci-gate re-run is still pending (the POST failed, or the service stopped after
  # publishing) is finished here even after its PR moved on or closed; rerun_cigate returns at once otherwise.
  if published "$sha"; then [[ $DRY -eq 1 ]] || rerun_cigate "$sha"; continue; fi
  [[ -s "$STATE/$sha.msg" || -s "$VDIR/$sha.json" ]] || continue
  # Rule 49 (a) (pre-push review L2): the drain reads the record as the head loop does; only a positive integer counts.
  set +e; rec_pr "$sha"; own=$?; set -e
  [[ $own -eq 0 ]] || { log "${sha:0:7}: cannot read its PR number; retry next tick"; continue; }
  pr="$REC_PR"
  if [[ $DRY -eq 1 ]]; then log "PR #$pr ${sha:0:7}: WOULD retry publication (no longer the PR head)"; continue; fi
  if [[ ! -s "$STATE/$sha.msg" ]]; then
    # Codex PR330-r2-2 (rule 40 b, as the head loop does): a record that exists is read, or the publication is deferred;
    # only a record that does not exist (a manual run) takes the fallback. A failed read never becomes "manual"/"unknown".
    label="PR${pr}-manual"; contract=unknown
    if [[ -e "$STATE/$sha.label" ]]; then
      cap label cat -- "$STATE/$sha.label" && [[ -n "$label" ]] || { log "PR #$pr ${sha:0:7}: cannot read its review label; retry next tick"; continue; }
    fi
    if [[ -e "$STATE/$sha.contract" ]]; then
      cap contract cat -- "$STATE/$sha.contract" && [[ -n "$contract" ]] || { log "PR #$pr ${sha:0:7}: cannot read its recorded contract; retry next tick"; continue; }
    fi
    verdict_msg "$sha" "$label" "$contract" || { log "PR #$pr ${sha:0:7}: stored verdict not published; retry next tick"; continue; }
  fi
  if finish "$pr" "$sha"; then log "PR #$pr ${sha:0:7}: publication completed (no longer the PR head)"; fi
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
