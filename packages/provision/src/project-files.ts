// S5-c2-c1 (docs/modules/S5.md, rule 23): puts the files DevOS writes for a project (its approved requirements and its build
// standard) on the project repo's `main`, in one commit on top of what is there. Never a force-push.
import { CoreRepo } from "./core-repo.js";
import type { GitHubClient } from "./github.js";
import { ProviderError } from "./http.js";
import { PROJECT_FILE, REPO_LIMITS, blobSha, type RepoFile } from "./repo-content.js";
import { redactRequirements } from "./redact-requirements.js";
import { StepError, type StepSpec } from "./runner.js";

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
 * It commits the texts as given: whoever calls it with text KK wrote redacts secret-like values first (`projectFilesStep`, S5 rule 23).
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

/** What the step commits: the text KK approved (null: that version has none), and the standard's files by path. */
export interface ProjectTexts { requirements: string | null; standards: Readonly<Record<string, string>> }
export const PROJECT_FILES_STEP = "github/project_files";

/** The step's commit message: it says when values were redacted, and on which lines of the requirements (at most 10). */
export function commitMessage(lines: readonly number[]): string {
  if (lines.length === 0) return "DevOS: approved requirements and build standard";
  const shown = lines.slice(0, 10).join(", ") + (lines.length > 10 ? ` and ${lines.length - 10} more` : "");
  return `DevOS: approved requirements and build standard; secret-like values redacted on lines ${shown}`;
}

/**
 * S5-c2-c2-b: the last step on the repo. It runs in the provisioning sweep, so after KK's approval, under the project's lock,
 * journalled, and before the project is `building`: no build starts without its requirements in the repo. External id: a
 * commit that holds the files. The journal row is what stops a second commit, so a later change on `main` is left alone.
 */
export function projectFilesStep(gh: GitHubClient, p: { id: string; slug: string }, owner: string, texts: () => Promise<ProjectTexts>, assertLock: () => Promise<void>): StepSpec {
  const repoName = `devos-${p.slug}`;
  const repo = new CoreRepo(gh.http, owner, repoName);
  const name = `${owner}/${repoName}@main:docs`;
  return {
    key: PROJECT_FILES_STEP, provider: "github", kind: "project_files", name, action: "provision.github.project_files", inventory: false,
    // Nothing to look up: `create` finds the files that are there already and then commits nothing.
    lookup: async () => null,
    create: async () => {
      let t: ProjectTexts;
      // A failed read is not the project's fault: the next run reads again. A final error would park the project.
      try { t = await texts(); } catch (e) { throw new StepError(PROJECT_FILES_STEP, "provider_error", true, true, "the approved text could not be read", e); }
      if (t.requirements === null) throw new StepError(PROJECT_FILES_STEP, "no_stored_text", false, true, "the approved requirements version has no stored text");
      // F1, design note "Redact, don't refuse" (Codex PR517-r1): the repo gets a copy with every secret-like value
      // redacted, before any blob is made; the stored text keeps the original for KK. The commit names the changed lines.
      const { text: requirements, lines } = redactRequirements(t.requirements);
      try {
        const { commit } = await commitProjectFiles(repo, { ...t.standards, "docs/requirements.md": requirements }, commitMessage(lines), assertLock);
        return { externalId: commit, name, owned: true };
      } catch (e) {
        // Someone else is writing to `main` at this moment: the next run tries again.
        if (e instanceof ProjectFilesError && e.code === "main_moved") throw new StepError(PROJECT_FILES_STEP, "create_unconfirmed", true, true, "main kept moving; the next run tries again");
        // Design note "Every read of main is settled or uncertain", extended to the content-addressed writes (blobs, tree,
        // commit): an unreadable reply is uncertain, never final, and making them again is harmless.
        if (e instanceof ProviderError && e.code !== "http" && e.code !== "no-token" && !e.transient) throw new ProviderError("github", "network", "a github reply could not be read; the next run tries again");
        throw e;
      }
    },
  };
}
