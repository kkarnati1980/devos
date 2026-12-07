// S9 (docs/modules/S9.md): the Codex review rule pack. The reviewer receives the floor (F1–F3) and the project's selected
// build-standard modules only, each with its checks at the selected level; findings cite module or check ids; a finding
// that cites only unselected modules is advisory and never blocking (rules.md Review guidelines; ADR-0010).
import { types } from "node:util";
import { ReviewError } from "./errors.js";
import { INVISIBLE } from "./invisible.js";
import { parseVerdict, type Finding, type Verdict } from "./verdict.js";

export type Level = "lite" | "full";
export interface SelectionItem { module: string; level: Level }
/** A pack made only by `buildRulePack` (decision 3): the prompt accepts no other object, so pack and selection always agree. */
export interface RulePack { readonly version: string; readonly selected: readonly string[]; readonly text: string }

const FLOOR_IDS: readonly string[] = Object.freeze(["F1", "F2", "F3"]);
const MODULE_ID_RE = /^(F[1-3]|SM-(0[1-9]|1[0-8]|C[1-3]))$/;
const SELECTABLE_RE = /^SM-(0[1-9]|1[0-8]|C[1-3])$/;
const CHECK_ID_RE = /^(F[1-3]|SM-(0[1-9]|1[0-8]|C[1-3]))-(L|F)?[0-9]{1,3}$/;
const VERSION_RE = /^\d{1,4}\.\d{1,4}\.\d{1,4}$/;
const HOW: Readonly<Record<string, string>> = Object.freeze({ auto: "auto", review: "review", both: "auto + review" });
/** The M3.4 hidden-text rule, one shared pattern (invisible.ts). */
const HIDDEN = INVISIBLE;
/** Bounds (ADR-0011): the real catalogue has 24 modules, 2–6 checks each, and check texts under 400 characters. */
const LIMITS = Object.freeze({ modules: 40, checks: 20, text: 1000, name: 200 });
/**
 * Each genuine pack and what is known to be off for it (decisions 3 and 4): the catalogue's modules that are neither the
 * floor nor selected, and the catalogue's checks of a selected module at a level that was not selected.
 */
interface Off { readonly modules: ReadonlySet<string>; readonly checks: ReadonlySet<string> }
const PACKS = new WeakMap<object, Off>();

const bad = (m: string): never => { throw new ReviewError("bad_input", m); };

/** Reads one own data property; an accessor or a Proxy is refused, never called (M3.3 "one read per input value"). */
function own(o: unknown, k: string): unknown {
  if (typeof o !== "object" || o === null || types.isProxy(o)) return bad("the catalogue is not plain data");
  const d = Object.getOwnPropertyDescriptor(o, k);
  if (d === undefined) return undefined;
  if (!("value" in d)) return bad("the catalogue has an accessor property");
  return d.value as unknown;
}
function list(v: unknown, max: number, what: string): unknown[] {
  if (!Array.isArray(v) || types.isProxy(v)) return bad(`${what} is not a list`);
  const len = own(v, "length");
  if (typeof len !== "number" || len < 1 || len > max) return bad(`${what} is empty or too long`);
  const out: unknown[] = [];
  for (let i = 0; i < len; i++) out.push(own(v, String(i)));
  return out;
}
function line(v: unknown, max: number, what: string): string {
  if (typeof v !== "string" || v.trim() === "" || v.length > max || HIDDEN.test(v)) return bad(`${what} is not a short plain text`);
  return v.replace(/\s+/g, " ").trim(); // one line per check: a newline in a check cannot start a line of its own
}

interface Check { id: string; how: string; text: string }
function checks(v: unknown, moduleId: string): Check[] {
  return list(v, LIMITS.checks, `${moduleId} checks`).map((c) => {
    const id = own(c, "id");
    if (typeof id !== "string" || !CHECK_ID_RE.test(id) || !id.startsWith(`${moduleId}-`)) return bad(`${moduleId} has a check id that is not its own`);
    const how = own(c, "how");
    if (typeof how !== "string" || !Object.prototype.hasOwnProperty.call(HOW, how)) return bad(`${id} has an unknown how`);
    return { id, how: HOW[how] as string, text: line(own(c, "check"), LIMITS.text, `${id} check`) };
  });
}

/** Reads the selection (M2.2/S5 `selection.md`, parsed by the caller): distinct selectable ids, each at lite or full. */
function readSelection(v: unknown): SelectionItem[] {
  if (!Array.isArray(v) || types.isProxy(v)) return bad("the selection is not a list");
  const len = own(v, "length");
  if (typeof len !== "number" || len > 21) return bad("the selection is too long");
  const seen = new Set<string>();
  const out: SelectionItem[] = [];
  for (let i = 0; i < len; i++) {
    const item = own(v, String(i));
    const module = own(item, "module");
    const level = own(item, "level");
    if (typeof module !== "string" || !SELECTABLE_RE.test(module)) return bad("the selection holds an id that is not a selectable module");
    if (level !== "lite" && level !== "full") return bad("a selected module has no lite or full level");
    if (seen.has(module)) return bad("a module is selected twice");
    seen.add(module);
    out.push({ module, level });
  }
  return out.sort((a, b) => (a.module < b.module ? -1 : 1));
}

/**
 * Decision 1: the rule pack. From the parsed catalogue (`build-standard.yaml`) and the project's selection it renders the
 * floor's checks and each selected module's checks at its level (lite: the lite checks; full: lite and full), one line
 * per check with its id. Unselected modules appear by id only, as advisory. Nothing else of the catalogue is included.
 */
export function buildRulePack(catalogue: unknown, selection: unknown): RulePack {
  try {
    const version = own(catalogue, "version");
    if (typeof version !== "string" || !VERSION_RE.test(version)) return bad("the catalogue has no version");
    const sel = readSelection(selection);
    const levels = new Map(sel.map((s) => [s.module, s.level] as const));
    const byId = new Map<string, unknown>();
    for (const m of list(own(catalogue, "modules"), LIMITS.modules, "the catalogue's modules")) {
      const id = own(m, "id");
      if (typeof id !== "string" || !MODULE_ID_RE.test(id)) return bad("the catalogue has a module id outside F1–F3, SM-01–SM-18, SM-C1–SM-C3");
      if (byId.has(id)) return bad("the catalogue holds a module twice");
      // Codex PR398-r1: the kind is fixed by the id, so a selectable module cannot pose as a flat opt-in list.
      const kind = own(m, "kind");
      const want = id.startsWith("F") ? "floor" : id.startsWith("SM-C") ? "opt_in" : "selectable";
      if (kind !== want) return bad(`${id} is not of kind ${want}`);
      byId.set(id, m);
    }
    const offChecks = new Set<string>();
    const rendered = new Set<string>();
    const lines: string[] = [`Build-standard rule pack (catalogue v${version}). Each line is one check: its id, how it is checked, and the rule.`];
    lines.push("", "Floor (always on, blocking):");
    for (const id of FLOOR_IDS) {
      const m = byId.get(id);
      if (m === undefined || own(m, "kind") !== "floor") return bad(`the catalogue has no floor module ${id}`);
      lines.push(`${id} ${line(own(m, "name"), LIMITS.name, `${id} name`)}`);
      for (const c of checks(own(m, "checks"), id)) lines.push(`- ${c.id} [${c.how}] ${c.text}`);
    }
    lines.push("", sel.length ? "Selected modules (blocking at the level shown):" : "Selected modules: none.");
    for (const { module, level } of sel) {
      const m = byId.get(module);
      const kind = m === undefined ? undefined : own(m, "kind");
      if (kind !== "selectable" && kind !== "opt_in") return bad(`the catalogue has no selectable module ${module}`);
      lines.push(`${module} ${line(own(m, "name"), LIMITS.name, `${module} name`)} (${level === "lite" ? "Lite" : "Full"})`);
      // An opt-in module (SM-C1–C3) has one check list and no levels; a selectable one has lite and full.
      const flat = kind === "opt_in" ? own(m, "checks") : undefined;
      const lite = checks(flat !== undefined ? flat : own(own(m, "lite"), "checks"), module);
      const all = level === "full" && flat === undefined ? [...lite, ...checks(own(own(m, "full"), "checks"), module)] : lite;
      for (const c of all) { rendered.add(c.id); lines.push(`- ${c.id} [${c.how}] ${c.text}`); }
      if (level === "lite" && flat === undefined) for (const c of checks(own(own(m, "full"), "checks"), module)) offChecks.add(c.id);
    }
    const unselected = [...byId.keys()].filter((id) => !FLOOR_IDS.includes(id) && !levels.has(id)).sort();
    lines.push("", `Not selected (advisory only, never blocking): ${unselected.length ? unselected.join(", ") : "none"}.`);
    const pack: RulePack = Object.freeze({ version, selected: Object.freeze(sel.map((s) => s.module)), text: lines.join("\n") });
    // Pre-review r4: a check the pack quotes is never off, even if a malformed catalogue also lists it at the other level.
    for (const id of rendered) offChecks.delete(id);
    PACKS.set(pack, Object.freeze({ modules: new Set(unselected), checks: offChecks }));
    return pack;
  } catch (e) {
    if (e instanceof ReviewError) throw e;
    return bad("the catalogue could not be read");
  }
}

/** True only for a pack `buildRulePack` returned (decision 3). */
export function isRulePack(v: unknown): v is RulePack {
  return typeof v === "object" && v !== null && PACKS.has(v);
}

const ID = String.raw`(?:F[1-3]|SM-(?:0[1-9]|1[0-8]|C[1-3]))(?:-[LF]?[0-9]{1,3})?`;
/**
 * Decision 4 (pre-review: an id quoted anywhere in the evidence, such as a code comment from the diff, must not move a
 * finding): only the citation the prompt asks for counts, the ids at the very start of the evidence, optionally in
 * brackets, joined by `,`, `/` or `and`, and ended by `:` or a dash. Anything else is no citation.
 */
const WHOLE = String.raw`${ID}(?![\w-])`;
const LEAD = new RegExp(String.raw`^\s*\[?\s*(${WHOLE}(?:\s*(?:,|/|\band\b)\s*${WHOLE})*)\s*(?:\]|[:–—-])`);
const ONE = new RegExp(ID, "g");
/**
 * Codex PR398-r1 (design note "Advisory only when known to be off", widened): every id-like token anywhere in a text,
 * in any case and of any length (`F2-1234`, `sm-02-l2`, `SM-99`), not only well-formed catalogue ids. A token is off only
 * when it is exactly a known-off id, so any other id-like token, malformed or unknown, keeps the finding blocking.
 */
const ID_EXACT = new RegExp(String.raw`(?<![\w-])${ID}(?![\w-])`, "g");
/**
 * Design note "Advisory text is plain ASCII with no id start" (PR398-r1 and two pre-reviews: glued ids, look-alike
 * letters, minus signs, zero-width characters and spaced ids each slipped past a pattern of separators). A finding can be
 * advisory only when its evidence is printable ASCII (any other character keeps it blocking, so no look-alike or hidden
 * character needs listing) and, after every exact known-off id is removed, nothing reads as the start of a floor or
 * build-standard id, known or not (unknown ids count as on): F then a digit, or SM then a digit or C, up to 3 separators and a digit, in any case, with up to 3 non-alphanumeric characters between
 * and no letter or digit before. Ordinary text (UTF-8, a short SHA, a hex colour) has none.
 */
const PLAIN = /^[\x20-\x7e\t\n\r]*$/;
const ID_START = /(?<![a-z0-9])(?:f[^a-z0-9]{0,3}\d|sm[^a-z0-9]{0,3}(?:c[^a-z0-9]{0,3})?\d)/i;
/** The full id shape glued after a letter (`seeF2-1`, `aSM-02-L2`), which `ID_START`'s left boundary lets pass. */
const GLUED = /f[1-3]-[lf]?\d|sm-(?:c-?)?\d/i;
const STRICT = new RegExp(String.raw`^${ID}$`);
/** The module or check ids a finding's evidence cites at its start (decision 4); [] when it cites none. */
export function citedIds(evidence: string): string[] {
  if (typeof evidence !== "string") return [];
  const m = LEAD.exec(evidence);
  return m ? [...new Set((m[1] as string).match(ONE) ?? [])] : [];
}
const moduleOf = (id: string): string => (/^(F[1-3]|SM-(?:0[1-9]|1[0-8]|C[1-3]))/.exec(id) as RegExpExecArray)[1] as string;
/** The modules a finding's evidence cites at its start: a check id cites its module (SM-02-L2 → SM-02). */
export function citedModules(evidence: string): string[] {
  return [...new Set(citedIds(evidence).map(moduleOf))].sort();
}

export interface GatedVerdict { effective: "PASS" | "CHANGES_REQUESTED"; blocking: Finding[]; advisory: Finding[] }

/**
 * Decision 4 (design note "Advisory only when known to be off"): the gate reads the pack the prompt was built with. A
 * cited id is off only when the catalogue says so: its module is a catalogue module that is neither the floor nor
 * selected, or it is a catalogue check of a selected module at a level that was not selected (SM-02-F1 with SM-02 at
 * Lite). Every other id is on: the floor and any id of it, a selected module and its checks, and any id the catalogue
 * does not have (a typo or an invented id never makes a finding advisory). A high or medium finding whose evidence starts
 * with at least one id, all off, is returned as low in `advisory`; every other finding stays in `blocking`. `effective` is
 * CHANGES_REQUESTED only while a blocking high or medium finding remains. The input verdict is never changed.
 * Third pre-review: advisory also needs every whole id anywhere in the evidence to be off (untrusted text can then only
 * keep a finding blocking), and the verdict must be for `head`. M3.4-c2 passes the pack and head the prompt was built with.
 */
export function gateFindings(verdict: Verdict, pack: RulePack, head: string): GatedVerdict {
  const known = typeof pack === "object" && pack !== null ? PACKS.get(pack) : undefined;
  if (known === undefined) return bad("pack was not made by buildRulePack");
  const off = (id: string): boolean => STRICT.test(id) && (known.modules.has(moduleOf(id)) || known.checks.has(id));
  let findings: Finding[];
  try {
    findings = parseVerdict(verdict, head).findings;
  } catch {
    return bad("verdict is not a valid verdict");
  }
  const blocking: Finding[] = [];
  const advisory: Finding[] = [];
  for (const f of findings) {
    const cited = citedIds(f.evidence);
    // Third pre-review: an on id anywhere in the evidence (`[SM-07-L1] [F2-1] ...`) keeps the finding blocking.
    const rest = f.evidence.replace(ID_EXACT, (id) => (off(id) ? " " : id));
    // Codex PR398-r1: only a high or medium finding moves; a low finding stays in `blocking` as it is.
    if (f.severity !== "low" && cited.length > 0 && cited.every(off) && PLAIN.test(f.evidence) && !ID_START.test(rest) && !GLUED.test(rest)) advisory.push({ ...f, severity: "low" });
    else blocking.push(f);
  }
  const effective = blocking.some((f) => f.severity !== "low") ? "CHANGES_REQUESTED" : "PASS";
  return { effective, blocking, advisory };
}
