// DEVOS-258 (docs/modules/G2-run.md, AT6): the G2 run server check on a fake `docker`.
// Fake on PATH: `docker` (ps → one API id unless FAKE_API=0, exit FAKE_PS_RC; exec → prints FAKE_DIR/cli and exits
// FAKE_CLI_RC; anything else exits 99 and is recorded).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const CHECK = path.join(ROOT, "scripts/server/checks/g2-run.sh");
const P = "11111111-2222-4333-8444-555555555555";

function run({ cli = "", cliRc = 0, api = true, psRc = 0 } = {}) {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), "devos-g2run-"));
  fs.writeFileSync(path.join(bin, "cli"), cli);
  {
    fs.writeFileSync(path.join(bin, "docker"), `#!/usr/bin/env bash
echo "$*" >> "$FAKE_DIR/docker.args"
case "$1" in
  ps) [[ "$FAKE_API" == 1 ]] && echo abcdef123456; exit "$FAKE_PS_RC";;
  exec) cat "$FAKE_DIR/cli"; exit "$FAKE_CLI_RC";;
esac
exit 99
`);
    fs.chmodSync(path.join(bin, "docker"), 0o755);
  }
  const jq = ["/usr/bin/jq", "/usr/local/bin/jq", "/bin/jq"].find((p) => fs.existsSync(p));
  if (jq) fs.symlinkSync(jq, path.join(bin, "jq"));
  const r = spawnSync("bash", [CHECK], {
    env: { PATH: `${bin}:/usr/bin:/bin`, FAKE_DIR: bin, FAKE_API: api ? "1" : "0", FAKE_CLI_RC: String(cliRc), FAKE_PS_RC: String(psRc) },
    encoding: "utf8",
  });
  const args = fs.existsSync(path.join(bin, "docker.args")) ? fs.readFileSync(path.join(bin, "docker.args"), "utf8") : "";
  fs.rmSync(bin, { recursive: true, force: true });
  return { code: r.status, out: r.stdout + r.stderr, args };
}
const line = (o) => JSON.stringify(o) + "\n";
const cards = (a, b) => ({ "g2-run.approve-me": a, "g2-run.reject-me": b });
const DONE = { command: "step", phase: "done", code: "pass", exit: 0, projectId: P, cards: cards("approved", "rejected"), tasks: cards("ready", "blocked"), linearProjectRows: 1, linearActive: 0, scanHits: 0, scanErrors: 0 };

test("AT6: done is exit 0 and the output is exactly the report line; the step command runs in the API container", () => {
  const r = run({ cli: line(DONE), cliRc: 0 });
  assert.equal(r.code, 0, r.out);
  assert.equal(r.out, line(DONE), "only the validated report line");
  assert.match(r.args, /exec abcdef123456 node deploy\/with-db-url\.mjs node apps\/api\/dist\/g2-run-cli\.js step/);
});

test("AT6: fail-* is exit 1; waiting phases and not-seeded are exit 3; each prints only its report line", () => {
  const fo = { ...DONE, phase: "fail", code: "fail-wrong-answer", exit: 1, cards: cards("rejected", "rejected") };
  const f = run({ cli: line(fo), cliRc: 1 });
  assert.deepEqual([f.code, f.out], [1, line(fo)]);
  const wo = { command: "step", phase: "waiting-cards", code: "waiting-cards", exit: 3, projectId: P, cards: cards("pending", "pending"), tasks: cards("blocked", "blocked"), linearProjectRows: 0, linearActive: 0 };
  const w = run({ cli: line(wo), cliRc: 3 });
  assert.deepEqual([w.code, w.out], [3, line(wo)]);
  // Codex PR278-r3: every allowed waiting pair passes as a wait.
  for (const [c, t] of [[cards("approved", "pending"), cards("ready", "blocked")], [cards("pending", "rejected"), cards("blocked", "blocked")]]) {
    const o = { ...wo, cards: c, tasks: t };
    const x = run({ cli: line(o), cliRc: 3 });
    assert.deepEqual([x.code, x.out], [3, line(o)], JSON.stringify(o));
  }
  const wp = { ...DONE, phase: "waiting-purge", code: "waiting-purge", exit: 3, linearActive: 1 };
  delete wp.scanHits; delete wp.scanErrors;
  const p = run({ cli: line(wp), cliRc: 3 });
  assert.deepEqual([p.code, p.out], [3, line(wp)]);
  const oo = { command: "step", phase: "not-seeded", code: "g2-run-off", exit: 3 };
  const off = run({ cli: line(oo), cliRc: 3 });
  assert.deepEqual([off.code, off.out], [3, line(oo)]);
  const orphan = { ...DONE, phase: "fail", code: "fail-linear-orphan-rows", exit: 1, linearProjectRows: 0, linearActive: 2 };
  const or = run({ cli: line(orphan), cliRc: 1 });
  assert.deepEqual([or.code, or.out], [1, line(orphan)], "the orphan-rows failure is printed as its record");
  const so = { command: "step", phase: "fail", code: "fail-slug-taken", exit: 1 };
  const st = run({ cli: line(so), cliRc: 1 });
  assert.deepEqual([st.code, st.out], [1, line(so)]);
});

// "docker not installed" is not tested here: CI and dev hosts may have a real docker in /usr/bin.
test("AT6: no API container skips; a failed docker ps fails", () => {
  assert.equal(run({ api: false }).code, 3);
  assert.equal(run({ psRc: 1 }).code, 1);
});

test("AT6: a done that disagrees with its counts, its exit or the protocol is a fail, never a pass", () => {
  const bad = [
    [{ ...DONE, linearActive: 1 }, 0],
    [{ ...DONE, scanHits: 2 }, 0],
    [{ ...DONE, linearProjectRows: 0 }, 0],
    [{ ...DONE, code: "fail-x" }, 0],
    [{ ...DONE, exit: 3 }, 3],
    [DONE, 3],
    [{ ...DONE, extra: "Linear said token lin_api_x" }, 0],
    [{ ...DONE, cards: { ...DONE.cards, other: "approved" } }, 0],
    [{ ...DONE, projectId: "not-a-uuid" }, 0],
    [{ ...DONE, phase: "waiting-purge", exit: 3, code: "fail-x" }, 3],
    [{ ...DONE, cards: cards("pending", "rejected") }, 0],
    [{ ...DONE, cards: cards("approved", "approved") }, 0],
    [{ ...DONE, cards: {} }, 0],
    [(({ projectId, ...o }) => o)(DONE), 0],
    [{ ...DONE, tasks: cards("running", "blocked") }, 0],
    [{ ...DONE, tasks: cards("ready", "ready") }, 0],
    [(({ tasks, ...o }) => o)(DONE), 0],
    [{ ...DONE, tasks: { ...DONE.tasks, "g2-run.reject-me": "Linear said x" } }, 0],
    // Codex PR278-r2: a wait must fit its evidence, and every phase and code is from the fixed lists.
    [{ ...DONE, phase: "waiting-cards", code: "waiting-cards", exit: 3 }, 3],
    [{ ...DONE, phase: "waiting-purge", code: "waiting-purge", exit: 3, scanHits: 1 }, 3],
    [{ ...DONE, phase: "waiting-linear", code: "waiting-linear", exit: 3 }, 3],
    [{ ...DONE, phase: "waiting-purge", code: "waiting-purge", exit: 3, cards: cards("pending", "rejected") }, 3],
    [{ ...DONE, phase: "something-else", code: "anything", exit: 3 }, 3],
    [{ ...DONE, phase: "not-seeded", code: "made-up", exit: 3 }, 3],
    [{ ...DONE, phase: "fail", code: "fail-made-up", exit: 1 }, 1],
    // Pre-review r5: only number forms JSON.stringify emits.
    ['{"command":"step","phase":"done","code":"pass","exit":0,"projectId":"' + P + '","cards":{"g2-run.approve-me":"approved","g2-run.reject-me":"rejected"},"tasks":{"g2-run.approve-me":"ready","g2-run.reject-me":"blocked"},"linearProjectRows":1.0,"linearActive":0,"scanHits":0,"scanErrors":0}', 0],
    ['{"command":"step","phase":"done","code":"pass","exit":0,"projectId":"' + P + '","cards":{"g2-run.approve-me":"approved","g2-run.reject-me":"rejected"},"tasks":{"g2-run.approve-me":"ready","g2-run.reject-me":"blocked"},"linearProjectRows":1,"linearActive":-0,"scanHits":-0,"scanErrors":0}', 0],
    // Codex PR278-r4: each phase has one exact key set, and Linear child rows never come before the project row.
    [{ command: "step", phase: "not-seeded", code: "g2-run-off", exit: 3, cards: cards("approved", "rejected"), tasks: cards("ready", "blocked"), linearProjectRows: 1, linearActive: 1 }, 3],
    [{ command: "step", phase: "not-seeded", code: "not-seeded", exit: 3, scanHits: 0, scanErrors: 0 }, 3],
    [{ command: "step", phase: "fail", code: "fail-slug-taken", exit: 1, projectId: P }, 1],
    [(({ linearProjectRows, linearActive, ...o }) => o)({ ...DONE, phase: "waiting-cards", code: "waiting-cards", exit: 3, cards: cards("pending", "pending"), tasks: cards("blocked", "blocked") }), 3],
    [(({ linearActive, ...o }) => o)({ ...DONE, phase: "waiting-purge", code: "waiting-purge", exit: 3 }), 3],
    [{ ...DONE, phase: "waiting-linear", code: "waiting-linear", exit: 3, linearProjectRows: 0, linearActive: 1 }, 3],
    [{ ...DONE, phase: "waiting-cards", code: "waiting-cards", exit: 3, cards: cards("pending", "pending"), tasks: cards("blocked", "blocked"), linearProjectRows: 0, linearActive: 2 }, 3],
    [(({ scanErrors, ...o }) => o)(DONE), 0],
    [(({ scanHits, ...o }) => o)({ ...DONE, phase: "waiting-purge", code: "waiting-purge", exit: 3 }), 3],
    // Codex PR278-r3: a waiting report's cards and tasks must be one of the allowed pairs, compared as a whole.
    [{ ...DONE, phase: "waiting-cards", code: "waiting-cards", exit: 3, cards: cards("approved", "approved"), linearProjectRows: 0 }, 3],
    [{ ...DONE, phase: "waiting-cards", code: "waiting-cards", exit: 3, cards: cards("rejected", "pending"), linearProjectRows: 0 }, 3],
    [{ ...DONE, phase: "waiting-cards", code: "waiting-cards", exit: 3, cards: cards("pending", "pending"), tasks: cards("ready", "blocked"), linearProjectRows: 0 }, 3],
    [{ ...DONE, phase: "waiting-cards", code: "waiting-cards", exit: 3, cards: cards("pending", "pending"), tasks: {}, linearProjectRows: 0 }, 3],
    [{ ...DONE, phase: "waiting-purge", code: "waiting-purge", exit: 3, tasks: {} }, 3],
    [{ ...DONE, phase: "waiting-purge", code: "waiting-purge", exit: 3, tasks: cards("ready", "ready") }, 3],
    [(({ tasks, ...o }) => o)({ ...DONE, phase: "waiting-linear", code: "waiting-linear", exit: 3, linearProjectRows: 0 }), 3],
  ];
  for (const [o, rc] of bad) {
    const r = run({ cli: typeof o === "string" ? `${o}\n` : line(o), cliRc: rc });
    assert.equal(r.code, 1, `${JSON.stringify(o)} rc ${rc}: ${r.out}`);
    assert.doesNotMatch(r.out, /lin_api/);
  }
  const two = run({ cli: line(DONE) + line(DONE), cliRc: 0 });
  assert.equal(two.code, 1);
  const dup = run({ cli: '{"command":"step","phase":"fail","phase":"done","code":"pass","exit":0}\n', cliRc: 0 });
  assert.equal(dup.code, 1);
});

test("AT6: an error line prints only a fixed code", () => {
  const r = run({ cli: line({ command: "step", error: "g2-run-seed-failed" }), cliRc: 1 });
  assert.equal(r.code, 1);
  assert.match(r.out, /fail: the G2 run step failed: g2-run-seed-failed/);
  for (const [o, rc] of [[{ command: "step", error: "g2-run-connect-refused-hunter2" }, 1], [{ command: "step", error: "g2-run-error", extra: 1 }, 1], [{ command: "step", error: "g2-run-error" }, 0]]) {
    const e = run({ cli: line(o), cliRc: rc });
    assert.equal(e.code, 1);
    assert.match(e.out, /unrecognised error/, JSON.stringify(o));
    assert.doesNotMatch(e.out, /hunter2/);
  }
  const x = run({ cli: line({ command: "step", error: "connect ECONNREFUSED password=hunter2" }), cliRc: 1 });
  assert.equal(x.code, 1);
  assert.match(x.out, /unrecognised error/);
  assert.doesNotMatch(x.out, /hunter2/);
});
