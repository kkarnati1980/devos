// M3.3-b2 (docs/modules/M3.3.md, decision 7 and the design note "Linear redaction by token"): the log the Tester's model
// reads. With the flag off, for a short or secret-bearing log, or when the receipt is refused, the model gets the full
// log with every secret shape redacted; otherwise the checked receipt (M3.3-b1).
import { types } from "node:util";
import { TesterError } from "./errors.js";
import { READER_MIN_LOG_BYTES, verifyReceipt, type Receipt } from "./receipt.js";
import { KEYWORD_VALUE_SOURCES, SECRET_SOURCES, looksSecret } from "./secrets.js";

export type ContextReason = "flag-off" | "short-log" | "secret-pattern" | "receipt-refused";
export type ModelContext = { kind: "receipt"; receipt: Receipt } | { kind: "log"; log: string; reason: ContextReason };

export const REDACTED = "[redacted]";
/** A PEM private-key BEGIN line (`RSA `, `EC `, `ENCRYPTED ` or no type), the shape b1 detects. */
const PEM_BEGIN = /-----BEGIN [A-Z ]*PRIVATE KEY-----/;
/** The keyword rule as one source: b1's two keyword-value sources, either one (design note "One rule for detection and redaction"). */
const KEYWORD_VALUE = `(?:${KEYWORD_VALUE_SOURCES.map(([src]) => src).join(")|(?:")})`;

/**
 * Design notes "Linear redaction by token" (after #347's r3–r5) and "One rule for detection and redaction" (Codex
 * PR354-r3): no shape's regex span is ever replaced. Three forward steps, each linear in the log:
 * 1. A private-key BEGIN line ends what the model reads: from the token holding it, the rest of the log is one
 *    `[redacted]` (design note "A private-key BEGIN line ends what the model reads", Codex PR354-r1/r2: no END line is
 *    trusted).
 * 2. A keyword value (b1's KEYWORD_VALUE_SOURCES, the very rule b1 detects with) is redacted from its first character to
 *    the end of its line, and further while it continues (an open quote, a `\` continuation, a YAML block scalar; see
 *    `valueEnd`): a quoted value (`--password "correct horse battery staple"`) never leaks a later word. The keyword and
 *    its separator stay.
 * 3. What is left is split into maximal non-whitespace tokens (whitespace kept exactly), and a token is replaced whole
 *    by `[redacted]` when any secret shape of SECRET_SOURCES matches inside it.
 * So a log b1 does not detect is returned unchanged, and in a log it detects every detected value reads `[redacted]`.
 * Over-redaction is the safe direction.
 */
export function redactLog(log: string): string {
  if (typeof log !== "string") throw new TesterError("bad_input", "log is not text");
  return redactPem(log);
}

function redactPem(log: string): string {
  // Design note "A private-key BEGIN line ends what the model reads" (Codex PR354-r1/r2): an END line cannot be told
  // apart from a quotation of one (a diagnostic, interleaved worker output, a second key glued on), so no END line is
  // ever trusted. From the token holding the first BEGIN line, the rest of the log is one `[redacted]`.
  const m = new RegExp(PEM_BEGIN.source).exec(log);
  if (m === null) return redactValues(log);
  // Pre-review: the cut starts at the token holding the BEGIN line, so a value glued to the header (`xsk-…-----BEGIN …`)
  // goes with it. One backward scan within that token: linear.
  let start = m.index;
  while (start > 0 && !/\s/.test(log[start - 1] as string)) start--;
  return redactValues(log.slice(0, start)) + REDACTED;
}

/** The end of the line holding `i` (the index of its `\n`, or the end of the text). */
const lineEnd = (text: string, i: number): number => { const n = text.indexOf("\n", i); return n < 0 ? text.length : n; };
/** The quotes that can hold a value across lines (Codex pre-review of #354's replacement: backticks too). */
const QUOTES = ['"', "'", "`"] as const;
/** A YAML block scalar indicator (`|`, `>`, with `-`, `+` or an indent digit): the value is on the lines below it. */
const BLOCK_SCALAR = /^[|>][-+0-9]*(?:[ \t]+#.*)?[ \t]*\r?$/; // a YAML comment may follow it (pre-review)

/**
 * Where a keyword value starting at `start` ends (design note "One rule for detection and redaction", rule 2): the end
 * of its line, then on to later lines while the value continues there:
 * - a quote is open: the line holding the keyword holds an odd number of `"`, `'` or `` ` `` (counted from the start of
 *   that line, so a quote opened before the keyword counts too), up to the line of the closing quote, or the end of
 *   the text when none closes it;
 * - the line ends in a `\` (a shell continuation);
 * - the value is only a YAML block scalar indicator (a comment may follow it): the rest of the text (no block end is
 *   trusted, as no PEM END line is).
 * Each character is scanned once for quotes; each quote's next position is searched again only once `end` has passed
 * it, so the searches add at most one pass per quote kind (pre-review: one search per line was quadratic). Linear.
 */
function valueEnd(text: string, at: number, start: number): number {
  const ls = text.lastIndexOf("\n", at - 1) + 1; // within the text the keyword regex already passed over
  let end = lineEnd(text, start);
  // Pre-review (three rounds on where a YAML block ends: prefixed lines, keys with spaces, prefixes of changing width):
  // a block's end cannot be told from a log line, as a PEM END line cannot, so it is not looked for. A value that is
  // only a block scalar indicator takes the rest of the log, as a private-key BEGIN line does.
  if (BLOCK_SCALAR.test(text.slice(start, end))) return text.length;
  const parity = [0, 0, 0];
  const nextAt = [-2, -2, -2]; // -2: not searched yet; -1: none after the last search
  let scanned = ls;
  for (;;) {
    for (; scanned < end; scanned++) {
      const q = QUOTES.indexOf(text[scanned] as (typeof QUOTES)[number]);
      if (q >= 0) parity[q] = (parity[q] as number) ^ 1;
    }
    let next = -1;
    for (let q = 0; q < QUOTES.length; q++) {
      if (parity[q] === 0) continue;
      if (nextAt[q] !== -1 && (nextAt[q] as number) < end) nextAt[q] = text.indexOf(QUOTES[q] as string, end);
      if (nextAt[q] === -1) return text.length; // never closed: the rest of the text is the value
      if (next < 0 || (nextAt[q] as number) < next) next = nextAt[q] as number;
    }
    if (next >= 0) { end = lineEnd(text, next); continue; }
    // No quote open: a line ending in `\` (blanks and a CR after it allowed) continues on the next line.
    let k = end;
    while (k > start && (text[k - 1] === " " || text[k - 1] === "\t" || text[k - 1] === "\r")) k--;
    if (k > start && text[k - 1] === "\\" && end < text.length) { end = lineEnd(text, end + 1); continue; }
    return end;
  }
}

/** Step 2: each keyword value to the end of its (quoted) span; step 3 on the text between values. */
function redactValues(text: string): string {
  const kv = new RegExp(KEYWORD_VALUE, "gi"); // local: no lastIndex shared between calls
  let out = "";
  let pos = 0;
  for (;;) {
    kv.lastIndex = pos;
    const m = kv.exec(text);
    if (m === null) break;
    const start = m.index + m[0].length; // the lookahead put this on the value's first non-blank character
    out += redactTokens(text.slice(pos, start)) + REDACTED;
    pos = valueEnd(text, m.index, start);
  }
  return out + redactTokens(text.slice(pos));
}

/** Step 3: one non-global test per shape per token (no overlap bookkeeping, no rescans; each shape linear, M3.3-b1). */
function redactTokens(text: string): string {
  if (text.length === 0) return text;
  const shapes = SECRET_SOURCES.map(([src, flags]) => new RegExp(src, flags)); // non-global: no lastIndex state
  const parts = text.split(/(\s+)/); // odd indices are whitespace, kept exactly
  for (let i = 0; i < parts.length; i += 2) {
    const tok = parts[i] as string;
    if (tok.length > 0 && shapes.some((re) => re.test(tok))) parts[i] = REDACTED;
  }
  return parts.join("");
}

/**
 * What the Tester's model reads for one command's log. The receipt only when the flag is on, the log is long enough, it
 * holds no secret shape and `verifyReceipt` accepts the receipt; otherwise the full log with secret shapes redacted.
 */
export function modelContext(input: { log: string; rawExitCode: number | null; receipt?: unknown; readerOn: boolean }): ModelContext {
  let log: unknown, rawExitCode: unknown, receipt: unknown, on: unknown;
  try {
    if (typeof input !== "object" || input === null || types.isProxy(input)) throw new Error("not an object");
    ({ log, rawExitCode, receipt, readerOn: on } = input); // each field read once
  } catch {
    throw new TesterError("bad_input", "model context input is not a plain object");
  }
  if (typeof log !== "string") throw new TesterError("bad_input", "log is not text");
  const text = log;
  const full = (reason: ContextReason): ModelContext => ({ kind: "log", log: redactLog(text), reason });
  if (on !== true) return full("flag-off");
  if (looksSecret(text)) return full("secret-pattern");
  if (Buffer.byteLength(text, "utf8") < READER_MIN_LOG_BYTES) return full("short-log");
  const r = verifyReceipt(text, typeof rawExitCode === "number" ? rawExitCode : null, receipt);
  return r === null ? full("receipt-refused") : { kind: "receipt", receipt: r };
}
