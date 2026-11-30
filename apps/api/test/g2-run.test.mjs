// DEVOS-258 (docs/modules/G2-run.md): the G2 run's seed, report and CLI over an in-memory store (AT1–AT4).
import { test } from "node:test";
import assert from "node:assert/strict";
import { g2Report, g2Phase, g2Step, g2SeedAllowed, PrismaG2Store, G2_SLUG, G2_APPROVE, G2_REJECT, G2_PLAN } from "../dist/g2-run.js";
import { g2Cli, parseG2Command } from "../dist/g2-run-cli.js";

const ON = { DEVOS_LINEAR_SYNC: "on", DEVOS_LINEAR_SYNC_PROJECTS: `other-app,${G2_SLUG}` };
const P = "11111111-2222-4333-8444-555555555555";

/** An in-memory store with the same shape as PrismaG2Store; `raiseCard` blocks the task, as M2.3's raise does. */
function memStore() {
  const s = { project: null, owned: false, tasks: [], cards: [], linear: { projectRows: 0, active: 0 }, lastScan: null, seeds: 0, raises: 0 };
  let lock = Promise.resolve();
  const store = {
    s,
    // Serialises like the advisory lock: each holder runs after the previous one has finished.
    room: () => true,
    holds: 0,
    // Like the Prisma store: true while the project does not exist yet or is still unarchived (Codex PR280-r1, PR283-r1).
    async holdLifecycle(id) { store.holds++; store.lockedId = id; return !s.project || (s.project.stage === "building" && !s.project.archivedAt); },
    exclusive(fn) { const run = lock.then(fn); lock = run.catch(() => {}); return run; },
    async rows() {
      if (!s.project) return { project: null, owned: false, cards: [], linear: { projectRows: 0, active: 0 }, lastScan: null };
      return {
        project: { ...s.project },
        owned: s.owned,
        cards: s.cards.map((c) => ({ action: c.action, id: c.id, status: c.status, taskStatus: s.tasks.find((t) => t.id === c.taskId)?.status ?? null })),
        linear: { ...s.linear },
        lastScan: s.lastScan,
      };
    },
    async seedProject() {
      if (s.project) return { projectId: s.project.id, created: false, tasks: {} };
      s.seeds++;
      s.project = { id: P, stage: "building" };
      s.owned = true;
      s.tasks = G2_PLAN.tasks.map((t, i) => ({ id: `task-${i}`, action: t.action, status: "ready" }));
      return { projectId: P, created: true, tasks: Object.fromEntries(s.tasks.map((t) => [t.action, t.id])) };
    },
    async raiseCard(_p, action, taskId) {
      await new Promise((r) => setImmediate(r)); // a real raise is a separate round trip: let an overlapping step run
      s.raises++;
      const id = `card-${s.raises}`;
      s.cards.push({ action, id, status: "pending", taskId });
      s.tasks.find((t) => t.id === taskId).status = "blocked";
      return id;
    },
  };
  return store;
}
const decide = (st, action, status) => {
  const c = st.s.cards.find((x) => x.action === action);
  c.status = status;
  if (status === "approved") st.s.tasks.find((t) => t.id === c.taskId).status = "ready";
};

test("AT1: step seeds once when the mirror is on and the slug is allow-listed: 1 project, 2 tasks, 2 pending cards", async () => {
  const st = memStore();
  const r = await g2Step(st, ON);
  assert.equal(st.s.seeds, 1);
  assert.equal(st.s.tasks.length, 2);
  assert.deepEqual(st.s.cards.map((c) => [c.action, c.status]), [[G2_APPROVE, "pending"], [G2_REJECT, "pending"]]);
  assert.ok(st.s.tasks.every((t) => t.status === "blocked"), "each card blocks its task");
  assert.deepEqual([r.phase, r.code, r.exit, r.projectId], ["waiting-cards", "waiting-cards", 3, P]);
  const again = await g2Step(st, ON);
  assert.equal(st.s.seeds, 1, "a second step creates nothing");
  assert.equal(st.s.raises, 2, "no card is raised twice");
  assert.equal(again.projectId, P);
});

test("AT1 (Codex PR278-r3): overlapping steps are serialised by the run's lock: one seed, two cards, no half-seeded report", async () => {
  const st = memStore();
  const rs = await Promise.all([g2Step(st, ON), g2Step(st, ON), g2Step(st, ON)]);
  assert.deepEqual([st.s.seeds, st.s.raises], [1, 2]);
  for (const r of rs) assert.deepEqual([r.phase, r.code, r.exit], ["waiting-cards", "waiting-cards", 3], "never fail-cards-missing while the first step raises");
  // Without the lock the same overlap reads the seed before its cards (the r3 race), which the lock exists to prevent.
  const raw = memStore();
  raw.exclusive = (fn) => fn();
  const unlocked = await Promise.all([g2Step(raw, ON), g2Step(raw, ON)]);
  assert.ok(unlocked.some((r) => r.code === "fail-cards-missing"), "the fake reproduces the race when unlocked");
});

test("AT1 (Codex PR278-r4): no store call starts unless it can finish before the run's lock is released", async () => {
  const t = 40; // per-call timeout (ms); the lock transaction lives 12x that
  const calls = [];
  const db = {
    async $transaction(fn, o) {
      calls.push(o);
      return fn({ $queryRaw: async (strings) => { if (strings.join("").includes("pg_advisory_xact_lock")) await new Promise((r) => setTimeout(r, 11 * t)); return [{}]; } });
    },
  };
  const store = new PrismaG2Store(db, async () => ({ id: "x" }), t);
  // The lock wait used 11 of the 12 per-call timeouts, so a call bounded by 2 of them would outlive the lock: refused.
  await assert.rejects(store.exclusive(() => store.rows()), /g2-run-error/);
  assert.deepEqual(calls, [{ timeout: 12 * t, maxWait: t }], "only the lock transaction started; rows() never opened one");
  // After the lock is released, the store is unguarded again (a later exclusive gets its own deadline).
  assert.equal(store.deadline, null);
});

test("AT1 (pre-review): a step that cannot fit the seed, both raises and the final read writes nothing", async () => {
  const st = memStore();
  st.room = (n) => n < 5;
  assert.deepEqual(await g2Step(st, ON), { phase: "not-seeded", code: "g2-run-busy", exit: 3 });
  assert.deepEqual([st.s.seeds, st.s.raises], [0, 0]);
  st.room = () => true;
  assert.equal((await g2Step(st, ON)).phase, "waiting-cards", "a later step seeds");
});

test("AT1 (Codex PR283-r1): the lifecycle lock is taken on the new project's id before the seed, and held for both raises", async () => {
  const st = memStore();
  const seed = st.seedProject;
  let seededId;
  st.seedProject = async (id) => { assert.equal(st.holds, 1, "locked before the project exists"); assert.equal(st.s.project, null); seededId = id; return seed(id); };
  const raise = st.raiseCard;
  st.raiseCard = async (...a) => { assert.equal(st.holds, 1, "raised under the same lifecycle lock"); return raise(...a); };
  const r = await g2Step(st, ON);
  assert.match(seededId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(st.lockedId, seededId, "the lock is on the id the seed then uses");
  assert.deepEqual([st.s.seeds, st.s.raises, r.phase], [1, 2, "waiting-cards"]);
  // An existing project is only reported: no lifecycle lock, no seed, no raise.
  await g2Step(st, ON);
  assert.deepEqual([st.holds, st.s.seeds, st.s.raises], [1, 1, 2]);
});

test("AT1 (Codex PR280-r1): the Prisma store takes the lifecycle lock in the run's lock transaction and re-reads the stage", async () => {
  const seen = [];
  let stage = { stage: "building", archivedAt: null };
  const lockTx = {
    $queryRaw: async () => [{}],
    $queryRawUnsafe: async (sql, id) => { seen.push([sql, id]); return [{}]; },
    project: { findUnique: async ({ where }) => { seen.push(["read", where.id]); return stage; } },
  };
  const db = { $transaction: async (fn) => fn(lockTx) };
  const store = new PrismaG2Store(db, async () => ({ id: "x" }), 40);
  await assert.rejects(store.holdLifecycle(P), /g2-run-error/, "only inside exclusive");
  assert.equal(await store.exclusive(() => store.holdLifecycle(P)), true);
  assert.deepEqual(seen, [["SELECT 1 AS locked FROM (SELECT pg_advisory_xact_lock(hashtext('devos:provision'), hashtext($1::text))) AS l", P], ["read", P]]);
  stage = null;
  assert.equal(await store.exclusive(() => store.holdLifecycle(P)), true, "Codex PR283-r1: a project that does not exist yet");
  for (const s of [{ stage: "archived", archivedAt: new Date() }, { stage: "building", archivedAt: new Date() }]) {
    stage = s;
    assert.equal(await store.exclusive(() => store.holdLifecycle(P)), false, JSON.stringify(s));
  }
});

test("AT1: with the mirror off or the slug not listed, step creates nothing and reports g2-run-off", async () => {
  for (const env of [{}, { DEVOS_LINEAR_SYNC: "on" }, { DEVOS_LINEAR_SYNC: "on", DEVOS_LINEAR_SYNC_PROJECTS: "other-app" }, { DEVOS_LINEAR_SYNC: "off", DEVOS_LINEAR_SYNC_PROJECTS: G2_SLUG }, { DEVOS_LINEAR_SYNC: "on", DEVOS_LINEAR_SYNC_PROJECTS: `${G2_SLUG},,x` }]) {
    const st = memStore();
    assert.equal(g2SeedAllowed(env), false, JSON.stringify(env));
    assert.deepEqual(await g2Step(st, env), { phase: "not-seeded", code: "g2-run-off", exit: 3 });
    assert.equal(st.s.seeds, 0);
    assert.equal(st.s.raises, 0);
  }
});

test("AT1 (Codex PR278-r1): cards are raised only right after the run's own seed; an existing project is only reported", async () => {
  // A crash between the seed and the raises: the step never raises later (no read-then-raise race); it is a failure.
  const st = memStore();
  await st.seedProject();
  await st.raiseCard(P, G2_APPROVE, "task-0");
  const r = await g2Step(st, ON);
  assert.equal(st.s.raises, 1, "the missing card is not raised again");
  assert.deepEqual([r.code, r.exit], ["fail-cards-missing", 1]);
  // A project with the slug that this run did not seed (no `g2-run.seeded` marker) is never touched or used as evidence.
  const other = memStore();
  other.s.project = { id: P, stage: "building" };
  other.s.tasks = [{ id: "theirs", action: G2_APPROVE, status: "ready" }];
  const o = await g2Step(other, ON);
  // Codex PR280-r5: the line is fixed and carries none of that project's data (no id, no cards, tasks or counts).
  assert.deepEqual(o, { phase: "fail", code: "fail-slug-taken", exit: 1 });
  assert.deepEqual([other.s.seeds, other.s.raises, other.s.tasks[0].status], [0, 0, "ready"]);
  // A purged run is reported, never seeded or raised again.
  const done = memStore();
  await g2Step(done, ON);
  done.s.project.stage = "purged";
  await g2Step(done, ON);
  assert.deepEqual([done.s.seeds, done.s.raises], [1, 2]);
});

/** AT2 (design note): every report's phase equals g2Phase of the line's own evidence. */
async function rep(st) {
  const r = g2Report(await st.rows());
  if (r.stage !== undefined) {
    const { phase, code, exit, projectId, ...evidence } = r;
    assert.deepEqual(g2Phase(evidence), { phase, code, exit }, `recomputed ${code}`);
  }
  return r;
}

test("AT2: the phase follows the stored rows through to done", async () => {
  const st = memStore();
  assert.deepEqual((await rep(st)), { phase: "not-seeded", code: "not-seeded", exit: 3 });
  await g2Step(st, ON);
  assert.equal((await rep(st)).phase, "waiting-cards");
  decide(st, G2_APPROVE, "approved");
  assert.equal((await rep(st)).phase, "waiting-cards", "one card still pending");
  decide(st, G2_REJECT, "rejected");
  let r = (await rep(st));
  assert.deepEqual([r.phase, r.cards, r.tasks], ["waiting-linear", { [G2_APPROVE]: "approved", [G2_REJECT]: "rejected" }, { [G2_APPROVE]: "ready", [G2_REJECT]: "blocked" }]);
  st.s.linear = { projectRows: 1, active: 3 };
  assert.equal((await rep(st)).phase, "waiting-purge");
  st.s.project.stage = "archived";
  st.s.linear.active = 0;
  assert.equal((await rep(st)).phase, "waiting-purge");
  st.s.project.stage = "purged";
  st.s.lastScan = { hits: 0, errors: 0 };
  r = (await rep(st));
  assert.deepEqual([r.phase, r.code, r.exit, r.linearProjectRows, r.linearActive, r.scanHits, r.scanErrors], ["done", "pass", 0, 1, 0, 0, 0]);
});

test("AT2: a project archived before Linear mirrored it waits, named, and fails if it is purged that way", async () => {
  const st = memStore();
  await g2Step(st, ON);
  decide(st, G2_APPROVE, "approved"); decide(st, G2_REJECT, "rejected");
  st.s.project.stage = "archived";
  assert.deepEqual([(await rep(st)).phase, (await rep(st)).code], ["waiting-linear", "archived-before-linear"]);
  st.s.project.stage = "purged";
  st.s.lastScan = { hits: 0, errors: 0 };
  assert.equal((await rep(st)).code, "fail-linear-never-created");
});

test("AT3: contradictions are fail-*, never done", async () => {
  const done = async () => {
    const st = memStore();
    await g2Step(st, ON);
    decide(st, G2_APPROVE, "approved"); decide(st, G2_REJECT, "rejected");
    st.s.linear = { projectRows: 1, active: 0 };
    st.s.lastScan = { hits: 0, errors: 0 };
    st.s.project.stage = "purged";
    return st;
  };
  const cases = [
    ["wrong-answer", (st) => { st.s.cards[0].status = "rejected"; }],
    ["wrong-answer", (st) => { st.s.cards[1].status = "approved"; }],
    ["task-not-blocked", (st) => { st.s.tasks[1].status = "ready"; }],
    ["task-not-ready", (st) => { st.s.tasks[0].status = "blocked"; }],
    ["card-expired", (st) => { st.s.cards[1].status = "expired"; }],
    ["scan-leftovers", (st) => { st.s.lastScan = { hits: 2, errors: 0 }; }],
    ["scan-leftovers", (st) => { st.s.lastScan = { hits: 0, errors: 1 }; }],
    ["scan-missing", (st) => { st.s.lastScan = null; }],
    ["linear-still-active", (st) => { st.s.linear.active = 1; }],
    ["linear-never-created", (st) => { st.s.linear = { projectRows: 0, active: 0 }; }],
    ["task-not-ready", (st) => { st.s.tasks[0].status = "running"; }],
    ["task-not-ready", (st) => { st.s.tasks[0].status = "done"; }],
    ["cards-missing", (st) => { st.s.cards = st.s.cards.slice(0, 1); }],
    ["slug-taken", (st) => { st.s.owned = false; }],
  ];
  for (const [code, mutate] of cases) {
    const st = await done();
    mutate(st);
    const r = g2Report(await st.rows());
    assert.deepEqual([r.code, r.exit, r.phase], [`fail-${code}`, 1, "fail"], code);
    // Design note (decision 4): the phase is a function of the line's own evidence, so a reader can recompute it.
    const { phase, code: c, exit, projectId, ...evidence } = r;
    assert.deepEqual(g2Phase(evidence), { phase, code: c, exit }, `recomputed ${code}`);
  }
  // Pre-review r5: active Linear child rows without the project row contradict (decided or still waiting on cards).
  for (const undecided of [false, true]) {
    const st = await done();
    st.s.project.stage = "building";
    st.s.lastScan = null;
    st.s.linear = { projectRows: 0, active: 2 };
    if (undecided) { st.s.cards[1].status = "pending"; }
    const r = g2Report(await st.rows());
    assert.deepEqual([r.code, r.exit], ["fail-linear-orphan-rows", 1], `undecided=${undecided}`);
  }
  // A failed purge saves its scan and leaves the project archived: that is a failure too, not a wait.
  const arch = await done();
  arch.s.project.stage = "archived";
  arch.s.lastScan = { hits: 1, errors: 0 };
  assert.deepEqual([g2Report(await arch.rows()).code, g2Report(await arch.rows()).exit], ["fail-scan-leftovers", 1]);
  const pend = memStore();
  await g2Step(pend, ON);
  pend.s.tasks[0].status = "ready";
  assert.equal(g2Report(await pend.rows()).code, "fail-task-not-blocked", "a pending card whose task is not blocked");
});

test("AT4: the CLI prints fixed codes, ids and counts only; errors are reduced to a fixed code", async () => {
  const st = memStore();
  const KEY = "lin_api_TESTONLY_not_a_real_key_0123456789";
  const env = { ...ON, LINEAR_KEY_FOR_TEST: KEY };
  const r = await g2Cli(["step"], async () => st, env);
  const text = JSON.stringify(r.out);
  assert.equal(r.code, 3);
  assert.equal(r.out.command, "step");
  for (const t of G2_PLAN.tasks) {
    assert.ok(!text.includes(t.title), "no task title");
    assert.ok(!text.includes(t.reason), "no card text");
  }
  assert.ok(!text.includes(KEY));
  assert.deepEqual(Object.keys(r.out).sort(), ["cards", "code", "command", "exit", "linearActive", "linearProjectRows", "owned", "phase", "projectId", "stage", "tasks"]);
  const boom = await g2Cli(["report"], async () => ({ room: () => true, exclusive: (fn) => fn(), rows: async () => { throw new Error(`connect failed password=${KEY}`); } }), env);
  assert.deepEqual(boom, { code: 1, out: { command: "report", error: "g2-run-error" } });
  const fixed = await g2Cli(["step"], async () => ({ room: () => true, exclusive: (fn) => fn(), rows: async () => { throw new Error("g2-run-seed-failed"); } }), env);
  assert.deepEqual(fixed.out, { command: "step", error: "g2-run-seed-failed" });
  const near = await g2Cli(["step"], async () => ({ room: () => true, exclusive: (fn) => fn(), rows: async () => { throw new Error("g2-run-connect-refused-hunter2"); } }), env);
  assert.deepEqual(near.out, { command: "step", error: "g2-run-error" }, "only the fixed list, not the prefix");
  assert.deepEqual(await g2Cli(["seed"], async () => st, env), { code: 2, out: { error: "usage", usage: "g2-run-cli.js report|step" } });
  assert.equal(parseG2Command(["report", "x"]), null);
  assert.equal(parseG2Command([]), null);
});

test("AT1 (Codex PR280-r5): the Prisma store reads a foreign project's ownership only, and nothing else of it", async () => {
  const touched = [];
  const model = (name, impl) => new Proxy({}, { get: (_t, op) => (...a) => { touched.push(`${name}.${String(op)}`); return impl(String(op), ...a); } });
  const tx = {
    $queryRaw: async () => [{ statement_timeout: "10000" }],
    project: model("project", (op) => (op === "findUnique" ? { id: P, stage: "building" } : null)),
    auditEvent: model("auditEvent", (op, q) => (op === "count" && q.where.action === "g2-run.seeded" ? 0 : (() => { throw new Error(`unexpected auditEvent.${op}`); })())),
    approval: model("approval", () => { throw new Error("approval read"); }),
    taskBlocker: model("taskBlocker", () => { throw new Error("taskBlocker read"); }),
    resource: model("resource", () => { throw new Error("resource read"); }),
  };
  const db = { $transaction: async (fn) => fn(tx) };
  const store = new PrismaG2Store(db, async () => { throw new Error("no raise"); });
  const rows = await store.rows();
  assert.deepEqual(touched, ["project.findUnique", "auditEvent.count"]);
  assert.deepEqual(g2Report(rows), { phase: "fail", code: "fail-slug-taken", exit: 1 });
});
