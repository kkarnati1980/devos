// M3.4-a (docs/modules/M3.4.md, decisions 2 and 3): M0.3's verdict schema (plus two storage rules, Codex PR392-r1), and the verdict-per-SHA rule.
import { ReviewError } from "./errors.js";
import { readJsonText } from "./json-text.js";
import { verdictCopy } from "./strict-read.js";

export type Severity = "high" | "medium" | "low";
export interface Finding { severity: Severity; file: string; line: number; evidence: string; consequence: string }
export interface Verdict { verdict: "PASS" | "CHANGES_REQUESTED"; sha: string; summary: string; findings: Finding[] }

/** Validation reads only this private pattern (design note "No exported value is validation state"; `compile` on an export would change it in place). */
export const SHA_PATTERN = "^[0-9a-f]{40}$";
const SHA_RE = new RegExp(SHA_PATTERN);
/** A copy for callers: changing or recompiling it changes no validation here. */
export const SHA: RegExp = new RegExp(SHA_PATTERN);
/** Decision 2: string caps (characters). */
// Frozen (Codex PR397-r4, low): an importer cannot change the limits the socket and job paths check against.
export const CAPS = Object.freeze({ summary: 4000, file: 300, evidence: 2000, consequence: 2000 } as const);
const MAX_FINDINGS = 100;

/** Exactly these keys: none missing, none extra. */
export function exactKeys(o: Record<string, unknown>, keys: readonly string[]): boolean {
  const k = Object.keys(o);
  return k.length === keys.length && keys.every((x) => Object.prototype.hasOwnProperty.call(o, x));
}
const text = (v: unknown, cap: number): v is string => typeof v === "string" && v.trim() !== "" && v.length <= cap;

/** The largest Postgres integer (`review_finding.line`). */
const PG_INT_MAX = 2_147_483_647;
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
/**
 * Decision 2: parses one verdict for the reviewed `head`. Refuses any shape outside the schema, a verdict that
 * contradicts its findings, and a verdict for another SHA. The messages name the rule only, never the text.
 */
export function parseVerdict(raw: unknown, head: string): Verdict {
  const bad = (m: string): never => { throw new ReviewError("bad_verdict", m); };
  // Codex PR392-r1 (pre-review of the fix, medium): a verdict is accepted only if M3.4-b's store can keep it, so a paid
  // verdict is never refused after the call (a store failure must only ever be a store that was down). Postgres text
  // and jsonb refuse NUL and unpaired surrogates, and `review_finding.line` is a Postgres integer.
  const storable = (t: unknown): boolean => typeof t === "string" && !t.includes("\u0000") && !LONE_SURROGATE.test(t);
  if (typeof head !== "string" || !SHA_RE.test(head)) return bad("the reviewed head is not a 40-hex sha");
  // Codex PR396-r2 (medium): JSON text is checked by the same scan as the socket answer before its values are trusted,
  // so `1e-400` (read as 0) or `1.00000000000000001` (read as 1) is never a line, and a name given twice is refused.
  const data = typeof raw === "string" ? (() => {
    // A verdict is at most 3 levels deep: verdict, findings, finding (design note "JSON text is bounded before it is parsed").
    try { return readJsonText(raw, { depth: 3, containers: 102, separators: 502, length: 4 * 1_048_576 }); } catch { return bad("verdict is not JSON within the schema's depth, or names a member twice, or holds a number that is not a plain non-negative integer"); }
  })() : raw;
  // Design note "parseVerdict validates its own copy" (Codex PR396-r3): the input, text or object, is first copied by the
  // strict reader (each own data property read once; a Proxy, an accessor, a non-plain object or an extra key is refused).
  // Every check below reads that copy, and only values from that copy are returned, so the caller's object is never read
  // again after a check and nothing it changes can reach the result.
  let v: ReturnType<typeof verdictCopy>;
  try { v = verdictCopy(data); } catch { return bad("verdict is not a plain object with exactly verdict, sha, summary, findings"); }
  if (v.verdict !== "PASS" && v.verdict !== "CHANGES_REQUESTED") return bad("verdict is not PASS or CHANGES_REQUESTED");
  if (typeof v.sha !== "string" || !SHA_RE.test(v.sha)) return bad("sha is not 40 lower-case hex");
  if (v.sha !== head) return bad("verdict is for another sha");
  if (!text(v.summary, CAPS.summary)) return bad("summary is empty or too long");
  if (!storable(v.summary)) return bad("summary holds a NUL or an unpaired surrogate");
  if (v.findings.length > MAX_FINDINGS) return bad("findings is not a list of at most 100");
  const findings: Finding[] = [];
  for (const f of v.findings) {
    if (f.severity !== "high" && f.severity !== "medium" && f.severity !== "low") return bad("a finding's severity is not high, medium or low");
    if (!text(f.file, CAPS.file)) return bad("a finding's file is empty or too long");
    if (typeof f.line !== "number" || !Number.isSafeInteger(f.line) || f.line < 0 || Object.is(f.line, -0) || f.line > PG_INT_MAX) return bad("a finding's line is not an integer in 0..2147483647");
    if (!text(f.evidence, CAPS.evidence) || !text(f.consequence, CAPS.consequence)) return bad("a finding's evidence or consequence is empty or too long");
    if (!storable(f.file) || !storable(f.evidence) || !storable(f.consequence)) return bad("a finding holds a NUL or an unpaired surrogate");
    findings.push({ severity: f.severity, file: f.file, line: f.line, evidence: f.evidence, consequence: f.consequence });
  }
  const blocking = findings.some((f) => f.severity !== "low");
  if (v.verdict === "PASS" && blocking) return bad("PASS with a high or medium finding");
  if (v.verdict === "CHANGES_REQUESTED" && !blocking) return bad("CHANGES_REQUESTED without a high or medium finding");
  return { verdict: v.verdict, sha: v.sha, summary: v.summary, findings };
}

/**
 * Decision 3 ("done when"): the stored verdict counts only for the head it was given for. Any other head (one more
 * commit, a merge of main, a force-push) has no verdict; nothing carries over.
 */
export function verdictFor<T extends { sha: string }>(stored: T | null | undefined, head: string): T | null {
  if (!stored || typeof head !== "string" || !SHA_RE.test(head)) return null;
  return stored.sha === head ? stored : null;
}
