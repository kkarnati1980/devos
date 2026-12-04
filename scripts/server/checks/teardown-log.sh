#!/usr/bin/env bash
# DevOS server check (DEVOS-284 follow-up, docs/modules/server-agent.md "teardown-log.sh"): shows the teardown job's own
# log lines from the running API container, so a purge that stops can be diagnosed from the server-check comment.
# The teardown job logs only fixed codes (never provider text, never a secret: teardown-sweep.ts `stopReason`), and this
# check prints nothing it has not rebuilt from fields that match a fixed shape (codes and reasons only of words from a fixed vocabulary): `ts`, `msg` (teardown-*), `code`,
# `reason`, and the first 8 characters of `projectId` / `approvalId`. Any other line or field is dropped and counted.
# It also prints whether the newest `api-started` line has the teardown job and the Linear sync on.
# Informational: exit 0 whenever the log was read (whatever it says), 1 when docker or jq fails, 3 (skipped) when
# DevOS is not deployed. Bounded: docker ps 3 s, docker logs 30 s (the last 50,000 lines, the newest 64 MB kept), each
# with a 1 s kill-after; well under the server agent's 120 s limit. The agent posts the last 20 output lines.
# A log longer than the cap keeps its newest bytes (reported), not failed.
set -uo pipefail
command -v docker >/dev/null 2>&1 || { echo "skipped: docker not installed (DevOS not deployed yet)"; exit 3; }
command -v jq >/dev/null 2>&1 || { echo "teardown-log: jq is not installed on the server"; exit 1; }
MAX_LINES=15
# The byte cap (64 MB). TEARDOWN_LOG_MAX_BYTES may only lower it (the tests use a small cap to reach the cut-short path).
MAX_BYTES=67108864
[[ "${TEARDOWN_LOG_MAX_BYTES:-}" =~ ^[1-9][0-9]{0,7}$ ]] && (( TEARDOWN_LOG_MAX_BYTES < MAX_BYTES )) && MAX_BYTES="$TEARDOWN_LOG_MAX_BYTES"

ps_out="$(timeout -k 1 3 docker ps --filter label=io.devos.service=api --filter status=running --format '{{.ID}}' 2>/dev/null)"; ps_rc=$?
(( ps_rc == 0 )) || { echo "teardown-log: docker ps failed (exit $ps_rc)"; exit 1; }
[[ -n "$ps_out" ]] || { echo "skipped: no running DevOS API container (DevOS not deployed yet)"; exit 3; }
ID="${ps_out%%$'\n'*}"
[[ "$ID" =~ ^[0-9a-f]{12,64}$ ]] || { echo "teardown-log: docker ps printed an unexpected container id"; exit 1; }

# Only the container's stdout (the API's JSON log sink); stderr is dropped. The NEWEST bytes are kept (docker writes
# oldest first): tail -c holds one byte more than the cap, so a longer log is detected by its size, never by a signal.
TMP="$(mktemp)" || { echo "teardown-log: mktemp failed"; exit 1; }
trap 'rm -f "$TMP"' EXIT
timeout -k 1 30 docker logs --tail 50000 "$ID" 2>/dev/null | tail -c "$((MAX_BYTES + 1))" > "$TMP"
st="${PIPESTATUS[*]}"
[[ "$st" == "0 0" ]] || { echo "teardown-log: the container log could not be read (exit status docker/tail: ${st// //})"; exit 1; }
size="$(wc -c < "$TMP")"; size="${size//[^0-9]/}"
cut=""; (( size > MAX_BYTES )) && cut=" (read cut short: only the newest ${MAX_BYTES} bytes)"
# NUL bytes become \001 so jq refuses them. grep exits 1 when nothing matched (not an error). The newest api-started
# line is picked on its own. Every teardown match is parsed (bounded by the byte cap), so rejected records can never
# push a valid one out of the newest 15 (Codex PR336-r2).
pick() { # $1 = msg pattern, $2 = how many of the newest matches
  local r s
  r="$( { tail -c "$MAX_BYTES" "$TMP" | tr '\000' '\001' | grep -a -E "\"msg\":\"($1)\"" | tail -n "$2"; printf 'rc=%s' "${PIPESTATUS[*]}"; } )"
  s="${r##*rc=}"
  [[ "$s" =~ ^0\ 0\ [01]\ 0$ ]] || { echo "teardown-log: the container log could not be filtered (exit status tail/tr/grep/tail: ${s// //})"; return 1; }
  printf '%s' "${r%rc=*}"
}
started="$(pick 'api-started' 1)" || { printf '%s\n' "$started"; exit 1; }
teardown="$(pick 'teardown-[a-z-]{1,40}|linear-teardown-off' +1)" || { printf '%s\n' "$teardown"; exit 1; }
out="$teardown"; [[ -n "$started" ]] && out="$started"$'\n'"$teardown"

read -r -d '' SHAPE <<'JQ'
# Design note (Codex PR336-r1/r2): a value is printed only when every part between `:` `/` `-` `_` `.` is a word
# from the fixed vocabulary below (the words DevOS's own teardown, sweep, provision and Linear codes are built from)
# or an HTTP status (100-599). Anything else, a token or free text of any shape, is never printed: the value is
# shown as `?` and the line is kept, so a purge stop is still visible. Add a word here when a new code needs it.
def vocab: ["absent","acceptance","accessible","already","analysis","anthropic","app","application","approval","approvals",
  "approved","apps","archive","archived","ask","asked","authentication","backup","bad","behind","bootstrap","build","busy",
  "card","changed","check","clock","close","commit","complete","compose","configured","conflict","coolify","core","cpus",
  "cycle","daily","database","decision","delete","denied","deploy","devos","disabled","done","due","elsewhere","empty",
  "entity","env","environment","error","expired","failed","feature","file","for","forbidden","found","github","grant",
  "graphql","held","http","id","in","incomplete","input","internal","invalid","inventory","ip","isolation","keep","key",
  "late","leftover","linear","list","load","loaded","lock","lookup","milestone","mismatch","missing","module","name",
  "network","new","nightly","no","nocode","not","off","open","other","owed","owner","ownership","phase","policy","port",
  "previous","probe","probed","progress","project","projects","provider","provision","purge","purged","range",
  "ratelimited","raise","recorded","refused","replaced","report","repo","required","resource","response","restart",
  "restore","restored","retry","routes","run","running","same","scan","schedule","secret","secrets","server","service",
  "set","sha","skipped","source","spent","stack","stacks","started","stop","stopped","stream","superseded","sweep","swept","sync","tailnet",
  "team","teardown","test","tick","timeout","token","trash","unarchive","unarchived","unauthenticated","unconfirmed",
  "unfinished","unknown","unreadable","unsupported","url","user","uuid","validation","vault","volume","volumes","waits"];
def words: type == "string" and (vocab as $w | split(":") | map(split("/")) | flatten | map(split("-")) | flatten
  | map(split("_")) | flatten | map(split(".")) | flatten
  | all(. as $p | ($w | index([$p]) != null) or test("\\A[1-5][0-9]{2}\\z")));
def shown: if words then . else "?" end;
def code: type == "string" and test("\\A[a-z0-9][a-z0-9_:/.-]{0,79}\\z");
def uuid: type == "string" and test("\\A[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\z");
# A stop reason (teardown-sweep.ts `stopReason`) runs to about 150 characters: stage, provider, kind, call, http and graphql slug.
def reason: type == "string" and test("\\A[a-z0-9][a-z0-9_:/.-]{0,199}\\z");
def ts: type == "string" and test("\\A[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\\.[0-9]{1,6})?Z\\z");
def opt(f): (. == null) or f;
(try fromjson catch null) as $v
| if ($v | type) != "object" or ($v.ts | ts | not) then "drop"
  elif $v.msg == "api-started" then
    if ($v.teardownSweep | type) == "boolean" and (($v.linearSync | type) == "boolean")
    then "start \($v.ts) teardownSweep=\($v.teardownSweep) linearSync=\($v.linearSync)" else "start present but with an unexpected shape" end
  elif ($v.msg | code) and ($v.msg | words) and (($v.msg | startswith("teardown-")) or $v.msg == "linear-teardown-off") and ($v.level | opt(. == "info" or . == "warn" or . == "error"))
       and ($v.code | opt(code)) and ($v.reason | opt(reason)) and ($v.projectId | opt(uuid)) and ($v.approvalId | opt(uuid)) then
    "line \($v.ts) \($v.msg)"
    + (if $v.code then " code=\($v.code | shown)" else "" end)
    + (if $v.reason then " reason=\($v.reason | shown)" else "" end)
    + (if $v.projectId then " project=\($v.projectId[0:8])" else "" end)
    + (if $v.approvalId then " approval=\($v.approvalId[0:8])" else "" end)
  else "drop" end
JQ

parsed="$(printf '%s' "$out" | jq -R -r "$SHAPE" 2>/dev/null)"; jq_rc=$?
(( jq_rc == 0 )) || { echo "teardown-log: jq failed (exit $jq_rc)"; exit 1; }
lines="$(printf '%s\n' "$parsed" | grep -a '^line ' | sed 's/^line //')"
n=0; [[ -n "$lines" ]] && n="$(printf '%s\n' "$lines" | grep -c .)"
dropped="$(printf '%s\n' "$parsed" | grep -c '^drop$')"
start="$(printf '%s\n' "$parsed" | grep -a '^start ' | tail -n 1 | sed 's/^start //')"
echo "teardown log of the running API container: $n line(s) kept, $dropped dropped (unexpected shape)$cut"
echo "api-started: ${start:-not in the last 50000 lines}"
[[ -n "$lines" ]] && printf '%s\n' "$lines" | tail -n "$MAX_LINES"
exit 0
