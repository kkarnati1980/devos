// M3.3-b (docs/modules/M3.3.md, decision 7): the log reader (AT5–AT7).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { verifyReceipt, modelContext, readerOn, looksSecret, redactLog, READER_MIN_LOG_BYTES, READER_FLAG, shouldRead, TesterError } from "../dist/index.js";

const sha = (s) => createHash("sha256").update(s, "utf8").digest("hex");
const line = (i) => `ok ${i} - test case number ${i} passes in 3 ms\n`;
const passLog = Array.from({ length: 200 }, (_, i) => line(i + 1)).join("") + "# pass 200\n# fail 0\n";
const failLog = Array.from({ length: 200 }, (_, i) => line(i + 1)).join("") + "not ok 201 - AT3 upload is refused\n# pass 200\n# fail 1\n";
const rec = (log, extra = {}) => ({ verdict: "pass", exitCode: 0, failingTests: [], quotes: ["# pass 200"], sourceSha256: sha(log), ...extra });
const failRec = (extra = {}) => rec(failLog, { verdict: "fail", exitCode: 1, failingTests: ["AT3"], quotes: ["not ok 201 - AT3 upload is refused"], ...extra });

test("AT5: verifyReceipt accepts only a receipt that checks out against the log; otherwise the full log is used", () => {
  assert.ok(Buffer.byteLength(passLog) >= READER_MIN_LOG_BYTES);
  assert.deepEqual(verifyReceipt(passLog, 0, rec(passLog)), rec(passLog));
  assert.deepEqual(verifyReceipt(failLog, 1, failRec()), failRec());
  // A quote not present verbatim, a wrong exit code, a wrong source hash: refused.
  assert.equal(verifyReceipt(passLog, 0, rec(passLog, { quotes: ["# pass 201"] })), null);
  assert.equal(verifyReceipt(passLog, 0, rec(passLog, { quotes: ["# pass 200", "all tests passed"] })), null);
  assert.equal(verifyReceipt(passLog, 1, rec(passLog)), null);
  assert.equal(verifyReceipt(failLog, 1, failRec({ exitCode: 2 })), null);
  assert.equal(verifyReceipt(passLog, 0, rec(passLog, { sourceSha256: sha(passLog + " ") })), null);
  // Bad schema: a missing key, an extra key, wrong types, an accessor, a Proxy, an empty quote list, a hole.
  const { quotes: _q, ...noQuotes } = rec(passLog);
  for (const bad of [
    noQuotes, { ...rec(passLog), summary: "all good" }, rec(passLog, { verdict: "PASS" }), rec(passLog, { exitCode: "0" }),
    rec(passLog, { quotes: [] }), rec(passLog, { quotes: [""] }), rec(passLog, { failingTests: "none" }), rec(passLog, { sourceSha256: sha(passLog).toUpperCase() }),
    Object.defineProperty({ ...rec(passLog) }, "exitCode", { get: () => 0, enumerable: true }), new Proxy(rec(passLog), {}),
    rec(passLog, { quotes: Object.assign(["# pass 200"], { extra: 1 }) }), rec(passLog, { quotes: [, "# pass 200"] }), null, "receipt", [rec(passLog)],
  ]) assert.equal(verifyReceipt(passLog, 0, bad), null);
  // A verdict that disagrees with the raw exit code, or a pass that names a failing test: refused.
  assert.equal(verifyReceipt(failLog, 1, failRec({ verdict: "pass" })), null);
  assert.equal(verifyReceipt(passLog, 0, rec(passLog, { failingTests: ["AT1"] })), null);
  assert.equal(verifyReceipt(passLog, null, rec(passLog)), null, "no raw exit code: nothing to agree with");
  // A receipt as large as the log is refused.
  const short = "# pass 1\n";
  assert.equal(verifyReceipt(short, 0, rec(short, { quotes: ["# pass 1"] })), null);
  // A refused receipt leaves the model with the full log.
  const ctx = modelContext({ log: passLog, rawExitCode: 0, receipt: rec(passLog, { quotes: ["invented"] }), readerOn: true });
  assert.deepEqual(ctx, { kind: "log", log: passLog, reason: "receipt-refused" });
  assert.deepEqual(modelContext({ log: passLog, rawExitCode: 0, receipt: rec(passLog), readerOn: true }), { kind: "receipt", receipt: rec(passLog) });
  // A log under the size limit is always used whole.
  const small = passLog.slice(0, READER_MIN_LOG_BYTES - 1);
  assert.equal(modelContext({ log: small, rawExitCode: 0, receipt: rec(small, { quotes: ["ok 1"] }), readerOn: true }).reason, "short-log");
});

test("AT6: a log with a secret pattern bypasses the reader; the full log is used, redacted", () => {
  const key = "sk-ant-" + "a".repeat(30);
  const leaky = passLog + `debug: ANTHROPIC_API_KEY=${key}\n` + `token: ghp_${"b".repeat(36)}\n`;
  assert.equal(looksSecret(leaky), true);
  assert.equal(verifyReceipt(leaky, 0, rec(leaky)), null, "even a receipt that checks out is not used");
  const ctx = modelContext({ log: leaky, rawExitCode: 0, receipt: rec(leaky), readerOn: true });
  assert.equal(ctx.kind, "log");
  assert.equal(ctx.reason, "secret-pattern");
  assert.ok(ctx.log.startsWith(passLog), "the full log, not a summary");
  assert.ok(!ctx.log.includes(key) && !ctx.log.includes("ghp_"), "secret shapes are redacted");
  assert.ok(ctx.log.includes("[redacted]"));
  // Redaction is also applied with the flag off, and repeated calls behave the same (no shared regex state).
  const off = modelContext({ log: leaky, rawExitCode: 0, readerOn: false });
  assert.equal(off.reason, "flag-off");
  assert.ok(!off.log.includes(key));
  assert.equal(redactLog(leaky), redactLog(leaky));
  assert.equal(looksSecret(leaky), true);
  assert.equal(looksSecret(passLog), false);
  // Pre-review: ordinary test output is not a secret and keeps its names (case-sensitive shapes, a word boundary on sk-).
  for (const ok of ["not ok 7 - risk-assessment passes", "DISK-USAGE-REPORT ok", "akiaabcdefghijklmnop", "ok 3 - task-list renders", "desk-top"]) {
    assert.equal(looksSecret(ok), false, ok);
    assert.equal(redactLog(ok), ok);
  }
  assert.equal(looksSecret("PASSWORD = hunter22"), true, "the keyword rule ignores case");
  // Codex PR347-r3: overlapping patterns are matched on the original log and their union is redacted, so one
  // pattern's replacement never hides a value another pattern catches.
  const overlap = "sk-api-key=test-key-not-real";
  assert.ok(!redactLog(overlap).includes("test-key-not-real"), redactLog(overlap));
  assert.ok(!redactLog(`x ${overlap} y`).includes("not-real"));
  assert.equal(redactLog(`a ${overlap} b`), "a [redacted] b");
  assert.equal(redactLog("token=abcdef123 and sk-abc1"), "[redacted] and [redacted]");
  // Codex PR347-r4: a match of the same pattern that starts inside an earlier match is found too.
  for (const leak of ["password=token= test-key-not-real", "secret: token= test-key-not-real", "x password=api_key= test-key-not-real y"]) {
    assert.ok(!redactLog(leak).includes("test-key-not-real"), redactLog(leak));
    for (const on of [false, true]) assert.ok(!JSON.stringify(modelContext({ log: leak, rawExitCode: 1, readerOn: on })).includes("test-key-not-real"));
  }
  // Codex PR347-r1: M0.3's shape: dots and asterisks in an sk- value, with a short first segment, are still caught.
  for (const leak of [`key sk-ab.${"c".repeat(20)}`, "sk-a.b", "sk-ant-ab*cd", `sk-proj.${"Q".repeat(5)}*${"R".repeat(5)}`, "sk-abc123", "KEY=sk-x", "AUTH_sk-x9", "(sk-1)"]) {
    assert.equal(looksSecret(leak), true, leak);
    assert.ok(!redactLog(leak).includes("sk-"), leak);
    assert.equal(shouldRead(passLog + leak, true), false, leak);
  }
  // Pre-review r2: no word boundary, so a prefix glued to a word, an encoded "=" or an escaped newline is still a secret.
  const tail = "Z".repeat(30);
  for (const leak of [`url?key%3Dsk-ant-${tail}`, `{"msg":"line1\\nsk-ant-${tail}"}`, `AUTH_sk-ant-${tail}`, `xghp_${tail}`, `IDXAKIA${"Q".repeat(16)}`, `task-scheduler-is-fine-today-ok`]) {
    assert.equal(looksSecret(leak), true, leak);
    assert.ok(redactLog(leak).includes("[redacted]"), leak);
    assert.equal(shouldRead(passLog + leak, true), false, leak);
  }
  // shouldRead: part c calls it before the reader model; a secret-bearing, short or flag-off log never goes to it.
  assert.equal(shouldRead(leaky, true), false);
  assert.equal(shouldRead(passLog, false), false);
  assert.equal(shouldRead(passLog.slice(0, 100), true), false);
  assert.equal(shouldRead(passLog, true), true);
  // The PEM fixture is assembled at run time so the repo's secret scan never sees a key block in the source.
  const pk = ["PRIVATE", "KEY"].join(" ");
  const pem = `-----BEGIN RSA ${pk}-----\nMIIEow\n-----END RSA ${pk}-----\n`;
  assert.ok(!redactLog(passLog + pem).includes("MIIEow"));
});

test("AT7: with the reader on, a failing test is never reported as passing; with the flag off, the context is the full log", () => {
  // A receipt that calls a failing run a pass is refused, whatever it quotes.
  assert.equal(verifyReceipt(failLog, 1, rec(failLog, { exitCode: 1 })), null);
  assert.equal(verifyReceipt(failLog, 1, rec(failLog, { exitCode: 0 })), null);
  const ctx = modelContext({ log: failLog, rawExitCode: 1, receipt: rec(failLog, { exitCode: 0 }), readerOn: true });
  assert.equal(ctx.kind, "log");
  assert.ok(ctx.log.includes("not ok 201"));
  // Pre-review: a receipt naming a failing test that is not in the log (and leaving out the real one) is refused.
  assert.equal(verifyReceipt(failLog, 1, failRec({ failingTests: ["AT1"] })), null);
  assert.equal(verifyReceipt(failLog, 1, failRec({ failingTests: ["AT3", "AT9"] })), null);
  // modelContext is total over its input: a non-object or a Proxy is bad_input, never a TypeError.
  for (const bad of [null, "log", new Proxy({ log: passLog, rawExitCode: 0, readerOn: false }, {})]) {
    assert.throws(() => modelContext(bad), (e) => e instanceof TesterError && e.code === "bad_input");
  }
  // Decision 4 (evidence from the raw exit code; a receipt passed alongside is never read) is AT2 in part a2.
  // The flag: off by default, on only for exactly "1"; with it off the model context is the full log.
  assert.equal(readerOn({}), false);
  for (const v of ["0", "true", "on", " 1", "1 "]) assert.equal(readerOn({ [READER_FLAG]: v }), false);
  assert.equal(readerOn({ [READER_FLAG]: "1" }), true);
  assert.equal(readerOn(Object.defineProperty({}, READER_FLAG, { get: () => "1" })), false, "an accessor is not a setting");
  assert.deepEqual(modelContext({ log: passLog, rawExitCode: 0, receipt: rec(passLog), readerOn: false }), { kind: "log", log: passLog, reason: "flag-off" });
});
