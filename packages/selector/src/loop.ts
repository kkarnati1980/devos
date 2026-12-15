// S5-b (docs/modules/S5.md, rules 12–17): the selection loop as a pure state machine. The caller makes the model calls
// it is told to make and hands back their answers; every step returns a new state, so a refused answer changes nothing.
import { SelectorError } from "./errors.js";
import { OPT_IN, SELECTABLE, checkSelection, type AutoAddedRow, type Level, type SelectedRow, type Selection, type UnselectedRow } from "./selection.js";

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
export interface Dispute { round: number; module: string; verdict: Objection["verdict"]; codex: string; claude: string | null; outcome: "accepted" | "declined" | "tie_break" | "unanswered" }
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
const line = (v: unknown, what: string): string => (typeof v === "string" && v.trim() !== "" ? v : bad(`${what} is empty`));
const OPT_IN_REASON = "Opt-in: only when KK asks for it.";

/** KK's instructions in force: those the previous selection holds, replaced module by module by the new ones. */
function instructions(previous: Selection | null, fresh: readonly KkInstruction[]): KkInstruction[] {
  const out = new Map<string, KkInstruction>();
  for (const r of previous?.selected ?? []) if (r.by === "kk") out.set(r.module, { module: r.module, do: "add", level: r.level, reason: r.reason });
  for (const r of previous?.unselected ?? []) if (r.by === "kk") out.set(r.module, { module: r.module, do: "drop", reason: r.reason });
  const now = new Set<string>();
  for (const k of fresh) {
    if (![...SELECTABLE, ...OPT_IN].includes(k.module)) return bad("KK's instruction names something that is not a module he can add or drop");
    if (k.do !== "add" && k.do !== "drop") return bad("KK's instruction is neither add nor drop");
    if (now.has(k.module)) return bad(`KK's instructions name ${k.module} twice`);
    now.add(k.module);
    out.set(k.module, { ...k });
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
  return {
    catalogue, requirements, mode, requirementIds: [...input.requirementIds],
    cap: money(input.cap, "the cap", 0),
    costs: { evaluate: money(input.costs.evaluate, "an evaluation's cost", 1), challenge: money(input.costs.challenge, "a challenge's cost", 1), respond: money(input.costs.respond, "a response's cost", 1) },
    phase: "evaluate", spent: 0, challenges: 0, selection: null, open: [], disputes: [], ended: null,
    fixed: { kk, auto: mode === "override" && previous ? previous.autoAdded.filter((r) => !dropped.has(r.module)) : [] },
  };
}

/** Rule 15: what to do now. A call whose worst case would pass the cap is never asked for. */
export function next(loop: Loop): Next {
  const fits = (cost: number): boolean => loop.spent + cost <= loop.cap;
  const done = (l: Loop): Next => ({ do: "done", selection: l.selection as Selection, disputes: l.disputes, ended: l.ended as "agreed", challenges: l.challenges, spent: l.spent });
  switch (loop.phase) {
    case "evaluate": return fits(loop.costs.evaluate) ? { do: "evaluate" } : { do: "no_selection", reason: "budget", spent: loop.spent };
    case "challenge": return fits(loop.costs.challenge) ? { do: "challenge", round: loop.challenges + 1, selection: loop.selection as Selection } : done({ ...loop, ended: "budget" });
    case "respond": return fits(loop.costs.respond) ? { do: "respond", round: loop.challenges, selection: loop.selection as Selection, objections: loop.open } : done(settle(loop, null));
    case "done": return done(loop);
  }
}

/** Money spent on a call whose answer was refused: the caller may then ask `next` again, until the cap stops it. */
export function charge(loop: Loop, usd: number): Loop {
  return { ...loop, spent: loop.spent + money(usd, "the call's cost", 0) };
}

const at = (loop: Loop, phase: State["phase"]): void => { if (loop.phase !== phase) bad(`the loop is at ${loop.phase}, not at ${phase}`); };
const known = (loop: Loop, ids: readonly string[]): void => { if (ids.some((id) => !loop.requirementIds.includes(id))) bad("a requirement id is not one of the project's"); };
const isFixed = (loop: Loop, module: string): boolean => loop.fixed.kk.some((k) => k.module === module) || loop.fixed.auto.some((r) => r.module === module) || OPT_IN.includes(module);

/** Claude's evaluation came back. KK's rows and the kept auto rows are put in by code, whatever the evaluation says of them. */
export function evaluated(loop: Loop, answer: Evaluation, usd: number): Loop {
  at(loop, "evaluate");
  if (!Array.isArray(answer?.rows)) return bad("the evaluation has no rows");
  const rows = new Map(answer.rows.map((r) => [r?.module, r] as const));
  if (rows.size !== answer.rows.length || rows.size !== SELECTABLE.length || SELECTABLE.some((m) => !rows.has(m))) return bad("the evaluation does not have one row for each selectable module");
  const selected: SelectedRow[] = [];
  const unselected: UnselectedRow[] = [];
  for (const module of [...SELECTABLE, ...OPT_IN]) {
    const kk = loop.fixed.kk.find((k) => k.module === module);
    const r = rows.get(module);
    if (kk?.do === "add") selected.push({ module, level: kk.level, by: "kk", requirements: [], reason: kk.reason });
    else if (kk) unselected.push({ module, by: "kk", reason: kk.reason });
    else if (loop.fixed.auto.some((a) => a.module === module)) selected.push({ module, level: "lite", by: "auto", requirements: [], reason: "Added mid-build: the code shows a signal of this module." });
    else if (r === undefined) unselected.push({ module, by: "spec", reason: OPT_IN_REASON });
    else if (r.level === null) unselected.push({ module, by: "spec", reason: r.reason });
    else { known(loop, r.requirements); selected.push({ module, level: r.level, by: "spec", requirements: [...r.requirements], reason: r.reason }); }
  }
  const selection = checkSelection({ catalogue: loop.catalogue, requirements: loop.requirements, selected, unselected, autoAdded: loop.fixed.auto });
  return { ...charge(loop, usd), phase: "challenge", selection };
}

/** Rule 13: Codex's challenge came back. Only items that would change a module the models may move are objections. */
export function challenged(loop: Loop, items: readonly Objection[], usd: number): Loop {
  at(loop, "challenge");
  const s = loop.selection as Selection;
  if (!Array.isArray(items) || new Set(items.map((i) => i.module)).size !== items.length) return bad("the challenge is not a list with each module once");
  const open = (items as Objection[]).filter((i) => {
    if (!["agree", "add", "drop", "raise_level", "lower_level"].includes(i.verdict)) return bad("the challenge has an unknown verdict");
    known(loop, i.requirement_ids);
    if (i.verdict === "agree" || isFixed(loop, i.module)) return false;
    const level = s.selected.find((r) => r.module === i.module)?.level;
    return i.verdict === "add" ? level === undefined : i.verdict === "drop" ? level !== undefined : level === (i.verdict === "raise_level" ? "lite" : "full");
  }).map((i) => ({ ...i, reason: line(i.reason, "an objection's reason"), requirement_ids: [...i.requirement_ids] }));
  const l = { ...charge(loop, usd), challenges: loop.challenges + 1, open };
  return open.length ? { ...l, phase: "respond" } : { ...l, phase: "done", ended: "agreed" };
}

/** Claude's answers came back: exactly one for each open objection. */
export function responded(loop: Loop, answers: readonly Answer[], usd: number): Loop {
  at(loop, "respond");
  const by = new Map((Array.isArray(answers) ? (answers as Answer[]) : bad("the response is not a list")).map((a) => [a?.module, a] as const));
  if (by.size !== answers.length || by.size !== loop.open.length || loop.open.some((o) => !by.has(o.module))) return bad("the response does not answer each objection once");
  for (const a of by.values()) { if (typeof a.accept !== "boolean") return bad("an answer neither accepts nor declines"); line(a.reason, "an answer's reason"); }
  return settle(charge(loop, usd), by);
}

/** Rule 14: applies the answers (`null`: the budget ended the loop before Claude could answer). */
function settle(loop: Loop, answers: Map<string, Answer> | null): Loop {
  const s = checkSelection(loop.selection);
  const disputes = [...loop.disputes];
  for (const o of loop.open) {
    const a = answers?.get(o.module);
    const named = typeof a?.cannotArise === "string" && a.cannotArise.trim() !== "";
    const outcome: Dispute["outcome"] = a?.accept ? "accepted" : o.verdict === "add" && !named ? "tie_break" : a ? "declined" : "unanswered";
    disputes.push({ round: loop.challenges, module: o.module, verdict: o.verdict, codex: o.reason, claude: a ? (named && !a.accept ? (a.cannotArise as string) : a.reason) : null, outcome });
    if (outcome !== "accepted" && outcome !== "tie_break") continue;
    const i = s.selected.findIndex((r) => r.module === o.module);
    if (o.verdict === "add") {
      s.unselected = s.unselected.filter((r) => r.module !== o.module);
      s.selected.push({ module: o.module, level: "lite", by: "spec", requirements: o.requirement_ids, reason: o.reason });
    } else if (o.verdict === "drop") {
      s.selected.splice(i, 1);
      s.unselected.push({ module: o.module, by: "spec", reason: a?.reason ?? o.reason });
    } else (s.selected[i] as SelectedRow).level = o.verdict === "raise_level" ? "full" : "lite";
  }
  const ended = answers === null ? "budget" : loop.challenges >= MAX_CHALLENGES ? "rounds" : null;
  return { ...loop, selection: checkSelection(s), open: [], disputes, ended, phase: ended ? "done" : "challenge" };
}

/** Rule 17: a milestone start re-runs the loop only when the requirements file changed. */
export function needsReselection(current: unknown, requirements: string): boolean {
  return checkSelection(current).requirements !== requirements;
}
