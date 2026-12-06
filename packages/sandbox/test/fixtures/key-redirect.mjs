// Test-only preload for the AT6 entry-point case (design note "The entry point's success path is run", Codex PR374-r3).
// The built `dist/proxy-main.js` reads its key from the fixed KEY_FILE, which exists only inside the proxy image. This
// preload redirects reads of that one path to the file named by DEVOS_TEST_KEY_REDIRECT, then removes that variable, so
// the entry point runs unchanged with its own constants. Nothing in `src/` knows about it.
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";

const FROM = "/run/devos/model-key";
const to = process.env.DEVOS_TEST_KEY_REDIRECT;
delete process.env.DEVOS_TEST_KEY_REDIRECT;
if (to) {
  const real = fs.readFileSync;
  fs.readFileSync = function readFileSync(p, ...rest) { return real.call(this, p === FROM ? to : p, ...rest); };
  syncBuiltinESMExports();
}
