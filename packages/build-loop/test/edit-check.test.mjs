import assert from "node:assert/strict";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { createEditAndCheck } from "../dist/edit-check.js";
import { assignWriter, emptyRegistry } from "../dist/index.js";

const made = [];
after(() => made.forEach((d) => rmSync(d, { recursive: true, force: true })));

const COMMAND = ["node", "--test", "test/a.test.mjs"];

function setup(extra = {}) {
  const dir = mkdtempSync(join(tmpdir(), "devos-edit-"));
  made.push(dir);
  const root = join(dir, "root");
  const checkout = join(root, "worktrees", "m1");
  mkdirSync(checkout, { recursive: true });
  writeFileSync(join(checkout, "a.txt"), "one\ntwo\n");
  const registry = assignWriter(emptyRegistry(), "worktrees/m1", "builder-1");
  const runs = [];
  const options = {
    enabledRoles: ["builder"], role: "builder", root, registry: () => registry, moduleId: "m1", agent: "builder-1",
    integrationOwner: "release", testCommand: COMMAND,
    runTest: async (r) => (runs.push(r), { exitCode: 1, output: readFileSync(join(checkout, "a.txt"), "utf8") }),
    ...extra,
  };
  return { dir, checkout, runs, options, tool: createEditAndCheck(options) };
}

test("AT19: one call returns the edit and the declared test's result, and only that command runs", async () => {
  const { tool, runs, checkout, options } = setup();
  const result = await tool({ path: "a.txt", oldText: "two", newText: "$& three" });
  assert.deepEqual(result.edit, { path: "a.txt", created: false, bytes: 13 });
  assert.deepEqual(result.test, { status: "ran", command: COMMAND, exitCode: 1, output: "one\n$& three\n", truncated: false });
  const created = await tool({ path: "src/new/b.txt", oldText: "", newText: "b" });
  assert.equal(created.edit.created, true);
  assert.equal(readFileSync(join(checkout, "src/new/b.txt"), "utf8"), "b");
  assert.deepEqual(runs.map((r) => [r.command, r.checkout]), [[COMMAND, checkout], [COMMAND, checkout]]);
  await assert.rejects(tool({ path: "a.txt", oldText: "one", newText: "1", command: ["sh"] }), { code: "bad_input" });
  assert.throws(() => createEditAndCheck({ ...options, role: "tester" }), { code: "disabled" });
  assert.throws(() => createEditAndCheck({ ...options, testCommand: [] }), { code: "bad_input" });
  await assert.rejects(setup({ agent: "builder-2" }).tool({ path: "a.txt", oldText: "one", newText: "1" }), { code: "not_writer" });
  // Codex PR523-r3: a missing agent holds nothing, also on a free checkout, and malformed options turn nothing on.
  for (const agent of [null, undefined, "", {}]) {
    await assert.rejects(createEditAndCheck({ ...options, agent })({ path: "a.txt", oldText: "one", newText: "1" }), { code: "not_writer" });
    await assert.rejects(createEditAndCheck({ ...options, agent, registry: emptyRegistry })({ path: "a.txt", oldText: "one", newText: "1" }), { code: "not_writer" });
  }
  assert.throws(() => createEditAndCheck({ ...options, enabledRoles: "builders" }), { code: "bad_input" });
  assert.throws(() => createEditAndCheck({ ...options, enabledRoles: [undefined], role: undefined }), { code: "disabled" });
  assert.throws(() => createEditAndCheck({ ...options, testCommand: "npm" }), { code: "bad_input" });
  for (const bad of [null, undefined, Symbol("h"), new Proxy({}, { getPrototypeOf() { throw new Error("native"); } })]) {
    assert.throws(() => createEditAndCheck(bad), { code: "bad_input" });
    await assert.rejects(tool(bad), { code: "bad_input" });
  }
  assert.equal(runs.length, 2);
});

test("AT20: an edit never leaves the checkout or writes a protected path, and a refused edit runs nothing", async () => {
  const { dir, checkout, tool, runs } = setup();
  const outside = join(dir, "outside");
  mkdirSync(outside);
  writeFileSync(join(outside, "secret"), "keep");
  symlinkSync(outside, join(checkout, "link"));
  symlinkSync(join(outside, "secret"), join(checkout, "file-link"));
  linkSync(join(outside, "secret"), join(checkout, "hard"));
  writeFileSync(join(checkout, "bin"), Buffer.from([0xff, 0xfe]));
  const refused = [
    ["link/x", "", "bad", "unsafe_file"],
    ["link/secret", "keep", "bad", "unsafe_file"],
    ["file-link", "keep", "bad", "unsafe_file"],
    ["hard", "keep", "bad", "unsafe_file"],
    ["bin", "x", "y", "unsafe_file"],
    ["../outside/secret", "keep", "bad", "bad_path"],
    ["/etc/x", "", "bad", "bad_path"],
    [".git", "", "gitdir: /x", "bad_path"],
    ["sub/.GIT/config", "", "x", "bad_path"],
    ["pnpm-lock.yaml", "", "x", "bad_path"],
    ["a.txt", "", "x", "no_match"],
    ["a.txt", "absent", "x", "no_match"],
    ["a.txt", "o", "x", "no_match"],
    ["nowhere/c.txt", "c", "d", "no_match"],
    ["a.txt/x", "", "x", "unsafe_file"],
  ];
  for (const [path, oldText, newText, code] of refused) await assert.rejects(tool({ path, oldText, newText }), { code }, path);
  assert.equal(runs.length, 0);
  assert.deepEqual(readdirSync(outside), ["secret"]);
  assert.equal(readFileSync(join(outside, "secret"), "utf8"), "keep");
  assert.equal(existsSync(join(checkout, "nowhere")), false);
  assert.equal(readdirSync(checkout).some((n) => n.startsWith(".devos-edit-")), false);
});

test("AT21: a slow or failing runner is reported, output is bounded, and calls run one at a time", async () => {
  let active = 0;
  let most = 0;
  const slow = setup({
    timeoutMs: 20,
    runTest: ({ signal }) => new Promise((resolve) => {
      most = Math.max(most, ++active);
      signal.addEventListener("abort", () => setTimeout(() => (active--, resolve({ exitCode: 0, output: "" })), 10));
    }),
  });
  const both = await Promise.all([
    slow.tool({ path: "a.txt", oldText: "one", newText: "1" }),
    slow.tool({ path: "a.txt", oldText: "two", newText: "2" }),
  ]);
  assert.deepEqual(both.map((r) => r.test.reason), ["timeout", "timeout"]);
  assert.equal(most, 1);
  // Codex PR523-r2: two tools for one checkout share the line, also when one names the root through a link.
  symlinkSync(slow.options.root, join(slow.dir, "alias"));
  const second = createEditAndCheck(slow.options);
  const third = createEditAndCheck({ ...slow.options, root: join(slow.dir, "alias") });
  const across = await Promise.all([
    slow.tool({ path: "a.txt", oldText: "1", newText: "one" }),
    second({ path: "a.txt", oldText: "2", newText: "two" }),
    third({ path: "a.txt", oldText: "one", newText: "three" }),
  ]);
  assert.deepEqual(across.map((r) => r.test.reason), ["timeout", "timeout", "timeout"]);
  assert.equal(most, 1);
  assert.equal(readFileSync(join(slow.checkout, "a.txt"), "utf8"), "three\ntwo\n");
  const broken = setup({ runTest: async () => { throw new Error("socket"); } });
  const failed = await broken.tool({ path: "a.txt", oldText: "one", newText: "1" });
  assert.equal(failed.test.reason, "runner_error");
  assert.equal(readFileSync(join(broken.checkout, "a.txt"), "utf8"), "1\ntwo\n");
  const loud = setup({ runTest: async () => ({ exitCode: 0, output: `${"x".repeat(30_000)}END` }) });
  const { test: ran } = await loud.tool({ path: "a.txt", oldText: "one", newText: "1" });
  assert.equal(ran.truncated, true);
  assert.equal(ran.output.length, 20_000);
  assert.ok(ran.output.endsWith("END"));
  const split = setup({ runTest: async () => ({ exitCode: 0, output: `\u{1F600}${"x".repeat(19_999)}` }) });
  assert.equal((await split.tool({ path: "a.txt", oldText: "one", newText: "1" })).test.output, "x".repeat(19_999));
});
