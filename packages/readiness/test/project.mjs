// Projects made by S3's `apply`, with a history, for the scans' tests.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after } from "node:test";
import { apply } from "../../../scripts/template/apply.mjs";

export const root = mkdtempSync(join(tmpdir(), "s6b-"));
after(() => rmSync(root, { recursive: true, force: true }));

let n = 0;
/** A project from the template; `steps` change it, one commit each. Returns a bare clone and the newest commit. */
export function project({ select = [], steps = [] } = {}) {
  const dir = join(root, `p${n += 1}`), bare = `${dir}.git`;
  const r = apply({ out: dir, select, sha: "test" });
  assert.equal(r.code, 0, r.error);
  const git = (...a) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.com", ...a], { encoding: "utf8", timeout: 30_000, stdio: ["ignore", "pipe", "pipe"] }).trim();
  const commit = () => { git("add", "-A", "-f"); if (git("diff", "--cached", "--name-only")) git("commit", "-qm", "step"); };
  git("init", "-q", "-b", "main");
  commit();
  const put = (f, s) => { mkdirSync(dirname(join(dir, f)), { recursive: true }); writeFileSync(join(dir, f), s); };
  for (const s of steps) { s({ dir, put, git, commit, drop: (f) => rmSync(join(dir, f), { recursive: true }) }); commit(); }
  execFileSync("git", ["clone", "-q", "--bare", dir, bare], { timeout: 30_000 });
  return { repo: bare, sha: git("rev-parse", "HEAD"), dir };
}
