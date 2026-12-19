// S5-c2-c2-b-2 (docs/modules/S5.md, rule 23): the build standard's files that DevOS puts in every project's repo, read from
// this build of DevOS (the image's /app/docs/standards, Dockerfile). Read once at start-up: they change only with a deploy.
import { readFileSync } from "node:fs";

const INDEX = "docs/standards/index.md";
const CATALOGUE = "docs/standards/build-standard.yaml";
/** A module's row in the generated index. */
const ROW = /^\| (F[1-3]|SM-(?:\d\d|C\d)) \|/gm;
/** A module of the catalogue: `  - id: <id>` directly under `modules:` (the schema's layout, `pnpm check:standard`). */
const MODULE = /^ {2}- id: (\S+)[ \t]*$/gm;
const FLOOR = ["F1", "F2", "F3"];

/**
 * Their texts by path in the repo: the index, and each module of the catalogue. Codex PR514-r1 (AT-c17): the index must
 * list exactly the catalogue's modules, the floor among them, so a truncated or stale index is refused, not committed.
 * Throws when a file is missing or empty, or when the index and the catalogue disagree.
 */
export function readStandardFiles(root: URL): Record<string, string> {
  const out: Record<string, string> = {};
  const read = (path: string): string => {
    const text = readFileSync(new URL(path, root), "utf8");
    if (!text) throw new Error("standard-file-empty");
    return text;
  };
  const index = read(INDEX);
  out[INDEX] = index;
  const ids = [...index.matchAll(ROW)].map((m) => m[1]!);
  if (ids.length === 0) throw new Error("standard-index-unreadable");
  const catalogue = [...read(CATALOGUE).matchAll(MODULE)].map((m) => m[1]!);
  const same = (a: string[], b: string[]) => a.length === b.length && [...a].sort().every((x, i) => x === [...b].sort()[i]);
  if (new Set(ids).size !== ids.length || !same(ids, catalogue) || !FLOOR.every((f) => catalogue.includes(f))) throw new Error("standard-index-incomplete");
  for (const id of ids) out[`docs/standards/modules/${id}.md`] = read(`docs/standards/modules/${id}.md`);
  return out;
}
