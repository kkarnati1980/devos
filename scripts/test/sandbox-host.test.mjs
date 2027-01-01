// M3.1-c1-b (docs/modules/M3.1.md, decisions 1 and 5): the launcher's host bindings. `dockerCli` against a stub `docker`
// binary, `fileKeys` against a real directory, and the entry point's socket path.
import { test } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { mkdtempSync, writeFileSync, readFileSync, chmodSync, rmSync, mkdirSync, existsSync, statSync, symlinkSync, readdirSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { connect } from "node:net";
import { pathToFileURL } from "node:url";
import { dockerCli, fileKeys, listenPrivate, SWEEP_LISTING_OUTPUT } from "../../packages/sandbox/dist/index.js";

const run = (n) => `0f1e2d3c-4b5a-4968-8776-a5b4c3d2e1f${n}`;
// Pre-review of the PR427-r1 fix (low): a wall-clock deadline of 10 s, so a loaded CI runner never cuts a healthy start.
const until = async (f, ms = 10_000) => { const end = Date.now() + ms; while (!f() && Date.now() < end) await new Promise((r) => setTimeout(r, 5)); assert.ok(f()); };

test("AT8 (ADR-0011): dockerCli passes argv without a shell, kills a call at its timeout and caps its output", { timeout: 20_000 }, async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "devos-fake-docker-"));
  const bin = path.join(dir, "docker");
  writeFileSync(bin, [
    "#!/bin/sh",
    'case "$1" in',
    '  sleep) sleep 10 & echo $! > "$2"; wait ;;',
    "  big) head -c 200000 /dev/zero | tr '\\000' x ;;",
    // 200 000 three-byte characters (U+4E00): the cap must count bytes, not characters (Codex PR376-r2, low).
    "  wide) i=0; while [ $i -lt 2000 ]; do printf '\\344\\270\\200%.0s' $(seq 100); i=$((i+1)); done ;;",
    '  env) printf "%s|%s|%s" "$DOCKER_HOST" "$DOCKER_CONFIG" "${DOCKER_CONTEXT-unset}" ;;',
    '  secret) printf "%s|%s|%s" "${DEVOS_PROXY_TOKEN-unset}" "$DOCKER_HOST" "$PATH"; tr "\\000" " " < /proc/$$/cmdline > "$2" ;;',
    '  touch) : > "$2" ;;',
    '  *) for a in "$@"; do printf "%s|" "$a"; done; exit 3 ;;',
    "esac",
  ].join("\n") + "\n");
  chmodSync(bin, 0o755);
  const docker = dockerCli(bin);
  try {
    const t0 = Date.now();
    const pidFile = path.join(dir, "grandchild.pid");
    const slow = await docker(["sleep", pidFile], 300);
    assert.deepEqual(slow, { code: null, stdout: "", timeout: true });
    assert.ok(Date.now() - t0 < 5_000, "the call settles at its timeout, not when its children exit");
    // The whole process group is killed (pre-review c1 low): the stub's grandchild `sleep` is gone, not only the stub.
    const gpid = Number(readFileSync(pidFile, "utf8"));
    const alive = () => { try { return !/^\d+ \(.*\) Z/.test(readFileSync(`/proc/${gpid}/stat`, "utf8")); } catch { return false; } };
    await until(() => !alive());
    const big = await docker(["big"], 10_000);
    assert.equal(big.timeout, false);
    assert.equal(big.code, 0);
    assert.equal(big.stdout.length, 64 * 1024, "output is capped at 64 KiB");
    // The sweep's listing driver (design note "A sweep is one bounded pass that reaches every object") keeps more; a cap
    // that is not a positive whole number up to SWEEP_LISTING_OUTPUT falls back to 64 KiB.
    assert.equal(SWEEP_LISTING_OUTPUT, 8 * 1024 * 1024);
    assert.equal((await dockerCli(bin, SWEEP_LISTING_OUTPUT)(["big"], 10_000)).stdout.length, 200_000);
    assert.equal((await dockerCli(bin, 100_000)(["big"], 10_000)).stdout.length, 100_000);
    for (const bad of [0, -1, 1.5, Number.NaN, SWEEP_LISTING_OUTPUT + 1, "9"]) {
      assert.equal((await dockerCli(bin, bad)(["big"], 10_000)).stdout.length, 64 * 1024, `cap ${String(bad)} falls back`);
    }
    const wide = await docker(["wide"], 20_000);
    assert.equal(wide.code, 0);
    assert.ok(Buffer.byteLength(wide.stdout, "utf8") <= 64 * 1024 + 2, `multibyte output is capped at 64 KiB of bytes (${Buffer.byteLength(wide.stdout)})`);
    assert.ok(wide.stdout.startsWith("\u4e00\u4e00"), "the kept bytes are decoded as UTF-8");
    const echo = await docker(["inspect", "$(touch x)", "a b;c"], 10_000);
    assert.deepEqual(echo, { code: 3, stdout: "inspect|$(touch x)|a b;c|", timeout: false }, "each argv element is passed as is, no shell");
    // Codex PR387-r2 (medium): the daemon is fixed and root's CLI configuration (contexts) is never read.
    process.env.DOCKER_CONTEXT = "remote";
    try {
      assert.deepEqual(await docker(["env"], 10_000), { code: 0, stdout: "unix:///var/run/docker.sock|/nonexistent/devos-sandbox-docker-config|unset", timeout: false });
    } finally {
      delete process.env.DOCKER_CONTEXT;
    }
    // Design note "Secrets reach Docker by name, never by value" (Codex PR387-r3, medium): a step's secret values reach
    // the child through its environment; its command line (world-readable in /proc) holds only the names.
    const tok = "t".repeat(43);
    const cmdline = path.join(dir, "cmdline");
    assert.deepEqual(await docker(["secret", cmdline, "-e", "DEVOS_PROXY_TOKEN"], 10_000, { DEVOS_PROXY_TOKEN: tok }),
      { code: 0, stdout: `${tok}|unix:///var/run/docker.sock|/usr/local/bin:/usr/bin:/bin`, timeout: false });
    assert.ok(!readFileSync(cmdline, "utf8").includes(tok), "the token is not on the child's command line");
    assert.ok(readFileSync(cmdline, "utf8").includes("DEVOS_PROXY_TOKEN"), "its name is");
    assert.equal((await docker(["secret", cmdline], 10_000)).stdout.split("|")[0], "unset", "a call with no map passes no secret");
    // A map that could steer the CLI, or is not plain names and strings, refuses the call before anything is spawned.
    const marker = path.join(dir, "spawned");
    for (const bad of [{ DOCKER_HOST: "tcp://elsewhere:2375" }, { docker_config: "/root/.docker" }, { PATH: "/tmp" }, { LD_PRELOAD: "/tmp/x.so" }, { HOME: "/tmp" }, { "A-B": "x" }, { DEVOS_PROXY_TOKEN: "a\0b" }, { DEVOS_PROXY_TOKEN: 1 }, null, "X=1"]) {
      assert.deepEqual(await docker(["touch", marker], 10_000, bad), { code: null, stdout: "", timeout: false }, JSON.stringify(bad));
      assert.equal((await import("node:fs")).existsSync(marker), false, `${JSON.stringify(bad)}: nothing was spawned`);
    }
    const missing = await dockerCli(path.join(dir, "absent"))(["ps"], 1_000);
    assert.deepEqual(missing, { code: null, stdout: "", timeout: false });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("AT8 (decision 1; AT16v): the launcher listens on /run/devos-sandbox/sandbox.sock and reads its own build's catalogue", { timeout: 20_000 }, async () => {
  const { hostPaths } = await import("../../packages/sandbox/dist/sandboxd-start.js");
  const b = "i-20261209014800-0123abcd";
  const fixed = { socket: "/run/devos-sandbox/sandbox.sock", workerSocket: "/var/lib/devos-sandbox/worker/sandbox.sock", keyRoot: "/run/devos-sandbox/keys", docker: "docker" };
  const real = `/root/.devos/sandbox/builds/${b}/app/dist/sandboxd-main.js`;
  const id = (p) => p;
  const good = hostPaths(`file://${real}`, id);
  assert.deepEqual({ ...good }, { catalogue: `/root/.devos/sandbox/builds/${b}/catalogue.json`, ...fixed });
  assert.ok(Object.isFrozen(good));
  // Codex PR437-r1 (1): the link path (node kept it under --preserve-symlinks-main) is resolved by hostPaths' own realpath.
  const link = "/root/.devos/sandbox/current/app/dist/sandboxd-main.js";
  const seen = [];
  const viaLink = hostPaths(`file://${link}`, (p) => { seen.push(p); return p === link ? real : p; });
  assert.deepEqual(seen, [link]);
  assert.equal(viaLink.catalogue, `/root/.devos/sandbox/builds/${b}/catalogue.json`);
  // A real path that is not an installed build's, or one that cannot be resolved, has no catalogue.
  assert.equal(hostPaths(`file://${link}`, () => "/tmp/elsewhere/app/dist/sandboxd-main.js").catalogue, "");
  assert.equal(hostPaths(`file://${real}`, () => { throw Object.assign(new Error("gone"), { code: "ENOENT" }); }).catalogue, "");
  // Pre-review of the #440 replacement (low): the real path must end at the entry point itself; one with a byte after it (a
  // sibling file, or a name ending in a newline, design note "A path read back from a command keeps its last byte") has none.
  assert.equal(hostPaths(`file://${link}`, () => `${real}.bak`).catalogue, "");
  assert.equal(hostPaths(`file://${link}`, () => `${real}\n`).catalogue, "");
  // A path that does not exist gives no catalogue. Its prefix alone already fails the rule, so this does not pin the
  // default resolver; the source check below does.
  assert.equal(hostPaths(`file:///nonexistent-devos/root/.devos/sandbox/builds/${b}/app/dist/sandboxd-main.js`).catalogue, "");
  // An entry point that is not an installed build's own has no catalogue (an empty path, which no read finds).
  for (const bad of [
    "file:///root/.devos/sandbox/current/app/dist/sandboxd-main.js",
    "file:///root/.devos/sandbox/app/dist/sandboxd-main.js",
    "file:///root/.devos/sandbox/builds/i-1/app/dist/sandboxd-main.js",
    `file:///root/.devos/sandbox/builds/${b}/app/dist/index.js`,
    `file:///root/.devos/sandbox/builds/${b}/x/app/dist/sandboxd-main.js`,
    `file:///tmp/root/.devos/sandbox/builds/${b}/app/dist/sandboxd-main.js`,
    `https://example.org/root/.devos/sandbox/builds/${b}/app/dist/sandboxd-main.js`,
    "not a url",
  ]) assert.deepEqual({ ...hostPaths(bad, id) }, { catalogue: "", ...fixed }, bad);
  assert.throws(() => readFileSync(""), { code: "ENOENT" });
  const main = readFileSync(new URL("../../packages/sandbox/src/sandboxd-main.ts", import.meta.url), "utf8");
  assert.match(main, /^await startSandboxd\(hostPaths\(import\.meta\.url\)\);$/m, "the service runs with the host's fixed paths only");
  assert.doesNotMatch(main, /process\.env/, "no path from the environment");
  const src = readFileSync(new URL("../../packages/sandbox/src/sandboxd-start.ts", import.meta.url), "utf8");
  // Pre-review of the #437 replacement (low 2): the production call passes no resolver, so the default must be fs's own
  // realpathSync (an identity default would let a manager-wide --preserve-symlinks-main pick the build by its link path).
  assert.match(src, /^import \{[^}]*\brealpathSync\b[^}]*\} from "node:fs";$/m);
  assert.match(src, /^export function hostPaths\(mainUrl: string, realpath: \(p: string\) => string = realpathSync\)/m);
  // Codex PR387-r1 (medium): the entry point binds the socket only through listenPrivate.
  assert.match(src, /^  listenPrivate\(server, paths\.socket\)/m);
  assert.doesNotMatch(src, /\.listen\(/, "no other listen");
});

test("AT16v: node resolves the entry point through the `current` link to the build's real path, before and after the link is switched", { timeout: 20_000 }, async () => {
  const { renameSync, realpathSync } = await import("node:fs");
  const { spawnSync } = await import("node:child_process");
  const tmp = mkdtempSync(path.join(os.tmpdir(), "devos-current-"));
  try {
    for (const b of ["b1", "b2"]) {
      mkdirSync(path.join(tmp, "builds", b, "app", "dist"), { recursive: true });
      writeFileSync(path.join(tmp, "builds", b, "app", "dist", "main.mjs"), "process.stdout.write(import.meta.url);\n");
    }
    symlinkSync(path.join(tmp, "builds", "b1"), path.join(tmp, "current"));
    const run = () => spawnSync(process.execPath, [path.join(tmp, "current", "app", "dist", "main.mjs")], { encoding: "utf8", env: {} });
    const real = realpathSync(tmp);
    assert.equal(run().stdout, pathToFileURL(path.join(real, "builds", "b1", "app", "dist", "main.mjs")).href);
    // Codex PR437-r1 (1): under --preserve-symlinks-main (a manager-wide NODE_OPTIONS) node keeps the link path, which is
    // why hostPaths resolves the real path itself.
    const kept = spawnSync(process.execPath, [path.join(tmp, "current", "app", "dist", "main.mjs")], { encoding: "utf8", env: { NODE_OPTIONS: "--preserve-symlinks-main" } }).stdout;
    assert.equal(kept, pathToFileURL(path.join(tmp, "current", "app", "dist", "main.mjs")).href);
    assert.equal(realpathSync(new URL(kept)), path.join(real, "builds", "b1", "app", "dist", "main.mjs"));
    // The installer's switch: one rename of a new link over `current`.
    symlinkSync(path.join(tmp, "builds", "b2"), path.join(tmp, "current.tmp"));
    renameSync(path.join(tmp, "current.tmp"), path.join(tmp, "current"));
    assert.equal(run().stdout, pathToFileURL(path.join(real, "builds", "b2", "app", "dist", "main.mjs")).href);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("AT8 (decision 1, Codex PR387-r1/r3): the socket is bound in private and published at 0660 by rename", { timeout: 20_000 }, async (t) => {
  const { createServer, connect } = await import("node:net");
  const { statSync, mkdirSync, existsSync, readdirSync } = await import("node:fs");
  const { once } = await import("node:events");
  const tmp = mkdtempSync(path.join(os.tmpdir(), "devos-sock-"));
  const sock = path.join(tmp, "sandbox.sock");
  const before = process.umask(0); // the most permissive umask: listenPrivate must not depend on it
  const srv = createServer((c) => c.end("hi"));
  t.after(() => { process.umask(before); srv.close(); rmSync(tmp, { recursive: true, force: true }); });
  writeFileSync(sock, "stale"); // a stale file at the public path is replaced by the rename
  // Registered before listenPrivate's own callback, so it sees the moment of the bind, before any chmod or rename.
  let atBind = null;
  srv.once("listening", () => {
    const inner = srv.address();
    let publicPath = "socket";
    try { statSync(sock).isSocket() || (publicPath = "not-a-socket"); } catch { publicPath = "absent"; }
    atBind = { inner, dir: statSync(path.dirname(inner)).mode & 0o777, publicPath, umask: process.umask() };
  });
  await listenPrivate(srv, sock);
  assert.equal(path.dirname(path.dirname(atBind.inner)), tmp, "bound next to the public path, in its own directory");
  assert.notEqual(atBind.inner, sock, "never bound at the public path");
  assert.equal(atBind.dir, 0o700, "the private directory is 0700 at bind time");
  assert.equal(atBind.publicPath, "not-a-socket", "at bind time the public path is still the stale file, not the socket");
  assert.equal(atBind.umask, 0, "the umask is never changed");
  assert.ok(statSync(sock).isSocket());
  assert.equal(statSync(sock).mode & 0o777, 0o660, "published with its final mode");
  assert.equal(statSync(sock).gid, statSync(tmp).gid, "the socket has the public directory's group");
  assert.equal(existsSync(path.dirname(atBind.inner)), false, "the private directory is removed");
  assert.deepEqual(readdirSync(tmp), ["sandbox.sock"]);
  const c = connect(sock);
  t.after(() => c.destroy());
  const [d] = await once(c, "data");
  assert.equal(String(d), "hi", "the socket serves at the public path");
  // A failed start-up rejects, closes the server and leaves no private directory: here the public path is a non-empty
  // directory, so the rename fails after the bind.
  const dirAt = path.join(tmp, "is-a-dir");
  mkdirSync(path.join(dirAt, "x"), { recursive: true });
  const srv2 = createServer();
  t.after(() => srv2.close());
  await assert.rejects(listenPrivate(srv2, dirAt));
  assert.equal(srv2.listening, false, "a failed publish closes the server");
  assert.deepEqual(readdirSync(tmp).sort(), ["is-a-dir", "sandbox.sock"], "no private directory is left");
  // A missing parent directory rejects before any bind.
  const srv3 = createServer();
  t.after(() => srv3.close());
  await assert.rejects(listenPrivate(srv3, path.join(tmp, "missing", "sandbox.sock")));
  assert.equal(srv3.listening, false);
  assert.equal(process.umask(), 0, "the umask is untouched throughout");
  // Codex PR388-r1 (medium): the group comes from the public directory explicitly, not from setgid inheritance (the
  // private directory's 0700 clears its setgid bit). The public directory gets a group other than the process's own,
  // with setgid, as the installer sets it: as root a foreign one; otherwise (CI) a supplementary group of the test user
  // (pre-review PR388 r2, low: with only the process's own group the check could not fail).
  const isRoot = process.getuid?.() === 0;
  const other = isRoot ? 4242 : (process.getgroups?.() ?? []).find((g) => g !== process.getegid());
  if (other === undefined) t.diagnostic("no group other than the process's own: the explicit-group case is skipped");
  else {
    const { chownSync } = await import("node:fs");
    const pub = path.join(tmp, "pub");
    mkdirSync(pub);
    chownSync(pub, -1, other);
    chmodSync(pub, 0o2750);
    const srv4 = createServer();
    t.after(() => srv4.close());
    await listenPrivate(srv4, path.join(pub, "sandbox.sock"));
    const st = statSync(path.join(pub, "sandbox.sock"));
    assert.deepEqual([st.uid, st.gid, st.mode & 0o777], [process.getuid(), other, 0o660], "the launcher's own, the directory's group, 0660");
    assert.deepEqual(readdirSync(pub), ["sandbox.sock"]);
  }
});

test("AT8 (decision 5): the key copy is 0400 1000:1000 in a root-owned 0711 directory, written through its descriptor", { timeout: 20_000 }, async () => {
  const { statSync, existsSync } = await import("node:fs");
  const tmp = mkdtempSync(path.join(os.tmpdir(), "devos-keys-"));
  const src = path.join(tmp, "vault-key");
  writeFileSync(src, "not-a-real-key\n");
  const root = path.join(tmp, "keys");
  const { mkdirSync } = await import("node:fs");
  mkdirSync(root);
  // As root the real owner (1000:1000) is used; as non-root (CI) the test's own uid, so modes and ownership are checked
  // either way (pre-review low).
  const isRoot = process.getuid?.() === 0;
  const owner = isRoot ? { uid: 1000, gid: 1000 } : { uid: process.getuid(), gid: process.getgid() };
  const keys = fileKeys(src, root, isRoot ? undefined : owner);
  try {
    // Codex PR387-r2 (medium): the modes are exact whatever the umask, even one that masks every bit.
    const mask = process.umask(0o777);
    try { await keys.put(run(7)); } finally { process.umask(mask); }
    const d = statSync(path.join(root, run(7)));
    assert.equal(d.mode & 0o777, 0o711, "directory mode 0711");
    assert.deepEqual([d.uid, d.gid], [process.getuid(), process.getgid()], "the directory stays the launcher's");
    const f = statSync(path.join(root, run(7), "model-key"));
    assert.equal(f.mode & 0o777, 0o400);
    assert.deepEqual([f.uid, f.gid], [owner.uid, owner.gid]);
    assert.equal(readFileSync(path.join(root, run(7), "model-key"), "utf8"), "not-a-real-key\n");
    await assert.rejects(keys.put(run(7)), "a second copy for the same run is refused");
    // Pre-review PR388 r3 (low): the refused second copy, and a copy from a missing source, leave the first copy whole.
    assert.equal(readFileSync(path.join(root, run(7), "model-key"), "utf8"), "not-a-real-key\n", "the first copy survives a repeated put");
    await assert.rejects(fileKeys(path.join(tmp, "absent"), root, isRoot ? undefined : owner).put(run(7)));
    assert.equal(readFileSync(path.join(root, run(7), "model-key"), "utf8"), "not-a-real-key\n", "and a put whose source is missing");
    await keys.remove(run(7));
    assert.equal(existsSync(path.join(root, run(7))), false);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("AT8 (decision 5, Codex PR376-r2): the key source must be a regular file of at most 4 KiB; a FIFO, a link or a larger file is refused at once", { timeout: 20_000 }, async () => {
  const { execFileSync } = await import("node:child_process");
  const { symlinkSync, existsSync, mkdirSync } = await import("node:fs");
  const tmp = mkdtempSync(path.join(os.tmpdir(), "devos-keysrc-"));
  const root = path.join(tmp, "keys");
  mkdirSync(root);
  const owner = { uid: process.getuid(), gid: process.getgid() };
  try {
    const fifo = path.join(tmp, "fifo");
    execFileSync("mkfifo", [fifo]);
    const real = path.join(tmp, "real");
    writeFileSync(real, "not-a-real-key\n");
    const link = path.join(tmp, "link");
    symlinkSync(real, link);
    const big = path.join(tmp, "big");
    writeFileSync(big, Buffer.alloc(4097, 0x61));
    for (const [what, src] of [["a FIFO with no writer", fifo], ["a symbolic link", link], ["a file over 4 KiB", big]]) {
      const outcome = await Promise.race([
        fileKeys(src, root, owner).put(run(8)).then(() => "copied", () => "refused"),
        new Promise((r) => setTimeout(() => r("hung"), 2_000)),
      ]);
      assert.equal(outcome, "refused", what);
      assert.equal(existsSync(path.join(root, run(8))), false, `${what}: nothing is left in the key root`);
    }
    // Pre-review c1-b: an empty source is refused too.
    writeFileSync(path.join(tmp, "empty"), "");
    await assert.rejects(fileKeys(path.join(tmp, "empty"), root, owner).put(run(8)), /empty/);
    assert.equal(existsSync(path.join(root, run(8))), false, "an empty source: nothing is left in the key root");
    // Pre-review c1-b (low): a copy that fails after its directory and file exist (here the chown, given an owner it
    // refuses) removes what it wrote.
    await assert.rejects(fileKeys(real, root, { uid: 1.5, gid: 1.5 }).put(run(8)));
    assert.equal(existsSync(path.join(root, run(8))), false, "a failed chown: the run's directory is removed");
    // Codex PR388-r2 (medium; design note "Each host binding checks its own inputs"): a run id that is not a uuid is
    // refused by put and remove before any filesystem call, so neither the key root nor anything outside it is touched.
    writeFileSync(path.join(root, "keep"), "x");
    writeFileSync(path.join(tmp, "outside"), "x");
    mkdirSync(path.join(root, "sub"));
    for (const bad of ["", ".", "..", "../outside", "sub", `${run(8)}/..`, `${run(8)}\n`, run(8).toUpperCase(), null, 7]) {
      await assert.rejects(fileKeys(real, root, owner).put(bad), /not a uuid/, `put ${JSON.stringify(bad)}`);
      await assert.rejects(fileKeys(real, root, owner).remove(bad), /not a uuid/, `remove ${JSON.stringify(bad)}`);
    }
    assert.ok(existsSync(path.join(root, "keep")) && existsSync(path.join(root, "sub")) && existsSync(path.join(tmp, "outside")), "nothing was removed");
    rmSync(path.join(root, "keep"));
    rmSync(path.join(root, "sub"), { recursive: true });
    writeFileSync(path.join(tmp, "max"), Buffer.alloc(4096, 0x61));
    await fileKeys(path.join(tmp, "max"), root, owner).put(run(9));
    assert.equal(readFileSync(path.join(root, run(9), "model-key")).length, 4096, "a 4 KiB key is copied whole");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

/** A socket whose server was killed, as a kill during the launcher's bind leaves it. */
const staleSocket = (p) => {
  const r = spawnSync(process.execPath, ["-e", `require("node:net").createServer().listen(${JSON.stringify(p)}, () => process.kill(process.pid, "SIGKILL"))`]);
  assert.equal(r.signal, "SIGKILL");
  assert.ok(statSync(p).isSocket());
};

test("c2-b (c1-b v4 pre-review, nit): sweepBindDirs removes only leftover .sandboxd-bind-* directories, never through a symlink", async (t) => {
  const { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, readdirSync, existsSync, rmSync: rm } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { sweepBindDirs } = await import("../../packages/sandbox/dist/index.js");
  const dir = mkdtempSync(join(tmpdir(), "sbd-binds-"));
  const outside = mkdtempSync(join(tmpdir(), "sbd-outside-"));
  t.after(() => { rm(dir, { recursive: true, force: true }); rm(outside, { recursive: true, force: true }); });
  mkdirSync(join(dir, ".sandboxd-bind-a1"));
  staleSocket(join(dir, ".sandboxd-bind-a1", "sock"));
  mkdirSync(join(dir, ".sandboxd-bind-b2"));
  writeFileSync(join(dir, ".sandboxd-bind-file"), "keep");
  writeFileSync(join(outside, "precious"), "keep");
  symlinkSync(outside, join(dir, ".sandboxd-bind-link"));
  mkdirSync(join(dir, "keys"));
  writeFileSync(join(dir, "sandbox.sock"), "");
  assert.equal(sweepBindDirs(join(dir, "sandbox.sock")), 0);
  assert.deepEqual(readdirSync(dir).sort(), [".sandboxd-bind-file", ".sandboxd-bind-link", "keys", "sandbox.sock"]);
  assert.ok(existsSync(join(outside, "precious")), "a symlink is never followed");
  // A missing directory (a first start) is nothing to sweep; an unreadable one counts as one failure and throws nothing.
  assert.equal(sweepBindDirs(join(dir, "missing", "sandbox.sock")), 0);
  writeFileSync(join(dir, "not-a-dir"), "");
  assert.equal(sweepBindDirs(join(dir, "not-a-dir", "sandbox.sock")), 1);
  // Codex PR519-r3: a directory with the launcher's name and anything the launcher never makes is counted, and stays whole.
  const mine = mkdtempSync(join(dir, "mine-"));
  const not = {
    ".sandboxd-bind-backup": (d) => writeFileSync(join(d, "precious"), "keep"),
    ".sandboxd-bind-both": (d) => { staleSocket(join(d, "sock")); writeFileSync(join(d, "precious"), "keep"); },
    ".sandboxd-bind-regular": (d) => writeFileSync(join(d, "sock"), "keep"),
    ".sandboxd-bind-deep": (d) => { mkdirSync(join(d, "sock")); writeFileSync(join(d, "sock", "precious"), "keep"); },
    ".sandboxd-bind-linked": (d) => symlinkSync(join(outside, "precious"), join(d, "sock")),
  };
  for (const [n, make] of Object.entries(not)) { mkdirSync(join(mine, n)); make(join(mine, n)); }
  const before = readdirSync(mine, { recursive: true }).sort();
  mkdirSync(join(mine, ".sandboxd-bind-c3"));
  assert.equal(sweepBindDirs(join(mine, "sandbox.sock")), 5);
  assert.deepEqual(readdirSync(mine, { recursive: true }).sort(), before);
  assert.ok(existsSync(join(outside, "precious")));
});

test("c2-b (Codex PR391-r2, PR391-r4, design note \"Restart cleanup needs nothing and reaches everything\"): the entry point sweeps Docker, then keys, then bind directories, before the catalogue is read, and serves only after a complete sweep", () => {
  const src = readFileSync(new URL("../../packages/sandbox/src/sandboxd-start.ts", import.meta.url), "utf8");
  const main = readFileSync(new URL("../../packages/sandbox/src/sandboxd-main.ts", import.meta.url), "utf8");
  const startup = src.indexOf("await restartSweep(");
  const keys = src.indexOf("sweepKeyDirs(paths.keyRoot)");
  const binds = src.indexOf("sweepBindDirs(paths.socket)");
  const catalogue = src.indexOf("readFileSync(paths.catalogue");
  const listen = src.search(/^  listenPrivate\(server, paths\.socket\)/m);
  assert.ok(startup > 0 && keys > startup && binds > keys && catalogue > binds && listen > catalogue, "Docker sweep, then keys, then binds, then the catalogue, then listen");
  assert.ok(!src.includes("startupSweep"), "the restart sweep never goes through the catalogue-built launcher");
  // Every cleanup step runs before any failure is judged (Codex PR393-r2, medium): the key and bind sweeps run whatever the
  // Docker sweep returned, and only then does an incomplete restart sweep (a throw, or any failed item) or a key
  // directory left fail the start closed. A failed start exits after its lines have flushed (Codex PR393-r1, low), or
  // after at most 5 s if a stream never drains (Codex PR393-r2, low).
  assert.match(src, /^  const swept = await restartSweep\(\{ docker: dockerCli\(paths\.docker\), sweepDocker: dockerCli\(paths\.docker, SWEEP_LISTING_OUTPUT\), log: \(e\) => \{ held\.push\(e\); \} \}\)\.catch\(\(\) => null\);$/m);
  // The sweep's lines are held and written only after the key and bind sweeps (no blocked write keeps a key on disk).
  assert.ok(src.indexOf("for (const e of held) log(e);") > binds, "held sweep lines are written after the key and bind sweeps");
  // Codex PR426-r1 (3): the key root is proved (ensureKeyRoot, lstat, never followed) before the key sweep may run.
  assert.match(src, /^  const keyRootOk = ensureKeyRoot\(paths\.keyRoot\);\n  const keysFailed = keyRootOk \? sweepKeyDirs\(paths\.keyRoot\) : 1;$/m);
  assert.match(src, /^  const bindFailed = sweepBindDirs\(paths\.socket\);$/m);
  const judged = src.indexOf('  if (swept === null || swept.failed > 0) {\n    await failStart("sweep");\n  }\n  if (keysFailed > 0 || !keyRootOk) {\n    await failStart("keys");\n  }');
  assert.ok(judged > binds && judged < catalogue, "the start is judged only after every cleanup step ran, and before the catalogue");
  assert.equal(src.indexOf("await failStart("), judged + "  if (swept === null || swept.failed > 0) {\n    ".length, "no failure stops the start before every cleanup step ran");
  assert.match(src, /process\.stderr\.write\(`\$\{JSON\.stringify\(\{ event: "sandboxd-start-failed", reason \}\)\}\\n`, \(\) => \{\n      try \{ process\.stdout\.write\("", \(\) => process\.exit\(1\)\); \} catch \{ process\.exit\(1\); \}/);
  // Codex PR393-r3 (medium), design note "Logging never stops cleanup": the log streams are guarded before the first
  // cleanup step, every write is best effort, and no raw write is left outside the guarded helpers and failStart.
  const guard = main.search(/^guardStdio\(\);$/m);
  assert.ok(guard > 0 && guard < main.search(/^await startSandboxd\(/m), "the log streams are guarded before the start-up runs");
  assert.equal((src.match(/process\.(stdout|stderr)\.write\(/g) ?? []).length, 4, "only line, log and failStart's two writes");
  assert.match(src, /^const line = \(e: Record<string, unknown>\): void => \{ try \{ process\.stderr\.write/m);
  assert.match(src, /^const log = \(e: LauncherLog\): void => \{ try \{ process\.stdout\.write/m);
  assert.match(src, /^const FLUSH_WAIT_MS = 5_000;$/m);
  assert.match(src, /^const failStart = \(reason: string\): Promise<never> => \{\n  setTimeout\(\(\) => process\.exit\(1\), FLUSH_WAIT_MS\);\n/m);
  assert.equal((src.match(/process\.exit\(1\)/g) ?? []).length, 4, "the only exits are the flushed one, its bounded fallback and the two for a write that throws");
  assert.equal((src.match(/process\.exit\(/g) ?? []).length, 4);
});

test("c2-b (pre-review c2-b-i, medium): sweepKeyDirs removes every run's leftover key directory, and only those, never through a symlink", async (t) => {
  const { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, readdirSync, existsSync, rmSync: rm } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { sweepKeyDirs } = await import("../../packages/sandbox/dist/index.js");
  const root = mkdtempSync(join(tmpdir(), "sbd-keys-"));
  const outside = mkdtempSync(join(tmpdir(), "sbd-keyout-"));
  t.after(() => { rm(root, { recursive: true, force: true }); rm(outside, { recursive: true, force: true }); });
  const r1 = "0f1e2d3c-4b5a-4968-8776-a5b4c3d2e1f1";
  const r2 = "0f1e2d3c-4b5a-4968-8776-a5b4c3d2e1f2";
  const r3 = "0f1e2d3c-4b5a-4968-8776-a5b4c3d2e1f3";
  mkdirSync(join(root, r1)); writeFileSync(join(root, r1, "model-key"), "k");
  mkdirSync(join(root, r2));
  writeFileSync(join(outside, "model-key"), "keep");
  symlinkSync(outside, join(root, r3));
  mkdirSync(join(root, "not-a-run"));
  assert.equal(sweepKeyDirs(root), 0);
  assert.deepEqual(readdirSync(root).sort(), [r3, "not-a-run"].sort());
  assert.ok(existsSync(join(outside, "model-key")), "a symlink is never followed");
  assert.equal(sweepKeyDirs(join(root, "missing")), 0, "a missing key root is nothing to sweep");
});

test("c2-b (Codex PR393-r3, medium, design note \"Logging never stops cleanup\"): a closed stdout pipe never ends a guarded process", { timeout: 20_000 }, async () => {
  const { spawn } = await import("node:child_process");
  const dist = new URL("../../packages/sandbox/dist/index.js", import.meta.url).href;
  // The child writes to stdout after the parent has closed its end, then keeps working; only the guard lets it reach its
  // own exit code. Unguarded, the EPIPE error event is uncaught and ends it with code 1 first.
  const child = (guarded) => new Promise((resolve) => {
    const src = `const { guardStdio } = await import(${JSON.stringify(dist)});
${guarded ? "guardStdio();" : ""}
const t = setInterval(() => { process.stdout.write("x".repeat(65536) + "\\n"); }, 5);
setTimeout(() => { clearInterval(t); process.exit(7); }, 400);`;
    const p = spawn(process.execPath, ["--input-type=module", "-e", src], { stdio: ["ignore", "pipe", "ignore"] });
    p.stdout.destroy();
    p.on("exit", (code) => resolve(code));
  });
  assert.equal(await child(true), 7, "a guarded process keeps working after its log sink closed");
  assert.notEqual(await child(false), 7, "the case proves the failure it guards against");
});

// c2-b-ii (DEVOS-290 checklist; replaces the source stand-in as the proof of the start order): the real start-up,
// `startSandboxd` run in a child process exactly as `sandboxd-main` runs it, against a temporary directory and a fake
// `docker` on PATH that records every call. Nothing here touches the host's paths.
// Codex PR427-r1: every fixture is made by `prepare(paths)` before the child is spawned (no race with its start), the
// result waits for `close` (all piped output delivered), and the fake docker proves the order at run time: each call
// records whether the leftover key copy and bind directory still exist, and the first call installs the catalogue from
// `catalogue.src`, so a catalogue read before the Docker sweep finds no file and the start fails.
const realStart = (dir, prepare = () => {}, extraEnv = {}) => {
  const bin = path.join(dir, "bin");
  mkdirSync(bin, { recursive: true }); // a second start in the same directory (AT16z) finds it there
  const calls = path.join(dir, "docker-calls");
  // Codex PR427-r2 (1): one run-time trace of the whole start-up, in order. The fake docker appends its calls; a preload
  // (`--import`) wraps the child's own `rmSync`, `rmdirSync` and `readFileSync` (every import of node:fs sees the wrapper, through
  // `syncBuiltinESMExports`) and appends each one under this directory, so the trace shows the Docker sweep, the key
  // sweep, the bind sweep and the catalogue read in the order the launcher really ran them.
  const trace = path.join(dir, "trace");
  const preload = path.join(dir, "trace.mjs");
  writeFileSync(preload, `import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const append = fs.appendFileSync;
for (const name of ["rmSync", "rmdirSync", "readFileSync"]) {
  const real = fs[name];
  fs[name] = function (p, ...rest) {
    if (typeof p === "string" && p.startsWith(${JSON.stringify(dir)}) && p !== ${JSON.stringify(trace)}) append(${JSON.stringify(trace)}, name + " " + p + "\\n");
    return real.call(this, p, ...rest);
  };
}
syncBuiltinESMExports();
`);
  const paths = { catalogue: path.join(dir, "catalogue.json"), socket: path.join(dir, "run", "sandbox.sock"), workerSocket: path.join(dir, "lib", "worker", "sandbox.sock"), keyRoot: path.join(dir, "run", "keys"), docker: path.join(bin, "docker") };
  const src = path.join(dir, "catalogue.src");
  const key = path.join(paths.keyRoot, run(1));
  const bind = path.join(dir, "run", ".sandboxd-bind-x1");
  // Empty listings: the restart sweep finds nothing and is complete.
  writeFileSync(path.join(bin, "docker"), `#!/bin/sh
k=gone; [ -e '${key}' ] && k=present
b=gone; [ -e '${bind}' ] && b=present
printf '%s key=%s bind=%s\\n' "$*" "$k" "$b" >> '${calls}'
printf 'docker %s\\n' "$*" >> '${trace}'
[ -e '${src}' ] && [ ! -e '${paths.catalogue}' ] && cp '${src}' '${paths.catalogue}'
exit 0
`, { mode: 0o755 });
  mkdirSync(path.join(dir, "run"), { mode: 0o750, recursive: true });
  prepare(paths, { src, key, bind });
  const entry = path.join(dir, "start.mjs");
  const mod = new URL("../../packages/sandbox/dist/sandboxd-start.js", import.meta.url).href;
  const host = new URL("../../packages/sandbox/dist/host.js", import.meta.url).href;
  writeFileSync(entry, `import { guardStdio } from ${JSON.stringify(host)};\nimport { startSandboxd } from ${JSON.stringify(mod)};\nguardStdio();\nawait startSandboxd(${JSON.stringify(paths)});\n`);
  const child = spawn(process.execPath, ["--import", pathToFileURL(preload).href, entry], { env: { ...process.env, ...extraEnv }, stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  let err = "";
  child.stdout.on("data", (c) => { out += c; });
  child.stderr.on("data", (c) => { err += c; });
  const exited = new Promise((r) => child.on("close", (code) => r(code)));
  const listed = () => readFileSync(calls, "utf8").trim().split("\n");
  const traced = () => readFileSync(trace, "utf8").trim().split("\n");
  return { child, paths, calls, listed, traced, key, bind, exited, out: () => out, err: () => err };
};

/** Codex PR427-r2 (1): the trace shows every Docker call, then the key copy removed, then the bind directory, then the catalogue read. */
const assertOrder = (s) => {
  const t = s.traced();
  const key = t.indexOf(`rmSync ${s.key}`);
  const bind = t.indexOf(`rmdirSync ${s.bind}`);
  const cat = t.indexOf(`readFileSync ${s.paths.catalogue}`);
  assert.ok(key > 0 && bind > key && cat > bind, t.join("\n"));
  // Everything before the key sweep is the Docker restart sweep (a serving launcher's later calls come after the read).
  assert.ok(t.slice(0, key).every((l) => l.startsWith("docker ")), t.join("\n"));
  assert.ok(t.slice(0, key).some((l) => l.startsWith("docker ps ")) && t.slice(0, key).some((l) => l.startsWith("docker network ls ")), t.join("\n"));
};
const leftovers = (f) => {
  mkdirSync(f.key, { recursive: true });
  writeFileSync(path.join(f.key, "model-key"), "test-key-not-real");
  mkdirSync(f.bind);
};

test("c2-b-ii: the real start-up cleans up in order, and a bad catalogue exits 1 with the fixed line", { timeout: 20_000 }, async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "sbd-start-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const s = realStart(dir, (paths, f) => {
    // A previous process's key copy and a killed bind directory are left behind before the start.
    leftovers(f);
    writeFileSync(f.src, "{ not json");
  });
  // Codex PR427-r2 (2): a start-up that never exits is killed at the end, so it cannot hold the test worker.
  t.after(() => s.child.kill("SIGKILL"));
  assert.equal(await s.exited, 1);
  const lines = s.err().trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(lines.at(-1), { event: "sandboxd-start-failed", reason: "catalogue" });
  assert.deepEqual(lines.find((l) => l.event === "sandboxd-startup-sweep"), { event: "sandboxd-startup-sweep", removed: 0, failed: 0 });
  // The Docker sweep listed both kinds (and only listed: nothing to remove), the key copy and the bind directory are gone.
  const calls = s.listed();
  assert.ok(calls.some((c) => c.startsWith("ps -a -q --no-trunc --filter label=")), "containers listed");
  assert.ok(calls.some((c) => c.startsWith("network ls -q --no-trunc --filter label=")), "networks listed");
  assert.ok(calls.every((c) => / -q --no-trunc --filter label=/.test(c)), "only the listings ran");
  // Codex PR427-r1 (1): the Docker sweep ran while the key copy and the bind directory were still there (both sweeps
  // come after it), and the catalogue it installed was the one read (a read before the sweep would have found none).
  assert.ok(calls.every((c) => c.endsWith(" key=present bind=present")), calls.join("\n"));
  assert.ok(existsSync(s.paths.catalogue), "the catalogue appeared only at the Docker sweep");
  assertOrder(s);
  assert.equal(existsSync(path.join(s.paths.keyRoot, run(1))), false, "the key copy was swept");
  assert.equal(existsSync(path.join(dir, "run", ".sandboxd-bind-x1")), false, "the bind directory was swept");
  assert.equal(existsSync(s.paths.socket), false, "nothing was published");
});

test("c2-b-ii: the real start-up with a good catalogue publishes the socket at mode 0660 and answers on it", { timeout: 20_000 }, async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "sbd-start-"));
  const D = "a".repeat(64);
  const s = realStart(dir, (paths, f) => { leftovers(f); writeFileSync(f.src, JSON.stringify({
    images: { builder: `ghcr.io/devos/sandbox-builder@sha256:${D}`, tester: `ghcr.io/devos/sandbox-tester@sha256:${D}`, architect: `ghcr.io/devos/sandbox-architect@sha256:${D}`, probe: `ghcr.io/devos/sandbox-probe@sha256:${D}` },
    proxyImage: `ghcr.io/devos/sandbox-egress@sha256:${D}`,
    hosts: { builder: ["registry.npmjs.org"], tester: ["registry.npmjs.org"], architect: [], probe: ["registry.npmjs.org"] },
    caps: { wallMinutes: 45, memoryMb: 2048, cpus: 2, pids: 512, concurrent: 2 },
    worktreeRoot: "/srv/devos/worktrees",
    modelKeyFile: path.join(dir, "model-key"),
  })); });
  t.after(() => { s.child.kill("SIGKILL"); rmSync(dir, { recursive: true, force: true }); });
  await until(() => existsSync(s.paths.socket));
  // Codex PR427-r1 (1): the good catalogue exists only from the Docker sweep on, so the start read it after that sweep.
  assert.ok(s.listed().length > 0);
  assertOrder(s);
  assert.equal(statSync(s.paths.socket).mode & 0o777, 0o660);
  assert.ok(statSync(s.paths.socket).isSocket());
  // The key root is made at start, the launcher's own, mode exactly 0711 (no setgid, no group bits).
  const kr = statSync(s.paths.keyRoot);
  assert.ok(kr.isDirectory());
  assert.deepEqual([kr.uid, kr.mode & 0o7777], [process.getuid(), 0o711]);
  const answer = await new Promise((resolve, reject) => {
    const c = connect(s.paths.socket);
    let buf = "";
    c.on("data", (d) => { buf += d; });
    c.on("end", () => resolve(buf));
    c.on("error", reject);
    c.end(`${JSON.stringify({ op: "list" })}\n`);
  });
  assert.equal(JSON.parse(answer).ok, true);
  assert.ok(!s.err().includes("sandboxd-start-failed"));
});

test("c2-b-ii-a-1 (Codex PR426-r1 (3)): a symlinked key root is never swept or followed; the start fails keys", { timeout: 20_000 }, async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "sbd-start-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // The key root is a symlink to a directory outside, which holds a run-shaped directory.
  const outside = path.join(dir, "outside");
  const s = realStart(dir, (paths, f) => {
    mkdirSync(path.join(outside, run(2)), { recursive: true });
    writeFileSync(path.join(outside, run(2), "precious"), "x");
    symlinkSync(outside, paths.keyRoot);
    writeFileSync(f.src, "{ not json");
  });
  t.after(() => s.child.kill("SIGKILL"));
  assert.equal(await s.exited, 1);
  const lines = s.err().trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(lines.at(-1), { event: "sandboxd-start-failed", reason: "keys" });
  assert.ok(existsSync(path.join(outside, run(2), "precious")), "nothing under the link's target was removed");
  assert.equal(existsSync(s.paths.socket), false);
});

// c2-b-ii-b (AT16z), design note "The worker mounts a directory of its own": the real start-up serves the worker's socket
// from a directory that outlives every launcher, holds nothing but that socket, and is closed to other host accounts.
const goodCatalogue = (dir) => {
  const D = "a".repeat(64);
  return JSON.stringify({
    images: { builder: `ghcr.io/devos/sandbox-builder@sha256:${D}`, tester: `ghcr.io/devos/sandbox-tester@sha256:${D}`, architect: `ghcr.io/devos/sandbox-architect@sha256:${D}`, probe: `ghcr.io/devos/sandbox-probe@sha256:${D}` },
    proxyImage: `ghcr.io/devos/sandbox-egress@sha256:${D}`,
    hosts: { builder: ["registry.npmjs.org"], tester: ["registry.npmjs.org"], architect: [], probe: ["registry.npmjs.org"] },
    caps: { wallMinutes: 45, memoryMb: 2048, cpus: 2, pids: 512, concurrent: 2 },
    worktreeRoot: "/srv/devos/worktrees",
    modelKeyFile: path.join(dir, "model-key"),
  });
};
const ask = (socket) => new Promise((resolve, reject) => {
  const c = connect(socket);
  let buf = "";
  c.on("data", (d) => { buf += d; });
  c.on("end", () => resolve(JSON.parse(buf)));
  c.on("error", reject);
  c.end(`${JSON.stringify({ op: "list" })}\n`);
});
const lastLine = (s) => JSON.parse(s.err().trim().split("\n").at(-1));

test("AT16z: the worker's socket is served from a lasting directory of its own, the same directory after a restart", { timeout: 30_000 }, async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "sbd-worker-"));
  const lib = path.join(dir, "lib");
  const worker = path.join(lib, "worker");
  // As Docker leaves them when a deploy comes first (0755), plus a killed start's private directory and a stale entry.
  mkdirSync(path.join(worker, ".sandboxd-bind-x1"), { recursive: true });
  staleSocket(path.join(worker, ".sandboxd-bind-x1", "sock"));
  chmodSync(lib, 0o755);
  chmodSync(worker, 0o777);
  staleSocket(path.join(worker, "sandbox.sock")); // a killed launcher's
  const ino = statSync(worker).ino;
  const start = () => realStart(dir, (paths, f) => { rmSync(paths.socket, { force: true }); leftovers(f); writeFileSync(f.src, goodCatalogue(dir)); });
  const one = start();
  t.after(() => { one.child.kill("SIGKILL"); rmSync(dir, { recursive: true, force: true }); });
  await until(() => existsSync(one.paths.socket));
  const check = async (s) => {
    const st = statSync(s.paths.workerSocket);
    assert.ok(st.isSocket());
    assert.equal(st.mode & 0o777, 0o666);
    assert.equal(statSync(s.paths.socket).mode & 0o777, 0o660, "the launcher's own socket is unchanged");
    assert.equal(statSync(lib).mode & 0o7777, 0o700, "no other host account reaches the directory");
    assert.equal(statSync(worker).mode & 0o7777, 0o755);
    assert.equal(statSync(worker).ino, ino, "the directory a container mounted is kept, never replaced");
    assert.deepEqual(readdirSync(worker), ["sandbox.sock"], "the worker's directory holds the socket and nothing else");
    assert.equal((await ask(s.paths.workerSocket)).ok, true);
    assert.equal((await ask(s.paths.socket)).ok, true);
  };
  await check(one);
  one.child.kill("SIGKILL");
  await one.exited;
  await assert.rejects(ask(one.paths.workerSocket), { code: "ECONNREFUSED" }, "a stopped launcher's socket answers nobody");
  const two = start();
  t.after(() => two.child.kill("SIGKILL"));
  await until(() => existsSync(two.paths.socket));
  await check(two);
});

for (const [what, make] of [
  ["a symlinked worker directory", (lib, outside) => { mkdirSync(lib); symlinkSync(outside, path.join(lib, "worker")); }],
  ["a symlinked parent", (lib, outside) => { mkdirSync(path.join(outside, "worker", ".sandboxd-bind-keep"), { recursive: true }); symlinkSync(outside, lib); }],
  ["a file in the worker directory's place", (lib) => { mkdirSync(lib); writeFileSync(path.join(lib, "worker"), "x"); }],
  ["a file in the parent's place", (lib) => { writeFileSync(lib, "x"); }],
]) {
  test(`AT16z: ${what} fails the start with worker-dir, after every cleanup, and serves nobody`, { timeout: 20_000 }, async (t) => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "sbd-worker-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const outside = path.join(dir, "outside");
    mkdirSync(path.join(outside, ".sandboxd-bind-keep"), { recursive: true });
    chmodSync(outside, 0o750);
    const s = realStart(dir, (paths, f) => { make(path.join(dir, "lib"), outside); leftovers(f); writeFileSync(f.src, goodCatalogue(dir)); });
    t.after(() => s.child.kill("SIGKILL"));
    assert.equal(await s.exited, 1);
    assert.deepEqual(lastLine(s), { event: "sandboxd-start-failed", reason: "worker-dir" });
    assert.ok(existsSync(path.join(outside, ".sandboxd-bind-keep")), "nothing behind a link is swept");
    if (existsSync(path.join(outside, "worker"))) assert.ok(existsSync(path.join(outside, "worker", ".sandboxd-bind-keep")), "nothing behind a linked parent is swept");
    assert.equal(statSync(outside).mode & 0o777, 0o750, "nothing behind a link is changed");
    assert.equal(existsSync(s.key), false, "the key copy was still swept");
    assert.equal(existsSync(s.paths.socket), false);
  });
}

for (const [what, make] of [
  ["a file", (p) => writeFileSync(p, "precious")],
  ["a directory", (p) => { mkdirSync(p); writeFileSync(path.join(p, "precious"), "precious"); }],
  ["a dangling link", (p) => symlinkSync("/nonexistent", p)],
  ["a file in the socket's place", (p) => writeFileSync(p, "precious"), "sandbox.sock"],
  ["a link in the socket's place", (p) => symlinkSync("/nonexistent", p), "sandbox.sock"],
  ["a directory in the socket's place", (p) => mkdirSync(p), "sandbox.sock"],
  ["a file named like a bind directory", (p) => writeFileSync(p, "precious"), ".sandboxd-bind-file"],
  ["a directory named like a bind directory (PR519-r3)", (p) => { mkdirSync(p); writeFileSync(path.join(p, "precious"), "precious"); }, ".sandboxd-bind-backup"],
].map(([w, m, n = "stray"]) => [w, (dir) => m(path.join(dir, n))])) {
  test(`AT16z (Codex PR519-r2): ${what} in the worker's directory fails the start with worker-dir, is not deleted, and nobody is served`, { timeout: 20_000 }, async (t) => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "sbd-worker-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const worker = path.join(dir, "lib", "worker");
    const s = realStart(dir, (paths, f) => {
      mkdirSync(path.join(worker, ".sandboxd-bind-x1"), { recursive: true });
      make(worker);
      leftovers(f);
      writeFileSync(f.src, goodCatalogue(dir));
    });
    t.after(() => s.child.kill("SIGKILL"));
    assert.equal(await s.exited, 1);
    assert.deepEqual(lastLine(s), { event: "sandboxd-start-failed", reason: "worker-dir" });
    assert.ok(s.err().includes(JSON.stringify({ event: "sandboxd-worker-dir-stray", count: 1 })));
    assert.equal(readdirSync(worker).length, 1, "only the killed start's own directory was removed, and no socket was made");
    if (what === "a file in the socket's place") assert.equal(readFileSync(path.join(worker, "sandbox.sock"), "utf8"), "precious");
    if (what === "a file") assert.equal(readFileSync(path.join(worker, "stray"), "utf8"), "precious");
    if (what === "a directory") assert.equal(readFileSync(path.join(worker, "stray", "precious"), "utf8"), "precious");
    if (what.endsWith("(PR519-r3)")) assert.equal(readFileSync(path.join(worker, ".sandboxd-bind-backup", "precious"), "utf8"), "precious");
    assert.equal(existsSync(s.key), false, "the key copy was still swept");
    assert.equal(existsSync(s.paths.socket), false);
  });
}

test("AT16z: the launcher's own socket is published only once the worker's is, and neither serves after a failed start", { timeout: 20_000 }, async (t) => {
  for (const broken of ["workerSocket", "socket"]) {
    const dir = mkdtempSync(path.join(os.tmpdir(), "sbd-worker-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const s = realStart(dir, (paths, f) => {
      // The worker's: a path no socket can be bound at (over the 107 bytes of `sun_path`), since anything in the socket's
      // place already fails `worker-dir`. The launcher's own: a directory in its place, so the rename that publishes fails.
      if (broken === "workerSocket") paths.workerSocket = path.join(dir, "lib", "w".repeat(120), "sandbox.sock");
      else mkdirSync(paths.socket, { recursive: true });
      leftovers(f); writeFileSync(f.src, goodCatalogue(dir));
    });
    t.after(() => s.child.kill("SIGKILL"));
    assert.equal(await s.exited, 1, broken);
    assert.deepEqual(lastLine(s), { event: "sandboxd-start-failed", reason: "listen" }, broken);
    if (broken === "workerSocket") assert.equal(existsSync(s.paths.socket), false, "the installer and c4 never see a launcher the worker cannot reach");
    else await assert.rejects(ask(s.paths.workerSocket), { code: "ECONNREFUSED" });
  }
});
