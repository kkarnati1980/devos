import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { createModuleBuilder } from "../dist/build-module.js";
import { createWorktreeHost } from "../dist/host.js";

const made = [];
after(() => made.forEach((d) => rmSync(d, { recursive: true, force: true })));

const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd, encoding: "utf8" }).trim();

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "devos-build-"));
  made.push(dir);
  const repoDir = join(dir, "repo");
  const root = join(dir, "root");
  mkdirSync(repoDir);
  mkdirSync(root);
  git(repoDir, "init", "--quiet", "-b", "main");
  writeFileSync(join(repoDir, "a.txt"), "one\n");
  git(repoDir, "add", "-A");
  git(repoDir, "commit", "--quiet", "-m", "base");
  return { repoDir, base: git(repoDir, "rev-parse", "HEAD"), host: createWorktreeHost({ repoDir, root }) };
}

const done = { status: "completed", summary: "added the file", openItems: [] };
const writes = (name) => async ({ checkout }) => {
  writeFileSync(join(checkout, name), "built\n");
  return done;
};
const passes = async () => ({ exitCode: 0, output: "" });
const run = (base, extra = {}) => ({ moduleId: "m1", agent: "builder-1", base, testCommand: ["npm", "test"], ...extra });

test("AT22: a module is built and committed, and the handoff names the tested commit", async () => {
  const { repoDir, host, base } = setup();
  let tested;
  const build = createModuleBuilder({
    host,
    runBuilder: writes("new.txt"),
    runTest: async ({ command, checkout }) => {
      tested = { command, checkout, files: readdirSync(checkout).sort() };
      writeFileSync(join(checkout, "from-test.txt"), "not committed\n");
      return { exitCode: 0, output: "ok" };
    },
  });
  const end = await build(run(base));
  assert.equal(end.kind, "built");
  const head = git(repoDir, "rev-parse", "build/m1");
  assert.deepEqual(end.handoff, {
    moduleId: "m1", branch: "build/m1", headSha: head,
    tests: [{ command: "npm test", exitCode: 0 }], summary: "added the file", openItems: [], deadlocked: false,
  });
  assert.deepEqual(tested.command, ["npm", "test"]);
  assert.deepEqual(tested.files, ["a.txt", "new.txt"]);
  assert.equal(existsSync(tested.checkout), false, "the test's copy is removed");
  assert.equal(git(repoDir, "diff", "--name-only", base, head), "new.txt");
  assert.deepEqual((await host.cleanup()).removed, ["worktrees/m1"], "a built checkout is clean");
});

test("AT22: the test sees only the commit, and a later run commits nothing a test wrote", async () => {
  const { repoDir, host, base } = setup();
  const hides = async ({ checkout }) => {
    writeFileSync(join(checkout, ".gitignore"), "secret.txt\n");
    writeFileSync(join(checkout, "secret.txt"), "hidden\n");
    return done;
  };
  const rewrites = async ({ checkout }) => {
    assert.equal(existsSync(join(checkout, "secret.txt")), false, "an ignored file is not tested");
    writeFileSync(join(checkout, "expected.snap"), "rewritten by the test\n");
    writeFileSync(join(checkout, "a.txt"), "rewritten by the test\n");
    return { exitCode: 1, output: "" };
  };
  assert.equal((await createModuleBuilder({ host, runBuilder: hides, runTest: rewrites })(run(base))).reason, "tests_failed");
  assert.equal((await createModuleBuilder({ host, runBuilder: writes("real.txt"), runTest: passes })(run(base))).kind, "built");
  assert.equal(git(repoDir, "diff", "--name-only", base, "build/m1"), ".gitignore\nreal.txt");
});

test("AT23: a run that did not build ends as failed, is never a handoff, and leaves the module free for the next run", async () => {
  const { repoDir, host, base } = setup();
  const attempt = (runBuilder, runTest = passes) => createModuleBuilder({ host, runBuilder, runTest })(run(base));
  const failed = (reason, over = {}) => ({ kind: "failed", reason, errorType: null, headSha: null, tests: [], ...over });

  assert.deepEqual(await attempt(async () => done), failed("no_change"));
  assert.deepEqual(await attempt(async () => ({ status: "failed", errorType: "tool_error" })), failed("builder_failed", { errorType: "tool_error" }));
  assert.deepEqual(await attempt(async () => ({ status: "failed", errorType: "/srv/secret path" })), failed("builder_failed"));
  assert.deepEqual(await attempt(async () => { throw new Error("/srv/host/path"); }), failed("builder_failed"));
  for (const bad of [null, { status: "other" }, { status: "completed", summary: "x".repeat(4001), openItems: [] }]) {
    assert.deepEqual(await attempt(async () => bad), failed("bad_result"));
  }
  assert.equal(git(repoDir, "rev-parse", "build/m1"), base, "nothing was committed");

  const red = await attempt(writes("new.txt"), async () => ({ exitCode: 1, output: "1 failing" }));
  const head = git(repoDir, "rev-parse", "build/m1");
  assert.deepEqual(red, failed("tests_failed", { headSha: head, tests: [{ command: "npm test", exitCode: 1 }] }));
  assert.deepEqual(await attempt(async () => done, async () => { throw new Error("down"); }), failed("runner_error", { headSha: head }));
  assert.equal((await attempt(async () => done)).kind, "built", "the next run continues from the committed work");

  const busy = await host.open({ moduleId: "m1", agent: "someone", base });
  assert.deepEqual(await attempt(writes("x.txt")), failed("checkout"));
  assert.equal(existsSync(join(busy.path, "x.txt")), false);
});

test("AT24: a cancel or the time limit ends the run without a handoff, after the port has returned", async () => {
  const { repoDir, host, base } = setup();
  const stop = new AbortController();
  let returned = false;
  // The cancel comes from inside the port, so it can never land before the port has started, however loaded the machine is.
  let onStart = () => stop.abort();
  const slow = async ({ checkout, signal }) => {
    writeFileSync(join(checkout, "half.txt"), "half\n");
    await new Promise((resolve) => { signal.addEventListener("abort", resolve, { once: true }); onStart(); });
    returned = true;
    return done;
  };
  const running = createModuleBuilder({ host, runBuilder: slow, runTest: passes })(run(base, { signal: stop.signal }));
  assert.deepEqual(await running, { kind: "cancelled" });
  assert.equal(returned, true);
  returned = false;
  onStart = () => {};
  assert.equal(git(repoDir, "rev-parse", "build/m1"), base);

  const late = await createModuleBuilder({ host, runBuilder: slow, runTest: passes, timeoutMs: 300 })(run(base));
  assert.deepEqual(late, { kind: "failed", reason: "timeout", errorType: null, headSha: null, tests: [] });
  assert.equal(returned, true);
  assert.equal(git(repoDir, "rev-parse", "build/m1"), base);

  const already = await createModuleBuilder({ host, runBuilder: writes("y.txt"), runTest: passes })(run(base, { signal: stop.signal }));
  assert.deepEqual(already, { kind: "cancelled" });

  // A cancel while the checkout is being opened starts no run.
  const during = new AbortController();
  let started = false;
  const slowOpen = { ...host, open: async (r) => { const o = await host.open(r); during.abort(); return o; } };
  const builds = async () => { started = true; return done; };
  assert.deepEqual(await createModuleBuilder({ host: slowOpen, runBuilder: builds, runTest: passes })(run(base, { signal: during.signal })), { kind: "cancelled" });
  assert.equal(started, false);
  // Codex PR523-r1: a cancel seen while the checkout opens is a cancelled end even when that open then fails.
  const failing = new AbortController();
  const failOpen = { ...host, open: async () => { failing.abort(); throw new Error("open failed"); } };
  assert.deepEqual(await createModuleBuilder({ host: failOpen, runBuilder: builds, runTest: passes })(run(base, { signal: failing.signal })), { kind: "cancelled" });
  // The host gets the run's signal on commit, so a cancel while commit waits stages and commits nothing.
  let commitSignal;
  const spy = { ...host, commit: async (id, r) => { commitSignal = r.signal; return host.commit(id, r); } };
  await createModuleBuilder({ host: spy, runBuilder: writes("w.txt"), runTest: passes })(run(base));
  assert.ok(commitSignal instanceof AbortSignal);

  // A cancel during the test: the commit stays, and there is no handoff.
  const testing = new AbortController();
  const cancels = async () => { testing.abort(); return { exitCode: 0, output: "" }; };
  assert.deepEqual(await createModuleBuilder({ host, runBuilder: writes("z.txt"), runTest: cancels })(run(base, { signal: testing.signal })), { kind: "cancelled" });
  assert.notEqual(git(repoDir, "rev-parse", "build/m1"), base);
  // Codex PR523-r2: a cancel that arrives while the checkout is being released is still a cancelled end, and the module is free after it.
  const releasing = new AbortController();
  const slowRelease = { ...host, release: async (...a) => { releasing.abort(); await host.release(...a); } };
  assert.deepEqual(await createModuleBuilder({ host: slowRelease, runBuilder: writes("r.txt"), runTest: passes })(run(base, { signal: releasing.signal })), { kind: "cancelled" });
  assert.equal((await createModuleBuilder({ host, runBuilder: writes("s.txt"), runTest: passes })(run(base))).kind, "built");
  await assert.rejects(createModuleBuilder({ host, runBuilder: slow, runTest: passes })(run(base, { testCommand: [] })), { code: "bad_input" });
  // Codex PR523-r3: a malformed request or signal is refused before anything starts.
  for (const bad of [null, undefined, Symbol("h"), run(base, { signal: { aborted: false } }), run(base, { signal: null }), run(base, { testCommand: "npm" })]) {
    await assert.rejects(createModuleBuilder({ host, runBuilder: builds, runTest: passes })(bad), { code: "bad_input" });
  }
  assert.equal(started, false);
  assert.throws(() => createModuleBuilder(null), { code: "bad_input" });
});

test("AT22: a copy the test left read-only is still removed, and only a start-up call removes a copy of another process", async () => {
  const { host, base, repoDir } = setup();
  let copy;
  const locks = async ({ checkout }) => {
    copy = checkout;
    mkdirSync(join(checkout, "cache", "inner"), { recursive: true });
    writeFileSync(join(checkout, "cache", "inner", "f"), "x\n");
    chmodSync(join(checkout, "cache", "inner"), 0o500);
    chmodSync(join(checkout, "cache"), 0o500);
    return { exitCode: 0, output: "" };
  };
  assert.equal((await createModuleBuilder({ host, runBuilder: writes("new.txt"), runTest: locks })(run(base))).kind, "built");
  assert.equal(existsSync(copy), false);

  // Codex PR523-r2: a directory whose name is not UTF-8 reads as the name of a link beside it. The link is never followed.
  const outside = join(repoDir, "..", "outside");
  mkdirSync(outside);
  chmodSync(outside, 0o755);
  const aliases = async ({ checkout }) => {
    copy = checkout;
    const odd = Buffer.concat([Buffer.from(`${checkout}/`), Buffer.from([0xff])]);
    mkdirSync(odd);
    writeFileSync(Buffer.concat([odd, Buffer.from("/f")]), "x\n");
    chmodSync(odd, 0o500);
    symlinkSync(outside, join(checkout, "\ufffd"));
    return { exitCode: 0, output: "" };
  };
  assert.equal((await createModuleBuilder({ host, runBuilder: writes("newer.txt"), runTest: aliases })(run(base))).kind, "built");
  assert.equal(statSync(outside).mode & 0o777, 0o755);
  assert.equal(existsSync(copy), false);

  const orphan = await host.exportCommit(base);
  const later = createWorktreeHost({ repoDir, root: join(orphan.path, "..", "..", "..") });
  assert.deepEqual((await later.cleanup()).keptCopies, []);
  assert.equal(existsSync(orphan.path), true, "cleanup never touches a copy another host object may be using");
  assert.deepEqual(await later.removeLeftoverCopies(), { kept: [] });
  assert.equal(existsSync(orphan.path), false, "a later process removes what an earlier one left");
});

test("AT23: a caller bug is a thrown bad_input, never a failed attempt, and a reused branch with nothing new is no_change", async () => {
  const { host, base } = setup();
  const build = createModuleBuilder({ host, runBuilder: writes("new.txt"), runTest: passes });
  for (const bad of [{ moduleId: "../x" }, { moduleId: 5 }, { agent: "" }, { agent: 7 }, { agent: "builder one" }, { agent: "a..b" }, { base: "main" }, { base: base.toUpperCase() }]) {
    await assert.rejects(build(run(base, bad)), (e) => e.code === "bad_input");
  }
  for (const options of [{ host: {}, runBuilder: writes("a"), runTest: passes }, { host, runBuilder: 1, runTest: passes }, { host, runBuilder: writes("a"), runTest: null }]) {
    assert.throws(() => createModuleBuilder(options), (e) => e.code === "bad_input");
  }
  // A host whose method is a getter runs no caller code: it is refused as a typed bad_input.
  let ran = false;
  const trap = { open() {}, commit() {}, release() {}, get exportCommit() { ran = true; throw new Error("boom"); } };
  assert.throws(() => createModuleBuilder({ host: trap, runBuilder: writes("a"), runTest: passes }), (e) => e.code === "bad_input");
  assert.equal(ran, false);
  // A forged signal (prototype only) is refused; a real one is accepted.
  await assert.rejects(build(run(base, { signal: Object.create(AbortSignal.prototype) })), (e) => e.code === "bad_input");
  await assert.rejects(build(run(base, { signal: { aborted: false, addEventListener() {} } })), (e) => e.code === "bad_input");
  // A branch cut from an older base stays empty while main moves: a run that writes nothing is no_change, not built.
  const { repoDir: repo2, host: host2, base: old } = setup();
  assert.equal((await createModuleBuilder({ host: host2, runBuilder: async () => done, runTest: passes })(run(old))).reason, "no_change");
  writeFileSync(join(repo2, "b.txt"), "two\n");
  git(repo2, "add", "-A");
  git(repo2, "commit", "--quiet", "-m", "main moves");
  const moved = git(repo2, "rev-parse", "HEAD");
  const end = await createModuleBuilder({ host: host2, runBuilder: async () => done, runTest: passes })(run(moved));
  assert.equal(end.kind, "failed");
  assert.equal(end.reason, "no_change");
});

test("AT23 (Codex PR536-r2): a Proxy host is refused before any trap runs", () => {
  const { host } = setup();
  let trapped = 0;
  const spy = new Proxy(host, { getOwnPropertyDescriptor: (...a) => (trapped++, Reflect.getOwnPropertyDescriptor(...a)), getPrototypeOf: (...a) => (trapped++, Reflect.getPrototypeOf(...a)) });
  assert.throws(() => createModuleBuilder({ host: spy, runBuilder: writes("x"), runTest: passes }), { code: "bad_input" });
  assert.equal(trapped, 0);
});

test("AT23 (Codex PR536-r2): a real signal with a throwing own addEventListener never strands the checkout", async () => {
  const { host, base } = setup();
  const signal = new AbortController().signal;
  Object.defineProperty(signal, "addEventListener", { get() { throw new Error("caller code ran"); } });
  const end = await createModuleBuilder({ host, runBuilder: writes("a2.txt"), runTest: passes })(run(base, { signal }));
  assert.equal(end.kind, "built");
  assert.equal((await createModuleBuilder({ host, runBuilder: writes("a3.txt"), runTest: passes })(run(base, { agent: "builder-2" }))).kind, "built", "the checkout was released");
});

test("AT23 (pre-review PR536-r2b): an own `aborted` property on a real signal neither strands the checkout nor hides a cancel", async () => {
  const { host, base } = setup();
  const lying = new AbortController();
  Object.defineProperty(lying.signal, "aborted", { value: false });
  const end = await createModuleBuilder({
    host,
    runBuilder: async ({ checkout }) => {
      lying.abort();
      writeFileSync(join(checkout, "x.txt"), "x");
      return done;
    },
    runTest: passes,
  })(run(base, { signal: lying.signal }));
  assert.equal(end.kind, "cancelled");
  const throwing = new AbortController();
  Object.defineProperty(throwing.signal, "aborted", { get() { throw new Error("caller code ran"); } });
  assert.equal((await createModuleBuilder({ host, runBuilder: writes("y.txt"), runTest: passes })(run(base, { signal: throwing.signal, agent: "builder-2" }))).kind, "built");
});

test("AT23 (pre-review PR536-r2b): a host whose prototype is a Proxy is refused, and a method swapped after the check is not called", async () => {
  const { host, base } = setup();
  let trapped = 0;
  const proto = new Proxy({ ...host }, { getOwnPropertyDescriptor: (...a) => (trapped++, Reflect.getOwnPropertyDescriptor(...a)) });
  assert.throws(() => createModuleBuilder({ host: Object.create(proto), runBuilder: writes("x"), runTest: passes }), { code: "bad_input" });
  assert.equal(trapped, 0);
  const mutable = { ...host };
  const build = createModuleBuilder({ host: mutable, runBuilder: writes("z.txt"), runTest: passes });
  mutable.open = async () => { throw new Error("swapped"); };
  assert.equal((await build(run(base))).kind, "built");
});
