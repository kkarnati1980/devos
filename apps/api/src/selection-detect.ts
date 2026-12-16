// S5-c3-c (docs/modules/S5.md, rule 28): what a project's pull request does to its selection. A code signal of a group that is
// not chosen adds it at Lite, in a commit of its own on `main`, and KK is told. No model is asked and nothing is paid.
import type { NoticeInput } from "./notify.js";
import { notArchived, policyAuthorizer, type ProvisionPolicy } from "./provision-runtime.js";
import { SELECTION_FILE, autoAddedNotice, droppedSignalNotice } from "./selection-notice.js";
import type { SelectionProject } from "./selection-job.js";
import type { SelectionProvisionModule, SelectionRows, SelectionStore, selectionFiles } from "./selection-runtime.js";
import type { DetectorModule, PrChange } from "./selector-port.js";

export interface DetectorDeps {
  files: ReturnType<typeof selectionFiles>;
  mod: Pick<SelectionProvisionModule, "commitProjectFiles">;
  selector: DetectorModule;
  /** `readSignals` of this build's catalogue. */
  signals: unknown;
  store: Pick<SelectionStore, "withProjectLock" | "assertLockHeld">;
  rows: Pick<SelectionRows, "source" | "isArchived" | "moved">;
  policy: ProvisionPolicy;
  names: ReadonlyMap<string, string>;
  notify(n: NoticeInput): Promise<unknown>;
  log(e: { level: "info" | "warn"; msg: string; projectId?: string }): void;
}

export class SelectionDetector {
  /** Notices M1.6 did not take yet, and the dropped groups KK was told of, each once while this process runs. */
  private owed: NoticeInput[] = [];
  private readonly told = new Set<string>();

  constructor(private readonly d: DetectorDeps) {}

  /**
   * One pull request's changes (its head and added lines). Gives the modules added. Any error means that the changes were
   * not checked: the caller fails the check of that pull request (rule 8) and asks again. Asking twice adds nothing.
   */
  async checked(p: SelectionProject, change: PrChange): Promise<string[]> {
    const { files, selector, store, rows } = this.d;
    await this.tell();
    const { hits, added } = await store.withProjectLock(p.id, async () => {
      const s = await rows.source(p.id);
      if (!s || s.last === null) throw new Error("selection-not-in-force");
      const before = await files.previous(p.slug, s.last);
      const hits = selector.detect(this.d.signals, before.selection, change);
      const { selection, added } = selector.autoAdd(before.selection, hits);
      if (added.length === 0) return { hits, added };
      const decision = await notArchived(rows, p.id, policyAuthorizer(this.d.policy, p.id))("provision.github.project_files", `project:${p.id}`);
      if (decision !== "allow") throw new Error("selection-commit-refused");
      const file = selector.renderSelection(selection);
      const r = files.repo(p.slug);
      // Only the selection: the standard's files stay those of the catalogue this selection names.
      const { commit } = await this.d.mod.commitProjectFiles(r, { [SELECTION_FILE]: file }, `DevOS: build standard, ${added.join(", ")} added`, async () => {
        const now = await files.fileAt(r, await r.mainHead());
        if (now !== before.text && now !== file) throw new Error("selection-changed");
        await store.assertLockHeld(p.id);
      });
      // Only where a broken file is replaced from (rule 26), so a failure here does not undo the commit.
      await rows.moved(p.id, commit).catch(() => this.d.log({ level: "warn", msg: "selection-journal-failed", projectId: p.id }));
      return { hits, added };
    });
    const fresh = hits.filter((h) => h.dropped && !this.told.has(`${p.id} ${h.module}`));
    for (const h of fresh) this.told.add(`${p.id} ${h.module}`);
    if (added.length > 0) {
      this.d.log({ level: "info", msg: "selection-auto-added", projectId: p.id });
      this.owed.push(autoAddedNotice(p, hits.filter((h) => added.includes(h.module)), this.d.names));
    }
    if (fresh.length > 0) this.owed.push(droppedSignalNotice(p, fresh, this.d.names));
    await this.tell();
    return added;
  }

  private async tell(): Promise<void> {
    const all = this.owed;
    this.owed = [];
    for (const n of all) {
      try { await this.d.notify(n); } catch {
        this.owed.push(n);
        this.d.log({ level: "warn", msg: "selection-notice-failed", ...(n.projectId ? { projectId: n.projectId } : {}) });
      }
    }
  }
}
