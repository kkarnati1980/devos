// S5-c2-c3-a (docs/modules/S5.md, rules 19 and 24; AT4's text half): KK's notice, judged by M1.6's own check.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { SELECTABLE, OPT_IN } from "@devos/selector";
import { parseNotice } from "../dist/notify.js";
import { moduleNames, noSelectionNotice, waitingNotice, selectedNotice } from "../dist/selection-notice.js";

const names = moduleNames(readFileSync(new URL("../../../docs/standards/index.md", import.meta.url), "utf8"));
const P = { id: "11111111-2222-4333-8444-555555555555", name: "Shop" };
const ALL = [...SELECTABLE, ...OPT_IN];
const on = (module, reason = "The app takes payments.", over = {}) => ({ module, level: "lite", by: "spec", requirements: ["FR-1"], reason, ...over });
const off = (module) => ({ module, by: "spec", reason: "not needed" });
const split = (n, reason) => ({ selected: ALL.slice(0, n).map((m) => on(m, reason)), unselected: ALL.slice(n).map(off) });
const valid = (n) => { assert.deepEqual(parseNotice(n), n); return n; };

test("AT4: the notice names every chosen module with its reason and level, and what was left out, in plain words; nothing to approve", () => {
  for (const m of ALL) assert.ok(names.get(m), m);
  const n = valid(selectedNotice(P, { selected: [on("SM-12"), on("SM-17", "Customers upload photos.", { level: "full", by: "kk" })], unselected: [off("SM-05")] }, names));
  assert.equal(n.title, "Build rules chosen for Shop");
  assert.deepEqual(n.reasons, [`${names.get("SM-12")} (basic): The app takes payments.`, `${names.get("SM-17")} (full, your choice): Customers upload photos.`]);
  assert.match(n.body, /chose 2 of 3 groups/);
  assert.match(n.body, /There is nothing to approve\./);
  assert.ok(n.body.includes(`Left out: ${names.get("SM-05")}.`));
  assert.deepEqual([n.kind, n.projectId, n.approvalId], ["standard_selection", P.id, null]);
});

test("AT4: any number of modules fits, with the longest reasons, and each keeps its own line", () => {
  for (let count = 0; count <= ALL.length; count++) {
    const n = valid(selectedNotice(P, split(count, "😀".repeat(250)), names));
    const lines = count === 0 ? [] : n.reasons.flatMap((r) => r.split("\n"));
    assert.equal(lines.length, count);
    lines.forEach((l, i) => { assert.ok(l.startsWith(names.get(ALL[i])) && /😀…$/u.test(l) && l.isWellFormed(), l); });
  }
  assert.equal(selectedNotice(P, split(0), names).reasons.length, 1, "M1.6 wants a reason also when nothing was chosen");
});

test("rule 24: a text that M1.6 would refuse never stops the notice; its module is still told", () => {
  const key = `sk-${"a".repeat(30)}`;
  for (const count of [2, 21]) {
    const end = split(count);
    end.selected[0].reason = `The app uses ${key} to pay.`;
    end.selected[1].reason = "Users type a password:";
    const n = valid(selectedNotice(P, end, names));
    assert.ok(!JSON.stringify(n).includes("sk-aaa"));
    assert.ok(n.reasons[0].startsWith(`${names.get("SM-01")} (basic): the reason is in docs/standards/selection.md`));
  }
  // Two harmless lines that only together look like a secret.
  const joined = split(21);
  joined.selected[0].reason = "Users type a password:";
  assert.ok(valid(selectedNotice(P, joined, names)).reasons[0].includes("docs/standards/selection.md"));
  for (const name of [`x ${key}`, "\n\t", "a\nb", "n".repeat(500), "token: abcdefgh", "token: abcde", "secret=12345", "Password: admin"]) {
    valid(selectedNotice({ ...P, name }, split(3), names));
    valid(noSelectionNotice({ ...P, name }, "budget"));
  }
});

test("rule 15: no selection is told with its reason, and that the app is not built", () => {
  const b = valid(noSelectionNotice(P, "budget"));
  const r = valid(noSelectionNotice(P, "refused"));
  assert.notDeepEqual(b.reasons, r.reasons);
  assert.match(b.body, /will not start building/);
});

test("AT-c18: a notice says which lines of the requirements were left out of the repo's copy, at most ten", () => {
  const many = Array.from({ length: 12 }, (_, i) => 100_001 + i);
  const n = valid(selectedNotice(P, split(21, "r".repeat(400)), names, many));
  assert.ok(n.body.includes("(lines 100001, 100002, ") && n.body.includes("100010 and 2 more)"), n.body);
  assert.ok(valid(noSelectionNotice(P, "budget", [7])).body.includes("(line 7)"));
  assert.ok(!/password/.test(valid(selectedNotice(P, split(3), names)).body));
});

test("AT-c22: when KK asked for a new choice, the notice says that the earlier one stays in force", () => {
  const again = { ...P, again: true };
  for (const n of [noSelectionNotice(again, "budget"), noSelectionNotice(again, "refused"), waitingNotice(again)]) {
    assert.match(valid(n).body, /stays in force/);
    assert.doesNotMatch(n.body, /not start/);
  }
});
