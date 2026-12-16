// S5-c2-c2-b-2 (docs/modules/S5.md, rule 23): the build standard's files that DevOS puts in every project's repo, read from
// this build of DevOS (the image's /app/docs/standards, Dockerfile). Read once at start-up: they change only with a deploy.
import { readFileSync, readdirSync } from "node:fs";

const MODULE_FILE = /^(?:F[1-3]|SM-(?:\d\d|C\d))\.md$/;

/** Their texts by path in the repo. Throws when the index, a floor module or every selectable module is missing. */
export function readStandardFiles(root: URL): Record<string, string> {
  const out: Record<string, string> = {};
  const add = (path: string): void => {
    const text = readFileSync(new URL(path, root), "utf8");
    if (!text) throw new Error("standard-file-empty");
    out[path] = text;
  };
  add("docs/standards/index.md");
  const modules = readdirSync(new URL("docs/standards/modules/", root)).filter((f) => MODULE_FILE.test(f)).sort();
  if (!["F1.md", "F2.md", "F3.md"].every((f) => modules.includes(f)) || modules.length === 3) throw new Error("standard-files-incomplete");
  for (const f of modules) add(`docs/standards/modules/${f}`);
  return out;
}
