// M3.1-b2 (docs/modules/M3.1.md, decision 5): the model route's pure checks (AT6, Goal 1, design note "The key never crosses back").
import { test } from "node:test";
import assert from "node:assert/strict";
import { MODEL_KEY_SHAPE, isModelKey, modelBodyRefusal, checkedBody, betaHeader, responseHeaders, headersLeakKey, KeyScan, MAX_MODEL_BODY } from "../dist/index.js";

const KEY = "test-key-not-real-0000";
const msg = (extra) => JSON.stringify({ model: "m", max_tokens: 1, messages: [{ role: "user", content: "hi" }], ...extra });

test("AT6 (Goal 1): a body that would make the API fetch or read files is refused with its reason", () => {
  for (const [body, reason] of [
    [msg({ tools: [{ type: "web_search_20250305", name: "web_search" }] }), "server-tool"],
    [msg({ tools: [{ type: "web_fetch_20250910", name: "web_fetch" }] }), "server-tool"],
    [msg({ tools: [{ type: "code_execution_20250825", name: "code_execution" }] }), "server-tool"],
    [msg({ tools: [{ type: 7, name: "x" }] }), "server-tool"],
    [msg({ tools: [{ type: "text_editor_x", name: "x" }] }), "server-tool"],
    [msg({ mcp_servers: [] }), "server-side"],
    [msg({ container: "c1" }), "server-side"],
    [msg({ system: [{ type: "text", text: "x", source: { type: "url", url: "https://evil.example" } }] }), "url-source"],
    [msg({ messages: [{ role: "user", content: [{ type: "image", source: { type: "url", url: "https://evil.example/a.png" } }] }] }), "url-source"],
    [msg({ messages: [{ role: "user", content: [{ type: "document", source: { type: "file", file_id: "f" } }] }] }), "url-source"],
    [msg({ messages: [{ role: "user", content: [{ type: "container_upload", file_id: "f" }] }] }), "file"],
    [msg({ tools: {} }), "body"],
    [msg({ tools: [null] }), "body"],
    ["not json", "body"],
    ["[]", "body"],
    ["null", "body"],
  ]) assert.equal(modelBodyRefusal(body), reason, body.slice(0, 80));
  // Client tools pass: none, custom, and the Anthropic-defined client tools; a tool call's own input is not walked.
  assert.equal(modelBodyRefusal(msg({ tools: [{ name: "Bash", input_schema: {} }, { type: "custom", name: "x" }, { type: "bash_20250124", name: "bash" }, { type: "text_editor_20250728", name: "e" }, { type: "computer_20250124", name: "c" }, { type: "memory_20250818", name: "m" }] })), null);
  assert.equal(modelBodyRefusal(msg({ messages: [{ role: "assistant", content: [{ type: "tool_use", id: "t", name: "Read", input: { file_id: "abc", source: { type: "url" } } }] }] })), null);
  // A tool's schema may name file_id: tool schemas are not walked.
  assert.equal(modelBodyRefusal(msg({ tools: [{ name: "Read", input_schema: { properties: { file_id: { type: "string" } } } }] })), null);
});

test("AT6 (Codex PR360-r1): depth and value count are bounded on the text before the parse", () => {
  assert.equal(modelBodyRefusal("[".repeat(200_000) + "]".repeat(200_000)), "body", "deep nesting never overflows the stack");
  assert.equal(modelBodyRefusal('{"a":' + "[".repeat(100_000) + "]".repeat(100_000) + "}"), "body");
  assert.equal(modelBodyRefusal('{"a":' + "[".repeat(60) + "]".repeat(60) + "}"), null);
  assert.equal(modelBodyRefusal("[" + "0,".repeat(200_001) + "0]"), "body");
  // Codex PR368-r1 (low): the value count on a top-level object, which the parse would otherwise accept.
  assert.equal(modelBodyRefusal('{"a":[' + "0,".repeat(200_001) + "0]}"), "body", "too many values in an object body");
  assert.equal(modelBodyRefusal('{"a":[' + "0,".repeat(1_000) + "0]}"), null, "a body under the value limit passes");
  assert.equal(modelBodyRefusal(JSON.stringify({ s: "[[[[,,,,".repeat(1000) })), null, "brackets inside strings do not count");
  assert.equal(modelBodyRefusal(JSON.stringify({ s: '\\"[[[['.repeat(1000) })), null, "an escaped quote does not end the string");
});

test("AT6: what is checked is exactly what is sent", () => {
  const dup = '{"model":"m","tools":[{"type":"web_search_20250305","name":"w"}],"tools":[]}';
  const out = checkedBody(Buffer.from(dup));
  assert.ok(Buffer.isBuffer(out));
  assert.equal(out.toString(), JSON.stringify(JSON.parse(dup)), "a duplicate key is sent as the value that was checked");
  assert.ok(!out.toString().includes("web_search"));
  assert.equal(checkedBody(Buffer.from([0x7b, 0xff, 0x7d])), "body", "invalid UTF-8 is refused, never replaced");
  assert.equal(checkedBody(Buffer.from(msg({ container: "c" }))), "server-side");
  // The re-serialised body is held to the limit too.
  assert.equal(checkedBody(Buffer.from(JSON.stringify({ s: "x".repeat(MAX_MODEL_BODY) }))), "too-large");
  assert.ok(Buffer.isBuffer(checkedBody(Buffer.from(JSON.stringify({ s: "x".repeat(MAX_MODEL_BODY - 16) })))));
});

test("AT6 (Goal 1): anthropic-beta values that turn on fetching or files are removed", () => {
  assert.equal(betaHeader("files-api-2025-04-14, interleaved-thinking-2025-05-14,mcp-client-2025-04-04"), "interleaved-thinking-2025-05-14");
  assert.equal(betaHeader("web-fetch-2025-09-10,web-search-x,code-execution-2025-08-25"), null);
  assert.equal(betaHeader(" , "), null);
});

test("AT6 (PR360-r3 low): hop-by-hop, proxy, cookie and Connection-named response headers are not passed back", () => {
  const out = responseHeaders({ connection: "close, X-Hop", "x-hop": "1", "proxy-authorization": "Basic x", "set-cookie": ["a=b"], "transfer-encoding": "chunked", "request-id": "r", "content-type": "application/json" });
  assert.deepEqual(out, { "request-id": "r", "content-type": "application/json" });
});

test("AT6 (design note \"The key never crosses back\"): a header carrying the key, or an encoding the scan cannot read, is caught", () => {
  assert.equal(headersLeakKey({ "content-type": "application/json", "request-id": "r" }, KEY), false);
  assert.equal(headersLeakKey({ "content-encoding": "identity" }, KEY), false);
  assert.equal(headersLeakKey({ "x-debug": `bad key ${KEY}` }, KEY), true);
  assert.equal(headersLeakKey({ "x-a": ["ok", `k=${KEY}`] }, KEY), true);
  assert.equal(headersLeakKey({ [`x-${KEY}`]: "1" }, KEY), true);
  assert.equal(headersLeakKey({ "content-encoding": "gzip" }, KEY), true);
  assert.equal(headersLeakKey({ "content-encoding": "identity, gzip" }, KEY), true);
  assert.equal(headersLeakKey({ "transfer-encoding": "chunked" }, KEY), false);
  assert.equal(headersLeakKey({ "transfer-encoding": "gzip, chunked" }, KEY), true, "a transfer coding Node leaves on the body");
  const mixed = "Test-Key-Not-Real-0000";
  assert.equal(headersLeakKey({ [`x-${mixed.toLowerCase()}`]: "1" }, mixed), true, "header names arrive lower-cased");
  assert.throws(() => new KeyScan(""));
  // Codex PR367-r1: a key JSON or SSE would escape cannot be scanned for every echo, so it fails closed.
  for (const bad of ['test-key-"not"-real-00', "test-key-not\\real-000", "test-key-n\u00f6t-real-00", "short-key"]) {
    assert.equal(MODEL_KEY_SHAPE.test(bad), false, bad);
    assert.throws(() => new KeyScan(bad), bad);
    assert.equal(headersLeakKey({ "content-type": "application/json" }, bad), true, bad);
  }
  assert.ok(MODEL_KEY_SHAPE.test("sk-ant-api03-AbC_dEf-0123456789"));
  // Codex PR367-r2: the export is a frozen copy; changing what an importer can reach changes no decision.
  assert.ok(Object.isFrozen(MODEL_KEY_SHAPE) && Object.isFrozen(KeyScan) && Object.isFrozen(KeyScan.prototype));
  assert.throws(() => { MODEL_KEY_SHAPE.test = () => true; });
  assert.throws(() => { KeyScan.prototype.push = () => Buffer.alloc(0); });
  assert.equal(isModelKey('test-key-"not"-real-00'), false);
  assert.equal(isModelKey("sk-ant-api03-AbC_dEf-0123456789"), true);
  // Codex PR367-r3, design note "The key lives in memory no one else can reach": no Buffer the scan hands back shares
  // backing memory with the key, so `.buffer` on any of them never shows it, and assigning a field changes nothing.
  const held = new KeyScan(KEY);
  held.key = "zzzzzzzzzzzzzzzz";
  const outs = [];
  for (let i = 0; i < 50; i++) outs.push(held.push(Buffer.from(`chunk ${i} `)));
  outs.push(held.end());
  for (const o of outs) assert.equal(Buffer.from(o.buffer).indexOf(KEY), -1, "the key's bytes are not in a returned Buffer's backing memory");
  // Chunks are unpooled, like socket reads, so a key found in the shared pool can only have come from the scan.
  const slow = (t) => { const b = Buffer.allocUnsafeSlow(Buffer.byteLength(t)); b.write(t); return b; };
  assert.equal(held.push(slow(`x ${KEY} y`)), null);
  // An echo split across two chunks leaves the key in no pooled or returned memory.
  const echo = new KeyScan(KEY);
  const first = echo.push(slow(`{"error":"invalid x-api-key ${KEY.slice(0, 12)}`));
  assert.equal(echo.push(slow(`${KEY.slice(12)} given"}`)), null);
  assert.equal(Buffer.from(first.buffer).indexOf(KEY), -1, "a returned Buffer's memory");
  assert.equal(Buffer.from(Buffer.from("x").buffer).indexOf(KEY), -1, "the shared pool");
  // After a match the scan stays stopped: a second echo split after it is never released, and end() gives nothing.
  const stop = new KeyScan(KEY);
  assert.equal(stop.push(slow(`a ${KEY} b ${KEY.slice(0, 10)}`)), null);
  assert.equal(stop.push(slow(`${KEY.slice(10)} more data after`)), null);
  assert.equal(stop.end().length, 0);
  // Codex PR368-r1, design note "The scan hands back only memory it wrote": a chunk that is a view into a larger
  // allocation holding the key outside the view (and so never scanned) gives back a Buffer that cannot reach the key.
  for (const tailFirst of [false, true]) {
    const head = "clean part one, long enough that some bytes are released past the held tail|";
    const big = slow(`${head}${KEY}`);
    const view = big.subarray(0, head.length);
    const v = new KeyScan(KEY);
    if (tailFirst) assert.notEqual(v.push(slow("ab")), null);
    const r = v.push(view);
    assert.notEqual(r, null, "the view itself is clean");
    assert.ok(r.length > 0, "bytes are released next to a held tail");
    assert.equal(Buffer.from(r.buffer).indexOf(KEY), -1, `tailFirst=${tailFirst}: the returned Buffer's backing memory`);
    assert.equal(r.byteOffset, 0);
    assert.equal(r.buffer.byteLength, r.length, "an exact allocation: no held-back bytes behind the returned ones");
  }
});

test("AT6 (design note \"The key never crosses back\"): the body scan never emits the key or any part of it at a match", () => {
    const body = Buffer.from(`{"error":"invalid x-api-key ${KEY} given"}`);
  const at = body.indexOf(KEY);
  for (let split = 0; split <= body.length; split++) {
    const s = new KeyScan(KEY);
    const a = s.push(body.subarray(0, split));
    const b = a === null ? null : s.push(body.subarray(split));
    const emitted = Buffer.concat([a ?? Buffer.alloc(0), b ?? Buffer.alloc(0)]);
    assert.ok(a === null || b === null, `split ${split}: the match was found`);
    assert.ok(emitted.length <= at, `split ${split}: nothing at or after the match was emitted`);
    assert.equal(emitted.toString(), body.subarray(0, emitted.length).toString(), `split ${split}: what was emitted is the body's start`);
  }
  // One byte at a time: the same.
  const s = new KeyScan(KEY);
  let out = Buffer.alloc(0);
  let hit = false;
  for (const c of body) { const r = s.push(Buffer.from([c])); if (r === null) { hit = true; break; } out = Buffer.concat([out, r]); }
  assert.ok(hit && out.length <= at);
  // A clean body passes whole, in order, once `end()` hands back the held tail.
  const clean = Buffer.from(`{"ok":true,"near":"${KEY.slice(0, -1)}"}`);
  for (let split = 0; split <= clean.length; split++) {
    const c = new KeyScan(KEY);
    const parts = [c.push(clean.subarray(0, split)), c.push(clean.subarray(split)), c.end()];
    assert.ok(parts.every((p) => p !== null));
    assert.equal(Buffer.concat(parts).toString(), clean.toString(), `split ${split}`);
  }
});
