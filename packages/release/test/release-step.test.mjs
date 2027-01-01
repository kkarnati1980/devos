// M3.5-a acceptance tests AT1-AT5 (docs/modules/M3.5.md).
import assert from "node:assert/strict";
import { test } from "node:test";
import { previewReady, releaseStep, ReleaseError } from "../dist/index.js";

const sha = (c) => c.repeat(40);
const CORE = sha("0"), A = sha("a"), A2 = sha("e"), B = sha("b"), C = sha("c");
const NONE = { tests: "none", readiness: "none", review: "none" };
const GREEN = { tests: "green", readiness: "green", review: "green" };
const mod = (id, o = {}) => ({ id, dependsOn: [], status: "handed_off", head: A, hasMain: true, mergedSha: null, ...o });
const project = ({ main = CORE, modules = [], results = {}, preview = null, merging = null }) =>
  ({ main, modules, preview, merging, evidence: (s) => results[s] ?? NONE });

test("AT1: preview needs tests, review and readiness, each ok on that very commit", () => {
  const ok = { tests: { sha: A, ok: true }, review: { sha: A, ok: true }, readiness: { sha: A, ok: true } };
  assert.deepEqual(previewReady(A, ok), { ready: true, missing: [] });
  for (const name of ["tests", "review", "readiness"]) {
    for (const p of [null, { sha: A, ok: false }, { sha: B, ok: true }]) {
      assert.deepEqual(previewReady(A, { ...ok, [name]: p }), { ready: false, missing: [name] }, `${name} ${JSON.stringify(p)}`);
    }
  }
  assert.deepEqual(previewReady(B, ok).missing, ["tests", "review", "readiness"]);
  assert.throws(() => previewReady("main", ok), ReleaseError);
});

test("AT2: the turn goes to the first handed-off module in plan order whose dependencies are merged", () => {
  const a = mod("a", { status: "building" });
  const b = mod("b", { dependsOn: ["a"], head: B });
  const c = mod("c", { head: C });
  const d = mod("d", { head: A2 });
  const turn = (...modules) => releaseStep(project({ modules })).module;
  assert.equal(turn(a, b, c, d), "c"); // a is being built, b needs a
  assert.equal(turn({ ...a, status: "deadlocked" }, b, c, d), "c");
  assert.equal(turn({ ...a, status: "handed_off" }, b, c, d), "a");
  assert.equal(turn({ ...a, status: "merged" }, b, c, d), "b");
  assert.deepEqual(releaseStep(project({ modules: [a, b] })), { step: "idle" });
  assert.deepEqual(releaseStep(project({})), { step: "idle" });
});

test("AT3: main goes in first, then tests, readiness and review, and only a head with all three is merged", () => {
  const at = (r, o) => releaseStep(project({ modules: [mod("a", o)], results: { [A]: { ...NONE, ...r } } }));
  assert.deepEqual(at(GREEN, { hasMain: false }), { step: "update", module: "a", head: A });
  const order = [["tests", "test"], ["readiness", "readiness"], ["review", "review"]];
  const done = {};
  for (const [name, step] of order) {
    assert.deepEqual(at(done), { step, module: "a", sha: A });
    assert.deepEqual(at({ ...done, [name]: "running" }), { step: "wait", for: name, sha: A });
    assert.deepEqual(at({ ...done, [name]: "red" }), { step: "fix", module: "a", sha: A, reason: name });
    done[name] = "green";
  }
  assert.deepEqual(at(done), { step: "merge", module: "a", sha: A });
  // No combination buys a review while tests or readiness are not green.
  const all = ["none", "running", "green", "red"];
  for (const tests of all) for (const readiness of all) for (const review of all) {
    const s = at({ tests, readiness, review });
    if (s.step === "review" || s.step === "merge") assert.deepEqual([tests, readiness], ["green", "green"]);
  }
  // A value that is none of the four (a fault in the caller) sends the head back; it never counts as green.
  for (const name of ["tests", "readiness", "review"]) for (const v of [undefined, null, true, "ok", "GREEN"]) {
    assert.deepEqual(at({ ...GREEN, [name]: v }), { step: "fix", module: "a", sha: A, reason: name }, `${name} ${v}`);
  }
});

test("AT4: a proven main goes to preview before any module gets the turn; the template's commit never does", () => {
  const modules = [mod("a", { status: "merged", mergedSha: A }), mod("b", { head: B })];
  const main = A;
  const at = (preview, r = GREEN) => releaseStep(project({ main, modules, preview, results: { [A]: r } }));
  assert.deepEqual(at(null), { step: "deploy", sha: A });
  assert.deepEqual(at({ sha: CORE, status: "succeeded", attempts: 1 }), { step: "deploy", sha: A });
  assert.deepEqual(at({ sha: CORE, status: "failed", attempts: 2 }), { step: "deploy", sha: A }); // an older commit's failures
  assert.deepEqual(at({ sha: A, status: "running", attempts: 1 }), { step: "wait", for: "preview", sha: A });
  assert.deepEqual(at({ sha: A, status: "failed", attempts: 1 }), { step: "deploy", sha: A });
  assert.deepEqual(at({ sha: A, status: "succeeded", attempts: 1 }), { step: "test", module: "b", sha: B });
  // Two new submissions were granted (attempts count from there), and the module is merged again: b goes on after it.
  const after = [modules[0], mod("b", { head: B, dependsOn: ["a"] })];
  const granted = (preview) => releaseStep(project({ main, modules: after, preview, results: { [A]: GREEN } }));
  assert.deepEqual(granted({ sha: A, status: "failed", attempts: 0 }), { step: "deploy", sha: A });
  assert.deepEqual(granted({ sha: A, status: "succeeded", attempts: 1 }), { step: "test", module: "b", sha: B });
  for (const name of ["tests", "review", "readiness"]) {
    for (const v of ["none", "running", "red"]) assert.notEqual(at(null, { ...GREEN, [name]: v }).step, "deploy");
  }
  assert.deepEqual(releaseStep(project({ modules: [mod("a")] })), { step: "test", module: "a", sha: A });
});

test("AT5: a main that failed preview twice goes back to its module, and nobody else gets the turn until it is fixed", () => {
  const b = mod("b", { head: B });
  const failed = { sha: A, status: "failed", attempts: 2 };
  const main = A;
  const at = (a, o = {}) => releaseStep(project({ main, modules: [b, mod("a", { mergedSha: A, ...a })], preview: failed, results: { [A]: GREEN }, ...o }));
  assert.deepEqual(at({ status: "merged" }), { step: "fix", module: "a", sha: A, reason: "preview" });
  assert.deepEqual(at({}), { step: "fix", module: "a", sha: A, reason: "preview" }); // handed off again, same commit
  assert.deepEqual(at({ status: "building" }), { step: "wait", for: "module", sha: A });
  assert.deepEqual(at({ status: "deadlocked" }), { step: "wait", for: "module", sha: A });
  assert.deepEqual(at({ head: A2 }), { step: "test", module: "a", sha: A2 });
  assert.deepEqual(at({ head: A2 }, { results: { [A]: GREEN, [A2]: GREEN } }), { step: "merge", module: "a", sha: A2 });
  // Codex PR587-r1: a dependency reopened while a is being fixed holds a, and b does not take the turn either.
  const dep = mod("d", { status: "building" });
  const withDep = (a, o = {}) => releaseStep(project({ main, modules: [dep, b, mod("a", { mergedSha: A, dependsOn: ["d"], ...a })], preview: failed, results: { [A]: GREEN, [A2]: GREEN }, ...o }));
  assert.deepEqual(withDep({ head: A2 }), { step: "wait", for: "module", sha: A });
  // The fix is on main: it is deployed, and only then does b get its turn.
  const fixed = { main: A2, results: { [A2]: GREEN } };
  assert.deepEqual(at({ status: "merged", head: A2, mergedSha: A2 }, fixed), { step: "deploy", sha: A2 });
  assert.deepEqual(at({ status: "merged", head: A2, mergedSha: A2 }, { ...fixed, preview: { sha: A2, status: "succeeded", attempts: 1 } }), { step: "test", module: "b", sha: B });
});

test("AT5b: a started merge is finished first, whatever changed since the crash", () => {
  const z = mod("z", { status: "merged", head: B, mergedSha: B });
  const c = mod("c", { head: C, hasMain: false });
  const merging = { module: "a", sha: A };
  const previews = [null, { sha: B, status: "succeeded", attempts: 1 }, { sha: A, status: "running", attempts: 1 }, { sha: A, status: "failed", attempts: 2 }];
  for (const main of [A, B]) for (const preview of previews) {
    for (const a of [{}, { status: "building" }, { status: "deadlocked" }, { head: A2 }]) {
      const s = releaseStep(project({ main, modules: [z, c, mod("a", a)], preview, merging, results: { [A]: GREEN, [B]: GREEN } }));
      assert.deepEqual(s, { step: "merge", module: "a", sha: A });
    }
  }
  const recorded = mod("a", { status: "merged", mergedSha: A });
  const next = releaseStep(project({ main: A, modules: [z, c, recorded], preview: { sha: A, status: "succeeded", attempts: 1 }, results: { [A]: GREEN } }));
  assert.deepEqual(next, { step: "update", module: "c", head: C });
});

test("AT5c: a module handed off at main's own commit is never merged on another module's proofs", () => {
  const a = mod("a", { status: "merged", mergedSha: A });
  const preview = { sha: A, status: "succeeded", attempts: 1 };
  const at = (modules, o) => releaseStep(project({ main: A, modules, preview, results: { [A]: GREEN }, ...o }));
  const none = { step: "fix", module: "b", sha: A, reason: "no_commit" };
  assert.deepEqual(at([a, mod("b")]), none);
  assert.deepEqual(at([mod("b"), a]), none);
  assert.deepEqual(at([a, mod("b", { dependsOn: ["x"] }), mod("x", { status: "building" })]), { step: "idle" });
  assert.deepEqual(at([mod("b"), a], { preview: { ...preview, status: "failed", attempts: 2 } }), { step: "fix", module: "a", sha: A, reason: "preview" });
  // A main moved by hand belongs to no module: nothing throws, and nothing is recorded as merged.
  assert.deepEqual(at([mod("b")], { preview: { ...preview, status: "failed", attempts: 2 } }), none);
});

test("AT2b: a module merged by an earlier plan satisfies a dependency and owns its commit", () => {
  const old = mod("old", { status: "merged", head: B, mergedSha: B });
  const a = mod("a", { dependsOn: ["old"] });
  const at = (preview) => releaseStep(project({ main: B, modules: [old, a], preview, results: { [B]: GREEN } }));
  assert.deepEqual(at({ sha: B, status: "succeeded", attempts: 1 }), { step: "test", module: "a", sha: A });
  assert.deepEqual(at({ sha: B, status: "failed", attempts: 2 }), { step: "fix", module: "old", sha: B, reason: "preview" });
});

test("a project the plan could not have made is refused", () => {
  const refused = (o) => assert.throws(() => releaseStep(project(o)), (e) => e instanceof ReleaseError && e.code === "bad_input");
  refused({ main: "main" });
  refused({ modules: [mod("a"), mod("a")] });
  refused({ modules: [mod("a", { head: null })] });
  refused({ modules: [mod("a", { head: "HEAD" })] });
  refused({ modules: [mod("a", { mergedSha: "HEAD" })] });
  refused({ modules: [mod("a", { dependsOn: ["x"] })] });
  refused({ modules: Array.from({ length: 5501 }, (_, i) => mod(`m${i}`)) });
  refused({ modules: [mod("a")], merging: { module: "x", sha: A } });
  refused({ modules: [mod("a")], merging: { module: "a", sha: "HEAD" } });
});
