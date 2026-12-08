// S9 (docs/modules/S9.md): the Codex review rule pack. The reviewer receives the floor (F1–F3) and the project's selected
// build-standard modules only, each with its checks at the selected level; findings cite module or check ids; a finding
// that cites only unselected modules is advisory and never blocking (rules.md Review guidelines; ADR-0010).
import { types } from "node:util";
import { ReviewError } from "./errors.js";
import { parseVerdict, type Finding, type Verdict } from "./verdict.js";
import { hasInvisible } from "./invisible.js";

export type Level = "lite" | "full";
export interface SelectionItem { module: string; level: Level }
/** A pack made only by `buildRulePack` (decision 3): the prompt accepts no other object, so pack and selection always agree. */
export interface RulePack { readonly version: string; readonly selected: readonly string[]; readonly text: string }

const FLOOR_IDS: readonly string[] = Object.freeze(["F1", "F2", "F3"]);
const ALL_MODULE_IDS: readonly string[] = Object.freeze([
  ...FLOOR_IDS,
  ...Array.from({ length: 18 }, (_, i) => `SM-${String(i + 1).padStart(2, "0")}`),
  "SM-C1", "SM-C2", "SM-C3",
]);
const MODULE_ID_RE = /^(F[1-3]|SM-(0[1-9]|1[0-8]|C[1-3]))$/;
const SELECTABLE_RE = /^SM-(0[1-9]|1[0-8]|C[1-3])$/;
const CHECK_ID_RE = /^(F[1-3]|SM-(0[1-9]|1[0-8]|C[1-3]))-(L|F)?(0|[1-9][0-9]{0,8})$/; // S1 schema `[0-9]+` (Codex PR398-r3), bounded; no leading zero, so `F1-01` cannot pose as `F1-1`
const VERSION_RE = /^\d{1,9}\.\d{1,9}\.\d{1,9}$/; // S1 schema `\d+.\d+.\d+`, bounded
const HOW: Readonly<Record<string, string>> = Object.freeze({ auto: "auto", review: "review", both: "auto + review" });
/** Bounds (ADR-0011): the real catalogue has 24 modules, 2–6 checks each, and check texts under 400 characters. */
const LIMITS = Object.freeze({ modules: 40, checks: 20, text: 1000, name: 200 });
/**
 * Each genuine pack and what is known to be off for it (decisions 3 and 4; the off sets are read by S9-c2's gate): the catalogue's modules that are neither the
 * floor nor selected, and the catalogue's checks of a selected module at a level that was not selected.
 */
interface Off { readonly modules: ReadonlySet<string>; readonly checks: ReadonlySet<string> }
const PACKS = new WeakMap<object, Off>();

const bad = (m: string): never => { throw new ReviewError("bad_input", m); };

/**
 * Design note "Plain data only" (Codex PR402-r1/r2: a record with a prototype carrying `lite`, then an array posing as a
 * record, passed the own-property shape checks). Every object read from the catalogue or the selection must be plain
 * parsed data of the one kind its position needs, never a Proxy: a record is a non-array object whose prototype is
 * Object.prototype or null; a list is an array whose prototype is Array.prototype. A list is never accepted where a
 * record is needed, nor the other way round, and no inherited property can stand in for, or hide from, a shape check.
 */
/**
 * Design note "Every own property is plain data" (Codex PR402-r4: a selection item with an extra own getter passed,
 * because only the fields read were checked). A record or list is accepted only when every own property, read or not,
 * is a string-keyed data property: no accessor and no symbol key anywhere. A record holds at most 32 own properties and
 * a list exactly its indices and `length` (no holes, no named extras). The check runs on every read, so nothing verified
 * earlier can change unseen. Listing an object's own keys is one pass over keys already in memory (JavaScript has no
 * bounded way to list them); the count limit applies before any key is examined.
 */
const MAX_RECORD_KEYS = 32;
function allData(o: object, keys: (string | symbol)[]): boolean {
  for (const k of keys) {
    if (typeof k !== "string") return false;
    const d = Object.getOwnPropertyDescriptor(o, k);
    if (d === undefined || !("value" in d)) return false;
  }
  return true;
}
function isRecord(o: unknown): o is object {
  if (typeof o !== "object" || o === null || types.isProxy(o) || Array.isArray(o) || types.isArgumentsObject(o)) return false;
  const proto = Object.getPrototypeOf(o);
  if (proto !== Object.prototype && proto !== null) return false;
  const keys = Reflect.ownKeys(o);
  return keys.length <= MAX_RECORD_KEYS && allData(o, keys);
}
/** A list of at most `max` items whose own properties are exactly its indices and `length`, all plain data. */
function plainList(v: unknown, max: number): v is unknown[] {
  if (!isList(v)) return false;
  const len = slot(v, "length");
  if (typeof len !== "number" || len > max) return false;
  const keys = Reflect.ownKeys(v);
  if (keys.length !== len + 1 || !allData(v, keys)) return false;
  // Exactly the indices 0..len-1 and `length`: no hole can be padded out by a named extra.
  for (let i = 0; i < len; i++) if (!Object.prototype.hasOwnProperty.call(v, String(i))) return false;
  return true;
}
function isList(o: unknown): o is unknown[] {
  return Array.isArray(o) && !types.isProxy(o) && Object.getPrototypeOf(o) === Array.prototype;
}
/** Reads one own data property; an accessor is refused, never called (M3.3 "one read per input value"). */
function slot(o: object, k: string): unknown {
  const d = Object.getOwnPropertyDescriptor(o, k);
  if (d === undefined) return undefined;
  if (!("value" in d)) return bad("the catalogue has an accessor property");
  return d.value as unknown;
}
/** Reads one own data property of a record. */
function own(o: unknown, k: string): unknown {
  if (!isRecord(o)) return bad("the catalogue holds something that is not a plain record");
  return slot(o, k);
}
/** True when record `o` has its own property `k`, whatever its value (Codex PR398-r3: `checks: undefined` is still a property). */
function has(o: unknown, k: string): boolean {
  if (!isRecord(o)) return bad("the catalogue holds something that is not a plain record");
  return Object.prototype.hasOwnProperty.call(o, k);
}
function list(v: unknown, max: number, what: string): unknown[] {
  if (!isList(v)) return bad(`${what} is not a plain list`);
  const len = slot(v, "length");
  if (typeof len !== "number" || len < 1 || len > max) return bad(`${what} is empty or too long`);
  if (!plainList(v, max)) return bad(`${what} holds a hole, an accessor or a property that is not an item`);
  const out: unknown[] = [];
  for (let i = 0; i < len; i++) out.push(slot(v, String(i)));
  return out;
}
/**
 * Design note "Every string is bounded before any use" (Codex PR400-r2/r3: a long string reached `trim`, then a property
 * lookup, before its bound). Every string read from the catalogue or the selection goes through `short` (or `line` for
 * text), which checks type and length first; only a short string ever reaches a regex, a lookup or a comparison.
 */
const ID_MAX = 24;
function short(v: unknown, max = ID_MAX): string | undefined {
  return typeof v === "string" && v.length <= max ? v : undefined;
}
function line(v: unknown, max: number, what: string): string {
  if (typeof v !== "string" || v.length > max || v.trim() === "" || hasInvisible(v)) return bad(`${what} is not a short plain text`);
  return v.replace(/\s+/g, " ").trim(); // one line per check: a newline in a check cannot start a line of its own
}

interface Check { id: string; how: string; text: string }
/** Each list's check ids have one fixed shape: a flat list `<module>-<n>`, a lite list `<module>-L<n>`, a full list `<module>-F<n>`. */
function checks(v: unknown, moduleId: string, mark: "" | "L" | "F", seen: Set<string>): Check[] {
  return list(v, LIMITS.checks, `${moduleId} checks`).map((c) => {
    const id = short(own(c, "id"));
    if (id === undefined || !CHECK_ID_RE.test(id) || !new RegExp(`^${moduleId}-${mark}(0|[1-9][0-9]{0,8})$`).test(id)) return bad(`${moduleId} has a check id that is not of its own list`);
    if (seen.has(id)) return bad(`the catalogue holds check ${id} twice`);
    seen.add(id);
    const how = short(own(c, "how"));
    if (how === undefined || !Object.prototype.hasOwnProperty.call(HOW, how)) return bad(`${id} has an unknown how`);
    return { id, how: HOW[how] as string, text: line(own(c, "check"), LIMITS.text, `${id} check`) };
  });
}

/** One catalogue module, read and checked in full (design note "Every module is read in full"). */
interface Module { id: string; kind: "floor" | "opt_in" | "selectable"; name: string; lite: Check[]; full: Check[] }
/**
 * Design note "Every module is read in full" (Codex PR398-r1/r2: a module of the wrong shape slipped through when it was
 * read only if selected, or through a fallback between shapes). Every catalogue module is read completely whatever the
 * selection, and its kind (fixed by its id) fixes its one allowed shape: a floor or opt-in module has a flat `checks` list
 * and no `lite` or `full`; a selectable module has `lite.checks` and `full.checks` and no flat `checks`. No fallback exists.
 */
function readModule(m: unknown, seen: Set<string>): Module {
  const id = short(own(m, "id"));
  if (id === undefined || !MODULE_ID_RE.test(id)) return bad("the catalogue has a module id outside F1–F3, SM-01–SM-18, SM-C1–SM-C3");
  const want = id.startsWith("F") ? "floor" : id.startsWith("SM-C") ? "opt_in" : "selectable";
  if (short(own(m, "kind")) !== want) return bad(`${id} is not of kind ${want}`);
  const name = line(own(m, "name"), LIMITS.name, `${id} name`);
  if (want === "selectable") {
    if (has(m, "checks")) return bad(`${id} is selectable and has a flat check list`);
    return { id, kind: want, name, lite: checks(own(own(m, "lite"), "checks"), id, "L", seen), full: checks(own(own(m, "full"), "checks"), id, "F", seen) };
  }
  if (has(m, "lite") || has(m, "full")) return bad(`${id} is ${want} and has lite or full levels`);
  return { id, kind: want, name, lite: checks(own(m, "checks"), id, "", seen), full: [] };
}

/** Reads the selection (M2.2/S5 `selection.md`, parsed by the caller): distinct selectable ids, each at lite or full. */
function readSelection(v: unknown): SelectionItem[] {
  if (!isList(v)) return bad("the selection is not a plain list");
  const len = slot(v, "length");
  if (typeof len !== "number" || len > 21) return bad("the selection is too long");
  if (!plainList(v, 21)) return bad("the selection holds a hole, an accessor or a property that is not an item");
  const seen = new Set<string>();
  const out: SelectionItem[] = [];
  for (let i = 0; i < len; i++) {
    const item = slot(v, String(i));
    if (!isRecord(item)) return bad("a selection item is not a plain record");
    const module = short(own(item, "module"));
    const level = short(own(item, "level"));
    if (module === undefined || !SELECTABLE_RE.test(module)) return bad("the selection holds an id that is not a selectable module");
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
    const version = short(own(catalogue, "version"), 32);
    if (version === undefined || !VERSION_RE.test(version)) return bad("the catalogue has no version");
    const sel = readSelection(selection);
    const levels = new Map(sel.map((s) => [s.module, s.level] as const));
    const byId = new Map<string, Module>();
    const seenChecks = new Set<string>();
    for (const raw of list(own(catalogue, "modules"), LIMITS.modules, "the catalogue's modules")) {
      const m = readModule(raw, seenChecks);
      if (byId.has(m.id)) return bad("the catalogue holds a module twice");
      byId.set(m.id, m);
    }
    // Codex PR400-r1: the catalogue holds every module id (F1–F3, SM-01–SM-18, SM-C1–SM-C3), so its validity never depends on
    // the selection and no module silently drops out of the advisory list.
    if (byId.size !== ALL_MODULE_IDS.length || ALL_MODULE_IDS.some((id) => !byId.has(id))) return bad("the catalogue does not hold every module F1–F3, SM-01–SM-18, SM-C1–SM-C3");
    const offChecks = new Set<string>();
    const lines: string[] = [`Build-standard rule pack (catalogue v${version}). Each line is one check: its id, how it is checked, and the rule.`];
    lines.push("", "Floor (always on, blocking):");
    for (const id of FLOOR_IDS) {
      const m = byId.get(id);
      if (m === undefined) return bad(`the catalogue has no floor module ${id}`);
      lines.push(`${id} ${m.name}`);
      for (const c of m.lite) lines.push(`- ${c.id} [${c.how}] ${c.text}`);
    }
    lines.push("", sel.length ? "Selected modules (blocking at the level shown):" : "Selected modules: none.");
    for (const { module, level } of sel) {
      const m = byId.get(module);
      if (m === undefined) return bad(`the catalogue has no selectable module ${module}`);
      lines.push(`${module} ${m.name} (${level === "lite" ? "Lite" : "Full"})`);
      // An opt-in module (SM-C1–C3) has one check list and no levels; a selectable one has lite and full.
      for (const c of level === "full" ? [...m.lite, ...m.full] : m.lite) lines.push(`- ${c.id} [${c.how}] ${c.text}`);
      if (level === "lite") for (const c of m.full) offChecks.add(c.id);
    }
    const unselected = [...byId.keys()].filter((id) => !FLOOR_IDS.includes(id) && !levels.has(id)).sort();
    lines.push("", `Not selected (advisory only, never blocking): ${unselected.length ? unselected.join(", ") : "none"}.`);
    const pack: RulePack = Object.freeze({ version, selected: Object.freeze(sel.map((s) => s.module)), text: lines.join("\n") });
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

const ID = String.raw`(?:F[1-3]|SM-(?:0[1-9]|1[0-8]|C[1-3]))(?:-[LF]?(?:0|[1-9][0-9]{0,8}))?`;
const LIST = String.raw`${ID}(?:, ?${ID})*`;
/**
 * Design note "One citation form, nothing id-like after it" (decision 4; Codex PR398-r1/r2: each looser pattern, with
 * optional or unmatched brackets, `and`, `/` or a dash, or ids guessed from later text, let a malformed citation through).
 * A citation is exactly the form the prompt asks for, at the very start of the evidence: ids joined by a comma, ended by a
 * colon, either bare (`SM-07-L1, SM-03-L2: ...`) or in one matched pair of brackets (`[SM-07-L1, SM-03-L2]: ...`). Any
 * other shape is no citation, so the finding stays blocking.
 */
const LEAD = new RegExp(String.raw`^(?:\[(${LIST})\]|(${LIST})):`); // offset 0, no leading space or newline (Codex PR398-r3)
const ONE = new RegExp(ID, "g");
/**
 * After the citation, the evidence must be printable ASCII (no look-alike or hidden character needs listing) and nothing in
 * it may read as an id, known, off or unknown: F then a digit, or SM then a digit or C and a digit, in any case, with up to
 * 3 non-alphanumeric characters between and no letter or digit before (`F 2`, `sm.02`); or, glued after any text, SM, up
 * to 3 separators that are not whitespace and a digit, or F, digits, a separator and a digit (`seeF4-1`, `aSM-02-L2`). Ordinary text (UTF-8, a short SHA, a hex colour,
 * `buf1`) has none. Untrusted text can therefore only keep a finding blocking.
 */
const PLAIN = /^[\x20-\x7e]*$/; // printable ASCII only: a tab or line break keeps a finding blocking (Codex PR405-r1)
const ID_START = /(?<![a-z0-9])(?:f[^a-z0-9]{0,3}\d+(?![a-z0-9])|sm[^a-z0-9]{0,3}(?:c[^a-z0-9]{0,3})?\d)/i;
// Glued forms: F, up to 3 separators that are not whitespace, digits, a separator and a digit (`seeF4-1`, `seef-2-1`, Codex PR405-r2;
// `of 2-3` and `of 1.5` stay prose because a space follows the f);
// SM with up to 3 separators that are not whitespace before a digit (`seeSM02`, `seeSM_02`; `mechanism 2` stays prose, Codex PR398-r3).
const GLUED = /f[^a-z0-9\s]{0,3}\d+[^a-z0-9]{1,3}[lf]?\d|sm[^a-z0-9\s]{0,3}(?:c[^a-z0-9\s]{0,3})?\d/i;
/**
 * A bare floor id glued after any letter: a capital F with up to 3 separators that are not whitespace (`seeF2`, `SSRF-2`,
 * `XF2`), or a lower-case f with 1 to 3 such separators (`seef-2`); pre-review of the PR405 replacement. A lower-case f glued
 * straight onto the digit (`buf1`, `seef2`) stays prose (residual), and `UTF-16` stays prose because a digit follows.
 */
const GLUED_FLOOR = /(?<=[A-Za-z])(?:F[^a-zA-Z0-9\s]{0,3}|f[^a-zA-Z0-9\s]{1,3})[1-3](?![0-9A-Za-z])/;
/**
 * Design note "The colour exemption is decided on the original text" (Codex PR405-r1 to r3: blanking colours before the id
 * checks let each allowed separator hide an id behind a colour, `#F12-3`, `#F12 -3`, `#F12#3`). Nothing is ever blanked. The
 * id checks run on the unmodified text, at every start position, and an id-like match is excused only when it lies wholly
 * inside a hex colour token (`#` and 3, 4, 6 or 8 hex digits, nothing alphanumeric directly after) and no digit follows that
 * token within 3 characters of any kind, spaces and `#` included. So `#F2A900` and `#F00` stay prose, while a colour
 * followed closely by a digit (`#F00 2px`, `#f00/#0f0`) keeps the finding blocking: blocking is the safe side.
 */
const COLOUR = /#(?:[0-9a-f]{8}|[0-9a-f]{6}|[0-9a-f]{3,4})(?![0-9a-z])/gi;
const sticky = (r: RegExp): RegExp => new RegExp(r.source, `${r.flags.replace(/[gy]/g, "")}y`);
const ID_CHECKS: readonly RegExp[] = Object.freeze([ID_START, GLUED, GLUED_FLOOR].map(sticky));
/** The spans of the colour tokens that may excuse a match: no digit within 3 characters after the token. */
function colourSpans(t: string): [number, number][] {
  const spans: [number, number][] = [];
  for (const m of t.matchAll(COLOUR)) {
    const end = m.index + m[0].length;
    if (!/\d/.test(t.slice(end, end + 3))) spans.push([m.index, end]);
  }
  return spans;
}
/** True when a text holds anything that reads as an id (see above). Evidence and consequence are bounded by M3.4's caps. */
const idLike = (t: string): boolean => {
  if (!PLAIN.test(t)) return true;
  const spans = colourSpans(t);
  for (const r of ID_CHECKS) {
    for (let i = 0; i < t.length; i++) {
      r.lastIndex = i;
      const m = r.exec(t);
      if (m === null) continue;
      const end = i + m[0].length;
      if (!spans.some(([s, e]) => i > s && end <= e)) return true;
    }
  }
  return false;
};
const STRICT = new RegExp(String.raw`^${ID}$`);
/** The module or check ids a finding's evidence cites at its start (decision 4); [] when it cites none. */
export function citedIds(evidence: string): string[] {
  if (typeof evidence !== "string") return [];
  const m = LEAD.exec(evidence);
  return m ? [...new Set(((m[1] ?? m[2]) as string).match(ONE) ?? [])] : [];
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
 * with a citation of at least one id, all off, is returned as low in `advisory`; every other finding stays in `blocking`. `effective` is
 * CHANGES_REQUESTED only while a blocking high or medium finding remains. The input verdict is never changed.
 * Design note "One citation form, nothing id-like after it": the citation must have the one form the prompt asks for and
 * nothing after it may read as an id. The verdict must be for `head`; M3.4-c2 passes the pack and head the prompt was built with.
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
    const lead = LEAD.exec(f.evidence);
    const cited = citedIds(f.evidence);
    const rest = lead ? f.evidence.slice(lead[0].length) : f.evidence;
    // Codex PR398-r1: only a high or medium finding moves; a low finding stays in `blocking` as it is.
    // Pre-review: the consequence is read the same way, so a floor id written there also keeps the finding blocking.
    if (f.severity !== "low" && cited.length > 0 && cited.every(off) && PLAIN.test(f.evidence) && !idLike(rest) && !idLike(f.consequence)) advisory.push({ ...f, severity: "low" });
    else blocking.push(f);
  }
  const effective = blocking.some((f) => f.severity !== "low") ? "CHANGES_REQUESTED" : "PASS";
  return { effective, blocking, advisory };
}
