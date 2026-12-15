// M3.4-c3-b-1: what binds a review, with DevOS's real catalogue and guidelines.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { reviewGuidelinesSection } from "@devos/review";
const { bindingSelection, reviewPrompt } = await import("../dist/index.js");

const repo = new URL("../../../", import.meta.url);
const YAML = createRequire(new URL("package.json", repo))("yaml");
const read = (f) => readFileSync(new URL(f, repo), "utf8");
/** A stand-in for S5's reader: `SM-02 lite, SM-03 full`. */
const parseSelection = (t) => (t === "" ? [] : t.split(", ").map((r) => { const [module, level] = r.split(" "); if (!level) throw new Error("bad"); return { module, level }; }));
const rules = { catalogue: YAML.parse(read("docs/standards/build-standard.yaml")), guidelines: reviewGuidelinesSection(read("rules.md")), parseSelection };
const commit = (selection, over = {}) => ({ head: "a".repeat(40), contractPath: "docs/modules/M1.md", contract: "# M1", diff: "+x", selection, ...over });
const why = (code) => (e) => e.name === "NotStarted" && e.why === code;

test("the head can add a module or raise its level, and never drop or lower one", () => {
  const of = (base, head) => bindingSelection(rules, { base, head }).map((s) => `${s.module} ${s.level}`).join(", ");
  assert.equal(of("SM-02 full, SM-03 lite", "SM-02 lite"), "SM-02 full, SM-03 lite");
  assert.equal(of("SM-02 lite", "SM-02 full, SM-07 lite"), "SM-02 full, SM-07 lite");
  assert.equal(of("SM-02 lite", null), "SM-02 lite");
  assert.equal(of(null, "SM-02 lite"), "SM-02 lite");
  assert.equal(of("", ""), "", "an empty selection is a selection");
  assert.throws(() => of(null, null), why("selection_missing"));
  assert.throws(() => of("SM-02 lite", "garbage"), why("selection_unreadable"));
  assert.throws(() => of("garbage", "SM-02 lite"), why("selection_unreadable"));
});

test("the prompt holds the bound modules' rules, DevOS's guidelines, the contract and the diff", () => {
  const { prompt, rulePack } = reviewPrompt(rules, commit({ base: "SM-02 lite", head: "SM-03 full" }, { contract: "# the contract", diff: "+the diff" }));
  assert.deepEqual([...rulePack.selected], ["SM-02", "SM-03"]);
  for (const s of ["SM-02-L2", "SM-03-L2", rules.guidelines, "# the contract", "+the diff"]) assert.ok(prompt.includes(s), s.slice(0, 30));
  assert.ok(!prompt.includes("REVIEW DATA settled"));
  const settled = [{ finding: "F1", severity: "high", file: "a.ts", line: 1, evidence: "e", consequence: "c", reason: "the contract allows it" }];
  assert.match(reviewPrompt(rules, commit({ base: "SM-02 lite", head: null }), settled).prompt, /"dismissed_because": "the contract allows it"/);
});

test("an input the prompt builder refuses starts nothing", () => {
  const s = { base: "SM-02 lite", head: null };
  assert.throws(() => reviewPrompt(rules, commit(s, { contract: " " })), why("prompt_refused"));
  assert.throws(() => reviewPrompt({ ...rules, catalogue: {} }, commit(s)), why("prompt_refused"));
  assert.throws(() => reviewPrompt(rules, commit({ base: "SM-99 lite", head: null })), why("prompt_refused"));
});
