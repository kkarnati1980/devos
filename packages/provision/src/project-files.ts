// S5-c2-c1 (docs/modules/S5.md, rule 23): puts the files DevOS writes for a project (its approved requirements and its build
// standard) on the project repo's `main`, in one commit on top of what is there. Never a force-push.
import { CoreRepo } from "./core-repo.js";
import { ProviderError } from "./http.js";
import { PROJECT_FILE, REPO_LIMITS, blobSha, type RepoFile } from "./repo-content.js";

const TRIES = 3;

/** Why the files are not on `main`, as a fixed code; `main_moved`: every write of the call was refused, as `main` moved each time. */
export class ProjectFilesError extends Error {
  constructor(readonly code: "bad_files" | "no_main" | "main_moved") { super(`project-files-${code}`); this.name = "ProjectFilesError"; }
}

const uncertain = (what: string): ProviderError => new ProviderError("github", "network", `github ${what}; the next run reads main again`);

/**
 * Gives a commit of `main` that holds exactly these texts: a new one, or the present head when it holds them already, so a
 * repeat after a lost reply changes nothing. `stillMine` is asked right before the ref moves and rejects when the caller lost
 * its right to write. When `main` moves in between, GitHub refuses the fast-forward and it starts again from the new head.
 * It commits the texts as given: whoever calls it with text KK wrote redacts secret-like values first (S5 rule 23, S5-c2-c2-b).
 *
 * Design note "After a ref write, only a refusal on an unmoved main is final" (Codex PR514-r2, PR516-r1 to r3): what a ref
 * write did is read from `main`, whatever its reply, 2xx or not. `main` at the commit: done. On another head: made again
 * there, counted in TRIES. Unmoved: final only when GitHub refused it (a status that is not transient: a 5xx may have landed) or it was never sent (`definite`). From the
 * first ref write on, any other failure of GitHub is uncertain, whichever call it comes from and whatever its status: a
 * network-kind error, so the next run reads `main` again and finds the files or commits them.
 */
export async function commitProjectFiles(repo: CoreRepo, texts: Readonly<Record<string, string>>, message: string, stillMine: () => Promise<void>): Promise<{ commit: string; changed: boolean }> {
  const files: RepoFile[] = Object.entries(texts).map(([path, text]) => {
    const content = Buffer.from(text, "utf8");
    if (!PROJECT_FILE.test(path) || content.length === 0 || content.length > REPO_LIMITS.maxFileBytes || content.toString("utf8") !== text) throw new ProjectFilesError("bad_files");
    return { path, mode: "100644", content, sha: blobSha(content) };
  });
  if (files.length === 0 || !/^[^\r\n]{1,200}$/.test(message)) throw new ProjectFilesError("bad_files");
  let blobs = false;
  let wrote = false;
  let mayHaveLanded = false;
  let refusal: unknown = null;
  try {
    for (let i = 0; i < TRIES; i++) {
      const head = await readMain(repo);
      // A project gets its files only once it has been provisioned; nothing is bootstrapped here.
      if (head === null || head === "empty") throw wrote ? uncertain("main not found after a write") : new ProjectFilesError("no_main");
      const base = await repo.treeId(head);
      if (!blobs) for (const f of files) await repo.createBlob(f);
      blobs = true;
      const tree = await repo.createTreeOn(base, files);
      if (tree === base) {
        // `main` may have moved while the blobs and the tree were made; only a head that is still `main` holds these texts.
        if ((await readMain(repo)) === head) return { commit: head, changed: false };
        continue;
      }
      const commit = await repo.createCommit(message, tree, [head]);
      await stillMine();
      wrote = true;
      let reply: unknown = null;
      try { await repo.fastForwardMain(commit); } catch (e) { reply = e; }
      const now = await readMain(repo);
      if (now === commit) return { commit, changed: true };
      const definite = reply !== null && (!(reply instanceof ProviderError) || (reply.code === "http" && !reply.transient) || reply.code === "no-token");
      if (!definite) mayHaveLanded = true;
      if (now === null || now === "empty") throw uncertain("main not found after a write");
      if (now !== head) continue;
      if (definite) throw (refusal = reply);
      throw uncertain("ref update not confirmed");
    }
  } catch (e) {
    if (wrote && e !== refusal && e instanceof ProviderError && e.code !== "network") throw uncertain("call failed after a ref write");
    throw e;
  }
  // A write of this call may be on `main` under the commits of others: only the next run's look can tell.
  throw mayHaveLanded ? uncertain("main kept moving after a write") : new ProjectFilesError("main_moved");
}

/** A read of `main` is final only for a status GitHub gave (`http`) or a missing token; any other failure is uncertain (Codex PR516-r2). */
async function readMain(repo: CoreRepo): Promise<Awaited<ReturnType<CoreRepo["mainHead"]>>> {
  try { return await repo.mainHead(); } catch (e) {
    if (e instanceof ProviderError && (e.code === "http" || e.code === "no-token")) throw e;
    throw uncertain("main could not be read");
  }
}
