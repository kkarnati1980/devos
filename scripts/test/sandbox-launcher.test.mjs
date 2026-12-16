// M3.1-c1 (DEVOS-290, docs/modules/M3.1.md "Part c split"): the launcher core with a fake `docker` (AT8, AT10).
import { test } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { hostWorktree, Launcher } from "../../packages/sandbox/dist/index.js";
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

/**
 * A fake docker: every call is recorded; `wait` resolves when the test says the sandbox exits, or (as Docker's own
 * `docker wait` does) when a successful `rm -f` removes the sandbox (design note "No Docker work outlives cleanup").
 */
function fakeDocker(behave = () => null) {
  const calls = [];
  const times = [];
  const waits = new Map();
  const removed = (argv, r) => {
    if (argv[0] !== "rm" || !r) return r;
    if (typeof r.then === "function") return r.then((v) => removed(argv, v));
    if (r.code === 0) for (const n of argv.slice(2)) waits.get(n)?.({ code: 137, stdout: "", timeout: false });
    return r;
  };
  const envs = [];
  const docker = async (argv, timeoutMs, ...rest) => {
    calls.push(argv);
    times.push(timeoutMs);
    envs.push(rest);
    const b = behave(argv, timeoutMs);
    if (b) return removed(argv, b);
    if (argv[0] === "rm") return removed(argv, { code: 0, stdout: "", timeout: false });
    if (argv[0] === "image") return { code: 0, stdout: JSON.stringify({ Env: [] }), timeout: false };
    if (argv[0] === "wait") return new Promise((resolve) => waits.set(argv[1], resolve));
    return { code: 0, stdout: "", timeout: false };
  };
  const exit = (name, code = 0) => waits.get(name)?.({ code, stdout: "", timeout: false });
  return { docker, calls, times, envs, exit, waits };
}
function launcher(fd, extra = {}) {
  const logs = [];
  const keys = { puts: [], removes: [], async put(id) { this.puts.push(id); }, async remove(id) { this.removes.push(id); } };
  // The label re-checks after a timed-out step are 10 ms apart here (5 s in production) so the cases stay fast.
  const l = new Launcher({ catalogue: CAT, worktree: () => true, docker: fd.docker, keys, log: (e) => logs.push(e), settleMs: 10, ...extra });
  return { l, logs, keys };
}
/** Cleanup's label checks (design note "A step's end is the daemon's, not the CLI's"): `ps` and `network ls` for the run's label. */
const labelChecksOf = (calls, n) => calls.filter((a) => (a[0] === "ps" || (a[0] === "network" && a[1] === "ls")) && a.at(-1) === `label=io.devos.sandbox.run=${run(n)}`);
const cleanupOf = (calls, n) => calls.filter((a) => (a[0] === "rm" || (a[0] === "network" && a[1] === "rm")) && a.at(-1).includes(run(n)));
/**
 * One request over the launcher's socket. The client is tracked for the case's t.after, and the answer is awaited with a
 * 5 s bound, so a launcher that never answers fails the case instead of holding the worker (pre-review c1-a, medium).
 */
const askOn = (sockPath, clients, send) => new Promise((resolve, reject) => {
  const c = net.connect(sockPath);
  clients.push(c);
  let out = "";
  c.setEncoding("utf8");
  const timer = setTimeout(() => { c.destroy(); reject(new Error(`no answer within 5s: ${JSON.stringify(out)}`)); }, 5_000);
  c.on("data", (d) => { out += d; });
  c.on("close", () => { clearTimeout(timer); resolve(out); });
  c.on("error", () => { clearTimeout(timer); resolve(out); });
  send(c);
});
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
    // Design note "Secrets reach Docker by name, never by value" (Codex PR387-r3): the token reaches the driver only as
    // the proxy create step's env value, never in any argv.
    const token = fd.envs[3]?.[0]?.DEVOS_PROXY_TOKEN;
    assert.equal(typeof token, "string");
    const plan = sandboxPlan(start(0), CAT, token);
    assert.deepEqual(fd.calls, [...plan.preflight.map((p) => p.argv), ...plan.steps, ["start", plan.names.sandbox], ["wait", plan.names.sandbox]]);
    assert.ok(!fd.calls.flat().some((a) => a.includes(token)), "no argv the driver saw holds the token");
    // Only the two create steps get an env map (the plan's); every other call is (argv, timeoutMs) exactly.
    assert.deepEqual(fd.envs, [[], [], [], [plan.stepEnv[1]], [], [], [plan.stepEnv[4]], [], []]);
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
      const isCleanup = cleanupOf([c], 0).length === 1 || labelChecksOf([c], 0).length === 1;
      const want = c[0] === "wait" ? null : isCleanup ? 60_000 : 30_000;
      if (want === null) assert.ok(fd.times[i] > 44 * 60_000 && fd.times[i] <= 45 * 60_000 + 1_000, `wait timeout ${fd.times[i]}`);
      // A label check gets what is left of its one budget, so a millisecond may have passed (pre-review c1-a-ii, nit).
      else if (labelChecksOf([c], 0).length === 1) assert.ok(fd.times[i] > 59_000 && fd.times[i] <= 60_000, `timeout of ${c.slice(0, 2).join(" ")}: ${fd.times[i]}`);
      else assert.equal(fd.times[i], want, `timeout of ${c.slice(0, 2).join(" ")}`);
    });
  }
  // A step fails, and a step times out: the start is refused and cleanup runs once.
  for (const [what, result] of [["fails", { code: 1, stdout: "", timeout: false }], ["times out", { code: null, stdout: "", timeout: true }]]) {
    const fd = fakeDocker((argv) => (argv[0] === "network" && argv[1] === "connect" ? result : null));
    const { l } = launcher(fd);
    const a = await l.handle(start(1));
    assert.equal(a.ok, false, what);
    await until(() => l.runs.get(run(1)).state !== "cleaning");
    // Design note "An unknown end is held, not guessed" (Codex PR384-r3, PR385-r1): a step after the key copy that has no
    // proved success, a non-zero exit included, is never confirmed gone.
    assert.equal(l.runs.get(run(1)).state, "cleanup-failed", what);
    assert.equal(cleanupOf(fd.calls, 1).length, 3, what);
    assert.ok(!fd.calls.some((c) => c[0] === "wait"), `${what}: nothing after the failed step`);
    assert.equal(fd.calls.filter((c) => c[0] === "network" && c[1] === "connect").length, 1, `${what}: the failed step is not retried`);
    assert.equal(l.held, 1, what);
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
    const l = new Launcher({ catalogue: CAT, worktree: () => true, docker: fd.docker, keys, log: () => {} });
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
    const l = new Launcher({ catalogue: CAT, worktree: () => true, docker: fd.docker, keys, log: () => {} });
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
    const after = fd.calls.slice(lateIdx + 1).filter((c) => cleanupOf([c], 0).length === 0 && labelChecksOf([c], 0).length === 0);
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
  const l = new Launcher({ catalogue: CAT, worktree: () => true, docker: fd.docker, keys: { async put() {}, async remove() {} },
    log: (e) => { if (e.event === "ended") throw new Error("log down"); } });
  assert.equal((await l.handle(start(3))).ok, true);
  await l.handle({ op: "cancel", runId: run(3) });
  assert.equal(l.runs.get(run(3)).state, "ended");
  assert.equal(l.held, 0, "the slot is free");
  // And a log that throws on "started" does not end a run that started (pre-review c1-a-i, low).
  const fd2 = fakeDocker();
  const l2 = new Launcher({ catalogue: CAT, worktree: () => true, docker: fd2.docker, keys: { async put() {}, async remove() {} },
    log: (e) => { if (e.event === "started") throw new Error("log down"); } });
  assert.equal((await l2.handle(start(4))).ok, true);
  assert.equal(l2.runs.get(run(4)).state, "running");
  assert.ok(!fd2.calls.some((c) => c[0] === "rm"), "nothing is removed");
  await l2.handle({ op: "cancel", runId: run(4) });
  assert.equal(l2.held, 0);
});

test("AT8 (design note \"An end is confirmed, not assumed\"): an unconfirmed removal keeps the slot and fails the cancel", { timeout: 20_000 }, async () => {
  for (const [what, bad] of [
    // The proxy removal times out (pre-review PR385-r2, low): the sandbox is removed, so its `docker wait` returns, the
    // drain finishes and only the removal's result decides the end.
    ["rm times out", (a) => (a[0] === "rm" && a[2].endsWith("-egress") ? { code: null, stdout: "", timeout: true } : null)],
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
  const l = new Launcher({ catalogue: CAT, worktree: () => true, docker: fd.docker, log: () => {},
    keys: { async put() {}, async remove() { throw new Error("rm"); } } });
  assert.equal((await l.handle(start(5))).ok, true);
  assert.equal((await l.handle({ op: "cancel", runId: run(5) })).error, "cleanup-failed");
  assert.equal(l.held, 1);
});

test("AT8 (design note \"A step's end is the daemon's, not the CLI's\"): after a timed-out step, cleanup confirms by label that nothing of the run is left", { timeout: 20_000 }, async () => {
  const timedOut = (a) => (a[0] === "network" && a[1] === "connect" ? { code: null, stdout: "", timeout: true } : null);
  const ID = "c".repeat(64);
  // The daemon finishes the killed create after the removals: the run's container appears at the second label check.
  {
    let psCalls = 0;
    let removed = false;
    const fd = fakeDocker((a) => {
      if (a[0] === "ps") { psCalls += 1; return { code: 0, stdout: psCalls >= 2 && !removed ? `${ID}\n` : "", timeout: false }; }
      if (a[0] === "rm" && a[2] === ID) { removed = true; return { code: 0, stdout: `${ID}\n`, timeout: false }; }
      return timedOut(a);
    });
    const { l, logs } = launcher(fd);
    const a = await l.handle(start(1));
    assert.deepEqual([a.ok, a.reason], [false, "timeout"]);
    await until(() => l.runs.get(run(1)).state !== "cleaning");
    assert.ok(fd.calls.some((c) => c[0] === "rm" && c[1] === "-f" && c[2] === ID), "the late container is removed by id");
    assert.equal(labelChecksOf(fd.calls, 1).filter((c) => c[0] === "ps").length, 4, "three settle checks, plus one re-check after the removal");
    // Design note "An unknown end is held, not guessed": the late container is removed, but the end is still not confirmed.
    assert.deepEqual(logs.map((e) => [e.event, e.reason]), [["cleanup-failed", "timeout"]]);
    assert.equal(l.held, 1);
  }
  // The two cases below cancel a running run, so no step ended without a proved success and only the label check can
  // leave the run unconfirmed (pre-review v4, medium; Codex PR385-r1: a failed step would hold the slot whatever the
  // check found).
  // A network that is still there after its removal by id keeps the run unconfirmed: slot held, cancel fails.
  {
    const fd = fakeDocker((a) => (a[0] === "network" && a[1] === "ls" ? { code: 0, stdout: `${ID}\n`, timeout: false } : null));
    const { l } = launcher(fd);
    assert.equal((await l.handle(start(2))).ok, true);
    assert.equal((await l.handle({ op: "cancel", runId: run(2) })).error, "cleanup-failed");
    assert.equal(l.runs.get(run(2)).state, "cleanup-failed");
    assert.ok(fd.calls.some((c) => c[0] === "network" && c[1] === "rm" && c[2] === "-f" && c[3] === ID));
    assert.equal(l.held, 1);
    assert.equal((await l.handle({ op: "cancel", runId: run(2) })).error, "cleanup-failed");
  }
  // A label check that fails (or prints something that is not an id) is unconfirmed too.
  for (const out of [{ code: 1, stdout: "", timeout: false }, { code: 0, stdout: "Error: daemon\n", timeout: false }]) {
    const fd = fakeDocker((a) => (a[0] === "ps" ? out : null));
    const { l } = launcher(fd);
    assert.equal((await l.handle(start(3))).ok, true, JSON.stringify(out));
    assert.equal((await l.handle({ op: "cancel", runId: run(3) })).error, "cleanup-failed", JSON.stringify(out));
    assert.equal(l.runs.get(run(3)).state, "cleanup-failed", JSON.stringify(out));
    assert.equal(l.held, 1, JSON.stringify(out));
  }
  // Design note "An unknown end is unsure" (Codex PR380-r1): a step whose CLI exited non-zero or with no exit code (killed before its
  // limit, or failed to spawn), or whose driver threw, gets the same settle checks as a timed-out step: the container
  // the daemon finishes later is found and removed by id.
  for (const [name, outcome] of [["no exit code", () => ({ code: null, stdout: "", timeout: false })], ["driver threw", () => Promise.reject(new Error("spawn"))], ["non-zero exit", () => ({ code: 1, stdout: "", timeout: false })], ["non-zero exit with a malformed stdout (Codex PR385-r1)", () => ({ code: 1, stdout: 7, timeout: false })]]) {
    let psCalls = 0;
    let removed = false;
    const fd = fakeDocker((a) => {
      if (a[0] === "ps") { psCalls += 1; return { code: 0, stdout: psCalls >= 2 && !removed ? `${ID}\n` : "", timeout: false }; }
      if (a[0] === "rm" && a[2] === ID) { removed = true; return { code: 0, stdout: `${ID}\n`, timeout: false }; }
      return a[0] === "network" && a[1] === "connect" ? outcome() : null;
    });
    const { l } = launcher(fd);
    assert.equal((await l.handle(start(5))).ok, false, name);
    await until(() => l.runs.get(run(5)).state !== "cleaning");
    assert.ok(fd.calls.some((c) => c[0] === "rm" && c[1] === "-f" && c[2] === ID), `${name}: the late container is removed by id`);
    assert.equal(labelChecksOf(fd.calls, 5).filter((c) => c[0] === "ps").length, 4, `${name}: settle checks as after a timeout`);
    // Design note "An unknown end is held, not guessed" (Codex PR385-r1): none of these is a known end, a well-formed
    // non-zero exit included (the CLI exits 1 for a lost connection as for a rejection).
    assert.equal(l.runs.get(run(5)).state, "cleanup-failed", name);
    assert.equal(l.held, 1, name);
  }
  // Design note "A driver is reached only through a promise" (Codex PR380-r2): a driver that throws synchronously (not
  // a rejected promise) takes the same unsure path, so the late container is still found and removed.
  {
    let psCalls = 0;
    let removed = false;
    const fd = fakeDocker((a) => {
      if (a[0] === "ps") { psCalls += 1; return { code: 0, stdout: psCalls >= 2 && !removed ? `${ID}\n` : "", timeout: false }; }
      if (a[0] === "rm" && a[2] === ID) { removed = true; return { code: 0, stdout: `${ID}\n`, timeout: false }; }
      return null;
    });
    const docker = (argv, ms) => {
      if (argv[0] === "network" && argv[1] === "connect") { fd.calls.push(argv); throw new Error("spawn EAGAIN"); }
      return fd.docker(argv, ms);
    };
    const { l } = launcher({ docker });
    assert.equal((await l.handle(start(6))).ok, false);
    await until(() => l.runs.get(run(6)).state !== "cleaning");
    assert.ok(fd.calls.some((c) => c[0] === "rm" && c[1] === "-f" && c[2] === ID), "sync throw: the late container is removed by id");
    assert.equal(labelChecksOf(fd.calls, 6).filter((c) => c[0] === "ps").length, 4, "sync throw: settle checks as after a timeout");
    assert.equal(l.runs.get(run(6)).state, "cleanup-failed", "a throw is an indeterminate end");
    assert.equal(l.held, 1);
  }
  // Design note "Each listing stands on its own" (Codex PR380-r2): a failed container listing still lets the network the
  // network listing found be removed by id; the run stays unconfirmed (slot held) because the containers were not checked.
  for (const failedPs of [{ code: 1, stdout: "", timeout: false }, { code: null, stdout: "", timeout: true }]) {
    let netGone = false;
    const fd = fakeDocker((a) => {
      if (a[0] === "ps") return failedPs;
      if (a[0] === "network" && a[1] === "ls") return { code: 0, stdout: netGone ? "" : `${ID}\n`, timeout: false };
      if (a[0] === "network" && a[1] === "rm" && a[3] === ID) { netGone = true; return { code: 0, stdout: "", timeout: false }; }
      return null;
    });
    const { l } = launcher(fd);
    assert.equal((await l.handle(start(7))).ok, true);
    await l.handle({ op: "cancel", runId: run(7) });
    assert.ok(fd.calls.some((c) => c[0] === "network" && c[1] === "rm" && c[2] === "-f" && c[3] === ID), `${JSON.stringify(failedPs)}: the found network is removed`);
    assert.ok(netGone);
    assert.equal(l.runs.get(run(7)).state, "cleanup-failed");
    assert.equal(l.held, 1);
  }
  // And the other way round: a failed network listing still lets a found container be removed.
  {
    let cGone = false;
    const fd = fakeDocker((a) => {
      if (a[0] === "ps") return { code: 0, stdout: cGone ? "" : `${ID}\n`, timeout: false };
      if (a[0] === "network" && a[1] === "ls") return { code: 1, stdout: "", timeout: false };
      if (a[0] === "rm" && a[2] === ID) { cGone = true; return { code: 0, stdout: "", timeout: false }; }
      return null;
    });
    const { l } = launcher(fd);
    assert.equal((await l.handle(start(8))).ok, true);
    await l.handle({ op: "cancel", runId: run(8) });
    assert.ok(cGone, "the found container is removed");
    assert.equal(l.runs.get(run(8)).state, "cleanup-failed");
    assert.equal(l.held, 1);
  }
  // Design note "Confirmation has one budget, not an early exit" (Codex PR380-r3): after a timed-out `network create`,
  // the first container listing fails and the network is not there yet; it appears in a later settle round and is
  // still removed by id. The run stays unconfirmed (the failed listing), slot held.
  {
    let netLs = 0;
    let netGone = false;
    let psCalls = 0;
    const fd = fakeDocker((a) => {
      if (a[0] === "network" && a[1] === "create") return { code: null, stdout: "", timeout: true };
      if (a[0] === "ps") { psCalls += 1; return psCalls === 1 ? { code: 1, stdout: "", timeout: false } : { code: 0, stdout: "", timeout: false }; }
      if (a[0] === "network" && a[1] === "ls") { netLs += 1; return { code: 0, stdout: netLs >= 2 && !netGone ? `${ID}\n` : "", timeout: false }; }
      if (a[0] === "network" && a[1] === "rm" && a[3] === ID) { netGone = true; return { code: 0, stdout: "", timeout: false }; }
      return null;
    });
    const { l } = launcher(fd);
    assert.equal((await l.handle(start(9))).ok, false);
    await until(() => l.runs.get(run(9)).state !== "cleaning");
    assert.ok(netGone, "the network that appeared in a later round is removed");
    assert.equal(labelChecksOf(fd.calls, 9).filter((c) => c[0] === "ps").length, 3, "every settle round runs after a failed listing");
    assert.equal(l.runs.get(run(9)).state, "cleanup-failed");
    assert.equal(l.held, 1);
  }
  // A hung daemon is bounded by the one budget: the first listing takes it all and nothing after it waits again.
  {
    const fd = fakeDocker((a, ms) => {
      if (a[0] === "network" && a[1] === "create") return { code: null, stdout: "", timeout: true };
      if (a[0] === "ps" || (a[0] === "network" && a[1] === "ls")) return new Promise((r) => setTimeout(() => r({ code: null, stdout: "", timeout: true }), ms));
      return null;
    });
    const { l } = launcher(fd, { rmTimeoutMs: 150 });
    const t0 = Date.now();
    await l.handle(start("a"));
    await until(() => l.runs.get(run("a")).state !== "cleaning");
    assert.equal(l.runs.get(run("a")).state, "cleanup-failed");
    assert.ok(Date.now() - t0 < 900, `label checks bounded by one budget (took ${Date.now() - t0} ms)`);
  }
  // Without a timed-out step, one label check follows the removals.
  {
    const fd = fakeDocker();
    const { l } = launcher(fd);
    assert.equal((await l.handle(start(4))).ok, true);
    await l.handle({ op: "cancel", runId: run(4) });
    assert.equal(l.runs.get(run(4)).state, "ended");
    // Codex PR383-r3: the whole listing is checked, flags included, so a listing without `--no-trunc` (which would give
    // short ids the launcher refuses) fails here.
    const label = `label=io.devos.sandbox.run=${run(4)}`;
    assert.deepEqual(labelChecksOf(fd.calls, 4), [["ps", "-a", "-q", "--no-trunc", "--filter", label], ["network", "ls", "-q", "--no-trunc", "--filter", label]]);
  }
});

test("AT8 (Codex PR376-r2, design note \"No key work outlives cleanup\"): a key copy that never returns is cut at the call limit and leaves the run cleanup-failed", { timeout: 20_000 }, async () => {
  const fd = fakeDocker();
  const removes = [];
  const logs = [];
  const l = new Launcher({ catalogue: CAT, worktree: () => true, docker: fd.docker, log: (e) => logs.push(e), callTimeoutMs: 100,
    keys: { put: () => new Promise(() => {}), async remove(id) { removes.push(id); } } });
  const t0 = Date.now();
  const a = await l.handle(start(6));
  assert.deepEqual([a.ok, a.reason], [false, "timeout"]);
  assert.ok(Date.now() - t0 < 3_000, "the start answers at the call limit");
  await until(() => l.runs.get(run(6)).state === "cleanup-failed");
  assert.equal(l.held, 1, "an unsettled copy holds the slot");
  assert.equal(cleanupOf(fd.calls, 6).length, 3, "the Docker removals still ran");
  assert.deepEqual(logs.map((e) => [e.event, e.reason]), [["cleanup-failed", "timeout"]]);
  assert.deepEqual(await l.handle({ op: "cancel", runId: run(6) }), { ok: false, error: "cleanup-failed", runId: run(6) });
  // A cancel while the copy hangs answers too, within the limits.
  const fd2 = fakeDocker();
  const l2 = new Launcher({ catalogue: CAT, worktree: () => true, docker: fd2.docker, log: () => {}, callTimeoutMs: 200,
    keys: { put: () => new Promise(() => {}), async remove() {} } });
  const pending = l2.handle(start(7));
  await until(() => l2.runs.get(run(7))?.state === "steps");
  const c = await Promise.race([l2.handle({ op: "cancel", runId: run(7) }), new Promise((r) => setTimeout(() => r("hung"), 3_000))]);
  assert.deepEqual(c, { ok: false, error: "cleanup-failed", runId: run(7) });
  assert.equal((await pending).ok, false);
  assert.equal(l2.held, 1);
});

test("AT8 (design note \"No key work outlives cleanup\", Codex PR376-r3 / PR381-r3): a copy that outlives the step's limit but settles during cleanup is removed after it settles, and the run ends", { timeout: 20_000 }, async () => {
  let finish;
  const order = [];
  const l = new Launcher({ catalogue: CAT, worktree: () => true, docker: fakeDocker().docker, log: () => {}, callTimeoutMs: 300,
    keys: { put: () => new Promise((r) => { finish = () => { order.push("put"); r(); }; }), async remove(id) { order.push(`remove ${id}`); } } });
  const a = l.handle(start(9));
  // The step's limit passes (300 ms); the copy settles while cleanup waits for it.
  setTimeout(() => finish(), 450);
  assert.equal((await a).reason, "timeout");
  await until(() => l.runs.get(run(9)).state === "ended");
  assert.deepEqual(order, ["put", `remove ${run(9)}`], "the key is removed once, after the copy settled");
  assert.equal(l.held, 0);
});

test("AT8 (design note \"No key work outlives cleanup\", Codex PR381-r3): a failed key removal leaves the run cleanup-failed with its slot held", { timeout: 20_000 }, async () => {
  for (const [what, remove] of [["throws", async () => { throw new Error("rm"); }], ["hangs", () => new Promise(() => {})]]) {
    const fd = fakeDocker();
    const logs = [];
    const l = new Launcher({ catalogue: CAT, worktree: () => true, docker: fd.docker, log: (e) => logs.push(e), callTimeoutMs: 100, keys: { async put() {}, remove } });
    assert.equal((await l.handle(start(4))).ok, true, what);
    const c = await Promise.race([l.handle({ op: "cancel", runId: run(4) }), new Promise((r) => setTimeout(() => r("hung"), 3_000))]);
    assert.deepEqual(c, { ok: false, error: "cleanup-failed", runId: run(4) }, what);
    assert.equal(l.runs.get(run(4)).state, "cleanup-failed", what);
    assert.equal(l.held, 1, what);
    assert.equal(cleanupOf(fd.calls, 4).length, 3, `${what}: the Docker removals ran first`);
    assert.deepEqual(logs.map((e) => [e.event, e.reason]), [["started", undefined], ["cleanup-failed", "cancel"]], what);
  }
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

test("AT8 (design note \"No key work outlives cleanup\", Codex PR381-r1): a run whose key work did not settle is never pruned, so its id is not reused", { timeout: 20_000 }, async () => {
  const fd = fakeDocker();
  let puts = 0;
  const keys = { put: () => { puts += 1; return puts === 1 ? new Promise(() => {}) : Promise.resolve(); }, async remove() {} };
  const l = new Launcher({ catalogue: CAT, worktree: () => true, docker: fd.docker, keys, log: () => {}, callTimeoutMs: 100, maxEnded: 1 });
  assert.equal((await l.handle(start(1))).reason, "timeout");
  await until(() => l.runs.get(run(1)).state === "cleanup-failed");
  // Two later runs end; with maxEnded 1 the ended list prunes, but run 1 is not on it.
  for (const n of [2, 3]) {
    assert.equal((await l.handle(start(n))).ok, true);
    await l.handle({ op: "cancel", runId: run(n) });
  }
  assert.ok(!l.runs.has(run(2)), "ended runs are pruned to maxEnded");
  assert.ok(l.runs.has(run(1)), "the run with unsettled key work is kept");
  assert.deepEqual(await l.handle(start(1)), { ok: false, error: "bad_request" }, "its id is not accepted again");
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

test("AT10 (design note \"No key work outlives cleanup\", Codex PR381-r2): stalled key copies hold their slots, so a sustained stall is bounded by caps.concurrent", { timeout: 20_000 }, async () => {
  const fd = fakeDocker();
  let puts = 0;
  const keys = { put: () => { puts += 1; return new Promise(() => {}); }, async remove() {} };
  const l = new Launcher({ catalogue: CAT, worktree: () => true, docker: fd.docker, keys, log: () => {}, callTimeoutMs: 100 });
  for (const n of [1, 2]) {
    assert.equal((await l.handle(start(n))).reason, "timeout");
    await until(() => l.runs.get(run(n)).state === "cleanup-failed");
  }
  assert.equal(l.held, 2);
  // While the stall lasts, a fresh start is busy: no run is kept, no Docker call and no key copy is made.
  const calls = fd.calls.length;
  assert.deepEqual(await l.handle(start(3)), { ok: false, error: "busy" });
  assert.equal(fd.calls.length, calls);
  assert.equal(puts, 2);
  assert.ok(!l.runs.has(run(3)));
  assert.equal(l.runs.size, 2);
});

test("AT10 (Codex PR382-r1, low): a non-finite maxEnded override falls back to the default, so pruning stays on", { timeout: 60_000 }, async () => {
  const id = (n) => `0f1e2d3c-4b5a-4968-8776-${n.toString(16).padStart(12, "0")}`;
  for (const maxEnded of [Number.NaN, Number.POSITIVE_INFINITY]) {
    const fd = fakeDocker();
    const l = new Launcher({ catalogue: CAT, worktree: () => true, docker: fd.docker, keys: { async put() {}, async remove() {} }, log: () => {}, maxEnded });
    for (let n = 0; n < 258; n++) {
      assert.equal((await l.handle({ ...start(0), runId: id(n) })).ok, true);
      await l.handle({ op: "cancel", runId: id(n) });
    }
    assert.equal(l.runs.size, 256, `${maxEnded}: the default of 256 ended runs is kept`);
  }
  // 0 is clamped to 1.
  const l0 = new Launcher({ catalogue: CAT, worktree: () => true, docker: fakeDocker().docker, keys: { async put() {}, async remove() {} }, log: () => {}, maxEnded: 0 });
  for (const n of [1, 2]) { await l0.handle(start(n)); await l0.handle({ op: "cancel", runId: run(n) }); }
  assert.deepEqual([...l0.runs.keys()], [run(2)]);
});

test("AT8 (pre-review c1-a-ii, lows): the waits between settle rounds stay inside the one budget, and a zero or non-finite settle count still checks", { timeout: 20_000 }, async () => {
  // A listing that hangs for the whole budget in round 1: the later rounds do not wait settleMs again.
  {
    const fd = fakeDocker((a, ms) => {
      if (a[0] === "network" && a[1] === "create") return { code: null, stdout: "", timeout: true };
      if (a[0] === "ps") return new Promise((r) => setTimeout(() => r({ code: null, stdout: "", timeout: true }), ms));
      return null;
    });
    const { l } = launcher(fd, { rmTimeoutMs: 200, settleMs: 1_000 });
    await l.handle(start(1));
    const t0 = Date.now();
    await until(() => l.runs.get(run(1)).state !== "cleaning");
    assert.equal(l.runs.get(run(1)).state, "cleanup-failed");
    assert.ok(Date.now() - t0 < 1_000, `the label check stays within its budget (took ${Date.now() - t0} ms)`);
  }
  // settleChecks 0, NaN or Infinity: the label check still runs (at least one round) and ends.
  // The create exits non-zero, so the run is unsure and runs its settle rounds; it is also an indeterminate end (Codex
  // PR385-r1), so the run is held whatever the check finds. The count of container listings pins the rounds: 0 is
  // clamped to 1, and a non-finite count falls back to the default 3.
  for (const [settleChecks, rounds] of [[0, 1], [Number.NaN, 3], [Number.POSITIVE_INFINITY, 3]]) {
    const fd = fakeDocker((a) => (a[0] === "network" && a[1] === "create" ? { code: 1, stdout: "", timeout: false } : null));
    const { l } = launcher(fd, { settleChecks, settleMs: 1 });
    await l.handle(start(2));
    await until(() => l.runs.get(run(2)).state !== "cleaning");
    assert.equal(l.runs.get(run(2)).state, "cleanup-failed", String(settleChecks));
    assert.equal(labelChecksOf(fd.calls, 2).filter((c) => c[0] === "ps").length, rounds, `${settleChecks}: the containers are listed once per round`);
  }
});

test("AT8 (pre-review c1-a-ii r2, low; pre-review PR383-r2): a label check that throws leaves the run cleanup-failed and the key copy is still removed", { timeout: 20_000 }, async () => {
  // Since PR383-r1 a malformed docker result no longer throws (it is judged inside the call), so the throw comes from the
  // injected clock, which the label check reads first; the removals before it have already run.
  let broken = false;
  const clock = fakeClock();
  const now = clock.now;
  clock.now = () => { if (broken) throw new Error("clock"); return now(); };
  const fd = fakeDocker((a) => { if (a[0] === "network" && a[1] === "rm") broken = true; return null; });
  const { l, keys } = launcher(fd, { clock });
  assert.equal((await l.handle(start(1))).ok, true);
  assert.equal((await l.handle({ op: "cancel", runId: run(1) })).error, "cleanup-failed");
  assert.equal(labelChecksOf(fd.calls, 1).length, 0, "the label check threw before listing");
  assert.deepEqual(keys.removes, [run(1)]);
  assert.equal(l.held, 1);
});

test("AT8 (pre-review PR383-r2, low): a non-finite or non-positive rmTimeoutMs falls back to the default, so the one budget holds", { timeout: 20_000 }, async () => {
  for (const rmTimeoutMs of [Number.NaN, Number.POSITIVE_INFINITY, 0, -1, 3e9, 2_147_483_647]) {
    const fd = fakeDocker();
    const { l } = launcher(fd, { rmTimeoutMs });
    assert.equal(l.rmMs, 60_000, String(rmTimeoutMs));
  }
});

test("AT8 (DEVOS-290 checklist, pre-review PR385-r2): a non-finite, non-positive or over-long callTimeoutMs falls back to the default", { timeout: 20_000 }, async () => {
  for (const callTimeoutMs of [Number.NaN, Number.POSITIVE_INFINITY, 0, -1, 3e9, 2_147_483_647]) {
    const { l } = launcher(fakeDocker(), { callTimeoutMs });
    assert.equal(l.callMs, 30_000, String(callTimeoutMs));
  }
  assert.equal(launcher(fakeDocker(), { callTimeoutMs: 250 }).l.callMs, 250);
  // Codex PR386-r1 (low): the largest kept limit leaves room for the backstop margin.
  assert.equal(launcher(fakeDocker(), { callTimeoutMs: 2_147_482_647 }).l.callMs, 2_147_482_647);
});

test("AT8 (design note \"A call is judged where it is made\", Codex PR383-r1): a malformed listing fails only itself, so the other kind is still removed", { timeout: 20_000 }, async () => {
  const ID = "b".repeat(64);
  for (const bad of [{ code: 0, stdout: 42, timeout: false }, null, "oops", { code: 0, timeout: false }]) {
    let netGone = false;
    const fd = fakeDocker((a) => {
      if (a[0] === "ps") return bad === null ? Promise.resolve(null) : bad;
      if (a[0] === "network" && a[1] === "ls") return { code: 0, stdout: netGone ? "" : `${ID}\n`, timeout: false };
      if (a[0] === "network" && a[1] === "rm" && a[3] === ID) { netGone = true; return { code: 0, stdout: "", timeout: false }; }
      return null;
    });
    const { l, keys } = launcher(fd);
    assert.equal((await l.handle(start(1))).ok, true);
    assert.equal((await l.handle({ op: "cancel", runId: run(1) })).error, "cleanup-failed", JSON.stringify(bad));
    assert.ok(netGone, `${JSON.stringify(bad)}: the network the listing found is removed by id`);
    assert.equal(labelChecksOf(fd.calls, 1).filter((c) => c[0] === "network").length, 2, `${JSON.stringify(bad)}: the network is listed and re-checked`);
    assert.deepEqual(keys.removes, [run(1)]);
    assert.equal(l.held, 1);
  }
});

test("AT8 (design note \"A call is judged where it is made\", Codex PR383-r1): a listing that succeeds after the budget is spent does not confirm the end", { timeout: 20_000 }, async () => {
  for (const [what, lateAt] of [["at the deadline", 60_000], ["after the deadline", 60_001]]) {
    const clock = fakeClock();
    const fd = fakeDocker((a) => {
      if (a[0] === "network" && a[1] === "ls") { clock.t += lateAt; return { code: 0, stdout: "", timeout: false }; }
      return null;
    });
    const { l } = launcher(fd, { clock });
    assert.equal((await l.handle(start(2))).ok, true);
    assert.equal((await l.handle({ op: "cancel", runId: run(2) })).error, "cleanup-failed", what);
    assert.equal(l.runs.get(run(2)).state, "cleanup-failed", what);
    assert.equal(l.held, 1, what);
  }
  // Control: the same empty listing inside the budget confirms the end.
  const clock = fakeClock();
  const fd = fakeDocker((a) => { if (a[0] === "network" && a[1] === "ls") clock.t += 59_999; return null; });
  const { l } = launcher(fd, { clock });
  await l.handle(start(3));
  assert.equal((await l.handle({ op: "cancel", runId: run(3) })).ok, true);
  assert.equal(l.held, 0);
});

test("AT8 (design note \"A result is proved, not presumed\", Codex PR383-r2): a cleanup result without timeout === false confirms nothing", { timeout: 20_000 }, async () => {
  const shapes = [{ code: 0, stdout: "" }, { code: 0, stdout: "", timeout: 0 }, { code: 0, stdout: "", timeout: "no" }];
  // A label listing (the last one made) of each shape.
  for (const shape of shapes) {
    const fd = fakeDocker((a) => (a[0] === "network" && a[1] === "ls" ? shape : null));
    const { l } = launcher(fd);
    assert.equal((await l.handle(start(1))).ok, true);
    assert.equal((await l.handle({ op: "cancel", runId: run(1) })).error, "cleanup-failed", `listing ${JSON.stringify(shape)}`);
    assert.equal(l.held, 1);
  }
  // A plan removal of each shape.
  for (const shape of shapes) {
    const fd = fakeDocker((a) => (a[0] === "rm" ? shape : null));
    const { l } = launcher(fd);
    assert.equal((await l.handle(start(2))).ok, true);
    assert.equal((await l.handle({ op: "cancel", runId: run(2) })).error, "cleanup-failed", `removal ${JSON.stringify(shape)}`);
    assert.equal(l.held, 1);
  }
});

test("AT8 (design note \"A result is proved, not presumed\", Codex PR383-r2): only full 64-hex ids from a listing are removed", { timeout: 20_000 }, async () => {
  for (const short of ["abcdef012345", "d".repeat(63)]) {
    const fd = fakeDocker((a) => (a[0] === "ps" ? { code: 0, stdout: `${short}\n`, timeout: false } : null));
    const { l } = launcher(fd);
    assert.equal((await l.handle(start(3))).ok, true);
    assert.equal((await l.handle({ op: "cancel", runId: run(3) })).error, "cleanup-failed", short);
    assert.ok(!fd.calls.some((c) => c.includes(short)), `${short}: a short id is never passed to a removal`);
    assert.equal(l.held, 1);
  }
});

test("AT8 (pre-review PR383-r3, low): a driver that never settles during cleanup is cut by the launcher, so the run is cleanup-failed, not stuck cleaning", { timeout: 20_000 }, async () => {
  // The hung removal is the proxy's (pre-review PR385-r2, low), so the sandbox's `docker wait` returns and the drain
  // finishes: only the launcher's cut of the hung call decides the end.
  for (const hang of [(a) => a[0] === "ps", (a) => a[0] === "rm" && a[2].endsWith("-egress")]) {
    const fd = fakeDocker((a) => (hang(a) ? new Promise(() => {}) : null)); // ignores its timeout and never settles
    // Cleanup's own calls are tracked since Codex PR389-r1, so the drain also waits (up to the call limit) for the cut
    // call; both limits are lowered here so the bound below stays the sum of the configured limits.
    const { l } = launcher(fd, { rmTimeoutMs: 200, callTimeoutMs: 200 });
    assert.equal((await l.handle(start(4))).ok, true);
    const t0 = Date.now();
    assert.equal((await l.handle({ op: "cancel", runId: run(4) })).error, "cleanup-failed", String(hang));
    assert.ok(Date.now() - t0 < 5_000, `cancel answers within the bound (${Date.now() - t0} ms)`);
    assert.equal(l.held, 1);
  }
});

test("AT8 (design note \"Every Docker result is judged by one rule\", Codex PR383-r3): a step result without timeout === false is an unknown end, so cleanup runs every settle round", { timeout: 20_000 }, async () => {
  for (const shape of [{ code: 0, stdout: "" }, { code: 0, stdout: "", timeout: 0 }, { code: 0, stdout: 7, timeout: false }, { code: 1, stdout: "" }]) {
    let created = false;
    const ID = "e".repeat(64);
    const gate = { open: null };
    // The container shows up from the second `ps` on: a single label check (a known end) would miss it.
    // The sandbox create answers with a malformed result while cancel is waiting on it; its container appears only later.
    const fd = fakeDocker((a, ms) => {
      if (a[0] === "create" && a.some((x) => String(x).endsWith("-run"))) return new Promise((r) => { gate.open = () => r(shape); });
      if (a[0] === "ps") { const n = labelChecksOf(fd.calls, 5).filter((c) => c[0] === "ps").length; if (n === 2 && created === false) created = true; return { code: 0, stdout: created === true ? `${ID}\n` : "", timeout: false }; }
      if (a[0] === "rm" && a[2] === ID) { created = "gone"; return { code: 0, stdout: "", timeout: false }; }
      return null;
    });
    const { l } = launcher(fd);
    const started = l.handle(start(5));
    await until(() => gate.open !== null);
    const cancelled = l.handle({ op: "cancel", runId: run(5) });
    gate.open();
    await started;
    // The real clock's settle timers are unref'd, so the case polls (keeping the loop alive) before awaiting cancel.
    await until(() => l.runs.get(run(5)).state !== "cleaning");
    await cancelled;
    // Three settle rounds, plus the re-check after the late container's removal.
    assert.equal(labelChecksOf(fd.calls, 5).filter((c) => c[0] === "ps").length, 4, `${JSON.stringify(shape)}: settle rounds run as after an unknown end`);
    assert.ok(fd.calls.some((c) => c[0] === "rm" && c[2] === ID), `${JSON.stringify(shape)}: the late container is removed by id`);
    // Design note "An unknown end is held, not guessed": a malformed result is an indeterminate end, never confirmed.
    assert.equal(l.runs.get(run(5)).state, "cleanup-failed", JSON.stringify(shape));
    assert.equal(l.held, 1, JSON.stringify(shape));
    assert.equal((await started).reason, "cancel");
  }
});

test("AT8 (design note \"No Docker work outlives cleanup\", Codex PR384-r1): a step whose driver never settles is cut by the launcher; cancel answers, but the run stays cleanup-failed with its slot held", { timeout: 20_000 }, async () => {
  const fd = fakeDocker((a) => (a[0] === "network" && a[1] === "connect" ? new Promise(() => {}) : null)); // ignores its limit
  const { l } = launcher(fd, { callTimeoutMs: 100 });
  const started = l.handle(start(6));
  await until(() => fd.calls.some((c) => c[0] === "network" && c[1] === "connect"));
  const t0 = Date.now();
  const cancelled = l.handle({ op: "cancel", runId: run(6) });
  // The cut comes 1 s past the 100 ms limit, so this case polls for up to 4 s (the shared helper stops at about 1 s).
  for (let i = 0; i < 400 && ["steps", "cleaning"].includes(l.runs.get(run(6)).state); i++) await new Promise((r) => setTimeout(r, 10));
  // The cut call is still pending at the driver and may yet create something, so the end is never confirmed.
  assert.equal((await cancelled).error, "cleanup-failed", "cancel answers, unconfirmed");
  assert.equal(l.runs.get(run(6)).state, "cleanup-failed");
  assert.equal(l.held, 1, "the slot stays held while the driver's call may still act");
  assert.ok(Date.now() - t0 < 5_000, `bounded (${Date.now() - t0} ms)`);
  // The cut step is an unknown end, so cleanup ran the settle rounds.
  assert.equal(labelChecksOf(fd.calls, 6).filter((c) => c[0] === "ps").length, 3);
  assert.equal((await started).ok, false);
});

test("AT8 (design note \"An unknown end is held, not guessed\", Codex PR384-r3): a create the driver reports as timed out is never confirmed gone, even when its network appears only after the last settle round", { timeout: 20_000 }, async () => {
  const ID = "d".repeat(64);
  let after = false; // the network shows up only once every settle round has listed nothing
  const fd = fakeDocker((a) => {
    if (a[0] === "network" && a[1] === "create") return { code: null, stdout: "", timeout: true };
    if (a[0] === "network" && a[1] === "ls") { const n = labelChecksOf(fd.calls, 7).filter((c) => c[1] === "ls").length; if (n > 3) after = true; return { code: 0, stdout: after ? `${ID}\n` : "", timeout: false }; }
    return null;
  });
  const { l } = launcher(fd);
  assert.equal((await l.handle(start(7))).reason, "timeout");
  await until(() => l.runs.get(run(7)).state !== "cleaning");
  assert.equal(labelChecksOf(fd.calls, 7).filter((c) => c[1] === "ls").length, 3, "every settle round ran and listed nothing");
  assert.equal(l.runs.get(run(7)).state, "cleanup-failed", "clean snapshots do not prove the daemon has finished the create");
  assert.equal(l.held, 1, "the slot stays held until the c2 sweep");
  assert.equal((await l.handle({ op: "cancel", runId: run(7) })).error, "cleanup-failed");
  // Codex PR385-r2 (low): the network does exist after the last snapshot, so the held run is what keeps it accounted for.
  const label = `label=io.devos.sandbox.run=${run(7)}`;
  assert.equal((await fd.docker(["network", "ls", "-q", "--no-trunc", "--filter", label], 1_000)).stdout, `${ID}\n`);
});

/** Polls (up to 4 s) until the run has left preflight, steps and cleaning: the backstop cut comes 1 s past the limit. */
const settled = async (l, n) => { for (let i = 0; i < 400 && !["ended", "cleanup-failed", "running"].includes(l.runs.get(run(n))?.state); i++) await new Promise((r) => setTimeout(r, 10)); };

test("AT8 (design note \"No Docker work outlives cleanup\", Codex PR384-r2): a preflight inspection the launcher cut is still pending, so the run is cleanup-failed with its slot held", { timeout: 20_000 }, async () => {
  const fd = fakeDocker((a) => (a[0] === "image" ? new Promise(() => {}) : null));
  const { l } = launcher(fd, { callTimeoutMs: 100 });
  const started = l.handle(start(8));
  await settled(l, 8);
  assert.equal((await started).reason, "timeout");
  assert.equal(l.runs.get(run(8)).state, "cleanup-failed");
  assert.equal(l.held, 1, "the slot stays held while the inspection may still run");
  assert.equal((await l.handle({ op: "cancel", runId: run(8) })).error, "cleanup-failed");
});

test("AT10 (design note \"No Docker work outlives cleanup\", Codex PR384-r2): a sustained inspection stall is bounded by caps.concurrent", { timeout: 20_000 }, async () => {
  let inspections = 0;
  const fd = fakeDocker((a) => (a[0] === "image" ? (inspections += 1, new Promise(() => {})) : null));
  const { l } = launcher(fd, { callTimeoutMs: 100 });
  for (const n of [1, 2]) { const a = l.handle(start(n)); await settled(l, n); assert.equal((await a).ok, false); }
  for (const n of [3, 4, 5]) assert.deepEqual(await l.handle(start(n)), { ok: false, error: "busy" }, "no new driver call while the stalled ones hold the slots");
  assert.equal(inspections, 2, "pending inspections never exceed caps.concurrent");
  assert.equal(l.held, 2);
});

test("AT8 (design note \"No Docker work outlives cleanup\", Codex PR384-r2; pre-review r3): a cut create that settles while cleanup waits for it has its container found and removed by the label check that follows, and the run stays held", { timeout: 20_000 }, async () => {
  const ID = "f".repeat(64);
  const late = { settle: null, created: false, gone: false, atFirstPs: null };
  // The sandbox `create` ignores its limit and settles 300 ms after the launcher's cut, inside cleanup's wait; only then
  // does its container exist, so a label check made before that settle would miss it.
  const fd = fakeDocker((a) => {
    if (a[0] === "create" && a.some((x) => String(x).endsWith("-run"))) return new Promise((r) => { late.settle = () => { late.created = true; r({ code: 0, stdout: "", timeout: false }); }; });
    if (a[0] === "ps") { late.atFirstPs ??= late.created; return { code: 0, stdout: late.created && !late.gone ? `${ID}\n` : "", timeout: false }; }
    if (a[0] === "rm" && a[2] === ID) { late.gone = true; return { code: 0, stdout: "", timeout: false }; }
    return null;
  });
  const { l } = launcher(fd, { callTimeoutMs: 1_000 });
  const started = l.handle(start(9));
  await until(() => late.settle !== null);
  const t = setTimeout(() => late.settle(), 2_300);
  await settled(l, 9);
  clearTimeout(t);
  assert.equal((await started).reason, "timeout");
  assert.equal(late.atFirstPs, true, "the first label check runs after the cut create settled");
  assert.ok(fd.calls.some((c) => c[0] === "rm" && c[2] === ID), "the late container is removed by id");
  // Design note "An unknown end is held, not guessed" (Codex PR384-r3): the cut create is an indeterminate end.
  assert.equal(l.runs.get(run(9)).state, "cleanup-failed");
  assert.equal(l.held, 1);
});

test("AT8 (design note \"No Docker work outlives cleanup\", Codex PR385-r2): after a failed planned removal, cleanup still waits for a cut create, so its late container is found and removed", { timeout: 20_000 }, async () => {
  const ID = "e".repeat(64);
  const late = { settle: null, created: false, gone: false, atFirstPs: null };
  const fd = fakeDocker((a) => {
    if (a[0] === "create" && a.some((x) => String(x).endsWith("-run"))) return new Promise((r) => { late.settle = () => { late.created = true; r({ code: 0, stdout: "", timeout: false }); }; });
    // The planned proxy removal fails, so the end is already unconfirmed before the drain.
    if (a[0] === "rm" && String(a[2]).endsWith("-egress")) return { code: 1, stdout: "", timeout: false };
    if (a[0] === "ps") { late.atFirstPs ??= late.created; return { code: 0, stdout: late.created && !late.gone ? `${ID}\n` : "", timeout: false }; }
    if (a[0] === "rm" && a[2] === ID) { late.gone = true; return { code: 0, stdout: "", timeout: false }; }
    return null;
  });
  const { l } = launcher(fd, { callTimeoutMs: 1_000 });
  const started = l.handle(start("b"));
  await until(() => late.settle !== null);
  const t = setTimeout(() => late.settle(), 2_300);
  await settled(l, "b");
  clearTimeout(t);
  assert.equal((await started).reason, "timeout");
  assert.ok(fd.calls.some((c) => c[0] === "rm" && String(c[2]).endsWith("-egress")), "the planned proxy removal was tried and failed");
  assert.equal(late.atFirstPs, true, "the drain still ran, so the first label check came after the cut create settled");
  assert.ok(late.gone, "the late container is removed by id");
  assert.equal(l.runs.get(run("b")).state, "cleanup-failed");
  assert.equal(l.held, 1);
});

test("AT8 (Codex PR384-r2, low): a step result is read once, so a timeout getter cannot change between the judgement and the answer", { timeout: 20_000 }, async () => {
  let reads = 0;
  const result = { code: 1, stdout: "", get timeout() { reads += 1; return reads === 1 ? false : true; } };
  const fd = fakeDocker((a) => (a[0] === "network" && a[1] === "connect" ? result : null));
  const { l } = launcher(fd);
  assert.equal((await l.handle(start(4))).reason, "step-failed", "the first read (false) decides: a failed step, not a timeout");
  assert.equal(reads, 1);
  await until(() => l.runs.get(run(4)).state !== "cleaning");
  // Codex PR385-r1: a non-zero exit is never a known end, so the run is held either way; the case pins the single read.
  assert.equal(l.runs.get(run(4)).state, "cleanup-failed");
  assert.equal(reads, 1, "cleanup does not read the driver's result again");
  assert.equal(l.held, 1);
});

test("AT8 (design note \"An unknown end is held, not guessed\", pre-review v4): a preflight inspection the driver reports as timed out created nothing, so the run ends", { timeout: 20_000 }, async () => {
  const fd = fakeDocker((a) => (a[0] === "image" ? { code: null, stdout: "", timeout: true } : null));
  const { l } = launcher(fd);
  assert.equal((await l.handle(start(8))).reason, "timeout");
  await until(() => l.runs.get(run(8)).state !== "cleaning");
  assert.equal(l.runs.get(run(8)).state, "ended");
  assert.equal(l.held, 0);
});

test("AT8 (c1-a-iii): over the socket, bad JSON, an oversized line and a byte-counted cap are refused, and a valid request is answered", { timeout: 20_000 }, async (t) => {
  const fd = fakeDocker();
  const { l } = launcher(fd);
  // Over the socket: bad JSON, an oversized line, and a valid list.
  const sockPath = path.join(os.tmpdir(), `sbd-${process.pid}.sock`);
  rmSync(sockPath, { force: true });
  const srv = l.server();
  // Design note "A test's child is the test's to end" (pre-review c1-a, medium): the server and every client are ended by
  // t.after, registered as they start, and every answer is awaited with a bound.
  const clients = [];
  t.after(() => { for (const c of clients) c.destroy(); srv.close(); rmSync(sockPath, { force: true }); });
  srv.listen(sockPath);
  await once(srv, "listening");
  const ask = (text) => askOn(sockPath, clients, (c) => c.write(text));
  assert.equal(await ask("{not json\n"), '{"ok":false,"error":"bad_request"}\n');
  // 5000 bytes with no newline (the no-newline branch); the newline branch is the line(4097) case below.
  assert.equal(await ask("x".repeat(5000)), '{"ok":false,"error":"bad_request"}\n');
  // Pre-review PR386-r2 (low): a client still writing after its refusal still gets the answer before it is cut.
  assert.equal(await askOn(sockPath, clients, (c) => { c.write("x".repeat(4096)); c.write("y".repeat(4096)); c.on("error", () => {}); }), '{"ok":false,"error":"bad_request"}\n');
  assert.equal(await ask('{"op":"list"}\n'), '{"ok":true,"runs":[]}\n');
  // The 4 KiB cap counts bytes: 1500 three-byte characters (4500 bytes, no newline yet) are refused at once.
  assert.equal(await ask("\u20ac".repeat(1500)), '{"ok":false,"error":"bad_request"}\n');
  // Pre-review c1-a-iii (low): a whole line arriving with its newline in one write is held to the same cap. Codex
  // PR386-r2: `line(n)` is n bytes on the wire, the newline included. A 4096-byte request (padded with JSON whitespace)
  // is parsed; one byte more is refused; and 4096 bytes with no newline yet are refused at once, since they cannot fit.
  const line = (n) => `{"op":"list"}${" ".repeat(n - 14)}\n`;
  assert.equal(Buffer.byteLength(line(4096)), 4096);
  assert.equal(await ask(`{${" ".repeat(4095)}`), '{"ok":false,"error":"bad_request"}\n');
  assert.equal(await ask(line(4096)), '{"ok":true,"runs":[]}\n');
  assert.equal(await ask(line(4097)), '{"ok":false,"error":"bad_request"}\n');
  // Codex PR386-r3 (low): a request with malformed UTF-8 is refused at decoding. A regression check only: the schema's
  // patterns are ASCII, so a U+FFFD left by a lenient decode would be refused by the schema too.
  const malformed = Buffer.concat([Buffer.from('{"op":"status","runId":"'), Buffer.from([0xff]), Buffer.from('"}\n')]);
  assert.equal(await askOn(sockPath, clients, (c) => c.write(malformed)), '{"ok":false,"error":"bad_request"}\n');
  // Codex PR386-r1 (medium): a whole, in-limit JSON request that the schema refuses gets the same fixed answer over the
  // socket, and runs nothing (the same refusals as the handle() case above).
  for (const bad of [null, {}, { op: "start" }, { ...start(0), image: "x" }, { ...start(0), runId: "nope" }, { ...start(0), worktree: "../x" }, { op: "rm" }]) {
    assert.equal(await ask(`${JSON.stringify(bad)}\n`), '{"ok":false,"error":"bad_request"}\n', JSON.stringify(bad));
  }
  assert.equal(fd.calls.length, 0);
});

test("AT8: a client that ends its side after its request still gets the answer", { timeout: 20_000 }, async (t) => {
  // Each step answers 20 ms later, so the client's FIN arrives while the start is still being worked on.
  const fd = fakeDocker((argv) => (argv[0] === "wait" ? null : new Promise((r) => setTimeout(() => r(argv[0] === "image" ? { code: 0, stdout: JSON.stringify({ Env: [] }), timeout: false } : { code: 0, stdout: "", timeout: false }), 20))));
  const { l } = launcher(fd);
  const srv = l.server();
  const sockPath = path.join(os.tmpdir(), `sbd-half-${process.pid}.sock`);
  rmSync(sockPath, { force: true });
  const clients = [];
  t.after(() => { for (const c of clients) c.destroy(); srv.close(); rmSync(sockPath, { force: true }); });
  srv.listen(sockPath);
  await once(srv, "listening");
  const ask = (text) => askOn(sockPath, clients, (c) => c.end(text)); // the request, then the client's FIN
  // A start answers only after its Docker steps, asynchronously; the answer still reaches the half-closed client.
  const a = JSON.parse(await ask(`${JSON.stringify(start(6))}\n`));
  assert.equal(a.ok, true, JSON.stringify(a));
  assert.deepEqual(JSON.parse(await ask(`${JSON.stringify({ op: "cancel", runId: run(6) })}\n`)), { ok: true, runId: run(6) });
  // A FIN before a whole request is refused.
  assert.equal(await ask('{"op":"list"}'), '{"ok":false,"error":"bad_request"}\n');
  // Codex PR380-r1: one request per connection. A peer that keeps writing after its answer (without ending its side) is
  // cut at its next bytes, not held until it goes idle.
  // Half-open on the client too, so it does not end its side when the answer's FIN arrives.
  const chatty = net.connect({ path: sockPath, allowHalfOpen: true });
  const closed = new Promise((r) => chatty.once("close", () => r("closed")));
  clients.push(chatty);
  chatty.on("error", () => {});
  let got = "";
  chatty.setEncoding("utf8");
  chatty.on("data", (d) => { got += d; });
  chatty.write('{"op":"list"}\n');
  for (let i = 0; i < 200 && !got.endsWith("\n"); i++) await new Promise((r) => setTimeout(r, 5));
  assert.match(got, /^\{"ok":true/);
  const writer = setInterval(() => { if (!chatty.destroyed) chatty.write(" "); }, 20);
  t.after(() => clearInterval(writer));
  const outcome = await Promise.race([closed, new Promise((r) => setTimeout(() => r("open"), 2_000))]);
  clearInterval(writer);
  assert.equal(outcome, "closed", "bytes after the answer close the connection well before the 5 s idle limit");
});

test("AT8 (pre-review r3): after its answer, a client that never ends its side is closed at the idle limit", { timeout: 10_000 }, async (t) => {
  const { l } = launcher(fakeDocker(), { requestIdleMs: 200 });
  const srv = l.server();
  const sockPath = path.join(os.tmpdir(), `sbd-idle-${process.pid}.sock`);
  rmSync(sockPath, { force: true });
  // Codex PR380-r3: teardown is registered before `listen`, so a server that binds but never reports ready is still ended.
  const clients = [];
  t.after(() => { for (const x of clients) x.destroy(); srv.close(); rmSync(sockPath, { force: true }); });
  srv.listen(sockPath);
  await once(srv, "listening");
  // allowHalfOpen: the client keeps its side open after the server's FIN, as a client that never ends would.
  const c = net.connect({ path: sockPath, allowHalfOpen: true });
  clients.push(c);
  let out = "";
  c.setEncoding("utf8");
  c.on("data", (d) => { out += d; });
  c.on("error", () => {});
  c.write(`${JSON.stringify({ op: "list" })}\n`); // the request, and no FIN
  // The client stays half-open, so its own `close` never comes; the server's connection count shows the server's side.
  const count = () => new Promise((r) => srv.getConnections((_e, n) => r(n)));
  for (let i = 0; i < 300 && out === ""; i++) await new Promise((r) => setTimeout(r, 10));
  let n = await count();
  for (let i = 0; i < 300 && n > 0; i++) { await new Promise((r) => setTimeout(r, 10)); n = await count(); }
  assert.equal(n, 0, "the server closes the half-open connection after the idle limit");
  assert.equal(out, '{"ok":true,"runs":[]}\n');
});

test("AT8 (pre-review PR386-r1, low): every out-of-range requestIdleMs, past Node's timer limit included, falls back to 5 s", { timeout: 20_000 }, async () => {
  for (const requestIdleMs of [Number.NaN, Number.POSITIVE_INFINITY, 0, -1, 3e9]) {
    assert.equal(launcher(fakeDocker(), { requestIdleMs }).l.requestIdleMs, 5_000, String(requestIdleMs));
  }
  assert.equal(launcher(fakeDocker(), { requestIdleMs: 250 }).l.requestIdleMs, 250);
});

test("AT8 (c1-a-iii): a non-finite or non-positive requestIdleMs falls back to the 5 s default, so a silent client is still closed", { timeout: 20_000 }, async (t) => {
  for (const requestIdleMs of [Number.NaN, 0]) {
    const { l } = launcher(fakeDocker(), { requestIdleMs });
    const srv = l.server();
    const sockPath = path.join(os.tmpdir(), `sbd-idle0-${process.pid}.sock`);
    rmSync(sockPath, { force: true });
    const clients = [];
    t.after(() => { for (const x of clients) x.destroy(); srv.close(); rmSync(sockPath, { force: true }); });
    srv.listen(sockPath);
    await once(srv, "listening");
    const c = net.connect(sockPath);
    clients.push(c);
    c.on("error", () => {});
    const t0 = Date.now();
    await new Promise((r) => { const h = setTimeout(r, 8_000); c.once("close", () => { clearTimeout(h); r(); }); });
    const closed = c.destroyed;
    const took = Date.now() - t0;
    c.destroy();
    srv.close();
    assert.ok(closed && took >= 4_500 && took < 7_500, `${requestIdleMs}: closed at the default idle limit (${took} ms)`);
    rmSync(sockPath, { force: true });
  }
});

test("AT8 (c2-b, design note \"A request has a whole-time limit\"): a request dripped byte by byte is closed at the total limit", { timeout: 10_000 }, async (t) => {
  // The idle limit (1 s) is never reached between bytes (every 40 ms); only the 300 ms total limit can close it.
  const { l } = launcher(fakeDocker(), { requestIdleMs: 1_000, requestTotalMs: 300 });
  const srv = l.server();
  const sockPath = path.join(os.tmpdir(), `sbd-total-${process.pid}.sock`);
  rmSync(sockPath, { force: true });
  const clients = [];
  const drips = [];
  t.after(() => { for (const h of drips) clearInterval(h); for (const x of clients) x.destroy(); srv.close(); rmSync(sockPath, { force: true }); });
  srv.listen(sockPath);
  await once(srv, "listening");
  const t0 = performance.now();
  const out = await askOn(sockPath, clients, (c) => {
    const req = `${JSON.stringify({ op: "list" })}`; // never a newline
    let i = 0;
    const h = setInterval(() => { if (c.destroyed) return; c.write(req[i % req.length]); i += 1; }, 40);
    drips.push(h);
  });
  const took = performance.now() - t0;
  assert.equal(out, "", "no answer: the request never arrived whole");
  assert.ok(took >= 250 && took < 900, `closed at the total limit, not the idle limit (${Math.round(took)} ms)`);
  // Out-of-range overrides fall back to the 10 s default; an override can only tighten it.
  for (const requestTotalMs of [Number.NaN, Number.POSITIVE_INFINITY, 0, -1, 20_000]) {
    assert.equal(launcher(fakeDocker(), { requestTotalMs }).l.requestTotalMs, 10_000, String(requestTotalMs));
  }
  assert.equal(launcher(fakeDocker(), { requestTotalMs: 300 }).l.requestTotalMs, 300);
});

test("AT8 (c2-b, c1 pre-review low): open connections are capped; one beyond the cap is closed at once, and a freed place is reused", { timeout: 10_000 }, async (t) => {
  const { l } = launcher(fakeDocker(), { requestIdleMs: 2_000, maxConnections: 2 });
  const srv = l.server();
  assert.equal(srv.maxConnections, 2);
  for (const maxConnections of [0, -1, 1.5, Number.NaN, 17]) assert.equal(launcher(fakeDocker(), { maxConnections }).l.server().maxConnections, 16, String(maxConnections));
  assert.equal(launcher(fakeDocker()).l.server().maxConnections, 16, "the default cap");
  const sockPath = path.join(os.tmpdir(), `sbd-cap-${process.pid}.sock`);
  rmSync(sockPath, { force: true });
  const clients = [];
  t.after(() => { for (const x of clients) x.destroy(); srv.close(); rmSync(sockPath, { force: true }); });
  srv.listen(sockPath);
  await once(srv, "listening");
  // Two silent connections take both places.
  for (let i = 0; i < 2; i++) { const c = net.connect(sockPath); clients.push(c); c.on("error", () => {}); await once(c, "connect"); }
  const count = () => new Promise((r) => srv.getConnections((_e, n) => r(n)));
  for (let i = 0; i < 100 && (await count()) < 2; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(await count(), 2);
  // A third is closed by the server without an answer, well before the idle limit.
  const t0 = performance.now();
  const third = await askOn(sockPath, clients, (c) => { c.on("error", () => {}); c.write(`${JSON.stringify({ op: "list" })}\n`); });
  assert.equal(third, "", "beyond the cap: closed, no answer");
  assert.ok(performance.now() - t0 < 1_500, "closed at once, not at the idle limit");
  // Freeing one place lets the next connection be served.
  clients[0].destroy();
  for (let i = 0; i < 100 && (await count()) > 1; i++) await new Promise((r) => setTimeout(r, 10));
  const fourth = await askOn(sockPath, clients, (c) => c.end(`${JSON.stringify({ op: "list" })}\n`));
  assert.equal(fourth, '{"ok":true,"runs":[]}\n');
});

test("AT8 (Codex PR391-r1, design note \"A slow answer holds few places\"): one cancel per run waits for cleanup; another answers cancel_pending at once", { timeout: 20_000 }, async () => {
  // The proxy removal hangs until released, so the first cancel waits on cleanup.
  let release;
  const hang = new Promise((r) => { release = r; });
  const fd = fakeDocker((argv) => (argv[0] === "rm" && String(argv.at(-1)).endsWith("-proxy") ? hang.then(() => ({ code: 0, stdout: "", timeout: false })) : null));
  const { l } = launcher(fd);
  assert.equal((await l.handle(start(1))).ok, true);
  const first = l.handle({ op: "cancel", runId: run(1) });
  for (let i = 0; i < 200 && l.runs.get(run(1)).state !== "cleaning"; i++) await new Promise((r) => setTimeout(r, 5));
  assert.equal(l.runs.get(run(1)).state, "cleaning");
  // A second and third cancel of the same run answer at once, without waiting.
  for (let i = 0; i < 2; i++) assert.deepEqual(await l.handle({ op: "cancel", runId: run(1) }), { ok: false, error: "cancel_pending", runId: run(1) });
  // Status, list and a cancel of an unknown run are not held either.
  assert.equal((await l.handle({ op: "status", runId: run(1) })).state, "cleaning");
  assert.deepEqual(await l.handle({ op: "cancel", runId: run(2) }), { ok: true, runId: run(2) });
  release();
  assert.deepEqual(await first, { ok: true, runId: run(1) });
  // Once the waiting cancel has its answer, a repeat is the plain idempotent cancel again.
  assert.deepEqual(await l.handle({ op: "cancel", runId: run(1) }), { ok: true, runId: run(1) });
});

test("Codex PR393-r1 (medium): a request whose newline arrives at or after the whole-time deadline is never dispatched, even before the timer runs", { timeout: 10_000 }, async (t) => {
  const fd = fakeDocker();
  const { l } = launcher(fd, { requestIdleMs: 5_000, requestTotalMs: 5_000 });
  const srv = l.server();
  const sockPath = path.join(os.tmpdir(), `sbd-late-${process.pid}.sock`);
  rmSync(sockPath, { force: true });
  const clients = [];
  const realNow = performance.now.bind(performance);
  t.after(() => { delete performance.now; for (const x of clients) x.destroy(); srv.close(); rmSync(sockPath, { force: true }); });
  srv.listen(sockPath);
  await once(srv, "listening");
  const out = await askOn(sockPath, clients, (c) => {
    c.write(JSON.stringify({ op: "list" }));
    // The clock passes the deadline while the 5 s timer has not run yet; then the newline arrives.
    setTimeout(() => { const base = realNow(); performance.now = () => base + 6_000; c.write("\n"); }, 50);
  });
  assert.equal(out, "", "no answer: the request completed after its deadline");
});

// AT16zb, design note "A run's folder is a real directory" (M3.1).
test("AT16zb: a run whose folder is a link, a file or missing is refused before any Docker call; so is every run without a working check", { timeout: 20_000 }, async (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), "sbl-wt-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const outside = path.join(root, "outside");
  mkdirSync(outside);
  symlinkSync(outside, path.join(root, "link"));
  writeFileSync(path.join(root, "file"), "x");
  mkdirSync(path.join(root, "real"));
  const check = hostWorktree(root);
  const cases = [["link", check], ["file", check], ["missing", check], ["real", undefined], ["real", () => "yes"], ["real", () => { throw new Error("x"); }]];
  for (const [worktree, worktreeCheck] of cases) {
    const fd = fakeDocker();
    const { l, keys } = launcher(fd, { worktree: worktreeCheck });
    assert.deepEqual(await l.handle(start(0, { worktree })), { ok: false, error: "start-failed", reason: "bad_worktree" }, `${worktree} ${worktreeCheck}`);
    assert.ok(!fd.calls.some((c) => ["create", "start", "image"].includes(c[0]) || (c[0] === "network" && c[1] === "create")), "nothing was made");
    assert.deepEqual(keys.puts, [], "no key was copied");
    assert.equal(l.held, 0, "its place is free");
  }
  const fd = fakeDocker();
  const { l } = launcher(fd, { worktree: check });
  assert.equal((await l.handle(start(0, { worktree: "real" }))).ok, true, "a real directory runs");
  await l.handle({ op: "cancel", runId: run(0) });
});

test("AT16zb: a folder swapped for a link while the run is being made stops it before Docker next resolves it, and it is cleaned up", { timeout: 20_000 }, async (t) => {
  const sandbox = `devos-sb-${run(0)}-run`;
  const steps = [
    ["before the sandbox is created", (a) => a[0] === "start" && a[1] !== sandbox, false],
    ["before the sandbox is started", (a) => a[0] === "create" && a[2] === sandbox, true],
  ];
  for (const [when, at, created] of steps) {
    const root = mkdtempSync(path.join(os.tmpdir(), "sbl-wt-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const dir = path.join(root, "real");
    mkdirSync(dir);
    let swapped = 0;
    const fd = fakeDocker((argv) => { if (at(argv)) { swapped++; rmSync(dir, { recursive: true }); symlinkSync(os.tmpdir(), dir); } return null; });
    const { l } = launcher(fd, { worktree: hostWorktree(root) });
    assert.deepEqual(await l.handle(start(0, { worktree: "real" })), { ok: false, error: "start-failed", reason: "bad_worktree" }, when);
    assert.equal(swapped, 1, when);
    assert.equal(fd.calls.some((a) => a[0] === "create" && a[2] === sandbox), created, when);
    assert.ok(!fd.calls.some((a) => a[0] === "start" && a[1] === sandbox), "the sandbox never started");
    await until(() => l.held === 0);
    assert.equal(cleanupOf(fd.calls, 0).length, 3, "the sandbox, its proxy and its network are removed");
  }
});
