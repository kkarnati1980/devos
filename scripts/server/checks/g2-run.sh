#!/usr/bin/env bash
# DevOS server check (DEVOS-261, docs/modules/G2-run.md part 2, AT6): advances the G2 throwaway-project run by running
# `g2-run-cli.js step` in the API container, then accepts its one JSON line only when the line's exact shape is right and
# its phase, code and exit equal the ones recomputed here from the line's own evidence (design note "evidence in, phase
# out": a jq port of g2Phase, cross-checked against the built one by scripts/test/g2-run-check.test.mjs).
# Exit 0 when the run is done, 1 on fail-* or any line that is not accepted, 3 (skipped) while it waits or when DevOS is
# not deployed. Output: exactly the accepted report line (fixed codes, ids and counts only), or one fixed message.
# Fits the server agent's 120 s limit with fixed bounds (no override): docker ps 3 s and docker exec 112 s, each with a
# 1 s kill-after, so at most 117 s before validation (the CLI bounds itself at 109 s, design note in G2-run.md).
set -uo pipefail
command -v docker >/dev/null 2>&1 || { echo "skipped: docker not installed (DevOS not deployed yet)"; exit 3; }
command -v jq >/dev/null 2>&1 || { echo "g2-run: jq is not installed on the server"; exit 1; }
command -v tr >/dev/null 2>&1 || { echo "g2-run: tr is not installed on the server"; exit 1; }
# Skip only on a listing that worked and found no API container; a docker error or timeout is a failure (Codex PR291-r3).
# The whole listing is judged, not its first line (Codex PR291-r4): every line must be a container id, a NUL is mapped
# to \001 so it is refused rather than dropped, and the first id is used (design note "Judge the whole output").
# A trailing marker keeps the listing's own trailing newlines, which $(...) would drop (pre-review of r5): docker prints
# each id and a newline, so the listing is "" (no container) or one or more "id\n", and nothing else.
# Bounded in bytes as well as time (design note "Bounded before it is held", Codex PR291-r5): head -c keeps at most one
# byte more than the largest listing accepted (100 ids), so an oversized listing is held only that far and is refused.
# Each tool's own status is recorded, never the pipeline's aggregate (Codex PR293-r3): pipefail keeps only the rightmost
# non-zero status, so a failing head or tr could pass as docker's. All three must exit 0.
ps_raw="$(timeout -k 1 3 docker ps --filter label=io.devos.service=api --filter status=running --format '{{.ID}}' 2>/dev/null | head -c 6501 | tr '\000' '\001'; printf '.%s' "${PIPESTATUS[*]}")"
ps_st="${ps_raw##*.}"; ps_out="${ps_raw%.*}"
[[ "$ps_st" == "0 0 0" ]] || { echo "g2-run: docker ps failed (exit status docker/head/tr: ${ps_st// //})"; exit 1; }
[[ ${#ps_out} -le 6500 ]] || { echo "g2-run: docker ps printed an unexpected container id"; exit 1; }
[[ -n "$ps_out" ]] || { echo "skipped: no running DevOS API container (DevOS not deployed yet)"; exit 3; }
PS_RE=$'^([0-9a-f]{12,64}\n)+$'
[[ "$ps_out" =~ $PS_RE ]] || { echo "g2-run: docker ps printed an unexpected container id"; exit 1; }
ID="${ps_out%%$'\n'*}"

# BEGIN g2phase (jq port of g2Phase in apps/api/src/g2-run.ts; the cross-check test runs both over one table)
read -r -d '' G2PHASE <<'JQ'
def g2phase:
  def fail(c): {phase: "fail", code: ("fail-" + c), exit: 1};
  def wait(p; c): {phase: p, code: c, exit: 3};
  . as $e
  | ($e.cards["g2-run.approve-me"]) as $ok | ($e.cards["g2-run.reject-me"]) as $no
  | ($e.tasks["g2-run.approve-me"]) as $okT | ($e.tasks["g2-run.reject-me"]) as $noT
  | (($e | has("scanHits")) or ($e | has("scanErrors"))) as $scan
  | ([[$ok, $okT], [$no, $noT]] | map(select(.[0] != null) | if .[0] == "expired" then "card-expired" elif .[0] == "pending" and .[1] != "blocked" then "task-not-blocked" else empty end) | first) as $pair
  | (($ok == "approved") and ($no == "rejected")) as $decided
  | if $e.owned != true then fail("slug-taken")
    elif (["intake", "provisioning", "building", "preview", "live", "archived", "purged"] | index([$e.stage]) == null)
      or ([$e.cards[]?] | any(. as $v | ["pending", "approved", "rejected", "expired"] | index([$v]) == null))
      or ([$e.tasks[]?] | any(. as $v | ["blocked", "ready", "running", "done", "failed", "deadlocked", "missing"] | index([$v]) == null)) then fail("unknown-status")
    elif ([$e.linearProjectRows, $e.linearActive] + (if $scan then [$e.scanHits, $e.scanErrors] else [] end) | all(type == "number" and . >= 0 and . == floor and . <= 9007199254740991) | not) then fail("bad-count")
    elif $pair != null then fail($pair)
    elif $ok == "rejected" or $no == "approved" then fail("wrong-answer")
    elif $ok == "approved" and $okT != "ready" then fail("task-not-ready")
    elif $no == "rejected" and $noT != "blocked" then fail("task-not-blocked")
    elif $scan and ((($e.scanHits // 1) > 0) or (($e.scanErrors // 1) > 0)) then fail("scan-leftovers")
    elif $ok == null or $no == null then fail("cards-missing")
    elif $e.stage == "purged" then
      if ($decided | not) then fail("purged-before-cards")
      elif $e.linearProjectRows < 1 then fail("linear-never-created")
      elif $e.linearActive > 0 then fail("linear-still-active")
      elif ($scan | not) then fail("scan-missing")
      else {phase: "done", code: "pass", exit: 0} end
    elif $e.linearProjectRows < 1 and $e.linearActive > 0 then fail("linear-orphan-rows")
    elif ($decided | not) then wait("waiting-cards"; "waiting-cards")
    elif $e.linearProjectRows < 1 then wait("waiting-linear"; (if $e.stage == "archived" then "archived-before-linear" else "waiting-linear" end))
    else wait("waiting-purge"; "waiting-purge") end;
JQ
# END g2phase

# The line's exact shape, then the recomputed phase. Prints "ok <exit>" or "bad".
read -r -d '' ACCEPT <<'JQ'
# A count the CLI can print: -1 (a malformed stored count) or a whole number up to Number.MAX_SAFE_INTEGER (g2Evidence).
def count: type == "number" and (tojson | test("\\A(-1|0|[1-9][0-9]{0,15})\\z")) and . <= 9007199254740991;
def statusmap($vals): type == "object" and (keys - ["g2-run.approve-me", "g2-run.reject-me"] == []) and ([.[]] | all(type == "string" and (. as $v | $vals | index([$v]) != null)));
def full:
  ((keys - ["scanHits", "scanErrors"]) == ["cards", "code", "command", "exit", "linearActive", "linearProjectRows", "owned", "phase", "projectId", "stage", "tasks"])
  and ((has("scanHits")) == (has("scanErrors")))
  and (if has("scanHits") then (.scanHits | count) and (.scanErrors | count) else true end)
  and .owned == true
  and (.projectId | type == "string" and test("\\A[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\z"))
  and (.stage | type == "string" and (. as $s | ["intake", "provisioning", "building", "preview", "live", "archived", "purged", "unknown"] | index([$s]) != null))
  and (.cards | statusmap(["pending", "approved", "rejected", "expired", "unknown"]))
  and (.tasks | statusmap(["blocked", "ready", "running", "done", "failed", "deadlocked", "missing", "unknown"]))
  and ((.cards | keys) == (.tasks | keys))
  and (.linearProjectRows | count) and (.linearActive | count)
  and ({phase, code, exit} == (del(.command, .phase, .code, .exit, .projectId) | g2phase));
# The object rebuilt in the CLI's own key order: {command, ...g2Report} (g2Report: phase, code, exit, projectId, then
# g2Evidence's order), cards and tasks keyed in the SQL's ORDER BY action. jq keeps input key order, so comparing tojson
# of this rebuild with the raw line refuses a reordered line as well as any other spelling (design note, PR291-r4 pre-review).
def ordered: if type == "object" then to_entries | sort_by(.key) | from_entries else . end;
def canon:
  if (keys == ["command", "error"]) then {command, error}
  elif (keys == ["code", "command", "exit", "phase"]) then {command, phase, code, exit}
  else {command, phase, code, exit, projectId, stage, owned, cards: (.cards | ordered), tasks: (.tasks | ordered), linearProjectRows, linearActive}
    + (if has("scanHits") or has("scanErrors") then {scanHits, scanErrors} else {} end) end;
. as $raw
| (try fromjson catch null) as $v
| if ($v | type) != "object" or ($v | canon | tojson) != $raw or $v.command != "step" then "bad"
  elif ($v | keys) == ["command", "error"] then (if (["g2-run-seed-failed", "g2-run-not-wired", "g2-run-error", "g2-run-outcome-unknown"] | index([$v.error]) != null) and $rc == "1" then "ok 1" else "bad" end)
  elif ($v | keys) == ["code", "command", "exit", "phase"] then
    (if (($v.phase == "not-seeded" and (["not-seeded", "g2-run-off", "g2-run-busy", "database-not-configured"] | index([$v.code]) != null) and ($v.exit | tojson) == "3")
         or ($v.phase == "fail" and $v.code == "fail-slug-taken" and ($v.exit | tojson) == "1"))
         and ($v.exit | tojson) == $rc then "ok \($v.exit)" else "bad" end)
  elif ($v | full) and ($v.exit | tojson) == $rc then "ok \($v.exit)"
  else "bad" end
JQ

# timeout -k bounds the docker client here; the CLI inside the container bounds itself (109 s: decision 3 and the design note "The deadline reports, it does not decide"),
# because killing the client does not stop a process already running in the container.
# The whole stdout must be exactly one line and its newline (the CLI writes nothing else there): the trailing marker keeps
# command substitution from stripping extra blank lines, and anything before or after the line is refused. Command
# substitution drops NUL bytes silently, so tr turns each into \001 first: a control byte no accepted line can hold.
# head -c keeps at most 4002 bytes (the longest accepted line, 4000, its newline and one more), so a noisy container's
# output is never held whole: anything longer is refused below, and a CLI cut off by the closed pipe is refused too.
# tr runs inside the marked pipeline (Codex PR293-r2), and the marker records each tool's own status (Codex PR293-r3):
# head and tr must exit 0, and only docker's own status is the CLI's exit code that the line is checked against.
raw="$( { timeout -k 1 112 docker exec "$ID" node deploy/with-db-url.mjs node apps/api/dist/g2-run-cli.js step 2>/dev/null | head -c 4002 | tr '\000' '\001'; printf 'rc=%s' "${PIPESTATUS[*]}"; } )"
st="${raw##*rc=}"; out="${raw%rc=*}"
ST_RE='^([0-9]{1,3}) 0 0$'
[[ "$st" =~ $ST_RE ]] || { echo "g2-run: the CLI's output could not be read (exit status docker/head/tr: ${st// //})"; exit 1; }
rc="${BASH_REMATCH[1]}"
[[ -n "$out" ]] || { echo "g2-run: the CLI printed no report line (exit $rc)"; exit 1; }
line="${out%$'\n'}"
if [[ "$out" != "$line"$'\n' || "$line" == *$'\n'* || "$line" != "{"* || ${#line} -gt 4000 ]]; then
  echo "g2-run: the report line was not accepted (the CLI's output is not exactly one report line)"; exit 1
fi
# The verdict counts only when jq itself exited 0 (Codex PR293-r1): with pipefail, a failing printf or jq is a failure,
# whatever text it printed first.
verdict="$(printf '%s' "$line" | jq -R -r --arg rc "$rc" "$G2PHASE $ACCEPT" 2>/dev/null)"; jq_rc=$?
[[ "$jq_rc" == 0 ]] || { echo "g2-run: the report line was not accepted (the validator failed)"; exit 1; }
case "$verdict" in
  "ok 0") printf '%s\n' "$line"; exit 0 ;;
  "ok 1") printf '%s\n' "$line"; exit 1 ;;
  "ok 3") printf '%s\n' "$line"; exit 3 ;;
  *) echo "g2-run: the report line was not accepted (its shape or its phase does not fit its evidence)"; exit 1 ;;
esac
