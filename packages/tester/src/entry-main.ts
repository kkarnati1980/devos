// The tester role image's entry point (docs/modules/M3.3.md, decision 13). `/work` unless a test names another folder.
import { runEntry } from "./entry.js";

// 125: the entry itself failed, before any command ran.
process.exit(await runEntry(process.argv[2] ?? "/work").catch(() => 125));
