// M3.1-d1 (docs/modules/M3.1.md, decision 10, AT12 and AT13; ADR-0008 §3): the output archive. Two halves that share only the
// header line: `OutputArchive` keeps a command's exact output inside the run (d2's tools use it there), and `archiveView`
// shortens old outputs in a model request (d2 calls it in the proxy). Nothing calls either one yet.
import { createHash, randomBytes } from "node:crypto";
import { closeSync, constants, fchmodSync, fstatSync, mkdirSync, openSync, readSync, renameSync, rmSync, writeSync } from "node:fs";

/** Output over this many bytes is archived; at or under it, it is an ordinary tool result. */
export const ARCHIVE_OVER = 10 * 1024;
/** An archived output is shown in full for this many model requests. */
export const FULL_REQUESTS = 2;
/** One output, and all of a run's outputs: together they stay under half of the sandbox's 512 MB `/tmp`. */
export const MAX_ARTIFACT = 32 * 2 ** 20;
export const MAX_ARCHIVE = 192 * 2 ** 20;
/** What one tool answer returns at most. */
export const MAX_PAGE = 64 * 1024;
export const MAX_MATCHES = 200;
const MAX_LINE = 500;
const MAX_PATTERN = 256;
/** Each excerpt, in UTF-16 units. */
const EXCERPT = 1024;

const HANDLE = /^[0-9a-f]{64}$/;
/** The first line of an archived output's tool result, and everything after it. */
const HEADED = /^\[devos-output sha256:([0-9a-f]{64}) bytes:(0|[1-9][0-9]{0,9})\]\n/;

const sha256 = (b: Buffer): string => createHash("sha256").update(b).digest("hex");

export interface Stored { handle: string; bytes: number }
export interface Page { data: Buffer; offset: number; bytes: number; /** Where the next page starts, or null at the end. */ next: number | null }
/**
 * One matching line: where it starts, its number (from 1), its length in bytes, where in the output its first match is, and
 * its text. A line over `MAX_LINE` bytes is `cut`: `text` is then the part from the match on, and `page` has the exact bytes.
 */
export interface Match { offset: number; line: number; bytes: number; at: number; cut: boolean; text: string }
/** Why an output was not archived: nothing to do, over a limit, or the file could not be written. */
export type NotStored = "small" | "limit" | "failed";
export interface Matches { matches: Match[]; /** True when there were more than `MAX_MATCHES`. */ more: boolean }

/**
 * The run's own store: one file per output, named by its SHA-256, in a directory of the sandbox that ends with the run. The
 * sandbox's commands run as the same user and could change a file, so every read hashes the whole file again: what `page` and
 * `grep` return is the stored output or nothing (null).
 */
export class OutputArchive {
  readonly #root: string;
  readonly #kept = new Map<string, number>();
  #total = 0;
  constructor(root: string) {
    this.#root = root;
    mkdirSync(root, { recursive: true, mode: 0o700 });
  }

  /** Keeps `output` and returns its handle, or says why it did not. */
  put(output: Buffer): Stored | NotStored {
    if (output.length <= ARCHIVE_OVER) return "small";
    if (output.length > MAX_ARTIFACT) return "limit";
    const handle = sha256(output);
    if (this.#kept.has(handle) && this.#read(handle) !== null) return { handle, bytes: output.length };
    const grows = this.#kept.has(handle) ? 0 : output.length;
    if (this.#total + grows > MAX_ARCHIVE) return "limit";
    const tmp = `${this.#root}/.${randomBytes(8).toString("hex")}`;
    try {
      const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      try {
        for (let at = 0; at < output.length;) at += writeSync(fd, output, at);
        fchmodSync(fd, 0o400);
      } finally { closeSync(fd); }
      renameSync(tmp, `${this.#root}/${handle}`);
    } catch {
      try { rmSync(tmp, { force: true }); } catch { /* the run's directory ends with the run */ }
      return "failed";
    }
    this.#kept.set(handle, output.length);
    this.#total += grows;
    return { handle, bytes: output.length };
  }

  /** `length` bytes from `offset` (at most `MAX_PAGE`); joined in order, the pages are the stored output byte for byte. */
  page(handle: string, offset = 0, length = MAX_PAGE): Page | null {
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length < 1) return null;
    const all = this.#read(handle);
    if (all === null || offset > all.length) return null;
    const end = Math.min(all.length, offset + Math.min(length, MAX_PAGE));
    return { data: Buffer.from(all.subarray(offset, end)), offset, bytes: all.length, next: end < all.length ? end : null };
  }

  /**
   * The lines that hold `text`, a fixed string of at most `MAX_PATTERN` bytes. It is not a pattern, so the search has no
   * backtracking; its worst case is the output's size times the string's.
   */
  grep(handle: string, text: string): Matches | null {
    const want = Buffer.from(text, "utf8");
    if (want.length === 0 || want.length > MAX_PATTERN || want.includes(0x0a)) return null;
    const all = this.#read(handle);
    if (all === null) return null;
    const matches: Match[] = [];
    let counted = 0;
    let line = 1;
    for (let at = all.indexOf(want); at !== -1;) {
      const start = all.lastIndexOf(0x0a, at) + 1;
      const nl = all.indexOf(0x0a, at);
      const end = nl === -1 ? all.length : nl;
      if (matches.length === MAX_MATCHES) return { matches, more: true };
      for (let i = all.indexOf(0x0a, counted); i !== -1 && i < start; i = all.indexOf(0x0a, i + 1)) line++;
      counted = start;
      const cut = end - start > MAX_LINE;
      // A cut starts and ends between characters, and moves inwards, so it never loses the match: it never falls on a UTF-8 continuation byte (at most 3 in a row).
      const edge = (i: number, step: number): number => { for (let n = 0; n < 3 && i > start && i < end && ((all[i] as number) & 0xc0) === 0x80; n++) i += step; return i; };
      const from = cut ? edge(Math.max(start, Math.min(at, end - MAX_LINE)), 1) : start;
      const to = cut ? edge(Math.min(end, from + MAX_LINE), -1) : end;
      matches.push({ offset: start, line, bytes: end - start, at, cut, text: all.subarray(from, to).toString("utf8") });
      at = nl === -1 ? -1 : all.indexOf(want, end + 1);
    }
    return { matches, more: false };
  }

  /** The whole output, proved by its hash; null for a handle this archive did not give, or a file that is not that output. */
  #read(handle: string): Buffer | null {
    if (!HANDLE.test(handle)) return null;
    const bytes = this.#kept.get(handle);
    if (bytes === undefined) return null;
    try {
      const fd = openSync(`${this.#root}/${handle}`, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const st = fstatSync(fd);
        if (!st.isFile() || st.size !== bytes) return null;
        const b = Buffer.alloc(bytes);
        for (let at = 0; at < bytes;) {
          const n = readSync(fd, b, at, bytes - at, at);
          if (n === 0) return null;
          at += n;
        }
        return sha256(b) === handle ? b : null;
      } finally { closeSync(fd); }
    } catch { return null; }
  }
}

/** The tool result's text for an archived output: the header line, then the output in full. */
export function archivedText(s: Stored, output: Buffer): string {
  return `[devos-output sha256:${s.handle} bytes:${s.bytes}]\n${output.toString("utf8")}`;
}

/** Cuts without leaving half of a surrogate pair at the cut. */
const head = (t: string): string => t.slice(0, EXCERPT).replace(/[\ud800-\udbff]$/, "");
const tail = (t: string): string => t.slice(-EXCERPT).replace(/^[\udc00-\udfff]/, "");

function shortened(text: string): string | null {
  const m = HEADED.exec(text);
  if (m === null) return null;
  const body = text.slice(m[0].length);
  if (Buffer.byteLength(body, "utf8") <= ARCHIVE_OVER) return null;
  return `${m[0]}[shown in full for ${FULL_REQUESTS} requests; now its start and its end. artifact_page and artifact_grep read the rest by this sha256]\n${head(body)}\n[...]\n${tail(body)}`;
}

/**
 * Shortens, in a parsed model request, every archived output that two requests have already carried in full. It needs no memory
 * of earlier requests: the agent sends its whole history each time, and each answered request adds one assistant turn after
 * the output, so the turns after it are the requests that showed it. The result depends on the request only, so a retry gives the
 * same bytes, and an output changes form once. A block that is not exactly a headed text result is left as it is.
 * Returns how many outputs were shortened; `value` is changed in place (it is the proxy's own parsed copy).
 */
export function archiveView(value: Record<string, unknown>): number {
  if (!Array.isArray(value.messages)) return 0;
  let changed = 0;
  let turns = 0;
  let later: unknown = null;
  for (const m of [...(value.messages as unknown[])].reverse()) {
    if (typeof m !== "object" || m === null) continue;
    const { role, content } = m as { role?: unknown; content?: unknown };
    // Messages of one role in a row are one turn to the API.
    if (role === "assistant" && later !== "assistant") turns++;
    later = role;
    if (role !== "user" || turns < FULL_REQUESTS || !Array.isArray(content)) continue;
    for (const b of content as unknown[]) {
      if (typeof b !== "object" || b === null || (b as { type?: unknown }).type !== "tool_result") continue;
      const r = b as { content?: unknown };
      // A tool result is a string, or a list of blocks; an archived output is its only block.
      const only: unknown = Array.isArray(r.content) && r.content.length === 1 ? r.content[0] : null;
      const t = typeof only === "object" && only !== null && (only as { type?: unknown }).type === "text" ? (only as { text?: unknown }) : null;
      const text = typeof r.content === "string" ? r.content : t?.text;
      const short = typeof text === "string" ? shortened(text) : null;
      if (short === null) continue;
      if (t === null) r.content = short; else t.text = short;
      changed++;
    }
  }
  return changed;
}
