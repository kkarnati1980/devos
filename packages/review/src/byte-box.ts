// Design note "The reply has one buffer" (docs/modules/M3.4.md, PR397-r4, PR560-r1): bytes from outside are copied into one
// buffer that grows geometrically and never past `cap`, so what a stream costs depends on its length, not on how many pieces
// it came in.
export class ByteBox {
  private buf = Buffer.allocUnsafe(0);
  private used = 0;
  constructor(private readonly cap: number) {}
  get size(): number { return this.used; }
  /** False (nothing kept) when the chunk would pass the cap. */
  add(c: Buffer): boolean {
    if (this.used + c.length > this.cap) return false;
    if (this.used + c.length > this.buf.length) {
      const grown = Buffer.allocUnsafe(Math.min(this.cap, Math.max(this.used + c.length, this.buf.length * 2, 65536)));
      this.buf.copy(grown, 0, 0, this.used);
      this.buf = grown;
    }
    c.copy(this.buf, this.used);
    this.used += c.length;
    return true;
  }
  /** A view of what was kept (valid until the next add). */
  bytes(): Buffer { return this.buf.subarray(0, this.used); }
}
