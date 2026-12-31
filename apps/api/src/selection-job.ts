// S5-c2-c3-b (docs/modules/S5.md, rule 24): the first selection of each project, over injected ports. The journal (behind
// `due`, `commit` and `fail`) says what is finished; what is kept here only saves a paid answer until it is committed.
import type { NoticeInput } from "./notify.js";
import { ProvisionSkip } from "./provision-sweep.js";
import { noSelectionNotice, selectedNotice, waitingNotice } from "./selection-notice.js";
import type { SelectionOutcome } from "./selector-port.js";

export interface SelectionProject { id: string; slug: string; name: string }

export interface SelectionJobDeps<P extends SelectionProject = SelectionProject> {
  /** Rule 24's due projects, oldest first. One with a journal row, or with a selection run still open, is not due. */
  due(): Promise<P[]>;
  /** One run of the loop, with what is left of the project's cap. Reads the stage first, as the list can be many minutes old: `ProvisionSkip` when the project was archived. Rejects when a call failed. */
  select(p: P): Promise<SelectionOutcome>;
  /** Commits `selection.md` under the project's lock and journals it; when it rejects it has left no journal row. `ProvisionSkip` when the project was archived meanwhile. */
  commit(p: P, file: string): Promise<void>;
  /** Journals that the run ended without a selection, so it is not started again by itself. */
  fail(p: P, reason: "budget" | "refused"): Promise<void>;
  /** The journal row's status, or null when there is none. Rejects when it cannot be read. */
  ended(p: P): Promise<string | null>;
  notify(n: NoticeInput): Promise<unknown>;
  names: ReadonlyMap<string, string>;
  log(e: { level: "info" | "warn"; msg: string; projectId?: string }): void;
  now?: () => number;
}

export const SELECTION_TICK_MS = 60_000;
export const RETRY_FIRST_MS = 5 * 60_000;
export const RETRY_MAX_MS = 60 * 60_000;
export const TELL_AFTER = 5;

export class SelectionJob<P extends SelectionProject = SelectionProject> {
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;
  private stopped = false;
  private readonly waits = new Map<string, { failures: number; until: number }>();
  /** Paid for, and not journalled yet. */
  private readonly results = new Map<string, { p: P; r: SelectionOutcome }>();
  /** Notices M1.6 did not take yet, oldest first. */
  private owed: NoticeInput[] = [];

  constructor(private readonly d: SelectionJobDeps<P>) {}

  /** One pass over the due projects, one after the other. Gives how many were finished. */
  async tick(): Promise<number> {
    if (this.running) return 0;
    this.running = true;
    let done = 0;
    try {
      await this.tell();
      let due: P[];
      try { due = await this.d.due(); } catch {
        this.d.log({ level: "warn", msg: "selection-list-failed" });
        return 0;
      }
      await this.settle(new Set(due.map((p) => p.id)));
      // What is kept for a project stays while it is not due: one that is paused for a while must not pay again.
      for (const p of due) {
        if (this.stopped) break;
        if ((this.waits.get(p.id)?.until ?? 0) > this.now()) continue;
        if (await this.one(p)) done++;
      }
      return done;
    } finally {
      this.running = false;
    }
  }

  private now(): number { return (this.d.now ?? Date.now)(); }

  private async one(p: P): Promise<boolean> {
    let notice: NoticeInput;
    try {
      const r = this.results.get(p.id)?.r ?? (await this.d.select(p));
      this.results.set(p.id, { p, r });
      if (r.status === "selected") await this.d.commit(p, r.file);
      else await this.d.fail(p, r.reason);
      notice = this.ending(p, r);
    } catch (e) {
      if (e instanceof ProvisionSkip) {
        this.forget(p.id);
        this.d.log({ level: "info", msg: "selection-skipped", projectId: p.id });
        return false;
      }
      const failures = (this.waits.get(p.id)?.failures ?? 0) + 1;
      this.waits.set(p.id, { failures, until: this.now() + Math.min(RETRY_FIRST_MS * 2 ** (failures - 1), RETRY_MAX_MS) });
      // Only a fixed code: an error's text may quote a provider.
      this.d.log({ level: "warn", msg: "selection-failed", projectId: p.id });
      if (failures === TELL_AFTER) { this.owed.push(waitingNotice(p)); await this.tell(); }
      return false;
    }
    this.forget(p.id);
    this.owed.push(notice);
    await this.tell();
    return true;
  }

  private ending(p: P, r: SelectionOutcome): NoticeInput {
    this.d.log({ level: r.status === "selected" ? "info" : "warn", msg: r.status === "selected" ? "selection-done" : `selection-none-${r.reason}`, projectId: p.id });
    return r.status === "selected" ? selectedNotice(p, r.selection, this.d.names) : noSelectionNotice(p, r.reason);
  }

  /**
   * Design note "A written row owes its notice" (Codex PR571-r2): a kept answer whose project is no longer due may have
   * been journalled although the reply and the read-back were both lost. Its row, read again, says so: then KK is told and
   * it is forgotten. No row: it is kept (paused, or a run still open). A failed read is asked again next tick.
   */
  private async settle(due: ReadonlySet<string>): Promise<void> {
    for (const [id, { p, r }] of [...this.results]) {
      if (due.has(id)) continue;
      let row: string | null;
      try { row = await this.d.ended(p); } catch { continue; }
      if (row !== (r.status === "selected" ? "done" : "failed")) continue;
      let n: NoticeInput;
      try { n = this.ending(p, r); } catch { continue; }
      this.forget(id);
      this.owed.push(n);
    }
    await this.tell();
  }

  private forget(id: string): void {
    this.waits.delete(id);
    this.results.delete(id);
  }

  /** Sends what is owed. One that fails stays owed for the next tick and holds back no other. */
  private async tell(): Promise<void> {
    const left: NoticeInput[] = [];
    for (const n of this.owed) {
      try { await this.d.notify(n); } catch {
        left.push(n);
        this.d.log({ level: "warn", msg: "selection-notice-failed", ...(n.projectId ? { projectId: n.projectId } : {}) });
      }
    }
    this.owed = left;
  }

  start(intervalMs = SELECTION_TICK_MS): this {
    if (!this.timer) {
      this.stopped = false;
      void this.tick();
      this.timer = setInterval(() => void this.tick(), intervalMs);
      this.timer.unref?.();
    }
    return this;
  }

  /** No further project is started; the one in hand ends by itself. */
  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}
