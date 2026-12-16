// S6-c2-b-4a acceptance test AT27 (docs/modules/S6.md): from results and scans to the stored report, with the real
// catalogue and a scan service that answers as it is told.
import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import { parse } from "yaml";
import { LIVE_CHECKS, provenBy } from "../dist/index.js";
import { readinessJob } from "../dist/readiness-job.js";
import { scanned } from "../dist/scan-request.js";

const catalogue = parse(fs.readFileSync(new URL("../../../docs/standards/build-standard.yaml", import.meta.url), "utf8"));
const SHA = "a".repeat(40), SECRET = "hunter2value";
const picked = ["SM-06", "SM-11"];
const checks = catalogue.modules.flatMap((m) => m.kind === "floor" ? m.checks.map((c) => ({ id: c.id, module: m.id, level: "floor", how: c.how }))
  : !picked.includes(m.id) ? [] : (m.checks ?? m.lite.checks).map((c) => ({ id: c.id, module: m.id, level: m.checks ? "opt_in" : "lite", how: c.how })));
const tested = checks.filter((c) => provenBy(c) === "test").map((c) => c.id);
const base = {
  project: "shop", sha: SHA, since: null, env: ["PORT"], approved: [], standard: catalogue.version, checks,
  unselected: catalogue.modules.filter((m) => m.kind !== "floor" && !picked.includes(m.id)).map((m) => ({ module: m.id, reason: "not needed" })),
  tests: tested.map((check) => ({ check, sha: SHA, ok: true, evidence: `artifact:${check}` })),
};
const finding = { rule: "r", file: `src/${SECRET}.ts`, line: 3, object: SECRET, package: SECRET, name: SECRET };
const done = (over = {}, failing = []) => ({
  state: "done", contracts: [], tests: [], licences: null,
  results: scanned(checks).map((check) => (failing.includes(check) ? { check, ok: false, total: 1, findings: [finding] } : { check, ok: true, total: 0, findings: [] })), ...over,
});
/** Runs the job against answers in order; the last one repeats. Time passes only in its sleeps. */
async function job(answers, { input = {}, saved = "stored", stopAt = Infinity } = {}) {
  let clock = 0, asks = 0;
  const stored = [], slept = [], stop = new AbortController();
  const end = await readinessJob({ ...base, ...input }, {
    ask: async (r) => { assert.deepEqual([r.project, r.sha, r.checks.length], ["shop", SHA, checks.length]); asks += 1; if (asks >= stopAt) stop.abort(); return answers[Math.min(asks, answers.length) - 1]; },
    save: async (r) => { stored.push(r); return saved; }, redact: (t) => t.replaceAll(SECRET, "[redacted]"),
    signal: stop.signal, now: () => clock, sleep: async (ms) => { slept.push(ms); clock += ms; },
  });
  return { end, stored, slept, asks };
}
const say = (state) => ({ state }), out = (cause) => ({ state: "outage", cause });
const of = (r, id) => r.checks.find((c) => c.id === id);

test("AT27: all that passed gives one stored green report, after waiting for the scans", async () => {
  const { end, stored, slept } = await job([say("busy"), say("running"), say("no_answer"), say("running"), done()]);
  assert.deepEqual([end.state, end.saved, end.failed, stored.length], ["green", "stored", [], 1]);
  assert.equal(stored[0], end.report);
  assert.deepEqual(slept, [10_000, 10_000, 10_000, 10_000]);
  assert.equal(of(end.report, tested[0]).evidence, `artifact:${tested[0]}`);
});

test("AT27: a failed scan, a failed test and a test that does not count are red, and no text of the app is told", async () => {
  const a = await job([done({}, ["F1-1"])]);
  assert.equal(a.end.state, "red");
  assert.deepEqual(a.end.failed, [{ check: "F1-1", total: 1, findings: [{ rule: "r", file: "src/[redacted].ts", line: 3, object: "[redacted]", package: "[redacted]", name: "[redacted]" }] }]);
  const b = await job([done({ tests: [{ check: "F2-2", reason: "test_changed" }], contracts: [finding] })]);
  assert.deepEqual([b.end.state, of(b.end.report, "F2-2").state, b.end.failed], ["red", "fail", [{ check: "F2-2", total: 1, findings: [], reason: "test_changed" }]]);
  for (const r of [a, b]) assert.ok(!JSON.stringify(r).includes(SECRET));
  const c = await job([done()], { input: { tests: base.tests.map((t, i) => (i === 0 ? { ...t, ok: false } : t)) } });
  assert.deepEqual([c.end.state, c.end.failed], ["red", [{ check: tested[0], total: 1, findings: [], reason: "test_failed" }]]);
  // Told once, and never for another commit.
  const twice = await job([done({ tests: [{ check: "F2-2", reason: "test_changed" }] })], { input: { tests: [...base.tests.map((t) => (t.check === "F2-2" ? { ...t, ok: false } : t)), { check: tested[0], sha: "b".repeat(40), ok: false, evidence: null }] } });
  assert.deepEqual(twice.end.failed, [{ check: "F2-2", total: 1, findings: [], reason: "test_changed" }]);
  assert.equal((await job([done()], { saved: "differs" })).end.saved, "differs");
});

test("AT27: a declared contract step leaves SM-06-L2 open for Codex, and only then", async () => {
  const open = async (contracts) => of((await job([done({ contracts })])).end.report, "SM-06-L2").open;
  assert.deepEqual([await open([]), await open([finding])], [[], ["codex"]]);
  const all = async (contracts) => (await job([done({ contracts })])).end.report.checks.filter((c) => c.id !== "SM-06-L2");
  assert.deepEqual(await all([finding]), await all([]));
});

test("AT27: the licences are handed on, and the real waiting ends with a stop", async () => {
  const licences = { MIT: ["a@1.0.0"] };
  assert.deepEqual((await job([done({ licences })])).end.licences, licences);
  const stop = new AbortController(), began = performance.now();
  setTimeout(() => stop.abort(), 50);
  const end = await readinessJob(base, { ask: async () => say("running"), save: async () => "stored", redact: String, signal: stop.signal });
  assert.equal(end.state, "stopped");
  assert.ok(performance.now() - began < 5_000);
});

test("AT27: a check without a result stores nothing and is named", async () => {
  const { end, stored } = await job([done()], { input: { tests: base.tests.slice(1) } });
  assert.deepEqual([end, stored], [{ state: "incomplete", missing: [tested[0]] }, []]);
});

test("AT27: three outages in a row end the job with their cause; fewer do not", async () => {
  const three = await job([out("clone"), say("running"), out("build"), say("running"), out("image"), done()]);
  assert.deepEqual([three.end, three.asks, three.stored], [{ state: "outage", cause: "image", tries: 3 }, 5, []]);
  assert.deepEqual(three.slept, [60_000, 10_000, 60_000, 10_000]);
  assert.equal((await job([out("clone"), out("clone"), done()])).end.state, "green");
  assert.deepEqual((await job([say("refused")])).end, { state: "outage", cause: "refused", tries: 1 });
});

test("AT27: a service that is silent, busy or at work for too long is an outage, and a stop ends the waiting", async () => {
  for (const [state, hours] of [["no_answer", 1 / 6], ["busy", 6], ["running", 4]]) {
    const { end, slept, stored } = await job([say(state)]);
    assert.deepEqual([end, stored], [{ state: "outage", cause: state, tries: 1 }, []]);
    assert.equal(slept.reduce((a, b) => a + b, 0), hours * 3_600_000);
  }
  // A service that its own scan brings down, again and again: silence does not give the work more time.
  let n = 0;
  const loop = await job(new Proxy([], { get: (_, k) => (k === "length" ? Infinity : say((n += 1) % 30 === 0 ? "no_answer" : "running")) }));
  assert.deepEqual([loop.end, loop.slept.length], [{ state: "outage", cause: "running", tries: 1 }, 4 * 360]);
  const swap = await job(new Proxy([], { get: (_, k) => (k === "length" ? Infinity : say((n += 1) % 2 === 0 ? "busy" : "running")) }));
  assert.equal(swap.end.state, "outage");
  // An outage ends the old run: the next one has its own time.
  const long = Array(1_000).fill(say("running"));
  assert.equal((await job([...long, out("image"), ...long, done()])).end.state, "green");
  // 9 minutes of silence twice is not 10.
  const quiet = Array(54).fill(say("no_answer"));
  assert.equal((await job([...quiet, say("running"), ...quiet, done()])).end.state, "green");
  const { end, asks } = await job([say("running")], { stopAt: 2 });
  assert.deepEqual([end, asks], [{ state: "stopped" }, 2]);
});

test("AT27: a result from the tests for a check that a scan proves, or that only a deploy proves, is refused", async () => {
  for (const check of ["F1-1", LIVE_CHECKS[0], "XX-1"]) await assert.rejects(job([done()], { input: { tests: [...base.tests, { check, sha: SHA, ok: true, evidence: null }] } }), { code: "bad_input" });
});
