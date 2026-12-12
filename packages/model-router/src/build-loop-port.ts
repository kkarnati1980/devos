import { pathToFileURL } from "node:url";

// M3.6-b1-ii-a: the one place this package reaches @devos/build-loop (M3.2). It is loaded at run time, with the
// shapes it uses written out below, so `tsc --noEmit` (`pnpm typecheck`) and the `typecheck` and `test` scripts need
// no build of the dependency first. The floor guard reads any change to those scripts as `test-script-changed`, so
// chaining a build into them cannot merge (docs/modules/M3.6.md, 12 Dec 2026 design note); the same choice as S4 and
// M2.4 (`@devos/isolation`, `@devos/provision`). `pnpm -r test` and the `build` script run build-loop first, because
// it is a declared dependency (topological order). A missing `dist` fails the import with a clear error, not silently.
// The shapes mirror M3.2's exports (packages/build-loop/src/index.ts); `test/lanes.test.mjs` runs them against the real package.

export interface PlanInput { modules: readonly { id: string; dependsOn: readonly string[] }[]; done?: readonly string[] }
export interface ScheduleOptions { lanes?: number; integrationOwner?: string }
export interface Schedule {
  readonly plan: { readonly order: readonly string[]; readonly deps: Readonly<Record<string, readonly string[]>>; readonly done: readonly string[] };
  readonly status: Readonly<Record<string, "pending" | "running" | "done" | "deadlocked" | "blocked" | "held" | "cancelling">>;
  readonly lanes: readonly (string | null)[];
  readonly integrationOwner: string;
}
export interface Assignment { readonly lane: number; readonly moduleId: string; readonly worktree: string; readonly branch: string }
export type TaskOutcome =
  | { kind: "done" }
  | { kind: "failed" }
  | { kind: "deadlocked"; cause: "technical" | "non_technical"; attempts: number; reason: string };
export type Action =
  | { type: "next_ready" }
  | { type: "label_deadlocked"; moduleId: string }
  | { type: "card"; moduleId: string; title: string; body: string; data: { reason: string; attempts: number } }
  | { type: "email"; moduleId: string; subject: string }
  | { type: "runner_resolution"; moduleId: string; attempts: number; reason: string }
  | { type: "cancel_run"; moduleId: string };

interface BuildLoopApi {
  createSchedule(input: PlanInput, options?: ScheduleOptions): Schedule;
  nextAssignments(input: Schedule): { schedule: Schedule; assignments: readonly Assignment[] };
  taskEnded(input: Schedule, moduleId: string, outcome: TaskOutcome): { schedule: Schedule; actions: readonly Action[] };
  hold(input: Schedule, moduleId: string): { schedule: Schedule; actions: readonly Action[] };
}

// DEVOS_BUILD_LOOP_ENTRY: the test helper (test/ensure-build-loop.mjs) points this at its own private build of build-loop, so the
// tests never share `dist` with another process. It is a path chosen by whoever starts the process (the same party that
// controls NODE_OPTIONS and the module graph), never request or provider input; unset, the package is loaded by name.
const ENTRY = process.env.DEVOS_BUILD_LOOP_ENTRY;
const SPECIFIER: string = ENTRY ? pathToFileURL(ENTRY).href : "@devos/build-loop"; // a variable, so the compiler does not resolve the package's `dist`
const api = (await import(SPECIFIER)) as BuildLoopApi;

export const createSchedule: BuildLoopApi["createSchedule"] = api.createSchedule;
export const nextAssignments: BuildLoopApi["nextAssignments"] = api.nextAssignments;
export const taskEnded: BuildLoopApi["taskEnded"] = api.taskEnded;
export const hold: BuildLoopApi["hold"] = api.hold;
