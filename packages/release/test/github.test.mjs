// M3.5-b acceptance tests AT6 and AT7 (docs/modules/M3.5.md), against a fake GitHub behind the Transport port.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ReleaseRepo, ReleaseGitHubError } from "../dist/index.js";

const sha = (c) => c.repeat(40);
const MAIN = sha("0"), HEAD = sha("a"), OTHER = sha("b");
const http = (status) => Object.assign(new Error("http"), { status });

/** `patch(gh)` and `merge(gh)` say what the write does; every request is kept. */
function fake({ main = MAIN, patch = (gh, b) => { gh.main = b.sha; return { status: 200, body: {} }; }, merge, compare } = {}) {
  const gh = {
    main, calls: [],
    async get(path) {
      gh.calls.push(`GET ${path}`);
      if (path === "/repos/kk/devos-x/git/ref/heads/main") return { status: 200, body: { object: { type: "commit", sha: gh.main } } };
      return compare;
    },
    async write(method, path, body) {
      gh.calls.push(`${method} ${path} ${JSON.stringify(body)}`);
      return method === "PATCH" ? patch(gh, body) : merge();
    },
  };
  gh.repo = new ReleaseRepo(gh, "kk", "devos-x");
  gh.writes = () => gh.calls.filter((c) => !c.startsWith("GET "));
  return gh;
}

test("AT6: taking main into a module's branch is updated, unchanged or a conflict; anything else is an error, sent once", async () => {
  const take = (merge) => { const gh = fake({ merge }); return [gh, gh.repo.takeMain("build/m1", MAIN)]; };
  const [gh, done] = take(() => ({ status: 201, body: { sha: HEAD } }));
  assert.deepEqual(await done, { result: "updated", head: HEAD });
  assert.deepEqual(gh.calls, [`POST /repos/kk/devos-x/merges ${JSON.stringify({ base: "build/m1", head: MAIN, commit_message: "Take main into build/m1" })}`]);
  assert.deepEqual(await take(() => ({ status: 204, body: null }))[1], { result: "unchanged" });
  assert.deepEqual(await take(() => { throw http(409); })[1], { result: "conflict" });
  for (const answer of [{ status: 201, body: {} }, { status: 201, body: null }, { status: 200, body: { sha: HEAD } }, { status: 202, body: null }]) {
    const [g, p] = take(() => answer);
    await assert.rejects(p, ReleaseGitHubError);
    assert.equal(g.writes().length, 1);
  }
  for (const status of [404, 422, 500, undefined]) {
    const [g, p] = take(() => { throw http(status); });
    await assert.rejects(p, (e) => e.status === status);
    assert.equal(g.writes().length, 1);
  }
  // Only a module's own branch, and only a commit, reach GitHub.
  const g = fake();
  for (const b of ["main", "refs/heads/main", "build/", "build/../main", "build/a b"]) await assert.rejects(g.repo.takeMain(b, MAIN), /release-branch-invalid/);
  await assert.rejects(g.repo.takeMain("build/m1", "main"), /release-sha-invalid/);
  assert.deepEqual(g.calls, []);
});

test("AT7: main moves only from where the merge was decided, only forward, and only to the given commit", async () => {
  const ok = fake();
  assert.equal(await ok.repo.moveMain(MAIN, HEAD), "moved");
  assert.equal(ok.main, HEAD);
  assert.deepEqual(ok.writes(), [`PATCH /repos/kk/devos-x/git/refs/heads/main ${JSON.stringify({ sha: HEAD, force: false })}`]);

  const again = fake({ main: HEAD }); // the crash came after the move
  assert.equal(await again.repo.moveMain(MAIN, HEAD), "moved");
  assert.deepEqual(again.writes(), []);

  const elsewhere = fake({ main: OTHER });
  assert.equal(await elsewhere.repo.moveMain(MAIN, HEAD), "main_moved");
  assert.deepEqual(elsewhere.writes(), []);
  await assert.rejects(fake().repo.moveMain(MAIN, "HEAD"), /release-sha-invalid/);
});

test("AT7: a refusal changes nothing; a lost answer is settled by reading main, never by a second write", async () => {
  const move = async (patch) => { const gh = fake({ patch }); const r = await gh.repo.moveMain(MAIN, HEAD).catch((e) => e); assert.equal(gh.writes().length, 1); return [r, gh.main]; };
  assert.deepEqual(await move(() => { throw http(422); }), ["refused", MAIN]);
  assert.deepEqual(await move((gh) => { gh.main = OTHER; throw http(422); }), ["main_moved", OTHER]);
  for (const status of [undefined, 500, 502]) {
    assert.deepEqual(await move((gh) => { gh.main = HEAD; throw http(status); }), ["moved", HEAD]);
    const [e, main] = await move(() => { throw http(status); });
    assert.ok(e instanceof Error); // not known yet: the merge stays open
    assert.equal(main, MAIN);
  }
  // Moved, and moved on by somebody else before anyone looked: this merge still happened.
  assert.deepEqual(await move((gh) => { gh.main = OTHER; return { status: 200, body: { object: { sha: HEAD } } }; }), ["moved", OTHER]);
  for (const status of [403, 404, 409]) assert.equal((await move(() => { throw http(status); }))[0].status, status); // stays open
  const [e] = await move(() => ({ status: 200, body: {} })); // said yes, did nothing
  assert.ok(e instanceof ReleaseGitHubError);
});

test("hasMain reads the comparison; an answer that is not one is an error, never false", async () => {
  const at = (status, code = 200) => fake({ compare: { status: code, body: { status } } }).repo.hasMain(MAIN, HEAD);
  assert.deepEqual([await at("ahead"), await at("identical"), await at("behind"), await at("diverged")], [true, true, false, false]);
  await assert.rejects(at(undefined), ReleaseGitHubError);
  await assert.rejects(at("ahead", 404), ReleaseGitHubError);
  assert.throws(() => new ReleaseRepo(fake(), "kk/x", "r"), /release-repo-invalid/);
});
