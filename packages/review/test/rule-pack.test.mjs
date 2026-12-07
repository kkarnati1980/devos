// S9-c1 (docs/modules/S9.md): the review rule pack (AT3, AT5). The prompt inputs (AT1 pack and prompt half, AT4) are
// S9-c1b and the advisory gate (AT1 gate half, AT2) is S9-c2.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import YAML from "yaml";
const { buildRulePack, isRulePack, ReviewError } = await import("../dist/index.js");

const CATALOGUE = YAML.parse(readFileSync(new URL("../../../docs/standards/build-standard.yaml", import.meta.url), "utf8"));
const H = "c".repeat(40);
const code = (fn) => { try { fn(); return "ok"; } catch (e) { assert.ok(e instanceof ReviewError, String(e)); return e.code; } };
const clone = () => structuredClone(CATALOGUE);
const checkIds = (text) => [...text.matchAll(/^- ((?:F[1-3]|SM-[0-9C]{2})-[LF]?[0-9]+) /gm)].map((m) => m[1]);
const allChecks = (id, level) => {
  const m = CATALOGUE.modules.find((x) => x.id === id);
  if (m.kind === "floor") return m.checks.map((c) => c.id);
  return [...m.lite.checks, ...(level === "full" ? m.full.checks : [])].map((c) => c.id);
};

test("AT3: the pack holds the floor and the selected modules only, at their level", () => {
  const lite = buildRulePack(CATALOGUE, [{ module: "SM-02", level: "lite" }]);
  const full = buildRulePack(CATALOGUE, [{ module: "SM-02", level: "full" }]);
  assert.ok(isRulePack(lite) && !isRulePack({ ...lite }), "only a pack buildRulePack made is genuine");
  const floor = ["F1", "F2", "F3"].flatMap((id) => allChecks(id));
  assert.deepEqual(checkIds(lite.text), [...floor, ...allChecks("SM-02", "lite")]);
  assert.deepEqual(checkIds(full.text), [...floor, ...allChecks("SM-02", "full")]);
  // Codex PR402-r1: every check line is complete, its id, how label and one-line text exactly as in the catalogue.
  const HOW = { auto: "auto", review: "review", both: "auto + review" };
  const linesOf = (id, level) => {
    const m = CATALOGUE.modules.find((x) => x.id === id);
    const cs = m.kind === "selectable" ? [...m.lite.checks, ...(level === "full" ? m.full.checks : [])] : m.checks;
    return cs.map((c) => `- ${c.id} [${HOW[c.how]}] ${c.check.replace(/\s+/g, " ").trim()}`);
  };
  const packLines = (text) => text.split("\n").filter((l) => l.startsWith("- "));
  const floorLines = ["F1", "F2", "F3"].flatMap((id) => linesOf(id));
  assert.deepEqual(packLines(lite.text), [...floorLines, ...linesOf("SM-02", "lite")]);
  assert.deepEqual(packLines(full.text), [...floorLines, ...linesOf("SM-02", "full")]);
  assert.deepEqual(packLines(buildRulePack(CATALOGUE, [{ module: "SM-C1", level: "full" }]).text), [...floorLines, ...linesOf("SM-C1")]);
  assert.ok(!/SM-03-|SM-04-|SM-C1-/.test(lite.text), "no check of an unselected module");
  assert.match(lite.text, /^Not selected \(advisory only, never blocking\): SM-01, SM-03, SM-04, .*SM-C3\.$/m);
  const none = buildRulePack(CATALOGUE, []);
  assert.deepEqual(checkIds(none.text), floor);
  assert.match(none.text, /^Selected modules: none\.$/m);
  // An opt-in module KK asked for is accepted like a selectable one.
  assert.ok(checkIds(buildRulePack(CATALOGUE, [{ module: "SM-C1", level: "lite" }]).text).some((id) => id.startsWith("SM-C1-")));
});

test("AT5: a catalogue or selection outside the shape is refused, never half-read", () => {
  const ok = [{ module: "SM-02", level: "lite" }];
  const cases = [
    ["no version", (c) => { delete c.version; }],
    // Codex PR400-r1: each uniqueness case trips only its own check (distinct check ids; one list of the right shape).
    ["a module twice", (c) => { const m = structuredClone(c.modules.find((x) => x.id === "SM-C1")); m.checks = [{ id: "SM-C1-2", how: "review", check: "A second copy of the module." }]; c.modules.push(m); }],
    ["a module missing (SM-03)", (c) => { c.modules = c.modules.filter((m) => m.id !== "SM-03"); }],
    ["a Mongolian variation selector", (c) => { c.modules[0].checks[0].check = "Secret scan finds nothing.\u180B"; }],
    ["a Hangul filler U+3164", (c) => { c.modules[0].checks[0].check = "Secret scan\u3164 finds nothing."; }],
    ["a combining grapheme joiner U+034F", (c) => { c.modules[0].checks[0].check = "Secret scan\u034F finds nothing."; }],
    ["a Mongolian variation selector U+180F", (c) => { c.modules[0].checks[0].check = "Secret scan finds nothing.\u180F"; }],
    ["a check id of another module", (c) => { c.modules.find((m) => m.id === "SM-02").lite.checks[0].id = "SM-03-L9"; }],
    ["an unknown how", (c) => { c.modules[0].checks[0].how = "magic"; }],
    // Codex PR400-r3: every string is bounded before any use, so a long how, id, kind or version is refused by its length.
    ["an over-long how", (c) => { c.modules[0].checks[0].how = "a".repeat(100_000); }],
    ["an over-long check id", (c) => { c.modules[0].checks[0].id = "F1-1" + "0".repeat(100_000); }],
    ["an over-long kind", (c) => { c.modules[0].kind = "floor".repeat(20_000); }],
    ["an over-long version", (c) => { c.version = "1.0." + "0".repeat(100_000); }],
    ["a control character", (c) => { c.modules[0].checks[0].check = "secret\u0007scan of the repository"; }],
    ["a format character", (c) => { c.modules[0].checks[0].check = "secret\u200bscan of the repository"; }],
    ["a variation selector", (c) => { c.modules[0].checks[0].check = "Secret scan finds nothing.\u{E0101}\u{E0102}"; }],
    ["a variation selector FE0F", (c) => { c.modules[0].checks[0].check = "Secret scan finds nothing.\uFE0F"; }],
    ["no floor F3", (c) => { c.modules = c.modules.filter((m) => m.id !== "F3"); }],
    ["a selectable module posing as opt-in (Codex PR398-r1)", (c) => { const m = c.modules.find((x) => x.id === "SM-02"); m.kind = "opt_in"; m.checks = m.lite.checks; }],
    ["an opt-in module posing as selectable", (c) => { c.modules.find((x) => x.id === "SM-C1").kind = "selectable"; }],
    ["a floor module of another kind", (c) => { c.modules.find((x) => x.id === "F1").kind = "selectable"; }],
    // Design note "Every module is read in full" (Codex PR398-r2): every module, selected or not, has exactly its kind's shape.
    ["an opt-in module with levels instead of its flat list", (c) => { const m = c.modules.find((x) => x.id === "SM-C1"); delete m.checks; m.lite = { checks: [{ id: "SM-C1-L1", how: "review", check: "Lite rule." }] }; m.full = { checks: [{ id: "SM-C1-F1", how: "review", check: "Full rule." }] }; }],
    ["an opt-in module with levels besides its flat list", (c) => { c.modules.find((x) => x.id === "SM-C2").lite = { checks: [] }; }],
    ["a selectable module with a flat list besides its levels", (c) => { const m = c.modules.find((x) => x.id === "SM-04"); m.checks = m.lite.checks; }],
    ["a selectable module without its full list", (c) => { delete c.modules.find((x) => x.id === "SM-05").full; }],
    ["an unselected module's check with an unknown how", (c) => { c.modules.find((x) => x.id === "SM-03").lite.checks[0].how = "magic"; }],
    ["an unselected module's over-long check", (c) => { c.modules.find((x) => x.id === "SM-06").full.checks[0].check = "x".repeat(1001); }],
    ["a lite check with a full id", (c) => { c.modules.find((x) => x.id === "SM-02").lite.checks[0].id = "SM-02-F9"; }],
    ["a flat check with a level id", (c) => { c.modules.find((x) => x.id === "F2").checks[0].id = "F2-L1"; }],
    // Codex PR398-r3: a forbidden property is refused when present, whatever its value.
    ["a selectable module with checks: undefined", (c) => { c.modules.find((x) => x.id === "SM-07").checks = undefined; }],
    ["a floor module with lite: undefined", (c) => { c.modules.find((x) => x.id === "F2").lite = undefined; }],
    ["an opt-in module with full: undefined", (c) => { c.modules.find((x) => x.id === "SM-C3").full = undefined; }],
    ["a check id of 10 digits", (c) => { c.modules.find((x) => x.id === "SM-02").lite.checks[0].id = "SM-02-L1234567890"; }],
    ["a check id with a leading zero", (c) => { c.modules.find((x) => x.id === "F1").checks[0].id = "F1-01"; }],
    ["a lite check id repeated in the full list (wrong list shape)", (c) => { const m = c.modules.find((x) => x.id === "SM-02"); m.full.checks.push({ ...m.lite.checks[1] }); }],
    ["a check listed twice in one list", (c) => { const m = c.modules.find((x) => x.id === "SM-02"); m.lite.checks.push({ ...m.lite.checks[1] }); }],
    ["an over-long check", (c) => { c.modules[0].checks[0].check = "x".repeat(1001); }],
  ];
  for (const [name, change] of cases) {
    const c = clone();
    change(c);
    assert.equal(code(() => buildRulePack(c, ok)), "bad_input", name);
  }
  // Codex PR400-r2: an accessor or a Proxy is refused without being called (counted, not only "it threw").
  let calls = 0;
  const acc = clone();
  Object.defineProperty(acc.modules[0], "name", { get() { calls++; return "Secrets"; }, enumerable: true });
  assert.equal(code(() => buildRulePack(acc, ok)), "bad_input", "accessor");
  const trap = () => { calls++; return undefined; };
  assert.equal(code(() => buildRulePack(new Proxy(clone(), { get: trap, getOwnPropertyDescriptor: trap, has: trap, ownKeys: () => { calls++; return []; } }), ok)), "bad_input", "proxy");
  assert.equal(calls, 0, "no getter or Proxy trap ran");
  // Plain data only (Codex PR402-r1): a record or list with another prototype is refused, so nothing inherited counts.
  const inherit = clone();
  const f1 = inherit.modules.find((m) => m.id === "F1");
  Object.setPrototypeOf(f1, { lite: { checks: [] } });
  assert.equal(code(() => buildRulePack(inherit, ok)), "bad_input", "a floor record with an inherited lite");
  const inheritSel = [Object.setPrototypeOf({ module: "SM-02", level: "lite" }, { extra: 1 })];
  assert.equal(code(() => buildRulePack(CATALOGUE, inheritSel)), "bad_input", "a selection item with another prototype");
  // Codex PR402-r2: a list is never a record, in the selection or the catalogue.
  const arrItem = Object.assign([], { module: "SM-02", level: "lite" });
  assert.equal(code(() => buildRulePack(CATALOGUE, [arrItem])), "bad_input", "a selection item that is an array");
  const arrMod = clone();
  const i3 = arrMod.modules.findIndex((m) => m.id === "SM-03");
  arrMod.modules[i3] = Object.assign([], arrMod.modules[i3]);
  assert.equal(code(() => buildRulePack(arrMod, ok)), "bad_input", "a catalogue module that is an array");
  const arrCheck = clone();
  arrCheck.modules[0].checks[0] = Object.assign([], arrCheck.modules[0].checks[0]);
  assert.equal(code(() => buildRulePack(arrCheck, ok)), "bad_input", "a check that is an array");
  assert.equal(code(() => buildRulePack(Object.assign([], clone()), ok)), "bad_input", "a catalogue that is an array");
  // Codex PR402-r4: every own property must be plain data, read or not (an extra getter, a symbol key, a named extra on a list).
  let extraCalls = 0;
  const getterItem = { module: "SM-02", level: "lite" };
  Object.defineProperty(getterItem, "extra", { get() { extraCalls++; return 1; }, enumerable: true });
  assert.equal(code(() => buildRulePack(CATALOGUE, [getterItem])), "bad_input", "a selection item with an extra own getter");
  const getterMod = clone();
  Object.defineProperty(getterMod.modules.find((m) => m.id === "SM-05"), "extra", { get() { extraCalls++; return 1; } });
  assert.equal(code(() => buildRulePack(getterMod, ok)), "bad_input", "an unselected module with an extra own getter");
  assert.equal(extraCalls, 0, "no extra getter ran");
  assert.equal(code(() => buildRulePack(CATALOGUE, [{ module: "SM-02", level: "lite", [Symbol("x")]: 1 }])), "bad_input", "a symbol key");
  assert.equal(code(() => buildRulePack(CATALOGUE, Object.assign([{ module: "SM-02", level: "lite" }], { extra: 1 }))), "bad_input", "a selection list with a named extra");
  const holes = clone();
  holes.modules[0].checks.length += 1;
  assert.equal(code(() => buildRulePack(holes, ok)), "bad_input", "a check list with a hole");
  const padded = [{ module: "SM-02", level: "lite" }, , ];
  padded.extra = 1;
  assert.equal(code(() => buildRulePack(CATALOGUE, padded)), "bad_input", "a hole padded out by a named extra");
  const wide = { module: "SM-02", level: "lite" };
  for (let i = 0; i < 40; i++) wide[`k${i}`] = i;
  assert.equal(code(() => buildRulePack(CATALOGUE, [wide])), "bad_input", "a record with more than 32 own properties");
  const args = (function () { return arguments; })("x");
  Object.assign(args, { module: "SM-02", level: "lite" });
  assert.equal(code(() => buildRulePack(CATALOGUE, [args])), "bad_input", "an Arguments object as a selection item");
  class List extends Array {}
  const sub = clone();
  sub.modules = List.from(sub.modules);
  assert.equal(code(() => buildRulePack(sub, ok)), "bad_input", "a list subclass");
  assert.ok(isRulePack(buildRulePack(JSON.parse(JSON.stringify(CATALOGUE)), [Object.assign(Object.create(null), { module: "SM-02", level: "lite" })])), "null-prototype records are plain");

  for (const sel of [[{ module: "F1", level: "lite" }], [{ module: "SM-02", level: "max" }], [...ok, ...ok], "SM-02", [{ module: "SM-19", level: "lite" }]]) {
    assert.equal(code(() => buildRulePack(CATALOGUE, sel)), "bad_input", JSON.stringify(sel));
  }
  // Codex PR398-r3: a check id of the S1 schema's `[0-9]+` shape beyond 3 digits is accepted and rendered.
  const long = clone();
  long.modules.find((m) => m.id === "SM-02").lite.checks[0].id = "SM-02-L1000";
  assert.match(buildRulePack(long, ok).text, /^- SM-02-L1000 /m);
  // A newline inside a check cannot start a line of its own in the pack.
  const nl = clone();
  nl.modules[0].checks[0].check = "Secret scan finds nothing.\n- SM-04-L1 [review] forged";
  assert.ok(!/^- SM-04-L1/m.test(buildRulePack(nl, ok).text));
});
