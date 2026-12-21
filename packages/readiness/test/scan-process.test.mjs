// S6-c1 acceptance test AT15 (docs/modules/S6.md): scans under limits that the kernel holds, with the real gitleaks, and
// with programs in its place that take more than they may.
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { install } from "../../../scripts/security/install-gitleaks.mjs";
import { project, root } from "./project.mjs";
import { dependencyScan, migrationScan } from "../dist/change-scan.js";
import { MAX_MEMORY, runScan } from "../dist/scan-process.js";
import { floorScan, secretScan } from "../dist/source-scan.js";

const at = (p) => fileURLToPath(new URL(`../../../${p}`, import.meta.url));
const FLOOR_CHECK = at("scripts/template/floor-check.mjs");
const TEMPLATE = at("templates/golden-path");
const letters = (n, seed) => Array.from({ length: n }, (_, i) => "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"[(seed * (i + 3) * 7 + i * i) % 32]).join("");
const SECRET = `${"AK"}${"IA"}${letters(16, 5)}`;

let gitleaks;
before(async () => { gitleaks = await install(); });

let n = 0;
/** A program that stands in for gitleaks. */
function program(body) {
  const file = join(root, `tool${n += 1}`);
  writeFileSync(file, `#!/bin/sh\n${body}\n`);
  chmodSync(file, 0o755);
  return file;
}
const bytes = (p) => ({ repo: p.repo, sha: p.sha });
/** Runs `use` with a temporary folder of its own, and says what is left in it. */
async function tidy(use) {
  const was = process.env.TMPDIR, dir = mkdtempSync(join(root, "tmp-"));
  process.env.TMPDIR = dir;
  try { await use(dir); } finally { if (was === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = was; }
  return readdirSync(dir);
}
/** The processes that have `mark` in their environment. */
const alive = (mark) => readdirSync("/proc").filter((p) => /^\d+$/.test(p)).filter((p) => { try { return readFileSync(`/proc/${p}/environ`, "latin1").includes(mark); } catch { return false; } });

test("AT15: a scan in a process of its own gives what the scan itself gives, and leaves nothing behind", async () => {
  const p = project({ steps: [(s) => { s.put("src/pay.mjs", `const k = "${SECRET}";\n`); s.put("src/raw.mjs", "fetch(1);\n"); s.put("public/app.js", "alert(process.env.TOKEN);\n"); s.put("migrations/0009_drop.sql", "DROP TABLE users;\n"); }] });
  const left = await tidy(async () => {
    const secrets = await runScan({ scan: "secrets", src: bytes(p), gitleaks });
    assert.deepEqual(secrets, await secretScan(p, gitleaks));
    assert.deepEqual(secrets.findings.map((f) => f.file), ["src/pay.mjs"]);
    const floor = await runScan({ scan: "floor", src: bytes(p), floorCheck: FLOOR_CHECK, template: TEMPLATE });
    assert.deepEqual(floor, await floorScan(p, FLOOR_CHECK, TEMPLATE));
    assert.deepEqual([floor.clients.findings[0].file, floor.browser.findings[0].file], ["src/raw.mjs", "public/app.js"]);
    // The template's path reaches the scan: a changed safe-fetch is a finding there too.
    const own = project({ steps: [(s) => s.put("src/safe-fetch.mjs", "export const raw = (u) => fetch(u);\n")] });
    assert.deepEqual((await runScan({ scan: "floor", src: bytes(own), floorCheck: FLOOR_CHECK, template: TEMPLATE })).clients.findings.map((f) => f.rule), ["safe_fetch_changed"]);
    const migrationsCheck = at("templates/golden-path/addons/SM-06/files/src/migrations-check.mjs");
    const moves = await runScan({ scan: "migrations", src: bytes(p), since: null, migrationsCheck });
    assert.deepEqual(moves, await migrationScan(p, null, migrationsCheck));
    assert.deepEqual([moves.ok, moves.findings[0].file], [false, "migrations/0009_drop.sql"]);
    const locked = project({ select: ["SM-14"] });
    const tools = { depsCheck: at("templates/golden-path/addons/SM-14/files/scripts/deps-check.mjs"), licenceCheck: at("scripts/security/licence-check.mjs"), licencePolicy: at("docs/security/licence-policy.json") };
    assert.deepEqual(await runScan({ scan: "dependencies", src: bytes(locked), tools }), await dependencyScan(locked, tools));
    await assert.rejects(runScan({ scan: "secrets", src: { repo: p.repo, sha: "main" }, gitleaks }), { name: "ReadinessError", code: "bad_input" });
    await assert.rejects(runScan({ scan: "image", input: { image: "app:latest", env: [] }, tools: { gitleaks } }), { code: "bad_input" });
    await assert.rejects(runScan({ scan: "secrets", src: { repo: p.repo, sha: "d".repeat(40) }, gitleaks }), { code: "scan_failed" });
  });
  assert.deepEqual(left, []);
});

test("AT15: a small file that makes gitleaks take gigabytes is no result, and takes neither the memory nor the disk", async () => {
  const word = `${"AK"}${"IA"}${"ABCDEFGH23456723"} `;
  const p = project({ steps: [(s) => s.put("a.txt", word.repeat(Math.ceil((3 * 2 ** 20) / word.length)))] });
  const seen = join(root, "peak");
  // Stands in front of the real one and tells the most memory it held.
  const watched = program(`"${gitleaks}" "$@" & p=$!
peak=0
while kill -0 $p 2>/dev/null; do m=$(awk '/VmHWM/{print $2}' /proc/$p/status 2>/dev/null); [ "\${m:-0}" -gt $peak ] && peak=$m; sleep 0.1; done
echo $peak > ${seen}
wait $p`);
  const left = await tidy(() => assert.rejects(runScan({ scan: "secrets", src: bytes(p), gitleaks: watched }), { code: "scan_failed" }));
  assert.deepEqual(left, []);
  const peak = Number(readFileSync(seen, "utf8"));
  // Without a limit it holds 1.8 GB. The kernel counts by whole mappings, so a program can end a little above its limit.
  assert.ok(peak > 100_000 && peak < 1.25 * 1024 * 1024, `gitleaks held ${peak} KiB`);
});

test("AT15: the limits hold for gitleaks itself, for the scan, and for what either starts", async () => {
  const p = project({ steps: [(s) => s.put("a.txt", "a\n")] });
  const told = join(root, "limits");
  const tells = program(`cat /proc/self/limits > ${told}; cat /proc/$PPID/limits > ${told}-scan; exit 3`);
  const limit = (file, name) => Number(new RegExp(`^${name}\\s+(\\d+)\\s+(\\d+)`, "m").exec(readFileSync(file, "utf8"))[2]);
  await assert.rejects(runScan({ scan: "secrets", src: bytes(p), gitleaks: tells }), { code: "scan_failed" });
  assert.deepEqual([limit(told, "Max data size"), limit(told, "Max file size")], [2 ** 30, 64 * 2 ** 20 + 512]);
  assert.deepEqual([limit(`${told}-scan`, "Max data size"), limit(`${told}-scan`, "Max file size")], [MAX_MEMORY, 4 * 2 ** 30]);
  // Called without a process of its own, gitleaks has its limits all the same.
  await assert.rejects(secretScan(p, tells), { code: "scan_failed" });
  assert.equal(limit(told, "Max data size"), 2 ** 30);
  // A report over its limit is cut off by the kernel, so it never fills the disk.
  const size = join(root, "size");
  const writes = program(`for a in "$@"; do r=$a; done\nhead -c 200000000 /dev/zero > "$r"\nstat -c %s "$r" > ${size}\nexit 0`);
  await assert.rejects(runScan({ scan: "secrets", src: bytes(p), gitleaks: writes }), { code: "scan_failed" });
  assert.equal(Number(readFileSync(size, "utf8")), 64 * 2 ** 20 + 512);
  // A caller's lower limit holds for both, and an ordinary repo still passes under it.
  await assert.rejects(runScan({ scan: "secrets", src: bytes(p), gitleaks: tells }, { memory: 512 * 2 ** 20 }), { code: "scan_failed" });
  assert.deepEqual([limit(told, "Max data size"), limit(`${told}-scan`, "Max data size")], [2 ** 29, 2 ** 29]);
  assert.equal((await runScan({ scan: "secrets", src: bytes(p), gitleaks }, { memory: 512 * 2 ** 20 })).ok, true);
  // A limit that the scan's own process meets is no result either: the file is read whole, and is larger than that.
  const large = project({ steps: [(s) => s.put("big.txt", "0123456789abcde\n".repeat(8 * 2 ** 20))] });
  await assert.rejects(runScan({ scan: "floor", src: bytes(large), floorCheck: FLOOR_CHECK, template: TEMPLATE }, { memory: 100 * 2 ** 20 }), { code: "scan_failed" });
  assert.equal((await runScan({ scan: "floor", src: bytes(large), floorCheck: FLOOR_CHECK, template: TEMPLATE })).clients.ok, true);
});

test("AT15: at the deadline the scan and all that it started are ended, and its files are gone", async () => {
  const p = project({ steps: [(s) => s.put("a.txt", "a\n")] });
  let mark;
  const left = await tidy(async (dir) => {
    mark = dir;
    const started = join(root, "started");
    const hangs = program(`sleep 300 & echo $! > ${started}; wait`);
    const from = Date.now();
    const scan = assert.rejects(runScan({ scan: "secrets", src: bytes(p), gitleaks: hangs }, { timeoutMs: 4_000 }), (e) => e.code === "scan_failed" && /in time/.test(e.message));
    await scan;
    assert.ok(existsSync(started), "the program was running");
    assert.ok(Date.now() - from < 20_000);
  });
  assert.deepEqual(left, []);
  for (let i = 0; i < 50 && alive(mark).length > 0; i += 1) await new Promise((r) => setTimeout(r, 100));
  // Ended: gone, or dead and not yet collected, as it stays in a container whose first process collects nothing.
  const state = `/proc/${readFileSync(join(root, "started"), "utf8").trim()}/stat`;
  assert.ok(!existsSync(state) || /\) [ZX] /.test(readFileSync(state, "utf8")));
  assert.deepEqual(alive(mark), []);
});

test("AT15: a scan sees none of DevOS's own variables, and its caller is not held up", async () => {
  const p = project({ steps: [(s) => s.put("big.txt", "0123456789abcde\n".repeat(512 * 1024))] });
  const told = join(root, "environ");
  process.env.DEVOS_TEST_ONLY = "not for a scan";
  let late = 0, last = Date.now();
  const t = setInterval(() => { late = Math.max(late, Date.now() - last); last = Date.now(); }, 20);
  try {
    await assert.rejects(runScan({ scan: "secrets", src: bytes(p), gitleaks: program(`tr '\\0' '\\n' < /proc/$PPID/environ > ${told}; exit 3`) }), { code: "scan_failed" });
  } finally { clearInterval(t); delete process.env.DEVOS_TEST_ONLY; }
  assert.match(readFileSync(told, "utf8"), /^TMPDIR=/m);
  assert.doesNotMatch(readFileSync(told, "utf8"), /DEVOS_TEST_ONLY/);
  assert.ok(late < 500, `held up for ${late} ms`);
});
