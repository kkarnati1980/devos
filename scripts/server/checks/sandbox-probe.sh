#!/usr/bin/env bash
# DevOS server check (M3.1 c4, docs/modules/M3.1.md "c4 design" (4); AT11, DEVOS-10's "Done when"): from inside a real
# sandbox, a non-listed host is refused, a direct connection fails, the internal network's gateway and subnet answer on
# no port, a listed host answers, no env value or readable file matches the model key (by SHA-256, never printed), and
# nothing labelled is left. It runs the launcher's own `sandbox-probe-cli.js` with the installed build's bundled node.
# Exit 0 pass, 1 fail, 3 skipped only while the launcher is not installed (no `current` build), not running, or still
# within 30 minutes of its start without a socket. Design note (8) "A check passes only on the probe's own answer" (Codex
# PR584-r2 (1), (2)): an absent socket is read against the unit's state, so a launcher `active` with no socket for more
# than 30 minutes fails `stuck-start` (decision B), one systemd is restarting fails `restart-loop`; and the CLI's exit is believed only with its own matching JSON line,
# so a run that printed nothing (or anything else) fails, whatever its exit. Prints fixed text and the CLI's one JSON
# line of fixed codes; never a secret. SANDBOX_PROBE_ROOT, SANDBOX_PROBE_SOCKET and SANDBOX_PROBE_SYSTEMCTL exist only
# for the test (scripts/test/sandbox-probe-check.test.mjs); the server never sets them.
set -uo pipefail
ROOT="${SANDBOX_PROBE_ROOT:-/root/.devos/sandbox/current}"
SOCK="${SANDBOX_PROBE_SOCKET:-/run/devos-sandbox/sandbox.sock}"
SYSTEMCTL="${SANDBOX_PROBE_SYSTEMCTL:-systemctl}"
STUCK_S=1800
[ -x "$ROOT/node" ] && [ -f "$ROOT/app/dist/sandbox-probe-cli.js" ] || { echo "skipped: the sandbox launcher is not installed"; exit 3; }
# With no socket the verdict comes from the unit's state only (design notes (8), (9)). It is also the only way a CLI
# skip is accepted: the CLI's own `no-launcher` skip is judged here again, so a socket that vanished between the two
# checks cannot skip a restart loop (design note (10), Codex PR586-r1).
no_socket() {
  show="$(timeout --kill-after=5 20 "$SYSTEMCTL" show -p ActiveState -p ActiveEnterTimestamp -p NRestarts devos-sandboxd.service 2>/dev/null)" \
    || { echo "sandbox-probe: fail state-unreadable (no socket, and the launcher's state cannot be read)"; exit 1; }
  state="$(printf '%s\n' "$show" | sed -n 's/^ActiveState=//p' | head -n1)"
  since="$(printf '%s\n' "$show" | sed -n 's/^ActiveEnterTimestamp=//p' | head -n1)"
  restarts="$(printf '%s\n' "$show" | sed -n 's/^NRestarts=//p' | head -n1)"
  case "$restarts" in ''|*[!0-9]*) echo "sandbox-probe: fail state-unreadable (no socket, restart count unreadable)"; exit 1 ;; esac
  # A launcher that systemd is restarting (Restart=always resets its start time on every restart) never reaches the
  # 30-minute mark, so a restart with no socket fails at once (pre-review of the PR584-r2 fix).
  if [ "$state" = "activating" ] || { [ "$restarts" -gt 0 ] && { [ "$state" = "active" ] || [ "$state" = "activating" ]; }; }; then
    echo "sandbox-probe: fail restart-loop (restarted by systemd and has no socket)"; exit 1
  fi
  # Design note (9): only a named state skips; anything else (empty, missing, unknown) fails (Codex PR584-r3).
  case "$state" in
    active) ;;
    inactive|failed|deactivating) echo "skipped: the sandbox launcher is not running ($state) and has no socket"; exit 3 ;;
    *) echo "sandbox-probe: fail state-unreadable (no socket, launcher state unreadable)"; exit 1 ;;
  esac
  t0="$(date -d "$since" +%s 2>/dev/null)" && [ -n "$since" ] \
    || { echo "sandbox-probe: fail state-unreadable (active with no socket, start time unreadable)"; exit 1; }
  now="$(date +%s)"
  if [ $((now - t0)) -gt "$STUCK_S" ]; then echo "sandbox-probe: fail stuck-start (active with no socket for more than 30 minutes)"; exit 1; fi
  echo "skipped: the sandbox launcher is starting (active without a socket for under 30 minutes)"; exit 3
}
[ -S "$SOCK" ] || no_socket
out="$(timeout --kill-after=5 110 env -u NODE_OPTIONS "$ROOT/node" "$ROOT/app/dist/sandbox-probe-cli.js" 2>/dev/null)"; rc=$?
line="$(printf '%s\n' "$out" | grep -m1 '^{' | head -c 2000 || true)"
echo "sandbox-probe: ${line:-no output}"
ours=0; case "$line" in '{"check":"sandbox-probe",'*) ours=1 ;; esac
case "$rc" in
  0) [ "$ours" = 1 ] && case "$line" in *'"result":"pass"'*) exit 0 ;; esac; echo "probe exit 0 without its pass line"; exit 1 ;;
  3) [ "$ours" = 1 ] && case "$line" in *'"result":"skipped"'*) no_socket ;; esac; echo "probe exit 3 without its skipped line"; exit 1 ;;
  124|137) echo "probe timed out"; exit 1 ;;
  *) exit 1 ;;
esac
