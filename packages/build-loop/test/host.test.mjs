import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { createWorktreeHost } from "../dist/host.js";

const made = [];
after(() => made.forEach((d) => rmSync(d, { recursive: true, force: true })));

const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd, encoding: "utf8" }).trim();

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "devos-host-"));
  made.push(dir);
  const repoDir = join(dir, "repo");
  const root = join(dir, "root");
  mkdirSync(repoDir);
  mkdirSync(root);
  git(repoDir, "init", "--quiet", "-b", "main");
  writeFileSync(join(repoDir, "a.txt"), "one\n");
  git(repoDir, "add", "-A");
  git(repoDir, "commit", "--quiet", "-m", "base");
  return { dir, repoDir, root, base: git(repoDir, "rev-parse", "HEAD"), host: createWorktreeHost({ repoDir, root }) };
}

test("AT15: each module gets its own checkout and branch at the base, one writer each, and the host commits", async () => {
  const { repoDir, host, base, root } = setup();
  const one = await host.open({ moduleId: "m1", agent: "builder-1", base });
  assert.equal(one.path, join(root, "worktrees", "m1"));
  assert.equal(one.branch, "build/m1");
  assert.equal(one.headSha, base);
  assert.equal(one.reused, false);
  const two = await host.open({ moduleId: "m2", agent: "builder-2", base });
  assert.notEqual(two.path, one.path);
  await assert.rejects(host.open({ moduleId: "m1", agent: "builder-2", base }), { code: "worktree_has_writer" });
  await assert.rejects(host.open({ moduleId: "m3", agent: "builder-1", base: "main" }), { code: "bad_input" });

  await assert.rejects(host.commit("m1", { agent: "builder-2", message: "x" }), { code: "not_open" });
  assert.deepEqual(await host.commit("m1", { agent: "builder-1", message: "nothing" }), { headSha: base, changed: false });
  writeFileSync(join(one.path, "b.txt"), "two\n");
  const done = await host.commit("m1", { agent: "builder-1", message: "add b" });
  assert.equal(done.changed, true);
  assert.equal(git(repoDir, "rev-parse", "build/m1"), done.headSha);
  assert.equal(git(repoDir, "show", "build/m1:b.txt"), "two");
});

test("AT16: cleanup removes only clean, released checkouts; changed, untracked and ignored work is kept", async () => {
  const { repoDir, host, base } = setup();
  const paths = {};
  for (const id of ["clean", "changed", "untracked", "ignored", "deps", "held", "read"]) {
    paths[id] = (await host.open({ moduleId: id, agent: "b", base })).path;
  }
  writeFileSync(join(paths.changed, "a.txt"), "edited\n");
  writeFileSync(join(paths.untracked, "new.txt"), "n\n");
  writeFileSync(join(paths.ignored, ".gitignore"), "*\n"); // hides itself and everything else
  writeFileSync(join(paths.ignored, "work.txt"), "w\n");
  writeFileSync(join(paths.deps, ".gitignore"), "node_modules/\n");
  await host.commit("deps", { agent: "b", message: "ignore rules" });
  mkdirSync(join(paths.deps, "node_modules", "x"), { recursive: true });
  writeFileSync(join(paths.deps, "node_modules", "x", "i.js"), "1\n");
  await host.addReader("read", "reviewer");
  for (const id of ["clean", "changed", "untracked", "ignored", "deps", "read"]) await host.release(id, "b");

  const result = await host.cleanup();
  assert.deepEqual(result.removed, ["worktrees/clean", "worktrees/deps"]);
  assert.deepEqual(result.kept, ["worktrees/changed", "worktrees/held", "worktrees/ignored", "worktrees/read", "worktrees/untracked"]);
  assert.equal(existsSync(paths.clean), false);
  assert.equal(readFileSync(join(paths.ignored, "work.txt"), "utf8"), "w\n");
  assert.equal(host.registry().entries["worktrees/clean"], undefined);

  // A removal that fails leaves no old answer behind: the next cleanup reads the checkout again.
  const locked = await host.open({ moduleId: "locked", agent: "b", base });
  await host.release("locked", "b");
  git(repoDir, "worktree", "lock", locked.path);
  assert.ok((await host.cleanup()).kept.includes("worktrees/locked"));
  git(repoDir, "worktree", "unlock", locked.path);
  writeFileSync(join(locked.path, ".gitignore"), "*\n");
  writeFileSync(join(locked.path, "late.txt"), "l\n");
  assert.ok((await host.cleanup()).kept.includes("worktrees/locked"));
  assert.equal(readFileSync(join(locked.path, "late.txt"), "utf8"), "l\n");

  // The branch survives, so rework continues from it.
  const again = await host.open({ moduleId: "deps", agent: "b", base });
  assert.equal(again.reused, true);
  assert.notEqual(again.headSha, base);
});

test("AT17: nothing written inside a checkout makes the host run a program or look elsewhere", async () => {
  const { dir, host, base } = setup();
  const marker = join(dir, "ran");
  const open = await host.open({ moduleId: "evil", agent: "b", base });
  const fake = join(dir, "fake-git");
  mkdirSync(fake);
  execFileSync("git", ["init", "--quiet", "--bare", fake]);
  writeFileSync(join(fake, "config"), `[core]\n\trepositoryformatversion = 0\n\tbare = false\n\tfsmonitor = touch ${marker}\n`);
  writeFileSync(join(open.path, ".git"), `gitdir: ${fake}\n`);
  await assert.rejects(host.commit("evil", { agent: "b", message: "x" }), { code: "tampered" });
  await host.release("evil", "b");
  const result = await host.cleanup();
  assert.deepEqual(result.kept, ["worktrees/evil"]);
  assert.equal(existsSync(marker), false);

  const nested = await host.open({ moduleId: "nest", agent: "b", base });
  const sub = join(nested.path, "sub");
  mkdirSync(sub);
  git(sub, "init", "--quiet");
  writeFileSync(join(sub, "f"), "f\n");
  git(sub, "add", "-A");
  git(sub, "commit", "--quiet", "-m", "s");
  git(sub, "config", "core.fsmonitor", `touch ${marker}`);
  await assert.rejects(host.commit("nest", { agent: "b", message: "x" }), { code: "unsupported" });
  // A repository the walk skips is still refused from the index, and its entry does not stay staged.
  const late = await host.open({ moduleId: "late", agent: "b", base });
  const dep = join(late.path, "node_modules", "dep");
  mkdirSync(dep, { recursive: true });
  git(dep, "init", "--quiet");
  writeFileSync(join(dep, "f"), "f\n");
  git(dep, "add", "-A");
  git(dep, "commit", "--quiet", "-m", "s");
  await assert.rejects(host.commit("late", { agent: "b", message: "x" }), { code: "unsupported" });
  assert.equal(git(late.path, "ls-files", "--stage", "node_modules"), "");
  await host.release("late", "b");
  // Installed dependencies the checkout ignores are not walked, so a repository among them does not stop a commit.
  const deps = await host.open({ moduleId: "withdeps", agent: "b", base });
  writeFileSync(join(deps.path, ".gitignore"), "node_modules/\n");
  mkdirSync(join(deps.path, "node_modules", "dep", ".git"), { recursive: true });
  assert.equal((await host.commit("withdeps", { agent: "b", message: "deps" })).changed, true);

  await host.release("nest", "b");
  await host.release("withdeps", "b");
  assert.deepEqual((await host.cleanup()).kept, ["worktrees/evil", "worktrees/late", "worktrees/nest"]);
  assert.equal(existsSync(marker), false);
});

test("AT18: a later process takes over only a recorded checkout, and settings and hooks of the host run nothing", async () => {
  const { dir, repoDir, root, base, host } = setup();
  const marker = join(dir, "ran");
  writeFileSync(join(repoDir, ".git", "hooks", "post-checkout"), `#!/bin/sh\ntouch ${marker}\n`, { mode: 0o755 });
  writeFileSync(join(repoDir, ".git", "hooks", "pre-commit"), `#!/bin/sh\ntouch ${marker}\nexit 1\n`, { mode: 0o755 });
  const first = await host.open({ moduleId: "m1", agent: "b", base });
  writeFileSync(join(first.path, "w.txt"), "kept\n");

  const second = createWorktreeHost({ repoDir, root });
  const taken = await second.open({ moduleId: "m1", agent: "b", base });
  assert.equal(taken.reused, true);
  assert.equal(readFileSync(join(taken.path, "w.txt"), "utf8"), "kept\n");
  assert.equal((await second.commit("m1", { agent: "b", message: "w" })).changed, true);

  mkdirSync(join(root, "worktrees", "m2"));
  await assert.rejects(second.open({ moduleId: "m2", agent: "b", base }), { code: "exists" });
  assert.equal(second.registry().entries["worktrees/m2"], undefined);
  assert.equal(existsSync(marker), false);
});

test("AT15: one run per claim, and a commit holds no lockfile or shared manifest unless its writer owns integration", async () => {
  const { repoDir, host, base } = setup();
  const one = await host.open({ moduleId: "m1", agent: "builder-1", base });
  await assert.rejects(host.open({ moduleId: "m1", agent: "builder-1", base }), { code: "busy" });
  for (const file of ["pnpm-lock.yaml", "package.json"]) {
    writeFileSync(join(one.path, file), "x\n");
    await assert.rejects(host.commit("m1", { agent: "builder-1", message: "shared" }), { code: "forbidden_path" });
    assert.equal(git(repoDir, "rev-parse", "build/m1"), base);
    assert.equal(git(one.path, "diff", "--cached", "--name-only"), "", "nothing stays staged");
    rmSync(join(one.path, file));
  }
  const owner = await host.open({ moduleId: "int", agent: "release", base });
  writeFileSync(join(owner.path, "pnpm-lock.yaml"), "x\n");
  assert.equal((await host.commit("int", { agent: "release", message: "lock" })).changed, true);
});

test("AT15: rule 6 goes by name (route folders commit, a moved or nested lockfile does not), and a stale index lock is cleared", async () => {
  const { repoDir, host, base } = setup();
  const one = await host.open({ moduleId: "m1", agent: "builder-1", base });
  mkdirSync(join(one.path, "app", "[slug]"), { recursive: true });
  writeFileSync(join(one.path, "app", "[slug]", "page.tsx"), "x\n");
  writeFileSync(join(git(one.path, "rev-parse", "--absolute-git-dir"), "index.lock"), "");
  const done = await host.commit("m1", { agent: "builder-1", message: "route" });
  assert.equal(done.changed, true);
  assert.equal(await host.hasWork(done.headSha, base), true);
  writeFileSync(join(one.path, "app", "yarn.lock"), "x\n");
  await assert.rejects(host.commit("m1", { agent: "builder-1", message: "nested" }), { code: "forbidden_path" });
  rmSync(join(one.path, "app", "yarn.lock"));
  const owner = await host.open({ moduleId: "int", agent: "release", base });
  writeFileSync(join(owner.path, "pnpm-lock.yaml"), "x\n");
  await host.commit("int", { agent: "release", message: "lock" });
  await host.release("int", "release");
  const later = await host.open({ moduleId: "int", agent: "builder-1", base });
  git(later.path, "mv", "pnpm-lock.yaml", "kept.txt");
  await assert.rejects(host.commit("int", { agent: "builder-1", message: "moved" }), { code: "forbidden_path" });
  assert.throws(() => createWorktreeHost({ repoDir, root: repoDir, integrationOwner: "" }), { code: "bad_input" });
});

test("AT18: a copy holding names that are not UTF-8 and links out of it is removed, and nothing outside is touched", async () => {
  const { host, base, dir } = setup();
  writeFileSync(join(dir, "outside"), "keep\n");
  const copy = await host.exportCommit(base);
  const bytes = (...parts) => Buffer.concat([Buffer.from(`${copy.path}/`), ...parts.map((p) => Buffer.from(p))]);
  writeFileSync(bytes([0xff]), "x\n");
  mkdirSync(bytes("d", [0xfe]));
  writeFileSync(bytes("d", [0xfe], "/f"), "x\n");
  symlinkSync(join(dir, "outside"), join(copy.path, "out"));
  await copy.remove();
  assert.equal(existsSync(copy.path), false);
  assert.equal(readFileSync(join(dir, "outside"), "utf8"), "keep\n");
});
