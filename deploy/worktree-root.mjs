// M3.3-c2-b-2d (docs/modules/M3.3.md, decision 20, "Who makes the worktree root"): compose's one-shot service
// `worktree-root` runs this as root at each deploy. It gives the folder that the sandboxes work in to user 1000 alone (the
// user of the DevOS containers and of every sandbox), because Docker makes a missing one as root's.
import { chmodSync, chownSync, lstatSync, readdirSync } from "node:fs";
import { pathToFileURL } from "node:url";

export const ROOT = "/srv/devos/worktrees";
const OWNER = 1000;

/**
 * "ready", or a fixed code for a folder it leaves as it is. Only a folder that is already `owner`'s, or an empty one of
 * root's (Docker has just made it), is touched: if the host's path ever leads to something else, that keeps its owner.
 */
export function prepare(root, owner = OWNER, fs = { chmodSync, chownSync, lstatSync, readdirSync }) {
  try {
    const st = fs.lstatSync(root);
    if (!st.isDirectory()) return "not-a-directory";
    if (st.uid !== owner && st.uid !== 0) return "another-owner";
    if (st.uid !== owner && fs.readdirSync(root).length > 0) return "not-empty";
    if ((st.mode & 0o7777) !== 0o700) fs.chmodSync(root, 0o700);
    if (st.uid !== owner || st.gid !== owner) fs.chownSync(root, owner, owner);
    return "ready";
  } catch {
    return "failed";
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  // Always exit 0: without the folder only the Tester gives no result (`checkout-failed`), and a deploy must not fail for it.
  console.log(JSON.stringify({ ts: new Date().toISOString(), level: "info", msg: "worktree-root", code: prepare(ROOT) }));
}
