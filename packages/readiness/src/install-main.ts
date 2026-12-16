// S6-c2-b-3b: the installer's second half, started by scripts/server/install-scand.sh with the new build's own node.
// It prints one line, and exits 0 only when the new build serves.
import { realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { InstallError, installScand } from "./install.js";

process.umask(0o022);
try {
  const build = join(dirname(realpathSync(fileURLToPath(import.meta.url))), "../..");
  await installScand({ id: basename(build) });
  console.log(`scand-installed build=${basename(build)}`);
} catch (e) {
  const f = e instanceof InstallError ? e : new InstallError("unknown", "unknown");
  console.error(`scand-install-failed ${f.reason} live=${f.live}`);
  process.exitCode = 1;
}
