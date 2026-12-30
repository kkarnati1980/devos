import fsp from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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
  // A repository inside node_modules is refused too, and no entry for it stays staged. (The race after the walk is the next test.)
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

  // Codex PR523-r2: a directory whose name is not UTF-8 reads as the name of a link beside it; the walk stays inside.
  const odd = await host.open({ moduleId: "odd", agent: "b", base });
  const bytes = Buffer.concat([Buffer.from(`${odd.path}/`), Buffer.from([0xff])]);
  mkdirSync(bytes);
  writeFileSync(Buffer.concat([bytes, Buffer.from("/f")]), "f\n");
  symlinkSync(sub, join(odd.path, "\ufffd"));
  assert.equal((await host.commit("odd", { agent: "b", message: "odd" })).changed, true);
  await host.release("odd", "b");
  // An ignored node_modules does not hide another one whose parent's name only decodes to the same text.
  const twin = await host.open({ moduleId: "twin", agent: "b", base });
  writeFileSync(join(twin.path, ".gitignore"), "/\ufffd/node_modules/\n");
  mkdirSync(join(twin.path, "\ufffd", "node_modules", "dep", ".git"), { recursive: true });
  assert.equal((await host.commit("twin", { agent: "b", message: "ignored" })).changed, true);
  const unignored = Buffer.concat([Buffer.from(`${twin.path}/`), Buffer.from([0xff]), Buffer.from("/node_modules/dep/.git")]);
  mkdirSync(unignored, { recursive: true });
  writeFileSync(Buffer.concat([unignored, Buffer.from("/../f")]), "f\n");
  await assert.rejects(host.commit("twin", { agent: "b", message: "x" }), { code: "unsupported" });
  await host.release("twin", "b");

  // Codex PR554-r2: git status omits a repository made inside a tracked directory whose files are unchanged. Cleanup applies the
  // same nested-repository check as commit, so that checkout is kept with the repository's commits and not removed as clean.
  const inner = await host.open({ moduleId: "inner", agent: "b", base });
  mkdirSync(join(inner.path, "tracked"));
  writeFileSync(join(inner.path, "tracked", "a"), "a\n");
  await host.commit("inner", { agent: "b", message: "tracked dir" });
  git(join(inner.path, "tracked"), "init", "--quiet");
  git(join(inner.path, "tracked"), "-c", "user.email=a@b", "-c", "user.name=a", "commit", "--quiet", "--allow-empty", "-m", "inner work");
  await host.release("inner", "b");
  const kept = await host.cleanup();
  assert.ok(kept.kept.includes("worktrees/inner"));
  assert.equal(existsSync(join(inner.path, "tracked", ".git")), true);

  await host.release("nest", "b");
  await host.release("withdeps", "b");
  assert.deepEqual((await host.cleanup()).kept, ["worktrees/evil", "worktrees/inner", "worktrees/late", "worktrees/nest", "worktrees/twin"]);
  assert.equal(existsSync(marker), false);
});

test("AT15 (rule 29a): host objects of one process share who holds a checkout, a released one is opened again with its work, and the host's hooks run nothing", async () => {
  const { dir, repoDir, root, base, host } = setup();
  const marker = join(dir, "ran");
  writeFileSync(join(repoDir, ".git", "hooks", "post-checkout"), `#!/bin/sh\ntouch ${marker}\n`, { mode: 0o755 });
  writeFileSync(join(repoDir, ".git", "hooks", "pre-commit"), `#!/bin/sh\ntouch ${marker}\nexit 1\n`, { mode: 0o755 });
  const first = await host.open({ moduleId: "m1", agent: "b", base });
  writeFileSync(join(first.path, "w.txt"), "kept\n");

  // Codex PR523-r3: while the first host holds the checkout, no other host object of this process gets it, commits to it
  // or removes it, also when it names the root through a link.
  symlinkSync(root, join(dir, "alias"));
  const second = createWorktreeHost({ repoDir, root });
  for (const other of [second, createWorktreeHost({ repoDir, root: join(dir, "alias") })]) {
    await assert.rejects(other.open({ moduleId: "m1", agent: "b", base }), { code: "busy" });
    await assert.rejects(other.open({ moduleId: "m1", agent: "c", base }), { code: "worktree_has_writer" });
    await assert.rejects(other.commit("m1", { agent: "c", message: "w" }), { code: "not_open" });
    await assert.rejects(other.release("m1", "c"), { code: "not_holder" });
    assert.deepEqual(await other.cleanup(), { removed: [], kept: ["worktrees/m1"] });
  }
  assert.equal(git(repoDir, "rev-parse", "build/m1"), base);
  // Two hosts that open one free checkout at the same moment: exactly one gets it.
  const race = await Promise.allSettled([host, second].map((h) => h.open({ moduleId: "race", agent: "b", base })));
  assert.deepEqual(race.map((r) => r.status).sort(), ["fulfilled", "rejected"]);
  assert.equal(race.find((r) => r.status === "rejected").reason.code, "busy");

  // Released, it is opened again with its uncommitted work.
  await host.release("m1", "b");
  const taken = await second.open({ moduleId: "m1", agent: "b", base });
  assert.equal(taken.reused, true);
  assert.equal(readFileSync(join(taken.path, "w.txt"), "utf8"), "kept\n");
  assert.equal((await second.commit("m1", { agent: "b", message: "w" })).changed, true);

  mkdirSync(join(root, "worktrees", "m2"));
  await assert.rejects(second.open({ moduleId: "m2", agent: "b", base }), { code: "exists" });
  assert.equal(second.registry().entries["worktrees/m2"], undefined);

  // A checkout this process did not make is refused, recorded or not, and nothing in it changes (takeover is c1-b).
  const crash = `
    import { writeFileSync } from "node:fs";
    const { createWorktreeHost } = await import(process.argv[1]);
    const [, , repoDir, root, base] = process.argv;
    const { path } = await createWorktreeHost({ repoDir, root }).open({ moduleId: "crashed", agent: "b", base });
    writeFileSync(path + "/half.txt", "half\\n");
    process.kill(process.pid, "SIGKILL");`;
  const died = spawnSync(process.execPath, ["--input-type=module", "-e", crash, new URL("../dist/host.js", import.meta.url).href, repoDir, root, base]);
  assert.equal(died.signal, "SIGKILL", String(died.stderr));
  await assert.rejects(second.open({ moduleId: "crashed", agent: "b", base }), { code: "exists" });
  assert.equal(second.registry().entries["worktrees/crashed"], undefined);
  assert.equal((await second.cleanup()).removed.length, 0);
  assert.equal(readFileSync(join(root, "worktrees", "crashed", "half.txt"), "utf8"), "half\n");
  assert.equal(existsSync(marker), false);
});

test("AT15 (Codex PR523-r1): the same agent cannot open a held checkout twice, and a non-owner cannot commit a lockfile or root manifest", async () => {
  const { repoDir, host, base, root } = setup();
  const one = await host.open({ moduleId: "m1", agent: "builder-1", base });
  await assert.rejects(host.open({ moduleId: "m1", agent: "builder-1", base }), { code: "busy" });
  // The first run's claim is still its own: a refused second open changed nothing.
  assert.equal(host.registry().entries["worktrees/m1"].writer, "builder-1");
  writeFileSync(join(one.path, "pnpm-lock.yaml"), "x\n");
  writeFileSync(join(one.path, "b.txt"), "two\n");
  await assert.rejects(host.commit("m1", { agent: "builder-1", message: "lock" }), { code: "refused" });
  assert.equal(git(repoDir, "rev-parse", "build/m1"), base); // nothing committed
  assert.equal(git(one.path, "diff", "--cached", "--name-only"), ""); // nothing left staged
  // Ordinary names outside rule 4b's character set are not integration files (Opus pre-review).
  const { rmSync: rm } = await import("node:fs");
  rm(join(one.path, "pnpm-lock.yaml"));
  mkdirSync(join(one.path, "app", "[id]"), { recursive: true });
  writeFileSync(join(one.path, "app", "[id]", "page tsx.md"), "p\n");
  writeFileSync(join(one.path, "Package.JSON."), "{}\n"); // a look-alike root manifest
  await assert.rejects(host.commit("m1", { agent: "builder-1", message: "lookalike" }), { code: "refused" });
  rm(join(one.path, "Package.JSON."));
  assert.equal((await host.commit("m1", { agent: "builder-1", message: "route" })).changed, true);
  // The integration owner may commit it.
  const owner = createWorktreeHost({ repoDir, root: join(root, "..", "root-owner"), integrationOwner: "release" });
  mkdirSync(join(root, "..", "root-owner"), { recursive: true });
  const o = await owner.open({ moduleId: "m9", agent: "release", base });
  writeFileSync(join(o.path, "package.json"), "{}\n");
  assert.equal((await owner.commit("m9", { agent: "release", message: "manifest" })).changed, true);
});

test("AT24 (Codex PR523-r1): a commit whose signal is aborted, before or while it waits, stages and commits nothing", async () => {
  const { repoDir, host, base } = setup();
  const one = await host.open({ moduleId: "m1", agent: "b", base });
  writeFileSync(join(one.path, "b.txt"), "two\n");
  const stop = new AbortController();
  stop.abort();
  await assert.rejects(host.commit("m1", { agent: "b", message: "x", signal: stop.signal }), { code: "cancelled" });
  assert.equal(git(repoDir, "rev-parse", "build/m1"), base);
  assert.equal(git(one.path, "diff", "--cached", "--name-only"), "");
  await assert.rejects(host.open({ moduleId: "m2", agent: "b", base, signal: stop.signal }), { code: "cancelled" });
  assert.equal(host.registry().entries["worktrees/m2"], undefined);
});

test("AT24 (Codex PR555-r1): a stop that lands while the checkout is verified just before `git commit` leaves no commit and nothing staged", async () => {
  const { dir, repoDir, root, base } = setup();
  const spy = gitThat(dir, "true");
  const host = createWorktreeHost({ repoDir, root, git: spy.git });
  const one = await host.open({ moduleId: "m1", agent: "b", base });
  writeFileSync(join(one.path, "b.txt"), "two\n");
  const stop = new AbortController();
  // The first look at the checkout's .git file after the staged files were read is the verification before `git commit`: abort there.
  const real = fsp.lstat;
  fsp.lstat = (path, ...rest) => {
    if (!stop.signal.aborted && String(path) === join(one.path, ".git") && spy.calls().some((c) => c.includes(" diff --cached "))) stop.abort();
    return real(path, ...rest);
  };
  syncBuiltinESMExports();
  try {
    await assert.rejects(host.commit("m1", { agent: "b", message: "x", signal: stop.signal }), { code: "cancelled" });
  } finally {
    fsp.lstat = real;
    syncBuiltinESMExports();
  }
  assert.equal(git(repoDir, "rev-parse", "build/m1"), base);
  assert.equal(git(one.path, "diff", "--cached", "--name-only"), "");
  assert.equal(spy.calls().some((c) => c.includes(" commit --quiet")), false, "git commit was never spawned");
});

test("AT15 (Codex PR523-r3): only a named agent that holds the checkout can commit; a missing or malformed one never matches a free checkout", async () => {
  const { repoDir, host, base } = setup();
  const one = await host.open({ moduleId: "m1", agent: "b", base });
  writeFileSync(join(one.path, "b.txt"), "two\n");
  const nobody = [null, undefined, "", 0, false, {}, ["b"], { toString: () => "b" }];
  const refusedFor = async (moduleId) => {
    for (const agent of nobody) await assert.rejects(host.commit(moduleId, { agent, message: "x" }), { code: "not_open" });
    await assert.rejects(host.commit(moduleId, { message: "x" }), { code: "not_open" });
  };
  await refusedFor("m1"); // held
  await host.release("m1", "b");
  await refusedFor("m1"); // released: no writer
  await refusedFor("never"); // not registered
  for (const agent of nobody) {
    await assert.rejects(host.open({ moduleId: "m1", agent, base }), { code: "bad_input" });
    await assert.rejects(host.release("m1", agent), { code: "bad_input" });
    await assert.rejects(host.addReader("m1", agent), { code: "bad_input" });
  }
  assert.equal(git(repoDir, "rev-parse", "build/m1"), base);
  assert.equal(git(one.path, "diff", "--cached", "--name-only"), "");
});

test("AT10 (Codex PR523-r3): hostile values at the host's entry points give the typed error and run no caller code", async () => {
  const { host, base, repoDir, root } = setup();
  let ran = 0;
  const boom = { toString() { ran++; throw new Error("native"); }, [Symbol.toPrimitive]() { ran++; throw new Error("native"); } };
  const trap = new Proxy({}, { get() { ran++; throw new Error("native"); }, getPrototypeOf() { ran++; throw new Error("native"); } });
  const getter = { get agent() { ran++; throw new Error("native"); } };
  for (const h of [Symbol("h"), boom, trap, getter, null, undefined, 7]) {
    assert.throws(() => createWorktreeHost(h), { code: "bad_input" });
    for (const field of ["repoDir", "root", "git", "timeoutMs", "integrationOwner"]) {
      if (h !== undefined && !(field === "timeoutMs" && h === 7)) assert.throws(() => createWorktreeHost({ repoDir, root, [field]: h }), { code: "bad_input" }, field);
    }
    await assert.rejects(host.open(h), { code: "bad_input" });
    await assert.rejects(host.open({ moduleId: h, agent: "b", base }), { code: "bad_input" });
    await assert.rejects(host.open({ moduleId: "m1", agent: "b", base: h }), { code: "bad_input" });
    if (h !== undefined) await assert.rejects(host.open({ moduleId: "m1", agent: "b", base, signal: h }), { code: "bad_input" });
    // `boom` is a plain object without an agent, so it is read and then holds nothing.
    await assert.rejects(host.commit("m1", h), { code: h === boom ? "not_open" : "bad_input" });
    await assert.rejects(host.commit(h, { agent: "b", message: "x" }), { code: "bad_input" });
    await assert.rejects(host.release(h, "b"), { code: "bad_input" });
    await assert.rejects(host.release("m1", h, 1), { code: "bad_input" }); // Pre-review: a token never makes an unchecked agent into text
    await assert.rejects(host.addReader(h, "b"), { code: "bad_input" });
  }
  assert.equal(ran, 0);
  const absent = createWorktreeHost({ repoDir, root: join(root, "absent") });
  assert.deepEqual(Object.keys(absent.registry().entries), []);
  await assert.rejects(absent.open({ moduleId: "m1", agent: "b", base }), { code: "bad_input" });
});

test("AT16: a directory a run left read-only does not lose the checkout's record when cleanup runs", async () => {
  const { repoDir, host, base } = setup();
  const one = await host.open({ moduleId: "m1", agent: "builder-1", base });
  mkdirSync(join(one.path, "work"));
  writeFileSync(join(one.path, "work", "x"), "x");
  chmodSync(join(one.path, "work"), 0o000);
  await host.release("m1", "builder-1");
  const end = await host.cleanup();
  assert.deepEqual(end.kept, ["worktrees/m1"], "the work is kept");
  assert.match(git(repoDir, "worktree", "list"), /m1/, "the record is still there");
  assert.equal((await host.open({ moduleId: "m1", agent: "builder-2", base })).reused, true);
});

// A git that misbehaves at one step. `script` is shell run before the real git; $last is the last argument.
function gitThat(dir, script) {
  const log = join(dir, "git.log");
  const wrapper = join(dir, `git-${Math.random().toString(36).slice(2)}.sh`);
  const real = execFileSync("which", ["git"]).toString().trim();
  writeFileSync(wrapper, `#!/bin/sh\necho "$*" >> ${log}\nfor a in "$@"; do last="$a"; done\n${script}\nexec ${real} "$@"\n`);
  chmodSync(wrapper, 0o755);
  return { git: wrapper, calls: () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []) };
}

test("AT17 (Codex PR536-r3): after a removal that deleted the .git file and failed, no git command runs in the checkout and the checkout is refused, never opened half-removed", async () => {
  const { dir, repoDir, root, base } = setup();
  const bad = gitThat(dir, `case " $* " in *" worktree remove "*) rm -f "$last/.git" "$last/a.txt"; exit 1;; esac`);
  const host = createWorktreeHost({ repoDir, root, git: bad.git });
  const one = await host.open({ moduleId: "m1", agent: "b", base });
  await host.release("m1", "b");
  assert.deepEqual((await host.cleanup()).kept, ["worktrees/m1"]);
  const calls = bad.calls();
  const removal = calls.findIndex((c) => c.includes(" worktree remove "));
  assert.ok(removal > 0);
  assert.deepEqual(calls.slice(removal + 1).filter((c) => c.includes("--work-tree=")), [], "nothing ran in the unverified checkout");
  await assert.rejects(host.addReader("m1", "reviewer"), { code: "exists" }); // a half-removed checkout is not there to be read
  for (const h of [host, createWorktreeHost({ repoDir, root })]) await assert.rejects(h.open({ moduleId: "m1", agent: "b", base }), { code: "exists" });
  assert.equal(existsSync(one.path), true, "what is left stays for the owner to see");
});

test("AT17 (Codex PR554-r2): a repository made after the walk, as `add` runs, is refused from the index and does not stay staged", async () => {
  const { dir, repoDir, root, base } = setup();
  const bad = gitThat(dir, `case " $* " in *" add --all "*) git init -q dep; git -C dep -c user.name=t -c user.email=t@e commit -q --allow-empty -m s;; esac`);
  const host = createWorktreeHost({ repoDir, root, git: bad.git });
  const one = await host.open({ moduleId: "race", agent: "b", base });
  writeFileSync(join(one.path, "changed.txt"), "c\n");
  const before = git(one.path, "rev-parse", "HEAD");
  await assert.rejects(host.commit("race", { agent: "b", message: "x" }), { code: "unsupported" });
  assert.equal(git(one.path, "ls-files", "--stage", "dep"), "");
  assert.equal(git(one.path, "rev-parse", "HEAD"), before);
});

test("AT17: a checkout whose .git file changes after its status was read is verified again, so its removal never starts", async () => {
  const { dir, repoDir, root, base } = setup();
  const bad = gitThat(dir, `case " $* " in *" status "*) echo "gitdir: /elsewhere" > ${join(root, "worktrees", "m1", ".git")};; esac`);
  const host = createWorktreeHost({ repoDir, root, git: bad.git });
  const one = await host.open({ moduleId: "m1", agent: "b", base });
  await host.release("m1", "b");
  assert.deepEqual((await host.cleanup()).kept, ["worktrees/m1"]);
  assert.equal(bad.calls().some((c) => c.includes(" worktree remove ")), false);
  // Codex PR554-r3: after the status that was tampered with, no other git command runs in the checkout (the walk's `ls-files` included).
  const inside = bad.calls().filter((c) => c.includes("--work-tree="));
  assert.ok(inside[inside.length - 1].includes(" status "), "the last git command in the checkout is the status");
  await assert.rejects(host.open({ moduleId: "m1", agent: "b", base }), { code: "tampered" });
  assert.equal(existsSync(join(one.path, "a.txt")), true);
});

test("AT15: a creation is complete only once the new checkout is verified; a failed one is never opened half-made", async () => {
  // Fails after it wrote files · says it succeeded but left a changed .git file.
  for (const after of [`rm -f "$at/a.txt"; exit 1`, `echo x > "$at/.git"; exit 0`]) {
    const { dir, repoDir, root, base } = setup();
    const at = join(root, "worktrees", "m1");
    const bad = gitThat(dir, `case " $* " in *" worktree add "*) git "$@"; at=${at}; ${after};; esac`);
    const host = createWorktreeHost({ repoDir, root, git: bad.git });
    await assert.rejects(host.open({ moduleId: "m1", agent: "b", base }), (e) => ["git_failed", "tampered"].includes(e.code));
    assert.equal(host.registry().entries["worktrees/m1"], undefined, "nothing is claimed");
    for (const h of [host, createWorktreeHost({ repoDir, root })]) await assert.rejects(h.open({ moduleId: "m1", agent: "b", base }), { code: "exists" });
    // Codex PR554-r1: a reader is refused the same way, not told the checkout was never opened.
    await assert.rejects(host.addReader("m1", "r"), { code: "exists" });
    assert.equal(existsSync(at), true, "what was made stays for the owner to see");
  }
});

test("AT15 (Codex PR554-r1): addReader answers from the disk: exists for a checkout this process did not make, not_open when a failed creation left nothing", async () => {
  const { dir, repoDir, root, base } = setup();
  const host = createWorktreeHost({ repoDir, root });
  await assert.rejects(host.addReader("m9", "r"), { code: "not_open" });
  await assert.rejects(host.open({ moduleId: "m9", agent: "b", base: "0".repeat(40) }), { code: "git_failed" });
  await assert.rejects(host.addReader("m9", "r"), { code: "not_open" }, "git refused and nothing is at the path");
  mkdirSync(join(root, "worktrees", "m2"), { recursive: true });
  await assert.rejects(host.addReader("m2", "r"), { code: "exists" }, "a directory this process did not make");
});

test("AT16: a removal cut off by the time limit after it deleted a file is kept, and never opened or committed as deletions", async () => {
  const { dir, repoDir, root, base } = setup();
  const bad = gitThat(dir, `case " $* " in *" worktree remove "*) rm -f "$last/a.txt"; exec sleep 30;; esac`);
  const host = createWorktreeHost({ repoDir, root, git: bad.git, timeoutMs: 1500 });
  const one = await host.open({ moduleId: "m1", agent: "b", base });
  await host.release("m1", "b");
  assert.deepEqual(await host.cleanup(), { removed: [], kept: ["worktrees/m1"] });
  await assert.rejects(host.open({ moduleId: "m1", agent: "b", base }), { code: "exists" });
  await assert.rejects(host.commit("m1", { agent: "b", message: "x" }), { code: "not_open" });
  assert.equal(git(repoDir, "rev-parse", "build/m1"), base);
  assert.equal(existsSync(one.path), true);
});

test("AT15 (pre-review p1): an unstage that fails never replaces the reason a commit was refused", async () => {
  const { dir, repoDir, root, base } = setup();
  const bad = gitThat(dir, `case " $* " in *" reset "*) exit 1;; esac`);
  const host = createWorktreeHost({ repoDir, root, git: bad.git });
  const one = await host.open({ moduleId: "m1", agent: "b", base });
  writeFileSync(join(one.path, "pnpm-lock.yaml"), "x\n");
  await assert.rejects(host.commit("m1", { agent: "b", message: "x" }), { code: "refused" });
  await assert.rejects(host.commit("m1", { agent: "b", message: "x" }), { code: "refused" }); // what stayed staged is checked again
  assert.equal(git(repoDir, "rev-parse", "build/m1"), base);
  const late = await host.open({ moduleId: "late", agent: "b", base });
  const dep = join(late.path, "node_modules", "dep");
  mkdirSync(dep, { recursive: true });
  git(dep, "init", "--quiet");
  git(dep, "commit", "--quiet", "--allow-empty", "-m", "s");
  await assert.rejects(host.commit("late", { agent: "b", message: "x" }), { code: "unsupported" });
});

test("AT16 (Codex PR538-r3): an agent has one claim on a checkout, and a release ends only the claim it was given", async () => {
  const { host, base } = setup();
  const state = () => host.registry().entries["worktrees/m1"];
  const writer = await host.open({ moduleId: "m1", agent: "b", base });
  const reader = await host.addReader("m1", "r");
  await assert.rejects(host.addReader("m1", "r"), { code: "busy" }); // it would share the first one's release
  await host.release("m1", "b", writer.claim);
  await assert.rejects(host.release("m1", "b", writer.claim), { code: "not_open" }); // PR538-r4: a repeated token release of an ended claim, with no other claim held
  await assert.rejects(host.open({ moduleId: "m1", agent: "r", base }), { code: "busy" });
  assert.deepEqual((await host.cleanup()).kept, ["worktrees/m1"], "still read");
  await host.release("m1", "r", reader);

  // The same agent comes back, in the other role and in the same one: a late release of an ended claim does not end the new one.
  const second = await host.open({ moduleId: "m1", agent: "r", base });
  await assert.rejects(host.release("m1", "r", reader), { code: "not_open" });
  assert.equal(state().writer, "r");
  await assert.rejects(host.open({ moduleId: "m1", agent: "b", base }), { code: "worktree_has_writer" });
  await host.release("m1", "r", second.claim);
  const third = await host.open({ moduleId: "m1", agent: "r", base });
  for (const wrong of [second.claim, null, String(third.claim), {}]) await assert.rejects(host.release("m1", "r", wrong), { code: "not_open" });
  assert.equal(state().writer, "r");
  await host.release("m1", "r"); // without a token: the one claim the agent holds
  await assert.rejects(host.release("m1", "r"), { code: "not_holder" });
  const again = await host.addReader("m1", "r");
  await assert.rejects(host.release("m1", "r", third.claim), { code: "not_open" });
  assert.deepEqual((await host.cleanup()).kept, ["worktrees/m1"], "the reader's claim is intact");
  await host.release("m1", "r", again);
  assert.deepEqual((await host.cleanup()).removed, ["worktrees/m1"]);
});

test("AT15: an open that fails after its checkout was made whole does not lose it: the same process opens it again", async () => {
  const { dir, repoDir, root, base } = setup();
  const once = join(dir, "once");
  const bad = gitThat(dir, `case " $* " in *" rev-parse --verify "*) [ -e ${once} ] || { touch ${once}; exit 1; };; esac`);
  const host = createWorktreeHost({ repoDir, root, git: bad.git });
  await assert.rejects(host.open({ moduleId: "m1", agent: "b", base }), { code: "git_failed" });
  assert.equal(host.registry().entries["worktrees/m1"].writer, null, "nothing stays held");
  assert.equal((await host.open({ moduleId: "m1", agent: "c", base })).headSha, base);
});

test("AT15 (Codex PR538-r2): one agent id is never both reader and writer of a checkout, so a release cannot free the writer's claim", async () => {
  const { host, base } = setup();
  await host.open({ moduleId: "m1", agent: "builder-1", base });
  await assert.rejects(host.addReader("m1", "builder-1"), { code: "busy" });
  await host.addReader("m1", "reviewer-1");
  await host.release("m1", "reviewer-1");
  await assert.rejects(host.open({ moduleId: "m1", agent: "builder-2", base }), { code: "worktree_has_writer" });
  await host.release("m1", "builder-1");
  await host.addReader("m1", "reviewer-1");
  await assert.rejects(host.open({ moduleId: "m1", agent: "reviewer-1", base }), { code: "busy" });
});

test("AT17 (rule 28d): a checkout over the entry bound, or whose waiting paths pass the byte budget, is refused by commit and kept by cleanup", async () => {
  const { host, base } = setup();
  const one = await host.open({ moduleId: "wide", agent: "b", base });
  const fill = join(one.path, "fill");
  mkdirSync(fill);
  for (let i = 0; i <= 200_000; i++) writeFileSync(join(fill, `f${i}`), "");
  await assert.rejects(host.commit("wide", { agent: "b", message: "x" }), { code: "unsupported" });
  rmSync(fill, { recursive: true, force: true });
  const long = "d".repeat(240);
  for (let i = 0; i < 70_000; i++) mkdirSync(join(one.path, `${long}${i}`)); // the writer is still held: the walk itself must refuse (PR557-r1)
  await assert.rejects(host.commit("wide", { agent: "b", message: "x" }), { code: "unsupported" });
  await host.release("wide", "b");
  assert.deepEqual((await host.cleanup()).removed, [], "kept: the path budget is passed");
});

test("AT17 (PR557-r2): git never lists a tree before the walk's limits hold: many ignored files, in node_modules or not", async () => {
  const { host, base } = setup();
  const one = await host.open({ moduleId: "logs", agent: "b", base });
  writeFileSync(join(one.path, ".gitignore"), "*.log\n");
  await host.commit("logs", { agent: "b", message: "ignore" });
  const pad = "n".repeat(200);
  mkdirSync(join(one.path, "node_modules", "x"), { recursive: true }); // not ignored as a whole: it is walked
  writeFileSync(join(one.path, "node_modules", "x", "k"), "k");
  mkdirSync(join(one.path, "logs"));
  // 90,000 ignored files with long names: under the entry limit, but git's list of them would pass its output limit.
  for (let i = 0; i < 90_000; i++) writeFileSync(join(one.path, "node_modules", "x", `${pad}${i}.log`), "");
  writeFileSync(join(one.path, "a.txt"), "a");
  assert.equal((await host.commit("logs", { agent: "b", message: "a" })).changed, true);
  for (let i = 0; i <= 200_000; i++) writeFileSync(join(one.path, "logs", `f${i}.log`), "");
  await assert.rejects(host.commit("logs", { agent: "b", message: "x" }), { code: "unsupported" });
});

test("AT17 (PR557-r2): a wholly ignored node_modules is skipped, and a partly ignored one is walked for nested repositories", async () => {
  const { host, base } = setup();
  const one = await host.open({ moduleId: "deps2", agent: "b", base });
  writeFileSync(join(one.path, ".gitignore"), "/node_modules/\n");
  await host.commit("deps2", { agent: "b", message: "ignore" });
  mkdirSync(join(one.path, "node_modules", "pkg", ".git"), { recursive: true });
  writeFileSync(join(one.path, "a.txt"), "a");
  assert.equal((await host.commit("deps2", { agent: "b", message: "a" })).changed, true);
  mkdirSync(join(one.path, "sub", "node_modules", "x", ".git"), { recursive: true }); // the rule is root-only: this one is walked
  await assert.rejects(host.commit("deps2", { agent: "b", message: "b" }), { code: "unsupported" });
});

test("AT17 (PR557-r2): more than 1,000 node_modules directories to ask git about, in one round or over several, is refused", async () => {
  const { host, base } = setup();
  const one = await host.open({ moduleId: "many", agent: "b", base });
  for (let i = 0; i < 1001; i++) mkdirSync(join(one.path, `d${i}`, "node_modules"), { recursive: true });
  await assert.rejects(host.commit("many", { agent: "b", message: "x" }), { code: "unsupported" });
  rmSync(join(one.path, "d0"), { recursive: true, force: true });
  for (let i = 1; i < 1001; i++) rmSync(join(one.path, `d${i}`), { recursive: true, force: true });
  for (let i = 0; i < 600; i++) mkdirSync(join(one.path, `e${i}`, "node_modules", "p", "node_modules"), { recursive: true }); // 600 in round 1, 600 more in round 2
  await assert.rejects(host.commit("many", { agent: "b", message: "x" }), { code: "unsupported" });
});
