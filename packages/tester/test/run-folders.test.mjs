// M3.3-c2-b-2a (docs/modules/M3.3.md, decision 17): the Tester's folders, with real git, cp and rm on real directories.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { FolderRoot } from "../dist/index.js";

const git = (cwd, ...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...a], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { PATH: process.env.PATH, HOME: cwd, GIT_CONFIG_NOSYSTEM: "1" } }).trim();
const name = () => `t-${randomUUID()}`;
const code = (c) => (e) => { assert.equal(e.name, "FolderError"); assert.equal(e.code, c); assert.equal(e.message, c); return true; };

/** A repository with two commits, filled by `first` and `second`, and an empty root. */
function world(t, { first = (d) => fs.writeFileSync(path.join(d, "old"), "1"), second = () => {}, opt = {} } = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "rf-"));
  t.after(() => { execFileSync("chmod", ["-R", "u+rwx", base]); execFileSync("rm", ["-rf", base]); });
  const src = path.join(base, "src"), root = path.join(base, "root");
  fs.mkdirSync(src); fs.mkdirSync(root);
  git(src, "init", "-q", "-b", "main");
  const commit = (fill) => { fill(src); git(src, "add", "-A"); git(src, "commit", "-q", "--allow-empty", "-m", "c"); return git(src, "rev-parse", "HEAD"); };
  const old = commit(first), head = commit(second);
  git(src, "config", "uploadpack.allowAnySHA1InWant", "true");
  const at = new FolderRoot({ root, protocols: "file", ...opt });
  return { base, src, root, old, head, at, folders: at.of(async () => ({ url: `file://${src}` })), ls: () => fs.readdirSync(root).sort() };
}
/** An installed folder, filled by `fill(repo, dir)`. */
async function installed(w, fill = () => {}) {
  const from = name();
  const dir = await w.folders.make(from, w.head);
  fill(path.join(dir, "repo"), dir);
  return { from, dir };
}

test("make: exactly the asked commit, with its modes and links, and nothing beside it", async (t) => {
  const w = world(t, { second: (d) => {
    fs.rmSync(path.join(d, "old"));
    fs.mkdirSync(path.join(d, "bin")); fs.writeFileSync(path.join(d, "bin", "run"), "#!/bin/sh\n", { mode: 0o755 });
    fs.symlinkSync("/etc/passwd", path.join(d, "out")); fs.writeFileSync(path.join(d, "ünï \n x"), "n");
  } });
  const wt = name();
  const dir = await w.folders.make(wt, w.head);
  assert.equal(dir, path.join(w.root, wt));
  assert.deepEqual(fs.readdirSync(dir), ["repo"], "no repository, so no remote and no token, is left for the commit's code");
  const repo = path.join(dir, "repo");
  assert.deepEqual(fs.readdirSync(repo).sort(), ["bin", "out", "ünï \n x"]);
  assert.equal(fs.statSync(path.join(repo, "bin", "run")).mode & 0o111, 0o111);
  assert.equal(fs.readlinkSync(path.join(repo, "out")), "/etc/passwd");
  assert.deepEqual(fs.readdirSync(path.join(await w.folders.make(name(), w.old), "repo")), ["old"], "an older commit by its id");
});

test("make: the commit's own attributes change no byte", async (t) => {
  const w = world(t, { second: (d) => { fs.writeFileSync(path.join(d, "a.txt"), "one\ntwo $Id$\n"); fs.writeFileSync(path.join(d, ".gitattributes"), "a.txt text eol=crlf ident filter=x\n"); } });
  const dir = await w.folders.make(name(), w.head);
  assert.equal(fs.readFileSync(path.join(dir, "repo", "a.txt"), "utf8"), "one\ntwo $Id$\n");
});

test("make: a submodule is an empty directory, whatever the commit says about it", async (t) => {
  for (const modules of ['[submodule "m"]\n\tpath = m\n\turl = https://example.com/m\n', '[submodule "m"]\n\tpath = m\n\turl = x\n\tupdate = !touch pwned\n', "[broken"]) {
    const w = world(t);
    git(w.src, "update-index", "--add", "--cacheinfo", `160000,${w.old},m`);
    fs.writeFileSync(path.join(w.src, ".gitmodules"), modules);
    const blob = git(w.src, "hash-object", "-w", ".gitmodules");
    git(w.src, "update-index", "--add", "--cacheinfo", `100644,${blob},.gitmodules`);
    const sha = git(w.src, "commit-tree", "-m", "s", "-p", w.head, git(w.src, "write-tree"));
    const repo = path.join(await w.folders.make(name(), sha), "repo");
    assert.deepEqual(fs.readdirSync(repo).sort(), [".gitmodules", "m", "old"], modules);
    assert.deepEqual(fs.readdirSync(path.join(repo, "m")), []);
  }
});

test("make: refuses a bad name or id, a taken folder, a commit that is not there, another protocol and a cancel", async (t) => {
  const w = world(t);
  for (const bad of ["../x", "t-1", `t-${randomUUID()}/x`, "build", `gone-${randomUUID()}`]) await assert.rejects(w.folders.make(bad, w.head), code("bad_name"));
  await assert.rejects(w.folders.make(name(), "main"), code("bad_commit"));
  assert.deepEqual(w.ls(), []);
  const taken = name();
  fs.mkdirSync(path.join(w.root, taken));
  await assert.rejects(w.folders.make(taken, w.head), (e) => e.code === "EEXIST");
  await assert.rejects(w.folders.make(name(), "a".repeat(40)), code("fetch_failed"));
  await assert.rejects(new FolderRoot({ root: w.root }).of(async () => ({ url: `file://${w.src}` })).make(name(), w.head), code("fetch_failed"));
  const stop = new AbortController(); stop.abort();
  await assert.rejects(w.folders.make(name(), w.head, stop.signal), code("stopped"));
  assert.throws(() => new FolderRoot({ root: "x" }), code("bad_root"));
});

test("make: a commit over the limits is refused before a file of it is written", async (t) => {
  // One blob of 1 MB named 40 times: a pack of about 1 kB.
  const bomb = world(t, { opt: { checkout: { bytes: 8 * 1_048_576, entries: 1_000 } }, second: (d) => { for (let i = 0; i < 40; i++) fs.writeFileSync(path.join(d, `f${i}`), "a".repeat(1_048_576)); } });
  const wt = name();
  await assert.rejects(bomb.folders.make(wt, bomb.head), code("too_large"));
  assert.deepEqual(fs.readdirSync(path.join(bomb.root, wt, "repo")), []);
  await bomb.folders.remove(wt);
  assert.deepEqual(bomb.ls(), [], "a half made folder is removed too");
  const many = world(t, { opt: { checkout: { bytes: 1_048_576, entries: 5 } }, second: (d) => { fs.mkdirSync(path.join(d, "a/b/c/d/e"), { recursive: true }); fs.writeFileSync(path.join(d, "a/b/c/d/e/f"), ""); } });
  await assert.rejects(many.folders.make(name(), many.head), code("too_large"));
  // The pack itself is over the limit: random bytes do not compress.
  const pack = world(t, { opt: { checkout: { bytes: 1_048_576, entries: 100 } }, second: (d) => fs.writeFileSync(path.join(d, "r"), execFileSync("head", ["-c", "4000000", "/dev/urandom"], { maxBuffer: 5e6 })) });
  await assert.rejects(pack.folders.make(name(), pack.head), code("fetch_failed"));
});

test("copy: the same files, modes, links and times, only `repo`, and the two folders share nothing", async (t) => {
  const w = world(t);
  const { from, dir } = await installed(w, (repo, d) => {
    fs.writeFileSync(path.join(d, "output.log"), "x"); fs.mkdirSync(path.join(d, "cache"));
    fs.mkdirSync(path.join(repo, "node_modules/.bin"), { recursive: true });
    fs.writeFileSync(path.join(repo, "node_modules/m.js"), "m", { mode: 0o755 });
    fs.symlinkSync("../m.js", path.join(repo, "node_modules/.bin/m")); fs.symlinkSync("/etc", path.join(repo, "etc")); fs.symlinkSync("nowhere", path.join(repo, "broken"));
    fs.utimesSync(path.join(repo, "node_modules/m.js"), 1e9, 1e9);
  });
  const to = await w.folders.copy(from, name());
  assert.deepEqual(fs.readdirSync(to), ["repo"]);
  const r = path.join(to, "repo");
  assert.deepEqual(fs.readdirSync(r).sort(), ["broken", "etc", "node_modules", "old"]);
  assert.deepEqual(["etc", "broken", "node_modules/.bin/m"].map((l) => fs.readlinkSync(path.join(r, l))), ["/etc", "nowhere", "../m.js"]);
  const st = fs.statSync(path.join(r, "node_modules/m.js"));
  assert.deepEqual([st.mode & 0o777, st.mtimeMs], [0o755, 1e12]);
  fs.writeFileSync(path.join(r, "node_modules/m.js"), "changed");
  assert.equal(fs.readFileSync(path.join(dir, "repo/node_modules/m.js"), "utf8"), "m");
});

test("copy: what the commit's code put in the way is refused, never followed", async (t) => {
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "rf-out-"));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  fs.writeFileSync(path.join(outside, "host-file"), "host only");
  const w = world(t, { opt: { installed: { bytes: 100_000, entries: 20 } } });
  for (const [what, want, fill] of [
    ["a link in repo's place", "not_a_folder", (repo) => { fs.rmSync(repo, { recursive: true }); fs.symlinkSync(outside, repo); }],
    ["a file in repo's place", "not_a_folder", (repo) => { fs.rmSync(repo, { recursive: true }); fs.writeFileSync(repo, ""); }],
    ["no repo", "list_failed", (repo) => fs.rmSync(repo, { recursive: true })],
    ["a pipe", "special_file", (repo) => execFileSync("mkfifo", [path.join(repo, "p")])],
    ["a huge file without content", "too_large", (repo) => { fs.writeFileSync(path.join(repo, "s"), ""); fs.truncateSync(path.join(repo, "s"), 2 ** 40); }],
    ["too many files", "too_large", (repo) => { for (let i = 0; i < 25; i++) fs.writeFileSync(path.join(repo, `f${i}`), ""); }],
  ]) {
    const { from } = await installed(w, fill);
    const to = name();
    await assert.rejects(w.folders.copy(from, to), code(want), what);
    assert.deepEqual(fs.readdirSync(path.join(w.root, to)), [], what);
  }
  await assert.rejects(w.folders.copy(`../${path.basename(outside)}`, name()), code("bad_name"));
});

test("copy: a listing of millions of entries is cut off, not held in memory", async (t) => {
  const w = world(t);
  const { from } = await installed(w);
  // A stand-in for `find` on a folder that holds 16 million hard links, which no test can make in good time.
  const bin = path.join(w.base, "bin"); fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "find"), "#!/bin/sh\necho 'd 0'; yes 'f 0' | head -n 16000000\n", { mode: 0o755 });
  const script = `import { FolderRoot } from ${JSON.stringify(new URL("../dist/index.js", import.meta.url).href)};
    const before = process.resourceUsage().maxRSS;
    const e = await new FolderRoot({ root: ${JSON.stringify(w.root)} }).of(async () => ({ url: "" })).copy(${JSON.stringify(from)}, ${JSON.stringify(name())}).catch((x) => x.code);
    console.log(JSON.stringify([e, (process.resourceUsage().maxRSS - before) / 1024]));`;
  const [end, mb] = JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", script], { env: { PATH: `${bin}:${process.env.PATH}` }, encoding: "utf8" }));
  assert.equal(end, "too_large");
  assert.ok(mb < 100, `${mb} MB`);
});

test("copy: a folder that is taken away while it is copied gives no copy to test", async (t) => {
  const w = world(t);
  const { from, dir } = await installed(w, (repo) => fs.writeFileSync(path.join(repo, "a"), "a"));
  // `cp` as another process's sweep would meet it: the copy ends well, and the folder was renamed meanwhile.
  const bin = path.join(w.base, "bin"); fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "cp"), `#!/bin/sh\n/bin/cp "$@" && mv ${dir} ${w.root}/gone-${from.slice(2)}\n`, { mode: 0o755 });
  const PATH = process.env.PATH;
  process.env.PATH = `${bin}:${PATH}`;
  try { await assert.rejects(w.folders.copy(from, name()), code("source_gone")); } finally { process.env.PATH = PATH; }
});

test("remove: a tree that is closed or deeper than any path goes whole; links are not followed; twice is fine", async (t) => {
  const w = world(t);
  const outside = path.join(w.base, "outside"); fs.mkdirSync(outside); fs.writeFileSync(path.join(outside, "f"), "", { mode: 0o400 });
  const { from } = await installed(w, (repo) => {
    fs.symlinkSync(outside, path.join(repo, "l"));
    execFileSync(process.execPath, ["-e", "const d = 'd'.repeat(200); for (let i = 0; i < 60; i++) { fs.mkdirSync(d); process.chdir(d); }"], { cwd: repo });
    fs.mkdirSync(path.join(repo, "shut/in"), { recursive: true }); fs.chmodSync(path.join(repo, "shut/in"), 0o000); fs.chmodSync(path.join(repo, "shut"), 0o000);
  });
  await w.folders.remove(from);
  assert.deepEqual(w.ls(), []);
  assert.equal(fs.statSync(path.join(outside, "f")).mode & 0o777, 0o400);
  await w.folders.remove(from);
  await w.folders.remove(name());
  await assert.rejects(w.folders.remove("outside"), code("bad_name"));
});

test("sweep: takes what no job holds once its run is gone, and nothing that is not the Tester's", async (t) => {
  const w = world(t);
  const [held, left, stuck, dead] = [name(), name(), name(), name()];
  for (const n of [held, left, stuck]) await w.folders.make(n, w.head);
  w.folders.leave(left); w.folders.leave(stuck);
  fs.mkdirSync(path.join(w.root, dead)); // an earlier process's
  const half = `gone-${randomUUID()}`; fs.mkdirSync(path.join(w.root, half, "x"), { recursive: true });
  fs.mkdirSync(path.join(w.root, "build-m1")); fs.mkdirSync(path.join(w.root, "t-x"));
  const asked = [];
  assert.deepEqual(await w.at.sweep(async (id) => { asked.push(`t-${id}`); if (`t-${id}` === stuck) throw new Error("cleanup_pending"); }), [stuck]);
  assert.deepEqual(asked.sort(), [left, stuck, dead].sort(), "a run of a job that is under way is never cancelled");
  assert.deepEqual(w.ls(), [held, stuck, "build-m1", "t-x"].sort());
  assert.deepEqual(await w.at.sweep(async () => {}), []);
  assert.deepEqual(w.ls(), [held, "build-m1", "t-x"].sort());
});

test("sweep: a stop takes no further folder, and the next sweep takes the rest", async (t) => {
  const w = world(t);
  for (const n of [name(), name(), name()]) fs.mkdirSync(path.join(w.root, n));
  const stop = new AbortController();
  let asked = 0;
  assert.deepEqual(await w.at.sweep(async () => { asked++; stop.abort(); }, stop.signal), []);
  assert.deepEqual([asked, w.ls().length], [1, 2]);
  assert.deepEqual(await w.at.sweep(async () => {}), []);
  assert.deepEqual(w.ls(), []);
});

test("make: git is the first thing the kernel ends when memory runs out, not this process", async (t) => {
  const w = world(t);
  const bin = path.join(w.base, "bin"), seen = path.join(w.base, "seen");
  const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "git"), `#!/bin/sh\ncat /proc/self/oom_score_adj >> '${seen}'\nexec '${real}' "$@"\n`, { mode: 0o755 });
  const before = process.env.PATH;
  process.env.PATH = `${bin}:${before}`;
  try { await w.folders.make(name(), w.head); } finally { process.env.PATH = before; }
  assert.deepEqual([...new Set(fs.readFileSync(seen, "utf8").trim().split("\n"))], ["1000"]);
  assert.notEqual(fs.readFileSync("/proc/self/oom_score_adj", "utf8").trim(), "1000");
});
