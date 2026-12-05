// M3.3-b2 (docs/modules/M3.3.md, decision 7 and the design note "Linear redaction by token"): the log the Tester's model
// reads. With the flag off, for a short or secret-bearing log, or when the receipt is refused, the model gets the full
// log with every secret shape redacted; otherwise the checked receipt (M3.3-b1).
import { types } from "node:util";
import { TesterError } from "./errors.js";
import { READER_MIN_LOG_BYTES, verifyReceipt, type Receipt } from "./receipt.js";
import { SECRET_SOURCES, looksSecret } from "./secrets.js";

export type ContextReason = "flag-off" | "short-log" | "secret-pattern" | "receipt-refused";
export type ModelContext = { kind: "receipt"; receipt: Receipt } | { kind: "log"; log: string; reason: ContextReason };

export const REDACTED = "[redacted]";
const PEM_BEGIN = /-----BEGIN [A-Z ]*PRIVATE KEY-----/g;
const PEM_END = /-----END [A-Z ]*PRIVATE KEY-----/g;
const KW = "(?:password|passwd|secret|token|api[ _-]?key)";
/** A token that ends a keyword, with or without its separator (`password`, `DB_PASSWORD=`, `"api_key":`). Bounded: linear. */
const KEYWORD_END = new RegExp(`${KW}[A-Za-z_-]{0,24}["']?(?:[:=]|%3D)?$`, "i");
/** The same, ending in its separator: the next token is the value. */
const KEYWORD_SEP_END = new RegExp(`${KW}[A-Za-z_-]{0,24}["']?(?:[:=]|%3D)$`, "i");
/**
 * A CLI flag (`--password`, `'--token`, `OPTS=--password`, `--api-key-file`): the next token is the value. Not anchored
 * at the token start, as b1's detecting shape is not (pre-review); bounded, so linear.
 */
const FLAG = new RegExp(`--${KW}[A-Za-z_-]{0,24}["']?$`, "i");
/** A token that is a separator, or starts with one (`=`, `:value`, `%3Dvalue`). */
const SEP_ONLY = /^(?:[:=]|%3D)$/i;
const SEP_START = /^(?:[:=]|%3D)/i;
/** Characters of the previous token kept as the next token's left context. */
const CONTEXT = 8;

/**
 * Design note "Linear redaction by token" (after #347's r3–r5): no regex span is ever replaced. The log is split once
 * into maximal non-whitespace tokens (whitespace is kept exactly). A token is replaced whole by `[redacted]` when any
 * secret shape of `SECRET_SOURCES` matches inside it (one non-global test per shape per token: no overlap bookkeeping,
 * no rescans, each shape linear on its own, M3.3-b1). The keyword rule may span tokens (`password = value`,
 * `--password value`), so a token ending a keyword makes the next value token redacted: after a keyword with its
 * separator, the next token; after a bare keyword, the next token if it starts with a separator (and the one after it,
 * when that token is the separator alone); after a `--keyword` flag, the next token. A PEM block is replaced first by
 * one forward scan from its BEGIN line to its END line or the end of the log. Over-redaction (a whole token) is the safe
 * direction. Every step moves forward only, so the whole is linear in the log.
 */
export function redactLog(log: string): string {
  if (typeof log !== "string") throw new TesterError("bad_input", "log is not text");
  return redactPem(log);
}

function redactPem(log: string): string {
  const begin = new RegExp(PEM_BEGIN.source, "g");
  const end = new RegExp(PEM_END.source, "g");
  let out = "";
  let at = 0;
  let carry = "none" as Pending; // what the token swallowed after an END line asks of the next token
  let carryTail = ""; // and the tail of that token, the next token's left context
  let m: RegExpExecArray | null;
  while ((m = begin.exec(log)) !== null) {
    // Pre-review: the block is cut at the start of the token holding its BEGIN line, so a value glued to the header
    // (`xsk-…-----BEGIN …`) goes with it. The backward scan never passes the previous cut, so the whole stays linear.
    let start = m.index;
    while (start > at && !/\s/.test(log[start - 1] as string)) start--;
    out += redactTokens(log.slice(at, start), carry, carryTail) + REDACTED;
    carry = "none";
    carryTail = "";
    end.lastIndex = m.index + m[0].length;
    const e = end.exec(log);
    if (e === null) { at = log.length; break; }
    // Pre-review r2: symmetric with BEGIN, the block runs to the end of the token holding its END line, so a value
    // glued after it (`…-----END …------password x`) goes with it. Forward only, so linear.
    const tailStart = e.index + e[0].length;
    at = tailStart;
    while (at < log.length && !/\s/.test(log[at] as string)) at++;
    carry = follower(log.slice(e.index, at)); // the END line and its glued tail, as one token would read
    carryTail = log.slice(Math.max(e.index, at - CONTEXT), at);
    begin.lastIndex = at;
  }
  return out + redactTokens(log.slice(at), carry, carryTail);
}

/** What a token asks of the next one: its value (a flag, a keyword with its separator), a separated value, or nothing. */
function follower(tok: string): Pending {
  if (FLAG.test(tok) || KEYWORD_SEP_END.test(tok)) return "value";
  return KEYWORD_END.test(tok) ? "sep-or-value" : "none";
}

type Pending = "none" | "value" | "sep-or-value";

/**
 * Pre-review (b1's `api key` is spelt with a space, so one shape can span two tokens): after a token ending in `api`,
 * every shape and the follower rules are tested on the token with that token's last 8 characters and one space before
 * it. A match there redacts the token (the value side). The context is bounded, so the whole stays linear.
 */
function redactTokens(text: string, initial: Pending = "none", initialTail = ""): string {
  if (text.length === 0) return text;
  const shapes = SECRET_SOURCES.map(([src, flags]) => new RegExp(src, flags)); // non-global: no lastIndex state
  const parts = text.split(/(\s+)/); // odd indices are whitespace, kept exactly
  // pending: what the previous token asks of this one (nothing, redact it, or redact it when it starts with a separator).
  let pending = initial;
  let tail = initialTail;
  for (let i = 0; i < parts.length; i += 2) {
    const tok = parts[i] as string;
    if (tok.length === 0) continue;
    // Only b1's `api key` (a keyword holding a space) spans two tokens, so the left context is used only after a token
    // ending in `api`, and then only its last 8 characters (`--api`, `OPENAI_API`): a secret token is never carried
    // into the next one.
    const seen = /api$/i.test(tail) ? `${tail.slice(-8)} ${tok}` : tok;
    let redact = false;
    let next = "none" as Pending;
    if (pending === "value") {
      redact = true;
      // Pre-review: a separator alone after a flag (`--secret = value`) is not the value; the next token still is.
      if (SEP_ONLY.test(tok)) next = "value";
    }
    else if (pending === "sep-or-value") {
      if (SEP_ONLY.test(tok)) next = "value";
      else if (SEP_START.test(tok)) redact = true;
    }
    if (!redact && shapes.some((re) => re.test(seen))) redact = true;
    const f = follower(seen);
    if (f !== "none") next = f;
    tail = tok.slice(-CONTEXT);
    if (redact) parts[i] = REDACTED;
    pending = next;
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
