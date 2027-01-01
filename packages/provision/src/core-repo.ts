// M2.4-b (docs/modules/M2.4.md, decision 8 and its M2.4-b build notes): push the S3 core to the project repo as
// one commit through the Git Data API (blobs → tree → commit → refs/heads/main). No git binary, no credentials on
// disk, never a force-push. Re-run: `main` whose tree equals the core is adopted; `main` with other content is left
// alone and the step fails `name_conflict` (KK decides, M2.4-d raises the card).

import type { GitHubClient } from "./github.js";
import { ProviderError, type Transport } from "./http.js";
import { PROJECT_FILE, TEMPLATE_MANIFEST, assertRepoPath, blobSha, type RepoFile } from "./repo-content.js";
import { StepError, type Found, type StepSpec } from "./runner.js";

const NAME_RE = /^[A-Za-z0-9._-]{1,100}$/;
const SHA_RE = /^[0-9a-f]{40}$/;
/** The DevOS-generated deploy Compose files (M2.4-c2c2, `deploy/compose.<env>.devos.yaml`). */
export const DEPLOY_COMPOSE_RE = /^deploy\/compose\.(preview|production)\.devos\.yaml$/;

interface TreeEntry { path: string; mode: string; type: string; sha: string; size?: number }

const badResponse = (what: string, status?: number): ProviderError =>
  new ProviderError("github", "bad-response", `github ${what} returned an unexpected response`, status);

const sha = (v: unknown, what: string, status?: number): string => {
  if (typeof v !== "string" || !SHA_RE.test(v)) throw badResponse(what, status);
  return v;
};

/** A 409 "Git Repository is empty": GitHub's answer to ref reads and Git Data writes on a repo with no commits. */
const isEmptyRepo = (e: unknown): boolean => e instanceof ProviderError && e.code === "http" && e.status === 409;

export class CoreRepo {
  private readonly base: string;
  constructor(private readonly http: Transport, owner: string, repo: string) {
    if (!NAME_RE.test(owner) || !NAME_RE.test(repo)) throw new Error("github-name-invalid");
    this.base = `/repos/${owner}/${repo}`;
  }

  /**
   * The commit `main` points at; "empty" when GitHub says the repo has no commits (409), null when the branch does
   * not exist (404). Any other answer is inconclusive (a `bad-response`), never "absent" (Codex PR44-r1 pattern).
   */
  async mainHead(): Promise<string | null | "empty"> {
    try {
      const r = await this.http.get<{ object?: { sha?: unknown; type?: unknown } }>(`${this.base}/git/ref/heads/main`);
      if (r.status === 404) return null;
      if (r.status !== 200 || !r.body || r.body.object?.type !== "commit") throw badResponse("GET git/ref/heads/main", r.status);
      return sha(r.body.object.sha, "GET git/ref/heads/main", r.status);
    } catch (e) {
      if (isEmptyRepo(e)) return "empty";
      throw e;
    }
  }

  async blobContent(id: string): Promise<Buffer> {
    const r = await this.http.get<{ content?: unknown; encoding?: unknown }>(`${this.base}/git/blobs/${sha(id, "blob id")}`);
    if (r.status !== 200 || !r.body || r.body.encoding !== "base64" || typeof r.body.content !== "string") throw badResponse("GET git/blobs", r.status);
    const buf = Buffer.from(r.body.content.replace(/\s/g, ""), "base64");
    if (blobSha(buf) !== id) throw badResponse("GET git/blobs (content does not match its id)", r.status);
    return buf;
  }

  /** The id of a commit's tree. */
  async treeId(commit: string): Promise<string> {
    const c = await this.http.get<{ tree?: { sha?: unknown } }>(`${this.base}/git/commits/${sha(commit, "commit id")}`);
    if (c.status !== 200 || !c.body) throw badResponse("GET git/commits", c.status);
    return sha(c.body.tree?.sha, "GET git/commits", c.status);
  }

  /** Every blob of a commit's tree, by path. A truncated listing is inconclusive, never "different". */
  async treeOf(commit: string): Promise<Map<string, { mode: string; sha: string; size?: number }>> {
    const tree = await this.treeId(commit);
    const t = await this.http.get<{ tree?: unknown; truncated?: unknown }>(`${this.base}/git/trees/${tree}?recursive=1`);
    if (t.status !== 200 || !t.body || !Array.isArray(t.body.tree) || t.body.truncated !== false) throw badResponse("GET git/trees", t.status);
    const out = new Map<string, { mode: string; sha: string; size?: number }>();
    for (const x of t.body.tree as unknown[]) {
      const e = x as Partial<TreeEntry> | null;
      if (!e || typeof e !== "object" || typeof e.path !== "string" || typeof e.type !== "string" || typeof e.mode !== "string") {
        throw badResponse("GET git/trees", t.status);
      }
      if (e.type === "tree") continue;
      // A blob's size, when GitHub gives it, lets a reader refuse a file too large to read before reading it (S5, F3).
      const size = typeof e.size === "number" && Number.isSafeInteger(e.size) && e.size >= 0 ? e.size : undefined;
      out.set(e.path, { mode: e.mode, sha: sha(e.sha, "GET git/trees", t.status), ...(size === undefined ? {} : { size }) });
    }
    return out;
  }

  async createBlob(f: RepoFile): Promise<string> {
    const r = await this.http.write<{ sha?: unknown }>("POST", `${this.base}/git/blobs`, { content: f.content.toString("base64"), encoding: "base64" });
    const got = sha(r.body?.sha, "POST git/blobs", r.status);
    if (got !== f.sha) throw badResponse("POST git/blobs (blob id differs from the content hash)", r.status);
    return got;
  }

  async createTree(files: RepoFile[]): Promise<string> {
    const r = await this.http.write<{ sha?: unknown }>("POST", `${this.base}/git/trees`, {
      tree: files.map((f) => ({ path: f.path, mode: f.mode, type: "blob", sha: f.sha })),
    });
    return sha(r.body?.sha, "POST git/trees", r.status);
  }

  /** A full tree from existing entries plus new blobs (M2.4-c2c2: the deploy Compose files on top of `main`). */
  async createTreeEntries(entries: { path: string; mode: string; sha: string }[]): Promise<string> {
    for (const e of entries) assertRepoPath(e.path);
    const r = await this.http.write<{ sha?: unknown }>("POST", `${this.base}/git/trees`, {
      tree: entries.map((e) => ({ path: e.path, mode: e.mode, type: "blob", sha: sha(e.sha, "tree entry") })),
    });
    return sha(r.body?.sha, "POST git/trees", r.status);
  }

  /** The tree `base` with these files put in it; every other entry stays as it is, whatever its name or kind. */
  async createTreeOn(base: string, files: readonly RepoFile[]): Promise<string> {
    for (const f of files) assertRepoPath(f.path);
    const r = await this.http.write<{ sha?: unknown }>("POST", `${this.base}/git/trees`, {
      base_tree: sha(base, "base tree"),
      tree: files.map((f) => ({ path: f.path, mode: f.mode, type: "blob", sha: f.sha })),
    });
    return sha(r.body?.sha, "POST git/trees", r.status);
  }

  async createCommit(message: string, tree: string, parents: string[]): Promise<string> {
    const r = await this.http.write<{ sha?: unknown }>("POST", `${this.base}/git/commits`, { message, tree, parents });
    return sha(r.body?.sha, "POST git/commits", r.status);
  }

  async createMain(commit: string): Promise<void> {
    await this.http.write("POST", `${this.base}/git/refs`, { ref: "refs/heads/main", sha: commit });
  }

  /** Fast-forward only (`force: false`): GitHub refuses with 422 if `main` moved. */
  async fastForwardMain(commit: string): Promise<void> {
    await this.http.write("PATCH", `${this.base}/git/refs/heads/main`, { sha: commit, force: false });
  }

  /** Contents API: the first commit on an empty repo (the Git Data API refuses empty repos with 409). */
  async bootstrap(f: RepoFile, message: string): Promise<string> {
    assertRepoPath(f.path);
    const r = await this.http.write<{ commit?: { sha?: unknown } }>("PUT", `${this.base}/contents/${f.path}`, {
      message, content: f.content.toString("base64"), branch: "main",
    });
    return sha(r.body?.commit?.sha, "PUT contents", r.status);
  }
}

type MainState = { kind: "absent" } | { kind: "empty" } | { kind: "core"; head: string } | { kind: "bootstrap"; head: string } | { kind: "other"; head: string };

/** The manifest without `devosSha`: a redeploy between two runs changes only that field (pre-review r1). */
const manifestKey = (content: Buffer): string | null => {
  try {
    const m = JSON.parse(content.toString("utf8")) as Record<string, unknown>;
    if (m.template !== "golden-path" || !Array.isArray(m.selected) || m.selected.length || !Array.isArray(m.applied) || m.applied.length) return null;
    const { devosSha: _ignored, ...rest } = m;
    return JSON.stringify(Object.keys(rest).sort().map((k) => [k, rest[k]]));
  } catch {
    return null;
  }
};

/**
 * Compares `main` with the core. Every file but `.devos/template.json` must match exactly (paths, modes, blob ids);
 * the manifest must be a core-only golden-path manifest, equal to ours apart from `devosSha`, so a push made by an
 * earlier DevOS build is still recognised as ours. Only the manifest present = our bootstrap commit.
 */
export async function mainState(repo: CoreRepo, files: RepoFile[]): Promise<MainState> {
  const head = await repo.mainHead();
  if (head === null) return { kind: "absent" };
  if (head === "empty") return { kind: "empty" };
  const tree = await repo.treeOf(head);
  const manifest = files.find((f) => f.path === TEMPLATE_MANIFEST)!;
  const got = tree.get(TEMPLATE_MANIFEST);
  let manifestOk = false;
  if (got && got.mode === manifest.mode) {
    manifestOk = got.sha === manifest.sha || (manifestKey(await repo.blobContent(got.sha)) ?? "x") === manifestKey(manifest.content);
  }
  const rest = files.filter((f) => f !== manifest);
  // M2.4-c2c2: the generated deploy Compose files sit on top of the core, so a lost journal still sees the core. So do the
  // files DevOS writes for the project (S5-c2-c2-b).
  const size = [...tree.keys()].filter((k) => !(DEPLOY_COMPOSE_RE.test(k) || PROJECT_FILE.test(k)) || files.some((f) => f.path === k)).length;
  if (manifestOk && size === files.length && rest.every((f) => tree.get(f.path)?.sha === f.sha && tree.get(f.path)?.mode === f.mode)) {
    return { kind: "core", head };
  }
  if (manifestOk && tree.size === 1) return { kind: "bootstrap", head };
  return { kind: "other", head };
}

/**
 * The `github/core` step: runs after `github/repo` (which proved the repo is private and carries this project's
 * marker). External id: the commit `main` points at. Journalled but not an inventory row (`inventory: false`):
 * the commit is deleted with the repo.
 */
export function githubCoreStep(
  gh: GitHubClient,
  p: { slug: string },
  owner: string,
  files: RepoFile[],
  version: string,
  /** Re-checks the project lock before each ref-moving write (as c1 does after its reads, Codex PR50-r1). */
  assertLock: () => Promise<void>,
): StepSpec {
  if (!files.some((f) => f.path === TEMPLATE_MANIFEST)) throw new Error("template-manifest-missing");
  for (const f of files) assertRepoPath(f.path);
  const repoName = `devos-${p.slug}`;
  const repo = new CoreRepo(gh.http, owner, repoName);
  const name = `${owner}/${repoName}@main`;
  const message = `DevOS: golden-path core ${version}`.replace(/[\r\n]/g, " ").slice(0, 200);
  return {
    key: "github/core",
    provider: "github",
    kind: "core_commit",
    name,
    action: "provision.github.core",
    inventory: false,
    lookup: async () => {
      const s = await mainState(repo, files);
      if (s.kind === "core") return { externalId: s.head, name, owned: true };
      // `other`: never adopted, never overwritten → name_conflict. `bootstrap`: our half-done push, finished by create.
      if (s.kind === "other") return { externalId: s.head, name, owned: false };
      return null;
    },
    create: async (): Promise<Found> => {
      let s = await mainState(repo, files);
      if (s.kind === "core") return { externalId: s.head, name, owned: true };
      if (s.kind === "other") {
        throw new StepError("github/core", "name_conflict", false, true, `${name} already has content that is not the template core`);
      }
      const manifest = files.find((f) => f.path === TEMPLATE_MANIFEST)!;
      // Empty repo: one Contents API commit holding only `.devos/template.json`, then the full core on top.
      const boot = async (): Promise<string> => {
        await assertLock();
        return repo.bootstrap(manifest, `${message} (bootstrap)`);
      };
      let parent = s.kind === "bootstrap" ? s.head : s.kind === "empty" ? await boot() : null;
      let blobsDone = false;
      if (!parent) {
        try {
          for (const f of files) await repo.createBlob(f);
          blobsDone = true;
        } catch (e) {
          if (!isEmptyRepo(e)) throw e;
          parent = await boot();
        }
      }
      let tree: string;
      let commit: string;
      try {
        if (!blobsDone) for (const f of files) await repo.createBlob(f);
        tree = await repo.createTree(files);
        commit = await repo.createCommit(message, tree, parent ? [parent] : []);
      } catch (e) {
        // GitHub can still call the repo empty just after the bootstrap commit: transient, the next run goes on
        // from the bootstrap (pre-review r2).
        if (isEmptyRepo(e)) throw new ProviderError("github", "network", "github Git Data: repo still reported empty after the bootstrap");
        throw e;
      }
      await assertLock();
      try {
        if (parent) await repo.fastForwardMain(commit);
        else await repo.createMain(commit);
      } catch (e) {
        // A ref create refused because the repo still counts as empty: the next run bootstraps first.
        if (isEmptyRepo(e)) throw new ProviderError("github", "network", "github POST git/refs: repo still empty; bootstrap on the next run");
        throw e;
      }
      s = await mainState(repo, files);
      // A stale read right after the write is not a failure of the push: transient, so the runner looks up again
      // and adopts, or ends `create_unconfirmed` (retryable), never a permanent error (pre-review r1).
      if (s.kind !== "core" || s.head !== commit) throw new ProviderError("github", "network", "github main not yet showing the core push");
      return { externalId: commit, name, owned: true };
    },
  };
}
