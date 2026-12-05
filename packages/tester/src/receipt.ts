// M3.3-b (docs/modules/M3.3.md, decision 7 and the design note "The receipt is context, never evidence"): the log reader.
// A Haiku receipt may stand in for a long test log in the model's context, only when every check below holds. On any
// failure, when the flag is off, or when the log looks like it holds a secret, the model gets the full log, redacted.
// Nothing here is read by `evidenceFor` or `moduleStatus`: pass/fail is the raw exit code only (decision 4).
import { createHash } from "node:crypto";
import { types } from "node:util";
import { TesterError } from "./errors.js";

/** Decision 7: a log of this many UTF-8 bytes or more may be replaced by a receipt; a shorter log is always used whole. */
export const READER_MIN_LOG_BYTES = 4096;
/** The reader flag. Off unless the environment sets exactly "1" (decision 7: behind a flag, off). */
export const READER_FLAG = "DEVOS_TESTER_LOG_READER";
const MAX_QUOTES = 20;
const MAX_QUOTE = 500;
const MAX_FAILING = 64;
const MAX_TEST_ID = 200;
const SHA256_RE = /^[0-9a-f]{64}$/;
const RECEIPT_KEYS = ["exitCode", "failingTests", "quotes", "sourceSha256", "verdict"] as const;

/** What the reader model returns, checked by `verifyReceipt`. `sourceSha256` is the SHA-256 (hex) of the log it read. */
export interface Receipt { verdict: "pass" | "fail"; exitCode: number; failingTests: string[]; quotes: string[]; sourceSha256: string }
export type ModelContext = { kind: "receipt"; receipt: Receipt } | { kind: "log"; log: string; reason: ContextReason };
export type ContextReason = "flag-off" | "short-log" | "secret-pattern" | "receipt-refused";

/**
 * Secret shapes (decision 7: the M0.3 redaction pattern `sk-…` of `scripts/review/review-commit.sh`, plus the shapes M1.6
 * refuses in notices, `apps/api/src/notify.ts`). A package cannot import from the API, so the list is kept here; a log
 * that matches any of them never goes to the reader, and the log the model gets has every match replaced.
 */
const SECRET_SOURCES: readonly (readonly [string, string])[] = [
  // [source, flags]: exactly as M1.6 writes them, case-sensitive with no word boundary (pre-review: a boundary let
  // `key%3Dsk-…` and `\\nsk-…` through; a case-insensitive `sk-` redacted "risk-assessment"); only the keyword rule
  // ignores case. A long kebab-case word after `sk-` is redacted too: that is the safe direction.
  // Codex PR347-r1: M0.3's `sk-` value also holds `.` and `*`. Those count towards the length, and a value that holds
  // either is a secret at any length, as M0.3's redactor treats it (the safe direction).
  ["sk-ant-[A-Za-z0-9_*.-]{8,}", ""],
  ["sk-[A-Za-z0-9_*.-]{16,}", ""],
  ["sk-[A-Za-z0-9_-]*[.*][A-Za-z0-9_*.-]*", ""],
  // Design note "M0.3's shape at a word start" (Codex PR347-r2): M0.3's redactor verbatim (`sk-` and one or more of
  // `[A-Za-z0-9_*.-]`) whenever `sk-` is not the tail of a lower-case word, so a short standalone value (`sk-abc123`,
  // `=sk-x`, `AUTH_sk-x`) is caught at any length; only words such as `risk-assessment` or `task-list` are left, and
  // a long value glued to a word is still caught by the rules above.
  ["(?<![a-z])sk-[A-Za-z0-9_*.-]+", ""],
  ["gh[pousr]_[A-Za-z0-9]{20,}", ""],
  ["github_pat_[A-Za-z0-9_]{20,}", ""],
  ["lin_api_[A-Za-z0-9]{16,}", ""],
  ["AKIA[0-9A-Z]{16}", ""],
  ["-----BEGIN [A-Z ]*PRIVATE KEY-----[\\s\\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)", ""],
  ["\\b(?:password|passwd|secret|token|api[_-]?key)\\s*[:=]\\s*\\S{6,}", "i"],
];
// Fresh RegExp objects per call: a shared global regex keeps `lastIndex` between calls.
const secretRes = (global: boolean): RegExp[] => SECRET_SOURCES.map(([src, f]) => new RegExp(src, global ? f + "g" : f));

/** True when the log matches a secret shape. */
export function looksSecret(log: string): boolean {
  return secretRes(false).some((re) => re.test(log));
}
/** The log with every secret-shaped match replaced by `[redacted]`. */
/**
 * Design note "Redact the union of matches on the original log" (Codex PR347-r3): every pattern is matched against the
 * original log, never against another pattern's output, and the union of all matched spans (overlapping or touching
 * spans merged) is replaced once. So one pattern's replacement can never hide what another pattern would have caught.
 */
export function redactLog(log: string): string {
  const spans: [number, number][] = [];
  // Design note "Matches at every start position" (Codex PR347-r4): `matchAll` resumes after each match, so a match
  // that starts inside an earlier match of the same pattern was skipped. Each pattern is instead re-run from one
  // character after the previous match's start, so every start position that admits a match yields its span.
  for (const re of secretRes(true)) {
    let m: RegExpExecArray | null;
    while ((m = re.exec(log)) !== null) {
      if (m[0].length > 0) spans.push([m.index, m.index + m[0].length]);
      re.lastIndex = m.index + 1;
    }
  }
  if (spans.length === 0) return log;
  spans.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let out = "";
  let at = 0;
  let [cs, ce] = spans[0] as [number, number];
  for (const [s0, e0] of spans.slice(1)) {
    if (s0 <= ce) { ce = Math.max(ce, e0); continue; }
    out += log.slice(at, cs) + "[redacted]";
    at = ce;
    [cs, ce] = [s0, e0];
  }
  return out + log.slice(at, cs) + "[redacted]" + log.slice(ce);
}

/** The reader flag from an environment: on only for exactly "1". */
export function readerOn(env: Readonly<Record<string, string | undefined>>): boolean {
  try {
    const d = Object.getOwnPropertyDescriptor(env, READER_FLAG);
    return d !== undefined && "value" in d && d.value === "1";
  } catch {
    return false;
  }
}

/** A list of strings copied once by index from own data descriptors; null for a Proxy, a hole, an accessor or a non-string. */
function copyStrings(v: unknown, max: number, maxLen: number): string[] | null {
  try {
    if (types.isProxy(v) || !Array.isArray(v)) return null;
    const ld = Object.getOwnPropertyDescriptor(v, "length");
    const len = ld !== undefined && "value" in ld ? (ld.value as unknown) : undefined;
    if (typeof len !== "number" || !Number.isInteger(len) || len < 0 || len > max) return null;
    if (Reflect.ownKeys(v).length !== len + 1) return null; // only the indices and length
    const out: string[] = [];
    for (let i = 0; i < len; i++) {
      const d = Object.getOwnPropertyDescriptor(v, i);
      if (d === undefined || !("value" in d) || typeof d.value !== "string" || d.value.length === 0 || d.value.length > maxLen) return null;
      out.push(d.value);
    }
    return out;
  } catch {
    return null;
  }
}

/** The receipt read once into a copy: a plain object with exactly the receipt keys, each an own data property. */
function readReceipt(r: unknown): Receipt | null {
  try {
    if (typeof r !== "object" || r === null || types.isProxy(r) || Array.isArray(r)) return null;
    const proto: unknown = Object.getPrototypeOf(r);
    if (proto !== Object.prototype && proto !== null) return null;
    const ds = Object.getOwnPropertyDescriptors(r);
    const keys = Reflect.ownKeys(ds);
    if (keys.length !== RECEIPT_KEYS.length || keys.some((k) => typeof k !== "string" || !(RECEIPT_KEYS as readonly string[]).includes(k))) return null;
    const v: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    for (const k of RECEIPT_KEYS) {
      const d = ds[k] as PropertyDescriptor;
      if (!("value" in d)) return null;
      v[k] = d.value as unknown;
    }
    const failingTests = copyStrings(v.failingTests, MAX_FAILING, MAX_TEST_ID);
    const quotes = copyStrings(v.quotes, MAX_QUOTES, MAX_QUOTE);
    if (v.verdict !== "pass" && v.verdict !== "fail") return null;
    if (typeof v.exitCode !== "number" || !Number.isSafeInteger(v.exitCode)) return null;
    if (failingTests === null || quotes === null || quotes.length === 0) return null;
    if (typeof v.sourceSha256 !== "string" || !SHA256_RE.test(v.sourceSha256)) return null;
    return { verdict: v.verdict, exitCode: v.exitCode, failingTests, quotes, sourceSha256: v.sourceSha256 };
  } catch {
    return null;
  }
}

/**
 * Decision 7: the receipt's checked copy, or null. It is accepted only when its schema holds; its `exitCode` equals the
 * raw exit code; its verdict agrees with that exit code (`pass` only for 0, and then no failing test is named); its
 * `sourceSha256` is the SHA-256 of this log; every quote and every failing test id occurs verbatim in the log; and it is
 * smaller than the log.
 * A log that looks like it holds a secret never gets a receipt.
 */
export function verifyReceipt(log: string, rawExitCode: number | null, receipt: unknown): Receipt | null {
  if (typeof log !== "string" || looksSecret(log)) return null;
  if (typeof rawExitCode !== "number" || !Number.isSafeInteger(rawExitCode)) return null; // no exit code: nothing to agree with
  const r = readReceipt(receipt);
  if (r === null || r.exitCode !== rawExitCode) return null;
  if ((r.verdict === "pass") !== (rawExitCode === 0)) return null;
  if (r.verdict === "pass" && r.failingTests.length > 0) return null;
  if (createHash("sha256").update(log, "utf8").digest("hex") !== r.sourceSha256) return null;
  if (!r.quotes.every((q) => log.includes(q))) return null;
  // Pre-review: every failing test the receipt names occurs verbatim in the log, as the quotes must.
  if (!r.failingTests.every((t) => log.includes(t))) return null;
  if (Buffer.byteLength(JSON.stringify(r), "utf8") >= Buffer.byteLength(log, "utf8")) return null;
  return r;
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
  if (looksSecret(log)) return full("secret-pattern");
  if (Buffer.byteLength(log, "utf8") < READER_MIN_LOG_BYTES) return full("short-log");
  const r = verifyReceipt(log, typeof rawExitCode === "number" ? rawExitCode : null, receipt);
  return r === null ? full("receipt-refused") : { kind: "receipt", receipt: r };
}

/**
 * Pre-review: whether part c may send this log to the reader model at all. Call it BEFORE invoking Haiku: a log that is
 * short, looks like it holds a secret, or runs with the flag off never goes to the reader (decision 7).
 */
export function shouldRead(log: string, on: boolean): boolean {
  return on === true && typeof log === "string" && Buffer.byteLength(log, "utf8") >= READER_MIN_LOG_BYTES && !looksSecret(log);
}
