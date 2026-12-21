// M3.3-c2-b-2c AT9e (docs/modules/M3.3.md, decision 19): the Tester's jobs, over a fake sandbox and store.
import { test } from "node:test";
import assert from "node:assert/strict";
import { EvidenceStoreError, FIRST_WAIT_MS, MAX_WAIT_MS, RESWEEP_MS, SWEEP_EVERY_MS, TesterJobs, testPlan, testsState } from "../dist/index.js";

const P1 = "11111111-1111-4111-8111-111111111111", P2 = "22222222-2222-4222-8222-222222222222";
const A = "a".repeat(40), B = "b".repeat(40);
const plan = JSON.stringify(testPlan({ contractTests: JSON.stringify(["AT1", "AT2"].map((id) => ({ id, command: ["node", "--test"], cwd: ".", requirementIds: ["FR-1"] }))), selected: [] }));
const job = (sha = A, projectId = P1) => ({ projectId, projectSlug: "demo", sha, plan });
const pass = { kind: "ended", exitCode: 0, timedOut: false };
const none = (reason) => ({ kind: "no_result", reason });
const tick = () => new Promise((r) => setTimeout(r, 2));
const until = async (f) => { for (let i = 0; i < 1000; i++) { if (f()) return; await tick(); } assert.fail("never"); };

function world({ run = async () => pass, mayRun = async () => true, sweep = async () => [], store: over = {}, opt = {} } = {}) {
  const rows = new Map();
  const at = (p, s) => { const k = `${p}:${s}`; if (!rows.has(k)) rows.set(k, []); return rows.get(k); };
  const w = { calls: [], closed: [], logs: [], clock: 1_000_000_000, sweeps: 0, live: 0, most: 0 };
  w.store = {
    async record(p, row) { const e = JSON.parse(row); const l = at(p, e.commitSha); if (l.some((x) => x.testId === e.testId)) throw new EvidenceStoreError("evidence-exists"); l.push(e); },
    async evidenceOn(p, s) { return JSON.stringify(at(p, s)); }, ...over,
  };
  w.jobs = new TesterJobs({
    store: w.store, mayRun, sweep: async (signal) => { w.sweeps++; return sweep(signal); }, log: (e) => w.logs.push(e), now: () => w.clock, ...opt,
    sandboxFor: (j, mayStart) => ({
      sandbox: async (sha, entry, signal) => { if (!(await mayStart())) return none("project-stopped"); w.calls.push([j.projectId, sha[0], entry.id]); w.most = Math.max(w.most, ++w.live); try { return await run(sha, entry, signal, w); } finally { w.live--; } },
      close: async () => { w.closed.push(j.sha[0]); },
    }),
  });
  w.idle = (j) => until(() => w.jobs.state(j.projectId, j.sha).state !== "running");
  w.tests = (j) => testsState(w.jobs, w.store, j.projectId, j.sha, j.plan);
  return w;
}

test("AT9e: one job per project and commit, one at a time, in the order they were asked", async () => {
  let go; const gate = new Promise((r) => { go = r; });
  const w = world({ run: async () => { await gate; return pass; } });
  assert.equal(await w.tests(job()), "none");
  for (const j of [job(), job(), job(B), job(A, P2), job(B)]) assert.deepEqual(w.jobs.start(j), { state: "running" });
  await until(() => w.calls.length === 1);
  assert.equal(await w.tests(job()), "running");
  assert.equal(await w.tests(job(B)), "running", "a queued job counts as running");
  go();
  await w.idle(job(A, P2));
  assert.deepEqual(w.calls, [[P1, "a", "AT1"], [P1, "a", "AT2"], [P1, "b", "AT1"], [P1, "b", "AT2"], [P2, "a", "AT1"], [P2, "a", "AT2"]]);
  assert.equal(w.most, 1);
  assert.deepEqual(w.closed, ["a", "b", "a"]);
  assert.deepEqual([w.jobs.state(P1, A), await w.tests(job())], [{ state: "idle" }, "green"]);
});

test("AT9e: a failed test is red at once, and the other tests still run", async () => {
  let go; const gate = new Promise((r) => { go = r; });
  const w = world({ run: async (_s, e) => { if (e.id === "AT2") await gate; return { ...pass, exitCode: e.id === "AT1" ? 1 : 0 }; } });
  w.jobs.start(job());
  await until(() => w.calls.length === 2);
  assert.equal(await w.tests(job()), "red");
  go(); await w.idle(job());
  assert.equal(await w.tests(job()), "red");
});

test("AT9e: no result is asked again only after a wait that doubles up to an hour; what is stored is not run again", async () => {
  let well = false;
  const w = world({ run: async (_s, e) => (e.id === "AT1" || well ? pass : none("install-unknown")) });
  const waits = [];
  for (let i = 1; i <= 8; i++) {
    assert.equal(w.jobs.start(job()).state, "running");
    await w.idle(job());
    const s = w.jobs.state(P1, A);
    assert.deepEqual([s.state, s.failures, s.reason], ["waiting", i, "install-unknown"]);
    waits.push(s.until - w.clock);
    w.clock = s.until - 1;
    assert.deepEqual(w.jobs.start(job()), s, "not before its time");
    w.clock = s.until;
  }
  assert.deepEqual(waits, [1, 2, 4, 8, 16, 32].map((n) => n * FIRST_WAIT_MS).concat(MAX_WAIT_MS, MAX_WAIT_MS));
  assert.equal(w.calls.filter((c) => c[2] === "AT1").length, 1);
  assert.equal(await w.tests(job()), "none");
  // Another commit does not wait for this one.
  well = true;
  w.jobs.start(job(B)); await w.idle(job(B));
  assert.equal(await w.tests(job(B)), "green");
  w.jobs.start(job()); await w.idle(job());
  assert.deepEqual([w.jobs.state(P1, A), await w.tests(job())], [{ state: "idle" }, "green"]);
  assert.equal(w.closed.length, 10);
});

test("AT9e: a project that was paused or archived runs no further test", async () => {
  let on = true;
  const w = world({ mayRun: async () => on, run: async () => { on = false; return pass; } });
  w.jobs.start(job()); await w.idle(job());
  assert.deepEqual([w.calls.length, w.jobs.state(P1, A).reason], [1, "project-stopped"]);
});

test("AT9e: a stop ends the running test, starts nothing more and waits for the end", async () => {
  const w = world({ run: (_s, _e, signal) => new Promise((r) => signal.addEventListener("abort", () => setTimeout(() => r(none("cancelled")), 5))) });
  w.jobs.start(job()); w.jobs.start(job(B));
  await until(() => w.calls.length === 1);
  await w.jobs.stop();
  assert.deepEqual([w.calls.length, w.closed, w.live], [1, ["a"], 0]);
  assert.deepEqual([w.jobs.state(P1, A), w.jobs.state(P1, B), w.jobs.start(job())], [{ state: "idle" }, { state: "idle" }, { state: "idle" }]);
  assert.deepEqual(w.logs, []);
});

test("AT9e: a store, a sandbox or a job that fails costs only that job, and only codes are logged", async () => {
  const w = world({ run: async (sha) => { if (sha === A) throw new Error("secret text"); return none("Secret Text!"); } });
  w.jobs.start(job()); w.jobs.start(job(B)); w.jobs.start({ ...job(B, P2), plan: "{" });
  await w.idle(job(B, P2));
  assert.deepEqual([w.jobs.state(P1, A).reason, w.jobs.state(P1, B).reason, w.jobs.state(P2, B).reason], ["job-failed", "unknown", "job-failed"]);
  assert.ok(!/secret/i.test(JSON.stringify(w.logs)));
  const down = world({ store: { async evidenceOn() { throw new EvidenceStoreError("evidence-store-error"); } } });
  down.jobs.start(job()); await down.idle(job());
  assert.deepEqual([down.calls.length, down.closed.length, down.jobs.state(P1, A).reason], [0, 1, "job-failed"]);
});

test("AT9e: the sweep runs before the first job, then hourly; one that fails or leaves something holds up no job", async () => {
  const w = world({ sweep: async () => { if (w.sweeps === 1) throw new Error("x"); return w.sweeps === 2 ? ["t-1"] : []; }, run: async () => { assert.ok(w.sweeps > 0); return pass; } });
  const shas = ["1", "2", "3", "4"].map((c) => c.repeat(40));
  for (const [i, s] of shas.entries()) {
    if (i > 1) w.clock += SWEEP_EVERY_MS;
    w.jobs.start(job(s)); await w.idle(job(s));
    assert.equal(await w.tests(job(s)), "green");
  }
  assert.equal(w.sweeps, 3);
  assert.equal(w.logs.filter((l) => l.msg === "tester-sweep-incomplete").length, 2);
});

test("AT9e: a sweep that failed or left something is tried again after five minutes, then ten, doubling up to an hour", async () => {
  let clean = false, n = 0;
  const w = world({ sweep: async () => { if (clean) return []; if (w.sweeps === 1) throw new Error("x"); return ["t-1"]; } });
  /** Whether a job that starts `ms` later is preceded by a sweep. */
  const sweptAfter = async (ms) => {
    w.clock += ms;
    const before = w.sweeps, j = job((n++).toString(16).padStart(40, "0"));
    w.jobs.start(j); await w.idle(j);
    return w.sweeps > before;
  };
  assert.equal(await sweptAfter(0), true);
  for (const wait of [1, 2, 4, 8, 12, 12].map((k) => k * RESWEEP_MS)) assert.deepEqual([await sweptAfter(wait - 1), await sweptAfter(1)], [false, true]);
  clean = true;
  assert.deepEqual([await sweptAfter(SWEEP_EVERY_MS), await sweptAfter(SWEEP_EVERY_MS - 1)], [true, false]);
  clean = false; // after a clean one the short wait is back
  assert.deepEqual([await sweptAfter(1), await sweptAfter(RESWEEP_MS)], [true, true]);
});

test("AT9e: a stop reaches a sweep that is under way, and no sandbox run follows it", async () => {
  const w = world({ sweep: (signal) => new Promise((r) => signal.addEventListener("abort", () => r(["t-1"]))) });
  w.jobs.start(job());
  await until(() => w.sweeps === 1);
  await w.jobs.stop();
  assert.deepEqual([w.calls, w.logs, w.jobs.state(P1, A)], [[], [], { state: "idle" }]);
});

test("AT9e: a log that throws ends no other job; a job is the caller's object as it was when it was asked", async () => {
  const w = world({ run: async (sha) => (sha === A ? none("x") : pass), opt: { log: () => { throw new Error("log"); } } });
  const b = job(B);
  w.jobs.start(job()); w.jobs.start(b); b.sha = A; b.plan = "{";
  await w.idle(job(B));
  assert.deepEqual([w.jobs.state(P1, A).reason, await w.tests(job(B))], ["x", "green"]);
});

test("AT9e: a job that ends while its state is asked is never `none`; the waits kept are bounded", async () => {
  let go; const gate = new Promise((r) => { go = r; });
  const w = world({ run: async () => { await gate; return pass; } });
  w.jobs.start(job());
  await until(() => w.calls.length === 1);
  const slow = { evidenceOn: async (p, s) => { const before = await w.store.evidenceOn(p, s); go(); await w.idle(job()); return before; } };
  assert.equal(await testsState(w.jobs, slow, P1, A, plan), "running");
  const many = world({ run: async () => none("x") });
  const sha = (i) => i.toString(16).padStart(40, "0");
  for (let i = 0; i <= 1_000; i++) many.jobs.start(job(sha(i)));
  await many.idle(job(sha(1_000)));
  assert.deepEqual([0, 1, 1_000].map((i) => many.jobs.state(P1, sha(i)).state), ["idle", "waiting", "waiting"]);
});
