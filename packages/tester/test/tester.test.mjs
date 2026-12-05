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
  for (const r of ["DV-FR-006", "DV-NFR-07", "FR-1234567", `FR-${"1".repeat(125)}`, "NFR-3.1", "FR12", "FR-A001", "FR-1.2.3.4.5.6.7"]) assert.equal(testPlan({ contractTests: [{ ...t("AT1"), requirementIds: [r] }], selected: [] }).entries.length, 1, r);
  for (const r of [`FR-${"1".repeat(126)}`, "fr-1", "FR-", "FR--1", "-FR-1", "FR 1", "FR-1."]) assert.equal(code(() => testPlan({ contractTests: [{ ...t("AT1"), requirementIds: [r] }], selected: [] })), "bad_plan", r);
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

// Design note "Data crosses as text": every a2 input is JSON text; these helpers are the caller's side of that boundary.
const J = JSON.stringify;
const ev = (sha, e, r) => evidenceFor(sha, J(e), J(r));
const ms = (h, plan, rows) => moduleStatus(h, J(plan), J(rows));
const pe = (row) => parseEvidence(J(row));

test("AT2: evidence is passed only for a raw exit code 0; a receipt or summary is ignored", () => {
  const [e] = testPlan({ contractTests: [t("AT1", "F1")], selected: [] }).entries;
  assert.equal(ev(H, e, { exitCode: 0, timedOut: false }).passed, true);
  assert.equal(ev(H, e, { exitCode: 0, timedOut: false }).provenance, "tool_result");
  for (const r of [
    { exitCode: 1, timedOut: false },
    { exitCode: 0, timedOut: true },
    { exitCode: 0, timedOut: false, signal: "SIGKILL" },
    { exitCode: null, timedOut: false },
    { exitCode: 0, timedOut: false, error: "sandbox-error" },
    { exitCode: "0", timedOut: false },
    { exitCode: 0 },
  ]) assert.equal(ev(H, e, r).passed, false, J(r));
  const lying = ev(H, e, { exitCode: 1, timedOut: false, receipt: { verdict: "pass", exitCode: 0 }, summary: "all tests passed", passed: true });
  assert.equal(lying.passed, false, "a receipt never turns a failing exit code green");
  assert.equal(ev(H, e, { exitCode: 0, timedOut: false, receipt: { verdict: "fail" }, __proto__: { exitCode: 1 } }).passed, true, "other keys are never read");
  assert.deepEqual(Object.keys(lying).sort(), [...EVIDENCE_KEYS]);
  assert.equal(code(() => ev("HEAD", e, { exitCode: 0, timedOut: false })), "bad_input");
  assert.equal(code(() => ev(H, { id: "AT1" }, { exitCode: 0, timedOut: false })), "bad_input", "a malformed entry is a TesterError");
  assert.equal(code(() => ev(H, { ...e, extra: 1 }, { exitCode: 0, timedOut: false })), "bad_input", "an entry with a key testPlan never writes");
  // Design note "Data crosses as text": anything but a JSON string primitive within the bound is refused, never read.
  const { proxy: dead, revoke } = Proxy.revocable({}, {});
  revoke();
  for (const x of [e, dead, new String(J(e)), "{", undefined]) assert.equal(code(() => evidenceFor(H, x, J({ exitCode: 0, timedOut: false }))), "bad_input");
  for (const x of [{ exitCode: 0, timedOut: false }, dead, "[1]", "null", "{"]) assert.equal(code(() => evidenceFor(H, J(e), x)), "bad_result");
  for (const x of [dead, {}, null, 7, "{", new String("{}")]) assert.equal(parseEvidence(x), null);
  // Design note "No exported value is validation state": SHA is a frozen copy.
  assert.ok(Object.isFrozen(SHA));
  assert.throws(() => { SHA.test = () => true; }, TypeError);
  assert.equal(code(() => ev("HEAD", e, { exitCode: 0, timedOut: false })), "bad_input", "validation unchanged");
});

test("AT3: a module is green only with passing evidence for every entry on its head", () => {
  const plan = testPlan({ contractTests: [t("AT1", "F1"), t("AT2")], selected: [] });
  const [a, b] = plan.entries;
  const ok = (sha, e) => ev(sha, e, { exitCode: 0, timedOut: false });
  const bad = (sha, e) => ev(sha, e, { exitCode: 1, timedOut: false });
  const blocked = (failing, missing) => ({ status: "blocked", reason: "tests-failing", failing, missing });
  assert.deepEqual(ms(H, plan, [ok(H, a), ok(H, b)]), { status: "green" });
  assert.deepEqual(ms(H, plan, [ok(H, a), bad(H, b)]), blocked(["AT2"], []));
  assert.deepEqual(ms(H, plan, [ok(H, a), ok(OLD, b)]), blocked([], ["AT2"]), "an older head's evidence is missing");
  assert.deepEqual(ms(H, plan, [ok(H, a), bad(H, b), ok(H, b)]), blocked(["AT2"], []), "a re-run never clears a failure on the same SHA");
  assert.deepEqual(ms(H, { entries: [], dropped: [] }, []), { status: "blocked", reason: "no-tests", failing: [], missing: [] });
  // Decision 5a (Codex PR286-r4): another directory, timeout, requirement list, module or command is not evidence.
  const elsewhere = testPlan({ contractTests: [t("AT2", undefined, { cwd: "apps/api" })], selected: [] }).entries[0];
  assert.deepEqual(ms(H, plan, [ok(H, a), ok(H, elsewhere)]), blocked([], ["AT2"]));
  assert.deepEqual(ms(H, plan, [ok(H, a), ok(H, { ...b, timeoutSec: b.timeoutSec + 1 })]), blocked([], ["AT2"]));
  assert.deepEqual(ms(H, plan, [ok(H, a), ok(H, { ...b, requirementIds: ["FR-2"] })]), blocked([], ["AT2"]));
  assert.deepEqual(ms(H, plan, [ok(H, { ...a, module: "F2" }), ok(H, b)]), blocked([], ["AT1"]));
  assert.deepEqual(ms(H, plan, [ok(H, a), ok(H, { ...b, command: ["node", "-e", "0"] })]), blocked([], ["AT2"]), "a run of another command");
  assert.deepEqual(ms(H, plan, [ok(H, a), { ...ok(H, b), cwd: "apps/api" }]), blocked([], ["AT2"]), "an edited row never matches");
  // Pre-review (lone surrogates): U+D800 and U+FFFD are different arguments.
  const sur = testPlan({ contractTests: [t("AT1", "F1", { command: ["node", "�"] })], selected: [] });
  assert.deepEqual(ms(H, sur, [ok(H, { ...sur.entries[0], command: ["node", "\uD800"] })]), blocked([], ["AT1"]));
  // Codex PR343-r6/r8/r9, design note "A plan entry is only what testPlan can return": a row testPlan/evidenceFor could
  // never write (off-list or oversized command, sparse argv, oversized cwd, off-list module, bad requirement id, timeout
  // out of bounds, a flag that disagrees with the exit code, another provenance) never parses and blocks its test.
  const huge = "x".repeat(200_000);
  for (const alt of [{ command: ["true"] }, { command: new Array(64).fill(huge) }, { command: new Array(b.command.length) }, { cwd: "d".repeat(400_000) }, { module: "NOPE" },
    { timeoutSec: 0 }, { requirementIds: ["not a req"] }, { passed: true, exitCode: 1 }, { provenance: "agent_output" }]) {
    const row = { ...ok(H, b), ...alt };
    assert.equal(pe(row), null, Object.keys(alt)[0]);
    assert.deepEqual(ms(H, plan, [ok(H, a), ok(H, b), row]), blocked(["AT2"], []), Object.keys(alt)[0]);
  }
  assert.equal(code(() => ok(H, { ...b, command: ["true"] })), "bad_input", "evidence is never built for an off-list command");
  // A plan entry testPlan would never return is refused: an altered entry, a missing `module`, an extra key, a repeated id.
  for (const alt of [{ command: ["true"] }, { command: [] }, { cwd: "../x" }, { timeoutSec: 0 }, { timeoutSec: 99999 }, { id: "" }, { module: null, requirementIds: [] }, { module: undefined }, { extra: 1 }]) {
    assert.equal(code(() => ms(H, { entries: [a, { ...b, ...alt }], dropped: [] }, [ok(H, a), ok(H, b)])), "bad_input", J(alt));
    assert.equal(code(() => ev(H, { ...b, ...alt }, { exitCode: 0, timedOut: false })), "bad_input", J(alt));
  }
  assert.equal(code(() => ms(H, { entries: [a, b, b], dropped: [] }, [ok(H, a), ok(H, b)])), "bad_input");
  for (const p of [{ entries: [a, b] }, { entries: [a, b], dropped: [], extra: 1 }]) assert.equal(code(() => ms(H, p, [ok(H, a), ok(H, b)])), "bad_input", "a plan is exactly {entries, dropped}");
  assert.equal(code(() => ms(H, { entries: [a, b, { ...b, id: b.id.toLowerCase(), cwd: "apps" }], dropped: [] }, [ok(H, a), ok(H, b)])), "bad_input");
  for (const p of [null, [], { entries: {} }, { entries: Array(501).fill(a) }]) assert.equal(code(() => ms(H, p, [])), "bad_input", J(p)?.slice(0, 40));
  // Decision 6 over 5a (pre-review): a failing row on the head for a plan test blocks it whatever entry it declares,
  // and names are trimmed and matched ignoring case.
  for (const alt of [{ cwd: "x" }, { testId: "at2" }, { testId: "AT2 " }, { testId: "AT2" + " ".repeat(300) }, { commitSha: H.toUpperCase() }, { commitSha: `${H}\n` }, { commitSha: H + " ".repeat(300) }]) {
    assert.deepEqual(ms(H, plan, [ok(H, a), ok(H, b), { ...bad(H, b), ...alt }]), blocked(["AT2"], []), J(alt).slice(0, 40));
  }
  // A padded older commit is still another commit, and a malformed row for another head or another test has no effect.
  assert.deepEqual(ms(H, plan, [ok(H, a), ok(H, b), { ...bad(H, b), commitSha: OLD + " ".repeat(300) }]), { status: "green" });
  assert.deepEqual(ms(H, plan, [ok(H, a), ok(H, b), { commitSha: OLD, testId: 5 }, { ...ok(H, b), testId: "ZZ9", cwd: 7 }, { testId: "AT1", passed: false }]), { status: "green" });
  // A row that is not an object, or names its commit or test with a non-string on the head, is refused (what it names is unknown).
  for (const r of [null, 7, "row", [ok(H, a)], { ...bad(H, b), commitSha: 7 }, { ...bad(H, b), testId: ["AT2"] }]) assert.equal(code(() => ms(H, plan, [ok(H, a), ok(H, b), r])), "bad_input", J(r).slice(0, 40));
  for (const x of [{ entries: [a, b] }, null, "[", J({ rows: [] })]) assert.equal(code(() => moduleStatus(H, J(plan), x)), "bad_input");
  assert.equal(code(() => moduleStatus(H, plan, J([]))), "bad_input", "a plan object (not text) is refused");
  assert.equal(code(() => ms("HEAD", plan, [])), "bad_input");
  // Decision 5 ("Only head rows count", Codex PR343-r3): 10,500 history rows never stop a passing head from being green;
  // exactly 10,000 head rows are accepted and 10,001 refused.
  const big = testPlan({ contractTests: Array.from({ length: 500 }, (_, i) => t(`AT${i + 1}`)), selected: [] });
  const older = Array.from({ length: 21 }, (_, c) => String(c).padStart(40, "c"));
  const t0 = Date.now();
  assert.deepEqual(ms(H, big, [...older.flatMap((s) => big.entries.map((e) => bad(s, e))), ...big.entries.map((e) => ok(H, e))]), { status: "green" });
  assert.ok(Date.now() - t0 < 10_000, "a 500-entry plan with history is judged in one pass");
  assert.deepEqual(ms(H, plan, [...Array.from({ length: 9_999 }, () => ok(H, a)), ok(H, b)]), { status: "green" });
  assert.equal(code(() => ms(H, plan, Array.from({ length: 10_001 }, () => ok(H, a)))), "bad_input");
  // evidenceFor's own output always parses: an exit code beyond the safe-integer range is not an exit code.
  const hugeCode = pe(ev(H, a, { exitCode: 2 ** 60, timedOut: false }));
  assert.notEqual(hugeCode, null);
  assert.equal(hugeCode.exitCode, null);
  assert.equal(hugeCode.passed, false);
  const good = ev(H, a, { exitCode: 0, timedOut: false });
  for (const alt of [{ passed: true, exitCode: null }, { outputRef: "" }, { outputRef: "r".repeat(501) }, { outputRef: 7 }, { outputRef: "\u0000" }, { outputRef: "é" }]) assert.equal(pe({ ...good, ...alt }), null, J(alt).slice(0, 60));
  assert.notEqual(pe({ ...good, passed: false }), null, "a clean exit 0 with a timeout is a failing row evidenceFor can write");
  assert.equal(ev(H, a, { exitCode: 0, timedOut: false, outputRef: "r".repeat(501) }).outputRef, null);
  // Codex PR359-r1: input text must be canonical JSON, so a duplicate member, whitespace or an exit code written as a
  // number JSON.stringify would not write (1e-400 parses to 0) is refused, never folded into a passing row.
  const passText = J(ok(H, b));
  const dup = passText.replace('"passed":true', '"passed":false,"passed":true');
  assert.notEqual(dup, passText);
  assert.equal(parseEvidence(dup), null);
  assert.equal(code(() => moduleStatus(H, J(plan), `[${J(ok(H, a))},${dup}]`)), "bad_input");
  assert.equal(parseEvidence(passText.replace('"exitCode":0', '"exitCode":1e-400')), null);
  assert.equal(code(() => evidenceFor(H, J(b), '{"exitCode":1e-400,"timedOut":false}')), "bad_result");
  assert.equal(code(() => evidenceFor(H, J(b), '{"exitCode":0,"exitCode":1,"timedOut":false}')), "bad_result");
  assert.equal(code(() => moduleStatus(H, JSON.stringify(plan, null, 1), J([ok(H, a), ok(H, b)]))), "bad_input");
  assert.equal(code(() => moduleStatus(H, J(plan), JSON.stringify([ok(H, a), ok(H, b)], null, 1))), "bad_input");
  // Codex PR359-r1: `dropped` holds only what testPlan writes; a floor test or a kept id is never dropped.
  const withDrop = testPlan({ contractTests: [t("AT1", "F1"), t("AT2"), t("AT3", "SM-02")], selected: [] });
  assert.equal(withDrop.dropped.length, 1);
  assert.deepEqual(ms(H, withDrop, [ok(H, a), ok(H, b)]), { status: "green" });
  for (const d of [{ id: "AT9", reason: "unselected:F1" }, { id: "AT2", reason: "unselected:SM-02" }, { id: "AT9", reason: "dropped" }, { id: "AT9", reason: "unselected:SM-02", x: 1 }, { id: "", reason: "unselected:SM-02" }]) {
    assert.equal(code(() => ms(H, { entries: [a, b], dropped: [d] }, [ok(H, a), ok(H, b)])), "bad_input", J(d));
  }
  assert.equal(code(() => ms(H, { entries: [a, b], dropped: [{ id: "AT9", reason: "unselected:SM-02" }, { id: "at9", reason: "unselected:SM-03" }] }, [])), "bad_input");
  const keptSm = testPlan({ contractTests: [t("AT1", "SM-02")], selected: ["SM-02"] });
  assert.equal(code(() => ms(H, { entries: keptSm.entries, dropped: [{ id: "AT9", reason: "unselected:SM-02" }] }, [])), "bad_input", "a kept module is never dropped");
  // Pre-review: testPlan refuses a plan whose text is over the bound moduleStatus reads, so its output is always readable.
  const wideArgs = Array.from({ length: 100 }, (_, i) => t(`AT${i + 1}`, undefined, { command: ["node", ...Array(63).fill("a".repeat(400))] }));
  assert.equal(code(() => testPlan({ contractTests: wideArgs, selected: [] })), "bad_plan");
  // Codex PR359-r2/r3 (design note "Every input has a declared maximum"): a requirement id over 128 characters is refused
  // before its pattern is scanned, even on a test that would be dropped, so 500 tests sharing 20 ids of 100,000
  // characters cost almost nothing.
  const shared = Array.from({ length: 20 }, (_, i) => `R${i}-${"X".repeat(100_000)}`);
  const tShared = Date.now();
  assert.equal(code(() => testPlan({ contractTests: Array.from({ length: 500 }, (_, i) => t(`AT${i + 1}`, "SM-05", { requirementIds: shared })), selected: [] })), "bad_plan");
  assert.equal(code(() => testPlan({ contractTests: Array.from({ length: 500 }, (_, i) => t(`AT${i + 1}`, null, { requirementIds: shared })), selected: [] })), "bad_plan");
  assert.ok(Date.now() - tShared < 2000, "an oversized id is refused before it is scanned");
  const id128 = `R-${"X".repeat(126)}`;
  assert.equal(testPlan({ contractTests: [t("AT1", null, { requirementIds: [id128] })], selected: [] }).entries.length, 1);
  assert.equal(code(() => testPlan({ contractTests: [t("AT1", null, { requirementIds: [id128 + "X"] })], selected: [] })), "bad_plan");
  // Codex PR359-r3: the charge is exact, so six tests of 63 plain 1,000-letter arguments (under
  // 400,000 units) are a valid plan, and the largest plan validates 500 full tests in bounded time.
  const plain = Array.from({ length: 6 }, (_, i) => t(`AT${i + 1}`, undefined, { command: ["node", ...Array(63).fill("a".repeat(1000))] }));
  assert.equal(testPlan({ contractTests: plain, selected: [] }).entries.length, 6);
  const full = Array.from({ length: 500 }, (_, i) => t(`AT${i + 1}`, "SM-05", { requirementIds: Array.from({ length: 20 }, (_, j) => `R${j}-${"X".repeat(124)}`), command: ["node", ...Array(63).fill("a".repeat(1000))] }));
  const tFull = Date.now();
  assert.equal(testPlan({ contractTests: full, selected: [] }).dropped.length, 500);
  assert.ok(Date.now() - tFull < 2000, `500 full dropped tests took ${Date.now() - tFull} ms`);
  // Pre-review (v5): the charge is the plan's exact length, so a plan of exactly MAX_PLAN_TEXT units (dropped and kept
  // tests mixed) is accepted and one unit more is refused.
  const CAP = 2 * 2 ** 20;
  const base = [
    ...Array.from({ length: 466 }, (_, i) => t(`D${i + 1}`, "SM-05")),
    ...Array.from({ length: 32 }, (_, i) => t(`K${i + 1}`, undefined, { command: ["node", ...Array(63).fill("a".repeat(1000))] })),
  ];
  const baseLen = J(testPlan({ contractTests: base, selected: [] })).length;
  const pad = (n) => t("LAST", undefined, { command: ["node", ...Array.from({ length: Math.ceil(n / 1000) }, (_, i) => "a".repeat(Math.min(1000, n - 1000 * i)))] });
  const entryOf = (n) => { const x = pad(n); return { id: x.id, module: null, requirementIds: x.requirementIds, command: x.command, cwd: x.cwd, timeoutSec: TIMEOUT.defaultSec }; };
  let n = CAP - baseLen - J(entryOf(0)).length - 1;
  while (baseLen + 1 + J(entryOf(n)).length > CAP) n--;
  assert.equal(baseLen + 1 + J(entryOf(n)).length, CAP, "a padding length that lands exactly on the cap");
  const atCap = testPlan({ contractTests: [...base, pad(n)], selected: [] });
  assert.equal(J(atCap).length, CAP);
  assert.equal(code(() => testPlan({ contractTests: [...base, pad(n + 1)], selected: [] })), "bad_plan");
  // A cwd's quotes are charged at their escaped length (the charge is the record's own serialisation).
  const q = t("AT1", undefined, { cwd: `a${'"'.repeat(250)}` });
  const qp = testPlan({ contractTests: [q], selected: [] });
  assert.equal(qp.entries[0].cwd, q.cwd);
  assert.ok(J(qp).length > 500);
  // A test object with many extra keys is refused before any of them is read.
  const wide = t("AT1");
  for (let i = 0; i < 300_000; i++) wide[`k${i}`] = i;
  const tWide = Date.now();
  assert.equal(code(() => testPlan({ contractTests: [wide], selected: [] })), "bad_plan");
  assert.ok(Date.now() - tWide < 500, `refused in ${Date.now() - tWide} ms`);
  // Codex PR359-r2: an oversized passing head row is malformed in moduleStatus as in parseEvidence, and blocks its test.
  const bigRowEntry = { ...b, requirementIds: Array.from({ length: 20 }, (_, i) => `R${i}-${"Y".repeat(106_000)}`) };
  const bigRow = { ...ok(H, b), requirementIds: bigRowEntry.requirementIds };
  assert.ok(J(bigRow).length > 2 * 2 ** 20 + 4096);
  assert.equal(pe(bigRow), null);
  assert.deepEqual(ms(H, plan, [ok(H, a), ok(H, b), bigRow]), blocked(["AT2"], []));
  const fits = testPlan({ contractTests: wideArgs.slice(0, 12), selected: [] });
  assert.deepEqual(ms(H, fits, fits.entries.map((e) => ok(H, e))), { status: "green" });
  // Codex PR359-r1: a plan entry within the plan bound always yields a row that parses, and the largest plan has room
  // for two rows per entry in the evidence list.
  // The largest entry testPlan can return (every argv unit escaped to six) and a plan of such entries near the cap.
  const widest = (id) => t(id, null, { requirementIds: Array.from({ length: 20 }, (_, i) => `R${i}-${"X".repeat(124)}`), command: ["node", ...Array(63).fill("\u0001".repeat(1000))] });
  const near = testPlan({ contractTests: ["AT1", "AT2", "AT3", "AT4", "AT5"].map(widest), selected: [] });
  assert.ok(J(near).length > 1.75 * 2 ** 20 && J(near).length <= 2 * 2 ** 20, String(J(near).length));
  assert.equal(code(() => testPlan({ contractTests: ["AT1", "AT2", "AT3", "AT4", "AT5", "AT6"].map(widest), selected: [] })), "bad_plan");
  const nearRows = near.entries.map((e) => ok(H, e));
  for (const r of nearRows) assert.notEqual(pe(r), null, "evidenceFor's own output parses");
  assert.deepEqual(ms(H, near, [bad(H, near.entries[0]), ...nearRows]), blocked(["AT1"], []));
  assert.deepEqual(ms(H, near, [...nearRows, ...nearRows]), { status: "green" });
  // Requirement ids at the 128-character limit are judged as usual.
  const longReqs = Array.from({ length: 20 }, (_, i) => `REQ${i}-${"X".repeat(122)}`);
  const lp = testPlan({ contractTests: [t("AT1", null, { requirementIds: longReqs })], selected: [] });
  assert.deepEqual(ms(H, lp, [ok(H, lp.entries[0])]), { status: "green" });
  assert.deepEqual(ms(H, lp, []), blocked([], ["AT1"]));
});

test("AT3 (design notes, Codex PR286-r5, #357): only rows that parse are evidence; the work is bounded by the text", () => {
  const plan = testPlan({ contractTests: [t("AT1")], selected: [] });
  const [a] = plan.entries;
  const ok = ev(H, a, { exitCode: 0, timedOut: false });
  assert.deepEqual(Object.keys(ok).sort(), [...EVIDENCE_KEYS]);
  assert.deepEqual(pe(ok), ok);
  const { module, ...noModule } = ok;
  assert.equal(module, null);
  // r5: a row with `module` left out is not a row with `module: null`, and a malformed row is never dropped in favour of a passing one.
  assert.equal(pe(noModule), null);
  assert.deepEqual(ms(H, plan, [noModule]), { status: "blocked", reason: "tests-failing", failing: ["AT1"], missing: [] });
  assert.equal(ms(H, plan, [ok, noModule]).status, "blocked");
  for (const bad of [{ ...ok, extra: 1 }, { ...ok, timeoutSec: 1.5 }, { ...ok, exitCode: "0" }, { ...ok, passed: "true" }, { ...ok, command: ["pnpm", 1] },
    { ...ok, requirementIds: "FR-1" }, { ...ok, commitSha: "A".repeat(40) }, null, [], "row"]) assert.equal(pe(bad), null, J(bad)?.slice(0, 60));
  assert.equal(parseEvidence(J(ok).replace("{", '{"__proto__":{},')), null, "an own __proto__ key is an extra key");
  // Design note "Data crosses as text": each input is bounded by its length before it is parsed; past 16 Mi units it is refused unread.
  const over = "[" + "0,".repeat(8 * 2 ** 20) + "0]";
  const tb = Date.now();
  assert.equal(code(() => moduleStatus(H, J(plan), over)), "bad_input");
  assert.equal(code(() => moduleStatus(H, over, J([ok]))), "bad_input");
  assert.equal(parseEvidence(over), null);
  assert.ok(Date.now() - tb < 2000, "oversized text is refused by its length");
  // The worst shapes the old object API had to defend (wide rows, many padded or equal-length long names, long shared
  // requirement ids, deep nesting) and an object flood at the bound are linear in the text and finish in bounded time.
  const cases = [
    J([ok, ...Array.from({ length: 300 }, (_, i) => ({ ...ok, testId: `AT${i + 2}`, ...Object.fromEntries(Array.from({ length: 1_000 }, (_, k) => [`k${k}`, k])) }))]),
    J([ok, ...Array.from({ length: 700 }, (_, i) => ({ commitSha: "c".repeat(19_990) + String(i).padStart(8, "0") + "x " }))]),
    J([ok, ...Array.from({ length: 2_500 }, () => ({ ...ok, testId: "A".repeat(5_000) }))]),
    J([ok, ...Array.from({ length: 120 }, () => ({ ...ok, testId: "AT1 " + " ".repeat(100_000), exitCode: 1, passed: false }))]),
    "[" + J(ok) + "," + "[".repeat(1_000_000) + "]".repeat(1_000_000) + "]",
    // Pre-review (low): the worst ratio of parsed objects to characters, an object flood at the bound.
    "[" + J(ok) + ",{}" + ",{}".repeat(Math.floor((16 * 2 ** 20 - J(ok).length - 5) / 3)) + "]",
  ];
  for (const [i, text] of cases.entries()) {
    assert.ok(text.length <= 16 * 2 ** 20);
    const ts = Date.now();
    try { moduleStatus(H, J(plan), text); } catch (e) { assert.ok(e instanceof TesterError, `case ${i}: ${e}`); }
    assert.ok(Date.now() - ts < (i === cases.length - 1 ? 10_000 : 5_000), `case ${i} is linear in its text`);
  }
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
