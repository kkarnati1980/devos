// S5-c2-c3-b (docs/modules/S5.md, rule 24): the first selection of each project, over injected ports. The journal (behind
// `due`, `commit` and `fail`) says what is finished; what is kept here only saves a paid answer until it is committed.
import { NoticeError, type NoticeInput } from "./notify.js";
import { ProvisionSkip } from "./provision-sweep.js";
import { noSelectionNotice, selectedNotice, waitingNotice } from "./selection-notice.js";
import type { SelectionOutcome } from "./selector-port.js";

/** `again`: it has a selection already, and KK asked for a new one (rule 27); `request`: the id of that request, named in its notices. */
export interface SelectionProject { id: string; slug: string; name: string; again?: boolean; request?: string | null }

export interface SelectionJobDeps<P extends SelectionProject = SelectionProject> {
  /** Rule 24's due projects, oldest first. One with a journal row, or with a selection run still open, is not due. */
  due(): Promise<P[]>;
  /** One run of the loop, with what is left of the project's cap. Reads the stage first, as the list can be many minutes old: `ProvisionSkip` when the project was archived. Rejects when a call failed. */
  select(p: P): Promise<SelectionOutcome>;
  /** Commits `selection.md` under the project's lock and journals it; when it rejects it has left no journal row. `ProvisionSkip` when the project was archived meanwhile. */
  commit(p: P, file: string): Promise<void>;
  /** Journals that the run ended without a selection, so it is not started again by itself. */
  fail(p: P, reason: "budget" | "refused"): Promise<void>;
  /**
   * The journal row's status, or null when there is none. Rejects when it cannot be read. `SUPERSEDED_ROW` when the row is
   * pending for a request of KK's newer than the one `p`'s run was made under: that run's own terminal row has landed.
   */
  ended(p: P): Promise<string | null>;
  /**
   * Design note "An archive is never a failure" (Codex PR573-r3): whether the project is archived now. Read after any
   * error of `select`, `commit` or `fail`, as an archive cancels the project's runs; rejects when it cannot be read.
   */
  archived(p: P): Promise<boolean>;
  notify(n: NoticeInput): Promise<unknown>;
  /** Whether M1.6 already holds this notice (its feed). Rejects when the feed cannot be read. */
  told(n: NoticeInput): Promise<boolean>;
  names: ReadonlyMap<string, string>;
  log(e: { level: "info" | "warn"; msg: string; projectId?: string }): void;
  now?: () => number;
  /** Tests only: the jitter's source, in [0, 1). */
  random?: () => number;
}

/**
 * Design note "Every recovery and every ending is judged from what was read" (Codex PR576-r3): a kept answer whose run was
 * overtaken by KK's newer request. That request could only be made once this run's terminal row had landed, so its
 * reply was lost and its outcome is still owed: the job tells it, then forgets it, and the new request's run starts.
 * This holds because the override route refuses a request while there is no row or the row is `pending` (rule 27).
 */
export class SelectionSuperseded extends Error {
  constructor() { super("selection-superseded"); this.name = "SelectionSuperseded"; }
}

/** `ended`'s answer for a run overtaken by KK's newer request (Codex PR577-r1): its terminal row landed, whatever it was. */
export const SUPERSEDED_ROW = "superseded";
/** Whether `row` says the kept answer `r`'s own terminal row has landed. */
const landed = (row: string | null, r: SelectionOutcome): boolean => row === SUPERSEDED_ROW || row === (r.status === "selected" ? "done" : "failed");

export const SELECTION_TICK_MS = 60_000;
export const RETRY_FIRST_MS = 5 * 60_000;
export const RETRY_MAX_MS = 60 * 60_000;
export const TELL_AFTER = 5;
/** A notice that failed is tried again after this, doubling up to RETRY_MAX_MS, plus up to a fifth more (jitter). */
export const NOTICE_RETRY_MS = RETRY_FIRST_MS;

export class SelectionJob<P extends SelectionProject = SelectionProject> {
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;
  private stopped = false;
  private readonly waits = new Map<string, { p: P; failures: number; until: number }>();
  /** Kept answers of projects found archived whose row could not be read (Codex PR574-r1): never reused, only told or forgotten. */
  private readonly archivedKept = new Set<string>();
  /** Paid for, and not journalled yet. */
  private readonly results = new Map<string, { p: P; r: SelectionOutcome }>();
  /** Notices M1.6 did not take yet, oldest first, each with when it may be tried again. */
  private owed: { n: NoticeInput; failures: number; until: number }[] = [];
  /** The delay notices, by their project. */
  private readonly delays = new WeakMap<NoticeInput, P>();

  constructor(private readonly d: SelectionJobDeps<P>) {}

  /** One pass over the due projects, one after the other. Gives how many were finished. */
  async tick(): Promise<number> {
    if (this.running) return 0;
    this.running = true;
    let done = 0;
    try {
      await this.retry();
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

  /**
   * Design note "An archive is never a failure": a kept answer whose row is written is told now and forgotten; with no row
   * it is forgotten (a restore selects again); when the row cannot be read it is kept, with no wait, for `settle`.
   */
  private async afterSkip(p: P): Promise<boolean> {
    const kept = this.results.get(p.id);
    if (!kept) { this.forget(p.id); return false; }
    let row: string | null;
    // Unreadable (Codex PR577-r2): held apart, never reused, for `settle` to tell or forget, as `afterArchive` does.
    try { row = await this.d.ended(kept.p); } catch { this.waits.delete(p.id); this.archivedKept.add(p.id); return false; }
    let n: NoticeInput | null = null;
    try { if (landed(row, kept.r)) n = this.ending(kept.p, kept.r); } catch { n = null; }
    this.forget(p.id);
    if (n) await this.send(n);
    return n !== null;
  }

  private async afterArchive(p: P): Promise<boolean> {
    const held = this.results.get(p.id);
    const kept = held?.r;
    if (!kept) { this.forget(p.id); return false; }
    let row: string | null;
    try { row = await this.d.ended(held!.p); } catch { this.waits.delete(p.id); this.archivedKept.add(p.id); return false; }
    if (!landed(row, kept)) { this.forget(p.id); return false; }
    let n: NoticeInput;
    // The project as it was when the answer was made: its notice names the request it was for (pre-review).
    try { n = this.ending(held!.p, kept); } catch { this.waits.delete(p.id); this.archivedKept.add(p.id); return false; }
    this.forget(p.id);
    await this.send(n);
    return true;
  }

  /**
   * Design note "A delay notice is sent only while the run has no row" (Codex PR575-r2, rule 26): the error that counts a
   * failure may follow a terminal row that landed with its reply and read-back lost. So before a delay notice is sent, or
   * sent again, the project's journal row is read: a row means the run has ended (`settle` tells its outcome), and the
   * notice is dropped; no row, it is sent; unreadable (null here), it is owed and asked again later.
   */
  private async runOpen(p: P): Promise<boolean | null> {
    try { return (await this.d.ended(p)) === null; } catch { return null; }
  }

  /** A failed read is not an archive: the error then counts as a failure, as it would have. */
  private async archivedNow(p: P): Promise<boolean> {
    try { return await this.d.archived(p); } catch { return false; }
  }

  private async one(p: P): Promise<boolean> {
    // An archived answer whose row is still unknown is never reused; `settle` tells or forgets it first.
    if (this.archivedKept.has(p.id)) return false;
    let notice: NoticeInput;
    try {
      const kept = this.results.get(p.id);
      const r = kept?.r ?? (await this.d.select(p));
      // The project as it was when the answer was made: its notice names the request it was for.
      this.results.set(p.id, { p: kept?.p ?? p, r });
      if (r.status === "selected") await this.d.commit(p, r.file);
      else await this.d.fail(p, r.reason);
      notice = this.ending(p, r);
    } catch (e) {
      if (e instanceof SelectionSuperseded) {
        const kept = this.results.get(p.id);
        let n: NoticeInput | null = null;
        try { n = kept ? this.ending(kept.p, kept.r) : null; } catch { n = null; }
        this.forget(p.id);
        this.d.log({ level: "info", msg: "selection-superseded", projectId: p.id });
        if (n) await this.send(n);
        return n !== null;
      }
      if (e instanceof ProvisionSkip) {
        this.d.log({ level: "info", msg: "selection-skipped", projectId: p.id });
        // Design note "The selection in force is untrusted input", part (3) (pre-review): a kept answer may be skipped after
        // KK's newer request made the project due again, its own terminal row landed with the reply lost. Its row is read
        // first: landed, it is told; otherwise (or unreadable) it is forgotten, as every skip is.
        return this.afterSkip(p);
      }
      // Whatever else failed, an archived project is a skip: no backoff and no delay notice. But the error may follow a
      // terminal row that landed with its reply lost ("A written row owes its notice"), so the row is read first.
      if (await this.archivedNow(p)) {
        this.d.log({ level: "info", msg: "selection-skipped", projectId: p.id });
        return this.afterArchive(p);
      }
      const failures = (this.waits.get(p.id)?.failures ?? 0) + 1;
      this.waits.set(p.id, { p, failures, until: this.later(RETRY_FIRST_MS, failures) });
      // Only a fixed code: an error's text may quote a provider.
      this.d.log({ level: "warn", msg: "selection-failed", projectId: p.id });
      if (failures === TELL_AFTER) {
        const n = waitingNotice(p);
        this.delays.set(n, p);
        const open = await this.runOpen(p);
        if (open === null) this.owe(n, 1);
        else if (open) await this.send(n);
      }
      return false;
    }
    this.forget(p.id);
    await this.send(notice);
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
      if (due.has(id) && !this.archivedKept.has(id)) continue;
      // Archived while not due (Codex PR574-r1, pre-review): rule 24 drops its answer, so it is held apart like one found
      // archived after an error. A failed read keeps it as it is, and asks again next tick.
      if (!due.has(id) && !this.archivedKept.has(id)) {
        try { if (await this.d.archived(p)) this.archivedKept.add(id); } catch { continue; }
      }
      const archived = this.archivedKept.has(id);
      let row: string | null;
      try { row = await this.d.ended(p); } catch { continue; }
      if (!landed(row, r)) {
        // Archived with no row: forgotten, so a restore selects again (Codex PR574-r1). Otherwise kept (paused, or a run open).
        if (archived) this.forget(id);
        continue;
      }
      let n: NoticeInput;
      try { n = this.ending(p, r); } catch { continue; }
      this.forget(id);
      await this.send(n);
    }
    // Design note "Archive state is read for every project the job holds state for" (Codex PR575-r1): a project with only
    // a failure wait (no kept answer) that is archived while not due loses its wait, its failure count and any owed delay
    // notice, so a restore starts afresh. Not archived (paused, or a run open): kept. A failed read asks again next tick.
    for (const [id, w] of [...this.waits]) {
      if (due.has(id) || this.results.has(id)) continue;
      try { if (await this.d.archived(w.p)) this.forget(id); } catch { continue; }
    }
  }

  /** A delay notice still owed is dropped once its project's run has ended (Codex PR572-r1): it would arrive after the outcome. */
  private forget(id: string): void {
    this.archivedKept.delete(id);
    this.waits.delete(id);
    this.results.delete(id);
    this.owed = this.owed.filter((o) => this.delays.get(o.n)?.id !== id);
  }

  /** Exponential backoff with jitter (ADR-0011 §9): `first`, doubling up to RETRY_MAX_MS, plus up to a fifth more. */
  private later(first: number, failures: number): number {
    const wait = Math.min(first * 2 ** (failures - 1), RETRY_MAX_MS);
    return this.now() + wait + Math.floor(wait * 0.2 * (this.d.random ?? Math.random)());
  }

  /**
   * Design note "What is owed is sent once" (Codex PR571-r3; ADR-0011 §9). M1.6 stores a notice before it delivers it, and
   * its error does not say whether the notice was stored. So a notice is sent once when it is due; one that fails is owed,
   * and is tried again only by a later tick's `retry`, after a wait that doubles (with jitter) like a failed call's.
   * Before it is sent again, M1.6's feed is read: a notice it already holds is never sent twice (the feed shows its
   * deliveries). One that M1.6 refuses can never pass, so it is dropped. Each notice is tried at most once per tick.
   */
  private async send(n: NoticeInput, failures = 0): Promise<void> {
    try { await this.d.notify(n); } catch (e) {
      this.d.log({ level: "warn", msg: "selection-notice-failed", ...(n.projectId ? { projectId: n.projectId } : {}) });
      if (e instanceof NoticeError) return;
      this.owe(n, failures + 1);
    }
  }

  private owe(n: NoticeInput, failures: number): void {
    this.owed.push({ n, failures, until: this.later(NOTICE_RETRY_MS, failures) });
  }

  private async retry(): Promise<void> {
    const now = this.now();
    const ready = this.owed.filter((o) => o.until <= now);
    this.owed = this.owed.filter((o) => o.until > now);
    for (const o of ready) {
      let held: boolean;
      try { held = await this.d.told(o.n); } catch {
        // Not known: it waits again, as a failed send would.
        this.owe(o.n, o.failures + 1);
        continue;
      }
      if (held) continue;
      // A delay notice of a project archived meanwhile is dropped (Codex PR575-r1); one whose state cannot be read waits.
      const dp = this.delays.get(o.n);
      if (dp) {
        let gone: boolean;
        try { gone = await this.d.archived(dp); } catch { this.owe(o.n, o.failures + 1); continue; }
        if (gone) { this.d.log({ level: "info", msg: "selection-notice-dropped", projectId: dp.id }); continue; }
        const open = await this.runOpen(dp);
        if (open === null) { this.owe(o.n, o.failures + 1); continue; }
        if (!open) { this.d.log({ level: "info", msg: "selection-notice-dropped", projectId: dp.id }); continue; }
      }
      await this.send(o.n, o.failures);
    }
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

/** How many of M1.6's newest notices `heldNotice` reads. A notice owed longer than that many others is sent again. */
export const HELD_FEED = 200;

/** Whether M1.6's feed already holds a notice with this kind, project, title and body (rule 24's "sent once"). */
export async function heldNotice(notifier: { store: { feed(limit: number): Promise<NoticeInput[]> } }, n: NoticeInput): Promise<boolean> {
  return (await notifier.store.feed(HELD_FEED)).some((f) => f.kind === n.kind && f.projectId === n.projectId && f.title === n.title && f.body === n.body);
}
