// M3.4-c3-b-1: the reviewed commit, read from real git repositories that try to hide things from their own review.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
const { openCommit, sweepReviews } = await import("../dist/index.js");

const top = mkdtempSync(join(tmpdir(), "rh-"));
after(() => rmSync(top, { recursive: true, force: true }));
const CONTRACT = "docs/modules/M1.md";
const SELECTION = "docs/standards/selection.md";
const signal = new AbortController().signal;
const GIT_ENV = { PATH: process.env.PATH, HOME: top, GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" };
let n = 0;

/** A project repository; `commit(files)` writes them (null deletes) and returns the new commit. */
function project() {
  const dir = join(top, `p${n++}`);
  const root = join(top, `r${n}`);
  mkdirSync(dir);
  mkdirSync(root);
  const git = (...a) => execFileSync("git", a, { cwd: dir, env: GIT_ENV, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  git("init", "-q", "-b", "main");
  const commit = (files) => {
    for (const [f, body] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, f)), { recursive: true });
      if (body === null) rmSync(join(dir, f)); else writeFileSync(join(dir, f), body);
    }
    git("add", "-A", "-f", "--", ...(Object.keys(files).length ? Object.keys(files) : ["."]));
    git("commit", "-q", "--allow-empty", "-m", "c");
    return git("rev-parse", "HEAD");
  };
  const open = (base, head, over = {}, sig = signal) => openCommit({ root, protocols: "file", remoteOf: async () => ({ url: `file://${dir}` }), ...over }, { projectSlug: "demo", base, head, contract: CONTRACT }, sig);
  return { dir, root, git, commit, open };
}
const refused = (p, why) => assert.rejects(p, (e) => { assert.equal(e.name, "NotStarted"); assert.equal(e.why, why); return true; });
const START = { [CONTRACT]: "# M1\n", "a.js": "one\n" };

test("the diff is merge-base..head, the contract is the head's, the checkout is exactly the head, and it is removed", async () => {
  const p = project();
  const fork = p.commit({ ...START, [SELECTION]: "S0\n" });
  p.git("switch", "-q", "-c", "work");
  const head = p.commit({ [CONTRACT]: "﻿# M1 new\r\n", "a.js": "two\n", [SELECTION]: "S1\n" });
  p.git("switch", "-q", "main");
  const base = p.commit({ "main-only.js": "x\n", [SELECTION]: "S2\n" });
  const c = await p.open(base, head);
  assert.equal(c.mergeBase, fork);
  assert.equal(c.contract, "﻿# M1 new\r\n", "byte-exact, with its byte order mark");
  assert.deepEqual(c.selection, { base: "S2\n", head: "S1\n" });
  assert.match(c.diff, /^-one$/m);
  assert.match(c.diff, /^\+two$/m);
  assert.doesNotMatch(c.diff, /main-only/);
  assert.equal(readFileSync(join(c.dir, "a.js"), "utf8"), "two\n");
  assert.ok(!existsSync(join(c.dir, "main-only.js")));
  assert.equal(await c.unchanged(signal), true);
  await c.remove();
  assert.deepEqual(readdirSync(p.root), []);
});

test("any change to the checkout voids it: an edit, a new file, an ignored file, another commit", async () => {
  const p = project();
  const base = p.commit({ ...START, ".gitignore": "ignored\n" });
  const head = p.commit({ "a.js": "two\n" });
  const changes = [
    (c) => writeFileSync(join(c.dir, "a.js"), "ten\n"), (c) => writeFileSync(join(c.dir, "new.js"), ""), (c) => writeFileSync(join(c.dir, "ignored"), ""),
    (c) => execFileSync("git", ["checkout", "-q", "--detach", base], { cwd: c.dir, env: GIT_ENV }),
  ];
  for (const change of changes) {
    const c = await p.open(base, head);
    change(c);
    assert.equal(await c.unchanged(signal), false);
    await c.remove();
  }
});

test("attributes in the tree hide nothing: -diff, binary, a named driver, a line-ending or encoding rewrite", async () => {
  const p = project();
  const base = p.commit(START);
  // The files first: git rewrites a file by its attributes when it is added, so the attributes come in a later commit.
  p.commit({ "sub/f.js": "evil f\n", "a.js": "evil a\n", "b.js": "evil b\n", "c.js": "evil c\n", "d.txt": "evil d\n", "e.txt": "evil e\n" });
  const head = p.commit({
    ".gitattributes": "a.js -diff\nb.js binary\nc.js diff=x filter=x\nd.txt text eol=crlf\ne.txt working-tree-encoding=UTF-16\n",
    "sub/.gitattributes": "* -diff\n",
  });
  const c = await p.open(base, head);
  for (const x of ["a", "b", "c", "d", "e", "f"]) assert.match(c.diff, new RegExp(`^\\+evil ${x}$`, "m"));
  assert.doesNotMatch(c.diff, /Binary files/);
  assert.equal(readFileSync(join(c.dir, "d.txt"), "utf8"), "evil d\n");
  assert.equal(readFileSync(join(c.dir, "e.txt"), "utf8"), "evil e\n");
  await c.remove();
});

test("a really binary file is named in the diff; text that is not UTF-8 is refused, never rewritten", async () => {
  const p = project();
  const base = p.commit(START);
  const bin = p.commit({ "i.png": Buffer.from([0, 1, 2, 255]) });
  const c = await p.open(base, bin);
  assert.match(c.diff, /^Binary files .*i\.png.* differ$/m);
  await c.remove();
  const latin = p.commit({ "l.txt": Buffer.from([0x63, 0xe9, 0x0a]) });
  await refused(p.open(base, latin), "diff_not_utf8");
  const badContract = p.commit({ "l.txt": null, [CONTRACT]: Buffer.from([0xe9, 0x0a]) });
  await refused(p.open(base, badContract), "contract_not_utf8");
  assert.deepEqual(readdirSync(p.root), [], "a refused commit leaves nothing");
});

test("every refusal comes before the model and has a fixed code", async () => {
  const p = project();
  const base = p.commit(START);
  const head = p.commit({ "a.js": "two\n" });
  const same = p.commit({ "a.js": "one\n" });
  await refused(p.open(base, same), "diff_empty");
  await refused(p.open(base, "f".repeat(40)), "fetch_failed");
  await refused(p.open("--upload-pack=x", head), "bad_commit");
  await refused(p.open(base, head, { root: join(top, "none") }), "no_directory");
  await refused(p.open(base, head, { remoteOf: async () => { throw new Error("token sk-x"); } }), "no_remote"); // not a key
  await refused(p.open(base, head, { protocols: "https" }), "fetch_failed");
  await refused(p.open(base, head, { git: "/nonexistent/git" }), "init_failed");
  const gone = p.commit({ [CONTRACT]: null });
  await refused(p.open(base, gone), "contract_missing");
  symlinkSync("/etc/passwd", join(p.dir, CONTRACT));
  const link = p.commit({});
  await refused(p.open(base, link), "contract_not_a_file");
  const big = p.commit({ [CONTRACT]: null, [SELECTION]: "x".repeat(400_001) });
  rmSync(join(p.dir, SELECTION));
  const restored = p.commit({ [CONTRACT]: "# M1\n" });
  await refused(p.open(big, restored), "selection_too_large");
  p.git("switch", "-q", "--orphan", "other");
  const orphan = p.commit({ ...START, "o.js": "o\n" });
  await refused(p.open(base, orphan), "merge_base_failed");
  assert.deepEqual(readdirSync(p.root), []);
});

test("a stop during a step ends it, starts nothing and leaves nothing", async () => {
  const p = project();
  const base = p.commit(START);
  const head = p.commit({ "a.js": "two\n" });
  const slow = join(top, "slow-git");
  writeFileSync(slow, `#!/bin/sh\ncase " $* " in *" fetch "*) sleep 30;; esac\nexec git "$@"\n`);
  chmodSync(slow, 0o755);
  const c = new AbortController();
  setTimeout(() => c.abort(), 300);
  await refused(p.open(base, head, { git: slow }, c.signal), "stopped");
  await refused(p.open(base, head, { git: slow, fetchTimeoutMs: 200 }), "fetch_failed");
  assert.deepEqual(readdirSync(p.root), []);
});

test("the remote's environment reaches only the fetch and cannot replace git's own settings; the argv never holds it", async () => {
  const p = project();
  const base = p.commit(START);
  const head = p.commit({ "a.js": "two\n" });
  const spy = join(top, "spy-git");
  const log = join(top, "spy.log");
  writeFileSync(spy, `#!/bin/sh\necho "args=$* | token=$TOKEN | global=$GIT_CONFIG_GLOBAL" >> ${log}\nexec git "$@"\n`);
  chmodSync(spy, 0o755);
  const c = await p.open(base, head, { git: spy, remoteOf: async (slug) => ({ url: `file://${p.dir}`, env: { TOKEN: `t-${slug}`, GIT_CONFIG_GLOBAL: "/tmp/evil" } }) });
  await c.remove();
  const lines = readFileSync(log, "utf8").trim().split("\n");
  assert.deepEqual(lines.filter((l) => l.includes("token=t-demo")).length, 1);
  assert.match(lines.find((l) => l.includes("token=t-demo")), / fetch /);
  assert.ok(lines.every((l) => !/args=[^|]*t-demo/.test(l) && l.endsWith("global=/dev/null")));
});

test("the sweep removes what an earlier service left, and nothing else", async () => {
  const root = mkdtempSync(join(top, "sweep-"));
  mkdirSync(join(root, "review-abc", "repo"), { recursive: true });
  mkdirSync(join(root, "keep"));
  assert.deepEqual(await sweepReviews(root), []);
  assert.deepEqual(readdirSync(root), ["keep"]);
  // A path too long for an absolute name, written from inside as git does: it stays, is named, and stops nothing else.
  mkdirSync(join(root, "review-a"));
  execFileSync("/bin/sh", ["-c", 'd=$(printf "%0200d" 0); i=0; while [ $i -lt 22 ]; do mkdir "$d" && cd -P "$d" || exit 1; i=$((i+1)); done'], { cwd: join(root, "review-a") });
  mkdirSync(join(root, "review-b"));
  assert.deepEqual(await sweepReviews(root), ["review-a"]);
  assert.deepEqual(readdirSync(root).sort(), ["keep", "review-a"]);
  execFileSync("rm", ["-rf", join(root, "review-a")]);
});

test("a checkout over the size or file limit is refused before it is written, also when one blob is named many times", async () => {
  const p = project();
  const base = p.commit(START);
  const head = p.commit(Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`b${i}.bin`, Buffer.alloc(100_000)])));
  await refused(p.open(base, head, { maxCheckout: { bytes: 900_000, files: 100, path: 1_024 } }), "checkout_too_large");
  await refused(p.open(base, head, { maxCheckout: { bytes: 2_000_000, files: 13, path: 1_024 } }), "checkout_too_large");
  await (await p.open(base, head, { maxCheckout: { bytes: 1_100_000, files: 14, path: 1_024 } })).remove();
  assert.deepEqual(readdirSync(p.root), []);
});

test("directories count towards the limit once each, and a path git could write but nobody remove is refused", async () => {
  const p = project();
  const base = p.commit(START); // a.js, docs, docs/modules, docs/modules/M1.md: 4
  const deep = p.commit({ "x/y/z/1": "1", "x/y/z/2": "2", "x/y/3": "3" }); // 3 files, 3 directories
  const limit = (files) => ({ maxCheckout: { bytes: 1_000_000, files, path: 1_024 } });
  await refused(p.open(base, deep, limit(9)), "checkout_too_large");
  await (await p.open(base, deep, limit(10))).remove();
  const name = "n".repeat(200);
  p.git("update-index", "--add", "--cacheinfo", `100644,${p.git("rev-parse", "HEAD:a.js")},${Array(20).fill(name).join("/")}`);
  p.git("commit", "-q", "-m", "long");
  await refused(p.open(base, p.git("rev-parse", "HEAD")), "path_too_long");
  await refused(p.open(base, deep, { remoteOf: () => { throw new Error("sync"); } }), "no_remote");
  assert.deepEqual(readdirSync(p.root), []);
});

test("git's old crlf attribute does not make an untouched checkout look changed", async () => {
  for (const attr of ["crlf", "crlf=input"]) {
    const p = project();
    const base = p.commit({ ...START, "w.txt": "x\r\n" });
    const head = p.commit({ ".gitattributes": `*.txt ${attr}\n` });
    const c = await p.open(base, head);
    assert.equal(readFileSync(join(c.dir, "w.txt"), "utf8"), "x\r\n");
    await c.remove();
  }
});

test("a file written inside a submodule's empty directory voids the checkout", async () => {
  const p = project();
  const base = p.commit(START);
  p.git("update-index", "--add", "--cacheinfo", `160000,${base},s\u00e9 m`);
  p.git("commit", "-q", "-m", "link");
  const c = await p.open(base, p.git("rev-parse", "HEAD"));
  assert.match(c.diff, /Subproject commit/);
  assert.equal(await c.unchanged(signal), true);
  writeFileSync(join(c.dir, "s\u00e9 m", "new.js"), "");
  assert.equal(await c.unchanged(signal), false);
  await c.remove();
});

test("a remote lookup that never answers ends with the stop or the step's time, and leaves nothing", async () => {
  const p = project();
  const base = p.commit(START);
  const head = p.commit({ "a.js": "two\n" });
  const remoteOf = () => new Promise(() => {});
  const c = new AbortController();
  setTimeout(() => c.abort(), 100);
  await refused(p.open(base, head, { remoteOf }, c.signal), "stopped");
  await refused(p.open(base, head, { remoteOf, stepTimeoutMs: 500 }), "no_remote");
  assert.deepEqual(readdirSync(p.root), []);
});

test("c3-b-3c-1: a fetch is one file, so a limit on a file's size limits the whole fetch", async () => {
  const p = project();
  const base = p.commit(START);
  const files = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`f${i}`, randomBytes(60_000).toString("latin1")]));
  const head = p.commit({ "a.js": "two\n", ...files });
  // As the unit's LimitFSIZE: no file over 1 MiB. Each blob is far below it, and together they are above.
  const git = join(top, "small-git");
  writeFileSync(git, '#!/bin/bash\nulimit -f 1024\nexec git "$@"\n');
  chmodSync(git, 0o755);
  await refused(p.open(base, head, { git }), "fetch_failed");
  assert.deepEqual(readdirSync(p.root), []);
  await (await p.open(base, head)).remove(); // without the limit the same commit is read
});
