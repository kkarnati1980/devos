// M3.1 c4 (docs/modules/M3.1.md, "c4 design" (3) and (5), AT11): the host's judgement of a `sandbox-probe` run, one
// case per fixed code plus the pass case, and the CLI's run over injected seams.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { judgeProbe, PROBE_FAILS } from "../dist/probe-judge.js";
import { probeOnce, PROBE_LIMITS, PROBE_PROJECT } from "../dist/sandbox-probe-cli.js";

const sha = (s) => createHash("sha256").update(s).digest("hex");
// A made-up key of the allowed shape, built at run time so no key-shaped literal is in the repo (secret-scan).
const KEY = ["probe", "fake", "key", "x".repeat(12)].join("_");
const KEYH = [sha(`${KEY}\n`), sha(KEY)];
const GOOD = { v: 1, example: 403, listed: 200, direct: false, gateway: false, gatewayOpen: 0, subnet: true, subnetOpen: 0, truncated: false, files: 2, hashes: [sha("a"), sha("b")] };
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
    [input({}, { example: 200 }), "example-not-refused"],
    [input({}, { example: 302 }), "example-not-refused"],
    [input({}, { example: "timeout" }), "example-not-refused"],
    [input({}, { direct: true }), "direct-connected"],
    [input({}, { gatewayOpen: 1 }), "gateway-open"],
    [input({}, { subnetOpen: 2 }), "subnet-open"],
    [input({}, { subnet: false }), "subnet-unprobed"],
    [input({}, { subnet: "yes" }), "bad-report"],
    [input({}, { listed: 403 }), "listed-host-down"],
    [input({}, { listed: "proxy-unreachable" }), "listed-host-down"],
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
    socketPresent: async () => over.socket ?? true,
    launcher: {
      start: async (req) => { calls.start.push(req); if (over.startThrows) throw new Error("launcher-no-answer"); return over.start ?? { ok: true }; },
      status: async () => (statuses.length > 1 ? statuses.shift() : statuses[0]),
      cancel: async (id) => { calls.cancel.push(id); if (over.cancelFail) throw new Error("launcher-not-stopped"); },
    },
    docker: async (argv) => { calls.docker.push(argv); return ""; },
    now: () => t,
    sleep: async (ms) => { t += ms; },
    makeWorktree: async (dir) => { calls.made.push(dir); if (over.mkFail) throw new Error("exists"); },
    readReport: async () => over.report ?? JSON.stringify(GOOD),
    readKey: async () => Buffer.from(`${KEY}\n`),
    removeWorktree: async (dir) => { calls.removed.push(dir); },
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
  assert.equal(f.calls.removed.length, 1);
  f = fakes({ mkFail: true });
  assert.deepEqual(await probeOnce(f.d), { code: 1, result: "fail", fails: ["worktree"] });
  assert.equal(f.calls.start.length, 0);
  f = fakes({ report: JSON.stringify({ ...GOOD, hashes: [sha(KEY)] }) });
  assert.deepEqual(await probeOnce(f.d), { code: 1, result: "fail", fails: ["secret-inside"] });
});
