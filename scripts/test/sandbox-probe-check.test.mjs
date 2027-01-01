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

test("sandbox-probe: skipped while the launcher is not installed", async () => {
  const none = run({ SANDBOX_PROBE_ROOT: join(tmpdir(), "no-such-build"), SANDBOX_PROBE_SOCKET: "/nonexistent.sock" });
  assert.equal(none.status, 3);
  const root = fakeRoot();
  const nosock = run({ SANDBOX_PROBE_ROOT: root, SANDBOX_PROBE_SOCKET: join(root, "missing.sock"), FAKE_RC: "0", FAKE_LINE: "{}" });
  assert.equal(nosock.status, 3);
});

test("sandbox-probe: the CLI's exit maps to the check's, and its JSON line is printed", async () => {
  const root = fakeRoot();
  await withSocket((sock) => {
    const cases = [["0", '{"result":"pass"}', 0], ["1", '{"result":"fail","fails":["secret-inside"]}', 1], ["3", '{"result":"skipped"}', 3], ["2", "{}", 1], ["124", "{}", 1]];
    for (const [rc, line, want] of cases) {
      const r = run({ SANDBOX_PROBE_ROOT: root, SANDBOX_PROBE_SOCKET: sock, FAKE_RC: rc, FAKE_LINE: line });
      assert.equal(r.status, want, `cli ${rc}`);
      assert.match(r.stdout, new RegExp(`^sandbox-probe: ${line.replace(/[[\]{}]/g, "\\$&")}$`, "m"));
      assert.ok(!r.stdout.includes("noise"), "only the JSON line is printed");
    }
  });
});
