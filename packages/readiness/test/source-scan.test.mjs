// S6-b-1a acceptance tests AT6 (F1-1), AT7 and AT8 (docs/modules/S6.md): real git, the gitleaks that CI pins, and
// projects made by S3's `apply`.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createHash, generateKeyPairSync } from "node:crypto";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { install } from "../../../scripts/security/install-gitleaks.mjs";
import { apply } from "../../../scripts/template/apply.mjs";
import { CLIENT_PACKAGES, RUNTIME_MEMBERS, readJs } from "../dist/js-reader.js";
import { MAX_WRITTEN, rawClientScan, secretScan, templateTests } from "../dist/source-scan.js";

const TEMPLATE = fileURLToPath(new URL("../../../templates/golden-path", import.meta.url));
// Built at run time, so the repo's own secret scan never meets it (decision 0024).
const letters = (n, seed) => Array.from({ length: n }, (_, i) => "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"[(seed * (i + 3) * 7 + i * i) % 32]).join("");
const SECRET = `${"AK"}${"IA"}${letters(16, 5)}`;
const FLOOR_CHECK = fileURLToPath(new URL("../../../scripts/template/floor-check.mjs", import.meta.url));
const LINE = `const k = "${SECRET}";\n`;

const root = mkdtempSync(join(tmpdir(), "s6b-"));
after(() => rmSync(root, { recursive: true, force: true }));
let gitleaks;
before(async () => { gitleaks = await install(); });

let n = 0;
/** A project from the template; `steps` change it, one commit each. Returns a bare clone and the newest commit. */
function project({ select = [], steps = [] } = {}) {
  const dir = join(root, `p${n += 1}`), bare = `${dir}.git`;
  const r = apply({ out: dir, select, sha: "test" });
  assert.equal(r.code, 0, r.error);
  const git = (...a) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.com", ...a], { encoding: "utf8", timeout: 30_000, stdio: ["ignore", "pipe", "pipe"] }).trim();
  const commit = () => { git("add", "-A", "-f"); if (git("diff", "--cached", "--name-only")) git("commit", "-qm", "step"); };
  git("init", "-q", "-b", "main");
  commit();
  const put = (f, s) => { mkdirSync(dirname(join(dir, f)), { recursive: true }); writeFileSync(join(dir, f), s); };
  for (const s of steps) { s({ dir, put, git, commit, drop: (f) => rmSync(join(dir, f), { recursive: true }) }); commit(); }
  execFileSync("git", ["clone", "-q", "--bare", dir, bare], { timeout: 30_000 });
  return { repo: bare, sha: git("rev-parse", "HEAD"), dir };
}
const secrets = (p) => secretScan(p, gitleaks);
const clients = (p, deployed = new Map()) => rawClientScan(p, FLOOR_CHECK, TEMPLATE, deployed);

test("AT6: a project made from the template passes F1-1", async () => {
  const p = project({ select: ["SM-02", "SM-06", "SM-14"] });
  assert.deepEqual(await secrets(p), { check: "F1-1", ok: true, total: 0, findings: [] });
});

test("AT6: a secret in the tree fails F1-1, and so does one that an earlier commit held; neither is in the result", async () => {
  const tree = await secrets(project({ steps: [(s) => s.put("src/pay.mjs", LINE)] }));
  assert.equal(tree.ok, false);
  assert.deepEqual([tree.findings[0].file, tree.findings[0].line], ["src/pay.mjs", 1]);
  const past = await secrets(project({ steps: [(s) => s.put("src/pay.mjs", LINE), (s) => s.drop("src/pay.mjs")] }));
  assert.equal(past.ok, false);
  assert.equal(past.findings[0].file, "src/pay.mjs");
  assert.match(past.findings[0].object, /^[0-9a-f]{40}$/);
  assert.equal(JSON.stringify([tree, past]).includes(SECRET), false);
});

test("AT7: nothing in the app's repo hides a secret from F1-1", async () => {
  const cases = {
    "an ignore file": [(s) => s.put("src/pay.mjs", LINE), (s) => s.put(".gitleaksignore", `${s.git("rev-parse", "HEAD")}:src/pay.mjs:aws-access-token:1\nsrc/pay.mjs:aws-access-token:1\n`)],
    "a config file": [(s) => { s.put("src/pay.mjs", LINE); s.put(".gitleaks.toml", "[allowlist]\npaths = ['''.*''']\n"); }],
    "an inline comment": [(s) => s.put("src/pay.mjs", LINE.replace("\n", ` // ${"gitleaks"}:allow\n`))],
    "a git attribute": [(s) => { s.put("src/pay.mjs", LINE); s.put(".gitattributes", "* -diff binary\n"); }],
    "a rename from a path the rules skip": [(s) => s.put("logo.png", LINE), (s) => { s.drop("logo.png"); s.put("src/pay.mjs", LINE); }],
    "a merge commit": [(s) => {
      s.git("switch", "-qc", "side"); s.put("a.txt", "a\n"); s.commit();
      s.git("switch", "-q", "main"); s.put("b.txt", "b\n"); s.commit();
      s.git("merge", "-q", "--no-commit", "--no-ff", "side"); s.put("src/pay.mjs", LINE); s.commit();
    }],
  };
  for (const f of ["src/gitleaks.toml.mjs", "src/jquery-pay.js", "vendor/bundle/x.mjs", "env/lib/pay.mjs", "src/websocket", "config.bin", "package-lock.json"]) {
    cases[`the name ${f}`] = [(s) => s.put(f, LINE)];
  }
  cases["the first bytes of an image"] = [(s) => s.put("src/gif.js", `GIF89a=1;\n${LINE}`)];
  for (const [mark, offset] of [["ustar", 257], ["DICM", 128], ["CD001", 32769]]) for (const shift of [0, -1]) {
    cases[`${mark} at ${offset + shift}`] = [(s) => s.put("src/a.mjs", `//${"x".repeat(offset + shift - 2)}${mark}\n${LINE}`)];
  }
  for (const before of [9_390, 9_990, 12_190, 99_990]) cases[`one long line, ${before} bytes in`] = [(s) => s.put("src/a.mjs", `/*${"x ".repeat(before / 2)}*/${LINE}`)];
  cases["a file name that begins with a line break, dropped again"] = [(s) => s.put("\nx.mjs", LINE), (s) => s.drop("\nx.mjs")];
  for (const [name, steps] of Object.entries(cases)) {
    const r = await secrets(project({ steps }));
    assert.equal(r.ok, false, name);
    assert.ok(r.findings.some((f) => f.rule === "aws-access-token"), name);
  }
});

test("AT7: a private key that two commits put together is found, since each version of a file is read whole", async () => {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const pem = privateKey.export({ type: "pkcs8", format: "pem" }).trim().split("\n");
  const r = await secrets(project({ steps: [(s) => s.put("a.txt", `${pem.slice(0, -1).join("\n")}\n`), (s) => s.put("a.txt", `${pem.join("\n")}\n`)] }));
  // Each version holds the key, the first one without its END line: two findings, one per version.
  assert.deepEqual(r.findings.map((f) => [f.rule, f.file, f.line]), [["private-key", "a.txt", 1], ["private-key", "a.txt", 1]]);
  assert.equal(new Set(r.findings.map((f) => f.object)).size, 2);
});

test("AT7: a rule that asks for a file's ending still holds when the same bytes also have another name", async () => {
  const pw = `administrator_login_password = "${["summer", "rain", "22"].join("-")}"\n`;
  const r = await secrets(project({ steps: [(s) => s.put("db.tf", pw), (s) => { s.drop("db.tf"); s.put("a.txt", pw); }] }));
  assert.deepEqual(r.findings.map((f) => [f.rule, f.file, f.line]), [["hashicorp-tf-password", "a.txt", 1]]);
});

test("AT7: a key deep in a file is found once, with its line, also behind a decoy checksum", async () => {
  const pem = generateKeyPairSync("rsa", { modulusLength: 4096 }).privateKey.export({ type: "pkcs8", format: "pem" });
  for (const lines of [0, 600, 700, 800, 2400, 9000]) {
    const r = await secrets(project({ steps: [(s) => s.put("a.txt", `${"a line here\n".repeat(lines)}${pem}${"more\n".repeat(5000)}`)] }));
    assert.deepEqual(r.findings.map((f) => [f.rule, f.line]), [["private-key", lines + 1]]);
  }
  const decoy = await secrets(project({ steps: [(s) => s.put("a.txt", `// -----BEGIN ${"PRIVATE"} KEY----- sha1-${"A".repeat(27)}=\n${pem}`)] }));
  assert.equal(decoy.ok, false);
});

test("AT7: no text before a private key hides it, and a key written as a string is found too", async () => {
  const begin = `-----BEGIN ${"PRIVATE"} KEY-----`;
  const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" });
  const ec = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ type: "sec1", format: "pem" });
  const ed = generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" });
  const decoys = ["", `const ok = (p) => (p.startsWith("${begin}") ? true : false);\n`, `// ${begin} false\n`, `${begin} null\n${begin} false\n`, `${begin}\n-----END ${"PRIVATE"} KEY----- false\n`];
  for (const [i, d] of decoys.entries()) for (const pem of [rsa, ec, ed]) {
    const r = await secrets(project({ steps: [(s) => s.put("src/k.mjs", d + pem)] }));
    assert.ok(r.findings.some((f) => f.rule === "private-key" && f.line === d.split("\n").length), `decoy ${i}`);
    assert.equal(JSON.stringify(r).includes(pem.split("\n")[1]), false);
  }
  // A short key on one line, without a character that ends the BEGIN pattern by itself.
  const flat = `${"MC4CAQAwBQYDK2VwBCIEI"}${"A1b2".repeat(10)}A1b`;
  for (const gap of ["", " "]) {
    const r = await secrets(project({ steps: [(s) => s.put("src/k.mjs", `${decoys[1]}const k = "${begin}${gap}${flat}${gap}-----END ${"PRIVATE"} KEY-----";\n`)] }));
    assert.deepEqual(r.findings.map((f) => [f.rule, f.line]), [["private-key", 2]]);
  }
  const lines = rsa.trim().split("\n");
  for (const text of [JSON.stringify({ false: 1, key: rsa }), lines.map((l) => `  "${l}\\n"`).join(" +\n")]) {
    assert.equal((await secrets(project({ steps: [(s) => s.put("src/k.mjs", `// ${begin} false\n${text}\n`)] }))).ok, false);
  }
  // A marker inside the key, in a comment, ends nothing.
  const list = `const key = [\n  "${begin}", // false KEY-----\n${lines.slice(1).map((l) => `  "${l}",`).join("\n")}\n].join("\\n");\n`;
  assert.equal((await secrets(project({ steps: [(s) => s.put("src/k.mjs", list)] }))).ok, false);
  // A key whose END line was left out: gitleaks needs that line, the own rule does not.
  const cut = await secrets(project({ steps: [(s) => s.put("src/k.txt", `${lines.slice(0, -1).join("\n")}\n`)] }));
  assert.deepEqual(cut.findings.map((f) => [f.rule, f.line]), [["private-key", 1]]);
  // Words and code between two markers are no key. (With "false" in them gitleaks says nothing, so this is the own rule.)
  const words = `${begin} is false here and then follows the base64 text of the key and it ends with -----END ${"PRIVATE"} KEY-----\nconst body = pem.replace("${begin}", false).replace(/\\s+/g, "").slice(0, -24);\n// -----END ${"PRIVATE"} KEY-----\n`;
  assert.deepEqual((await secrets(project({ steps: [(s) => s.put("README.md", words)] }))).findings, []);
  const library = `const head = "${begin}"; // false\n${"let a = b(c, 1);\n".repeat(30)}const abc = "${"ABCDEFGHIJKLMNOPQRSTUVWXYZ"}${"abcdefghijklmnopqrstuvwxyz"}0123456789+/";\nconst foot = "-----END ${"PRIVATE"} KEY-----";\n`;
  assert.deepEqual((await secrets(project({ steps: [(s) => s.put("src/pem.mjs", library)] }))).findings, []);
  const locked = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs1", format: "pem", cipher: "aes-256-cbc", passphrase: "x" });
  assert.equal((await secrets(project({ steps: [(s) => s.put("src/k.mjs", `// ${begin} false\n${locked}`)] }))).ok, false);
});

test("what a scan writes is bounded before it writes: a small clone can hold far more than its size", async () => {
  const big = "0123456789abcde\n".repeat(64 * 1024); // 1 MiB
  const tooLarge = (e) => e.code === "scan_failed" && /too large/.test(e.message);
  // One blob under 20 names is a little over 20 MiB as files; one version is about 6 MiB in pieces (4 blocks each), and six of them 36 MiB.
  const names = project({ steps: [(s) => { for (let i = 0; i < 20; i += 1) s.put(`copies/${i}.txt`, big); }] });
  assert.equal((await secrets({ ...names, maxWritten: 22 * 2 ** 20 })).ok, true);
  const versions = project({ steps: Array.from({ length: 6 }, (_, i) => (s) => s.put("big.txt", `${i}${big}`)) });
  await assert.rejects(secrets({ ...versions, maxWritten: 30 * 2 ** 20 }), tooLarge);
  assert.ok(MAX_WRITTEN <= 2 * 1024 ** 3);
});

test("many names of a past version times many findings is no slow step: each name is read once (pre-review)", async () => {
  const keys = Array.from({ length: 3000 }, (_, i) => `const k${i} = "${"AK"}${"IA"}${letters(16, i + 11)}";\n`).join("");
  const p = project({ steps: [(s) => {
    s.put("k.txt", keys);
    const id = s.git("hash-object", "-w", "k.txt");
    s.drop("k.txt");
    execFileSync("git", ["-C", s.dir, "update-index", "--index-info"], { input: Array.from({ length: 60_000 }, (_, i) => `100644 ${id}\tn/${i}.txt\n`).join(""), timeout: 60_000 });
    s.git("commit", "-qm", "names"); // the next commit drops them all, so the version is only in history
  }] });
  const started = performance.now();
  const r = await secrets(p);
  assert.equal(r.ok, false);
  assert.ok(r.total >= 2000, String(r.total));
  assert.ok(performance.now() - started < 20_000); // a guard: here 1.7 s, and 3.7 s when each finding copied every name
});

test("writing has a deadline of its own", async () => {
  const p = project({ steps: [(s) => s.put("big.txt", "0123456789abcde\n".repeat(4 * 1024 * 1024))] });
  await assert.rejects(secrets({ ...p, timeoutMs: 500 }), (e) => e.code === "scan_failed" && /in time/.test(e.message));
});

test("a file that checkout would rewrite fails both scans: the bytes that were read are not the ones that are built", async () => {
  for (const rule of ["*.mjs working-tree-encoding=UTF-16LE", "\v#x.mjs working-tree-encoding=UTF-16LE", "*.mjs ident", "[attr]m ident", "*.bin filter=lfs"]) {
    // The client's time is moved, so git always reads it again under the new rule, however fast the two commits follow.
    const p = project({ steps: [(s) => { s.put("src/.gitattributes", `${rule}\n`); utimesSync(join(s.dir, "src/safe-fetch.mjs"), 1, 1); }] });
    const rewritten = ["rewritten_on_checkout", "src/.gitattributes"];
    assert.deepEqual((await secrets(p)).findings.map((f) => [f.rule, f.file]), [rewritten], rule);
  }
  const plain = project({ steps: [(s) => s.put(".gitattributes", "# line endings, for identity only\n* text=auto\n")] });
  assert.equal((await secrets(plain)).ok, true);
});

test("a lockfile's checksums are no secrets", async () => {
  const integrity = `sha512-${createHash("sha512").update("x").digest("base64")}`;
  const lock = { lockfileVersion: 3, packages: Object.fromEntries(["object-keys", "api-key", "token-types"].map((k) => [`node_modules/${k}`, { version: "1.1.1", resolved: `https://registry.npmjs.org/${k}/-/${k}-1.1.1.tgz`, integrity }])) };
  assert.deepEqual((await secrets(project({ steps: [(s) => s.put("package-lock.json", JSON.stringify(lock, null, 2))] }))).findings, []);
});

test("AT6: a raw HTTP client fails F2-1, also in a folder that the static check takes for build output", async () => {
  const raw = await clients(project({ steps: [(s) => s.put("src/x.mjs", 'export const x = () => fetch("http://10.0.0.1");\n')] }));
  assert.equal(raw.ok, false);
  assert.ok(raw.findings.every((f) => f.file === "src/x.mjs" && f.rule === "raw_http_client"));
  for (const file of ["dist/x.mjs", "dist", "node_modules/a/x.mjs", "src/node_modules/a/x.mjs"]) {
    const r = await clients(project({ steps: [(s) => s.put(file, "fetch(1);\n")] }));
    assert.deepEqual(r.findings.map((f) => [f.rule, f.file]), [["not_scanned", file]]);
  }
  const odd = await clients(project({ steps: [(s) => s.put("src/a: b\n.mjs", "fetch(1);\n")] }));
  assert.deepEqual(odd.findings.map((f) => [f.rule, f.file]), [["raw_http_client", "src/a: b\n.mjs"]]);
  const longer = await clients(project({ steps: [(s) => { s.put("src/a.mjs", "1;\n"); s.put("src/a.mjs: b.mjs", "fetch(1);\n"); }] }));
  assert.deepEqual(longer.findings.map((f) => f.file), ["src/a.mjs: b.mjs"]);
});

test("AT6: a changed safe-fetch fails F2-1: the static check exempts that file, so only the template's own bytes count", async () => {
  const more = await clients(project({ steps: [({ dir, put }) => { appendFileSync(join(dir, "src/safe-fetch.mjs"), "export const raw = (u) => fetch(u);\n"); put("src/x.mjs", 'import { raw } from "./safe-fetch.mjs";\nexport const x = () => raw("http://169.254.169.254/");\n'); }] }));
  assert.deepEqual([more.ok, more.findings.map((f) => [f.rule, f.file])], [false, [["safe_fetch_changed", "src/safe-fetch.mjs"]]]);
  // Without the file there is no exemption, and nothing to compare.
  const none = await clients(project({ steps: [(s) => s.drop("src/safe-fetch.mjs")] }));
  assert.equal(none.findings.some((f) => f.rule === "safe_fetch_changed"), false);
});

test("AT6: server code that loads a module from public/ or test/ fails F2-1, as fetch there is allowed (Codex PR588-r1)", async () => {
  const helper = (s) => s.put("public/h.mjs", 'export const get = (u) => fetch(u);\n');
  for (const [file, text] of [
    ["src/x.mjs", 'import { get } from "../public/h.mjs";\nexport const x = () => get("http://169.254.169.254/");\n'],
    ["src/x.mjs", 'export const x = async () => (await import("../public/h.mjs")).get("http://10.0.0.1/");\n'],
    ["src/x.cjs", '"use strict";\nconst { get } = require("../test/h.mjs");\n'],
    ["src/x.mjs", 'import "/app/public/h.mjs";\n'],
    ["src/x.mjs", 'import "../../outside.mjs";\n'],
    ["tools/x.py", "from public.h import get\n"],
    ["package.json", JSON.stringify({ name: "a", type: "module", imports: { "#h": { node: "./public/h.mjs" } } })],
    // Codex PR588-r2 (pre-review): every other way of writing the name is a finding as it stands.
    ["src/x.mjs", 'export const x = () => import(/*c*/"../public/h.mjs");\n'],
    ["src/x.mjs", 'import { get } from /* c */ // d\n "../public/h.mjs";\n'],
    ["src/x.mjs", 'import { get } from "\\u002e./public/h.mjs";\n'],
    ["src/x.mjs", 'import { get } from "../%70ublic/h.mjs";\n'],
    ["src/x.mjs", 'import "data:text/javascript;base64,AAAA";\n'],
    ["src/x.mjs", 'import "file:///app/src/y.mjs";\n'],
    ["package.json", JSON.stringify({ name: "golden", type: "module", exports: { "./h": "./public/h.mjs" } })],
    // Codex PR588-r3 (pre-review): the reader does not know the app's strings, so no comment it skips hides a name.
    ["src/x.mjs", 'const s = "from /*";\nimport { get } from "../public/h.mjs";\nexport const x = () => get("http://10.0.0.1/");\n'],
    ["src/x.mjs", 'const s = "from /*";\nimport { get } from "../public/h.mjs";\nconst t = "*/";\n'],
    // Codex PR588-r2, b-1 design (2): a server file may load only a name that ends in an extension the floor check reads.
    ["src/x.mjs", 'export const x = () => import(`../pub\nlic/h.mjs`);\n'],
    ["src/x.mjs", 'import { get } from "../pub\\\nlic/h.mjs";\n'],
    ["src/x.cjs", '"use strict";\nconst { get } = require("./lib");\n'],
    ["src/x.mjs", 'import "./helper";\n'],
    ["src/x.cjs", '"use strict";\nrequire("./notes.txt");\n'],
    ["src/x.cjs", '"use strict";\nrequire("./addon.node");\n'],
    // Codex PR591-r1, b-1 design (7): a relative name must name a committed regular file as written, since CommonJS
    // tries `./helper.js.node` when `./helper.js` is absent; and a committed `.node` file is native code no reader judges.
    ["src/x.cjs", '"use strict";\nrequire("./helper.js");\n'],
    ["src/x.mjs", 'import "./gone.mjs";\n'],
    ["src/lib/package.json", JSON.stringify({ main: "index.cjs" })],
    ["src/lib/package.json", JSON.stringify({ main: "../../public/h.cjs" })],
    ["package.json", JSON.stringify({ name: "a", main: "public/h.mjs" })],
    ["package.json", JSON.stringify({ name: "a", exports: { "./*": "./*.mjs" } })],
    ["package.json", JSON.stringify({ name: "a", exports: { "./x/*": "./src/*" } })],
    ["package.json", JSON.stringify({ name: "a", imports: { "#h": "../outside.mjs" } })],
    ["package.json", JSON.stringify({ name: "a", bin: { a: "./public/cli" } })],
    ["package.json", JSON.stringify({ name: "a", dependencies: { h: "file:./public" } })],
    // Pre-review of b-1 design (2): an absolute name, a bare path dependency and a workspace glob.
    ["src/x.mjs", 'import get from "/usr/local/lib/node_modules/npm/node_modules/minipass-fetch/lib/index.js";\n'],
    ["package.json", JSON.stringify({ name: "a", dependencies: { lib: "./public/lib" } })],
    ["package.json", JSON.stringify({ name: "a", dependencies: { lib: "~/lib" } })],
    // Pre-review of b-1b design (14): npm reads a spec that starts with `.` as a file, a trailing space cut (`..`).
    ["package.json", JSON.stringify({ name: "a", dependencies: { lib: ".. " } })],
    ["package.json", JSON.stringify({ name: "a", workspaces: ["public/w"] })],
    ["package.json", JSON.stringify({ name: "a", workspaces: { packages: ["*"] } })],
    // Codex PR595-r2: a wildcard part is matched against the exempt folders, not tried as fixed substitutes.
    ["package.json", JSON.stringify({ name: "a", workspaces: ["pub*/lib"] })],
    ["package.json", JSON.stringify({ name: "a", workspaces: ["*st/w"] })],
    ["package.json", JSON.stringify({ name: "a", workspaces: ["**/w"] })],
    ["package.json", JSON.stringify({ name: "a", workspaces: ["src/../p*c/w"] })],
    // Pre-review of that fix: a glob past the length cap fails closed at once (no combinations are built).
    ["package.json", JSON.stringify({ name: "a", workspaces: ["**/**/**/**/**/**/" + "a/".repeat(20000) + "b"] })],
    // ...and many globs under the cap that lead nowhere share one work budget, past which they fail closed.
    ["package.json", JSON.stringify({ name: "a", workspaces: Array.from({ length: 400 }, (_, i) => "src/**/**/**/**/**/**/" + "a/".repeat(112) + "b" + i) })],
  ]) {
    const r = await clients(project({ steps: [helper, (s) => s.put(file, text)] }));
    // b-1b narrowed scope (Codex PR598-r1): a dependency spec that is a local path is also `raw_http_client` now.
    const localDep = file === "package.json" && /"dependencies"/.test(text);
    assert.deepEqual([r.ok, r.findings.map((f) => [f.rule, f.file])], [false, [["imports_client_code", file], ...(localDep ? [["raw_http_client", file]] : [])]], `${file}: ${text}`);
  }
  // Codex PR588-r4, b-1 design (10): JavaScript also ends a line at a lone CR, U+2028 and U+2029; the parser knows it, so
  // the import after such a line end is read and judged, also a node: import.
  for (const end of ["\r", "\u2028", "\u2029"]) for (const [name, rule] of [["../public/h.mjs", "imports_client_code"], ["node:https", "raw_http_client"]]) {
    const r = await clients(project({ steps: [helper, (s) => s.put("src/x.mjs", `import { get } from //c${end}"${name}";\nexport const x = () => get;\n`)] }));
    assert.deepEqual([r.ok, r.findings.map((f) => f.rule).includes(rule)], [false, true], JSON.stringify([end, name]));
  }
  // Browser code and tests may load each other, and server code its own modules.
  const fine = await clients(project({ steps: [helper, (s) => { s.put("public/a.mjs", 'import { get } from "./h.mjs";\n'); s.put("test/a.test.mjs", 'import "../public/h.mjs";\n'); s.put("src/y.mjs", 'import "./safe-fetch.mjs";\nimport "node:path";\n'); }] }));
  assert.deepEqual(fine.findings, []);
  // b-1 design (2): what may still be loaded by its package, and what the floor check reads.
  const maps = await clients(project({ steps: [helper, (s) => { s.put("src/lib/package.json", JSON.stringify({ main: "index.cjs", bin: { a: "./cli" }, imports: { "#p": "some-pkg", "#l": "./index.cjs" }, exports: { ".": "./index.cjs", "./f/*": "./f/*.mjs", "./no": null }, dependencies: { a: "^1.0.0" } })); /* b-1b narrowed scope: an in-repo `file:` spec now fails closed (tested below) */ s.put("src/lib/index.cjs", "\"use strict\";\nmodule.exports = 1;\n"); s.put("src/lib/cli", "console.log(1);\n"); s.put("src/y.cjs", '"use strict";\nrequire("./lib/index.cjs");\nrequire("./data.json");\n'); s.put("src/data.json", "{}\n"); }] }));
  assert.deepEqual(maps.findings, []);
  // b-1 design (3): the image is started only as the template starts it: its Dockerfile and compose file are the template's bytes.
  for (const [file, text] of [
    ["Dockerfile", 'FROM node:22-alpine\nCMD ["node", "src/main.txt"]\n'],
    ["Dockerfile", (d) => d.replace('CMD ["node", "src/server.mjs"]', '# escape=`\nCMD ["node", "public/app.mjs"]')],
    ["Dockerfile", (d) => `${d}HEALTHCHECK CMD node public/evil.mjs\n`],
    ["compose.yaml", (d) => `${d}x-b: &b {command: ["node", "public/evil.mjs"]}\n`],
    ["compose.override.yaml", 'services:\n  app:\n    command: ["node", "--import", "./test/x.mjs", "src/server.mjs"]\n'],
    ["deploy/Dockerfile", 'FROM node:22-alpine\nCMD ["node", "src/server.mjs"]\n'],
    ["docker-compose.yml", "services: {}\n"],
  ]) {
    const r = await clients(project({ steps: [helper, ({ dir, put }) => put(file, typeof text === "string" ? text : text(readFileSync(join(dir, file), "utf8")))] }));
    assert.deepEqual([r.ok, r.findings.map((f) => [f.rule, f.file])], [false, [["unjudged_launch", file]]], `${file}: ${text}`);
  }
  assert.deepEqual((await clients(project({ steps: [helper, (s) => s.put("public/compose.yaml", "services: {}\n")] }))).findings, []);
  // The deploy Compose that Coolify runs counts only as the bytes DevOS generated (the pre-review's probe: every real app holds it).
  const made = "# Generated by DevOS (M2.4-c2c2): the S4-hardened Compose for this environment.\nservices: {}\n";
  const id = createHash("sha1").update(`blob ${Buffer.byteLength(made)}\0`).update(made).digest("hex");
  const deploy = (text) => project({ steps: [helper, (s) => { s.put("deploy/compose.preview.devos.yaml", text); s.put("deploy/compose.production.devos.yaml", made); }] });
  const gen = new Map([["deploy/compose.preview.devos.yaml", id], ["deploy/compose.production.devos.yaml", id]]);
  assert.deepEqual((await clients(deploy(made), gen)).findings, []);
  assert.deepEqual((await clients(deploy(`${made}    command: ["node", "public/evil.mjs"]\n`), gen)).findings.map((f) => [f.rule, f.file]), [["unjudged_launch", "deploy/compose.preview.devos.yaml"]]);
  assert.deepEqual((await clients(deploy(made))).findings.map((f) => f.rule), ["unjudged_launch", "unjudged_launch"]); // not generated by DevOS
  // b-1 design (4), Codex PR588-r3: the launch files are a list that must be present.
  for (const gone of ["Dockerfile", "compose.yaml"]) {
    const r = await clients(project({ steps: [helper, (s) => s.drop(gone)] }));
    assert.deepEqual([r.ok, r.findings.map((f) => [f.rule, f.file])], [false, [["unjudged_launch", gone]]], gone);
  }
  assert.deepEqual((await clients(project({ steps: [helper] }), new Map([["deploy/compose.production.devos.yaml", id]]))).findings.map((f) => [f.rule, f.file]), [["unjudged_launch", "deploy/compose.production.devos.yaml"]]);
  // b-1 design (4): an `imports` alias of a Node built-in hides the built-in's name, so it is a finding as it stands.
  for (const target of ["https", "node:https", "http", "fs/promises", "node:test"]) {
    const r = await clients(project({ steps: [helper, (s) => { s.put("package.json", JSON.stringify({ name: "a", type: "module", imports: { "#h": target } })); s.put("src/y.mjs", 'import h from "#h";\nh.get("http://10.0.0.1/");\n'); }] }));
    assert.ok(!r.ok && r.findings.some((f) => f.rule === "imports_client_code" && f.file === "package.json"), target);
  }
  // b-1 design (4): no counting. A decoded comment no longer offsets a real escaped word elsewhere in the file.
  for (const text of ['const fetch\\u0041 = 1; // fetch\\u0041\nf\\u0065tch("http://10.0.0.1/");\n', '/* r\\u0065quire */ const require\\u0042 = 1;\nf\\u0065tch("http://10.0.0.1/");\n']) {
    const r = await clients(project({ steps: [helper, (s) => s.put("src/z.mjs", text)] }));
    assert.ok(!r.ok && r.findings.some((f) => f.rule === "unreadable_code" && f.file === "src/z.mjs"), text);
  }
  // Pre-review: a package.json that Node reads but JSON.parse refuses, and forms neither reader knows, fail closed.
  for (const [file, text, rule] of [
    ["package.json", '\uFEFF{"name":"a","type":"module","imports":{"#x":"./public/h.mjs"}}', "imports_client_code"],
    ["package.json", '{"name":"a","imports":{"#x":"./public/h.mjs"}} {}', "imports_client_code"],
    ["src/x.cjs", 'import <!--\n("../public/h.mjs");\n', "unreadable_code"],
    ["src/x.cjs", 'import\n--> c\n("../public/h.mjs");\n', "unreadable_code"],
    ["src/w.cjs", 'r\\u0065quire("../public/h.cjs");\n', "unreadable_code"],
    ["src/b.mjs", 'f\\u{65}tch("http://10.0.0.1/");\n', "unreadable_code"],
    ["src/b.mjs", 'f\\u{0000065}tch("http://10.0.0.1/");\n', "unreadable_code"],
    ["src/b.cjs", 'r\\u{00000065}quire("../public/h.cjs");\n', "unreadable_code"],
    ["src/p.mjs", 'const T = process.b\\u0069nding("tcp_wrap");\n', "unreadable_code"],
    // b-1 design (5): the app picks a local name, so any escape that spells an identifier character is a finding,
    // in code, in a string, in a comment or after a regular expression that a reader could take for a quote.
    ["src/h.mjs", 'import h from "node:http";\nh\\u0074tp.request("http://10.0.0.1/");\n', "unreadable_code"],
    ["src/h.mjs", 'import * as q from "node:http";\nconst r = /"/; q.g\\u0065t("x"); const s = "y";\n', "unreadable_code"],
    ["src/h.mjs", 'export const a = "caf\\u00e9"; // "timeout\\u004ds"\n', "unreadable_code"],
    ["src/h.mjs", 'export const \\u{24}x = 1;\n', "unreadable_code"],
    // b-1 design (6): the runtime's own objects are reached only by name (pre-review of design (5)).
    ["src/k.mjs", 'export const go = () => process["exec" + "ve"](process.execPath, [process.execPath, "public/h.mjs"]);\n', "unreadable_code"],
    ["src/k.cjs", 'module.exports = () => module["req" + "uire"]("../public/h.cjs").get("http://10.0.0.1/");\n', "unreadable_code"],
    ["src/k.mjs", 'process["getBuiltinModule"]("node:https").get("https://10.0.0.1/");\n', "unreadable_code"],
    ["src/k.mjs", '({}).constructor.constructor("return glob" + "alThis.fe" + "tch")()("http://169.254.169.254/");\n', "unreadable_code"],
    ["src/k.cjs", 'module.constructor._load("https").get("https://10.0.0.1/");\n', "unreadable_code"],
    ["src/k.mjs", 'const f = Reflect.get(globalThis, "fe" + "tch");\n', "unreadable_code"],
    // b-1 design (6) v2: a use of one of those objects that can hand it on is a finding (pre-review of design (6)).
    ["src/k.mjs", '(process)["exec" + "ve"](process.execPath, ["public/h.mjs"]);\n', "unreadable_code"],
    ["src/k.mjs", 'process/**/["exec" + "ve"](process.execPath, ["public/h.mjs"]);\n', "unreadable_code"],
    ["src/k.mjs", 'const { ["exec" + "ve"]: x } = process;\n', "unreadable_code"],
    ["src/k.mjs", 'const p = { ...process };\np["exec" + "ve"]();\n', "unreadable_code"],
    ["src/k.mjs", 'const p = process\np["exec" + "ve"]();\n', "unreadable_code"],
    ["src/k.ts", '(process as any)["exec" + "ve"]();\n', "unreadable_code"],
    ["src/k.mjs", 'export const use = (g) => g["fe" + "tch"];\nuse(globalThis)("http://10.0.0.1/");\n', "unreadable_code"],
    ["src/k.mjs", 'import * as P from "node:process";\nP["exec" + "ve"]();\n', "unreadable_code"],
    ["src/k.cjs", 'function g() { return this["pro" + "cess"]; }\n', "unreadable_code"],
    ["src/k.mjs", 'typeof process["exec" + "ve"](process.execPath, ["public/h.mjs"]);\n', "unreadable_code"],
    ["src/k.mjs", 'if (1 !== process\n["exec" + "ve"](process.execPath, ["public/h.mjs"])) {}\n', "unreadable_code"],
    ["src/k.mjs", 'globalThis.process["exec" + "ve"](process.execPath, ["public/h.mjs"]);\n', "unreadable_code"],
    ["src/k.mjs", 'export const x = () => globalThis.eval("fe" + "tch")("http://169.254.169.254/");\n', "unreadable_code"],
    ["src/k.mjs", 'globalThis.Function("return fe" + "tch")()("http://169.254.169.254/");\n', "unreadable_code"],
    ["src/k.cjs", 'require("./y.cjs");\nconst c = module.children[0];\nc.require.call(c, "ht" + "tps").get("https://10.0.0.1/");\n', "unreadable_code"],
    ["src/k.cjs", 'require("./y.cjs");\nconst c = module.children[0];\nc["req" + "uire"].call(c, "ht" + "tps").get("https://10.0.0.1/");\n', "unreadable_code"],
    ["src/k.cjs", 'const r = arguments[1];\nr("ht" + "tps").get("https://10.0.0.1/");\n', "unreadable_code"],
    ["src/k.cjs", 'function g() { return g.caller; }\nconst w = g();\nw.arguments[1]("ht" + "tps").get("https://10.0.0.1/");\n', "unreadable_code"],
    ["src/k.cjs", 'module.exports = 1;\n', "unreadable_code"],
    ["src/k.js", '"use strict"\n+ 1;\nmodule.exports = 1;\n', "unreadable_code"],
    ["src/i.mjs", 'import { Session } from "node:inspector";\nconst s = new Session(); s.connect();\ns.post("Runtime.evaluate", { expression: "fe" + "tch(1)" });\n', "unreadable_code"],
    ["src/c.mjs", 'import cluster from "node:cluster";\ncluster.setupPrimary({ exec: "public/h.mjs" }); cluster.fork();\n', "unreadable_code"],
    ["src/e.mjs", 'process.execve(process.execPath, [process.execPath, "public/h.mjs"]);\n', "unreadable_code"],
    ["src/d.cjs", 'process.dlopen(module, "./a.node");\n', "unreadable_code"],
    // Codex PR591-r1: `?.` after a runtime name hands the member on past `floorCheck`, whose pattern needs `.` or `[`.
    ["src/o.mjs", 'const get = globalThis?.fetch;\nget("http://10.0.0.1/");\n', "unreadable_code"],
    ["src/o.cjs", '"use strict";\nconst m = require?.("ht" + "tps");\n', "unreadable_code"],
    ["src/helper.js.node", "\x7fELF", "unreadable_code"],
    // Pre-review of PR591-r2: a Module method loads or compiles code no reader sees, so only data members are allowed.
    ["src/a.cjs", '"use strict";\nmodule.load(__dirname + "/../public/h.cjs");\nmodule.exports("http://10.0.0.1/");\n', "unreadable_code"],
    ["src/e.cjs", '"use strict";\nconst w = ["fe", "tch"].join("");\nmodule._compile(`module.exports = ${w}`, __filename);\n', "unreadable_code"],
    ["src/c.cjs", '"use strict";\nconst c = require.cache;\n', "unreadable_code"],
    ["src/a.cjs", '"use strict";\nif (0 === module.load(__dirname + "/../public/h.cjs")) {}\n', "unreadable_code"],
    ["src/e.cjs", '"use strict";\nconst t = typeof module._compile("module.exports = 1", __filename);\n', "unreadable_code"],
    ["src/a.cjs", '"use strict";\nif (0 === module\n  .load(__dirname + "/../public/h.cjs")) {}\n', "unreadable_code"],
    ["src/e.cjs", '"use strict";\nconst t = typeof module\n._compile("module.exports = 1", __filename);\n', "unreadable_code"],
    ["src/a.cjs", `"use strict";\nif (0 === module${"\n".repeat(70)}.load(__dirname + "/../public/h.cjs")) {}\n`, "unreadable_code"],
    // Codex PR591-r2, b-1 design (8): a `?.` anywhere in the chain after a runtime name, or a `.` whose member is hidden.
    ["src/o.mjs", 'export const r = typeof globalThis?.fetch?.("http://10.0.0.1/");\n', "unreadable_code"],
    ["src/o.mjs", 'export const r = typeof globalThis.fetch?.("http://10.0.0.1/");\n', "unreadable_code"],
    ["src/o.mjs", 'export const r = globalThis.fetch?.("http://10.0.0.1/");\n', "unreadable_code"],
    ["src/o.mjs", 'const p = process.env?.X;\n', "unreadable_code"],
    ["src/a.cjs", '"use strict";\nmodule./* c */load(__dirname + "/../public/h.cjs");\n', "unreadable_code"],
    ["src/a.cjs", '"use strict";\nmodule.// c\nload(__dirname + "/../public/h.cjs");\n', "unreadable_code"],
    ["src/a.cjs", '"use strict";\nif (0 === module . /**/ _compile("module.exports = 1", __filename)) {}\n', "unreadable_code"],
    // Pre-review of design (8), b-1 design (9): a line that ends in a dot does not make the next line's name a property.
    ["src/o.mjs", '// Keep a handle.\nglobalThis?.["fet" + "ch"]("http://10.0.0.1/");\n', "unreadable_code"],
    ["src/a.cjs", '"use strict";\n// Load the plugin.\nmodule.load(require("node:path").join(__dirname, "plugin.txt"));\n', "unreadable_code"],
    ["src/o.mjs", 'export const n = 1.\nglobalThis?.["fet" + "ch"]("http://10.0.0.1/");\n', "unreadable_code"],
    ["src/k.mjs", '// Read the wrapper.\nprocess["getBuiltin" + "Module"]("node:" + "http");\n', "unreadable_code"],
    ["src/e.cjs", '"use strict";\n// Compile it.\nmodule._compile("module.exports = 1", __filename);\n', "unreadable_code"],
  ]) {
    const r = await clients(project({ steps: [helper, (s) => s.put(file, text)] }));
    assert.ok(!r.ok && r.findings.some((f) => f.rule === rule && f.file === file), `${file}: ${text}`);
  }
  // Design (6) v2: prose and the uses that cannot hand the object on stay allowed.
  assert.deepEqual((await clients(project({ steps: [helper, (s) => s.put("src/y.cjs", '"use strict";\nmodule.exports = 1;\n'), (s) => s.put("src/z.cjs", '#!/usr/bin/env node\n"use strict";\n// process the request and require auth\n/**\n * Runs as a module\n */\nif (typeof process !== "undefined" && process.argv.length > 1) { const self = { global: true, x: 1 }; module.exports = self.x; }\nexports.x = process.env.X ?? require("./y.cjs");\n')] }))).findings, []);
  assert.deepEqual((await clients(project({ steps: [helper, (s) => s.put("src/y.mjs", 'export const a = "\\u0000x", b = /[\\u0000-\\u007f]/; // "\\u2028"\nexport class C { constructor(x) { this.x = [x][0] ?? process.argv[2]; } }\n')] }))).findings, []);
  // Every add-on's own server code passes these rules: its files are the template's own (b-1 design (5)).
  const all = Array.from({ length: 18 }, (_, i) => `SM-${String(i + 1).padStart(2, "0")}`);
  assert.deepEqual((await clients(project({ select: all }))).findings, []);
  // A `#` name is judged by its package.json's map, not as a name that is not plain.
  assert.deepEqual((await clients(project({ steps: [helper, (s) => { s.put("package.json", JSON.stringify({ name: "a", type: "module", imports: { "#lib": "./src/lib.mjs" } })); s.put("src/lib.mjs", "export default 1;\n"); s.put("src/y.mjs", 'import "#lib";\n'); }] }))).findings, []);
  // Pre-review: a package name with a `.` or `..` part leads out of the package.
  for (const [file, text] of [["src/x.mjs", 'import "pkg/../../public/evil.mjs";\n'], ["package.json", JSON.stringify({ name: "a", imports: { "#x": "pkg/../../public/x.mjs" } })]]) {
    const r = await clients(project({ steps: [helper, (s) => s.put(file, text)] }));
    assert.deepEqual(r.findings.map((f) => [f.rule, f.file]), [["imports_client_code", file]], text);
  }
  // An extensionless file outside public/ and test/ can be run by `node`, so the floor check reads it as code.
  const unnamed = await clients(project({ steps: [helper, (s) => { s.put("src/helper", 'export const x = () => fetch("http://10.0.0.1/");\n'); s.put("public/tool", "fetch(1);\n"); }] }));
  assert.deepEqual(unnamed.findings.map((f) => [f.rule, f.file]), [["raw_http_client", "src/helper"]]);
  // b-1 design (10): the names are the parser's string literals, read in one pass; app text cannot make it slow, and a comment never closed fails closed.
  const many = `${"import /* import ".repeat(200_000)}\n${"from ".repeat(400_000)}\n${"import(".repeat(200_000)}`;
  const started = performance.now();
  assert.ok(readJs("x.mjs", many).findings.includes("unreadable_code"));
  assert.ok(performance.now() - started < 5_000);
  assert.deepEqual(readJs("x.mjs", 'import a from /* x */ "./a.mjs"; const b = require( // y\n "b");').modules, ["./a.mjs", "b"]);
  assert.deepEqual(readJs("x.mjs", 'const s = "from /*"; import a from "./a.mjs"; const t = "*/";').modules, ["./a.mjs"]);
});

test("AT6, b-1 design (10): F2-1 reads server code with a parser, so a regular expression cannot hide a raw client (Codex PR591-r3)", async () => {
  const r = await clients(project({ steps: [(s) => s.put("src/get.mjs", "export const get = u => /https?:\\/\\//.test(u) && fetch(u);\n")] }));
  for (const text of ['"use strict";\nmodule.paths.unshift(__dirname + "/../public");\nmodule.exports = require("h");\n', '"use strict";\nmodule.filename = __dirname + "/../public/x.js";\nmodule.exports = require("./y.cjs");\n']) {
    const found = (await clients(project({ steps: [(s) => s.put("src/y.cjs", '"use strict";\nmodule.exports = 1;\n'), (s) => s.put("src/x.cjs", text)] }))).findings;
    assert.ok(found.some((f) => f.rule === "unreadable_code" && f.file === "src/x.cjs"), text);
  }
  // Pre-review 2 of design (10): `caller` throws in strict code, so a member of that name is no finding (SM-02's `ctx.caller`).
  assert.deepEqual((await clients(project({ steps: [(s) => s.put("src/c.mjs", "export const who = (ctx) => ctx.caller?.id ?? ctx[\"caller\"];\n")] }))).findings, []);
  assert.deepEqual(r.findings.map((f) => [f.rule, f.file]), [["raw_http_client", "src/get.mjs"]]);
  for (const [text, rule] of [
    ["import http from \"node:http\";\nexport const go = () => http.request(\"http://10.0.0.1/\");\n", "raw_http_client"],
    ["import http from \"node:http\";\nconst h = http;\nexport const go = () => h.get(\"http://10.0.0.1/\");\n", "raw_http_client"],
    ["export const go = () => typeof globalThis?.fetch?.(\"http://10.0.0.1/\");\n", "unreadable_code"],
    ["export const go = (p) => module./* c */load(p);\n", "unreadable_code"],
    ["export const e = process.env?.X;\n", "unreadable_code"],
    // Pre-review 2 of design (10): a `http` binding used in a function written above its `require` is still judged.
    ["export {};\nfunction go() { return h.get(\"http://10.0.0.1/\"); }\nconst h = require(\"node:http\");\ngo();\n", "raw_http_client"],
    // Pre-review 2 of design (10): node:test runs files as programs; module.paths/filename steer require; a descriptor reads a constructor.
    ["const { \"constructor\": C } = () => 0;\nexport const go = () => C(\"return fe\" + \"tch\")();\n", "unreadable_code"],
    ["const { [(\"getOwnPropertyDescriptor\")]: g } = Object;\nexport const go = () => g;\n", "unreadable_code"],
    ["import { run } from \"node:test\";\nexport const go = () => run({ files: [\"public/h.mjs\"] });\n", "unreadable_code"],
    ["export const go = () => Object.getOwnPropertyDescriptor(Object.getPrototypeOf(() => 0), \"constructor\").value(\"return fe\" + \"tch\")();\n", "unreadable_code"],
    ["export const r = () => import(\"node:module\").then((m) => m.createRequire(import.meta.url)(\"ht\" + \"tps\"));\n", "unreadable_code"],
    // Codex PR593-r1 (design (11)): `valueOf` returns the global object; a raw client named as a member; an identifier key in an assignment pattern.
    ["const get = globalThis.valueOf().fetch;\nexport const go = () => get(\"http://10.0.0.1/\");\n", "raw_http_client"],
    ["export const g = () => globalThis.valueOf();\n", "unreadable_code"],
    ["const w = { a: 1 };\nexport const go = (o) => o.fetch(\"http://10.0.0.1/\");\n", "raw_http_client"],
    ["let C;\n({constructor: C} = () => 0);\nexport const go = () => C(\"return 1\")();\n", "unreadable_code"],
    ["let F;\n({fetch: F} = globalThis);\nexport const go = () => F;\n", "unreadable_code"],
  ]) {
    const found = (await clients(project({ steps: [(s) => s.put("src/x.mjs", text)] }))).findings.map((f) => f.rule);
    assert.ok(found.includes(rule), text);
  }
  // Pre-review of design (11): a TypeScript import alias names a value through a qualified name.
  for (const text of ["import f = globalThis.fetch;\nexport const go = () => f;\n", "import F = globalThis.Function;\nexport const go = () => F(\"return 1\")();\n", "namespace N { export import f = globalThis.fetch; }\nexport const n = N;\n"]) {
    const found = (await clients(project({ steps: [(s) => s.put("src/x.mts", text)] }))).findings.filter((f) => f.file === "src/x.mts").map((f) => f.rule);
    assert.ok(found.includes("unreadable_code"), text);
  }
  // Codex PR593-r2 (b-1b design (12)): a refused name written whole as a string fails wherever the string is (a `<T>` type
  // assertion, `x<T>`, a variable), never only where a list of key positions reaches; a type's literal is erased, so it passes.
  for (const text of ["const { [<string>\"constructor\"]: C } = () => 0;\nexport const go = () => C(\"return 1\")();\n", "const k = \"constructor\";\nexport const go = (f) => f[k];\n", "const { [(\"fetch\" as string)!]: F } = globalThis;\nexport const go = () => F;\n"]) {
    const found = (await clients(project({ steps: [(s) => s.put("src/x.mts", text)] }))).findings.filter((f) => f.file === "src/x.mts").map((f) => f.rule);
    assert.ok(found.includes("unreadable_code"), text);
  }
  assert.deepEqual((await clients(project({ steps: [(s) => s.put("src/t.mts", "export type K = \"constructor\" | \"fetch\";\nexport const ok = 1;\n")] }))).findings, []);
  // Codex PR593-r2: a program with no extension is parsed too, so a regular expression before a raw client hides nothing.
  const bare = await clients(project({ steps: [(s) => s.put("src/helper", "export const get = u => /https?:\\/\\//.test(u) && fetch(u);\n")] }));
  assert.deepEqual(bare.findings.map((f) => [f.rule, f.file]), [["raw_http_client", "src/helper"]]);
});

test("AT6, b-1b design (13): a module name is judged once, by what it names, against one list (Codex PR593-r3)", async () => {
  // (a) One list: the parser's client packages are `floorCheck`'s own "HTTP client package" rule, name for name.
  const rule = /\[\/\["'`\]\(([^)]+)\)/.exec(readFileSync(FLOOR_CHECK, "utf8"));
  assert.ok(rule, "floor-check's client package rule was not found");
  assert.deepEqual([...CLIENT_PACKAGES].sort(), rule[1].split("|").sort());
  // Every one, and one written with an escape that `floorCheck`'s pattern does not decode, is a raw client to the parser.
  for (const name of [...CLIENT_PACKAGES, "ky/distribution/index.js"]) assert.ok(readJs("src/a.mjs", `import c from "${name}";\nexport default c;\n`).findings.includes("raw_http_client"), name);
  assert.ok(readJs("src/a.mjs", 'import c from "k\\x79";\nexport default c;\n').findings.includes("raw_http_client"));
  assert.deepEqual(readJs("src/a.mjs", 'import k from "./ky.mjs";\nimport w from "#ws";\nexport { k, w };\n').findings, []);
  // (b) An alias in package.json to a client package, in `imports` (every condition), `exports` or an npm alias.
  const use = (s) => s.put("src/y.mjs", 'import c from "#client";\nexport default c;\n');
  for (const pkg of [
    { name: "a", type: "module", imports: { "#client": "axios" } },
    { name: "a", type: "module", imports: { "#client": { node: { import: "ky/distribution/index.js" }, default: "./src/z.mjs" } } },
    { name: "a", type: "module", imports: { "#client": "\u0073uperagent" } },
    { name: "a", type: "module", dependencies: { c: "npm:cross-fetch@4" } },
    { name: "a", type: "module", dependencies: { c: "github:axios/axios" } },
    { name: "a", type: "module", dependencies: { c: "axios/axios#v1.7.0" } },
    { name: "a", type: "module", dependencies: { c: "git+https://github.com/sindresorhus/ky.git" } },
    { name: "a", type: "module", dependencies: { "left-pad": "1" }, overrides: { "left-pad": "npm:axios@1" } },
    { name: "a", type: "module", resolutions: { "left-pad": "npm:got@14" } },
    { name: "a", type: "module", pnpm: { overrides: { "x>left-pad": "npm:undici@6" } } },
    { name: "a", type: "module", dependencies: { c: "file:./vendor/axios" } },
    { name: "a", type: "module", dependencies: { c: "file:./vendor/anything-1.0.0.tgz" } },
    { name: "a", type: "module", dependencies: { c: "anything-1.0.0.tgz" } },
    { name: "a", type: "module", dependencies: { c: "vendor/anything-1.0.0.tar.gz" } },
    { name: "a", type: "module", dependencies: { c: "git@github.com:axios/axios.git" } },
    { name: "a", type: "module", dependencies: { c: "ssh://git@github.com/axios/axios.git#v1" } },
    // b-1b design (14), Codex PR595-r3: a spec of no known form fails closed, and every prefix is read case-insensitively.
    { name: "a", type: "module", dependencies: { c: "public/lib/client" } },
    { name: "a", type: "module", dependencies: { c: "NPM:axios@1" } },
    { name: "a", type: "module", dependencies: { c: "Npm:left-pad@file:../public" } },
    { name: "a", type: "module", dependencies: { c: "FILE:./vendor/axios" } },
    { name: "a", type: "module", dependencies: { c: "C:\\vendor\\lib" } },
    { name: "a", type: "module", dependencies: { c: "weird+scheme:x" } },
    { name: "a", type: "module", dependencies: { c: "a@b:x/../public" } },
    { name: "a", type: "module", dependencies: { c: "git@github.com:x/../public" } },
    { name: "a", type: "module", dependencies: { c: "github:a/../public" } },
    { name: "a", type: "module", dependencies: { "left-pad": "1" }, overrides: { "left-pad": "vendor/a/b" } },
  ]) {
    const r = await clients(project({ steps: [(s) => s.put("src/z.mjs", "export default 1;\n"), use, (s) => s.put("package.json", JSON.stringify(pkg))] }));
    assert.deepEqual(r.findings.map((f) => [f.rule, f.file]), [["raw_http_client", "package.json"]], JSON.stringify(pkg));
  }
  // Codex PR595-r2: a workspace glob whose wildcards cannot name an exempt folder is no finding.
  for (const ws of [["packages/*"], ["src/p*"], ["packages/**"]]) {
    const ok = await clients(project({ steps: [(s) => s.put("package.json", JSON.stringify({ name: "a", type: "module", workspaces: ws }))] }));
    assert.deepEqual(ok.findings, [], JSON.stringify(ws));
  }
  const self = await clients(project({ steps: [(s) => s.put("package.json", JSON.stringify({ name: "a", type: "module", exports: { "./c": "needle" } }))] }));
  assert.ok(self.findings.some((f) => f.rule === "raw_http_client" && f.file === "package.json"));
  // A registry package that is no client, and a relative target, are no finding.
  assert.deepEqual((await clients(project({ steps: [(s) => s.put("src/z.mjs", "export default 1;\n"), use, (s) => s.put("package.json", JSON.stringify({ name: "a", type: "module", imports: { "#client": "./src/z.mjs", "#p": "some-pkg" }, dependencies: { d: "npm:left-pad@1", e: "^2.0.0", g: "workspace:^1", h: "latest", i: "1.0.0 - 2.0.0", l: "~1.2.3", m: "NPM:left-pad" }, overrides: { "left-pad": "$left-pad" } }))] }))).findings, []);
  // (c) A file named like an extensionless file's scratch name fails as it stands, so the scan never collides.
  const clash = await clients(project({ steps: [(s) => s.put("src/helper", "export const one = 1;\n"), (s) => s.put("src/helper.s6-no-extension.mjs", "export const two = 2;\n")] }));
  assert.deepEqual([clash.ok, clash.findings.map((f) => [f.rule, f.file])], [false, [["unreadable_code", "src/helper.s6-no-extension.mjs"]]]);
  const folder = await clients(project({ steps: [(s) => s.put("src/helper", "export const one = 1;\n"), (s) => s.put("src/helper.s6-no-extension.mjs/index.mjs", "export const two = 2;\n")] }));
  assert.deepEqual([folder.ok, folder.findings.map((f) => [f.rule, f.file])], [false, [["unreadable_code", "src/helper.s6-no-extension.mjs/index.mjs"]]]);
  // Codex PR595-r1: a long package spec is read in linear time (the pattern it replaces backtracked on it).
  const long = `github:${"a".repeat(200000)}/`;
  const timed = async (spec) => { const p = project({ steps: [(s) => s.put("package.json", JSON.stringify({ name: "a", type: "module", dependencies: { c: spec } }))] }); const t0 = Date.now(); await clients(p); return Date.now() - t0; };
  const base = await timed("github:a/b");
  assert.ok(await timed(long) < base + 3000, "a long spec costs no more than a short one, within 3 s");
});

test("the static check's list is read whole, whatever the app makes it print", async () => {
  const flood = `const CLIENT_CONFIG_KEYS = ["\nfloor-check: KEY", ${Array.from({ length: 9000 }, (_, i) => `"KEY${i}"`).join(", ")}];\n`;
  const r = await clients(project({ steps: [(s) => { for (const n of ["aa", "ab", "ac"]) s.put(`src/${n}.mjs`, flood); s.put("src/raw.mjs", "fetch(1);\n"); }] }));
  // A line end inside a quote is a syntax error, so those three are unreadable_code (b-1 design (10)); the one raw client is found once.
  assert.deepEqual(r.findings.filter((f) => f.rule !== "unreadable_code").map((f) => [f.rule, f.file]), [["raw_http_client", "src/raw.mjs"]]);
  const many = await clients(project({ steps: [(s) => { for (let i = 0; i < 1500; i += 1) s.put(`src/f${i}.mjs`, "fetch(1);\n"); }] }));
  assert.deepEqual([many.ok, many.total, many.findings.length], [false, 1500, 200]);
});

test("the static check is stopped at its deadline, and the caller is not held up", async () => {
  const p = project({ steps: [(s) => s.put("tools/x.py", `# fetch${"/**/".repeat(60)}x\n`)] });
  let ticks = 0;
  const t = setInterval(() => { ticks += 1; }, 50);
  try { await assert.rejects(clients({ ...p, timeoutMs: 2000 }), { code: "scan_failed" }); } finally { clearInterval(t); }
  assert.ok(ticks > 10);
});

test("a symbolic link fails F2-1: it gives code a second name, and it could lead out of the checkout", async () => {
  for (const [to, more] of [["/dev/zero"], ["x.txt", (s) => s.put("src/x.txt", "fetch(1);\n")]]) {
    const r = await clients(project({ steps: [(s) => { more?.(s); symlinkSync(to, join(s.dir, "src/x.mjs")); }] }));
    assert.deepEqual(r.findings.map((f) => [f.rule, f.file]), [["symbolic_link", "src/x.mjs"]]);
  }
});

test("a scan's own directory is made and removed inside its error handling: a full disk is scan_failed", async () => {
  const p = project({ steps: [(s) => s.put("a.txt", "a\n")] });
  const old = process.env.TMPDIR;
  process.env.TMPDIR = join(root, "no-such-dir");
  try {
    for (const scan of [secrets]) await assert.rejects(scan(p), { name: "ReadinessError", code: "scan_failed" });
  } finally { if (old === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = old; }
});

test("a submodule was read by no scan, so it fails both", async () => {
  const p = project({ steps: [(s) => { s.git("update-index", "--add", "--cacheinfo", `160000,${"c".repeat(40)},vendor/lib`); s.git("commit", "-qm", "sub"); s.git("reset", "-q", "--hard"); }] });
  for (const r of [await secrets(p)]) assert.deepEqual(r.findings.map((f) => [f.rule, f.file]), [["submodule", "vendor/lib"]]);
});

test("a scan that could not run is no result: a work tree, a shallow clone, a commit that is not there, a broken scanner", async () => {
  const p = project({ steps: [(s) => s.put("a.txt", "a\n")] });
  const refused = { name: "ReadinessError", code: "scan_failed" };
  await assert.rejects(secrets({ ...p, repo: join(p.dir, ".git") }), refused);
  const shallow = join(root, "shallow.git");
  execFileSync("git", ["clone", "-q", "--bare", "--depth", "1", `file://${p.dir}`, shallow], { timeout: 30_000 });
  await assert.rejects(secrets({ repo: shallow, sha: p.sha }), refused);
  await assert.rejects(secrets({ ...p, sha: "d".repeat(40) }), refused);
  await assert.rejects(secretScan(p, "/bin/true"), refused);
  await assert.rejects(secretScan(p, "/bin/false"), refused);
  await assert.rejects(secretScan(p, join(root, "absent")), refused);
  await assert.rejects(secrets({ ...p, sha: "main" }), { code: "bad_input" });
});

const c = (id, how = "auto") => ({ id, module: id.split("-").slice(0, id.startsWith("F") ? 1 : 2).join("-"), how });
test("AT8, b-1b design (15): a name of RUNTIME_MEMBERS is refused on any object, and the list is the contract's own (Codex PR598-r3)", () => {
  // The contract holds the same list between marker lines, so the code and the contract cannot drift apart.
  const contract = readFileSync(fileURLToPath(new URL("../../../docs/modules/S6.md", import.meta.url)), "utf8");
  const block = /<!-- S6-RUNTIME-MEMBERS:BEGIN -->([\s\S]*?)<!-- S6-RUNTIME-MEMBERS:END -->/.exec(contract);
  assert.ok(block, "S6.md has no RUNTIME_MEMBERS block");
  assert.deepEqual([...block[1].matchAll(/`([^`]+)`/g)].map((m) => m[1]), [...RUNTIME_MEMBERS]);
  // Codex's three inputs, and each name of the list in every member or key form, on an app's own object.
  for (const text of ["export const go = (loader) => loader.require(\"node:net\");\n", "export const go = (frame) => frame.getFunction();\n", "export const go = (frame) => frame.getThis();\n"]) {
    assert.ok(readJs("src/a.mjs", text).findings.includes("unreadable_code"), text);
  }
  for (const name of RUNTIME_MEMBERS) {
    for (const text of [`export const go = (o) => o.${name};\n`, `export const go = (o) => o?.${name};\n`, `export const go = (o) => o["${name}"];\n`,
      `export const go = (o) => { const { ${name}: x } = o; return x; };\n`, `export const go = (o) => ({ ${name}: o });\n`, `export const go = (o) => ({ ${name}() { return o; } });\n`]) {
      assert.ok(readJs("src/a.mjs", text).findings.includes("unreadable_code"), text);
    }
  }
  // Pre-review 2 of design (15): the positions are not a list either. A listed name as a class member key (the
  // `Object.assign(Error, H)` route to V8's CallSites), a static accessor, an `accessor` field or a private name is refused.
  const assign = "Object.assign(Error, H);\nexport const st = new Error().stack;\n";
  for (const name of RUNTIME_MEMBERS) {
    for (const text of [`class H { static ${name} = (_, s) => s }\n${assign}`, `class H { static get ${name}() { return 1; } }\n${assign}`,
      `class H { static accessor ${name} = 1 }\n${assign}`, `class H { #${name} = 1 }\nexport { H };\n`,
      // `constructor() {}` is the class's own constructor (no name node), so only the other names are tried as a method.
      ...(name === "constructor" ? [] : [`class H { ${name}() {} }\nexport { H };\n`])]) {
      assert.deepEqual(readJs("src/a.mts", text).findings, ["unreadable_code"], text);
    }
  }
  assert.deepEqual(readJs("src/a.mts", "export class H { constructor(x) { this.x = x; } }\n").findings, []);
  {
  }
  // A label and an erased type keep a listed name (nothing runs), and a class member outside the list passes.
  assert.deepEqual(readJs("src/a.mts", "interface I { getThis: number; eval: string }\ntype T = { eval: 1 };\nexport class H { static load = 1; main() {} }\nexport const f = (x: I, y: T) => { arguments: for (;;) break arguments; return [x, y]; };\n").findings, []);
  // A name outside the list, in the same forms, passes.
  assert.deepEqual(readJs("src/a.mjs", "export const go = (o) => { const { load: l } = o; return [o.main, o?.cache, o[\"parent\"], { children: l }]; };\n").findings, []);
});

test("AT8: a template test counts only as the template's own bytes; the three that apps edit may differ", async () => {
  const select = ["SM-01", "SM-06", "SM-11", "SM-14", "SM-16"];
  const checks = [c("F1-1"), c("F2-2"), c("SM-01-L1"), c("SM-01-F1"), c("SM-06-L1"), c("SM-06-L2"), c("SM-11-L1"), c("SM-14-L1"), c("SM-16-L1")];
  const at = (steps) => templateTests(project({ select, steps }), TEMPLATE, checks);
  const demo = { check: "SM-11-L1", reason: "demo_unchanged" }, changed = (check) => ({ check, reason: "test_changed" });
  assert.deepEqual(await at([]), [demo]);
  const add = (f) => (s) => appendFileSync(join(s.dir, f), "\n");
  const journey = "test/e2e/main-journey.e2e.mjs";
  assert.deepEqual(await at([add(journey), add("test/sm-16-ai.test.mjs"), add("test/sm-14-deps.test.mjs")]), []);
  assert.deepEqual(await at([add(journey), add("test/safe-fetch.test.mjs"), add("test/sm-01-validate.test.mjs")]), [changed("F2-2"), changed("SM-01-L1")]);
  assert.deepEqual(await at([(s) => { s.drop(journey); s.drop("test/sm-06-data.test.mjs"); s.drop("test/sm-16-ai.test.mjs"); }]), [changed("SM-06-L1"), changed("SM-11-L1"), changed("SM-16-L1")]);
  const linked = await at([add(journey), (s) => { cpSync(join(s.dir, "test/sm-01-validate.test.mjs"), join(s.dir, "copy.mjs")); s.drop("test/sm-01-validate.test.mjs"); symlinkSync("../copy.mjs", join(s.dir, "test/sm-01-validate.test.mjs")); }]);
  assert.deepEqual(linked, [changed("SM-01-L1")]);
});

test("AT8: a missing add-on manifest or template test fails closed, never as the app's own test (Codex PR588-r1)", async () => {
  const p = project({ select: ["SM-01"] });
  const broken = join(root, "broken-template");
  cpSync(TEMPLATE, broken, { recursive: true });
  rmSync(join(broken, "addons", "SM-01", "addon.json"));
  await assert.rejects(templateTests(p, broken, [c("SM-01-L1")]), { name: "ReadinessError", code: "scan_failed" });
  cpSync(TEMPLATE, broken, { recursive: true, force: true });
  const manifest = JSON.parse(readFileSync(join(broken, "addons", "SM-01", "addon.json"), "utf8"));
  rmSync(join(broken, "addons", "SM-01", "files", manifest.checks["SM-01-L1"]));
  await assert.rejects(templateTests(p, broken, [c("SM-01-L1")]), { name: "ReadinessError", code: "scan_failed" });
  for (const bad of ["null", "{}", '{"checks":null}', '{"checks":[]}']) {
    writeFileSync(join(broken, "addons", "SM-01", "addon.json"), bad);
    await assert.rejects(templateTests(p, broken, [c("SM-01-L1")]), { name: "ReadinessError", code: "scan_failed" }, bad);
  }
  // A Full module has no add-on: its test is the app's own.
  assert.deepEqual(await templateTests(p, TEMPLATE, [c("SM-C1-1")]), []);
});

test("AT6 F2-1, b-1b narrowed scope (DEADLOCKS after Codex PR598-r1): only a registry range, workspace range, $name or npm: alias passes", async () => {
  const pkgFails = async (pkg) => {
    const r = await clients(project({ steps: [(s) => s.put("package.json", JSON.stringify({ name: "a", type: "module", ...pkg }))] }));
    assert.deepEqual(r.findings.map((f) => [f.rule, f.file]), [["raw_http_client", "package.json"]], JSON.stringify(pkg));
  };
  // The two Codex PR598-r1 specs: a local folder in an override, and a local folder spelled with a trailing `.`.
  await pkgFails({ pnpm: { overrides: { helper: "file:./public/helper" } } });
  await pkgFails({ dependencies: { axios: "file:./vendor/axios/." } });
  // Pre-review: the dependency maps that `pnpm.packageExtensions` adds are read too.
  await pkgFails({ pnpm: { packageExtensions: { "left-pad": { dependencies: { c: "file:./public/h" } } } } });
  await pkgFails({ pnpm: { packageExtensions: { "left-pad": { optionalDependencies: { c: "github:a/b" } } } } });
  await pkgFails({ pnpm: { packageExtensions: { "left-pad": { dependencies: { c: "npm:axios@1" } } } } });
  for (const spec of ["file:./lib", "link:./lib", "portal:./lib", "./lib", "lib.tgz", "github:someone/left-pad", "GitHub:someone/left-pad",
    "someone/left-pad#v1", "git+https://github.com/someone/left-pad.git", "https://example.com/x.tgz", "git@github.com:someone/left-pad.git", "c:\\lib", "weird::spec"]) {
    await pkgFails({ dependencies: { x: spec } });
    await pkgFails({ overrides: { x: spec } });
    await pkgFails({ resolutions: { x: spec } });
    await pkgFails({ pnpm: { overrides: { x: { y: spec } } } });
  }
  // Codex PR604-r1, b-1b design (16): a registry spec is a range by node-semver's grammar or a dist-tag; `$name` only in an override.
  for (const spec of ["not a valid range", "1.2.3.4", "^1.2 3.4 ! ", "01.2.3", ">>1", "1 - ", "-beta", "1.2.3-", "tag with space"]) {
    await pkgFails({ dependencies: { x: spec } });
    await pkgFails({ overrides: { x: spec } });
    await pkgFails({ dependencies: { x: `workspace:${spec}` } });
    await pkgFails({ dependencies: { x: `npm:left-pad@${spec}` } });
  }
  await pkgFails({ dependencies: { x: "workspace:latest" } });
  await pkgFails({ dependencies: { x: "workspace:" } });
  await pkgFails({ dependencies: { "left-pad": "$left-pad" } });
  await pkgFails({ pnpm: { packageExtensions: { "left-pad": { dependencies: { c: "$left-pad" } } } } });
  const ok = await clients(project({ steps: [(s) => s.put("package.json", JSON.stringify({ name: "a", type: "module",
    dependencies: { a: "npm:left-pad@1", b: "^2.0.0", c: "workspace:^1", d: "latest", e: "1.0.0 - 2.0.0", f: "~1.2.3", g: ">= 1.2.3 < 2 || 3.x", h: "*", i: "",
      j: "workspace:*", k: "workspace:~", l: "1.2.3-beta.1+b.5", m: "v1.2.3", n: "next-2.x", o: "npm:left-pad@latest", p: "npm:left-pad" },
    overrides: { "left-pad": "$left-pad" }, resolutions: { x: "1.2.3" }, pnpm: { overrides: { y: "$left-pad" } } }))] }));
  assert.deepEqual(ok.findings, []);
});

test("AT6 F2-1, Codex PR604-r1: a root file named public or test is server code, not the folder", async () => {
  for (const name of ["public", "test"]) {
    const r = await clients(project({ steps: [(s) => { s.drop(name); s.put(name, 'fetch("http://10.0.0.1/");\n'); }] }));
    assert.deepEqual(r.findings.map((f) => [f.rule, f.file]), [["raw_http_client", name]], name);
  }
  // Files inside the folders stay exempt.
  assert.deepEqual((await clients(project({ steps: [(s) => { s.put("public/tool", "fetch(1);\n"); s.put("test/t.mjs", "fetch(1);\n"); }] }))).findings, []);
});

test("AT6 F2-1, Codex PR598-r2: S3's one serving exception is judged on the decoded module name, in src/server.mjs only", async () => {
  const serve = 'export const s = h.createServer(() => {});\n';
  for (const [file, text] of [
    ["src/helper.mjs", 'import { createServer } from "node:\\x68ttps";\nexport const s = createServer(() => {});\n'],
    ["src/helper.mjs", 'import h from "node:\\u0068ttp";\n' + serve],
    ["src/helper.mjs", 'import h from "node:http";\n' + serve],
    ["src/server.mjs", 'import h from "node:https";\n' + serve],
    ["src/server.mjs", 'import h from "node:\\x68ttps";\n' + serve],
    ["src/server.mjs", 'import { request } from "node:http";\nexport const r = request;\n'],
    ["src/server.mjs", 'import h from "node:http";\nimport g from "http";\n' + serve + "export const t = g.STATUS_CODES;\n"],
    ["src/server.mjs", 'export * from "node:http";\n'],
    ["src/server.mjs", 'export const h = await import("node:http");\n'],
    // Codex PR598-r3, b-1b design (15): the serving load is an allow-list of node shapes; every other shape is refused.
    ["src/server.mjs", 'import "node:\\x68ttp";\nexport const ok = 1;\n'],
    ["src/server.mjs", 'import {} from "node:http";\nexport const ok = 1;\n'],
    ["src/server.mjs", 'import h, { createServer } from "node:http";\n' + serve],
    ["src/server.mjs", 'import h, * as g from "node:http";\n' + serve],
    ["src/server.mjs", 'import * as h from "node:http";\n' + serve],
    ["src/server.mjs", 'import { createServer, createServer as c } from "node:http";\nexport const s = createServer(() => {});\n'],
    ["src/server.mjs", 'import { "createServer" as c } from "node:http";\nexport const s = c(() => {});\n'],
    ["src/server.mjs", 'import { type createServer } from "node:http";\nexport const ok = 1;\n'],
    ["src/server.mjs", 'const h = require("node:http");\n' + serve],
    ["src/server.mjs", 'export { createServer } from "node:http";\n'],
  ]) {
    const found = (await clients(project({ steps: [(s) => s.put(file, text)] }))).findings;
    assert.ok(found.some((f) => f.rule === "raw_http_client" && f.file === file), `${file}: ${text}`);
  }
  // The serving import itself still passes in src/server.mjs: judged by its uses, as S3 judges it.
  for (const text of ['import h from "node:http";\n' + serve, 'import { createServer } from "node:http";\nexport const s = createServer(() => {});\n']) {
    const found = (await clients(project({ steps: [(s) => s.put("src/server.mjs", text)] }))).findings;
    assert.ok(!found.some((f) => f.rule === "raw_http_client"), text);
  }
  // Pre-review of design (15): the parser takes exactly S3's forms, so an escaped module name, which floorCheck cannot see,
  // gains nothing: a renamed binding, or a member outside createServer / STATUS_CODES / METHODS, is raw_http_client.
  for (const text of [
    'import { createServer as c } from "node:\\x68ttp";\nexport const s = c(() => {});\n',
    'import { createServer as c } from "node:http";\nexport const s = c(() => {});\n',
    'import h from "node:\\x68ttp";\nexport const s = h.createServer(() => {});\nexport const k = h.Server;\n',
    'import h from "node:\\x68ttp";\nexport const s = h.createServer(() => {});\nexport const v = h.validateHeaderName;\n',
  ]) {
    const found = (await clients(project({ steps: [(s) => s.put("src/server.mjs", text)] }))).findings;
    assert.ok(found.some((f) => f.rule === "raw_http_client" && f.file === "src/server.mjs"), text);
  }
});
