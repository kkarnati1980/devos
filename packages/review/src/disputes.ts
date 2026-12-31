// M3.4-c3-b-3a (docs/modules/M3.4.md, design note "A settled finding is named by its text"): one finding of a stored
// verdict with the reason that answers it, as it travels to the host service. A tie-break sends the Builder's reason for a
// dispute; a re-review sends why each finding was dismissed. Internal: `tiebreak.ts` exports what callers need.
import { types } from "node:util";
import { ReviewError } from "./errors.js";
import { own, readExact, storable } from "./strict-read.js";
import { CAPS, type Severity } from "./verdict.js";

/** A finding id as the review log numbers them (`F1` is the stored verdict's first finding; at most 100 findings). */
export const FINDING_ID_PATTERN = "^F(?:[1-9][0-9]?|100)$";
/** The Builder's reason for a dispute, and Opus's reason for a ruling. */
export const REASON_CAP = 2000;
/** At most as many disputes as a verdict has findings (decision 2). */
export const MAX_DISPUTES = 100;
const FINDING_RE = new RegExp(FINDING_ID_PATTERN);
const SEVERITIES: readonly string[] = ["high", "medium", "low"];

/** Both sides of one disputed finding (decision 5: Opus reads the contract, the diff and both sides). */
export interface Dispute { finding: string; severity: Severity; file: string; line: number; evidence: string; consequence: string; reason: string }
/** The text rules of a verdict (`parseVerdict`), so whatever a stored verdict holds can be disputed, and whatever Opus says can be stored. */
export const text = (v: unknown, cap: number): v is string => typeof v === "string" && v.trim() !== "" && v.length <= cap && storable(v);

/** `parseVerdict`'s bound on a finding's line (a Postgres integer), so a dispute holds only what a verdict can (Codex PR556-r1 low). */
const PG_INT_MAX = 2_147_483_647;

/** `what` names the list the entry is in, for the error text only. */
function readDispute(raw: unknown, what: string): Dispute {
  const [finding, severity, file, line, evidence, consequence, reason] = readExact(raw, ["finding", "severity", "file", "line", "evidence", "consequence", "reason"], what);
  if (typeof finding !== "string" || !FINDING_RE.test(finding)) throw new ReviewError("bad_input", `${what}: bad finding id`);
  if (typeof severity !== "string" || !SEVERITIES.includes(severity)) throw new ReviewError("bad_input", `${what}: bad severity`);
  if (!text(file, CAPS.file)) throw new ReviewError("bad_input", `${what}: bad file`);
  if (typeof line !== "number" || !Number.isSafeInteger(line) || line < 0 || Object.is(line, -0) || line > PG_INT_MAX) throw new ReviewError("bad_input", `${what}: bad line (0..${PG_INT_MAX}, as a verdict)`);
  if (!text(evidence, CAPS.evidence) || !text(consequence, CAPS.consequence)) throw new ReviewError("bad_input", `${what}: bad evidence or consequence`);
  if (!text(reason, REASON_CAP)) throw new ReviewError("bad_input", `${what}: the reason must be 1..${REASON_CAP} characters`);
  return { finding, severity: severity as Severity, file, line, evidence, consequence, reason };
}

/** A plain array (not a Proxy), read once by index from own data properties. */
export function readList(raw: unknown, max: number, what: string): unknown[] {
  if (types.isProxy(raw) || !Array.isArray(raw) || Object.getPrototypeOf(raw) !== Array.prototype) throw new ReviewError("bad_input", `${what} must be a plain array`);
  const len = own(raw, "length", what) as number;
  if (len === 0 || len > max) throw new ReviewError("bad_input", `${what} must hold 1..${max} entries`);
  if (Reflect.ownKeys(raw).length !== len + 1) throw new ReviewError("bad_input", `${what} must have no holes or extra keys`);
  const out: unknown[] = [];
  for (let i = 0; i < len; i += 1) {
    out.push(own(raw, String(i), what));
  }
  return out;
}

/** 1..100 entries with distinct finding ids, read once into an own copy. `what` is the singular name for the error text. */
export function readDisputes(raw: unknown, what: string): Dispute[] {
  const list = readList(raw, MAX_DISPUTES, `${what}s`).map((d, i) => readDispute(d, `${what} ${i + 1}`));
  if (new Set(list.map((d) => d.finding)).size !== list.length) throw new ReviewError("bad_input", `a ${what} names a finding twice`);
  return list;
}
