// M3.1-c1 (DEVOS-290, docs/modules/M3.1.md "Part c split"): the launcher core with a fake `docker` (AT8, AT10).
import { test } from "node:test";
import assert from "node:assert/strict";
import { Launcher } from "../../packages/sandbox/dist/index.js";
import { sandboxPlan } from "../../packages/sandbox/dist/plan.js";

const D = "a".repeat(64);
const CAT = {
  images: { builder: `ghcr.io/devos/sandbox-builder@sha256:${D}`, tester: `ghcr.io/devos/sandbox-tester@sha256:${D}`, architect: `ghcr.io/devos/sandbox-architect@sha256:${D}` },
  proxyImage: `ghcr.io/devos/sandbox-egress@sha256:${D}`,
  hosts: { builder: ["registry.npmjs.org"], tester: ["registry.npmjs.org"], architect: [] },
  caps: { wallMinutes: 45, memoryMb: 2048, cpus: 2, pids: 512, concurrent: 2 },
  worktreeRoot: "/srv/devos/worktrees",
  modelKeyFile: "/root/.devos/sandbox/model-key",
};
const run = (n) => `0f1e2d3c-4b5a-4968-8776-a5b4c3d2e1f${n}`;
const start = (n, extra = {}) => ({ op: "start", runId: run(n), projectSlug: "demo-app", worktree: "demo-app-t42", role: "builder", ...extra });

/** A fake docker: every call is recorded; `wait` resolves when the test says the sandbox exits. */
function fakeDocker(behave = () => null) {
  const calls = [];
  const times = [];
  const waits = new Map();
  const docker = async (argv, timeoutMs) => {
    calls.push(argv);
    times.push(timeoutMs);
    const b = behave(argv, timeoutMs);
    if (b) return b;
    if (argv[0] === "image") return { code: 0, stdout: JSON.stringify({ Env: [] }), timeout: false };
    if (argv[0] === "wait") return new Promise((resolve) => waits.set(argv[1], resolve));
    return { code: 0, stdout: "", timeout: false };
  };
  const exit = (name, code = 0) => waits.get(name)?.({ code, stdout: "", timeout: false });
  return { docker, calls, times, exit, waits };
}
function launcher(fd, extra = {}) {
  const logs = [];
  const keys = { puts: [], removes: [], async put(id) { this.puts.push(id); }, async remove(id) { this.removes.push(id); } };
  const l = new Launcher({ catalogue: CAT, docker: fd.docker, keys, log: (e) => logs.push(e), ...extra });
  return { l, logs, keys };
}
const cleanupOf = (calls, n) => calls.filter((a) => (a[0] === "rm" || (a[0] === "network" && a[1] === "rm")) && a.at(-1).includes(run(n)));
const until = async (f) => { for (let i = 0; i < 200 && !f(); i++) await new Promise((r) => setTimeout(r, 5)); assert.ok(f()); };

test("AT8: only schema-valid requests are accepted, and a refused one runs nothing", { timeout: 20_000 }, async () => {
  const fd = fakeDocker();
  const { l } = launcher(fd);
  for (const bad of [null, {}, { op: "start" }, { ...start(0), image: "x" }, { ...start(0), runId: "nope" }, { ...start(0), worktree: "../x" }, { op: "rm" }]) {
    assert.deepEqual(await l.handle(bad), { ok: false, error: "bad_request" }, JSON.stringify(bad));
  }
  assert.equal(fd.calls.length, 0);
});

test("AT8: a run's sandbox, proxy and network are removed once after exit, failure, timeout and cancel", { timeout: 20_000 }, async () => {
  // Exit: preflight, the plan's steps, start, then wait; cleanup once when the sandbox exits.
  {
    const fd = fakeDocker();
    const { l, keys, logs } = launcher(fd);
    const a = await l.handle(start(0));
    assert.equal(a.ok, true, JSON.stringify(a));
    // Codex PR376-r1 (low): the whole call sequence is the plan's, in order: preflight, every step, start, wait.
    const tokenArg = fd.calls.flat().find((x) => x.startsWith("DEVOS_PROXY_TOKEN="));
    const plan = sandboxPlan(start(0), CAT, tokenArg.slice("DEVOS_PROXY_TOKEN=".length));
    assert.deepEqual(fd.calls, [...plan.preflight.map((p) => p.argv), ...plan.steps, ["start", plan.names.sandbox], ["wait", plan.names.sandbox]]);
    fd.exit(fd.calls.at(-1)[1]);
    await until(() => (l.runs.get(run(0)).state === "ended"));
    assert.deepEqual(cleanupOf(fd.calls, 0).map((c) => [c[0], c[1], c.at(-1)]), [["rm", "-f", a.names.sandbox], ["rm", "-f", a.names.proxy], ["network", "rm", a.names.network]], "cleanup in order: sandbox, proxy, network");
    assert.deepEqual(Object.keys(a.names).sort(), ["network", "proxy", "sandbox"]);
    assert.deepEqual(keys.puts, [run(0)]);
    assert.deepEqual(keys.removes, [run(0)]);
    assert.equal(l.held, 0);
    assert.deepEqual(logs.map((e) => e.event), ["started", "ended"]);
    assert.equal(logs[1].reason, "exited");
    // ADR-0011 (pre-review c1): every call is timed. Preflight and steps get the 30 s call limit, every cleanup call
    // the 60 s rm limit, and only `docker wait` gets the rest of the wall clock.
    fd.calls.forEach((c, i) => {
      const isCleanup = cleanupOf([c], 0).length === 1;
      const want = c[0] === "wait" ? null : isCleanup ? 60_000 : 30_000;
      if (want === null) assert.ok(fd.times[i] > 44 * 60_000 && fd.times[i] <= 45 * 60_000 + 1_000, `wait timeout ${fd.times[i]}`);
      else assert.equal(fd.times[i], want, `timeout of ${c.slice(0, 2).join(" ")}`);
    });
  }
  // A step fails, and a step times out: the start is refused and cleanup runs once.
  for (const [what, result] of [["fails", { code: 1, stdout: "", timeout: false }], ["times out", { code: null, stdout: "", timeout: true }]]) {
    const fd = fakeDocker((argv) => (argv[0] === "network" && argv[1] === "connect" ? result : null));
    const { l } = launcher(fd);
    const a = await l.handle(start(1));
    assert.equal(a.ok, false, what);
    await until(() => l.runs.get(run(1)).state === "ended");
    assert.equal(cleanupOf(fd.calls, 1).length, 3, what);
    assert.ok(!fd.calls.some((c) => c[0] === "wait"), `${what}: nothing after the failed step`);
    assert.equal(fd.calls.filter((c) => c[0] === "network" && c[1] === "connect").length, 1, `${what}: the failed step is not retried`);
    assert.equal(l.held, 0);
  }
  // Cancel while running: cleanup once, even if cancel is repeated.
  {
    const fd = fakeDocker();
    const { l } = launcher(fd);
    assert.equal((await l.handle(start(2))).ok, true);
    assert.deepEqual(await l.handle({ op: "cancel", runId: run(2) }), { ok: true, runId: run(2) });
    assert.deepEqual(await l.handle({ op: "cancel", runId: run(2) }), { ok: true, runId: run(2) });
    fd.exit(fd.calls.find((c) => c[0] === "wait")[1]); // a late exit changes nothing
    await until(() => l.runs.get(run(2)).state === "ended");
    assert.equal(cleanupOf(fd.calls, 2).length, 3);
    assert.equal((await l.handle({ op: "status", runId: run(2) })).reason, "cancel");
  }
  // Wall clock: `docker wait` is timed to the rest of the run's wall clock.
  {
    let waitMs = 0;
    const fd = fakeDocker((argv, t) => (argv[0] === "wait" ? (waitMs = t, { code: null, stdout: "", timeout: true }) : null));
    const { l } = launcher(fd);
    assert.equal((await l.handle(start(3, { limits: { wallMinutes: 1 } }))).ok, true);
    await until(() => waitMs > 0);
    assert.ok(waitMs > 59_000 && waitMs <= 61_000, `wait is timed to the rest of the wall clock (${waitMs})`);
    await until(() => l.runs.get(run(3)).state === "ended");
    assert.equal((await l.handle({ op: "status", runId: run(3) })).reason, "wall-clock");
    assert.equal(cleanupOf(fd.calls, 3).length, 3);
  }
  // A preflight image that fails its check starts nothing and needs no cleanup.
  {
    const fd = fakeDocker((argv) => (argv[0] === "image" ? { code: 0, stdout: JSON.stringify({ Volumes: { "/x": {} } }), timeout: false } : null));
    const { l, keys } = launcher(fd);
    assert.equal((await l.handle(start(4))).ok, false);
    await until(() => l.runs.get(run(4)).state === "ended");
    assert.ok(fd.calls.every((c) => c[0] === "image"));
    assert.deepEqual(keys.puts, []);
  }
  // Codex PR380-r1: the sandbox image is checked too, not only the proxy image (inspected first). A valid proxy config and
  // a sandbox image with a volume or an undeclared env value starts nothing.
  // `DEVOS_PROXY_TOKEN` is allowed on the proxy and refused on the sandbox, so it pins that the sandbox output is checked
  // against the sandbox's rules (pre-review nit).
  for (const bad of [{ Volumes: { "/x": {} } }, { Env: ["EXTRA=1"] }, { Env: ["DEVOS_PROXY_TOKEN=x"] }]) {
    const fd = fakeDocker((argv) => (argv[0] === "image" ? { code: 0, stdout: JSON.stringify(argv.includes(CAT.images.builder) ? bad : { Env: [] }), timeout: false } : null));
    const { l, keys } = launcher(fd);
    const a = await l.handle(start(4));
    assert.deepEqual([a.ok, a.reason], [false, "bad_image"], JSON.stringify(bad));
    assert.equal(fd.calls.filter((c) => c[0] === "image").length, 2, "both images were inspected");
    assert.ok(fd.calls.every((c) => c[0] === "image"), "nothing created");
    assert.deepEqual(keys.puts, []);
  }
});

test("AT10: a start beyond caps.concurrent is busy and runs nothing; a cleaning run holds its slot", { timeout: 20_000 }, async () => {
  let releaseRm;
  const rmGate = new Promise((r) => { releaseRm = r; });
  const fd = fakeDocker((argv) => (argv[0] === "rm" ? rmGate.then(() => ({ code: 0, stdout: "", timeout: false })) : null));
  const { l } = launcher(fd);
  assert.equal((await l.handle(start(5))).ok, true);
  assert.equal((await l.handle(start(6))).ok, true);
  const before = fd.calls.length;
  assert.deepEqual(await l.handle(start(7)), { ok: false, error: "busy" });
  assert.equal(fd.calls.length, before, "a busy start runs no docker command");
  // Cancel one: while its cleanup is still running, the slot stays held.
  const cancelling = l.handle({ op: "cancel", runId: run(5) });
  await until(() => l.runs.get(run(5)).state === "cleaning");
  assert.deepEqual(await l.handle(start(8)), { ok: false, error: "busy" });
  releaseRm();
  await cancelling;
  assert.equal(l.runs.get(run(5)).state, "ended");
  assert.equal((await l.handle(start(8))).ok, true, "the slot is free once cleanup has finished");
  assert.equal(l.held, 2);
});

test("AT8 (design note \"Cleanup follows the step in flight\"): cancel during a create or the key copy cleans up after it", { timeout: 20_000 }, async () => {
  // Cancel while the sandbox's `create` is still running: nothing is removed before it returns.
  {
    let releaseCreate;
    const gate = new Promise((r) => { releaseCreate = r; });
    const fd = fakeDocker((argv) => (argv[0] === "create" && String(argv[2]).endsWith("-run") ? gate.then(() => ({ code: 0, stdout: "", timeout: false })) : null));
    const { l, keys } = launcher(fd);
    const starting = l.handle(start(0));
    await until(() => fd.calls.some((c) => c[0] === "create" && String(c[2]).endsWith("-run")));
    const cancelling = l.handle({ op: "cancel", runId: run(0) });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(cleanupOf(fd.calls, 0).length, 0, "nothing is removed while the create is in flight");
    assert.equal(l.held, 1);
    releaseCreate();
    await cancelling;
    assert.equal((await starting).ok, false);
    assert.equal(cleanupOf(fd.calls, 0).length, 3);
    assert.ok(!fd.calls.some((c) => c[0] === "start" && String(c[1]).endsWith("-run")), "the sandbox is never started after the cancel");
    assert.deepEqual(keys.removes, [run(0)]);
    assert.equal(l.held, 0);
  }
  // Cancel while the key copy is still being written: it is removed once written.
  {
    const fd = fakeDocker();
    let releasePut;
    const gate = new Promise((r) => { releasePut = r; });
    const order = [];
    const keys = { async put(id) { order.push("put-start"); await gate; order.push(`put ${id}`); }, async remove(id) { order.push(`remove ${id}`); } };
    const l = new Launcher({ catalogue: CAT, docker: fd.docker, keys, log: () => {} });
    const starting = l.handle(start(1));
    await until(() => order.includes("put-start"));
    const cancelling = l.handle({ op: "cancel", runId: run(1) });
    releasePut();
    await cancelling;
    assert.equal((await starting).ok, false);
    assert.deepEqual(order, ["put-start", `put ${run(1)}`, `remove ${run(1)}`]);
    assert.ok(!fd.calls.some((c) => c[0] === "create"), "nothing is created after the cancel");
    assert.equal(l.runs.get(run(1)).state, "ended");
    assert.equal(l.held, 0);
  }
  // A key copy that fails is still removed, and nothing is created.
  {
    const fd = fakeDocker();
    const removes = [];
    const keys = { async put() { throw new Error("chown"); }, async remove(id) { removes.push(id); } };
    const l = new Launcher({ catalogue: CAT, docker: fd.docker, keys, log: () => {} });
    const a = await l.handle(start(2));
    assert.deepEqual([a.ok, a.reason], [false, "key-failed"]);
    await until(() => l.runs.get(run(2)).state === "ended");
    assert.deepEqual(removes, [run(2)]);
    assert.ok(!fd.calls.some((c) => c[0] === "create"));
    assert.equal(l.held, 0);
  }
});

/** A fake clock (pre-review c1): `now` moves only when the test says so; the wall timer fires only when the test fires it. */
function fakeClock() {
  const c = { t: 0, timers: [], cleared: [] };
  c.now = () => c.t;
  c.setTimer = (fn, ms) => { const h = { fn, ms }; c.timers.push(h); return h; };
  c.clearTimer = (h) => { c.cleared.push(h); };
  return c;
}

test("AT8 (design note \"A deadline is checked, not only timed\"): a step that returns after the deadline starts no further step", { timeout: 20_000 }, async () => {
  // Codex PR376-r1: the last preflight step and the final `docker start` count too, so a late last inspection copies no
  // key and a late start is not acknowledged.
  const isRunStart = (a) => a[0] === "start" && a[1].endsWith("-run");
  for (const [at, late, nth] of [
    ["preflight", (a) => a[0] === "image", 0],
    ["last preflight", (a) => a[0] === "image", 1],
    ["steps", (a) => a[0] === "network" && a[1] === "create", 0],
    ["final start", isRunStart, 0],
  ]) {
    const clock = fakeClock();
    // The chosen call returns 2 minutes late on a 1-minute run.
    let seen = 0;
    const fd = fakeDocker((argv) => { if (late(argv) && seen++ === nth) clock.t += 120_000; return null; });
    const { l, logs, keys } = launcher(fd, { clock });
    const a = await l.handle(start(0, { limits: { wallMinutes: 1 } }));
    assert.deepEqual([a.ok, a.reason], [false, "wall-clock"], at);
    await until(() => l.runs.get(run(0)).state === "ended");
    const lateIdx = fd.calls.findIndex((c, i) => late(c) && fd.calls.slice(0, i + 1).filter(late).length === nth + 1);
    const after = fd.calls.slice(lateIdx + 1).filter((c) => cleanupOf([c], 0).length === 0);
    assert.deepEqual(after, [], `${at}: nothing but cleanup runs after the late step`);
    const inPreflight = at === "preflight" || at === "last preflight";
    assert.equal(cleanupOf(fd.calls, 0).length, inPreflight ? 0 : 3, `${at}: cleanup once`);
    assert.deepEqual(keys.puts, inPreflight ? [] : [run(0)], `${at}: the key is copied only after an in-time preflight`);
    assert.deepEqual(logs.map((e) => [e.event, e.reason]), [["ended", "wall-clock"]], `${at}: never started`);
    assert.equal(l.held, 0);
  }
});

test("AT8: the wall timer ends a running sandbox as wall-clock, cleans up once and is cleared on any other end", { timeout: 20_000 }, async () => {
  {
    const clock = fakeClock();
    const fd = fakeDocker();
    const { l } = launcher(fd, { clock });
    assert.equal((await l.handle(start(1, { limits: { wallMinutes: 2 } }))).ok, true);
    assert.equal(clock.timers.length, 1);
    assert.equal(clock.timers[0].ms, 120_000, "the wall timer is set to the run's wall clock");
    clock.timers[0].fn(); // the wall clock runs out while the sandbox is running
    await until(() => l.runs.get(run(1)).state === "ended");
    fd.exit(fd.calls.find((c) => c[0] === "wait")[1]); // a late exit changes nothing
    assert.equal((await l.handle({ op: "status", runId: run(1) })).reason, "wall-clock");
    assert.equal(cleanupOf(fd.calls, 1).length, 3);
    assert.equal(l.held, 0);
  }
  {
    const clock = fakeClock();
    const fd = fakeDocker();
    const { l } = launcher(fd, { clock });
    assert.equal((await l.handle(start(2))).ok, true);
    fd.exit(fd.calls.find((c) => c[0] === "wait")[1]);
    await until(() => l.runs.get(run(2)).state === "ended");
    assert.deepEqual(clock.cleared, [clock.timers[0]], "an exit clears the wall timer");
  }
});

test("AT10: a run's slot is freed even if logging its end throws", { timeout: 20_000 }, async () => {
  const fd = fakeDocker();
  const l = new Launcher({ catalogue: CAT, docker: fd.docker, keys: { async put() {}, async remove() {} },
    log: (e) => { if (e.event === "ended") throw new Error("log down"); } });
  assert.equal((await l.handle(start(3))).ok, true);
  await l.handle({ op: "cancel", runId: run(3) });
  assert.equal(l.runs.get(run(3)).state, "ended");
  assert.equal(l.held, 0, "the slot is free");
  // And a log that throws on "started" does not end a run that started (pre-review c1-a-i, low).
  const fd2 = fakeDocker();
  const l2 = new Launcher({ catalogue: CAT, docker: fd2.docker, keys: { async put() {}, async remove() {} },
    log: (e) => { if (e.event === "started") throw new Error("log down"); } });
  assert.equal((await l2.handle(start(4))).ok, true);
  assert.equal(l2.runs.get(run(4)).state, "running");
  assert.ok(!fd2.calls.some((c) => c[0] === "rm"), "nothing is removed");
  await l2.handle({ op: "cancel", runId: run(4) });
  assert.equal(l2.held, 0);
});

test("AT8 (design note \"An end is confirmed, not assumed\"): an unconfirmed removal keeps the slot and fails the cancel", { timeout: 20_000 }, async () => {
  for (const [what, bad] of [
    ["rm times out", (a) => (a[0] === "rm" && a[2].endsWith("-run") ? { code: null, stdout: "", timeout: true } : null)],
    ["network rm fails", (a) => (a[0] === "network" && a[1] === "rm" ? { code: 1, stdout: "", timeout: false } : null)],
  ]) {
    const fd = fakeDocker(bad);
    const { l, logs } = launcher(fd);
    assert.equal((await l.handle(start(4))).ok, true, what);
    assert.deepEqual(await l.handle({ op: "cancel", runId: run(4) }), { ok: false, error: "cleanup-failed", runId: run(4) }, what);
    assert.equal(l.runs.get(run(4)).state, "cleanup-failed", what);
    assert.equal(cleanupOf(fd.calls, 4).length, 3, `${what}: every removal is still tried`);
    assert.equal(l.held, 1, `${what}: the slot stays held`);
    assert.deepEqual(logs.map((e) => [e.event, e.reason]), [["started", undefined], ["cleanup-failed", "cancel"]], what);
  }
  // A key removal that throws is unconfirmed too.
  const fd = fakeDocker();
  const l = new Launcher({ catalogue: CAT, docker: fd.docker, log: () => {},
    keys: { async put() {}, async remove() { throw new Error("rm"); } } });
  assert.equal((await l.handle(start(5))).ok, true);
  assert.equal((await l.handle({ op: "cancel", runId: run(5) })).error, "cleanup-failed");
  assert.equal(l.held, 1);
});

test("AT8 (Codex PR376-r2): a key copy that never returns is cut at the call limit, and a late copy is removed when it settles", { timeout: 20_000 }, async () => {
  let finish;
  const fd = fakeDocker();
  const removes = [];
  const l = new Launcher({ catalogue: CAT, docker: fd.docker, log: () => {}, callTimeoutMs: 100,
    keys: { put: () => new Promise((r) => { finish = r; }), async remove(id) { removes.push(id); } } });
  const t0 = Date.now();
  const a = await l.handle(start(6));
  assert.deepEqual([a.ok, a.reason], [false, "timeout"]);
  assert.ok(Date.now() - t0 < 3_000, "the start answers at the call limit");
  await until(() => l.runs.get(run(6)).state === "ended");
  assert.equal(l.held, 1, "the late copy still holds the slot (design note \"Key work holds the slot\")");
  assert.equal(cleanupOf(fd.calls, 6).length, 3);
  assert.deepEqual(removes, [run(6)]);
  // The copy finishes after cleanup: what it wrote is removed again, and only then is the slot freed.
  finish();
  await until(() => removes.length === 2);
  await until(() => l.held === 0);
  // A cancel while the copy hangs answers too.
  const fd2 = fakeDocker();
  const l2 = new Launcher({ catalogue: CAT, docker: fd2.docker, log: () => {}, callTimeoutMs: 200,
    keys: { put: () => new Promise(() => {}), async remove() {} } });
  const pending = l2.handle(start(7));
  await until(() => l2.runs.get(run(7))?.state === "steps");
  const c = await Promise.race([l2.handle({ op: "cancel", runId: run(7) }), new Promise((r) => setTimeout(() => r("hung"), 3_000))]);
  assert.deepEqual(c, { ok: true, runId: run(7) });
  assert.equal((await pending).ok, false);
  assert.equal(l2.held, 1, "a copy that never settles keeps the slot");
});

test("AT8 (pre-review r3): a late key copy whose second removal fails is logged as key-remove-failed", { timeout: 20_000 }, async () => {
  let finish;
  let n = 0;
  const logs = [];
  const l = new Launcher({ catalogue: CAT, docker: fakeDocker().docker, log: (e) => logs.push(e), callTimeoutMs: 100,
    keys: { put: () => new Promise((r) => { finish = r; }), async remove() { n += 1; if (n === 2) throw new Error("rm"); } } });
  assert.equal((await l.handle(start(8))).ok, false);
  await until(() => l.runs.get(run(8)).state === "ended");
  finish();
  await until(() => logs.some((e) => e.event === "key-remove-failed"));
  assert.deepEqual(logs.map((e) => [e.event, e.reason]), [["ended", "timeout"], ["key-remove-failed", "timeout"]]);
});

test("AT8 (Codex PR376-r3): a timed-out key copy that settles while the first removal runs is removed again", { timeout: 20_000 }, async () => {
  let finish;
  let releaseFirst;
  const removes = [];
  const l = new Launcher({ catalogue: CAT, docker: fakeDocker().docker, log: () => {}, callTimeoutMs: 100,
    keys: {
      put: () => new Promise((r) => { finish = r; }),
      remove(id) { removes.push(id); return removes.length === 1 ? new Promise((r) => { releaseFirst = r; }) : Promise.resolve(); },
    } });
  assert.equal((await l.handle(start(9))).ok, false);
  await until(() => removes.length === 1);
  finish(); // the copy writes and settles while the first removal is still running
  await new Promise((r) => setTimeout(r, 20));
  releaseFirst();
  await until(() => l.runs.get(run(9)).state === "ended");
  await until(() => removes.length === 2);
});

test("AT8 (pre-review c1-a, low): a start the plan refuses (over a lowered catalogue cap) answers bad_request, runs nothing and holds no slot", { timeout: 20_000 }, async () => {
  // The catalogue's cap is below decision 4's ceiling, so `parseRequest` accepts the request and `sandboxPlan` refuses it:
  // this is the launcher's own plan-refusal path, not the schema check (pre-review c1-a pass 2).
  const fd = fakeDocker();
  const { l, keys, logs } = launcher(fd, { catalogue: { ...CAT, caps: { ...CAT.caps, wallMinutes: 30 } } });
  assert.deepEqual(await l.handle(start(7, { limits: { wallMinutes: 31 } })), { ok: false, error: "bad_request", reason: "bad_request" });
  assert.equal(fd.calls.length, 0, "no Docker call for a refused start");
  assert.deepEqual(keys.puts, [], "no key copy for a refused start");
  assert.equal(l.held, 0, "a refused start holds no slot");
  assert.deepEqual(logs.filter((e) => e.runId === run(7)).map((e) => [e.event, e.reason]), [["ended", "bad_request"]]);
  // The refused run is kept as ended (for `status`), so its run id is not reused: run ids are fresh uuids.
  assert.deepEqual(await l.handle(start(7)), { ok: false, error: "bad_request" });
  // A request within the lowered cap starts.
  const ok = l.handle(start(8, { limits: { wallMinutes: 30 } }));
  await until(() => fd.waits.size === 1);
  assert.equal((await ok).ok, true);
  fd.exit([...fd.waits.keys()][0]);
  await until(() => l.held === 0);
});

test("AT8 (design note \"A run's id is held until its key work settles\", Codex PR381-r1): a run with late key work is not pruned, so its id is not reused", { timeout: 20_000 }, async () => {
  const fd = fakeDocker();
  let finish;
  const removes = [];
  let puts = 0;
  const keys = {
    put: () => { puts += 1; return puts === 1 ? new Promise((r) => { finish = r; }) : Promise.resolve(); },
    async remove(id) { removes.push(id); },
  };
  const l = new Launcher({ catalogue: CAT, docker: fd.docker, keys, log: () => {}, callTimeoutMs: 100, maxEnded: 1 });
  // Run 1's copy outlives its timeout; the run ends confirmed and frees its slot.
  assert.deepEqual((await l.handle(start(1))).reason, "timeout");
  await until(() => l.runs.get(run(1)).state === "ended");
  assert.equal(l.held, 1, "run 1's late copy holds its slot");
  // Run 2 ends too; with maxEnded 1, run 1 would be pruned now if it were retired.
  assert.equal((await l.handle(start(2))).ok, true);
  await l.handle({ op: "cancel", runId: run(2) });
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(l.runs.has(run(1)), "the run with late key work is kept");
  assert.deepEqual(await l.handle(start(1)), { ok: false, error: "bad_request" }, "its id is not accepted again");
  // Once the late copy settles and its removal runs, the run is retired: it becomes the newest ended run, and run 2 is
  // pruned to keep the list at maxEnded.
  finish();
  await until(() => !l.runs.has(run(2)));
  assert.ok(l.runs.has(run(1)));
  assert.deepEqual(removes.filter((id) => id === run(1)).length, 2, "the late copy is removed again");
});

test("AT8 (Codex PR381-r1, low): a request object is read once, so an accessor cannot change the run id after its check", { timeout: 20_000 }, async () => {
  const fd = fakeDocker();
  const { l } = launcher(fd);
  let reads = 0;
  const req = { ...start(3) };
  Object.defineProperty(req, "runId", { enumerable: true, get: () => (reads++ === 0 ? run(3) : "../../evil") });
  const a = await l.handle(req);
  assert.equal(a.ok, true);
  assert.deepEqual([...l.runs.keys()], [run(3)]);
  assert.equal(reads, 1);
  await l.handle({ op: "cancel", runId: run(3) });
});

test("AT8 (design note \"A run's id is held until its key work settles\", pre-review r2): a copy that settles during the first removal holds the id until its late removal has run", { timeout: 20_000 }, async () => {
  const fd = fakeDocker();
  let finishPut;
  let finishLateRemove;
  let removes = 0;
  let puts = 0;
  const keys = {
    put: () => { puts += 1; return puts === 1 ? new Promise((r) => { finishPut = r; }) : Promise.resolve(); },
    remove: () => {
      removes += 1;
      if (removes === 1) { finishPut(); return new Promise((r) => setTimeout(r, 10)); } // the copy settles during the first removal
      if (removes === 2) return new Promise((r) => { finishLateRemove = r; }); // the late removal is still pending
      return Promise.resolve();
    },
  };
  const l = new Launcher({ catalogue: CAT, docker: fd.docker, keys, log: () => {}, callTimeoutMs: 100, maxEnded: 1 });
  assert.equal((await l.handle(start(1))).reason, "timeout");
  await until(() => l.runs.get(run(1)).state === "ended" && removes === 2);
  assert.equal((await l.handle(start(2))).ok, true);
  await l.handle({ op: "cancel", runId: run(2) });
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(await l.handle(start(1)), { ok: false, error: "bad_request" }, "the id is held while the late removal runs");
  assert.equal(l.held, 1, "and so is its slot (design note \"Key work holds the slot\")");
  finishLateRemove();
  await until(() => l.held === 0);
  await until(() => !l.runs.has(run(2)));
  assert.ok(l.runs.has(run(1)), "retired once the late removal settled");
});

test("AT10 (design note \"Key work holds the slot\", Codex PR381-r2): a stalled key copy holds its slot, so a sustained stall is bounded by caps.concurrent", { timeout: 20_000 }, async () => {
  const fd = fakeDocker();
  const finish = [];
  let puts = 0;
  const keys = { put: () => { puts += 1; return new Promise((r) => finish.push(r)); }, async remove() {} };
  const l = new Launcher({ catalogue: CAT, docker: fd.docker, keys, log: () => {}, callTimeoutMs: 100 });
  // Two runs (the cap) whose copies outlive the call limit: each ends confirmed but keeps its slot.
  for (const n of [1, 2]) {
    assert.equal((await l.handle(start(n))).reason, "timeout");
    await until(() => l.runs.get(run(n)).state === "ended");
  }
  assert.equal(l.held, 2);
  // While the stall lasts, a fresh start is busy: no run is kept, no Docker call and no key copy is made.
  const calls = fd.calls.length;
  assert.deepEqual(await l.handle(start(3)), { ok: false, error: "busy" });
  assert.equal(fd.calls.length, calls);
  assert.equal(puts, 2);
  assert.ok(!l.runs.has(run(3)));
  // One copy settles: its late removal runs and its slot is freed, so the next start is admitted.
  finish[0]();
  await until(() => l.held === 1);
  assert.equal((await l.handle(start(3))).reason, "timeout");
  finish[1]();
  finish[2]();
  await until(() => l.held === 0);
});

test("AT8 (Codex PR381-r2): a first key removal that hangs past the call limit fails the cancel and keeps the slot", { timeout: 20_000 }, async () => {
  const fd = fakeDocker();
  const logs = [];
  const l = new Launcher({ catalogue: CAT, docker: fd.docker, log: (e) => logs.push(e), callTimeoutMs: 100,
    keys: { async put() {}, remove: () => new Promise(() => {}) } });
  assert.equal((await l.handle(start(4))).ok, true);
  const c = await Promise.race([l.handle({ op: "cancel", runId: run(4) }), new Promise((r) => setTimeout(() => r("hung"), 3_000))]);
  assert.deepEqual(c, { ok: false, error: "cleanup-failed", runId: run(4) });
  assert.equal(l.runs.get(run(4)).state, "cleanup-failed");
  assert.equal(l.held, 1);
  assert.equal(cleanupOf(fd.calls, 4).length, 3, "the Docker removals ran first");
  assert.deepEqual(logs.map((e) => [e.event, e.reason]), [["started", undefined], ["cleanup-failed", "cancel"]]);
});
