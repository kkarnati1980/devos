// S5-b (docs/modules/S5.md, rules 12–17): the selection loop as a pure state machine. The caller makes the model calls
// it is told to make and hands back their answers; every step returns a new state, so a refused answer changes nothing.
import { SelectorError } from "./errors.js";
import { LIMITS, OPT_IN, REQUIREMENT, SELECTABLE, checkSelection, oneLine, type AutoAddedRow, type Level, type SelectedRow, type Selection, type UnselectedRow } from "./selection.js";

export const MAX_CHALLENGES = 3;
/** USD 0.50 per project (Phase PS §4.3), in micro-dollars: money is counted in whole numbers. */
export const DEFAULT_CAP = 500_000;

/** KK's word on one module: a fixed input of the loop, which neither model can move. */
export type KkInstruction = { module: string; do: "add"; level: Level; reason: string } | { module: string; do: "drop"; reason: string };
/** Claude's evaluation: one row for each of SM-01–SM-18. `level: null` leaves the module out. */
export interface Evaluation { rows: { module: string; level: Level | null; requirements: string[]; reason: string }[] }
/** One item of Codex's challenge, as M3.4's `parseChallenge` returns it. */
export interface Objection { module: string; verdict: "agree" | "add" | "drop" | "raise_level" | "lower_level"; reason: string; requirement_ids: string[] }
/** Claude's answer to one objection. An `add` is declined only by `cannotArise`: why the risk cannot arise in this app. */
export interface Answer { module: string; accept: boolean; reason: string; cannotArise?: string }
/** What was disputed and what became of it: the final-call summary's rows. */
export interface Dispute { round: number; module: string; verdict: Objection["verdict"]; codex: string; requirements: string[]; claude: string | null; outcome: "accepted" | "declined" | "tie_break" | "unanswered" }
/** The most one call of each kind can cost, in micro-dollars (from the caller's price map and token caps). */
export interface CallCosts { evaluate: number; challenge: number; respond: number }

export interface LoopInput {
  catalogue: string;
  requirements: string;
  requirementIds: readonly string[];
  /** Null on the first run. Its KK rows stay in force; see `mode` for its auto rows. */
  previous: Selection | null;
  /** `override`: KK changed something, so auto-added modules stay (their code is still there). `milestone`: the loop may leave them out. */
  mode: "intake" | "override" | "milestone";
  kk: readonly KkInstruction[];
  cap: number;
  costs: CallCosts;
}
interface State extends Omit<LoopInput, "previous" | "kk"> {
  phase: "evaluate" | "challenge" | "respond" | "done";
  fixed: { kk: KkInstruction[]; auto: AutoAddedRow[] };
  spent: number;
  challenges: number;
  selection: Selection | null;
  open: Objection[];
  disputes: Dispute[];
  ended: "agreed" | "rounds" | "budget" | null;
}
export type Loop = Readonly<State>;
export type Next =
  | { do: "evaluate" }
  | { do: "challenge"; round: number; selection: Selection }
  | { do: "respond"; round: number; selection: Selection; objections: Objection[] }
  | { do: "done"; selection: Selection; disputes: Dispute[]; ended: "agreed" | "rounds" | "budget"; challenges: number; spent: number }
  | { do: "no_selection"; reason: "budget"; spent: number };

const bad = (m: string): never => { throw new SelectorError("bad_input", m); };
const money = (v: unknown, what: string, min: number): number => (Number.isSafeInteger(v) && (v as number) >= min && (v as number) <= 1e12 ? (v as number) : bad(`${what} is not a whole number of micro-dollars of at least ${min}`));
// Rule 18: every text is made one valid line where it comes in, so no later step can fail on it.
const line = (v: unknown, what: string): string => (typeof v === "string" && oneLine(v)) || bad(`${what} is empty`);
const records = (v: unknown, what: string): Record<string, unknown>[] => (Array.isArray(v) && Array.from(v as unknown[]).every((x) => typeof x === "object" && x !== null) ? (v as Record<string, unknown>[]) : bad(`${what} is not a list of records`));
const ids = (loop: Loop, v: unknown, min: number, what: string): string[] => {
  const l = Array.isArray(v) ? Array.from(v as unknown[]) : bad(`${what} is not a list`);
  return l.length >= min && l.length <= LIMITS.requirements && new Set(l).size === l.length && l.every((x) => typeof x === "string" && loop.requirementIds.includes(x)) ? (l as string[]) : bad(`${what} is not ${min}–${LIMITS.requirements} distinct requirement ids of the project`);
};
/** M3.4 decision 4 (`packages/review/src/challenge.ts`): the verdicts that need at least one requirement id. */
const NEEDS_REQUIREMENT: readonly string[] = ["add", "raise_level"];
const OPT_IN_REASON = "Opt-in: only when KK asks for it.";

/** KK's instructions in force: those the previous selection holds, replaced module by module by the new ones. */
function instructions(previous: Selection | null, fresh: readonly KkInstruction[]): KkInstruction[] {
  const out = new Map<string, KkInstruction>();
  for (const r of previous?.selected ?? []) if (r.by === "kk") out.set(r.module, { module: r.module, do: "add", level: r.level, reason: r.reason });
  for (const r of previous?.unselected ?? []) if (r.by === "kk") out.set(r.module, { module: r.module, do: "drop", reason: r.reason });
  const now = new Set<string>();
  for (const k of records(fresh, "KK's instructions") as unknown as KkInstruction[]) {
    if (![...SELECTABLE, ...OPT_IN].includes(k.module)) return bad("KK's instruction names something that is not a module he can add or drop");
    if (k.do !== "add" && k.do !== "drop") return bad("KK's instruction is neither add nor drop");
    if (now.has(k.module)) return bad(`KK's instructions name ${k.module} twice`);
    now.add(k.module);
    if (k.do === "add" && k.level !== "lite" && k.level !== "full") return bad("KK's add has no lite or full level");
    out.set(k.module, { ...k, reason: line(k.reason, "KK's reason") });
  }
  return [...out.values()];
}

export function startLoop(input: LoopInput): Loop {
  const { catalogue, requirements, mode } = input;
  if (!["intake", "override", "milestone"].includes(mode)) return bad("the mode is not intake, override or milestone");
  const previous = input.previous === null ? null : checkSelection(input.previous);
  if ((mode === "intake") !== (previous === null)) return bad("an intake run has no previous selection, and every other run has one");
  const kk = instructions(previous, input.kk);
  const dropped = new Set(kk.map((k) => k.module));
  if (!Array.isArray(input.requirementIds) || input.requirementIds.some((id) => typeof id !== "string" || !REQUIREMENT.test(id))) return bad("the project's requirement ids are not a list of ids");
  // The header is checked now, before any call is paid for.
  checkSelection({ catalogue, requirements, selected: [], unselected: [...SELECTABLE, ...OPT_IN].map((module) => ({ module, by: "spec", reason: "-" })), autoAdded: [] });
  return {
    catalogue, requirements, mode, requirementIds: input.requirementIds.filter((id) => id.length <= LIMITS.requirementId),
    cap: money(input.cap, "the cap", 0),
    costs: { evaluate: money(input.costs.evaluate, "an evaluation's cost", 1), challenge: money(input.costs.challenge, "a challenge's cost", 1), respond: money(input.costs.respond, "a response's cost", 1) },
    phase: "evaluate", spent: 0, challenges: 0, selection: null, open: [], disputes: [], ended: null,
    fixed: { kk, auto: mode === "override" && previous ? previous.autoAdded.filter((r) => !dropped.has(r.module)) : [] },
  };
}

/** Rule 15: what to do now. A call whose worst case would pass the cap is never asked for. */
export function next(state: Loop): Next {
  const loop = structuredClone(state); // what the caller gets is his own copy
  const fits = (cost: number): boolean => loop.spent + cost <= loop.cap;
  const done = (l: Loop): Next => ({ do: "done", selection: l.selection as Selection, disputes: l.disputes, ended: l.ended as "agreed", challenges: l.challenges, spent: l.spent });
  switch (loop.phase) {
    case "evaluate": return fits(loop.costs.evaluate) ? { do: "evaluate" } : { do: "no_selection", reason: "budget", spent: loop.spent };
    case "challenge": return fits(loop.costs.challenge) ? { do: "challenge", round: loop.challenges + 1, selection: loop.selection as Selection } : done({ ...loop, ended: "budget" });
    case "respond": return fits(loop.costs.respond) ? { do: "respond", round: loop.challenges, selection: loop.selection as Selection, objections: loop.open } : done(settle(loop, null));
    case "done": return done(loop);
  }
}

/** Money spent on a call whose answer was refused (never 0, so retries always end): the caller may then ask `next` again. */
export function charge(loop: Loop, usd: number): Loop {
  const now = next(loop).do;
  if (now === "done" || now === "no_selection") return bad("the loop has ended: no call is waiting to be charged");
  return spend(loop, money(usd, "a refused call's cost", 1));
}
function spend(loop: Loop, usd: number): Loop {
  return { ...loop, spent: loop.spent + money(usd, "the call's cost", 0) };
}

// Rules 12 and 15: an answer is in turn only for the call `next` asks for now; once the budget has stopped a step, its answer is out of turn.
const at = (loop: Loop, phase: "evaluate" | "challenge" | "respond"): void => {
  if (loop.phase !== phase) bad(`the loop is at ${loop.phase}, not at ${phase}`);
  if (next(loop).do !== phase) bad(`the budget has ended the ${phase} step`);
};
const isFixed = (loop: Loop, module: string): boolean => loop.fixed.kk.some((k) => k.module === module) || loop.fixed.auto.some((r) => r.module === module) || OPT_IN.includes(module);

/** Claude's evaluation came back. KK's rows and the kept auto rows are put in by code, whatever the evaluation says of them. */
export function evaluated(loop: Loop, answer: Evaluation, usd: number): Loop {
  at(loop, "evaluate");
  const list = records(answer?.rows, "the evaluation") as unknown as Evaluation["rows"];
  const rows = new Map(list.map((r) => [r.module, r] as const));
  for (const r of list) if (r.level !== null && r.level !== "lite" && r.level !== "full") return bad("an evaluation row's level is not lite, full or null");
  if (rows.size !== list.length || rows.size !== SELECTABLE.length || SELECTABLE.some((m) => !rows.has(m))) return bad("the evaluation does not have one row for each selectable module");
  // AT-b3: every row's ids are the project's, also in a row that code replaces or that leaves its module out.
  // Rule 12: every row's reason is one valid line too, also in a row that code replaces.
  // Shape before state (S5 design note, PR509-r3): a row's minimum of ids follows its own level, never what code does with the row.
  for (const r of list) { ids(loop, r.requirements, r.level === null ? 0 : 1, `${r.module}'s requirements`); line(r.reason, `${r.module}'s reason`); }
  const selected: SelectedRow[] = [];
  const unselected: UnselectedRow[] = [];
  for (const module of [...SELECTABLE, ...OPT_IN]) {
    const kk = loop.fixed.kk.find((k) => k.module === module);
    const r = rows.get(module);
    if (kk?.do === "add") selected.push({ module, level: kk.level, by: "kk", requirements: [], reason: kk.reason });
    else if (kk) unselected.push({ module, by: "kk", reason: kk.reason });
    else if (loop.fixed.auto.some((a) => a.module === module)) selected.push({ module, level: "lite", by: "auto", requirements: [], reason: "Added mid-build: the code shows a signal of this module." });
    else if (r === undefined) unselected.push({ module, by: "spec", reason: OPT_IN_REASON });
    else if (r.level === null) unselected.push({ module, by: "spec", reason: line(r.reason, `${module}'s reason`) });
    else selected.push({ module, level: r.level, by: "spec", requirements: ids(loop, r.requirements, 1, `${module}'s requirements`), reason: line(r.reason, `${module}'s reason`) });
  }
  const selection = checkSelection({ catalogue: loop.catalogue, requirements: loop.requirements, selected, unselected, autoAdded: loop.fixed.auto });
  return { ...spend(loop, usd), phase: "challenge", selection };
}

/** Rule 13: Codex's challenge came back. Only items that would change a module the models may move are objections. */
export function challenged(loop: Loop, items: readonly Objection[], usd: number): Loop {
  at(loop, "challenge");
  const s = loop.selection as Selection;
  const list = records(items, "the challenge") as unknown as Objection[];
  if (new Set(list.map((i) => i.module)).size !== list.length || list.some((i) => ![...SELECTABLE, ...OPT_IN].includes(i.module))) return bad("the challenge does not name modules of the catalogue, each once");
  // Rules 12 and 18: every item is checked, also one that agrees or that names a module the models may not move.
  const checked = list.map((i) => {
    if (!["agree", "add", "drop", "raise_level", "lower_level"].includes(i.verdict)) return bad("the challenge has an unknown verdict");
    return { ...i, reason: line(i.reason, "an objection's reason"), requirement_ids: ids(loop, i.requirement_ids, NEEDS_REQUIREMENT.includes(i.verdict) ? 1 : 0, "an objection's requirement ids") };
  });
  const open = checked.filter((i) => {
    if (i.verdict === "agree" || isFixed(loop, i.module)) return false;
    const level = s.selected.find((r) => r.module === i.module)?.level;
    return i.verdict === "add" ? level === undefined : i.verdict === "drop" ? level !== undefined : level === (i.verdict === "raise_level" ? "lite" : "full");
  });
  const l = { ...spend(loop, usd), challenges: loop.challenges + 1, open };
  return open.length ? { ...l, phase: "respond" } : { ...l, phase: "done", ended: "agreed" };
}

/** Claude's answers came back: exactly one for each open objection. */
export function responded(loop: Loop, answers: readonly Answer[], usd: number): Loop {
  at(loop, "respond");
  const by = new Map((records(answers, "the response") as unknown as Answer[]).map((a): [string, Answer] => [a.module, { ...a }]));
  if (by.size !== answers.length || by.size !== loop.open.length || loop.open.some((o) => !by.has(o.module))) return bad("the response does not answer each objection once");
  for (const a of by.values()) { if (typeof a.accept !== "boolean") return bad("an answer neither accepts nor declines"); a.reason = line(a.reason, "an answer's reason");
    // An absent `cannotArise` (undefined or null) names nothing; one of the wrong type is out of shape, not absent.
    if (a.cannotArise !== undefined && a.cannotArise !== null && typeof a.cannotArise !== "string") return bad("an answer's cannotArise is not text");
    a.cannotArise = typeof a.cannotArise === "string" ? oneLine(a.cannotArise) : ""; }
  return settle(spend(loop, usd), by);
}

/** Rule 14: applies the answers (`null`: the budget ended the loop before Claude could answer). */
function settle(loop: Loop, answers: Map<string, Answer> | null): Loop {
  const s = checkSelection(loop.selection);
  const disputes = [...loop.disputes];
  for (const o of loop.open) {
    const a = answers?.get(o.module);
    const named = !!a?.cannotArise;
    const outcome: Dispute["outcome"] = a?.accept ? "accepted" : o.verdict === "add" && !named ? "tie_break" : a ? "declined" : "unanswered";
    disputes.push({ round: loop.challenges, module: o.module, verdict: o.verdict, codex: o.reason, requirements: [...o.requirement_ids], claude: a ? (named && !a.accept ? (a.cannotArise as string) : a.reason) : null, outcome });
    if (outcome !== "accepted" && outcome !== "tie_break") continue;
    const i = s.selected.findIndex((r) => r.module === o.module);
    if (o.verdict === "add") {
      s.unselected = s.unselected.filter((r) => r.module !== o.module);
      s.selected.push({ module: o.module, level: "lite", by: "spec", requirements: o.requirement_ids, reason: o.reason });
    } else if (o.verdict === "drop") {
      s.selected.splice(i, 1);
      s.unselected.push({ module: o.module, by: "spec", reason: o.reason });
    } else {
      // Rule 14: a level change carries its own justification. The row takes the objection's reason, and a raise puts
      // the requirement ids that justify it first, so the row never keeps the reason or ids of its old level alone.
      const r = s.selected[i] as SelectedRow;
      const requirements = o.verdict === "raise_level" ? [...new Set([...o.requirement_ids, ...r.requirements])].slice(0, LIMITS.requirements) : r.requirements;
      s.selected[i] = { ...r, level: o.verdict === "raise_level" ? "full" : "lite", requirements, reason: o.reason };
    }
  }
  const ended = answers === null ? "budget" : loop.challenges >= MAX_CHALLENGES ? "rounds" : null;
  return { ...loop, selection: checkSelection(s), open: [], disputes, ended, phase: ended ? "done" : "challenge" };
}

/** Rule 17: a milestone start re-runs the loop only when the requirements file changed. */
export function needsReselection(current: unknown, requirements: string): boolean {
  if (typeof requirements !== "string" || !/^[0-9a-f]{64}$/.test(requirements)) return bad("the requirements hash is not a lower-case sha256");
  return checkSelection(current).requirements !== requirements;
}
