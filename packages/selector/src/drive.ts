// S5-c1 (docs/modules/S5.md, rules 12, 15, 18 and 20): runs the loop over one port, the model call. It makes the calls the
// loop asks for, reads the answers, pays for each, and gives the finished file. No IO of its own.
import { createHash } from "node:crypto";
import { SelectorError } from "./errors.js";
import { challenged, charge, evaluated, next, responded, startLoop, type Answer, type CallCosts, type Dispute, type Evaluation, type KkInstruction, type Loop, type LoopInput, type Objection } from "./loop.js";
import { challengePrompt, checkTexts, evaluatePrompt, respondPrompt, type PromptInput } from "./prompts.js";
import { OPT_IN, renderSelection, type Selection } from "./selection.js";

export type CallKind = keyof CallCosts;
/** `round`: the challenge round (0 for the evaluation). `attempt`: 1 for the first time this question is asked. */
export interface ModelCall { kind: CallKind; round: number; attempt: number; prompt: string }
/** The model's whole answer, and what the call cost in micro-dollars; `null` when that is not known. */
export interface ModelAnswer { text: string; usd: number | null }
/**
 * One model call: Claude for `evaluate` and `respond`, Codex for `challenge`. It has its own time limit and telemetry row
 * (tag `standard_selection`). When no answer came it rejects: that ends the run, and the run engine decides on a retry.
 */
export type AskModel = (call: ModelCall) => Promise<ModelAnswer>;

export interface SelectInput {
  requirements: string;
  index: string;
  /** Version of the catalogue `index` was made from. */
  catalogue: string;
  /** The commit the requirements file was read at: the challenge must name it. */
  head: string;
  requirementIds: readonly string[];
  previous: Selection | null;
  mode: LoopInput["mode"];
  kk: readonly KkInstruction[];
  cap: number;
  costs: CallCosts;
}
/**
 * M3.4's readers (rule 20), passed in by the caller: S5-c2 passes `@devos/review`'s own `readJsonText`, `parseChallenge`,
 * `MAX_REQUIREMENTS` and its `bad_challenge` test (`reviewReader` in the contract). Design note *A port, not an import*
 * (#513 round 3): the selector never imports `@devos/review` at compile time, so a clean checkout type-checks it without
 * any package's build output. The driver's tests pass the real functions, so any drift between the two packages fails them.
 */
export interface ReviewReader {
  /** M3.4's `readJsonText`: refuses a member named twice and anything over its bounds, before `JSON.parse`. */
  readJsonText(text: string, bounds: { length: number; depth: number; containers: number; separators: number }): unknown;
  /** M3.4's `parseChallenge`. */
  parseChallenge(raw: unknown, head: string, requirements: readonly string[]): { items: readonly Objection[] };
  /** M3.4's `MAX_REQUIREMENTS`. */
  maxRequirements: number;
  /** True only for M3.4's refusal of a challenge (`ReviewError`, code `bad_challenge`), whose message is a fixed text. */
  isRefusal(e: unknown): boolean;
}

export type SelectResult =
  | { status: "selected"; selection: Selection; file: string; disputes: Dispute[]; ended: "agreed" | "rounds" | "budget"; challenges: number; spent: number }
  | { status: "no_selection"; reason: "budget" | "refused"; spent: number };

/** How often one question is asked when its answers are refused. The cap ends it earlier when money runs out first. */
export const MAX_ATTEMPTS = 3;
/** What the largest valid answer stays well inside: 21 items, each with at most 20 ids. */
const BOUNDS = { length: 200_000, depth: 4, containers: 100, separators: 1_000 };

/** Why an answer was refused. Both packages' messages are fixed texts that never quote the input, so they go back to the model. */
function refusal(e: unknown, review: ReviewReader): string | null {
  if (e instanceof SelectorError) return e.message;
  return review.isRefusal(e) === true && e instanceof Error && typeof e.message === "string" ? e.message : null;
}

/** Fails closed when the port is not all there: an answer must never go unread. */
function checkReader(review: ReviewReader): void {
  const ok = typeof review === "object" && review !== null && typeof review.readJsonText === "function" && typeof review.parseChallenge === "function"
    && typeof review.isRefusal === "function" && Number.isSafeInteger(review.maxRequirements) && review.maxRequirements > 0;
  if (!ok) throw new SelectorError("bad_input", "the review reader is not M3.4's readers");
}

/** The answer as JSON, also when the model put it in one code fence. */
function json(text: unknown, review: ReviewReader): Record<string, unknown> {
  const no = (m: string): never => { throw new SelectorError("bad_input", m); };
  if (typeof text !== "string" || text.length > BOUNDS.length) return no("the answer is not text or is too long");
  const t = text.trim();
  const fence = /^```(?:json)?[ \t]*\r?\n/i.exec(t)?.[0];
  const body = fence && t.endsWith("```") ? t.slice(fence.length, -3) : t;
  let v: unknown;
  try { v = review.readJsonText(body, BOUNDS); } catch { return no("the answer is not one JSON object that names each member once"); }
  return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : no("the answer is not one JSON object");
}

export async function select(input: SelectInput, ask: AskModel, review: ReviewReader): Promise<SelectResult> {
  checkReader(review);
  checkTexts(input.requirements, input.index);
  // The file records the version, so the text the models judged by must be that version's.
  if (/^Catalogue v(\S+)/m.exec(input.index)?.[1] !== input.catalogue) throw new SelectorError("bad_input", "the catalogue index is not of the catalogue's version");
  if (typeof input.head !== "string" || !/^[0-9a-f]{40}$/.test(input.head)) throw new SelectorError("bad_input", "the head is not a 40-hex sha");
  if (!Array.isArray(input.requirementIds) || input.requirementIds.length > review.maxRequirements) throw new SelectorError("bad_input", `the requirement ids are not a list of at most ${review.maxRequirements}`);
  let loop: Loop = startLoop({
    catalogue: input.catalogue, requirements: createHash("sha256").update(input.requirements, "utf8").digest("hex"), requirementIds: input.requirementIds,
    previous: input.previous, mode: input.mode, kk: input.kk, cap: input.cap, costs: input.costs,
  });
  const fixed = [...new Set([...loop.fixed.kk.map((k) => k.module), ...loop.fixed.auto.map((r) => r.module), ...OPT_IN])].sort();
  let attempt = 1;
  let refused: string | null = null;
  for (;;) {
    // First, also when the last refusal took the rest of the cap: never a selection that only looks as if Codex had a say.
    if (attempt > MAX_ATTEMPTS) return { status: "no_selection", reason: "refused", spent: loop.spent };
    const n = next(loop);
    if (n.do === "no_selection") return { status: "no_selection", reason: n.reason, spent: n.spent };
    if (n.do === "done") return { status: "selected", selection: n.selection, file: renderSelection(n.selection), disputes: n.disputes, ended: n.ended, challenges: n.challenges, spent: n.spent };
    const p: PromptInput = { requirements: input.requirements, index: input.index, requirementIds: loop.requirementIds, fixed, refused };
    const prompt = n.do === "evaluate" ? evaluatePrompt(p) : n.do === "challenge" ? challengePrompt(p, input.head, n.selection) : respondPrompt(p, n.selection, n.objections);
    const a = await ask({ kind: n.do, round: n.do === "evaluate" ? 0 : n.round, attempt, prompt });
    const worst = loop.costs[n.do];
    // The cost as it was told, also above the cap; only a number the loop could not count is brought down (1e11 is USD 100,000).
    const usd = !Number.isSafeInteger(a.usd) || (a.usd as number) < 0 ? worst : Math.min(a.usd as number, 1e11);
    try {
      if (n.do === "evaluate") loop = evaluated(loop, json(a.text, review) as unknown as Evaluation, usd);
      else if (n.do === "challenge") loop = challenged(loop, review.parseChallenge(json(a.text, review), input.head, loop.requirementIds).items, usd);
      else loop = responded(loop, json(a.text, review).answers as Answer[], usd);
      attempt = 1;
      refused = null;
    } catch (e) {
      refused = refusal(e, review);
      if (refused === null) throw e;
      loop = charge(loop, usd || worst);
      attempt++;
    }
  }
}
