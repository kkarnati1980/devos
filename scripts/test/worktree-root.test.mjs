// M3.3-c2-b-2d (docs/modules/M3.3.md, decision 20; AT10): the folder that the Tester's checkouts are made in, and who gets it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";
import { ROOT, prepare } from "../../deploy/worktree-root.mjs";

const read = (f) => readFileSync(new URL(`../../${f}`, import.meta.url), "utf8");
const compose = parse(read("deploy/compose.yaml"), { merge: true });
/** A directory as `lstat` shows it, with what was done to it. */
function fake({ uid, gid = uid, mode = 0o755, dir = true, holds = [] }) {
  const f = { did: [], lstatSync: () => ({ uid, gid, mode: 0o40000 | mode, isDirectory: () => dir }), readdirSync: () => holds };
  f.chmodSync = (p, m) => f.did.push(["chmod", p, m]);
  f.chownSync = (p, u, g) => f.did.push(["chown", p, u, g]);
  return f;
}

test("the folder Docker made is given to user 1000 alone, and one that is ready is left as it is", () => {
  const made = fake({ uid: 0 });
  assert.equal(prepare("/w", 1000, made), "ready");
  assert.deepEqual(made.did, [["chmod", "/w", 0o700], ["chown", "/w", 1000, 1000]], "closed before it is given away");
  const ready = fake({ uid: 1000, mode: 0o700, holds: ["t-1", "acme"] });
  assert.equal(prepare("/w", 1000, ready), "ready");
  assert.deepEqual(ready.did, []);
  const open = fake({ uid: 1000, mode: 0o755, holds: ["t-1"] });
  assert.equal(prepare("/w", 1000, open), "ready");
  assert.deepEqual(open.did, [["chmod", "/w", 0o700]]);
});

test("a folder of root's that holds something, another account's, or no folder is never touched", () => {
  for (const [st, code] of [[{ uid: 0, holds: ["passwd"] }, "not-empty"], [{ uid: 33 }, "another-owner"], [{ uid: 0, dir: false }, "not-a-directory"]]) {
    const f = fake(st);
    assert.equal(prepare("/w", 1000, f), code);
    assert.deepEqual(f.did, []);
  }
});

test("on a real disk: the mode is closed, what it holds stays, a link is not followed, a missing folder is a code", () => {
  const top = mkdtempSync(join(tmpdir(), "wr-"));
  try {
    const me = process.getuid(), dir = join(top, "w");
    mkdirSync(dir); chmodSync(dir, 0o755); writeFileSync(join(dir, "kept"), "x");
    // This user's own folder and group stand in for user 1000's; giving it away needs root and is the fake's part above.
    if (lstatSync(dir).gid === me) {
      assert.equal(prepare(dir, me), "ready");
      assert.equal(lstatSync(dir).mode & 0o7777, 0o700);
    }
    assert.equal(readFileSync(join(dir, "kept"), "utf8"), "x");
    symlinkSync(dir, join(top, "link"));
    assert.equal(prepare(join(top, "link"), me), "not-a-directory");
    assert.equal(prepare(join(top, "none"), me), "failed");
  } finally { rmSync(top, { recursive: true, force: true }); }
});

test("compose: one service makes the folder ready, as root with two capabilities and nothing else, and no deploy waits for it", () => {
  const s = compose.services["worktree-root"];
  assert.deepEqual([s.user, s.cap_drop, s.cap_add, s.read_only, s.security_opt, s.restart], ["0:0", ["ALL"], ["CHOWN", "FOWNER"], true, ["no-new-privileges:true"], "no"]);
  assert.deepEqual([s.command, s.environment, s.ports], [["node", "/app/deploy/worktree-root.mjs"], undefined, undefined]);
  const mount = { type: "bind", source: ROOT, target: ROOT, bind: { create_host_path: true } };
  assert.deepEqual(s.volumes, [mount]);
  assert.equal(JSON.parse(read("scripts/server/sandboxd/catalogue.json")).worktreeRoot, ROOT);
  const others = Object.entries(compose.services).filter(([n]) => n !== "worktree-root");
  assert.deepEqual(others.filter(([, v]) => (v.volumes ?? []).some((m) => m.source === ROOT)).map(([n, v]) => [n, v.volumes.find((m) => m.source === ROOT)]), [["api", mount]]);
  for (const [n, v] of others) assert.equal(v.depends_on?.["worktree-root"], undefined, n);
  assert.match(read("Dockerfile"), /^COPY --chown=root:root deploy\/worktree-root\.mjs \/app\/deploy\/worktree-root\.mjs$/m, "root runs only what no DevOS process can change");
});
