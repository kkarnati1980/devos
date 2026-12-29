import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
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

  await host.release("nest", "b");
  await host.release("withdeps", "b");
  assert.deepEqual((await host.cleanup()).kept, ["worktrees/evil", "worktrees/late", "worktrees/nest", "worktrees/twin"]);
  assert.equal(existsSync(marker), false);
});

test("AT18: a later process takes over only a recorded checkout, and settings and hooks of the host run nothing", async () => {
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
    assert.deepEqual(await other.cleanup(), { removed: [], kept: ["worktrees/m1"], keptCopies: [] });
  }
  assert.equal(git(repoDir, "rev-parse", "build/m1"), base);
  // Two hosts that open one free checkout at the same moment: exactly one gets it.
  const race = await Promise.allSettled([host, second].map((h) => h.open({ moduleId: "race", agent: "b", base })));
  assert.deepEqual(race.map((r) => r.status).sort(), ["fulfilled", "rejected"]);
  assert.equal(race.find((r) => r.status === "rejected").reason.code, "busy");

  // Released, it is taken over with its uncommitted work.
  await host.release("m1", "b");
  const taken = await second.open({ moduleId: "m1", agent: "b", base });
  assert.equal(taken.reused, true);
  assert.equal(readFileSync(join(taken.path, "w.txt"), "utf8"), "kept\n");
  assert.equal((await second.commit("m1", { agent: "b", message: "w" })).changed, true);

  // A process that was killed while it held a checkout leaves no claim behind: the next one takes over its work.
  const crash = `
    import { writeFileSync } from "node:fs";
    const { createWorktreeHost } = await import(process.argv[1]);
    const [, , repoDir, root, base] = process.argv;
    const { path } = await createWorktreeHost({ repoDir, root }).open({ moduleId: "crashed", agent: "b", base });
    writeFileSync(path + "/half.txt", "half\\n");
    process.kill(process.pid, "SIGKILL");`;
  const died = spawnSync(process.execPath, ["--input-type=module", "-e", crash, new URL("../dist/host.js", import.meta.url).href, repoDir, root, base]);
  assert.equal(died.signal, "SIGKILL", String(died.stderr));
  const resumed = await second.open({ moduleId: "crashed", agent: "b", base });
  assert.equal(resumed.reused, true);
  assert.equal(readFileSync(join(resumed.path, "half.txt"), "utf8"), "half\n");
  assert.equal((await second.commit("crashed", { agent: "b", message: "w" })).changed, true);

  mkdirSync(join(root, "worktrees", "m2"));
  await assert.rejects(second.open({ moduleId: "m2", agent: "b", base }), { code: "exists" });
  assert.equal(second.registry().entries["worktrees/m2"], undefined);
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
    await assert.rejects(host.addReader(h, "b"), { code: "bad_input" });
    await assert.rejects(host.exportCommit(h), { code: "bad_input" });
  }
  assert.equal(ran, 0);
  const absent = createWorktreeHost({ repoDir, root: join(root, "absent") });
  assert.deepEqual(Object.keys(absent.registry().entries), []);
  await assert.rejects(absent.open({ moduleId: "m1", agent: "b", base }), { code: "bad_input" });
});

test("AT18: a checkout whose creation was cut short is made again, never taken over half-filled", async () => {
  const { repoDir, host, base, root } = setup();
  const one = await host.open({ moduleId: "m1", agent: "builder-1", base });
  await host.release("m1", "builder-1");
  rmSync(join(one.path, "a.txt")); // what a killed `worktree add` leaves
  mkdirSync(join(root, ".creating"), { recursive: true });
  writeFileSync(join(root, ".creating", "m1"), "creating\n"); // the host's own mark, written before `worktree add` started
  const again = await createWorktreeHost({ repoDir, root }).open({ moduleId: "m1", agent: "builder-2", base });
  assert.equal(readFileSync(join(again.path, "a.txt"), "utf8"), "one\n");
  assert.equal(existsSync(join(root, ".creating", "m1")), false);
});

test("AT18 (Codex PR536-r2): a lock reading exactly `initializing` is a user's lock, not proof of a cut-short creation: its uncommitted work is kept", async () => {
  const { repoDir, host, base, root } = setup();
  const one = await host.open({ moduleId: "m1", agent: "builder-1", base });
  writeFileSync(join(one.path, "work.txt"), "uncommitted\n");
  await host.release("m1", "builder-1");
  writeFileSync(join(repoDir, ".git", "worktrees", "m1", "locked"), "initializing");
  const again = await createWorktreeHost({ repoDir, root }).open({ moduleId: "m1", agent: "builder-2", base });
  assert.equal(readFileSync(join(again.path, "work.txt"), "utf8"), "uncommitted\n");
  assert.equal(existsSync(join(root, ".creating", "m1")), false, "a finished creation leaves no mark");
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

test("AT18 (Codex PR536-r1): a user's lock reading `initializing dependencies` is not proof of a half-made checkout: its uncommitted work is kept", async () => {
  const { repoDir, host, base, root } = setup();
  const one = await host.open({ moduleId: "m1", agent: "builder-1", base });
  writeFileSync(join(one.path, "work.txt"), "uncommitted\n");
  await host.release("m1", "builder-1");
  writeFileSync(join(repoDir, ".git", "worktrees", "m1", "locked"), "initializing dependencies");
  const again = await createWorktreeHost({ repoDir, root }).open({ moduleId: "m1", agent: "builder-2", base });
  assert.equal(readFileSync(join(again.path, "work.txt"), "utf8"), "uncommitted\n");
});

test("AT18 (pre-review r5): a removal cut short is finished by the next open, never taken over half-empty and committed as deletions", async () => {
  const { repoDir, host, base, root } = setup();
  const one = await host.open({ moduleId: "m1", agent: "builder-1", base });
  await host.release("m1", "builder-1");
  rmSync(join(one.path, "a.txt")); // git deletes the files first and its record last
  mkdirSync(join(root, ".removing"), { recursive: true });
  writeFileSync(join(root, ".removing", "m1"), "removing\n"); // the host's own mark, written before the removal started
  const second = createWorktreeHost({ repoDir, root });
  const again = await second.open({ moduleId: "m1", agent: "builder-2", base });
  assert.equal(readFileSync(join(again.path, "a.txt"), "utf8"), "one\n", "the checkout is made again whole");
  assert.equal(existsSync(join(root, ".removing", "m1")), false);
  const made = await second.commit("m1", { agent: "builder-2", message: "x" });
  assert.equal(made.changed, false, "no deletions are committed");
});

test("AT18 (pre-review r5): a clean cleanup leaves no removal mark behind", async () => {
  const { host, base, root } = setup();
  const one = await host.open({ moduleId: "m1", agent: "builder-1", base });
  await host.release("m1", "builder-1");
  await host.cleanup();
  assert.equal(existsSync(join(root, ".removing", "m1")), false);
});

test("AT18 (pre-review r5): a module whose id ends in `.removing` is not another module's removal mark", async () => {
  const { repoDir, host, base, root } = setup();
  const one = await host.open({ moduleId: "m1", agent: "builder-1", base });
  writeFileSync(join(one.path, "work.txt"), "uncommitted\n");
  await host.release("m1", "builder-1");
  await host.open({ moduleId: "m1.removing", agent: "builder-2", base });
  const again = await createWorktreeHost({ repoDir, root }).open({ moduleId: "m1", agent: "builder-3", base });
  assert.equal(readFileSync(join(again.path, "work.txt"), "utf8"), "uncommitted\n");
});

test("AT18 (pre-review r6): a removal cut off by the time limit keeps its mark even when only an ignored file was deleted, and the next open makes the checkout again", async () => {
  const { dir, repoDir, root, base } = setup();
  writeFileSync(join(repoDir, ".git", "info", "exclude"), "node_modules/\n");
  const wrapper = join(dir, "slow-git.sh");
  const real = execFileSync("which", ["git"]).toString().trim();
  writeFileSync(
    wrapper,
    `#!/bin/sh\ncase " $* " in *" worktree remove "*) for a in "$@"; do last="$a"; done; rm -f "$last/node_modules/p/index.js"; sleep 5;; esac\nexec ${real} "$@"\n`,
  );
  chmodSync(wrapper, 0o755);
  const first = createWorktreeHost({ repoDir, root });
  const one = await first.open({ moduleId: "m1", agent: "builder-1", base });
  mkdirSync(join(one.path, "node_modules", "p"), { recursive: true });
  writeFileSync(join(one.path, "node_modules", "p", "index.js"), "x");
  writeFileSync(join(one.path, "node_modules", "p", "package.json"), "{}");
  await first.release("m1", "builder-1");
  await createWorktreeHost({ repoDir, root, git: wrapper, timeoutMs: 800 }).cleanup();
  assert.equal(existsSync(join(root, ".removing", "m1")), true, "a cut-off removal keeps its mark");
  const again = await createWorktreeHost({ repoDir, root }).open({ moduleId: "m1", agent: "builder-2", base });
  assert.equal(existsSync(join(again.path, "node_modules")), false, "the half-removed checkout is made again, not taken over");
  assert.equal(readFileSync(join(again.path, "a.txt"), "utf8"), "one\n");
});

test("AT18 (pre-review PR536-r2b): a creation git itself refused leaves no mark, so a checkout made by hand later is kept", async () => {
  const { repoDir, host, root } = setup();
  await assert.rejects(host.open({ moduleId: "m1", agent: "builder-1", base: "f".repeat(40) }), { code: "git_failed" });
  assert.equal(existsSync(join(root, ".creating", "m1")), false);
  await host.release("m1", "builder-1").catch(() => undefined);
  const path = join(root, "worktrees", "m1");
  git(repoDir, "worktree", "add", "-b", "build/m1", "--", path);
  writeFileSync(join(path, "hand.txt"), "work\n");
  const again = await createWorktreeHost({ repoDir, root }).open({ moduleId: "m1", agent: "builder-2", base: git(repoDir, "rev-parse", "HEAD") });
  assert.equal(readFileSync(join(again.path, "hand.txt"), "utf8"), "work\n");
});

// Design note, 27 Dec 2026 (I1–I4): a git that misbehaves at one step. `script` is shell run before the real git; $last is the last argument.
function gitThat(dir, script) {
  const log = join(dir, "git.log");
  const wrapper = join(dir, `git-${Math.random().toString(36).slice(2)}.sh`);
  const real = execFileSync("which", ["git"]).toString().trim();
  writeFileSync(wrapper, `#!/bin/sh\necho "$*" >> ${log}\nfor a in "$@"; do last="$a"; done\n${script}\nexec ${real} "$@"\n`);
  chmodSync(wrapper, 0o755);
  return { git: wrapper, calls: () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []) };
}

test("AT17 (Codex PR536-r3): after a removal that deleted the .git file and failed, no git command runs in the checkout and the next open makes it again", async () => {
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
  assert.equal(existsSync(join(root, ".removing", "m1")), true);
  await assert.rejects(host.addReader("m1", "reviewer"), { code: "busy" }); // a half-removed checkout is not there to be read
  const again = await createWorktreeHost({ repoDir, root }).open({ moduleId: "m1", agent: "b", base });
  assert.equal(readFileSync(join(again.path, "a.txt"), "utf8"), "one\n");
  assert.equal(again.path, one.path);
  assert.equal(existsSync(join(root, ".removing", "m1")), false);
});

test("AT17: a checkout whose .git file changes after its status was read is verified again, so its removal never starts", async () => {
  const { dir, repoDir, root, base } = setup();
  const bad = gitThat(dir, `case " $* " in *" status "*) echo "gitdir: /elsewhere" > ${join(root, "worktrees", "m1", ".git")};; esac`);
  const host = createWorktreeHost({ repoDir, root, git: bad.git });
  const one = await host.open({ moduleId: "m1", agent: "b", base });
  await host.release("m1", "b");
  assert.deepEqual((await host.cleanup()).kept, ["worktrees/m1"]);
  assert.equal(bad.calls().some((c) => c.includes(" worktree remove ")), false);
  assert.equal(existsSync(join(root, ".removing", "m1")), false, "a step that may not start leaves no mark");
  assert.equal(existsSync(join(one.path, "a.txt")), true);
});

test("AT18: a creation is complete only once the new checkout is verified; until then its mark stays and the next open makes it again", async () => {
  // Fails after it wrote files · says it succeeded but left a changed .git file.
  for (const after of [`rm -f "$at/a.txt"; exit 1`, `echo x > "$at/.git"; exit 0`]) {
    const { dir, repoDir, root, base } = setup();
    const at = join(root, "worktrees", "m1");
    const bad = gitThat(dir, `case " $* " in *" worktree add "*) git "$@"; at=${at}; ${after};; esac`);
    const host = createWorktreeHost({ repoDir, root, git: bad.git });
    await assert.rejects(host.open({ moduleId: "m1", agent: "b", base }), (e) => ["git_failed", "tampered"].includes(e.code));
    assert.equal(host.registry().entries["worktrees/m1"], undefined, "nothing is claimed");
    assert.equal(existsSync(join(root, ".creating", "m1")), true);
    const again = await createWorktreeHost({ repoDir, root }).open({ moduleId: "m1", agent: "b", base });
    assert.equal(readFileSync(join(again.path, "a.txt"), "utf8"), "one\n");
    assert.equal(existsSync(join(root, ".creating", "m1")), false);
  }
});

test("AT18: a mark that cannot be written starts nothing, and the error names no host path", async () => {
  const { repoDir, root, base, host } = setup();
  writeFileSync(join(root, ".creating"), "a file where the marks belong\n");
  await assert.rejects(host.open({ moduleId: "m1", agent: "b", base }), (e) => e.code === "git_failed" && !e.message.includes(root));
  assert.equal(existsSync(join(root, "worktrees", "m1")), false);
  assert.equal(git(repoDir, "branch", "--list", "build/m1"), "");
});

test("AT15 (pre-review p1): a killed git leaves its locks behind, and the next commit still works; a lock of another process is waited out", async () => {
  const { dir, repoDir, root, base } = setup();
  const admin = join(repoDir, ".git", "worktrees", "m1");
  const refLock = join(repoDir, ".git", "refs", "heads", "build", "m1.lock");
  const once = join(dir, "once");
  const bad = gitThat(dir, `case " $* " in *" add --all "*) if [ ! -e ${once} ]; then touch ${once} ${admin}/index.lock ${admin}/HEAD.lock ${refLock}; exec sleep 30; fi;; esac`);
  const host = createWorktreeHost({ repoDir, root, git: bad.git, timeoutMs: 1500 });
  const one = await host.open({ moduleId: "m1", agent: "b", base });
  writeFileSync(join(one.path, "b.txt"), "two\n");
  await assert.rejects(host.commit("m1", { agent: "b", message: "x" }), { code: "git_failed" });
  assert.equal(existsSync(join(admin, "index.lock")), true, "the killed add left its lock");
  assert.equal((await host.commit("m1", { agent: "b", message: "x" })).changed, true);
  assert.equal(git(repoDir, "show", "build/m1:b.txt"), "two");

  writeFileSync(join(one.path, "c.txt"), "three\n");
  writeFileSync(join(admin, "index.lock"), "");
  await assert.rejects(host.commit("m1", { agent: "b", message: "y" }), { code: "busy" });
  assert.equal(existsSync(join(admin, "index.lock")), true, "a lock that may be in use is not touched");
  utimesSync(join(admin, "index.lock"), new Date(0), new Date(0)); // left by a process that crashed long ago
  assert.equal((await host.commit("m1", { agent: "b", message: "y" })).changed, true);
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

test("AT18 (pre-review p1): a removal stopped by the output limit was cut short, so its mark stays", async () => {
  const { dir, repoDir, root, base } = setup();
  const bad = gitThat(dir, `case " $* " in *" worktree remove "*) exec yes;; esac`);
  const host = createWorktreeHost({ repoDir, root, git: bad.git });
  await host.open({ moduleId: "m1", agent: "b", base });
  await host.release("m1", "b");
  assert.deepEqual((await host.cleanup()).kept, ["worktrees/m1"]);
  assert.equal(existsSync(join(root, ".removing", "m1")), true);
});

test("AT18 (pre-review p1): a confirmed removal leaves no mark of either kind, and a cleared checkout leaves no registry entry", async () => {
  const { dir, repoDir, root, base } = setup();
  const refuse = join(dir, "refuse");
  const bad = gitThat(dir, `case " $* " in *" worktree add "*) [ ! -e ${refuse} ] || exit 1;; esac`);
  const host = createWorktreeHost({ repoDir, root, git: bad.git });
  const mark = join(root, ".creating", "m1");
  await host.open({ moduleId: "m1", agent: "b", base });
  await host.release("m1", "b");
  writeFileSync(mark, "creating\n");
  assert.deepEqual((await host.cleanup()).removed, ["worktrees/m1"]);
  assert.equal(existsSync(mark), false);
  assert.equal(existsSync(join(root, ".removing", "m1")), false);

  await host.open({ moduleId: "m1", agent: "b", base });
  await host.release("m1", "b");
  writeFileSync(mark, "creating\n");
  writeFileSync(refuse, "");
  await assert.rejects(host.open({ moduleId: "m1", agent: "b", base }), { code: "git_failed" });
  assert.equal(host.registry().entries["worktrees/m1"], undefined);
  assert.deepEqual((await host.cleanup()).kept, []);
  rmSync(refuse);
  assert.equal((await host.open({ moduleId: "m1", agent: "b", base })).reused, true);
  assert.equal(host.registry().entries["worktrees/m1"].writer, "b");
});

test("AT18 (Codex PR538-r2): a stale branch lock left by a killed creation is cleared, and a fresh one is refused as busy", async () => {
  const { repoDir, host, base } = setup();
  const lock = join(repoDir, ".git", "refs", "heads", "build");
  mkdirSync(lock, { recursive: true });
  const file = join(lock, "m1.lock");
  writeFileSync(file, "");
  await assert.rejects(host.open({ moduleId: "m1", agent: "builder-1", base }), { code: "busy" });
  const old = new Date(Date.now() - 10 * 60_000);
  utimesSync(file, old, old);
  const opened = await host.open({ moduleId: "m1", agent: "builder-1", base });
  assert.equal(existsSync(file), false);
  assert.equal(opened.branch, "build/m1");

  // The real sequence: `worktree add -b` is killed while it holds the branch lock. Recovery and the lock's age together free the module.
  const killed = setup();
  const left = join(killed.repoDir, ".git", "refs", "heads", "build", "m1.lock");
  const bad = gitThat(killed.dir, `case " $* " in *" worktree add "*) mkdir -p "${join(left, "..")}"; touch "${left}"; exec yes;; esac`);
  await assert.rejects(createWorktreeHost({ ...killed, git: bad.git }).open({ moduleId: "m1", agent: "b", base: killed.base }), { code: "git_failed" });
  await assert.rejects(killed.host.open({ moduleId: "m1", agent: "b", base: killed.base }), { code: "busy" });
  assert.equal(existsSync(left), true, "a young lock is not touched");
  utimesSync(left, old, old);
  assert.equal((await killed.host.open({ moduleId: "m1", agent: "b", base: killed.base })).reused, false);
  assert.equal(existsSync(left), false);
});

test("AT15 (Codex PR538-r3): a killed git command is never proof of whose a lock is: a fresh lock is kept whatever was killed before", async () => {
  // A read-only command, then one that takes the index lock itself. The output limit kills them, so the time limit stays long.
  for (const [victim, own] of [["ls-files", []], ["add --all", ["index.lock"]]]) {
    const { dir, repoDir, root, base } = setup();
    const admin = join(repoDir, ".git", "worktrees", "m1");
    const once = join(dir, "once");
    const bad = gitThat(dir, `case " $* " in *" ${victim} "*) if [ ! -e ${once} ]; then touch ${[once, ...own.map((l) => join(admin, l))].join(" ")}; exec yes; fi;; esac`);
    const host = createWorktreeHost({ repoDir, root, git: bad.git });
    const one = await host.open({ moduleId: "m1", agent: "b", base });
    writeFileSync(join(one.path, "b.txt"), "two\n");
    await assert.rejects(host.commit("m1", { agent: "b", message: "x" }), { code: "git_failed" });
    assert.equal(existsSync(once), true);
    const old = new Date(Date.now() - 10 * 60_000);
    for (const lock of own) utimesSync(join(admin, lock), old, old);
    for (const lock of [join(admin, "index.lock"), join(admin, "HEAD.lock"), join(repoDir, ".git", "refs", "heads", "build", "m1.lock")]) {
      writeFileSync(lock, ""); // another git, working now
      await assert.rejects(host.commit("m1", { agent: "b", message: "x" }), { code: "busy" });
      assert.equal(existsSync(lock), true);
      utimesSync(lock, old, old);
      assert.equal((await host.commit("m1", { agent: "b", message: "x" })).headSha, git(repoDir, "rev-parse", "build/m1"));
      assert.equal(existsSync(lock), false);
    }
    assert.equal(git(repoDir, "show", "build/m1:b.txt"), "two");
  }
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
