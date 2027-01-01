// M3.1 c4 (docs/modules/M3.1.md, "c4 design" (4) and (5), AT11): the `sandbox-probe` server check's exit mapping over a
// fake installed build (a `node` that prints a fixed line and exits with a chosen code) and a real unix socket.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createServer } from "node:net";
import { mkdtempSync, mkdirSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CHECK = new URL("../server/checks/sandbox-probe.sh", import.meta.url).pathname;

function fakeRoot() {
  const root = mkdtempSync(join(tmpdir(), "sbprobe-"));
  mkdirSync(join(root, "app/dist"), { recursive: true });
  writeFileSync(join(root, "app/dist/sandbox-probe-cli.js"), "");
  writeFileSync(join(root, "node"), '#!/usr/bin/env bash\n[ "$2" = "" ] || exit 9\nprintf "%s\\n" "noise" "$FAKE_LINE"\n[ -z "${FAKE_SLEEP:-}" ] || sleep "$FAKE_SLEEP"\nexit "$FAKE_RC"\n');
  chmodSync(join(root, "node"), 0o755);
  return root;
}
async function withSocket(fn) {
  const dir = mkdtempSync(join(tmpdir(), "sbsock-"));
  const sock = join(dir, "s.sock");
  const srv = createServer(() => {});
  await new Promise((r) => srv.listen(sock, r));
  try { return fn(sock); } finally { srv.close(); }
}
const run = (env) => spawnSync("bash", [CHECK], { env: { PATH: process.env.PATH, ...env }, encoding: "utf8", timeout: 20_000 });

test("sandbox-probe: syntax", () => {
  assert.equal(spawnSync("bash", ["-n", CHECK]).status, 0);
});

// A fake systemctl that answers `show` with a chosen state and start time (or fails).
function fakeSystemctl(dir) {
  const f = join(dir, "systemctl");
  writeFileSync(f, '#!/usr/bin/env bash\n[ "$1" = show ] || exit 9\n[ -z "${FAKE_SD_FAIL:-}" ] || exit 1\nprintf "ActiveState=%s\\nActiveEnterTimestamp=%s\\nNRestarts=%s\\n" "$FAKE_SD_STATE" "$FAKE_SD_SINCE" "${FAKE_SD_RESTARTS-0}"\n');
  chmodSync(f, 0o755);
  return f;
}
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const sdTime = (msAgo) => { const d = new Date(Date.now() - msAgo); return `${DAYS[d.getUTCDay()]} ${d.toISOString().slice(0, 19).replace("T", " ")} UTC`; };

test("sandbox-probe: skipped while the launcher is not installed", async () => {
  const none = run({ SANDBOX_PROBE_ROOT: join(tmpdir(), "no-such-build"), SANDBOX_PROBE_SOCKET: "/nonexistent.sock" });
  assert.equal(none.status, 3);
});

test("sandbox-probe (Codex PR584-r2 (1)): no socket is read against the unit; active over 30 minutes is stuck-start", () => {
  const root = fakeRoot();
  const sd = fakeSystemctl(root);
  const base = { SANDBOX_PROBE_ROOT: root, SANDBOX_PROBE_SOCKET: join(root, "missing.sock"), SANDBOX_PROBE_SYSTEMCTL: sd, FAKE_RC: "0", FAKE_LINE: '{"check":"sandbox-probe","code":0,"result":"pass"}' };
  const cases = [
    [{ FAKE_SD_STATE: "active", FAKE_SD_SINCE: sdTime(31 * 60_000) }, 1, /fail stuck-start/],
    [{ FAKE_SD_STATE: "active", FAKE_SD_SINCE: sdTime(5 * 60_000) }, 3, /starting/],
    [{ FAKE_SD_STATE: "inactive", FAKE_SD_SINCE: "" }, 3, /not running \(inactive\)/],
    [{ FAKE_SD_STATE: "failed", FAKE_SD_SINCE: "" }, 3, /not running \(failed\)/],
    [{ FAKE_SD_STATE: "deactivating", FAKE_SD_SINCE: "" }, 3, /not running \(deactivating\)/],
    [{ FAKE_SD_STATE: "active", FAKE_SD_SINCE: "" }, 1, /state-unreadable/],
    [{ FAKE_SD_STATE: "active", FAKE_SD_SINCE: "not a time" }, 1, /state-unreadable/],
    [{ FAKE_SD_FAIL: "1" }, 1, /state-unreadable/],
    // Codex PR584-r3: an empty or unknown state with no restarts fails, never a skip.
    [{ FAKE_SD_STATE: "", FAKE_SD_SINCE: "" }, 1, /state-unreadable/],
    [{ FAKE_SD_STATE: "reloading-odd", FAKE_SD_SINCE: "" }, 1, /state-unreadable/],
    // A launcher systemd keeps restarting resets its start time each time, so it fails at once.
    [{ FAKE_SD_STATE: "activating", FAKE_SD_SINCE: "" }, 1, /fail restart-loop/],
    [{ FAKE_SD_STATE: "active", FAKE_SD_SINCE: sdTime(60_000), FAKE_SD_RESTARTS: "3" }, 1, /fail restart-loop/],
    [{ FAKE_SD_STATE: "inactive", FAKE_SD_SINCE: "", FAKE_SD_RESTARTS: "3" }, 3, /not running \(inactive\)/],
    [{ FAKE_SD_STATE: "active", FAKE_SD_SINCE: sdTime(60_000), FAKE_SD_RESTARTS: "" }, 1, /state-unreadable/],
  ];
  for (const [env, want, text] of cases) {
    const r = run({ ...base, ...env });
    assert.equal(r.status, want, JSON.stringify(env));
    assert.match(r.stdout, text);
    assert.ok(!r.stdout.includes("pass"), "the CLI never runs without a socket");
  }
});

test("sandbox-probe: the CLI's exit maps to the check's, and its JSON line is printed", async () => {
  const root = fakeRoot();
  await withSocket((sock) => {
    const P = '{"check":"sandbox-probe","code":0,"result":"pass"}';
    const F = '{"check":"sandbox-probe","code":1,"result":"fail","fails":["secret-inside"]}';
    const S = '{"check":"sandbox-probe","code":3,"result":"skipped","reason":"no-launcher"}';
    const cases = [["0", P, 0], ["1", F, 1], ["3", S, 3], ["2", "{}", 1], ["124", "{}", 1],
      // Codex PR584-r2 (2): an exit is believed only with the CLI's own matching line.
      ["0", "", 1], ["0", "{}", 1], ["0", '{"result":"pass"}', 1], ["0", F, 1], ["3", "", 1], ["3", P, 1]];
    for (const [rc, line, want] of cases) {
      const r = run({ SANDBOX_PROBE_ROOT: root, SANDBOX_PROBE_SOCKET: sock, FAKE_RC: rc, FAKE_LINE: line, SANDBOX_PROBE_SYSTEMCTL: fakeSystemctl(root), FAKE_SD_STATE: "inactive", FAKE_SD_SINCE: "" });
      assert.equal(r.status, want, `cli ${rc}`);
      assert.match(r.stdout, new RegExp(`^sandbox-probe: ${line === "" ? "no output" : line.replace(/[[\]{}]/g, "\\$&")}$`, "m"));
      assert.ok(!r.stdout.includes("noise"), "only the JSON line is printed");
    }
  });
});

test("sandbox-probe (Codex PR586-r1): the CLI's own no-launcher skip is judged again by the unit's state", async () => {
  const root = fakeRoot();
  const S = '{"check":"sandbox-probe","code":3,"result":"skipped","reason":"no-launcher"}';
  await withSocket((sock) => {
    const cases = [
      // the socket vanished between the two checks while systemd restarts the launcher: never a skip
      [{ FAKE_SD_STATE: "activating", FAKE_SD_SINCE: "" }, 1, /fail restart-loop/],
      [{ FAKE_SD_STATE: "active", FAKE_SD_SINCE: sdTime(60_000), FAKE_SD_RESTARTS: "2" }, 1, /fail restart-loop/],
      [{ FAKE_SD_STATE: "", FAKE_SD_SINCE: "" }, 1, /state-unreadable/],
      [{ FAKE_SD_FAIL: "1" }, 1, /state-unreadable/],
      [{ FAKE_SD_STATE: "active", FAKE_SD_SINCE: sdTime(31 * 60_000) }, 1, /fail stuck-start/],
      // only a named stopped state, or a fresh start, still skips
      [{ FAKE_SD_STATE: "failed", FAKE_SD_SINCE: "" }, 3, /not running \(failed\)/],
      [{ FAKE_SD_STATE: "active", FAKE_SD_SINCE: sdTime(60_000) }, 3, /starting/],
    ];
    for (const [env, want, text] of cases) {
      const r = run({ SANDBOX_PROBE_ROOT: root, SANDBOX_PROBE_SOCKET: sock, FAKE_RC: "3", FAKE_LINE: S, SANDBOX_PROBE_SYSTEMCTL: fakeSystemctl(root), ...env });
      assert.equal(r.status, want, JSON.stringify(env));
      assert.match(r.stdout, text);
    }
  });
});

test("sandbox-probe (Codex PR584-r2 (2)): the CLI runs with NODE_OPTIONS unset", async () => {
  const root = fakeRoot();
  writeFileSync(join(root, "node"), '#!/usr/bin/env bash\n[ -z "${NODE_OPTIONS+x}" ] || exit 7\nprintf "%s\\n" \'{"check":"sandbox-probe","code":0,"result":"pass"}\'\n');
  await withSocket((sock) => {
    assert.equal(run({ SANDBOX_PROBE_ROOT: root, SANDBOX_PROBE_SOCKET: sock, NODE_OPTIONS: "--preserve-symlinks-main" }).status, 0);
  });
});
