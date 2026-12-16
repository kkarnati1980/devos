// S6-c2-b-1 acceptance tests AT18 and AT19 (docs/modules/S6.md): the scan service over a real socket, with real clones,
// the real scans, the gitleaks that CI pins, and real Docker images built from scratch.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { connect, createServer } from "node:net";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { contractTests, requireSelection } from "@devos/build-loop";
import { install } from "../../../scripts/security/install-gitleaks.mjs";
import { project, root } from "./project.mjs";
import { provenBy, readinessReport } from "../dist/index.js";
import { askScans, MAX_REQUEST, parseScanAnswer, parseScanRequest } from "../dist/scan-request.js";
import { createScanServer, OFFLINE } from "../dist/scan-service.js";
import { cloneCommits } from "../dist/clone.js";
import { runScan } from "../dist/scan-process.js";

const at = (p) => fileURLToPath(new URL(`../../../${p}`, import.meta.url));
const letters = (n, seed) => Array.from({ length: n }, (_, i) => "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"[(seed * (i + 3) * 7 + i * i) % 32]).join("");
const SECRET = `${"AK"}${"IA"}${letters(16, 5)}`;
const catalogue = parse(readFileSync(at("docs/standards/build-standard.yaml"), "utf8"));
const FILES = {
  floorCheck: at("scripts/template/floor-check.mjs"), migrationsCheck: at("templates/golden-path/addons/SM-06/files/src/migrations-check.mjs"),
  depsCheck: at("templates/golden-path/addons/SM-14/files/scripts/deps-check.mjs"), licenceCheck: at("scripts/security/licence-check.mjs"),
  licencePolicy: at("docs/security/licence-policy.json"), template: at("templates/golden-path"),
};

let gitleaks;
const open = [], built = [];
before(async () => { gitleaks = await install(); });
after(() => {
  for (const s of open) s.close();
  if (built.length > 0) execFileSync("docker", ["image", "rm", "-f", ...built], { stdio: "ignore", timeout: 60_000 });
});

let n = 0;
function program(body) {
  const file = join(root, `service-tool${n += 1}`);
  writeFileSync(file, `#!/bin/sh\n${body}\n`);
  chmodSync(file, 0o755);
  return file;
}
/** A real image that holds `text`; `removed` says whether the service has removed it. */
function image(text) {
  const dir = mkdtempSync(join(root, "ctx-")), state = { removed: 0 };
  mkdirSync(join(dir, "ctx"));
  writeFileSync(join(dir, "ctx", "app.js"), text);
  writeFileSync(join(dir, "Dockerfile"), "FROM scratch\nCOPY . /app/\n");
  const id = execFileSync("docker", ["build", "-q", "-f", join(dir, "Dockerfile"), join(dir, "ctx")], { encoding: "utf8", timeout: 120_000, stdio: ["ignore", "pipe", "ignore"] }).trim();
  built.push(id);
  return { state, build: async () => ({ image: id, bases: [], remove: async () => { state.removed += 1; } }) };
}
const listen = (server, path) => new Promise((resolve, reject) => { server.on("error", reject); server.listen(path, () => resolve(path)); });
/** A service whose projects are the clones in `repos`. `offline` stands in for `unshare`, which needs root, and notes each start. */
async function service(repos, more = {}) {
  const home = mkdtempSync(join(root, "service-")), notes = join(home, "offline"), log = [];
  writeFileSync(notes, "");
  const own = join(home, "own");
  mkdirSync(own);
  more.before?.(own);
  const server = await createScanServer({
    root: own, remoteOf: async (p) => ({ url: repos[p].repo, env: { DEVOS_TEST_TOKEN: "for git only" } }), clone: { protocols: "file" },
    build: async () => null, files: { gitleaks, ...FILES, ...more.files }, log: (l) => log.push(l),
    programs: { offline: [program(`echo start >> ${notes}; exec "$@"`)] }, ...more.options,
  });
  open.push(server);
  return { path: await listen(server, join(home, "s")), own, log, offline: () => readFileSync(notes, "utf8").split("\n").filter(Boolean).length };
}
const select = (selection) => contractTests(catalogue, requireSelection({ kind: "app", selection }));
const FLOOR = select([]).map(({ id, module, how }) => ({ id, module, how }));
const only = (...ids) => FLOOR.filter((c) => ids.includes(c.id));
const ask = (p, more = {}) => ({ project: "shop", sha: p.sha, since: null, checks: FLOOR, env: ["DATABASE_URL"], approved: [], ...more });
async function until(path, req) {
  for (let i = 0; i < 1_200; i += 1) {
    const a = await askScans(path, req);
    if (a.state !== "running" && a.state !== "busy") return a;
    await new Promise((r) => setTimeout(r, 100));
  }
  return assert.fail("the job did not end");
}
const of = (a, check) => a.results.find((r) => r.check === check);
const raw = (path, bytes) => new Promise((resolve) => {
  const s = connect(path), parts = [];
  s.on("connect", () => s.write(bytes)); s.on("data", (c) => parts.push(c)); s.on("error", () => {}); s.on("close", () => resolve(Buffer.concat(parts).toString()));
});

test("AT18: a template project with a selection gets a result for each asked scan and no other, and its report has no failure", async () => {
  const p = project({ select: ["SM-06", "SM-14"] }), img = image("1;\n");
  const s = await service({ shop: p }, { options: { build: img.build } });
  const checks = select([{ module: "SM-06", level: "lite" }, { module: "SM-14", level: "lite" }]);
  const req = ask(p, { checks: checks.map(({ id, module, how }) => ({ id, module, how })) });
  assert.deepEqual(await askScans(s.path, req), { state: "running" });
  const a = await until(s.path, req);
  assert.equal(a.state, "done", JSON.stringify(s.log));
  const scans = checks.filter((c) => provenBy(c) === "scan").map((c) => c.id);
  assert.deepEqual(a.results.map((r) => r.check).sort(), [...scans, "F1-4"].sort());
  assert.ok(scans.includes("SM-14-L1") && scans.includes("SM-06-L2") && !scans.includes("SM-14-F1"));
  assert.deepEqual([a.results.filter((r) => !r.ok), a.contracts, a.tests, a.licences], [[], [], [], null]);
  const report = readinessReport({ sha: p.sha, standard: catalogue.version, checks, unselected: [], results: [
    ...a.results.map((r) => ({ check: r.check, sha: p.sha, ok: r.ok, evidence: null })),
    ...checks.filter((c) => provenBy(c) === "test").map((c) => ({ check: c.id, sha: p.sha, ok: true, evidence: null })),
  ] });
  assert.equal(report.result, "green");
  assert.equal(img.state.removed, 1);
  // Secrets, floor, tests and migrations have no network; the packages and the image need one.
  assert.equal(s.offline(), 4);
  assert.deepEqual(readdirSync(s.own), []);
  assert.deepEqual(s.log.map((l) => [l.event, l.project, l.sha, l.state]), [["scan-job", "shop", p.sha, "done"]]);
  // A finished job answers again without a second run.
  assert.deepEqual(await askScans(s.path, req), a);
  assert.equal(s.log.length, 1);
});

test("AT18: what is wrong in a commit comes back under its check, without the text that was found", async () => {
  const p = project({ select: ["SM-01", "SM-06"], steps: [(s) => s.git("tag", "v1"), (s) => {
    s.put("src/pay.mjs", `const k = "${SECRET}";\n`); s.put("src/raw.mjs", "fetch(1);\n"); s.put("public/app.js", "alert(process.env.TOKEN);\n");
    s.put("migrations/0009_drop.sql", "-- sm06: contract nothing reads this table\nDROP TABLE users;\n"); s.put("test/safe-fetch.test.mjs", "// emptied\n");
    s.put(`docs/${"long/".repeat(120)}k.txt`, SECRET);
  }] });
  const since = execFileSync("git", ["-C", p.dir, "rev-parse", "v1"], { encoding: "utf8" }).trim();
  const s = await service({ shop: p });
  const checks = select([{ module: "SM-06", level: "lite" }]).map(({ id, module, how }) => ({ id, module, how }));
  const a = await until(s.path, ask(p, { checks, since }));
  assert.equal(a.state, "done", JSON.stringify(s.log));
  const files = of(a, "F1-1").findings.map((f) => f.file);
  assert.ok(files.includes("src/pay.mjs") && files.some((f) => f.length === 501 && f.endsWith("…")), files.join());
  assert.deepEqual([of(a, "F2-1").findings[0].file, of(a, "F1-4").findings[0].file], ["src/raw.mjs", "public/app.js"]);
  // After a release a declared step passes, and is named for Codex.
  assert.deepEqual([of(a, "SM-06-L2").ok, a.contracts.map((c) => c.file)], [true, ["migrations/0009_drop.sql"]]);
  assert.deepEqual(a.tests, [{ check: "F2-2", reason: "test_changed" }]);
  for (const id of ["F1-2", "F1-3"]) assert.deepEqual(of(a, id), { check: id, ok: false, total: 1, findings: [{ rule: "build_failed", file: "Dockerfile", line: null, object: null }] });
  assert.equal(JSON.stringify([a, s.log]).includes(SECRET), false);
  const odd = project({ select: ["SM-14"], steps: [(s2) => { const f = join(s2.dir, "package-lock.json"), lock = JSON.parse(readFileSync(f, "utf8")); lock.packages[`node_modules/${"n".repeat(2_000)}`] = { version: "1.0.0" }; s2.put("package-lock.json", JSON.stringify(lock)); }] });
  const u = await service({ shop: odd }), named = await until(u.path, ask(odd, { checks: [{ id: "SM-14-L1", module: "SM-14", how: "auto" }] }));
  assert.ok(of(named, "SM-14-L1").findings.length > 0, JSON.stringify(u.log));
  for (const f of of(named, "SM-14-L1").findings) for (const v of Object.values(f)) assert.ok(v === null || String(v).length <= 501);
  const img = image(`const k = "${SECRET}";\n`), t = await service({ shop: p }, { options: { build: img.build } });
  const b = await until(t.path, ask(p, { checks: only("F1-2", "F1-3") }));
  assert.deepEqual([b.results.map((r) => [r.check, r.ok]), img.state.removed, t.offline()], [[["F1-2", false], ["F1-3", true]], 1, 0]);
});

test("AT19: one job at a time; a step that cannot run is an outage with its name, told once, and the next ask runs again", async () => {
  const p = project(), q = project({ steps: [(s) => s.put("b.txt", "b\n")] });
  const go = join(root, "go"), started = join(root, "job-started");
  const waits = program(`echo x >> ${started}; while [ ! -e ${go} ]; do sleep 0.05; done; exit 3`);
  const s = await service({ shop: p, other: q }, { files: { gitleaks: waits }, before: (own) => { mkdirSync(join(own, "s6-job-old")); writeFileSync(join(own, "s6-job-old", "x"), "x"); writeFileSync(join(own, "keep"), "x"); } });
  assert.deepEqual(readdirSync(s.own), ["keep"], "only what a scan left is swept");
  const one = ask(p, { checks: only("F1-1", "F2-1") }), two = ask(q, { project: "other", checks: only("F2-1") });
  assert.deepEqual([await askScans(s.path, one), await askScans(s.path, one), await askScans(s.path, two)], [{ state: "running" }, { state: "running" }, { state: "busy" }]);
  for (let i = 0; i < 200 && !existsSync(started); i += 1) await new Promise((r) => setTimeout(r, 50));
  writeFileSync(go, "");
  // Told once, so asked again it is a new job.
  assert.deepEqual(await until(s.path, one), { state: "outage", cause: "secrets" });
  assert.deepEqual(await until(s.path, two).then((a) => [a.state, a.results.length]), ["done", 1]);
  assert.deepEqual(await askScans(s.path, one), { state: "running" });
  assert.deepEqual(await until(s.path, one), { state: "outage", cause: "secrets" });
  assert.equal(readFileSync(started, "utf8").trim().split("\n").length, 2);
  assert.deepEqual(readdirSync(s.own), ["keep"]);

  const cause = async (req, more) => { const t = await service({ shop: p }, more); const a = await until(t.path, ask(p, req)); assert.deepEqual(readdirSync(t.own), []); return a.cause; };
  assert.equal(await cause({ sha: "d".repeat(40) }), "clone");
  assert.equal(await cause({}, { options: { remoteOf: async () => { throw new Error("no token"); } } }), "clone");
  assert.equal(await cause({}, { options: { clone: {} } }), "clone", "only https, unless a test says otherwise");
  assert.equal(await cause({ checks: only("F2-1") }, { files: { floorCheck: join(root, "none.mjs") } }), "floor");
  assert.equal(await cause({ checks: only("F1-1") }, { options: { programs: { offline: [program("exit 1")] } } }), "secrets", "no scan with a network in its place");
  assert.equal(await cause({ checks: only("F1-2") }, { options: { build: async () => { throw new Error("no docker"); } } }), "build");
  let removed = 0;
  const lost = { image: `sha256:${"e".repeat(64)}`, bases: [], remove: async () => { removed += 1; throw new Error("gone"); } };
  assert.equal(await cause({ checks: only("F1-2") }, { options: { build: async () => lost, programs: { docker: program("exit 1") } } }), "image");
  assert.equal(removed, 1);
});

test("AT19: a scan without a network has none, and no scan sees the key that reads the repo", async () => {
  const p = project(), told = join(root, "service-environ");
  const tells = program(`cat /proc/$PPID/environ /proc/self/environ > ${told}; ls /sys/class/net > /dev/null; cat /proc/net/dev > ${told}-net; exit 3`);
  // Always the service's own command. Only root may run it: the server's service is root, and CI becomes root for it alone.
  const [uid, gid] = [process.getuid(), process.getgid()];
  const asRoot = ["sudo", "-n", "--preserve-env=TMPDIR,HOME", ...OFFLINE, "setpriv", `--reuid=${uid}`, `--regid=${gid}`, "--clear-groups", "--"];
  const s = await service({ shop: p }, { files: { gitleaks: tells }, options: { programs: uid === 0 ? {} : { offline: asRoot } } });
  assert.deepEqual(await until(s.path, ask(p, { checks: only("F1-1") })), { state: "outage", cause: "secrets" });
  assert.doesNotMatch(readFileSync(told, "latin1"), /DEVOS_TEST_TOKEN|for git only/);
  const cards = readFileSync(`${told}-net`, "utf8").split("\n").slice(2).map((l) => l.split(":")[0].trim()).filter(Boolean);
  assert.deepEqual(cards.filter((c) => c !== "lo" && !/^(tunl|sit|ip6tnl|gre|erspan|ip_vti|ip6_vti|ip6gre|gretap)/.test(c)), []);
  // What starts the scan in the place of its command is what runs: one that only fails gives no result.
  await assert.rejects(runScan({ scan: "secrets", src: { repo: p.repo, sha: p.sha }, gitleaks }, { within: ["/bin/false"] }), { code: "scan_failed" });
});

test("AT19: a fetch that its remote never answers ends at its deadline, with every program that holds the token", async () => {
  const p = project(), mark = `mark-${process.pid}`, held = new Set();
  const stalls = createServer((k) => { held.add(k); k.on("error", () => {}); });
  open.push(stalls);
  await new Promise((r) => stalls.listen(0, "127.0.0.1", r));
  const alive = () => readdirSync("/proc").filter((x) => /^\d+$/.test(x)).filter((x) => { try { return readFileSync(`/proc/${x}/environ`, "latin1").includes(mark); } catch { return false; } });
  const from = Date.now();
  const clone = assert.rejects(cloneCommits(join(root, "stalled.git"), { url: `http://127.0.0.1:${stalls.address().port}/a.git`, env: { DEVOS_TEST_TOKEN: mark } }, [p.sha], { protocols: "http", timeoutMs: 3_000 }), { code: "scan_failed" });
  for (let i = 0; i < 50 && held.size === 0; i += 1) await new Promise((r) => setTimeout(r, 50));
  assert.ok(held.size > 0 && alive().length > 1, "the fetch and its helpers were running");
  await clone;
  assert.ok(Date.now() - from < 15_000);
  for (let i = 0; i < 50 && alive().length > 0; i += 1) await new Promise((r) => setTimeout(r, 100));
  assert.deepEqual(alive(), []);
  for (const k of held) k.destroy();
});

test("AT19: a request that is not exactly one is refused and starts nothing; an answer that is not one is none", async () => {
  const p = project(), s = await service({ shop: p }), good = ask(p, { checks: only("F2-1") });
  const line = (v) => `${JSON.stringify(v)}\n`;
  const bad = [{ ...good, sha: "main" }, { ...good, since: "v1" }, { ...good, project: "../x" }, { ...good, project: "-x" }, { ...good, checks: [] }, { ...good, more: 1 }, { ...good, env: ["A B"] },
    { ...good, checks: [...good.checks, ...good.checks] }, { ...good, checks: [{ ...good.checks[0], module: "../.." }] }, { ...good, checks: [{ ...good.checks[0], how: "x" }] },
    { ...good, approved: [{ name: "a", versions: [], licence: "MPL-2.0" }] }, { ...good, approved: [{ name: "a", versions: ["^1"], licence: "MPL-2.0" }] }, null, []];
  for (const b of bad) {
    assert.equal(parseScanRequest(b), null, JSON.stringify(b));
    assert.equal(await raw(s.path, line(b)), line({ state: "refused" }));
    assert.throws(() => askScans(s.path, b), { code: "bad_input" });
  }
  assert.equal(await raw(s.path, "{\n"), line({ state: "refused" }));
  assert.equal(await raw(s.path, `${line(good)}x`), line({ state: "refused" }));
  assert.equal(await raw(s.path, "x".repeat(MAX_REQUEST + 1)), line({ state: "refused" }));
  assert.deepEqual(s.log, []);

  const done = await until(s.path, good);
  assert.deepEqual(parseScanAnswer(done, good), done);
  const r = done.results[0];
  for (const v of [{ ...done, results: [] }, { ...done, results: [r, r] }, { ...done, results: [{ ...r, check: "F1-1" }] }, { ...done, results: [{ ...r, total: 1 }] }, { ...done, results: [{ ...r, ok: false }] },
    { ...done, tests: [{ check: "F2-2", reason: "test_changed" }] }, { ...done, state: "running" }, { state: "outage", cause: "x" }, { state: "ready" }, null]) assert.equal(parseScanAnswer(v, good), null, JSON.stringify(v));
  assert.equal(parseScanAnswer({ ...done, results: [{ ...r, check: "SM-14-F1" }] }, { ...good, checks: [{ id: "SM-14-F1", module: "SM-14", how: "auto" }] }), null, "a licence result without its report");

  const none = { state: "no_answer" };
  assert.deepEqual(await askScans(join(root, "nobody"), good), none);
  for (const [i, say] of [(k) => k.end(), (k) => k.end(line(done).slice(0, -1)), (k) => k.end(line(done).slice(0, 40)), () => {}].entries()) {
    const path = join(root, `odd${i}`), server = createServer((k) => { k.on("error", () => {}); k.once("data", () => say(k)); });
    open.push(server);
    await listen(server, path);
    assert.deepEqual(await askScans(path, good, { timeoutMs: 500 }), none);
  }
});
