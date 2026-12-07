// M3.4-c2-b-2b-3a (docs/modules/M3.4.md, design note "The tie-break asks once and is checked like a verdict"): the API
// side of D1's Opus tie-break call. It goes to the same host review service as a review (decision 8: `kind: tie-break`),
// over the same one exchange (`callService`), and its answer is checked as strictly as a verdict: exactly one ruling per
// disputed finding, each once, for exactly the requested head. Never retried (an Opus call costs money).
import { types } from "node:util";
import { ReviewError } from "./errors.js";
import { CAPS, SHA_PATTERN, type Severity } from "./verdict.js";
import { CONTRACT_PATH_PATTERN, SLUG_PATTERN, parseUsage, type ReviewUsage } from "./client.js";
import { callService, readExact, type TransportError } from "./transport.js";

/** A finding id as the review log numbers them (`F1` is the stored verdict's first finding; at most 100 findings). */
export const FINDING_ID_PATTERN = "^F(?:[1-9][0-9]?|100)$";
/** The Builder's reason for a dispute, and Opus's reason for a ruling. */
export const REASON_CAP = 2000;
/** At most as many disputes as a verdict has findings (decision 2). */
export const MAX_DISPUTES = 100;
const SLUG_RE = new RegExp(SLUG_PATTERN);
const CONTRACT_RE = new RegExp(CONTRACT_PATH_PATTERN);
const SHA_RE = new RegExp(SHA_PATTERN);
const FINDING_RE = new RegExp(FINDING_ID_PATTERN);
const SEVERITIES: readonly string[] = ["high", "medium", "low"];

/** Both sides of one disputed finding (decision 5: Opus reads the contract, the diff and both sides). */
export interface Dispute { finding: string; severity: Severity; file: string; line: number; evidence: string; consequence: string; reason: string }
/** The fixed tie-break request. `round` is the 0-based M3.4 round whose disputed findings are ruled on. */
export interface TieBreakRequest { projectSlug: string; base: string; head: string; contract: string; kind: "tie-break"; round: number; disputes: Dispute[] }
/** Opus's ruling on one disputed finding, with its reason (decision 5). */
export interface TieBreakRuling { finding: string; outcome: "upheld" | "dismissed"; reason: string }
export type TieBreakCallResult =
  | { status: "rulings"; rulings: TieBreakRuling[]; usage: ReviewUsage }
  /** The service ran Opus but its rulings did not check out: the call was paid for, so its usage is kept. */
  | { status: "error"; reason: "bad_rulings"; usage: ReviewUsage }
  | { status: "error"; reason: TransportError | "bad_reply" | "service_error" };

const text = (v: unknown, cap: number): v is string => typeof v === "string" && v.length > 0 && v.length <= cap;

function readDispute(raw: unknown, i: number): Dispute {
  const [finding, severity, file, line, evidence, consequence, reason] = readExact(raw, ["finding", "severity", "file", "line", "evidence", "consequence", "reason"], `dispute ${i + 1}`);
  if (typeof finding !== "string" || !FINDING_RE.test(finding)) throw new ReviewError("bad_input", `dispute ${i + 1}: bad finding id`);
  if (typeof severity !== "string" || !SEVERITIES.includes(severity)) throw new ReviewError("bad_input", `dispute ${i + 1}: bad severity`);
  if (!text(file, CAPS.file)) throw new ReviewError("bad_input", `dispute ${i + 1}: bad file`);
  if (typeof line !== "number" || !Number.isSafeInteger(line) || line < 0) throw new ReviewError("bad_input", `dispute ${i + 1}: bad line`);
  if (!text(evidence, CAPS.evidence) || !text(consequence, CAPS.consequence)) throw new ReviewError("bad_input", `dispute ${i + 1}: bad evidence or consequence`);
  if (!text(reason, REASON_CAP)) throw new ReviewError("bad_input", `dispute ${i + 1}: the Builder's reason must be 1..${REASON_CAP} characters`);
  return { finding, severity: severity as Severity, file, line, evidence, consequence, reason };
}

/** A plain array (not a Proxy), read once by index from own data properties. */
function readList(raw: unknown, max: number, what: string): unknown[] {
  if (types.isProxy(raw) || !Array.isArray(raw) || Object.getPrototypeOf(raw) !== Array.prototype) throw new ReviewError("bad_input", `${what} must be a plain array`);
  const len = raw.length;
  if (len === 0 || len > max) throw new ReviewError("bad_input", `${what} must hold 1..${max} entries`);
  if (Reflect.ownKeys(raw).length !== len + 1) throw new ReviewError("bad_input", `${what} must have no holes or extra keys`);
  const out: unknown[] = [];
  for (let i = 0; i < len; i += 1) {
    const d = Object.getOwnPropertyDescriptor(raw, i);
    if (!d || !("value" in d)) throw new ReviewError("bad_input", `${what}[${i}] must be a data property`);
    out.push(d.value);
  }
  return out;
}

/** Reads the request once into its own copy and checks every field; disputes are distinct finding ids. */
export function parseTieBreakRequest(raw: unknown): TieBreakRequest {
  try {
    const [projectSlug, base, head, contract, kind, round, disputes] = readExact(raw, ["projectSlug", "base", "head", "contract", "kind", "round", "disputes"], "request");
    if (typeof projectSlug !== "string" || !SLUG_RE.test(projectSlug)) throw new ReviewError("bad_input", "bad projectSlug");
    if (typeof base !== "string" || !SHA_RE.test(base)) throw new ReviewError("bad_input", "base must be 40 lower-case hex");
    if (typeof head !== "string" || !SHA_RE.test(head)) throw new ReviewError("bad_input", "head must be 40 lower-case hex");
    if (base === head) throw new ReviewError("bad_input", "base and head are the same commit");
    if (typeof contract !== "string" || !CONTRACT_RE.test(contract)) throw new ReviewError("bad_input", "contract must be docs/modules/<id>.md");
    if (kind !== "tie-break") throw new ReviewError("bad_input", "kind must be tie-break");
    if (typeof round !== "number" || !Number.isSafeInteger(round) || round < 0 || round > 199) throw new ReviewError("bad_input", "round must be an integer in 0..199");
    const list = readList(disputes, MAX_DISPUTES, "disputes").map(readDispute);
    if (new Set(list.map((d) => d.finding)).size !== list.length) throw new ReviewError("bad_input", "a finding is disputed twice");
    return { projectSlug, base, head, contract, kind, round, disputes: list };
  } catch (e) {
    if (e instanceof ReviewError) throw e;
    throw new ReviewError("bad_input", "reading the request threw");
  }
}

/**
 * Checks Opus's rulings against the disputes they answer (pure, no IO): a plain list of exactly one ruling per disputed
 * finding, each once, nothing else; `outcome` `upheld` or `dismissed`; `reason` 1..2000 characters. Returns its own
 * copy in the disputes' order. Anything else throws `ReviewError("bad_verdict")`: a ruling is never guessed or completed.
 */
export function parseRulings(raw: unknown, disputed: readonly string[]): TieBreakRuling[] {
  try {
    const items = readList(raw, MAX_DISPUTES, "rulings");
    const byId = new Map<string, TieBreakRuling>();
    for (const [i, x] of items.entries()) {
      const [finding, outcome, reason] = readExact(x, ["finding", "outcome", "reason"], `ruling ${i + 1}`);
      if (typeof finding !== "string" || !disputed.includes(finding) || byId.has(finding)) throw new ReviewError("bad_verdict", `ruling ${i + 1} is not for a disputed finding, or repeats one`);
      if (outcome !== "upheld" && outcome !== "dismissed") throw new ReviewError("bad_verdict", `ruling ${i + 1} has a bad outcome`);
      if (!text(reason, REASON_CAP)) throw new ReviewError("bad_verdict", `ruling ${i + 1}: reason must be 1..${REASON_CAP} characters`);
      byId.set(finding, { finding, outcome, reason });
    }
    if (byId.size !== disputed.length) throw new ReviewError("bad_verdict", "a disputed finding has no ruling");
    return disputed.map((f) => byId.get(f)!);
  } catch (e) {
    if (e instanceof ReviewError && e.code === "bad_verdict") throw e;
    throw new ReviewError("bad_verdict", "rulings are malformed");
  }
}

function readTieBreakAnswer(line: Buffer, req: TieBreakRequest): TieBreakCallResult {
  let v: unknown;
  try { v = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(line)); } catch { return { status: "error", reason: "bad_reply" }; }
  if (typeof v !== "object" || v === null || Array.isArray(v)) return { status: "error", reason: "bad_reply" };
  const a = v as Record<string, unknown>;
  const keys = Object.keys(a).sort().join(",");
  if (a.ok === false && keys === "error,ok" && typeof a.error === "string") return { status: "error", reason: "service_error" };
  // The answer names the head it ruled on, so a ruling for another commit is never taken for this one.
  if (a.ok !== true || keys !== "head,ok,rulings,usage") return { status: "error", reason: "bad_reply" };
  let usage: ReviewUsage;
  try { usage = parseUsage(a.usage); } catch { return { status: "error", reason: "bad_reply" }; }
  if (a.head !== req.head) return { status: "error", reason: "bad_rulings", usage };
  try { return { status: "rulings", rulings: parseRulings(a.rulings, req.disputes.map((d) => d.finding)), usage }; } catch { return { status: "error", reason: "bad_rulings", usage }; }
}

/**
 * Sends one tie-break request and reads one answer: `{ok: true, head, rulings, usage}` or `{ok: false, error}`.
 * Bad input throws `ReviewError("bad_input")` before anything is sent; every other failure is an `error`, never a retry.
 */
export function requestTieBreak(socketPath: string, raw: unknown, opts: { timeoutMs?: number; maxReplyBytes?: number } = {}): Promise<TieBreakCallResult> {
  if (typeof opts !== "object" || opts === null || types.isProxy(opts)) throw new ReviewError("bad_input", "opts must be an object");
  const req = parseTieBreakRequest(raw);
  return callService(socketPath, req, opts).then((r) => ("error" in r ? { status: "error", reason: r.error } : readTieBreakAnswer(r.line, req)));
}
