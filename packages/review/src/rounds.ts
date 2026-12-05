// M3.4-a2 (docs/modules/M3.4.md, decisions 5 and 6, design note "Per-finding tie-break outcome"): the review-round
// state machine, pure. Every input value is read once into our own copy (M3.3 design note "One read per input value"):
// arrays by index from own data descriptors, objects by their own data properties; an accessor, a hole or an inherited
// field is refused, and a caller's iterator or prototype is never used.
import { types } from "node:util";
import { ReviewError } from "./errors.js";
import { SHA } from "./verdict.js";

/** The Builder's answer to one finding: fixed it (`accepted`) or replied with a reason (`disputed`). */
export type Response = "accepted" | "disputed";
export interface RoundFinding { id: string; response: Response }
/** One review of one head. A CHANGES_REQUESTED round is disputed when the Builder disputes at least one finding. */
export interface Round { sha: string; verdict: "PASS" | "CHANGES_REQUESTED" | "error"; findings: RoundFinding[] }
/** Opus's ruling on one disputed finding. An upheld finding has the Builder's side; a dismissed one has none. */
export interface Ruling { finding: string; outcome: "upheld" | "dismissed"; builder?: "fixing" | "disputing" }
/** The tie-break: `round` is the index (in `rounds`) of the round it ruled on; one ruling per disputed finding of it. */
export interface TieBreak { round: number; rulings: Ruling[] }
/** `ci`: the newest CI result and the SHA it ran on. `tieBreak`: the newest tie-break held, if any. */
export interface ReviewHistory { head: string; ci: { sha: string; green: boolean } | null; rounds: Round[]; tieBreak?: TieBreak | null }
export type NextStep = "review" | "fix" | "wait-ci" | "merge-ready" | "tie-break" | "kk-card" | "split";
/** What `nextStep` derives from a tie-break. `settled`: dismissed finding ids, passed to the reviewer as settled. */
export interface TieBreakOutcome { upheld: number; dismissed: number; stillDisputed: number; accepted: number; settled: string[] }

/** D1: at most 2 disputed rounds, then an Opus tie-break. */
export const DISPUTED_LIMIT = 2;
/** REVIEW-ROUND LIMIT (28 Nov 2026): 5 rounds without a PASS stop new reviews; accepted rounds count here. */
export const ROUNDS_WITHOUT_PASS_LIMIT = 5;
const MAX_ROUNDS = 200;
const MAX_FINDINGS = 100;
const FINDING_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;

const bad = (msg: string): never => { throw new ReviewError("bad_input", msg); };
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** One read of an object's own data properties, exactly `keys` allowed (`optional` may be absent). */
function fields(v: unknown, keys: readonly string[], optional: readonly string[], what: string): Record<string, unknown> {
  // Codex PR289-r3 (same class): a Proxy can answer anything to any read, so it is refused outright.
  if (!isObj(v) || types.isProxy(v)) return bad(`${what} is not a plain object`);
  // Pre-review (5 Dec): an inherited key (say an optional `tieBreak` on the prototype) is refused, not read as absent.
  const proto: unknown = Object.getPrototypeOf(v);
  if (proto !== Object.prototype && proto !== null) return bad(`${what} is not a plain object`);
  const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  const ds = Object.getOwnPropertyDescriptors(v);
  for (const k of Reflect.ownKeys(ds)) {
    if (typeof k !== "string" || !keys.includes(k)) return bad(`${what} has an unknown key`);
    const d = ds[k] as PropertyDescriptor;
    if (!("value" in d)) return bad(`${what} has an accessor property`);
    out[k] = d.value as unknown;
  }
  for (const k of keys) if (!(k in out) && !optional.includes(k)) bad(`${what} is missing a key`);
  return out;
}

/** One read of an array: length once and capped, then indices from own data descriptors into a fresh array. */
function list(v: unknown, max: number, what: string): unknown[] {
  if (!Array.isArray(v) || types.isProxy(v)) return bad(`${what} is not a plain list`);
  const ld = Object.getOwnPropertyDescriptor(v, "length");
  const len = ld !== undefined && "value" in ld ? (ld.value as unknown) : undefined;
  if (typeof len !== "number" || !Number.isInteger(len) || len < 0 || len > max) return bad(`${what} is too long`);
  // Codex PR344-r1: an array is plain data too: Array.prototype only, and no own key but its indices and `length`
  // (an extra property, accessor or symbol is an unknown key, so bad_input).
  if (Object.getPrototypeOf(v) !== Array.prototype) return bad(`${what} is not a plain list`);
  for (const k of Reflect.ownKeys(v)) {
    if (k === "length") continue;
    if (typeof k !== "string" || !/^(0|[1-9][0-9]*)$/.test(k) || Number(k) >= len) return bad(`${what} has an unknown key`);
  }
  const out: unknown[] = new Array<unknown>(len);
  for (let i = 0; i < len; i++) {
    const d = Object.getOwnPropertyDescriptor(v, i);
    if (d === undefined || !("value" in d)) return bad(`${what} has a hole or an accessor`);
    out[i] = d.value as unknown;
  }
  return out;
}

function parseRound(v: unknown, i: number): Round {
  const r = fields(v, ["sha", "verdict", "findings"], [], `round ${i + 1}`);
  if (typeof r.sha !== "string" || !SHA.test(r.sha)) bad(`round ${i + 1} has a bad sha`);
  if (r.verdict !== "PASS" && r.verdict !== "CHANGES_REQUESTED" && r.verdict !== "error") bad(`round ${i + 1} has a bad verdict`);
  const seen = new Set<string>();
  const findings = list(r.findings, MAX_FINDINGS, `round ${i + 1} findings`).map((f, j): RoundFinding => {
    const x = fields(f, ["id", "response"], [], `round ${i + 1} finding ${j + 1}`);
    if (typeof x.id !== "string" || !FINDING_ID.test(x.id) || seen.has(x.id)) bad(`round ${i + 1} finding ${j + 1} has a bad or repeated id`);
    if (x.response !== "accepted" && x.response !== "disputed") bad(`round ${i + 1} finding ${j + 1} has a bad response`);
    seen.add(x.id as string);
    return { id: x.id as string, response: x.response as Response };
  });
  // An error round never ran (decision 8), so it has no findings; CHANGES_REQUESTED has at least one (DEVOS-53 item 2).
  if (r.verdict === "error" && findings.length > 0) bad(`round ${i + 1} is an error round with findings`);
  if (r.verdict === "CHANGES_REQUESTED" && findings.length === 0) bad(`round ${i + 1} requests changes with no finding`);
  return { sha: r.sha as string, verdict: r.verdict as Round["verdict"], findings };
}

function parseTieBreak(v: unknown, rounds: Round[]): TieBreak {
  const t = fields(v, ["round", "rulings"], [], "tie-break");
  if (typeof t.round !== "number" || !Number.isInteger(t.round) || t.round < 0 || t.round >= rounds.length) bad("tie-break names no round");
  const ruled = rounds[t.round as number] as Round;
  const disputed = ruled.findings.filter((f) => f.response === "disputed").map((f) => f.id);
  if (ruled.verdict !== "CHANGES_REQUESTED" || disputed.length === 0) bad("tie-break rules on a round with no disputed finding");
  const seen = new Set<string>();
  const rulings = list(t.rulings, MAX_FINDINGS, "tie-break rulings").map((x, j): Ruling => {
    const r = fields(x, ["finding", "outcome", "builder"], ["builder"], `ruling ${j + 1}`);
    if (typeof r.finding !== "string" || !disputed.includes(r.finding) || seen.has(r.finding)) bad(`ruling ${j + 1} is not for a disputed finding of that round, or repeats one`);
    seen.add(r.finding as string);
    if (r.outcome === "dismissed") {
      if ("builder" in r) bad(`ruling ${j + 1}: a dismissed finding has no Builder side`);
      return { finding: r.finding as string, outcome: "dismissed" };
    }
    if (r.outcome !== "upheld") bad(`ruling ${j + 1} has a bad outcome`);
    if (r.builder !== "fixing" && r.builder !== "disputing") bad(`ruling ${j + 1}: an upheld finding needs the Builder's side`);
    return { finding: r.finding as string, outcome: "upheld", builder: r.builder as "fixing" | "disputing" };
  });
  // Every disputed finding of the round has exactly one ruling.
  if (seen.size !== disputed.length) bad("tie-break leaves a disputed finding without a ruling");
  return { round: t.round as number, rulings };
}

/**
 * The validated, copied history. Throws `bad_input` on any shape error, also when reading the input throws (a proxy
 * trap, a revoked proxy): that is a bad input, never a crash of another kind.
 */
export function parseHistory(v: unknown): ReviewHistory {
  try {
    return readHistory(v);
  } catch (e) {
    if (e instanceof ReviewError) throw e;
    throw new ReviewError("bad_input", "history could not be read");
  }
}

function readHistory(v: unknown): ReviewHistory {
  const h = fields(v, ["head", "ci", "rounds", "tieBreak"], ["tieBreak"], "history");
  if (typeof h.head !== "string" || !SHA.test(h.head)) bad("history needs a 40-hex head");
  let ci: ReviewHistory["ci"] = null;
  if (h.ci !== null) {
    const c = fields(h.ci, ["sha", "green"], [], "ci");
    if (typeof c.sha !== "string" || !SHA.test(c.sha) || typeof c.green !== "boolean") bad("ci is not {sha, green} or null");
    ci = { sha: c.sha as string, green: c.green as boolean };
  }
  const rounds = list(h.rounds, MAX_ROUNDS, "rounds").map(parseRound);
  const tieBreak = h.tieBreak === undefined || h.tieBreak === null ? null : parseTieBreak(h.tieBreak, rounds);
  return { head: h.head as string, ci, rounds, tieBreak };
}

/**
 * The per-finding outcome of the history's tie-break (design note): counts, and the dismissed ids as settled. It parses
 * the history itself, so a caller never hands it unchecked values; `null` unless that tie-break decides the step (the
 * same rule as `nextStep`), so settled findings never reach the review of another head or window.
 */
export function tieBreakOutcome(input: unknown): TieBreakOutcome | null {
  const h = parseHistory(input);
  const tb = deciding(h);
  return tb ? outcomeOf(h.rounds[tb.round] as Round, tb) : null;
}

/** Index of the last PASS round, or -1. */
const lastPassOf = (rounds: Round[]): number => rounds.map((r) => r.verdict).lastIndexOf("PASS");

/**
 * The tie-break that decides the step, or null: in the window (after the last PASS), on the newest round that is not an
 * error (an error round never ran, decision 8, so a failed re-review keeps its say), and that round on the current head.
 */
function deciding(h: ReviewHistory): TieBreak | null {
  const tb = h.tieBreak ?? null;
  if (tb === null || tb.round <= lastPassOf(h.rounds)) return null;
  let newest = h.rounds.length - 1;
  while (newest >= 0 && (h.rounds[newest] as Round).verdict === "error") newest--;
  return tb.round === newest && (h.rounds[newest] as Round).sha === h.head ? tb : null;
}

/** The outcome of a tie-break that ruled on the newest round that ran, when that round is on an older head; else null. */
function movedTieBreak(h: ReviewHistory, tb: TieBreak): TieBreakOutcome | null {
  let newest = h.rounds.length - 1;
  while (newest >= 0 && (h.rounds[newest] as Round).verdict === "error") newest--;
  if (tb.round !== newest || newest < 0 || (h.rounds[newest] as Round).sha === h.head) return null;
  return outcomeOf(h.rounds[newest] as Round, tb);
}

function outcomeOf(round: Round, tb: TieBreak): TieBreakOutcome {
  const upheld = tb.rulings.filter((r) => r.outcome === "upheld");
  const dismissed = tb.rulings.filter((r) => r.outcome === "dismissed");
  return {
    upheld: upheld.length,
    dismissed: dismissed.length,
    stillDisputed: upheld.filter((r) => r.builder === "disputing").length,
    accepted: round.findings.filter((f) => f.response === "accepted").length,
    settled: dismissed.map((r) => r.finding),
  };
}

/**
 * Decisions 5 and 6 with the per-finding tie-break outcome, in this order:
 * 1. a PASS on the current head: `merge-ready` with green CI on that same head, else `wait-ci`;
 * 2. a tie-break on the head's newest round (the newest round that is not an error, on the current head) with an upheld finding the
 *    Builder still disputes: `kk-card` (an M2.3 decision card; the lane moves on); also when that ruled round is on an
 *    older head and the current head has no round that ran yet (Codex PR344-r5: the card is never lost);
 * 3. 5 CHANGES_REQUESTED rounds since the last PASS: `split`, whatever the dispute count or the tie-break says;
 * 4. that same tie-break: an upheld finding, or a finding of that round the Builder accepted, is `fix` (a new head);
 *    every finding dismissed and none accepted is `review` of the same head (with `settled`, see `tieBreakOutcome`), once:
 *    if that re-review already started and failed (an error round on the head after the deciding round), `fix` (decision 8);
 * 5. 2 disputed rounds since the last PASS and no tie-break in that window: `tie-break` (never a 3rd disputed review);
 * 6. the current head not reviewed yet: `review`; its newest round CHANGES_REQUESTED or an error: `fix`.
 * A tie-break older than the head's newest round never decides a step; one from before the last PASS is not in the
 * window. The window counts only CHANGES_REQUESTED rounds; an `error` round (the review never ran) counts towards
 * neither limit. A dismissal never stands in for a PASS: only step 1 leads to `merge-ready` (D1).
 */
export function nextStep(input: unknown): NextStep {
  const h = parseHistory(input);
  const { rounds } = h;
  const onHead = rounds.filter((r) => r.sha === h.head);
  const last = onHead.at(-1);
  // Pre-review (5 Dec): step 1 reads the newest round that ran; an error round after a PASS on the head never ran.
  const lastRan = onHead.filter((r) => r.verdict !== "error").at(-1);
  if (lastRan?.verdict === "PASS") return h.ci !== null && h.ci.sha === h.head && h.ci.green ? "merge-ready" : "wait-ci";
  const lastPass = lastPassOf(rounds);
  const tb = h.tieBreak && h.tieBreak.round > lastPass ? h.tieBreak : null;
  const decider = deciding(h);
  const outcome = decider ? outcomeOf(rounds[decider.round] as Round, decider) : null;
  if (outcome && outcome.stillDisputed > 0) return "kk-card";
  // Codex PR344-r5: a tie-break asked for while the head had already moved on (its rounds were on older heads and the
  // current head has no round that ran) still raises the KK card for an upheld finding the Builder disputes; whatever
  // else it ruled, the unreviewed head is reviewed next. It never decides once the head has a round of its own.
  const pending = tb !== null && lastRan === undefined ? movedTieBreak(h, tb) : null;
  if (pending !== null && pending.stillDisputed > 0) return "kk-card";
  const window = rounds.slice(lastPass + 1).filter((r) => r.verdict === "CHANGES_REQUESTED");
  if (window.length >= ROUNDS_WITHOUT_PASS_LIMIT) return "split";
  if (outcome) {
    if (outcome.upheld > 0 || outcome.accepted > 0) return "fix";
    // PR344-r3: the all-dismissed re-review of this head already started and failed (an error round after the deciding
    // round). Decision 8 never retries a started review, so it is the error path (`fix`, dead-letter), not another review.
    const retried = rounds.slice((decider as TieBreak).round + 1).some((r) => r.sha === h.head && r.verdict === "error");
    return retried ? "fix" : "review";
  }
  const disputed = window.filter((r) => r.findings.some((f) => f.response === "disputed")).length;
  if (disputed >= DISPUTED_LIMIT && tb === null) return "tie-break";
  return last ? "fix" : "review";
}
