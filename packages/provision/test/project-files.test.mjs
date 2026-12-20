// S5-c2-c1 (docs/modules/S5.md, rule 23; AT-c11, AT-c12): DevOS's own files on a project's main, over the fake GitHub.
import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { CoreRepo, GitHubClient, PROJECT_FILE, ProviderError, StepError, allowAll, MemoryStore, blobSha, commitProjectFiles, looksLikeSecret, coreTemplateFiles, githubCoreStep, githubRepoStep, projectFilesStep, runProvision } from "../dist/index.js";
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

test("AT-c11/AT-c16: a ref write whose reply cannot be parsed is settled by main, never a final error (Codex PR516-r1)", async () => {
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
  // F1 (Codex PR514-r1): the analyst's AT5 spec keeps a token in the stored text; it is refused before any blob is made.
  for (const leak of ["- Which payment provider should we pay for? Our old token: zq81Lm0pXr", "key ghp_abcdefghijklmnopqrstuvwxyz0123", "DB_PASSWORD=s3cr3tpass", "API_KEY:\n\n    abcd1234efgh",
    // Codex PR514-r2: the analyst's inert Markdown escapes `_` (and makes `&` an entity), as the stored text holds it.
    "### FR-1 — Pay with key ghp\\_abcdefghijklmnopqrstuvwxyz0123", "github\\_pat\\_abcdefghijklmnopqrstuvwx", "lin\\_api\\_abcdefghijklmnop1", "DB\\_PASSWORD=s3cr3t&amp;pass",
    ...KEYED, ...SHAPED]) {
    const secret = provisioned(async () => ({ ...TEXTS, requirements: `# Approved\n\n${leak}\n` }));
    await assert.rejects(secret.run(), (e) => e instanceof StepError && e.code === "requirements_contain_secret" && !e.retryable && !e.message.includes("zq81Lm0pXr"));
    assert.equal(secret.text(REQ), undefined);
    assert.equal(secret.text(INDEX), undefined, "no file of the step is committed");
    assert.ok(![...secret.fake.gitOf(FULL).blobs.values()].some((b) => b.toString().includes(leak)), "no blob holds the text");
  }
  // The refusal is final, so ordinary requirement lines are not taken for secrets.
  const plain = provisioned(async () => ({ ...TEXTS, requirements: "# Approved\n\n- Password: minimum 12 characters\n- Session token: expires after 12h\n- A risk-assessment-framework page\n- token\\_ttl: 3600s\n- password\\_min\\_length = 12\n- Rotate the API key: every 90 days\n- Calls send an Authorization: Bearer token header\n- The DSN has the form postgres://user:password@host/db\n- Use HTTP Basic auth for the admin page\n- Basic create/read/update/delete for tasks\n- Basic Internationalization support\n- xoxo-hugs-and-kisses-card template\n- Skills page lists the npm\\_ and sk\\_ prefixes\n" }));
  assert.equal((await plain.run())[2].outcome, "created");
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

test("F1: the secret check takes bounded time on a long text (Codex PR516-r3)", () => {
  for (const run of ["a".repeat(200_000), "ab1".repeat(70_000), "sk-".repeat(70_000), "Basic ".repeat(35_000), "x://".repeat(50_000), "password=".repeat(25_000), "eyJ".repeat(66_666), `${"eyJ".repeat(66_666)}.`]) {
    const t0 = performance.now();
    looksLikeSecret(run);
    assert.ok(performance.now() - t0 < 2000, `${run.slice(0, 6)}… took too long`);
  }
});
