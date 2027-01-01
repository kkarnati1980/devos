// M3.1 AT15 (docs/modules/M3.1.md, part c3-a-1, DEVOS-302): archiving a project ends its open project runs through
// `cancelRuns`, and a run whose row Archive ended never starts. The real archive runner and the real run engine, on their
// memory stores, sharing only the run rows, as the API process and the worker process do. The running half of AT15 (the
// runtime of a run that is already running is stopped) is c3-a-2's (DEVOS-290), with the engine's watch: second test.
import { test } from "node:test";
import assert from "node:assert/strict";
import { archiveProject, MemoryTeardownStore } from "@devos/teardown";
import { MemoryRunStore, RunEngine } from "@devos/run-engine";

const A = "11111111-2222-4333-8444-555555555555";
const B = "66666666-7777-4888-8999-000000000000";
const policy = { decide: async () => ({ outcome: "allow", enforcedOutcome: "allow", reservationId: null }), reconcile: async () => {}, release: async () => {} };
const runRow = (id, projectId) => ({ id, taskId: "t", projectId, role: "builder", model: "m", attempt: 1, status: "queued", maxTurns: 9, maxSeconds: 60, maxCostUsd: 1, turns: 0 });

/** A runtime that works until it is cancelled (or told to finish). */
function runtime() {
  let end;
  const ended = new Promise((r) => (end = r));
  const a = {
    name: "claude-agent-sdk", started: false, cancels: 0,
    finish: () => end("succeeded"),
    async start() { a.started = true; },
    async *events() { await ended; },
    async cancel() { a.cancels += 1; end("cancelled"); },
    async result() { const status = await ended; return { status, costUsd: 0, costEstimated: false, usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 } }; },
  };
  return a;
}
const until = async (what, ok) => { for (let i = 0; i < 400; i++) { if (ok()) return; await new Promise((r) => setTimeout(r, 5)); } assert.fail(`never: ${what}`); };

test("AT15 archiving a project ends its open runs, a queued run never starts, and no other project's run is touched", async () => {
  const runs = new MemoryRunStore();
  for (const [id, p, status] of [["a-running", A, "running"], ["a-queued", A, "queued"], ["b-queued", B, "queued"]]) runs.runs.set(id, { ...runRow(id, p), status });
  const adapters = { "a-queued": runtime(), "b-queued": runtime() };
  const exec = (id) => new RunEngine({ store: runs, policy, adapterFor: () => adapters[id], stopPollMs: 10 }).execute({ runId: id, provider: "anthropic", prompt: "x", cwd: "." });

  const store = new MemoryTeardownStore();
  store.addProject({ id: A, slug: "acme", stage: "building" });
  await archiveProject(A, { store, ops: [], authorize: async () => "allow", cancelRuns: async (id) => { await runs.cancelProjectRuns(id, "project-archived"); } });
  assert.equal((await store.project(A)).stage, "archived");
  assert.deepEqual(["a-running", "a-queued", "b-queued"].map((id) => runs.runs.get(id).status), ["cancelled", "cancelled", "queued"], "only project A's open rows are ended");

  const a = await exec("a-queued");
  assert.equal(a.status, "cancelled");
  assert.equal(adapters["a-queued"].started, false, "a run Archive ended never starts its runtime");
  assert.equal(runs.runs.get("a-queued").status, "cancelled");

  const b = exec("b-queued");
  await until("b running", () => adapters["b-queued"].started);
  adapters["b-queued"].finish();
  assert.equal((await b).status, "succeeded");
  assert.equal(adapters["b-queued"].cancels, 0);
});

test("AT15 (c3-a-2) archiving a project stops the runtime of its running run, ends its queued row, and no other project's run is touched", async () => {
  const runs = new MemoryRunStore();
  for (const [id, p] of [["a-running", A], ["a-queued", A], ["b-running", B]]) runs.runs.set(id, runRow(id, p));
  const adapters = { "a-running": runtime(), "b-running": runtime() };
  const exec = (id) => new RunEngine({ store: runs, policy, adapterFor: () => adapters[id], stopPollMs: 10 }).execute({ runId: id, provider: "anthropic", prompt: "x", cwd: "." });
  const a = exec("a-running"), b = exec("b-running");
  await until("both running", () => adapters["a-running"].started && adapters["b-running"].started);

  const store = new MemoryTeardownStore();
  store.addProject({ id: A, slug: "acme", stage: "building" });
  await archiveProject(A, { store, ops: [], authorize: async () => "allow", cancelRuns: async (id) => { await runs.cancelProjectRuns(id, "project-archived"); } });

  assert.equal((await a).status, "cancelled");
  assert.equal(adapters["a-running"].cancels, 1, "the runtime itself was stopped");
  assert.deepEqual(["a-running", "a-queued", "b-running"].map((id) => runs.runs.get(id).status), ["cancelled", "cancelled", "running"]);
  assert.equal((await store.project(A)).stage, "archived");
  assert.equal(adapters["b-running"].cancels, 0);
  adapters["b-running"].finish();
  assert.equal((await b).status, "succeeded");
});

test("AT15 a refused archive cancels nothing; a cancel that fails archives nothing", async () => {
  const store = new MemoryTeardownStore();
  store.addProject({ id: A, slug: "acme", stage: "building" });
  let asked = 0;
  await assert.rejects(archiveProject(A, { store, ops: [], authorize: async () => "deny", cancelRuns: async () => { asked += 1; } }));
  assert.equal(asked, 0);
  await assert.rejects(archiveProject(A, { store, ops: [], authorize: async () => "allow", cancelRuns: async () => { throw new Error("db down"); } }), /db down/);
  assert.equal((await store.project(A)).stage, "building");
});

test("AT15 a run that opens after Archive's first cancel is ended once the stage is written (Codex PR544-r1)", async () => {
  const runs = new MemoryRunStore();
  runs.runs.set("a-retry", { ...runRow("a-retry", A), status: "failed" });
  const store = new MemoryTeardownStore();
  store.addProject({ id: A, slug: "acme", stage: "building" });
  let calls = 0;
  const cancelRuns = async (id) => {
    calls += 1;
    await runs.cancelProjectRuns(id, "project-archived");
    if (calls === 1) runs.runs.get("a-retry").status = "running"; // the queue's retry of the failed run starts in the gap
  };
  await archiveProject(A, { store, ops: [], authorize: async () => "allow", cancelRuns });
  assert.equal(calls, 2);
  assert.equal(runs.runs.get("a-retry").status, "cancelled", "no open row of the archived project is left");
  assert.equal((await store.project(A)).stage, "archived");
  assert.equal(await runs.isRunStopped("a-retry"), true);
  // A second cancel that fails is reported; the archive itself stands.
  const store2 = new MemoryTeardownStore();
  store2.addProject({ id: A, slug: "acme", stage: "building" });
  let n = 0;
  await assert.rejects(archiveProject(A, { store: store2, ops: [], authorize: async () => "allow", cancelRuns: async () => { n += 1; if (n === 2) throw new Error("db down"); } }), /db down/);
  assert.equal((await store2.project(A)).stage, "archived");
});
