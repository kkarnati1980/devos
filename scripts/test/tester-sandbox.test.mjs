// M3.3-c2-a (docs/modules/M3.3.md, decisions 8, 11, 12 and 13; AT9 through the launcher client): the Tester's sandbox port
// with the real launcher behind its real socket. Only `docker` is a stand-in: its `start` runs the role image's entry point
// as a process on the mounted folder, so every command, exit code and output here is a real one.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Launcher, LauncherClient, LauncherError, sandboxEnv } from "../../packages/sandbox/dist/index.js";
import { capped, wholeTokens, evidenceFor, installedSandbox, launcherSandbox, parseEvidence, runPlan, testPlan, testsOn } from "../../packages/tester/dist/index.js";

const ENTRY = fileURLToPath(new URL("../../packages/tester/dist/entry-main.js", import.meta.url));
const img = (n) => `ghcr.io/devos/${n}@sha256:${"a".repeat(64)}`;
const SHA = "b".repeat(40);
const OPT = { timeout: 60_000 };
const until = async (f) => { for (let i = 0; i < 1000; i++) { if (f()) return; await new Promise((r) => setTimeout(r, 5)); } assert.fail("never"); };

/** Launcher, socket, folders and port. `repo(dir)` fills a checkout; `docker(argv)` may answer a call itself. */
async function world(t, { repo = () => {}, docker = () => null, opt = {}, client: wrap = (c) => c, registry } = {}) {
  const root = mkdtempSync(path.join(os.tmpdir(), "tsb-"));
  const work = path.join(root, "w");
  mkdirSync(work);
  const sock = path.join(root, "s.sock");
  const ok = { code: 0, stdout: "", timeout: false };
  const boxes = new Map();
  const creates = [];
  const run = async (argv) => {
    const b = await docker(argv);
    if (b) return b;
    const name = argv.at(-1);
    if (argv[0] === "image") return { ...ok, stdout: JSON.stringify({ Env: [] }) };
    if (argv[0] === "create" && argv.includes("--workdir")) {
      creates.push(argv);
      boxes.set(argv[argv.indexOf("--name") + 1], { dir: /source=([^,]+),target=\/work$/.exec(argv.find((a) => a.endsWith(",target=/work")))[1] });
    }
    if (argv[0] === "start" && boxes.has(name)) {
      const box = boxes.get(name);
      box.child = spawn(process.execPath, [ENTRY, box.dir, ...(registry ? [registry] : [])], { detached: true, stdio: "ignore", env: { PATH: process.env.PATH, HOME: root } });
      box.over = new Promise((r) => box.child.once("exit", (c) => r({ ...ok, stdout: `${c ?? 137}\n` })));
    }
    if (argv[0] === "wait") return boxes.get(argv[1]).over;
    // As Docker: the whole container goes, not only its first process.
    if (argv[0] === "rm") for (const n of argv.slice(2)) { const c = boxes.get(n)?.child; if (c) { try { process.kill(-c.pid, "SIGKILL"); } catch { /* gone */ } } }
    return ok;
  };
  const launcher = new Launcher({
    catalogue: { images: { builder: img("b"), tester: img("t"), architect: img("a"), probe: img("q") }, proxyImage: img("p"), hosts: { builder: [], tester: [], architect: [], probe: [] }, caps: { wallMinutes: 45, memoryMb: 2048, cpus: 2, pids: 512, concurrent: 2 }, worktreeRoot: work, modelKeyFile: "/root/.devos/sandbox/model-key" },
    docker: run, keys: { async put() {}, async remove() {} }, log: () => {}, settleMs: 5, callTimeoutMs: 2_000,
  });
  const server = launcher.server();
  await new Promise((r) => server.listen(sock, r));
  const saved = [];
  const made = [];
  const client = wrap(new LauncherClient(sock, { askMs: 2_000, startMs: 10_000, cancelMs: 5_000, pollMs: 10 }), launcher);
  const copies = [];
  const options = {
    launcher: client, projectSlug: "demo-app", pollMs: 10,
    folders: {
      async make(w, sha) { made.push([w, sha]); const d = path.join(work, w); mkdirSync(path.join(d, "repo"), { recursive: true }); repo(path.join(d, "repo"), d); return d; },
      async remove(w) { rmSync(path.join(work, w), { recursive: true, force: true }); },
    },
    async saveOutput(_id, text) { saved.push(text); return `artifact:${saved.length}`; },
    ...opt,
  };
  options.folders.copy ??= async (from, w) => { copies.push(from); const d = path.join(work, w); mkdirSync(d); cpSync(path.join(work, from, "repo"), path.join(d, "repo"), { recursive: true, verbatimSymlinks: true }); return d; };
  const sandbox = launcherSandbox(options);
  t.after(async () => { for (const b of boxes.values()) if (b.child) try { process.kill(-b.child.pid, "SIGKILL"); } catch { /* gone */ } await new Promise((r) => server.close(r)); rmSync(root, { recursive: true, force: true }); });
  return { sandbox, installed: () => installedSandbox(options), copies, launcher, saved, made, creates, left: () => readdirSync(work), root, boxes };
}
const entry = (code, more = {}) => ({ id: "AT1", module: null, requirementIds: ["FR-1"], command: ["node", "-e", code], cwd: ".", timeoutSec: 60, ...more });

test("AT9 through the launcher: each test runs its own argv in its own fresh checkout of the SHA, one row per test", OPT, async (t) => {
  const w = await world(t, { repo: (d) => { mkdirSync(path.join(d, "pkg")); writeFileSync(path.join(d, "pkg", "ok.mjs"), "import fs from 'node:fs'; if (fs.existsSync('../mark')) process.exit(9); fs.writeFileSync('../mark', ''); console.log(JSON.stringify(process.argv.slice(2)));"); } });
  const plan = JSON.stringify(testPlan({
    contractTests: JSON.stringify([
      { id: "AT1", command: ["node", "ok.mjs", "a b", "$(id)", ";", ""], cwd: "pkg", requirementIds: ["FR-1"] },
      { id: "AT2", command: ["node", "ok.mjs"], cwd: "pkg", requirementIds: ["FR-1"], timeoutSec: 1800 },
      { id: "AT3", command: ["node", "-e", "console.error('no'); process.exit(3)"], cwd: ".", requirementIds: ["FR-1"] },
      { id: "AT4", command: ["cargo", "test"], cwd: "missing", requirementIds: ["FR-1"] },
    ]),
    selected: [],
  }));
  const rows = [];
  const store = { async record(_p, row) { assert.ok(parseEvidence(row)); rows.push(row); }, async evidenceOn() { return `[${rows.join(",")}]`; } };
  assert.deepEqual(await runPlan({ projectId: "11111111-1111-4111-8111-111111111111", sha: SHA, plan }, { store, sandbox: w.sandbox }), { status: "done" });
  // AT2 would end with 9 in AT1's folder.
  assert.deepEqual(rows.map((r) => JSON.parse(r)).map((r) => [r.testId, r.passed, r.exitCode, r.outputRef]), [["AT1", true, 0, "artifact:1"], ["AT2", true, 0, "artifact:2"], ["AT3", false, 3, "artifact:3"], ["AT4", false, 127, "artifact:4"]]);
  assert.equal(testsOn(SHA, plan, await store.evidenceOn()), "red");
  assert.deepEqual(w.saved, ['["a b","$(id)",";",""]\n', "[]\n", "no\n", ""]);
  assert.equal(new Set(w.made.map(([d]) => d)).size, 4);
  assert.ok(w.made.every(([, sha]) => sha === SHA));
  assert.ok(w.creates.every((a) => a.at(-1) === img("t")), "the tester role's image");
  assert.deepEqual(w.left(), [], "every folder is removed");
});

test("AT9 the test's own limit ends it: timed out, not passed, with what it printed before", OPT, async (t) => {
  const w = await world(t, { opt: { secondMs: 60 } });
  const end = await w.sandbox(SHA, entry("console.log('so far'); setInterval(() => {}, 1000)"));
  assert.deepEqual(end, { kind: "ended", exitCode: null, timedOut: true, outputRef: "artifact:1" });
  assert.deepEqual(w.saved, ["so far\n"]);
  assert.deepEqual(w.left(), []);
  const row = evidenceFor(SHA, JSON.stringify(entry("1")), JSON.stringify({ exitCode: end.exitCode, timedOut: end.timedOut, signal: null, error: null, outputRef: end.outputRef }));
  assert.equal(row.passed, false);
});

test("decision 14: a pass that came after the limit is a timeout, or no result when nobody saw it in time", OPT, async (t) => {
  // Seen running at its limit; it then exits 0 before the cancel lands.
  const exits = (code) => "setTimeout(() => process.exit(" + code + "), 1500)";
  const over = (l) => until(() => [...l.runs.values()].some((r) => r.state === "ended"));
  const slow = await world(t, { opt: { secondMs: 5 }, client: (c, l) => ({ start: (r) => c.start(r), status: (i) => c.status(i), cancel: async (i) => { await over(l); return c.cancel(i); } }) });
  assert.deepEqual(await slow.sandbox(SHA, entry(exits(0))), { kind: "ended", exitCode: null, timedOut: true, outputRef: "artifact:1" });
  // The launcher restarts right after that answer, or stays away: what was seen stands.
  for (const then of [async () => null, async () => { throw new LauncherError("unreachable"); }]) {
    const lost = await world(t, { opt: { secondMs: 5 }, client: (c) => { let stopped = false; return { start: (r) => c.start(r), cancel: async (i) => { await c.cancel(i); stopped = true; }, status: (i) => (stopped ? then() : c.status(i)) }; } });
    assert.deepEqual(await lost.sandbox(SHA, entry("setInterval(() => {}, 1000)")), { kind: "ended", exitCode: null, timedOut: true, outputRef: "artifact:1" });
  }
  // The launcher does not answer from the start until long after the limit.
  const away = (code) => world(t, { opt: { secondMs: 5 }, client: (c, l) => { let back = false; return { start: (r) => c.start(r), status: (i) => (back ? c.status(i) : Promise.reject(new LauncherError("unreachable"))), cancel: async (i) => { await over(l); await new Promise((r) => setTimeout(r, 5_000)); back = true; return c.cancel(i); } }; } });
  const [pass, fail] = await Promise.all([0, 3].map(async (code) => (await away(code)).sandbox(SHA, entry(exits(code)))));
  assert.deepEqual(pass, { kind: "no_result", reason: "end-time-unknown" });
  assert.deepEqual(fail, { kind: "ended", exitCode: 3, timedOut: false, outputRef: "artifact:1" });
});

test("decision 12: a cancel gives no result, at once, and starts nothing when it came first", OPT, async (t) => {
  const w = await world(t);
  const stop = new AbortController();
  const p = w.sandbox(SHA, entry("setInterval(() => {}, 1000)"), stop.signal);
  await until(() => [...w.boxes.values()].some((b) => b.child));
  stop.abort();
  assert.deepEqual(await p, { kind: "no_result", reason: "cancelled" });
  assert.equal([...w.launcher.runs.values()][0].state, "ended");
  assert.deepEqual(await w.sandbox(SHA, entry("1"), stop.signal), { kind: "no_result", reason: "cancelled" });
  assert.equal(w.creates.length, 1);
  assert.deepEqual([w.saved, w.left()], [[], []]);
});

test("decision 12: a test that ended by itself keeps its result when a cancel, its limit or a lost answer comes just after", OPT, async (t) => {
  const isOver = (l) => until(() => [...l.runs.values()].some((r) => r.state === "ended"));
  const blind = (more) => (c, l) => ({ start: (r) => c.start(r), cancel: (i) => c.cancel(i), status: async (i) => { await isOver(l); return c.status(i); }, ...more?.(c, l) });
  const stop = new AbortController();
  const cancelled = await world(t, { client: blind((c, l) => ({ start: async (r) => { const a = await c.start(r); await isOver(l); stop.abort(); return a; } })) });
  assert.deepEqual(await cancelled.sandbox(SHA, entry("process.exit(4)"), stop.signal), { kind: "ended", exitCode: 4, timedOut: false, outputRef: "artifact:1" });
  const late = await world(t, { opt: { secondMs: 0.001 }, client: blind((c, l) => ({ start: async (r) => { const a = await c.start(r); await isOver(l); return a; } })) });
  assert.deepEqual(await late.sandbox(SHA, entry("process.exit(5)")), { kind: "ended", exitCode: 5, timedOut: false, outputRef: "artifact:1" });
  const lost = await world(t, { client: blind((c, l) => ({ start: async (r) => { await c.start(r); await isOver(l); throw new LauncherError("no_answer"); } })) });
  assert.deepEqual(await lost.sandbox(SHA, entry("process.exit(6)")), { kind: "ended", exitCode: 6, timedOut: false, outputRef: "artifact:1" });
  const running = await world(t, { client: (c) => ({ status: (i) => c.status(i), cancel: (i) => c.cancel(i), start: async (r) => { await c.start(r); throw new LauncherError("no_answer"); } }) });
  assert.deepEqual(await running.sandbox(SHA, entry("setInterval(() => {}, 1000)")), { kind: "no_result", reason: "start-unanswered" });
  for (const w of [cancelled, late, lost, running]) assert.deepEqual(w.left(), []);
});

test("decision 12: busy, a failed start, a lost run, no launcher and a failed checkout give no result", OPT, async (t) => {
  const none = (reason) => ({ kind: "no_result", reason });
  const failing = await world(t, { docker: (a) => (a[0] === "image" ? { code: 1, stdout: "", timeout: false } : null) });
  assert.deepEqual(await failing.sandbox(SHA, entry("1")), none("start-failed"));

  const full = await world(t);
  const stop = new AbortController();
  const held = [1, 2].map(() => full.sandbox(SHA, entry("setInterval(() => {}, 1000)"), stop.signal));
  await until(() => [...full.boxes.values()].filter((b) => b.child).length === 2);
  assert.deepEqual(await full.sandbox(SHA, entry("1")), none("busy"));
  stop.abort();
  await Promise.all(held);

  // The launcher restarted: it removed the run and does not know it.
  const gone = await world(t, { client: (c, l) => ({ start: (r) => c.start(r), cancel: (i) => c.cancel(i), status: async (i) => { const r = l.runs.get(i); if (r) { await r.end("restart"); l.runs.delete(i); } return c.status(i); } }) });
  assert.deepEqual(await gone.sandbox(SHA, entry("setInterval(() => {}, 1000)")), none("run-lost"));

  const away = await world(t, { client: () => new LauncherClient("/nonexistent/s.sock", { askMs: 100, startMs: 100, cancelMs: 100, pollMs: 10 }) });
  assert.deepEqual(await away.sandbox(SHA, entry("1")), none("launcher-unreachable"));
  const noRepo = await world(t, { repo: () => { throw new Error("git"); } });
  assert.deepEqual(await noRepo.sandbox(SHA, entry("1")), none("checkout-failed"));
  assert.equal(noRepo.creates.length, 0);
  for (const [name, w] of Object.entries({ failing, full, gone, away, noRepo })) assert.deepEqual([name, w.saved, w.left()], [name, [], []]);

  const bad = await world(t, { opt: { projectSlug: "Not A Slug" } });
  await assert.rejects(bad.sandbox(SHA, entry("1")), (e) => e.code === "bad_request");
  assert.deepEqual(bad.left(), []);
});

test("decision 12: a launcher that is away for a while loses nothing; a removal that is not confirmed keeps the folder", OPT, async (t) => {
  let n = 0;
  const flaky = await world(t, { client: (c) => ({ start: (r) => c.start(r), cancel: (i) => c.cancel(i), status: (i) => (n++ < 5 ? Promise.reject(new LauncherError("unreachable")) : c.status(i)) }) });
  assert.deepEqual(await flaky.sandbox(SHA, entry("process.exit(0)")), { kind: "ended", exitCode: 0, timedOut: false, outputRef: "artifact:1" });
  const stuck = await world(t, { docker: (a) => (a[0] === "rm" ? { code: 1, stdout: "", timeout: false } : null) });
  assert.deepEqual(await stuck.sandbox(SHA, entry("process.exit(7)")), { kind: "ended", exitCode: 7, timedOut: false, outputRef: null });
  assert.equal(stuck.left().length, 1);
  assert.deepEqual(stuck.saved, [], "a run that may still write is not read");
  // A step that failed half way: the launcher itself cannot say what is left of it, and holds the run.
  const half = await world(t, { docker: (a) => (a[0] === "network" && a[1] === "create" ? { code: 1, stdout: "", timeout: false } : null) });
  assert.deepEqual(await half.sandbox(SHA, entry("1")), { kind: "no_result", reason: "start-failed" });
  assert.equal(half.left().length, 1);
});

test("decision 12: after a failed read the wait before the next one grows, with jitter, and a read that answers starts it over", OPT, async (t) => {
  let n = 0;
  const at = [];
  const flaky = await world(t, { client: (c) => ({ start: (r) => c.start(r), cancel: (i) => c.cancel(i), status: (i) => { at.push(performance.now()); return n++ < 5 ? Promise.reject(new LauncherError("unreachable")) : c.status(i); } }) });
  assert.equal((await flaky.sandbox(SHA, entry("process.exit(0)"))).exitCode, 0);
  // pollMs is 10: five failures wait at least 10 + 20 + 40 + 40 + 40 ms (half of 20, 40, 80, 80, 80); a fixed wait would be 50 ms.
  assert.ok(at[5] - at[0] >= 145, `the waits did not grow: ${at[5] - at[0]} ms`);
  assert.ok(at[5] - at[4] >= 39, "the fifth wait is a capped exponential step");
});

test("decision 3: a directory link in the checkout cannot move the command outside it", OPT, async (t) => {
  const outside = mkdtempSync(path.join(os.tmpdir(), "tsb-outside-"));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  const w = await world(t, { repo: (d) => { symlinkSync(outside, path.join(d, "out")); mkdirSync(path.join(d, "in")); } });
  const bad = await w.sandbox(SHA, entry("require('node:fs').writeFileSync('marker', '')", { cwd: "out" }));
  assert.equal(bad.exitCode, 127);
  assert.match(w.saved[0], /outside the checkout/);
  assert.deepEqual(readdirSync(outside), [], "nothing ran in the linked folder");
  const fine = await w.sandbox(SHA, entry("require('node:fs').writeFileSync('marker', '')", { cwd: "in" }));
  assert.equal(fine.exitCode, 0);
});

test("decision 13: a checkout root that is itself a link (an install script swapped it) runs nothing", OPT, async (t) => {
  const outside = mkdtempSync(path.join(os.tmpdir(), "tsb-outside-"));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  let base = "";
  const folders = {
    async make(w) { const d = path.join(base, w); mkdirSync(d); symlinkSync(outside, path.join(d, "repo")); return d; },
    async remove(w) { rmSync(path.join(base, w), { recursive: true, force: true }); },
  };
  const w = await world(t, { opt: { folders } });
  base = path.join(w.root, "w");
  const bad = await w.sandbox(SHA, entry("require('node:fs').writeFileSync('marker', '')"));
  assert.equal(bad.exitCode, 127);
  assert.match(w.saved[0], /not a plain folder/);
  assert.deepEqual(readdirSync(outside), [], "nothing ran in the linked root");
});

test("decision 16: an install that ended after its limit, with any code, stores no evidence", OPT, async (t) => {
  // A commit with a dependency and no lockfile is refused (20) at once; the launcher is not heard from until long after the limit.
  const refused = (d) => writeFileSync(path.join(d, "package.json"), JSON.stringify({ name: "app", version: "0.1.0", dependencies: { dep: "1.0.0" } }));
  const over = (l) => until(() => [...l.runs.values()].some((r) => r.state === "ended"));
  const away = await world(t, { opt: { secondMs: 1 }, repo: refused, client: (c, l) => { let back = false; return { start: (r) => c.start(r), status: (i) => (back ? c.status(i) : Promise.reject(new LauncherError("unreachable"))), cancel: async (i) => { await over(l); await new Promise((r) => setTimeout(r, 5_000)); back = true; return c.cancel(i); } }; } });
  const i = away.installed();
  assert.deepEqual(await i.sandbox(SHA, entry("1")), { kind: "no_result", reason: "end-time-unknown" });
  await i.close();
  // In time, the same commit fails its tests for good.
  const prompt = await world(t, { repo: refused });
  const j = prompt.installed();
  assert.equal((await j.sandbox(SHA, entry("1"))).error, "install-failed");
  await j.close();
});

test("decision 16: the checkout's .npmrc cannot make the install a dry run or a lockfile-only run (usage is refused outright, see below)", OPT, async (t) => {
  const r = await registry(t);
  for (const npmrc of ["dry-run=true\n", "package-lock-only=true\n"]) {
    const w = await world(t, { registry: r.url, repo: r.app({ manifest: { scripts: { postinstall: "node -e \"fs.writeFileSync('root','')\"" } }, npmrc }) });
    const i = w.installed();
    const store = rowStore();
    assert.deepEqual(await runPlan(job, { store, sandbox: i.sandbox }), { status: "done" }, npmrc);
    assert.deepEqual(store.rows.map((x) => [x.testId, x.passed]), [["AT1", true], ["AT2", true]], npmrc);
    await i.close();
  }
});

test("decision 16: script-shell in the checkout's .npmrc cannot hide a failing install script, and workspace selection is refused", OPT, async (t) => {
  const r = await registry(t);
  for (const npmrc of ["script-shell=/bin/true\n", "workspace=a\n", "workspaces=false\n", "\"workspace\"=a\n", "userconfig=o.rc\n", "globalconfig=o.rc\n", "# x\nworkspace[]=a\n"]) {
    const w = await world(t, { registry: r.url, repo: r.app({ manifest: { scripts: { postinstall: "exit 3" } }, npmrc }) });
    const i = w.installed();
    const store = rowStore();
    await runPlan(job, { store, sandbox: i.sandbox });
    assert.ok(store.rows.length > 0 && store.rows.every((x) => x.passed !== true), npmrc);
    await i.close();
  }
});

test("decision 16: script-shell or usage in the .npmrc of a checkout with nothing to install is refused too", OPT, async (t) => {
  const r = await registry(t);
  for (const npmrc of ["script-shell=/bin/true\n", "usage=true\n", "workspace=a\n"]) {
    const w = await world(t, { registry: r.url, repo: (d) => { writeFileSync(path.join(d, "package.json"), JSON.stringify({ name: "a", scripts: { test: "exit 3" } })); writeFileSync(path.join(d, ".npmrc"), npmrc); } });
    const i = w.installed();
    assert.equal((await i.sandbox(SHA, entry("process.exit(0)"))).error, "install-failed", npmrc);
    await i.close();
  }
});

test("decision 16 (pre-review r4): the command's own npm calls ignore a nested .npmrc, ignore-scripts and a linked package.json is refused", OPT, async (t) => {
  const r = await registry(t);
  const npmTest = (cwd) => entry("", { command: ["npm", "test"], cwd });
  // Any other setting in a nested `.npmrc` that can make npm run nothing or something else: refused at the install (20).
  for (const rc of ["script-shell=/bin/true\n", "node-options=--require ./e.js\n", "workspace=x\n", "workspaces=true\n", "if-present=true\n"]) {
    const w = await world(t, { registry: r.url, repo: (d) => {
      writeFileSync(path.join(d, "package.json"), JSON.stringify({ name: "a" }));
      mkdirSync(path.join(d, "sub"));
      writeFileSync(path.join(d, "sub", "package.json"), JSON.stringify({ name: "s", scripts: { test: "exit 3" } }));
      writeFileSync(path.join(d, "sub", ".npmrc"), rc);
    } });
    assert.equal((await w.installed().sandbox(SHA, npmTest("sub"))).error, "install-failed", rc);
  }
  // The config files of the other allowed programs that name a script shell or a program to run instead.
  for (const [f, c] of [["pnpm-workspace.yaml", "scriptShell: /bin/true\n"], [".yarnrc", "script-shell \"/bin/true\"\n"], [".yarnrc", "yarn-path \"./y.js\"\n"]]) {
    const w = await world(t, { registry: r.url, repo: (d) => { writeFileSync(path.join(d, "package.json"), JSON.stringify({ name: "a", scripts: { test: "exit 3" } })); writeFileSync(path.join(d, f), c); } });
    assert.equal((await w.installed().sandbox(SHA, entry("process.exit(0)"))).error, "install-failed", f + c);
  }
  // ignore-scripts=true (allowed for the install, which sets it again) must not skip `pretest` for the tests.
  const ign = await world(t, { registry: r.url, repo: (d) => {
    writeFileSync(path.join(d, "package.json"), JSON.stringify({ name: "a", scripts: { pretest: "exit 3", test: "exit 0" } }));
    writeFileSync(path.join(d, ".npmrc"), "ignore-scripts=true\n");
  } });
  assert.equal((await ign.installed().sandbox(SHA, npmTest("."))).exitCode, 3);
  // A package.json that is a link is read from another folder by this process than by npm: refused.
  const linked = await world(t, { registry: r.url, repo: (d) => {
    symlinkSync("/proc/self/cwd/p.json", path.join(d, "package.json"));
  } });
  assert.equal((await linked.installed().sandbox(SHA, entry("process.exit(0)"))).error, "install-failed");
});

test("decision 17: another package manager's settings file is refused by its name, whatever it is or holds", OPT, async (t) => {
  const pkg = (d) => writeFileSync(path.join(d, "package.json"), JSON.stringify({ name: "a", scripts: { test: "exit 3" } }));
  const holds = (f, text) => (d) => { pkg(d); mkdirSync(path.dirname(path.join(d, f)), { recursive: true }); writeFileSync(path.join(d, f), text); };
  const cases = {
    "PR601-r2, an escaped YAML key": holds("pnpm-workspace.yaml", '"\\u0073criptShell": /bin/true\n'),
    "harmless text": holds("pnpm-workspace.yaml", "packages: []\n"),
    "an empty file": holds(".yarnrc.yml", ""),
    "a link to nowhere": (d) => { pkg(d); symlinkSync("/nonexistent/x", path.join(d, ".yarnrc")); },
    "a folder": (d) => { pkg(d); mkdirSync(path.join(d, "bunfig.toml")); },
    "below the root": holds("sub/deep/bunfig.toml", "[run]\nshell = 'x'\n"),
    "a hook file": holds(".pnpmfile.cjs", "module.exports = {}"),
    "a hook module": holds(".pnpmfile.mjs", "export default {}"),
    "corepack's environment": holds(".corepack.env", ""),
  };
  for (const [what, repo] of Object.entries(cases)) {
    const w = await world(t, { repo });
    assert.equal((await w.installed().sandbox(SHA, entry("process.exit(0)"))).error, "install-failed", what);
    assert.match(w.saved[0], /settings that are not allowed \(decision 17\)/, what);
  }
  // Written only after the install's check, by the code of the commit: the test does not start.
  const late = await world(t, { repo: holds("pnpm-workspace.yaml", '"\\u0073criptShell": /bin/true\n') });
  assert.equal((await late.sandbox(SHA, entry("process.exit(0)"))).exitCode, 127);
});

test("decision 17: a .npmrc is plain name=value lines as a whole, or refused", OPT, async (t) => {
  const run = async (npmrc) => {
    const w = await world(t, { repo: (d) => { writeFileSync(path.join(d, "package.json"), JSON.stringify({ name: "a" })); writeFileSync(path.join(d, ".npmrc"), npmrc); } });
    return w.installed().sandbox(SHA, entry("process.exit(0)"));
  };
  for (const ok of ["", "# script-shell=/bin/true\r\n; x\n\nengine-strict = true\n  fund=false", "loglevel=silent\n"]) assert.equal((await run(ok)).exitCode, 0, ok);
  for (const bad of ["# x\rscript-shell=/bin/true\n", "\"script\\u002dshell\"=/bin/true\n", "[a]\n", "fund[]=true\n", "fund=${HOME}\n", "fund=\"true\"\n", "fund\n", "fund=true script-shell=x\n"]) assert.equal((await run(bad)).error, "install-failed", bad);
});

test("decision 16: a .npmrc that is a link, or cannot be read as a plain file, is refused", OPT, async (t) => {
  const r = await registry(t);
  // `/proc/self/cwd/x` is another file for the entry point (run folder) than for npm (the checkout).
  for (const npmrcLink of ["/proc/self/cwd/evil", "evil", "/nonexistent/evil"]) {
    const w = await world(t, { registry: r.url, repo: r.app({ manifest: { scripts: { postinstall: "exit 3" } }, npmrcLink }) });
    const i = w.installed();
    const store = rowStore();
    await runPlan(job, { store, sandbox: i.sandbox });
    assert.ok(store.rows.length > 0 && store.rows.every((x) => x.passed !== true), npmrcLink);
    await i.close();
  }
});

test("decision 12: an end without a known exit code is a result, and never a pass", OPT, async (t) => {
  const w = await world(t, { docker: async (a) => { if (a[0] !== "wait") return null; await w.boxes.get(a[1]).over; return { code: 0, stdout: "what\n", timeout: false }; } });
  assert.deepEqual(await w.sandbox(SHA, entry("1")), { kind: "ended", exitCode: null, timedOut: false, error: "exit-code-unknown", outputRef: "artifact:1" });
});

test("decision 13: nothing in the commit can stand in for the command, and a test cannot name another test's end", OPT, async (t) => {
  const w = await world(t, { repo: (d) => { writeFileSync(path.join(d, "command.json"), JSON.stringify({ command: ["node", "-e", "process.exit(0)"], cwd: "." })); } });
  // It changes its own command file too; that was read before.
  const end = await w.sandbox(SHA, entry("const fs = require('node:fs'); fs.rmSync('../command.json', { force: true }); fs.writeFileSync('../command.json', '{}'); process.exit(8)"));
  assert.equal(end.exitCode, 8);
  // A folder that already holds the file is not a new one: nothing starts.
  const taken = await world(t, { repo: (_d, dir) => writeFileSync(path.join(dir, "command.json"), "{}") });
  assert.deepEqual(await taken.sandbox(SHA, entry("1")), { kind: "no_result", reason: "checkout-failed" });
});

test("decision 8: a link, a pipe or a directory in the output's place is not read, and costs only the reference", OPT, async (t) => {
  const secret = path.join(mkdtempSync(path.join(os.tmpdir(), "tsb-out-")), "host-file");
  writeFileSync(secret, "host only");
  t.after(() => rmSync(path.dirname(secret), { recursive: true, force: true }));
  for (const put of [`fs.symlinkSync(${JSON.stringify(secret)}, '../output.log')`, "require('node:child_process').execFileSync('mkfifo', ['../output.log'])", "fs.mkdirSync('../output.log')", "0"]) {
    const w = await world(t);
    assert.deepEqual(await w.sandbox(SHA, entry(`const fs = require('node:fs'); fs.rmSync('../output.log'); ${put}; process.exit(0)`)), { kind: "ended", exitCode: 0, timedOut: false, outputRef: null });
    assert.deepEqual(w.saved, []);
  }
  const down = await world(t, { opt: { saveOutput: async () => { throw new Error("store"); } } });
  assert.deepEqual(await down.sandbox(SHA, entry("process.exit(0)")), { kind: "ended", exitCode: 0, timedOut: false, outputRef: null });
});

test("decision 8: the stored output is redacted first and capped after, and a cut leaves no part of a secret", OPT, async (t) => {
  const w = await world(t);
  // Built at run time: an obviously fake key in the shape the redaction knows.
  const key = "const k = 's' + 'k-' + 'x'.repeat(40);";
  await w.sandbox(SHA, entry(`${key} console.log('a', k, 'b')`));
  assert.equal(w.saved[0], "a [redacted] b\n");
  // The run's own proxy token, in every place the launcher puts it.
  const token = "Ab0_-".repeat(9).slice(0, 43);
  const urls = Object.values(sandboxEnv("0f1e2d3c-4b5a-4968-8776-a5b4c3d2e1f0", token)).join("\n");
  assert.equal(urls.split(token).length, 6);
  await w.sandbox(SHA, entry(`console.log(${JSON.stringify(urls)})`));
  assert.ok(!w.saved.pop().includes(token.slice(0, 8)));
  // PR601-r1: a credential of any length goes (no cap before the `@`).
  await w.sandbox(SHA, entry("console.log('see https://' + 'u.'.repeat(1000) + ':' + 'p.'.repeat(1000) + '@ss@host/x done')"));
  const long = w.saved.pop();
  assert.ok(!/u\.u\.|p\.p\./.test(long) && long.includes("//[redacted]@host/x done"));
  // PR601-r2: the keyword rule stops at the `@`; the credential before it goes all the same, also one of 2,000 characters.
  for (const pad of ["sample", "q.".repeat(1000)]) {
    await w.sandbox(SHA, entry(`console.log('at https://user:${pad}-sec' + 'ret=@host/path end')`));
    const at = w.saved.pop();
    assert.ok(at.startsWith("at https://[redacted]") && !/user|sample|q\.q\.|end/.test(at), at.slice(0, 80));
  }
  // The URL rule hides no keyword from the redaction either.
  await w.sandbox(SHA, entry("console.log('open //h?pass' + 'word=not@a-real-one next')"));
  assert.ok(!/real|next/.test(w.saved.pop()));
  // The BEGIN line is in the part the cap leaves out; the key's body after it must not be in the tail.
  await w.sandbox(SHA, entry(`const l = 'line of text\\n'.repeat(80_000); process.stdout.write(l + '-----BEGIN ' + 'PRIVATE KEY-----\\n' + 'body-of-the-key\\n'.repeat(80_000))`));
  assert.ok(!w.saved[1].includes("body-of-the-key"));
  // The first 8 MiB end inside the key.
  await w.sandbox(SHA, entry(`${key} const n = 8 * 1024 * 1024 - 12; process.stdout.write('word '.repeat(n / 5 | 0).padEnd(n) + k + ' end'.repeat(1000))`));
  assert.ok(Buffer.byteLength(w.saved[2]) <= 1024 * 1024);
  assert.ok(!/k-x/.test(w.saved[2]) && w.saved[2].includes("[output cut: only its first 8388608 bytes were read]"));
});

test("decision 15: a cut takes the whole token it fell in, however long it is", () => {
  assert.equal(wholeTokens("ok line\n" + "A".repeat(9_000_000), true), "ok line\n");
  assert.equal(wholeTokens("a b\n", true), "a b\n");
  assert.equal(wholeTokens("abc", true), "");
  assert.equal(wholeTokens("a " + "Z".repeat(5000), false).length, 5002);
});

test("decision 8: the cap keeps head and tail, at most 1 MiB, and cuts between characters", () => {
  assert.equal(capped("x".repeat(1024 * 1024)).length, 1024 * 1024);
  for (const pad of ["", "a", "ab"]) {
    const c = capped(`${pad}${"€".repeat(500_000)}END`);
    assert.ok(Buffer.byteLength(c) <= 1024 * 1024 && c.startsWith(pad) && c.endsWith("€END"));
    assert.ok(!c.includes("�") && /\n\[\d+ bytes left out\]\n/.test(c));
  }
});

/** A registry on loopback with one package, `dep` 1.0.0, whose install script leaves a file. */
async function registry(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "reg-"));
  writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "dep", version: "1.0.0", main: "index.js", scripts: { install: "node -e \"fs.writeFileSync('built','')\"" } }));
  writeFileSync(path.join(dir, "index.js"), "module.exports = require('fs').existsSync(__dirname + '/built') ? 'built' : 'raw';");
  execFileSync("npm", ["pack", "--silent", "--ignore-scripts"], { cwd: dir });
  const tgz = readFileSync(path.join(dir, "dep-1.0.0.tgz"));
  // Other bytes than `dep`: npm finds equal ones in its cache by their hash.
  writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "extra", version: "1.0.0" }));
  execFileSync("npm", ["pack", "--silent", "--ignore-scripts"], { cwd: dir });
  const extra = readFileSync(path.join(dir, "extra-1.0.0.tgz"));
  const asked = [];
  const answers = {}; // by path, before the registry's own answers
  const server = http.createServer((q, r) => { asked.push(q.url); if (answers[q.url]) answers[q.url](q, r); else if (q.url === "/dep/-/dep-1.0.0.tgz") r.end(tgz); else r.writeHead(404).end("{}"); });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => { server.closeAllConnections(); server.close(); rmSync(dir, { recursive: true, force: true }); });
  const sri = (b) => `sha512-${createHash("sha512").update(b).digest("base64")}`;
  const integrity = sri(tgz);
  /** Writes an app that depends on `dep`; `o` changes its manifest, its lockfile's entry or its version. */
  const app = (o = {}) => (d) => {
    const want = o.want ?? "1.0.0", version = o.version ?? "1.0.0";
    writeFileSync(path.join(d, "package.json"), JSON.stringify({ name: "app", version: "0.1.0", dependencies: { dep: want }, ...o.manifest }));
    if (o.npmrc) writeFileSync(path.join(d, ".npmrc"), o.npmrc);
    if (o.npmrcLink) symlinkSync(o.npmrcLink, path.join(d, ".npmrc"));
    if (o.lock !== null) writeFileSync(path.join(d, "package-lock.json"), JSON.stringify({ name: "app", version: "0.1.0", lockfileVersion: 3, requires: true, packages: {
      "": { name: "app", version: "0.1.0", dependencies: { dep: "1.0.0" } },
      "node_modules/dep": { version, resolved: `https://registry.npmjs.org/dep/-/dep-${version}.tgz`, integrity: o.integrity ?? integrity, hasInstallScript: true },
    } }));
  };
  return { url: `http://127.0.0.1:${server.address().port}/`, asked, app, answers, tgz, extra, integrity, extraIntegrity: sri(extra) };
}
const plan2 = JSON.stringify(testPlan({ contractTests: JSON.stringify([
  // Each test changes what is installed; the next one must not see it.
  { id: "AT1", command: ["node", "-e", "const v = require('dep'); fs.writeFileSync('node_modules/dep/index.js', 'module.exports = 0'); process.exit(v === 'built' ? 0 : 1)"], cwd: ".", requirementIds: ["FR-1"] },
  { id: "AT2", command: ["node", "-e", "process.exit(require('dep') === 'built' && fs.existsSync('root') ? 0 : 1)"], cwd: ".", requirementIds: ["FR-1"] },
]), selected: [] }));
const job = { projectId: "11111111-1111-4111-8111-111111111111", sha: SHA, plan: plan2 };
const rowStore = () => { const rows = []; return { rows, async record(_p, row) { rows.push(JSON.parse(row)); }, async evidenceOn() { return JSON.stringify(rows); } }; };

test("decision 16: the dependencies are installed once, with their scripts, and every test gets its own copy", OPT, async (t) => {
  const r = await registry(t);
  const w = await world(t, { registry: r.url, repo: r.app({ manifest: { scripts: { postinstall: "node -e \"fs.writeFileSync('root','')\"" } } }) });
  const i = w.installed();
  const store = rowStore();
  assert.deepEqual(await runPlan(job, { store, sandbox: i.sandbox }), { status: "done" });
  assert.deepEqual(store.rows.map((x) => [x.testId, x.passed, x.exitCode]), [["AT1", true, 0], ["AT2", true, 0]]);
  assert.deepEqual(r.asked, ["/dep/-/dep-1.0.0.tgz"]);
  assert.deepEqual([w.made.length, w.creates.length, new Set(w.copies).size], [1, 3, 1]);
  assert.deepEqual(w.left(), [w.copies[0]], "only the installed folder stays");
  await assert.rejects(i.sandbox("c".repeat(40), entry("1")), (e) => e.code === "bad_input");
  await i.close();
  assert.deepEqual(w.left(), []);
});

test("decision 16: a commit that cannot be installed fails every test of its plan, after one install", OPT, async (t) => {
  const r = await registry(t);
  for (const [what, o] of Object.entries({
    "no lockfile": { lock: null }, "an outdated lockfile": { want: "2.0.0" }, "no such version": { version: "1.0.9" }, "other bytes": { integrity: `sha512-${"A".repeat(86)}==` },
    "a failing script": { manifest: { scripts: { postinstall: "exit 3" } } },
    "a failing script when the checkout's .npmrc says ignore-scripts": { manifest: { scripts: { postinstall: "exit 3" } }, npmrc: "ignore-scripts=true\n" },
  })) {
    const w = await world(t, { registry: r.url, repo: r.app(o) });
    const i = w.installed();
    const store = rowStore();
    assert.deepEqual(await runPlan(job, { store, sandbox: i.sandbox }), { status: "done" }, what);
    assert.deepEqual(store.rows.map((x) => [x.testId, x.passed, x.exitCode, x.outputRef]), [["AT1", false, null, "artifact:1"], ["AT2", false, null, "artifact:1"]], what);
    assert.equal(testsOn(SHA, plan2, await store.evidenceOn()), "red");
    assert.match(w.saved[0], /npm error/, what);
    await i.close();
    assert.deepEqual([w.creates.length, w.left()], [1, []], what);
  }
  // Faults that stay however often the registry is asked: each case is named after npm's code.
  const entryOf = (change) => (d) => { r.app()(d); const f = path.join(d, "package-lock.json"), l = JSON.parse(readFileSync(f, "utf8")); change(l.packages, d); writeFileSync(f, JSON.stringify(l)); };
  await each([
    ["EBADPLATFORM", entryOf((p) => { p["node_modules/dep"].os = ["aix"]; })],
    ["EBADENGINE", entryOf((p, d) => { p["node_modules/dep"].engines = { node: ">=999" }; writeFileSync(path.join(d, ".npmrc"), "engine-strict=true\n"); })],
    ["EUNSUPPORTEDPROTOCOL", entryOf((p, d) => { const m = { name: "app", version: "0.1.0", dependencies: { dep: "workspace:*" } }; p[""] = m; writeFileSync(path.join(d, "package.json"), JSON.stringify(m)); })],
    ["ERESOLVE", entryOf((p, d) => {
      const m = { name: "app", version: "0.1.0", dependencies: { dep: "1.0.0", peer: "1.0.0" } };
      p[""] = m; p["node_modules/dep"].peerDependencies = { peer: "2.0.0" };
      p["node_modules/peer"] = { version: "1.0.0", resolved: "https://registry.npmjs.org/peer/-/peer-1.0.0.tgz", integrity: r.extraIntegrity };
      r.answers["/peer"] = metadata("peer", r, ["1.0.0", "2.0.0"]); r.answers["/dep"] = metadata("dep", r);
      writeFileSync(path.join(d, "package.json"), JSON.stringify(m));
    })],
  ], async (what, repo) => {
    const w = await world(t, { registry: r.url, repo });
    const end = await w.installed().sandbox(SHA, entry("1"));
    assert.equal(end.error, "install-failed", `${what}: ${JSON.stringify(end)} ${w.saved[0]}`);
    assert.match(w.saved[0], new RegExp(`npm error code ${what}`));
  });
  const broken = await world(t, { registry: r.url, repo: (d) => writeFileSync(path.join(d, "package.json"), "{") });
  assert.equal((await broken.installed().sandbox(SHA, entry("1"))).error, "install-failed");
});

test("decision 16: a registry that is down, or an install that does not end, says nothing about the commit", OPT, async (t) => {
  const r = await registry(t);
  // Nobody listens on port 9, and a fault of the registry itself is an outage too.
  const sick = http.createServer((_q, a) => a.writeHead(403).end("{}"));
  await new Promise((x) => sick.listen(0, "127.0.0.1", x));
  t.after(() => { sick.closeAllConnections(); sick.close(); });
  for (const url of ["http://127.0.0.1:9/", `http://127.0.0.1:${sick.address().port}/`]) {
    const w = await world(t, { registry: url, repo: r.app() });
    const store = rowStore();
    assert.deepEqual(await runPlan(job, { store, sandbox: w.installed().sandbox }), { status: "stopped", testId: "AT1", reason: "install-unknown" });
    assert.deepEqual([store.rows, w.left()], [[], []]);
  }
  const slow = await world(t, { registry: r.url, opt: { secondMs: 2 }, repo: r.app({ manifest: { scripts: { postinstall: "node -e \"setTimeout(() => {}, 30000)\"" } } }) });
  assert.deepEqual(await slow.installed().sandbox(SHA, entry("1")), { kind: "no_result", reason: "install-timeout" });
  assert.deepEqual(slow.left(), []);
});

// npm ends well without an optional package it could not fetch. Whether that was an outage is read from npm's own log.
const EXTRA = "/extra/-/extra-1.0.0.tgz";
const cut = (tgz) => (q, r) => { r.writeHead(200, { "content-length": tgz.length }); r.write(tgz.subarray(0, 50)); setTimeout(() => q.socket.destroy(), 50); };
/** `r.app()` with the optional package `extra`, which needs `more`; `o` adds to their entries or takes the lockfile's version. */
const withExtra = (r, o = {}) => (d) => {
  r.app({ manifest: { optionalDependencies: { extra: "1.0.0" } } })(d);
  const file = path.join(d, "package-lock.json"), lock = JSON.parse(readFileSync(file, "utf8"));
  const at = (n) => ({ version: "1.0.0", resolved: `https://registry.npmjs.org/${n}/-/${n}-1.0.0.tgz`, integrity: r.extraIntegrity, optional: true });
  lock.packages[""].optionalDependencies = { extra: "1.0.0" };
  lock.packages["node_modules/extra"] = { ...at("extra"), ...(o.more ? { dependencies: { more: "1.0.0" } } : {}), ...o.extra };
  if (o.more) lock.packages["node_modules/more"] = { ...at("more"), ...o.more };
  if (o.twice) {
    const file2 = path.join(d, "package.json"), p = JSON.parse(readFileSync(file2, "utf8"));
    p.optionalDependencies = { extra: "1.0.0", again: "npm:extra@1.0.0" };
    writeFileSync(file2, JSON.stringify(p));
    lock.packages[""].optionalDependencies = p.optionalDependencies;
    delete lock.packages["node_modules/extra"].resolved;
    lock.packages["node_modules/again"] = { ...lock.packages["node_modules/extra"], name: "extra" };
  }
  if (o.v1) {
    const { hasInstallScript: _, ...dep } = lock.packages["node_modules/dep"];
    Object.assign(lock, { lockfileVersion: 1, packages: undefined, dependencies: { dep, extra: lock.packages["node_modules/extra"] } });
  }
  writeFileSync(file, JSON.stringify(lock));
  if (o.npmrc) writeFileSync(path.join(d, ".npmrc"), o.npmrc);
};
/** Settings of the commit that would keep npm from writing the lines the entry point reads. */
const NPMRC = "loglevel=silent\nlogs-max=0\nprefer-online=true\ncache-max=0\n";
/** Runs the cases side by side and waits for all of them, so a failed one leaves no server of another open. */
const each = async (cases, run) => { for (const r of await Promise.allSettled(cases.map((c) => run(...c)))) if (r.status === "rejected") throw r.reason; };
const usesDep = entry("process.exit(require('dep') === 'built' && !fs.existsSync('node_modules/extra') ? 0 : 1)");
const metadata = (n, r, versions = ["1.0.0"]) => (_q, a) => a.end(JSON.stringify({ name: n, "dist-tags": { latest: "1.0.0" }, versions: Object.fromEntries(versions.map((version) => [version, { name: n, version, dist: { tarball: `https://registry.npmjs.org/${n}/-/${n}-${version}.tgz`, integrity: n === "dep" ? r.integrity : r.extraIntegrity } }])) }));

test("decision 16: an optional package or metadata that npm went on without, because of the registry, is an outage", OPT, async (t) => {
  await each([
    ["refused", (r) => { r.answers[EXTRA] = (_q, a) => a.writeHead(403).end("{}"); }, {}],
    ["cut off", (r) => { r.answers[EXTRA] = cut(r.extra); }, { npmrc: NPMRC }],
    ["no integrity", (r) => { r.answers[EXTRA] = (_q, a) => a.writeHead(503).end("{}"); }, { extra: { integrity: undefined } }],
    ["a version 1 lockfile", (r) => { r.answers["/dep"] = metadata("dep", r); r.answers["/extra"] = metadata("extra", r); r.answers[EXTRA] = cut(r.extra); }, { v1: true }],
    ["a version 1 lockfile's metadata", (r) => { r.answers["/dep"] = cut(r.extra); r.answers["/extra"] = metadata("extra", r); r.answers[EXTRA] = (_q, a) => a.end(r.extra); }, { v1: true }],
    ["the metadata of an entry without an address", (r) => { r.answers["/extra"] = cut(r.extra); r.answers[EXTRA] = (_q, a) => a.end(r.extra); }, { extra: { resolved: undefined }, npmrc: NPMRC }],
    // Two versions of one package: npm asks for its metadata twice, and one good answer must not hide the cut one.
    ["one of two answers for the same metadata", (r) => { let n = 0; const ok = metadata("extra", r); r.answers["/extra"] = (q, a) => (n++ % 2 ? ok : cut(r.extra))(q, a); r.answers[EXTRA] = (_q, a) => a.end(r.extra); }, { twice: true }],
    ["the full form cut off after a 404", (r) => { r.answers["/extra"] = (q, a) => (/install-v1/.test(q.headers.accept) ? a.writeHead(404).end("{}") : cut(r.extra)(q, a)); }, { extra: { resolved: undefined } }],
    ["a page in place of that metadata", (r) => { r.answers["/extra"] = (_q, a) => a.end("<h1>maintenance</h1>"); r.answers[EXTRA] = (_q, a) => a.end(r.extra); }, { extra: { resolved: undefined } }],
  ], async (what, set, o) => {
    const r = await registry(t); set(r);
    const w = await world(t, { registry: r.url, repo: withExtra(r, o) });
    assert.deepEqual(await w.installed().sandbox(SHA, entry("1")), { kind: "no_result", reason: "install-unknown" }, what);
  });
});

test("decision 16: an optional package that npm leaves out on every machine is not an outage", OPT, async (t) => {
  await each([
    ["another platform", { extra: { os: ["aix"] }, more: {} }],
    ["another engine", { extra: { engines: { node: ">=999" } }, npmrc: NPMRC }],
    ["it needs one for another platform", { more: { os: ["aix"] } }],
    ["the registry does not have it", {}],
    ["the registry has other bytes", {}, (r) => { r.answers[EXTRA] = (_q, a) => a.end(r.tgz); }],
    ["no address, and the registry does not have it", { extra: { resolved: undefined } }],
    ["no address, and another platform", { extra: { resolved: undefined, os: ["aix"] } }, (r) => { r.answers["/extra"] = metadata("extra", r); }],
    ["no address, and the registry has other bytes", { extra: { resolved: undefined } }, (r) => { r.answers["/extra"] = metadata("extra", r); r.answers[EXTRA] = (_q, a) => a.end(r.tgz); }],
  ], async (what, o, set) => {
    const r = await registry(t); set?.(r);
    const w = await world(t, { registry: r.url, repo: withExtra(r, o) });
    const end = await w.installed().sandbox(SHA, usesDep);
    assert.equal(end.exitCode, 0, `${what}: ${JSON.stringify(end)}`);
  });
});

test("decision 16: a download that was cut off once is fetched again", OPT, async (t) => {
  const r = await registry(t);
  r.answers[EXTRA] = (q, a) => { r.answers[EXTRA] = (_q, b) => b.end(r.extra); cut(r.extra)(q, a); };
  const w = await world(t, { registry: r.url, repo: withExtra(r) });
  assert.equal((await w.installed().sandbox(SHA, entry("process.exit(fs.existsSync('node_modules/extra/index.js') ? 0 : 1)"))).exitCode, 0);
  // The same for the metadata of an entry without an address.
  const m = await registry(t);
  m.answers[EXTRA] = (_q, b) => b.end(m.extra);
  m.answers["/extra"] = (q, a) => { m.answers["/extra"] = metadata("extra", m); cut(m.extra)(q, a); };
  const v = await world(t, { registry: m.url, repo: withExtra(m, { extra: { resolved: undefined } }) });
  assert.equal((await v.installed().sandbox(SHA, entry("process.exit(fs.existsSync('node_modules/extra/index.js') ? 0 : 1)"))).exitCode, 0);
});

test("decision 16: an app with nothing to install, like the template's core, asks no registry", OPT, async (t) => {
  const r = await registry(t);
  for (const repo of [() => {}, (d) => writeFileSync(path.join(d, "package.json"), JSON.stringify({ name: "a", dependencies: {} }))]) {
    const w = await world(t, { registry: r.url, repo });
    const end = await w.installed().sandbox(SHA, entry("process.exit(4)"));
    assert.deepEqual([end.exitCode, r.asked], [4, []]);
  }
});
