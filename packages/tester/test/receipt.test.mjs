// M3.3-b1 (docs/modules/M3.3.md, decision 7): the receipt check, secret detection and the reader flag (AT5, AT7's
// receipt half). The redacted full log and `modelContext` are part b2 (AT6, AT7's flag-off half).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { verifyReceipt, readerOn, looksSecret, shouldRead, READER_MIN_LOG_BYTES, READER_FLAG, SECRET_SOURCES } from "../dist/index.js";

const sha = (s) => createHash("sha256").update(s, "utf8").digest("hex");
const line = (i) => `ok ${i} - test case number ${i} passes in 3 ms\n`;
const passLog = Array.from({ length: 200 }, (_, i) => line(i + 1)).join("") + "# pass 200\n# fail 0\n";
const failLog = Array.from({ length: 200 }, (_, i) => line(i + 1)).join("") + "not ok 201 - AT3 upload is refused\n# pass 200\n# fail 1\n";
const rec = (log, extra = {}) => ({ verdict: "pass", exitCode: 0, failingTests: [], quotes: ["# pass 200"], sourceSha256: sha(log), ...extra });
const failRec = (extra = {}) => rec(failLog, { verdict: "fail", exitCode: 1, failingTests: ["AT3"], quotes: ["not ok 201 - AT3 upload is refused"], ...extra });

test("AT5: verifyReceipt accepts only a receipt that checks out against the log", () => {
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
  assert.equal(verifyReceipt(42, 0, rec(passLog)), null, "a log that is not text");
  // Codex PR350-r1: a log under READER_MIN_LOG_BYTES never gets a receipt, however small the receipt.
  const kib = passLog.slice(0, 1024);
  assert.equal(verifyReceipt(kib, 0, rec(kib, { quotes: ["ok 1"] })), null);
  // A receipt as large as the log is refused (Codex PR350-r3, low: the log is above the 4 KiB floor, so the size
  // comparison itself decides). The receipt holds enough verbatim quotes of the log to outgrow it.
  const dense = "ab ".repeat(1400);
  assert.ok(Buffer.byteLength(dense) >= READER_MIN_LOG_BYTES);
  const big = rec(dense, { quotes: Array.from({ length: 20 }, () => dense.slice(0, 500)) });
  assert.ok(Buffer.byteLength(JSON.stringify(big)) >= Buffer.byteLength(dense));
  assert.equal(verifyReceipt(dense, 0, big), null);
  assert.deepEqual(verifyReceipt(dense, 0, rec(dense, { quotes: ["ab ab"] })), rec(dense, { quotes: ["ab ab"] }), "the same log with a small receipt is accepted");
});

test("AT5/AT6 detection: a log with a secret shape never gets a receipt and never goes to the reader", () => {
  const key = "sk-ant-" + "a".repeat(30);
  const leaky = passLog + `debug: ANTHROPIC_API_KEY=${key}\n` + `token: ghp_${"b".repeat(36)}\n`;
  assert.equal(looksSecret(leaky), true);
  assert.equal(verifyReceipt(leaky, 0, rec(leaky)), null, "even a receipt that checks out is not used");
  assert.equal(looksSecret(leaky), true, "repeated calls behave the same (no shared regex state)");
  assert.equal(looksSecret(passLog), false);
  // Ordinary test output is not a secret (case-sensitive shapes; `sk-` at the tail of a lower-case word is a word).
  for (const ok of ["not ok 7 - risk-assessment passes", "DISK-USAGE-REPORT ok", "akiaabcdefghijklmnop", "ok 3 - task-list renders", "desk-top"]) {
    assert.equal(looksSecret(ok), false, ok);
  }
  assert.equal(looksSecret("PASSWORD = hunter22"), true, "the keyword rule ignores case");
  // Pre-review: the keyword rule has no word boundary, so prefixed env names, JSON keys and an encoded "=" count.
  for (const leak of ["DB_PASSWORD=test-key-not-real", "GITHUB_TOKEN=test-key-not-real", '{"password":"test-key-not-real"}', "{'api_key': 'test-key-not-real'}", "password%3Dtest-key-not-real", "x?secret%3dtest-key-not-real", "AWS_SECRET_ACCESS_KEY=test-key-not-real", "--password test-key-not-real", "--api-key  test-key-not-real", 'password=abc"def', '--password "test-key-not-real"', "--token 'test-key-not-real'", "--password -test-key-not-real", "--secret=-test-key-not-real", "--secret-key=test-key-not-real", "SECRET-KEY=test-key-not-real", "client-secret-key: test-key-not-real", "api key = test-key-not-real"]) {
    assert.equal(looksSecret(leak), true, leak);
    assert.equal(shouldRead(passLog + leak, true), false, leak);
  }
  for (const ok of ["ok 4 - token refresh works", "ok 5 - password: ****", "tokenizer = new Tokenizer()"]) assert.equal(looksSecret(ok), false, ok);
  // Kept from #347 r1–r4: M0.3's shape with dots and asterisks, short standalone values, overlapping keywords.
  for (const leak of [`key sk-ab.${"c".repeat(20)}`, "sk-a.b", "sk-ant-ab*cd", `sk-proj.${"Q".repeat(5)}*${"R".repeat(5)}`, "sk-abc123", "KEY=sk-x", "AUTH_sk-x9", "(sk-1)", "sk-api-key=test-key-not-real", "password=token= test-key-not-real"]) {
    assert.equal(looksSecret(leak), true, leak);
    assert.equal(shouldRead(passLog + leak, true), false, leak);
  }
  // No word boundary: a prefix glued to a word, an encoded "=" or an escaped newline is still a secret.
  const tail = "Z".repeat(30);
  for (const leak of [`url?key%3Dsk-ant-${tail}`, `{"msg":"line1\\nsk-ant-${tail}"}`, `AUTH_sk-ant-${tail}`, `xghp_${tail}`, `IDXAKIA${"Q".repeat(16)}`, "task-scheduler-is-fine-today-ok"]) {
    assert.equal(looksSecret(leak), true, leak);
  }
  // A PEM block, by its BEGIN line alone (assembled at run time so the repo's secret scan never sees one in source).
  const pk = ["PRIVATE", "KEY"].join(" ");
  assert.equal(looksSecret(passLog + `-----BEGIN RSA ${pk}-----\nMIIEow\n`), true);
  // shouldRead: part c calls it before the reader model; a secret-bearing, short or flag-off log never goes to it.
  assert.equal(shouldRead(leaky, true), false);
  assert.equal(shouldRead(passLog, false), false);
  assert.equal(shouldRead(passLog.slice(0, 100), true), false);
  assert.equal(shouldRead(passLog, true), true);
  assert.equal(shouldRead(null, true), false);
  // Pre-review: every shape alone is linear in the log, whatever order looksSecret tries them in. Each shape is timed on
  // its own against 1 MiB inputs dense with its near misses (no shape short-circuits another here).
  const MiB = 1 << 20;
  const fill = (unit) => unit.repeat(Math.ceil(MiB / unit.length)).slice(0, MiB);
  const dense = [fill("sk-"), fill("sk-a"), fill("sk-ant-"), fill("ask-"), fill("ghp_a"), fill("github_pat_"), fill("lin_api_"), fill("AKIA"), fill("-----BEGIN A"), fill("password "), fill("token%3"), fill("passwordpassword"), fill("--token "), fill("token-"), fill("--token-"), fill("x".repeat(1000) + " ")];
  for (const [src, flags] of SECRET_SOURCES) {
    const re = new RegExp(src, flags);
    const t0 = process.hrtime.bigint();
    for (const d of dense) re.test(d);
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    assert.ok(ms < 2000, `${src} took ${ms} ms on 1 MiB near misses`);
  }
});

test("AT7 (receipt half): with the reader on, a failing test is never reported as passing; the flag is off by default", () => {
  // A receipt that calls a failing run a pass is refused, whatever it quotes.
  assert.equal(verifyReceipt(failLog, 1, rec(failLog, { exitCode: 1 })), null);
  assert.equal(verifyReceipt(failLog, 1, rec(failLog, { exitCode: 0 })), null);
  // A receipt naming a failing test that is not in the log (and leaving out the real one) is refused.
  assert.equal(verifyReceipt(failLog, 1, failRec({ failingTests: ["AT1"] })), null);
  assert.equal(verifyReceipt(failLog, 1, failRec({ failingTests: ["AT3", "AT9"] })), null);
  // Decision 4 (evidence from the raw exit code; a receipt passed alongside is never read) is AT2 in part a2.
  // The flag: off by default, on only for exactly "1".
  assert.equal(readerOn({}), false);
  for (const v of ["0", "true", "on", " 1", "1 "]) assert.equal(readerOn({ [READER_FLAG]: v }), false);
  assert.equal(readerOn({ [READER_FLAG]: "1" }), true);
  assert.equal(readerOn(Object.defineProperty({}, READER_FLAG, { get: () => "1" })), false, "an accessor is not a setting");
  assert.equal(readerOn(null), false);
});
