// M3.3-c1 AT9 (docs/modules/M3.3.md, decisions 11 and 12): the Tester job's core with a fake sandbox and an in-memory store.
import { test } from "node:test";
import assert from "node:assert/strict";
import { EvidenceStoreError, parseEvidence, runPlan, testPlan, testsOn } from "../dist/index.js";

const SHA = "a".repeat(40);
const PROJECT = "11111111-1111-4111-8111-111111111111";
const plan = testPlan({
  contractTests: JSON.stringify([
    { id: "AT1", command: ["node", "--test", "a.mjs"], cwd: ".", requirementIds: ["FR-1"], timeoutSec: 30 },
    { id: "AT2", command: ["pnpm", "test"], cwd: "packages/x", requirementIds: ["FR-2"] },
    { id: "AT3", command: ["node", "c.mjs"], cwd: ".", requirementIds: ["FR-3"] },
  ]),
  selected: [],
});
const text = JSON.stringify(plan);
const job = { projectId: PROJECT, sha: SHA, plan: text };
const ended = (exitCode, more = {}) => ({ kind: "ended", exitCode, timedOut: false, ...more });

/** Same rules as PrismaEvidenceStore: parsed rows, one per (commit, test), never replaced. */
function memory() {
  const rows = new Map();
  return {
    rows,
    async record(projectId, row) {
      const e = parseEvidence(row);
      if (!e) throw new EvidenceStoreError("evidence-invalid");
      const key = `${projectId}:${e.commitSha}:${e.testId.toLowerCase()}`;
      if (rows.has(key)) throw new EvidenceStoreError("evidence-exists");
      rows.set(key, row);
    },
    async evidenceOn(projectId, sha) {
      return `[${[...rows].filter(([k]) => k.startsWith(`${projectId}:${sha}:`)).map(([, r]) => r).join(",")}]`;
    },
  };
}
/** Answers per test id, and records each call. */
function fake(answers) {
  const calls = [];
  const sandbox = async (sha, entry) => { calls.push([sha, entry]); const a = answers[entry.id]; return typeof a === "function" ? a() : a; };
  return { calls, sandbox };
}
const outcome = async (store) => JSON.parse(await store.evidenceOn(PROJECT, SHA)).map((r) => [r.testId, r.passed, r.exitCode]);
const state = async (store) => testsOn(SHA, text, await store.evidenceOn(PROJECT, SHA));

test("AT9: runs exactly the plan's commands on the requested SHA, once each, in order, and stores one row per test", async () => {
  const store = memory();
  const { calls, sandbox } = fake({ AT1: ended(0, { outputRef: "artifact:1" }), AT2: ended(0), AT3: ended(0) });
  assert.equal(await state(store), "none");
  assert.deepEqual(await runPlan(job, { store, sandbox }), { status: "done" });
  assert.deepEqual(calls, plan.entries.map((e) => [SHA, e]));
  assert.deepEqual(await outcome(store), [["AT1", true, 0], ["AT2", true, 0], ["AT3", true, 0]]);
  assert.equal(JSON.parse(await store.evidenceOn(PROJECT, SHA))[0].outputRef, "artifact:1");
  assert.equal(await state(store), "green");
});

test("AT9: a timeout is stored as not passed without a retry, and the other tests still run", async () => {
  const store = memory();
  // A sandbox that calls a timed-out run exit 0 is still not a pass.
  const { calls, sandbox } = fake({ AT1: { kind: "ended", exitCode: null, timedOut: true }, AT2: { kind: "ended", exitCode: 0, timedOut: true }, AT3: ended(1) });
  assert.deepEqual(await runPlan(job, { store, sandbox }), { status: "done" });
  assert.deepEqual(await outcome(store), [["AT1", false, null], ["AT2", false, 0], ["AT3", false, 1]]);
  assert.equal(calls.length, 3);
  // Delivered again: nothing runs and nothing changes, so a failure is never run until it passes.
  const again = fake({ AT1: ended(0), AT2: ended(0), AT3: ended(0) });
  assert.deepEqual(await runPlan(job, { store, sandbox: again.sandbox }), { status: "done" });
  assert.equal(again.calls.length, 0);
  assert.equal(await state(store), "red");
});

test("AT9: no result writes no row and stops; the next delivery runs only what is left", async () => {
  const store = memory();
  const first = fake({ AT1: ended(0), AT2: { kind: "no_result", reason: "busy" } });
  assert.deepEqual(await runPlan(job, { store, sandbox: first.sandbox }), { status: "stopped", testId: "AT2", reason: "busy" });
  assert.deepEqual(await outcome(store), [["AT1", true, 0]]);
  assert.equal(await state(store), "none");
  const second = fake({ AT2: ended(0), AT3: ended(0) });
  assert.deepEqual(await runPlan(job, { store, sandbox: second.sandbox }), { status: "done" });
  assert.deepEqual(second.calls.map(([, e]) => e.id), ["AT2", "AT3"]);
  assert.equal(await state(store), "green");
});

test("AT9: a cancelled job starts nothing more, and the run it ended leaves no row", async () => {
  const store = memory();
  const stop = new AbortController();
  const { calls, sandbox } = fake({ AT1: ended(0), AT2: () => { stop.abort(); return { kind: "no_result", reason: "cancelled" }; } });
  assert.deepEqual(await runPlan(job, { store, sandbox, signal: stop.signal }), { status: "stopped", testId: "AT2", reason: "cancelled" });
  assert.deepEqual(await outcome(store), [["AT1", true, 0]]);
  assert.deepEqual(await runPlan(job, { store, sandbox, signal: stop.signal }), { status: "stopped", testId: "AT2", reason: "cancelled" });
  assert.equal(calls.length, 2);
});

test("AT9: a result that arrives while the job is cancelled is stored, so the next delivery cannot turn it green", async () => {
  const store = memory();
  const stop = new AbortController();
  const first = fake({ AT1: () => { stop.abort(); return ended(1); } });
  assert.deepEqual(await runPlan(job, { store, sandbox: first.sandbox, signal: stop.signal }), { status: "stopped", testId: "AT2", reason: "cancelled" });
  assert.deepEqual(await outcome(store), [["AT1", false, 1]]);
  const second = fake({ AT1: ended(0), AT2: ended(0), AT3: ended(0) });
  assert.deepEqual(await runPlan(job, { store, sandbox: second.sandbox }), { status: "done" });
  assert.deepEqual(second.calls.map(([, e]) => e.id), ["AT2", "AT3"]);
  assert.equal(await state(store), "red");
});

test("AT9: a run that ended with a signal or a sandbox error is not passed, whatever exit code comes with it", async () => {
  const store = memory();
  const { sandbox } = fake({ AT1: ended(0, { signal: "SIGKILL" }), AT2: ended(0, { error: "oom" }), AT3: ended(0) });
  assert.deepEqual(await runPlan(job, { store, sandbox }), { status: "done" });
  assert.deepEqual((await outcome(store)).map(([, passed]) => passed), [false, false, true]);
});

test("AT9: two deliveries at once: the first stored result of a test stands; another store failure is thrown", async () => {
  const store = memory();
  const { sandbox } = fake({ AT1: async () => { await store.record(PROJECT, row); return ended(0); }, AT2: ended(0), AT3: ended(0) });
  const failing = memory();
  await runPlan(job, { store: failing, sandbox: fake({ AT1: ended(1), AT2: ended(0), AT3: ended(0) }).sandbox });
  const row = [...failing.rows.values()][0];
  assert.deepEqual(await runPlan(job, { store, sandbox }), { status: "done" });
  assert.deepEqual((await outcome(store))[0], ["AT1", false, 1]);

  const down = { ...memory(), record: async () => { throw new EvidenceStoreError("evidence-store-error"); } };
  await assert.rejects(runPlan(job, { store: down, sandbox: fake({ AT1: ended(0) }).sandbox }), (e) => e.code === "evidence-store-error");
});

test("AT9: a bad sha or plan is refused before anything runs; an empty plan is red, never green", async () => {
  const store = memory();
  const { calls, sandbox } = fake({});
  for (const bad of [{ ...job, sha: "main" }, { ...job, plan: "{}" }, { ...job, plan: text.replace('"node"', '"sh"') }]) {
    await assert.rejects(runPlan(bad, { store, sandbox }), (e) => e.code === "bad_input");
  }
  assert.equal(calls.length, 0);
  const none = JSON.stringify(testPlan({ contractTests: "[]", selected: [] }));
  assert.deepEqual(await runPlan({ ...job, plan: none }, { store, sandbox }), { status: "done" });
  assert.equal(testsOn(SHA, none, "[]"), "red");
});
