// S5-c2-c2-b-2 (docs/modules/S5.md, rule 23): the build standard's files that DevOS puts in every project's repo, read from
// this build of DevOS (the image's /app/docs/standards, Dockerfile). Read once at start-up: they change only with a deploy.
import { readFileSync } from "node:fs";

const INDEX = "docs/standards/index.md";
/** A module's row in the generated index. */
const ROW = /^\| (F[1-3]|SM-(?:\d\d|C\d)) \|/gm;

/** Their texts by path in the repo: the index, and each module it lists. Throws when one of them is missing or empty. */
export function readStandardFiles(root: URL): Record<string, string> {
  const out: Record<string, string> = {};
  const add = (path: string): string => {
    const text = readFileSync(new URL(path, root), "utf8");
    if (!text) throw new Error("standard-file-empty");
    out[path] = text;
    return text;
  };
  const ids = [...add(INDEX).matchAll(ROW)].map((m) => m[1]!);
  if (ids.length === 0) throw new Error("standard-index-unreadable");
  for (const id of ids) add(`docs/standards/modules/${id}.md`);
  return out;
}
