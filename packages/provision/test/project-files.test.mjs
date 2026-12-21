// S5-c2-c1 (docs/modules/S5.md, rule 23; AT-c11, AT-c12): DevOS's own files on a project's main, over the fake GitHub.
import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { CoreRepo, GitHubClient, PROJECT_FILE, ProviderError, allowAll, MemoryStore, blobSha, commitProjectFiles, githubRepoStep, runProvision } from "../dist/index.js";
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
