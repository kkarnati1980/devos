// M3.4-a (docs/modules/M3.4.md, decision 4; Phase PS v1.1.0 §4.2): the selection-challenge schema S5 uses.
import { ReviewError } from "./errors.js";
import { SHA_PATTERN, exactKeys } from "./verdict.js";

export const CHALLENGE_VERDICTS = ["agree", "add", "drop", "raise_level", "lower_level"] as const;
export type ChallengeVerdict = (typeof CHALLENGE_VERDICTS)[number];
export interface ChallengeItem { module: string; verdict: ChallengeVerdict; reason: string; requirement_ids: string[] }
export interface Challenge { sha: string; items: ChallengeItem[] }

/** Selectable modules only: SM-01…SM-18 and the opt-in SM-C1…SM-C3. The floor (F1–F3) always runs and is never challenged. */
export const MODULE_PATTERN = "^SM-(0[1-9]|1[0-8]|C[1-3])$";
const SHA_RE = new RegExp(SHA_PATTERN);
const MODULE_RE = new RegExp(MODULE_PATTERN);
/** A copy for callers; validation reads only the private patterns above. */
export const MODULE_ID: RegExp = new RegExp(MODULE_PATTERN);
/**
 * Requirement ids are a token shape, not a scheme (decision 4; Codex PR284-r2, PR284-r3): an upper-case letter, then
 * upper-case letters/digits in segments joined by `-` or `.`, of any length (Codex PR284-r4: M2.1 allows any number of
 * digits; the input is bounded by `MAX_REQUIREMENTS` and 20 ids per item, and the pattern is linear). That covers every id M2.1/M2.2
 * produce (`FR-12`, `FR12`, `NFR-3.1`, `FR-1234567`, `FR-1.2.3.4.5.6.7`, `FR-A001`) and the repository's own
 * (`DV-FR-006`). Which ids exist is decided by the project's list, never by this pattern. M3.3 uses the same shape.
 */
export const REQUIREMENT_ID = /^[A-Z][A-Z0-9]*(?:[-.][A-Z0-9]+)*$/;
const NEEDS_REQUIREMENT: readonly ChallengeVerdict[] = ["add", "raise_level"];

/** At most this many project requirements are passed in (a bound on input, ADR-0011). */
export const MAX_REQUIREMENTS = 10_000;

/**
 * Decision 4. `requirements` are the project's requirement ids (M2.2's `requirements.md`): every `requirement_ids`
 * entry must be one of them (Codex PR284-r1), so a challenge cannot add or raise a module for a requirement the
 * project does not have.
 */
export function parseChallenge(raw: unknown, head: string, requirements: readonly string[]): Challenge {
  const bad = (m: string): never => { throw new ReviewError("bad_challenge", m); };
  if (typeof head !== "string" || !SHA_RE.test(head)) return bad("the reviewed head is not a 40-hex sha");
  if (!Array.isArray(requirements) || requirements.length > MAX_REQUIREMENTS) throw new ReviewError("bad_input", "requirements is not a list of the project's requirement ids");
  for (let k = 0; k < requirements.length; k++) if (typeof requirements[k] !== "string" || !REQUIREMENT_ID.test(requirements[k] as string)) throw new ReviewError("bad_input", "requirements is not a list of the project's requirement ids");
  const known = new Set(requirements);
  const v = typeof raw === "string" ? (() => { try { return JSON.parse(raw) as unknown; } catch { return bad("challenge is not JSON"); } })() : raw;
  if (typeof v !== "object" || v === null || Array.isArray(v) || !exactKeys(v as Record<string, unknown>, ["sha", "items"])) return bad("challenge keys are not exactly sha, items");
  const c = v as Record<string, unknown>;
  if (c.sha !== head) return bad("challenge is for another sha");
  if (!Array.isArray(c.items) || c.items.length > 21) return bad("items is not a list of at most 21");
  const seen = new Set<string>();
  const items: ChallengeItem[] = [];
  for (const it of c.items) {
    if (typeof it !== "object" || it === null || Array.isArray(it) || !exactKeys(it as Record<string, unknown>, ["module", "verdict", "reason", "requirement_ids"])) return bad("an item's keys are not exact");
    const i = it as Record<string, unknown>;
    if (typeof i.module !== "string" || !MODULE_RE.test(i.module)) return bad("an item's module is not a selectable module id (the floor is never challenged)");
    if (seen.has(i.module)) return bad("a module has more than one item");
    seen.add(i.module);
    if (!(CHALLENGE_VERDICTS as readonly unknown[]).includes(i.verdict)) return bad("an item's verdict is not agree, add, drop, raise_level or lower_level");
    if (typeof i.reason !== "string" || i.reason.trim() === "" || i.reason.length > 2000) return bad("an item's reason is empty or too long");
    const ids = i.requirement_ids;
    // Codex PR281-r1: an index loop, not `every`, so a sparse array (a hole) is refused instead of skipped.
    const idsOk = Array.isArray(ids) && ids.length <= 20 && (() => { for (let k = 0; k < ids.length; k++) if (typeof ids[k] !== "string" || !REQUIREMENT_ID.test(ids[k])) return false; return true; })();
    if (!idsOk || new Set(ids as string[]).size !== (ids as string[]).length) return bad("an item's requirement_ids are not at most 20 distinct requirement ids");
    if (NEEDS_REQUIREMENT.includes(i.verdict as ChallengeVerdict) && ids.length === 0) return bad("add and raise_level need a requirement id");
    if (!(ids as string[]).every((r) => known.has(r))) return bad("an item names a requirement id the project does not have");
    items.push({ module: i.module, verdict: i.verdict as ChallengeVerdict, reason: i.reason, requirement_ids: [...(ids as string[])] });
  }
  return { sha: head, items };
}
