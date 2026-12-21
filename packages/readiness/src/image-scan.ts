// S6-b-3 (docs/modules/S6.md, decision 14): DevOS's own scans of the image that was built from one commit. The image is
// never run and never unpacked: `docker save` is read as a stream, and everything in it is data.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, closeSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, posix } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGunzip, createZstdDecompress } from "node:zlib";
import { extract, type Entry as TarEntry } from "tar-stream";
import { fromRegistry, NAME, REGISTRY, VERSION } from "./change-scan.js";
import { ReadinessError } from "./index.js";
import { failed, LEAD, leaks, PIECE, privateKeys, result, RULE_ENDING, type Finding, type ScanResult } from "./source-scan.js";

export interface ImageInput {
  /** The image's id, `sha256:…`: a name could be given to another image meanwhile. */
  image: string;
  /** Ids of the base images, which DevOS pulled itself from a public registry. What they hold is public. */
  bases?: readonly string[];
  /** The names of the variables that DevOS sets on the app's server. */
  env: readonly string[];
  /** The deadline of each step (default 5 minutes). */
  timeoutMs?: number;
}
export interface ImageTools { gitleaks: string; /** For tests. */ docker?: string; fetch?: typeof fetch; /** Text that is read at most. */ maxText?: number; /** Bytes that one package's archive unpacks to at most. */ maxUnpacked?: number; /** Bytes of one image that are written to the disk at most. */ maxImage?: number }
/** F1-2 and F1-3. */
export interface ImageScans { image: ScanResult; bundle: ScanResult }

const TIMEOUT_MS = 5 * 60_000;
const ID = /^sha256:[0-9a-f]{64}$/;
/** An overlap of 3,400 bytes: a private key of 4,096 bits fits. F1-1's larger one takes twice the time, and an image holds far more than a repo. */
const STEP = 6_000;
/** Pieces per run of gitleaks: about 100 MB on the disk at a time. */
const BATCH = 10_000;
const MAX_TEXT = 1024 * 1024 * 1024;
const MAX_JSON = 16 * 1024 * 1024;
const MAX_TARBALL = 256 * 1024 * 1024;
/** A package that unpacks to more proves nothing. */
const MAX_UNPACKED = 2 * 1024 * 1024 * 1024;
/** What `docker save` may give for one image: it goes to the disk before it is read. */
export const MAX_IMAGE = 4 * 1024 * 1024 * 1024;
/** Shorter runs of printable bytes in a program hold no secret. */
const MIN_RUN = 6;
/** Files and links of an image, and findings that are counted: what the image holds must not fill this process. */
const MAX_FILES = 1_000_000;
const MAX_COUNT = 100_000;
/** What DevOS's own key rule keeps in memory at most; gitleaks's report has the same limit. */
const MAX_OWN = 64 * 1024 * 1024;
const CONFIG = "(image configuration)";

const PRINTABLE = new Uint8Array(256).map((_, b) => (b === 9 || b === 10 || b === 13 || (b >= 32 && b < 127) ? 1 : 0));
/** The printable text of a file that comes in chunks; what stands between two runs of it becomes a line break. */
class Text {
  private rest: Buffer = Buffer.alloc(0);
  push(chunk: Buffer, last = false): Buffer {
    const b = this.rest.length > 0 ? Buffer.concat([this.rest, chunk]) : chunk, out = Buffer.allocUnsafe(b.length + 1);
    let n = 0, from = 0;
    for (let i = 0; i <= b.length; i += 1) {
      if (i < b.length && PRINTABLE[b[i]!] === 1) continue;
      // The run that the chunk's end cuts stays until it is known how long it is.
      if (i === b.length && !last && i - from < MIN_RUN) break;
      if (i - from >= MIN_RUN || (this.open && from === 0)) { n += b.copy(out, n, from, i); if (i < b.length || last) out[n++] = 10; }
      if (i === b.length) { this.open = !last && i > from; from = i; break; }
      this.open = false;
      from = i + 1;
    }
    this.rest = Buffer.from(b.subarray(from));
    return out.subarray(0, n);
  }
  /** The last chunk ended inside a run that is already given out in part. */
  private open = false;
}

interface Seen {
  path: string;
  /** Of the raw bytes; only for a file of a package. */
  sha256: string | null;
  names: Set<string> | null;
}

/** Cuts text into pieces for gitleaks, each once however often the image holds it, and remembers which files hold it. */
class Pieces {
  private readonly known = new Map<string, number>();
  readonly holders: number[][] = [];
  private waiting = 0;
  private text = 0;
  private own = 0;
  readonly files: Seen[] = [];
  /** What was found in a piece, each rule and value once; `holders` says in which files the piece is. */
  readonly hits = new Map<number, Map<string, { rule: string; match: string; secret: string }>>();
  constructor(private readonly dir: string, private readonly names: RegExp | null, private readonly tools: ImageTools, private readonly stop: number, private readonly timeoutMs?: number) { mkdirSync(join(dir, "blobs")); }
  get tooMuch(): boolean { return this.text > (this.tools.maxText ?? MAX_TEXT); }

  async add(path: string, body: AsyncIterable<Buffer>): Promise<Seen> {
    const file: Seen = { path, sha256: null, names: null }, n = this.files.push(file) - 1;
    const ending = RULE_ENDING.exec(path)?.[1]?.toLowerCase() ?? ".txt";
    const hash = PACKAGE_FILE.test(path) ? createHash("sha256") : null, text = new Text();
    let buf: Buffer = Buffer.alloc(0), first = true;
    const cut = async (last: boolean): Promise<void> => {
      while (last || buf.length >= PIECE + STEP) {
        const end = buf.length <= PIECE;
        await this.piece(n, buf.subarray(0, PIECE), ending, first, end);
        first = false;
        if (end) break;
        buf = buf.subarray(STEP);
      }
    };
    for await (const chunk of body) {
      if (Date.now() > this.stop) failed("the image was not read in time");
      hash?.update(chunk);
      const t = text.push(chunk);
      this.text += t.length;
      if (this.tooMuch) continue; // read to its end, since the rest of the layer comes after it
      buf = Buffer.concat([buf, t]);
      await cut(false);
    }
    buf = Buffer.concat([buf, text.push(Buffer.alloc(0), true)]);
    await cut(true);
    file.sha256 = hash?.digest("hex") ?? null;
    return file;
  }

  private async piece(file: number, bytes: Buffer, ending: string, first: boolean, last: boolean): Promise<void> {
    if (this.names !== null) for (const m of bytes.toString("latin1").matchAll(this.names)) {
      // At a cut the name may go on; the next piece, or the one before, holds it whole.
      if ((m.index > 0 || first) && (m.index + m[0].length < bytes.length || last)) (this.files[file]!.names ??= new Set()).add(m[0]);
    }
    const key = createHash("sha256").update(ending).update("\0").update(bytes).digest("hex"), had = this.known.get(key);
    if (had !== undefined) { if (this.holders[had]!.at(-1) !== file) this.holders[had]!.push(file); return; }
    const n = this.holders.push([file]) - 1;
    this.known.set(key, n);
    // DevOS's own rule for private keys (decision 12): gitleaks drops one that stands behind a marker and the word "false".
    // A key that runs over the cut is judged in the last piece that holds its BEGIN line. So one without an END line counts
    // whatever follows it. Its text is as long as every such piece holds, so it is the same behind any length of text.
    for (const { at, text: t, cut } of privateKeys(bytes)) if (!cut || last || at < STEP) {
      const text = Buffer.from(t.slice(0, PIECE - STEP), "latin1").toString("latin1"); // a copy: a slice would hold its whole piece
      this.own += 2 * text.length + 300; // the map's key and the text itself
      if (this.own > MAX_OWN) failed("the image holds too many private keys to list");
      (this.hits.get(n) ?? this.hits.set(n, new Map()).get(n)!).set(`private-key ${text}`, { rule: "private-key", match: text, secret: text });
    }
    writeFileSync(join(this.dir, "blobs", `${n}${ending.startsWith(".") ? "" : "."}${ending}`), Buffer.concat([Buffer.alloc(LEAD, "\n"), bytes]), { flag: "wx" });
    this.waiting += 1;
    if (this.waiting >= BATCH) await this.flush();
  }

  async flush(): Promise<void> {
    if (this.waiting === 0) return;
    for (const l of await leaks(this.tools.gitleaks, this.dir, this.timeoutMs, false)) {
      const piece = Number(/^(\d+)\./.exec(basename(l.File))?.[1] ?? "x");
      if (this.holders[piece] === undefined) failed("gitleaks named a file that it was not given");
      const had = this.hits.get(piece) ?? this.hits.set(piece, new Map()).get(piece)!;
      had.set(`${l.RuleID} ${l.Secret}`, { rule: l.RuleID, match: l.Match, secret: l.Secret });
    }
    rmSync(join(this.dir, "blobs"), { recursive: true });
    mkdirSync(join(this.dir, "blobs"));
    this.waiting = 0;
  }
}

type Image = { layers: { name: string; file: string }[]; strings: string[] };
const strings = (v: unknown): string[] => (typeof v === "string" ? [v] : v !== null && typeof v === "object" ? Object.entries(v).flatMap(([k, x]) => [...(Array.isArray(v) ? [] : [k]), ...strings(x)]) : []);

/** Every entry of a tar, in order; `use` need not read the body. */
async function entries(from: Readable, use: (e: TarEntry) => Promise<void>): Promise<void> {
  const tar = extract();
  const fed = pipeline(from, tar);
  fed.catch(() => {}); // told below, after the loop that it ends
  for await (const e of tar) { await use(e); e.resume(); }
  await fed;
}

/** Writes what `docker save` gives for one image into `dir`, and reads its list of layers and its configuration. Null: it gives more than `max` bytes. */
async function save(id: string, dir: string, docker: string, max: number, timeoutMs = TIMEOUT_MS): Promise<Image | null> {
  mkdirSync(dir);
  const { PATH, DOCKER_HOST } = process.env;
  const child = spawn(docker, ["save", id], { env: { PATH, HOME: dir, ...(DOCKER_HOST === undefined ? {} : { DOCKER_HOST }) }, stdio: ["ignore", "pipe", "ignore"] });
  // Not spawn's own `timeout`: its timer goes on, and holds the process, when the program did not start.
  const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
  const code = new Promise<number | null>((done) => { child.on("error", () => done(null)); child.on("close", done); }).finally(() => clearTimeout(timer));
  const files = new Map<string, string>();
  let size = 0;
  // Counted on its way in, so never more than `max` is on the disk.
  const counted = async function* (): AsyncGenerator<Buffer> {
    for await (const c of child.stdout) { size += (c as Buffer).length; if (size > max) throw new Error("too large"); yield c as Buffer; }
  };
  try {
    await entries(Readable.from(counted()), async (e) => {
      if (e.header.type !== "file") return;
      const to = join(dir, String(files.size)); // the names are Docker's, but no name of the tar becomes a path here
      await pipeline(e, createWriteStream(to, { flags: "wx" }));
      files.set(e.header.name, to);
    });
  } catch (e) { child.kill("SIGKILL"); if (size > max) return null; throw e; }
  if ((await code) !== 0) failed("docker save did not finish");
  const text = (name: string): unknown => JSON.parse(readFileSync(files.get(name) ?? failed("docker save left a file out"), "utf8"));
  const list = text("manifest.json") as { Config: string; Layers: string[] }[];
  if (list.length !== 1) failed("docker save gave another number of images");
  const config = text(list[0]!.Config) as { config?: { Labels?: Record<string, unknown> | null } } | null;
  // A label also as Docker shows it: some values are known as secrets only by the name before them.
  const labels = Object.entries(config?.config?.Labels ?? {}).map(([k, v]) => `${k}=${String(v)}`);
  return { layers: list[0]!.Layers.map((name) => ({ name, file: files.get(name) ?? failed("docker save left a layer out") })), strings: [...strings(config), ...labels] };
}

/** A layer as a tar; Docker stores it plain, with gzip or with zstd. */
function unpacked(file: string): Readable {
  const head = Buffer.alloc(4), fd = openSync(file, "r");
  try { readSync(fd, head, 0, 4, 0); } finally { closeSync(fd); }
  const raw = createReadStream(file), as = head.readUInt16BE(0) === 0x1f8b ? createGunzip() : head.readUInt32LE(0) === 0xfd2fb528 ? createZstdDecompress() : null;
  if (as === null) return raw;
  raw.on("error", (e) => as.destroy(e));
  return raw.pipe(as);
}

const NO_BODY = new Set(["link", "symlink", "character-device", "block-device", "directory", "fifo"]);
const PACKAGE_FILE = /^(.*\/node_modules\/(?:@[^/]+\/)?[^/]+)\/(.+)$/;
const body = async (from: AsyncIterable<Buffer>, max: number): Promise<Buffer | null> => {
  const parts: Buffer[] = [];
  let n = 0;
  for await (const c of from) { n += c.length; if (n > max) return null; parts.push(Buffer.from(c)); }
  return Buffer.concat(parts);
};

/** The name and version that a package.json gives, when the registry could have them. */
function packageOf(bytes: Buffer): { name: string; version: string } | null {
  let m: { name?: unknown; version?: unknown } | null;
  try { m = JSON.parse(bytes.toString("utf8")) as typeof m; } catch { return null; }
  return typeof m?.name === "string" && typeof m.version === "string" && NAME.test(m.name) && VERSION.test(m.version) ? { name: m.name, version: m.version } : null;
}

/**
 * The files that are byte for byte what the npm registry publishes, and so no secret of this app. Only packages that a
 * finding is in are asked for, by the name and version that their own package.json gives: a false one matches nothing.
 */
async function published(files: readonly Seen[], manifests: ReadonlyMap<string, { name: string; version: string }>, tools: ImageTools, timeoutMs = TIMEOUT_MS): Promise<Set<Seen>> {
  const asked = new Map<string, { id: string; name: string; version: string }>(), by = new Map<string, { inside: string; file: Seen }[]>(), out = new Set<Seen>();
  for (const file of files) {
    const [, folder, inside] = PACKAGE_FILE.exec(file.path) ?? [], m = folder === undefined ? undefined : manifests.get(folder);
    if (m === undefined || inside === undefined) continue;
    const id = `${m.name}@${m.version}`;
    asked.set(id, { id, ...m });
    const list = by.get(id) ?? [];
    list.push({ inside, file });
    by.set(id, list);
  }
  const deadline = AbortSignal.timeout(timeoutMs);
  for (const [id, doc] of await fromRegistry(tools, asked, timeoutMs)) {
    if (doc === null || !doc.resolved.startsWith(REGISTRY)) continue;
    let tarball: Buffer | null = null;
    for (let n = 1; tarball === null; n += 1) {
      try {
        const res = await (tools.fetch ?? fetch)(doc.resolved, { redirect: "error", signal: deadline });
        if (!res.ok || res.body === null) throw new Error("no archive");
        tarball = await body(res.body as unknown as AsyncIterable<Buffer>, MAX_TARBALL);
        if (tarball === null) break;
      } catch { if (n === 3 || deadline.aborted) failed("the npm registry did not answer"); }
    }
    const [algorithm = "", sum] = doc.integrity.split(" ")[0]!.split(/-(.*)/s);
    if (tarball === null || !["sha512", "sha1"].includes(algorithm) || createHash(algorithm).update(tarball).digest("base64") !== sum) continue;
    const sums = new Map<string, string>(), max = tools.maxUnpacked ?? MAX_UNPACKED, wanted = new Set(by.get(id)!.map((f) => f.inside)), packed = tarball;
    let size = 0;
    // Counted before the tar is read, so that very many empty files count too.
    const tar = async function* (): AsyncGenerator<Buffer> {
      for await (const c of Readable.from([packed]).pipe(createGunzip())) {
        if (deadline.aborted) failed("a package was not unpacked in time");
        size += (c as Buffer).length;
        if (size > max) throw new Error("too large");
        yield c as Buffer;
      }
    };
    try {
      await entries(Readable.from(tar()), async (e) => {
        const inside = e.header.name.replace(/^[^/]*\//, "");
        if (!wanted.has(inside)) return;
        const hash = createHash("sha256");
        for await (const c of e) hash.update(c as Buffer);
        sums.set(inside, hash.digest("hex"));
      });
    } catch (e) { if (size > max) continue; throw e; }
    for (const { inside, file } of by.get(id)!) if (sums.get(inside) === file.sha256) out.add(file);
  }
  return out;
}

/** Folders whose whole content servers and build tools give to the browser, and the two that hold code for the server. */
const CLIENT = /^(public|static|client|browser|www|wwwroot|htdocs|html|prerendered|_next)$/i;
const SERVER = /^(server|node_modules)$/i;
/** Also the build's folder for the server's own chunks (Vite), so it tells only outside a folder of SERVER. */
const ASSETS = /^assets$/i;
/** Pages; `.body` is what Next.js keeps of a route that answers the same to everyone. */
const PAGE = /\.(html?|rsc|body)$/i;
/** Deeper than any real file; such a one counts as served, so a path cannot be made costly to judge. */
const MAX_DEPTH = 64;
/** A link of a layer: `to` as it is written, from the folder `base`. */
interface Link { path: string; base: string; to: string }
/** As in Linux: a name or a link's text is no longer, and one name leads through no more links. */
const MAX_PATH = 4_096, MAX_HOPS = 40;
/** Names that are looked up at most for all links of an image. An image that needs more counts as served as a whole. */
const MAX_STEPS = 1_000_000;
/**
 * Says which files the browser gets. Below `.next` Next.js's own two folders decide, since what is under them is named
 * by the app's routes. Then a folder of CLIENT, or what a served link leads to, gives all that is in it. A folder with an
 * index.html does so too, except for what is in a folder of SERVER inside it.
 */
function bundleOf(files: readonly Seen[], links: readonly Link[]): (path: string) => boolean {
  const all = new Set(files.map((f) => f.path)), pages = new Set<string>(), linked = new Set<string>();
  for (const p of all) {
    const folder = posix.dirname(p);
    // The index.html beside a package.json is a build tool's source.
    if (/^index\.html?$/i.test(posix.basename(p)) && !all.has(posix.join(folder, "package.json"))) pages.add(folder);
  }
  // Prisma names the folder of its database client, which only the server runs, `client`; its schema lies in it, or it is
  // the default one. It names the variable of the database, and is made for the app, so it is never the registry's.
  const prisma = (folder: string): boolean => /\/client$/.test(folder) && (folder.endsWith("/node_modules/.prisma/client") || all.has(`${folder}/schema.prisma`));
  const inside = (path: string): boolean => {
    if (!path.startsWith("/")) return false; // the configuration is no file
    const parts = path.split("/").slice(1);
    if (parts.length > MAX_DEPTH || linked.has("/") || linked.has(path)) return true;
    const next = parts.lastIndexOf(".next", parts.length - 2);
    const own = next < 0 ? undefined : parts[next + 1];
    let page = pages.has("/"), client = own === "static", server = false, folder = "";
    for (const name of parts.slice(0, -1)) {
      folder += `/${name}`;
      if (linked.has(folder)) return true;
      if (CLIENT.test(name) && folder !== "/var/www" && !prisma(folder)) client = true; // /var/www is only where apps live
      server ||= SERVER.test(name);
      page = pages.has(folder) || (ASSETS.test(name) && !server) || (page && !SERVER.test(name));
    }
    return own === "server" ? false : client || page;
  };
  // A link that the browser can reach makes its target reachable, and with it the links that are there. Each link is
  // taken once: `next` skips those that were.
  const sorted = [...links].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)), next = sorted.map((_, i) => i);
  next.push(sorted.length);
  const free = (i: number): number => { while (next[i] !== i) { next[i] = next[next[i]!]!; i = next[i]!; } return i; };
  const search = (size: number, name: (i: number) => string, path: string): number => { let lo = 0, hi = size; while (lo < hi) { const m = (lo + hi) >> 1; if (name(m) < path) lo = m + 1; else hi = m; } return lo; };
  const first = (path: string): number => search(sorted.length, (i) => sorted[i]!.path, path);
  const names = [...all].sort();
  const folder = (path: string): boolean => names[search(names.length, (i) => names[i]!, `${path}/`)]?.startsWith(`${path}/`) === true || sorted[first(`${path}/`)]?.path.startsWith(`${path}/`) === true;
  const queue: string[] = [];
  let steps = 0;
  /** Where a link leads, name by name as the kernel goes: a folder on the way can be a link too. Each layer's version of such a link counts, and so does a folder that a layer has in its place, when something is in it. */
  const leads = ({ base, to }: Link): Set<string> => {
    const parts = (s: string): string[] => s.split("/").filter((n) => n !== "" && n !== ".");
    const found = new Set<string>(), start = to.startsWith("/") ? "/" : base;
    if (to.length > MAX_PATH) return found; // no such link can be made
    const ways = [{ at: start, rest: parts(to), hops: 0 }];
    for (let way = ways.pop(); way !== undefined && steps <= MAX_STEPS; way = ways.pop()) {
      const { rest, hops } = way;
      let at = way.at;
      for (let i = 0; i < rest.length && at.length <= MAX_PATH; i += 1) {
        steps += 1;
        if (rest[i] === "..") { at = posix.dirname(at); continue; }
        at = posix.join(at, rest[i]!);
        if (i === rest.length - 1 || hops === MAX_HOPS) continue; // the loop below follows a link at the end
        let link = false;
        for (let j = first(at); j < sorted.length && sorted[j]!.path === at; j += 1) {
          const by = sorted[j]!;
          link = true;
          if (by.to.length > MAX_PATH) continue;
          const more = [...parts(by.to), ...rest.slice(i + 1)];
          steps += more.length;
          if (steps > MAX_STEPS) break;
          ways.push({ at: by.to.startsWith("/") ? "/" : by.base, rest: more, hops: hops + 1 });
        }
        if (link && !folder(at)) { at = ""; break; }
      }
      if (at !== "" && at.length <= MAX_PATH) found.add(at);
    }
    return steps > MAX_STEPS ? new Set(["/"]) : found;
  };
  const take = (i: number): void => { next[i] = i + 1; for (const to of leads(sorted[i]!)) queue.push(to); };
  sorted.forEach((l, i) => { if (inside(l.path) || inside(`${l.path}/x`)) take(i); });
  for (let to = queue.pop(); to !== undefined; to = queue.pop()) {
    if (linked.has(to)) continue;
    linked.add(to);
    for (let i = free(first(to)); i < sorted.length && sorted[i]!.path === to; i = free(i)) take(i);
    const under = to === "/" ? "/" : `${to}/`;
    for (let i = free(first(under)); i < sorted.length && sorted[i]!.path.startsWith(under); i = free(i)) take(i);
  }
  return (path) => PAGE.test(path) || inside(path);
}

/**
 * Keys that `next build` makes afresh for the image and writes into its own manifests, on the server side only. The app
 * cannot leave them out. Only these fields of these files, and only a value of the form that Next.js makes.
 */
const NEXT_MANIFEST = /^(?:prerender-manifest\.json|server\/(?:server-reference-manifest\.(?:json|js)|(?:.*\/)?middleware-manifest\.json)|cache\/\.(?:previewinfo|rscinfo))$/;
/** Turbopack writes one middleware manifest for each edge entry, in the folder of its route. */
const nextManifest = (path: string): boolean => { const at = path.lastIndexOf("/.next/"); return at >= 0 && NEXT_MANIFEST.test(path.slice(at + 7)); };
const NEXT_FIELDS = ["encryptionKey", "previewModeId", "previewModeSigningKey", "previewModeEncryptionKey", "encryption.key",
  "__NEXT_PREVIEW_MODE_ID", "__NEXT_PREVIEW_MODE_SIGNING_KEY", "__NEXT_PREVIEW_MODE_ENCRYPTION_KEY", "NEXT_SERVER_ACTIONS_ENCRYPTION_KEY"];
const NEXT_VALUE = /^["'\\]*([A-Za-z_.]{3,})["'\\]*\s*:\s*["'\\]*(?:[0-9a-f]{32}|[0-9a-f]{64}|[A-Za-z0-9+/]{43}=)["'\\]*$/;
/** Gitleaks's match can begin inside the field's name, so the end of the name is compared. */
const nextKey = (match: string): boolean => { const field = NEXT_VALUE.exec(match)?.[1]; return field !== undefined && NEXT_FIELDS.some((n) => n.endsWith(field)); };

/** Names that are the browser's to know: the build tools' public prefixes, unless the rest says secret, and what every server has. */
const PUBLIC_NAME = /^(?:(?:NEXT_|NUXT_)?PUBLIC_|VITE_|REACT_APP_)(?!.*(?:SECRET|PASSW|PRIVATE|CREDENTIAL))/i;
const ORDINARY = new Set(["NODE_ENV", "PORT", "HOST", "HOSTNAME", "TZ", "LANG", "PATH", "HOME", "GIT_SHA"]);

/** F1-2 (secrets in the image) and F1-3 (secrets and server-only names in what the browser gets), from one reading. */
export async function imageScan(input: ImageInput, tools: ImageTools): Promise<ImageScans> {
  const { image, bases = [], env, timeoutMs } = input;
  if (![image, ...bases].every((i) => ID.test(i))) throw new ReadinessError("bad_input", "an image is named by its id, sha256 and 64 hex characters");
  if (!env.every((n) => /^[A-Za-z_][A-Za-z0-9_]{0,199}$/.test(n))) throw new ReadinessError("bad_input", "env must be names of variables");
  const server = env.filter((n) => !PUBLIC_NAME.test(n) && !ORDINARY.has(n));
  const dir = mkdtempSync(join(tmpdir(), "s6-image-")), docker = tools.docker ?? "docker", max = Math.min(tools.maxImage ?? MAX_IMAGE, MAX_IMAGE);
  const tooLarge = (): ImageScans => {
    const big = (check: string): ScanResult => result(check, [{ rule: "image_too_large", file: CONFIG, line: null, object: null }]);
    return { image: big("F1-2"), bundle: big("F1-3") };
  };
  try {
    const publicLayers = new Set<string>(), publicStrings = new Set<string>();
    for (const [i, b] of bases.entries()) {
      const at = join(dir, `base-${i}`), base = await save(b, at, docker, max, timeoutMs) ?? failed("a base image is too large to read");
      for (const l of base.layers) publicLayers.add(l.name); // named by its content
      for (const s of base.strings) publicStrings.add(s);
      rmSync(at, { recursive: true });
    }
    const own = await save(image, join(dir, "image"), docker, max, timeoutMs);
    if (own === null) return tooLarge();
    if (own.layers.some((l) => !/[0-9a-f]{64}/.test(l.name))) failed("docker save did not name a layer by its content");
    const stop = Date.now() + (timeoutMs ?? TIMEOUT_MS) * 4;
    const pieces = new Pieces(dir, server.length === 0 ? null : new RegExp(`(?<![A-Za-z0-9_])(?:${server.join("|")})(?![A-Za-z0-9_])`, "g"), tools, stop, timeoutMs);
    let tooMany = false;
    const links: Link[] = [], manifests = new Map<string, { name: string; version: string }>();
    // The configuration holds the variables, the labels and each build step with its arguments.
    await pieces.add(CONFIG, Readable.from([Buffer.from(own.strings.filter((s) => !publicStrings.has(s)).join("\n"))]));
    for (const l of own.layers) {
      if (publicLayers.has(l.name)) continue;
      await entries(unpacked(l.file), async (e) => {
        if (Date.now() > stop) failed("the image was not read in time");
        if (pieces.files.length + links.length >= MAX_FILES) { tooMany = true; return; }
        const path = posix.join("/", Buffer.from(e.header.name).toString("utf8")), { type, linkname } = e.header;
        if ((type === "symlink" || type === "link") && linkname) links.push({ path, base: type === "link" ? "/" : posix.dirname(path), to: linkname });
        if (NO_BODY.has(type ?? "")) return; // an entry of a type that is not known is read like a file
        const [, folder, inside] = PACKAGE_FILE.exec(path) ?? [];
        if (folder === undefined || inside !== "package.json" || (e.header.size ?? 0) > MAX_JSON) { await pieces.add(path, e as AsyncIterable<Buffer>); return; }
        const bytes = await body(e as AsyncIterable<Buffer>, MAX_JSON) ?? failed("a package.json is too long");
        const m = packageOf(bytes);
        if (m !== null) manifests.set(folder, m);
        await pieces.add(path, Readable.from([bytes]));
      });
    }
    if (pieces.tooMuch || tooMany) return tooLarge();
    await pieces.flush();

    const { files, hits, holders } = pieces, served = bundleOf(files, links), named = files.filter((f) => f.names !== null && served(f.path));
    const suspects = new Set<Seen>(named);
    for (const p of hits.keys()) for (const f of holders[p]!) suspects.add(files[f]!);
    const known = await published([...suspects], manifests, tools, timeoutMs);
    // A value that a public package holds is public wherever the app's build copied it.
    const publicValues = new Set<string>();
    for (const [p, found] of hits) if (holders[p]!.some((f) => known.has(files[f]!))) for (const h of found.values()) publicValues.add(h.secret);
    const secrets = new Map<string, Finding>(), bundle = new Map<string, Finding>();
    const put = (to: Map<string, Finding>, rule: string, file: string, name = ""): void => { if (to.size < MAX_COUNT) to.set(`${rule} ${name} ${file}`, { rule, file, line: null, object: null, ...(name === "" ? {} : { name }) }); };
    for (const [p, found] of hits) {
      const left = [...found.values()].filter((h) => !publicValues.has(h.secret)), rules = new Set(left.map((h) => h.rule));
      // Files of Next.js's own are judged by field; any other file that holds the same piece is not.
      const others = new Set(left.filter((h) => h.rule !== "generic-api-key" || !nextKey(h.match)).map((h) => h.rule));
      for (const f of holders[p]!) {
        const { path } = files[f]!, shows = served(path);
        for (const rule of nextManifest(path) && !shows ? others : rules) {
          put(secrets, rule, path);
          if (shows) put(bundle, rule, path);
        }
      }
    }
    for (const f of named) if (!known.has(f)) for (const n of f.names!) put(bundle, "server_env_name", f.path, n);
    return { image: result("F1-2", [...secrets.values()]), bundle: result("F1-3", [...bundle.values()]) };
  } catch (e) {
    if (e instanceof ReadinessError) throw e;
    return failed("the image could not be read");
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
