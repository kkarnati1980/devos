// S5-a (docs/modules/S5.md, rules 1–4): the selection and its one file format, docs/standards/selection.md.
import { SelectorError } from "./errors.js";

export type Level = "lite" | "full";
/** Who put the row where it is: the selector from the spec, KK (an override), or the mid-build detector. */
export type SelectedBy = "spec" | "kk" | "auto";
export interface SelectedRow { module: string; level: Level; by: SelectedBy; requirements: string[]; reason: string }
export interface UnselectedRow { module: string; by: "spec" | "kk"; reason: string }
export interface AutoAddedRow { module: string; signal: string; file: string; sha: string }
export interface Selection {
  /** Version of the catalogue the selection was made from. */
  catalogue: string;
  /** SHA-256 of the requirements file it was made from (a milestone re-selection runs only when this changed). */
  requirements: string;
  selected: SelectedRow[];
  unselected: UnselectedRow[];
  autoAdded: AutoAddedRow[];
}

export const FLOOR = Object.freeze(["F1", "F2", "F3"] as const);
export const SELECTABLE: readonly string[] = Object.freeze(Array.from({ length: 18 }, (_, i) => `SM-${String(i + 1).padStart(2, "0")}`));
export const OPT_IN: readonly string[] = Object.freeze(["SM-C1", "SM-C2", "SM-C3"]);
const ALL: readonly string[] = [...SELECTABLE, ...OPT_IN];

export const LIMITS = Object.freeze({ text: 500, file: 200, requirements: 20, requirementId: 64, document: 100_000 });
const VERSION = /^\d{1,4}\.\d{1,4}\.\d{1,4}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const SHA1 = /^[0-9a-f]{40}$/;
// The token shape of M2.2's requirement ids, as in M3.4 (packages/review/src/challenge.ts, REQUIREMENT_ID).
export const REQUIREMENT = /^[A-Z][A-Z0-9]*(?:[-.][A-Z0-9]+)*$/;
// Never in a cell: control, format, surrogate and unassigned characters, characters shown as nothing, and every separator but the plain space.
const HIDDEN = /\p{C}|\u2800|\p{Default_Ignorable_Code_Point}|(?! )\p{Z}/u;
const FILE = /^[A-Za-z0-9._/@+()[\]?-]+$/;

const bad = (m: string): never => { throw new SelectorError("bad_selection", m); };
const text = (v: unknown, what: string, max: number = LIMITS.text): string => {
  if (typeof v !== "string" || v.length === 0 || v.length > max || v !== v.trim() || HIDDEN.test(v)) return bad(`${what} is not one trimmed line of 1–${max} plain characters`);
  return v;
};
const oneOf = <T extends string>(v: unknown, of: readonly T[], what: string): T => (of.includes(v as T) ? (v as T) : bad(`${what} is not one of ${of.join(", ")}`));
const listOf = (v: unknown, max: number, what: string): unknown[] => (Array.isArray(v) && v.length <= max ? Array.from(v as unknown[]) : bad(`${what} is not a list of at most ${max}`));
const rec = (v: unknown, what: string): Record<string, unknown> => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : bad(`${what} is not a record`));
const byModule = (a: { module: string }, b: { module: string }): number => (a.module < b.module ? -1 : 1);

/** Rules 2 and 3: a checked, sorted copy of a selection; throws `bad_selection` naming the rule that failed. */
export function checkSelection(raw: unknown): Selection {
  const s = rec(raw, "the selection");
  const catalogue = text(s.catalogue, "the catalogue version", 14);
  if (!VERSION.test(catalogue)) return bad("the catalogue version is not x.y.z");
  const requirements = text(s.requirements, "the requirements hash", 64);
  if (!SHA256.test(requirements)) return bad("the requirements hash is not a lower-case sha256");
  const selected = listOf(s.selected, ALL.length, "selected").map((x): SelectedRow => {
    const r = rec(x, "a selected row");
    const module = oneOf(r.module, ALL, "a selected module");
    const level = oneOf(r.level, ["lite", "full"] as const, `${module}'s level`);
    const by = oneOf(r.by, ["spec", "kk", "auto"] as const, `${module}'s by`);
    const ids = listOf(r.requirements, LIMITS.requirements, `${module}'s requirements`).map((id) => {
      const t = text(id, `a requirement id of ${module}`, LIMITS.requirementId);
      return REQUIREMENT.test(t) ? t : bad(`${module} names something that is not a requirement id`);
    });
    if (new Set(ids).size !== ids.length) return bad(`${module} names a requirement id twice`);
    if (by === "spec" && ids.length === 0) return bad(`${module} is selected from the spec with no requirement id`);
    if (by === "auto" && (level !== "lite" || ids.length > 0)) return bad(`${module} is auto-added, so it is Lite and names no requirement`);
    if (OPT_IN.includes(module) && by !== "kk") return bad(`${module} is opt-in: only KK selects it`);
    return { module, level, by, requirements: ids, reason: text(r.reason, `${module}'s reason`) };
  }).sort(byModule);
  const unselected = listOf(s.unselected, ALL.length, "unselected").map((x): UnselectedRow => {
    const r = rec(x, "an unselected row");
    const module = oneOf(r.module, ALL, "an unselected module");
    return { module, by: oneOf(r.by, ["spec", "kk"] as const, `${module}'s by`), reason: text(r.reason, `${module}'s reason`) };
  }).sort(byModule);
  const seen = new Set([...selected, ...unselected].map((r) => r.module));
  if (seen.size !== selected.length + unselected.length) return bad("a module is listed twice");
  if (seen.size !== ALL.length) return bad("a module of the catalogue is neither selected nor unselected");
  const autoAdded = listOf(s.autoAdded, ALL.length, "autoAdded").map((x): AutoAddedRow => {
    const r = rec(x, "an auto-added row");
    const file = text(r.file, "an auto-added row's file", LIMITS.file);
    const sha = text(r.sha, "an auto-added row's sha", 40);
    if (!FILE.test(file)) return bad("an auto-added row's file holds a character safeFile replaces");
    if (!SHA1.test(sha)) return bad("an auto-added row's sha is not 40 lower-case hex");
    return { module: oneOf(r.module, ALL, "an auto-added module"), signal: text(r.signal, "an auto-added row's signal"), file, sha };
  }).sort(byModule);
  const auto = selected.filter((r) => r.by === "auto").map((r) => r.module);
  if (autoAdded.length !== auto.length || autoAdded.some((r, i) => r.module !== auto[i])) return bad("the auto-added rows and the modules selected by auto are not the same");
  return { catalogue, requirements, selected, unselected, autoAdded };
}

/** Rule 18: free text (a model's or KK's) as one line the file accepts; "" when nothing visible is left. */
export function oneLine(v: string): string {
  const t = v.slice(0, 20_000).replace(new RegExp(`(?:${HIDDEN.source})+`, "gu"), " ").replace(/ {2,}/g, " ").trim();
  return t.length <= LIMITS.text ? t : `${t.slice(0, LIMITS.text - 1).replace(/[\uD800-\uDBFF]$/, "").trimEnd()}…`;
}

/** A repo path as a cell: every character outside a plain set becomes `?`, cut to its end (an odd name never stops an auto-add). */
export function safeFile(path: string): string {
  const p = path.slice(-LIMITS.file).replace(/[^A-Za-z0-9._/@+()[\]-]/g, "?");
  return p === "" ? "?" : p;
}

// Rule 1 and ADR-0011 §2 (escaped output): every ASCII punctuation mark in free text is backslash-escaped, so no
// model's or KK's text is ever active Markdown or HTML in the file (a comment, an image, a link, an entity, emphasis).
// CommonMark shows each escaped mark as itself, and `cells` reads every escape back, so the text survives unchanged.
const esc = (t: string): string => t.replace(/[!-/:-@[-`{-~]/g, "\\$&");
const row = (...cells: string[]): string => `| ${cells.join(" | ")} |`;
const LEVEL = { lite: "Lite", full: "Full" } as const;
const HEAD = "# Standard selection";
const NOTE = "<!-- Written by DevOS (S5). Do not edit by hand: ask DevOS to add or drop a module. -->";
const SEL = ["## Selected", "", "| Module | Level | By | Requirements | Reason |", "|---|---|---|---|---|"];
const UNSEL = ["## Not selected", "", "| Module | By | Reason |", "|---|---|---|"];
const AUTO = ["## Auto-added", "", "| Module | Signal | File | SHA |", "|---|---|---|---|"];

/** Rule 1: the one text of a selection. Equal selections give equal bytes. */
export function renderSelection(raw: unknown): string {
  const s = checkSelection(raw);
  return [
    HEAD, "", NOTE, "",
    `- **Catalogue:** v${s.catalogue}`,
    `- **Requirements:** sha256 ${s.requirements}`,
    `- **Floor (always on):** ${FLOOR.join(", ")}`, "",
    ...SEL, ...s.selected.map((r) => row(r.module, LEVEL[r.level], r.by, r.requirements.join(", ") || "-", esc(r.reason))), "",
    ...UNSEL, ...s.unselected.map((r) => row(r.module, r.by, esc(r.reason))), "",
    ...AUTO, ...s.autoAdded.map((r) => row(r.module, esc(r.signal), `\`${r.file}\``, r.sha)), "",
  ].join("\n");
}

/** The cells of one table row, split at unescaped pipes. */
function cells(line: string, n: number): string[] {
  if (!line.startsWith("| ") || !line.endsWith(" |")) return bad("a table row is not `| … |`");
  const out: string[] = [];
  let cur = "";
  const body = line.slice(2, -2);
  for (let i = 0; i < body.length; i++) {
    const c = body[i] as string;
    if (c === "\\") { cur += body[++i] ?? bad("a table row ends in a lone backslash"); continue; }
    if (c === "|") { out.push(cur.slice(0, -1)); cur = ""; i++; continue; }
    cur += c;
  }
  out.push(cur);
  return out.length === n ? out : bad(`a table row does not have ${n} cells`);
}

/**
 * Rule 1: reads selection.md. A file is accepted only when it is byte for byte what `renderSelection` writes for the
 * selection read from it, so there is one spelling of every selection and nothing in the file is silently ignored.
 */
export function parseSelection(doc: unknown): Selection {
  if (typeof doc !== "string" || doc.length > LIMITS.document) return bad("selection.md is not a text of a sane size");
  const lines = doc.split("\n");
  let at = 0;
  const next = (): string => lines[at++] ?? bad("selection.md ends early");
  const expect = (want: readonly string[]): void => { for (const w of want) if (next() !== w) bad("selection.md is not in the written format"); };
  const after = (prefix: string): string => { const l = next(); return l.startsWith(prefix) ? l.slice(prefix.length) : bad("selection.md is not in the written format"); };
  const table = <T>(head: readonly string[], n: number, read: (c: string[]) => T): T[] => {
    expect(head);
    const out: T[] = [];
    for (let l = next(); l !== ""; l = next()) out.push(read(cells(l, n)));
    return out;
  };
  expect([HEAD, "", NOTE, ""]);
  const catalogue = after("- **Catalogue:** v");
  const requirements = after("- **Requirements:** sha256 ");
  expect([`- **Floor (always on):** ${FLOOR.join(", ")}`, ""]);
  const raw = {
    catalogue,
    requirements,
    selected: table(SEL, 5, ([module, level, by, ids, reason]) => ({ module, level: level?.toLowerCase(), by, requirements: ids === "-" ? [] : ids?.split(", "), reason })),
    unselected: table(UNSEL, 3, ([module, by, reason]) => ({ module, by, reason })),
    autoAdded: table(AUTO, 4, ([module, signal, file, sha]) => ({ module, signal, file: file?.replace(/^`(.*)`$/, "$1"), sha })),
  };
  const s = checkSelection(raw);
  if (renderSelection(s) !== doc) return bad("selection.md is not in the written format");
  return s;
}

/** Rule 4: the `{module, level}` list M3.2's `requireSelection`, M3.3's plan and S9's rule pack take. */
export function moduleList(raw: unknown): { module: string; level: Level }[] {
  return checkSelection(raw).selected.map(({ module, level }) => ({ module, level }));
}
