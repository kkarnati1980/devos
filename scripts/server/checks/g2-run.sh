#!/usr/bin/env bash
# DevOS server check (DEVOS-258, docs/modules/G2-run.md, decisions 5-6): the G2 throwaway-project run. Runs
# `g2-run-cli.js step` in the API container: it seeds `devos-g2-run` and its two test cards only when the Linear mirror
# is on with that slug allow-listed (set only after KK's answer on DEVOS-46), then reports the run's phase from stored
# rows. The rest of the run is KK's: approve one card, reject the other, then Remove project (archive, purge).
# Exit 0 pass (phase done), 1 fail (a contradiction, an error or unreadable output), 3 skipped (not seeded, waiting for
# KK or the sync, or DevOS not deployed). On a readable report it prints that one JSON line, after every key and value
# in it has been re-checked here (fixed codes, a uuid, card and task states, counts); never a secret, a card text or a
# database message.
set -uo pipefail
# Above the CLI's own bound (10 s connection wait + 10x the 10 s per-call timeout = 110 s, decision 3); with docker
# ps at 5 s, the whole check stays under the agent's 120 s per check.
EXEC_S="${G2_RUN_EXEC_SECONDS:-115}"
CLI=(node deploy/with-db-url.mjs node apps/api/dist/g2-run-cli.js step)
command -v docker >/dev/null 2>&1 || { echo "skipped: docker not installed (DevOS not deployed yet)"; exit 3; }
command -v jq >/dev/null 2>&1 || { echo "fail: jq not installed"; exit 1; }
tmpd="$(mktemp -d 2>/dev/null)" || { echo "fail: cannot create a temp directory"; exit 1; }
trap 'rm -rf -- "$tmpd"' EXIT
nonul() { local n; n="$(LC_ALL=C tr -cd '\000' < "$1" | wc -c)" || return 1; [[ "$n" =~ ^[[:space:]]*0$ ]]; }
# A failed or timed-out `docker ps` fails; only a successful search that finds no API container skips.
timeout 5 docker ps --filter label=io.devos.service=api --filter status=running --format '{{.ID}}' >"$tmpd/ps.out" 2>/dev/null; prc=$?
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
# An error line (Codex PR278-r2): exactly {command, error}, exit 1, and one of the CLI's fixed codes; nothing else is printed.
if printf '%s' "$obj" | jq -e 'has("error")' >/dev/null 2>&1; then
  err="$(printf '%s' "$obj" | jq -r 'if keys == ["command", "error"] and .command == "step" and (.error | type) == "string" then .error else "bad" end' 2>/dev/null)" || err="bad"
  case "$err" in g2-run-seed-failed|g2-run-not-wired|g2-run-error) ;; *) err="unrecognised error" ;; esac
  [[ $rc -eq 1 ]] || err="unrecognised error"
  echo "fail: the G2 run step failed: $err"; exit 1
fi
# The report: every field re-checked; the exit code must agree with the phase.
summary="$(printf '%s' "$obj" | jq -r '
  def code: test("\\A[a-z0-9-]{1,60}\\z");
  def n: type == "number" and . >= 0 and . == floor and . < 1000000 and (tostring | test("\\A(0|[1-9][0-9]*)\\z"));
  def st: . == "pending" or . == "approved" or . == "rejected" or . == "expired";
  def ts: . == "blocked" or . == "ready" or . == "running" or . == "done" or . == "failed" or . == "deadlocked" or . == "missing";
  if .command == "step" and (.phase | type) == "string" and (.phase | code) and (.code | type) == "string" and (.code | code)
     and (.exit == 0 or .exit == 1 or .exit == 3)
     and ((has("projectId") | not) or (.projectId | type == "string" and test("\\A[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\z")))
     and ((has("cards") | not) or (.cards | type == "object" and (keys - ["g2-run.approve-me", "g2-run.reject-me"]) == [] and all(.[]; type == "string" and st)))
     and ((has("tasks") | not) or (.tasks | type == "object" and (keys - ["g2-run.approve-me", "g2-run.reject-me"]) == [] and all(.[]; type == "string" and ts)))
     and (. as $o | all(["linearProjectRows", "linearActive", "scanHits", "scanErrors"][]; . as $k | ($o | has($k) | not) or ($o[$k] | n)))
     and ((keys - ["command", "phase", "code", "exit", "projectId", "cards", "tasks", "linearProjectRows", "linearActive", "scanHits", "scanErrors"]) == [])
     # Codex PR278-r4 (design note, decision 5): each phase has one exact key set, as g2Report emits it. A bare line
     # (not-seeded, fail-slug-taken) has exactly four keys; every other line carries the whole evidence (project id,
     # cards, tasks and both Linear counts), with the two scan counts both present or both absent.
     and (if (.phase == "not-seeded" or .code == "fail-slug-taken") then (keys == ["code", "command", "exit", "phase"])
          else ((keys - ["scanHits", "scanErrors"]) == ["cards", "code", "command", "exit", "linearActive", "linearProjectRows", "phase", "projectId", "tasks"])
               and (has("scanHits") == has("scanErrors"))
               # The mirror creates the Linear project before any child row, so active rows without a project row contradict.
               and (.phase == "fail" or .linearProjectRows > 0 or .linearActive == 0) end)
     # Codex PR278-r3 (design note in the contract, decision 5): the card answers and task states of `done` and of each
     # waiting phase are compared as a whole against a fixed table of allowed pairs, not checked key by key.
     and ({ cards, tasks } as $e
       | { cards: { "g2-run.approve-me": "approved", "g2-run.reject-me": "rejected" }, tasks: { "g2-run.approve-me": "ready", "g2-run.reject-me": "blocked" } } as $decided
       | [ { cards: { "g2-run.approve-me": "pending", "g2-run.reject-me": "pending" }, tasks: { "g2-run.approve-me": "blocked", "g2-run.reject-me": "blocked" } },
           { cards: { "g2-run.approve-me": "approved", "g2-run.reject-me": "pending" }, tasks: { "g2-run.approve-me": "ready", "g2-run.reject-me": "blocked" } },
           { cards: { "g2-run.approve-me": "pending", "g2-run.reject-me": "rejected" }, tasks: { "g2-run.approve-me": "blocked", "g2-run.reject-me": "blocked" } } ] as $undecided
       | if .phase == "done" then .exit == 0 and .code == "pass" and has("projectId") and .linearActive == 0 and .scanHits == 0 and .scanErrors == 0 and .linearProjectRows >= 1
                                  and $e == $decided
          elif .phase == "fail" then .exit == 1 and (.code | IN("fail-slug-taken", "fail-card-expired", "fail-task-not-blocked", "fail-wrong-answer", "fail-task-not-ready", "fail-scan-leftovers", "fail-cards-missing", "fail-purged-before-cards", "fail-linear-never-created", "fail-linear-still-active", "fail-linear-orphan-rows", "fail-scan-missing"))
          # Codex PR278-r2: each waiting phase has its own codes, and its evidence must fit it (no contradiction is a wait).
          elif .phase == "not-seeded" then .exit == 3 and (.code | IN("not-seeded", "g2-run-off", "database-not-configured"))
          elif (.phase | IN("waiting-cards", "waiting-linear", "waiting-purge")) then
            .exit == 3 and has("projectId") and ((.scanHits // 0) == 0) and ((.scanErrors // 0) == 0)
            and (if .phase == "waiting-cards" then .code == "waiting-cards" and ($e | IN($undecided[]))
                 elif .phase == "waiting-linear" then (.code | IN("waiting-linear", "archived-before-linear")) and $e == $decided and .linearProjectRows == 0
                 else .code == "waiting-purge" and $e == $decided and .linearProjectRows >= 1 end)
          else false end)
  then "\(.exit)"
  else error("bad") end' 2>/dev/null)" || { echo "fail: unreadable G2 run output"; exit 1; }
ex="$summary"
[[ "$ex" == "$rc" ]] || { echo "fail: G2 run exit $rc disagrees with its phase"; exit 1; }
# AT6 (Codex PR278-r1): the output is the validated report line itself, so each re-check comment stores the record.
printf '%s\n' "$obj"
exit "$rc"
