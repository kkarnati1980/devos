// M3.4-c3 (docs/modules/M3.4.md, design note "The reply has one buffer", applied to the host service by Codex PR559-r1):
// every byte stream the host review service collects (the socket's request line, the provider's reply, a program's output)
// goes into one contiguous buffer that grows geometrically and never past its cap. No per-chunk object is kept, so what a stream costs depends only on its length (at most twice the cap during a grow),
// never on how it was cut.

const FIRST = 65_536;

export class OneBuffer {
  #buf = Buffer.alloc(0);
  #size = 0;
  readonly #cap: number;

  constructor(cap: number) {
    if (!Number.isSafeInteger(cap) || cap < 0) throw new RangeError("cap");
    this.#cap = cap;
  }

  get size(): number { return this.#size; }

  /** Copies `c` in. False, with nothing kept from `c`, when it would take the buffer past its cap. */
  push(c: Buffer): boolean {
    const size = this.#size + c.length;
    if (size > this.#cap) return false;
    if (size > this.#buf.length) {
      const grown = Buffer.allocUnsafe(Math.min(this.#cap, Math.max(size, this.#buf.length * 2, FIRST)));
      this.#buf.copy(grown, 0, 0, this.#size);
      this.#buf = grown;
    }
    c.copy(this.#buf, this.#size);
    this.#size = size;
    return true;
  }

  /** The bytes so far, as an exact copy: it never shares the grown buffer's spare room or a pooled allocation. */
  bytes(): Buffer {
    const out = Buffer.alloc(this.#size);
    this.#buf.copy(out, 0, 0, this.#size);
    return out;
  }

  /** The bytes kept now, spare room included (for tests of the growth rule). */
  get capacity(): number { return this.#buf.length; }
}
