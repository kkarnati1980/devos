// M3.4-c3-b-3c-2b: the installer's second half, started by scripts/server/install-reviewd.sh with the new build's own node.
// It prints one line, and exits 0 only when the new build serves.
import { realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { InstallError, installReviewd } from "./install.js";

process.umask(0o022);
try {
  const build = join(dirname(realpathSync(fileURLToPath(import.meta.url))), "../..");
  const { socketGid } = await installReviewd({ id: basename(build) });
  console.log(`reviewd-installed build=${basename(build)} socket-gid=${socketGid}`);
} catch (e) {
  const f = e instanceof InstallError ? e : new InstallError("unknown", "unknown");
  console.error(`reviewd-install-failed ${f.reason} live=${f.live}`);
  process.exitCode = 1;
}
