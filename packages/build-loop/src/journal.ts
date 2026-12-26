import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

// M3.2-c design note, 27 Dec 2026 (docs/modules/M3.2.md): the only writer, reader and remover of the host's creation and
// removal marks. A mark says "nothing at this checkout's path is anyone's work": it is what allows a forced delete. So every
// creation and removal goes through `during`, in one fixed order, and every recovery through `settle`. Internal.

export type MarkKind = "creating" | "removing";
const KINDS: readonly MarkKind[] = ["creating", "removing"];

export interface JournalStep<T> {
  /** Proves the step may start. Runs before the mark exists, so a refusal here leaves no mark. */
  readonly prove: () => Promise<void>;
  readonly act: () => Promise<unknown>;
  /** Proves the step is complete. The mark is dropped only after it. */
  readonly confirm: () => Promise<T>;
  /** After a failure: true only when everything is still as it was before `act`. */
  readonly untouched: () => Promise<boolean>;
}

export interface Journal {
  /** prove, mark, act, confirm, drop every mark of the checkout (its state is known again). The step's own error is always the one thrown. */
  during<T>(kind: MarkKind, worktree: string, step: JournalStep<T>): Promise<T>;
  /** Finishes a step that was cut short: when a mark exists, `clear` removes the checkout and only then the mark goes. */
  settle(worktree: string, clear: () => Promise<void>): Promise<void>;
  pending(worktree: string): Promise<boolean>;
}

export function createJournal(host: {
  readonly markPath: (kind: MarkKind, worktree: string) => Promise<string>;
  readonly exists: (path: string) => Promise<boolean>;
  /** True for a command that was killed: what it left cannot be judged, because a child of it may still be writing. */
  readonly wasCutShort: (error: unknown) => boolean;
}): Journal {
  const drop = (mark: string): Promise<void> => rm(mark, { force: true });

  const marksOf = async (worktree: string): Promise<string[]> => {
    const marks: string[] = [];
    for (const kind of KINDS) {
      const mark = await host.markPath(kind, worktree);
      if (await host.exists(mark)) marks.push(mark);
    }
    return marks;
  };

  return Object.freeze({
    during: async <T>(kind: MarkKind, worktree: string, step: JournalStep<T>): Promise<T> => {
      await step.prove();
      const mark = await host.markPath(kind, worktree);
      let result: T;
      try {
        await mkdir(dirname(mark), { recursive: true });
        await writeFile(mark, `${kind}\n`);
        await step.act();
        result = await step.confirm();
      } catch (error) {
        // Kept whenever it is not certain that nothing changed: a mark too many is settled, a mark too few loses the recovery.
        if (!host.wasCutShort(error) && (await step.untouched().catch(() => false))) await drop(mark).catch(() => undefined);
        throw error;
      }
      for (const left of await marksOf(worktree)) await drop(left);
      return result;
    },
    settle: async (worktree: string, clear: () => Promise<void>): Promise<void> => {
      const marks = await marksOf(worktree);
      if (marks.length === 0) return;
      await clear();
      for (const mark of marks) await drop(mark);
    },
    pending: async (worktree: string): Promise<boolean> => (await marksOf(worktree)).length > 0,
  });
}
