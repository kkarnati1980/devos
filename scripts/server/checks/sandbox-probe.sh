#!/usr/bin/env bash
# DevOS server check (M3.1-c4, docs/modules/M3.1.md, AT11 and "c4, the live probe"): the sandbox launcher serves, and one
# real sandbox run cannot get out or find the model key. The probe itself is the installed build's own `probe-main.js`, so it
# uses the images, plan, catalogue and cleanup that serve real runs. It makes no model call, so it costs nothing.
# Exit 0 pass, 1 fail, 3 skipped (no docker; or no launcher to probe yet: not installed, its install is running, the
# installed build is older than the probe, or the launcher started for the first time less than 30 minutes ago and has no socket yet).
# The first line says whether the host has the `acl` package, which the launcher's installer needs.
# Prints fixed words, counts and ports only. Never a secret.
set -uo pipefail
DIR="${DEVOS_DIR:-/root/.devos}"
CUR="$DIR/sandbox/current"
SOCK="${SANDBOX_SOCK:-/run/devos-sandbox/sandbox.sock}"
UPTIME_FILE="${SANDBOX_UPTIME_FILE:-/proc/uptime}"
START_GRACE=1800   # the unit never times a start out (its cleanup may be long), so this check does (c2-b-ii decision B)
if command -v getfacl >/dev/null 2>&1 && command -v setfacl >/dev/null 2>&1; then echo "acl package: present"; else echo "acl package: missing"; fi
command -v docker >/dev/null 2>&1 || { echo "skipped: docker not installed"; exit 3; }
# The server agent's record of the last install: "<epoch> <key> <running|ok|fail (<codes>)>".
st=""; [[ -s "$DIR/agent/sandboxd.state" ]] && read -r _ _ st < "$DIR/agent/sandboxd.state"
case "$st" in
  running) echo "skipped: the launcher's install is running"; exit 3 ;;
  fail*) echo "fail: the launcher's last install failed ($(tr -cd 'a-z0-9, -' <<<"${st#fail}" | head -c 120 | sed 's/^ *//'))"; exit 1 ;;
esac
if [[ ! -e "$CUR/node" ]]; then
  [[ "$st" == ok* ]] && { echo "fail: the launcher's install was recorded as good, but the installed build is missing"; exit 1; }
  echo "skipped: the launcher is not installed"; exit 3
fi
[[ -f "$CUR/app/dist/probe-main.js" ]] || { echo "skipped: the installed launcher has no probe yet"; exit 3; }
active="$(timeout 10 systemctl is-active devos-sandboxd.service 2>/dev/null)"
[[ "$active" == active ]] || { echo "fail: the launcher is not running"; exit 1; }
if [[ ! -S "$SOCK" ]]; then
  since="$(timeout 10 systemctl show -p ActiveEnterTimestampMonotonic --value devos-sandboxd.service 2>/dev/null)"
  # systemd starts a crashed launcher again after 5 s, which would renew the grace each time: only a first start gets it.
  restarts="$(timeout 10 systemctl show -p NRestarts --value devos-sandboxd.service 2>/dev/null)"
  [[ "$restarts" == 0 ]] || { echo "fail: the launcher keeps stopping before it serves (no socket after an automatic restart)"; exit 1; }
  up="$(cut -d. -f1 "$UPTIME_FILE" 2>/dev/null)"
  if [[ "$since" =~ ^[1-9][0-9]{0,17}$ && "$up" =~ ^[0-9]{1,12}$ ]] && (( up - since / 1000000 < START_GRACE )); then
    echo "skipped: the launcher is starting (no socket yet)"; exit 3
  fi
  echo "fail: the launcher has run for 30 minutes or more without a socket"; exit 1
fi
# Under the agent's 120 s (85 s + 15 s grace + 10 s for systemctl + margin; the other systemctl reads run only when there is no socket, so no probe; pre-review low): the probe's run lasts at most 60 s, and a TERM makes the probe cancel it and clean up.
# One probe at a time: a probe takes any other probe's run for a killed one and removes it. The lock is held by this shell.
exec 9>"$DIR/sandbox-probe.lock" && flock --nonblock 9 || { echo "fail: another probe is running"; exit 1; }
timeout --kill-after=15 85 "$CUR/node" "$CUR/app/dist/probe-main.js" 2>/dev/null </dev/null 9>&-; rc=$?
case "$rc" in 0) exit 0 ;; 1) exit 1 ;; *) echo "fail: the probe did not finish (exit $rc)"; exit 1 ;; esac
