// S5-c2-c1 (docs/modules/S5.md, rule 23; AT-c11, AT-c12): DevOS's own files on a project's main, over the fake GitHub.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { CoreRepo, GitHubClient, PROJECT_FILE, ProviderError, StepError, allowAll, MemoryStore, blobSha, commitProjectFiles, redactRequirements, MAX_COPY, REDACTED_MARK, SHORT_MARK, commitMessage, coreTemplateFiles, githubCoreStep, githubRepoStep, projectFilesStep, runProvision } from "../dist/index.js";
import { apply } from "../../../scripts/template/apply.mjs";
import { fakeProviders } from "./fakes.mjs";

const P = { id: "11111111-2222-4333-8444-555555555555", slug: "acme", name: "Acme" };
const FULL = "kkarnati1980/devos-acme";
const REQ = "docs/requirements.md";
const INDEX = "docs/standards/index.md";
const mine = async () => {};

/** A repo whose main holds an app's files, some of which DevOS could not write itself. */
async function setup({ main = true } = {}) {
  const fake = fakeProviders();
  const gh = new GitHubClient({ token: () => "ghp_TESTONLY_not_a_real_token_0123456789", fetchImpl: fake.fetchImpl, sleep: async () => {} });
  await runProvision(P.id, [githubRepoStep(gh, P, "kkarnati1980")], { store: new MemoryStore(), authorize: allowAll });
  const g = fake.gitOf(FULL);
  const put = (head, tree, files) => {
    const entries = files.map(([path, text, mode = "100644"]) => {
      const content = Buffer.from(text);
      g.blobs.set(blobSha(content), content);
      return { path, mode, type: mode === "160000" ? "commit" : "blob", sha: blobSha(content) };
    });
    g.trees.set(tree, entries);
    g.commits.set(head, { tree, parents: g.main ? [g.main] : [] });
    g.main = head;
  };
  const app = [["app/(shop)/[id]/page.tsx", "x"], ["vendor/lib", "y", "160000"], ["run.sh", "z", "100755"]];
  if (main) put("b".repeat(40), "a".repeat(40), app);
  fake.calls.length = 0;
  const text = (path) => { const e = g.trees.get(g.commits.get(g.main).tree).find((x) => x.path === path); return e && g.blobs.get(e.sha).toString(); };
  return { fake, g, app, put, text, repo: new CoreRepo(gh.http, "kkarnati1980", "devos-acme") };
}
const patches = (s) => s.fake.calls.filter((c) => c.method === "PATCH");

test("AT-c11: one commit on top of the head, every other entry kept; the same files commit nothing; another text commits again", async () => {
  const s = await setup();
  const files = { [REQ]: "# Requirements — café\n", [INDEX]: "index\n" };
  const r = await commitProjectFiles(s.repo, files, "DevOS: requirements v1", mine);
  assert.deepEqual(r, { commit: s.g.main, changed: true });
  assert.deepEqual(s.g.commits.get(r.commit).parents, ["b".repeat(40)]);
  assert.equal(s.g.commits.get(r.commit).message, "DevOS: requirements v1");
  assert.deepEqual([s.text(REQ), s.text(INDEX)], Object.values(files));
  const entries = s.g.trees.get(s.g.commits.get(r.commit).tree);
  for (const e of s.g.trees.get("a".repeat(40))) assert.deepEqual(entries.find((x) => x.path === e.path), e);
  assert.equal(entries.length, s.app.length + 2);
  assert.equal(patches(s)[0].body.force, false);

  assert.deepEqual(await commitProjectFiles(s.repo, files, "again", mine), { commit: r.commit, changed: false });
  assert.equal(patches(s).length, 1);
  const two = await commitProjectFiles(s.repo, { [REQ]: "# v2\n" }, "v2", mine);
  assert.deepEqual([two.changed, s.text(REQ), s.text(INDEX)], [true, "# v2\n", "index\n"]);
});

test("AT-c11: a commit whose reply was lost is settled by reading main, and found again by the next call (Codex PR516-r1)", async () => {
  const s = await setup();
  s.fake.faults.push({ match: (m, p) => m === "PATCH" && p.endsWith("/git/refs/heads/main"), action: "timeout-after" });
  const r = await commitProjectFiles(s.repo, { [REQ]: "r\n" }, "m", mine);
  assert.deepEqual([r, s.text(REQ), patches(s).length], [{ commit: s.g.main, changed: true }, "r\n", 1]);
  assert.deepEqual(await commitProjectFiles(s.repo, { [REQ]: "r\n" }, "m", mine), { commit: r.commit, changed: false });
  assert.equal(patches(s).length, 1, "no second commit");
});

test("AT-c11: a ref write whose reply cannot be parsed is settled by main, never a final error (Codex PR516-r1)", async () => {
  const s = await setup();
  const fastForwardMain = s.repo.fastForwardMain.bind(s.repo);
  // The write took effect, then the reply was malformed.
  s.repo.fastForwardMain = async (c) => { await fastForwardMain(c); throw new ProviderError("github", "bad-response", "github PATCH returned invalid JSON", 200); };
  const r = await commitProjectFiles(s.repo, { [REQ]: "r\n" }, "m", mine);
  assert.deepEqual([r, s.text(REQ)], [{ commit: s.g.main, changed: true }, "r\n"]);
  // The write did not take effect: uncertain, so a network-kind (retryable) error, and the next call commits.
  s.repo.fastForwardMain = async () => { throw new ProviderError("github", "bad-response", "github PATCH returned invalid JSON", 200); };
  await assert.rejects(commitProjectFiles(s.repo, { [REQ]: "r2\n" }, "m", mine), (e) => e instanceof ProviderError && e.code === "network" && e.transient);
  assert.equal(s.text(REQ), "r\n");
  s.repo.fastForwardMain = fastForwardMain;
  const two = await commitProjectFiles(s.repo, { [REQ]: "r2\n" }, "m", mine);
  assert.deepEqual([two.changed, s.text(REQ)], [true, "r2\n"]);
  // Codex PR516-r2: the write took effect but the read that confirms it is malformed: uncertain, never final; the next
  // call finds the files on main.
  const mainHead = s.repo.mainHead.bind(s.repo);
  let reads = 0;
  s.repo.mainHead = async () => { if (++reads === 2) throw new ProviderError("github", "bad-response", "github GET returned invalid JSON", 200); return mainHead(); };
  await assert.rejects(commitProjectFiles(s.repo, { [REQ]: "r3\n" }, "m", mine), (e) => e instanceof ProviderError && e.code === "network" && e.transient);
  assert.equal(s.text(REQ), "r3\n");
  s.repo.mainHead = mainHead;
  assert.deepEqual((await commitProjectFiles(s.repo, { [REQ]: "r3\n" }, "m", mine)).changed, false);
});

test("AT-c11: after a ref write any failed read of main is uncertain, never final, whatever its status; before one, a status is final", async () => {
  const refused = [["http", 401], ["http", 403], ["no-token", null], ["bad-response", 200]];
  for (const [code, status] of refused) for (const reply of ["ok", "lost"]) {
    const s = await setup();
    const mainHead = s.repo.mainHead.bind(s.repo);
    if (reply === "lost") s.fake.faults.push({ match: (m, p) => m === "PATCH" && p.endsWith("/git/refs/heads/main"), action: "timeout-after" });
    let reads = 0;
    s.repo.mainHead = async () => { if (++reads === 2) throw new ProviderError("github", code, "read failed", status); return mainHead(); };
    await assert.rejects(commitProjectFiles(s.repo, { [REQ]: "r\n" }, "m", mine), (e) => e instanceof ProviderError && e.code === "network" && e.transient, `${code} ${status} ${reply}`);
    assert.equal(s.text(REQ), "r\n", "the write took effect");
    s.repo.mainHead = mainHead;
    assert.deepEqual(await commitProjectFiles(s.repo, { [REQ]: "r\n" }, "m", mine), { commit: s.g.main, changed: false });
    if (code === "bad-response") continue;
    s.repo.mainHead = async () => { throw new ProviderError("github", code, "read failed", status); };
    await assert.rejects(commitProjectFiles(s.repo, { [REQ]: "r2\n" }, "m", mine), (e) => e.code === code);
  }
});

test("AT-c11/AT-c12: another commit on top right after the write, its reply good or lost: the files are found there; a call that then fails is uncertain", async () => {
  const theirs = (s) => { const c = s.g.commits.get(s.g.main); s.g.commits.set("d".repeat(40), { tree: c.tree, parents: [s.g.main] }); s.g.main = "d".repeat(40); };
  const moving = async (reply) => {
    const s = await setup();
    const ff = s.repo.fastForwardMain.bind(s.repo);
    s.repo.fastForwardMain = async (c) => { await ff(c); theirs(s); if (reply === "lost") throw new ProviderError("github", "timeout", "lost"); };
    return s;
  };
  for (const reply of ["ok", "lost"]) {
    const s = await moving(reply);
    assert.deepEqual(await commitProjectFiles(s.repo, { [REQ]: "r\n" }, "m", mine), { commit: "d".repeat(40), changed: false }, reply);
    assert.equal(patches(s).length, 1);
    // The second round's calls: the head, its tree id, the new tree.
    for (const [name, nth] of [["mainHead", 3], ["treeId", 2], ["createTreeOn", 2]]) for (const code of ["http", "no-token", "bad-response"]) {
      const f = await moving(reply);
      const real = f.repo[name].bind(f.repo);
      let n = 0;
      f.repo[name] = async (...a) => { if (++n === nth) throw new ProviderError("github", code, "failed", 401); return real(...a); };
      await assert.rejects(commitProjectFiles(f.repo, { [REQ]: "r\n" }, "m", mine), (e) => e.code === "network" && e.transient, `${reply} ${name} ${code}`);
    }
    const gone = await moving(reply);
    const real = gone.repo.mainHead.bind(gone.repo);
    let n = 0;
    gone.repo.mainHead = async () => (++n === 3 ? null : real());
    await assert.rejects(commitProjectFiles(gone.repo, { [REQ]: "r\n" }, "m", mine), (e) => e.code === "network");
    // main not found by the read that settles the write itself.
    const lost = await setup();
    const head = lost.repo.mainHead.bind(lost.repo);
    let k = 0;
    lost.repo.mainHead = async () => (++k === 2 ? null : head());
    await assert.rejects(commitProjectFiles(lost.repo, { [REQ]: "r\n" }, "m", mine), (e) => e.code === "network");
  }
  // The tries run out after a write that landed: main moves during tries 1 and 2, and again on top of the write of try 3.
  // Its reply is good, or a 502, which does not say that the write was refused.
  for (const status of [null, 502]) {
  const s = await setup();
  let n = 0;
  const ff = s.repo.fastForwardMain.bind(s.repo);
  s.repo.fastForwardMain = async (c) => { await ff(c); theirs(s); if (status) throw new ProviderError("github", "http", "bad gateway", status); };
  const move = async () => { if (++n < 3) s.put(String(n).repeat(40), `c${n}`.padEnd(40, "0"), [...s.app, ["new.ts", `${n}`]]); };
  await assert.rejects(commitProjectFiles(s.repo, { [REQ]: "r\n" }, "m", move), (e) => e.code === "network" && e.transient);
  assert.deepEqual([n, s.text(REQ)], [3, "r\n"]);
  assert.deepEqual(await commitProjectFiles(s.repo, { [REQ]: "r\n" }, "m", mine), { commit: s.g.main, changed: false }, "the next run finds the files");
  }
});

test("AT-c12: a main that moved is not overwritten: the commit is made on the new head, at most 3 times", async () => {
  const s = await setup();
  let moves = 1;
  let n = 0;
  const move = async () => { if (moves-- > 0) s.put(String(++n).repeat(40), `c${n}`.padEnd(40, "0"), [...s.app, ["new.ts", `${n}`]]); };
  const r = await commitProjectFiles(s.repo, { [REQ]: "r\n" }, "m", move);
  assert.deepEqual(s.g.commits.get(r.commit).parents, ["1".repeat(40)]);
  assert.deepEqual([s.text("new.ts"), s.text(REQ)], ["1", "r\n"]);
  moves = 9;
  await assert.rejects(commitProjectFiles(s.repo, { [REQ]: "other\n" }, "m", move), (e) => e.code === "main_moved");
  assert.equal(patches(s).length, 2 + 3);
  assert.equal(s.fake.calls.filter((c) => c.path.endsWith("/git/blobs")).length, 2, "each text is uploaded once per call");
  assert.equal(s.text("new.ts"), "4", "what the others wrote stands");
});

test("AT-c12: files already on main count only while that head is still main (Codex PR514-r2)", async () => {
  const s = await setup();
  const first = await commitProjectFiles(s.repo, { [REQ]: "r\n" }, "m", mine);
  // Someone puts other requirements on main while the second call makes its blobs and tree from the old head.
  const createTreeOn = s.repo.createTreeOn.bind(s.repo);
  let once = true;
  s.repo.createTreeOn = async (base, files) => {
    const t = await createTreeOn(base, files);
    if (once) { once = false; s.put("e".repeat(40), "f".repeat(40), [...s.app, [REQ, "theirs\n"]]); }
    return t;
  };
  const r = await commitProjectFiles(s.repo, { [REQ]: "r\n" }, "m", mine);
  assert.notEqual(r.commit, first.commit);
  assert.deepEqual([r.changed, s.g.main, s.text(REQ)], [true, r.commit, "r\n"]);
  assert.deepEqual(s.g.commits.get(r.commit).parents, ["e".repeat(40)]);
});

test("AT-c12: a 2xx reply that did not move main is not a commit; the next call commits (Codex PR514-r2)", async () => {
  const s = await setup();
  const fastForwardMain = s.repo.fastForwardMain.bind(s.repo);
  s.repo.fastForwardMain = async () => {};
  await assert.rejects(commitProjectFiles(s.repo, { [REQ]: "r\n" }, "m", mine), (e) => e.code === "network");
  assert.equal(s.g.main, "b".repeat(40));
  s.repo.fastForwardMain = fastForwardMain;
  const r = await commitProjectFiles(s.repo, { [REQ]: "r\n" }, "m", mine);
  assert.deepEqual([r.changed, s.g.main, s.text(REQ)], [true, r.commit, "r\n"]);
});

test("AT-c12: a refused update on a main that moved meanwhile is made again on the new head, whatever the status (Codex PR516-r3)", async () => {
  for (const status of [409, 422, 403]) {
    const s = await setup();
    s.fake.faults.push({ match: (m, p) => m === "PATCH" && p.endsWith("/git/refs/heads/main"), action: { status } });
    let moved = false;
    const move = async () => { if (!moved) { moved = true; s.put("1".repeat(40), "c1".padEnd(40, "0"), [...s.app, ["new.ts", "1"]]); } };
    const r = await commitProjectFiles(s.repo, { [REQ]: "r\n" }, "m", move);
    assert.deepEqual([r.changed, s.g.main, s.text(REQ), s.text("new.ts")], [true, r.commit, "r\n", "1"], `${status}`);
    assert.deepEqual(s.g.commits.get(r.commit).parents, ["1".repeat(40)]);
  }
});

test("AT-c12: an update GitHub refuses for another reason is that error, asked once", async () => {
  const s = await setup();
  for (const status of [403, 409, 422]) {
    s.fake.faults.push({ match: (m, p) => m === "PATCH" && p.endsWith("/git/refs/heads/main"), action: { status } });
    const before = patches(s).length;
    await assert.rejects(commitProjectFiles(s.repo, { [REQ]: `${status}\n` }, "m", mine), (e) => e.status === status);
    assert.equal(patches(s).length, before + 1);
  }
  assert.equal(s.g.main, "b".repeat(40));
});

test("AT-c12: a path that is not DevOS's, a bad text, an empty set, an unprovisioned repo or a lost lock changes nothing", async () => {
  const s = await setup();
  const head = s.g.main;
  const bad = [{}, { "README.md": "x" }, { "docs/standards/modules/SM-19.md": "x" }, { "docs/standards/modules/../../x.md": "x" }, { [`${REQ}\n`]: "x" }, { [REQ]: "" }, { [REQ]: "\ud800" }, { [REQ]: "x".repeat(1_000_001) }];
  for (const files of bad) await assert.rejects(commitProjectFiles(s.repo, files, "m", mine), (e) => e.code === "bad_files");
  for (const message of ["", "a\nb"]) await assert.rejects(commitProjectFiles(s.repo, { [REQ]: "x" }, message, mine), (e) => e.code === "bad_files");
  assert.equal(s.fake.calls.length, 0);
  await assert.rejects(commitProjectFiles(s.repo, { [REQ]: "x" }, "m", async () => { throw new Error("lock lost"); }), /lock lost/);
  assert.equal(s.g.main, head);
  const none = await setup({ main: false });
  await assert.rejects(commitProjectFiles(none.repo, { [REQ]: "x" }, "m", mine), (e) => e.code === "no_main");
  none.fake.state.gitEmpty409 = false; // a repo with commits and no main answers 404
  await assert.rejects(commitProjectFiles(none.repo, { [REQ]: "x" }, "m", mine), (e) => e.code === "no_main");
  assert.ok(none.fake.calls.every((c) => c.method === "GET"));
});

test("every standards file of this build may be written", () => {
  const modules = readdirSync(new URL("../../../docs/standards/modules/", import.meta.url));
  assert.equal(modules.length, 24);
  for (const f of modules) assert.match(`docs/standards/modules/${f}`, PROJECT_FILE);
});

/** Built at run time, so the repo's own secret scan does not take a test value for a key. */
const PEM = ["-----BEGIN PRIVATE", " KEY-----"].join("");
/** The repo's steps as the provisioner runs them, with the project's files last. */
function provisioned(texts, store = new MemoryStore(), fake = fakeProviders()) {
  const gh = new GitHubClient({ token: () => "ghp_TESTONLY_not_a_real_token_0123456789", fetchImpl: fake.fetchImpl, sleep: async () => {} });
  const lock = () => store.assertLockHeld(P.id);
  const steps = [githubRepoStep(gh, P, "kkarnati1980"), githubCoreStep(gh, P, "kkarnati1980", coreTemplateFiles(apply, { devosSha: "0".repeat(40) }), "0.1.0", lock), projectFilesStep(gh, P, "kkarnati1980", texts, lock)];
  const run = () => runProvision(P.id, steps, { store, authorize: allowAll });
  const text = (path) => { const g = fake.gitOf(FULL); const e = g.trees.get(g.commits.get(g.main).tree).find((x) => x.path === path); return e && g.blobs.get(e.sha).toString(); };
  return { fake, store, run, text };
}
/**
 * Codex PR516-r1: keyword secrets the step refuses, as [key, separator, fake value], joined at run time so the repo's own
 * secret scan (S2, gitleaks) does not take these test values for real ones. A quoted key as JSON or YAML writes it; more
 * name characters after the keyword; a spaced `api key`; `%3D`; a flag; camelCase keys.
 */
const KEYED = [
  ['{"password"', ':"', 'example1234"}'], ["'api\\_key'", ": '", "abcd1234efgh'"], ['"token"', ' = "', 'zq81Lm0pXr"'],
  ["SECRET\\_KEY", "=", "k8s9dXq2LmPz"], ["DB\\_PASSWORD\\_PROD", ": ", "Zx81mQ2pLk"], ["client\\_secret\\_value", ": ", "9fJ2kq8Lw0"],
  ["api key", ": ", "4f9a8b7c6d5e"], ['"api key"', ': "', '4f9a8b7c6d5e"'], ["password", "%3D", "hunter22"], ["\\--password", " ", "hunter22"],
  ['"clientSecret"', ': "', '9fJ2kq8Lw0xx"'], ["accessToken", ": ", "abc123def456"], ["dbPassword", "=", "Hunter2024"],
  // Codex PR516-r2: a bearer header and a JWT.
  ["Authorization: Bearer", " ", "Zq81Lm0pXrT5vW2yB7nD"], ["Authorization: Bearer", " ", ["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiIxMjM0NTY3ODkwIn0", "s3cRtSig"].join(".")],
].map(([k, sep, v]) => k + sep + v);
/**
 * Round 3 (gitleaks' default shapes): Stripe, Slack (token and webhook), Google, GitLab, npm, Twilio, HTTP Basic and a URL
 * with a password, each built from parts at run time for the same reason as KEYED.
 */
const SHAPED = [
  ["sk", "_live_", "4eC39HqLyjWDarjtT1zdp7dc"], ["rk", "_test_", "4eC39HqLyjWDarjtT1zdp7dc"], ["xox", "b-", "1234567890-abcdefghij"],
  ["https://hooks.slack.com/services/", "T0001ABCD/B0002EFGH/", "abcdefghij0123456789wxyz"], ["AIza", "Sy", "D3x4mpl3K3y0123456789abcdefghijklm"],
  ["glpat", "-", "abcdefghij0123456789"], ["npm", "_", "abcdefghij0123456789ABCDEFGHIJ012345"], ["S", "K", "0123456789abcdef0123456789abcdef"],
  ["Authorization: Basic ", "dXNlcjpwYXNz", "d29yZDEyMzQ="], ["authorization: basic ", "dXNlcjpwYXNz", "d29yZDEyMzQ="], ["BASIC ", "dXNlcjpwYXNz", "d29yZDEyMzQ="], ["postgres://app:", "s3cr3tpw9", "@db.example.com:5432/app"],
].map((parts) => parts.join(""));
const TEXTS = { requirements: "# Approved\n", standards: { [INDEX]: "index\n", "docs/standards/modules/F1.md": "f1\n" } };

test("AT-c16: the step commits the approved bytes after the core, once; a lost journal adopts both", async () => {
  const s = provisioned(async () => TEXTS);
  const out = await s.run();
  assert.deepEqual(out.map((o) => o.outcome), ["created", "created", "created"]);
  assert.equal(out[2].externalId, s.fake.gitOf(FULL).main);
  assert.deepEqual([s.text(REQ), s.text(INDEX), s.text("docs/standards/modules/F1.md")], ["# Approved\n", "index\n", "f1\n"]);
  assert.deepEqual((await s.run()).map((o) => o.outcome), ["recorded", "recorded", "recorded"]);
  const fresh = new MemoryStore();
  fresh.resources.push(...s.store.resources);
  const again = await provisioned(async () => TEXTS, fresh, s.fake).run();
  assert.equal(again[1].outcome, "adopted", "the core is still seen under the project's files");
  assert.equal(again[2].externalId, out[2].externalId, "no second commit");
});

test("AT-c16: a lost reply is settled by reading main, or by the next run; no stored text stops the project with its own code and writes nothing", async () => {
  const s = provisioned(async () => TEXTS);
  let patched = 0;
  // Codex PR516-r1: the write took effect and its reply was lost; main shows the commit, so the run settles it.
  s.fake.faults.push({ match: (m, p) => m === "PATCH" && p.endsWith("/git/refs/heads/main") && ++patched === 2, action: "timeout-after" });
  const lost = await s.run();
  assert.deepEqual([lost[2].outcome, lost[2].externalId, s.text(REQ)], ["created", s.fake.gitOf(FULL).main, "# Approved\n"]);
  // A write whose outcome stays unknown (main does not show it) is retryable, and the next run settles it.
  const u = provisioned(async () => TEXTS);
  let upatched = 0;
  u.fake.faults.push({ match: (m, p) => m === "PATCH" && p.endsWith("/git/refs/heads/main") && ++upatched === 2, action: "timeout-before" });
  await assert.rejects(u.run(), (e) => e instanceof StepError && e.code === "create_unconfirmed" && e.retryable);
  assert.equal(u.text(REQ), undefined);
  const settled = await u.run();
  assert.deepEqual([settled[2].externalId, u.text(REQ)], [u.fake.gitOf(FULL).main, "# Approved\n"]);
  // A text that could not be read, and a main that never stops moving, are tried again by the next run.
  let down = true;
  const flaky = provisioned(async () => { if (down) throw new Error("db timeout"); return TEXTS; });
  await assert.rejects(flaky.run(), (e) => e instanceof StepError && e.code === "provider_error" && e.retryable && !e.message.includes("db timeout"));
  down = false;
  assert.equal((await flaky.run())[2].outcome, "created");
  const busy = new MemoryStore();
  let moves = 0;
  const b = provisioned(async () => { moves = 9; return TEXTS; }, busy);
  busy.assertLockHeld = async () => {
    if (moves-- <= 0) return;
    const g = b.fake.gitOf(FULL);
    const id = `${moves}`.repeat(40);
    g.commits.set(id, { tree: g.commits.get(g.main).tree, parents: [g.main] });
    g.main = id;
  };
  await assert.rejects(b.run(), (e) => e instanceof StepError && e.code === "create_unconfirmed" && e.retryable);
  moves = 0;
  const none = provisioned(async () => ({ ...TEXTS, requirements: null }));
  await assert.rejects(none.run(), (e) => e instanceof StepError && e.code === "no_stored_text" && !e.retryable);
  assert.equal(none.text(REQ), undefined);
});

test("AT-c16 (F1, design note \"Redact, don't refuse\"): every secret-like value is redacted in the repo copy before any blob; the project goes on", async () => {
  // Fixture values are built at run time so the repo's own secret scan (S2) finds no literal (as KEYED and SHAPED).
  const V = (...p) => p.join("");
  // Each case: the line as stored, and the secret part that no blob may hold. Built at run time (KEYED, SHAPED).
  const cases = [
    ["- Which payment provider should we pay for? Our old token: zq81Lm0pXr", "zq81Lm0pXr"], ["key ghp_abcdefgh" + "ijklmnopqrstuvwxyz0123", "abcdefgh" + "ijklmnopqrstuvwxyz0123"],
    ["DB_PASSWORD=s3cr3tpass", "s3cr3tpass"], ["API_KEY:\n\n    abcd1234efgh", "abcd1234efgh"],
    // Codex PR514-r2: the analyst's inert Markdown escapes `_` (and makes `&` an entity), as the stored text holds it.
    ["### FR-1 — Pay with key ghp\\_abcdefgh" + "ijklmnopqrstuvwxyz0123", "abcdefgh" + "ijklmnopqrstuvwxyz0123"], ["github\\_pat\\_abcdefgh" + "ijklmnopqrstuvwx", "abcdefgh" + "ijklmnopqrstuvwx"],
    ["lin\\_api\\_abcdefgh" + "ijklmnop1", "abcdefgh" + "ijklmnop1"], ["DB\\_PASSWORD=s3cr3t&amp;pass", "s3cr3t"],
    // Codex PR517-r1: a password-only URL and a Basic credential whose base64 has no digit.
    [["redis://", ":", V("hunt", "erpw"), "@cache.example.com:6379"].join(""), V("hunt", "erpw")], [["Authorization: Basic ", "dXNlcjpwY" + "XNzd29yZA=="].join(""), V("dXNlcjpwY", "XNzd29yZA")],
    [["basic ", V("YWRtaW46", "c2VjcmV0")].join(""), V("YWRtaW46", "c2VjcmV0")], [["Authorization: Token ", V("abcdefgh", "ijklmnop")].join(""), V("abcdefgh", "ijklmnop")],
    [["-----BEGIN RSA PRIVATE", " KEY-----\nMIIEowIBAAKCAQEAzq81\n-----END RSA PRIVATE KEY-----\n- FR-2 after the key"].join(""), "MIIEowIBAAKCAQEAzq81"],
    // Pre-review of the redact design: emphasis and code marks, a digit or a second word in the name, prose, PGP.
    ["- \\*\\*Password\\*\\*: Hunte" + "r2024!", V("Hunte", "r2024")], ["- `password`: Hunte" + "r2024!", V("Hunte", "r2024")], ["- Secret key: q8Zx7Lm2" + "Pn4Rt6Vw", V("q8Zx7Lm2", "Pn4Rt6Vw")],
    ["- API\\_KEY\\_V2: q8Zx7Lm2" + "Pn4Rt6Vw", V("q8Zx7Lm2", "Pn4Rt6Vw")], ["- The admin password (staging): Hunte" + "r2024!", V("Hunte", "r2024")], ["- private\\_key: q8Zx7Lm2" + "Pn4Rt6Vw", V("q8Zx7Lm2", "Pn4Rt6Vw")],
    ["- Password：Hunte" + "r2024!", V("Hunte", "r2024")], ["- password -> Hunte" + "r2024!", V("Hunte", "r2024")], ["- Admin logs in with username admin and password Hunte" + "r2024!", V("Hunte", "r2024")],
    [["- AWS secret access key ", "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY"].join(""), "wJalrXUtnFEMI"], [["https://", "q8Zx7Lm2" + "Pn4Rt6VwAbCd", "@git.example.com/x.git"].join(""), V("q8Zx7Lm2", "Pn4Rt6Vw")],
    [["postgres://admin:", "pa/ss9Xq", "@db.example.com/app"].join(""), "pa/ss9Xq"],
    [["-----BEGIN PGP PRIVATE", " KEY BLOCK-----\nlQOYBF0abcXq\n-----END PGP PRIVATE KEY BLOCK-----"].join(""), "lQOYBF0abcXq"],
    // Pre-review round 2: a filler word after a prose keyword or scheme, a table row, a header named in prose.
    ["- Use bearer token abcdef" + "123456", V("abcdef", "123456")], ["- The admin password is Hunte" + "r2024!", V("Hunte", "r2024")], ["- The staging password for admin is Hunte" + "r2024!", V("Hunte", "r2024")],
    ["- password – Hunte" + "r2024!", V("Hunte", "r2024")], ["\\| Admin password \\| Hunte" + "r2024\\! \\|", V("Hunte", "r2024")], ["- Authorization header: Token abc1" + "23xyz", V("abc1", "23xyz")],
    ["- Set the `Authorization` header to `Token abc1" + "23xyz`", V("abc1", "23xyz")],
    // Pre-review round 3: a `<…>` or `>` between the keyword and its separator, as read and as the analyst stores it.
    ["- API key for <prod>: s3cr3t" + "value99", V("s3cr3t", "value99")], ["- API key for &lt;prod&gt;: s3cr3t" + "value99", V("s3cr3t", "value99")], ["- Token (length > 20): abc1" + "23def", V("abc1", "23def")],
    ["- Authorization (see <docs>): Token abc1" + "23xyz", V("abc1", "23xyz")], ["- API key (prod) -> abc1" + "23def", V("abc1", "23def")],
    // Pre-review round 4: a flag whose name has a prefix before the keyword.
    ["- Run deploy --github-token Zq9Xv" + "7Lm3Kp", V("Zq9Xv", "7Lm3Kp")], ["- az login --client-secret Zq9Xv" + "7Lm3Kp", V("Zq9Xv", "7Lm3Kp")], ["- x --access-token \"Zq9Xv" + "7Lm3Kp\"", V("Zq9Xv", "7Lm3Kp")],
    // Pre-review round 5: more gitleaks prefixes, built at run time.
    [["- Load the model with ", "hf", "_abcdefgh" + "ijklmnopqrstuvwxyz1234"].join(""), "abcdefgh" + "ijklmnopqrstuvwxyz1234"], [["shp", "at_", "0123456789abcdef0123456789abcdef"].join(""), "0123456789abcdef0123456789abcdef"],
    [["SG", ".", "ngeVfQFYQlKU0ufo8x5d1A", ".", "TwL2iGABf9DHoTf-09kqeF8tAmbihYzrnopKc-1s5cr"].join(""), "ngeVfQFYQlKU0ufo8x5d1A"],
    [["- key SG", ".", "ngeVfQFYQlKU0ufo8x5d1A", ".", "TwL2iGABf9DHoTf\\-09kqeF8tAmbihYzrnopKc\\-1s5cr"].join(""), "ngeVfQFYQlKU0ufo8x5d1A"],
    [["whsec", "\\_", "MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw"].join(""), "MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw"],
    // Codex PR518-r2: a key right after an encoded `=`, and a flag that an earlier keyword of the line used to hide.
    ["key%3Dsk" + "-abcdefgh" + "ijklmnopqrstuvwxyz012345", "abcdefgh" + "ijklmnopqrstuvwxyz012345"], ["key%3dsk" + "-proj", "-proj"], ["Xsk" + "-abcdefgh1", "-abcdefgh1"], ["tasksk" + "-abcdefgh1", "-abcdefgh1"],
    ["Pass the token via --token exampl" + "e123 --region=us", V("exampl", "e123")], ["The secret goes in --password Hunte" + "r2 and --user: x", V("Hunte", "r2")], ["Token docs: Reset password Hunte" + "r2 now", V("Hunte", "r2")],
    ["The token, see bearer abc" + "defgh then x=1", V("abc", "defgh")], ["x%20Bearer%20abc" + "defgh", V("abc", "defgh")], ["auth%3A%20password%3A%20Hunte" + "r2", V("Hunte", "r2")],
    // The misses known until then (DEVOS-66), closed with it: a short name, a table cell, `is`, and a key of no known shape.
    ["DB\\_PASS=Hunte" + "r2", V("Hunte", "r2")], ["- pass: Hunte" + "r2", V("Hunte", "r2")], ["api.key=zq7" + "wx1", V("zq7", "wx1")], ["- Access key: abc" + "defgh", V("abc", "defgh")], ["\\| API key \\| abc" + "defgh \\|", V("abc", "defgh")],
    ["\\| **Token** \\| abc" + "defgh \\|", V("abc", "defgh")], ["- The API key is zq7" + "wx123", V("zq7", "wx123")], ["- Our vendor gave us q8Zx7Lm2" + "Pn4Rt6VwAbCd to use", V("q8Zx7Lm2", "Pn4Rt6VwAbCd")],
    // Pre-review of the PR518-r2 fix: `pass` in a name, a scheme with a separator, a cell after a longer name or an empty
    // cell, a flag with a digit, a mark or a long prefix, `is` further on.
    ...["DBPASS=", "PGPASS=", "smtppass=", "dbPass: ", "DB\\_PASS\\_2=", "- Bearer: ", "- Basic: ", "- `Bearer` ", "\\| API key (prod) \\| ", "\\| API\\_KEY\\_V2 \\| ", "\\| DB\\_PASSWORD\\_2 \\| ", "\\| Token (staging) \\| ",
      "\\| pass \\| ", "\\| Token \\| \\| ", "deploy --token2 ", "x --api-key-v2 ", "`--token` ", "x --db-pass ", "x --google-application-default-client-secret ", "deploy --api.key ", "x --vault:token[0] ", "deploy --keyValue ", "deploy --apiKeyProd ", "x --dbPwd2 ", "x --pwHash ", "x -signingKeyB64 ", "x --auth/token ", "x -token ", "x -apikey ", "x —token ", "x `--token`, ", "x (--db.pass) ", "The API key (prod) is ", "The API key for prod is "].map((l) => [l + V("Hunte", "r2"), V("Hunte", "r2")]),
    // Keys broken by `_` or `-`: a provider's own shape, and one of no known provider.
    ["- Pull with dckr\\_pat\\_vYjakrOA" + "-Q0lksAannt3R3\\_V1Kq in CI", "vYjakrOA" + "-Q0lksAannt3R3"], ["- Our key vYjakrOA" + "-Q0lksAannt3R3\\_V1Kq", "vYjakrOA" + "-Q0lksAannt3R3"], ["- Use ya29.a0Af\\_abcd" + "-efgh\\_ijkl-mnop", "abcd" + "-efgh"],
    ["run x--token Hunte" + "r2", V("Hunte", "r2")],
    ...KEYED.map((l) => [l, l.slice(-8)]), ...SHAPED.map((l) => [l, l.slice(-10)]),
  ];
  for (const [leak, secretPart] of cases) {
    const s = provisioned(async () => ({ ...TEXTS, requirements: `# Approved\n\n${leak}\n- FR-9 stays\n` }));
    const out = await s.run();
    assert.equal(out[2].outcome, "created", leak);
    const repo = s.text(REQ);
    assert.ok(repo.startsWith("# Approved\n\n") && repo.includes(REDACTED_MARK) && !repo.includes(secretPart), `${leak}: redacted in the repo copy`);
    if (!leak.includes("BEGIN")) assert.ok(repo.endsWith("- FR-9 stays\n"), `${leak}: the rest of the text is kept`);
    assert.ok(![...s.fake.gitOf(FULL).blobs.values()].some((b) => b.toString().includes(secretPart)), `${leak}: no blob holds the secret`);
    const g = s.fake.gitOf(FULL);
    const line = 3 + (leak.includes("BEGIN") ? 0 : leak.slice(0, leak.indexOf(secretPart)).split("\n").length - 1);
    assert.match(g.commits.get(g.main).message, new RegExp(`redacted on lines ${line}(?!\\d)`), `${leak}: the commit names the line`);
  }
  // The keyword and its separator stay; the value goes to the end of its line. Over-detection loses only a value.
  assert.deepEqual(redactRequirements("- DB\\_PASSWORD=s3cr3t more\n- Password: minimum 12 characters\n- next\n"), { text: `- DB\\_PASSWORD=${REDACTED_MARK}\n- Password: ${REDACTED_MARK}\n- next\n`, lines: [1, 2] });
  // A prose keyword at a line end takes nothing from the next line (pre-review round 5).
  assert.deepEqual(redactRequirements("- User can reset a forgotten password\n- Reset link expires in 1 hour\n"), { text: "- User can reset a forgotten password\n- Reset link expires in 1 hour\n", lines: [] });
  // A line with no letter or digit holds no value yet (a code fence, YAML's block, a shell's continuation, a table's rule),
  // so the next line goes too; a blank line between them stays.
  const M = REDACTED_MARK;
  const value = V("Hunte", "r2");
  for (const [text, copy, lines] of [
    [`Password:\n\`\`\`\n${value}\n\`\`\`\nnext\n`, `Password:\n${M}\n${M}\n\`\`\`\nnext\n`, [2, 3]],
    [`password: |\n\n  ${value} x\nnext\n`, `password: ${M}\n\n  ${M}\nnext\n`, [1, 3]],
    [`run --token \\\n  ${value}\nnext`, `run --token ${M}\n  ${M}\nnext`, [1, 2]],
    [`| Password |\n| --- |\n| ${value} |\nnext\n`, `| Password ${M}\n${M}\n${M}\nnext\n`, [1, 2, 3]],
    ["password: |", `password: ${M}`, [1]],
    [`Password:\n\`\`\`text\n${value}\n\`\`\`\n`, `Password:\n${M}\n${M}\n\`\`\`\n`, [2, 3]],
    // Pre-review: an earlier value start on the line must not hide that a later one has no value yet.
    [`Token: run deploy --token \\\n  ${value}\nnext\n`, `Token: ${M}\n  ${M}\nnext\n`, [1, 2]],
    [`Authorization: Bearer \\\n  ${value}\nnext\n`, `Authorization: ${M}\n  ${M}\nnext\n`, [1, 2]],
    [`secrets: {password: >-\n  ${value}\nnext\n`, `${M}\n  ${M}\n${M}\n`, [1, 2, 3]], // a code paragraph goes whole
    [`Password:\n\`\`\`text title=prod\n  ${value}\n\`\`\`\n`, `Password:\n${M}\n  ${M}\n\`\`\`\n`, [2, 3]],
    [`password: \`\`\` text\n${value}\nnext\n`, `${M}\n${M}\n${M}\n`, [1, 2, 3]], // a code paragraph goes whole
    [`password: | # prod\n  ${value}\nnext\n`, `password: ${M}\n  ${M}\nnext\n`, [1, 2]],
    [`Authorization: Bearer\n  ${value}\nnext\n`, `Authorization: ${M}\n  ${M}\nnext\n`, [1, 2]],
    [`password: | # the admin password for prod\n  ${value}\nnext\n`, `password: ${M}\n  ${M}\nnext\n`, [1, 2]],
    [`Password:\n\`\`\`text password file\n${value}\n\`\`\`\n`, `Password:\n\`\`\`${M}\n${M}\n\`\`\`\n`, [2, 3]],
    [`password: # prod\n  ${value}\nnext\n`, `password: ${M}\n  ${M}\nnext\n`, [1, 2]],
    [`Password: #${value}\nnext\n`, `Password: ${M}\nnext\n`, [1]],
    [`password: | # set by -token\n  #c note\n  ${value}\nnext\n`, `password: ${M}\n  ${M}\n  ${M}\nnext\n`, [1, 2, 3]],
    [`Token: a --token b\nnext\n`, `Token: ${M}\nnext\n`, [1]],
    [`password: |2\n  ${value}\nnext\n`, `password: ${M}\n  ${M}\nnext\n`, [1, 2]],
  ]) assert.deepEqual(redactRequirements(text), { text: copy, lines }, text);
  // Codex PR518-r4: a flag that holds its value, or that ends its line, takes nothing from the next requirement.
  for (const [text, copy, lines] of [
    [`- Run deploy --token=${value}\n- Preserve existing records\n`, `- Run deploy --token=${M}\n- Preserve existing records\n`, [1]],
    [`- Run deploy --api.key:${value}\n### FR-2 — Records\n`, `- Run deploy --api.key:${M}\n### FR-2 — Records\n`, [1]],
    ["- Support --token\n- Preserve existing records\n", "- Support --token\n- Preserve existing records\n", []],
    [`- x --db.pass.prod=${value}\n- next\n`, `- x --db.pass.prod=${M}\n- next\n`, [1]],
    [`- x --pass-env:prod ${value}\n- next\n`, `- x --pass-env:${M}\n- next\n`, [1]],
    [`- x --passkey=${value} y\n- next\n`, `- x --passkey=${M}\n- next\n`, [1]],
    [`- x --token= ${value}\n- next\n`, `- x --token= ${M}\n- next\n`, [1]],
    ["- Show the password as password: ****\n- Lock after 5 tries\n", `- Show the password ${M}\n- Lock after 5 tries\n`, [1]],
    ["- Token: ✓\n### FR-2 — Records\n", `- Token: ${M}\n### FR-2 — Records\n`, [1]],
    ["### FR-1 — Password: ****\n\nPriority: Must\n", `### FR-1 — Password: ${M}\n\nPriority: Must\n`, [1]],
    ["- Ask for an API key:\n\n### R-3 — Delete an account\n\nPriority: Must\n", "- Ask for an API key:\n\n### R-3 — Delete an account\n\nPriority: Must\n", []],
    ["### R-1 — Reset password:\n\nPriority: Must · Milestone: M1\n", "### R-1 — Reset password:\n\nPriority: Must · Milestone: M1\n", []],
    [`- Auth token:\n\n## Password: ${value}\n\n- Q1\n`, `- Auth token:\n\n## Password: ${M}\n\n- Q1\n`, [3]],
    [`- {"url":"https:\\\\/\\\\/u:${value}@h"} x\n`, `- ${M} x\n`, [1]],
    [`password: |\n  # prod note\n  ${value}\nnext\n`, `password: ${M}\n  ${M}\n  ${M}\nnext\n`, [1, 2, 3]],
    [`- The admin password:\n- ${value}\n- next\n`, `- The admin password:\n${M}\n- next\n`, [2]],
    [`- x --vault:token ${value}\n- next\n`, `- x --vault:token ${M}\n- next\n`, [1]],
  ]) assert.deepEqual(redactRequirements(text), { text: copy, lines }, text);
  // Ordinary requirements with the common words keep every byte: only a value, or what looks like one, is lost.
  const words = "- The session token is refreshed on login\n- Bypass: none\n- Trespass: none, compass: north\n- See docs/2024-product-requirements-overview-v2.md\n- Keep task-list and risk-assessment pages\n- The secret santa page\n- A deployment-configuration-overview page\n- Pass the tests\n- Token\n- well-known and state-of-the-art words - all kept\n";
  assert.deepEqual(redactRequirements(words), { text: words, lines: [] });
  // A private key ends the repo copy, whatever follows; every line from it on is reported.
  // Pre-review: from the start of the BEGIN line, so a value before it on that line goes too.
  for (const pre of ['- setPassword("hunter2") then ', '- token("hunter2") ', "- The admin password hunter2 and "]) assert.deepEqual(redactRequirements(`a\n${pre}${PEM}\nx\n`), { text: `a\n${REDACTED_MARK}\n`, lines: [2, 3] }, pre);
  assert.deepEqual(redactRequirements(`a\n${PEM}\nx\n`), { text: `a\n${REDACTED_MARK}\n`, lines: [2, 3] });
  // A text with no secret-like value is committed byte for byte, and the commit says nothing was redacted.
  const plainText = "# Approved\n\n- A risk-assessment-framework page\n- The DSN has the form postgres://host/db\n- xoxo-hugs-and-kisses-card template\n- Rotate keys every 90 days\n";
  assert.deepEqual(redactRequirements(plainText), { text: plainText, lines: [] });
  const plain = provisioned(async () => ({ ...TEXTS, requirements: plainText }));
  assert.equal((await plain.run())[2].outcome, "created");
  assert.equal(plain.text(REQ), plainText);
  assert.equal(commitMessage([]), "DevOS: approved requirements and build standard");
  assert.ok(commitMessage(Array.from({ length: 40 }, (_, i) => 9_999_990 + i)).length <= 200);
});

test("AT-c16: an unreadable reply to a blob, tree or commit write is uncertain, never final; the next run commits (round 3)", async () => {
  // Only the step's own writes are broken (the core's writes carry none of these): its blob of the approved text, its
  // tree that adds docs/requirements.md, and its commit.
  const mark = { "/git/blobs": Buffer.from("# Approved\n").toString("base64"), "/git/trees": REQ, "/git/commits": "approved requirements" };
  for (const [tail, needle] of Object.entries(mark)) {
    const fake = fakeProviders();
    const real = fake.fetchImpl;
    let broken = 0;
    fake.fetchImpl = async (url, init = {}) => {
      const res = await real(url, init);
      if ((init.method ?? "GET") === "POST" && new URL(url).pathname.endsWith(tail) && String(init.body).includes(needle) && broken++ === 0) {
        return new Response("{not json", { status: 201, headers: { "content-type": "application/json" } });
      }
      return res;
    };
    const s = provisioned(async () => TEXTS, new MemoryStore(), fake);
    await assert.rejects(s.run(), (e) => !(e instanceof StepError && !e.retryable) && !(e instanceof ProviderError && !e.transient), `${tail}: not final`);
    assert.equal(broken, 1, `${tail}: the step's write was the one broken`);
    assert.equal(s.text(REQ), undefined, `${tail}: nothing on main yet`);
    const again = await s.run();
    assert.deepEqual([again[2].outcome, s.text(REQ)], ["created", "# Approved\n"], `${tail}: the next run commits`);
  }
});

test("AT-c16: every name, joiner, closing mark, separator and flag of rule 23 together (a generator; Codex PR518-r2, r3 and the pre-reviews found one missing character after another)", () => {
  const joins = [" ", "", "_", ".", "-", "\u2011", "\u2013", "/", ":", "  ", "__", "--", "%20", " - "];
  const names = ["password", "passwd", "passphrase", "passcode", "pwd", "secret", "token", "credential", "credentials", "authorization", ...["api", "access", "private"].flatMap((w) => joins.map((j) => `${w}${j}key`))];
  // Whatever stands before `key` or `pw`: by its last word, never by a list of the kinds of key.
  const short = ["key", "pw", "JWT signing key", "ENCRYPTION_KEY", "session-key", "AccountKey", "master.key", "KEY_2", "DB_PW", "adminpw", "DB_PASS_PROD", "DB_PW_PROD", "ENCRYPTION_KEY_BASE64", "signing-key-v2", "smtp.pass.staging", "Signing key (prod)", "SMTP pass (prod)", "Admin pw [staging]"];
  const casing = [(x) => x, (x) => x.toUpperCase(), (x) => x.replace(/(?<![a-z])[a-z]/g, (c) => c.toUpperCase())];
  const marks = [["", ""], ["`", "`"], ["**", "**"], ["_", "_"], ["~~", "~~"], ['"', '"'], ["“", "”"], ["‘", "’"], ["«", "»"], ["(", ")"], ["[", "]"], ["<", ">"], ["${", "}"], ['config["', '"]']];
  const separators = [": ", ":", " = ", "=", "：", " -> ", "->", " → ", "%3D", "%3a", " | ", " | | "];
  const value = ["Correct", "horse"].join("");
  const kept = [];
  let n = 0;
  const gone = (text) => { n++; const r = redactRequirements(text); if (r.text.includes(value) || r.lines.join() !== "1") kept.push(text); };
  for (const name of names) for (const c of casing) for (const [open, close] of marks) {
    const w = `${open}${c(name)}${close}`;
    for (const sep of separators) gone(`Set ${w}${sep}${value} now`);
    gone(`The ${w} is ${value}1 now`);
  }
  for (const name of ["pass", "PGPASS", "DB_PASS_2", "RUBYPASS", "basic", "Bearer"]) for (const [open, close] of marks) for (const sep of separators) gone(`Set ${open}${name}${close}${sep}${value} now`);
  for (const name of short) for (const [open, close] of marks) {
    for (const sep of separators) gone(`Set ${open}${name}${close}${sep}${value} now`);
    gone(`The ${open}${name}${close} is ${value}1 now`);
    if (!/\s/.test(name)) for (const dash of ["--", "-", "–"]) gone(`run ${dash}${name} ${value} now`);
  }
  const prose = ["basic", "Bearer", "password", "PASSWD", "passphrase", ...joins.flatMap((j) => [`secret${j}key`, `Secret${j}Access${j}Key`, `authorization${j}header`])];
  for (const name of prose) for (const [open, close] of marks) for (const gap of [" ", "\t", "  ", "%20"]) gone(`Use ${open}${name}${close}${gap}${value} now`);
  for (const name of [...names.filter((x) => !/\s/.test(x)), "pass", "db-pass"]) for (const dash of ["--", "-", "–", "—"]) for (const [open, close] of marks.slice(0, 13)) for (const [pre, post] of [["", ""], ["x-", ""], ["", "-v2"], ["a.b/", "[0]"]]) gone(`run ${open}${dash}${pre}${name}${post}${close} ${value} now`);
  assert.ok(n > 40_000, `${n}`);
  assert.deepEqual(kept.slice(0, 20), [], `${kept.length} of ${n} kept the value`);
});

test("AT-c16: a generated base64 key is redacted: always after its name, and without one when it has a digit, both cases and a `+` or `=`", () => {
  for (let i = 0; i < 400; i++) for (const size of [16, 24, 32, 48]) {
    const v = createHash("sha512").update(`fixture ${size} ${i}`).digest().subarray(0, size).toString("base64");
    for (const label of ["ENCRYPTION_KEY=", "JWT signing key: ", "- DB\\_PW=", "| Storage key | "]) assert.ok(!redactRequirements(`${label}${v}\n`).text.includes(v), `${label} ${size}/${i}`);
    if (/[+=]/.test(v) && /[0-9]/.test(v) && /[A-Z]/.test(v) && /[a-z]/.test(v) && /^[A-Za-z0-9+/]{20}/.test(v)) assert.ok(redactRequirements(`use ${v} here\n`).text.startsWith(`use ${REDACTED_MARK}`), `alone ${size}/${i}`); // a key that ends in `pw=` takes the line's rest too
  }
  const words = "- Press the Enter key to save\n- Passenger list: sorted by name\n- The key fields of a task: title and owner\n- Keyboard shortcuts: none\n- See src/app/Settings/Page2/index and docs/Api/v2/Users/list\n- The primary key is a UUID\n- Monkeys: allowed\n";
  assert.deepEqual(redactRequirements(words), { text: words, lines: [] });
});

test("AT-c16 (design note \"A code line goes whole\"): a line of code with a keyword, `pass`, `key` or `pw` is replaced whole, the next item kept", () => {
  const V = ["hun", "ter2"].join("");
  // Design note "From the name" (DEADLOCKS, Codex PR532-r4): in a call or a quoted list the value starts right after the
  // name when a quote follows it, before any quote, so no quote of the value can decide where it starts; an XML element
  // with no quote keeps its tag.
  for (const [a, b] of [
    ["<password>", "</password>"], ["&lt;password&gt;", "&lt;/password&gt;"], ["<db.password>", "</db.password>"], ["<clientSecret>", "</clientSecret>"], ["<dbPass>", "</dbPass>"], ["<tokenForTheStagingEnvironmentAndMore>", "</x>"],
    ["<token> ", " </token>"], ["&lt;client\\_secret&gt; ", " &lt;/client\\_secret&gt;"], ["<dbPass>  ", " </dbPass>"],
    ['setPassword("', '")'], ["setPassword\\('", "'\\)"], ["withToken( `", "`)"], ['setToken(user, "', '")'], ['setToken(  "', '")'],
    ['CMD ["deploy","--token","', '"]'], ['headers.set("Authorization", "', '")'], ["headers.set('X-API-Key','", "')"],
    ['<property name="password">', "</property>"], ['&lt;entry id="db.password"&gt;', "&lt;/entry&gt;"], ["<string name='client_secret'> ", "</string>"], ["<token id>", "</token>"],
    ['setPassword(getUser(), "', '")'], ["setPassword\\(user\\(1\\), \"", '\"\\)'], ["setPassword(user, «", "»)"],
  ]) {
    const r = redactRequirements(`- Use ${a}${V}${b} here\n- Keep this\n`);
    assert.equal(r.text, `- ${REDACTED_MARK}\n- Keep this\n`, a);
    assert.deepEqual(r.lines, [1]);
  }
  // Design note "From the name": the value starts right after the name, so a quoted word before the value goes too
  // (over-redaction, repo copy only), and the value is still redacted whole.
  {
    const r = redactRequirements(`- Use addSecret(env('X'), '${V}') here\n- Keep this\n`);
    assert.equal(r.text, `- ${REDACTED_MARK}\n- Keep this\n`);
    assert.deepEqual(r.lines, [1]);
  }
  // `key=` is a separator after a name in `key`, so what it holds is lost too, and the value with it.
  assert.equal(redactRequirements(`- Use <entry key="db.password">${V}</entry> here\n- Keep this\n`).text, `- ${REDACTED_MARK}\n- Keep this\n`);
  // In other code a value may hold blanks or open with a mark; its digit is what tells it from quoted prose.
  // Codex PR527-r3: also when it opens with marks that close a quote in prose (`.`, `,`, `;`, `:`).
  for (const v of ["correct horse battery 9", ["!Hun", "ter2"].join(""), ["(/Hun", "ter2"].join(""), "9 lives", ".demo42", ",x9", ";demo42", ":a1", "...7", ".7", "# 9 lives", "! hunter2", "- 2fa", "* 9 lives *", ".# 9", ")demo42", ".)demo42", ".......7", ">x9", ")) 1"]) for (const [a, b] of [['<property name="password">', "</property>"], ['&lt;entry id="passphrase"&gt;', "&lt;/entry&gt;"], ['setPassword(getUser(), "', '")']]) {
    assert.equal(redactRequirements(`- Use ${a}${v}${b} here\n- Keep this\n`).text, `- ${REDACTED_MARK}\n- Keep this\n`, a + v);
  }
  // Design note "Every quote may open a value": a literal is a value whatever it opens with, also a blank of any script.
  for (const v of ["\u3000.demo42", " )x9", "'9"]) assert.equal(redactRequirements(`- Use setPassword(getUser(), "${v}") here\n`).text, `- ${REDACTED_MARK}\n`, v);
  assert.equal(redactRequirements(`- cfg.set("db.password", ")demo42")\n`).text, `- ${REDACTED_MARK}\n`);
  // A stray quote earlier on the line flips no pair: every quote is tried.
  assert.equal(redactRequirements(`- Use a 5" screen; setPassword(getUser(), ")demo42")\n`).text, `- ${REDACTED_MARK}\n`);
  assert.equal(redactRequirements(`- log("5\\""); setPassword(getUser(), ")demo42")\n`).text.includes("demo42"), false);
  assert.equal(redactRequirements(`- setPassword(getUser("a\\"b"), ")demo42")\n`).text.includes("demo42"), false);
  // Codex PR532-r1: a quote right after a letter or digit opens a value too (a Python raw or bytes string, `r')demo42'`), so no
  // quote is ever skipped as an opener; an apostrophe after a keyword then costs only prose with a digit before its next `'`.
  for (const pre of ["r", "b", "u", "f", "rb", "Br", "x9"]) assert.equal(redactRequirements(`- set_password(get_user(), ${pre}')demo42')\n`).text.includes("demo42"), false, pre);
  // An apostrophe of English prose is no code mark; any other is one.
  for (const kept of ["- The token's lifetime isn't fixed", "- The user’s token isn’t shown", "- Show the session token's expiry", "- They'd keep the user's key; we'll see, I'm sure they're right and you've seen it"]) assert.deepEqual(redactRequirements(`${kept}\n`), { text: `${kept}\n`, lines: [] }, kept);
  // Pre-review: a prose apostrophe is no code mark, so its `'s` must not hide a value as `is` does not.
  for (const v of ["The admin password's hunter2", "The admin password’s hunter2", "The password's now hunter2", "The token's abc123xyz", "The API key's abc123", "The DB\\_PASS's hunter2"]) assert.equal(redactRequirements(`- ${v}\n`).text.includes("hunter2") || redactRequirements(`- ${v}\n`).text.includes("abc123"), false, v);
  for (const code of ["- PASSWORD's3cret", "- token'sx'", "- set pass'word", "- pw's'", "- The token’s ‘JWT’ form"]) assert.deepEqual(redactRequirements(`${code}\n`), { text: `- ${REDACTED_MARK}\n`, lines: [1] }, code);
  // Pre-review: Word types the `'` after a letter as `’`, so `’` and `”` open a value too.
  for (const v of ["set_password(r’demo42’)", "setPassword(user, r’demo42’)", "set_password(get_user(), r’)demo42’)", "set_password(get_user(), b’.demo42’)", "set_password(get_user(), r’ demo42’)", "set_password(get_user(), r”)demo42”)"]) assert.equal(redactRequirements(`- ${v}\n`).text.includes("demo42"), false, v);
  // Codex PR532-r2 and r4, design note "From the name": a quote inside the value, escaped or not, of any kind, never decides
  // where it starts; the value starts right after the name, so no prefix stays, also when a quote stands right after the
  // name (`PASSWORD'example''7'`).
  for (const v of ['"example\\"7"', '"exa\'mple\'7"', '"example\\\\\\"x7"', '"ex`am`7"', '"exa”mple”7"', "'example\\'7'", '"exam\\u0022ple\\"7"', '"' + "e".repeat(70) + '\\"7"']) assert.equal(redactRequirements(`- setPassword(getUser(), ${v})\n`).text, `- ${REDACTED_MARK}\n`, v);
  assert.equal(redactRequirements(`- cfg.set("db.password", "example\\"7")\n`).text.includes("example"), false);
  for (const v of ["ALTER ROLE app PASSWORD'example''7'", 'ALTER ROLE app PASSWORD"example""7"', "set PASSWORD'exa'7'", "PGPASS'example''7'", "token`exa``7`"]) {
    const r = redactRequirements(`- ${v}\n- Keep this\n`);
    assert.equal(r.text.includes("exa"), false, v);
    assert.equal(r.text, `- ${REDACTED_MARK}\n- Keep this\n`, v);
    assert.deepEqual(r.lines, [1], v);
  }
  // Pre-review of "From the name": a quote of the value with no closer of its kind on the line moves no start either, and a
  // value in CDATA is redacted.
  for (const v of ['setPassword(getUser(), "exa\\"7', 'setPassword(getUser(), "exa\\"mple\\"7 when the user saves', "PGPASS'exa'7", "set_password(get_user(), '''exa'7"]) assert.equal(redactRequirements(`- Call ${v}\n- Keep\n`).text, `- ${REDACTED_MARK}\n- Keep\n`, v);
  for (const [a, b] of [["<db.password>", "</db.password>"], ["<password>", "</password>"], ["&lt;password&gt;", "&lt;/password&gt;"], ["<secret>", "</secret>"]]) assert.equal(redactRequirements(`- Use ${a}<![CDATA[${V}]]>${b}\n`).text, `- ${REDACTED_MARK}\n`, a);
  assert.equal(redactRequirements(`- <property name="password"><value><![CDATA[${V}]]></value></property>\n`).text.includes("hun"), false);
  // Codex PR533-r1: blanks between the tag and the CDATA.
  for (const x of [`<clientSecret> <![CDATA[demo42]]></clientSecret>`, `<password>\t<![CDATA[${V}]]></password>`, `<property name="password">  <![CDATA[${V}]]></property>`, `<secret>\n<![CDATA[${V}]]></secret>`, `<clientSecret>${" ".repeat(9)}<![CDATA[demo42]]></clientSecret>`, `<password>${" ".repeat(40)}<![CDATA[${V}]]></password>`, `<property name="password"><value>\n<![CDATA[demo42]]></value></property>`]) assert.equal(/demo42|hun/.test(redactRequirements(`- Use ${x}\n`).text), false, x);
  // Codex PR533-r2: a mark first and a `<` before the closing tag (a comment, an entity, a nested tag).
  for (const x of [`<clientSecret>!demo42<!-- staging --></clientSecret>`, `<password>#${V}<!--x--></password>`, `<secret>  !demo42 &lt;b&gt;</secret>`, `<property name="password">!demo42<!-- c --></property>`, `<property name="password"> ~demo42<b>x</b></property>`, `<db.password>!demo42<!-- a --><!-- b --></db.password>`]) assert.equal(/demo42|hun/.test(redactRequirements(`- Use ${x}\n`).text), false, x);
  for (const x of ["- The <token>, valid for 1 hour, is sent.\n", "- Leave <token></token> as it is.\n"]) assert.equal(redactRequirements(x).text, `- ${REDACTED_MARK}\n`, x);
  // A first quote past the 80 characters starts the value right after itself, and no later quote moves it.
  {
    const far = `- Set token ${"x".repeat(80)} "exa\\"7"\n`;
    assert.equal(redactRequirements(far).text, `- ${REDACTED_MARK}\n`);
  }
  // Pre-review of that fix: no test of the characters around a quote tells a quote inside a string from an opener, and a
  // name inside the value (`pass`) must not restart the search.
  for (const v of ['"hunter!\\"2"', '"hunter \\"2"', '"hunter.\\"2"', '"hunter-\\"2"', '“hunter!”2”', "'hunter!\\'2'", '"pass\\"2"', '"secret\\"42"', '"Password\\"1"', '"mytoken\\"9"']) assert.equal(redactRequirements(`- setPassword(getUser(), ${v})\n`).text, `- ${REDACTED_MARK}\n`, v);
  for (const kept of ["- The “token” is refreshed by the user’s app", "- The user’s ‘token’ lasts 2 h", "- The “token” lasts 2 h"]) assert.deepEqual(redactRequirements(`${kept}\n- Keep\n`), { text: `- ${REDACTED_MARK}\n- Keep\n`, lines: [1] }, kept);
  for (const kept of ["- Open /reset/<token>/confirm within 1 hour", "- The link holds &lt;token&gt;, valid for 1 hour", "- Send <token>.", "- Call resetToken() twice", "- An empty <token></token> is refused", "- See (token) and <token> below", "- A token (one per user) expires", "- <token>", '- The token uses the "JWT" format', "- The token page shows “Expired” in red", '- The "token" expires after 1 hour', '- The token uses "JWT", valid for 15 minutes', '- The "token". Then 2 steps', '- Call "token"; then wait 5 s', "- The user's \"token\" lasts 2 h", '- The token "abc" lasts 2 h', '- A token ("JWT") for 2 users']) assert.deepEqual(redactRequirements(`${kept}\n- Keep\n`), { text: `- ${REDACTED_MARK}\n- Keep\n`, lines: [1] }, kept);
});

test("AT-c16 (Codex PR533-r3, design note \"A code line goes whole\"): no mark around a value in code decides whether it is seen", () => {
  const V = ["correct", "horse"].join("");
  const M = REDACTED_MARK;
  // One line of code with a name anywhere in it goes whole, whatever stands between the name and the value, and also when
  // the value comes first; the next list item is a text of its own and is kept.
  for (const line of [`setToken ("${V}")`, `setToken ( '${V}' )`, `setToken\t(\`${V}\`)`, `"${V}" is the token(s) value`, `login("admin", "${V}") // password`,
    `&lt;password&gt; ${V}`, `<apiKey>${V}</apiKey>`, `{"pw": "${V}"}`, `[secret] ${V}`, `cfg.dbPass = '${V}'`, `ALTER USER app PASSWORD '${V}'`]) {
    for (const [pre, keptPre] of [["- ", "- "], ["  ", "  "], ["1. ", "1. "], ["", ""]]) {
      assert.deepEqual(redactRequirements(`${pre}${line}\n- Keep\n`), { text: `${keptPre}${M}\n- Keep\n`, lines: [1] }, pre + line);
    }
  }
  // A value continued on the next line below a call or tag goes too; a heading, the `Priority:` line or a list item there is kept.
  // Design note "A code paragraph goes whole": the rest of its paragraph goes with it; the next paragraph is kept.
  assert.deepEqual(redactRequirements(`setPassword(\n  "${V}")\nnext\n`), { text: `${M}\n  ${M}\n${M}\n`, lines: [1, 2, 3] });
  assert.deepEqual(redactRequirements(`setPassword(\n  "${V}")\n\nnext\n`), { text: `${M}\n  ${M}\n\nnext\n`, lines: [1, 2] });
  assert.deepEqual(redactRequirements(`<token>\n\n${V}\n</token>\n`), { text: `${M}\n\n${M}\n${M}\n`, lines: [1, 3, 4] });
  for (const own of ["## R-2 — Next", "Priority: Must", "- next item", "2. next item"]) assert.deepEqual(redactRequirements(`- See (token)\n${own}\n`), { text: `- ${M}\n${own}\n`, lines: [1] }, own);
  // In a fenced code block that names a keyword anywhere, every line between the fences goes, also when it is never closed.
  assert.deepEqual(redactRequirements(`\`\`\`\nexport SECRET\n${V}\n\`\`\`\nnext\n`), { text: `\`\`\`\n${M}\n${M}\n\`\`\`\nnext\n`, lines: [2, 3] });
  assert.deepEqual(redactRequirements(`~~~~\n${V}\nAPI key above\n~~~\n${V}2\n`), { text: `~~~~\n${M}\n${M}\n~~~${M}\n${M}\n`, lines: [2, 3, 4, 5] });
  // Codex PR535-r1: a fence after list markers or a quote's `>` is a fence too.
  for (const lead of ["- ", "  - ", "1. ", "> ", "> - ", "* "]) {
    const r = redactRequirements(`${lead}\`\`\`sh\n  export TOKEN\n  ${V}\n  \`\`\`\n- next\n`);
    assert.equal(r.text.includes(V), false, lead);
    assert.deepEqual(r.lines, [1, 2, 3], lead);
    assert.ok(r.text.startsWith(`${lead}\`\`\`${M}\n`), lead);
    assert.ok(r.text.endsWith("- next\n"), lead);
  }
  // Pre-review of the PR535-r1 fix (design note "The parser says what is code"): a content line `- ```` or `> ```` does not
  // close a fence, so the value after it goes too; so do fences the CommonMark parser sees in lists and quotes, indented
  // code and HTML blocks that name a keyword. The fence lines themselves are kept.
  for (const inner of ["- ```", "> ```", "* ```", "1. ```", "    ```", "> - ```"]) {
    for (const outer of ["", "- ", "> "]) {
      const r = redactRequirements(`${outer}\`\`\`sh\n${outer}export TOKEN=\n${outer}${inner}\n${outer}${V}\n${outer}\`\`\`\nnext\n`);
      assert.equal(r.text.includes(V), false, JSON.stringify([outer, inner]));
    }
  }
  assert.deepEqual(redactRequirements(`\`\`\`sh\nexport TOKEN=\n- \`\`\`\n${V}\n\`\`\`\nnext\n`), { text: `\`\`\`${M}\n${M}\n- \`\`\`${M}\n${M}\n\`\`\`\nnext\n`, lines: [1, 2, 3, 4] });
  assert.deepEqual(redactRequirements(`- item\n\n      export TOKEN=\n      ${V}\n\nnext\n`).text.includes(V), false);
  assert.deepEqual(redactRequirements(`Text\n\n    export TOKEN=\n    ${V}\n\nnext\n`), { text: `Text\n\n    ${M}\n    ${M}\n\nnext\n`, lines: [3, 4] });
  assert.deepEqual(redactRequirements(`<pre>\nexport TOKEN=\n${V}\n</pre>\n\nnext\n`), { text: `${M}\n${M}\n${M}\n${M}\n\nnext\n`, lines: [1, 2, 3, 4] });
  assert.equal(redactRequirements(`> \`\`\`sh\n> export TOKEN=\n> ${V}\n> \`\`\`\n\nnext\n`).text.includes(V), false);
  assert.equal(redactRequirements(`\`\`\`\rexport TOKEN=\r${V}\r\`\`\`\r`).text.includes(V), false);
  // Pre-review of ed9adee2: a lone `\r` ends a line for the parser too, and a fence line's info string goes with its block.
  for (const t of [`Note\r\`\`\`\npassword\n${V}\n\`\`\`\n`, `Note\r\`\`\`\rpassword\r${V}\r\`\`\`\r\nnext\n`, `a\r\n\`\`\`\r\ntoken\r\n${V}\r\n\`\`\`\r\n`]) assert.equal(redactRequirements(t).text.includes(V), false, JSON.stringify(t));
  for (const t of [`\`\`\`${V}\nexport PASSWORD\n\`\`\`\n`, `\`\`\`sh ${V}\nexport PASSWORD\n\`\`\`\n`, `- \`\`\`sh ${V}\n  export PASSWORD\n  \`\`\`\n`, `~~~ ${V}\nset_password()\n~~~\n`, `${"> ".repeat(25)}\`\`\`sh ${V}\n${"> ".repeat(25)}export PASSWORD\n\`\`\`\n`]) assert.equal(redactRequirements(t).text.includes(V), false, t);
  assert.deepEqual(redactRequirements(`\`\`\`sh ${V}\nexport PASSWORD\n\`\`\`\nnext\n`), { text: `\`\`\`${M}\n${M}\n\`\`\`\nnext\n`, lines: [1, 2] });
  // Codex PR535-r2: a value start that opens a line reads a `#` word there as a comment, so the line below goes too.
  for (const lead of ["", "  ", "\t"]) assert.deepEqual(redactRequirements(`password:\n${lead}#staging\n${lead}${V}\n`), { text: `password:\n${lead}${M}\n${lead}${M}\n`, lines: [2, 3] }, JSON.stringify(lead));
  assert.deepEqual(redactRequirements(`Token:\n#prod\n${V}\n- next\n`), { text: `Token:\n${M}\n${M}\n- next\n`, lines: [2, 3] });
  // Pre-review of d62b2083: `//`, `--`, `;` and `/*` comments are comments too, on the keyword's line and on the line below.
  for (const c of ["// staging", "-- prod", "; prod", "/* prod */", "//staging"]) {
    for (const t of [`password: ${c}\n  "${V}"\n`, `password: ${c}\r\n  '${V}'\r\n`, `password:\n  ${c}\n  ${V}\n`, `const cfg = {\n  password: ${c}\n    '${V}',\n};\n`]) assert.equal(redactRequirements(t).text.includes(V), false, JSON.stringify(t));
  }
  // Pre-review of d62b2083: a code line takes the lines below it while its brackets are open, the line after a tag's `>`.
  for (const t of [`setPassword(\n  getUser(),\n  "${V}"\n)\n`, `setPassword(\r\n  user,\r\n  '${V}')\r\n`, `setPassword(\n  getUser(),\n\n  "${V}"\n)\n`, `<password\n  id="1">\n  ${V}\n</password>\n`]) assert.equal(redactRequirements(t).text.includes(V), false, JSON.stringify(t));
  assert.deepEqual(redactRequirements(`setToken(\n  a,\n  b\n)\nx\n- next\nkept\n`), { text: `${M}\n  ${M}\n  ${M}\n${M}\n${M}\n- next\nkept\n`, lines: [1, 2, 3, 4, 5] }); // a code paragraph goes whole
  // Codex PR535-r3 (design note "A code paragraph goes whole"): no bracket, arrow or comparison is counted any more; the
  // whole paragraph goes, and an indented paragraph straight after it (a call split by a blank line) goes with it.
  for (const [t, copy, lines] of [
    [`resetToken()\nsetPassword(\n  getUser(),\n  "${V}"\n)\n\nnext\n`, `${M}\n${M}\n  ${M}\n  ${M}\n${M}\n\nnext\n`, [1, 2, 3, 4, 5]],
    [`setPassword(\n  () => user,\n  "${V}"\n)\n\nnext\n`, `${M}\n  ${M}\n  ${M}\n${M}\n\nnext\n`, [1, 2, 3, 4]],
    [`setToken(\n  a > b,\n  "${V}"\n)\n\nnext\n`, `${M}\n  ${M}\n  ${M}\n${M}\n\nnext\n`, [1, 2, 3, 4]],
    [`setToken(a >= b,\n  x,\n  "${V}")\n`, `${M}\n  ${M}\n  ${M}\n`, [1, 2, 3]],
    [`setPassword(\n  getUser(),\n  user\n)\n"${V}"\n\nnext\n`, `${M}\n  ${M}\n  ${M}\n${M}\n${M}\n\nnext\n`, [1, 2, 3, 4, 5]],
    [`setPassword(\n  getUser(),\n\n  "${V}"\n)\n\nnext\n`, `${M}\n  ${M}\n\n  ${M}\n${M}\n\nnext\n`, [1, 2, 4, 5]],
  ]) assert.deepEqual(redactRequirements(t), { text: copy, lines }, JSON.stringify(t));
  // Pre-review of 3f021489 (F1): an indented comment, a C block comment's ` * ` line or a list-like argument inside a call
  // stays in the code's paragraph; only a list item, a `##` heading or `Priority:` at the line start begins a new one.
  for (const t of [`set_password(\n    # staging\n    "${V}"\n)\n`, `set_password(\r\n  # staging\r\n  "${V}"\r\n)\r\n`, `setPassword(\n  /*\n   * staging\n   */\n  "${V}"\n);\n`,
    `setPassword(getUser(),\n  - 1,\n  "${V}")\n`, `setPassword(\n  1. "${V}")\n`, `set_password(\n# staging\n"${V}")\n`]) {
    const r = redactRequirements(`${t}\n- next\n`);
    assert.equal(r.text.includes(V), false, JSON.stringify(t));
    assert.ok(r.text.endsWith("\n- next\n"), JSON.stringify(t));
  }
  // A fence or a code line with no such name, and prose with a keyword but no code mark, keep every byte.
  for (const kept of ["```\nnpm run build\n```\n", "- Call render(view) twice\n- The session token is refreshed on login\n", "- <token>\n- Next item </b>\n".slice(10)]) assert.deepEqual(redactRequirements(kept), { text: kept, lines: [] }, kept);
  assert.deepEqual(redactRequirements("- <token>\n- Next item </b>\n"), { text: `- ${M}\n- Next item </b>\n`, lines: [1] });
});

test("AT-c16 (pre-review of 447b7fa9): a value in full-width or CJK brackets or quotes is a code mark too", () => {
  const V = ["demo", "42"].join("");
  for (const [o, c] of [["（", "）"], ["【", "】"], ["［", "］"], ["『", "』"], ["＂", "＂"]]) {
    const r = redactRequirements(`- API token${o}${V}${c}\n- Keep\n`);
    assert.equal(r.text.includes(V), false, o);
    assert.ok(r.text.endsWith("- Keep\n"), o);
  }
});

test("AT-c16 (Codex PR518-r2): the repo copy of a text the store accepts is never too long for the selection", () => {
  const limit = (file) => Number(/export const MAX_REQUIREMENTS_TEXT = ([0-9_]+);/.exec(readFileSync(new URL(file, import.meta.url), "utf8"))[1].replaceAll("_", ""));
  assert.equal(limit("../../selector/src/prompts.ts"), MAX_COPY);
  assert.equal(limit("../../../apps/api/src/requirements-store.ts"), MAX_COPY);
  const tail = "\nPassword: x\n";
  const full = redactRequirements("a ".repeat((MAX_COPY - tail.length) / 2).padEnd(MAX_COPY - tail.length, "a") + tail);
  assert.equal(full.text.length, MAX_COPY);
  assert.ok(full.text.endsWith(`\nPassword: ${SHORT_MARK}\n`));
  // Every line or every word a value, a private key at the end, no line end: never longer than the approved text.
  for (const unit of ["pwd:x\n", "sk-a ", "sk-a\n", "pwd=\n|\nx\n", "a://@ "]) {
    for (const end of ["", "\n", PEM]) {
      const text = (unit.repeat(MAX_COPY / 4).slice(0, MAX_COPY - end.length - 1) + (end.startsWith("-") ? "\n" : "x") + end);
      assert.equal(text.length, MAX_COPY);
      const r = redactRequirements(text);
      assert.ok(r.text.length <= MAX_COPY && r.lines.length > 0 && !r.text.includes("sk-a"), JSON.stringify([unit, end, r.text.length]));
    }
  }
  // Below the limit the mark is the long one, also when the copy grows.
  assert.equal(redactRequirements("Password: x\n").text, `Password: ${REDACTED_MARK}\n`);
});

test("AT-c16 (Codex PR535-r1): with the one-character mark, no whole-line mark makes the copy longer, also on lines that are only a list marker", () => {
  const body = "- \n".repeat(60_000);
  const text = `\`\`\`\nTOKEN\n${body}\`\`\`\n`.padEnd(MAX_COPY, "x");
  const r = redactRequirements(text);
  assert.ok(r.text.length <= text.length, `${r.text.length} > ${text.length}`);
  assert.ok(r.text.length <= MAX_COPY);
  assert.equal(redactRequirements("```\nTOKEN\n- \n```\n").text, `\`\`\`\n${REDACTED_MARK}\n- ${REDACTED_MARK}\n\`\`\`\n`);
});

test("F1: the redaction takes bounded time on a long text (Codex PR516-r3)", () => {
  for (const run of ["a".repeat(200_000), "a1".repeat(100_000), "pass'1".repeat(33_000), "password>" + " ".repeat(199_000), "pwd> <![CDATA[1".repeat(13_000), 'pwd"1'.repeat(40_000), 'token("1'.repeat(25_000), 'token "a" ' + "pwd\"1".repeat(39_000), "token is ".repeat(22_000), "token is" + " ".repeat(190_000), "--token".repeat(28_000), "--token.".repeat(25_000), "-".repeat(200_000), `${"-a.".repeat(66_000)} x`, "-token ".repeat(28_000), ...["-pass", "--key", "--pw=", "--token", "--api-key", "--token=", "--pass:"].map((u) => `${u.repeat(180_000 / u.length)} x`), "api ".repeat(50_000), "api%20".repeat(33_000), "secret access ".repeat(14_000), "authorization  ".repeat(13_000), "password]]]".repeat(18_000), "$".repeat(200_000), "$$$$$$- ".repeat(25_000), "--pass ".repeat(28_000), "token |".repeat(28_000), "password:\n|\n".repeat(16_000), "password%20".repeat(18_000), `sk-${"a-".repeat(99_000)}`, "ask-".repeat(50_000), "sk-a".repeat(50_000), "token: --token \\\\\n".repeat(12_000), "secret  ".repeat(25_000), "ab1".repeat(70_000), "sk-".repeat(70_000), "Basic ".repeat(35_000), "x://".repeat(50_000), "password=".repeat(25_000), "eyJ".repeat(66_666), `${"eyJ".repeat(66_666)}.`, "password= ".repeat(20_000), "<password>a".repeat(18_000), "token('a ".repeat(22_000), "<token".repeat(33_000), "<token> ".repeat(25_000), "token(".repeat(33_000), "token(a".repeat(28_000), "\"token\",".repeat(22_000), "token\"a".repeat(28_000), "token>>>>".repeat(22_000), `${"token>".repeat(100)}${"a".repeat(199_000)}`, "a:".repeat(100_000), "key ".repeat(50_000), "key is ".repeat(28_000), "key=".repeat(50_000), "pw_1".repeat(50_000), "key_a".repeat(40_000), "pass(a".repeat(33_000), "key (a) ".repeat(25_000), "pw-".repeat(66_000), "aB1/".repeat(50_000), "a+".repeat(100_000), "a://b:".repeat(30_000), "\\_".repeat(100_000), "&amp;".repeat(40_000), "-----BEGIN ".repeat(18_000), "token:\n".repeat(25_000), "password ".repeat(22_000), `password${"x".repeat(199_000)}`, `secret${" a".repeat(99_000)}`, "secret access ".repeat(14_000), "--a-b-c-d-e-f-g-h ".repeat(11_000), `--${"x".repeat(199_990)}token  v`, "\r```\r".repeat(40_000), "\r```\rtoken(\r".repeat(15_000), "> ".repeat(100_000), "- ```sh\n".repeat(25_000), "<pre>\n".repeat(33_000)]) {
    const t0 = performance.now();
    redactRequirements(run);
    assert.ok(performance.now() - t0 < 2000, `${run.slice(0, 6)}… took too long`);
  }
});
