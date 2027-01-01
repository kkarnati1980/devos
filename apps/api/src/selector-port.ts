// S5-c2-b: the types of @devos/selector's model port (S5-c1), written out here for the reason given in `run-engine-port.ts`:
// the `typecheck` script may not change, so it cannot build that package first. Types only.
// `test/selector-port.test.mjs` compiles these shapes against the real package, so they cannot drift unseen.

/** The most one call of each kind can cost, in micro-dollars. */
export interface CallCosts { evaluate: number; challenge: number; respond: number }
export interface ModelCall { kind: keyof CallCosts; round: number; attempt: number; prompt: string }
/** `usd`: what the call cost, in micro-dollars; null when that is not known. */
export interface ModelAnswer { text: string; usd: number | null }
export type AskModel = (call: ModelCall) => Promise<ModelAnswer>;
/** M3.4's readers, which the driver takes from its caller (rule 20). */
export interface ReviewReader {
  readJsonText(text: string, bounds: { length: number; depth: number; containers: number; separators: number }): unknown;
  parseChallenge(raw: unknown, head: string, requirements: readonly string[]): { items: readonly { module: string; verdict: "agree" | "add" | "drop" | "raise_level" | "lower_level"; reason: string; requirement_ids: string[] }[] };
  maxRequirements: number;
  isRefusal(e: unknown): boolean;
}

/** S5-a's selection, the parts KK's notice tells (S5-c2-c3). */
export interface SelectedRow { module: string; level: "lite" | "full"; by: "spec" | "kk" | "auto"; requirements: string[]; reason: string }
export interface UnselectedRow { module: string; by: "spec" | "kk"; reason: string }

/** S5-c1's result, the parts the job reads. */
export type SelectionOutcome =
  | { status: "selected"; selection: { selected: SelectedRow[]; unselected: UnselectedRow[] }; file: string }
  | { status: "no_selection"; reason: "budget" | "refused" };

/** KK's word on one module (S5-c3-a). */
export type KkInstruction = { module: string; do: "add"; level: "lite" | "full"; reason: string } | { module: string; do: "drop"; reason: string };
/**
 * The driver's input. A first selection is `intake` with no `previous`; a run that KK's override starts (rule 27) reads the
 * selection in force as `previous` (what `parseSelection` gave; nothing here looks into it) and is `override`. His words
 * are `kk` in both: a request after a first run that ended without a selection is still an intake.
 */
export interface SelectionInput {
  requirements: string; index: string; catalogue: string; head: string; requirementIds: readonly string[];
  previous: any; mode: "intake" | "override"; kk: readonly KkInstruction[]; cap: number; costs: CallCosts;
}
/** The parts of the package the job's wiring loads at run time. */
export interface SelectorModule {
  DEFAULT_CAP: number;
  select(input: SelectionInput, ask: AskModel, review: ReviewReader): Promise<SelectionOutcome>;
  /** Rule 1's one text of a selection; throws on one that fails rules 2 and 3. */
  renderSelection(raw: unknown): string;
  /** S5-a's reader of a committed `selection.md`. */
  parseSelection(text: string): unknown;
  /** Rule 18: free text as one line the file accepts; "" when nothing visible is left. */
  oneLine(text: string): string;
}

/** S5-a's detector: one pull request's head and added lines, and what was found in them. */
export interface PrChange { sha: string; files: readonly { path: string; added: readonly string[] }[] }
export interface SignalHit { module: string; signal: string; file: string; sha: string; dropped: boolean }
/** The parts of the package the PR hook uses. `selection` and `signals` are the package's own values, handed back as they are. */
export interface DetectorModule {
  detect(signals: any, selection: any, change: PrChange): SignalHit[];
  autoAdd(selection: any, hits: readonly SignalHit[]): { selection: any; added: string[] };
  renderSelection(selection: any): string;
}
