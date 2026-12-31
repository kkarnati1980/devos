// S5-c2-c3-b (docs/modules/S5.md, rule 24; AT-c19; AT4's order): the first selection of each project, over fake ports.
import { test } from "node:test";
import assert from "node:assert/strict";
import { ProvisionSkip } from "../dist/provision-sweep.js";
import { NoticeError, parseNotice } from "../dist/notify.js";
import { SelectionJob, heldNotice } from "../dist/selection-job.js";

const MIN = 60_000;
const A = { id: "11111111-1111-4111-8111-111111111111", slug: "a", name: "A" };
const B = { id: "22222222-2222-4222-8222-222222222222", slug: "b", name: "B" };
const chosen = (p) => ({ status: "selected", file: `file of ${p.slug}`, selection: { selected: [{ module: "SM-01", level: "lite", by: "spec", requirements: [], reason: "It has forms." }], unselected: [] } });

function world(projects = [A], over = {}) {
  const w = { calls: [], finished: new Set(), archived: new Set(), clock: 0, logs: [], feed: [], reads: 0 };
  const on = (name, body) => async (...a) => { w.calls.push([name, ...a]); return (over[name] ?? body)(...a); };
  w.job = new SelectionJob({
    due: async () => { if (over.due) return over.due(); return projects.filter((p) => !w.finished.has(p.id) && !w.archived.has(p.id)); },
    select: on("select", chosen),
    commit: async (p, f) => { w.calls.push(["commit", p, f]); await over.commit?.(p, f); w.finished.add(p.id); },
    fail: async (p, r) => { w.calls.push(["fail", p, r]); await over.fail?.(p, r); w.finished.add(p.id); },
    notify: on("notify", async () => {}),
    ended: async (p) => (over.ended ? over.ended(p) : null),
    archived: async (p) => (over.isArchived ? over.isArchived(p) : false),
    told: async (n) => { w.reads++; return over.told ? over.told(n) : heldNotice({ store: { feed: async () => w.feed } }, n); },
    names: new Map([["SM-01", "Input checks"]]), log: (e) => w.logs.push(e), now: () => w.clock, random: () => 0,
  });
  w.names = () => w.calls.map((c) => c[0]);
  w.titles = () => w.calls.filter((c) => c[0] === "notify").map((c) => { assert.deepEqual(parseNotice(c[1]), c[1]); return c[1].title; });
  return w;
}

test("AT-c19: each due project is selected once, its file committed, then KK told; a run without a selection is journalled and told too", async () => {
  const w = world([A, B], { select: async (p) => (p === A ? chosen(p) : { status: "no_selection", reason: "budget" }) });
  assert.equal(await w.job.tick(), 2);
  assert.deepEqual(w.names(), ["select", "commit", "notify", "select", "fail", "notify"]);
  assert.deepEqual([w.calls[1][2], w.calls[4][2]], ["file of a", "budget"]);
  assert.deepEqual(w.titles(), ["Build rules chosen for A", "Build rules not chosen for B"]);
  assert.equal(await w.job.tick(), 0);
  assert.equal(w.calls.length, 6);
});

test("AT-c19: a commit or a journal write that fails is tried again later, and no model is asked again", async () => {
  for (const [name, select] of [["commit", chosen], ["fail", () => ({ status: "no_selection", reason: "refused" })]]) {
    let bad = true;
    const w = world([A], { select, [name]: async () => { if (bad) throw new Error("secret detail"); } });
    assert.equal(await w.job.tick(), 0);
    assert.deepEqual(w.names(), ["select", name]);
    bad = false;
    w.clock = 5 * MIN;
    assert.equal(await w.job.tick(), 1);
    assert.deepEqual(w.names(), ["select", name, name, "notify"]);
    assert.ok(!JSON.stringify(w.logs).includes("secret detail"));
  }
});

test("AT-c19: a project that is not due for a while keeps its paid answer and its failures", async () => {
  let bad = true;
  const w = world([A], { commit: async () => { if (bad) throw new Error("down"); } });
  await w.job.tick();
  w.archived.add(A.id);
  w.clock = MIN;
  await w.job.tick();
  w.archived.clear();
  bad = false;
  assert.equal(await w.job.tick(), 0, "it still waits");
  w.clock = 5 * MIN;
  assert.equal(await w.job.tick(), 1);
  assert.deepEqual(w.names(), ["select", "commit", "commit", "notify"]);
});

test("AT-c19: a notice that fails is sent again by a later tick, also when nothing is due, and holds back no other", async () => {
  let bad = A.id;
  const w = world([A, B], { notify: async (n) => { if (n.projectId === bad) throw new Error("down"); } });
  assert.equal(await w.job.tick(), 2);
  assert.deepEqual(w.titles().filter((t) => t.endsWith(" B")).length, 1);
  bad = null;
  w.calls.length = 0;
  w.clock = 5 * MIN;
  assert.equal(await w.job.tick(), 0);
  assert.deepEqual(w.titles(), ["Build rules chosen for A"]);
  await w.job.tick();
  assert.equal(w.calls.length, 1);
});

test("AT-c19: failed calls wait 5 minutes, then twice as long, at most an hour; KK is told once, at the fifth; another project goes on", async () => {
  let down = true;
  const w = world([A, B], { select: async (p) => { if (p === A && down) throw new Error("down"); return chosen(p); } });
  const tries = [];
  for (; w.clock <= 280 * MIN; w.clock += MIN) {
    const before = w.calls.filter((c) => c[0] === "select" && c[1] === A).length;
    await w.job.tick();
    if (w.calls.filter((c) => c[0] === "select" && c[1] === A).length > before) tries.push(w.clock / MIN);
  }
  assert.deepEqual(tries, [0, 5, 15, 35, 75, 135, 195, 255]);
  assert.deepEqual(w.titles(), ["Build rules chosen for B", "Choosing build rules is delayed for A"]);
  down = false;
  w.clock = 315 * MIN;
  assert.equal(await w.job.tick(), 1);
  assert.equal(w.titles().at(-1), "Build rules chosen for A");
});

test("AT-c19: a project archived during its run is dropped without a failure, and starts afresh when it is restored", async () => {
  const w = world([A], { commit: async () => { if (w.calls.filter((c) => c[0] === "commit").length === 1) { w.archived.add(A.id); throw new ProvisionSkip("provision-project-archived"); } } });
  assert.equal(await w.job.tick(), 0);
  assert.equal(w.logs.at(-1).msg, "selection-skipped");
  await w.job.tick();
  w.archived.clear();
  assert.equal(await w.job.tick(), 1, "no wait is left from before");
  assert.deepEqual(w.names(), ["select", "commit", "select", "commit", "notify"]);
});

test("AT-c19: ticks never overlap, a list that cannot be read ends the tick, and after stop no further project is started", async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const w = world([A, B], { select: async (p) => { await gate; return chosen(p); } });
  const first = w.job.tick();
  assert.equal(await w.job.tick(), 0);
  while (w.calls.length === 0) await new Promise((r) => setImmediate(r));
  w.job.stop();
  release();
  assert.equal(await first, 1, "the project in hand is finished");
  assert.deepEqual(w.names(), ["select", "commit", "notify"]);
  const bad = world([A], { due: async () => { throw new Error("db"); } });
  assert.equal(await bad.job.tick(), 0);
  assert.equal(bad.logs[0].msg, "selection-list-failed");
});

test("AT-c19: a row written although its reply and the read-back were lost still gets its notice, once (Codex PR571-r2)", async () => {
  let reads = 0;
  for (const [name, select, row] of [["commit", chosen, "done"], ["fail", () => ({ status: "no_selection", reason: "budget" }), "failed"]]) {
    const w = world([A], {
      select,
      [name]: async () => { w.finished.add(A.id); throw new Error("provision_db_timeout"); },
      // The first read of the row fails too; the next one sees it.
      ended: async (p) => { if (reads++ % 2 === 0) throw new Error("provision_db_timeout"); return w.finished.has(p.id) ? row : null; },
    });
    assert.equal(await w.job.tick(), 0);
    assert.deepEqual(w.names(), ["select", name]);
    await w.job.tick();
    assert.deepEqual(w.names(), ["select", name], "a failed read keeps it for later");
    await w.job.tick();
    assert.deepEqual(w.names(), ["select", name, "notify"]);
    assert.equal(w.titles().length, 1);
    await w.job.tick();
    assert.equal(w.calls.length, 3, "told once, no model asked again");
  }
});

test("AT-c19: a kept answer whose project is not due and has no row stays kept and is not told", async () => {
  let due = true;
  const w = world([A], { due: async () => (due ? [A] : []), commit: async () => { throw new Error("selection-project-waits"); } });
  await w.job.tick();
  due = false;
  await w.job.tick();
  assert.deepEqual(w.names(), ["select", "commit"]);
});

test("AT-c19: a failing notifier is tried once per notice per tick, then after 5, 10, 20 minutes, at most an hour (Codex PR571-r3)", async () => {
  const w = world([A, B], { notify: async () => { throw new Error("down"); } });
  assert.equal(await w.job.tick(), 2);
  assert.equal(w.titles().length, 2, "each notice once in its tick");
  const tries = [];
  for (w.clock = MIN; w.clock <= 300 * MIN; w.clock += MIN) {
    const before = w.titles().length;
    await w.job.tick();
    const sent = w.titles().length - before;
    assert.ok(sent === 0 || sent === 2, "never more than once each in a tick");
    if (sent) tries.push(w.clock / MIN);
  }
  assert.deepEqual(tries, [5, 15, 35, 75, 135, 195, 255]);
});

test("AT-c19: the jitter adds up to a fifth to a notice's wait", async () => {
  const w = world([A], { notify: async () => { throw new Error("down"); } });
  w.job = new SelectionJob({ ...w.job.d, random: () => 0.99 });
  await w.job.tick();
  w.clock = 5 * MIN + 59 * 1000;
  await w.job.tick();
  assert.equal(w.titles().length, 1, "not before 5 minutes and a fifth");
  w.clock = 6 * MIN;
  await w.job.tick();
  assert.equal(w.titles().length, 2);
});

test("AT-c19: a notice M1.6 already holds is never sent again; one it refuses is dropped; a feed that cannot be read waits (ADR-0011 §9)", async () => {
  // Stored, then the delivery's record failed: the notifier threw, but the feed has it.
  const w = world([A], { notify: async (n) => { w.feed.push({ ...n }); throw new Error("notifications-store-error"); } });
  await w.job.tick();
  w.clock = 5 * MIN;
  await w.job.tick();
  assert.equal(w.titles().length, 1, "held: not sent twice");
  assert.equal(w.reads, 1);
  w.clock = 300 * MIN;
  await w.job.tick();
  assert.equal(w.reads, 1, "and no longer owed");

  const r = world([A], { notify: async () => { throw new NoticeError("body-secret"); } });
  await r.job.tick();
  r.clock = 300 * MIN;
  await r.job.tick();
  assert.equal(r.titles().length, 1, "refused: never tried again");

  let feedDown = true;
  const f = world([A], { notify: async () => { throw new Error("down"); }, told: async () => { if (feedDown) throw new Error("db"); return false; } });
  await f.job.tick();
  f.clock = 5 * MIN;
  await f.job.tick();
  assert.equal(f.titles().length, 1, "unknown: not sent");
  feedDown = false;
  f.clock = 14 * MIN;
  await f.job.tick();
  assert.equal(f.titles().length, 1, "it waits 10 minutes more, as a failed send would");
  f.clock = 15 * MIN;
  await f.job.tick();
  assert.equal(f.titles().length, 2);
});

test("heldNotice matches kind, project, title and body only", async () => {
  const n = { kind: "standard_selection", title: "t", body: "b", reasons: ["r"], projectId: A.id, approvalId: null };
  const feed = async (limit) => { assert.equal(limit, 200); return [{ ...n, reasons: [], id: "x", createdAt: "", deliveries: [] }]; };
  assert.equal(await heldNotice({ store: { feed } }, n), true);
  for (const k of ["kind", "title", "body", "projectId"]) assert.equal(await heldNotice({ store: { feed } }, { ...n, [k]: "other" }), false, k);
});

test("AT-c19: a failed call's wait gets up to a fifth more (jitter), and a delay notice still owed is dropped once the run ends (Codex PR572-r1)", async () => {
  let down = true;
  let bell = false;
  const w = world([A], { select: async (p) => { if (down) throw new Error("down"); return chosen(p); }, notify: async () => { if (!bell) throw new Error("down"); } });
  w.job = new SelectionJob({ ...w.job.d, random: () => 0.99 });
  await w.job.tick();
  w.clock = 5 * MIN + 59 * 1000;
  await w.job.tick();
  assert.equal(w.calls.filter((c) => c[0] === "select").length, 1, "not before 5 minutes and a fifth");
  w.clock = 6 * MIN;
  await w.job.tick();
  assert.equal(w.calls.filter((c) => c[0] === "select").length, 2);
  // On to the fifth failure: the delay notice fails and is owed.
  for (; w.titles().length === 0; w.clock += MIN) await w.job.tick();
  assert.deepEqual(w.titles(), ["Choosing build rules is delayed for A"]);
  // The run then succeeds while the bell is still down; the bell comes back later.
  down = false;
  for (let i = 0; i < 3 && w.titles().at(-1) !== "Build rules chosen for A"; i++) { w.clock += 2 * 60 * MIN; await w.job.tick(); }
  const at = w.titles().lastIndexOf("Build rules chosen for A");
  assert.ok(at > 0, "the outcome was told");
  bell = true;
  for (let i = 0; i < 3; i++) { w.clock += 2 * 60 * MIN; await w.job.tick(); }
  assert.deepEqual(w.titles().slice(at + 1), ["Build rules chosen for A"], "only the outcome is sent again; the old delay notice never");
});

test("AT-c19: an error while the project is archived is a skip, whatever failed: no backoff, no delay notice, nothing kept (Codex PR573-r3)", async () => {
  for (const name of ["select", "commit", "fail"]) {
    let archived = true;
    const select = name === "fail" ? () => ({ status: "no_selection", reason: "refused" }) : chosen;
    const w = world([A], { select: async (p) => { if (name === "select") throw new Error("cancelled"); return select(p); }, ...(name === "select" ? {} : { [name]: async () => { throw new Error("cancelled"); } }), isArchived: async () => archived });
    for (let i = 0; i < 6; i++) assert.equal(await w.job.tick(), 0);
    assert.equal(w.titles().length, 0, name);
    assert.ok(w.logs.every((e) => e.msg === "selection-skipped"), name);
    // Restored at once: due again with no wait, and the model is asked again, as nothing was kept.
    archived = false;
    const before = w.names().filter((c) => c === "select").length;
    await w.job.tick();
    assert.equal(w.names().filter((c) => c === "select").length, before + 1, name);
  }
  // A failed read of the stage is not an archive: the error counts as before.
  const w = world([A], { select: async () => { throw new Error("down"); }, isArchived: async () => { throw new Error("db"); } });
  await w.job.tick();
  assert.deepEqual(w.logs.map((e) => e.msg), ["selection-failed"]);
});

test("AT-c19: a row that landed with its reply lost, then archived, is still told once; an unreadable row keeps the answer for later (rule 26)", async () => {
  for (const status of ["done", "failed"]) {
    let row = null;
    const select = status === "done" ? chosen : () => ({ status: "no_selection", reason: "refused" });
    const lose = async () => { row = status; throw new Error("reply lost"); };
    const w = world([A], { select, commit: lose, fail: lose, isArchived: async () => true, ended: async () => row, due: async () => (row ? [] : [A]) });
    assert.equal(await w.job.tick(), 1, status);
    assert.equal(w.titles().length, 1, status);
    await w.job.tick();
    assert.equal(w.titles().length, 1, status);
  }
  // Due once, then archived (not due any more): the kept answer is told by `settle` once the row can be read.
  let readable = false;
  const w = world([A], { commit: async () => { throw new Error("reply lost"); }, isArchived: async () => true, ended: async () => { if (!readable) throw new Error("db"); return "done"; } });
  await w.job.tick();
  assert.equal(w.titles().length, 0);
  readable = true;
  w.finished.add(A.id);
  await w.job.tick();
  assert.equal(w.titles().length, 1);
});

test("AT-c19: an archived answer whose row could not be read is never reused: no row, then restored, it is selected again (Codex PR574-r1)", async () => {
  let readable = false;
  let archived = true;
  const w = world([A], { commit: async () => { if (archived) throw new Error("reply lost"); }, isArchived: async () => archived, ended: async () => { if (!readable) throw new Error("db"); return null; } });
  await w.job.tick();
  archived = false;
  // Restored while the row is still unreadable: the kept answer is not committed.
  await w.job.tick();
  assert.deepEqual(w.names(), ["select", "commit"]);
  readable = true;
  assert.equal(await w.job.tick(), 1);
  assert.deepEqual(w.names(), ["select", "commit", "select", "commit", "notify"]);
});

test("AT-c19: a kept answer whose project is archived while not due is dropped: a restore selects again (rule 24, Codex PR574-r1)", async () => {
  let archived = false;
  let bad = true;
  const w = world([A], { fail: async () => { if (bad) throw new Error("db down"); }, select: () => ({ status: "no_selection", reason: "refused" }), isArchived: async () => archived });
  await w.job.tick();
  archived = true;
  w.archived.add(A.id);
  await w.job.tick();
  archived = false;
  w.archived.delete(A.id);
  bad = false;
  w.clock = 60 * MIN;
  await w.job.tick();
  assert.deepEqual(w.names(), ["select", "fail", "select", "fail", "notify"]);
});

test("AT-c19: a project archived during a failure's wait loses the wait and its count: a restore is due at once and starts again at 5 minutes (Codex PR575-r1)", async () => {
  let archived = false;
  const w = world([A], { select: async () => { throw new Error("down"); }, isArchived: async () => archived });
  const selects = () => w.names().filter((c) => c === "select").length;
  // Four failures: the wait is now 40 minutes.
  for (; selects() < 4; w.clock += MIN) await w.job.tick();
  const at = w.clock;
  archived = true;
  w.archived.add(A.id);
  await w.job.tick();
  archived = false;
  w.archived.delete(A.id);
  await w.job.tick();
  assert.equal(selects(), 5, "due at once after the restore");
  w.clock = at + 5 * MIN - 1;
  await w.job.tick();
  assert.equal(selects(), 5);
  w.clock = at + 5 * MIN;
  await w.job.tick();
  assert.equal(selects(), 6, "the wait starts again at 5 minutes");
  assert.equal(w.titles().length, 0, "no delay notice: the count started again");
  // Paused (not due, not archived): the wait and its count are kept.
  const p = world([A], { select: async () => { throw new Error("down"); } });
  await p.job.tick();
  p.archived.add(A.id);
  await p.job.tick();
  p.archived.delete(A.id);
  await p.job.tick();
  assert.equal(p.names().filter((c) => c === "select").length, 1, "still waits");
});

test("AT-c19: an owed delay notice of a project archived meanwhile is dropped; one whose state cannot be read waits (Codex PR575-r1)", async () => {
  for (const read of ["archived", "unreadable"]) {
    let archived = false;
    let bad = false;
    const w = world([A], { select: async () => { throw new Error("down"); }, notify: async () => { throw new Error("down"); }, isArchived: async () => { if (bad) throw new Error("db"); return archived; } });
    for (; w.titles().length === 0; w.clock += MIN) await w.job.tick();
    assert.deepEqual(w.titles(), ["Choosing build rules is delayed for A"]);
    if (read === "archived") { archived = true; w.archived.add(A.id); } else bad = true;
    w.clock += 10 * MIN;
    await w.job.tick();
    assert.equal(w.titles().length, 1, `${read}: not sent again`);
    if (read === "archived") {
      assert.ok(w.logs.some((e) => e.msg === "selection-notice-dropped"));
      archived = false;
      w.archived.delete(A.id);
      for (let i = 0; i < 4; i++) { w.clock += 2 * 60 * MIN; await w.job.tick(); }
      assert.equal(w.titles().length, 1, "never sent after a restore either");
    } else {
      bad = false;
      w.clock += 2 * 60 * MIN;
      await w.job.tick();
      assert.ok(w.titles().length > 1, "tried again once the state can be read");
    }
  }
});

test("AT-c19: a fifth failure whose terminal row landed with its reply lost sends no delay notice, only the outcome; an unreadable row defers it (Codex PR575-r2, rule 26)", async () => {
  for (const mode of ["readable", "unreadable", "owed"]) {
    let row = null;
    let landed = -1;
    let tries = 0;
    let readable = mode !== "unreadable";
    let bell = mode !== "owed";
    const w = world([A], {
      commit: async () => {
        tries++;
        // The fifth commit (for "owed", the sixth, after the delay notice failed and is owed) lands; its reply is lost.
        if (tries === (mode === "owed" ? 6 : 5)) { row = "done"; landed = w.calls.length; w.finished.add(A.id); }
        throw new Error("reply lost");
      },
      ended: async () => { if (!readable && row) throw new Error("db"); return row; },
      notify: async (n) => { if (!bell && n.title.startsWith("Choosing")) throw new Error("down"); },
    });
    for (let i = 0; i < 12 && !row; i++) { await w.job.tick(); w.clock += 61 * MIN; }
    assert.equal(row, "done", mode);
    // Unreadable: deferred, nothing sent while the row cannot be read.
    await w.job.tick();
    if (mode === "unreadable") assert.equal(w.titles().length, 0, mode);
    readable = true;
    bell = true;
    for (let i = 0; i < 4; i++) { w.clock += 2 * 60 * MIN; await w.job.tick(); }
    const after = w.calls.slice(landed).filter((c) => c[0] === "notify").map((c) => c[1].title);
    assert.deepEqual(after, ["Build rules chosen for A"], `${mode}: once the row is written, only the outcome`);
    if (mode === "owed") assert.ok(w.titles().length > 1, "the delay notice was tried while the run was open");
    else assert.deepEqual(w.titles(), ["Build rules chosen for A"], mode);
  }
});
