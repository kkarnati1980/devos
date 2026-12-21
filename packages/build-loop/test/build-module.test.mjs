import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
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
  // A base that moved on after the branch was made is still no work.
  const moved = git(repoDir, "commit-tree", "-p", base, "-m", "moved", `${base}^{tree}`);
  assert.deepEqual(await createModuleBuilder({ host, runBuilder: async () => done, runTest: passes })(run(moved)), failed("no_change"));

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

  // A cancel while the commit is waiting commits nothing, and one while a failing open is pending ends cancelled.
  const queued = new AbortController();
  const lateHost = { ...host, commit: (id, r) => { queued.abort(); return host.commit(id, r); } };
  assert.deepEqual(await createModuleBuilder({ host: lateHost, runBuilder: writes("q.txt"), runTest: passes })(run(base, { signal: queued.signal })), { kind: "cancelled" });
  assert.equal(git(repoDir, "rev-parse", "build/m1"), base);
  const failing = new AbortController();
  const noOpen = { ...host, open: async () => { failing.abort(); throw new Error("down"); } };
  assert.deepEqual(await createModuleBuilder({ host: noOpen, runBuilder: writes("q.txt"), runTest: passes })(run(base, { signal: failing.signal })), { kind: "cancelled" });

  const already = await createModuleBuilder({ host, runBuilder: writes("y.txt"), runTest: passes })(run(base, { signal: stop.signal }));
  assert.deepEqual(already, { kind: "cancelled" });

  // A cancel while the checkout is being opened starts no run.
  const during = new AbortController();
  let started = false;
  const slowOpen = { ...host, open: async (r) => { const o = await host.open(r); during.abort(); return o; } };
  const builds = async () => { started = true; return done; };
  assert.deepEqual(await createModuleBuilder({ host: slowOpen, runBuilder: builds, runTest: passes })(run(base, { signal: during.signal })), { kind: "cancelled" });
  assert.equal(started, false);

  // A cancel during the test: the commit stays, and there is no handoff.
  const testing = new AbortController();
  const cancels = async () => { testing.abort(); return { exitCode: 0, output: "" }; };
  assert.deepEqual(await createModuleBuilder({ host, runBuilder: writes("z.txt"), runTest: cancels })(run(base, { signal: testing.signal })), { kind: "cancelled" });
  assert.notEqual(git(repoDir, "rev-parse", "build/m1"), base);
  await assert.rejects(createModuleBuilder({ host, runBuilder: slow, runTest: passes })(run(base, { testCommand: [] })), { code: "bad_input" });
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

  const orphan = await host.exportCommit(base);
  const later = createWorktreeHost({ repoDir, root: join(orphan.path, "..", "..", "..") });
  assert.deepEqual((await later.cleanup()).keptCopies, []);
  assert.equal(existsSync(orphan.path), true, "cleanup never touches a copy another host object may be using");
  assert.deepEqual(await later.removeLeftoverCopies(), { kept: [] });
  assert.equal(existsSync(orphan.path), false, "a later process removes what an earlier one left");
});
