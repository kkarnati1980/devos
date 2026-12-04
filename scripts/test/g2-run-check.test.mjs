// DEVOS-261 (docs/modules/G2-run.md part 2, AT6): the g2-run server check against a fake `docker`, and the cross-check
// of its jq port of g2Phase against the built one (apps/api/dist, built by `pnpm -r test` before this suite runs).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, symlinkSync, existsSync, chmodSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { g2Phase, G2_APPROVE, G2_REJECT } from "../../apps/api/dist/g2-run.js";

const root = new URL("../../", import.meta.url).pathname;
const CHECK = join(root, "scripts/server/checks/g2-run.sh");
const ID = "abcdef012345";
const P = "11111111-2222-4333-8444-555555555555";

const FAKE = `#!/usr/bin/env bash
echo "$*" >> "$FAKE_DIR/docker.log"
case "$1" in
  ps) if [[ -n "\${FAKE_PS_RAW+x}" ]]; then printf '%b' "$FAKE_PS_RAW"; elif [[ -n "\${FAKE_PS:-}" ]]; then printf '%b\\n' "$FAKE_PS"; fi; exit "\${FAKE_PS_RC:-0}" ;;
  exec) [[ -n "\${FAKE_BIG:-}" ]] && { printf '{%*s\\n' "$FAKE_BIG" ''; exit 0; }
        case "\${FAKE_NUL:-}" in
          end) printf '%s\\0\\n' "$FAKE_OUT" ;;
          start) printf '\\0%s\\n' "$FAKE_OUT" ;;
          mid) printf '%s\\0%s\\n' "\${FAKE_OUT:0:20}" "\${FAKE_OUT:20}" ;;
          *) printf '%s\\n' "$FAKE_OUT" ;;
        esac; exit "\${FAKE_RC:-0}" ;;
esac
exit 0
`;

function bin({ docker = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "g2c-"));
  for (const tool of ["bash", "grep", "head", "timeout", "jq", "tr"]) {
    for (const d of ["/usr/bin", "/bin"]) if (existsSync(join(d, tool))) { try { symlinkSync(join(d, tool), join(dir, tool)); } catch {} break; }
  }
  if (docker) { writeFileSync(join(dir, "docker"), FAKE); chmodSync(join(dir, "docker"), 0o755); }
  return dir;
}
function run(out, rc, env = {}, opts = {}) {
  const dir = bin(opts);
  const r = spawnSync(join(dir, "bash"), [CHECK], { env: { PATH: dir, FAKE_DIR: dir, FAKE_PS: ID, FAKE_OUT: out, FAKE_RC: String(rc), ...env }, encoding: "utf8", timeout: 30_000 });
  const log = existsSync(join(dir, "docker.log")) ? readFileSync(join(dir, "docker.log"), "utf8") : "";
  rmSync(dir, { recursive: true, force: true }); // Codex PR293-r1: no fixture is left behind
  return { code: r.status, out: r.stdout, log };
}

const ev = (o = {}) => ({ stage: "building", owned: true, cards: { [G2_APPROVE]: "pending", [G2_REJECT]: "pending" }, tasks: { [G2_APPROVE]: "blocked", [G2_REJECT]: "blocked" }, linearProjectRows: 0, linearActive: 0, ...o });
/** A line exactly as the CLI prints it: `{command, ...g2Report}`. */
const line = (e) => JSON.stringify({ command: "step", ...g2Phase(e), projectId: P, ...e });
const DONE = ev({ stage: "purged", cards: { [G2_APPROVE]: "approved", [G2_REJECT]: "rejected" }, tasks: { [G2_APPROVE]: "ready", [G2_REJECT]: "blocked" }, linearProjectRows: 1, linearActive: 0, scanHits: 0, scanErrors: 0 });

test("AT6: exit 0 on done, 1 on fail-*, 3 while waiting; the output is exactly the report line", () => {
  const cases = [
    [DONE, 0],
    [ev(), 3],
    [{ ...DONE, stage: "archived", scanHits: undefined, scanErrors: undefined }, 3],
    [{ ...DONE, cards: { [G2_APPROVE]: "rejected", [G2_REJECT]: "rejected" } }, 1],
    [{ ...DONE, scanHits: 2 }, 1],
    // Codex PR287-r3: g2Evidence writes a malformed stored count as -1; that line is accepted as the failure it is.
    [{ ...DONE, scanHits: -1 }, 1],
    // Pre-review: counts are not capped below the safe-integer range.
    [{ ...DONE, stage: "archived", scanHits: undefined, scanErrors: undefined, linearProjectRows: 1_000_000_000 }, 3],
    [{ ...DONE, scanHits: 9007199254740991 }, 1],
  ];
  for (const [e, want] of cases) {
    const clean = JSON.parse(JSON.stringify(e));
    const l = line(clean);
    const r = run(l, want);
    assert.deepEqual([r.code, r.out], [want, `${l}\n`], l);
    assert.match(r.log, /exec abcdef012345 node deploy\/with-db-url\.mjs node apps\/api\/dist\/g2-run-cli\.js step/);
  }
  for (const [l, want] of [
    ['{"command":"step","phase":"not-seeded","code":"g2-run-off","exit":3}', 3],
    ['{"command":"step","phase":"fail","code":"fail-slug-taken","exit":1}', 1],
    ['{"command":"step","error":"g2-run-error"}', 1],
    ['{"command":"step","error":"g2-run-outcome-unknown"}', 1],
  ]) assert.deepEqual([run(l, want).code, run(l, want).out], [want, `${l}\n`], l);
});

test("AT6: skipped (3) without docker or without a running API container", () => {
  assert.equal(run("", 0, {}, { docker: false }).code, 3);
  assert.equal(run("", 0, { FAKE_PS: "" }).code, 3);
});

test("AT6: without jq or tr on the server the check fails (1), it does not skip", () => {
  for (const missing of ["jq", "tr"]) {
    const dir = bin();
    rmSync(join(dir, missing));
    const r = spawnSync(join(dir, "bash"), [CHECK], { env: { PATH: dir, FAKE_DIR: dir, FAKE_PS: ID, FAKE_OUT: line(DONE), FAKE_RC: "0" }, encoding: "utf8" });
    rmSync(dir, { recursive: true, force: true });
    assert.equal(r.status, 1, missing);
    assert.ok(!r.stdout.includes("{"), missing);
  }
});

test("AT6: a tr or head that passes the line on but exits non-zero is a failure, even with a valid exit code (Codex PR293-r2, r3)", () => {
  // Codex PR293-r3: a tr exiting 3 after a valid waiting line must not pass as the CLI's own "waiting" exit 3.
  const waiting = line(ev());
  for (const [tool, code, out, rc] of [["tr", 3, waiting, "3"], ["tr", 5, line(DONE), "0"], ["tr", 1, line({ ...DONE, scanHits: 2 }), "1"], ["head", 3, waiting, "3"]]) {
    const dir = bin();
    rmSync(join(dir, tool));
    const real = [`/usr/bin/${tool}`, `/bin/${tool}`].find((p) => existsSync(p));
    // It fails only in the docker exec pipeline (once the fake docker has logged the exec), so the exec path is the one tested.
    writeFileSync(join(dir, tool), `#!/usr/bin/env bash\n"${real}" "$@"; rc=$?\ngrep -q '^exec ' "$FAKE_DIR/docker.log" 2>/dev/null && exit ${code}\nexit $rc\n`); chmodSync(join(dir, tool), 0o755);
    const r = spawnSync(join(dir, "bash"), [CHECK], { env: { PATH: dir, FAKE_DIR: dir, FAKE_PS: ID, FAKE_OUT: out, FAKE_RC: rc }, encoding: "utf8" });
    rmSync(dir, { recursive: true, force: true });
    assert.equal(r.status, 1, `${tool} exit ${code}`);
    assert.match(r.stdout, /^g2-run: the CLI's output could not be read \(exit status docker\/head\/tr: \d+\/\d+\/\d+\)\n$/, `${tool} exit ${code}`);
  }
  // The same rule in the docker ps pipeline: a tr or head that fails there is a failure, not a listing.
  for (const tool of ["tr", "head"]) {
    const dir = bin();
    rmSync(join(dir, tool));
    const real = [`/usr/bin/${tool}`, `/bin/${tool}`].find((p) => existsSync(p));
    writeFileSync(join(dir, tool), `#!/usr/bin/env bash\n"${real}" "$@"; exit 3\n`); chmodSync(join(dir, tool), 0o755);
    const r = spawnSync(join(dir, "bash"), [CHECK], { env: { PATH: dir, FAKE_DIR: dir, FAKE_PS: ID, FAKE_OUT: line(DONE), FAKE_RC: "0" }, encoding: "utf8" });
    const log = existsSync(join(dir, "docker.log")) ? readFileSync(join(dir, "docker.log"), "utf8") : "";
    rmSync(dir, { recursive: true, force: true });
    assert.equal(r.status, 1, tool);
    assert.equal(r.stdout, `g2-run: docker ps failed (exit status docker/head/tr: ${tool === "head" ? "0/3/0" : "0/0/3"})\n`, tool);
    assert.ok(!log.includes("exec "), tool);
  }
});

test("AT6: a validator that prints a verdict but exits non-zero is a failure (Codex PR293-r1)", () => {
  const dir = bin();
  rmSync(join(dir, "jq"));
  // A jq that runs the real one, then exits 5: its "ok 0" must not count.
  const real = ["/usr/bin/jq", "/bin/jq"].find((p) => existsSync(p));
  writeFileSync(join(dir, "jq"), `#!/usr/bin/env bash\n"${real}" "$@"; exit 5\n`); chmodSync(join(dir, "jq"), 0o755);
  const r = spawnSync(join(dir, "bash"), [CHECK], { env: { PATH: dir, FAKE_DIR: dir, FAKE_PS: ID, FAKE_OUT: line(DONE), FAKE_RC: "0" }, encoding: "utf8" });
  rmSync(dir, { recursive: true, force: true });
  assert.equal(r.status, 1);
  assert.match(r.stdout, /^g2-run: the report line was not accepted \(the validator failed\)\n$/);
});

test("AT6: a docker ps error or an odd listing is a failure, never a skip (Codex PR291-r3)", () => {
  for (const env of [{ FAKE_PS_RC: "1", FAKE_PS: "" }, { FAKE_PS_RC: "124", FAKE_PS: "" }, { FAKE_PS_RC: "1" }, { FAKE_PS: "not-an-id" },
    // Codex PR291-r4: the whole listing is judged, not its first line.
    { FAKE_PS: `${ID}\\nnot-an-id` }, { FAKE_PS: `${ID}\\n\\n${ID}` }, { FAKE_PS: `${ID}\\n${ID} x` }, { FAKE_PS: `${ID}\\r` },
    { FAKE_PS: `${ID}\\0` }, { FAKE_PS: `abc\\0def012345` }, { FAKE_PS: ` ${ID}` }, { FAKE_PS: ID.toUpperCase() },
    // Pre-review of r5: trailing blank lines, blank-only output and a missing final newline, exactly as printed.
    { FAKE_PS_RAW: `${ID}\\n\\n` }, { FAKE_PS_RAW: `${ID}\\n\\n\\n` }, { FAKE_PS_RAW: "\\n" }, { FAKE_PS_RAW: "\\n\\n\\n" }, { FAKE_PS_RAW: ID },
    { FAKE_PS_RAW: `${ID}\\n${ID}` }, { FAKE_PS_RAW: `${ID}\\n.0` }]) {
    const r = run(line(DONE), 0, env);
    assert.equal(r.code, 1, JSON.stringify(env));
    assert.ok(!r.log.includes("exec "), `no exec after a failed listing: ${JSON.stringify(env)}`);
  }
});

test("AT6: a listing of only container ids is accepted, and the first id is the one used (Codex PR291-r4)", () => {
  const other = "0123456789ab";
  for (const ps of [`${ID}\\n`, `${ID}\\n${other}\\n`, `${ID}\\n${other}\\n${"f".repeat(64)}\\n`]) {
    const r = run(line(DONE), 0, { FAKE_PS_RAW: ps });
    assert.equal(r.code, 0, ps);
    assert.match(r.log, new RegExp(`^exec .*\\b${ID}\\b`, "m"), ps);
    assert.ok(!r.log.includes(`exec ${other}`) && !new RegExp(`exec .*\\b${other}\\b`).test(r.log), ps);
  }
});

test("AT6: tool output is bounded in bytes before it is held, and too much of it fails (Codex PR291-r5)", () => {
  // 20 MB from the CLI: refused with the fixed message, never printed, without holding it all.
  const big = run(line(DONE), 0, { FAKE_BIG: String(20_000_000) });
  assert.equal(big.code, 1);
  assert.match(big.out, /^g2-run: the report line was not accepted/);
  assert.ok(big.out.length < 200);
  // Just over the line limit (4001 characters and a newline) is refused too.
  assert.equal(run(line(DONE), 0, { FAKE_BIG: "4000" }).code, 1);
  // A listing longer than 100 full-length ids (6,500 bytes) is refused before any docker exec.
  const many = Array.from({ length: 101 }, (_, i) => i.toString(16).padStart(64, "0")).join("\\n") + "\\n";
  const r = run(line(DONE), 0, { FAKE_PS_RAW: many });
  assert.equal(r.code, 1);
  assert.ok(!r.log.includes("exec "));
  const hundred = Array.from({ length: 100 }, (_, i) => i.toString(16).padStart(64, "0")).join("\\n") + "\\n";
  assert.equal(run(line(DONE), 0, { FAKE_PS_RAW: hundred }).code, 0, "100 ids of 64 characters (6,500 bytes) fit");
  // Both docker calls pipe into head -c before anything holds their output.
  const src = readFileSync(CHECK, "utf8");
  assert.match(src, /docker ps [^\n]*2>\/dev\/null \| head -c 6501 \| tr/);
  assert.match(src, /g2-run-cli\.js step 2>\/dev\/null \| head -c 4002 \| tr '\\000' '\\001'; printf 'rc=%s' "\$\{PIPESTATUS\[\*\]\}"; \} \)"/);
});

test("AT6: a line that disagrees with its exit, its evidence, or its shape fails, and is not printed", () => {
  const d = JSON.parse(line(DONE));
  const bad = [
    [JSON.stringify(d), 3], // the CLI's exit differs from the line's
    [JSON.stringify({ ...d, phase: "waiting-purge", code: "waiting-purge", exit: 3 }), 3], // phase contradicts the evidence
    [JSON.stringify({ ...d, linearActive: 1 }), 0], // evidence changed, phase kept
    [JSON.stringify({ ...d, tasks: { ...d.tasks, [G2_REJECT]: "ready" } }), 0],
    [JSON.stringify({ ...d, cards: { [G2_APPROVE]: "approved" } }), 0], // tasks and cards disagree on keys
    [JSON.stringify({ ...d, extra: 1 }), 0],
    [JSON.stringify({ ...d, scanErrors: undefined }), 0], // one scan count without the other
    [JSON.stringify({ ...d, owned: false }), 0],
    [JSON.stringify({ ...d, projectId: "x" }), 0],
    [JSON.stringify({ ...d, stage: "gone" }), 0],
    [JSON.stringify({ ...d, cards: { ...d.cards, [G2_APPROVE]: "yes" } }), 0],
    [JSON.stringify({ ...d, command: "report" }), 0],
    [JSON.stringify(d).replace('"linearProjectRows":1', '"linearProjectRows":1.0'), 0],
    [JSON.stringify(d).replace('"linearActive":0', '"linearActive":-0'), 0],
    [JSON.stringify(d).replace('"scanHits":0', '"scanHits":"0"'), 0],
    [JSON.stringify(d).replace('{', '{ '), 0], // not the CLI's exact form
    ['{"command":"step","phase":"not-seeded","code":"g2-run-off","exit":3,"projectId":"' + P + '"}', 3],
    ['{"command":"step","phase":"fail","code":"fail-slug-taken","exit":1,"stage":"building"}', 1],
    ['{"command":"step","phase":"not-seeded","code":"anything","exit":3}', 3],
    ['{"command":"step","error":"connect failed"}', 1],
    ['{"command":"step","error":"g2-run-error"}', 3],
    ["not json", 1],
    ["", 1],
    // Codex PR291-r1: the whole stdout is exactly one line; a second line, a blank line or leading output is refused.
    [`${JSON.stringify(d)}\n${JSON.stringify({ ...d, phase: "fail", code: "fail-wrong-answer", exit: 1 })}`, 0],
    [`${JSON.stringify(d)}\nnoise`, 0],
    [`${JSON.stringify(d)}\n`, 0],
    [`noise\n${JSON.stringify(d)}`, 0],
    [`\n${JSON.stringify(d)}`, 0],
    // Codex PR291-r1: an escaped trailing newline in projectId does not pass the UUID shape (\z, not $).
    [JSON.stringify({ ...d, projectId: `${P}\n` }), 0],
    [JSON.stringify({ ...d, projectId: `${P}x` }), 0],
    // Pre-review (r4): a reordered line is not the CLI's output, at the top level, in cards or tasks, or in the short forms.
    [JSON.stringify(Object.fromEntries(Object.entries(d).reverse())), 0],
    [JSON.stringify({ ...d, cards: Object.fromEntries(Object.entries(d.cards).reverse()) }), 0],
    [JSON.stringify({ ...d, tasks: Object.fromEntries(Object.entries(d.tasks).reverse()) }), 0],
    [JSON.stringify((({ command, phase, ...rest }) => ({ phase, command, ...rest }))(d)), 0],
    ['{"command":"step","exit":3,"code":"g2-run-off","phase":"not-seeded"}', 3],
    ['{"error":"g2-run-error","command":"step"}', 1],
    // Codex PR291-r3: a count the CLI cannot print (above Number.MAX_SAFE_INTEGER; g2Evidence writes -1) is refused,
    // even with the matching fail-bad-count result.
    [JSON.stringify({ ...d, scanHits: 9007199254740992, phase: "fail", code: "fail-bad-count", exit: 1 }), 1],
    [JSON.stringify({ ...d, linearActive: 9999999999999999, phase: "fail", code: "fail-bad-count", exit: 1 }), 1],
  ];
  // Codex PR291-r2: a NUL byte anywhere in stdout (bash would drop it silently) is refused, never stripped.
  for (const at of ["end", "start", "mid"]) {
    const r = run(JSON.stringify(d), 0, { FAKE_NUL: at });
    assert.equal(r.code, 1, at);
    assert.ok(!r.out.includes("{"), at);
  }
  for (const [l, rc] of bad) {
    const r = run(l, rc);
    assert.equal(r.code, 1, l);
    assert.ok(!r.out.includes("{"), `nothing of the line is printed: ${l}`);
  }
});

/** The jq port, exactly as the check defines it. */
const PORT = readFileSync(CHECK, "utf8").match(/read -r -d '' G2PHASE <<'JQ'\n([\s\S]*?)\nJQ\n/)[1];

test("AT6 cross-check: the check's jq port of g2Phase equals the built g2Phase on every row of the evidence table", () => {
  const CARD = [undefined, "pending", "approved", "rejected", "expired", "unknown", "APPROVED"];
  const TASK = ["blocked", "ready", "running", "missing", "unknown"];
  const rows = [];
  for (const stage of ["building", "archived", "purged", "unknown", "gone"])
    for (const owned of [true, false])
      for (const ok of CARD) for (const okT of TASK)
        for (const no of CARD) for (const noT of TASK)
          for (const [linearProjectRows, linearActive] of [[0, 0], [0, 2], [1, 0], [1, 3], [1, -1], [-1, 0], [1_000_000_000, 0], [1, 9007199254740991]])
            for (const scan of [null, [0, 0], [1, 0], [0, 1], [-1, 0], [0, null]]) {
              if ((ok === undefined && okT !== "blocked") || (no === undefined && noT !== "blocked")) continue;
              const cards = {}; const tasks = {};
              if (ok !== undefined) { cards[G2_APPROVE] = ok; tasks[G2_APPROVE] = okT; }
              if (no !== undefined) { cards[G2_REJECT] = no; tasks[G2_REJECT] = noT; }
              rows.push({ stage, owned, cards, tasks, linearProjectRows, linearActive, ...(scan ? (scan[1] === null ? { scanHits: scan[0] } : { scanHits: scan[0], scanErrors: scan[1] }) : {}) });
            }
  // Pre-review (r4): every stage and every task status the TS lists hold, so the port's value lists are compared on all of them.
  for (const stage of ["intake", "provisioning", "building", "preview", "live", "archived", "purged"])
    for (const t of ["blocked", "ready", "running", "done", "failed", "deadlocked", "missing"])
      for (const c of ["pending", "approved", "rejected", "expired"])
        rows.push({ stage, owned: true, cards: { [G2_APPROVE]: c, [G2_REJECT]: "rejected" }, tasks: { [G2_APPROVE]: t, [G2_REJECT]: t }, linearProjectRows: 1, linearActive: 0, scanHits: 0, scanErrors: 0 });
  assert.ok(rows.length > 20_000, String(rows.length));
  const r = spawnSync("jq", ["-c", `${PORT}\ng2phase`], { input: rows.map((x) => JSON.stringify(x)).join("\n"), encoding: "utf8", maxBuffer: 1 << 28 });
  assert.equal(r.status, 0, r.stderr);
  const got = r.stdout.trim().split("\n").map((x) => JSON.parse(x));
  assert.equal(got.length, rows.length);
  let diff = 0;
  for (let i = 0; i < rows.length; i++) if (JSON.stringify(got[i]) !== JSON.stringify(g2Phase(rows[i]))) { if (diff++ < 3) assert.fail(`row ${JSON.stringify(rows[i])}: jq ${JSON.stringify(got[i])} vs ${JSON.stringify(g2Phase(rows[i]))}`); }
  assert.equal(diff, 0);
  // Every code g2Phase can return is reached by the table (so the port is compared on all of them).
  const codes = new Set(got.map((x) => x.code));
  for (const c of ["pass", "waiting-cards", "waiting-linear", "archived-before-linear", "waiting-purge", "fail-slug-taken", "fail-unknown-status", "fail-bad-count", "fail-card-expired", "fail-task-not-blocked", "fail-wrong-answer", "fail-task-not-ready", "fail-scan-leftovers", "fail-cards-missing", "fail-purged-before-cards", "fail-linear-never-created", "fail-linear-still-active", "fail-scan-missing", "fail-linear-orphan-rows"]) assert.ok(codes.has(c), c);
});

test("AT6: the check accepts exactly the CLI's fixed error codes (no drift from G2_ERRORS)", async () => {
  const { G2_ERRORS } = await import("../../apps/api/dist/g2-run-cli.js");
  assert.ok(readFileSync(CHECK, "utf8").includes(`(${JSON.stringify([...G2_ERRORS]).replaceAll(",", ", ")} | index([$v.error])`));
});

test("AT6: the check's own bounds are fixed and stay under the server agent's 120 s (Codex PR291-r1)", () => {
  const src = readFileSync(CHECK, "utf8");
  assert.ok(!/\$\{?G2_[A-Z_]*SECONDS/.test(src), "no environment override of a bound");
  const bounds = [...src.matchAll(/timeout -k (\d+) (\d+) docker/g)].map((m) => Number(m[1]) + Number(m[2]));
  assert.equal(bounds.length, 2, "docker ps and docker exec are both bounded");
  assert.ok(bounds.reduce((a, b) => a + b, 0) <= 117, String(bounds));
  // The exec bound stays above the CLI's own 109 s bound (G2-run.md decision 3 and "The deadline reports, it does not decide").
  assert.ok(Number(src.match(/timeout -k \d+ (\d+) docker exec/)[1]) > 109);
});
