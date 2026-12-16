// S6-c2-b-2 acceptance tests AT20 and AT21 (docs/modules/S6.md): real builds with the real Docker, and a small registry of
// the test's own on this machine, so that a base image is really resolved, pulled and recognised.
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { promisify } from "node:util";
import { gzipSync } from "node:zlib";
import { install } from "../../../scripts/security/install-gitleaks.mjs";
import { root } from "./project.mjs";
import { builderVersion, imageBuilder } from "../dist/image-build.js";
import { imageScan } from "../dist/image-scan.js";

const letters = (n, seed) => Array.from({ length: n }, (_, i) => "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"[(seed * (i + 3) * 7 + i * i) % 32]).join("");
const key = (seed) => `${"AK"}${"IA"}${letters(16, seed)}`;
const PUBLIC = key(5), OWN = key(9);
const sh = (cmd, ...args) => execFileSync(cmd, args, { encoding: "utf8", timeout: 120_000, stdio: ["ignore", "pipe", "pipe"] }).trim();
/** What a build can leave in Docker: its own images and those of the test's registry. Other tests use the same Docker meanwhile. */
const images = () => ["label=devos.scan", `reference=${registry.host}/*/*`].map((f) => sh("docker", "images", "-a", "--digests", "--no-trunc", "--format", "{{.Repository}}:{{.Tag}}@{{.Digest}} {{.ID}}", "--filter", f).split("\n").filter(Boolean).sort());
/** The name that this machine's Docker takes: with systemd a group is a slice. */
const GROUP = sh("docker", "info", "--format", "{{.CgroupDriver}}") === "systemd" ? "devos-s6-test.slice" : "devos-s6-test";
const sha = (b) => `sha256:${createHash("sha256").update(b).digest("hex")}`;

/** A folder with a shell and a few programs of this machine: a root file system without a registry. */
const rootfs = mkdtempSync(join(root, "rootfs-"));
for (const p of ["sh", "cat", "sleep", "touch", "ls"]) {
  const file = realpathSync(sh("sh", "-c", `command -v ${p}`));
  for (const f of [file, ...(sh("ldd", file).match(/\/[^\s)]+/g) ?? [])]) { const to = f === file ? `/bin/${p}` : f; mkdirSync(dirname(join(rootfs, to)), { recursive: true }); writeFileSync(join(rootfs, to), readFileSync(f), { mode: 0o755 }); }
}
writeFileSync(join(rootfs, "public.txt"), `example ${PUBLIC}\n`);

const asked = [];
let registry, base, gitleaks, down = null;
before(async () => {
  gitleaks = await install();
  const tar = execFileSync("tar", ["-C", rootfs, "--owner=0", "--group=0", "-c", "."], { maxBuffer: 1 << 28 }), layer = gzipSync(tar);
  const arch = { x64: "amd64", arm64: "arm64" }[process.arch];
  const config = Buffer.from(JSON.stringify({ architecture: arch, os: "linux", config: { Env: ["PATH=/bin"] }, rootfs: { type: "layers", diff_ids: [sha(tar)] } }));
  const part = (mediaType, b) => ({ mediaType, digest: sha(b), size: b.length });
  const manifest = Buffer.from(JSON.stringify({ schemaVersion: 2, mediaType: "application/vnd.oci.image.manifest.v1+json", config: part("application/vnd.oci.image.config.v1+json", config), layers: [part("application/vnd.oci.image.layer.v1.tar+gzip", layer)] }));
  const held = new Map([layer, config, manifest].map((b) => [sha(b), b]));
  const server = createServer((q, r) => {
    asked.push(q.url);
    if (down === "drop") return void q.socket.destroy();
    if (down !== null) { r.statusCode = down; return r.end(); }
    const [, kind, ref] = /\/(manifests|blobs)\/([^/]+)$/.exec(q.url) ?? [];
    const b = q.url === "/v2/" ? Buffer.from("{}") : kind === "manifests" && ref === "1" && q.url.includes("/lib/base/") ? manifest : held.get(ref);
    if (b === undefined) { r.statusCode = 404; return r.end('{"errors":[{"code":"MANIFEST_UNKNOWN"}]}'); }
    r.writeHead(200, { "content-length": b.length, "docker-content-digest": sha(b), "content-type": kind === "manifests" ? "application/vnd.oci.image.manifest.v1+json" : "application/octet-stream" });
    r.end(q.method === "HEAD" ? undefined : b);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  registry = { server, host: `127.0.0.1:${server.address().port}` };
  base = `${registry.host}/lib/base:1`;
});
after(() => registry.server.close());

let n = 0;
/** A bare clone of a commit that holds `files`; a value of `{ link }` is a symbolic link. */
function commit(files) {
  const dir = join(root, `b${n += 1}`), bare = `${dir}.git`;
  mkdirSync(dir);
  for (const [f, v] of Object.entries(files)) { mkdirSync(dirname(join(dir, f)), { recursive: true }); if (typeof v === "string" || Buffer.isBuffer(v)) writeFileSync(join(dir, f), v); else symlinkSync(v.link, join(dir, f)); }
  const git = (...a) => sh("git", "-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.com", ...a);
  git("init", "-q", "-b", "main"); git("add", "-A", "-f"); git("commit", "-qm", "x");
  sh("git", "clone", "-q", "--bare", dir, bare);
  return { repo: bare, sha: git("rev-parse", "HEAD") };
}
const builder = (more = {}) => imageBuilder({ guarded: async () => true, cgroup: GROUP, disk: { path: "/", free: 1 }, images: [`${registry.host}/lib/*`], ...more });
/** What a file of the built image holds, or null. */
function held(image, path) {
  const c = sh("docker", "create", image, "x");
  try { return execFileSync("docker", ["cp", `${c}:${path}`, "-"], { stdio: ["ignore", "pipe", "ignore"] }).toString("latin1"); } catch { return null; } finally { sh("docker", "rm", c); }
}
const left = () => readdirSync(process.env.TMPDIR ?? "/tmp").filter((f) => f.startsWith("s6-build-"));
const program = (body) => { const f = join(root, `tool${n += 1}`); writeFileSync(f, `#!/bin/sh\n${body}\n`); chmodSync(f, 0o755); return f; };

test("AT20: the image holds the commit's exact files without what .dockerignore leaves out, and nothing is left of the build", async () => {
  const src = commit({ Dockerfile: "FROM scratch\nCOPY . /app/\n", ".dockerignore": "out.txt\n", "out.txt": "o", "kept.txt": Buffer.from("k\u00e9", "latin1"), "id.txt": "$Id$\n", "sub.txt": "$Format:%H$\n",
    ".gitattributes": "kept.txt export-ignore\nid.txt ident\nsub.txt export-subst\nkept.txt working-tree-encoding=ISO-8859-1\n" });
  const before = images(), b = await builder()(src);
  assert.match(b.image, /^sha256:[0-9a-f]{64}$/);
  assert.deepEqual([b.bases, held(b.image, "/app/out.txt")], [[], null]);
  for (const [f, text] of [["kept.txt", Buffer.from("k\u00e9").toString("latin1")], ["id.txt", "$Id$\n"], ["sub.txt", "$Format:%H$\n"]]) assert.ok(held(b.image, `/app/${f}`)?.includes(text), f);
  const c = sh("docker", "create", b.image, "x");
  try { assert.match(execFileSync("sh", ["-c", `docker cp ${c}:/app/kept.txt - | tar -tv`], { encoding: "utf8" }), /^-rw-r--r-- /); } finally { sh("docker", "rm", c); }
  assert.deepEqual(left(), []);
  await b.remove();
  assert.deepEqual(images(), before);
  const own = await builder()(commit({ Dockerfile: "FROM scratch\nCOPY . /app/\n", ".dockerignore": "a\n", "Dockerfile.dockerignore": "b\n", a: "a", b: "b" }));
  assert.ok(held(own.image, "/app/a") !== null && held(own.image, "/app/b") === null, "the Dockerfile's own ignore file goes first, as for Docker");
  await own.remove();
});

test("AT20: the base is found and what it holds is public; the app's own layer is scanned; an image that was there stays", async () => {
  const src = commit({ Dockerfile: `FROM ${base} AS one\nRUN touch /made\nFROM ${base}\nCOPY app.js /app/\nCOPY --from=one /made /\n`, "app.js": `const k = "${OWN}";\n` });
  const before = images(), b = await builder()(src);
  assert.equal(b.bases.length, 1);
  const r = await imageScan({ image: b.image, bases: b.bases, env: [] }, { gitleaks });
  assert.deepEqual([...new Set(r.image.findings.map((f) => f.file))], ["/app/app.js"]);
  const blind = await imageScan({ image: b.image, bases: [], env: [] }, { gitleaks });
  assert.ok(blind.image.findings.some((f) => f.file === "/public.txt"), "without the base its example key is found");
  await b.remove();
  assert.deepEqual(images(), before);

  await promisify(execFile)("docker", ["pull", "-q", base], { timeout: 60_000 }); // not sh: this process is the registry
  const had = images(), c = await builder()(src);
  assert.equal(c.bases.length, 1);
  await c.remove();
  assert.deepEqual(images(), had);

  // An image with the same content that the server built and uses keeps its name.
  const plainly = join(root, "plainly"), name = `devos-s6-kept:${process.pid}`;
  mkdirSync(plainly); writeFileSync(join(plainly, "Dockerfile"), `FROM ${base}\n`);
  await promisify(execFile)("docker", ["build", "-q", "--provenance=false", "-t", name, plainly], { timeout: 60_000 });
  const twin = await builder()(commit({ Dockerfile: `FROM ${base}\n` }));
  await twin.remove();
  sh("docker", "image", "rm", name);
  sh("docker", "image", "rm", base);
});

test("AT21: nothing is built without a proved guard or with too little room", async () => {
  const src = commit({ Dockerfile: "FROM scratch\nCOPY . /\n" }), never = program(`[ "$1" = buildx ] && echo x >> ${join(root, "docker-ran")}; exit 1`);
  for (const guarded of [async () => false, async () => undefined, async () => "yes", async () => { throw new Error("x"); }]) await assert.rejects(builder({ guarded, docker: never })(src), { code: "scan_failed", message: /guard/ });
  await assert.rejects(builder({ disk: { path: "/", free: 2 ** 60 }, docker: never })(src), { code: "scan_failed", message: /room/ });
  await assert.rejects(builder({ disk: { path: "/none", free: 1 }, docker: never })(src), { code: "scan_failed", message: /room/ });
  await assert.rejects(builder({ disk: { path: "/", free: 1, files: 2 ** 60 }, docker: never })(src), { code: "scan_failed", message: /room/ });
  // Room at the start and none after the commit was packed: Docker is not asked.
  let looks = 0;
  await assert.rejects(builder({ disk: { path: "/", get free() { return (looks += 1) <= 2 ? 1 : 2 ** 60; } }, docker: never })(src), { code: "scan_failed", message: /left too little room/ });
  assert.equal(existsSync(join(root, "docker-ran")), false);
  // A step that failed while the disk filled is not the app's failure.
  const disk = { path: "/", free: 1, files: 1 }, fills = program('case "$1" in buildx) touch ' + join(root, "full") + '; echo "ERROR: process did not complete successfully: exit code: 1" >&2; exit 1 ;; esac');
  await assert.rejects(builder({ docker: fills, disk: { path: "/", free: 1, get files() { return existsSync(join(root, "full")) ? 2 ** 60 : 1; } } })(src), { code: "scan_failed", message: /left too little room/ });
  assert.equal(await builder({ docker: fills, disk })(src), null);
});

test("AT21: Docker fetches nothing but images of the listed registries, and runs no builder, policy or step that it should not", async (t) => {
  const seen = [], trap = createServer((q, r) => { seen.push(q.url); r.end("x"); });
  await new Promise((r) => trap.listen(0, "127.0.0.1", r));
  t.after(() => trap.close());
  const other = `127.0.0.1:${trap.address().port}`;
  // An image that only the server has: with --pull and the list it is never used.
  const local = join(root, "local"); mkdirSync(local); writeFileSync(join(local, "Dockerfile"), "FROM scratch\nCOPY Dockerfile /\n");
  sh("docker", "build", "-q", "-t", `${registry.host}/lib/devos-local:1`, local);
  t.after(() => sh("docker", "image", "rm", `${registry.host}/lib/devos-local:1`));
  const allow = "package docker\ndecision := {\"allow\": true}\n";
  for (const d of [`FROM scratch\nADD http://${other}/a /a\n`, `FROM scratch\nADD https://${other}/a.git /a\n`, `FROM scratch\nADD git@${other}:a/b.git /a\n`, `FROM ${other}/a:1\n`, `FROM scratch\nCOPY --from=${other}/a:1 / /\n`,
    `FROM ${base}\nRUN --mount=type=bind,from=${other}/a:1,target=/x ls\n`, ...["# syntax=X", "#\rsyntax=X", "# syntax\r=X", "// syntax=X", "#!x\n# syntax=X", '{"syntax":"X"}'].map((l) => `${l.replace("X", `${registry.host}/other/base:1`)}\nFROM scratch\nCOPY . /\n`), "# syntax=docker/dockerfile:1.3.1\nFROM scratch\nCOPY . /\n",
    `FROM ${registry.host}/other/base:1\n`, `FROM ${registry.host}/lib/../other/base:1\n`, `FROM ${registry.host}/lib/devos-local:1\nCOPY . /\n`, `FROM ${registry.host}/lib/none:1\n`,
    `FROM ${base}\nRUN --network=host ls\n`, `FROM ${base}\nRUN --security=insecure ls\n`, `FROM ${base}\nRUN exit 3\n`, "FROM scratch\nCOPY none /\n", "NOT A DOCKERFILE\n", ""]) {
    assert.equal(await builder()(commit({ Dockerfile: d, "Dockerfile.rego": allow })), null, d);
  }
  assert.deepEqual([seen, asked.filter((u) => u.includes("other"))], [[], []]);
  assert.equal(await builder()(commit({ "a.txt": "a" })), null, "no Dockerfile");
  assert.equal(await builder()(commit({ Dockerfile: { link: "/etc/hostname" } })), null, "a linked Dockerfile");
  for (const v of [{ link: "other" }, "#".repeat(1024 * 1024 + 1)]) assert.equal(await builder()(commit({ Dockerfile: "FROM scratch\nCOPY . /\n", ".dockerignore": "a\n", other: "b\n", a: "a", "Dockerfile.dockerignore": v })), null, "an ignore file that is not read");
  // buildx says on its output when it loads a policy of the app; the test's docker keeps what it says.
  const said = join(root, "said"), keeps = program(`case "$1" in buildx) exec docker "$@" 2>&1 | tee ${said} >&2 ;; *) exec docker "$@" ;; esac`);
  const b = await builder({ docker: keeps })(commit({ Dockerfile: "FROM scratch\nCOPY . /\n", "Dockerfile.rego": allow }));
  await b.remove();
  assert.doesNotMatch(readFileSync(said, "utf8"), /polic/);
  assert.deepEqual(left(), []);
});

test("AT21: only a version of Docker's own builder that holds the limits is let through", () => {
  for (const d of ["FROM a", "# syntax=evil/x", "# syntax=docker/dockerfile:1.3.1", "# syntax=docker/dockerfile:1.0-experimental", "# syntax=docker/dockerfile-evil:1", "# syntax=evil.example/docker/dockerfile:1", "# syntax=docker/dockerfile:1 evil",
    `# syntax=docker/dockerfile:1@sha256:${"a".repeat(64)}`, "# syntax=docker/dockerfile:*", "FROM a\n# syntax=docker/dockerfile:1", "#\rsyntax=docker/dockerfile:1.3\n# syntax=docker/dockerfile:1", "# syntax=evil/x\n# syntax=docker/dockerfile:1", '{"syntax":"x"}\n# syntax=docker/dockerfile:1', "// syntax=x\n# syntax=docker/dockerfile:1", "\n# syntax=docker/dockerfile:1", "# syntax=docker/dockerfile:1*"]) assert.equal(builderVersion(d), null, d);
  for (const [d, v] of [["# syntax=docker/dockerfile:1\r\nFROM a", "1"], ["# escape=`\n#syntax = docker.io/docker/dockerfile:1.7-labs\n", "1.7-labs"], ["# syntax=docker/dockerfile", "latest"], ["\uFEFF# syntax=docker/dockerfile:1", "1"], ["# syntax=docker/dockerfile:1.4.0", "1.4.0"]]) assert.equal(builderVersion(d), v, d);
});

test("AT21: a scan's build and the server's own builds share no cache mount", async () => {
  const id = `s6-${process.pid}`, mount = `--mount=type=cache,id=${id},target=/c`;
  const ordinary = join(root, "ordinary");
  cpSync(rootfs, ordinary, { recursive: true });
  // What the server's own builder does: it keeps its caches from one build to the next.
  const server = (cmd, x) => { writeFileSync(join(ordinary, "Dockerfile"), `FROM scratch\nCOPY . /\nRUN ${mount} ${cmd} # ${x}\n`); const i = sh("docker", "build", "-q", ordinary); try { return held(i, "/was"); } finally { sh("docker", "image", "rm", i); } };
  server("ls /c > /was; touch /c/server", 1);
  assert.match(server("ls /c > /was", 2), /server/, "such a cache is kept");
  const b = await builder()(commit({ Dockerfile: `FROM ${base}\nRUN ${mount} ls /c > /was && touch /c/scan\n` }));
  assert.doesNotMatch(held(b.image, "/was"), /server/);
  await b.remove();
  const was = server("ls /c > /was", 3);
  assert.deepEqual([was.includes("server"), was.includes("scan")], [true, false]);
});

test("AT21: no answer from the registry or Docker, the deadline and a full disk are outages, and no step outlives them, which ran in the given control group", async () => {
  const src = commit({ Dockerfile: `FROM ${base}\nCOPY . /\n` }), before = images();
  for (down of [503, 429, 403, "drop"]) await assert.rejects(builder()(src), { code: "scan_failed", message: /did not answer/ }, String(down));
  down = null;
  await assert.rejects(builder({ docker: "/bin/false" })(src), { code: "scan_failed" });
  await assert.rejects(builder({ docker: join(root, "none") })(src), { code: "scan_failed" });
  await assert.rejects(builder({ docker: program('[ "$1" = version ] && exit 1; echo "ERROR: odd" >&2; exit 1') })(src), { code: "scan_failed", message: /docker did not answer/ });
  // The base cannot be pulled after the build: the image is removed all the same.
  await assert.rejects(builder({ docker: program('[ "$1" = pull ] && exit 1; exec docker "$@"') })(src), { code: "scan_failed", message: /pulled/ });
  const alive = (mark) => readdirSync("/proc").filter((p) => /^\d+$/.test(p)).find((p) => { try { return readFileSync(`/proc/${p}/cmdline`, "latin1") === `sleep\0${mark}\0`; } catch { return false; } });
  const waits = async (what) => { for (let i = 0; i < 150; i += 1) { if (await what()) return true; await new Promise((r) => setTimeout(r, 100)); } return false; };
  const sleeps = (mark) => commit({ Dockerfile: `FROM ${base}\nRUN sleep ${mark}\n` });
  const late = assert.rejects(builder({ timeoutMs: 6_000 })(sleeps(7_701)), { code: "scan_failed", message: /in time/ });
  assert.ok(await waits(() => alive(7_701)), "the step was running");
  // Read from outside: a step sees only its own part of the groups.
  assert.ok(readFileSync(`/proc/${alive(7_701)}/cgroup`, "utf8").includes(`/${GROUP}/`), readFileSync(`/proc/${alive(7_701)}/cgroup`, "utf8"));
  await late;
  assert.ok(await waits(() => !alive(7_701)));
  const disk = { path: "/", free: 1 }, full = assert.rejects(builder({ disk })(sleeps(7_702)), { code: "scan_failed", message: /room/ });
  assert.ok(await waits(() => alive(7_702)));
  disk.free = 2 ** 60;
  await full;
  assert.ok(await waits(() => !alive(7_702)));
  // AT26: the guard is asked again while the build runs, and the step ends with it.
  let held = true;
  const open = assert.rejects(builder({ guardMs: 50, guarded: async () => held })(sleeps(7_703)), { code: "scan_failed", message: /lost while it ran/ });
  assert.ok(await waits(() => alive(7_703)));
  held = false;
  await open;
  assert.ok(await waits(() => !alive(7_703)));
  assert.deepEqual([left(), images()], [[], before]);
});
