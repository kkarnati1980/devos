// M3.4-c3-b-3b: the service as it is started, asked by the real clients over its real socket: real git repositories, the
// real house rules, a fake Codex and a fake provider on loopback.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import http from "node:http";
import { chmodSync, chownSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { requestChallenge, requestReview, requestTieBreak, reviewGuidelinesSection } from "@devos/review";
import { renderSelection, OPT_IN, SELECTABLE } from "@devos/selector";
const { createRunners, githubRemote, parseConfig, proveSandbox, readSecret, startReviewService } = await import("../dist/index.js");

const repo = new URL("../../../", import.meta.url);
const YAML = createRequire(new URL("package.json", repo))("yaml");
const top = mkdtempSync(join(tmpdir(), "rs-"));
chmodSync(top, 0o755); // the model's user passes through it
const KEYS = { codex: "fake-codex-key-0123456789", opus: "fake-opus-key-0123456789", github: "fake_github_token_0123456789" }; // not keys
const uid = process.getuid();

// The provider: both hosts' calls end here.
const s = { calls: [] };
s.server = http.createServer((req, res) => {
  let body = "";
  req.on("data", (d) => { body += d; });
  req.on("end", () => {
    s.calls.push({ url: req.url, key: req.headers["x-api-key"] ?? req.headers.authorization, body: JSON.parse(body) });
    if (req.url === "/v1/responses") { res.setHeader("content-type", "text/event-stream"); return res.end("data: done\n\n"); }
    const rulings = [{ finding: "F1", outcome: "dismissed", reason: "a.js:1 is guarded" }];
    res.end(JSON.stringify({ model: "claude-x", stop_reason: "end_turn", content: [{ type: "text", text: JSON.stringify({ rulings }) }], usage: { input_tokens: 10, output_tokens: 2 } }));
  });
});
await new Promise((r) => s.server.listen(0, "127.0.0.1", r));
const open = (path) => (_address, headers) => http.request({ host: "127.0.0.1", port: s.server.address().port, method: "POST", path, headers, agent: false });
const net = { lookupAll: async () => ["203.0.114.9"] };
const servers = [];
after(() => { for (const x of servers) x.close(); s.server.closeAllConnections(); s.server.close(); rmSync(top, { recursive: true, force: true }); });

// A Codex that answers PASS for the head of its checkout and records who it is and what it was asked.
mkdirSync(join(top, "bin"));
const bin = join(top, "bin", "codex");
// Its `sandbox` answers as a working one does; the tests of the proof run the command for real, with and without one.
const codexWith = (sandbox) => `#!${process.execPath}
const fs = require("node:fs"), { execFileSync, spawnSync } = require("node:child_process");
if (process.argv[2] === "sandbox") return ${"$"}{SANDBOX};
const stdin = fs.readFileSync(0, "utf8"), toml = fs.readFileSync(process.env.CODEX_HOME + "/config.toml", "utf8");
const url = /base_url = "(.*)"/.exec(toml)[1], model = /^model = "(.*)"/m.exec(toml)[1];
(async () => {
  const empty = process.argv.includes("--skip-git-repo-check");
  const sha = empty ? "" : execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  let canRead = true; try { fs.readFileSync(${JSON.stringify(join(top, "keys", "codex"))}); } catch { canRead = false; }
  const r = await fetch(url + "/responses", { method: "POST", headers: { authorization: "Bearer " + process.env.RELAY_TOKEN }, body: JSON.stringify({ model, store: false, seen: { uid: process.getuid(), canRead, stdin, files: empty ? fs.readdirSync(".") : null } }) });
  await r.text();
  console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: JSON.stringify(empty ? { sha: "c", items: [] } : { verdict: "PASS", sha, summary: "ok", findings: [] }) } }));
  console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 10, output_tokens: 2 } }));
})();
`.replace("${SANDBOX}", sandbox);
const executable = (file, text) => { writeFileSync(file, text); chmodSync(file, 0o755); return file; };
executable(bin, codexWith('console.log("proved")'));

// The project's repository, with a selection S5 would write.
const CONTRACT = "docs/modules/M1.md";
const row = (module) => ({ module, by: "spec", reason: "not needed" });
const selection = renderSelection({
  catalogue: "1.0.0", requirements: "0".repeat(64), autoAdded: [],
  selected: [{ module: "SM-02", level: "lite", by: "spec", requirements: ["FR-1"], reason: "needed" }],
  unselected: [...SELECTABLE, ...OPT_IN].filter((m) => m !== "SM-02").map(row),
});
const project = join(top, "project");
mkdirSync(project);
const git = (...a) => execFileSync("git", a, { cwd: project, encoding: "utf8", env: { PATH: process.env.PATH, HOME: top, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" } }).trim();
const commit = (files) => {
  for (const [f, b] of Object.entries(files)) { mkdirSync(dirname(join(project, f)), { recursive: true }); writeFileSync(join(project, f), b); }
  git("add", "-A"); git("commit", "-q", "-m", "c");
  return git("rev-parse", "HEAD");
};
git("init", "-q", "-b", "main");
const base = commit({ [CONTRACT]: "# the contract\n", "docs/standards/selection.md": selection, "a.js": "one\n" });
const head = commit({ "a.js": "two\n" });

const house = join(top, "house");
mkdirSync(house);
copyFileSync(fileURLToPath(new URL("rules.md", repo)), join(house, "rules.md"));
writeFileSync(join(house, "build-standard.json"), JSON.stringify(YAML.parse(readFileSync(new URL("docs/standards/build-standard.yaml", repo), "utf8"))));
mkdirSync(join(top, "keys"), { mode: 0o700 });
for (const [k, v] of Object.entries(KEYS)) writeFileSync(join(top, "keys", k), `${v}\n`, { mode: 0o600 });

let n = 0;
/** A root runs the model as another user, as on the host; anyone else can only run it as itself. */
const model = uid === 0 ? { uid: 65534, gid: 65534 } : { uid, gid: process.getgid() };
function setup(over = {}) {
  const dir = join(top, `s${n++}`);
  mkdirSync(join(dir, "run"), { recursive: true });
  const config = {
    socket: join(dir, "run", "review.sock"), root: join(dir, "work"), concurrency: 2,
    codex: { bin, model: "gpt-x", effort: "high", ...model, keyFile: join(top, "keys", "codex") },
    opus: { model: "claude-x", keyFile: join(top, "keys", "opus") }, github: { owner: "acme", tokenFile: join(top, "keys", "github") }, ...over,
  };
  const file = join(dir, "config.json");
  writeFileSync(file, JSON.stringify(config));
  return { dir, config, file, logs: [] };
}
const overrides = (remoteOf = async () => ({ url: `file://${project}` })) => ({ commit: { protocols: "file", remoteOf }, codex: { ...net, open: open("/v1/responses") }, opus: { ...net, open: open("/v1/messages") } });
async function started(over, o = overrides()) {
  const t = setup(over);
  servers.push(t.server = await startReviewService({ config: t.file, house }, (l) => t.logs.push(l), o));
  return t;
}
const REQ = { projectSlug: "demo", base, head, contract: CONTRACT, kind: "review" };
const F = { finding: "F1", severity: "high", file: "a.js", line: 1, evidence: "no guard", consequence: "crash", reason: "it is guarded" };
const later = () => ({ deadlineAt: Date.now() + 60_000 });
const until = async (fn) => { for (let i = 0; i < 500; i++) { if (fn()) return; await new Promise((r) => setTimeout(r, 10)); } throw new Error("timed out"); };

test("a review through the started service: Codex runs as its own user on the exact head, with the bound rules and the settled findings", async () => {
  const t = await started();
  s.calls = [];
  const r = await requestReview(t.config.socket, { ...REQ, settled: [F] }, later());
  assert.deepEqual(r, { status: "verdict", verdict: { verdict: "PASS", sha: head, summary: "ok", findings: [] }, usage: { model: "gpt-x", inputTokens: 10, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0 } });
  const [call] = s.calls;
  assert.equal(call.key, `Bearer ${KEYS.codex}`);
  const { seen } = call.body;
  assert.equal(seen.uid, model.uid);
  if (uid === 0) assert.equal(seen.canRead, false, "the model's user cannot read the key's file");
  for (const x of ["# the contract", "+two", "SM-02-L2", '"dismissed_because": "it is guarded"']) assert.ok(seen.stdin.includes(x), x);
  await until(() => readdirSync(t.config.root).length === 0);
  assert.deepEqual(t.logs.map(({ ms, ...l }) => l), [{ event: "review-listening" }, { event: "review", kind: "review", head, outcome: "answered" }]);
  const st = statSync(t.config.root);
  assert.deepEqual([st.mode & 0o7777, st.gid], [0o750, model.gid]);
  // Root on the host is behind the socket's parent; in the API's container the mount decides, so any user may ask there.
  assert.deepEqual([dirname(t.config.socket), t.config.socket].map((p) => statSync(p).mode & 0o7777), [0o755, 0o666]);
});

test("a tie-break through the started service: Opus gets both sides, and the answer names the head", async () => {
  const t = await started();
  s.calls = [];
  const r = await requestTieBreak(t.config.socket, { ...REQ, kind: "tie-break", round: 1, disputes: [F] }, later());
  assert.deepEqual(r, { status: "rulings", rulings: [{ finding: "F1", outcome: "dismissed", reason: "a.js:1 is guarded" }], usage: { model: "claude-x", inputTokens: 10, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0 } });
  assert.deepEqual([s.calls[0].url, s.calls[0].key], ["/v1/messages", KEYS.opus]);
  assert.match(s.calls[0].body.messages[0].content, /"builder_reason": "it is guarded"/);
  await until(() => readdirSync(t.config.root).length === 0);
});

test("S5-c2-a: a selection challenge through the started service: Codex as its own user, in an empty directory that is removed", async () => {
  const t = await started({}, overrides(async () => { throw new Error("no repository is asked for"); }));
  s.calls = [];
  const r = await requestChallenge(t.config.socket, { kind: "challenge", head, prompt: "which modules?" }, later());
  assert.deepEqual([r.status, r.text, r.usage.outputTokens], ["answer", '{"sha":"c","items":[]}', 2]);
  const { seen } = s.calls[0].body;
  assert.deepEqual([s.calls.length, seen.uid, seen.stdin, seen.files], [1, model.uid, "which modules?", []]);
  await until(() => readdirSync(t.config.root).length === 0);
  // No key, or no place to run in: nothing was sent, and the client is told so.
  const ask = { kind: "challenge", head, prompt: "which modules?" };
  const k = await started({}, { ...overrides(), codex: { ...overrides().codex, apiKey: async () => { throw new Error("sk-secret"); } } });
  assert.deepEqual(await requestChallenge(k.config.socket, ask, later()), { status: "error", reason: "not_sent" });
  assert.equal(k.logs.at(-1).why, "no_key");
  await until(() => readdirSync(k.config.root).length === 0);
  rmSync(t.config.root, { recursive: true });
  assert.deepEqual(await requestChallenge(t.config.socket, ask, later()), { status: "error", reason: "not_sent" });
  assert.equal(t.logs.at(-1).why, "no_directory");
  assert.equal(s.calls.length, 1);
});

test("what cannot be reviewed is never sent, never charged, and leaves nothing behind", async () => {
  const t = await started({}, overrides(async () => { throw new Error("sk-secret"); }));
  s.calls = [];
  assert.deepEqual(await requestReview(t.config.socket, REQ, later()), { status: "error", reason: "not_sent" });
  assert.deepEqual([s.calls.length, t.logs.at(-1).why], [0, "no_remote"]);
  await until(() => readdirSync(t.config.root).length === 0);
  // A key that others can read, or that is missing, is no key.
  const loose = join(top, "loose");
  writeFileSync(loose, KEYS.opus, { mode: 0o644 });
  for (const keyFile of [loose, join(top, "none")]) {
    const k = await started({ opus: { model: "claude-x", keyFile } });
    assert.deepEqual(await requestTieBreak(k.config.socket, { ...REQ, kind: "tie-break", round: 1, disputes: [F] }, later()), { status: "error", reason: "not_sent" });
    assert.deepEqual([s.calls.length, k.logs.at(-1).why], [0, "no_key"]);
  }
});

test("an answer does not wait for its checkout's removal; the next commit does; a failed removal is told and holds nothing", async () => {
  const order = [];
  let finish;
  const removals = [() => new Promise((r) => { finish = r; }), async () => { throw new Error("busy"); }, async () => {}];
  const opened = { head, contract: "# c", diff: "+x" };
  const made = createRunners({
    commit: {}, rules: { guidelines: reviewGuidelinesSection(readFileSync(new URL("rules.md", repo), "utf8")) }, codex: {},
    opus: { model: "claude-x", apiKey: async () => KEYS.opus, ...net, open: open("/v1/messages") },
    open: async () => { order.push("open"); return { ...opened, remove: removals.shift() }; }, onLeft: () => order.push("left"),
  });
  const run = (signal = new AbortController().signal) => ({ signal, timeoutMs: 5_000, mayStart: () => true });
  const req = { ...REQ, kind: "tie-break", round: 1, disputes: [F] };
  assert.equal((await made.tieBreak(req, run())).head, head, "answered while the removal still runs");
  const stopped = new AbortController();
  const gone = made.tieBreak(req, run(stopped.signal));
  stopped.abort();
  await assert.rejects(gone, (e) => e.name === "NotStarted" && e.why === "stopped");
  const second = made.tieBreak(req, run());
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(order, ["open"]);
  finish();
  await second;
  await made.tieBreak(req, run());
  assert.deepEqual(order, ["open", "open", "left", "open"]);
});

test("the socket's directory is made once and taken over ever after, so a mount of it sees every later start", async () => {
  const t = setup();
  const dir = dirname(t.config.socket);
  rmSync(dir, { recursive: true });
  mkdirSync(dir, { mode: 0o700 }); // as Docker makes it, or with another mode: the service sets its own
  const made = statSync(dir).ino;
  mkdirSync(join(dir, ".sandboxd-bind-old"));
  const start = () => startReviewService({ config: t.file, house }, () => {}, overrides());
  const first = await start();
  servers.push(first);
  const old = statSync(t.config.socket).ino;
  const second = await start(); // the first one's socket file is still there, as after a kill
  servers.push(second);
  assert.deepEqual([statSync(dir).ino, statSync(dir).mode & 0o7777, readdirSync(dir)], [made, 0o755, ["review.sock"]]);
  assert.notEqual(statSync(t.config.socket).ino, old);
  assert.equal((await requestReview(t.config.socket, REQ, later())).status, "verdict");
  // Missing, it is made; a link in its place is never followed.
  const u = setup();
  rmSync(dirname(u.config.socket), { recursive: true });
  servers.push(await startReviewService({ config: u.file, house }, () => {}, overrides()));
  assert.equal(statSync(dirname(u.config.socket)).mode & 0o7777, 0o755);
  const v = setup();
  rmSync(dirname(v.config.socket), { recursive: true });
  const other = mkdtempSync(join(top, "other-"));
  symlinkSync(other, dirname(v.config.socket));
  await assert.rejects(startReviewService({ config: v.file, house }, () => {}, overrides()).then((x) => servers.push(x)), (e) => e.reason === "socket");
  assert.deepEqual([readdirSync(other), statSync(other).mode & 0o777], [[], 0o700]);
});

test("the start is whole or not at all: a fixed reason, and no socket", async () => {
  const refuse = async (t, reason, h = house) => {
    // One that does start is closed with the others, so a failure here is shown and never hangs the run.
    await assert.rejects(startReviewService({ config: t.file, house: h }, () => {}, overrides()).then((x) => servers.push(x)), (e) => { assert.equal(e.name, "StartError"); assert.equal(e.reason, reason); return true; });
    assert.ok(!existsSync(t.config.socket));
  };
  const t = setup();
  await refuse({ ...t, file: join(t.dir, "none.json") }, "config");
  await refuse(setup({ extra: 1 }), "config");
  await refuse(setup(), "rules", join(top, "nowhere"));
  const broken = join(top, "broken");
  mkdirSync(broken);
  copyFileSync(join(house, "rules.md"), join(broken, "rules.md"));
  writeFileSync(join(broken, "build-standard.json"), "{}");
  await refuse(setup(), "rules", broken);
  const linked = setup();
  mkdirSync(join(linked.dir, "elsewhere"));
  symlinkSync(join(linked.dir, "elsewhere"), linked.config.root);
  await refuse(linked, "root");
  const unproved = setup({ codex: { ...setup().config.codex, bin: executable(join(top, "bin", "no-sandbox"), codexWith("process.exit(101)")) } });
  await refuse(unproved, "sandbox");
  assert.deepEqual(readdirSync(unproved.config.root), [], "the proof leaves nothing");
  // The socket's directory is made, its parent never: on the host that one is the unit's.
  const at = setup().dir;
  await refuse(setup({ socket: join(at, "none", "socket", "review.sock") }), "socket");
  assert.ok(!existsSync(join(at, "none")));
  // A name too long to bind.
  await refuse(setup({ socket: join(at, "x".repeat(100), "review.sock") }), "listen");
  // What an earlier service left is swept before the first request.
  const swept = setup();
  mkdirSync(join(swept.config.root, "review-old"), { recursive: true });
  servers.push(await startReviewService({ config: swept.file, house }, () => {}, overrides()));
  assert.deepEqual(readdirSync(swept.config.root), []);
});

test("the configuration is exact, and the model's user is never root", () => {
  const { config } = setup();
  assert.deepEqual(parseConfig(JSON.stringify(config)), config);
  const bad = (over) => assert.throws(() => parseConfig(JSON.stringify({ ...config, ...over })), /^Error: review-config-[a-z]+$/);
  for (const x of [{ socket: "run/x.sock" }, { root: "/a/../b" }, { root: "/" }, { root: "/a//b" }, { concurrency: 0 }, { concurrency: 1.5 }, { extra: 1 }, { opus: null }, { opus: { ...config.opus, model: 'x"\n' } }, { github: { ...config.github, owner: "a/b" } }]) bad(x);
  for (const x of [{ uid: 0 }, { gid: 0 }, { uid: "65534" }, { effort: "max" }, { bin: "codex" }, { key: "x" }]) bad({ codex: { ...config.codex, ...x } });
  for (const t of ["", "[]", "null", "{"]) assert.throws(() => parseConfig(t), /^Error: review-config-/);
});

test("a secret is one private regular file, and the GitHub token is never in the URL", async () => {
  assert.equal(await readSecret(join(top, "keys", "github")), KEYS.github);
  const link = join(top, "link");
  symlinkSync(join(top, "keys", "github"), link);
  const big = join(top, "big");
  writeFileSync(big, "x".repeat(5000), { mode: 0o600 });
  for (const f of [link, big, join(top, "keys")]) await assert.rejects(readSecret(f));
  if (uid === 0) {
    const theirs = join(top, "theirs");
    writeFileSync(theirs, KEYS.github, { mode: 0o600 });
    chownSync(theirs, 65534, 65534);
    await assert.rejects(readSecret(theirs), /refused/, "a file the model's user owns is not the service's");
  }
  const r = await githubRemote({ owner: "acme", token: async () => KEYS.github })("demo");
  assert.equal(r.url, "https://github.com/acme/devos-demo.git");
  assert.equal(r.env.GIT_CONFIG_VALUE_0, `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${KEYS.github}`).toString("base64")}`);
  await assert.rejects(githubRemote({ owner: "acme", token: async () => "two\nlines_of_a_token_0123456789" })("demo"), /refused/);
});

test("the entry point that finds no configuration says so and ends with an error", () => {
  const r = spawnSync(process.execPath, [fileURLToPath(new URL("../dist/main.js", import.meta.url))], { encoding: "utf8", timeout: 20_000 });
  assert.equal(r.status, 1);
  assert.equal(r.stdout, '{"event":"review-start-failed","reason":"config"}\n');
});

test("c3-b-3c-1: the proof runs its command for real: each thing a sandbox must stop, and is not stopped, refuses the start", async () => {
  const root = join(top, "proof");
  mkdirSync(root);
  const own = { ...(uid === 0 ? { user: model } : {}), model: "gpt-x", effort: "high" };
  /** A Codex whose sandbox runs the command after `before` (what it stops), and may change its exit and output. */
  const prove = (name, before, files = []) => proveSandbox({ ...own, bin: executable(join(top, "bin", name), codexWith(`(() => {
    const a = process.argv.slice(4), home = process.env.HOME; ${before}
    const r = spawnSync(a[0], a.slice(1), { stdio: ["ignore", "inherit", "inherit"] });
    for (const d of [home, "."]) try { fs.chmodSync(d, 0o700); } catch {}
    process.exit(r.status ?? 1);
  })()`)) }, root, files);
  // What a real sandbox does, done by hand: nothing can be written, and the port leads nowhere.
  const readOnly = 'fs.chmodSync(home, 0o500); if (process.getuid() !== 0) try { fs.chmodSync(".", 0o500); } catch {}';
  const noNetwork = 'a[4] = "1";';
  const sealed = `${readOnly} ${noNetwork}`;
  const refused = (p) => assert.rejects(p, /^Error: review-sandbox-not_proved$/);
  await prove("sealed", sealed);
  await refused(prove("no-sandbox-at-all", ""));
  // A Codex that no longer gives the model's commands what its git needs. By the environment: the checkout is not the model user's to change.
  await refused(prove("no-git", `${sealed} process.env.GIT_DIR = "/nonexistent";`));
  await refused(prove("writes", noNetwork));
  await refused(prove("network", readOnly));
  await refused(prove("cannot-read", `${sealed} a[2] = "exit 11";`));
  await refused(prove("says-nothing", `${sealed} a[2] = "true";`));
  await refused(prove("fails", "process.exit(0);"));
  // A private file the model's user can read is found by that user, inside its sandbox.
  const open = join(top, "open");
  writeFileSync(open, "x", { mode: 0o644 });
  await refused(prove("private", sealed, [open]));
  if (uid === 0) await prove("closed", sealed, [join(top, "keys", "codex")]);
  assert.deepEqual(readdirSync(root), []);
});
