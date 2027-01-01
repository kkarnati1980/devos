// S5-c3-c (docs/modules/S5.md, rule 29): what a project's pull request does to its selection. A code signal of a group that is
// not chosen adds it at Lite, in a commit of its own on `main`, and KK is told. No model is asked and nothing is paid.
import type { NoticeInput } from "./notify.js";
import { notArchived, policyAuthorizer, type ProvisionPolicy } from "./provision-runtime.js";
import { SELECTION_FILE, autoAddedNotice, droppedSignalNotice } from "./selection-notice.js";
import { NOTICE_RETRY_MS, RETRY_MAX_MS } from "./selection-job.js";
import type { SelectionProject } from "./selection-job.js";
import { selectionDigest, type SelectionProvisionModule, type SelectionRows, type SelectionSource, type SelectionStore, type selectionFiles } from "./selection-runtime.js";
import type { DetectorModule, PrChange, SelectedRow, SignalHit } from "./selector-port.js";

export interface DetectorDeps {
  files: ReturnType<typeof selectionFiles>;
  mod: Pick<SelectionProvisionModule, "commitProjectFiles" | "redactRequirements">;
  selector: DetectorModule;
  /** `readSignals` of this build's catalogue. */
  signals: unknown;
  store: Pick<SelectionStore, "withProjectLock" | "assertLockHeld">;
  rows: Pick<SelectionRows, "source" | "isArchived" | "moved">;
  policy: ProvisionPolicy;
  names: ReadonlyMap<string, string>;
  notify(n: NoticeInput): Promise<unknown>;
  /** Whether M1.6's feed already holds this notice (`heldNotice`), read before a notice that failed is sent again. */
  held(n: NoticeInput): Promise<boolean>;
  /** Tests only. */
  now?(): number;
  random?(): number;
  log(e: { level: "info" | "warn"; msg: string; projectId?: string }): void;
}

/**
 * Every gate on the project's row, in one place (design note "Every gate is read again where the write lands", Codex
 * PR580-r3): a selection in force, and no request of KK's open (rule 29). `checked` runs it at the start and again inside
 * the pre-write callback, where the file lands. Gives the commit of the selection in force.
 */
function gate(s: SelectionSource): string {
  if (s.last === null) throw new Error("selection-not-in-force");
  if (s.open) throw new Error("selection-override-open");
  return s.last;
}

export class SelectionDetector {
  /** Notices M1.6 did not take yet, and what KK was told of while this process runs: dropped groups, and the heads whose added groups were told. */
  private owed: { n: NoticeInput; failures: number; until: number }[] = [];
  private readonly told = new Set<string>();
  /** The heads whose commit is the journal's last (rule 29); one whose `moved` failed is recorded again at its next check. */
  private readonly journalled = new Set<string>();

  constructor(private readonly d: DetectorDeps) {}

  /**
   * One pull request's changes (its head and added lines). Gives the modules added. Any error means that the changes were
   * not checked: the caller fails the check of that pull request (rule 8) and asks again. Asking twice adds nothing.
   */
  async checked(p: SelectionProject, change: PrChange): Promise<string[]> {
    const { files, selector, store, rows } = this.d;
    await this.tell();
    const head = `${p.id} ${change.sha}`;
    // Rule 26's gate for what leaves DevOS, as the job's: the project's name and each file a pull request named pass the
    // same redaction as the requirements; one it changes is left out of the notice.
    const redact = this.d.mod.redactRequirements;
    const told = redact(p.name).lines.length === 0 ? p : { ...p, name: "" };
    const safe = (hs: SignalHit[]): SignalHit[] => hs.map((h) => (redact(h.file).lines.length === 0 ? h : { ...h, file: "(file-name-withheld)" }));
    const { hits, added, news } = await store.withProjectLock(p.id, async () => {
      const s = await rows.source(p.id);
      if (!s) throw new Error("selection-not-in-force");
      // Design note "While KK's request is open, the file is his run's" (Codex PR580-r2, rule 29): an override whose commit is
      // on `main` but whose `done` row is not written yet leaves the journal at the earlier commit, whose KK rows `previous`
      // would restore. So no commit while any request is open, a cap-only one too (pre-review): the check fails and is asked
      // again (rule 8) once it is done, and no paid answer is dropped because the hook changed the file under it.
      // Design note "Every gate is read again where the write lands" (Codex PR580-r3): `gate` is the one place that reads the
      // row's fields (`last`, `open`); it runs here and again inside the pre-write callback, so no field is checked at the
      // start and forgotten where the file lands.
      const last = gate(s);
      const before = await files.previous(p.slug, last);
      // Design note "What leaves DevOS is redacted from the raw text" (Codex PR576-r1, PR576-r2): a file name comes from the
      // pull request and is committed in `autoAdded`. The redaction reads each raw path, never the detector's cell (`?` for
      // `=` or `:` hides a keyword-and-separator credential). A group found in a clean file keeps that file's cell; a group
      // found only in a file the redaction changes is named "(file-name-withheld)". `safe` stays as a second gate.
      const hits = safe(this.withheld(before.selection, change));
      const { selection, added } = selector.autoAdd(before.selection, hits);
      // A failed record is tried again at the head's next check (Codex PR576-r1): the head is not taken as journalled.
      // Codex PR576-r2: only a row that took the commit journals the head; none (an open request, or a race) is tried again.
      // The lock is read again before the record, as the override's `markDone` is (pre-review): a hook that lost it after the
      // ref moved must not set the journal back past a newer override's commit.
      const moved = (commit: string): Promise<void> => store.assertLockHeld(p.id).then(() => rows.moved(p.id, commit)).then(
        (took) => { if (took) this.journalled.add(head); else this.d.log({ level: "info", msg: "selection-journal-deferred", projectId: p.id }); },
        () => this.d.log({ level: "warn", msg: "selection-journal-failed", projectId: p.id }));
      const r = files.repo(p.slug);
      if (added.length === 0) {
        // A commit for this very head that landed while its reply was lost, or before a restart: the file says so, and KK was not told.
        const landed = this.told.has(head) && this.journalled.has(head) ? [] : (before.selection.autoAdded as SignalHit[]).filter((h) => h.sha === change.sha);
        // Never a `main` whose file nobody can read: the journal must keep the commit that replaces it. Codex PR576-r3: the
        // commit journalled is the one whose file was read, as a regular file with exactly the selection in force (by git id).
        const at = landed.length > 0 ? await r.mainHead() : null;
        const main = at !== null && (await files.holdsAll(r, at, { [SELECTION_FILE]: selector.renderSelection(before.selection) })) ? at : null;
        if (main !== null) await moved(main);
        return { hits, added, news: this.told.has(head) ? [] : landed };
      }
      // Codex PR580-r1 (F1): the requirement ids come from the file on `main`, repo content, and the hook commits them again
      // under DevOS's name. An id that rule 23's redaction changes (an `AKIA…` key has the id's shape) stops the commit,
      // with a fixed error that names no id; the redaction already read every free-text field (`trustedPrevious`).
      if ((selection.selected as SelectedRow[]).some((row) => row.requirements.some((id) => redact(id).lines.length > 0))) throw new Error("selection-requirement-withheld");
      const decision = await notArchived(rows, p.id, policyAuthorizer(this.d.policy, p.id))("provision.github.project_files", `project:${p.id}`);
      if (decision !== "allow") throw new Error("selection-commit-refused");
      const file = selector.renderSelection(selection);
      // Only the selection: the standard's files stay those of the catalogue this selection names.
      const { commit } = await this.d.mod.commitProjectFiles(r, { [SELECTION_FILE]: file }, `DevOS: build standard, ${added.join(", ")} added`, async () => {
        // By git id from the tree alone (design note "DevOS keeps no repo bytes past the call"): the file is the one read, or this one.
        const now = await files.idAt(r, await r.mainHead());
        if (now !== before.digest && now !== selectionDigest(file)) throw new Error("selection-changed");
        await store.assertLockHeld(p.id);
        // Eligibility is read where the write lands (rule 26, Codex PR576-r1): Pause and Archive take no provisioning lock.
        // A request KK opens while the file uploads takes no lock either, so `gate` reads the row again here (Codex PR580-r3).
        const row = (await rows.isArchived(p.id)) ? null : await rows.source(p.id);
        if (!row) throw new Error("selection-project-not-live");
        gate(row);
      });
      // Only where a broken file is replaced from (rule 27), so a failure here does not undo the commit.
      await moved(commit);
      return { hits, added, news: hits.filter((h) => added.includes(h.module)) };
    });
    const fresh = hits.filter((h) => h.dropped && !this.told.has(`${p.id} ${h.module}`));
    for (const h of fresh) this.told.add(`${p.id} ${h.module}`);
    if (news.length > 0) {
      this.told.add(head);
      this.d.log({ level: "info", msg: "selection-auto-added", projectId: p.id });
      await this.send(autoAddedNotice(told, safe(news), this.d.names), 0);
    }
    if (fresh.length > 0) await this.send(droppedSignalNotice(told, safe(fresh), this.d.names), 0);
    return added;
  }

  /** The detector's hits, with the file of each group read from the raw paths by the redaction (see `checked`). */
  private withheld(selection: unknown, change: PrChange): SignalHit[] {
    const { selector, signals } = this.d;
    const redact = this.d.mod.redactRequirements;
    // Codex PR580-r1: the bounded detector runs first, so an oversized change is refused before any path is redacted (F3).
    const all = selector.detect(signals, selection, change);
    const clean = change.files.filter((f) => redact(f.path).lines.length === 0);
    if (clean.length === change.files.length) return all;
    const fromClean = new Map(selector.detect(signals, selection, { sha: change.sha, files: clean }).map((h) => [h.module, h] as const));
    return all.map((h) => fromClean.get(h.module) ?? { ...h, file: "(file-name-withheld)" });
  }

  /**
   * Design note "What is owed is sent once" (rule 26), as the job does it: M1.6 stores a notice before it delivers it, so a
   * resend is not safe by itself. A new notice is sent once; one that fails is owed, and is tried again only at the start of
   * a later call, after a wait that doubles up to an hour (with jitter), and only when M1.6's feed does not hold it yet.
   */
  private async tell(): Promise<void> {
    const now = (this.d.now ?? Date.now)();
    const due = this.owed.filter((o) => o.until <= now);
    this.owed = this.owed.filter((o) => o.until > now);
    for (const o of due) {
      let held: boolean;
      try { held = await this.d.held(o.n); } catch { this.owe(o.n, o.failures + 1); continue; }
      if (!held) await this.send(o.n, o.failures);
    }
  }

  private async send(n: NoticeInput, failures: number): Promise<void> {
    try { await this.d.notify(n); } catch {
      this.owe(n, failures + 1);
      this.d.log({ level: "warn", msg: "selection-notice-failed", ...(n.projectId ? { projectId: n.projectId } : {}) });
    }
  }

  private owe(n: NoticeInput, failures: number): void {
    const wait = Math.min(NOTICE_RETRY_MS * 2 ** (failures - 1), RETRY_MAX_MS);
    this.owed.push({ n, failures, until: (this.d.now ?? Date.now)() + wait + Math.floor(wait * 0.2 * (this.d.random ?? Math.random)()) });
  }
}
