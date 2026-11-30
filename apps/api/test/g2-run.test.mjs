// DEVOS-260 (docs/modules/G2-run.md, part 1a): the G2 run's pure report and the CLI's output shape (AT2–AT4).
// The rows are built in memory as part 1b's store returns them; seeding and the store itself are tested in part 1b.
import { test } from "node:test";
import assert from "node:assert/strict";
import { g2Report, g2Phase, g2Evidence, g2SeedAllowed, G2_SLUG, G2_APPROVE, G2_REJECT, G2_PLAN } from "../dist/g2-run.js";
import { g2Cli, g2ErrorCode, parseG2Command, G2_ERRORS } from "../dist/g2-run-cli.js";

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
    const fixed = await g2Cli(["step"], async () => { throw new Error("g2-run-seed-failed"); });
    assert.deepEqual(fixed.out, { command: "step", error: "g2-run-seed-failed" });
    const near = await g2Cli(["step"], async () => { throw new Error("g2-run-connect-refused-hunter2"); });
    assert.deepEqual(near.out, { command: "step", error: "g2-run-error" }, "only the fixed list, not the prefix");
    assert.equal(g2ErrorCode("g2-run-error"), "g2-run-error", "a thrown non-Error is the generic code");
    assert.equal(g2ErrorCode({ message: "g2-run-seed-failed" }), "g2-run-error");
    assert.deepEqual([...G2_ERRORS], ["g2-run-seed-failed", "g2-run-not-wired", "g2-run-error"]);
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
