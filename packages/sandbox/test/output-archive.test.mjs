// M3.1-d1 (docs/modules/M3.1.md, AT12 and AT13): the output archive's store and the view of old outputs in a model request.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, mkdtempSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { ARCHIVE_OVER, archivedText, archiveView, MAX_ARTIFACT, MAX_MATCHES, MAX_PAGE, OutputArchive } from "../dist/index.js";

const sha = (b) => createHash("sha256").update(b).digest("hex");
const withArchive = (f) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "devos-archive-"));
  try { return f(new OutputArchive(`${dir}/a`), `${dir}/a`); } finally { rmSync(dir, { recursive: true, force: true }); }
};

test("AT12: output over 10 KiB is stored under its SHA-256, and smaller output is not", () => withArchive((a, dir) => {
  assert.equal(a.put(Buffer.alloc(ARCHIVE_OVER, 1)), "small");
  const out = randomBytes(ARCHIVE_OVER + 1);
  assert.deepEqual(a.put(out), { handle: sha(out), bytes: out.length });
  assert.deepEqual(a.put(out), { handle: sha(out), bytes: out.length }, "the same output is kept once");
  assert.deepEqual(readdirSync(dir), [sha(out)]);
  assert.equal(statSync(`${dir}/${sha(out)}`).mode & 0o777, 0o400);
  assert.equal(a.put(Buffer.alloc(MAX_ARTIFACT + 1)), "limit");
  rmSync(dir, { recursive: true });
  assert.equal(a.put(randomBytes(ARCHIVE_OVER + 1)), "failed");
}));

test("AT12: the archive refuses to outgrow its limit, and still serves what it has", () => withArchive((a) => {
  const big = (n) => Buffer.alloc(MAX_ARTIFACT, n);
  for (let i = 1; i <= 6; i++) assert.equal(a.put(big(i)).bytes, MAX_ARTIFACT);
  assert.equal(a.put(Buffer.alloc(ARCHIVE_OVER + 1, 9)), "limit");
  assert.equal(a.put(big(1)).bytes, MAX_ARTIFACT, "an output it already has needs no room");
  assert.equal(a.page(sha(big(6)), 0, 1).data[0], 6);
}));

test("AT13: the pages, joined, are the stored bytes; nothing is returned for a file that was changed", () => withArchive((a, dir) => {
  const out = randomBytes(2 * MAX_PAGE + 777);
  const { handle } = a.put(out);
  const got = [];
  for (let at = 0; at !== null;) {
    const p = a.page(handle, at);
    assert.ok(p.data.length <= MAX_PAGE);
    assert.deepEqual([p.offset, p.bytes], [at, out.length]);
    got.push(p.data);
    at = p.next;
  }
  assert.equal(got.length, 3);
  assert.equal(sha(Buffer.concat(got)), handle);
  assert.deepEqual(a.page(handle, 5, 10).data, out.subarray(5, 15));
  assert.deepEqual(a.page(handle, out.length), { data: Buffer.alloc(0), offset: out.length, bytes: out.length, next: null });
  for (const [o, l] of [[-1, 5], [1.5, 5], [0, 0], [0, -1], [out.length + 1, 5], [Number.NaN, 5]]) assert.equal(a.page(handle, o, l), null, `${o} ${l}`);
  for (const h of ["", "../etc/passwd", "a".repeat(64), handle.toUpperCase()]) assert.equal(a.page(h), null);
  const file = `${dir}/${handle}`;
  chmodSync(file, 0o600);
  const other = Buffer.from(out); other[9] ^= 1;
  writeFileSync(file, other);
  assert.equal(a.page(handle), null, "same size, other bytes");
  assert.equal(a.grep(handle, "x"), null);
  assert.deepEqual(a.put(out), { handle, bytes: out.length });
  assert.deepEqual(a.page(handle, 0, 20).data, out.subarray(0, 20), "stored again after it was changed");
  rmSync(file); symlinkSync("/dev/zero", file);
  assert.equal(a.page(handle), null, "a link is never followed");
}));

test("AT13: grep returns the matching lines with their byte offsets", () => withArchive((a) => {
  const lines = Array.from({ length: 900 }, (_, i) => (i % 300 === 7 ? `é${i} FAIL é` : `é line ${i} of the log`));
  lines.push("", "FAIL FAIL twice on one line", "last FAIL");
  const out = Buffer.from(lines.join("\n"));
  const { handle } = a.put(out);
  const g = a.grep(handle, "FAIL");
  assert.equal(g.more, false);
  assert.deepEqual(g.matches.map((m) => [m.line, m.text]), lines.flatMap((l, i) => (l.includes("FAIL") ? [[i + 1, l]] : [])));
  for (const m of g.matches) {
    assert.equal(a.page(handle, m.offset, m.bytes).data.toString(), m.text);
    assert.equal(a.page(handle, m.at, 4).data.toString(), "FAIL");
    assert.equal(m.cut, false);
  }
  assert.deepEqual(a.grep(handle, "no such"), { matches: [], more: false });
  assert.deepEqual(a.grep(handle, ".*").matches, [], "a fixed string, not a pattern");
  for (const bad of ["", "a\nb", "x".repeat(257)]) assert.equal(a.grep(handle, bad), null);
  const many = a.put(Buffer.from("hit\n".repeat(5000)));
  const h = a.grep(many.handle, "hit");
  assert.deepEqual([h.matches.length, h.more, h.matches.at(-1).line], [MAX_MATCHES, true, MAX_MATCHES]);
  // A line longer than a page: the cut is said, and the match itself can be paged to.
  const long = a.put(Buffer.from(`first\n${"日".repeat(60_000)}NEEDLE${"本".repeat(20_000)} exit 1\nlast`));
  const [l, ...rest] = a.grep(long.handle, "NEEDLE").matches;
  assert.equal(rest.length, 0);
  assert.deepEqual([l.offset, l.line, l.at, l.bytes, l.cut], [6, 2, 180_006, 240_013, true]);
  assert.equal(a.page(long.handle, l.at, 6).data.toString(), "NEEDLE");
  assert.ok(l.text.startsWith("NEEDLE本") && Buffer.byteLength(l.text) <= 500 && !l.text.includes("\ufffd"));
  // A match near the end keeps the text before it, wherever the cut falls in a character.
  for (const pad of ["", "a", "ab", "abc"]) {
    const near = a.put(Buffer.from(`${"日".repeat(9000)}${pad} exit 1`));
    const [e] = a.grep(near.handle, "exit 1").matches;
    assert.ok(e.cut && e.text.endsWith(`日${pad} exit 1`) && Buffer.byteLength(e.text) <= 500 && !e.text.includes("\ufffd"), `pad ${pad.length}: ${e.text.slice(-12)}`);
  }
}));

const out = Buffer.from(`START ${"日本 line\n".repeat(2000)}END 😀`);
const stored = { handle: sha(out), bytes: out.length };
const full = archivedText(stored, out);
/** A conversation in which `turns` assistant turns follow the tool result. */
const request = (content, turns) => ({ model: "m", messages: [
  { role: "user", content: "go" }, { role: "assistant", content: [{ type: "tool_use", id: "t", name: "run_command", input: {} }] },
  { role: "user", content: [{ type: "tool_result", tool_use_id: "t", content }] },
  ...Array.from({ length: turns }, (_, i) => [{ role: "assistant", content: `a${i}` }, { role: "user", content: `u${i}` }]).flat(),
] });

test("AT12: an archived output is in full in two requests, then a handle, its size and its start and end", () => {
  for (const wrap of [(t) => t, (t) => [{ type: "text", text: t }]]) {
    for (const turns of [0, 1]) {
      const r = request(wrap(full), turns);
      const same = structuredClone(r);
      assert.equal(archiveView(r), 0);
      assert.deepEqual(r, same, `request ${turns + 1} carries it in full`);
    }
    const third = request(wrap(full), 2);
    assert.equal(archiveView(third), 1);
    const c = third.messages[2].content[0].content;
    const text = typeof c === "string" ? c : c[0].text;
    assert.ok(text.startsWith(`[devos-output sha256:${stored.handle} bytes:${out.length}]\n`));
    assert.ok(text.includes("\nSTART 日本 line\n") && text.endsWith("END 😀") && text.length < 2400);
    assert.deepEqual(JSON.parse(JSON.stringify(third)), third);
    const shape = request(wrap("x"), 2), bare = structuredClone(third);
    if (typeof c === "string") bare.messages[2].content[0].content = "x"; else bare.messages[2].content[0].content[0].text = "x";
    assert.deepEqual(bare, shape, "nothing else in the request changes");
    // The same output keeps the same short form in every later request, and shortening is stable.
    const later = request(wrap(full), 7);
    archiveView(later);
    assert.deepEqual(later.messages[2], third.messages[2]);
    assert.equal(archiveView(later), 0);
  }
});

test("AT12: only an archived output is shortened, each by its own age; other input is left as it is", () => {
  const two = request(full, 2);
  two.messages.push({ role: "assistant", content: [{ type: "tool_use", id: "t2", name: "run_command", input: {} }] }, { role: "user", content: [{ type: "tool_result", tool_use_id: "t2", content: full }] });
  assert.equal(archiveView(two), 1);
  assert.equal(two.messages.at(-1).content[0].content, full);
  // Two assistant messages in a row are one turn, so one request.
  const split = request(full, 1);
  split.messages.splice(4, 0, { role: "assistant", content: "b" });
  assert.equal(archiveView(split), 0);
  const asIs = [
    request("y".repeat(50_000), 5), request(`[devos-output sha256:${stored.handle} bytes:5]\nshort`, 5), request(` ${full}`, 5),
    request([{ type: "text", text: full }, { type: "text", text: "more" }], 5), request([{ type: "image", source: {} }], 5), request(undefined, 5),
    { messages: [{ role: "user", content: full }, { role: "assistant", content: "a" }, { role: "user", content: "b" }, { role: "assistant", content: "c" }] },
    { messages: "x" }, {}, { messages: [null, 1, [], { role: "user" }, { role: "user", content: [null, 3, { type: "tool_result" }] }, { role: "assistant" }, { role: "user" }, { role: "assistant" }] },
  ];
  for (const r of asIs) {
    const same = structuredClone(r);
    assert.equal(archiveView(r), 0);
    assert.deepEqual(r, same);
  }
  // A cut never leaves half of a surrogate pair.
  const emoji = Buffer.from(`x${"😀".repeat(9000)}x`);
  const e = request(archivedText({ handle: sha(emoji), bytes: emoji.length }, emoji), 2);
  archiveView(e);
  assert.ok(e.messages[2].content[0].content.isWellFormed());
});
