// S6-b-2 acceptance tests (docs/modules/S6.md): AT6 for SM-14-L1, SM-14-F1 and SM-06-L2, AT12 and AT13. Real git, real npm and
// the public registry, on projects made by S3's `apply`.
import assert from "node:assert/strict";
import { chmodSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { dependencyScan, migrationScan } from "../dist/change-scan.js";
import { rawClientScan } from "../dist/source-scan.js";
import { project, root } from "./project.mjs";

const at = (p) => fileURLToPath(new URL(`../../../${p}`, import.meta.url));
const TOOLS = {
  depsCheck: at("templates/golden-path/addons/SM-14/files/scripts/deps-check.mjs"),
  licenceCheck: at("scripts/security/licence-check.mjs"), licencePolicy: at("docs/security/licence-policy.json"),
};
const RULES = at("templates/golden-path/addons/SM-06/files/src/migrations-check.mjs");
const FLOOR_CHECK = at("scripts/template/floor-check.mjs");

const tgz = (name, version) => `https://registry.npmjs.org/${name}/-/${name.split("/").pop()}-${version}.tgz`;
const REAL = {
  "minimist@0.0.8": "sha512-miQKw5Hv4NS1Psg2517mV4e4dYNaO3++hjAvLOAzKqZ61rH8NS1SK+vbfBWZ5PY/Me/bEWhUwqMghEW5Fb9T7Q==",
  "axe-core@4.14.1": "sha512-FHfa+lmNjQZfJz1q8wKqIDwC6DExcHt/pkjNQb09a3NPjCKg2rhu5qb2S4r76ASyFNNtuFooJpZe37OgudVGtQ==",
  "fsevents@2.3.3": "sha512-5xoDfX+fL7faATnagmWPpbFtwh/R77WmMMqqHGS65C3vvB0YHrgF+B1YmZ3441tMj5n63k0212XNoJwzlhffQw==",
};
const entry = (id, more = {}) => { const [name, version] = id.split("@"); return { version, resolved: tgz(name, version), integrity: REAL[id], license: "MIT", ...more }; };
/** A project whose package.json and lockfile hold exactly `packages`; `edit` may change both, and the tree. */
function app(packages, edit) {
  return project({ select: ["SM-14"], steps: [(s) => {
    const read = (f) => JSON.parse(readFileSync(join(s.dir, f), "utf8"));
    const pkg = read("package.json"), lock = read("package-lock.json");
    const dependencies = Object.fromEntries(Object.entries(packages).filter(([k]) => !k.includes("/node_modules/")).map(([k, e]) => [k.replace("node_modules/", ""), e.version]));
    if (Object.keys(dependencies).length) { pkg.dependencies = dependencies; lock.packages[""].dependencies = dependencies; }
    Object.assign(lock.packages, packages);
    edit?.({ pkg, lock, ...s });
    s.put("package.json", JSON.stringify(pkg)); s.put("package-lock.json", JSON.stringify(lock));
  }] });
}
const deps = (p, more = {}) => dependencyScan(p, { ...TOOLS, ...more });
const said = (r) => r.findings.map((f) => [f.rule, f.package]);

test("AT6: a project made from the template passes SM-14-L1, SM-14-F1 and SM-06-L2", async () => {
  const p = project({ select: ["SM-06", "SM-14"] });
  assert.deepEqual(await deps(p), { audit: { check: "SM-14-L1", ok: true, total: 0, findings: [] }, licences: { check: "SM-14-F1", ok: true, total: 0, findings: [], report: {} } });
  assert.deepEqual(await migrationScan(p, null, RULES), { check: "SM-06-L2", ok: true, total: 0, findings: [], contracts: [] });
});

test("AT6: a lockfile with a known critical vulnerability fails SM-14-L1; a clean one for another platform passes, with its licence in the report", async () => {
  const bad = await deps(app({ "node_modules/minimist": entry("minimist@0.0.8") }));
  assert.deepEqual(said(bad.audit), [["critical_vulnerability", "minimist"]]);
  assert.deepEqual([bad.licences.ok, bad.licences.report], [true, { MIT: ["minimist@0.0.8"] }]);
  const good = await deps(app({ "node_modules/fsevents": entry("fsevents@2.3.3") }));
  assert.deepEqual([good.audit.ok, good.licences.ok, good.licences.report], [true, true, { MIT: ["fsevents@2.3.3"] }]);
});

test("AT12: the licence is the registry's, not the lockfile's; copyleft fails SM-14-F1 until it is approved for that version", async () => {
  const id = "axe-core@4.14.1", p = app({ "node_modules/axe-core": entry(id) }); // the lockfile says MIT
  const r = await deps(p);
  assert.deepEqual([r.audit.ok, said(r.licences), r.licences.report], [true, [["licence_weak", id]], { "MPL-2.0": [id] }]);
  const approved = async (versions, licence) => (await deps(p, { approved: [{ name: "axe-core", versions, licence }] })).licences.ok;
  assert.deepEqual([await approved(["4.14.1"], "MPL-2.0"), await approved(["4.14.0"], "MPL-2.0"), await approved(["4.14.1"], "MIT")], [true, false, false]);
});

test("AT12: a lockfile that does not say what is installed fails both checks", async () => {
  const id = "minimist@0.0.8", key = "node_modules/minimist", fine = "fsevents@2.3.3";
  const cases = {
    "another archive under a good name": [{ "node_modules/fsevents": entry(fine, { resolved: tgz("minimist", "0.0.8"), integrity: REAL[id] }) }, "not_the_registrys", fine],
    "a git address": [{ "node_modules/fsevents": entry(fine, { resolved: "git+ssh://git@github.com/x/y.git#abc" }) }, "not_the_registrys", fine],
    "no checksum": [{ [key]: entry(id, { integrity: undefined }) }, "not_the_registrys", id],
    "a package said to be bundled that is not": [{ "node_modules/fsevents": entry(fine), "node_modules/fsevents/node_modules/minimist": { version: "0.0.8", inBundle: true } }, "not_the_registrys", id],
    "a version that does not exist": [{ "node_modules/fsevents": { ...entry(fine), version: "2.3.99999" } }, "not_from_registry", "fsevents@2.3.99999"],
    "a version that is an address": [{ [key]: { ...entry(id), version: "file:../x" } }, "not_from_registry", key],
    "a local folder": [{ [key]: entry(id), "lib/x": { version: "1.0.0" } }, "local_package", "lib/x"],
    "a link": [{ [key]: entry(id), "node_modules/x": { version: "1.0.0", resolved: "lib/x", link: true } }, "local_package", "node_modules/x"],
  };
  for (const [name, [packages, rule, pkg]] of Object.entries(cases)) {
    const r = await deps(app(packages));
    for (const x of [r.audit, r.licences]) {
      assert.equal(x.ok, false, name);
      assert.ok(x.findings.some((f) => f.rule === rule && f.package === pkg), `${name}: ${JSON.stringify(x.findings)}`);
    }
  }
});

test("AT12: a package under another name is judged by its own", async () => {
  const r = await deps(app({ "node_modules/fsevents": { ...entry("minimist@0.0.8"), name: "minimist" } }, ({ pkg, lock }) => { pkg.dependencies = { fsevents: "npm:minimist@0.0.8" }; lock.packages[""].dependencies = pkg.dependencies; }));
  assert.deepEqual(said(r.audit), [["critical_vulnerability", "minimist"]]);
});

test("AT12: a manifest or lockfile that the scan does not read is a finding", async () => {
  for (const [file, text] of [["npm-shrinkwrap.json", "{}"], ["web/yarn.lock", ""], ["requirements.txt", "x\n"], ["web/package.json", '{"dependencies":{"minimist":"0.0.8"}}'], ["web/package.json", "{"]]) {
    const r = await deps(project({ select: ["SM-14"], steps: [(s) => s.put(file, text)] }));
    for (const x of [r.audit, r.licences]) assert.deepEqual(x.findings.map((f) => [f.rule, f.file]), [["manifest_not_scanned", file]]);
  }
  assert.equal((await deps(project({ select: ["SM-14"], steps: [(s) => s.put("web/package.json", '{"type":"module","dependencies":{}}')] }))).audit.ok, true);
  const none = await deps(project({ select: ["SM-14"], steps: [(s) => s.drop("package-lock.json")] }));
  assert.deepEqual(said(none.audit), [["lockfile_missing", undefined]]);
});

test("AT12: settings, scripts and engine rules of the app do not reach npm", async () => {
  const r = await deps(app({ "node_modules/minimist": entry("minimist@0.0.8") }, ({ pkg, put }) => {
    put(".npmrc", "registry=http://127.0.0.1:9/\naudit-level=none\nomit=prod\n");
    Object.assign(pkg, { scripts: { preinstall: "exit 9", prepare: "exit 9" }, devEngines: { runtime: { name: "deno", onFail: "error" } }, overrides: { minimist: "1.2.8" } });
  }));
  assert.deepEqual(said(r.audit), [["critical_vulnerability", "minimist"]]);
});

test("AT12: when npm cannot run or answer there is no result", async () => {
  const p = app({ "node_modules/minimist": entry("minimist@0.0.8") });
  const fake = (name, body) => { const f = join(root, name); writeFileSync(f, `#!/bin/sh\n${body}\n`); chmodSync(f, 0o755); return f; };
  for (const npm of [join(root, "absent"), fake("silent", "exit 0"), fake("offline", `echo '{"error":{"code":"ENOTFOUND","summary":"minimist@0.0.8"}}'; exit 1`), fake("other", `echo '{"error":{"code":"E404","summary":"not found","detail":"xminimist@0.0.80 is not in this registry"}}'; exit 1`), fake("noaudit", `case "$1" in install) exec npm "$@";; *) echo '{"message":"down"}'; exit 1;; esac`)]) {
    await assert.rejects(deps(p, { npm }), { code: "scan_failed" }, npm);
  }
});

const sql = (p, since = null) => migrationScan(p, since, RULES);
const rules = (r) => r.findings.map((f) => [f.rule, f.file]);
test("AT6, AT13: a migration that the last release could not live with fails SM-06-L2, however it is written", async () => {
  const cases = {
    "DROP TABLE a;": "drop_object", "-- note\rDROP TABLE a;": "drop_object", "\uFEFFDROP TABLE a;": "drop_object",
    "DO $$ BEGIN DROP TABLE a; END $$;": "do_block", "-- sm06: contract nothing uses this any more\nDROP TABLE a;": "drop_object",
  };
  for (const [text, rule] of Object.entries(cases)) {
    const r = await sql(project({ select: ["SM-06"], steps: [(s) => s.put("migrations/001.sql", text)] }));
    assert.deepEqual([rules(r), r.contracts], [[[rule, "migrations/001.sql"]], []], text);
  }
  const nested = await sql(project({ select: ["SM-06"], steps: [(s) => s.put("db/Migrations/1/up.SQL", "DROP TABLE a;"), (s) => { s.put("migrations/README.md", "x"); s.put("migrations/002.mjs", "x"); s.put("migrations/003.sql", Buffer.from([0x44, 0xff])); symlinkSync("/etc/passwd", join(s.dir, "migrations/004.sql")); }] }));
  assert.deepEqual(rules(nested).sort(), [["drop_object", "db/Migrations/1/up.SQL"], ["not_plain_sql", "migrations/002.mjs"], ["not_plain_sql", "migrations/003.sql"], ["not_plain_sql", "migrations/004.sql"]]);
  assert.equal((await sql(project({ select: ["SM-06"], steps: [(s) => s.put("migrations/001.sql", "CREATE TABLE a (id int);\r\nALTER TABLE a ADD b text;")] }))).ok, true);
});

test("AT13: only what the last release did not have is judged, and a declared contract step is passed on", async () => {
  let since;
  const p = project({ select: ["SM-06"], steps: [(s) => { s.put("migrations/001.sql", "DROP TABLE a;"); s.put("migrations/002.sql", "SELECT 1;"); }, (s) => {
    since = s.git("rev-parse", "HEAD");
    s.put("migrations/002.sql", "DROP TABLE b;"); s.put("migrations/003.sql", "-- sm06: contract release 4 stopped using c\nDROP TABLE c;"); s.put("migrations/004.sql", "DROP TABLE a;");
  }] });
  const r = await sql(p, since);
  assert.deepEqual(rules(r), [["drop_object", "migrations/002.sql"], ["drop_object", "migrations/004.sql"]]);
  assert.deepEqual(rules({ findings: r.contracts }), [["drop_object", "migrations/003.sql"]]);
  await assert.rejects(sql(p, "d".repeat(40)), { code: "scan_failed" });
  await assert.rejects(migrationScan(p, since, join(root, "absent.mjs")), { code: "scan_failed" });
});

test("F2-1: a raw client behind a lone line end, in a file without an ending, or in one that only its importer names is found", async () => {
  const CALL = 'fetch("http://10.0.0.1");\n';
  const cases = {
    "src/cr.mjs": [["src/cr.mjs", `// note\r${CALL}`]], "src/ls.mjs": [["src/ls.mjs", `// note\u2028${CALL}`]],
    "src/a.MJS": [["src/a.MJS", CALL]], "bin/server": [["bin/server", CALL]],
    "src/x.txt": [["src/main.cjs", 'require("./x.txt");\n'], ["src/x.txt", CALL]],
    "src/y z.svg": [["src/main.mjs", 'import "./x.dat?v=1";\n'], ["src/x.dat", 'import "./y%20z.svg";\n'], ["src/y z.svg", CALL]],
    "LICENSE": [["src/main.cjs", 'require("../LICENSE");\n'], ["LICENSE", CALL]],
  };
  for (const [file, puts] of Object.entries(cases)) {
    const r = await rawClientScan(project({ steps: [(s) => { for (const [f, t] of puts) s.put(f, t); }] }), FLOOR_CHECK);
    assert.deepEqual(rules(r), [["raw_http_client", file]], file);
  }
  const texts = await rawClientScan(project({ steps: [(s) => { s.put("LICENSE", CALL); s.put("docs/x.txt", CALL); s.put("src/data.mjs", 'import d from "./d.json" with { type: "json" };\n'); s.put("src/d.json", '"fetch("'); }] }), FLOOR_CHECK);
  assert.equal(texts.ok, true);
});
