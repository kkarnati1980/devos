// M3.1 c2-b-ii-a-1b-i-u (docs/modules/M3.1.md, decision B, AT16u): the launcher's systemd unit,
// scripts/server/sandboxd/devos-sandboxd.service. Design notes "The directory's owner and mode are systemd's, set once in
// the unit" (Codex PR432-r3) and "The unit makes its own socket directory private at every start" (Codex PR432-r2).
import { test } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const text = readFileSync(path.join(REPO, "scripts/server/sandboxd/devos-sandboxd.service"), "utf8");
const lines = text.split("\n");
const live = lines.filter((l) => l && !l.startsWith("#"));
// Pre-review (low 3): keys systemd reads only in [Service] are checked there, never anywhere in the file.
const at = lines.indexOf("[Service]");
const end = lines.findIndex((l, k) => k > at && /^\[.*\]$/.test(l));
const service = lines.slice(at + 1, end === -1 ? undefined : end).filter((l) => l && !l.startsWith("#"));
const DIR = "/run/devos-sandbox";
const CHECK = `ExecStartPre=/bin/sh -c 'n=$$(/usr/bin/find ${DIR} -mindepth 1 -maxdepth 1 -printf x) && test -z "$$n"'`;

test("c2-b-ii-a-1b-i-u (Codex PR432-r3 (1)): the directory's owner and mode are systemd's, never set by a start command", () => {
  // systemd applies Group= and RuntimeDirectoryMode= to the RuntimeDirectory before every service command.
  assert.ok(at !== -1);
  assert.deepEqual(live.filter((l) => /^(User|Group)=/.test(l)), ["Group=devos-sandbox"]);
  assert.ok(service.includes("Group=devos-sandbox"));
  for (const l of ["RuntimeDirectory=devos-sandbox", "RuntimeDirectoryMode=2750", "RuntimeDirectoryPreserve=no", "UMask=0077"]) assert.ok(service.includes(l), l);
  // No command of the unit changes an owner or a mode (systemd would undo it before the next command anyway).
  assert.ok(!live.some((l) => /^Exec/.test(l) && /\b(chgrp|chown|chmod)\b/.test(l)));
});

test("c2-b-ii-a-1b-i-u (Codex PR432-r2 (1)): every start strips the directory's ACLs and refuses any entry, before the launcher", () => {
  assert.deepEqual(service.filter((l) => l.startsWith("ExecStartPre=")), [`ExecStartPre=/usr/bin/setfacl -b ${DIR}`, CHECK]);
  const exec = live.filter((l) => l.startsWith("ExecStart="));
  assert.equal(exec.length, 1);
  assert.ok(lines.findLastIndex((l) => l.startsWith("ExecStartPre=")) < lines.indexOf(exec[0]));
  // Pre-review (nit 5): systemd re-chowns the directory tree before every command, so no command runs after the start.
  assert.ok(!live.some((l) => /^Exec(StartPost|Reload|Stop|StopPost)=/.test(l)));
});

test("c2-b-ii-a-1b-i-u (Codex PR432-r3 (2)): the emptiness check counts entries, so no name hides one, and fails closed", () => {
  // The command systemd runs: `$$` is a literal `$`, and the directory is a test one.
  const cmd = CHECK.slice("ExecStartPre=/bin/sh -c '".length, -1).replaceAll("$$", "$");
  const tmp = mkdtempSync(path.join(os.tmpdir(), "devos-unit-"));
  const run = (dir) => spawnSync("/bin/sh", ["-c", cmd.replaceAll(DIR, dir)], { encoding: "utf8" }).status;
  try {
    const d = (n) => { const p = path.join(tmp, n); mkdirSync(p); return p; };
    assert.equal(run(d("empty")), 0);
    for (const name of ["\n", "\n\n", "x", ".hidden", "sandbox.sock"]) {
      const p = d(`one-${Buffer.from(name).toString("hex")}`);
      writeFileSync(path.join(p, name), "");
      assert.notEqual(run(p), 0, JSON.stringify(name));
    }
    const deep = d("dir-only");
    mkdirSync(path.join(deep, "\n"));
    assert.notEqual(run(deep), 0);
    // A directory that is not there (find fails) refuses the start.
    assert.notEqual(run(path.join(tmp, "missing")), 0);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("c2-b-ii-a-1 (Codex PR424-r3 (3)): the unit's one-instance lock is in root's own directory, never in /run/lock or the RuntimeDirectory", () => {
  const exec = live.filter((l) => l.startsWith("ExecStart="));
  assert.match(exec[0], /^ExecStart=\/usr\/bin\/flock --nonblock --no-fork --conflict-exit-code 75 \/root\/\.devos\/sandboxd\.lock /);
  assert.ok(!exec[0].includes("/run/"));
  assert.ok(!live.some((l) => l.includes("/run/lock")));
});

// AT16v (c2-b-ii-a-1b-i-v, design note "A start is proved to run the files it installs, and boot runs only the last proved
// build", M3.1 after PR434-r3): the unit runs the build `current` links to, and carries no installer condition.
const CURRENT = "/root/.devos/sandbox/current";
test("AT16v: the launcher runs from the `current` build link, through the one-instance lock, and from nowhere else", () => {
  const exec = service.filter((l) => l.startsWith("ExecStart="));
  assert.deepEqual(exec, [`ExecStart=/usr/bin/flock --nonblock --no-fork --conflict-exit-code 75 /root/.devos/sandboxd.lock ${CURRENT}/node ${CURRENT}/app/dist/sandboxd-main.js`]);
  // No command of the unit names an install file outside `current` (the old flat layout, or a build directory by name).
  for (const l of live.filter((x) => /^Exec/.test(x))) {
    assert.ok(!/\/root\/\.devos\/sandbox\/(node|app|catalogue\.json|builds)\b/.test(l), l);
  }
});

test("AT16v: nothing in the unit can make node keep the link path (the catalogue is read from the build's real path)", () => {
  // `--preserve-symlinks-main` (directly, or through NODE_OPTIONS from the unit's environment) would make the entry point's
  // own URL the `current/...` path, which names no build (hostPaths refuses it).
  assert.ok(!live.some((l) => /preserve-symlinks/.test(l)));
  assert.ok(!live.some((l) => /^(Environment|EnvironmentFile|PassEnvironment|ImportCredential)=/.test(l)));
});

test("AT16v: the unit carries no installer condition or assertion (an operator's own drop-ins are never reset by the installer)", () => {
  assert.deepEqual(live.filter((l) => /^(Condition|Assert)/.test(l)), []);
});
