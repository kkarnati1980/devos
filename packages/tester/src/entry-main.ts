// The tester role image's entry point (docs/modules/M3.3.md, decision 13). `/work` and
// npm's registry unless a test names others; the image starts it with no argument.
import { runEntry } from "./entry.js";

// 125: the entry itself failed, before any command ran.
process.exit(await runEntry(process.argv[2] ?? "/work", process.argv[3]).catch(() => 125));
