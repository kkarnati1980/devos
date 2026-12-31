// M3.4 c3-b-2c (DEVOS-314), design note "One reader, one budget, no joins" (Codex PR563-r3), under the existing c3-b-2b
// row's PR563-r1 test: the judge reads the answer with one cursor, charges one budget before anything exists, and keeps no
// provider text in its joins.
import { test } from "node:test";
import assert from "node:assert/strict";
const { judgeAnswer, joinFor, MAX_ANSWER_BYTES, MAX_ANSWER_STRINGS, MAX_GROUP_KEY_CHARS } = await import("../dist/index.js");

const KEY = "sk-proj-fake0123456789abcdefABCDEF";
const forms = [Buffer.from(KEY)];
const judge = (s) => judgeAnswer(Buffer.from(s), forms, KEY);
const delta = (d, more = {}) => `data: ${JSON.stringify({ type: "response.output_text.delta", item_id: "i", output_index: 0, delta: d, ...more })}\n\n`;
const underBound = (unit) => unit.repeat(Math.floor((MAX_ANSWER_BYTES - 1) / unit.length));

test("Codex PR563-r3 (F3): short lines up to the byte bound are over the one budget, and never split into a list", () => {
  for (const unit of [":x\n", "\n", "data: [DONE]\n"]) assert.equal(judge(underBound(unit)), "bad", JSON.stringify(unit));
  assert.equal(judge(":x\n".repeat(1000) + delta("fine") + "data: [DONE]\n\n"), "ok");
});

test("Codex PR563-r3 (low): a CR is dropped only before a LF; a final CR is bad", () => {
  assert.equal(judge(delta("a") + "data: [DONE]\r"), "bad");
  assert.equal(judge(delta("a") + "\r"), "bad");
  assert.equal(judge(delta("a") + "data: [DONE]\r\n\r\n"), "ok");
});

test("Codex PR563-r3: tokens and comment lines share one budget over several events", () => {
  const n = Math.floor(MAX_ANSWER_STRINGS / 2);
  const tokens = `data: [${Array.from({ length: n }, () => "1").join(",")}]\n\n`;
  const comments = ":c\n".repeat(n);
  assert.equal(judge(tokens), "ok");
  assert.equal(judge(comments), "ok");
  assert.equal(judge(comments + tokens + tokens), "bad");
});

test("Codex PR563-r3: a join group's key is absent, null, a number or a short string, else bad", () => {
  assert.equal(judge(delta("a", { item_id: { x: 1 } })), "bad");
  assert.equal(judge(delta("a", { item_id: "x".repeat(MAX_GROUP_KEY_CHARS + 1) })), "bad");
  assert.equal(judge(delta("a", { item_id: "x".repeat(MAX_GROUP_KEY_CHARS) })), "ok");
  assert.equal(judge(delta("a", { item_id: null, output_index: 3 })), "ok");
});

test("Codex PR563-r3: a valid 7 MiB string is ok; a 2 000-digit number is bad", () => {
  assert.equal(judge(`data: ${JSON.stringify({ type: "x", t: "y".repeat(7 * 1_048_576) })}\n\n`), "ok");
  assert.equal(judge(`data: {"type":"x","n":${"9".repeat(2000)}}\n\n`), "bad");
  assert.equal(judge(`data: {"type":"x","n":-12.5e+3}\n\n`), "ok");
});

test("Codex PR563-r3: the key as one-character deltas, with a false start, and after a long delta, is met", () => {
  const chars = [...KEY].map((c) => delta(c)).join("");
  assert.equal(judge(chars), "leaked");
  assert.equal(judge([...KEY.slice(0, 5)].map((c) => delta(c)).join("") + chars), "leaked");
  assert.equal(judge(delta("z".repeat(1_000_000)) + chars), "leaked");
  assert.equal(judge([...KEY.slice(0, -1)].map((c) => delta(c)).join("") + delta("!")), "ok");
  // A later `bad` beats an earlier `leaked`.
  assert.equal(judge(chars + "nonsense\n\n"), "bad");
});

test("Codex PR563-r3: a Join holds only its state, and finds exactly what join('').includes() finds (seeded table)", () => {
  let seed = 42;
  const rnd = (n) => { seed = (seed * 1103515245 + 12345) % 2 ** 31; return seed % n; };
  const alpha = "aab";
  for (let round = 0; round < 3000; round++) {
    const f = Array.from({ length: 1 + rnd(5) }, () => alpha[rnd(3)]).join("");
    const g = Array.from({ length: 1 + rnd(4) }, () => alpha[rnd(3)]).join("");
    const parts = Array.from({ length: rnd(6) }, () => Array.from({ length: rnd(5) }, () => alpha[rnd(3)]).join(""));
    const j = joinFor([f, g]);
    for (const p of parts) j.feed(p);
    const all = parts.join("");
    assert.equal(j.found, all.includes(f) || all.includes(g), JSON.stringify({ f, g, parts }));
  }
});

test("Codex PR564-r1 (medium, F1): top-level deltas are joined on their own; a nested field named delta between them hides nothing", () => {
  const parts = KEY.match(/.{1,7}/g);
  const answer = parts.map((p, i) => delta(p, { type: `t${i}`, item_id: `i${i}`, output_index: i, content_index: i }) +
    `data: ${JSON.stringify({ type: `n${i}`, item: { delta: "z" } })}\n\n`).join("");
  assert.equal(judge(answer), "leaked");
});

test("pre-review (low): the values of one event are joined without its member names", () => {
  const parts = KEY.match(/.{1,7}/g);
  const ev = Object.fromEntries(parts.map((p, i) => [`f${i}`, p]));
  assert.equal(judge(`data: ${JSON.stringify(ev)}\n\n`), "leaked");
});

test("Codex PR564-r2 (medium, F1): message parts are joined by their field path; a nested metadata.text between them hides nothing", () => {
  const parts = KEY.match(/.{1,7}/g);
  const content = parts.map((p) => ({ type: "output_text", text: p, metadata: { text: "z" } }));
  const ev = { type: "response.output_item.done", output_index: 0, item: { type: "message", id: "m", content } };
  assert.equal(judge(`data: ${JSON.stringify(ev)}\n\n`), "leaked");
  // Over the answer too: one part per event, each event with a nested field of the same name.
  const each = parts.map((p, i) => `data: ${JSON.stringify({ type: `e${i}`, part: { text: p, extra: { text: "z" } } })}\n\n`).join("");
  assert.equal(judge(each), "leaked");
  // The same pieces under different paths, one per event, are not a join Codex makes.
  const scattered = parts.map((p, i) => `data: ${JSON.stringify({ type: `e${i}`, [`f${i}`]: { text: p } })}\n\n`).join("");
  assert.equal(judge(scattered), "ok");
});

test("Codex PR564-r2 (low): a written form in the raw bytes followed by a bad line is bad", () => {
  assert.equal(judge(delta(KEY)), "leaked");
  assert.equal(judge(delta(KEY) + "nonsense\n\n"), "bad");
  assert.equal(judge(`:${KEY}\n` + "data: {\n\n"), "bad");
});

test("pre-review of PR564 r3 (F1): an event Codex's parser drops never sits in a join; it is bad", () => {
  const parts = KEY.match(/.{1,7}/g);
  const join = (between) => parts.map((p) => delta(p, { content_index: 0 }) + between).join("");
  assert.equal(judge(join("")), "leaked");
  // A lone surrogate, escaped, is refused anywhere; a proper pair is ordinary text.
  assert.equal(judge(join('data: {"type":"response.output_text.delta","item_id":"i","output_index":0,"content_index":0,"delta":"\\ud800"}\n\n')), "bad");
  assert.equal(judge('data: {"type":"x","t":"\\udc00"}\n\n'), "bad");
  assert.equal(judge('data: {"type":"x","t":"\\ud800x"}\n\n'), "bad");
  assert.equal(judge('data: {"type":"x","t":"\\ud83d\\ude00"}\n\n'), "ok");
  // An index that is not a plain unsigned integer literal.
  for (const v of ["0.0", "-0", "0e0", "-1", "4294967296", "null", "true", '"0"']) {
    assert.equal(judge(`data: {"type":"response.output_text.delta","item_id":"i","output_index":0,"content_index":${v},"delta":"z"}\n\n`), "bad", v);
  }
  assert.equal(judge('data: {"type":"response.output_text.delta","item_id":"i","output_index":4294967295,"content_index":0,"delta":"z"}\n\n'), "ok");
  // A delta event whose type or item_id is not a string.
  assert.equal(judge(join(`data: ${JSON.stringify({ type: 7, delta: "z" })}\n\n`)), "bad");
  assert.equal(judge(join(`data: ${JSON.stringify({ type: "response.output_text.delta", item_id: 5, delta: "z" })}\n\n`)), "bad");
});

test("pre-review of PR564 r3, second pass (F1): an event of two data lines, an undispatched event, or an out-of-range number is bad", () => {
  const parts = KEY.match(/.{1,7}/g);
  const join = (between) => parts.map((p) => delta(p) + between).join("");
  const z = JSON.stringify({ type: "response.output_text.delta", item_id: "i", output_index: 0, delta: "zz" });
  assert.equal(judge(join(`data: ${z}\ndata: ${z}\n\n`)), "bad");
  assert.equal(judge(join(`data: ${z}\n:c\ndata: ${z}\n\n`)), "bad");
  assert.equal(judge(`event: x\ndata: ${z}\nid: 1\n\n`), "ok");
  assert.equal(judge(delta("a") + `data: ${z}\n`), "bad");
  for (const n of ["1e400", "-1e999"]) assert.equal(judge(join(`data: {"type":"response.output_text.delta","item_id":"i","output_index":0,"delta":"zz","item":{"n":${n}}}\n\n`)), "bad", n);
  assert.equal(judge(`data: {"type":"x","n":1e300}\n\n`), "ok");
});

test("Codex PR564-r3 (medium, F1): a member literally named part.text never shares a join with the nested part.text", () => {
  const parts = KEY.match(/.{1,7}/g);
  const each = parts.map((p, i) => `data: ${JSON.stringify({ type: `e${i}`, part: { text: p } })}\n\n` +
    `data: ${JSON.stringify({ type: `f${i}`, "part.text": "z" })}\n\n`).join("");
  assert.equal(judge(each), "leaked");
});

test("Codex PR564-r3 (medium): an index member's value is a number at every depth; a string, object or array is bad", () => {
  for (const v of ['"0"', "[]", "{}", "[0]"]) {
    assert.equal(judge(`data: {"type":"response.output_item.done","output_index":${v}}\n\n`), "bad", v);
    assert.equal(judge(`data: {"type":"x","item":{"content_index":${v}}}\n\n`), "bad", v);
  }
  assert.equal(judge(`data: {"type":"x","item":{"content_index":2,"after":"s"},"list":["0",{}]}\n\n`), "ok");
});

test("Codex PR565-r1 (medium, F1): strings are joined in the order the provider wrote them, not in JavaScript's member order", () => {
  const pieces = KEY.match(/.{1,6}/g);
  // Integer-like member names written in descending order: JSON.parse enumerates them ascending, so a reader of the
  // parsed object would see the pieces reversed.
  const desc = (ps) => `data: {"type":"x",${ps.map((p, i) => `"${ps.length - 1 - i}":${JSON.stringify(p)}`).join(",")}}\n\n`;
  assert.equal(judge(desc(pieces)), "leaked");
  assert.equal(judge(desc([...pieces].reverse())), "ok");
  // The same inside an array of objects and nested one level down.
  const nested = `data: {"type":"x","item":{${pieces.map((p, i) => `"${pieces.length - 1 - i}":${JSON.stringify(p)}`).join(",")}}}\n\n`;
  assert.equal(judge(nested), "leaked");
});

test("Codex PR565-r1 (low): an event's field name is held to the limit whatever its value; a long path is not", () => {
  const name = "n".repeat(MAX_GROUP_KEY_CHARS);
  assert.equal(judge(`data: ${JSON.stringify({ type: "x", [name]: "v" })}\n\n`), "ok");
  assert.equal(judge(`data: ${JSON.stringify({ type: "x", a: { [name]: { [name]: "v" } } })}\n\n`), "ok");
  assert.equal(judge(`data: ${JSON.stringify({ type: "x", [name + "n"]: 1 })}\n\n`), "bad");
  assert.equal(judge(`data: ${JSON.stringify({ type: "x", [name + "n"]: "v" })}\n\n`), "bad");
});

test("Codex PR565-r2 (medium, F1): a string that is not JSON feeds nothing of its partial parse into the event's join", () => {
  const ev = (args) => `data: ${JSON.stringify({ type: "x", a: args[0], b: args[1], c: args[2] })}\n\n`;
  const first = JSON.stringify(["sk-pro", "j-fake"]);
  const last = JSON.stringify(["012345", "6789ab", "cdefAB", "CDEF"]);
  assert.equal(judge(ev([first, '["z",', last])), "leaked");
  assert.equal(judge(ev([first, "plain", last])), "leaked");
  assert.equal(judge(ev([first, '["z"]', last])), "ok");
});

test("pre-review of PR565 r3 (low): a member name that looks like JSON is never read once more as JSON", () => {
  const data = `data: {"type":"x","a":"[\\"sk-pro\\",\\"j-fake\\"]","[\\"z\\"]":1,"c":"[\\"012345\\",\\"6789ab\\",\\"cdefAB\\",\\"CDEF\\"]"}\n\n`;
  assert.equal(judge(data), "leaked");
});
