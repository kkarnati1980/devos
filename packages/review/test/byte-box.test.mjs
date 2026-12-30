// Design note "The reply has one buffer" (docs/modules/M3.4.md, PR397-r4, PR560-r1): ByteBox keeps one growing buffer.
import { test } from "node:test";
import assert from "node:assert/strict";
const { ByteBox } = await import("../dist/index.js");

test("tiny pieces across every growth step come out whole, and the cap is never passed", () => {
  const cap = 200_000;
  const src = Buffer.alloc(cap, "x");
  src.write("start", 0);
  src.write("end", cap - 3);
  const box = new ByteBox(cap);
  for (let i = 0; i < cap; i += 7) assert.equal(box.add(src.subarray(i, Math.min(cap, i + 7))), true);
  assert.equal(box.size, cap);
  assert.ok(box.bytes().equals(src));
  assert.equal(box.add(Buffer.from("y")), false);
  assert.equal(box.size, cap);
  assert.ok(box.bytes().equals(src));
});

test("a piece that would pass the cap is not kept", () => {
  const box = new ByteBox(10);
  assert.equal(box.add(Buffer.from("123456")), true);
  assert.equal(box.add(Buffer.from("78901")), false);
  assert.equal(box.bytes().toString(), "123456");
});
