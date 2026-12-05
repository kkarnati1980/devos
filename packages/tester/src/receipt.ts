// M3.3-b1 (docs/modules/M3.3.md, decision 7 and the design note "The receipt is context, never evidence"): the receipt
// check and the reader flag. A Haiku receipt may stand in for a long test log in the model's context only when every
// check in `verifyReceipt` holds. Choosing between receipt and the redacted full log (`modelContext`) is part b2.
// Nothing here is read by `evidenceFor` or `moduleStatus`: pass/fail is the raw exit code only (decision 4).
import { createHash } from "node:crypto";
import { types } from "node:util";
import { looksSecret } from "./secrets.js";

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
  // Codex PR350-r1 (decision 7, ADR-0008 §4): only a log of READER_MIN_LOG_BYTES or more may be replaced by a receipt.
  if (Buffer.byteLength(log, "utf8") < READER_MIN_LOG_BYTES) return null;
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
 * Pre-review: whether part c may send this log to the reader model at all. Call it BEFORE invoking Haiku: a log that is
 * short, looks like it holds a secret, or runs with the flag off never goes to the reader (decision 7).
 */
export function shouldRead(log: string, on: boolean): boolean {
  return on === true && typeof log === "string" && Buffer.byteLength(log, "utf8") >= READER_MIN_LOG_BYTES && !looksSecret(log);
}
