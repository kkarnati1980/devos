// M3.4 design note "The reply has one buffer" (Codex PR559-r1): the one growing buffer every host-side reader uses.
import { test } from "node:test";
import assert from "node:assert/strict";
const { OneBuffer } = await import("../dist/index.js");

test("grows geometrically from 64 KiB, never past its cap, keeps nothing of a chunk that would pass it", () => {
  const b = new OneBuffer(200_000);
  const caps = new Set();
  for (let i = 0; i < 200_000; i += 7) { assert.equal(b.push(Buffer.alloc(Math.min(7, 200_000 - i), i % 251)), true); caps.add(b.capacity); }
  assert.equal(b.size, 200_000);
  assert.deepEqual([...caps], [65_536, 131_072, 200_000]);
  const all = b.bytes();
  for (let i = 0; i < 200_000; i += 7) assert.equal(all[i], i % 251);
  assert.equal(b.push(Buffer.from("x")), false);
  assert.equal(b.size, 200_000);
});

test("its bytes are an exact copy, and a zero or bad cap is handled", () => {
  const b = new OneBuffer(10);
  b.push(Buffer.from("abc"));
  const out = b.bytes();
  assert.equal(out.toString(), "abc");
  assert.equal(out.buffer.byteLength, 3, "its own memory, not a pooled or grown one");
  b.push(Buffer.from("d"));
  assert.equal(out.toString(), "abc", "a later push does not change bytes already given");
  const z = new OneBuffer(0);
  assert.equal(z.push(Buffer.alloc(0)), true);
  assert.equal(z.push(Buffer.from("x")), false);
  assert.throws(() => new OneBuffer(-1), RangeError);
  assert.throws(() => new OneBuffer(1.5), RangeError);
});
