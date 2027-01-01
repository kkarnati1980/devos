#!/usr/bin/env bash
# DevOS server check (M3.1 c4, docs/modules/M3.1.md "c4 design" (4); AT11, DEVOS-10's "Done when"): from inside a real
# sandbox, a non-listed host is refused, a direct connection fails, the internal network's gateway and subnet answer on
# no port, a listed host answers, no env value or readable file matches the model key (by SHA-256, never printed), and
# nothing labelled is left. It runs the launcher's own `sandbox-probe-cli.js` with the installed build's bundled node.
# Exit 0 pass, 1 fail, 3 skipped only while the launcher is not installed (no `current` build or no socket). Prints the
# CLI's one JSON line of fixed codes; never a secret. SANDBOX_PROBE_ROOT and SANDBOX_PROBE_SOCKET exist only for the test
# (scripts/test/sandbox-probe-check.test.mjs); the server never sets them.
set -uo pipefail
ROOT="${SANDBOX_PROBE_ROOT:-/root/.devos/sandbox/current}"
SOCK="${SANDBOX_PROBE_SOCKET:-/run/devos-sandbox/sandbox.sock}"
[ -x "$ROOT/node" ] && [ -f "$ROOT/app/dist/sandbox-probe-cli.js" ] || { echo "skipped: the sandbox launcher is not installed"; exit 3; }
[ -S "$SOCK" ] || { echo "skipped: the sandbox launcher's socket is not present"; exit 3; }
out="$(timeout --kill-after=5 110 "$ROOT/node" "$ROOT/app/dist/sandbox-probe-cli.js" 2>/dev/null)"; rc=$?
line="$(printf '%s\n' "$out" | grep -m1 '^{' | head -c 2000 || true)"
echo "sandbox-probe: ${line:-no output}"
case "$rc" in 0) exit 0 ;; 3) exit 3 ;; 124|137) echo "probe timed out"; exit 1 ;; *) exit 1 ;; esac
