// S5-c3-c (docs/modules/S5.md, rule 29; AT5, AT-c27): a pull request's signals, with the real detector, catalogue and
// provisioning package over the fake GitHub. The row it moves is tested in test-db/selection-rows.test.mjs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parse } from "yaml";
import * as provision from "@devos/provision";
import * as selector from "@devos/selector";
import { apply } from "../../../scripts/template/apply.mjs";
import { fakeProviders } from "../../../packages/provision/test/fakes.mjs";
import { parseNotice } from "../dist/notify.js";
import { SelectionDetector } from "../dist/selection-detect.js";
import { moduleNames } from "../dist/selection-notice.js";
import { selectionFiles } from "../dist/selection-runtime.js";

const ROOT = new URL("../../../", import.meta.url);
const P = { id: "11111111-2222-4333-8444-555555555555", slug: "acme", name: "Acme" };
const FILE = "docs/standards/selection.md";
const SHA = "b".repeat(40);
const core = provision.coreTemplateFiles(apply, { devosSha: "0".repeat(40) });
const signals = selector.readSignals(parse(readFileSync(new URL("docs/standards/build-standard.yaml", ROOT), "utf8")));
const names = moduleNames(readFileSync(new URL("docs/standards/index.md", ROOT), "utf8"));
const all = [...selector.SELECTABLE, ...selector.OPT_IN];
const none = (by = {}) => selector.checkSelection({ catalogue: "1.0.0", requirements: "c".repeat(64), selected: [], unselected: all.map((module) => ({ module, by: by[module] ?? "spec", reason: "Not needed." })), autoAdded: [] });
const UPLOAD = { sha: SHA, files: [{ path: "app/api/upload/route.ts", added: ['import busboy from "busboy";'] }] };
const PLAIN = { sha: SHA, files: [{ path: "app/title.ts", added: ["export const title = 'Shop';"] }] };

async function setup(selection = none()) {
  const s = { notices: [], logs: [], moved: [], outcome: "allow", live: true, fail: 0, stored: [], t: 1_000_000, fake: fakeProviders(), store: new provision.MemoryStore() };
  const gh = new provision.GitHubClient({ token: async () => "ghp_TESTONLY_not_a_real_token_0123456789", fetchImpl: s.fake.fetchImpl, sleep: async () => {} });
  await provision.runProvision(P.id, [provision.githubRepoStep(gh, P, "kkarnati1980"), provision.githubCoreStep(gh, P, "kkarnati1980", core, "v1", async () => {})], { store: s.store, authorize: provision.allowAll });
  s.put = (text) => provision.commitProjectFiles(new provision.CoreRepo(gh.http, "kkarnati1980", "devos-acme"), { [FILE]: text }, "x", async () => {});
  const { commit } = await s.put(selector.renderSelection(selection));
  s.files = selectionFiles(provision, selector, gh.http, "kkarnati1980", provision.redactRequirements);
  s.main = () => s.fake.gitOf("kkarnati1980/devos-acme").main;
  s.read = async () => selector.parseSelection(await s.files.fileAt(s.files.repo("acme"), s.main()));
  s.d = new SelectionDetector({
    files: s.files, mod: provision, selector, signals, store: s.store, names, log: (e) => s.logs.push(e.msg),
    rows: { source: async () => (s.live ? { last: commit, open: false, kk: [] } : null), isArchived: async () => false, moved: async (id, c) => { s.moved.push([id, c]); return true; } },
    policy: { decide: async () => ({ enforcedOutcome: s.outcome }) },
    // M1.6 stores before it delivers: `storeThenFail` is a notice that was stored although its call failed.
    notify: async (n) => { if (s.storeThenFail) { s.storeThenFail = false; s.stored.push(n); throw new Error("lost"); } if (s.fail-- > 0) throw new Error("down"); const v = parseNotice(n); assert.equal(typeof v, "object", String(v)); s.notices.push(v); s.stored.push(n); },
    held: async (n) => s.stored.includes(n),
    now: () => s.t, random: () => 0,
  });
  return s;
}

test("AT5: a seeded upload route adds SM-17 at Lite in the committed file, and KK is told; the same pull request adds nothing again", async () => {
  const s = await setup();
  const added = await s.d.checked(P, UPLOAD);
  assert.ok(added.includes("SM-17"), added.join());
  const file = await s.read();
  const row = file.selected.find((r) => r.module === "SM-17");
  assert.deepEqual([row.level, row.by], ["lite", "auto"]);
  assert.deepEqual(file.autoAdded.filter((r) => r.module === "SM-17").map((r) => [r.file, r.sha]), [["app/api/upload/route.ts", SHA]]);
  assert.deepEqual(s.moved, [[P.id, s.main()]]);
  assert.deepEqual([s.notices.length, s.notices[0].kind, s.notices[0].approvalId, s.notices[0].reasons.length], [1, "standard_selection", null, added.length]);
  assert.ok(s.notices[0].reasons.some((r) => r.startsWith(names.get("SM-17")) && r.includes("app/api/upload/route.ts")));
  const main = s.main();
  assert.deepEqual(await s.d.checked(P, UPLOAD), []);
  assert.deepEqual([s.main(), s.notices.length], [main, 1]);
});

test("AT-c27: a pull request without a signal changes nothing; a group KK left out stays out, and he is told once", async () => {
  const s = await setup();
  const main = s.main();
  assert.deepEqual(await s.d.checked(P, PLAIN), []);
  assert.deepEqual([s.main(), s.notices], [main, []]);
  const kk = await setup(none(Object.fromEntries(all.map((m) => [m, "kk"]))));
  const before = kk.main();
  for (let i = 0; i < 2; i++) assert.deepEqual(await kk.d.checked(P, UPLOAD), []);
  assert.deepEqual([kk.main(), kk.notices.length], [before, 1]);
  assert.match(kk.notices[0].body, /Your choice stands/);
});

test("AT-c27: what cannot be checked or committed is an error and tells nobody; a notice that was not taken is sent again", async () => {
  const s = await setup();
  const main = s.main();
  s.outcome = "deny";
  await assert.rejects(s.d.checked(P, UPLOAD), /selection-commit-refused/);
  s.outcome = "allow";
  s.live = false;
  await assert.rejects(s.d.checked(P, UPLOAD), /selection-not-in-force/);
  s.live = true;
  await assert.rejects(s.d.checked(P, { ...UPLOAD, sha: "main" }), /40-hex/);
  assert.deepEqual([s.main(), s.notices], [main, []]);
  s.fail = 1;
  assert.ok((await s.d.checked(P, UPLOAD)).length > 0);
  assert.equal(s.notices.length, 0);
  // Once per call at most, and only after its wait (ADR-0011 §9): not in the same call, nor before 5 minutes.
  await s.d.checked(P, PLAIN);
  assert.equal(s.notices.length, 0);
  s.t += 5 * 60_000;
  await s.d.checked(P, PLAIN);
  assert.equal(s.notices.length, 1);
});

test("AT-c27: a notice that M1.6 stored although its call failed is never sent again; a failing one waits longer each time", async () => {
  const s = await setup();
  s.storeThenFail = true;
  assert.ok((await s.d.checked(P, UPLOAD)).length > 0);
  s.t += 60 * 60_000;
  await s.d.checked(P, PLAIN);
  assert.deepEqual([s.notices.length, s.stored.length], [0, 1]);
  const t = await setup();
  t.fail = 2;
  await t.d.checked(P, UPLOAD);
  t.t += 5 * 60_000;
  await t.d.checked(P, PLAIN);
  t.t += 5 * 60_000;
  await t.d.checked(P, PLAIN);
  assert.equal(t.notices.length, 0);
  t.t += 5 * 60_000;
  await t.d.checked(P, PLAIN);
  assert.equal(t.notices.length, 1);
});

test("AT-c27 (F1, rule 26): a project name or a file name that the redaction changes is left out of KK's notice", async () => {
  const s = await setup();
  const key = ["sk", "live", "0123456789abcdefghijklmnopqrstuvwxyzAB"].join("_");
  const path = `app/api/${key}/route.ts`;
  await s.d.checked({ ...P, name: `Shop ${key}` }, { sha: SHA, files: [{ path, added: ['import busboy from "busboy";'] }] });
  assert.equal(s.notices.length, 1);
  const text = JSON.stringify(s.notices[0]);
  assert.ok(!text.includes(key), text);
  assert.ok(text.includes("your project") && text.includes("withheld"), text);
  // Nor in the committed file (Codex PR576-r1): the row keeps a fixed placeholder.
  const committed = await s.files.fileAt(s.files.repo("acme"), s.main());
  assert.ok(!committed.includes(key) && committed.includes("file-name-withheld"));
});

test("AT-c27 (Codex PR576-r1): a journal record that failed is made at the head's next check; notices about other heads differ in their body", async () => {
  const s = await setup();
  const moved = s.d.d.rows.moved;
  s.d.d.rows.moved = async () => { s.d.d.rows.moved = moved; throw new Error("db"); };
  await s.d.checked(P, UPLOAD);
  assert.deepEqual([s.moved, s.notices.length], [[], 1]);
  await s.d.checked(P, UPLOAD);
  assert.deepEqual([s.moved, s.notices.length], [[[P.id, s.main()]], 1]);
  // Codex PR580-r1 (low): the same groups added at two different heads, so only the commit can tell the bodies apart.
  const t = await setup();
  const u = await setup();
  await t.d.checked(P, UPLOAD);
  await u.d.checked(P, { ...UPLOAD, sha: "d".repeat(40) });
  t.notices.push(...u.notices);
  assert.equal(t.notices.length, 2);
  assert.deepEqual(t.notices[1].reasons.map((r) => r.split(" ")[0]), t.notices[0].reasons.map((r) => r.split(" ")[0]));
  assert.notEqual(t.notices[1].body, t.notices[0].body);
});

test("AT-c27 (Codex PR576-r1): a project paused or archived while the file uploads gets no commit", async () => {
  for (const what of ["paused", "archived"]) {
    const s = await setup();
    const main = s.main();
    const source = s.d.d.rows.source;
    let calls = 0;
    // Live when the hook starts; paused or archived by the time `main` would move.
    s.d.d.rows.source = async (...a) => (++calls > 1 && what === "paused" ? null : source(...a));
    if (what === "archived") { let n = 0; s.d.d.rows.isArchived = async () => ++n > 1; }
    await assert.rejects(s.d.checked(P, UPLOAD), /selection-project-not-live/);
    assert.deepEqual([s.main(), s.notices], [main, []]);
  }
});

test("AT-c27: a commit whose reply was lost is told at the next try, and becomes the last one", async () => {
  const s = await setup();
  const real = s.d.d.mod.commitProjectFiles;
  s.d.d.mod = { redactRequirements: provision.redactRequirements, commitProjectFiles: async (...a) => { await real(...a); s.d.d.mod = provision; throw new Error("network"); } };
  await assert.rejects(s.d.checked(P, UPLOAD), /network/);
  assert.deepEqual([s.notices, s.moved], [[], []]);
  assert.deepEqual(await s.d.checked(P, UPLOAD), []);
  assert.equal(s.notices.length, 1);
  assert.ok(s.notices[0].reasons.some((r) => r.startsWith(names.get("SM-17"))));
  assert.deepEqual(s.moved, [[P.id, s.main()]]);
  await s.d.checked(P, UPLOAD);
  assert.equal(s.notices.length, 1);
});

test("AT-c27: a selection that changed while this one was being committed is not overwritten", async () => {
  const s = await setup();
  const held = s.store.assertLockHeld.bind(s.store);
  const other = selector.renderSelection(selector.autoAdd(none(), [{ module: "SM-10", signal: "x", file: "a.ts", sha: SHA, dropped: false }]).selection);
  s.store.assertLockHeld = async (id) => { await held(id); s.store.assertLockHeld = held; await s.put(other); };
  await assert.rejects(s.d.checked(P, UPLOAD), /selection-changed/);
  assert.deepEqual((await s.read()).selected.map((r) => r.module), ["SM-10"]);
  const added = await s.d.checked(P, UPLOAD);
  assert.deepEqual((await s.read()).selected.map((r) => r.module).sort(), ["SM-10", ...added].sort());
});

test("AT-c27: however many groups a pull request shows, the notice keeps M1.6's limits", async () => {
  const s = await setup();
  const hits = selector.SELECTABLE.map((module) => ({ module, signal: "s".repeat(300), file: "f".repeat(200), sha: SHA, dropped: false }));
  const { autoAddedNotice, droppedSignalNotice } = await import("../dist/selection-notice.js");
  for (const make of [autoAddedNotice, droppedSignalNotice]) for (const n of [1, 10, 18]) assert.equal(typeof parseNotice(make(P, hits.slice(0, n), names)), "object");
  assert.ok(s);
});

test("AT-c27 (F1, Codex PR576-r2): a file name is redacted from the raw path, before it becomes a cell; a clean file that shows the same group is named instead", async () => {
  const s = await setup();
  const secret = "Zq7x9Kp2";
  const bad = `app/password=${secret}/route.ts`;
  const line = 'import busboy from "busboy";';
  await s.d.checked(P, { sha: SHA, files: [{ path: bad, added: [line] }] });
  const committed = await s.files.fileAt(s.files.repo("acme"), s.main());
  assert.ok(!committed.includes(secret) && committed.includes("file-name-withheld"), committed);
  assert.ok(!JSON.stringify(s.notices).includes(secret));
  const t = await setup();
  await t.d.checked(P, { sha: SHA, files: [{ path: bad, added: [line] }, { path: "app/api/upload/route.ts", added: [line] }] });
  const file = await t.read();
  assert.deepEqual(file.autoAdded.filter((r) => r.module === "SM-17").map((r) => r.file), ["app/api/upload/route.ts"]);
  assert.ok(!JSON.stringify(t.notices).includes(secret));
});

test("AT-c27 (Codex PR576-r2): a head is journalled only when a row took its commit; a row that took none is asked again at the next check", async () => {
  const s = await setup();
  const moved = s.d.d.rows.moved;
  s.d.d.rows.moved = async () => { s.d.d.rows.moved = moved; return false; };
  await s.d.checked(P, UPLOAD);
  assert.deepEqual([s.moved, s.notices.length], [[], 1]);
  assert.ok(s.logs.includes("selection-journal-deferred"));
  await s.d.checked(P, UPLOAD);
  assert.deepEqual([s.moved, s.notices.length], [[[P.id, s.main()]], 1]);
  await s.d.checked(P, UPLOAD);
  assert.equal(s.moved.length, 1);
});

test("AT-c27 (Codex PR576-r3): a lost reply is journalled only at the commit whose file was read; a file broken just after the read is not the last one", async () => {
  const s = await setup();
  const real = s.d.d.mod.commitProjectFiles;
  s.d.d.mod = { redactRequirements: provision.redactRequirements, commitProjectFiles: async (...a) => { await real(...a); s.d.d.mod = provision; throw new Error("network"); } };
  await assert.rejects(s.d.checked(P, UPLOAD), /network/);
  const landed = s.main();
  // Someone breaks the file on main right after the hook read it: the head the recovery then reads holds that broken file.
  const repo = s.files.repo;
  s.files.repo = (slug) => {
    const r = repo(slug);
    const head = r.mainHead.bind(r);
    let reads = 0;
    r.mainHead = async () => { if (++reads === 1) { s.files.repo = repo; await s.put("broken\n"); } return head(); };
    return r;
  };
  await s.d.checked(P, UPLOAD);
  assert.notEqual(s.main(), landed, "main moved to the broken file");
  assert.ok(!s.moved.some(([, c]) => c === s.main()), "the broken commit is never the journal's last");
  assert.deepEqual(s.moved, []);
});

test("AT-c27 (pre-review): a hook that lost its lock after the ref moved records nothing; the record follows at the next check", async () => {
  const s = await setup();
  const real = s.d.d.mod.commitProjectFiles;
  const held = s.store.assertLockHeld.bind(s.store);
  s.d.d.mod = { redactRequirements: provision.redactRequirements, commitProjectFiles: async (...a) => { const out = await real(...a); s.store.assertLockHeld = async () => { s.store.assertLockHeld = held; throw new Error("provision_lock_lost"); }; return out; } };
  await s.d.checked(P, UPLOAD);
  assert.deepEqual(s.moved, []);
  assert.ok(s.logs.includes("selection-journal-failed"), s.logs.join());
  s.d.d.mod = provision;
  await s.d.checked(P, UPLOAD);
  assert.deepEqual(s.moved, [[P.id, s.main()]]);
});

test("AT-c27 (F1, Codex PR580-r1): a requirement id on main that the redaction changes stops the commit; no notice names it", async () => {
  const s = await setup();
  const id = ["AKIA", "ABCDEFGHIJKLMNOP"].join("");
  assert.ok(provision.redactRequirements(id).lines.length > 0, "the redaction flags the id");
  const edited = selector.checkSelection({ ...none(), selected: [{ module: "SM-10", level: "lite", by: "spec", requirements: [id], reason: "Needed." }], unselected: none().unselected.filter((r) => r.module !== "SM-10") });
  await s.put(selector.renderSelection(edited));
  const main = s.main();
  await assert.rejects(s.d.checked(P, UPLOAD), (e) => e.message === "selection-requirement-withheld");
  assert.deepEqual([s.main(), s.notices, s.moved], [main, [], []]);
  assert.ok(!JSON.stringify(s.logs).includes(id));
});

test("AT-c27 (F3, Codex PR580-r1): an oversized change is refused before any path is redacted", async () => {
  const s = await setup();
  let redacted = 0;
  s.d.d.mod = { ...provision, redactRequirements: (t) => { redacted++; return provision.redactRequirements(t); } };
  const files = Array.from({ length: selector.BOUNDS?.files ? selector.BOUNDS.files + 1 : 20_001 }, (_, i) => ({ path: `app/f${i}.ts`, added: [] }));
  const before = redacted;
  await assert.rejects(s.d.checked(P, { sha: SHA, files }), /more than 20000 files/);
  // The project name is read once at the start; no file path is.
  assert.ok(redacted - before <= 1, `redacted ${redacted - before} texts`);
});

test("AT-c27 (Codex PR580-r2): while KK's override is open, the hook commits nothing, so his commit on main is not undone", async () => {
  const s = await setup();
  const source = s.d.d.rows.source;
  const main = s.main();
  // A request with instructions, and a cap-only one (pre-review): `kk` is empty, but the request is open all the same.
  for (const kk of [[{ module: "SM-10", verdict: "add", reason: "KK wants it." }], []]) {
    s.d.d.rows.source = async (...a) => ({ ...(await source(...a)), open: true, kk });
    await assert.rejects(s.d.checked(P, UPLOAD), (e) => e.message === "selection-override-open");
    assert.deepEqual([s.main(), s.notices, s.moved], [main, [], []]);
  }
  s.d.d.rows.source = source;
  assert.ok((await s.d.checked(P, UPLOAD)).includes("SM-17"));
});

test("AT-c27 (Codex PR580-r3): a request KK opens while the file uploads stops the commit", async () => {
  const s = await setup();
  const source = s.d.d.rows.source;
  let calls = 0;
  s.d.d.rows.source = async (...a) => ({ ...(await source(...a)), open: ++calls > 1 });
  const main = s.main();
  await assert.rejects(s.d.checked(P, UPLOAD), (e) => e.message === "selection-override-open");
  assert.deepEqual([s.main(), s.notices, s.moved], [main, [], []]);
});
