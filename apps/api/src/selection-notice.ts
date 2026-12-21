// S5-c2-c3-a (docs/modules/S5.md, rules 19 and 24): what KK is told when a selection run ends. Plain words, a reason for
// every module chosen, nothing to approve. Pure: the sender is M1.6's notifier, whose limits every notice here keeps.
import { BODY_MAX, REASONS_MAX, REASON_MAX, TITLE_MAX, looksSecret, type NoticeInput } from "./notify.js";
import type { SelectedRow, SignalHit, UnselectedRow } from "./selector-port.js";

export const SELECTION_FILE = "docs/standards/selection.md";
const ELSEWHERE = `the reason is in ${SELECTION_FILE}`;
const NAME_MAX = 60;

/** The modules' plain names, from the catalogue index. */
export function moduleNames(index: string): Map<string, string> {
  return new Map([...index.matchAll(/^\| (F[1-3]|SM-(?:\d\d|C\d)) \| ([^|\n]+?) \|/gm)].map((m) => [m[1]!, m[2]!]));
}

/** One line of at most `max` UTF-16 units, cut between characters. */
function line(text: string, max: number): string {
  const t = text.replace(/[\p{C}\p{Z}]+/gu, " ").trim();
  if (t.length <= max) return t;
  let out = "";
  for (const c of t) {
    if (out.length + c.length > max - 1) break;
    out += c;
  }
  return `${out}…`;
}

/** `again`: the project has a selection already, which stays in force until a new one is made. */
export interface NoticeProject { id: string; name: string; again?: boolean }
/** A finished selection. `selected` and `unselected` are its rows, as the file has them. */
export interface SelectionEnd { selected: readonly SelectedRow[]; unselected: readonly UnselectedRow[] }

/** A project's name is KK's own text: one that M1.6 would refuse is left out, so that the notice still reaches him. The x stands for what follows it in a sentence. */
const projectName = (p: NoticeProject): string => {
  const n = line(p.name, NAME_MAX);
  return n === "" || looksSecret(p.name) || looksSecret(`${n}${"x".repeat(40)}`) ? "your project" : n;
};
const notice = (p: NoticeProject, title: string, body: string, reasons: string[]): NoticeInput =>
  ({ kind: "standard_selection", title: line(title, TITLE_MAX), body, reasons, projectId: p.id, approvalId: null });

/** Rule 23: which lines of the requirements lost a value in the project's repository, at most 10 of them, as the commit says it. */
function redactedText(lines: readonly number[]): string[] {
  if (lines.length === 0) return [];
  const shown = lines.slice(0, 10).join(", ") + (lines.length > 10 ? ` and ${lines.length - 10} more` : "");
  return [`Some text in the requirements looks like a password or a key, so DevOS left it out of the copy in the project's repository, which the app is built from (line${lines.length > 1 ? "s" : ""} ${shown}). Your approved text is unchanged.`];
}

/** AT4: every selected module with its reason. M1.6 takes 10 reasons, so more modules than that share them. */
export function selectedNotice(p: NoticeProject, end: SelectionEnd, names: ReadonlyMap<string, string>, redacted: readonly number[] = []): NoticeInput {
  const name = (id: string): string => names.get(id) ?? id;
  const each = Math.max(1, Math.ceil(end.selected.length / REASONS_MAX));
  const max = Math.floor((REASON_MAX - (each - 1)) / each);
  const head = (r: SelectedRow): string => `${name(r.module)} (${r.level === "full" ? "full" : "basic"}${r.by === "kk" ? ", your choice" : ""}): `;
  const safe = (r: SelectedRow): string => line(head(r) + ELSEWHERE, max);
  const reasons: string[] = [];
  for (let i = 0; i < end.selected.length; i += each) {
    const rows = end.selected.slice(i, i + each);
    // M1.6 refuses a whole notice for one text that looks like a secret, also one that only a cut or the next line makes so.
    const told = rows.map((r) => (looksSecret(r.reason) ? safe(r) : line(head(r) + r.reason, max))).join("\n");
    reasons.push(looksSecret(told) ? rows.map(safe).join("\n") : told);
  }
  if (reasons.length === 0) reasons.push("Nothing in the requirements calls for a protection beyond the ones every app gets.");
  const total = end.selected.length + end.unselected.length;
  const out = end.unselected.map((r) => name(r.module)).join(", ");
  const body = [
    `DevOS chose ${end.selected.length} of ${total} groups of build rules for ${projectName(p)}. The safety rules every app gets are always on.`,
    "This is for your information. There is nothing to approve.",
    ...redactedText(redacted),
    ...(out === "" ? [] : [`Left out: ${out}.`]),
    `The full list with every reason is in ${SELECTION_FILE} in the project's repository.`,
  ].join("\n");
  return notice(p, `Build rules chosen for ${projectName(p)}`, body.slice(0, BODY_MAX), reasons);
}

/** Rule 15: no selection, so the app is not built. `budget`: the cap is spent; `refused`: no usable answer in 3 tries. */
export function noSelectionNotice(p: NoticeProject, reason: "budget" | "refused", redacted: readonly number[] = []): NoticeInput {
  const why = reason === "budget"
    ? "The amount set aside for choosing the rules was used up before a choice was made."
    : "The AI model did not give a usable answer in three tries.";
  if (p.again) return notice(p, `Build rules unchanged for ${projectName(p)}`, `DevOS could not make the new choice of build rules you asked for, so the earlier choice for ${projectName(p)} stays in force. Nothing was lost.`, [why]);
  return notice(p, `Build rules not chosen for ${projectName(p)}`,
    [`DevOS could not choose the build rules for ${projectName(p)}, so it will not start building it. Nothing was published and nothing was lost.`, ...redactedText(redacted)].join("\n"), [why]);
}

/** Rule 24: told once when the calls keep failing, so that a project that waits is not silent. */
export function waitingNotice(p: NoticeProject): NoticeInput {
  if (p.again) return notice(p, `Choosing build rules is delayed for ${projectName(p)}`, `DevOS cannot make the new choice of build rules for ${projectName(p)} yet, so the earlier choice stays in force. It keeps trying by itself. There is nothing to approve.`, ["The last five tries failed before a choice was finished."]);
  return notice(p, `Choosing build rules is delayed for ${projectName(p)}`,
    `DevOS cannot choose the build rules for ${projectName(p)} yet, so building it has not started. It keeps trying by itself. There is nothing to approve.`,
    ["The last five tries failed before a choice was finished."]);
}

/** One line for each group found in a pull request, as many as M1.6 takes; the rest are counted. */
function found(hits: readonly SignalHit[], names: ReadonlyMap<string, string>, elsewhere: string, more: string): string[] {
  const told = hits.length > REASONS_MAX ? hits.slice(0, REASONS_MAX - 1) : hits;
  const lines = told.map((h) => {
    const t = line(`${names.get(h.module) ?? h.module}: found in ${h.file} (${h.signal})`, REASON_MAX);
    return looksSecret(t) ? line(`${names.get(h.module) ?? h.module}: ${elsewhere}`, REASON_MAX) : t;
  });
  return told.length < hits.length ? [...lines, `${hits.length - told.length} more${more}`] : lines;
}

/** AT5: a pull request brought in something the spec did not foresee, so its rules are added. */
export function autoAddedNotice(p: NoticeProject, hits: readonly SignalHit[], names: ReadonlyMap<string, string>): NoticeInput {
  return notice(p, `Build rules added for ${projectName(p)}`,
    `The code of ${projectName(p)} now does something the requirements did not mention, so DevOS added the basic build rules for it. This is for your information. There is nothing to approve.`, found(hits, names, ELSEWHERE, `: see ${SELECTION_FILE}`));
}

/** Rule 10: KK dropped the group, so it stays out, and he is told that the code now shows it. */
export function droppedSignalNotice(p: NoticeProject, hits: readonly SignalHit[], names: ReadonlyMap<string, string>): NoticeInput {
  return notice(p, `Build rules you left out for ${projectName(p)}`,
    `You left out build rules that the code of ${projectName(p)} now seems to need. Your choice stands, and nothing was changed. To add them, open the project's page, go to Build rules and choose Add.`, found(hits, names, "found in the app's code", ""));
}
