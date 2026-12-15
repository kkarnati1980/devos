// M3.5-b (docs/modules/M3.5.md, decisions 1 and 12): the two GitHub writes of the preview pipeline, and the one read
// they rest on. No checkout, no retry of a write: a write whose answer is lost is settled by reading, or by the next tick.

/** What is used of `@devos/provision`'s `Transport`: fixed origin, a timeout per call, only reads retried. */
export interface ReleaseHttp {
  get<T>(path: string): Promise<{ status: number; body: T | null }>;
  write<T>(method: "POST" | "PATCH", path: string, body: unknown): Promise<{ status: number; body: T }>;
}

/** GitHub answered something this code cannot act on. It carries no text from the answer. */
export class ReleaseGitHubError extends Error {
  constructor(readonly what: string, readonly status: number) {
    super(`github ${what}: unexpected answer (${status})`);
    this.name = "ReleaseGitHubError";
  }
}

export type TakeMain = { result: "updated"; head: string } | { result: "unchanged" } | { result: "conflict" };
/** `main_moved`: somebody else moved `main`. `refused`: GitHub answered 422 and `main` did not move. Both end the merge. */
export type MoveMain = "moved" | "main_moved" | "refused";

const SHA = /^[0-9a-f]{40}$/;
const NAME = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,99})$/;
/** M3.2's `branchFor`: a module's branch, so `main` itself can never be the target of `takeMain`. */
const BRANCH = /^build\/[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const isSha = (v: unknown): v is string => typeof v === "string" && SHA.test(v);
const statusOf = (e: unknown): unknown => (e as { status?: unknown } | null)?.status;

export class ReleaseRepo {
  private readonly base: string;
  constructor(private readonly http: ReleaseHttp, owner: string, repo: string) {
    if (!NAME.test(owner) || !NAME.test(repo)) throw new Error("release-repo-invalid");
    this.base = `/repos/${owner}/${repo}`;
  }

  private sha(v: string): string {
    if (!isSha(v)) throw new Error("release-sha-invalid");
    return v;
  }

  async main(): Promise<string> {
    const r = await this.http.get<{ object?: { type?: unknown; sha?: unknown } }>(`${this.base}/git/ref/heads/main`);
    const o = r.body?.object;
    if (r.status !== 200 || o?.type !== "commit" || !isSha(o.sha)) throw new ReleaseGitHubError("read main", r.status);
    return o.sha;
  }

  /** Whether `main` is an ancestor of `head`, or is `head`. The second page is asked for because only the first lists files. */
  async hasMain(main: string, head: string): Promise<boolean> {
    const r = await this.http.get<{ status?: unknown }>(`${this.base}/compare/${this.sha(main)}...${this.sha(head)}?per_page=1&page=2`);
    const s = r.body?.status;
    if (r.status !== 200 || !["ahead", "identical", "behind", "diverged"].includes(s as string)) throw new ReleaseGitHubError("compare", r.status);
    return s === "ahead" || s === "identical";
  }

  /** Merges `main`'s commit into a module's branch. A lost answer throws; the next tick reads the branch again. */
  async takeMain(branch: string, main: string): Promise<TakeMain> {
    if (!BRANCH.test(branch)) throw new Error("release-branch-invalid");
    let r: { status: number; body: { sha?: unknown } | null };
    try {
      r = await this.http.write<{ sha?: unknown } | null>("POST", `${this.base}/merges`, { base: branch, head: this.sha(main), commit_message: `Take main into ${branch}` });
    } catch (e) {
      if (statusOf(e) === 409) return { result: "conflict" };
      throw e;
    }
    if (r.status === 204) return { result: "unchanged" };
    if (r.status !== 201 || !isSha(r.body?.sha)) throw new ReleaseGitHubError("take main", r.status);
    return { result: "updated", head: r.body.sha };
  }

  /**
   * Finishes an open merge: fast-forwards `main` from the commit the merge was decided on to `sha`. Safe to call again.
   * It throws only while the outcome is not known, and then the merge stays open.
   */
  async moveMain(from: string, sha: string): Promise<MoveMain> {
    this.sha(sha);
    const now = await this.main();
    if (now === sha) return "moved";
    if (now !== this.sha(from)) return "main_moved";
    let r: { body: { object?: { sha?: unknown } } | null };
    try {
      r = await this.http.write("PATCH", `${this.base}/git/refs/heads/main`, { sha, force: false });
    } catch (e) {
      const after = await this.main();
      if (after === sha) return "moved";
      if (after !== from) return "main_moved";
      if (statusOf(e) === 422) return "refused";
      throw e;
    }
    // GitHub names the commit it moved `main` to. It counts also when somebody moves `main` on right after.
    if (r.body?.object?.sha !== sha && (await this.main()) !== sha) throw new ReleaseGitHubError("move main", 200);
    return "moved";
  }
}
