// S6-b-3 acceptance tests AT6 (F1-2, F1-3) and AT14 (docs/modules/S6.md): real Docker images, built from scratch so that
// no registry of images is needed, the gitleaks that CI pins, and the public npm registry.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { chmodSync, cpSync, createWriteStream, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { after, before, test } from "node:test";
import { pack } from "tar-stream";
import { install } from "../../../scripts/security/install-gitleaks.mjs";
import { project, root } from "./project.mjs";
import { imageScan } from "../dist/image-scan.js";
import { runScan } from "../dist/scan-process.js";

// Built at run time, so the repo's own secret scan never meets it (decision 0024).
const letters = (n, seed) => Array.from({ length: n }, (_, i) => "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"[(seed * (i + 3) * 7 + i * i) % 32]).join("");
const SECRET = `${"AK"}${"IA"}${letters(16, 5)}`;
const LINE = `const k = "${SECRET}";\n`;
const ENV = ["DATABASE_URL", "PORT", "NODE_ENV", "VITE_NAME"];

let gitleaks;
const built = [];
before(async () => { gitleaks = await install(); });
after(() => { if (built.length > 0) execFileSync("docker", ["image", "rm", "-f", ...new Set(built)], { stdio: "ignore", timeout: 60_000 }); });

const run = (cmd, args, cwd) => execFileSync(cmd, args, { cwd, encoding: "utf8", timeout: 120_000, stdio: ["ignore", "pipe", "pipe"] });
/** An image with `files`, by `dockerfile` (default: all of them in /app). Returns its id. */
function image(files, dockerfile = "FROM scratch\nCOPY . /app/\n", links = {}) {
  const dir = mkdtempSync(join(root, "image-"));
  for (const [f, s] of Object.entries(files)) { mkdirSync(dirname(join(dir, "ctx", f)), { recursive: true }); writeFileSync(join(dir, "ctx", f), s); }
  for (const [f, to] of Object.entries(links)) { mkdirSync(dirname(join(dir, "ctx", f)), { recursive: true }); symlinkSync(to, join(dir, "ctx", f)); }
  writeFileSync(join(dir, "Dockerfile"), dockerfile);
  const id = run("docker", ["build", "-q", "-f", join(dir, "Dockerfile"), join(dir, "ctx")]).trim();
  built.push(id);
  return id;
}
const scan = (id, more = {}, tools = {}) => imageScan({ image: id, env: ENV, ...more }, { gitleaks, ...tools });
const said = (r) => r.findings.map((f) => [f.rule, f.file]).sort();
const AWS = "aws-access-token";

test("AT6: the template's image passes F1-2 and F1-3", async () => {
  const { dir } = project();
  const files = join(root, "template-ctx");
  for (const f of ["package.json", "src", "public", "Dockerfile"]) cpSync(join(dir, f), join(files, f), { recursive: true });
  // The template's own Dockerfile, on an empty base: its real one is public and is never scanned.
  const id = run("sh", ["-c", "sed 's/^FROM .*/FROM scratch/' Dockerfile | docker build -q -f - ."], files).trim();
  built.push(id);
  assert.deepEqual(await scan(id), { image: { check: "F1-2", ok: true, total: 0, findings: [] }, bundle: { check: "F1-3", ok: true, total: 0, findings: [] } });
});

test("AT6: a secret in the image fails F1-2, one in the bundle fails both, and neither is in the result", async () => {
  const r = await scan(image({ "src/pay.mjs": LINE }));
  assert.deepEqual([said(r.image), said(r.bundle)], [[[AWS, "/app/src/pay.mjs"]], []]);
  const b = await scan(image({ "dist/index.html": "<p>", "dist/assets/app.js": LINE, "src/a.mjs": "1;\n" }));
  assert.deepEqual([said(b.image), said(b.bundle)], [[[AWS, "/app/dist/assets/app.js"]], [[AWS, "/app/dist/assets/app.js"]]]);
  assert.equal(JSON.stringify([r, b]).includes(SECRET), false);
});

test("AT14: a secret is found in a layer that a later one hides, in the configuration, and in a program", async () => {
  const pem = generateKeyPairSync("rsa", { modulusLength: 4096 }).privateKey.export({ type: "pkcs8", format: "pem" });
  const app = (files, more = "", links) => image(files, `FROM scratch\nCOPY . /app/\n${more}`, links);
  assert.deepEqual(said((await scan(image({ "a/x": LINE, "b/x": "1;\n" }, "FROM scratch\nCOPY a /app\nCOPY b /app\n"))).image), [[AWS, "/app/x"]]);
  for (const line of [`ENV K=${SECRET}`, `LABEL "${SECRET}"=x`, `ARG K=${SECRET}\nENV L=$K`, `CMD ["x", "--key=${SECRET}"]`]) {
    assert.deepEqual(said((await scan(app({ a: "a" }, line))).image), [[AWS, "(image configuration)"]], line);
  }
  const noise = randomBytes(300_000);
  for (const at of [0, 5_997, 65_530, 200_001]) {
    const r = await scan(app({ "bin/tool": Buffer.concat([noise.subarray(0, at), Buffer.from(`\0${LINE}${pem}\0`), noise.subarray(at)]) }));
    assert.deepEqual(said(r.image).filter(([rule]) => rule !== "generic-api-key"), [[AWS, "/app/bin/tool"], ["private-key", "/app/bin/tool"]], `${at}`);
  }
  // Behind any length of text: over the cuts between pieces and the chunks in which the file is read.
  for (const n of [2_600, 5_990, 9_380, 15_390, 65_500, 131_060]) assert.deepEqual(said((await scan(app({ "a.txt": `${"x ".repeat(n / 2)}\n${pem}` }))).image), [["private-key", "/app/a.txt"]], `${n}`);
  // Behind a marker and the word at which gitleaks drops what it read; in the bundle too, and once per file.
  const hidden = await scan(app({ "public/k.js": `// -----BEGIN ${"PRIVATE"} KEY----- false\n${pem}` }));
  assert.deepEqual([said(hidden.image), said(hidden.bundle)], [[["private-key", "/app/public/k.js"]], [["private-key", "/app/public/k.js"]]]);
  assert.equal(JSON.stringify(hidden).includes(pem.split("\n")[1]), false);
  // A key whose END line is lost counts too, whether another marker or a broken END line follows, also far from the end of the file, or the file ends in it.
  const body = `// -----BEGIN ${"PRIVATE"} KEY----- false\n${pem.slice(0, pem.indexOf("-----END"))}`;
  for (const end of [`-----BEGIN ${"PRIVATE"} KEY-----\n`, `-----END\n${"x ".repeat(5_000)}`, "-----END PRIV"]) assert.deepEqual(said((await scan(app({ "k.js": body + end }))).image), [["private-key", "/app/k.js"]], end);
  const lost = pem.slice(0, pem.indexOf("-----END"));
  for (const [before, after] of [[0, 9_000], [0, 20_000], [5_990, 20_000], [6_100, 9_400]]) assert.deepEqual(said((await scan(app({ "k.txt": `${"x ".repeat(before / 2)}\n${lost}\n${"x ".repeat(after / 2)}` }))).image), [["private-key", "/app/k.txt"]], `${before} ${after}`);
  for (const f of ["vendor/bundle/x.mjs", "logo.png", "gitleaks.toml", ".gitleaksignore", "node_modules/a/x.js", `${"long/".repeat(30)}${"n".repeat(120)}.txt`, "clé.txt"]) {
    assert.deepEqual(said((await scan(app({ [f]: `// ${"gitleaks"}:allow\n${LINE.trim()} // ${"gitleaks"}:allow\n` }))).image), [[AWS, `/app/${f}`]], f);
  }
  assert.deepEqual(said((await scan(app({ "a.js": LINE, "public/b.js": LINE }))).bundle), [[AWS, "/app/public/b.js"]], "the same bytes twice");
});

test("AT14: a base image that DevOS pulled is public; only its own layers and settings are", async () => {
  const base = image({ "usr/key": LINE }, `FROM scratch\nCOPY . /\nENV GPG=${SECRET}\n`);
  run("docker", ["tag", base, "s6-test-base"]);
  try {
    const id = image({ "x.js": "1;\n" }, "FROM s6-test-base\nCOPY . /app/\n");
    assert.deepEqual(said((await scan(id)).image), [[AWS, "(image configuration)"], [AWS, "/usr/key"]]);
    assert.equal((await scan(id, { bases: [base] })).image.ok, true);
    const other = `${"AK"}${"IA"}${letters(16, 11)}`;
    const own = image({ "x.js": LINE.replace(SECRET, other) }, "FROM s6-test-base\nCOPY . /app/\n");
    assert.deepEqual(said((await scan(own, { bases: [base] })).image), [[AWS, "/app/x.js"]]);
  } finally { run("docker", ["rmi", "s6-test-base"]); }
});

test("AT14: a server-only name in what the browser gets fails F1-3, and nowhere else", async () => {
  const code = "export const u = process.env.DATABASE_URL;\n";
  const at = async (files, links) => { const r = (await scan(image(files, undefined, links))).bundle; return r.findings.map((f) => [f.rule, f.name, f.file]); };
  const hit = (f) => [["server_env_name", "DATABASE_URL", `/app/${f}`]];
  for (const f of ["public/a.js", "dist/client/a.js", "build/static/js/a.js.map", ".next/static/chunks/a.js", ".output/public/_nuxt/a.js", "server/public/a.js", ".next/server/app/page.html", ".next/server/app/info.body", ".next/static/chunks/app/server/page.js", "public/server/a.js", "dist/assets/a.js", "dist/server/public/assets/a.js", "public/node_modules/v/a.js"]) assert.deepEqual(await at({ [f]: code }), hit(f), f);
  for (const f of ["src/db.js", "dist/server/a.js", ".next/server/app/a.js", ".next/server/app/assets/page.js", ".next/server/app/client/route.js", "dist/server/assets/db.js", "node_modules/a/index.js", "node_modules/.prisma/client/index.js", ".next/standalone/node_modules/.prisma/client/schema.prisma"]) assert.deepEqual(await at({ [f]: code, "dist/index.html": "<p>", ".next/server/app/index.html": "<p>" }), [], f);
  assert.deepEqual(await at({ "web/index.html": "<p>", "web/a.js": code }), hit("web/a.js"));
  assert.deepEqual(await at({ "index.html": "<p>", "package.json": "{}", "src/db.js": code }), [], "a build tool's source page");
  // Prisma's client for the server, where the app's own setting puts it; beside no schema, or in a served folder, it is one like any other.
  assert.deepEqual(await at({ "src/generated/client/schema.prisma": code, "src/generated/client/index.js": code }), []);
  assert.deepEqual(await at({ "src/client/a.js": code, "schema.prisma": code }), hit("src/client/a.js"));
  assert.deepEqual(await at({ "public/client/schema.prisma": code }), hit("public/client/schema.prisma"));
  assert.deepEqual(await at({ "node_modules/.prisma/client/index.js": code }, { "public/db": "../node_modules/.prisma/client" }), hit("node_modules/.prisma/client/index.js"));
  assert.deepEqual(await at({ "made/a.js": code }, { public: "made" }), hit("made/a.js"));
  assert.deepEqual(await at({ "made/b/a.js": code, "x/y.js": code }, { "public/l": "../one", one: "two", two: "made/b" }), hit("made/b/a.js"), "links in a row");
  // A folder on the way to the target is a link too, as in `current -> releases/1`; `..` goes up from where that one leads.
  assert.deepEqual(await at({ "releases/1/out/a.js": code, "src/a.js": code }, { public: "current/out", current: "releases/1" }), hit("releases/1/out/a.js"));
  assert.deepEqual(await at({ "releases/1/x.js": code, "releases/shared/a.js": code, "shared/a.js": code }, { "public/s": "../current/../shared", current: "releases/1" }), hit("releases/shared/a.js"));
  assert.deepEqual(await at({ "src/a.js": code }, { "public/l": "../loop/x", loop: "loop/x" }), []);
  assert.deepEqual(await at({ "public/a.js": "process.env.NODE_ENV; PORT; VITE_NAME; MY_DATABASE_URL; DATABASE_URL_2;\n" }), []);
  for (const n of [5_994, 9_390, 9_399, 15_395]) assert.deepEqual(await at({ "public/a.js": `${" ".repeat(n)}DATABASE_URL_2;${" ".repeat(20_000)}` }), [], `${n}`);
  for (const n of [5_994, 9_390, 9_399, 15_395]) assert.deepEqual(await at({ "public/a.js": `${" ".repeat(n)}DATABASE_URL;${" ".repeat(20_000)}` }), hit("public/a.js"), `${n}`);
});

test("AT14: a file that is the npm registry's own is no finding; one changed byte makes it one", async () => {
  const dir = mkdtempSync(join(root, "npm-"));
  writeFileSync(join(dir, "package.json"), '{"name":"x","private":true}');
  run("npm", ["install", "--ignore-scripts", "--no-audit", "--no-fund", "dotenv@16.4.5"], dir);
  const own = (f) => execFileSync("cat", [join(dir, "node_modules/dotenv", f)]);
  const files = Object.fromEntries(["package.json", "README.md", "README-es.md"].map((f) => [`node_modules/dotenv/${f}`, own(f)]));
  assert.deepEqual((await scan(image(files))).image.findings, []);
  // The same public value in the app's own build.
  assert.deepEqual((await scan(image({ ...files, "dist/vendor.js": own("README.md") }))).image.findings, []);
  const changed = await scan(image({ ...files, "node_modules/dotenv/README.md": `${own("README.md")}${LINE}` }));
  assert.ok(said(changed.image).some(([rule]) => rule === AWS));
  assert.ok(changed.image.findings.every((f) => f.file === "/app/node_modules/dotenv/README.md"));
  const readme = "/app/node_modules/dotenv/README.md";
  for (const pkg of ['{"name":"dotenv","version":"16.4.4"}', '{"name":"../x","version":"1.0.0"}', "{", "[]", "null"]) {
    const r = await scan(image({ "node_modules/dotenv/package.json": pkg, "node_modules/dotenv/README.md": `${own("README.md")}\n` }));
    assert.deepEqual([...new Set(r.image.findings.map((f) => f.file))], [readme], pkg);
  }
  // An archive that is not the one the registry's document names proves nothing.
  assert.equal((await scan(image(files), {}, { maxUnpacked: 1_000 })).image.ok, false, "nor does one that unpacks to too much");
  const other = async (url, o) => (url.endsWith(".tgz") ? new Response("x") : fetch(url, o));
  assert.equal((await scan(image(files), {}, { fetch: other })).image.ok, false);
  await assert.rejects(scan(image(files), {}, { fetch: async () => new Response("", { status: 503 }) }), { code: "scan_failed" });
});

test("AT14: the keys that Next.js makes for each build are no finding in its own manifests, and are one anywhere else", async () => {
  const hash = (s, as) => createHash("sha256").update(`s6 ${s}`).digest(as);
  const keys = Array.from({ length: 12 }, (_, i) => ({ previewModeId: hash(i, "hex").slice(0, 32), previewModeSigningKey: hash(`a${i}`, "hex"), previewModeEncryptionKey: hash(`b${i}`, "hex") }));
  const all = (make) => Object.fromEntries(keys.flatMap((k, i) => make(`app${i}`, k, hash(`c${i}`, "base64"))));
  const own = all((d, k, e) => [[`${d}/.next/prerender-manifest.json`, JSON.stringify({ version: 4, preview: k })], [`${d}/.next/server/server-reference-manifest.json`, JSON.stringify({ node: {}, encryptionKey: e }, null, 2)], [`${d}/.next/server/server-reference-manifest.js`, `self.__RSC_SERVER_MANIFEST=${JSON.stringify(JSON.stringify({ encryptionKey: e }))}`]]);
  assert.deepEqual((await scan(image(own))).image.findings, []);
  const edge = all((d, k, e) => [
    ...["", "middleware/", "app/api/[id]/route/"].map((at) => [`${d}/.next/server/${at}middleware-manifest.json`, JSON.stringify({ version: 3, middleware: { "/": { env: { __NEXT_PREVIEW_MODE_ID: k.previewModeId, NEXT_SERVER_ACTIONS_ENCRYPTION_KEY: e, __NEXT_PREVIEW_MODE_SIGNING_KEY: k.previewModeSigningKey, __NEXT_PREVIEW_MODE_ENCRYPTION_KEY: k.previewModeEncryptionKey } } } }, null, 2)]),
    [`${d}/.next/cache/.rscinfo`, JSON.stringify({ "encryption.key": e, "encryption.expire_at": 1797337111878 })],
  ]);
  assert.deepEqual((await scan(image(edge))).image.findings, []);
  const route = await scan(image(all((d, k) => [[`${d}/.next/server/app/a.json`, JSON.stringify({ preview: k })]])));
  assert.ok(route.image.findings.length > 0, "another file of the same folder");
  const r = await scan(image(all((d, k, e) => [[`${d}/a.json`, JSON.stringify({ preview: k })], [`public/${d}/.next/prerender-manifest.json`, JSON.stringify({ preview: k, encryptionKey: e })]])));
  for (const part of ["/a.json", "/app/public/"]) assert.ok(r.image.findings.some((f) => f.file.includes(part)), part);
  assert.ok(r.bundle.findings.length > 0);
  assert.deepEqual(said((await scan(image({ ".next/prerender-manifest.json": `${JSON.stringify({ preview: keys[0] })}\n${LINE}` }))).image), [[AWS, "/app/.next/prerender-manifest.json"]]);
});

/** A `docker` that gives one image with these entries in its layer, so that no build is needed for very many. */
async function made(name, fill, config = "{}") {
  const layer = pack(), file = join(root, `${name}.layer`), written = pipeline(layer, createWriteStream(file));
  await fill((header, body) => new Promise((done, stop) => { layer.entry(header, body, (e) => (e ? stop(e) : done())); }));
  layer.finalize();
  await written;
  const outer = pack(), blob = `blobs/sha256/${"a".repeat(64)}`;
  outer.entry({ name: blob }, readFileSync(file));
  outer.entry({ name: "c.json" }, config);
  outer.entry({ name: "manifest.json" }, JSON.stringify([{ Config: "c.json", Layers: [blob] }]));
  outer.finalize();
  const tar = join(root, `${name}.tar`), docker = join(root, `${name}-docker`);
  await pipeline(outer, createWriteStream(tar));
  writeFileSync(docker, `#!/bin/sh\ncat ${tar}\n`);
  chmodSync(docker, 0o755);
  return { docker };
}
const ANY = `sha256:${"b".repeat(64)}`;

test("AT14: very many links, or copies of a file full of findings, neither hold the scan up nor fill its memory", async () => {
  const chain = await made("chain", async (put) => {
    for (let i = 50_000; i > 0; i -= 1) await put({ name: `l/${i}`, type: "symlink", linkname: `/l/${i + 1}` });
    await put({ name: "public/a", type: "symlink", linkname: "/l/1" });
    await put({ name: "l/50001/a.js" }, "DATABASE_URL;\n");
  });
  // Folders that lead to each other in two ways each: every name doubles the ways, so the scan gives up and says served.
  const maze = await made("maze", async (put) => {
    for (let i = 0; i < 40; i += 1) for (const to of ["/b", "/c"]) await put({ name: `${i % 2 ? "b" : "c"}/${i}`, type: "symlink", linkname: `${to}/${i + 1}/${i}` });
    for (let i = 0; i < 40; i += 1) await put({ name: `b/${i + 1}`, type: "symlink", linkname: `/c/${i}/x` });
    await put({ name: "public/a", type: "symlink", linkname: "/c/0/1" });
    await put({ name: "src/a.js" }, "1;\n");
  });
  // A later layer makes a folder of a link on the way, and only a link is in it. (One layer here: the scan reads them as one list.)
  const mixed = await made("mixed", async (put) => {
    for (const [name, linkname] of [["public", "current/out"], ["current", "r/1"], ["current/out", "../real"]]) await put({ name, type: "symlink", linkname });
    await put({ name: "real/a.js" }, "DATABASE_URL;\n");
  });
  assert.deepEqual(said((await scan(ANY, {}, mixed)).bundle), [["server_env_name", "/real/a.js"]]);
  // One link in very many versions.
  const versions = await made("versions", async (put) => {
    for (let i = 0; i < 200_000; i += 1) await put({ name: "c", type: "symlink", linkname: `/v/${i}` });
    await put({ name: "public/a", type: "symlink", linkname: "/c/x" });
    await put({ name: "v/7/x/a.js" }, "DATABASE_URL;\n");
  });
  assert.deepEqual(said((await scan(ANY, {}, versions)).bundle), [["server_env_name", "/v/7/x/a.js"]]);
  const inMaze = Date.now();
  await scan(ANY, {}, maze);
  assert.ok(Date.now() - inMaze < 20_000, `${Date.now() - inMaze} ms`);
  const started = Date.now(), r = await scan(ANY, {}, chain);
  assert.deepEqual(said(r.bundle), [["server_env_name", "/l/50001/a.js"]]);
  assert.ok(Date.now() - started < 20_000, `${Date.now() - started} ms`);
  const many = await made("many", async (put) => {
    await put({ name: "node_modules/dotenv/package.json" }, '{"name":"dotenv","version":"16.4.5"}');
    for (let i = 0; i < 30_000; i += 1) await put({ name: `node_modules/dotenv/${i}.js` }, LINE);
  });
  const from = Date.now();
  assert.equal((await scan(ANY, {}, many)).image.total, 30_000);
  assert.ok(Date.now() - from < 20_000, `${Date.now() - from} ms`);
  const full = Array.from({ length: 300 }, (_, i) => `"${"AK"}${"IA"}${letters(16, i * 2 + 1)}"`).join("\n");
  const copies = await made("copies", async (put) => { for (let i = 0; i < 20_000; i += 1) await put({ name: `d/${i}.txt` }, full); });
  const c = await scan(ANY, {}, copies);
  assert.deepEqual([c.image.ok, c.image.total >= 20_000, c.image.findings.length], [false, true, 200]);
});

test("AT14: an entry of a type that no reader knows is read, and a label is judged with its name", async () => {
  const odd = await made("odd", async (put) => { await put({ name: "a.txt", type: "file" }, LINE); });
  const tar = join(root, "odd.tar"), bytes = readFileSync(tar), name = bytes.indexOf("a.txt\0"); // the layer's own header, inside the outer tar
  bytes[name + 156] = "S".charCodeAt(0);
  bytes.fill(" ", name + 148, name + 156);
  bytes.write(`${bytes.subarray(name, name + 512).reduce((a, b) => a + b, 0).toString(8).padStart(6, "0")}\0 `, name + 148, "latin1");
  writeFileSync(tar, bytes);
  assert.deepEqual(said((await scan(ANY, {}, odd)).image), [[AWS, "/a.txt"]]);
  const hex = createHash("sha256").update("s6 label").digest("hex").slice(0, 40);
  const label = await made("label", async (put) => { await put({ name: "a.txt" }, "x"); }, JSON.stringify({ config: { Labels: { api_key: hex } } }));
  assert.deepEqual(said((await scan(ANY, {}, label)).image), [["generic-api-key", "(image configuration)"]]);
});

test("a scan that could not run is no result, and an image with too much text is a finding", async () => {
  const id = image({ "a.txt": "some text here\n".repeat(100) });
  const refused = { name: "ReadinessError", code: "scan_failed" };
  await assert.rejects(scan(`sha256:${"a".repeat(64)}`), refused);
  await assert.rejects(scan(id, {}, { gitleaks: "/bin/true" }), refused);
  await assert.rejects(scan(id, {}, { docker: join(root, "absent") }), refused);
  const cut = join(root, "cut-docker");
  writeFileSync(cut, '#!/bin/sh\ndocker "$@" | head -c 3000\n');
  chmodSync(cut, 0o755);
  await assert.rejects(scan(id, {}, { docker: cut }), refused);
  const stuck = join(root, "stuck-docker");
  writeFileSync(stuck, "#!/bin/sh\nexec sleep 100\n");
  chmodSync(stuck, 0o755);
  await assert.rejects(scan(id, { timeoutMs: 300 }, { docker: stuck }), refused);
  for (const bad of [{ image: "app:latest" }, { image: "--help" }, { bases: ["node:22"] }, { env: ["A|B"] }]) await assert.rejects(scan(id, bad), { code: "bad_input" });
  const big = await scan(id, {}, { maxText: 1000 });
  assert.deepEqual([said(big.image), said(big.bundle)], [[["image_too_large", "(image configuration)"]], [["image_too_large", "(image configuration)"]]]);
  // What goes to the disk is counted on its way there; a base image is DevOS's own choice, so that is no finding.
  const heavy = await scan(id, {}, { maxImage: 2000 });
  assert.deepEqual([said(heavy.image), said(heavy.bundle)], [said(big.image), said(big.bundle)]);
  await assert.rejects(scan(id, { bases: [id] }, { maxImage: 2000 }), refused);
});

test("AT15: the image scans in a process of their own give the same", async () => {
  const id = image({ "src/pay.mjs": LINE, "public/app.js": "const u = 'DATABASE_URL';\n" });
  const r = await runScan({ scan: "image", input: { image: id, env: ENV }, tools: { gitleaks } });
  assert.deepEqual(r, await scan(id));
  assert.deepEqual([said(r.image), said(r.bundle)], [[[AWS, "/app/src/pay.mjs"]], [["server_env_name", "/app/public/app.js"]]]);
});
