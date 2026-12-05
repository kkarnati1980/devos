// M3.3-b2 (docs/modules/M3.3.md, decision 7, design note "Linear redaction by token"): the full log the model reads is
// redacted by token (AT6), and with the flag off the model context is the full log (AT7's flag-off half).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { modelContext, redactLog, looksSecret, READER_MIN_LOG_BYTES, TesterError, SECRET_SOURCES } from "../dist/index.js";

/** No secret shape matches what redaction left (each `[redacted]` read as a blank, so nothing glues across it). */
const residual = (out) => SECRET_SOURCES.filter(([src, f]) => new RegExp(src, f).test(out.split("[redacted]").join(" "))).map(([src]) => src);

const sha = (s) => createHash("sha256").update(s, "utf8").digest("hex");
const line = (i) => `ok ${i} - test case number ${i} passes in 3 ms\n`;
const passLog = Array.from({ length: 200 }, (_, i) => line(i + 1)).join("") + "# pass 200\n# fail 0\n";
const failLog = Array.from({ length: 200 }, (_, i) => line(i + 1)).join("") + "not ok 201 - AT3 upload is refused\n# pass 200\n# fail 1\n";
const rec = (log, extra = {}) => ({ verdict: "pass", exitCode: 0, failingTests: [], quotes: ["# pass 200"], sourceSha256: sha(log), ...extra });
const leaks = (ctx, v) => JSON.stringify(ctx).includes(v);

test("AT6: a log with a secret pattern bypasses the reader; the full log is used, redacted", () => {
  const key = "sk-ant-" + "a".repeat(30);
  const leaky = passLog + `debug: ANTHROPIC_API_KEY=${key}\n` + `token: ghp_${"b".repeat(36)}\n`;
  const ctx = modelContext({ log: leaky, rawExitCode: 0, receipt: rec(leaky), readerOn: true });
  assert.equal(ctx.kind, "log");
  assert.equal(ctx.reason, "secret-pattern");
  assert.ok(ctx.log.startsWith(passLog), "the full log, not a summary");
  assert.ok(!ctx.log.includes(key) && !ctx.log.includes("ghp_"), "secret shapes are redacted");
  assert.ok(ctx.log.includes("[redacted]"));
  // Redaction also applies with the flag off, and repeated calls agree (no shared regex state).
  const off = modelContext({ log: leaky, rawExitCode: 0, readerOn: false });
  assert.equal(off.reason, "flag-off");
  assert.ok(!off.log.includes(key));
  assert.equal(redactLog(leaky), redactLog(leaky));
  // Whitespace and ordinary output are kept exactly; only whole tokens are replaced.
  assert.equal(redactLog(passLog), passLog);
  assert.equal(redactLog("a\t sk-abc123\n\nb"), "a\t [redacted]\n\nb");
  for (const ok of ["not ok 7 - risk-assessment passes", "DISK-USAGE-REPORT ok", "ok 3 - task-list renders", "desk-top", "ok 4 - token refresh works", "ok 5 - password:"]) {
    assert.equal(redactLog(ok), ok, ok);
  }
  // Over-redaction is the safe direction: the token after a keyword-like name and its separator goes, secret or not.
  assert.equal(redactLog("tokenizer = new Tokenizer()"), "tokenizer = [redacted] Tokenizer()");
  // #347 r3: overlapping shapes (one shape's match inside another's) leave nothing behind.
  assert.equal(redactLog("a sk-api-key=test-key-not-real b"), "a [redacted] b");
  assert.equal(redactLog("token=test-key-not-real and sk-abc1"), "[redacted] and [redacted]");
  // #347 r4: a keyword whose value is another keyword; values after separators split by whitespace.
  for (const leak of ["password=token= test-key-not-real", "secret: token= test-key-not-real", "x password=api_key= test-key-not-real y", "password = test-key-not-real", "password :test-key-not-real", '"password": "test-key-not-real"', "--password test-key-not-real", "DB_PASSWORD=test-key-not-real", "password%3D test-key-not-real"]) {
    assert.ok(!redactLog(leak).includes("not-real"), `${leak} => ${redactLog(leak)}`);
    for (const on of [false, true]) assert.ok(!leaks(modelContext({ log: leak, rawExitCode: 1, readerOn: on }), "not-real"), leak);
  }
  // #347 r1/r2: M0.3's shape with dots and asterisks, short standalone values, glued prefixes.
  const tail = "Z".repeat(30);
  for (const leak of [`key sk-ab.${"c".repeat(20)}`, "sk-a.b", "sk-ant-ab*cd", `sk-proj.${"Q".repeat(5)}*${"R".repeat(5)}`, "sk-abc123", "KEY=sk-x", "AUTH_sk-x9", "(sk-1)", `url?key%3Dsk-ant-${tail}`, `{"msg":"line1\\nsk-ant-${tail}"}`, `xghp_${tail}`, `IDXAKIA${"Q".repeat(16)}`]) {
    assert.equal(looksSecret(leak), true, leak);
    const out = redactLog(`x ${leak} y`);
    assert.ok(!out.includes("sk-") && !out.includes(tail) && !out.includes("AKIA"), `${leak} => ${out}`);
  }
  // A PEM block, from its BEGIN line to its END line, or to the end of the log when there is no END (assembled at run
  // time so the repo's secret scan never sees a key block in source).
  const pk = ["PRIVATE", "KEY"].join(" ");
  const pem = `-----BEGIN RSA ${pk}-----\nMIIEow\nQQQQ\n-----END RSA ${pk}-----\n`;
  assert.equal(redactLog(`before\n${pem}after`), "before\n[redacted]\nafter");
  assert.equal(redactLog(`a\n-----BEGIN ${pk}-----\nMIIEow\nrest of log`), "a\n[redacted]");
  assert.equal(redactLog(`${pem}${pem}x`), "[redacted]\n[redacted]\nx");
  // Codex PR354-r1: an END line of another type inside a block does not end it; only the END of its own type does.
  const ecBody = "MHcCAQEEIBodyOfTheEcKeyNotReal";
  const mixed = `-----BEGIN EC ${pk}-----\nMHcC\n-----END RSA ${pk}-----\n${ecBody}\n-----END EC ${pk}-----\nafter`;
  assert.equal(redactLog(mixed), "[redacted]\nafter");
  assert.equal(redactLog(`-----BEGIN EC ${pk}-----\nMHcC\n-----END RSA ${pk}-----\n${ecBody}\nrest`), "[redacted]");
  assert.equal(redactLog(`-----BEGIN ${pk}-----\nMIIE\n-----END RSA ${pk}-----\n${ecBody}`), "[redacted]", "an untyped BEGIN is not ended by a typed END");
  // Pre-review: interleaved output opening a second block before the first ends; the cut runs until both are closed.
  const inner = `-----BEGIN RSA ${pk}-----\n-----BEGIN EC ${pk}-----\nRSABODY1\nECBODY1\n-----END RSA ${pk}-----\nECBODY2SECRET\n-----END EC ${pk}-----\nafter`;
  assert.equal(redactLog(inner), "[redacted]\nafter");
  const workers = `[w1] -----BEGIN RSA ${pk}-----\n[w2] -----BEGIN RSA ${pk}-----\n[w1] AAAA\n[w2] BBBB\n[w1] -----END RSA ${pk}-----\n[w2] BBBBSECRET\n[w2] -----END RSA ${pk}-----\n[w1] done`;
  assert.equal(redactLog(workers), "[w1] [redacted]\n[w1] done");
  // Pre-review r3: an END line glued to the next BEGIN line (two PEM files joined with no newline) cuts both blocks.
  assert.equal(redactLog(`-----BEGIN RSA ${pk}-----\nA\n-----END RSA ${pk}----------BEGIN EC ${pk}-----\nSECRET9\n-----END EC ${pk}-----\nafter`), "[redacted][redacted]\nafter");
  assert.equal(redactLog(`-----BEGIN ${pk}-----\nA\n-----END ${pk}-----x-----BEGIN ${pk}-----\nSECRET11\n-----END ${pk}----- after`), "[redacted][redacted] after");
  // Pre-review r4 (low): a look-alike `-----BEGIN` glued in a value after an END line does not split the value.
  const lookAlike = redactLog(`-----BEGIN ${pk}-----\nX\n-----END ${pk}-----sk------BEGINabcdefghijklmn tail`);
  assert.equal(lookAlike, "[redacted] tail");
  assert.equal(redactLog(`x -----END RSA ${pk}----- y`), `x -----END RSA ${pk}----- y`, "a lone END line is not a block");
  // Planted values are gone wherever they sit.
  const values = [key, `ghp_${"b".repeat(36)}`, `lin_api_${"c".repeat(20)}`, `AKIA${"D".repeat(16)}`, `github_pat_${"e".repeat(25)}`, "sk-x.y"];
  for (const v of values) for (const ctx of [`${v}`, `a=${v}`, `"${v}",`, `(${v})`, `key: ${v}`]) {
    const out = redactLog(`${passLog}${ctx}\n`);
    assert.ok(!out.includes(v), `${ctx} => leaked`);
  }
  // Pre-review: no shape b1 detects is left anywhere in the output, over a corpus of every case above plus flags in
  // shell quotes or env values, a flag name with dashes, and a value glued to a PEM header.
  const corpus = [
    leaky, "sk-api-key=test-key-not-real", "password=token= test-key-not-real", "secret: token= test-key-not-real", "password :test-key-not-real",
    '"password": "test-key-not-real"', "{'api_key': 'test-key-not-real'}", "DB_PASSWORD=test-key-not-real", "password%3Dtest-key-not-real", "AWS_SECRET_ACCESS_KEY=test-key-not-real",
    "MYSQL_OPTS=--password test-key-not-real", "'--password test-key-not-real'", '"--token test-key-not-real"', "---password test-key-not-real", "x--api-key-file test-key-not-real", "api key = test-key-not-real", "API KEY: test-key-not-real", "api key=test-key-not-real", "OPENAI API KEY:test-key-not-real", '"api key":"test-key-not-real"', "--api key test-key-not-real", "--API KEY test-key-not-real", "--secret-key=test-key-not-real", "client-secret-key: test-key-not-real", "--password -test-key-not-real", 'password=abc"def', "--api-key  test-key-not-real",
    `xsk-abcdefghijk-----BEGIN ${pk}-----\nMIIEow`, `key sk-ab.${"c".repeat(20)}`, "AUTH_sk-x9", `url?key%3Dsk-ant-${tail}`, `IDXAKIA${"Q".repeat(16)}`, `xghp_${tail}`,
  ];
  for (const c of corpus) for (const ctx of [c, `a ${c} b`, `${passLog}${c}\n`]) {
    assert.deepEqual(residual(redactLog(ctx)), [], `${JSON.stringify(c)} => ${JSON.stringify(redactLog(c))}`);
  }
  assert.ok(!redactLog("MYSQL_OPTS=--password test-key-not-real next").includes("test-key-not-real"));
  // Pre-review: one planted value across every keyword, name, separator and quote shape. Wherever b1 detects a secret,
  // the planted value is gone from the redacted log.
  const V = "test-key-not-real";
  let planted = 0;
  for (const pre of ["", "x ", "--", "---", "OPTS=--", "'--", "DB_", "client-"]) for (const kw of ["password", "secret", "token", "api_key", "api key", "API KEY", "passwd"]) for (const name of ["", "_", "-key", "_HASH"]) {
    for (const sep of ["=", " = ", ":", ": ", " :", " ", "%3D", " %3D ", "=\"", "\":\"", " = '"]) {
      const line = `${pre}${kw}${name}${sep}${V} tail`;
      if (!looksSecret(line)) continue;
      planted += 1;
      assert.ok(!redactLog(line).includes(V), `${JSON.stringify(line)} => ${JSON.stringify(redactLog(line))}`);
    }
  }
  assert.ok(planted > 500, `planted ${planted}`);
  assert.ok(!redactLog(`xsk-abcdefghijk-----BEGIN ${pk}-----\nMIIEow`).includes("abcdefghijk"));
  // Pre-review r2: a secret glued after a PEM END line crosses the cut, which the residual check cannot see.
  const gluedEnd = `-----BEGIN ${pk}-----\nMIIEow\n-----END ${pk}------password test-key-not-real tail`;
  const apiAfterEnd = `-----BEGIN ${pk}-----\nMIIEow\n-----END ${pk}-----api key= test-key-not-real tail`;
  assert.ok(!redactLog(apiAfterEnd).includes("not-real"), redactLog(apiAfterEnd));
  assert.equal(looksSecret(gluedEnd), true);
  assert.equal(redactLog(gluedEnd), "[redacted] [redacted] tail");
  assert.throws(() => redactLog(42), (e) => e instanceof TesterError && e.code === "bad_input");
});

test("AT6: redaction is linear in the log (design note, #347 r5)", () => {
  const MiB = 1 << 20;
  const fill = (unit) => unit.repeat(Math.ceil(MiB / unit.length)).slice(0, MiB);
  const pk = ["PRIVATE", "KEY"].join(" ");
  for (const d of [fill("sk-"), fill("sk-a "), fill("password = "), fill("password=token= "), fill("--token "), fill("a "), fill(`-----BEGIN ${pk}-----\n`), fill(`-----BEGIN ${pk}-----x-----END ${pk}-----\n`), fill("x".repeat(5000) + "\n")]) {
    const t0 = process.hrtime.bigint();
    redactLog(d);
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    assert.ok(ms < 3000, `${JSON.stringify(d.slice(0, 20))} took ${ms} ms`);
  }
});

test("AT7 (flag-off half): with the flag off the model context is the full log; a refused receipt leaves the full log", () => {
  assert.deepEqual(modelContext({ log: passLog, rawExitCode: 0, receipt: rec(passLog), readerOn: false }), { kind: "log", log: passLog, reason: "flag-off" });
  // With the reader on, a receipt that calls a failing run a pass is refused and the model sees the failure.
  const ctx = modelContext({ log: failLog, rawExitCode: 1, receipt: rec(failLog, { exitCode: 0 }), readerOn: true });
  assert.equal(ctx.kind, "log");
  assert.equal(ctx.reason, "receipt-refused");
  assert.ok(ctx.log.includes("not ok 201"));
  assert.deepEqual(modelContext({ log: passLog, rawExitCode: 0, receipt: rec(passLog, { quotes: ["invented"] }), readerOn: true }), { kind: "log", log: passLog, reason: "receipt-refused" });
  assert.deepEqual(modelContext({ log: passLog, rawExitCode: 0, receipt: rec(passLog), readerOn: true }), { kind: "receipt", receipt: rec(passLog) });
  const small = passLog.slice(0, READER_MIN_LOG_BYTES - 1);
  assert.equal(modelContext({ log: small, rawExitCode: 0, receipt: rec(small, { quotes: ["ok 1"] }), readerOn: true }).reason, "short-log");
  // modelContext is total over its input: a non-object, a Proxy or a log that is not text is bad_input.
  for (const bad of [null, "log", new Proxy({ log: passLog, rawExitCode: 0, readerOn: false }, {}), { log: 1, rawExitCode: 0, readerOn: false }]) {
    assert.throws(() => modelContext(bad), (e) => e instanceof TesterError && e.code === "bad_input");
  }
});
