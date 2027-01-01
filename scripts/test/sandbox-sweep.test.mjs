// M3.1-c2-a (DEVOS-290, docs/modules/M3.1.md "Part c split"): the launcher's sweep (AT9), with a fake `docker` that
// holds a table of labelled and unlabelled objects.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Launcher, restartSweep } from "../../packages/sandbox/dist/index.js";

const D = "a".repeat(64);
const CAT = {
  images: { builder: `ghcr.io/devos/sandbox-builder@sha256:${D}`, tester: `ghcr.io/devos/sandbox-tester@sha256:${D}`, architect: `ghcr.io/devos/sandbox-architect@sha256:${D}`, probe: `ghcr.io/devos/sandbox-probe@sha256:${D}` },
  proxyImage: `ghcr.io/devos/sandbox-egress@sha256:${D}`,
  hosts: { builder: ["registry.npmjs.org"], tester: ["registry.npmjs.org"], architect: [], probe: ["registry.npmjs.org"] },
  caps: { wallMinutes: 45, memoryMb: 2048, cpus: 2, pids: 512, concurrent: 2 },
  worktreeRoot: "/srv/devos/worktrees",
  modelKeyFile: "/root/.devos/sandbox/model-key",
};
const run = (n) => `0f1e2d3c-4b5a-4968-8776-a5b4c3d2e1f${n}`;
const start = (n) => ({ op: "start", runId: run(n), projectSlug: "demo-app", worktree: "demo-app-t42", role: "builder" });
const LABEL = "io.devos.sandbox.run";
const NOW = Date.parse("2026-12-07T12:00:00Z");
/** The cap (45 min) plus 5 minutes. */
const AGE = 50 * 60_000;
const id = (c) => c.repeat(64);
const iso = (ms) => new Date(ms).toISOString().replace("Z", "123456Z");

/**
 * A fake docker with an object table: `objs` maps a full id to `{kind, run (label or undefined), created (ms)}`. Listings
 * honour the label filter; inspections print the format the launcher asks for; `rm -f` removes the id. `over` may answer
 * any call first (a malformed or failed result).
 */
function fakeDocker(objs, over = () => null) {
  const calls = [];
  const docker = async (argv) => {
    calls.push(argv);
    const o = over(argv);
    if (o) return o;
    const ok = (stdout = "") => ({ code: 0, stdout, timeout: false });
    const kindOf = argv[0] === "network" ? "network" : "container";
    if (argv[0] === "ps" || (argv[0] === "network" && argv[1] === "ls")) {
      const f = argv.at(-1);
      const want = f.startsWith(`label=${LABEL}=`) ? f.slice(`label=${LABEL}=`.length) : null;
      // Like `docker ps -q` and `docker network ls -q`, each id ends in a newline. `cap` cuts the output at that many bytes,
      // as the host driver does (64 KiB).
      const out = [...objs].filter(([, v]) => v.kind === kindOf && v.run !== undefined && (want === null || v.run === want)).map(([k]) => `${k}\n`).join("");
      return ok(fakeDocker.cap === undefined ? out : out.slice(0, fakeDocker.cap));
    }
    if (argv[0] === "inspect" || (argv[0] === "network" && argv[1] === "inspect")) {
      const v = objs.get(argv.at(-1));
      if (!v) return { code: 1, stdout: "", timeout: false };
      return ok(`${argv.at(-1)} ${v.run ?? "<no value>"} "${iso(v.created)}"\n`);
    }
    if (argv[0] === "rm" || (argv[0] === "network" && argv[1] === "rm")) {
      for (const k of argv.slice(argv[0] === "rm" ? 2 : 3)) objs.delete(k);
      return ok();
    }
    if (argv[0] === "image") return ok(JSON.stringify({ Env: [] }));
    if (argv[0] === "wait") return new Promise(() => undefined);
    return ok();
  };
  return { docker, calls };
}
/** A clock whose `now` the test moves; its timers are real (the settle waits are 1 ms here). */
function clock() {
  const c = { t: 0 };
  c.now = () => c.t;
  c.setTimer = (fn, ms) => { const h = setTimeout(fn, ms); h.unref(); return h; };
  c.clearTimer = (h) => clearTimeout(h);
  return c;
}
function launcher(fd, extra = {}) {
  const logs = [];
  const keys = { removes: [], async put() {}, async remove(r) { this.removes.push(r); } };
  const l = new Launcher({ catalogue: CAT, docker: fd.docker, keys, log: (e) => logs.push(e), settleMs: 1, wallNow: () => NOW, clock: clock(), ...extra });
  return { l, logs, keys };
}
const removals = (calls) => calls.filter((a) => a[0] === "rm" || (a[0] === "network" && a[1] === "rm"));

test("AT9: the sweep removes labelled containers and networks older than the cap plus 5 minutes, by id, and nothing else", async () => {
  const objs = new Map([
    [id("1"), { kind: "container", run: run(1), created: NOW - AGE - 1 }],
    [id("2"), { kind: "network", run: run(1), created: NOW - AGE - 60_000 }],
    [id("3"), { kind: "container", run: run(2), created: NOW - AGE + 60_000 }],
    [id("4"), { kind: "network", run: run(2), created: NOW - 1_000 }],
    [id("5"), { kind: "container", run: undefined, created: NOW - 10 * AGE }],
    [id("6"), { kind: "network", run: undefined, created: NOW - 10 * AGE }],
    [id("7"), { kind: "container", run: run(3), created: NOW - AGE }],
  ]);
  const fd = fakeDocker(objs);
  const { l, logs } = launcher(fd);
  const r = await l.sweep();
  assert.deepEqual(r, { removed: [id("1"), id("2")], freed: [], failed: 0 });
  assert.deepEqual([...objs.keys()], [id("3"), id("4"), id("5"), id("6"), id("7")], "young (exactly the age included) and unlabelled objects are kept");
  // Every listing carries the label filter, so nothing unlabelled is ever listed, inspected or removed.
  const lists = fd.calls.filter((a) => a[0] === "ps" || (a[0] === "network" && a[1] === "ls"));
  assert.equal(lists.length, 2);
  for (const a of lists) assert.equal(a.at(-1), `label=${LABEL}`);
  for (const a of fd.calls) assert.ok(!a.includes(id("5")) && !a.includes(id("6")), `unlabelled object never touched: ${a.join(" ")}`);
  // Each removal names one full id; the container goes before the network.
  assert.deepEqual(removals(fd.calls), [["rm", "-f", id("1")], ["network", "rm", "-f", id("2")]]);
  assert.deepEqual(logs, [{ runId: run(1), event: "swept", reason: "container" }, { runId: run(1), event: "swept", reason: "network" }]);
});

test("AT9: an aged object of a run the launcher holds live is kept; one of an unknown run is removed", async () => {
  const objs = new Map();
  const fd = fakeDocker(objs);
  const { l } = launcher(fd);
  // Run 1 is running (its `docker wait` never returns).
  assert.equal((await l.handle(start(1))).ok, true);
  assert.equal(l.runs.get(run(1)).state, "running");
  objs.set(id("a"), { kind: "container", run: run(1), created: NOW - 2 * AGE });
  objs.set(id("b"), { kind: "container", run: run(9), created: NOW - 2 * AGE });
  const r = await l.sweep();
  assert.deepEqual(r.removed, [id("b")]);
  assert.ok(objs.has(id("a")), "a live run's object is never swept");
  assert.equal(l.runs.get(run(1)).state, "running");
});

test("AT9: a listing or inspection that is not proved removes nothing and logs sweep-failed", async () => {
  const aged = () => new Map([[id("1"), { kind: "container", run: run(1), created: NOW - 2 * AGE }]]);
  const cases = [
    ["short id in the listing", (a) => (a[0] === "ps" ? { code: 0, stdout: "abc123\n", timeout: false } : null), "container-list"],
    ["listing fails", (a) => (a[0] === "ps" ? { code: 1, stdout: "", timeout: false } : null), "container-list"],
    ["listing times out", (a) => (a[0] === "ps" ? { code: null, stdout: "", timeout: true } : null), "container-list"],
    ["inspection names another id", (a) => (a[0] === "inspect" ? { code: 0, stdout: `${id("2")} ${run(1)} "2020-01-01T00:00:00Z"`, timeout: false } : null), "container-inspect"],
    ["label is not a uuid", (a) => (a[0] === "inspect" ? { code: 0, stdout: `${id("1")} <no value> "2020-01-01T00:00:00Z"`, timeout: false } : null), "container-inspect"],
    ["created is not a time", (a) => (a[0] === "inspect" ? { code: 0, stdout: `${id("1")} ${run(1)} "yesterday"`, timeout: false } : null), "container-inspect"],
    ["inspection fails", (a) => (a[0] === "inspect" ? { code: 1, stdout: "", timeout: false } : null), "container-inspect"],
    ["malformed result", (a) => (a[0] === "inspect" ? { code: 0, stdout: 7, timeout: false } : null), "container-inspect"],
    ["driver throws", (a) => { if (a[0] === "inspect") throw new Error("x"); return null; }, "container-inspect"],
    ["removal fails", (a) => (a[0] === "rm" ? { code: 1, stdout: "", timeout: false } : null), "container-rm"],
  ];
  for (const [what, over, reason] of cases) {
    const objs = aged();
    const fd = fakeDocker(objs, over);
    const { l, logs } = launcher(fd);
    const r = await l.sweep();
    assert.deepEqual(r.removed, [], what);
    assert.equal(r.failed, 1, what);
    assert.deepEqual(logs, [{ runId: "-", event: "sweep-failed", reason }], what);
    if (reason !== "container-rm") assert.deepEqual(removals(fd.calls), [], `${what}: no removal`);
  }
});

test("AT9 (design note \"A listing is read up to its last whole line\"): a listing cut at a driver's cap keeps its whole ids", async () => {
  // 1,009 aged containers: 65 bytes per id, so a 64 KiB listing holds 1,008 whole ids and a cut 16-byte fragment.
  const objs = new Map();
  const ids = [];
  for (let i = 0; i < 1009; i++) {
    const x = i.toString(16).padStart(64, "0");
    ids.push(x);
    objs.set(x, { kind: "container", run: run(1), created: NOW - 2 * AGE });
  }
  fakeDocker.cap = 64 * 1024;
  try {
    const fd = fakeDocker(objs);
    const { l, logs } = launcher(fd);
    const r = await l.sweep();
    // The whole ids are swept; the cut one is never named, and the listing is not skipped.
    assert.deepEqual(r.removed, ids.slice(0, 1008));
    for (const a of fd.calls) for (const x of a.slice(1)) if (/^[0-9a-f]+$/.test(x)) assert.equal(x.length, 64, `only full ids: ${a.join(" ")}`);
    assert.deepEqual(logs.filter((e) => e.event === "sweep-failed"), [{ runId: "-", event: "sweep-failed", reason: "container-list-cut" }]);
    // The next sweep's listing is whole again and takes the last one.
    const r2 = await l.sweep();
    assert.deepEqual(r2, { removed: [ids[1008]], freed: [], failed: 0 });
    assert.equal(objs.size, 0);
  } finally {
    fakeDocker.cap = undefined;
  }
});

test("AT9: the sweep's listings use the sweep driver; inspections and removals use the launcher's driver", async () => {
  const objs = new Map([[id("1"), { kind: "container", run: run(1), created: NOW - 2 * AGE }]]);
  const fd = fakeDocker(objs);
  const listed = [];
  const { l } = launcher(fd, { sweepDocker: async (a, ms) => { listed.push(a); return fd.docker(a, ms); } });
  fd.calls.length = 0;
  const r = await l.sweep();
  assert.deepEqual(r.removed, [id("1")]);
  assert.deepEqual(listed.map((a) => a[0]), ["ps", "network"]);
  assert.equal(fd.calls.filter((a) => a[0] === "inspect" || a[0] === "rm").length, 2);
});

/**
 * A clock the fake docker moves: each inspection of an id in `slow` takes `ms` of the sweep's budget. A real call is cut
 * at its limit; these cases test only the budget arithmetic, so the fake may take longer than the 100 ms limit.
 */
function slowInspect(objs, slow, ms) {
  const c = clock();
  const fd = fakeDocker(objs, (a) => {
    if ((a[0] === "inspect" || (a[0] === "network" && a[1] === "inspect")) && slow(a.at(-1))) {
      c.t += ms;
      return { code: 1, stdout: "", timeout: false };
    }
    return null;
  });
  return { fd, c };
}

/** Short call limits, so an id needs 100 + 100 + 2 × 1,000 = 2,200 ms of a kind's share and a listing 1,100 ms. */
const FAST = { callTimeoutMs: 100, rmTimeoutMs: 100, sweepBudgetMs: 10_000 };

test("AT9 (design note \"A sweep is one bounded pass that reaches every object\"): a failing prefix cannot hide the rest", async () => {
  // Ten aged containers whose inspection always fails sort ahead of one removable container. Each failed inspection takes
  // 3 s of the containers' 10 s share, and an id is started only with 2.2 s left, so one sweep reaches three of them.
  const objs = new Map();
  for (let i = 0; i < 10; i++) objs.set(String(i).repeat(64), { kind: "container", run: run(1), created: NOW - 2 * AGE });
  objs.set(id("f"), { kind: "container", run: run(2), created: NOW - 2 * AGE });
  const { fd, c } = slowInspect(objs, (x) => x !== id("f"), 3_000);
  const { l, logs } = launcher(fd, { clock: c, ...FAST });
  const results = [];
  for (let i = 0; i < 4; i++) results.push(await l.sweep());
  assert.deepEqual(results.map((r) => r.removed), [[], [], [], [id("f")]], "each sweep starts after the id the last one reached");
  assert.ok(logs.some((e) => e.reason === "container-budget"));
  assert.equal(objs.has(id("f")), false);
});

test("AT9 (pre-review PR390-r1, low): a share too short for one listing starts no listing", async () => {
  const objs = new Map([[id("1"), { kind: "container", run: run(1), created: NOW - 2 * AGE }]]);
  const fd = fakeDocker(objs);
  const { l, logs } = launcher(fd, { clock: clock(), ...FAST, sweepBudgetMs: 1_000 });
  const r = await l.sweep();
  assert.deepEqual(r, { removed: [], freed: [], failed: 2 });
  assert.deepEqual(fd.calls, [], "no listing is started that could not finish in 1 s (a listing needs 1.1 s)");
  assert.deepEqual(logs.map((e) => e.reason), ["container-budget", "network-budget"]);
});

test("AT9 (Codex PR390-r1): a kind starts no call it cannot finish in its share, and cannot use the next kind's share", async () => {
  const objs = new Map([
    [id("1"), { kind: "container", run: run(1), created: NOW - 2 * AGE }],
    [id("2"), { kind: "container", run: run(1), created: NOW - 2 * AGE }],
    [id("3"), { kind: "network", run: run(1), created: NOW - 2 * AGE }],
  ]);
  // A container inspection takes 8.5 s of the 10 s share, leaving 1.5 s: less than an id needs, so the second is not started.
  const { fd, c } = slowInspect(objs, (x) => x === id("1") || x === id("2"), 8_500);
  const { l, logs } = launcher(fd, { clock: c, ...FAST });
  const r = await l.sweep();
  assert.deepEqual(r.removed, [id("3")], "the networks get their own whole share");
  assert.equal(fd.calls.filter((a) => a[0] === "inspect").length, 1, "the containers stop before a call that could overrun");
  assert.deepEqual(logs.filter((e) => e.event === "sweep-failed").map((e) => e.reason), ["container-inspect", "container-budget"]);
  // A held run's reclaim comes before the first listing, and however long it takes, both kinds still get their shares.
  const order = [];
  const o2 = new Map([[id("4"), { kind: "container", run: run(1), created: NOW - 2 * AGE }], [id("5"), { kind: "network", run: run(1), created: NOW - 2 * AGE }]]);
  const f2 = fakeDocker(o2);
  const d2 = async (a, ms) => { order.push(a[0]); return f2.docker(a, ms); };
  const c2 = clock();
  const l2 = launcher({ docker: d2 }, { sweepDocker: d2, clock: c2, ...FAST }).l;
  l2.runs.set(run(5), { state: "cleanup-failed", runId: run(5), reclaim: async () => { order.push("reclaim"); c2.t += 60_000; return false; } });
  const r2 = await l2.sweep();
  assert.equal(order[0], "reclaim");
  assert.deepEqual(r2.removed, [id("4"), id("5")]);
});

test("AT9 (design note \"A held run is freed by age, never by a guess\"): a cleanup-failed run is freed only once aged out", async () => {
  const objs = new Map();
  // `network create` exits 1 after the key copy: an indeterminate end, so the run is held (`cleanup-failed`). Its network
  // appears anyway, as the daemon may still make it.
  let made = false;
  const fd = fakeDocker(objs, (a) => {
    if (a[0] === "network" && a[1] === "create" && !made) {
      made = true;
      setTimeout(() => objs.set(id("c"), { kind: "network", run: run(1), created: NOW - 1_000 }), 50);
      return { code: 1, stdout: "", timeout: false };
    }
    return null;
  });
  const { l, logs, keys } = launcher(fd);
  const a = await l.handle(start(1));
  assert.equal(a.ok, false);
  await new Promise((r) => setTimeout(r, 30));
  const held = l.runs.get(run(1));
  for (let i = 0; i < 200 && held.state !== "cleanup-failed"; i++) await new Promise((r) => setTimeout(r, 5));
  assert.equal(held.state, "cleanup-failed");
  assert.equal(l.held, 1);
  await new Promise((r) => setTimeout(r, 80));
  assert.ok(objs.has(id("c")), "the late network is there");
  const removesBefore = keys.removes.length;
  // Before the run is older than the cap plus 5 minutes, the sweep leaves it held and its young network in place.
  l.clock.t = held.bornAt + AGE;
  assert.deepEqual(await l.sweep(), { removed: [], freed: [], failed: 0 });
  assert.equal(held.state, "cleanup-failed");
  assert.equal(l.held, 1);
  assert.ok(objs.has(id("c")));
  assert.equal(keys.removes.length, removesBefore, "no key removal before the run has aged out");
  // Once older than that: its key removal is confirmed, its label check finds the network and removes it by id, and it is freed.
  l.clock.t = held.bornAt + AGE + 1;
  const r = await l.sweep();
  assert.deepEqual(r.freed, [run(1)]);
  assert.equal(held.state, "ended");
  assert.equal(l.held, 0);
  assert.ok(!objs.has(id("c")), "the run's late object is removed");
  assert.deepEqual(removals(fd.calls).at(-1), ["network", "rm", "-f", id("c")]);
  assert.equal(keys.removes.at(-1), run(1));
  assert.deepEqual(logs.at(-1), { runId: run(1), event: "swept", reason: "step-failed" });
  // The freed slot admits a new start.
  assert.equal((await l.handle(start(2))).ok, true);
});

test("AT9: a held run whose key removal or label check is not proved stays held", async () => {
  for (const what of ["key removal fails", "label check fails"]) {
    const objs = new Map();
    let fail = false;
    const fd = fakeDocker(objs, (a) => {
      if (a[0] === "network" && a[1] === "create") return { code: 1, stdout: "", timeout: false };
      if (fail && what === "label check fails" && a[0] === "ps" && a.at(-1).startsWith(`label=${LABEL}=`)) return { code: 1, stdout: "", timeout: false };
      return null;
    });
    const { l, keys } = launcher(fd);
    await l.handle(start(1));
    const held = l.runs.get(run(1));
    for (let i = 0; i < 200 && held.state !== "cleanup-failed"; i++) await new Promise((r) => setTimeout(r, 5));
    assert.equal(held.state, "cleanup-failed", what);
    fail = true;
    if (what === "key removal fails") keys.remove = async () => { throw new Error("busy"); };
    l.clock.t = held.bornAt + AGE + 1;
    const r = await l.sweep();
    assert.deepEqual(r.freed, [], what);
    assert.equal(held.state, "cleanup-failed", what);
    assert.equal(l.held, 1, what);
  }
});

test("AT9: a held run whose key copy has not settled is not freed", async () => {
  const fd = fakeDocker(new Map());
  let release;
  const { l, keys } = launcher(fd, { callTimeoutMs: 20 });
  keys.put = () => new Promise((r) => { release = r; });
  await l.handle(start(1));
  const held = l.runs.get(run(1));
  for (let i = 0; i < 400 && held.state !== "cleanup-failed"; i++) await new Promise((r) => setTimeout(r, 5));
  assert.equal(held.state, "cleanup-failed");
  l.clock.t = held.bornAt + AGE + 1;
  assert.deepEqual((await l.sweep()).freed, []);
  assert.equal(held.state, "cleanup-failed");
  release();
  await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual((await l.sweep()).freed, [run(1)]);
  assert.equal(l.held, 0);
});

test("AT9: one sweep at a time; startSweeps runs one now and on its interval until stopped", async () => {
  const fd = fakeDocker(new Map());
  const { l } = launcher(fd);
  const a = l.sweep();
  assert.equal(l.sweep(), a, "a sweep while one runs gets that one");
  await a;
  assert.notEqual(l.sweep(), a);
  await new Promise((r) => setTimeout(r, 5));
  const before = fd.calls.filter((c) => c[0] === "ps").length;
  const stop = l.startSweeps(20);
  await new Promise((r) => setTimeout(r, 70));
  stop();
  const during = fd.calls.filter((c) => c[0] === "ps").length - before;
  assert.ok(during >= 2, `swept now and on the interval (${during})`);
  await new Promise((r) => setTimeout(r, 20));
  const after = fd.calls.filter((c) => c[0] === "ps").length;
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(fd.calls.filter((c) => c[0] === "ps").length, after, "no sweep after stop");
});

test("AT9: a held run with a driver call still pending, or a key removal still running, is not freed until it settles", async (t) => {
  // A `network create` that never answers: the launcher cuts it at its backstop (an indeterminate end) and cleanup's drain
  // gives up at the call limit, so the run is held while the driver's call is still pending.
  // The launcher's backstop timers are unref'd (the socket server holds the event loop in production), so the case holds it.
  const keep = setInterval(() => undefined, 1_000);
  t.after(() => clearInterval(keep));
  let finish;
  const fd = fakeDocker(new Map(), (a) => (a[0] === "network" && a[1] === "create" ? new Promise((r) => { finish = r; }) : null));
  const { l, logs, keys } = launcher(fd, { callTimeoutMs: 20 });
  await l.handle(start(1));
  const held = l.runs.get(run(1));
  for (let i = 0; i < 600 && held.state !== "cleanup-failed"; i++) await new Promise((r) => setTimeout(r, 5));
  assert.equal(held.state, "cleanup-failed");
  l.clock.t = held.bornAt + AGE + 1;
  assert.deepEqual((await l.sweep()).freed, [], "a pending driver call keeps the run held");
  assert.deepEqual(logs.at(-1), { runId: run(1), event: "sweep-failed", reason: "reclaim-pending" });
  // The call settles; now a key removal that hangs keeps it held, and a second sweep does not start another removal.
  finish({ code: 1, stdout: "", timeout: false });
  await new Promise((r) => setTimeout(r, 5));
  let unblock;
  let started = 0;
  keys.remove = () => { started += 1; return new Promise((r) => { unblock = r; }); };
  assert.deepEqual((await l.sweep()).freed, [], "a key removal past its limit keeps the run held");
  assert.deepEqual(logs.at(-1), { runId: run(1), event: "sweep-failed", reason: "reclaim-key" });
  assert.deepEqual((await l.sweep()).freed, []);
  assert.deepEqual(logs.at(-1), { runId: run(1), event: "sweep-failed", reason: "reclaim-key-pending" });
  assert.equal(started, 1, "no removal runs beside one still in flight");
  unblock();
  await new Promise((r) => setTimeout(r, 5));
  keys.remove = async () => undefined;
  assert.deepEqual((await l.sweep()).freed, [run(1)]);
  assert.equal(l.held, 0);
});

test("AT9: an aged object of an ended or a held run is removed; a failed container listing still lets networks be swept", async () => {
  const objs = new Map();
  let failPs = false;
  const fd = fakeDocker(objs, (a) => {
    if (a[0] === "network" && a[1] === "create" && a.includes(`io.devos.sandbox.run=${run(2)}`)) return { code: 1, stdout: "", timeout: false };
    if (failPs && a[0] === "ps" && a.at(-1) === `label=${LABEL}`) return { code: 1, stdout: "", timeout: false };
    if (a[0] === "wait") return { code: 0, stdout: "", timeout: false };
    return null;
  });
  const { l, logs } = launcher(fd);
  // Run 1's sandbox exits at once (a confirmed end); run 2 is held (`cleanup-failed`) and stays younger than the age, so it is not reclaimed.
  assert.equal((await l.handle(start(1))).ok, true);
  for (let i = 0; i < 200 && l.runs.get(run(1)).state !== "ended"; i++) await new Promise((r) => setTimeout(r, 5));
  assert.equal(l.runs.get(run(1)).state, "ended");
  await l.handle(start(2));
  for (let i = 0; i < 200 && l.runs.get(run(2)).state !== "cleanup-failed"; i++) await new Promise((r) => setTimeout(r, 5));
  assert.equal(l.runs.get(run(2)).state, "cleanup-failed");
  objs.set(id("e"), { kind: "container", run: run(1), created: NOW - 2 * AGE });
  objs.set(id("f"), { kind: "network", run: run(2), created: NOW - 2 * AGE });
  const r = await l.sweep();
  assert.deepEqual(r.removed, [id("e"), id("f")]);
  assert.equal(l.runs.get(run(2)).state, "cleanup-failed", "the held run itself is not freed before it ages out");
  // A failed container listing is logged, and the network pass still runs.
  objs.set(id("9"), { kind: "container", run: run(1), created: NOW - 2 * AGE });
  objs.set(id("8"), { kind: "network", run: run(1), created: NOW - 2 * AGE });
  failPs = true;
  const r2 = await l.sweep();
  assert.deepEqual(r2.removed, [id("8")]);
  assert.ok(objs.has(id("9")));
  assert.deepEqual(logs.filter((e) => e.event === "sweep-failed"), [{ runId: "-", event: "sweep-failed", reason: "container-list" }]);
});

test("AT9 (Codex PR389-r1): a held run whose cleanup removal or label check is still pending is not freed until it settles", async (t) => {
  const keep = setInterval(() => undefined, 1_000);
  t.after(() => clearInterval(keep));
  for (const what of ["planned removal", "label check"]) {
    // `network create` fails (the run is held); then one of cleanup's own Docker calls never answers, so the launcher
    // cuts it at its backstop while the driver's call is still pending.
    let finish = null;
    const hang = what === "planned removal"
      ? (a) => a[0] === "rm" && a[2].endsWith("-egress")
      : (a) => a[0] === "ps" && a.at(-1) === `label=${LABEL}=${run(1)}`;
    const fd = fakeDocker(new Map(), (a) => {
      if (a[0] === "network" && a[1] === "create") return { code: 1, stdout: "", timeout: false };
      if (finish === null && hang(a)) return new Promise((r) => { finish = r; });
      return null;
    });
    const { l, logs } = launcher(fd, { callTimeoutMs: 20, rmTimeoutMs: 20, settleChecks: 1 });
    await l.handle(start(1));
    const held = l.runs.get(run(1));
    for (let i = 0; i < 600 && held.state !== "cleanup-failed"; i++) await new Promise((r) => setTimeout(r, 5));
    assert.equal(held.state, "cleanup-failed", what);
    assert.notEqual(finish, null, `${what}: the call is pending`);
    l.clock.t = held.bornAt + AGE + 1;
    assert.deepEqual((await l.sweep()).freed, [], `${what}: a pending cleanup call keeps the run held`);
    assert.deepEqual(logs.at(-1), { runId: run(1), event: "sweep-failed", reason: "reclaim-pending" }, what);
    finish({ code: 0, stdout: "", timeout: false });
    await new Promise((r) => setTimeout(r, 5));
    assert.deepEqual((await l.sweep()).freed, [run(1)], `${what}: freed once it settles`);
  }
});

test("AT9 (c2-b, design note \"Restart cleanup needs nothing and reaches everything\", Codex PR391-r4): the restart sweep removes every labelled object whatever its age, by id, still proves each one, and needs no catalogue", async () => {
  const objs = new Map([
    [id("1"), { kind: "container", run: run(1), created: NOW - 1_000 }],
    [id("2"), { kind: "network", run: run(1), created: NOW - 1_000 }],
    [id("3"), { kind: "container", run: run(2), created: NOW - 2 * AGE }],
    [id("5"), { kind: "container", run: undefined, created: NOW - 1_000 }],
    [id("6"), { kind: "network", run: undefined, created: NOW - 1_000 }],
    [id("7"), { kind: "container", run: "not-a-uuid", created: NOW - 1_000 }],
  ]);
  const fd = fakeDocker(objs);
  const logs = [];
  const r = await restartSweep({ docker: fd.docker, sweepDocker: fd.docker, log: (e) => logs.push(e) });
  assert.deepEqual(r, { removed: [id("1"), id("3"), id("2")], failed: 1 });
  assert.deepEqual([...objs.keys()], [id("5"), id("6"), id("7")], "unlabelled objects and an unproved label are kept");
  assert.deepEqual(removals(fd.calls), [["rm", "-f", id("1")], ["rm", "-f", id("3")], ["network", "rm", "-f", id("2")]]);
  for (const a of fd.calls) assert.ok(!a.includes(id("5")) && !a.includes(id("6")), `unlabelled object never touched: ${a.join(" ")}`);
  // The failure line names the object that blocks the start (pre-review of PR391-r3, low).
  assert.ok(logs.some((e) => e.event === "sweep-failed" && e.reason === "container-inspect" && e.object === id("7")));
  // The periodic sweep keeps its age rule: a young labelled object is kept.
  const { l } = launcher(fd);
  objs.set(id("8"), { kind: "container", run: run(3), created: NOW - 1_000 });
  assert.deepEqual((await l.sweep()).removed, []);
  assert.ok(objs.has(id("8")));
  assert.equal(typeof l.startupSweep, "undefined", "the launcher has no start-up sweep of its own any more");
});

test("Codex PR391-r4 (medium): a failing prefix never shadows a later object: every object is tried on every restart, with no time share", async () => {
  const objs = new Map();
  for (let i = 1; i <= 6; i++) objs.set(id(String(i)), { kind: "container", run: run(i), created: NOW - 1_000 });
  // The first two removals hang past their limit on every restart; the rest are removable.
  const hang = new Set([id("1"), id("2")]);
  const fd = fakeDocker(objs, (argv) => (argv[0] === "rm" && hang.has(argv.at(-1)) ? new Promise(() => {}) : null));
  for (let restart = 0; restart < 2; restart++) {
    const r = await restartSweep({ docker: fd.docker, sweepDocker: fd.docker, log: () => {}, callMs: 20, rmMs: 20 });
    assert.equal(r.failed, 2, `restart ${restart}: the two hung removals fail`);
    assert.deepEqual([...objs.keys()].sort(), [id("1"), id("2")], `restart ${restart}: every removable object after them is gone`);
  }
});

test("Codex PR393-r2 pre-review (low): a failed inspection never stops a later object, and a failed container listing never skips the networks", async () => {
  const objs = new Map([
    [id("1"), { kind: "container", run: run(1), created: NOW - 1_000 }],
    [id("2"), { kind: "container", run: run(2), created: NOW - 1_000 }],
    [id("3"), { kind: "network", run: run(1), created: NOW - 1_000 }],
  ]);
  // The first container's inspection fails; the one after it is still removed.
  const fd = fakeDocker(objs, (argv) => (argv[0] === "inspect" && argv.at(-1) === id("1") ? { code: 1, stdout: "", timeout: false } : null));
  const logs = [];
  const r = await restartSweep({ docker: fd.docker, sweepDocker: fd.docker, log: (e) => logs.push(e) });
  assert.deepEqual(r, { removed: [id("2"), id("3")], failed: 1 });
  assert.ok(logs.some((e) => e.event === "sweep-failed" && e.reason === "container-inspect" && e.object === id("1")));
  // A failed container listing is one failure, and the network pass still runs.
  objs.set(id("4"), { kind: "network", run: run(2), created: NOW - 1_000 });
  const fd2 = fakeDocker(objs, (argv) => (argv[0] === "ps" ? { code: 1, stdout: "", timeout: false } : null));
  const r2 = await restartSweep({ docker: fd2.docker, sweepDocker: fd2.docker, log: () => {} });
  assert.deepEqual(r2, { removed: [id("4")], failed: 1 });
  assert.deepEqual([...objs.keys()], [id("1")], "only the container whose listing failed is left");
});
