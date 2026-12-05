// M3.3-a1/a2 (docs/modules/M3.3.md): the test plan (AT1, AT4), evidence and module status (AT2, AT3).
import { test } from "node:test";
import assert from "node:assert/strict";
import { testPlan, evidenceFor, parseEvidence, moduleStatus, validCommand, validCwd, TesterError, TIMEOUT, EVIDENCE_KEYS, SHA, MODULE_ID, TEST_ID, REQUIREMENT_ID } from "../dist/index.js";

const code = (fn) => { try { fn(); } catch (e) { assert.ok(e instanceof TesterError); return e.code; } return "no-error"; };
const H = "a".repeat(40);
const OLD = "b".repeat(40);
const t = (id, module, extra = {}) => ({ id, ...(module ? { module } : {}), requirementIds: module ? [] : ["FR-1"], command: ["pnpm", "--filter", "@app/web", "test"], cwd: ".", ...extra });

test("AT1: the plan keeps the floor, the selected modules and functional tests, and drops unselected ones with the reason", () => {
  const plan = testPlan({ contractTests: [t("AT1", "F1"), t("AT2", "SM-02"), t("AT3", "SM-17"), t("AT4"), t("AT5", "F3")], selected: ["SM-02", "SM-03"] });
  assert.deepEqual(plan.entries.map((e) => e.id), ["AT1", "AT2", "AT4", "AT5"]);
  assert.deepEqual(plan.dropped, [{ id: "AT3", reason: "unselected:SM-17" }], "a project without SM-17 gets no upload test");
  assert.equal(plan.entries[0].timeoutSec, TIMEOUT.defaultSec);
  assert.equal(plan.entries.find((e) => e.id === "AT4").module, null);
  // The floor runs whatever the selection, also with nothing selected.
  assert.deepEqual(testPlan({ contractTests: [t("AT1", "F2"), t("AT2", "SM-01")], selected: [] }).entries.map((e) => e.id), ["AT1"]);
  // A duplicate test id, an unknown module id, a functional test with no requirement, an extra key: refused.
  assert.equal(code(() => testPlan({ contractTests: [t("AT1", "F1"), t("AT1", "SM-02")], selected: ["SM-02"] })), "bad_plan");
  assert.equal(code(() => testPlan({ contractTests: [t("AT1", "SM-99")], selected: [] })), "bad_plan");
  assert.equal(code(() => testPlan({ contractTests: [{ ...t("AT1"), requirementIds: [] }], selected: [] })), "bad_plan");
  assert.equal(code(() => testPlan({ contractTests: [{ ...t("AT1"), note: "x" }], selected: [] })), "bad_plan");
  assert.equal(code(() => testPlan({ contractTests: [{ ...t("AT1"), requirementIds: ["FR-1", "FR-1"] }], selected: [] })), "bad_plan");
  // Decision 2a (Codex PR286-r2): the repository's own ids and every id M2.1/M2.2 can produce are accepted.
  for (const r of ["DV-FR-006", "DV-NFR-07", "FR-1234567", `FR-${"1".repeat(200)}`, "NFR-3.1", "FR12", "FR-A001", "FR-1.2.3.4.5.6.7"]) assert.equal(testPlan({ contractTests: [{ ...t("AT1"), requirementIds: [r] }], selected: [] }).entries.length, 1, r);
  for (const r of ["fr-1", "FR-", "FR--1", "-FR-1", "FR 1", "FR-1."]) assert.equal(code(() => testPlan({ contractTests: [{ ...t("AT1"), requirementIds: [r] }], selected: [] })), "bad_plan", r);
  // Pre-review on a1: a getter cannot pass the check with one value and enter the plan with another, and inherited keys are not read.
  let n = 0;
  const flip = { ...t("AT1"), get module() { return n++ === 0 ? "F1" : "SM-17"; } };
  assert.equal(code(() => testPlan({ contractTests: [flip], selected: [] })), "bad_plan");
  assert.equal(code(() => testPlan({ contractTests: [Object.create(t("AT9"))], selected: [] })), "bad_plan");
  // Codex PR289-r1: an own __proto__ key from parsed JSON is an unknown key, never a prototype supplying the fields.
  const proto = JSON.parse(`{"__proto__": ${JSON.stringify(t("AT9"))}}`);
  assert.equal(code(() => testPlan({ contractTests: [proto], selected: [] })), "bad_plan");
  assert.equal(code(() => testPlan({ contractTests: [{ ...t("AT1"), command: new Array(1e9) }], selected: [] })), "bad_plan", "the cap is checked before the array is walked");
  // Codex PR289-r2 (design note "One read per input value"): a selection element getter is refused, never read twice.
  let k = 0;
  const sel = ["SM-03"];
  Object.defineProperty(sel, 0, { get: () => (k++ === 0 ? "SM-02" : "SM-17"), enumerable: true });
  assert.equal(code(() => testPlan({ contractTests: [t("AT2", "SM-02"), t("AT3", "SM-17")], selected: sel })), "bad_input");
  // A custom iterator is never used: the plan carries the indexed argv, whatever the iterator yields.
  const argv = ["pnpm", "test"];
  argv[Symbol.iterator] = function* () { yield "node"; yield "other.js"; };
  const viaIndex = testPlan({ contractTests: [{ ...t("AT1", "F1"), command: argv }], selected: [] });
  assert.deepEqual(viaIndex.entries[0].command, ["pnpm", "test"]);
  const tests = [t("AT1", "F1")];
  tests[Symbol.iterator] = function* () { yield t("AT9", "F2"); };
  assert.deepEqual(testPlan({ contractTests: tests, selected: [] }).entries.map((e) => e.id), ["AT1"]);
  const sel2 = ["SM-02"];
  sel2[Symbol.iterator] = function* () { yield "SM-17"; };
  assert.deepEqual(testPlan({ contractTests: [t("AT2", "SM-02"), t("AT3", "SM-17")], selected: sel2 }).entries.map((e) => e.id), ["AT2"]);
  // Codex PR289-r3: a proxy that reports a shorter length is refused (no declared test is silently left out), and the
  // timeout bounds cannot be moved at run time.
  const two = [t("AT1", "F1"), t("AT2", "F2")];
  const short = new Proxy(two, { get: (o, k) => (k === "length" ? 1 : Reflect.get(o, k)) });
  assert.equal(code(() => testPlan({ contractTests: short, selected: [] })), "bad_plan");
  assert.equal(code(() => testPlan({ contractTests: [], selected: new Proxy([], {}) })), "bad_input");
  assert.equal(code(() => testPlan({ contractTests: [new Proxy(t("AT1", "F1"), {})], selected: [] })), "bad_plan");
  assert.equal(code(() => testPlan(new Proxy({ contractTests: [], selected: [] }, {}))), "bad_input");
  assert.throws(() => { "use strict"; TIMEOUT.maxSec = 99999; }, TypeError);
  assert.ok(Object.isFrozen(TIMEOUT));
  // Codex PR289-r4 (design note "No exported value is validation state"): the exported patterns are frozen copies, and
  // validation never reads them; a revoked proxy anywhere is a TesterError (or `false`), never a native TypeError.
  for (const re of [MODULE_ID, TEST_ID, REQUIREMENT_ID]) {
    assert.ok(Object.isFrozen(re));
    assert.throws(() => { re.test = () => true; }, TypeError);
  }
  assert.equal(code(() => testPlan({ contractTests: [t("AT1", "SM-99")], selected: [] })), "bad_plan", "validation unchanged");
  const { proxy: dead, revoke } = Proxy.revocable([], {});
  revoke();
  assert.equal(validCommand(dead), false);
  assert.equal(code(() => testPlan(dead)), "bad_input");
  assert.equal(code(() => testPlan({ contractTests: dead, selected: [] })), "bad_plan");
  assert.equal(code(() => testPlan({ contractTests: [], selected: dead })), "bad_input");
  assert.equal(code(() => testPlan({ contractTests: [dead], selected: [] })), "bad_plan");
  assert.equal(code(() => testPlan({ contractTests: [{ ...t("AT1", "F1"), command: dead }], selected: [] })), "bad_plan");
  // Pre-review: a selection naming a module twice, and test ids that differ only in case, are refused.
  assert.equal(code(() => testPlan({ contractTests: [], selected: ["SM-02", "SM-02"] })), "bad_input");
  assert.equal(code(() => testPlan({ contractTests: [t("AT1", "F1"), t("at1", "F2")], selected: [] })), "bad_plan");
  // An accessor on the plan input itself is refused.
  assert.equal(code(() => testPlan({ contractTests: [], get selected() { return []; } })), "bad_input");
  // A bad or sparse selection is refused, not skipped.
  assert.equal(code(() => testPlan({ contractTests: [], selected: ["F1"] })), "bad_input");
  assert.equal(code(() => testPlan({ contractTests: [], selected: new Array(1) })), "bad_input");
  assert.equal(code(() => testPlan({ contractTests: [], selected: new Array(1e9) })), "bad_input", "the length cap is checked before the array is walked");
  assert.equal(code(() => testPlan({ contractTests: new Array(1), selected: [] })), "bad_plan");
  // The input is not mutated by the plan.
  const src = [t("AT1", "F1")];
  const p = testPlan({ contractTests: src, selected: [] });
  p.entries[0].command.push("--x");
  assert.deepEqual(src[0].command, ["pnpm", "--filter", "@app/web", "test"]);
});

test("AT2: evidence is passed only for a raw exit code 0; a receipt or summary is ignored", () => {
  const [e] = testPlan({ contractTests: [t("AT1", "F1")], selected: [] }).entries;
  assert.equal(evidenceFor(H, e, { exitCode: 0, timedOut: false }).passed, true);
  assert.equal(evidenceFor(H, e, { exitCode: 0, timedOut: false }).provenance, "tool_result");
  for (const r of [
    { exitCode: 1, timedOut: false },
    { exitCode: 0, timedOut: true },
    { exitCode: 0, timedOut: false, signal: "SIGKILL" },
    { exitCode: null, timedOut: false },
    { exitCode: 0, timedOut: false, error: "sandbox-error" },
    { exitCode: "0", timedOut: false },
    { exitCode: 0 },
  ]) assert.equal(evidenceFor(H, e, r).passed, false, JSON.stringify(r));
  const lying = evidenceFor(H, e, { exitCode: 1, timedOut: false, receipt: { verdict: "pass", exitCode: 0 }, summary: "all tests passed", passed: true });
  assert.equal(lying.passed, false, "a receipt never turns a failing exit code green");
  // Codex PR343-r2: metadata of any kind (non-enumerable, symbol-keyed, an accessor) is ignored, never a refusal.
  const meta = Object.defineProperty({ exitCode: 0, timedOut: false, [Symbol("receipt")]: 1 }, "summary", { value: "ok", enumerable: false });
  Object.defineProperty(meta, "receipt", { get: () => { throw new Error("never read"); }, enumerable: true });
  assert.equal(evidenceFor(H, e, meta).passed, true);
  // One of the five result fields held by an accessor is refused.
  assert.equal(code(() => evidenceFor(H, e, Object.defineProperty({ timedOut: false }, "exitCode", { get: () => 0, enumerable: true }))), "bad_result");
  assert.deepEqual(Object.keys(lying).sort(), ["command", "commitSha", "cwd", "exitCode", "module", "outputRef", "passed", "provenance", "requirementIds", "testId", "timeoutSec"]);
  assert.equal(code(() => evidenceFor("HEAD", e, { exitCode: 0, timedOut: false })), "bad_input");
  assert.equal(code(() => evidenceFor(H, { id: "AT1" }, { exitCode: 0, timedOut: false })), "bad_input", "a malformed entry is a TesterError");
  // Design note "No exported value is validation state": SHA is a frozen copy, and a revoked proxy is never a native TypeError.
  assert.ok(Object.isFrozen(SHA));
  assert.throws(() => { SHA.test = () => true; }, TypeError);
  assert.equal(code(() => evidenceFor("HEAD", e, { exitCode: 0, timedOut: false })), "bad_input", "validation unchanged");
  const { proxy: dead, revoke } = Proxy.revocable({}, {});
  revoke();
  assert.equal(parseEvidence(dead), null);
  assert.equal(parseEvidence({ ...evidenceFor(H, e, { exitCode: 0, timedOut: false }), command: dead }), null);
  assert.equal(code(() => evidenceFor(H, dead, { exitCode: 0, timedOut: false })), "bad_input");
  assert.equal(code(() => evidenceFor(H, e, dead)), "bad_result");
});

test("AT3: a module is green only with passing evidence for every entry on its head", () => {
  const plan = testPlan({ contractTests: [t("AT1", "F1"), t("AT2")], selected: [] });
  const [a, b] = plan.entries;
  const ok = (sha, e) => evidenceFor(sha, e, { exitCode: 0, timedOut: false });
  const bad = (sha, e) => evidenceFor(sha, e, { exitCode: 1, timedOut: false });
  assert.deepEqual(moduleStatus(H, plan, [ok(H, a), ok(H, b)]), { status: "green" });
  assert.deepEqual(moduleStatus(H, plan, [ok(H, a), bad(H, b)]), { status: "blocked", reason: "tests-failing", failing: ["AT2"], missing: [] });
  assert.deepEqual(moduleStatus(H, plan, [ok(H, a), ok(OLD, b)]), { status: "blocked", reason: "tests-failing", failing: [], missing: ["AT2"] }, "an older head's evidence is missing");
  assert.deepEqual(moduleStatus(H, plan, [ok(H, a), bad(H, b), ok(H, b)]), { status: "blocked", reason: "tests-failing", failing: ["AT2"], missing: [] }, "a re-run never clears a failure on the same SHA");
  // Evidence for another command is not evidence for the declared test (decision 3).
  // Codex PR343-r8: a row with an off-list command is malformed, so it blocks the test it names (design note PR286-r5).
  assert.deepEqual(moduleStatus(H, plan, [ok(H, a), { ...ok(H, b), command: ["true"] }]), { status: "blocked", reason: "tests-failing", failing: ["AT2"], missing: [] });
  // Codex PR343-r8: a row whose command breaks decision 3a (an oversized argument repeated, an off-list program) is a
  // malformed row: it never parses, never throws, and blocks the test it names.
  const huge = "x".repeat(200_000);
  const bigRow = { ...ok(H, b), command: new Array(64).fill(huge) };
  assert.equal(parseEvidence(bigRow), null);
  assert.equal(parseEvidence({ ...ok(H, b), command: ["true"] }), null);
  assert.equal(moduleStatus(H, plan, [ok(H, a), ok(H, b), bigRow]).status, "blocked");
  // Codex PR343-r9: a passing row whose declared entry testPlan could never emit (an oversized cwd, a module id off the
  // list, a bad test id, a timeout out of bounds) is malformed: it never parses, never throws, and blocks its test.
  for (const alt of [{ cwd: "d".repeat(400_000) }, { module: "NOPE" }, { timeoutSec: 0 }, { requirementIds: ["not a req"] }]) {
    const row = { ...ok(H, b), ...alt };
    assert.equal(parseEvidence(row), null, Object.keys(alt)[0]);
    assert.deepEqual(moduleStatus(H, plan, [ok(H, a), ok(H, b), row]), { status: "blocked", reason: "tests-failing", failing: ["AT2"], missing: [] }, Object.keys(alt)[0]);
  }
  // Codex PR343-r10, design note "Rows are compared against the plan, never collected": passing head rows for other
  // tests or other commands (up to the head-row limit, each at the argv bounds) have no effect and are never kept.
  const arg = "a".repeat(1000);
  const other = (i, id) => ({ ...ok(H, b), testId: id, command: ["pnpm", ...new Array(63).fill(arg), String(i)].slice(0, 64) });
  const noise = [];
  for (let i = 0; i < 9_000; i++) noise.push(other(i, "AT9"));
  for (let i = 0; i < 900; i++) noise.push(other(i, "AT2"));
  const tNoise = process.hrtime.bigint();
  assert.deepEqual(moduleStatus(H, plan, [ok(H, a), ok(H, b), ...noise]), { status: "green" });
  assert.deepEqual(moduleStatus(H, plan, [ok(H, a), ...noise]), { status: "blocked", reason: "tests-failing", failing: [], missing: ["AT2"] });
  assert.ok(Number(process.hrtime.bigint() - tNoise) / 1e6 < 10_000, "noise rows are compared, not collected");
  // Codex PR343-r9: testPlan always writes `module`; an entry without its own `module` (absent or explicitly undefined)
  // is refused by evidenceFor and moduleStatus, never read as null.
  for (const noMod of [Object.fromEntries(Object.entries(b).filter(([k]) => k !== "module")), { ...b, module: undefined }]) {
    assert.equal(code(() => evidenceFor(H, noMod, { exitCode: 0, timedOut: false })), "bad_input");
    assert.equal(code(() => moduleStatus(H, { entries: [a, noMod], dropped: [] }, [ok(H, a), ok(H, b)])), "bad_input");
  }
  // Codex PR343-r7: a plan that repeats a test id (ignoring case) is refused, so one row never satisfies two entries.
  assert.equal(code(() => moduleStatus(H, { entries: [a, b, b], dropped: [] }, [ok(H, a), ok(H, b)])), "bad_input");
  assert.equal(code(() => moduleStatus(H, { entries: [a, b, { ...b, id: b.id.toLowerCase(), cwd: "apps" }], dropped: [] }, [ok(H, a), ok(H, b)])), "bad_input");
  // Codex PR343-r6: a plan altered to an entry testPlan would never return (a command off the decision 3a allowlist,
  // an empty argv, a cwd outside the worktree, a timeout out of bounds, a bad id) is refused, never judged green.
  for (const alt of [{ command: ["true"] }, { command: [] }, { cwd: "../x" }, { timeoutSec: 0 }, { timeoutSec: 99999 }, { id: "" }, { module: null, requirementIds: [] }]) {
    const b2 = { ...b, ...alt };
    const row = { ...ok(H, b), ...Object.fromEntries(Object.entries(alt).map(([k, v]) => [k === "id" ? "testId" : k, v])) };
    assert.equal(code(() => moduleStatus(H, { entries: [a, b2], dropped: [] }, [ok(H, a), row])), "bad_input", JSON.stringify(alt));
    assert.equal(code(() => evidenceFor(H, b2, { exitCode: 0, timedOut: false })), "bad_input", JSON.stringify(alt));
  }
  assert.deepEqual(moduleStatus(H, { entries: [], dropped: [] }, []), { status: "blocked", reason: "no-tests", failing: [], missing: [] });
  // A stored row whose flag disagrees with its raw exit code is not passing.
  assert.equal(moduleStatus(H, plan, [ok(H, a), { ...bad(H, b), passed: true }]).status, "blocked");
  assert.equal(moduleStatus(H, plan, [ok(H, a), { ...ok(H, b), provenance: "agent_output" }]).status, "blocked");
  // Codex PR286-r4 (decision 5a): a passing run of the same test and argv from another directory, or with another
  // timeout, is not evidence for the declared entry; nor is a run of the same command declared under another module.
  const elsewhere = testPlan({ contractTests: [t("AT2", undefined, { cwd: "apps/api" })], selected: [] }).entries[0];
  assert.deepEqual(moduleStatus(H, plan, [ok(H, a), ok(H, elsewhere)]), { status: "blocked", reason: "tests-failing", failing: [], missing: ["AT2"] });
  assert.deepEqual(moduleStatus(H, plan, [ok(H, a), ok(H, { ...b, timeoutSec: b.timeoutSec + 1 })]), { status: "blocked", reason: "tests-failing", failing: [], missing: ["AT2"] });
  assert.deepEqual(moduleStatus(H, plan, [ok(H, a), ok(H, { ...b, requirementIds: ["FR-2"] })]), { status: "blocked", reason: "tests-failing", failing: [], missing: ["AT2"] });
  assert.deepEqual(moduleStatus(H, plan, [ok(H, { ...a, module: "F2" }), ok(H, b)]), { status: "blocked", reason: "tests-failing", failing: [], missing: ["AT1"] });
  // Pre-review (decision 6 over 5a): a failing row on the head for the test blocks it, whatever entry it declares.
  assert.deepEqual(moduleStatus(H, plan, [ok(H, a), ok(H, b), { ...bad(H, b), cwd: "x" }]), { status: "blocked", reason: "tests-failing", failing: ["AT2"], missing: [] });
  assert.deepEqual(moduleStatus(H, plan, [ok(H, a), ok(H, b), { ...bad(H, b), testId: "at2" }]), { status: "blocked", reason: "tests-failing", failing: ["AT2"], missing: [] });
  // Pre-review (5 Dec): a padded id on a failing row still names the test (names are trimmed before they are compared).
  assert.deepEqual(moduleStatus(H, plan, [ok(H, a), ok(H, b), { ...bad(H, b), testId: "AT2 " }]), { status: "blocked", reason: "tests-failing", failing: ["AT2"], missing: [] });
  // Codex PR343-r1: a failing row wrapped with Object.create is not plain data and is refused, never dropped.
  assert.equal(code(() => moduleStatus(H, plan, [ok(H, a), ok(H, b), Object.create(bad(H, b))])), "bad_input");
  // A plan at its limits is checked in one pass over the rows (500 entries, one row each).
  const big = testPlan({ contractTests: Array.from({ length: 500 }, (_, i) => t(`AT${i + 1}`)), selected: [] });
  const t0 = Date.now();
  assert.deepEqual(moduleStatus(H, big, big.entries.map((e) => ok(H, e))), { status: "green" });
  assert.ok(Date.now() - t0 < 5000, "500 entries with one row each finish quickly");
  // Design note "Work is charged before it is done, once" (pre-review of the #351 replacement): rows sharing long
  // requirement ids are charged by length before they are validated or hashed, so the call is refused quickly.
  const longIds = Array.from({ length: 20 }, (_, i) => `FR-${i}`.padEnd(100_000, "x"));
  const tl = Date.now();
  assert.equal(code(() => moduleStatus(H, plan, Array.from({ length: 10_000 }, () => ({ ...ok(H, a), requirementIds: longIds })))), "bad_input");
  assert.ok(Date.now() - tl < 5000, "long shared requirement ids are refused quickly");
  // A row object repeated in the list is read once: 2,000 references to one 100,000-key row with no commitSha cost one read.
  const wide = Object.fromEntries(Array.from({ length: 100_000 }, (_, i) => [`k${i}`, i]));
  const tw = Date.now();
  assert.deepEqual(moduleStatus(H, plan, [...Array.from({ length: 2_000 }, () => wide), ok(H, a), ok(H, b)]), { status: "green" });
  assert.ok(Date.now() - tw < 5000, "a repeated wide row is read once");
  // Pre-review (high): a wide head row repeated in the list is not re-sorted per reference.
  const wideRow = { ...ok(H, a), ...Object.fromEntries(Array.from({ length: 100_000 }, (_, i) => [`k${i}`, i])) };
  const tr = Date.now();
  assert.deepEqual(moduleStatus(H, plan, [...Array.from({ length: 9_999 }, () => wideRow), ok(H, b)]), { status: "blocked", reason: "tests-failing", failing: ["AT1"], missing: [] });
  assert.ok(Date.now() - tr < 5000, "a repeated wide head row is cheap");
  // Pre-review (medium): plan entries sharing long requirement ids are charged before validation and hashing.
  const tpl = Date.now();
  const sharedIds = Array.from({ length: 20 }, (_, i) => `FR-${i}`.padEnd(1_000_000, "x"));
  assert.equal(code(() => moduleStatus(H, { entries: Array.from({ length: 500 }, (_, i) => ({ ...t(`AT${i + 1}`), requirementIds: sharedIds })) }, [])), "bad_input");
  assert.ok(Date.now() - tpl < 5000, "a plan of shared long ids is refused quickly");
  // Pre-review (medium): a wide plan entry listed many times is refused before it is read per reference.
  const wideEntry = { ...a, ...Object.fromEntries(Array.from({ length: 200_000 }, (_, i) => [`k${i}`, i])) };
  const twe = Date.now();
  assert.equal(code(() => moduleStatus(H, { entries: Array(500).fill(wideEntry) }, [])), "bad_input");
  assert.equal(code(() => moduleStatus(H, { entries: [a, a] }, [ok(H, a)])), "bad_input", "an entry object listed twice");
  assert.ok(Date.now() - twe < 5000, "a repeated wide plan entry is refused quickly");
  // Pre-review (medium): rows with no own commitSha name no commit and are dropped before they are copied, so
  // 1,000,000 distinct such rows (each naming a plan test) leave the head's result unchanged and finish quickly.
  const tnc = Date.now();
  const noSha = Array.from({ length: 1_000_000 }, () => ({ testId: "AT1", exitCode: 1, passed: false }));
  assert.deepEqual(moduleStatus(H, plan, [...noSha, ok(H, a), ok(H, b)]), { status: "green" });
  assert.ok(Date.now() - tnc < 10_000, "rows naming no commit are dropped uncopied");
  // Pre-review of dc80fd7a (high): equal-length long names (over V8's 16,383-character hash limit), some padded, plus many
  // references to one more such name, finish quickly: no lookup compares whole names.
  const L = 20_000;
  const eq = [...Array.from({ length: 2_000 }, (_, k) => ({ commitSha: "c".repeat(L - 10) + String(k).padStart(8, "0") + "x " })), ...Array(20_000).fill({ commitSha: "c".repeat(L - 10) + "zzzzzzzzzz" })];
  const teq = Date.now();
  assert.deepEqual(moduleStatus(H, plan, [...eq, ok(H, a), ok(H, b)]), { status: "green" });
  assert.ok(Date.now() - teq < 5000, "equal-length long names cost no whole-name comparison");
  // Pre-review (low): an empty plan is no-tests before any evidence is read.
  assert.deepEqual(moduleStatus(H, { entries: [] }, [Object.create(bad(H, b))]), { status: "blocked", reason: "no-tests", failing: [], missing: [] });
  // Codex PR343-r3 (design note "Only head rows count"): evidence from 21 older commits (10,500 rows) never stops a fully
  // passing head from being green; the row cap counts only rows on the head.
  const older = Array.from({ length: 21 }, (_, c) => String(c).padStart(40, "c")).filter((s) => s !== H);
  const history = older.flatMap((s) => big.entries.map((e) => bad(s, e)));
  assert.ok(history.length > 10_000);
  assert.deepEqual(moduleStatus(H, big, [...history, ...big.entries.map((e) => ok(H, e))]), { status: "green" });
  // Pre-review: a malformed row on an older commit is dropped, never refused; exactly 10,000 head rows are accepted.
  assert.deepEqual(moduleStatus(H, plan, [{ commitSha: "b".repeat(40), testId: 5 }, ok(H, a), ok(H, b)]), { status: "green" });
  assert.deepEqual(moduleStatus(H, plan, [...Array.from({ length: 9_999 }, () => ok(H, a)), ok(H, b)]), { status: "green" });
  // Codex PR343-r4: a non-enumerable own commitSha naming an older commit drops the row too.
  const hidden = Object.defineProperty({ testId: "AT1" }, "commitSha", { value: "b".repeat(40), enumerable: false });
  assert.deepEqual(moduleStatus(H, plan, [hidden, ok(H, a), ok(H, b)]), { status: "green" });
  // One on the head is still not plain data: refused, never dropped.
  const hiddenHead = Object.defineProperty({ testId: "AT1" }, "commitSha", { value: H, enumerable: false });
  assert.equal(code(() => moduleStatus(H, plan, [hiddenHead, ok(H, a), ok(H, b)])), "bad_input");
  // More rows on the head than any plan needs is refused as malformed.
  assert.equal(code(() => moduleStatus(H, plan, Array.from({ length: 10_001 }, () => ok(H, a)))), "bad_input");
  // A list with a hole is still refused, wherever the hole is.
  const holed = [ok(H, a), ok(H, b)]; holed.length = 3;
  assert.equal(code(() => moduleStatus(H, plan, holed)), "bad_input");
  // An entry with an empty id is not a plan entry.
  assert.throws(() => evidenceFor(H, { ...a, id: "" }, { exitCode: 0, timedOut: false }), (e) => e.code === "bad_input");
  // evidenceFor's own output always parses: an exit code beyond the safe-integer range is not an exit code.
  const hugeCode = parseEvidence(evidenceFor(H, a, { exitCode: 2 ** 60, timedOut: false }));
  assert.notEqual(hugeCode, null);
  assert.equal(hugeCode.exitCode, null);
  assert.equal(hugeCode.passed, false);
  // Pre-review: a row evidenceFor could never write does not parse (passed without exit code 0, a bad outputRef).
  const good = evidenceFor(H, a, { exitCode: 0, timedOut: false });
  for (const alt of [{ passed: true, exitCode: 1 }, { passed: true, exitCode: null }, { outputRef: "" }, { outputRef: "r".repeat(501) }]) assert.equal(parseEvidence({ ...good, ...alt }), null, JSON.stringify(alt).slice(0, 60));
  assert.notEqual(parseEvidence({ ...good, passed: false }), null, "a clean exit 0 with a timeout is a failing row evidenceFor can write");
  // Codex PR351-r2: names are trimmed and lower-cased, also past MAX_NAME (once per distinct value): an older commit
  // padded with blanks is still another commit (dropped, the head stays green), a padded head or failing test id still
  // blocks, and a shared huge name that trims to no plan id or head has no effect and costs no memory per row.
  const bigName = "A".repeat(1_000_000);
  const pad = " ".repeat(300);
  const failA = evidenceFor(H, a, { exitCode: 1, timedOut: false });
  const before = process.memoryUsage().heapUsed;
  assert.deepEqual(moduleStatus(H, { entries: [a], dropped: [] }, [good, ...Array.from({ length: 9_000 }, () => ({ ...good, testId: bigName }))]), { status: "green" });
  assert.deepEqual(moduleStatus(H, { entries: [a], dropped: [] }, [good, ...Array.from({ length: 10_000 }, () => ({ ...good, commitSha: bigName }))]), { status: "green" });
  assert.ok(process.memoryUsage().heapUsed - before < 200 * 2 ** 20, "no per-row copy of an oversized name");
  assert.deepEqual(moduleStatus(H, { entries: [a], dropped: [] }, [good, { ...failA, commitSha: OLD + pad }]), { status: "green" }, "a padded older commit is another commit");
  assert.equal(moduleStatus(H, { entries: [a], dropped: [] }, [good, { ...failA, testId: "AT1" + pad }]).status, "blocked", "a padded failing test id blocks");
  assert.equal(moduleStatus(H, { entries: [a], dropped: [] }, [good, { ...failA, commitSha: H + pad }]).status, "blocked", "a padded head blocks");
  // Pre-review: a lone surrogate and U+FFFD are different arguments, so a run of one is never evidence for the other.
  const sur = testPlan({ contractTests: [t("AT1", "F1", { command: ["node", "\uFFFD"] })], selected: [] });
  const surRun = evidenceFor(H, { ...sur.entries[0], command: ["node", "\uD800"] }, { exitCode: 0, timedOut: false });
  assert.deepEqual(moduleStatus(H, sur, [surRun]), { status: "blocked", reason: "tests-failing", failing: [], missing: ["AT1"] });
  // Pre-review: distinct long padded names cost one scan each; blanks past the per-call budget refuse the list.
  const distinct = Array.from({ length: 4_000 }, (_, i) => ({ ...failA, commitSha: OLD + String(i).padStart(20_000, " ") }));
  const t1 = process.hrtime.bigint();
  assert.deepEqual(moduleStatus(H, { entries: [a], dropped: [] }, [good, ...distinct]), { status: "green" });
  assert.ok(Number(process.hrtime.bigint() - t1) / 1e6 < 5_000, "distinct long names are scanned once each");
  // Padded names past the budget refuse the list (distinct lengths here; a repeated name is charged per reference too).
  assert.equal(code(() => moduleStatus(H, { entries: [a], dropped: [] }, [good, ...Array.from({ length: 100 }, (_, i) => ({ ...failA, commitSha: " ".repeat(1_000_000 + i) }))])), "bad_input");
  // Codex PR351-r3, design note "Work is charged before it is done, once": a padded head is charged once, so a row whose
  // blanks fit the budget (40 MiB of 64) is read, and its failure blocks; a row naming no plan test is never parsed.
  assert.equal(moduleStatus(H, { entries: [a], dropped: [] }, [good, { ...failA, commitSha: H + " ".repeat(40 * 2 ** 20) }]).status, "blocked", "a padded head within the budget is charged once");
  assert.deepEqual(moduleStatus(H, { entries: [a], dropped: [] }, [good, { ...good, testId: "ZZ9", cwd: 7 }]), { status: "green" }, "a malformed row for no plan test has no effect");
  // Codex PR351-r2, design note "A key never grows with its entry": an entry with long requirement ids (decision 2a
  // sets no length) is keyed by a 64-hex stream hash, never one joined string, and judged as usual.
  const longReqs = Array.from({ length: 20 }, (_, i) => `REQ${i}-${"X".repeat(1_000_000)}`);
  const lp = testPlan({ contractTests: [t("AT1", null, { requirementIds: longReqs })], selected: [] });
  assert.deepEqual(moduleStatus(H, lp, [evidenceFor(H, lp.entries[0], { exitCode: 0, timedOut: false })]), { status: "green" });
  assert.deepEqual(moduleStatus(H, lp, []), { status: "blocked", reason: "tests-failing", failing: [], missing: ["AT1"] });
  assert.deepEqual(moduleStatus(H, plan, [ok(H, a), { ...ok(H, b), cwd: "apps/api" }]), { status: "blocked", reason: "tests-failing", failing: [], missing: ["AT2"] }, "an edited row never matches");
  // Codex PR343-r6: evidence is never built for a command off the allowlist; a run of another allowed command is not evidence either.
  assert.equal(code(() => ok(H, { ...b, command: ["true"] })), "bad_input");
  assert.deepEqual(moduleStatus(H, plan, [ok(H, a), ok(H, { ...b, command: ["node", "-e", "0"] })]), { status: "blocked", reason: "tests-failing", failing: [], missing: ["AT2"] }, "a run of another command");
  // Codex PR286-r1: a sparse command of the same length never matches the declared command.
  assert.equal(moduleStatus(H, plan, [ok(H, a), { ...ok(H, b), command: new Array(b.command.length) }]).status, "blocked");
});


test("AT3 (design note, Codex PR286-r5): only rows that parse are evidence; a malformed row naming the test blocks it", () => {
  const plan = testPlan({ contractTests: [t("AT1")], selected: [] });
  const [a] = plan.entries;
  const ok = evidenceFor(H, a, { exitCode: 0, timedOut: false });
  assert.deepEqual(Object.keys(ok).sort(), [...EVIDENCE_KEYS]);
  assert.deepEqual(parseEvidence(ok), ok);
  const failing0 = evidenceFor(H, a, { exitCode: 1, timedOut: false });
  const { module, ...noModule } = ok;
  assert.equal(module, null);
  // r5: a row with `module` left out is not a row with `module: null`.
  assert.equal(parseEvidence(noModule), null);
  assert.deepEqual(moduleStatus(H, plan, [noModule]), { status: "blocked", reason: "tests-failing", failing: ["AT1"], missing: [] });
  assert.equal(moduleStatus(H, plan, [ok, noModule]).status, "blocked", "a malformed row is never dropped in favour of a passing one");
  for (const bad of [
    { ...ok, extra: 1 }, { ...ok, module: undefined }, { ...ok, timeoutSec: 1.5 }, { ...ok, exitCode: "0" }, { ...ok, passed: "true" },
    { ...ok, command: ["pnpm", 1] }, { ...ok, command: Object.assign(new Array(2), { 0: "pnpm" }) }, { ...ok, requirementIds: "FR-1" },
    { ...ok, commitSha: "A".repeat(40) }, { ...ok, provenance: "agent_output" }, { ...ok, outputRef: 7 }, null, [], "row",
    Object.create(ok), Object.defineProperty({ ...ok }, "passed", { get: () => true, enumerable: true }),
  ]) assert.equal(parseEvidence(bad), null, JSON.stringify(bad)?.slice(0, 60));
  // One read per input value (the M3.3-a1 design note, PR289-r1–r3 class): a Proxy or accessor row, a proxy evidence
  // list that hides a row behind a shorter length, and a getter in a plan entry or run result are refused, never read twice.
  assert.equal(code(() => moduleStatus(H, plan, [ok, new Proxy({ ...ok }, {})])), "bad_input");
  // Pre-review: a function row is refused like an object row; a malformed row naming the test or head in another case blocks.
  assert.equal(code(() => moduleStatus(H, plan, [ok, Object.assign(() => {}, failing0)])), "bad_input");
  const { proxy: deadFn, revoke: revokeFn } = Proxy.revocable(function () {}, {});
  revokeFn();
  assert.equal(code(() => moduleStatus(H, plan, [ok, deadFn])), "bad_input");
  assert.equal(moduleStatus(H, plan, [ok, { ...failing0, testId: "at1", extra: 1 }]).status, "blocked");
  assert.equal(moduleStatus(H, plan, [ok, { ...failing0, commitSha: H.toUpperCase() }]).status, "blocked");
  assert.equal(moduleStatus(H, plan, [ok, { ...failing0, commitSha: `${H}\n` }]).status, "blocked");
  assert.equal(code(() => moduleStatus(H, plan, [ok, { ...failing0, testId: new String("AT1"), extra: 1 }])), "bad_input");
  assert.equal(code(() => moduleStatus(H, plan, [ok, { ...failing0, commitSha: 7 }])), "bad_input");
  assert.equal(code(() => moduleStatus(H, plan, [Object.defineProperty({ ...ok }, "passed", { get: () => true, enumerable: true })])), "bad_input");
  const failing = evidenceFor(H, a, { exitCode: 1, timedOut: false });
  const hidden = new Proxy([ok, failing], { get: (o, k) => (k === "length" ? 1 : Reflect.get(o, k)) });
  assert.equal(code(() => moduleStatus(H, plan, hidden)), "bad_input");
  assert.equal(code(() => moduleStatus(H, { entries: new Proxy([a], {}) }, [ok])), "bad_input");
  let n = 0;
  const flipEntry = { ...a, get cwd() { return n++ === 0 ? "." : "other"; } };
  assert.equal(code(() => evidenceFor(H, flipEntry, { exitCode: 0, timedOut: false })), "bad_input");
  let m = 0;
  assert.equal(code(() => evidenceFor(H, a, { timedOut: false, get exitCode() { return m++ === 0 ? 0 : 1; } })), "bad_result");
  assert.equal(code(() => evidenceFor(H, a, new Proxy({ exitCode: 0, timedOut: false }, {}))), "bad_result");
  // A malformed row for another head or another test does not block this one.
  assert.deepEqual(moduleStatus(H, plan, [ok, { ...noModule, commitSha: OLD }, { ...noModule, testId: "AT9" }]), { status: "green" });
});

test("AT3 (Codex PR357-r1): text is charged from our own copies, and a repeated row is worked out once", () => {
  const plan = testPlan({ contractTests: [t("AT1")], selected: [] });
  const [a] = plan.entries;
  const ok = evidenceFor(H, a, { exitCode: 0, timedOut: false });
  // r1-1: a scalar field holding a list, a Proxy or a revoked Proxy is never iterated or read: the row is malformed and
  // blocks its test with the reason the contract gives, never a native TypeError.
  const { proxy: dead, revoke } = Proxy.revocable([], {});
  revoke();
  let trapped = 0;
  const spy = new Proxy(["r"], { get: (o, k) => { trapped += 1; return Reflect.get(o, k); }, ownKeys: (o) => { trapped += 1; return Reflect.ownKeys(o); } });
  for (const outputRef of [dead, spy, ["x".repeat(100)], { length: 1, 0: "r" }]) {
    assert.deepEqual(moduleStatus(H, plan, [ok, { ...ok, outputRef }]), { status: "blocked", reason: "tests-failing", failing: ["AT1"], missing: [] });
  }
  for (const cwd of [dead, spy]) assert.equal(moduleStatus(H, plan, [ok, { ...ok, cwd }]).status, "blocked");
  assert.equal(trapped, 0, "a Proxy in a row field is never read");
  // r1-3: a row object listed again is charged, parsed and keyed once, so eight references to one passing row with an
  // 8 Mi-character requirement id (64 Mi charged per reference before) are green, and quickly.
  const long = testPlan({ contractTests: [t("AT1", null, { requirementIds: [`REQ1-${"X".repeat(8 * 2 ** 20)}`] })], selected: [] });
  const pass = evidenceFor(H, long.entries[0], { exitCode: 0, timedOut: false });
  const tr = Date.now();
  assert.deepEqual(moduleStatus(H, long, Array(8).fill(pass)), { status: "green" });
  assert.deepEqual(moduleStatus(H, long, Array(9_000).fill(pass)), { status: "green" });
  assert.ok(Date.now() - tr < 5000, "a repeated row is worked out once");
  // Distinct copies are still charged each: the per-call text budget still refuses them.
  assert.equal(code(() => moduleStatus(H, long, Array.from({ length: 8 }, () => ({ ...pass })))), "bad_input");
  // A repeated failing row still blocks, and each reference still counts towards the head-row cap.
  const fail = evidenceFor(H, a, { exitCode: 1, timedOut: false });
  assert.equal(moduleStatus(H, plan, [ok, ...Array(5).fill(fail)]).status, "blocked");
  assert.equal(code(() => moduleStatus(H, plan, Array(10_001).fill(ok))), "bad_input");
  // r1-2: distinct wide head rows for tests outside the plan leave only an outcome each; their snapshots are dropped.
  const wide = (i) => ({ ...ok, testId: `AT${i + 2}`, ...Object.fromEntries(Array.from({ length: 500 }, (_, k) => [`k${k}`, k])) });
  assert.deepEqual(moduleStatus(H, plan, [ok, ...Array.from({ length: 9_000 }, (_, i) => wide(i))]), { status: "green" });
  // r2-1: a head row is counted before it is read, and one whose own `testId` names no plan test is dropped uncopied:
  // 9,000 distinct head rows of 2,000 extra fields each for other tests cost no copy, and the 10,001st head row is refused.
  const otherWide = Array.from({ length: 9_000 }, (_, i) => Object.assign({ commitSha: H, testId: `AT${i + 2}` }, Object.fromEntries(Array.from({ length: 2_000 }, (_, k) => [`k${k}`, 0]))));
  const tw = Date.now();
  assert.deepEqual(moduleStatus(H, plan, [ok, ...otherWide]), { status: "green" });
  assert.ok(Date.now() - tw < 3000, "head rows for other tests are not copied");
  assert.equal(code(() => moduleStatus(H, plan, [...Array.from({ length: 10_000 }, (_, i) => ({ commitSha: H, testId: `AT${i + 2}` })), otherWide[0]])), "bad_input");
  // r2-1: head rows naming a plan test have their own fields counted before they are copied (1 Mi per call).
  const planWide = Array.from({ length: 600 }, () => Object.assign({ ...fail }, Object.fromEntries(Array.from({ length: 2_000 }, (_, k) => [`k${k}`, 0]))));
  assert.equal(code(() => moduleStatus(H, plan, planWide)), "bad_input");
  assert.equal(moduleStatus(H, plan, [ok, ...planWide.slice(0, 400)]).status, "blocked", "within the field budget a malformed row still blocks");
  // r2-2: the plan and the rows share one 64 Mi text budget: a 40 Mi plan with a 40 Mi matching row is refused.
  const big40 = testPlan({ contractTests: [t("AT1", null, { requirementIds: [`REQ1-${"Y".repeat(40 * 2 ** 20)}`] })], selected: [] });
  const row40 = evidenceFor(H, big40.entries[0], { exitCode: 0, timedOut: false });
  assert.equal(code(() => moduleStatus(H, big40, [row40])), "bad_input");
  const big20 = testPlan({ contractTests: [t("AT1", null, { requirementIds: [`REQ1-${"Y".repeat(20 * 2 ** 20)}`] })], selected: [] });
  assert.deepEqual(moduleStatus(H, big20, [evidenceFor(H, big20.entries[0], { exitCode: 0, timedOut: false })]), { status: "green" });
  // r1-4: a plan entry is read once; its lists are our copies, and an entry built from them judges rows as before.
  assert.deepEqual(moduleStatus(H, { entries: [{ ...a, command: [...a.command] }] }, [ok]), { status: "green" });
});

test("AT4: a command is an argv array with a bounded timeout and a working directory inside the worktree", () => {
  assert.equal(validCommand(["pnpm", "test"]), true);
  // Decision 3a: only allowlisted programs; an empty later argument is kept (Codex PR286-r3).
  for (const c of [["node", "--test", ""], ["python3", "-m", "pytest"], ["go", "test", "./..."], ["cargo", "test"]]) assert.equal(validCommand(c), true, JSON.stringify(c));
  for (const c of ["pnpm test", [], ["pnpm test && rm -rf x"], ["sh", "-c", "pnpm test"], ["/bin/bash", "-c", "x"], ["env", "sh", "-c", "x"], ["/usr/bin/busybox", "sh"], ["xargs", "rm"], ["csh", "-c", "x"], ["/usr/bin/setsid", "sh"], ["tcsh"], ["find", ".", "-exec", "sh", ";"], [""], ["pnpm", 1], new Array(1), ["flock", "/tmp/x", "sh"], ["./node_modules/.bin/vitest"], ["/usr/bin/node", "t.js"], ["chrt", "1", "x"], ["npx", "x"], ["PNPM", "test"]]) assert.equal(validCommand(c), false, JSON.stringify(c));
  for (const d of [".", "apps/web", "packages/a.b"]) assert.equal(validCwd(d), true, d);
  for (const d of ["/", "/etc", "..", "../x", "a/../../b", "a//b", "./a", "a\\b", "", "a/."]) assert.equal(validCwd(d), false, d);
  for (const timeoutSec of [0, 1801, 1.5, "60"]) assert.equal(code(() => testPlan({ contractTests: [t("AT1", "F1", { timeoutSec })], selected: [] })), "bad_plan", String(timeoutSec));
  assert.equal(testPlan({ contractTests: [t("AT1", "F1", { timeoutSec: 1800 })], selected: [] }).entries[0].timeoutSec, 1800);
  assert.equal(code(() => testPlan({ contractTests: [t("AT1", "F1", { command: "pnpm test" })], selected: [] })), "bad_plan");
  assert.equal(code(() => testPlan({ contractTests: [t("AT1", "F1", { cwd: "../other" })], selected: [] })), "bad_plan");
});
