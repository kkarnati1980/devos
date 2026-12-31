// M3.4-c3-b-2b: one Codex review with a fake Codex and a fake provider on loopback. The real CLI (0.177.4) was run once by
// hand against the same kind of provider (M3.4's build record); CI has none.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const { challengeCodex, openRelay, runCodex } = await import("../dist/index.js");

const KEY = "fake-provider-key-0123456789"; // not a key
const HEAD = "a".repeat(40);
const PASS = { verdict: "PASS", sha: HEAD, summary: "ok", findings: [] };
const top = mkdtempSync(join(tmpdir(), "rh-"));
// Codex runs as a user that is not root: this test's own when it is not root (CI), else `nobody`, who must reach the fake.
const ME = process.getuid() === 0 ? { uid: 65534, gid: 65534 } : { uid: process.getuid(), gid: process.getgid() };
chmodSync(top, 0o755);
let n = 0;

const s = { calls: [] };
const DONE = 'data: {"type":"response.completed"}\n\n';
const stream = (res) => { res.setHeader("content-type", "text/event-stream"); res.end(DONE); };
s.server = http.createServer((req, res) => {
  let body = "";
  req.on("data", (d) => { body += d; });
  req.on("end", () => { s.calls.push({ auth: req.headers.authorization, url: req.url, body: JSON.parse(body) }); s.answer(res); });
});
await new Promise((r) => s.server.listen(0, "127.0.0.1", r));
after(() => { s.server.closeAllConnections(); s.server.close(); rmSync(top, { recursive: true, force: true }); });
const open = (address, headers) => { s.address = address; return http.request({ host: "127.0.0.1", port: s.server.address().port, method: "POST", path: "/v1/responses", headers, agent: false }); };

/** A Codex that runs `body` with `call(over)` (one model call; its status, or "cut"), `say`, `done(usage)`, `stdin`, `env`. */
const bin = join(top, "codex");
writeFileSync(bin, `#!${process.execPath}
const fs = require("node:fs");
const env = process.env, stdin = fs.readFileSync(0, "utf8"), toml = fs.readFileSync(env.CODEX_HOME + "/config.toml", "utf8");
const url = /base_url = "(.*)"/.exec(toml)[1], model = /^model = "(.*)"/m.exec(toml)[1];
const call = async (over = {}, token = env.RELAY_TOKEN) => { try { const r = await fetch(url + "/responses", { method: "POST", headers: { authorization: "Bearer " + token }, body: JSON.stringify({ model, store: false, stream: true, tools: [{ type: "function", name: "exec_command" }], ...over }) }); await r.text(); return r.status; } catch { return "cut"; } };
const out = (o) => console.log(JSON.stringify(o));
const say = (text) => out({ type: "item.completed", item: { type: "agent_message", text } });
const done = (usage = { input_tokens: 100, cached_input_tokens: 40, cache_write_input_tokens: 25, output_tokens: 7 }) => out({ type: "turn.completed", usage });
const save = (v) => fs.writeFileSync(env.CODEX_HOME + "/saved", JSON.stringify(v));
(async () => { ${"$"}{BODY} })();
`.replace("${BODY}", "await eval(fs.readFileSync(__dirname + '/body.js', 'utf8'))"));
chmodSync(bin, 0o755);

async function review(body, over = {}, run = {}) {
  const home = join(top, `h${n++}`);
  mkdirSync(join(home, "repo"), { recursive: true });
  writeFileSync(join(top, "body.js"), `(async () => { ${body} })()`);
  s.calls = [];
  s.answer = over.answer ?? stream;
  s.home = home;
  const { answer: _a, challenge = false, unchanged = async () => true, ...o } = over;
  const opts = { bin, model: "gpt-x", effort: "medium", apiKey: async () => KEY, lookupAll: async () => ["203.0.114.9"], open, user: ME, ...o };
  if (challenge) return challengeCodex(opts, join(home, "repo"), "the prompt", { signal: new AbortController().signal, timeoutMs: 20_000, mayStart: () => true, ...run });
  return runCodex(opts, { dir: join(home, "repo"), head: HEAD, unchanged }, "the prompt", { signal: new AbortController().signal, timeoutMs: 20_000, mayStart: () => true, ...run });
}
const saved = () => JSON.parse(readFileSync(join(s.home, "codex", "saved"), "utf8"));
const OK = `await call(); say(${JSON.stringify(JSON.stringify(PASS))}); done();`;
const notStarted = (p, why) => assert.rejects(p, (e) => { assert.equal(e.name, "NotStarted"); assert.equal(e.why, why); return true; });
const paid = (p, message) => assert.rejects(p, (e) => { assert.equal(e.message, message); return true; });

test("the review: the prompt on stdin, the key only at the provider, the tokens of the whole turn", async () => {
  const r = await review(`save({ stdin, env, argv: process.argv.slice(2), toml }); ${OK}`);
  assert.deepEqual(r, { usage: { model: "gpt-x", inputTokens: 35, outputTokens: 7, cacheReadTokens: 40, cacheWriteTokens: 25 }, verdict: PASS });
  assert.deepEqual(s.calls.map((c) => [c.auth, c.url]), [[`Bearer ${KEY}`, "/v1/responses"]]);
  assert.equal(s.address, "203.0.114.9");
  const seen = saved();
  assert.equal(seen.stdin, "the prompt");
  assert.ok(!JSON.stringify(seen).includes(KEY), "nothing Codex can read holds the key");
  assert.deepEqual(Object.keys(seen.env).filter((k) => !k.startsWith("GIT_") && k !== "__CF_USER_TEXT_ENCODING").sort(), ["CODEX_HOME", "HOME", "LC_ALL", "PATH", "RELAY_TOKEN"]);
  assert.deepEqual(seen.argv.slice(0, 6), ["exec", "--json", "--ephemeral", "--strict-config", "--sandbox", "read-only"]);
  assert.ok(seen.toml.includes(`"safe.directory", GIT_CONFIG_VALUE_0 = ${JSON.stringify(join(s.home, "repo"))}`), "the model's own git commands may read the checkout");
  for (const line of ['approval_policy = "never"', 'web_search = "disabled"', "project_doc_max_bytes = 0", "multi_agent = false", "include_instructions = false", "plugins = false", "apps = false", "[analytics]\nenabled = false", "[agents]\nenabled = false"]) assert.ok(seen.toml.includes(`${line}\n`), line);
});

test("a final text that is not a verdict for this head is null with its usage", async () => {
  for (const said of ["I approve", JSON.stringify({ ...PASS, sha: "b".repeat(40) }), '{"verdict":"PASS","verdict":"PASS"}']) {
    const r = await review(`await call(); say(${JSON.stringify(said)}); done();`);
    assert.equal(r.verdict, null);
    assert.equal(r.usage.outputTokens, 7);
  }
  assert.equal((await review("await call(); done();")).verdict, null);
});

test("S5-c2-a: a challenge is one JSON value, written again, with its own schema and no repository", async () => {
  const CH = { sha: HEAD, items: [{ module: "SM-15", verdict: "add", reason: "a pasted link", requirement_ids: ["FR-1"] }] };
  const ask = (said, more = "") => review(`${more} await call(); say(${JSON.stringify(said)}); done();`, { challenge: true });
  const r = await ask(JSON.stringify(CH, null, 2), "save({ stdin, env, argv: process.argv.slice(2), schema: JSON.parse(fs.readFileSync(process.argv[process.argv.indexOf('--output-schema') + 1], 'utf8')) });");
  assert.deepEqual(r, { usage: { model: "gpt-x", inputTokens: 35, outputTokens: 7, cacheReadTokens: 40, cacheWriteTokens: 25 }, text: JSON.stringify(CH) });
  const seen = saved();
  assert.equal(seen.stdin, "the prompt");
  assert.ok(!JSON.stringify(seen).includes(KEY));
  assert.deepEqual(seen.argv.slice(0, 6), ["exec", "--json", "--ephemeral", "--strict-config", "--sandbox", "read-only"]);
  assert.ok(seen.argv.includes("--skip-git-repo-check"));
  assert.deepEqual(seen.schema.required, ["sha", "items"]);
  for (const said of ["I agree", '{"sha":"a","sha":"b"}', `{"a":"${"x".repeat(200_000)}"}`]) assert.deepEqual(await ask(said), { usage: r.usage, text: "" });
  assert.deepEqual(await review("await call(); done();", { challenge: true }), { usage: r.usage, text: "" });
});

test("S5-c2-a: a challenge follows a review's rules: nothing started is said so, a failure after a call is charged, no answer holds the key", async () => {
  await notStarted(review(OK, { challenge: true, apiKey: async () => { throw new Error(KEY); } }), "no_key");
  await notStarted(review(OK, { challenge: true }, { mayStart: () => false }), "codex_made_no_call");
  await paid(review("await call(); process.exit(1);", { challenge: true }), "codex-failed");
  const escaped = `{"sha":"\\u0066${KEY.slice(1)}"}`;
  assert.ok(!escaped.includes(KEY) && JSON.parse(escaped).sha === KEY);
  await paid(review(`await call(); say(${JSON.stringify(escaped)}); done();`, { challenge: true }), "codex-answer-holds-key");
});

test("nothing was started: no key, an internal address, no Codex, a Codex that never calls, too late, a refusal by the provider", async () => {
  await notStarted(review(OK, { apiKey: async () => { throw new Error(KEY); } }), "no_key");
  for (const a of [[], ["203.0.114.9", "169.254.1.1"]]) await notStarted(review(OK, { lookupAll: async () => a }), "no_address");
  await notStarted(review(OK, { model: 'x"\nsandbox_mode = "danger-full-access' }), "bad_model");
  await notStarted(review(OK, { bin: "/nonexistent/codex" }), "codex_missing");
  await notStarted(review("done();"), "codex_made_no_call");
  await notStarted(review(OK, {}, { mayStart: () => false }), "codex_made_no_call");
  await notStarted(review("await new Promise((r) => setTimeout(r, 30000));", {}, { signal: AbortSignal.timeout(300) }), "stopped");
  assert.equal(s.calls.length, 0);
  await notStarted(review("save(await call()); process.exit(1);", { answer: (res) => { res.statusCode = 429; res.end(KEY); } }), "codex_made_no_call");
  assert.equal(saved(), 429);
  // A provider that cannot be reached was sent nothing, also when the first call reached it and was refused.
  const gone = (_a, headers) => http.request({ host: "127.0.0.1", port: 1, method: "POST", headers, agent: false });
  await notStarted(review("save(await call()); process.exit(1);", { open: gone }), "codex_made_no_call");
  assert.equal(saved(), 502);
  let k = 0;
  await notStarted(review("save([await call(), await call()]); process.exit(1);", { answer: (res) => { res.statusCode = 429; res.end(); }, open: (a, h) => ((k += 1) === 1 ? open(a, h) : gone(a, h)) }), "codex_made_no_call");
  assert.deepEqual(saved(), [429, 502]);
  // The deadline passes between the call and the open connection.
  let asked = 0;
  s.calls = [];
  await notStarted(review("save(await call()); process.exit(1);", {}, { mayStart: () => (asked += 1) === 1 }), "codex_made_no_call");
  assert.deepEqual([asked, saved(), s.calls.length], [2, 403, 0]);
});

test("after a call was sent, every failure is charged", async () => {
  let k = 0;
  const once = (a, h) => ((k += 1) === 1 ? open(a, h) : http.request({ host: "127.0.0.1", port: 1, method: "POST", headers: h, agent: false }));
  await paid(review("save([await call(), await call()]); process.exit(1);", { open: once }), "codex-failed");
  assert.deepEqual(saved(), [200, 502], "a later call that cannot be sent takes nothing back");
  await paid(review("await call(); process.exit(1);"), "codex-failed");
  await paid(review("await call(); out({ type: 'turn.failed' });"), "codex-failed");
  await paid(review("await call(); say('x');"), "codex-no-usage");
  await paid(review("await call(); console.log('{');"), "codex-bad-events");
  // Valid JSON once decoded loosely (`{"type":"x","t":"\uFFFD"}`), and a whole verdict after it: only a fatal decoder refuses it.
  await paid(review(`await call(); process.stdout.write(Buffer.concat([Buffer.from('{"type":"x","t":"'), Buffer.from([0xff]), Buffer.from('"}\\n')])); say(${JSON.stringify(JSON.stringify(PASS))}); done();`), "codex-bad-events");
  for (const bad of ["null", "'100'", "true", "-1", "1.5"]) await paid(review(`await call(); say(${JSON.stringify(JSON.stringify(PASS))}); done({ input_tokens: ${bad}, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 7 });`), "codex-bad-usage");
  await paid(review(`await call(); say(${JSON.stringify(JSON.stringify(PASS))}); done({ input_tokens: 100, cached_input_tokens: null, output_tokens: 7 });`), "codex-bad-usage");
  await paid(review(OK, { unchanged: async () => false }), "codex-checkout-changed");
  await paid(review("await call(); await new Promise((r) => setTimeout(r, 30000));", {}, { timeoutMs: 1_000 }), "codex-failed");
  await paid(review("save(await call()); process.exit(1);", { answer: (res) => { res.write("data"); setTimeout(() => res.destroy(), 30); } }), "codex-failed");
  assert.equal(saved(), "cut", "a cut stream looks cut");
  const leak = JSON.stringify({ ...PASS, summary: `it is ${KEY}` });
  await paid(review(`await call(); say(${JSON.stringify(leak)}); done();`), "codex-answer-holds-key");
});

test("the relay sends only this run's own calls: its token, its model, no stored answer, no tool at the provider", async () => {
  const r = review(`save([await call({}, "x"), await call({ model: "gpt-other" }), await call({ store: true }), await call({ tools: [{ type: "web_search" }] }), await call({ tools: {} }),
    (await fetch(url + "/files", { method: "POST", headers: { authorization: "Bearer " + env.RELAY_TOKEN } })).status, await call()]); process.exit(1);`);
  await paid(r, "codex-failed");
  assert.deepEqual(saved(), [401, 403, 403, 403, 403, 404, 200]);
  assert.equal(s.calls.length, 1);
});

test("a tool at the provider is refused in every place a call can name one; Codex's own tool search is not", async () => {
  const web = { type: "web_search" };
  const own = [{ type: "tool_search", execution: "client" }, { type: "namespace", tools: [{ type: "function" }] }];
  const r = review(`save([${[{ tools: [{ type: "namespace", tools: [web] }] }, { input: [{ type: "additional_tools", tools: [web] }] }, { tools: [{ type: ["function"] }] }, { tools: [{ type: "tool_search" }] }, { tools: [null] }, { tools: own }].map((o) => `await call(${JSON.stringify(o)})`).join(", ")},
    (await fetch(url + "/responses", { method: "POST", headers: { authorization: "Bearer " + env.RELAY_TOKEN }, body: '{"model":"gpt-x","store":false,"tools":[{"type":"web_search"}],"tools":[]}' })).status]); process.exit(1);`);
  await paid(r, "codex-failed");
  assert.deepEqual(saved(), [403, 403, 403, 403, 403, 200, 200]);
  assert.deepEqual(s.calls.map((c) => c.body.tools), [own, []], "what was checked is what is sent");
});

test("the relay reads a request in many pieces into one buffer and refuses one that is not UTF-8", async () => {
  const piece = (body) => `await new Promise((done) => { const u = new URL(url + "/responses"); const q = require("node:http").request({ host: u.hostname, port: u.port, path: u.pathname, method: "POST", headers: { authorization: "Bearer " + env.RELAY_TOKEN } }, (r) => { r.resume(); r.on("end", () => done(r.statusCode)); }); const b = Buffer.from(${body}); let i = 0; const next = () => { if (i >= b.length) return q.end(); q.write(b.subarray(i, i + 1), next); i += 1; }; next(); })`;
  const good = `JSON.stringify({ model, store: false, stream: true, tools: [] })`;
  const r = review(`save([${piece(good)}, ${piece(`[...Buffer.from(JSON.stringify({ model, store: false, stream: true, tools: [] }).slice(0, -1) + ',"x":"'), 0xff, ...Buffer.from('"}')]`)}]); process.exit(1);`);
  await paid(r, "codex-failed");
  assert.deepEqual(saved(), [200, 403], "a body sent one byte at a time is read whole; a bad byte is refused");
  assert.equal(s.calls.length, 1);
});

test("Codex PR561-r1: an opener that throws sends nothing and costs nothing; the service goes on", async () => {
  await notStarted(review("save(await call()); process.exit(1);", { open: () => { throw new Error("no socket"); } }), "codex_made_no_call");
  assert.equal(saved(), 502);
  await review(OK);
});

test("Codex PR561-r1 (F1): a provider answer that holds the key is cut before Codex reads the key, and charged", async () => {
  const got = `const t = await fetch(url + "/responses", { method: "POST", headers: { authorization: "Bearer " + env.RELAY_TOKEN }, body: JSON.stringify({ model, store: false, stream: true, tools: [] }) }).then((r) => r.text()).catch(() => "cut"); save(t);`;
  // Codex PR561-r2 (low): a key with a quote and a backslash, so its JSON form is other bytes than the key.
  const QUOTED = 'fake-"provider\\key-0123456789';
  const escaped = JSON.stringify(QUOTED).slice(1, -1);
  assert.notEqual(escaped, QUOTED);
  for (const [key, said] of [[KEY, KEY], [QUOTED, escaped]]) {
    // The key comes split over chunks, so no one chunk holds it.
    const answer = (res) => { res.setHeader("content-type", "text/event-stream"); res.write(`data: {"echo":"${said.slice(0, 5)}`); setTimeout(() => { res.write(said.slice(5, 12)); setTimeout(() => res.end(`${said.slice(12)}"}\n\n`), 20); }, 20); };
    await paid(review(`${got} say(${JSON.stringify(JSON.stringify(PASS))}); done();`, { answer, apiKey: async () => key }), "codex-answer-holds-key");
    assert.equal(saved(), "cut", "Codex's read of that answer fails, and it never had the key");
  }
  // An answer without it is passed on whole, also its last bytes.
  const plain = (res) => { res.setHeader("content-type", "text/event-stream"); res.write('data: {"t":"one'); setTimeout(() => res.end(' two"}\n\n'), 20); };
  await review(`${got} say(${JSON.stringify(JSON.stringify(PASS))}); done();`, { answer: plain });
  assert.equal(saved(), 'data: {"t":"one two"}\n\n');
});

test("Codex PR561-r3 (F1): the answer is judged whole; a key in pieces over events, items or a name never reaches Codex, and is charged", async () => {
  const got = `const t = await fetch(url + "/responses", { method: "POST", headers: { authorization: "Bearer " + env.RELAY_TOKEN }, body: JSON.stringify({ model, store: false, stream: true, tools: [] }) }).then((r) => r.text()).catch(() => "cut"); save(t);`;
  const ev = (o) => `event: ${o.type}\ndata: ${JSON.stringify(o)}\n\n`;
  const delta = (d, item = "i", more = {}) => ev({ type: "response.output_text.delta", item_id: item, output_index: 0, content_index: 0, delta: d, ...more });
  const other = ev({ type: "response.output_item.added", item: { type: "message", id: "m" } });
  const h = Math.floor(KEY.length / 2), t = Math.floor(KEY.length / 3);
  // Each answer is sent in pieces, a little apart, as a provider streams it.
  const sends = (parts) => (res) => { res.setHeader("content-type", "text/event-stream"); const next = (i) => (i === parts.length - 1 ? res.end(parts[i]) : (res.write(parts[i]), setTimeout(() => next(i + 1), 10))); next(0); };
  const leaks = {
    "two delta events of one item": [delta(KEY.slice(0, h)), delta(KEY.slice(h))],
    "two items": [delta(KEY.slice(0, h), "i1"), delta(KEY.slice(h), "i2", { output_index: 1 })],
    "three events with other events between": [delta(KEY.slice(0, t)), other, delta(KEY.slice(t, 2 * t)), other, delta(KEY.slice(2 * t)), DONE],
    "a field name": [ev({ type: "x", [KEY.slice(0, h)]: 1, [KEY.slice(h)]: 2 })],
    "a delta that is an 8-character slice of the key": [delta(KEY.slice(3, 11)), DONE],
    // Pre-review (medium): 7-character parts of one message, and summary parts interleaved by `summary_index`.
    "the parts of one message": [ev({ type: "response.output_item.done", item: { type: "message", content: KEY.match(/.{1,7}/g).map((p) => ({ type: "output_text", text: p })) } })],
    "deltas of other items with other deltas between": KEY.match(/.{1,7}/g).flatMap((p, i) => [delta(p, `i${i}`, { output_index: i }), ev({ type: "response.reasoning_summary_text.delta", item_id: "r", delta: "z" })]),
    "a key inside a tool call's arguments": [ev({ type: "response.output_item.done", item: { type: "function_call", name: "exec_command", arguments: JSON.stringify({ cmd: ["echo", KEY.slice(0, h)], more: KEY.slice(h) }) } })],
    "summary parts interleaved": KEY.match(/.{1,7}/g).flatMap((p, i) => [ev({ type: "response.reasoning_summary_text.delta", item_id: "r", output_index: 0, summary_index: 0, delta: p }), ev({ type: "response.reasoning_summary_text.delta", item_id: "r", output_index: 0, summary_index: 1, delta: String(i) })]),
  };
  for (const [what, parts] of Object.entries(leaks)) {
    await paid(review(`${got} say(${JSON.stringify(JSON.stringify(PASS))}); done();`, { answer: sends(parts) }), "codex-answer-holds-key");
    assert.equal(saved(), "cut", `${what}: nothing of that answer reached Codex`);
  }
  // An answer Codex could not read as it is judged is cut too, and charged: a data line that is not JSON, or not UTF-8.
  // Pre-review (medium): a lone CR ends a line for Codex's reader, so an answer framed with one is never passed on.
  const h2 = (d) => `data: ${JSON.stringify({ type: "response.output_text.delta", item_id: "i", delta: d })}`;
  for (const parts of [[`event: x\r${h2(KEY.slice(0, h))}\r\r${h2(KEY.slice(h))}\r\r`], [`event: x\r${h2("a")}\n\n`], ["nonsense\n\n"], ["data: {\"type\":\"x\"\n\n"], ["data: not json\n\n"], [Buffer.concat([Buffer.from('data: {"t":"'), Buffer.from([0xff]), Buffer.from('"}\n\n')])]]) {
    await paid(review(`${got} say(${JSON.stringify(JSON.stringify(PASS))}); done();`, { answer: sends(parts) }), "codex-bad-answer");
    assert.equal(saved(), "cut");
  }
  // A clean answer of many events reaches Codex byte for byte, with `[DONE]` and CRLF lines.
  const clean = [other, delta("the review"), delta(" reads "), "data: [DONE]\r\n\r\n", DONE];
  await review(`${got} say(${JSON.stringify(JSON.stringify(PASS))}); done();`, { answer: sends(clean) });
  assert.equal(saved(), clean.join(""));
});

test("Codex PR563-r1 (F1, F3): one item's parts with other items between, an escaped key in short deltas, and a deep event", async () => {
  const got = `const t = await fetch(url + "/responses", { method: "POST", headers: { authorization: "Bearer " + env.RELAY_TOKEN }, body: JSON.stringify({ model, store: false, stream: true, tools: [] }) }).then((r) => r.text()).catch(() => "cut"); save(t);`;
  const ev = (o) => `event: ${o.type}\ndata: ${JSON.stringify(o)}\n\n`;
  const sends = (parts) => (res) => { res.setHeader("content-type", "text/event-stream"); const next = (i) => (i === parts.length - 1 ? res.end(parts[i]) : (res.write(parts[i]), setTimeout(() => next(i + 1), 5))); next(0); };
  const say = `${got} say(${JSON.stringify(JSON.stringify(PASS))}); done();`;
  // (1) Item "a" in 7-character parts, one per content index, with a delta of the same type from item "b" between each: only
  // a join of item "a" alone holds the key.
  const perItem = KEY.match(/.{1,7}/g).flatMap((p, i) => [
    ev({ type: "response.output_text.delta", item_id: "a", output_index: 0, content_index: i, delta: p }),
    ev({ type: "response.output_text.delta", item_id: "b", output_index: 1, content_index: i, delta: "z" }),
  ]);
  await paid(review(say, { answer: sends(perItem) }), "codex-answer-holds-key");
  assert.equal(saved(), "cut", "one item's parts are joined on their own");
  // (2) A key with a quote and a backslash, its JSON-escaped form sent as decoded deltas shorter than eight characters.
  const QUOTED = 'fake-"provider\\key-0123456789';
  const escaped = JSON.stringify(QUOTED).slice(1, -1);
  const esc = [...escaped.match(/.{1,6}/gs).map((p) => ev({ type: "response.output_text.delta", item_id: "i", delta: p })), DONE];
  await paid(review(say, { answer: sends(esc), apiKey: async () => QUOTED }), "codex-answer-holds-key");
  assert.equal(saved(), "cut", "a join is checked for every written form of the key");
  // (3) A data line nested far deeper than any event: judged `bad` and charged, and the host goes on to the next review.
  const deep = `data: ${"[".repeat(200_000)}${"]".repeat(200_000)}\n\n`;
  await paid(review(say, { answer: sends([deep]) }), "codex-bad-answer");
  assert.equal(saved(), "cut");
  // Pre-review (medium): JSON held in a string (a tool call's arguments) nested past the bound is `bad`, not plain text.
  const spelled = `"${[...KEY].map((c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`).join("")}"`; // no form of the key in its bytes
  const args = `${"[".repeat(70)}${spelled}${"]".repeat(70)}`;
  await paid(review(say, { answer: sends([ev({ type: "response.output_item.done", item: { type: "function_call", arguments: args } }), DONE]) }), "codex-bad-answer");
  assert.equal(saved(), "cut");
  // Pre-review (medium, F3): an answer of many short strings under the byte bound is `bad`, never held in hundreds of MB.
  const { MAX_ANSWER_STRINGS } = await import("../dist/index.js");
  const many = `data: ${JSON.stringify({ type: "x", v: Array.from({ length: MAX_ANSWER_STRINGS }, (_, i) => String(i % 10)) })}\n\n`;
  await paid(review(say, { answer: sends([many, DONE]) }), "codex-bad-answer");
  assert.equal(saved(), "cut");
  // Codex PR563-r2 (medium, F1): a repeated member name is `bad`: JSON.parse would drop the earlier member, and the original bytes are passed on.
  const dup = `data: {"type":"x","delta":${JSON.stringify(KEY.slice(0, 8))},"delta":"harmless"}\n\n`;
  await paid(review(say, { answer: sends([dup, DONE]) }), "codex-bad-answer");
  assert.equal(saved(), "cut", "a repeated member name is refused");
  // Codex PR563-r2 (medium, F3): empty values count too, and are counted before anything is built.
  const empties = `data: [${Array.from({ length: MAX_ANSWER_STRINGS }, () => "[]").join(",")}]\n\n`;
  await paid(review(say, { answer: sends([empties, DONE]) }), "codex-bad-answer");
  assert.equal(saved(), "cut", "millions of empty arrays are over the bound");
  const nested = (d) => (d === 0 ? "x" : [nested(d - 1)]);
  await review(say, { answer: sends([`data: ${JSON.stringify({ type: "x", v: nested(60) })}\n\n`, DONE]) });
  assert.ok(saved().startsWith("data: "), "an event within the depth bound is passed on");
});

test("Codex PR561-r3: an answer over the bound is cut and charged; Codex's idle limit is the run's own", async () => {
  const got = `const t = await fetch(url + "/responses", { method: "POST", headers: { authorization: "Bearer " + env.RELAY_TOKEN }, body: JSON.stringify({ model, store: false, stream: true, tools: [] }) }).then((r) => r.text()).catch(() => "cut"); save({ t, toml });`;
  const { MAX_ANSWER_BYTES } = await import("../dist/index.js");
  const big = (res) => { res.setHeader("content-type", "text/event-stream"); res.end(`data: ${JSON.stringify({ t: "x".repeat(MAX_ANSWER_BYTES) })}\n\n`); };
  await paid(review(`${got} say(${JSON.stringify(JSON.stringify(PASS))}); done();`, { answer: big }), "codex-bad-answer");
  assert.equal(saved().t, "cut");
  await review(`${got} say(${JSON.stringify(JSON.stringify(PASS))}); done();`, {}, { timeoutMs: 20_000 });
  assert.ok(saved().toml.includes("stream_idle_timeout_ms = 20000\n"), "a held answer is not ended by Codex as idle");
});

test("Codex PR561-r2 (F1): the provider's headers never reach Codex, its content type included", async () => {
  const got = `const r = await fetch(url + "/responses", { method: "POST", headers: { authorization: "Bearer " + env.RELAY_TOKEN }, body: JSON.stringify({ model, store: false, stream: true, tools: [] }) }); save({ type: r.headers.get("content-type"), extra: r.headers.get("x-provider"), body: await r.text() });`;
  const answer = (res) => { res.setHeader("content-type", `text/event-stream; k=${KEY}`); res.setHeader("x-provider", KEY); res.end(DONE); };
  await review(`${got} say(${JSON.stringify(JSON.stringify(PASS))}); done();`, { answer });
  assert.deepEqual(saved(), { type: "text/event-stream", extra: null, body: DONE });
});

test("Codex PR561-r2: Codex never runs without its own user, nor as root; nothing is sent or paid", async () => {
  for (const user of [undefined, null, { uid: 0, gid: 65534 }, { uid: 65534, gid: 0 }, { uid: -1, gid: 1 }, { uid: 1.5, gid: 1 }, { uid: "1", gid: 1 }]) {
    await notStarted(review(OK, { user }), "bad_user");
    assert.equal(s.calls.length, 0);
  }
});

test("a provider that answers with an upgrade is a failed call, at once", async () => {
  const answer = (res) => res.socket.end("HTTP/1.1 101 Switching Protocols\r\nupgrade: x\r\nconnection: upgrade\r\n\r\n");
  await paid(review("save(await call()); process.exit(1);", { answer }), "codex-failed");
  assert.equal(saved(), 502);
});

test("a connection that stands once the relay is closed is not written to", async () => {
  s.calls = [];
  let held;
  // Holds back what the relay does when its connection stands.
  const taken = new Promise((r) => { held = r; });
  const holds = (a, h) => { const up = open(a, h); up.once("socket", (c) => process.nextTick(() => { const all = c.listeners("connect"); c.removeAllListeners("connect"); held(() => all.forEach((f) => f.call(c))); })); return up; };
  const relay = await openRelay({ key: KEY, model: "m", address: "203.0.114.9", signal: new AbortController().signal, mayStart: () => true, open: holds });
  const asked = fetch(`${relay.baseUrl}/responses`, { method: "POST", headers: { authorization: `Bearer ${relay.token}` }, body: JSON.stringify({ model: "m", store: false }) }).then((r) => r.text(), () => "cut");
  const stands = await taken;
  // In one turn: the run reads `started`, the relay closes, and only then the connection stands.
  assert.equal(relay.started(), false);
  const done = relay.close();
  stands();
  assert.equal(relay.started(), false);
  await Promise.all([done, asked]);
  assert.equal(s.calls.length, 0);
});

test("a closed relay takes no call, and a stop ends the one in flight", async () => {
  const c = new AbortController();
  s.answer = (res) => { res.write("data: 1\n\n"); };
  const relay = await openRelay({ key: KEY, model: "m", address: "203.0.114.9", signal: c.signal, mayStart: () => true, open });
  const ask = () => fetch(`${relay.baseUrl}/responses`, { method: "POST", headers: { authorization: `Bearer ${relay.token}` }, body: JSON.stringify({ model: "m", store: false }) }).then((r) => r.text());
  const held = ask();
  setTimeout(() => c.abort(), 100);
  await assert.rejects(held);
  assert.equal(relay.started(), true);
  await relay.close();
  await assert.rejects(ask());
});
