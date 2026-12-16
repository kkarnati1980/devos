#!/usr/bin/env bash
# DevOS server check (DEVOS-284 follow-up, docs/modules/server-agent.md "teardown-log.sh"): shows the teardown job's own
# log lines from the running API container, so a purge that stops can be diagnosed from the server-check comment.
# The teardown job logs only fixed codes (never provider text, never a secret: teardown-sweep.ts `stopReason`), and this
# check prints nothing it has not rebuilt from fields that match a fixed shape: `ts`, `msg` (teardown-*, an exact list),
# `code` (an exact list, else `?`), `reason` (the exact stopReason grammar, else `?`), and the first 8 characters of
# `projectId` / `approvalId`. Any other line or field is dropped and counted.
# It also prints whether the newest `api-started` line has the teardown job and the Linear sync on.
# Informational: exit 0 whenever the log was read (whatever it says), 1 when docker or jq fails, 3 (skipped) when
# DevOS is not deployed. Bounded: docker ps 3 s, docker logs 30 s (the last 50,000 lines, the newest 64 MB kept), each
# with a 1 s kill-after; well under the server agent's 120 s limit. The agent posts the last 20 output lines.
# A log longer than the cap keeps its newest bytes (reported), not failed.
set -uo pipefail
command -v docker >/dev/null 2>&1 || { echo "skipped: docker not installed (DevOS not deployed yet)"; exit 3; }
MAX_LINES=15
# The byte cap (64 MB). TEARDOWN_LOG_MAX_BYTES may only lower it (the tests use a small cap to reach the cut-short path).
MAX_BYTES=67108864
[[ "${TEARDOWN_LOG_MAX_BYTES:-}" =~ ^[1-9][0-9]{0,7}$ ]] && (( TEARDOWN_LOG_MAX_BYTES < MAX_BYTES )) && MAX_BYTES="$TEARDOWN_LOG_MAX_BYTES"

ps_out="$(timeout -k 1 3 docker ps --filter label=io.devos.service=api --filter status=running --format '{{.ID}}' 2>/dev/null)"; ps_rc=$?
(( ps_rc == 0 )) || { echo "teardown-log: docker ps failed (exit $ps_rc)"; exit 1; }
[[ -n "$ps_out" ]] || { echo "skipped: no running DevOS API container (DevOS not deployed yet)"; exit 3; }
ID="${ps_out%%$'\n'*}"
[[ "$ID" =~ ^[0-9a-f]{12,64}$ ]] || { echo "teardown-log: docker ps printed an unexpected container id"; exit 1; }
# jq is checked only once DevOS is known to be deployed, so a host without it is skipped (3), not failed (Codex PR336-r5).
command -v jq >/dev/null 2>&1 || { echo "teardown-log: jq is not installed on the server"; exit 1; }

# Only the container's stdout (the API's JSON log sink); stderr is dropped. The NEWEST bytes are kept (docker writes
# oldest first): tail -c holds one byte more than the cap, so a longer log is detected by its size, never by a signal.
TMP="$(mktemp)" || { echo "teardown-log: mktemp failed"; exit 1; }
trap 'rm -f "$TMP"' EXIT
timeout -k 1 30 docker logs --tail 50000 "$ID" 2>/dev/null | tail -c "$((MAX_BYTES + 1))" > "$TMP"
st="${PIPESTATUS[*]}"
[[ "$st" == "0 0" ]] || { echo "teardown-log: the container log could not be read (exit status docker/tail: ${st// //})"; exit 1; }
size="$(wc -c < "$TMP")"; size="${size//[^0-9]/}"
cut=""; (( size > MAX_BYTES )) && cut=" (read cut short: only the newest ${MAX_BYTES} bytes)"
# NUL bytes become \001 so jq refuses them. grep exits 1 when nothing matched (not an error). Every match of each
# kind is parsed (bounded by the byte cap), so rejected records can never push a valid one out of the newest 15
# (Codex PR336-r2) or hide the newest valid api-started record (Codex PR336-r3).
pick() { # $1 = msg pattern, $2 = how many of the newest matches
  local r s
  r="$( { tail -c "$MAX_BYTES" "$TMP" | tr '\000' '\001' | grep -a -E "\"msg\":\"($1)\"" | tail -n "$2"; printf 'rc=%s' "${PIPESTATUS[*]}"; } )"
  s="${r##*rc=}"
  [[ "$s" =~ ^0\ 0\ [01]\ 0$ ]] || { echo "teardown-log: the container log could not be filtered (exit status tail/tr/grep/tail: ${s// //})"; return 1; }
  printf '%s' "${r%rc=*}"
}
# Every api-started match is parsed and the newest VALID top-level record wins (Codex PR336-r3: a later record that
# only nests `"msg":"api-started"` can no longer displace it). The two sets go through jq separately, so a start line
# is never counted as a dropped teardown line and no empty record is ever added.
started="$(pick 'api-started' +1)" || { printf '%s\n' "$started"; exit 1; }
teardown="$(pick 'teardown-[a-z-]{1,40}|linear-teardown-off' +1)" || { printf '%s\n' "$teardown"; exit 1; }

read -r -d '' SHAPE <<'JQ'
# Design note (Codex PR336-r3, replaces the r1/r2 vocabulary): print only exact allow-listed values. A value built from
# allowed words is still free text (`secret-key-found-in-environment`), so no value is ever judged by its parts:
# - `msg` and `code` must each be one whole entry of the fixed lists below (copied from the API sources; a test pins
#   that every fixed code literal in the teardown, approvals, Linear and provision sources is on the list);
# - `reason` must match the one grammar `stopReason` (teardown-sweep.ts) produces, each slot from a fixed list:
#   <stage>[:<provider>/<kind>][:<retry code> | provider | http-<status> | linear-<call>[:<cause>]] (a test pins the
#   stages, calls and GraphQL codes against the source).
# Anything else is shown as `?` and the line is kept, so a stop stays visible even when a value is not.
def codes: [
  "already_archived","archived","bad-response","http","no-token","timeout","unreadable","approval_required","archive-changed","blockers-unreadable","card-before-archive",
  "card-contains-secret","clock-behind-archive","clock-unreadable","cycle-card-missing","delete_unconfirmed",
  "grant-spent-elsewhere","grant-unreadable","in_progress","incomplete","invalid-input","leftover",
  "linear-key-not-set","linear-key-unreadable","linear-sync-disabled","linear-sync-divergence","linear-sync-failed",
  "linear-sync-inbound","linear-sync-no-database","linear-sync-not-loaded","linear-sync-projects-invalid",
  "linear-sync-projects-missing","linear-sync-tick-failed","linear-sync-vault-not-configured",
  "linear-team-key-invalid","network","no-cycle","not-archived","not-due","not_archived","off","ownership_mismatch",
  "period-rejected","period-unanswered","policy-not-configured","policy_denied","previous-purge-pending","probed",
  "project-busy","project-missing","project-not-found","project_not_found","provider_error","provider_forbidden",
  "provision-coolify-server-not-set","provision-coolify-token-not-set","provision-coolify-url-not-set",
  "provision-devos-sha-unknown","provision-failed","provision-github-owner-not-set","provision-github-token-not-set",
  "provision-load-failed","provision-not-loaded","provision-port-range-invalid","provision-project-archived",
  "provision-standard-files-missing",
  "provision-tailnet-ip-not-set","provision-tailnet-ip-not-tailnet","provision-vault-not-configured",
  "purge-already-approved","purge-due","purge-running","purge-stopped","purge-waits-for-daily-run","require_approval",
  "same-source-owed","scan-error","scan_incomplete","selection-load-failed","selection-socket-not-set","skipped","stage-archived","stage-building","stage-intake",
  "stage-live","stage-preview","stage-provisioning","stage-purged","stop-owed","stop-superseded",
  "teardown-approvals-off","teardown-approved-pass-failed","teardown-due-pass-failed","teardown-failed",
  "teardown-keep-pass-failed","teardown-not-loaded","teardown-purge-failed","teardown-purge-timeout",
  "teardown-restored-pass-failed","teardown-run-cancel-not-loaded","teardown-vault-not-configured","unknown-phase","unsupported_resource"];
def msgs: [
  "linear-teardown-off","teardown-card-failed","teardown-keep-archived","teardown-keep-archived-failed",
  "teardown-late-done","teardown-late-failed","teardown-purge-ask-refused","teardown-purge-asked",
  "teardown-purge-card","teardown-purge-card-skipped","teardown-purge-retry","teardown-purge-skipped",
  "teardown-purge-stopped","teardown-purge-timeout","teardown-purge-unfinished","teardown-purged",
  "teardown-routes-off","teardown-stop-card-held","teardown-stop-card-skipped","teardown-sweep-failed",
  "teardown-sweep-off"];
def gql: "graphql-(other|nocode|authentication-error|bad-user-input|conflict|entity-not-found|feature-not-accessible|forbidden|graphql-error|graphql-validation-failed|internal|internal-server-error|invalid-input|lock-timeout|ratelimited|unauthenticated|user-error)";
def cause: "(refused|bad-response|\(gql)|http-[1-5][0-9]{2}(-\(gql))?)";
def call: "(project-lookup|project-archive|project-trash|project-complete|project-restart|leftover-scan)";
def where: "(lookup|archive|restore|delete)(:(anthropic|coolify|github|linear|vault)/(inventory:)?(app|application|environment|milestone|port|project|repo|scan-incomplete|secret))?";
def tail: "(network|timeout|http|bad-response|no-token|provider|http-[1-5][0-9]{2}|linear-\(call)(:\(cause))?)";
def reasonok: type == "string" and length <= 200 and test("\\A\(where)(:\(tail))?\\z");
def listed($l): type == "string" and (. as $x | $l | index([$x]) != null);
def code: type == "string" and test("\\A[a-z0-9][a-z0-9_:/.-]{0,79}\\z");
def uuid: type == "string" and test("\\A[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\z");
# A stop reason (teardown-sweep.ts `stopReason`) runs to about 150 characters.
def reason: type == "string" and test("\\A[a-z0-9][a-z0-9_:/.-]{0,199}\\z");
def ts: type == "string" and test("\\A[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\\.[0-9]{1,6})?Z\\z");
def opt(f): (. == null) or f;
(try fromjson catch null) as $v
| if $mode == "start" then
    # Only a top-level api-started record counts; a nested `"msg":"api-started"` elsewhere is not one (Codex PR336-r3).
    if ($v | type) != "object" or $v.msg != "api-started" then empty
    elif ($v.ts | ts) and ($v.teardownSweep | type) == "boolean" and (($v.linearSync | type) == "boolean")
    then "start \($v.ts) teardownSweep=\($v.teardownSweep) linearSync=\($v.linearSync)" else "badstart" end
  elif ($v | type) != "object" or ($v.ts | ts | not) then "drop"
  elif ($v.msg | listed(msgs)) and ($v.level | opt(. == "info" or . == "warn" or . == "error"))
       and ($v.code | opt(code)) and ($v.reason | opt(reason)) and ($v.projectId | opt(uuid)) and ($v.approvalId | opt(uuid)) then
    "line \($v.ts) \($v.msg)"
    + (if $v.code then " code=\(if $v.code | listed(codes) then $v.code else "?" end)" else "" end)
    + (if $v.reason then " reason=\(if $v.reason | reasonok then $v.reason else "?" end)" else "" end)
    + (if $v.projectId then " project=\($v.projectId[0:8])" else "" end)
    + (if $v.approvalId then " approval=\($v.approvalId[0:8])" else "" end)
  else "drop" end
JQ

parsed="$(printf '%s' "$teardown" | jq -R -r --arg mode line "$SHAPE" 2>/dev/null)"; jq_rc=$?
(( jq_rc == 0 )) || { echo "teardown-log: jq failed (exit $jq_rc)"; exit 1; }
starts="$(printf '%s' "$started" | jq -R -r --arg mode start "$SHAPE" 2>/dev/null)"; jq_rc=$?
(( jq_rc == 0 )) || { echo "teardown-log: jq failed (exit $jq_rc)"; exit 1; }
lines="$(printf '%s\n' "$parsed" | grep -a '^line ' | sed 's/^line //')"
n=0; [[ -n "$lines" ]] && n="$(printf '%s\n' "$lines" | grep -c .)"
dropped="$(printf '%s\n' "$parsed" | grep -c '^drop$')"
start="$(printf '%s\n' "$starts" | grep -a '^start ' | tail -n 1 | sed 's/^start //')"
[[ -z "$start" ]] && printf '%s\n' "$starts" | grep -q '^badstart$' && start="present but with an unexpected shape"
echo "teardown log of the running API container: $n line(s) kept, $dropped dropped (unexpected shape)$cut"
echo "api-started: ${start:-not in the last 50000 lines}"
[[ -n "$lines" ]] && printf '%s\n' "$lines" | tail -n "$MAX_LINES"
exit 0
