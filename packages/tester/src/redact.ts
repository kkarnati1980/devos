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
 * 2. A keyword value (b1's KEYWORD_VALUE_SOURCES, the very rule b1 detects with) ends what the model reads: from its first
 *    character, the rest of the log is one `[redacted]` (design note "A keyword value ends what the model reads").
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

/**
 * Step 2 (design note "A keyword value ends what the model reads", Codex PR358-r1): from the first keyword value (b1's
 * KEYWORD_VALUE_SOURCES, the rule b1 detects with), the rest of the text is one `[redacted]`. Where a value ends cannot
 * be told from a log (escaped quotes, several keywords on a line, block scalars, folded lines: #354 r3, PR358-r1 and
 * three pre-review rounds), so, as with a private-key BEGIN line, no end is looked for. The keyword and its separator
 * stay; step 3 runs on the text before the value. One regex search: linear.
 */
function redactValues(text: string): string {
  const m = new RegExp(KEYWORD_VALUE, "i").exec(text); // local and non-global: no lastIndex state
  if (m === null) return redactTokens(text);
  return redactTokens(text.slice(0, m.index + m[0].length)) + REDACTED;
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

/** Where a URL's authority may start: `//`, also as a JSON text escapes it (`\/\/`, up to 8 backslashes) or a URL encodes it (`%2F`). */
const AUTHORITY = /(?:\\{0,8}\/|%2[Ff]){2}/;
/**
 * The run's proxy token by its shape (M3.1 decision 6: 43 characters of `[A-Za-z0-9_-]`), wherever and however it is
 * spelled (double-encoded, `\u0040`, an HTML entity, a Basic-auth header, bare). Codex PR605-r1 and its pre-review: a list of
 * spellings is never complete. Any token holding such a run goes whole; over-redaction is the safe direction.
 */
const RUN_TOKEN = /[A-Za-z0-9_-]{43}/;

/**
 * Decision 17: a run's output as it is stored. Every rule reads the raw text and none reads what another one left, so no
 * order of rules can hide a secret (Codex PR601-r2: the keyword rule took the `@` the URL rule looked for). The credential ends at the last `@` or its URL encoding `%40` (Codex PR605-r1: an encoded proxy address has no literal `@`). `redactLog`'s
 * two cuts are found in the raw text. Before the cut, a token goes whole when it holds a secret shape or the run's
 * token; otherwise what stands between its first `//` and its last `@` or `%40` goes, of any length and with any character in it.
 * So a token such as `https://host/@scope/x` loses its host too: over-redaction is the safe direction. Linear in the text.
 */
export function redactOutput(raw: string): string {
  const pem = PEM_BEGIN.exec(raw);
  const value = new RegExp(KEYWORD_VALUE, "i").exec(raw);
  let end = value === null ? raw.length : value.index + value[0].length;
  if (pem !== null && pem.index < end) {
    end = pem.index;
    while (end > 0 && !/\s/.test(raw[end - 1] as string)) end--;
  }
  const shapes = SECRET_SOURCES.map(([src, flags]) => new RegExp(src, flags));
  const parts = raw.split(/(\s+)/); // odd indices are whitespace, kept exactly
  const out: string[] = [];
  for (let i = 0, at = 0; i < parts.length && at < end; at += (parts[i] as string).length, i++) {
    const token = parts[i] as string; // as printed
    const kept = token.slice(0, end - at); // what the cut leaves of it
    const slashes = AUTHORITY.exec(token);
    const from = slashes === null ? -1 : slashes.index + slashes[0].length;
    const to = Math.max(token.lastIndexOf("@"), token.lastIndexOf("%40")); // `%40` has no letter: one spelling of an encoded `@`
    if (i % 2 === 1) out.push(kept);
    else if (RUN_TOKEN.test(token) || shapes.some((re) => re.test(kept))) out.push(REDACTED);
    else if (from >= 0 && to >= from) out.push(kept.slice(0, from), REDACTED, kept.slice(to));
    else out.push(kept);
  }
  return out.join("") + (end < raw.length ? REDACTED : "");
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
