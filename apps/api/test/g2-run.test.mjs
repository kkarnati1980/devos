// DEVOS-260/266 (docs/modules/G2-run.md, parts 1a and 1b): the G2 run's report and the CLI's output shape (AT2–AT4),
// and the step over an in-memory session plus the Prisma store over a fake database (AT1). Postgres: test-db (AT5).
import { test } from "node:test";
import assert from "node:assert/strict";
import { g2Report, g2Phase, g2Evidence, g2SeedAllowed, g2Step, g2ReadReport, g2RowsFromSql, PrismaG2Store, G2_ROWS_SQL, G2_SLUG, G2_APPROVE, G2_REJECT, G2_PLAN } from "../dist/g2-run.js";
import { g2Cli, g2ErrorCode, parseG2Command, G2_ERRORS, G2_DEADLINE_MS, G2_CLOSE_MS, G2_TX_LIMIT_MS } from "../dist/g2-run-cli.js";

const ON = { DEVOS_LINEAR_SYNC: "on", DEVOS_LINEAR_SYNC_PROJECTS: `other-app,${G2_SLUG}` };
const P = "11111111-2222-4333-8444-555555555555";

/**
 * Stored rows in memory, in the shape part 1b's store returns (`G2Rows`). `seed()` is the state right after a step's
 * seed: the run's marker, two tasks, two pending cards, each blocking its task.
 */
function memStore() {
  const s = { project: null, owned: false, tasks: [], cards: [], linear: { projectRows: 0, active: 0 }, lastScan: null };
  return {
    s,
    seed() {
      s.project = { id: P, stage: "building" };
      s.owned = true;
      s.tasks = G2_PLAN.tasks.map((t, i) => ({ id: `task-${i}`, action: t.action, status: "blocked" }));
      s.cards = s.tasks.map((t, i) => ({ action: t.action, id: `card-${i + 1}`, status: "pending", taskId: t.id }));
    },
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
  };
}
const decide = (st, action, status) => {
  const c = st.s.cards.find((x) => x.action === action);
  c.status = status;
  if (status === "approved") st.s.tasks.find((t) => t.id === c.taskId).status = "ready";
};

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
  st.seed();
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
  st.seed();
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
    st.seed();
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
    // Codex PR287-r2: a negative or fractional count is never "zero left".
    ["bad-count", (st) => { st.s.lastScan = { hits: -1, errors: 0 }; }],
    ["bad-count", (st) => { st.s.lastScan = { hits: 0, errors: -1 }; }],
    ["bad-count", (st) => { st.s.linear.active = -1; }],
    ["bad-count", (st) => { st.s.linear.projectRows = 1.5; }],
    ["bad-count", (st) => { st.s.lastScan = { hits: 0, errors: Number.NaN }; }],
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
  pend.seed();
  pend.s.tasks[0].status = "ready";
  assert.equal(g2Report(await pend.rows()).code, "fail-task-not-blocked", "a pending card whose task is not blocked");
});

test("AT4: the CLI prints fixed codes, ids and counts only; errors are reduced to a fixed code", async () => {
  const st = memStore();
  st.seed();
  const KEY = "lin_api_TESTONLY_not_a_real_key_0123456789";
  // A seeded fake key in the environment and in the card text's place: neither may reach the line.
  process.env.LINEAR_KEY_FOR_TEST = KEY;
  try {
    const r = await g2Cli(["step"], async () => g2Report(await st.rows()));
    const text = JSON.stringify(r.out);
    assert.equal(r.code, 3);
    assert.equal(r.out.command, "step");
    for (const t of G2_PLAN.tasks) {
      assert.ok(!text.includes(t.title), "no task title");
      assert.ok(!text.includes(t.reason), "no card text");
    }
    assert.ok(!text.includes(KEY));
    assert.deepEqual(Object.keys(r.out).sort(), ["cards", "code", "command", "exit", "linearActive", "linearProjectRows", "owned", "phase", "projectId", "stage", "tasks"]);
    // Only fixed codes, ids and counts: every string value is a known code, the project id or a card/task status.
    const STATUSES = new Set(["pending", "approved", "rejected", "expired", "blocked", "ready", "missing", "building", "archived", "purged"]);
    const strings = [r.out.command, r.out.phase, r.out.code, r.out.stage, r.out.projectId, ...Object.values(r.out.cards), ...Object.values(r.out.tasks), ...Object.keys(r.out.cards), ...Object.keys(r.out.tasks)];
    for (const v of strings) assert.ok(v === P || v === "step" || v === G2_APPROVE || v === G2_REJECT || STATUSES.has(v) || /^(?:waiting-[a-z-]+|fail-[a-z-]+|fail|done|pass|not-seeded|archived-before-linear)$/.test(v), String(v));
    // Card text injected into a row's status never passes through as free text: the evidence keeps only what the rows hold,
    // and the report never reads the card's reason or the task's title at all (they are not in G2Rows).
    assert.ok(!("reason" in (await st.rows()).cards[0]));
    const boom = await g2Cli(["report"], async () => { throw new Error(`connect failed password=${KEY}`); });
    assert.deepEqual(boom, { code: 1, out: { command: "report", error: "g2-run-error" } });
    const fixed = await g2Cli(["report"], async () => { throw new Error("g2-run-seed-failed"); });
    assert.deepEqual(fixed.out, { command: "report", error: "g2-run-seed-failed" });
    // Codex PR290-r8: in a step, only the in-transaction not-wired code is a known failure; every other error is an unknown outcome.
    assert.deepEqual((await g2Cli(["step"], async () => { throw new Error("g2-run-not-wired"); })).out, { command: "step", error: "g2-run-not-wired" });
    assert.deepEqual((await g2Cli(["step"], async () => { throw new Error("g2-run-seed-failed"); })).out, { command: "step", error: "g2-run-outcome-unknown" });
    const near = await g2Cli(["step"], async () => { throw new Error("g2-run-connect-refused-hunter2"); });
    assert.deepEqual(near.out, { command: "step", error: "g2-run-outcome-unknown" }, "only the fixed list, not the prefix; an unrecognised error in a step leaves its outcome unknown (Codex PR290-r8)");
    assert.deepEqual((await g2Cli(["step"], async () => { throw new Error("Connection terminated unexpectedly"); })).out, { command: "step", error: "g2-run-outcome-unknown" }, "a dropped COMMIT acknowledgement is not a known failure");
    assert.equal(g2ErrorCode("g2-run-error"), "g2-run-error", "a thrown non-Error is the generic code");
    assert.equal(g2ErrorCode({ message: "g2-run-seed-failed" }), "g2-run-error");
    assert.deepEqual([...G2_ERRORS], ["g2-run-seed-failed", "g2-run-not-wired", "g2-run-error", "g2-run-outcome-unknown"]);
    let ran = false;
    assert.deepEqual(await g2Cli(["seed"], async () => { ran = true; return g2Report(await st.rows()); }), { code: 2, out: { error: "usage", usage: "g2-run-cli.js report|step" } });
    assert.equal(ran, false, "a usage error runs nothing");
    assert.equal(parseG2Command(["report", "x"]), null);
    assert.equal(parseG2Command([]), null);
    assert.equal(parseG2Command(["report"]), "report");
  } finally {
    delete process.env.LINEAR_KEY_FOR_TEST;
  }
});

test("AT4 (Codex PR287-r1): a fake key seeded into every text field of the rows never reaches a successful report line", async () => {
  const KEY = "lin_api_TESTONLY_not_a_real_key_0123456789";
  const st = memStore();
  st.seed();
  decide(st, G2_APPROVE, "approved"); decide(st, G2_REJECT, "rejected");
  st.s.linear = { projectRows: 1, active: 2 };
  const clean = await st.rows();
  // Every text the rows could carry, as card text, names, reasons and stray keys, plus a card for another action.
  const dirty = {
    ...clean,
    project: { ...clean.project, name: KEY, slug: KEY },
    cards: [...clean.cards.map((c) => ({ ...c, reason: KEY, target: `x ${KEY}`, title: KEY })), { action: KEY, id: KEY, status: KEY, taskStatus: KEY }],
    lastScan: null,
    note: KEY,
  };
  const ok = await g2Cli(["report"], async () => g2Report(dirty));
  assert.deepEqual([ok.code, ok.out.phase], [3, "waiting-purge"]);
  assert.ok(!JSON.stringify(ok.out).includes(KEY), "no text of the rows reaches the line");
  // A status field itself is free text in the rows: an unknown value is written as `unknown` and fails the run.
  for (const where of ["stage", "card", "task"]) {
    const bad = structuredClone(clean);
    if (where === "stage") bad.project.stage = KEY;
    if (where === "card") bad.cards[0].status = KEY;
    if (where === "task") bad.cards[1].taskStatus = KEY;
    const r = await g2Cli(["report"], async () => g2Report(bad));
    assert.deepEqual([r.code, r.out.code], [1, "fail-unknown-status"], where);
    assert.ok(!JSON.stringify(r.out).includes(KEY), where);
    const { command, phase, code, exit, projectId, ...ev } = r.out;
    assert.deepEqual(g2Phase(ev), { phase, code, exit }, "recomputed from the line's own evidence");
  }
});

test("AT4: a foreign project with the slug yields the fixed four-key line, with no id and no evidence", async () => {
  const st = memStore();
  st.seed();
  st.s.owned = false;
  st.s.linear = { projectRows: 4, active: 4 };
  st.s.lastScan = { hits: 3, errors: 0 };
  const r = await g2Cli(["report"], async () => g2Report(await st.rows()));
  assert.deepEqual(r, { code: 1, out: { command: "report", phase: "fail", code: "fail-slug-taken", exit: 1 } });
});

test("decision 6: seeding is allowed only with the mirror on and the slug on its allow-list", () => {
  assert.equal(g2SeedAllowed(ON), true);
  assert.equal(g2SeedAllowed({ DEVOS_LINEAR_SYNC: "off", DEVOS_LINEAR_SYNC_PROJECTS: G2_SLUG }), false);
  assert.equal(g2SeedAllowed({ DEVOS_LINEAR_SYNC: "on" }), false);
  assert.equal(g2SeedAllowed({ DEVOS_LINEAR_SYNC: "on", DEVOS_LINEAR_SYNC_PROJECTS: "other-app" }), false);
  assert.equal(g2SeedAllowed({ DEVOS_LINEAR_SYNC: "on", DEVOS_LINEAR_SYNC_PROJECTS: `${G2_SLUG}-x` }), false);
});

test("M2.6-d AT-d5: the fail-closed `listed` mode also allows seeding, and only with the slug on a valid list", () => {
  assert.equal(g2SeedAllowed({ DEVOS_LINEAR_SYNC: "listed", DEVOS_LINEAR_SYNC_PROJECTS: G2_SLUG }), true);
  assert.equal(g2SeedAllowed({ DEVOS_LINEAR_SYNC: "listed", DEVOS_LINEAR_SYNC_PROJECTS: `other-app,${G2_SLUG}` }), true);
  for (const raw of [undefined, "", "  ", "other-app", `${G2_SLUG},`, `${G2_SLUG},${G2_SLUG}`]) {
    const env = raw === undefined ? { DEVOS_LINEAR_SYNC: "listed" } : { DEVOS_LINEAR_SYNC: "listed", DEVOS_LINEAR_SYNC_PROJECTS: raw };
    assert.equal(g2SeedAllowed(env), false, JSON.stringify(raw));
  }
  assert.equal(g2SeedAllowed({ DEVOS_LINEAR_SYNC: "Listed", DEVOS_LINEAR_SYNC_PROJECTS: G2_SLUG }), false);
});

test("M2.6-e AT13: `listed:<slugs>` allows seeding only with the slug in that one value", () => {
  assert.equal(g2SeedAllowed({ DEVOS_LINEAR_SYNC: `listed:${G2_SLUG}` }), true);
  assert.equal(g2SeedAllowed({ DEVOS_LINEAR_SYNC: `listed:${G2_SLUG}`, DEVOS_LINEAR_SYNC_PROJECTS: "other-app" }), true);
  assert.equal(g2SeedAllowed({ DEVOS_LINEAR_SYNC: "listed:other-app", DEVOS_LINEAR_SYNC_PROJECTS: G2_SLUG }), false, "the second setting is ignored");
  for (const v of ["listed:", `listed:${G2_SLUG},`, `Listed:${G2_SLUG}`]) assert.equal(g2SeedAllowed({ DEVOS_LINEAR_SYNC: v, DEVOS_LINEAR_SYNC_PROJECTS: G2_SLUG }), false, v);
});

test("AT2: g2Evidence keeps only this run's two actions, and a card with no linked task is `missing`", () => {
  const e = g2Evidence({ project: { id: P, stage: "building" }, owned: true, linear: { projectRows: 0, active: 0 }, lastScan: null,
    cards: [{ action: G2_APPROVE, id: "c1", status: "pending", taskStatus: null }, { action: "other.action", id: "c2", status: "approved", taskStatus: "ready" }] });
  assert.deepEqual([e.cards, e.tasks], [{ [G2_APPROVE]: "pending" }, { [G2_APPROVE]: "missing" }]);
  assert.equal(g2Phase(e).code, "fail-task-not-blocked");
});

test("AT3 (decision 4): answering the cards after the archive gives the same phase as answering before it", async () => {
  const before = memStore(); before.seed();
  decide(before, G2_APPROVE, "approved"); decide(before, G2_REJECT, "rejected");
  before.s.linear = { projectRows: 1, active: 0 };
  before.s.project.stage = "archived";
  const after = memStore(); after.seed();
  after.s.linear = { projectRows: 1, active: 0 };
  after.s.project.stage = "archived";
  decide(after, G2_APPROVE, "approved"); decide(after, G2_REJECT, "rejected");
  assert.deepEqual(g2Report(await after.rows()), g2Report(await before.rows()));
  assert.equal(g2Report(await after.rows()).phase, "waiting-purge");
});

test("AT3/AT4 (Codex PR287-r3): a malformed stored count fails and never reaches the line as anything but -1", async () => {
  const KEY = "lin_api_TESTONLY_not_a_real_key_0123456789";
  for (const [where, set] of [["scan without counts", (st) => { st.s.lastScan = {}; }], ["text scan count", (st) => { st.s.lastScan = { hits: KEY, errors: 0 }; }], ["text linear count", (st) => { st.s.linear.active = KEY; }], ["null count", (st) => { st.s.linear.projectRows = null; }]]) {
    const st = memStore(); st.seed();
    decide(st, G2_APPROVE, "approved"); decide(st, G2_REJECT, "rejected");
    st.s.linear = { projectRows: 1, active: 0 };
    st.s.project.stage = "archived";
    set(st);
    const r = await g2Cli(["report"], async () => g2Report(await st.rows()));
    assert.deepEqual([r.code, r.out.code], [1, "fail-bad-count"], where);
    assert.ok(!JSON.stringify(r.out).includes(KEY), where);
    for (const k of ["linearProjectRows", "linearActive", "scanHits", "scanErrors"]) if (k in r.out) assert.equal(typeof r.out[k], "number", `${where}: ${k}`);
  }
});

test("AT3 (Codex PR287-r4): g2Phase itself fails any stage or status outside the enums, not only `unknown`", () => {
  const e = { stage: "archived", owned: true, cards: { [G2_APPROVE]: "approved", [G2_REJECT]: "rejected" }, tasks: { [G2_APPROVE]: "ready", [G2_REJECT]: "blocked" }, linearProjectRows: 1, linearActive: 0 };
  assert.equal(g2Phase(e).code, "waiting-purge");
  for (const bad of [{ ...e, stage: "gone" }, { ...e, stage: "" }, { ...e, cards: { ...e.cards, [G2_APPROVE]: "APPROVED" } }, { ...e, tasks: { ...e.tasks, [G2_REJECT]: "x" } }, { ...e, tasks: { ...e.tasks, [G2_REJECT]: 1 } }]) {
    assert.deepEqual(g2Phase(bad), { phase: "fail", code: "fail-unknown-status", exit: 1 }, JSON.stringify(bad));
  }
});

test("AT3 (Codex PR287-r2): one scan count without the other is a bad count", () => {
  const e = { stage: "purged", owned: true, cards: { [G2_APPROVE]: "approved", [G2_REJECT]: "rejected" }, tasks: { [G2_APPROVE]: "ready", [G2_REJECT]: "blocked" }, linearProjectRows: 1, linearActive: 0 };
  assert.equal(g2Phase({ ...e, scanHits: 0, scanErrors: 0 }).code, "pass");
  assert.equal(g2Phase({ ...e, scanHits: 0 }).code, "fail-bad-count");
  assert.equal(g2Phase({ ...e, scanErrors: 0 }).code, "fail-bad-count");
});

// ---- Part 1b (DEVOS-266): the step (AT1) ----

/** A store whose sessions work on `memStore` rows, serialised like the advisory lock; counts seeds, raises and holds. */
function memRun() {
  const st = memStore();
  const c = { seeds: 0, raises: 0, holds: 0, lockedId: null, room: () => true };
  let lock = Promise.resolve();
  const session = {
    room: (n) => c.room(n),
    rows: () => st.rows(),
    async holdLifecycle(id) { c.holds++; c.lockedId = id; return !st.s.project || (st.s.project.stage === "building" && !st.s.project.archivedAt); },
    async seedProject(id) {
      if (st.s.project) return { projectId: st.s.project.id, created: false, tasks: {} };
      c.seeds++;
      st.s.project = { id, stage: "building" };
      st.s.owned = true;
      st.s.tasks = G2_PLAN.tasks.map((t, i) => ({ id: `task-${i}`, action: t.action, status: "ready" }));
      return { projectId: id, created: true, tasks: Object.fromEntries(st.s.tasks.map((t) => [t.action, t.id])) };
    },
    async raiseCard(_p, action, taskId) {
      await new Promise((r) => setImmediate(r)); // a real raise is a round trip: let an overlapping step run
      c.raises++;
      st.s.cards.push({ action, id: `card-${c.raises}`, status: "pending", taskId });
      st.s.tasks.find((t) => t.id === taskId).status = "blocked";
      return `card-${c.raises}`;
    },
  };
  const store = { exclusive(fn) { const run = lock.then(() => fn(session)); lock = run.catch(() => {}); return run; } };
  return { st, c, session, store };
}
const UUID4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

test("AT1: step seeds once when the mirror is on and the slug is allow-listed: 1 project, 2 tasks, 2 pending cards", async () => {
  const { st, c, store } = memRun();
  const r = await g2Step(store, ON);
  assert.deepEqual([c.seeds, st.s.tasks.length], [1, 2]);
  assert.deepEqual(st.s.cards.map((x) => [x.action, x.status]), [[G2_APPROVE, "pending"], [G2_REJECT, "pending"]]);
  assert.ok(st.s.tasks.every((t) => t.status === "blocked"), "each card blocks its task");
  assert.deepEqual([r.phase, r.code, r.exit], ["waiting-cards", "waiting-cards", 3]);
  assert.match(r.projectId, UUID4);
  const again = await g2Step(store, ON);
  assert.deepEqual([c.seeds, c.raises, again.projectId], [1, 2, r.projectId], "a second step creates nothing");
  assert.deepEqual(await g2ReadReport(store), r, "the report reads the same rows");
});

test("AT1 (Codex PR278-r3): overlapping steps are serialised by the run's lock: one seed, two cards, no half-seeded report", async () => {
  const { c, store } = memRun();
  const rs = await Promise.all([g2Step(store, ON), g2Step(store, ON), g2Step(store, ON)]);
  assert.deepEqual([c.seeds, c.raises], [1, 2]);
  for (const r of rs) assert.deepEqual([r.phase, r.code], ["waiting-cards", "waiting-cards"]);
  // The fake reproduces the race the lock prevents when the lock is taken away.
  const raw = memRun();
  raw.store.exclusive = (fn) => fn(raw.session);
  const unlocked = await Promise.all([g2Step(raw.store, ON), g2Step(raw.store, ON)]);
  assert.ok(unlocked.some((r) => r.code === "fail-cards-missing"));
});

test("AT1 (pre-review on #280): a step that cannot fit the lifecycle lock, seed, both raises and the final read writes nothing", async () => {
  const { c, store } = memRun();
  c.room = (n) => n < 5;
  assert.deepEqual(await g2Step(store, ON), { phase: "not-seeded", code: "g2-run-busy", exit: 3 });
  assert.deepEqual([c.seeds, c.raises, c.holds], [0, 0, 0]);
  c.room = () => true;
  assert.equal((await g2Step(store, ON)).phase, "waiting-cards", "a later step seeds");
});

test("AT1 (Codex PR283-r1): the lifecycle lock is taken on the new project's id before the seed, and held for both raises", async () => {
  const { st, c, session, store } = memRun();
  const seed = session.seedProject;
  let seededId;
  session.seedProject = async (id) => { assert.equal(c.holds, 1, "locked before the project exists"); assert.equal(st.s.project, null); seededId = id; return seed(id); };
  const r = await g2Step(store, ON);
  assert.match(seededId, UUID4);
  assert.deepEqual([c.lockedId, r.projectId, c.seeds, c.raises], [seededId, seededId, 1, 2]);
  await g2Step(store, ON);
  assert.deepEqual([c.holds, c.seeds, c.raises], [1, 1, 2], "an existing project is only reported");
});

test("AT1: with the mirror off or the slug not listed, step creates nothing and reports g2-run-off", async () => {
  for (const env of [{}, { DEVOS_LINEAR_SYNC: "on" }, { DEVOS_LINEAR_SYNC: "on", DEVOS_LINEAR_SYNC_PROJECTS: "other-app" }, { DEVOS_LINEAR_SYNC: "off", DEVOS_LINEAR_SYNC_PROJECTS: G2_SLUG }, { DEVOS_LINEAR_SYNC: "on", DEVOS_LINEAR_SYNC_PROJECTS: `${G2_SLUG},,x` }]) {
    const { c, store } = memRun();
    assert.deepEqual(await g2Step(store, env), { phase: "not-seeded", code: "g2-run-off", exit: 3 }, JSON.stringify(env));
    assert.deepEqual([c.seeds, c.raises, c.holds], [0, 0, 0]);
  }
});

test("AT1 (Codex PR278-r1, PR280-r5): cards are raised only after the run's own seed; a foreign or purged project is only reported", async () => {
  const crash = memRun();
  await crash.session.seedProject(P);
  await crash.session.raiseCard(P, G2_APPROVE, "task-0");
  const r = await g2Step(crash.store, ON);
  assert.deepEqual([crash.c.raises, r.code, r.exit], [1, "fail-cards-missing", 1], "the missing card is not raised later");
  const other = memRun();
  other.st.s.project = { id: P, stage: "building" };
  other.st.s.tasks = [{ id: "theirs", action: G2_APPROVE, status: "ready" }];
  assert.deepEqual(await g2Step(other.store, ON), { phase: "fail", code: "fail-slug-taken", exit: 1 });
  assert.deepEqual([other.c.seeds, other.c.raises, other.c.holds, other.st.s.tasks[0].status], [0, 0, 0, "ready"]);
  const done = memRun();
  await g2Step(done.store, ON);
  done.st.s.project.stage = "purged";
  await g2Step(done.store, ON);
  assert.deepEqual([done.c.seeds, done.c.raises], [1, 2]);
});

/** A fake Prisma client: one transaction handle, recording every statement and every $transaction call. */
function fakeDb({ lockDelayMs = 0, rowsResult = () => [] } = {}) {
  const log = { tx: [], stmts: [] };
  const t = {
    async $queryRaw(strings) { const q = strings.join("?"); log.stmts.push(q); if (q.includes("pg_advisory_xact_lock") && lockDelayMs) await new Promise((r) => setTimeout(r, lockDelayMs)); return [{}]; },
    async $queryRawUnsafe(sql, ...args) { log.stmts.push(sql); return sql === G2_ROWS_SQL ? rowsResult(args) : [{}]; },
    project: { findUnique: async () => null, create: async ({ data }) => ({ id: data.id }) },
    milestone: { create: async () => ({ id: "m" }) },
    module: { create: async () => ({ id: "mod" }) },
    task: { create: async ({ data }) => ({ id: `t-${data.title}` }) },
    auditEvent: { create: async () => ({}) },
  };
  return { log, db: { async $transaction(fn, o) { log.tx.push(o); return fn(t); } } };
}

test("AT1 (Codex PR283-r5, design note): a step opens exactly one transaction, and M2.3's raises run on it", async () => {
  const { log, db } = fakeDb();
  const raisedOn = [];
  const store = new PrismaG2Store(db, async (h, input, blocks) => { raisedOn.push(await h.$transaction(async (x) => x)); return { id: `card-${input.action}-${blocks[0]}` }; }, 40);
  await g2Step(store, ON);
  assert.deepEqual(log.tx, [{ timeout: 12 * 40, maxWait: 40, isolationLevel: "ReadCommitted" }], "one transaction: the lock transaction, at read committed (Codex PR290-r1)");
  assert.equal(raisedOn.length, 2);
  assert.ok(raisedOn.every((x) => x === raisedOn[0] && typeof x.$queryRawUnsafe === "function"), "both raises got the lock transaction itself");
  const order = log.stmts.map((q) => (q.includes("statement_timeout") ? "timeout" : q.includes("pg_advisory_xact_lock(hashtext(?)") ? "run-lock" : q === G2_ROWS_SQL ? "rows" : q.includes("devos:provision") ? "lifecycle" : q));
  assert.deepEqual(order, ["timeout", "run-lock", "rows", "lifecycle", "rows"], "evidence is one statement per read");
});

test("AT1 (Codex PR278-r4): no statement starts unless it can finish before the lock transaction ends, nor after it", async () => {
  const t = 40;
  const { log, db } = fakeDb({ lockDelayMs: 11 * t });
  const store = new PrismaG2Store(db, async () => ({ id: "x" }), t);
  await assert.rejects(store.exclusive((s) => s.rows()), /g2-run-error/);
  assert.ok(!log.stmts.includes(G2_ROWS_SQL), "the read never started");
  let kept;
  const quick = new PrismaG2Store(fakeDb().db, async () => ({ id: "x" }), t);
  await quick.exclusive(async (s) => { kept = s; });
  await assert.rejects(kept.rows(), /g2-run-error/, "a session is dead once the lock is released");
  assert.equal(kept.room(1), false);
});

test("AT1 (Codex PR280-r5): the statement's row of a project without the marker yields no evidence", () => {
  const foreign = g2RowsFromSql([{ id: P, stage: "building", owned: false, cards: [{ action: G2_APPROVE, id: "c", status: "approved", taskStatus: "ready" }], project_rows: 3, active: 3, scan: { hits: [1], errors: [] } }]);
  assert.deepEqual(foreign, { project: { id: P, stage: "" }, owned: false, cards: [], linear: { projectRows: 0, active: 0 }, lastScan: null }, "Codex PR290-r3: not even the stage");
  assert.deepEqual(g2RowsFromSql([]).project, null);
  const mine = g2RowsFromSql([{ id: P, stage: "purged", owned: true, cards: [{ action: G2_APPROVE, id: "c1", status: "approved", taskStatus: "ready" }, { action: G2_REJECT, id: "c2", status: "rejected", taskStatus: null }], project_rows: 1, active: 0, scan: { details: { hits: [], errors: "?" } } }]);
  assert.deepEqual([mine.cards[1].taskStatus, mine.linear, mine.lastScan], [null, { projectRows: 1, active: 0 }, { hits: 0, errors: 1 }], "an unreadable list never passes as clean");
  // Codex PR290-r1: a stored scan row whose details are null, a scalar or an array is a malformed scan, never "no scan";
  // only SQL NULL (no row) is no scan.
  const scanOf = (scan) => g2RowsFromSql([{ id: P, stage: "purged", owned: true, cards: [], project_rows: 0, active: 0, scan }]).lastScan;
  for (const details of [null, 5, "x", [], true]) assert.deepEqual(scanOf({ details }), { hits: 1, errors: 1 }, JSON.stringify(details));
  assert.equal(scanOf(null), null);
  assert.deepEqual(scanOf({ details: { hits: [], errors: [] } }), { hits: 0, errors: 0 });
  assert.match(G2_ROWS_SQL, /jsonb_build_object\('details', a\.details\)/);
  // Ownership is in the statement too: every evidence column is under CASE WHEN owned.
  // Codex PR290-r9: checked per column, not by one regex that could span columns. The select list is split into its
  // top-level columns (each starts a line at two spaces); each evidence column must be exactly one expression that
  // starts with the owned guard and holds no other CASE, and the list must hold no other column.
  const list = G2_ROWS_SQL.slice(G2_ROWS_SQL.indexOf("\nSELECT ") + 1, G2_ROWS_SQL.lastIndexOf("\nFROM o"));
  const cols = list.split(/\n(?=  \S)/).slice(1).map((c) => c.replace(/,$/, ""));
  assert.deepEqual(cols.map((c) => /END AS (\w+)$/.exec(c)?.[1]), ["stage", "cards", "project_rows", "active", "scan"]);
  assert.ok(list.startsWith("SELECT o.id::text AS id, o.owned,\n"), "only the id and the marker are outside the guard");
  for (const c of cols) {
    assert.ok(c.startsWith("  CASE WHEN o.owned THEN (SELECT ") && c.endsWith(") END AS " + /END AS (\w+)$/.exec(c)[1]), c.slice(0, 60));
    assert.equal(c.match(/\bCASE\b/g).length, 1, c.slice(0, 60));
    assert.equal(c.match(/\bEND\b/g).length, 1, c.slice(0, 60));
  }
  // The weakening r9 describes is caught: a column whose guard is CASE WHEN TRUE fails the check above.
  const weak = G2_ROWS_SQL.replace("CASE WHEN o.owned THEN (SELECT coalesce(json_agg", "CASE WHEN TRUE THEN (SELECT coalesce(json_agg");
  assert.notEqual(weak, G2_ROWS_SQL);
  const wcols = weak.slice(weak.indexOf("\nSELECT ") + 1, weak.lastIndexOf("\nFROM o")).split(/\n(?=  \S)/).slice(1);
  assert.ok(wcols.some((c) => !c.startsWith("  CASE WHEN o.owned THEN (SELECT ")));
});


test("Codex PR290-r6/r7: a stalled run is cut at the CLI's own deadline, which says the outcome is unknown, and a prompt one clears it", async () => {
  const t0 = Date.now();
  assert.deepEqual(await g2Cli(["step"], () => new Promise(() => {}), 50), { code: 1, out: { command: "step", error: "g2-run-outcome-unknown" } });
  assert.ok(Date.now() - t0 < 2_000);
  const r = await g2Cli(["report"], async () => ({ phase: "waiting", code: "waiting-seed", exit: 3 }), 60_000);
  assert.equal(r.code, 3, "a prompt answer is returned, and its timer does not keep the process alive");
  // The bounds in the contract: the transaction's own limit (8 s wait + 96 s life) ends first; the deadline comes after
  // it; the answer and the close fit under the check's 115 s exec timeout.
  assert.equal(G2_TX_LIMIT_MS, 104_000);
  assert.ok(G2_DEADLINE_MS > G2_TX_LIMIT_MS);
  assert.ok(G2_DEADLINE_MS + G2_CLOSE_MS < 115_000);
});
