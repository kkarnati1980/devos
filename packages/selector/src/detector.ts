// S5-a (docs/modules/S5.md, rules 5–9): the mid-build detector. Regular expressions from the catalogue, no model call.
import { SelectorError } from "./errors.js";
import { SELECTABLE, checkSelection, safeFile, type Selection } from "./selection.js";

/** One file a PR adds or changes: its path at the PR head, and its added lines. Deleted files are left out by the caller. */
export interface ChangedFile { path: string; added: readonly string[] }
export interface Change { sha: string; files: readonly ChangedFile[] }
/** `dropped`: KK dropped this module, so the hit is reported to him and never added. */
export interface Hit { module: string; signal: string; file: string; sha: string; dropped: boolean }
export interface Signals { module: string; signals: { description: string; paths: RegExp[]; code: RegExp[] }[] }

export const BOUNDS = Object.freeze({ files: 20_000, chars: 5_000_000, window: 2_000, overlap: 200, patterns: 50, pattern: 300 });
// Rule 7: text that names packages without using them (lockfiles, and Markdown under each of its usual extensions).
// The manifest beside a lockfile names the direct ones.
const NO_CODE = /(^|\/)(pnpm-lock\.yaml|package-lock\.json|npm-shrinkwrap\.json|packages\.lock\.json|go\.sum|(yarn|poetry|uv|pdm|bun|deno|Cargo|Gemfile|composer|Pipfile|Podfile|pubspec|mix|flake)\.lock|bun\.lockb)$|\.(md|markdown|mdown|mkdn?|mdwn|mdtxt|mdtext)$/i;

/** Rule 6: the code signals of the parsed catalogue (`build-standard.yaml`). Every selectable module must be there. */
export function readSignals(catalogue: unknown): Signals[] {
  const bad = (m: string): never => { throw new SelectorError("bad_catalogue", m); };
  const modules = (catalogue as { modules?: unknown } | null | undefined)?.modules;
  if (!Array.isArray(modules) || modules.length > 40) return bad("the catalogue has no module list");
  const compile = (v: unknown, id: string): RegExp[] => {
    if (v === undefined) return [];
    if (!Array.isArray(v) || v.length > BOUNDS.patterns) return bad(`${id}'s patterns are not a list`);
    return v.map((p: unknown) => {
      if (typeof p !== "string" || p === "" || p.length > BOUNDS.pattern) return bad(`${id} has a pattern that is not a short string`);
      try { return new RegExp(p, "i"); } catch { return bad(`${id} has a pattern that does not compile`); }
    });
  };
  const out = new Map<string, Signals>();
  for (const m of modules as { id?: unknown; signals?: unknown }[]) {
    const id = m?.id;
    if (typeof id !== "string" || !SELECTABLE.includes(id)) continue;
    if (out.has(id)) return bad(`${id} is in the catalogue twice`);
    if (!Array.isArray(m.signals) || m.signals.length === 0) return bad(`${id} has no signals`);
    const read = (m.signals as { description?: unknown; paths?: unknown; code?: unknown }[]).map((s) => {
      if (typeof s?.description !== "string" || s.description === "") return bad(`${id} has a signal with no description`);
      return { description: s.description, paths: compile(s.paths, id), code: compile(s.code, id) };
    });
    // S1 and rule 6: SM-10's signal comes from the spec, so it has no pattern and is never auto-added; any other
    // module without a pattern would never be found. A catalogue that breaks either is refused, never half-used.
    const patterns = read.some((s) => s.paths.length + s.code.length > 0);
    if (id === "SM-10" && patterns) return bad("SM-10 comes from the spec: it has no code pattern");
    if (id !== "SM-10" && !patterns) return bad(`${id} has no pattern`);
    out.set(id, { module: id, signals: read });
  }
  return SELECTABLE.map((id) => out.get(id) ?? bad(`the catalogue has no module ${id}`));
}

/** Rule 8: a long line is read in overlapping windows, so its length neither hides a signal nor runs a pattern for long. */
function matches(re: RegExp, line: string): boolean {
  if (line.length <= BOUNDS.window) return re.test(line);
  for (let i = 0; i < line.length; i += BOUNDS.window - BOUNDS.overlap) if (re.test(line.slice(i, i + BOUNDS.window))) return true;
  return false;
}

/** Rules 5–8: the first hit of each unselected module in a PR's changes, in module order. */
export function detect(signals: readonly Signals[], selection: unknown, change: Change): Hit[] {
  const s = checkSelection(selection);
  if (typeof change?.sha !== "string" || !/^[0-9a-f]{40}$/.test(change.sha)) throw new SelectorError("bad_input", "the change has no 40-hex head sha");
  if (!Array.isArray(change.files)) throw new SelectorError("bad_input", "the change has no file list");
  if (change.files.length > BOUNDS.files) throw new SelectorError("too_large", `the change has more than ${BOUNDS.files} files`);
  let chars = 0;
  const files = (change.files as ChangedFile[]).map((f) => {
    if (typeof f?.path !== "string" || f.path === "" || !Array.isArray(f.added) || f.added.some((l) => typeof l !== "string")) throw new SelectorError("bad_input", "a changed file is not a path and its added lines");
    chars += f.path.length;
    for (const l of f.added) chars += l.length + 1; // a blank line is work too
    return f;
  });
  if (chars > BOUNDS.chars) throw new SelectorError("too_large", `the change adds more than ${BOUNDS.chars} characters`);
  const unselected = new Map(s.unselected.map((r) => [r.module, r.by] as const));
  const hits: Hit[] = [];
  for (const { module, signals: list } of signals) {
    const by = unselected.get(module);
    if (by === undefined) continue;
    const found = (): Hit | null => {
      for (const f of files) for (const g of list) {
        if (g.paths.some((re) => matches(re, f.path)) || (!NO_CODE.test(f.path) && g.code.some((re) => f.added.some((l) => matches(re, l)))))
          return { module, signal: g.description, file: safeFile(f.path), sha: change.sha, dropped: by === "kk" };
      }
      return null;
    };
    const hit = found();
    if (hit) hits.push(hit);
  }
  return hits;
}

/**
 * Rule 9: the selection with every hit added at Lite. Nothing is removed, lowered or raised; a module already selected,
 * and one KK dropped, stay as they are. Adding the same hits again changes nothing.
 */
export function autoAdd(selection: unknown, hits: readonly Hit[]): { selection: Selection; added: string[] } {
  const s = checkSelection(selection);
  const added: string[] = [];
  for (const h of hits) {
    const at = s.unselected.findIndex((r) => r.module === h.module && r.by === "spec");
    if (at < 0) continue;
    s.unselected.splice(at, 1);
    s.selected.push({ module: h.module, level: "lite", by: "auto", requirements: [], reason: "Added mid-build: the code shows a signal of this module." });
    s.autoAdded.push({ module: h.module, signal: h.signal, file: h.file, sha: h.sha });
    added.push(h.module);
  }
  return { selection: checkSelection(s), added };
}
