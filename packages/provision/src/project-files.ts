// S5-c2-c1 (docs/modules/S5.md, rule 23): puts the files DevOS writes for a project (its approved requirements and its build
// standard) on the project repo's `main`, in one commit on top of what is there. Never a force-push.
import type { CoreRepo } from "./core-repo.js";
import { ProviderError } from "./http.js";
import { REPO_LIMITS, blobSha, type RepoFile } from "./repo-content.js";

/** The only paths this writes. They are DevOS's own: what an app's code put there is replaced, and stays in the history. */
export const PROJECT_FILE = /^docs\/(?:requirements\.md|standards\/(?:index|selection)\.md|standards\/modules\/(?:F[1-3]|SM-(?:0[1-9]|1[0-8]|C[1-3]))\.md)$/;
const TRIES = 3;

/** Why `main` was not changed, as a fixed code. */
export class ProjectFilesError extends Error {
  constructor(readonly code: "bad_files" | "no_main" | "main_moved") { super(`project-files-${code}`); this.name = "ProjectFilesError"; }
}

/**
 * Gives a commit of `main` that holds exactly these texts: a new one, or the present head when it holds them already, so a
 * repeat after a lost reply changes nothing. `stillMine` is asked right before the ref moves and rejects when the caller lost
 * its right to write. When `main` moves in between, GitHub refuses the fast-forward and it starts again from the new head.
 */
export async function commitProjectFiles(repo: CoreRepo, texts: Readonly<Record<string, string>>, message: string, stillMine: () => Promise<void>): Promise<{ commit: string; changed: boolean }> {
  const files: RepoFile[] = Object.entries(texts).map(([path, text]) => {
    const content = Buffer.from(text, "utf8");
    if (!PROJECT_FILE.test(path) || content.length === 0 || content.length > REPO_LIMITS.maxFileBytes || content.toString("utf8") !== text) throw new ProjectFilesError("bad_files");
    return { path, mode: "100644", content, sha: blobSha(content) };
  });
  if (files.length === 0 || !/^[^\r\n]{1,200}$/.test(message)) throw new ProjectFilesError("bad_files");
  let blobs = false;
  for (let i = 0; i < TRIES; i++) {
    const head = await repo.mainHead();
    // A project gets its files only once it has been provisioned; nothing is bootstrapped here.
    if (head === null || head === "empty") throw new ProjectFilesError("no_main");
    const base = await repo.treeId(head);
    if (!blobs) for (const f of files) await repo.createBlob(f);
    blobs = true;
    const tree = await repo.createTreeOn(base, files);
    if (tree === base) return { commit: head, changed: false };
    const commit = await repo.createCommit(message, tree, [head]);
    await stillMine();
    try {
      await repo.fastForwardMain(commit);
      return { commit, changed: true };
    } catch (e) {
      // A 422 is also GitHub's answer to a rule on the branch: only a head that did move is tried again.
      if (!(e instanceof ProviderError && e.code === "http" && e.status === 422) || (await repo.mainHead()) === head) throw e;
    }
  }
  throw new ProjectFilesError("main_moved");
}
