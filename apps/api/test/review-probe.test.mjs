// M3.4-c3-c-1: the live check's commits, order and judgement, with the world outside faked.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
const { PROBE_BASE_MESSAGE, PROBE_BUG, PROBE_CONTRACT, PROBE_LATE_MS, judge, probeBase, probeChange, probeMessage, probeStep } = await import("../dist/review-probe.js");
const { parseReviewRequest } = await import("@devos/review");

const BUILD = "0123456789ab-1700000000";
const SHA = { base: "a".repeat(40), bug: "b".repeat(40), clean: "c".repeat(40) };
const finding = (over = {}) => ({ severity: "high", file: PROBE_BUG.file, line: PROBE_BUG.line, evidence: "adds", consequence: "wrong balance", ...over });
const found = (f = [finding()], sha = SHA.bug) => ({ verdict: "CHANGES_REQUESTED", sha, summary: "s", findings: f });
const pass = (sha = SHA.clean) => ({ verdict: "PASS", sha, summary: "s", findings: [] });

test("the commits are real: the base's own test passes on the clean commit and fails on the planted bug, at the named line", () => {
  const top = mkdtempSync(join(tmpdir(), "rp-"));
  try {
    for (const [c, status] of [["clean", 0], ["bug", 1]]) {
      const dir = join(top, c);
      for (const [f, text] of Object.entries({ ...probeBase("sel\n"), ...probeChange(c) })) { mkdirSync(dirname(join(dir, f)), { recursive: true }); writeFileSync(join(dir, f), text); }
      const env = { ...process.env };
      delete env.NODE_TEST_CONTEXT; // or the inner run reports to this one and exits 0
      assert.equal(spawnSync(process.execPath, ["--test"], { cwd: dir, env }).status, status, c);
    }
  } finally { rmSync(top, { recursive: true, force: true }); }
  const [bug, clean] = ["bug", "clean"].map((c) => probeChange(c)[PROBE_BUG.file].split("\n"));
  assert.deepEqual(bug.flatMap((l, i) => (l === clean[i] ? [] : [i + 1])), [PROBE_BUG.line]);
  assert.equal(probeBase("sel\n")["docs/standards/selection.md"], "sel\n");
  assert.ok(probeBase("")[PROBE_CONTRACT].includes("minus"));
  // Nothing in the commit tells the reviewer which case it is. Its message is the same for both: the reviewer's git reads it.
  assert.equal(probeMessage.length, 1);
  assert.doesNotMatch(probeMessage(BUILD) + PROBE_BASE_MESSAGE, /bug|clean|probe/i);
  for (const c of ["bug", "clean"]) assert.doesNotMatch(probeChange(c)[PROBE_BUG.file], /bug|clean|probe/i);
  assert.notEqual(probeMessage(BUILD), probeMessage("0123456789ab-1700000001"));
});

test("a verdict is judged for exactly its commit, its severity and the line of the bug", () => {
  for (const [c, v, want] of [
    ["bug", found(), "ok"], ["bug", found([finding({ severity: "low", line: 1 }), finding({ severity: "medium" })]), "ok"],
    ["bug", pass(SHA.bug), "bug-missed"], ["bug", found([finding({ line: PROBE_BUG.line + 1 })]), "bug-elsewhere"],
    ["bug", found([finding({ file: "test/account.test.js" })]), "bug-elsewhere"],
    ["bug", found([finding({ severity: "low" }), finding({ line: 1 })]), "bug-elsewhere"],
    ["bug", found([finding()], SHA.clean), "verdict-unreadable"], ["bug", null, "verdict-unreadable"],
    ["clean", pass(), "ok"], ["clean", found([finding()], SHA.clean), "clean-refused"], ["clean", pass(SHA.bug), "verdict-unreadable"],
  ]) assert.equal(judge(c, SHA[c], v), want, JSON.stringify([c, v]));
});

/** A world that keeps each head's run and verdict. */
const world = () => {
  const w = { runs: {}, verdicts: {}, started: [], time: 1_000_000 };
  w.ports = {
    commits: async (b) => { assert.equal(b, BUILD); return { ...SHA }; },
    run: async (h) => w.runs[h] ?? { state: null, since: null },
    start: async (r) => { w.started.push(r); w.runs[r.head] = { state: "active", since: new Date(w.time) }; },
    verdict: async (h) => w.verdicts[h] ?? null,
    now: () => w.time,
  };
  w.step = async () => { const r = await probeStep(w.ports, BUILD); assert.deepEqual([r.build, r.heads], [BUILD, { bug: SHA.bug, clean: SHA.clean }]); return [r.code, r.exit]; };
  w.store = (c, v) => { w.runs[SHA[c]].state = "stored"; w.verdicts[SHA[c]] = v; };
  return w;
};

test("the bug first, then the clean commit, each asked once; the outcome stays", async () => {
  const w = world();
  assert.deepEqual(await w.step(), ["bug-started", 3]);
  assert.deepEqual(await w.step(), ["bug-running", 3]);
  w.store("bug", found());
  assert.deepEqual(await w.step(), ["clean-started", 3]);
  assert.deepEqual(await w.step(), ["clean-running", 3]);
  w.store("clean", pass());
  for (let i = 0; i < 2; i += 1) assert.deepEqual(await w.step(), ["pass", 0]);
  assert.deepEqual(w.started, ["bug", "clean"].map((c) => ({ base: SHA.base, head: SHA[c], contract: PROBE_CONTRACT })));
  // Each is a request the review service takes.
  for (const r of w.started) assert.equal(parseReviewRequest({ projectSlug: "review-probe", kind: "review", ...r }).head, r.head);
});

test("a failed probe pays for nothing more: a missed bug, a run without a verdict, a run that never ends", async () => {
  for (const [spoil, code] of [
    [(w) => w.store("bug", pass(SHA.bug)), "bug-missed"],
    [(w) => { w.runs[SHA.bug].state = "ended"; }, "bug-no-verdict"],
    [(w) => { w.time += PROBE_LATE_MS + 1; }, "bug-late"],
  ]) {
    const w = world();
    await w.step();
    spoil(w);
    for (let i = 0; i < 2; i += 1) assert.deepEqual(await w.step(), [code, 1]);
    assert.equal(w.started.length, 1, code);
  }
  const w = world();
  await w.step();
  w.time += PROBE_LATE_MS;
  assert.deepEqual(await w.step(), ["bug-running", 3]);
  // A late run that stores its verdict after all is judged as any other.
  w.time += 1;
  assert.deepEqual(await w.step(), ["bug-late", 1]);
  w.store("bug", found());
  assert.deepEqual(await w.step(), ["clean-started", 3]);
});

test("only an installed build's name makes commits", async () => {
  for (const b of ["", "main", `${BUILD}\n`, `${BUILD};x`]) assert.deepEqual(await probeStep({ commits: () => assert.fail("asked") }, b), { build: "", code: "bad-build", exit: 1, heads: {} });
});
