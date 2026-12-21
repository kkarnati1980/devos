// M3.4-c3-b-1 (docs/modules/M3.4.md, design note "The reviewer reads a commit, and the commit configures nothing"): what
// binds a review. The rules come from DevOS, the selection from the base, and the head may only add to it.
import { NotStarted, buildReviewPrompt, buildRulePack, type Level, type ReviewRequest, type RulePack, type SelectionItem } from "@devos/review";
import type { ReviewedCommit } from "./commit.js";

/** DevOS's own copies, installed with the service; never the reviewed project's. */
export interface HouseRules {
  /** The parsed `build-standard.yaml`. */
  catalogue: unknown;
  /** The "Review guidelines" section of rules.md (`reviewGuidelinesSection`). */
  guidelines: string;
  /** S5's reader of `selection.md`; it throws for a text it did not write. */
  parseSelection: (text: string) => readonly SelectionItem[];
}

/**
 * The modules that bind this head: the base's selection, plus what the head's own selection adds or raises. A change that
 * drops or lowers a module is still judged by the base's, so no pull request loosens its own review; one that auto-adds a
 * module (S5's detector) is judged by it at once.
 */
export function bindingSelection(rules: Pick<HouseRules, "parseSelection">, text: ReviewedCommit["selection"]): SelectionItem[] {
  if (text.base === null && text.head === null) throw new NotStarted("selection_missing");
  const levels = new Map<string, Level>();
  for (const t of [text.base, text.head]) {
    if (t === null) continue;
    let items: readonly SelectionItem[];
    try { items = rules.parseSelection(t); } catch { throw new NotStarted("selection_unreadable"); }
    for (const { module, level } of items) if (levels.get(module) !== "full") levels.set(module, level);
  }
  return [...levels].map(([module, level]) => ({ module, level })).sort((a, b) => (a.module < b.module ? -1 : 1));
}

/** The whole review prompt for one commit, and the rule pack it was built with. `settled` comes with the request (c3-b-3a). */
export function reviewPrompt(rules: HouseRules, c: Pick<ReviewedCommit, "head" | "contractPath" | "contract" | "diff" | "selection">, settled?: ReviewRequest["settled"]): { prompt: string; rulePack: RulePack } {
  const selection = bindingSelection(rules, c.selection);
  try {
    const rulePack = buildRulePack(rules.catalogue, selection);
    const prompt = buildReviewPrompt({ head: c.head, contractPath: c.contractPath, contract: c.contract, selected: selection.map((s) => s.module), diff: c.diff, guidelines: rules.guidelines, rulePack, ...(settled === undefined ? {} : { settled }) });
    return { prompt, rulePack };
  } catch { throw new NotStarted("prompt_refused"); }
}
