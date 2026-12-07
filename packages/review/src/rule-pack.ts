// S9 (docs/modules/S9.md): the Codex review rule pack. The reviewer receives the floor (F1–F3) and the project's selected
// build-standard modules only, each with its checks at the selected level; findings cite module or check ids; a finding
// that cites only unselected modules is advisory and never blocking (rules.md Review guidelines; ADR-0010).
import { types } from "node:util";
import { ReviewError } from "./errors.js";
import type { Finding, Verdict } from "./verdict.js";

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
/** Any control character but tab, LF and CR, any Unicode format character, and U+2028/U+2029 (the M3.4 prompt rule). */
const HIDDEN = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u2028\u2029\p{Cf}]/u;
/** Bounds (ADR-0011): the real catalogue has 24 modules, 2–6 checks each, and check texts under 400 characters. */
const LIMITS = Object.freeze({ modules: 40, checks: 20, text: 1000, name: 200 });
const PACKS = new WeakSet<object>();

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
      byId.set(id, m);
    }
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
      for (const c of all) lines.push(`- ${c.id} [${c.how}] ${c.text}`);
    }
    const unselected = [...byId.keys()].filter((id) => !FLOOR_IDS.includes(id) && !levels.has(id)).sort();
    lines.push("", `Not selected (advisory only, never blocking): ${unselected.length ? unselected.join(", ") : "none"}.`);
    const pack: RulePack = Object.freeze({ version, selected: Object.freeze(sel.map((s) => s.module)), text: lines.join("\n") });
    PACKS.add(pack);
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

/**
 * Module and check ids cited in a text. A check id cites its module (SM-02-L2 cites SM-02). The look-behind keeps the
 * `F1` inside `SM-02-F1` from reading as a floor citation (decision 4).
 */
const CITE = /(?<![\w-])(F[1-3]|SM-(?:0[1-9]|1[0-8]|C[1-3]))(?:-[LF]?[0-9]{1,3})?(?![\w-])/g;
export function citedModules(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(CITE)) out.add(m[1] as string);
  return [...out].sort();
}

export interface GatedVerdict { effective: "PASS" | "CHANGES_REQUESTED"; blocking: Finding[]; advisory: Finding[] }

/**
 * Decision 4: a high or medium finding whose evidence cites at least one build-standard module and only modules that are
 * neither the floor nor selected is advisory: it is returned as low in `advisory` and never blocks. A finding that cites
 * no module (a contract or correctness finding), the floor or a selected module stays as it is. `effective` is
 * CHANGES_REQUESTED only while a blocking high or medium finding remains. The stored verdict is never changed.
 */
export function gateFindings(verdict: Verdict, selected: readonly string[]): GatedVerdict {
  if (!Array.isArray(selected) || !selected.every((m) => typeof m === "string" && SELECTABLE_RE.test(m))) return bad("selected holds an id that is not a selectable module");
  const on = new Set<string>([...FLOOR_IDS, ...selected]);
  const blocking: Finding[] = [];
  const advisory: Finding[] = [];
  for (const f of verdict.findings) {
    const cited = citedModules(f.evidence);
    const offOnly = cited.length > 0 && cited.every((m) => !on.has(m));
    if (offOnly) advisory.push({ ...f, severity: "low" });
    else blocking.push({ ...f });
  }
  const effective = blocking.some((f) => f.severity !== "low") ? "CHANGES_REQUESTED" : "PASS";
  return { effective, blocking, advisory };
}
