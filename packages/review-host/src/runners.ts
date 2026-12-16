// M3.4-c3-b-3b (docs/modules/M3.4.md, design note "The service is put together in one place and starts only whole"): the
// three runners behind the socket. Each opens the asked commit (a challenge: an empty directory), asks its model once and removes it.
import type { ReviewRunners } from "@devos/review";
import { challengeCodex, runCodex, type CodexOptions } from "./codex.js";
import { openCommit, openEmpty, type CommitOptions, type CommitRequest, type ReviewedCommit } from "./commit.js";
import { reviewPrompt, type HouseRules } from "./input.js";
import { orStop } from "./keys.js";
import { askOpus, tieBreakPrompt, type OpusOptions } from "./opus.js";

export interface RunnerOptions {
  commit: CommitOptions;
  rules: HouseRules;
  codex: CodexOptions;
  opus: OpusOptions;
  /** A commit's directory could not be removed; the sweep at the next start tries again. */
  onLeft?: () => void;
  /** Tests only. */
  open?: typeof openCommit;
}

export function createRunners(o: RunnerOptions): ReviewRunners {
  const removing = new Set<Promise<void>>();
  /**
   * The answer never waits for the removal: it was paid for, and a slow disk could push it past the run's time. The next
   * commit waits instead, so what is on the disk stays bounded by the commits in use.
   */
  const within = async <C extends { remove(): Promise<void> }, T>(open: () => Promise<C>, signal: AbortSignal, ask: (c: C) => Promise<T>): Promise<T> => {
    await orStop(Promise.all(removing), signal);
    const c = await open();
    try { return await ask(c); } finally {
      const gone: Promise<void> = c.remove().catch(() => o.onLeft?.()).finally(() => { removing.delete(gone); });
      removing.add(gone);
    }
  };
  const withCommit = <T>(req: CommitRequest, signal: AbortSignal, ask: (c: ReviewedCommit) => Promise<T>): Promise<T> => within(() => (o.open ?? openCommit)(o.commit, req, signal), signal, ask);
  return {
    review: (req, run) => withCommit(req, run.signal, (c) => runCodex(o.codex, c, reviewPrompt(o.rules, c, req.settled).prompt, run)),
    tieBreak: (req, run) => withCommit(req, run.signal, async (c) => ({ ...(await askOpus(o.opus, tieBreakPrompt(req, c, o.rules.guidelines), run)), head: c.head })),
    challenge: (req, run) => within(() => openEmpty(o.commit.root), run.signal, (c) => challengeCodex(o.codex, c.dir, req.prompt, run)),
  };
}
