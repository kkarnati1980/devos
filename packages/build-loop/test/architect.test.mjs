// M3.2-b (docs/modules/M3.2.md rules 12–14): the Architect side. AT11–AT13 are the Phase PS ATs (AT-PS1–3).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import {
  requireSelection, builderContext, contextAllowed, contextTelemetry, contractTests, BuildLoopError, STANDARD_FILES, CATALOGUE_LIMITS,
} from "../dist/index.js";

const code = (c) => (e) => e instanceof BuildLoopError && e.code === c;
// The real catalogue (S1), so a change to it that breaks this reader fails here.
const CATALOGUE = parse(readFileSync(fileURLToPath(new URL("../../../docs/standards/build-standard.yaml", import.meta.url)), "utf8"));
const app = (selection) => requireSelection({ kind: "app", selection });
const ids = (tests) => tests.map((t) => t.id);
const clone = (v) => JSON.parse(JSON.stringify(v));

test("AT11 an app build without a selection is refused; a DevOS build takes none", () => {
  for (const missing of [undefined, null]) {
    assert.throws(() => requireSelection({ kind: "app", selection: missing }), code("no_selection"), "no selection.md: refused before any contract or Builder run");
  }
  assert.throws(() => requireSelection({ kind: "app" }), code("no_selection"));
  try {
    requireSelection({ kind: "app" });
  } catch (e) {
    assert.ok(e.message.includes(STANDARD_FILES.selection), "the error names the file to write");
  }
  assert.equal(requireSelection({ kind: "devos" }), null, "DevOS follows ADR-0011");
  assert.throws(() => requireSelection({ kind: "devos", selection: [] }), code("bad_input"));
  for (const kind of [undefined, "App", "other", 1]) assert.throws(() => requireSelection({ kind, selection: [] }), code("bad_input"), String(kind));
  const empty = app([]);
  assert.deepEqual(empty.modules, [], "a selection of none is valid: the floor only");
  const sel = app([{ module: "SM-15", level: "full" }, { module: "SM-01", level: "lite" }]);
  assert.deepEqual(sel.modules, [{ module: "SM-01", level: "lite" }, { module: "SM-15", level: "full" }], "sorted by id");
  assert.ok(Object.isFrozen(sel) && Object.isFrozen(sel.modules[0]));
  for (const bad of [
    [{ module: "SM-19", level: "lite" }], [{ module: "sm-01", level: "lite" }], [{ module: "F1", level: "lite" }], [{ module: "SM-01", level: "Full" }],
    [{ module: "SM-01", level: "lite" }, { module: "SM-01", level: "full" }], [{ module: "SM-01" }], [null], {}, "SM-01",
    Array.from({ length: 22 }, () => ({ module: "SM-01", level: "lite" })),
  ]) {
    assert.throws(() => app(bad), code("bad_selection"), JSON.stringify(bad));
  }
  // Rule 10b: read through descriptors only; no caller code runs.
  const getter = [{ module: "SM-01", get level() { throw new Error("ran"); } }];
  assert.throws(() => app(getter), code("bad_selection"));
  assert.throws(() => app(new Proxy([], {})), code("bad_selection"));
  assert.throws(() => app([{ module: Symbol("x"), level: "lite" }]), code("bad_selection"));
  assert.throws(() => requireSelection(new Proxy({ kind: "app", selection: [] }, {})), code("bad_input"));
  assert.throws(() => requireSelection(null), code("bad_input"));
  for (const fn of [builderContext, contractTests.bind(null, CATALOGUE), (s) => contextAllowed(s, "x"), contextTelemetry]) {
    assert.throws(() => fn({ modules: [] }), code("bad_input"), "only a selection from requireSelection");
    assert.throws(() => fn(null), code("bad_input"));
  }
});

test("AT12 contract tests come only from the floor and the selected modules, at their level", () => {
  const floor = contractTests(CATALOGUE, app([]));
  assert.ok(floor.length > 0 && floor.every((t) => ["F1", "F2", "F3"].includes(t.module) && t.level === "floor"));
  assert.deepEqual([...new Set(floor.map((t) => t.module))], ["F1", "F2", "F3"]);
  // Exactly the floor and the selected levels, in order: nothing leaks in and nothing drops out (pre-review).
  const listed = (id, key) => { const m = CATALOGUE.modules.find((x) => x.id === id); return (key ? m[key].checks : m.checks).map((c) => c.id); };
  const floorIds = ["F1", "F2", "F3"].flatMap((id) => listed(id));
  assert.deepEqual(ids(floor), floorIds);
  assert.deepEqual(ids(contractTests(CATALOGUE, app([{ module: "SM-16", level: "full" }, { module: "SM-01", level: "lite" }, { module: "SM-C1", level: "full" }]))),
    [...floorIds, ...listed("SM-01", "lite"), ...listed("SM-16", "lite"), ...listed("SM-16", "full"), ...listed("SM-C1")]);
  // Phase PS §7: a contract for a project without SM-17 contains no upload tests.
  const noUploads = contractTests(CATALOGUE, app([{ module: "SM-15", level: "full" }, { module: "SM-16", level: "lite" }]));
  assert.ok(!noUploads.some((t) => t.module === "SM-17" || t.id.startsWith("SM-17-")), "no SM-17 test without SM-17");
  assert.ok(noUploads.some((t) => t.id === "SM-15-F1"), "full brings the full checks");
  assert.ok(!noUploads.some((t) => t.id.startsWith("SM-16-F")), "lite brings no full checks");
  const uploadsLite = contractTests(CATALOGUE, app([{ module: "SM-17", level: "lite" }]));
  assert.deepEqual(ids(uploadsLite.filter((t) => t.module === "SM-17")), ["SM-17-L1"]);
  const uploadsFull = contractTests(CATALOGUE, app([{ module: "SM-17", level: "full" }]));
  assert.deepEqual(ids(uploadsFull.filter((t) => t.module === "SM-17")), ["SM-17-L1", "SM-17-F1"], "lite then full");
  assert.deepEqual(uploadsFull.find((t) => t.id === "SM-17-F1").level, "full");
  const optIn = contractTests(CATALOGUE, app([{ module: "SM-C3", level: "lite" }]));
  assert.deepEqual(optIn.filter((t) => t.module === "SM-C3").map((t) => [t.id, t.level]), [["SM-C3-1", "opt_in"]], "an opt-in module has one list");
  assert.ok(Object.isFrozen(uploadsFull) && Object.isFrozen(uploadsFull[0]));
  // Every module in the catalogue is checked, whatever is selected.
  const broken = clone(CATALOGUE);
  broken.modules.find((m) => m.id === "SM-09").lite.checks[0].how = "manual";
  assert.throws(() => contractTests(broken, app([])), code("bad_catalogue"), "a broken unselected module still fails");
  const noFloor = clone(CATALOGUE);
  noFloor.modules = noFloor.modules.filter((m) => m.id !== "F2");
  assert.throws(() => contractTests(noFloor, app([])), code("bad_catalogue"));
  const noUnselected = clone(CATALOGUE);
  noUnselected.modules = noUnselected.modules.filter((m) => m.id !== "SM-09");
  assert.throws(() => contractTests(noUnselected, app([])), code("bad_catalogue"), "a catalogue missing an unselected module is refused (Codex PR443-r1)");
  const noModule = clone(CATALOGUE);
  noModule.modules = noModule.modules.filter((m) => m.id !== "SM-17");
  assert.throws(() => contractTests(noModule, app([{ module: "SM-17", level: "lite" }])), code("bad_catalogue"));
  for (const mutate of [
    (c) => { c.modules[0].kind = "selectable"; },
    (c) => { c.modules[0].checks[0].id = "F2-1"; },
    (c) => { c.modules[0].checks.push(clone(c.modules[0].checks[0])); },
    (c) => { c.modules[0].checks[0].check = ""; },
    (c) => { c.modules[0].checks[0].check = "x".repeat(CATALOGUE_LIMITS.check + 1); },
    (c) => { c.modules[0].checks[0].check = " ".repeat(CATALOGUE_LIMITS.check + 1); },
    (c) => { c.modules[0].checks[0].check = "   "; },
    (c) => { c.modules.push(clone(c.modules[0])); },
    (c) => { c.modules.find((m) => m.id === "SM-01").checks = []; },
    (c) => { c.modules.find((m) => m.id === "SM-C1").lite = { checks: [] }; },
    (c) => { c.modules[3].id = "SM-99"; },
    (c) => { c.modules[0].checks = []; },
    (c) => { c.modules.find((m) => m.id === "SM-01").full.checks = []; },
    (c) => { c.modules.find((m) => m.id === "SM-01").lite.checks[0].id = "SM-01-F9"; },
    (c) => { c.modules.find((m) => m.id === "SM-01").full.checks[0].id = "SM-01-L9"; },
    (c) => { c.modules[0].checks[0].id = "F1-L1"; },
    (c) => { c.modules[0].checks[0].id = "F1-1a"; },
    (c) => { c.modules[0].checks = Array.from({ length: CATALOGUE_LIMITS.checksPerList + 1 }, (_, i) => ({ id: `F1-${i + 100}`, how: "auto", check: "c" })); },
  ]) {
    const c = clone(CATALOGUE);
    mutate(c);
    assert.throws(() => contractTests(c, app([])), code("bad_catalogue"), mutate.toString());
  }
  for (const bad of [null, [], "yaml", { modules: {} }, new Proxy(clone(CATALOGUE), {})]) {
    assert.throws(() => contractTests(bad, app([])), code("bad_catalogue"));
  }
  const accessor = clone(CATALOGUE);
  Object.defineProperty(accessor.modules[0], "checks", { get() { throw new Error("ran"); }, enumerable: true });
  assert.throws(() => contractTests(accessor, app([])), code("bad_catalogue"), "rule 10b: no caller code runs");
});

test("AT13 the Builder's standards context is the index, the selection, the floor and the selected modules only", () => {
  const sel = app([{ module: "SM-15", level: "full" }, { module: "SM-01", level: "lite" }]);
  const files = builderContext(sel);
  assert.deepEqual(files, [
    "docs/standards/index.md", "docs/standards/selection.md",
    "docs/standards/modules/F1.md", "docs/standards/modules/F2.md", "docs/standards/modules/F3.md",
    "docs/standards/modules/SM-01.md", "docs/standards/modules/SM-15.md",
  ]);
  assert.ok(Object.isFrozen(files));
  // Every listed file but the per-app selection exists in this repo's standards layout (S1).
  for (const f of files.filter((x) => x !== STANDARD_FILES.selection)) assert.ok(readFileSync(fileURLToPath(new URL(`../../../${f}`, import.meta.url))).length > 0, f);
  // Telemetry shows exactly the selected module files (Phase PS §7, M3.2 amendment AT).
  const t = contextTelemetry(sel);
  assert.deepEqual(t, { tag: "builder_context", modules: ["F1", "F2", "F3", "SM-01", "SM-15"], files: [...files] });
  assert.ok(Object.isFrozen(t) && Object.isFrozen(t.files));
  assert.ok(!t.files.includes("docs/standards/modules/SM-17.md"), "an unselected module's text is not loaded");
  assert.equal(contextAllowed(sel, "docs/standards/modules/SM-15.md"), true);
  for (const p of ["docs/standards", "docs/standards/modules", "docs/standards/modules/SM-17.md", "docs/standards/build-standard.yaml", "docs/Standards/modules/SM-17.md", "DOCS/STANDARDS/index.md"]) {
    assert.equal(contextAllowed(sel, p), false, p);
  }
  assert.equal(contextAllowed(sel, "src/app.ts"), true, "code outside docs/standards is not this rule's business");
  for (const p of ["../docs/standards/modules/SM-17.md", "/docs/standards/index.md", "docs\\standards\\x.md", null, Symbol("p"), { toString() { throw new Error("ran"); } }]) {
    assert.equal(contextAllowed(sel, p), false, "an unsafe path is never allowed");
  }
  assert.deepEqual(builderContext(app([])).length, 5, "a selection of none: index, selection and the floor");
});
