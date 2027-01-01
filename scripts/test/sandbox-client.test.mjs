// M3.1-c3-b (DEVOS-290, docs/modules/M3.1.md "Part c split", AT15b): the launcher client, against the real launcher (with a
// fake `docker`) over a real unix socket, and against servers that break the protocol.
import { test } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { mkdtempSync, rmSync } from "node:fs";
import { END_REASONS, Launcher, LauncherClient, LauncherError, PREFLIGHT_REASONS, RUN_STATES, LIVE_STATES, SandboxError } from "../../packages/sandbox/dist/index.js";

const D = "a".repeat(64);
const img = (n) => `ghcr.io/devos/${n}@sha256:${D}`;
const CAT = {
  images: { builder: img("b"), tester: img("t"), architect: img("a"), probe: img("q") }, proxyImage: img("p"),
  hosts: { builder: [], tester: [], architect: [], probe: [] }, caps: { wallMinutes: 45, memoryMb: 2048, cpus: 2, pids: 512, concurrent: 2 },
  worktreeRoot: "/srv/devos/worktrees", modelKeyFile: "/root/.devos/sandbox/model-key",
};
const id = (n) => `0f1e2d3c-4b5a-4968-8776-a5b4c3d2e1f${n}`;
const req = (n, o = {}) => ({ runId: id(n), projectSlug: "demo-app", worktree: "demo-app-t42", role: "builder", ...o });
const FAST = { askMs: 1_000, startMs: 2_000, cancelMs: 2_000, pollMs: 10 };
const until = async (f) => { for (let i = 0; i < 400; i++) { if (await f()) return; await new Promise((r) => setTimeout(r, 5)); } assert.fail("never"); };
const code = (c) => (e) => e instanceof LauncherError && e.code === c;

function tmp(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "sbc-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, "s.sock");
}
async function listen(t, server, sock) {
  const open = new Set();
  server.on("connection", (c) => { open.add(c); c.on("error", () => {}); c.on("close", () => open.delete(c)); });
  await new Promise((r) => server.listen(sock, r));
  const stop = () => new Promise((r) => { for (const c of open) c.destroy(); server.close(r); });
  t.after(stop);
  return stop;
}
/** The real launcher; `behave(argv)` may answer a docker call itself. */
async function real(t, behave = () => null, more = {}) {
  const calls = []; const waits = new Map();
  const ok = { code: 0, stdout: "", timeout: false };
  const docker = async (argv) => {
    calls.push(argv);
    const b = await behave(argv);
    if (b) return b;
    if (argv[0] === "image") return { ...ok, stdout: JSON.stringify({ Env: [] }) };
    if (argv[0] === "wait") return new Promise((r) => waits.set(argv[1], r));
    if (argv[0] === "rm") for (const n of argv.slice(2)) waits.get(n)?.({ ...ok, stdout: "137\n" }); // as Docker: the wait succeeds and prints the code
    return ok;
  };
  const l = new Launcher({ catalogue: CAT, docker, keys: { async put() {}, async remove() {} }, log: () => {}, settleMs: 5, callTimeoutMs: 300, ...more });
  const sock = tmp(t);
  const stop = await listen(t, l.server(), sock);
  return { l, calls, sock, stop, client: new LauncherClient(sock, FAST) };
}
/** A server that answers each request with `reply(request, socket, n)`: a string to send and close, or undefined to do nothing. */
async function fake(t, reply) {
  const seen = [];
  const sock = tmp(t);
  const server = net.createServer((c) => {
    let buf = "";
    c.on("data", (d) => {
      buf += d;
      if (!buf.includes("\n")) return;
      const r = JSON.parse(buf); buf = ""; seen.push(r.op);
      const a = reply(r, c, seen.length);
      if (a !== undefined) c.end(a);
    });
  });
  await listen(t, server, sock);
  return { seen, sock, client: new LauncherClient(sock, FAST) };
}
const line = (o) => `${JSON.stringify(o)}\n`;

test("AT15b against the real launcher: start, status, list, busy, cancel, and a cancel of an unknown or ended run", { timeout: 30_000 }, async (t) => {
  const { l, client, calls } = await real(t);
  assert.equal(await client.status(id(1)), null);
  assert.deepEqual(await client.start(req(1)), { ok: true });
  assert.deepEqual(await client.status(id(1)), { state: "running", reason: null });
  assert.deepEqual(await client.start(req(1)), { ok: false, error: "bad_request" }, "a run id is used once");
  await client.start(req(2));
  assert.deepEqual(await client.start(req(3)), { ok: false, error: "busy" });
  assert.deepEqual(await client.list(), [{ runId: id(1), state: "running" }, { runId: id(2), state: "running" }]);
  await client.cancel(id(1));
  assert.equal(l.runs.get(id(1)).state, "ended", "resolved only once the run is gone");
  assert.deepEqual(await client.status(id(1)), { state: "ended", reason: "cancel" });
  assert.ok(calls.some((a) => a[0] === "rm" && a.at(-1).includes(id(1))));
  assert.equal(l.runs.get(id(2)).state, "running");
  await client.cancel(id(1));
  await client.cancel(id(9));
});

test("AT15b a second cancel waits for the one under way; a removal that fails is not_stopped for both", { timeout: 30_000 }, async (t) => {
  for (const good of [true, false]) {
    let release; const gate = new Promise((r) => (release = r));
    const { l, client, sock } = await real(t, async (a) => {
      if (a[0] !== "rm") return null;
      await gate;
      return good ? null : { code: 1, stdout: "", timeout: false };
    });
    await client.start(req(1));
    let done = 0;
    const one = client.cancel(id(1)).finally(() => { done += 1; });
    await until(() => l.runs.get(id(1)).state === "cleaning");
    const two = new LauncherClient(sock, FAST).cancel(id(1)).finally(() => { done += 1; });
    const both = Promise.allSettled([one, two]);
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(done, 0, "neither resolves while the cleanup runs");
    release();
    const out = await both;
    if (good) assert.deepEqual(out.map((x) => x.status), ["fulfilled", "fulfilled"]);
    else assert.deepEqual(out.map((x) => x.reason?.code), ["not_stopped", "not_stopped"]);
  }
});

/** A front that passes each request on to the real launcher, but holds a start back on its way until `held()`. */
async function holding(t, sock) {
  const front = tmp(t); const s = { front, held: null };
  await listen(t, net.createServer({ allowHalfOpen: true }, (c) => c.once("data", (d) => {
    const go = () => new Promise((done) => {
      const up = net.connect(sock); let got = "";
      up.on("error", done); up.on("data", (x) => { got += x; });
      up.on("end", () => { if (!c.destroyed) c.end(got); up.end(); done(got); });
      up.write(d);
    });
    if (d.toString().includes('"start"')) s.held = go; else void go();
  })), front);
  return s;
}

test("AT15b a cancel that overtakes this client's own start resolves, and that start never runs", { timeout: 30_000 }, async (t) => {
  const { l, sock, calls } = await real(t);
  const way = await holding(t, sock);
  const client = new LauncherClient(way.front, FAST);
  const started = client.start(req(1));
  await until(() => way.held !== null);
  await client.cancel(id(1));
  void way.held();
  assert.deepEqual(await started, { ok: false, error: "cancelled" });
  assert.equal(l.runs.has(id(1)), false);
  assert.deepEqual(calls, [], "no Docker call for it");
});

test("AT15b a start whose answer was lost never runs after its cancel, however late the launcher gets it (PR525-r1)", { timeout: 30_000 }, async (t) => {
  const { l, sock, calls } = await real(t);
  const way = await holding(t, sock);
  const client = new LauncherClient(way.front, { ...FAST, startMs: 100 });
  await assert.rejects(client.start(req(1)), code("no_answer"));
  await client.cancel(id(1));
  await client.cancel(id(1));
  assert.deepEqual(JSON.parse(await way.held()), { ok: false, error: "cancelled" });
  assert.equal(l.runs.has(id(1)), false);
  assert.deepEqual(calls, []);
  assert.equal(l.held, 0, "it holds no slot");
  // The other order: the launcher got the start, only its answer was lost. The cancel ends that run.
  let go; const gate = new Promise((r) => (go = r));
  const slow = await real(t, async (a) => { if (a[0] === "network") await gate; return null; });
  const c2 = new LauncherClient(slow.sock, { ...FAST, startMs: 50 });
  await assert.rejects(c2.start(req(1)), code("no_answer"));
  const cancelled = c2.cancel(id(1));
  go();
  await cancelled;
  assert.equal(slow.l.runs.get(id(1)).state, "ended");
});

test("AT15b the launcher's memory of cancelled ids is bounded, and never forgets one whose start may still come", { timeout: 30_000 }, async (t) => {
  let shift = 0;
  const clock = { now: () => performance.now() + shift, setTimer: (fn, ms) => setTimeout(fn, ms).unref(), clearTimer: (h) => clearTimeout(h) };
  const { l } = await real(t, () => null, { clock, maxCancelled: 2 });
  const cancel = (n) => l.handle({ op: "cancel", runId: id(n) });
  const start = (n) => l.handle({ op: "start", ...req(n) });
  assert.equal((await cancel(1)).ok, true);
  assert.equal((await cancel(2)).ok, true);
  assert.deepEqual(await cancel(3), { ok: false, error: "internal" }, "full of ids whose start may still come: no promise");
  assert.equal((await cancel(1)).ok, true, "a repeated cancel takes no second place");
  assert.deepEqual(await start(1), { ok: false, error: "cancelled" });
  shift = l.requestTotalMs + 1_000;
  assert.equal((await cancel(3)).ok, true, "the oldest makes room once no start of it can come");
  assert.deepEqual((await start(1)).error, "cancelled", "id 1 was cancelled after id 2");
  assert.deepEqual((await start(3)).error, "cancelled");
  assert.equal((await start(2)).ok, true, "id 2 was the oldest");
  assert.equal((await cancel(2)).ok, true);
});

test("AT15b a start reads its request once, so a caller may reuse the object (PR525-r1)", { timeout: 30_000 }, async (t) => {
  const { client } = await real(t);
  const mine = req(1);
  const started = client.start(mine);
  mine.runId = id(2);
  assert.deepEqual(await started, { ok: true });
  await client.cancel(id(1));
});

test("AT15b one client: repeated cancels share one connection", { timeout: 30_000 }, async (t) => {
  let go; const gate = new Promise((r) => (go = r));
  const { seen, client } = await fake(t, (_r, c) => {
    if (seen.length === 1) { void gate.then(() => c.end(line({ ok: true, runId: id(1) }))); return undefined; }
    return line({ ok: true, runId: id(1) });
  });
  const all = Promise.all([client.cancel(id(1)), client.cancel(id(1)), client.cancel(id(1))]);
  await until(() => seen.length === 1);
  go();
  await all;
  assert.deepEqual(seen, ["cancel"], "three cancels, one question");
  await client.cancel(id(1));
  assert.deepEqual(seen, ["cancel", "cancel"], "a finished cancel is not remembered");
});

test("AT15b a start made while a cancel of its run is under way is refused and never sent, so the cancel's answer stands", { timeout: 30_000 }, async (t) => {
  // PR521-r1: the launcher has handled the cancel, and its answer is still on the way when the start is made.
  const { l, sock } = await real(t);
  const front = tmp(t); let release = null; let starts = 0;
  await listen(t, net.createServer({ allowHalfOpen: true }, (c) => c.once("data", (d) => {
    const hold = release === null && d.toString().includes('"cancel"');
    if (d.toString().includes('"start"')) starts += 1;
    const up = net.connect(sock); let got = "";
    up.on("error", () => {});
    up.on("data", (x) => { got += x; });
    up.on("end", () => { if (hold) release = () => c.end(got); else c.end(got); });
    up.write(d);
  })), front);
  const client = new LauncherClient(front, FAST);
  const cancelled = client.cancel(id(1));
  await until(() => release !== null);
  assert.deepEqual(await client.start(req(1)), { ok: false, error: "cancelled" });
  assert.deepEqual(await client.start(req(2)), { ok: true }, "another run is not held up");
  release();
  await cancelled;
  assert.equal(starts, 1);
  assert.equal(l.runs.has(id(1)), false);
  assert.deepEqual(await client.start(req(1)), { ok: false, error: "cancelled" }, "a cancelled run id is never started later");
});

test("AT15b a launcher that fails is asked again less and less often, with jitter (ADR-0011 rule 9)", { timeout: 30_000 }, async (t) => {
  for (const [random, bad] of [[0, "drop"], [0.99, "drop"], [0, "internal"]]) {
    const at = [];
    const { client } = await fake(t, (_r, c) => {
      at.push(performance.now());
      if (at.length === 5) return line({ ok: true, runId: id(1) });
      if (bad === "internal") return line({ ok: false, error: "internal" });
      c.destroy();
      return undefined;
    });
    const m = t.mock.method(Math, "random", () => random);
    await client.cancel(id(1));
    m.mock.restore();
    const gaps = at.slice(1).map((x, i) => x - at[i]);
    for (const [i, g] of gaps.entries()) assert.ok(g >= 10 * 2 ** i * (1 + random) - 2, `wait ${i + 1} after ${bad} with random ${random}: ${g}`);
  }
});

test("AT15b a cancel survives a launcher that is away for a while, and gives up at its limit", { timeout: 30_000 }, async (t) => {
  const sock = tmp(t);
  const client = new LauncherClient(sock, { ...FAST, cancelMs: 3_000 });
  const p = client.cancel(id(1));
  await new Promise((r) => setTimeout(r, 80));
  await listen(t, net.createServer((c) => c.on("data", () => c.end(line({ ok: true, runId: id(1) })))), sock);
  await p;
  const t0 = performance.now();
  await assert.rejects(new LauncherClient(tmp(t), { ...FAST, cancelMs: 200 }).cancel(id(1)), code("unreachable"));
  assert.ok(performance.now() - t0 < 1_500);
  // Dropped without an answer, then the state of a run that never ends.
  const drop = await fake(t, (r, c, n) => { if (n < 3) c.destroy(); else return line(r.op === "cancel" ? { ok: false, error: "cancel_pending", runId: id(1) } : { ok: true, runId: id(1), state: "cleaning", reason: "cancel" }); });
  await assert.rejects(drop.client.cancel(id(1)), code("not_stopped"));
  assert.deepEqual(drop.seen.slice(0, 4), ["cancel", "cancel", "cancel", "status"]);
  // The limit cuts off the last question: what the launcher said before stands, whatever the timing.
  for (const answered of [1, 2]) {
    const cut = await fake(t, (r, _c, n) => (n > answered ? undefined : line(r.op === "cancel" ? { ok: false, error: "cancel_pending", runId: id(1) } : { ok: true, runId: id(1), state: "cleaning", reason: "cancel" })));
    await assert.rejects(new LauncherClient(cut.sock, { ...FAST, askMs: 5_000, cancelMs: 1_000 }).cancel(id(1)), code("not_stopped"));
    assert.deepEqual(cut.seen, ["cancel", "status", "status"].slice(0, answered + 1));
  }
});

test("AT15b while a cancel is pending: an ended or unknown run is done, a failed cleanup is not_stopped", { timeout: 30_000 }, async (t) => {
  const state = async (a) => (await fake(t, (r) => line(r.op === "cancel" ? { ok: false, error: "cancel_pending", runId: id(1) } : a))).client.cancel(id(1));
  await state({ ok: true, runId: id(1), state: "ended", reason: "cancel" });
  await state({ ok: false, error: "unknown_run" });
  await assert.rejects(state({ ok: true, runId: id(1), state: "cleanup-failed", reason: "cancel" }), code("not_stopped"));
  // A launcher that fails on that question is asked to cancel again.
  const { seen, client } = await fake(t, (r, _c, n) => line(n === 1 ? { ok: false, error: "cancel_pending", runId: id(1) } : n === 2 ? { ok: false, error: "internal" } : { ok: true, runId: id(1) }));
  await client.cancel(id(1));
  assert.deepEqual(seen, ["cancel", "status", "cancel"]);
  // So is one whose run is live again: no cancel is under way for it.
  const live = await fake(t, (r, _c, n) => line(n === 1 ? { ok: false, error: "cancel_pending", runId: id(1) } : n === 2 ? { ok: true, runId: id(1), state: "running", reason: null } : { ok: true, runId: id(1) }));
  await live.client.cancel(id(1));
  assert.deepEqual(live.seen, ["cancel", "status", "cancel"]);
  // A launcher that goes away after it was reached: never "nothing was asked".
  for (const [first, want] of [[line({ ok: false, error: "cancel_pending", runId: id(1) }), "not_stopped"], [null, "no_answer"]]) {
    const sock = tmp(t); let stop;
    stop = await listen(t, net.createServer((c) => c.once("data", () => { if (first === null) c.destroy(); else c.end(first); void stop(); })), sock);
    await assert.rejects(new LauncherClient(sock, { ...FAST, cancelMs: 1_000 }).cancel(id(1)), (e) => code(want)(e) && e.maybeActed);
  }
});

test("AT15b every call is bounded as a whole, and says whether the launcher may have acted", { timeout: 30_000 }, async (t) => {
  const away = new LauncherClient(tmp(t), FAST);
  await assert.rejects(away.start(req(1)), (e) => code("unreachable")(e) && e.maybeActed === false);
  const drip = await fake(t, (_r, c) => { const h = setInterval(() => c.write(" "), 20); c.on("close", () => clearInterval(h)); });
  const t0 = performance.now();
  await assert.rejects(drip.client.status(id(1)), (e) => code("no_answer")(e) && e.maybeActed === true);
  assert.ok(performance.now() - t0 < 1_900, "a dripped answer does not extend the limit");
  const cut = await fake(t, () => '{"ok":true');
  await assert.rejects(cut.client.start(req(1)), code("no_answer"));
});

test("AT15b a deadline is checked, not only timed: a socket event that comes after the limit sends and takes nothing (PR525-r2)", { timeout: 30_000 }, async (t) => {
  // Node can run a socket callback before an overdue timer. A clock moved past the limit stands in for that: the timer is
  // still far off, so only the deadline check can stop the request (and, below, the answer).
  const real = performance.now.bind(performance);
  let skew = 0;
  performance.now = () => real() + skew;
  t.after(() => { performance.now = real; });
  const f = await fake(t, (r) => line({ ok: true, runId: r.runId }));
  const p = f.client.start(req(1));
  skew = 10_000;
  await assert.rejects(p, (e) => code("unreachable")(e) && e.maybeActed === false);
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(f.seen, [], "no request is written after its limit");
  skew = 0;
  const slow = await fake(t, (r, c) => { skew = 10_000; c.end(line({ ok: true, runId: r.runId })); });
  await assert.rejects(slow.client.start(req(2)), (e) => code("no_answer")(e) && e.maybeActed === true);
  assert.deepEqual(slow.seen, ["start"], "an answer that comes after the limit is not taken");
  // Codex PR528-r2: bytes outside the protocol that come after the limit are no answer either (not `bad_answer`).
  for (const late of [(r) => line({ ok: true, runId: r.runId }) + "x", () => "x".repeat(70_000), () => "nope\n"]) {
    skew = 0;
    const bad = await fake(t, (r, c) => { skew = 10_000; c.end(late(r)); });
    await assert.rejects(bad.client.start(req(3)), (e) => code("no_answer")(e) && e.maybeActed === true, String(late({ runId: id(3) })).slice(0, 40));
  }
});

test("AT15b a cancel has one deadline: a clock that jumps between its questions never stretches its limit (PR528-r3)", { timeout: 30_000 }, async (t) => {
  // A frozen clock that moves only where the test moves it. The cancel's limit ends at 3000.3. After `cancel_pending` the
  // clock jumps to 1001.0, so what is left is 1999.3 ms: a deadline made again from that, rounded up, would end at 3001.0.
  // The status answer comes at 3000.6, inside that wrong deadline but past the cancel's own: it is no answer, and what the
  // launcher said before (`cancel_pending`) stands, so the cancel is `not_stopped`, never a run that has ended.
  const real = performance.now.bind(performance);
  let now = 1000.3;
  performance.now = () => now;
  t.after(() => { performance.now = real; });
  const f = await fake(t, (r) => {
    if (r.op === "cancel") { now = 1001.0; return line({ ok: false, error: "cancel_pending", runId: id(1) }); }
    now = 3000.6;
    return line({ ok: true, runId: id(1), state: "ended", reason: "cancel" });
  });
  const client = new LauncherClient(f.sock, { ...FAST, askMs: 5_000, cancelMs: 2_000 });
  await assert.rejects(client.cancel(id(1)), (e) => code("not_stopped")(e) && e.maybeActed);
  assert.deepEqual(f.seen, ["cancel", "status"], "nothing is asked after the limit");
});

test("AT15b an answer outside the protocol is refused, and no error repeats it", { timeout: 30_000 }, async (t) => {
  const secret = "SECRET-sk-1";
  const status = { ok: true, runId: id(1), state: "running", reason: null };
  for (const bad of ["nope\n", "[]\n", "null\n", line({ ok: "yes" }), line({ ok: false }), line({ ok: false, error: `${secret} x` }), line({ ...status, runId: id(2) }),
    line({ ...status, state: secret }), line({ ...status, reason: `${secret}!` }), line(status) + "x", Buffer.from([0x7b, 0xff, 0x7d, 0x0a]), " ".repeat(70_000) + line(status)]) {
    const { client } = await fake(t, () => bad);
    await assert.rejects(client.status(id(1)), (e) => code("bad_answer")(e) && !String(e.stack).includes(secret), String(bad).slice(0, 80));
  }
  const bent = async (a) => (await fake(t, () => line(a))).client;
  await assert.rejects((await bent({ ok: true, runId: id(2) })).start(req(1)), code("bad_answer"));
  await assert.rejects((await bent({ ok: true, runId: id(2) })).cancel(id(1)), code("bad_answer"));
  await assert.rejects((await bent({ ok: false, error: "bad_request" })).cancel(id(1)), code("bad_answer"));
  // The answer to another question is no answer to this one (PR521-r1): a run that still runs is never taken for a stopped one.
  for (const a of [status, { ok: true, runId: id(1), names: {} }, { ok: true, runId: id(1), runs: [] }]) await assert.rejects((await bent(a)).cancel(id(1)), code("bad_answer"));
  for (const a of [status, { ok: true, runId: id(1) }, { ok: true, runId: id(1), names: null }]) await assert.rejects((await bent(a)).start(req(1)), code("bad_answer"));
  for (const a of [{ ok: true, runId: id(1), state: "running" }, { ...status, names: {} }, { ok: false, error: "unknown_run", runId: id(2) }, { ok: false, error: "unknown_run", state: "running" }]) await assert.rejects((await bent(a)).status(id(1)), code("bad_answer"));
  for (const a of [{ ok: true, runs: [], runId: id(1) }, { ok: true, runs: [{ runId: id(1), state: "running", reason: null }] }, { ok: true, runs: [{ runId: id(1), state: "running" }, { runId: id(1), state: "running" }] }, { ok: true, runs: [{ runId: id(1), state: "running" }, { runId: id(1), state: "ended" }] }]) await assert.rejects((await bent(a)).list(), code("bad_answer"));
  await assert.rejects((await bent({ ok: true })).list(), code("bad_answer"));
  await assert.rejects((await bent({ ok: true, runs: [{ runId: id(1), state: "x" }] })).list(), code("bad_answer"));
  await assert.rejects((await bent({ ok: true, runs: [{ runId: secret, state: "running" }] })).list(), code("bad_answer"));
  // Codex PR528-r1: more runs holding a slot than the launcher can ever hold is no launcher's answer; ended runs hold none.
  const held = RUN_STATES.filter((s) => s !== "ended");
  for (const s of held) {
    const runs = [1, 2, 3].map((n, i) => ({ runId: id(n), state: i === 2 ? s : held[i] }));
    await assert.rejects((await bent({ ok: true, runs })).list(), code("bad_answer"), `three slot-holding runs, the last ${s}`);
  }
  const two = [{ runId: id(1), state: "cleanup-failed" }, { runId: id(2), state: "cleaning" }, { runId: id(3), state: "ended" }, { runId: id(4), state: "ended" }];
  assert.deepEqual(await (await bent({ ok: true, runs: two })).list(), two, "two slot-holding runs and any ended ones are a whole answer");
});

test("AT15b a start's names are its run's own, and each question has its own refusals (PR521-r2)", { timeout: 30_000 }, async (t) => {
  const bent = async (a) => (await fake(t, () => line(a))).client;
  const names = { network: `devos-sb-${id(1)}`, proxy: `devos-sb-${id(1)}-egress`, sandbox: `devos-sb-${id(1)}-run` };
  const ok = { ok: true, runId: id(1), names };
  assert.deepEqual(await (await bent(ok)).start(req(1)), { ok: true });
  for (const n of [{}, [], { ...names, sandbox: undefined }, { ...names, sandbox: `devos-sb-${id(2)}-run` }, { ...names, proxy: 1 }, { ...names, more: "x" }]) await assert.rejects((await bent({ ...ok, names: n })).start(req(1)), code("bad_answer"), JSON.stringify(n));
  const no = (error, o = {}) => ({ ok: false, error, ...o });
  const calls = { start: (c) => c.start(req(1)), status: (c) => c.status(id(1)), list: (c) => c.list(), cancel: (c) => c.cancel(id(1)) };
  const all = [no("cancelled"), no("busy"), no("bad_request"), no("bad_request", { reason: "bad_request" }), no("start-failed", { reason: "bad_image" }), no("unknown_run"), no("cancel_pending", { runId: id(1) }), no("cleanup-failed", { runId: id(1) })];
  const own = { start: all.slice(0, 5), status: [all[5]], list: [], cancel: all.slice(6) };
  for (const [op, call] of Object.entries(calls)) {
    for (const a of all.filter((x) => !own[op].includes(x))) await assert.rejects(call(await bent(a)), code("bad_answer"), `${op}: ${JSON.stringify(a)}`);
    if (op !== "cancel") await assert.rejects(call(await bent(no("internal"))), (e) => code("no_answer")(e) && e.maybeActed, `${op}: the launcher's own failure is no answer`);
  }
  for (const a of own.start) assert.deepEqual(await calls.start(await bent(a)), { ok: false, error: a.error });
  for (const a of [no("start-failed"), ...["Bad Reason", "invented", "exited", "wait-failed", "bad_request", null].map((reason) => no("start-failed", { reason })), no("bad_request", { reason: "timeout" }), no("busy", { reason: "timeout" }), no("cancelled", { runId: id(1) })]) await assert.rejects(calls.start(await bent(a)), code("bad_answer"));
  // A run has a reason from its end on, and none before.
  for (const [state, reason] of [["running", "cancel"], ["ended", null], ["cleaning", null], ["ended", "invented"], ["ended", "start-failed"], ["cleaning", "bad_request"], ["cleanup-failed", "bad_request"]]) await assert.rejects(calls.status(await bent({ ok: true, runId: id(1), state, reason })), code("bad_answer"));
  // Codex PR525-r4: every reason of a run that ended in preflight (`bad_request`, `bad_image`) with every state but
  // `ended` is an answer the launcher cannot give, so each pair is refused; the same reasons with `ended` are taken.
  for (const reason of PREFLIGHT_REASONS) {
    for (const state of RUN_STATES.filter((s) => s !== "ended" && !LIVE_STATES.includes(s))) await assert.rejects(calls.status(await bent({ ok: true, runId: id(1), state, reason })), code("bad_answer"), `${state} ${reason}`);
    assert.deepEqual(await calls.status(await bent({ ok: true, runId: id(1), state: "ended", reason })), { state: "ended", reason });
  }
  // The whole state x reason product, not a sample (pre-review of v2, low): a reason exactly when the run is not live,
  // and a preflight reason only with `ended`. Every other pair is refused.
  for (const state of RUN_STATES) for (const reason of [null, ...END_REASONS]) {
    const ok = (reason === null) === LIVE_STATES.includes(state) && (!PREFLIGHT_REASONS.includes(reason) || state === "ended");
    const p = calls.status(await bent({ ok: true, runId: id(1), state, reason }));
    if (ok) assert.deepEqual(await p, { state, reason }, `${state} ${reason}`);
    else await assert.rejects(p, code("bad_answer"), `${state} ${reason}`);
  }
});

test("AT15b what counts as one answer never depends on how its bytes arrive (PR521-r2)", { timeout: 30_000 }, async (t) => {
  const yes = line({ ok: true, runId: id(1) });
  for (const more of [yes, "x", "\n"]) {
    for (const apart of [false, true]) {
      const { client } = await fake(t, (_r, c) => {
        if (!apart) return yes + more;
        c.write(yes); setTimeout(() => c.end(more), 40);
        return undefined;
      });
      await assert.rejects(client.cancel(id(1)), code("bad_answer"), `${JSON.stringify(more)}, ${apart ? "apart" : "together"}`);
    }
  }
  // Bytes that JSON reads as a confirmation, in a form the launcher never writes.
  for (const form of [`{"ok":false,"ok":true,"runId":"${id(1)}"}\n`, yes.replace("\n", "\r\n"), ` ${yes}`, `\ufeff${yes}`]) await assert.rejects((await fake(t, () => form)).client.cancel(id(1)), code("bad_answer"), JSON.stringify(form));
  const slow = await fake(t, (_r, c) => { c.write(yes.slice(0, 9)); setTimeout(() => c.write(yes.slice(9)), 20); setTimeout(() => c.end(), 40); });
  await slow.client.cancel(id(1));
  const open = await fake(t, (_r, c) => { c.write(line({ ok: true, runs: [] })); });
  await assert.rejects(open.client.list(), code("no_answer"), "an answer whose connection never ends is not whole");
});

test("AT15b a request outside the launcher's schema is never sent; a bad socket path is refused", async (t) => {
  const { seen, client } = await fake(t, () => line({ ok: true }));
  for (const p of [() => client.status("nope"), () => client.cancel("../x"), () => client.start(req(1, { image: "x" })), () => client.start(req(1, { worktree: "../x" }))]) {
    await assert.rejects(p(), (e) => e instanceof SandboxError && e.code === "bad_request");
  }
  assert.deepEqual(seen, []);
  for (const p of [undefined, "", "rel.sock", "/a\0b", `/${"x".repeat(107)}`]) assert.throws(() => new LauncherClient(p), /launcher-socket-path-invalid/);
});

test("AT15c status gives the sandbox's own exit code for a run that ended by itself, and only then", { timeout: 30_000 }, async (t) => {
  const ends = { [id(1)]: "0\n", [id(2)]: "137\n", [id(3)]: "", [id(4)]: "1\n2\n", [id(5)]: "256\n", [id(6)]: "-1\n", [id(7)]: "007\n" };
  const { client } = await real(t, (argv) => {
    const run = argv[0] === "wait" ? Object.keys(ends).find((k) => argv[1].includes(k)) : undefined;
    return run === undefined ? null : { code: 0, stdout: ends[run], timeout: false };
  });
  const want = { [id(1)]: { exitCode: 0 }, [id(2)]: { exitCode: 137 }, [id(3)]: {}, [id(4)]: {}, [id(5)]: {}, [id(6)]: {}, [id(7)]: {} };
  for (const [n, run] of Object.keys(ends).entries()) {
    await client.start(req(n + 1));
    await until(async () => (await client.status(run)).state === "ended");
    assert.deepEqual(await client.status(run), { state: "ended", reason: "exited", ...want[run] }, JSON.stringify(ends[run]));
  }
  const ended = { ok: true, runId: id(1), state: "ended", reason: "exited" };
  for (const bad of [{ ...ended, exitCode: "0" }, { ...ended, exitCode: 0.5 }, { ...ended, exitCode: -1 }, { ...ended, exitCode: 256 }, { ...ended, exitCode: null }, { ...ended, reason: "cancel", exitCode: 0 }, { ...ended, state: "running", reason: null, exitCode: 0 }, { ...ended, state: "running", exitCode: 0 }]) {
    const { client: c } = await fake(t, () => line(bad));
    await assert.rejects(c.status(id(1)), code("bad_answer"), JSON.stringify(bad));
  }
});

test("AT15c no other end has an exit code, whatever `docker wait` printed: a cancel, the wall clock, a failed or timed-out wait", { timeout: 30_000 }, async (t) => {
  const zero = { code: 0, stdout: "0\n", timeout: false };
  // The launcher's own answer is read too, so the client's check cannot hide a wrong one.
  const end = async (l, client, reason) => {
    await until(() => l.runs.get(id(1)).state === "ended");
    assert.deepEqual(await l.handle({ op: "status", runId: id(1) }), { ok: true, runId: id(1), state: "ended", reason });
    assert.deepEqual(await client.status(id(1)), { state: "ended", reason });
  };
  /** A run whose wait answers `printed` once its container is removed, or when `answer` is called; `fireWall` fires the wall timer. */
  const started = async (printed) => {
    let wall; let shift = 0; let answer;
    const clock = {
      now: () => performance.now() + shift,
      setTimer: (fn, ms) => { if (ms > 60_000 && ms <= 45 * 60_000) wall = fn; return setTimeout(fn, ms); },
      clearTimer: (h) => clearTimeout(h),
    };
    const r = await real(t, (argv) => {
      if (argv[0] === "wait") return new Promise((ok) => { answer = () => ok(printed); });
      if (argv[0] === "rm") answer?.();
      return null;
    }, { clock });
    assert.deepEqual(await r.client.start(req(1)), { ok: true });
    await until(() => answer !== undefined);
    return { ...r, answer: () => answer(), fireWall: () => wall(), pass: (ms) => { shift += ms; } };
  };
  for (const printed of [zero, { ...zero, stdout: "137\n" }]) {
    const cancelled = await started(printed);
    await cancelled.client.cancel(id(1));
    await end(cancelled.l, cancelled.client, "cancel");
    const walled = await started(printed);
    walled.fireWall();
    await end(walled.l, walled.client, "wall-clock");
  }
  // The wait answers 0 after the deadline, before the wall timer fired.
  const late = await started(zero);
  late.pass(46 * 60_000);
  late.answer();
  await end(late.l, late.client, "wall-clock");
  const failed = await started({ ...zero, code: 1 });
  failed.answer();
  await end(failed.l, failed.client, "wait-failed");
  const cut = await started({ ...zero, timeout: true });
  cut.answer();
  await end(cut.l, cut.client, "wall-clock");
  // The control: the same fake, ended by itself in time.
  const own = await started(zero);
  own.answer();
  await until(() => own.l.runs.get(id(1)).state === "ended");
  assert.deepEqual(await own.client.status(id(1)), { state: "ended", reason: "exited", exitCode: 0 });
});
