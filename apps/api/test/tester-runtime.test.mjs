// M3.3-c2-b-2d (docs/modules/M3.3.md, decision 20; AT10): the Tester's wiring, with the real @devos/tester jobs and
// stores over a small in-memory table, a stand-in launcher and the real decision of @devos/release. The folders with
// real git are proved in packages/tester/test/run-folders.test.mjs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { parse } from "yaml";
import * as realTester from "@devos/tester";
import { releaseStep } from "@devos/release";
import { buildTester, remoteOf, LAUNCHER_SOCKET, WORKTREE_ROOT, TESTER_STOP_MS } from "../dist/tester-runtime.js";
import { createApp } from "../dist/app.js";

const PID = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const SHA = "a".repeat(40);
const MAIN = "b".repeat(40);
const TOKEN = "stand-in-value";
const read = (f) => readFileSync(new URL(`../../../${f}`, import.meta.url), "utf8");
const until = async (f) => { for (let i = 0; i < 1000; i++) { if (await f()) return; await new Promise((r) => setTimeout(r, 5)); } assert.fail("never"); };

const planOf = (...ids) => JSON.stringify(realTester.testPlan({
  contractTests: JSON.stringify(ids.map((id) => ({ id, requirementIds: ["FR-1"], command: ["node", `${id}.mjs`], cwd: ".", timeoutSec: 60 }))), selected: [],
}));

/** One project, its repository row and the evidence table, as the wiring's queries see them. */
function database(project = {}) {
  const d = {
    project: { id: PID, stage: "building", pausedAt: null, archivedAt: null, ...project },
    repos: [{ projectId: PID, provider: "github", kind: "repo", status: "active", deletedAt: null, externalId: "kk/devos-demo" }],
    evidence: [], outputs: [],
  };
  const fits = (row, where) => Object.entries(where).every(([k, v]) => (v && typeof v === "object" && "in" in v ? v.in.includes(row[k]) : row[k] === v));
  const tx = {
    $queryRaw: async () => [],
    $executeRaw: async (s, ...v) => { if (s.join("?").includes('"test_output"')) d.outputs.push(v); return 1; },
    project: { findFirst: async ({ where }) => (fits(d.project, where) ? { id: d.project.id } : null) },
    resource: { findMany: async ({ where, take }) => d.repos.filter((r) => fits(r, where)).slice(0, take) },
    commit: { findUniqueOrThrow: async ({ where }) => ({ id: JSON.stringify(where.projectId_sha) }) },
    testEvidence: {
      create: async ({ data }) => { d.evidence.push(data); },
      findMany: async ({ where }) => d.evidence.filter((r) => r.commitId === JSON.stringify(where.commit)),
    },
  };
  return Object.assign(d, { db: { $transaction: async (fn) => fn(tx) } });
}

/** A launcher whose runs end at once: the install with 0, a test with `exits[its file]`, or never when that is missing. */
function world(t, { exits = {}, project } = {}) {
  const root = mkdtempSync(path.join(os.tmpdir(), "tester-rt-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const w = { root, d: database(project), remotes: [], started: [], cancelled: [], sockets: [], logs: [], sweeps: 0 };
  const runs = new Map();
  class LauncherClient {
    constructor(p) { w.sockets.push(p); }
    async start(req) {
      w.started.push(req);
      const dir = path.join(root, req.worktree);
      const c = JSON.parse(readFileSync(path.join(dir, "command.json"), "utf8"));
      const code = c.install ? 0 : exits[c.command[1]];
      writeFileSync(path.join(dir, "output.log"), `ran ${c.install ? "install" : c.command[1]}\n`);
      runs.set(req.runId, code === undefined ? { state: "running", reason: null } : { state: "ended", reason: "exited", exitCode: code });
      return { ok: true };
    }
    async status(id) { return runs.get(id) ?? null; }
    async cancel(id) { w.cancelled.push(id); if (runs.get(id)?.reason === null) runs.set(id, { state: "ended", reason: "cancel" }); }
  }
  class FolderRoot {
    constructor(o) { w.at = o.root; }
    of(remote) {
      const make = (name) => { const dir = path.join(root, name); mkdirSync(path.join(dir, "repo"), { recursive: true }); return dir; };
      return {
        make: async (name) => { w.remotes.push(await remote()); return make(name); },
        copy: async (_from, name) => make(name),
        remove: async (name) => rmSync(path.join(root, name), { recursive: true, force: true }),
        leave: () => {},
      };
    }
    async sweep(cancel, signal) { assert.ok(signal instanceof AbortSignal, "a stop reaches the sweep"); w.sweeps++; await cancel("left-over"); return []; }
  }
  w.build = (o = {}) => buildTester({
    load: async () => ({ tester: { ...realTester, FolderRoot }, sandbox: { LauncherClient } }),
    db: w.d.db, vault: { reveal: async (n) => (n === "github_token" ? TOKEN : null) }, timeoutMs: 500, env: { DEVOS_GITHUB_OWNER: "kk" }, log: (e) => w.logs.push(e), ...o,
  });
  return w;
}

/** M3.5's question about one module that is handed off on `SHA`, with everything but the tests green. */
const stepWith = (tests) => releaseStep({
  main: MAIN, merging: null, preview: null,
  modules: [{ id: "m1", dependsOn: [], status: "handed_off", head: SHA, hasMain: true, mergedSha: null }],
  evidence: (sha) => (sha === SHA ? { tests, readiness: "green", review: "green" } : { tests: "none", readiness: "none", review: "none" }),
});

test("AT10: a failing test blocks the module: M3.5 sends it back and never merges it, whatever else is green", async (t) => {
  const w = world(t, { exits: { "AT1.mjs": 0, "AT2.mjs": 1 } });
  const tester = await w.build();
  const plan = planOf("AT1", "AT2");
  assert.equal(await tester.tests(PID, SHA, plan), "none");
  assert.deepEqual(stepWith("none"), { step: "test", module: "m1", sha: SHA });
  assert.deepEqual(tester.start({ projectId: PID, projectSlug: "demo", sha: SHA, plan }), { state: "running" });
  assert.equal(await tester.tests(PID, SHA, plan), "running");
  assert.deepEqual(stepWith("running"), { step: "wait", for: "tests", sha: SHA });
  await until(() => w.logs.some((e) => e.msg === "tester-done"));
  assert.equal(await tester.tests(PID, SHA, plan), "red");
  assert.deepEqual(stepWith(await tester.tests(PID, SHA, plan)), { step: "fix", module: "m1", sha: SHA, reason: "tests" });
  // The same module with no failing test goes on.
  const g = world(t, { exits: { "AT1.mjs": 0, "AT2.mjs": 0 } });
  const green = await g.build();
  green.start({ projectId: PID, projectSlug: "demo", sha: SHA, plan });
  await until(async () => (await green.tests(PID, SHA, plan)) === "green");
  assert.deepEqual(stepWith(await green.tests(PID, SHA, plan)), { step: "merge", module: "m1", sha: SHA });
});

test("a job uses the launcher's socket, the worktree root, the project's own repository and the token, and stores its output as that project's", async (t) => {
  const w = world(t, { exits: { "AT1.mjs": 0 } });
  const tester = await w.build();
  assert.deepEqual([w.sockets, w.at, w.started.length, w.sweeps], [[LAUNCHER_SOCKET], WORKTREE_ROOT, 0, 0], "building it starts nothing");
  tester.start({ projectId: PID, projectSlug: "demo", sha: SHA, plan: planOf("AT1") });
  await until(() => w.logs.some((e) => e.msg === "tester-done"));
  assert.deepEqual(w.remotes, [remoteOf("kk/devos-demo", "kk", TOKEN)], "one checkout for the job");
  assert.deepEqual(w.started.map((s) => [s.projectSlug, s.role]), [["demo", "tester"], ["demo", "tester"]], "the install and the test");
  assert.ok(w.sweeps === 1 && w.cancelled.includes("left-over"), "the sweep asks the launcher about each run");
  assert.deepEqual(w.d.outputs.map((v) => [v[1], v[2]]), [[PID, "ran install\n"], [PID, "ran AT1.mjs\n"]]);
  assert.equal(JSON.parse(w.d.evidence[0].evidenceRow).outputRef, `output:${w.d.outputs[1][0]}`);
  assert.ok(!JSON.stringify([w.logs, w.d.evidence]).includes(TOKEN));
});

test("a project that is paused, archived, purged or not yet provisioned starts no sandbox, and one without exactly one live repository gets no checkout", async (t) => {
  const tries = async (w, reason) => {
    const tester = await w.build();
    tester.start({ projectId: PID, projectSlug: "demo", sha: SHA, plan: planOf("AT1") });
    await until(() => w.logs.length > 0);
    assert.deepEqual(w.logs, [{ level: "warn", msg: "tester-no-result", projectId: PID, reason }]);
    assert.deepEqual([w.started, w.d.evidence], [[], []]);
  };
  for (const p of [{ pausedAt: new Date() }, { archivedAt: new Date() }, { stage: "archived" }, { stage: "purged" }, { stage: "intake" }, { stage: "provisioning" }]) {
    await tries(world(t, { project: p }), "project-stopped");
  }
  for (const repos of [[], [{ projectId: OTHER }], [{ status: "deleted" }], [{ deletedAt: new Date() }], [{ provider: "coolify" }], [{}, {}], [{ externalId: "someone/devos-demo" }]]) {
    const w = world(t);
    const own = w.d.repos[0];
    w.d.repos = repos.map((r) => ({ ...own, ...r }));
    await tries(w, "checkout-failed");
  }
});

test("git is given GitHub's fixed host and the repository's name only, and reads the token from its environment", () => {
  const r = remoteOf("KK/devos-demo.x", "kk", TOKEN);
  assert.equal(r.url, "https://github.com/KK/devos-demo.x.git");
  const header = (url) => { try { return execFileSync("git", ["config", "--get-urlmatch", "http.extraHeader", url], { encoding: "utf8", env: { PATH: process.env.PATH, HOME: "/nonexistent", GIT_CONFIG_NOSYSTEM: "1", ...r.env }, cwd: os.tmpdir() }).trim(); } catch { return null; } };
  assert.equal(header(r.url), `Authorization: Basic ${Buffer.from(`x-access-token:${TOKEN}`).toString("base64")}`);
  for (const other of ["https://github.com.example.com/kk/x.git", "https://example.com/kk/x.git", "http://github.com/kk/x.git"]) assert.equal(header(other), null, other);
  for (const bad of ["other/x", "kk", "kk/", "kk/..", "kk/.", "kk/a/b", "kk/a b", "kk/a?b", "kk/a#b", "kk/a@b", "kk/a\n", "kk@example.com/x", "/x", ""]) assert.throws(() => remoteOf(bad, "kk", TOKEN), { message: "tester-repo-invalid" }, bad);
});

test("without a vault, an owner or its modules the Tester is off, with a fixed code, and not asked for it says nothing", async (t) => {
  for (const [o, code] of [
    [{ vault: null }, "tester-vault-not-configured"], [{ env: {} }, "tester-github-owner-not-set"], [{ load: async () => { throw new Error(TOKEN); } }, "tester-load-failed"],
  ]) {
    const w = world(t);
    assert.equal(await w.build(o), null);
    assert.deepEqual(w.logs, [{ level: "warn", msg: "tester-off", code }]);
  }
  const w = world(t);
  assert.equal(await w.build({ load: undefined }), null);
  assert.deepEqual(w.logs, []);
});

test("a stop cancels the running test, stores nothing, starts nothing more, and never waits past its limit", async (t) => {
  const w = world(t);
  const tester = await w.build();
  tester.start({ projectId: PID, projectSlug: "demo", sha: SHA, plan: planOf("AT1") });
  await until(() => w.started.length === 2);
  await tester.stop();
  assert.ok(w.cancelled.includes(w.started[1].runId));
  assert.deepEqual(w.d.evidence, []);
  assert.deepEqual(tester.start({ projectId: PID, projectSlug: "demo", sha: MAIN, plan: planOf("AT1") }), { state: "idle" });
  const stuck = await w.build({ stopMs: 20, load: async () => ({ tester: { ...realTester, FolderRoot: class {}, TesterJobs: class { stop() { return new Promise(() => {}); } } }, sandbox: { LauncherClient: class {} } }) });
  await stuck.stop();
});

test("the app waits for onShutdown before it has closed", async () => {
  let done = false;
  const app = await createApp({
    config: { sessionKey: Buffer.alloc(32, 1), secureCookies: false, allowedOrigins: [], kkLogin: "kk@example.com", outboundTimeoutMs: 500 },
    identity: { resolve: async () => null }, log: () => {}, onShutdown: async () => { await new Promise((r) => setTimeout(r, 50)); done = true; },
  });
  await app.init();
  await app.close();
  assert.equal(done, true);
});

test("the API's container has what the wiring names: the two mounts, git, and time to stop", () => {
  const api = parse(read("deploy/compose.yaml"), { merge: true }).services.api;
  const at = (target) => api.volumes.find((v) => v.target === target);
  assert.ok(at(path.dirname(LAUNCHER_SOCKET)));
  assert.equal(at(WORKTREE_ROOT).source, WORKTREE_ROOT);
  assert.equal(JSON.parse(read("scripts/server/sandboxd/catalogue.json")).worktreeRoot, WORKTREE_ROOT);
  assert.ok(Number(/^(\d+)s$/.exec(api.stop_grace_period)[1]) * 1000 > TESTER_STOP_MS);
  const stages = read("Dockerfile").split(/^FROM /m);
  const withGit = stages.filter((s) => /apt-get install[^\n]* git\b/.test(s));
  assert.equal(withGit.length, 1);
  assert.match(withGit[0], /^runtime AS api\n/);
  const users = [...withGit[0].matchAll(/^USER (\S+)$/gm)].map((m) => m[1]);
  assert.equal(users.at(-1), "node");
});
