// S5-c1 (docs/modules/S5.md, rules 12, 15, 18 and 20): runs the loop over one port, the model call. It makes the calls the
// loop asks for, reads the answers, pays for each, and gives the finished file. No IO of its own.
import { createHash } from "node:crypto";
import { MAX_REQUIREMENTS, ReviewError, parseChallenge, readJsonText } from "@devos/review";
import { SelectorError } from "./errors.js";
import { challenged, charge, evaluated, next, responded, startLoop, type Answer, type CallCosts, type Dispute, type Evaluation, type KkInstruction, type Loop, type LoopInput } from "./loop.js";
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
export type SelectResult =
  | { status: "selected"; selection: Selection; file: string; disputes: Dispute[]; ended: "agreed" | "rounds" | "budget"; challenges: number; spent: number }
  | { status: "no_selection"; reason: "budget" | "refused"; spent: number };

/** How often one question is asked when its answers are refused. The cap ends it earlier when money runs out first. */
export const MAX_ATTEMPTS = 3;
/** What the largest valid answer stays well inside: 21 items, each with at most 20 ids. */
const BOUNDS = { length: 200_000, depth: 4, containers: 100, separators: 1_000 };

/** Why an answer was refused. Both packages' messages are fixed texts that never quote the input, so they go back to the model. */
const refusal = (e: unknown): string | null => (e instanceof SelectorError || (e instanceof ReviewError && e.code === "bad_challenge") ? e.message : null);

/** The answer as JSON, also when the model put it in one code fence. */
function json(text: unknown): Record<string, unknown> {
  const no = (m: string): never => { throw new SelectorError("bad_input", m); };
  if (typeof text !== "string" || text.length > BOUNDS.length) return no("the answer is not text or is too long");
  const t = text.trim();
  const fence = /^```(?:json)?[ \t]*\r?\n/i.exec(t)?.[0];
  const body = fence && t.endsWith("```") ? t.slice(fence.length, -3) : t;
  let v: unknown;
  try { v = readJsonText(body, BOUNDS); } catch { return no("the answer is not one JSON object that names each member once"); }
  return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : no("the answer is not one JSON object");
}

export async function select(input: SelectInput, ask: AskModel): Promise<SelectResult> {
  checkTexts(input.requirements, input.index);
  // The file records the version, so the text the models judged by must be that version's.
  if (/^Catalogue v(\S+)/m.exec(input.index)?.[1] !== input.catalogue) throw new SelectorError("bad_input", "the catalogue index is not of the catalogue's version");
  if (!/^[0-9a-f]{40}$/.test(input.head)) throw new SelectorError("bad_input", "the head is not a 40-hex sha");
  if (!Array.isArray(input.requirementIds) || input.requirementIds.length > MAX_REQUIREMENTS) throw new SelectorError("bad_input", `the requirement ids are not a list of at most ${MAX_REQUIREMENTS}`);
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
      if (n.do === "evaluate") loop = evaluated(loop, json(a.text) as unknown as Evaluation, usd);
      else if (n.do === "challenge") loop = challenged(loop, parseChallenge(json(a.text), input.head, loop.requirementIds).items, usd);
      else loop = responded(loop, json(a.text).answers as Answer[], usd);
      attempt = 1;
      refused = null;
    } catch (e) {
      refused = refusal(e);
      if (refused === null) throw e;
      loop = charge(loop, usd || worst);
      attempt++;
    }
  }
}
