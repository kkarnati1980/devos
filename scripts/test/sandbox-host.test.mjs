// M3.1-c1-b (docs/modules/M3.1.md, decisions 1 and 5): the launcher's host bindings. `dockerCli` against a stub `docker`
// binary, `fileKeys` against a real directory, and the entry point's socket path.
import { test } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { mkdtempSync, writeFileSync, readFileSync, chmodSync, rmSync } from "node:fs";
import { dockerCli, fileKeys, listenPrivate } from "../../packages/sandbox/dist/index.js";

const run = (n) => `0f1e2d3c-4b5a-4968-8776-a5b4c3d2e1f${n}`;
const until = async (f) => { for (let i = 0; i < 200 && !f(); i++) await new Promise((r) => setTimeout(r, 5)); assert.ok(f()); };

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
    const missing = await dockerCli(path.join(dir, "absent"))(["ps"], 1_000);
    assert.deepEqual(missing, { code: null, stdout: "", timeout: false });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("AT8 (decision 1): the launcher listens on /run/devos-sandbox/sandbox.sock", { timeout: 20_000 }, () => {
  const src = readFileSync(new URL("../../packages/sandbox/src/sandboxd-main.ts", import.meta.url), "utf8");
  assert.match(src, /^const SOCKET = "\/run\/devos-sandbox\/sandbox\.sock";$/m);
  assert.equal((src.match(/devos-sandbox\//g) ?? []).length, 1, "no other socket path");
  // Codex PR387-r1 (medium): the entry point binds the socket only through listenPrivate.
  assert.match(src, /^listenPrivate\(server, SOCKET\)/m);
  assert.doesNotMatch(src, /\.listen\(/, "no other listen");
});

test("AT8 (decision 1, Codex PR387-r1): the launcher's socket is born with mode 0660, whatever the inherited umask", { timeout: 20_000 }, async (t) => {
  const { createServer, connect } = await import("node:net");
  const { statSync, mkdirSync } = await import("node:fs");
  const tmp = mkdtempSync(path.join(os.tmpdir(), "devos-sock-"));
  const sock = path.join(tmp, "sandbox.sock");
  const before = process.umask(0); // the most permissive umask: without the fix the socket would be born 0777
  const srv = createServer((c) => c.end("hi"));
  t.after(() => { process.umask(before); srv.close(); rmSync(tmp, { recursive: true, force: true }); });
  writeFileSync(sock, "stale"); // a stale file at the path is removed first
  // Registered before listenPrivate's own callback, so it sees the mode as bound, before any chmod.
  let born = -1;
  srv.once("listening", () => { born = statSync(sock).mode & 0o777; });
  await listenPrivate(srv, sock);
  assert.equal(born, 0o660, "the mode at bind time");
  assert.equal(statSync(sock).mode & 0o777, 0o660);
  assert.equal(process.umask(), 0, "the inherited umask is restored after the bind");
  const c = connect(sock);
  t.after(() => c.destroy());
  const [d] = await (await import("node:events")).once(c, "data");
  assert.equal(String(d), "hi", "the socket serves");
  // A failed start-up rejects and restores the umask: a directory at the socket path cannot be removed or bound.
  const dirAt = path.join(tmp, "is-a-dir");
  mkdirSync(path.join(dirAt, "x"), { recursive: true });
  const srv2 = createServer();
  t.after(() => srv2.close());
  await assert.rejects(listenPrivate(srv2, dirAt));
  assert.equal(process.umask(), 0, "a failed removal leaves the umask untouched");
  // Pre-review r2 (low): a bind that fails after the umask was set (here the parent directory is missing) restores it.
  const srv3 = createServer();
  t.after(() => srv3.close());
  await assert.rejects(listenPrivate(srv3, path.join(tmp, "missing", "sandbox.sock")));
  assert.equal(process.umask(), 0, "the umask is restored after a failed bind");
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
    writeFileSync(path.join(tmp, "max"), Buffer.alloc(4096, 0x61));
    await fileKeys(path.join(tmp, "max"), root, owner).put(run(9));
    assert.equal(readFileSync(path.join(root, run(9), "model-key")).length, 4096, "a 4 KiB key is copied whole");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

