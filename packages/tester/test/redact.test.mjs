// M3.3-b2 (docs/modules/M3.3.md, decision 7, design note "Linear redaction by token"): the full log the model reads is
// redacted by token (AT6), and with the flag off the model context is the full log (AT7's flag-off half).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { modelContext, redactLog, redactOutput, looksSecret, READER_MIN_LOG_BYTES, TesterError, SECRET_SOURCES, KEYWORD_VALUE_SOURCES } from "../dist/index.js";

/**
 * No value shape matches what redaction left (each `[redacted]` read as a blank, so nothing glues across it). The keyword
 * rule is left out: by design the keyword and its separator stay before `[redacted]` (design note "One rule for
 * detection and redaction"); planted values check that its value is gone.
 */
const VALUE_SHAPES = SECRET_SOURCES.filter(([src]) => !KEYWORD_VALUE_SOURCES.some(([k]) => k === src));
const residual = (out) => VALUE_SHAPES.filter(([src, f]) => new RegExp(src, f).test(out.split("[redacted]").join(" "))).map(([src]) => src);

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
  for (const ok of ["not ok 7 - risk-assessment passes", "DISK-USAGE-REPORT ok", "ok 3 - task-list renders", "desk-top", "ok 4 - token refresh works", "ok 5 - password:", "ok 6 - password:\n"]) {
    assert.equal(redactLog(ok), ok, ok);
  }
  // Over-redaction is the safe direction: after a keyword-like name and its separator, the rest of the log goes
  // (design note "A keyword value ends what the model reads"), secret or not, and b1 detects it alike.
  assert.equal(redactLog("ok 1\ntokenizer = new Tokenizer()\nnext"), "ok 1\ntokenizer = [redacted]");
  // #347 r3: overlapping shapes (one shape's match inside another's) leave nothing behind.
  assert.equal(redactLog("a sk-api-key=test-key-not-real b\nc"), "a [redacted][redacted]");
  assert.equal(redactLog("token=test-key-not-real and sk-abc1"), "token=[redacted]");
  assert.equal(redactLog("sk-abc1 then token=test-key-not-real"), "[redacted] then token=[redacted]");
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
  // Design note "A private-key BEGIN line ends what the model reads" (Codex PR354-r1/r2): from the token holding the
  // first BEGIN line, the rest of the log is one `[redacted]`; no END line is trusted (assembled at run time so the
  // repo's secret scan never sees a key block in source).
  const pk = ["PRIVATE", "KEY"].join(" ");
  const pem = `-----BEGIN RSA ${pk}-----\nMIIEow\nQQQQ\n-----END RSA ${pk}-----\n`;
  assert.equal(redactLog(`before\n${pem}after`), "before\n[redacted]");
  assert.equal(redactLog(`a\n-----BEGIN ${pk}-----\nMIIEow\nrest of log`), "a\n[redacted]");
  const ecBody = "MHcCAQEEIBodyOfTheEcKeyNotReal";
  const cases = [
    `${pem}${pem}x`,
    // Codex PR354-r1: an END line of another type.
    `-----BEGIN EC ${pk}-----\nMHcC\n-----END RSA ${pk}-----\n${ecBody}\n-----END EC ${pk}-----\nafter`,
    // Codex PR354-r2: a diagnostic quoting an END line of the same type between body lines.
    `-----BEGIN RSA ${pk}-----\nMIIE\nerror: expected '-----END RSA ${pk}-----' here\n${ecBody}\n-----END RSA ${pk}-----\nafter`,
    `-----BEGIN RSA ${pk}-----\nMIIE\n-----END RSA ${pk}-----\n${ecBody}\n-----END RSA ${pk}-----`,
    // Interleaved worker output and an END line glued to the next BEGIN line.
    `[w1] -----BEGIN RSA ${pk}-----\n[w2] -----BEGIN RSA ${pk}-----\n[w1] AAAA\n[w1] -----END RSA ${pk}-----\n[w2] ${ecBody}\n[w2] -----END RSA ${pk}-----`,
    `-----BEGIN RSA ${pk}-----\nA\n-----END RSA ${pk}----------BEGIN EC ${pk}-----\n${ecBody}\n-----END EC ${pk}-----\nafter`,
    `-----BEGIN ${pk}-----\nX\n-----END ${pk}-----sk------BEGIN${ecBody} tail`,
  ];
  for (const c of cases) {
    const out = redactLog(c);
    assert.ok(out.endsWith("[redacted]") && !out.includes(ecBody) && !out.includes("MIIE") && !out.includes("after"), `${JSON.stringify(c).slice(0, 80)} => ${out}`);
  }
  assert.equal(redactLog(`[w1] ok\n[w1] -----BEGIN RSA ${pk}-----\nx`), "[w1] ok\n[w1] [redacted]");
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
  // A secret glued after a PEM END line is inside the cut.
  const gluedEnd = `-----BEGIN ${pk}-----\nMIIEow\n-----END ${pk}------password test-key-not-real tail`;
  assert.equal(looksSecret(gluedEnd), true);
  assert.equal(redactLog(gluedEnd), "[redacted]");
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

test("AT6 (Codex PR354-r3, design note \"One rule for detection and redaction\"): a value runs to the end of its quoted span; what is redacted is detected", () => {
  // r3 high: every word of a quoted value goes, whatever quote or keyword shape carries it, and the next line is kept.
  for (const leak of ['--password "correct horse battery staple" --verbose', "--password 'correct horse battery staple'", 'password = "correct horse battery staple"', '{"password": "correct horse battery staple", "user": "x"}', "PGPASSWORD='correct horse battery staple' psql", 'api key: "correct horse battery staple"']) {
    const out = redactLog(`${leak}\nok 2 - next line`);
    for (const w of ["correct", "horse", "battery", "staple", "next line"]) assert.ok(!out.includes(w), `${leak} => ${out}`);
    assert.ok(out.endsWith("[redacted]"), `${leak} => ${out}`);
    assert.equal(looksSecret(leak), true, leak);
  }
  // A quote left open runs over the following lines up to the line that closes it; with no close, to the end.
  assert.equal(redactLog('ok 1\npassword="correct horse\nbattery staple"\nok 3'), "ok 1\npassword=[redacted]");
  assert.equal(redactLog("--token 'abc\ndef\nghi"), "--token [redacted]");
  // r3 medium: a short value is detected by b1 exactly as b2 redacts it.
  for (const leak of ["password = 12345", "password=1", "token: x", "ok 5 - password: ****"]) {
    assert.equal(looksSecret(leak), true, leak);
    assert.notEqual(redactLog(leak), leak, leak);
  }
  // Pre-review of the replacement and Codex PR358-r1: a value that continues below its line (a shell continuation, a
  // backtick string, a quote opened before the keyword, an escaped quote, a second keyword with a block scalar on the
  // same line) goes, with the rest of the log.
  for (const leak of ["password: |\n  hunter2-correct-horse\n\n  more-secret\nok 9", "  password: >-\n    hunter2-correct-horse\n  ok 9", "# password: |\n#   hunter2-correct-horse\n#\n#   more-secret\n# ok 9", "2026-12-05T10:00:00Z password: |\n2026-12-05T10:00:01Z   hunter2-correct-horse\nok 9", "app  | password: |\napp  |   hunter2-correct-horse\nok 9", "password: |  # db\n  hunter2-correct-horse\nok 9", "  db_password: |-\n    hunter2-correct-horse\n  ok 9"]) {
    assert.ok(redactLog(leak).endsWith(": [redacted]"), `${JSON.stringify(leak)} => ${JSON.stringify(redactLog(leak))}`);
  }
  // A value that is only a YAML block scalar indicator takes the rest of the log: no block end is trusted (pre-review).
  for (const leak of ["Admin password: |\n  hunter2-correct-horse\nok 9", '"admin password": |\n  hunter2-correct-horse', "[9.5s] password: |\n[10.25s]   hunter2-correct-horse\n[11s] ok", "# password: |\n#   x\nok 2", "password: >-  # db\nhunter2-correct-horse"]) {
    assert.ok(redactLog(leak).endsWith("password: [redacted]") || redactLog(leak).endsWith('password": [redacted]'), `${JSON.stringify(leak)} => ${JSON.stringify(redactLog(leak))}`);
  }
  for (const leak of ["mysql --password \\\n  hunter2-correct-horse\nok 9", "const password = `correct\nhunter2-correct-horse`;\nok 9", 'cmd = "mysql --password correct\nhunter2-correct-horse"\nok 9', "token=a \\ \r\nhunter2-correct-horse\nok 9", 'password="a\\"b\nhunter2-correct-horse"\nok 9', "user=bob password: |\n  hunter2-correct-horse\nok 9", "x=1 token: abc password: |\n  hunter2-correct-horse"]) {
    const out = redactLog(leak);
    assert.ok(!out.includes("hunter2") && !out.includes("more-secret"), `${JSON.stringify(leak)} => ${JSON.stringify(out)}`);
    assert.ok(out.endsWith("[redacted]"), `${JSON.stringify(leak)} => ${JSON.stringify(out)}`);
  }
  // One rule: over a corpus of logs with and without secrets, the log changes only when b1 detects a secret.
  const pk = ["PRIVATE", "KEY"].join(" ");
  const corpus = ["ok 1", "ok 4 - token refresh works", "password:", "password:\n\nok", "risk-assessment", "sk-abc", "xsk-abc", "a\tsk-ant-xxxxxxxx", "--token", "--token\nnext", "--token --verbose", "password %3D v", "api key = v", "API_KEY:v", `x -----BEGIN EC ${pk}-----\nbody`, `-----END ${pk}-----`, "ghp_" + "a".repeat(20), "AKIA" + "B".repeat(16), "secretary: Alice", "token=\"\"", "token = ' '", "password = \"", "lin_api_" + "c".repeat(16)];
  assert.ok(VALUE_SHAPES.length === SECRET_SOURCES.length - 2);
  for (const c of corpus) for (const ctx of [c, `a ${c} b`, `${passLog}${c}\n`]) {
    // A log b1 does not detect comes back unchanged; in one it detects, the detected value reads `[redacted]`.
    if (looksSecret(ctx)) assert.ok(redactLog(ctx).includes("[redacted]"), JSON.stringify(ctx).slice(-60));
    else assert.equal(redactLog(ctx), ctx);
    assert.deepEqual(residual(redactLog(ctx)), [], JSON.stringify(ctx).slice(-60));
  }
});

test("AT6: quoted-span redaction stays linear (design note, #347 r5)", () => {
  const MiB = 1 << 20;
  const fill = (unit) => unit.repeat(Math.ceil(MiB / unit.length)).slice(0, MiB);
  for (const d of [fill('password="a\n'), fill("token='\n"), fill('password=" "\n'), fill("password=x\n"), fill("--token \"a b\" c\n"), fill("\"'\n"), fill("password=" + " ".repeat(1000) + "\n"), 'password="\'\n' + '""\n'.repeat(MiB / 3), "password=`'\"\n" + '"`\n'.repeat(MiB / 3), "password: |\n" + "  x\n".repeat(MiB / 4), "token=\\\n".repeat(MiB / 8), fill("a password: |\n"), "token: |  #" + " ".repeat(MiB) + "\rx\n"]) {
    const t0 = process.hrtime.bigint();
    redactLog(d);
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    assert.ok(ms < 3000, `${JSON.stringify(d.slice(0, 20))} took ${ms} ms`);
  }
});

test("decision 17: every rule of the stored output reads the raw text, so none hides a secret from another", () => {
  const R = "[redacted]";
  const kw = ["pass" + "word", "sec" + "ret", "tok" + "en"]; // joined at run time: no secret shape in this file
  const begin = `-----BEGIN PRIVATE ${"KEY"}-----`;
  assert.equal(redactOutput("ok 1\n\tplain a@b.c // note\n"), "ok 1\n\tplain a@b.c // note\n");
  assert.equal(redactOutput("see https://u:p@host/x done"), `see https://${R}@host/x done`);
  assert.equal(redactOutput(`x https://user:sample-${kw[1]}=@host/path y`), `x https://${R}${R}`);
  const long = "p.".repeat(1000); // no 43-character run: the run-token shape must not take these (PR605 pre-review)
  // The credential stands in every place a rule could cut at, with every character that could end it early.
  for (const k of kw) for (const cred of [`user:not-real-${k}=`, `${k}=not-real`, `${k}:not-real`, `not-real-${k}%3D`, `not-real/${k}=`, `not-real?a#b@c\\"'${k}=`, `not-real${long}${k}=${long}`, `not-real${begin}`, `${begin}not-real`, `not-real${long}`]) {
    for (const url of [`https://${cred}@host/x`, `{"u":"https:\\/\\/${cred}@host\\/x"}`, `a=//${cred}@h,https://${cred}@h`]) {
      const out = redactOutput(`before ${url} after`);
      assert.ok(out.startsWith("before ") && !/not-real|p\.p\./.test(out), `${url.slice(0, 80)} => ${out.slice(0, 200)}`);
    }
  }
  // Without a URL it is redactLog, but for one mark where that one may leave two.
  for (const log of ["a sk-abc1 b", `a\n${kw[0]}: x\ny`, `a ${begin}\nbody`, `${kw[0]}=1 ${begin}`, `x${begin} ${kw[0]}=1`]) assert.equal(redactOutput(log), redactLog(log).replaceAll(R + R, R), log);
  const run = "Ab0_-".repeat(9).slice(0, 43);
  assert.equal(redactOutput(`u http://proxy:1/anthropic/${run}/v1 v`), `u ${R} v`);
  // PR601 pre-review: the same token as a JSON text or a URL encoding spells its slashes.
  for (const form of [`{"url":"http:\\/\\/p:1\\/anthropic\\/${run}\\/v1"}`, `{"path":"\\/anthropic\\/${run}"}`, `u%2Fanthropic%2F${run}`]) {
    assert.ok(!redactOutput(form).includes(run), form);
  }
  // PR605-r1: a whole URL encoded (`encodeURIComponent`) has no literal `@`; its `%40` ends the credential.
  for (const enc of [encodeURIComponent(`http://run:${run}@egress:3128`), `http%3A%2F%2Frun%3Anot-real%40egress%3A3128`, `x%2F%2Fu:not-real%40h`]) {
    const out = redactOutput(`proxy=${enc} end`);
    assert.ok(!out.includes(run) && !out.includes("not-real"), `${enc} => ${out}`);
  }
  // PR605-r1 pre-review: the token by its shape, in spellings no list names.
  for (const form of [`http%253A%252F%252Frun%253A${run}%2540egress`, `\\u002f\\u002f${run}\\u0040h`, `&#64;${run}&#x40;h`, `run:${run}@egress:3128`, `Basic-${run}`]) {
    assert.ok(!redactOutput(`x ${form} y`).includes(run), form);
  }
  // Linear: 4 MiB that would make a search from every `//`, or for every `@`, quadratic.
  for (const unit of ["//", "//a", "@", "/@", "\\/", "%40", "%2F%40", "//%40"]) {
    const t0 = performance.now();
    redactOutput(unit.repeat(Math.floor((4 * 1024 * 1024) / unit.length)));
    assert.ok(performance.now() - t0 < 5_000, unit);
  }
});
