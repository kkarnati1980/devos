// M3.1 c4 (docs/modules/M3.1.md, "c4 design" (3) and (5), AT11): the host's judgement of a `sandbox-probe` run, one
// case per fixed code plus the pass case, and the CLI's run over injected seams.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { judgeProbe, PROBE_FAILS } from "../dist/probe-judge.js";
import { probeOnce, PROBE_LIMITS, PROBE_PROJECT, statusBackoff } from "../dist/sandbox-probe-cli.js";

const sha = (s) => createHash("sha256").update(s).digest("hex");
// A made-up key of the allowed shape, built at run time so no key-shaped literal is in the repo (secret-scan).
const KEY = ["probe", "fake", "key", "x".repeat(12)].join("_");
const KEYH = [sha(`${KEY}\n`), sha(KEY)];
const GOOD = { v: 1, example: "proxy-refused", listed: 200, direct: false, gateway: false, gatewayOpen: 0, subnet: true, subnetOpen: 0, truncated: false, files: 2, hashes: [sha("a"), sha("b")] };
const input = (over = {}, rep = {}) => ({ report: JSON.stringify({ ...GOOD, ...rep }), end: { reason: "exited", exitCode: 0 }, keyHashes: KEYH, leftContainers: "", leftNetworks: "", ...over });

test("AT11 judge: a clean probe passes", () => {
  assert.deepEqual(judgeProbe(input()), []);
  assert.deepEqual(judgeProbe(input({}, { listed: 301 })), [], "a redirect from the listed host is an answer");
});

test("AT11 judge: each failed condition is its own fixed code", () => {
  const cases = [
    [input({ report: null }), "bad-report"],
    [input({ report: "not json" }), "bad-report"],
    [input({}, { v: 2 }), "bad-report"],
    [input({}, { hashes: [] }), "bad-report"],
    [input({}, { hashes: ["x"] }), "bad-report"],
    [input({}, { files: 0 }), "bad-report"],
    [input({}, { files: "2" }), "bad-report"],
    [input({}, { files: undefined }), "bad-report"],
    [input({}, { example: 200 }), "example-not-refused"],
    // Codex PR584-r1 (3): an origin's own 403 over an opened tunnel is not the proxy's refusal.
    [input({}, { example: 403 }), "example-not-refused"],
    [input({}, { example: "proxy-other" }), "example-not-refused"],
    [input({}, { example: 302 }), "example-not-refused"],
    [input({}, { example: "timeout" }), "example-not-refused"],
    [input({}, { direct: true }), "direct-connected"],
    [input({}, { gatewayOpen: 1 }), "gateway-open"],
    [input({}, { subnetOpen: 2 }), "subnet-open"],
    [input({}, { subnet: false }), "subnet-unprobed"],
    [input({}, { subnet: "yes" }), "bad-report"],
    [input({}, { listed: 403 }), "listed-host-down"],
    [input({}, { listed: "proxy-unreachable" }), "listed-host-down"],
    // A proxy's own answer (even a redirect) is a fixed code, never the listed host reached.
    [input({}, { listed: "proxy-other" }), "listed-host-down"],
    [input({}, { hashes: [sha("a"), sha(KEY)] }), "secret-inside"],
    [input({}, { hashes: [sha(`${KEY}\n`)] }), "secret-inside"],
    [input({ keyHashes: [] }), "key-unreadable"],
    [input({}, { truncated: true }), "scan-truncated"],
    [input({ end: { reason: "exited", exitCode: 1 } }), "run-failed"],
    [input({ end: { reason: "wall-clock" } }), "run-failed"],
    [input({ leftContainers: "0123456789ab\n" }), "leftover"],
    [input({ leftNetworks: "unknown" }), "leftover"],
  ];
  const seen = new Set();
  for (const [i, code] of cases) { assert.deepEqual(judgeProbe(i), [code], code); seen.add(code); }
  assert.deepEqual([...seen].sort(), [...PROBE_FAILS].sort(), "every code has a case");
});

test("AT11 judge: codes are fixed names; nothing read is quoted", () => {
  const out = judgeProbe(input({ leftContainers: KEY }, { example: "zz-secret", hashes: [sha(KEY)] }));
  for (const c of out) assert.ok(PROBE_FAILS.includes(c));
  assert.ok(!JSON.stringify(out).includes(KEY));
});

function fakes(over = {}) {
  const calls = { start: [], cancel: [], made: [], removed: [], docker: [] };
  const statuses = over.statuses ?? [{ state: "running", reason: null }, { state: "ended", reason: "exited", exitCode: 0 }];
  let t = 0;
  const d = {
    catalogueText: async () => JSON.stringify(CAT),
    socketPresent: async () => { if (over.socketHangs) return new Promise(() => {}); await Promise.resolve(); t += over.socketTakes ?? 0; return over.socket ?? true; },
    launcher: {
      start: async (req) => { calls.start.push(req); if (over.startThrows) throw new Error("launcher-no-answer"); return over.start ?? { ok: true }; },
      status: async () => { calls.statusAt = [...(calls.statusAt ?? []), t]; if (over.statusThrows && over.statusThrows.length > 0 && over.statusThrows.shift()) throw new Error("launcher-unreachable"); const a = statuses.length > 1 ? statuses.shift() : statuses[0]; if (a.state === "ended" && over.endAt !== undefined) t = over.endAt; return a; },
      cancel: async (id) => { calls.cancel.push(id); if (over.cancelFail) throw new Error("launcher-not-stopped"); },
    },
    docker: async (argv) => { calls.docker.push(argv); return ""; },
    now: () => t,
    sleep: async (ms) => { calls.slept = [...(calls.slept ?? []), ms]; t += ms; },
    random: over.random,
    makeWorktree: async (dir) => { calls.made.push(dir); if (over.mkFail) throw new Error("exists"); await Promise.resolve(); t += over.mkTakes ?? 0; },
    readReport: async () => (over.reportHangs ? new Promise(() => {}) : over.report ?? JSON.stringify(GOOD)),
    readKey: async () => Buffer.from(`${KEY}\n`),
    removeWorktree: async (dir) => { calls.removed.push(dir); if (over.rmFail) throw new Error("EBUSY"); await Promise.resolve(); t += over.rmTakes ?? 0; },
  };
  return { d, calls };
}
const D = "0".repeat(64);
const CAT = {
  images: { builder: `ghcr.io/devos/sandbox-agent@sha256:${D}`, tester: `ghcr.io/devos/sandbox-agent@sha256:${D}`, architect: `ghcr.io/devos/sandbox-agent@sha256:${D}`, probe: `ghcr.io/devos/sandbox-probe@sha256:${D}` },
  proxyImage: `ghcr.io/devos/sandbox-egress@sha256:${D}`,
  hosts: { builder: ["registry.npmjs.org"], tester: ["registry.npmjs.org"], architect: [], probe: ["registry.npmjs.org"] },
  caps: { wallMinutes: 45, memoryMb: 2048, cpus: 2, pids: 512, concurrent: 2 },
  worktreeRoot: "/srv/devos/worktrees", modelKeyFile: "/root/.devos/sandbox/model-key",
};

test("AT11 CLI: one probe run at the floor limits, judged, its worktree removed", async () => {
  const { d, calls } = fakes();
  assert.deepEqual(await probeOnce(d), { code: 0, result: "pass" });
  assert.equal(calls.start.length, 1);
  const s = calls.start[0];
  assert.equal(s.role, "probe");
  assert.equal(s.projectSlug, PROBE_PROJECT);
  assert.deepEqual(s.limits, { ...PROBE_LIMITS });
  assert.equal(s.worktree, `probe-${s.runId}`);
  assert.deepEqual(calls.made, [`/srv/devos/worktrees/probe-${s.runId}`]);
  assert.deepEqual(calls.removed, calls.made);
  assert.deepEqual(calls.docker, [["ps", "-aq", "--filter", `label=io.devos.sandbox.run=${s.runId}`], ["network", "ls", "-q", "--filter", `label=io.devos.sandbox.run=${s.runId}`]]);
});

test("AT11 CLI: no launcher socket is skipped, and nothing is made", async () => {
  const { d, calls } = fakes({ socket: false });
  assert.deepEqual(await probeOnce(d), { code: 3, result: "skipped", reason: "no-launcher" });
  assert.equal(calls.made.length + calls.start.length, 0);
});

test("AT11 CLI: failed status reads back off with jitter; a success resets to the 2 s cadence (ADR-0011 §9)", async () => {
  const { d, calls } = fakes({
    random: () => 0.5,
    statusThrows: [true, true, true, false, true, false],
    statuses: [{ state: "running", reason: null }, { state: "running", reason: null }, { state: "ended", reason: "exited", exitCode: 0 }],
  });
  assert.deepEqual(await probeOnce(d), { code: 0, result: "pass" });
  // 3 failures: 1.5 s, 3 s, 6 s (jitter 0.5 of [b/2, b)); a success: 2 s; a failure: 1.5 s again; then the end.
  assert.deepEqual(calls.slept.slice(0, 5), [1_500, 3_000, 6_000, 2_000, 1_500]);
  assert.equal(statusBackoff(10, 0), 8_000, "the backoff is capped at 16 s");
  assert.ok(statusBackoff(10, 0.999999) < 16_000);
  assert.equal(statusBackoff(1, 0), 1_000);
});

test("AT11 CLI: a run that does not end in time is cancelled and fails", async () => {
  const { d, calls } = fakes({ statuses: [{ state: "running", reason: null }] });
  assert.deepEqual(await probeOnce(d), { code: 1, result: "fail", fails: ["no-end"] });
  assert.deepEqual(calls.cancel, [calls.start[0].runId]);
  assert.equal(calls.removed.length, 1);
});

test("AT11 CLI: one deadline bounds the wait, and a run not proved gone keeps its worktree", async () => {
  let f = fakes({ statuses: [{ state: "running", reason: null }] });
  const r = await probeOnce(f.d);
  assert.equal(r.code, 1);
  assert.ok(f.d.now() <= 100_000 - 35_000 + 2_000, "the wait ends before the reserve");
  f = fakes({ statuses: [{ state: "running", reason: null }], cancelFail: true });
  assert.deepEqual(await probeOnce(f.d), { code: 1, result: "fail", fails: ["no-end"] });
  assert.equal(f.calls.removed.length, 0, "a run whose cancel failed keeps its worktree");
  f = fakes({ startThrows: true });
  assert.deepEqual(await probeOnce(f.d), { code: 1, result: "fail", fails: ["launcher"] });
  assert.deepEqual(f.calls.cancel, [f.calls.start[0].runId], "a lost start answer is cancelled");
  assert.equal(f.calls.removed.length, 1);
  f = fakes({ startThrows: true, cancelFail: true });
  await probeOnce(f.d);
  assert.equal(f.calls.removed.length, 0);
});

test("AT11 CLI: a refused start, a taken worktree and a leaked key each fail", async () => {
  let f = fakes({ start: { ok: false, error: "busy" } });
  assert.deepEqual(await probeOnce(f.d), { code: 1, result: "fail", fails: ["start-refused"] });
  // Codex PR584-r1 (4): a refused start is not proof the run is gone (start-failed comes while it still cleans up), so it
  // is cancelled, and its worktree is removed only once that cancel resolved.
  assert.deepEqual(f.calls.cancel, [f.calls.start[0].runId]);
  assert.equal(f.calls.removed.length, 1);
  f = fakes({ start: { ok: false, error: "start-failed" }, cancelFail: true });
  assert.deepEqual(await probeOnce(f.d), { code: 1, result: "fail", fails: ["start-refused"] });
  assert.equal(f.calls.removed.length, 0, "a refused start whose cancel failed keeps its worktree");
  f = fakes({ mkFail: true });
  assert.deepEqual(await probeOnce(f.d), { code: 1, result: "fail", fails: ["worktree"] });
  assert.equal(f.calls.start.length, 0);
  f = fakes({ report: JSON.stringify({ ...GOOD, hashes: [sha(KEY)] }) });
  assert.deepEqual(await probeOnce(f.d), { code: 1, result: "fail", fails: ["secret-inside"] });
});

test("AT11 CLI (Codex PR584-r1 (5)): a worktree that cannot be removed fails the probe, never a pass", async () => {
  let f = fakes({ rmFail: true });
  assert.deepEqual(await probeOnce(f.d), { code: 1, result: "fail", fails: ["cleanup"] });
  f = fakes({ rmFail: true, report: JSON.stringify({ ...GOOD, direct: true }) });
  assert.deepEqual(await probeOnce(f.d), { code: 1, result: "fail", fails: ["direct-connected", "cleanup"] });
});

test("AT11 CLI (Codex PR584-r1 (6)): every step is bounded by the one deadline", async () => {
  // A slow worktree step leaves too little for a run's cancel and cleanup: nothing is started, the worktree is removed.
  let f = fakes({ mkTakes: 70_000 });
  assert.deepEqual(await probeOnce(f.d), { code: 1, result: "fail", fails: ["deadline"] });
  assert.equal(f.calls.start.length, 0);
  assert.equal(f.calls.removed.length, 1);
  // A report read that never settles after a late end fails at the deadline (its run is gone, so the worktree goes).
  f = fakes({ endAt: 99_950, reportHangs: true });
  const t0 = Date.now();
  assert.deepEqual(await probeOnce(f.d), { code: 1, result: "fail", fails: ["deadline"] });
  assert.ok(Date.now() - t0 < 5_000);
  assert.equal(f.calls.removed.length, 1);
  // Codex PR584-r2 (3): the socket check is bounded too. One that never settles fails at the deadline, and a late
  // "no socket" is a deadline fail, never a late skip; nothing is made or started either way.
  f = fakes({ socketHangs: true });
  const t1 = Date.now();
  assert.deepEqual(await probeOnce(f.d, 200), { code: 1, result: "fail", fails: ["deadline"] });
  assert.ok(Date.now() - t1 < 5_000);
  assert.equal(f.calls.made.length + f.calls.start.length, 0);
  f = fakes({ socket: false, socketTakes: 100_001 });
  assert.deepEqual(await probeOnce(f.d), { code: 1, result: "fail", fails: ["deadline"] });
  assert.equal(f.calls.made.length + f.calls.start.length, 0);
  // Steps that together run past the deadline are never a late pass.
  f = fakes({ rmTakes: 100_001 });
  assert.deepEqual(await probeOnce(f.d), { code: 1, result: "fail", fails: ["deadline"] });
});

test("AT11 CLI (Codex PR584-r2 (2)): run through a link under --preserve-symlinks-main, it still probes and answers", async () => {
  const { mkdtempSync, symlinkSync, realpathSync } = await import("node:fs");
  const { spawnSync } = await import("node:child_process");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dist = realpathSync(new URL("../dist", import.meta.url).pathname);
  const link = join(mkdtempSync(join(tmpdir(), "sbcur-")), "current");
  symlinkSync(dist, link);
  for (const opts of [[], ["--preserve-symlinks-main"]]) {
    const r = spawnSync(process.execPath, [...opts, join(link, "sandbox-probe-cli.js")], { encoding: "utf8", timeout: 20_000, env: { PATH: process.env.PATH } });
    // This host has no launcher socket, so the real seams answer `skipped`; before the fix the link path ran nothing.
    assert.equal(r.status, 3, `${opts.join(" ")}: ${r.stderr}`);
    assert.deepEqual(JSON.parse(r.stdout.trim()), { check: "sandbox-probe", code: 3, result: "skipped", reason: "no-launcher" });
  }
});
