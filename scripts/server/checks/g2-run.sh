#!/usr/bin/env bash
# DevOS server check (DEVOS-258, docs/modules/G2-run.md, decisions 5-6): the G2 throwaway-project run. Runs
# `g2-run-cli.js step` in the API container: it seeds `devos-g2-run` and its two test cards only when the Linear mirror
# is on with that slug allow-listed (set only after KK's answer on DEVOS-46), then reports the run's phase from stored
# rows. The rest of the run is KK's: approve one card, reject the other, then Remove project (archive, purge).
# Exit 0 pass (phase done), 1 fail (a contradiction, an error or unreadable output), 3 skipped (not seeded, waiting for
# KK or the sync, or DevOS not deployed). Prints only fields re-checked here (fixed codes, a uuid, card states, counts);
# never a secret, a card text or a database message.
set -uo pipefail
EXEC_S="${G2_RUN_EXEC_SECONDS:-60}"
CLI=(node deploy/with-db-url.mjs node apps/api/dist/g2-run-cli.js step)
command -v docker >/dev/null 2>&1 || { echo "skipped: docker not installed (DevOS not deployed yet)"; exit 3; }
command -v jq >/dev/null 2>&1 || { echo "fail: jq not installed"; exit 1; }
tmpd="$(mktemp -d 2>/dev/null)" || { echo "fail: cannot create a temp directory"; exit 1; }
trap 'rm -rf -- "$tmpd"' EXIT
nonul() { local n; n="$(LC_ALL=C tr -cd '\000' < "$1" | wc -c)" || return 1; [[ "$n" =~ ^[[:space:]]*0$ ]]; }
# A failed or timed-out `docker ps` fails; only a successful search that finds no API container skips.
timeout "$EXEC_S" docker ps --filter label=io.devos.service=api --filter status=running --format '{{.ID}}' >"$tmpd/ps.out" 2>/dev/null; prc=$?
[[ $prc -eq 0 ]] || { echo "fail: docker ps failed (exit $prc)"; exit 1; }
nonul "$tmpd/ps.out" || { echo "fail: unreadable docker ps output"; exit 1; }
ps="$(cat -- "$tmpd/ps.out")" || { echo "fail: unreadable docker ps output"; exit 1; }
ID=""
while IFS= read -r l; do
  [[ -z "${l//[[:space:]]/}" ]] && continue
  [[ "$l" =~ ^[0-9a-f]{12,64}$ ]] || { echo "fail: unreadable docker ps output"; exit 1; }
  [[ -z "$ID" ]] && ID="$l"
done <<<"$ps"
[[ -n "$ID" ]] || { echo "skipped: no running DevOS API container (DevOS not deployed yet)"; exit 3; }
timeout "$EXEC_S" docker exec "$ID" "${CLI[@]}" >"$tmpd/cli.out" 2>/dev/null; rc=$?
[[ $rc -eq 124 ]] && { echo "fail: the G2 run step timed out"; exit 1; }
nonul "$tmpd/cli.out" || { echo "fail: unreadable G2 run output"; exit 1; }
# Exactly one non-blank line holding one JSON object in jq's compact form (so a duplicate key cannot hide a value).
[[ "$(grep -c '[^[:space:]]' "$tmpd/cli.out")" == 1 ]] || { echo "fail: unreadable G2 run output (exit $rc)"; exit 1; }
obj="$(jq -c -s 'if length == 1 and (.[0] | type) == "object" then .[0] else error("bad") end' "$tmpd/cli.out" 2>/dev/null)" || { echo "fail: unreadable G2 run output (exit $rc)"; exit 1; }
line="$(grep '[^[:space:]]' "$tmpd/cli.out")" || { echo "fail: unreadable G2 run output (exit $rc)"; exit 1; }
[[ "$line" == "$obj" ]] || { echo "fail: unreadable G2 run output (exit $rc)"; exit 1; }
# An error line: only the CLI's own fixed codes are printed.
err="$(printf '%s' "$obj" | jq -r 'if has("error") then (.error | if type == "string" then . else "bad" end) else "" end' 2>/dev/null)" || err="bad"
if [[ -n "$err" ]]; then
  [[ "$err" =~ ^g2-run-[a-z0-9-]{1,60}$ || "$err" == usage ]] || err="unrecognised error"
  echo "fail: the G2 run step failed: $err"; exit 1
fi
# The report: every field re-checked; the exit code must agree with the phase.
summary="$(printf '%s' "$obj" | jq -r '
  def code: test("\\A[a-z0-9-]{1,60}\\z");
  def n: type == "number" and . >= 0 and . == floor and . < 1000000;
  def st: . == "pending" or . == "approved" or . == "rejected" or . == "expired";
  if .command == "step" and (.phase | type) == "string" and (.phase | code) and (.code | type) == "string" and (.code | code)
     and (.exit == 0 or .exit == 1 or .exit == 3)
     and ((has("projectId") | not) or (.projectId | type == "string" and test("\\A[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\z")))
     and ((has("cards") | not) or (.cards | type == "object" and (keys - ["g2-run.approve-me", "g2-run.reject-me"]) == [] and all(.[]; type == "string" and st)))
     and (. as $o | all(["linearProjectRows", "linearActive", "scanHits", "scanErrors"][]; . as $k | ($o | has($k) | not) or ($o[$k] | n)))
     and ((keys - ["command", "phase", "code", "exit", "projectId", "cards", "linearProjectRows", "linearActive", "scanHits", "scanErrors"]) == [])
     and (if .phase == "done" then .exit == 0 and .code == "pass" and has("projectId") and .linearActive == 0 and .scanHits == 0 and .scanErrors == 0 and .linearProjectRows >= 1
                                  and .cards["g2-run.approve-me"] == "approved" and .cards["g2-run.reject-me"] == "rejected"
          elif .phase == "fail" then .exit == 1 and (.code | startswith("fail-"))
          else .exit == 3 and (.code | startswith("fail-") | not) end)
  then
    "\(.exit)|\(.phase)|\(.code)|\(.projectId // "-")|\(.cards["g2-run.approve-me"] // "-")|\(.cards["g2-run.reject-me"] // "-")|\(.linearProjectRows // "-")|\(.linearActive // "-")|\(.scanHits // "-")|\(.scanErrors // "-")"
  else error("bad") end' 2>/dev/null)" || { echo "fail: unreadable G2 run output"; exit 1; }
IFS='|' read -r ex phase code pid ok no lrows lact shits serrs <<<"$summary"
[[ "$ex" == "$rc" ]] || { echo "fail: G2 run exit $rc disagrees with its phase"; exit 1; }
echo "G2 run: phase $phase ($code)"
[[ "$pid" != - ]] && echo "  project $pid; approve-me card $ok, reject-me card $no; Linear project rows $lrows, active Linear rows $lact; last leftover scan: $shits hit(s), $serrs scanner error(s)"
case "$rc" in
  0) echo "ok: G2 run done (KK approved one card and rejected the other; the project appeared in Linear and closed on purge; the leftover scan found 0)"; exit 0 ;;
  1) echo "fail: G2 run $code"; exit 1 ;;
  *) echo "skipped: G2 run $phase"; exit 3 ;;
esac
