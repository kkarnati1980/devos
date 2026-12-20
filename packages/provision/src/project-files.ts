// S5-c2-c1 (docs/modules/S5.md, rule 23): puts the files DevOS writes for a project (its approved requirements and its build
// standard) on the project repo's `main`, in one commit on top of what is there. Never a force-push.
import { CoreRepo } from "./core-repo.js";
import type { GitHubClient } from "./github.js";
import { ProviderError } from "./http.js";
import { PROJECT_FILE, REPO_LIMITS, blobSha, type RepoFile } from "./repo-content.js";
import { StepError, type StepSpec } from "./runner.js";

const TRIES = 3;

/**
 * F1 (Codex PR514-r1): the shapes of a secret that never go into a project's repo. The same list as M1.6's notices and
 * M2.3's cards (`looksSecret`, apps/api/src/notify.ts); a package cannot import from the API, so it is kept here too. A
 * spec may hold a token (analyst AT5: its card withholds the question, the stored text keeps it); git history keeps
 * whatever is pushed, so such a text is refused before any blob is made, never committed and never cleaned up after.
 * The refusal is final, so two shapes are narrower than M1.6's, or ordinary spec lines would stop a project for good
 * (pre-review): a keyword (also after `_`, as in `DB_PASSWORD`) needs a value that holds a digit and no blank, on its
 * line or the next (`Password: minimum 12 characters` and `Session token: expires after 12h` are requirements, `token:
 * zq81Lm0pXr` is a secret), and `sk-` must start a word (`risk-assessment`).
 */
const SECRET_SHAPES: readonly RegExp[] = [
  /(?<![A-Za-z0-9])sk-[A-Za-z0-9_-]{16,}/,
  /sk-ant-[A-Za-z0-9_-]{8,}/,
  /gh[pousr]_[A-Za-z0-9]{20,}/,
  /github_pat_[A-Za-z0-9_]{20,}/,
  /lin_api_[A-Za-z0-9]{16,}/,
  /(?:AKIA|ASIA)[0-9A-Z]{16}/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/i,
  // Codex PR516-r1: the keyword's name as packages/tester/src/secrets.ts reads it (up to 24 more name characters, as in
  // `SECRET_KEY` or `DB_PASSWORD_PROD`; `api key` with a blank), a quoted key (`"password":"example1234"`), an encoded
  // `%3D`, a `--password value` flag, and a camelCase key (`clientSecret`, no word boundary before the keyword). The
  // value still needs a digit (looked for within 200 characters, so a long text is not quadratic) and no blank.
  /(?:password|passwd|secret|token|api[ _-]?key)[A-Za-z_-]{0,24}["']?\s*(?:[:=]|%3D)\s*(?=\S{0,200}\d)\S{6,}/i,
  /--(?:password|passwd|secret|token|api[ _-]?key)[A-Za-z_-]{0,24}["']?\s+(?=\S{0,200}\d)\S{6,}/i,
  // Codex PR516-r2: a bearer credential (an `Authorization: Bearer …` header) and a JWT. The value needs a digit, so
  // "Bearer token" in a requirement passes.
  /Bearer\s+(?=[A-Za-z0-9._~+/=-]{0,200}\d)[A-Za-z0-9._~+/=-]{16,}/i,
  // Bounded (pre-review): a JWT starts a word, or a run of `eyJ` would be scanned again from every `eyJ` in it.
  /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/,
  // Pre-review for round 3 (gitleaks' default shapes): Stripe, Slack, Google, GitLab, npm, Twilio, HTTP Basic, and a URL
  // with a password (the password needs a digit, so `user:password@host` passes).
  /[rs]k_(?:live|test)_[A-Za-z0-9]{16,}/,
  /xox[abpsr]-(?=[A-Za-z0-9-]{0,200}\d)[A-Za-z0-9-]{10,}/,
  /hooks\.slack\.com\/services\/T[A-Za-z0-9]+\/B[A-Za-z0-9]+\/[A-Za-z0-9]{16,}/,
  /AIza[0-9A-Za-z_-]{35}/,
  // Design note "Every shape is bounded" (Codex PR516-r3): the scheme starts a word and is at most 32 characters, and the
  // user part at most 256, so a long run of letters is not scanned again from every position.
  /(?<![A-Za-z0-9+.-])[a-z][a-z0-9+.-]{0,31}:\/\/[^\s:/@]{1,256}:(?=[^\s@/]{0,200}\d)[^\s@/]{6,}@/i,
  // Basic and Slack need a digit as Bearer does (pre-review): "Basic create/read/update/delete" and "xoxo-hugs" are text.
  // Codex PR516-r3: an HTTP scheme name is case-insensitive (`basic …`, `BEARER …`).
  /Basic\s+(?=[A-Za-z0-9+/=]{0,200}\d)[A-Za-z0-9+/]{16,}={0,2}/i,
  /glpat-[A-Za-z0-9_-]{20}/,
  /npm_[A-Za-z0-9]{36}/,
  /(?<![A-Za-z0-9])SK[0-9a-f]{32}(?![A-Za-z0-9])/,
];
/**
 * Codex PR514-r2: the stored text is the analyst's inert Markdown (`escapeInert`): `_`, `*`, `(` and the like carry a
 * backslash and `&`, `<`, `>` are entities, so `ghp_…` is stored as `ghp\_…`. The shapes are matched against the text as
 * a reader sees it (CommonMark: a backslash before ASCII punctuation is dropped), and against the stored bytes too.
 */
const asRead = (text: string): string =>
  text.replace(/\\([!-/:-@[-`{-~])/g, "$1").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
/** F1: true when the text, as stored or as read, has a secret's shape. Exported for its timing test. */
export const looksLikeSecret = (text: string): boolean => [text, asRead(text)].some((t) => SECRET_SHAPES.some((re) => re.test(t)));

/** Why `main` was not changed, as a fixed code. */
export class ProjectFilesError extends Error {
  constructor(readonly code: "bad_files" | "no_main" | "main_moved") { super(`project-files-${code}`); this.name = "ProjectFilesError"; }
}

/**
 * Gives a commit of `main` that holds exactly these texts: a new one, or the present head when it holds them already, so a
 * repeat after a lost reply changes nothing. `stillMine` is asked right before the ref moves and rejects when the caller lost
 * its right to write. When `main` moves in between, GitHub refuses the fast-forward and it starts again from the new head.
 */
/**
 * Design note "Every read of main is settled or uncertain" (Codex PR516-r1/r2): a read of `main` that fails for any reason
 * but a status GitHub gave (`http`) or a write never sent (`no-token`) is uncertain, never final: a network-kind error, so
 * the next run reads `main` again. Every read of `main` in this file goes through here.
 */
async function readMain(repo: CoreRepo): Promise<Awaited<ReturnType<CoreRepo["mainHead"]>>> {
  try { return await repo.mainHead(); } catch (e) {
    if (e instanceof ProviderError && (e.code === "http" || e.code === "no-token")) throw e;
    throw new ProviderError("github", "network", "github main could not be read; the next run reads it again");
  }
}

export async function commitProjectFiles(repo: CoreRepo, texts: Readonly<Record<string, string>>, message: string, stillMine: () => Promise<void>): Promise<{ commit: string; changed: boolean }> {
  const files: RepoFile[] = Object.entries(texts).map(([path, text]) => {
    const content = Buffer.from(text, "utf8");
    if (!PROJECT_FILE.test(path) || content.length === 0 || content.length > REPO_LIMITS.maxFileBytes || content.toString("utf8") !== text) throw new ProjectFilesError("bad_files");
    return { path, mode: "100644", content, sha: blobSha(content) };
  });
  if (files.length === 0 || !/^[^\r\n]{1,200}$/.test(message)) throw new ProjectFilesError("bad_files");
  let blobs = false;
  for (let i = 0; i < TRIES; i++) {
    const head = await readMain(repo);
    // A project gets its files only once it has been provisioned; nothing is bootstrapped here.
    if (head === null || head === "empty") throw new ProjectFilesError("no_main");
    const base = await repo.treeId(head);
    if (!blobs) for (const f of files) await repo.createBlob(f);
    blobs = true;
    const tree = await repo.createTreeOn(base, files);
    if (tree === base) {
      // Codex PR514-r2: `main` may have moved while the blobs and the tree were made; only a head that is still `main`
      // holds these texts. A moved one is read again, as a refused fast-forward is.
      if ((await readMain(repo)) === head) return { commit: head, changed: false };
      continue;
    }
    const commit = await repo.createCommit(message, tree, [head]);
    await stillMine();
    try {
      await repo.fastForwardMain(commit);
    } catch (e) {
      // Design note "A ref write is settled by reading main" (Codex PR516-r1): whatever the write's error, `main` is read
      // once. Holding the commit, the write took effect. A 422 on a head that moved is a refused fast-forward, tried again
      // on the new head (a 422 on an unmoved head is a rule on the branch). Only a status GitHub gave (`http`), or a
      // write never sent (`no-token`), is a definite refusal; any other error (a reply that could not be read or parsed, a timeout) leaves the write
      // uncertain, so it is a network-kind error and the next run reads `main` again, never a final one.
      // The read that settles the write is itself uncertain when it fails: the next run reads again.
      let now: Awaited<ReturnType<CoreRepo["mainHead"]>>;
      try { now = await repo.mainHead(); } catch { throw new ProviderError("github", "network", "github ref update not confirmed; the next run reads main again"); }
      if (now === commit) return { commit, changed: true };
      // Design note "A refused write on a moved main is tried again" (Codex PR516-r3): main moved while the write was
      // refused, so the refusal (422, 409 or any other) was about the old head: try again on the new one, counted in TRIES.
      if (now !== head) continue;
      // main is unchanged: a status GitHub gave (a 422 is a rule on the branch) is a definite refusal of this write.
      const definite = e instanceof ProviderError && (e.code === "http" || e.code === "no-token");
      if (definite || !(e instanceof ProviderError)) throw e;
      throw new ProviderError("github", "network", "github ref update not confirmed; the next run reads main again");
    }
    // Codex PR514-r2: a 2xx reply is not proof that `main` moved (the core step checks the same). Unconfirmed is a
    // network-kind error: the next run reads `main` again and finds the files there, or commits them again.
    if ((await readMain(repo)) !== commit) throw new ProviderError("github", "network", "github main not yet showing the project files");
    return { commit, changed: true };
  }
  throw new ProjectFilesError("main_moved");
}

/** What the step commits: the text KK approved (null: that version has none), and the standard's files by path. */
export interface ProjectTexts { requirements: string | null; standards: Readonly<Record<string, string>> }
export const PROJECT_FILES_STEP = "github/project_files";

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
      // F1: final, before any write. The stored text never changes (S5-c2-c2-a), so trying again cannot help.
      if (looksLikeSecret(t.requirements)) throw new StepError(PROJECT_FILES_STEP, "requirements_contain_secret", false, true, "the approved requirements look like they hold a secret");
      try {
        const { commit } = await commitProjectFiles(repo, { ...t.standards, "docs/requirements.md": t.requirements }, "DevOS: approved requirements and build standard", assertLock);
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
