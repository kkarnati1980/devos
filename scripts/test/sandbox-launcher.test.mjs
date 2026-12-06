// M3.1-c1 (DEVOS-290, docs/modules/M3.1.md "Part c split"): the launcher core with a fake `docker` (AT8, AT10).
import { test } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { mkdtempSync, writeFileSync, readFileSync, chmodSync, rmSync } from "node:fs";
import { Launcher, dockerCli, fileKeys } from "../../packages/sandbox/dist/index.js";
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
  // The label re-checks after a timed-out step are 10 ms apart here (5 s in production) so the cases stay fast.
  const l = new Launcher({ catalogue: CAT, docker: fd.docker, keys, log: (e) => logs.push(e), settleMs: 10, ...extra });
  return { l, logs, keys };
}
/** Cleanup's label checks (design note "A step's end is the daemon's, not the CLI's"): `ps` and `network ls` for the run's label. */
const labelChecksOf = (calls, n) => calls.filter((a) => (a[0] === "ps" || (a[0] === "network" && a[1] === "ls")) && a.at(-1) === `label=io.devos.sandbox.run=${run(n)}`);
const cleanupOf = (calls, n) => calls.filter((a) => (a[0] === "rm" || (a[0] === "network" && a[1] === "rm")) && a.at(-1).includes(run(n)));
const until = async (f) => { for (let i = 0; i < 200 && !f(); i++) await new Promise((r) => setTimeout(r, 5)); assert.ok(f()); };

test("AT8: only schema-valid requests are accepted, and a refused one runs nothing", async () => {
  const fd = fakeDocker();
  const { l } = launcher(fd);
  for (const bad of [null, {}, { op: "start" }, { ...start(0), image: "x" }, { ...start(0), runId: "nope" }, { ...start(0), worktree: "../x" }, { op: "rm" }]) {
    assert.deepEqual(await l.handle(bad), { ok: false, error: "bad_request" }, JSON.stringify(bad));
  }
  assert.equal(fd.calls.length, 0);
  // Over the socket: bad JSON, an oversized line, and a valid list.
  const sockPath = path.join(os.tmpdir(), `sbd-${process.pid}.sock`);
  const srv = l.server();
  srv.listen(sockPath);
  await once(srv, "listening");
  const ask = (text) => new Promise((resolve) => {
    const c = net.connect(sockPath);
    let out = "";
    c.setEncoding("utf8");
    c.on("data", (d) => { out += d; });
    c.on("close", () => resolve(out));
    c.on("error", () => resolve(out));
    c.write(text);
  });
  try {
    assert.equal(await ask("{not json\n"), '{"ok":false,"error":"bad_request"}\n');
    assert.equal(await ask("x".repeat(5000)), '{"ok":false,"error":"bad_request"}\n');
    assert.equal(await ask('{"op":"list"}\n'), '{"ok":true,"runs":[]}\n');
    // The 4 KiB cap counts bytes: 1500 three-byte characters (4500 bytes, no newline yet) are refused at once.
    assert.equal(await ask("\u20ac".repeat(1500)), '{"ok":false,"error":"bad_request"}\n');
  } finally {
    srv.close();
  }
  assert.equal(fd.calls.length, 0);
});

test("AT8: a run's sandbox, proxy and network are removed once after exit, failure, timeout and cancel", async () => {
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
      const isCleanup = cleanupOf([c], 0).length === 1 || labelChecksOf([c], 0).length === 1;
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
});

test("AT10: a start beyond caps.concurrent is busy and runs nothing; a cleaning run holds its slot", async () => {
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

test("AT8 (design note \"Cleanup follows the step in flight\"): cancel during a create or the key copy cleans up after it", async () => {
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

test("AT8 (design note \"A deadline is checked, not only timed\"): a step that returns after the deadline starts no further step", async () => {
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

test("AT8: the wall timer ends a running sandbox as wall-clock, cleans up once and is cleared on any other end", async () => {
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

test("AT8 (ADR-0011): dockerCli passes argv without a shell, kills a call at its timeout and caps its output", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "devos-fake-docker-"));
  const bin = path.join(dir, "docker");
  writeFileSync(bin, [
    "#!/bin/sh",
    'case "$1" in',
    '  sleep) sleep 10 & echo $! > "$2"; wait ;;',
    "  big) head -c 200000 /dev/zero | tr '\\000' x ;;",
    // 200 000 three-byte characters (U+4E00): the cap must count bytes, not characters (Codex PR376-r2, low).
    "  wide) i=0; while [ $i -lt 2000 ]; do printf '\\344\\270\\200%.0s' $(seq 100); i=$((i+1)); done ;;",
    '  *) for a in "$@"; do printf "%s|" "$a"; done; exit 3 ;;',
    "esac",
  ].join("\n") + "\n");
  chmodSync(bin, 0o755);
  const docker = dockerCli(bin);
  try {
    const t0 = Date.now();
    const pidFile = path.join(dir, "grandchild.pid");
    const slow = await docker(["sleep", pidFile], 300);
    assert.deepEqual(slow, { code: null, stdout: "", timeout: true });
    assert.ok(Date.now() - t0 < 5_000, "the call settles at its timeout, not when its children exit");
    // The whole process group is killed (pre-review c1 low): the stub's grandchild `sleep` is gone, not only the stub.
    const gpid = Number(readFileSync(pidFile, "utf8"));
    const alive = () => { try { return !/^\d+ \(.*\) Z/.test(readFileSync(`/proc/${gpid}/stat`, "utf8")); } catch { return false; } };
    await until(() => !alive());
    const big = await docker(["big"], 10_000);
    assert.equal(big.timeout, false);
    assert.equal(big.code, 0);
    assert.equal(big.stdout.length, 64 * 1024, "output is capped at 64 KiB");
    const wide = await docker(["wide"], 20_000);
    assert.equal(wide.code, 0);
    assert.ok(Buffer.byteLength(wide.stdout, "utf8") <= 64 * 1024 + 2, `multibyte output is capped at 64 KiB of bytes (${Buffer.byteLength(wide.stdout)})`);
    assert.ok(wide.stdout.startsWith("\u4e00\u4e00"), "the kept bytes are decoded as UTF-8");
    const echo = await docker(["inspect", "$(touch x)", "a b;c"], 10_000);
    assert.deepEqual(echo, { code: 3, stdout: "inspect|$(touch x)|a b;c|", timeout: false }, "each argv element is passed as is, no shell");
    const missing = await dockerCli(path.join(dir, "absent"))(["ps"], 1_000);
    assert.deepEqual(missing, { code: null, stdout: "", timeout: false });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("AT10: a run's slot is freed even if logging its end throws", async () => {
  const fd = fakeDocker();
  const l = new Launcher({ catalogue: CAT, docker: fd.docker, keys: { async put() {}, async remove() {} },
    log: (e) => { if (e.event === "ended") throw new Error("log down"); } });
  assert.equal((await l.handle(start(3))).ok, true);
  await l.handle({ op: "cancel", runId: run(3) });
  assert.equal(l.runs.get(run(3)).state, "ended");
  assert.equal(l.held, 0, "the slot is free");
});

test("AT8 (design note \"An end is confirmed, not assumed\"): an unconfirmed removal keeps the slot and fails the cancel", async () => {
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

test("AT8: a client that ends its side after its request still gets the answer", async () => {
  // Each step answers 20 ms later, so the client's FIN arrives while the start is still being worked on.
  const fd = fakeDocker((argv) => (argv[0] === "wait" ? null : new Promise((r) => setTimeout(() => r(argv[0] === "image" ? { code: 0, stdout: JSON.stringify({ Env: [] }), timeout: false } : { code: 0, stdout: "", timeout: false }), 20))));
  const { l } = launcher(fd);
  const srv = l.server();
  const sockPath = path.join(os.tmpdir(), `sbd-half-${process.pid}.sock`);
  rmSync(sockPath, { force: true });
  srv.listen(sockPath);
  await once(srv, "listening");
  const ask = (text) => new Promise((resolve) => {
    const c = net.connect(sockPath);
    let out = "";
    c.setEncoding("utf8");
    c.on("data", (d) => { out += d; });
    c.on("close", () => resolve(out));
    c.on("error", () => resolve(out));
    c.end(text); // the request, then the client's FIN
  });
  try {
    // A start answers only after its Docker steps, asynchronously; the answer still reaches the half-closed client.
    const a = JSON.parse(await ask(`${JSON.stringify(start(6))}\n`));
    assert.equal(a.ok, true, JSON.stringify(a));
    assert.deepEqual(JSON.parse(await ask(`${JSON.stringify({ op: "cancel", runId: run(6) })}\n`)), { ok: true, runId: run(6) });
    // A FIN before a whole request is refused.
    assert.equal(await ask('{"op":"list"}'), '{"ok":false,"error":"bad_request"}\n');
  } finally {
    srv.close();
    rmSync(sockPath, { force: true });
  }
});

test("AT8 (decision 1): the launcher listens on /run/devos-sandbox/sandbox.sock", () => {
  const src = readFileSync(new URL("../../packages/sandbox/src/sandboxd-main.ts", import.meta.url), "utf8");
  assert.match(src, /^const SOCKET = "\/run\/devos-sandbox\/sandbox\.sock";$/m);
  assert.equal((src.match(/devos-sandbox\//g) ?? []).length, 1, "no other socket path");
});

test("AT8 (decision 5): the key copy is 0400 1000:1000 in a root-owned 0711 directory, written through its descriptor", async () => {
  const { statSync, existsSync } = await import("node:fs");
  const tmp = mkdtempSync(path.join(os.tmpdir(), "devos-keys-"));
  const src = path.join(tmp, "vault-key");
  writeFileSync(src, "not-a-real-key\n");
  const root = path.join(tmp, "keys");
  const { mkdirSync } = await import("node:fs");
  mkdirSync(root);
  // As root the real owner (1000:1000) is used; as non-root (CI) the test's own uid, so modes and ownership are checked
  // either way (pre-review low).
  const isRoot = process.getuid?.() === 0;
  const owner = isRoot ? { uid: 1000, gid: 1000 } : { uid: process.getuid(), gid: process.getgid() };
  const keys = fileKeys(src, root, isRoot ? undefined : owner);
  try {
    await keys.put(run(7));
    const d = statSync(path.join(root, run(7)));
    assert.equal(d.mode & 0o777, 0o711, "directory mode 0711");
    assert.deepEqual([d.uid, d.gid], [process.getuid(), process.getgid()], "the directory stays the launcher's");
    const f = statSync(path.join(root, run(7), "model-key"));
    assert.equal(f.mode & 0o777, 0o400);
    assert.deepEqual([f.uid, f.gid], [owner.uid, owner.gid]);
    assert.equal(readFileSync(path.join(root, run(7), "model-key"), "utf8"), "not-a-real-key\n");
    await assert.rejects(keys.put(run(7)), "a second copy for the same run is refused");
    await keys.remove(run(7));
    assert.equal(existsSync(path.join(root, run(7))), false);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("AT8 (design note \"A step's end is the daemon's, not the CLI's\"): after a timed-out step, cleanup confirms by label that nothing of the run is left", async () => {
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
    await until(() => l.runs.get(run(1)).state === "ended");
    assert.ok(fd.calls.some((c) => c[0] === "rm" && c[1] === "-f" && c[2] === ID), "the late container is removed by id");
    assert.equal(labelChecksOf(fd.calls, 1).filter((c) => c[0] === "ps").length, 4, "three settle checks, plus one re-check after the removal");
    assert.deepEqual(logs.map((e) => [e.event, e.reason]), [["ended", "timeout"]]);
    assert.equal(l.held, 0);
  }
  // A network that is still there after its removal by id keeps the run unconfirmed: slot held, cancel fails.
  {
    const fd = fakeDocker((a) => (a[0] === "network" && a[1] === "ls" ? { code: 0, stdout: `${ID}\n`, timeout: false } : timedOut(a)));
    const { l } = launcher(fd);
    assert.equal((await l.handle(start(2))).ok, false);
    await until(() => l.runs.get(run(2)).state !== "cleaning");
    assert.equal(l.runs.get(run(2)).state, "cleanup-failed");
    assert.ok(fd.calls.some((c) => c[0] === "network" && c[1] === "rm" && c[2] === "-f" && c[3] === ID));
    assert.equal(l.held, 1);
    assert.equal((await l.handle({ op: "cancel", runId: run(2) })).error, "cleanup-failed");
  }
  // A label check that fails (or prints something that is not an id) is unconfirmed too.
  for (const out of [{ code: 1, stdout: "", timeout: false }, { code: 0, stdout: "Error: daemon\n", timeout: false }]) {
    const fd = fakeDocker((a) => (a[0] === "ps" ? out : timedOut(a)));
    const { l } = launcher(fd);
    await l.handle(start(3));
    await until(() => l.runs.get(run(3)).state !== "cleaning");
    assert.equal(l.runs.get(run(3)).state, "cleanup-failed", JSON.stringify(out));
  }
  // Without a timed-out step, one label check follows the removals.
  {
    const fd = fakeDocker();
    const { l } = launcher(fd);
    assert.equal((await l.handle(start(4))).ok, true);
    await l.handle({ op: "cancel", runId: run(4) });
    assert.equal(l.runs.get(run(4)).state, "ended");
    assert.deepEqual(labelChecksOf(fd.calls, 4).map((c) => c.slice(0, 2)), [["ps", "-a"], ["network", "ls"]]);
  }
});

test("AT8 (Codex PR376-r2): a key copy that never returns is cut at the call limit, and a late copy is removed when it settles", async () => {
  let finish;
  const fd = fakeDocker();
  const removes = [];
  const l = new Launcher({ catalogue: CAT, docker: fd.docker, log: () => {}, callTimeoutMs: 100, settleMs: 10,
    keys: { put: () => new Promise((r) => { finish = r; }), async remove(id) { removes.push(id); } } });
  const t0 = Date.now();
  const a = await l.handle(start(6));
  assert.deepEqual([a.ok, a.reason], [false, "timeout"]);
  assert.ok(Date.now() - t0 < 3_000, "the start answers at the call limit");
  await until(() => l.runs.get(run(6)).state === "ended");
  assert.equal(l.held, 0);
  assert.equal(cleanupOf(fd.calls, 6).length, 3);
  assert.deepEqual(removes, [run(6)]);
  // The copy finishes after cleanup: what it wrote is removed again.
  finish();
  await until(() => removes.length === 2);
  // A cancel while the copy hangs answers too.
  const fd2 = fakeDocker();
  const l2 = new Launcher({ catalogue: CAT, docker: fd2.docker, log: () => {}, callTimeoutMs: 200, settleMs: 10,
    keys: { put: () => new Promise(() => {}), async remove() {} } });
  const pending = l2.handle(start(7));
  await until(() => l2.runs.get(run(7))?.state === "steps");
  const c = await Promise.race([l2.handle({ op: "cancel", runId: run(7) }), new Promise((r) => setTimeout(() => r("hung"), 3_000))]);
  assert.deepEqual(c, { ok: true, runId: run(7) });
  assert.equal((await pending).ok, false);
});

test("AT8 (decision 5, Codex PR376-r2): the key source must be a regular file of at most 4 KiB; a FIFO, a link or a larger file is refused at once", async () => {
  const { execFileSync } = await import("node:child_process");
  const { symlinkSync, existsSync, mkdirSync } = await import("node:fs");
  const tmp = mkdtempSync(path.join(os.tmpdir(), "devos-keysrc-"));
  const root = path.join(tmp, "keys");
  mkdirSync(root);
  const owner = { uid: process.getuid(), gid: process.getgid() };
  try {
    const fifo = path.join(tmp, "fifo");
    execFileSync("mkfifo", [fifo]);
    const real = path.join(tmp, "real");
    writeFileSync(real, "not-a-real-key\n");
    const link = path.join(tmp, "link");
    symlinkSync(real, link);
    const big = path.join(tmp, "big");
    writeFileSync(big, Buffer.alloc(4097, 0x61));
    for (const [what, src] of [["a FIFO with no writer", fifo], ["a symbolic link", link], ["a file over 4 KiB", big]]) {
      const outcome = await Promise.race([
        fileKeys(src, root, owner).put(run(8)).then(() => "copied", () => "refused"),
        new Promise((r) => setTimeout(() => r("hung"), 2_000)),
      ]);
      assert.equal(outcome, "refused", what);
      assert.equal(existsSync(path.join(root, run(8))), false, `${what}: nothing is left in the key root`);
    }
    writeFileSync(path.join(tmp, "max"), Buffer.alloc(4096, 0x61));
    await fileKeys(path.join(tmp, "max"), root, owner).put(run(9));
    assert.equal(readFileSync(path.join(root, run(9), "model-key")).length, 4096, "a 4 KiB key is copied whole");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("AT8 (pre-review r3): after its answer, a client that never ends its side is closed at the idle limit", { timeout: 10_000 }, async (t) => {
  const { l } = launcher(fakeDocker(), { requestIdleMs: 200 });
  const srv = l.server();
  const sockPath = path.join(os.tmpdir(), `sbd-idle-${process.pid}.sock`);
  rmSync(sockPath, { force: true });
  srv.listen(sockPath);
  await once(srv, "listening");
  // allowHalfOpen: the client keeps its side open after the server's FIN, as a client that never ends would.
  const c = net.connect({ path: sockPath, allowHalfOpen: true });
  t.after(() => { c.destroy(); srv.close(); rmSync(sockPath, { force: true }); });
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

test("AT8 (pre-review r3): a late key copy whose second removal fails is logged as key-remove-failed", async () => {
  let finish;
  let n = 0;
  const logs = [];
  const l = new Launcher({ catalogue: CAT, docker: fakeDocker().docker, log: (e) => logs.push(e), callTimeoutMs: 100, settleMs: 10,
    keys: { put: () => new Promise((r) => { finish = r; }), async remove() { n += 1; if (n === 2) throw new Error("rm"); } } });
  assert.equal((await l.handle(start(8))).ok, false);
  await until(() => l.runs.get(run(8)).state === "ended");
  finish();
  await until(() => logs.some((e) => e.event === "key-remove-failed"));
  assert.deepEqual(logs.map((e) => [e.event, e.reason]), [["ended", "timeout"], ["key-remove-failed", "timeout"]]);
});

test("AT8 (Codex PR376-r3): a timed-out key copy that settles while the first removal runs is removed again", async () => {
  let finish;
  let releaseFirst;
  const removes = [];
  const l = new Launcher({ catalogue: CAT, docker: fakeDocker().docker, log: () => {}, callTimeoutMs: 100, settleMs: 10,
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
