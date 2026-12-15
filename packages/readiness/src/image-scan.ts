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
import { failed, LEAD, leaks, PIECE, result, RULE_ENDING, type Finding, type ScanResult } from "./source-scan.js";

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
export interface ImageTools { gitleaks: string; /** For tests. */ docker?: string; fetch?: typeof fetch; /** Text that is read at most. */ maxText?: number }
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
/** Shorter runs of printable bytes in a program hold no secret. */
const MIN_RUN = 6;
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
  names: Set<string>;
}

/** Cuts text into pieces for gitleaks, each once however often the image holds it, and remembers which files hold it. */
class Pieces {
  private readonly known = new Map<string, number>();
  private readonly holders: number[][] = [];
  private waiting = 0;
  private text = 0;
  readonly files: Seen[] = [];
  readonly found: { rule: string; file: number; secret: string }[] = [];
  constructor(private readonly dir: string, private readonly names: RegExp | null, private readonly tools: ImageTools, private readonly timeoutMs?: number) { mkdirSync(join(dir, "blobs")); }
  get tooMuch(): boolean { return this.text > (this.tools.maxText ?? MAX_TEXT); }

  async add(path: string, body: AsyncIterable<Buffer>): Promise<Seen> {
    const file: Seen = { path, sha256: null, names: new Set() }, n = this.files.push(file) - 1;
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
      if ((m.index > 0 || first) && (m.index + m[0].length < bytes.length || last)) this.files[file]!.names.add(m[0]);
    }
    const key = createHash("sha256").update(ending).update("\0").update(bytes).digest("hex"), had = this.known.get(key);
    if (had !== undefined) { if (this.holders[had]!.at(-1) !== file) this.holders[had]!.push(file); return; }
    const n = this.holders.push([file]) - 1;
    this.known.set(key, n);
    writeFileSync(join(this.dir, "blobs", `${n}${ending.startsWith(".") ? "" : "."}${ending}`), Buffer.concat([Buffer.alloc(LEAD, "\n"), bytes]), { flag: "wx" });
    this.waiting += 1;
    if (this.waiting >= BATCH) await this.flush();
  }

  private readonly hits: { rule: string; piece: number; secret: string }[] = [];
  private async flush(): Promise<void> {
    if (this.waiting === 0) return;
    for (const l of await leaks(this.tools.gitleaks, this.dir, this.timeoutMs, false)) {
      const piece = Number(/^(\d+)\./.exec(basename(l.File))?.[1] ?? "x");
      if (this.holders[piece] === undefined) failed("gitleaks named a file that it was not given");
      this.hits.push({ rule: l.RuleID, piece, secret: l.Secret });
    }
    rmSync(join(this.dir, "blobs"), { recursive: true });
    mkdirSync(join(this.dir, "blobs"));
    this.waiting = 0;
  }
  async end(): Promise<void> {
    await this.flush();
    for (const h of this.hits) for (const file of this.holders[h.piece]!) this.found.push({ rule: h.rule, file, secret: h.secret });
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

/** Writes what `docker save` gives for one image into `dir`, and reads its list of layers and its configuration. */
async function save(id: string, dir: string, docker: string, timeoutMs = TIMEOUT_MS): Promise<Image> {
  mkdirSync(dir);
  const { PATH, DOCKER_HOST } = process.env;
  const child = spawn(docker, ["save", id], { env: { PATH, HOME: dir, ...(DOCKER_HOST === undefined ? {} : { DOCKER_HOST }) }, stdio: ["ignore", "pipe", "ignore"] });
  // Not spawn's own `timeout`: its timer goes on, and holds the process, when the program did not start.
  const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
  const code = new Promise<number | null>((done) => { child.on("error", () => done(null)); child.on("close", done); }).finally(() => clearTimeout(timer));
  const files = new Map<string, string>();
  try {
    await entries(child.stdout, async (e) => {
      if (e.header.type !== "file") return;
      const to = join(dir, String(files.size)); // the names are Docker's, but no name of the tar becomes a path here
      await pipeline(e, createWriteStream(to, { flags: "wx" }));
      files.set(e.header.name, to);
    });
  } catch (e) { child.kill("SIGKILL"); throw e; }
  if ((await code) !== 0) failed("docker save did not finish");
  const text = (name: string): unknown => JSON.parse(readFileSync(files.get(name) ?? failed("docker save left a file out"), "utf8"));
  const list = text("manifest.json") as { Config: string; Layers: string[] }[];
  if (list.length !== 1) failed("docker save gave another number of images");
  return { layers: list[0]!.Layers.map((name) => ({ name, file: files.get(name) ?? failed("docker save left a layer out") })), strings: strings(text(list[0]!.Config)) };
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
    by.set(id, [...(by.get(id) ?? []), { inside, file }]);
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
    const sums = new Map<string, string>();
    await entries(Readable.from([tarball]).pipe(createGunzip()), async (e) => {
      const hash = createHash("sha256");
      for await (const c of e) hash.update(c as Buffer);
      sums.set(e.header.name.replace(/^[^/]*\//, ""), hash.digest("hex"));
    });
    for (const { inside, file } of by.get(id)!) if (sums.get(inside) === file.sha256) out.add(file);
  }
  return out;
}

/** Folders that servers and build tools use for what the browser gets, and the two that hold code for the server. */
const CLIENT = /^(public|static|assets|client|browser|www|wwwroot|htdocs|html|prerendered|out|_next)$/i;
const SERVER = /^(server|node_modules)$/i;
const PAGE = /\.(html?|rsc)$/i;
/** Says which files the browser gets: by the deepest folder that tells, where a folder with an index.html tells too. */
function bundleOf(files: readonly Seen[], links: readonly { path: string; to: string }[]): (path: string) => boolean {
  const all = new Set(files.map((f) => f.path)), roots = new Set<string>();
  for (const p of all) {
    const folder = posix.dirname(p);
    // The index.html beside a package.json is a build tool's source; Next.js keeps pages beside its server code.
    if (/^index\.html?$/i.test(posix.basename(p)) && !all.has(posix.join(folder, "package.json")) && !/\/(\.next\/server|node_modules)(\/|$)/.test(folder)) roots.add(folder);
  }
  const inside = (path: string): boolean => {
    if (!path.startsWith("/")) return false; // the configuration is no file
    if (roots.has(path)) return true;
    for (let folder = posix.dirname(path); folder !== "/"; folder = posix.dirname(folder)) {
      if (roots.has(folder) || CLIENT.test(posix.basename(folder))) return true;
      if (SERVER.test(posix.basename(folder))) return false;
    }
    return roots.has("/");
  };
  // A link that the browser can reach makes its target reachable; that can hold a link again.
  for (let n = -1; n !== roots.size;) {
    n = roots.size;
    for (const l of links) if (inside(l.path) || inside(`${l.path}/x`)) roots.add(l.to);
  }
  return (path) => PAGE.test(path) || inside(path);
}

/** Names that are the browser's to know: the build tools' public prefixes, unless the rest says secret, and what every server has. */
const PUBLIC_NAME = /^(?:(?:NEXT_|NUXT_)?PUBLIC_|VITE_|REACT_APP_)(?!.*(?:SECRET|PASSW|PRIVATE|CREDENTIAL))/i;
const ORDINARY = new Set(["NODE_ENV", "PORT", "HOST", "HOSTNAME", "TZ", "LANG", "PATH", "HOME", "GIT_SHA"]);

/** F1-2 (secrets in the image) and F1-3 (secrets and server-only names in what the browser gets), from one reading. */
export async function imageScan(input: ImageInput, tools: ImageTools): Promise<ImageScans> {
  const { image, bases = [], env, timeoutMs } = input;
  if (![image, ...bases].every((i) => ID.test(i))) throw new ReadinessError("bad_input", "an image is named by its id, sha256 and 64 hex characters");
  if (!env.every((n) => /^[A-Za-z_][A-Za-z0-9_]{0,199}$/.test(n))) throw new ReadinessError("bad_input", "env must be names of variables");
  const server = env.filter((n) => !PUBLIC_NAME.test(n) && !ORDINARY.has(n));
  const dir = mkdtempSync(join(tmpdir(), "s6-image-")), docker = tools.docker ?? "docker";
  try {
    const publicLayers = new Set<string>(), publicStrings = new Set<string>();
    for (const [i, b] of bases.entries()) {
      const at = join(dir, `base-${i}`), base = await save(b, at, docker, timeoutMs);
      for (const l of base.layers) publicLayers.add(l.name); // named by its content
      for (const s of base.strings) publicStrings.add(s);
      rmSync(at, { recursive: true });
    }
    const own = await save(image, join(dir, "image"), docker, timeoutMs);
    if (own.layers.some((l) => !/[0-9a-f]{64}/.test(l.name))) failed("docker save did not name a layer by its content");
    const pieces = new Pieces(dir, server.length === 0 ? null : new RegExp(`(?<![A-Za-z0-9_])(?:${server.join("|")})(?![A-Za-z0-9_])`, "g"), tools, timeoutMs);
    const links: { path: string; to: string }[] = [], manifests = new Map<string, { name: string; version: string }>();
    const stop = Date.now() + (timeoutMs ?? TIMEOUT_MS) * 4;
    // The configuration holds the variables, the labels and each build step with its arguments.
    await pieces.add(CONFIG, Readable.from([Buffer.from(own.strings.filter((s) => !publicStrings.has(s)).join("\n"))]));
    for (const l of own.layers) {
      if (publicLayers.has(l.name)) continue;
      await entries(unpacked(l.file), async (e) => {
        if (Date.now() > stop) failed("the image was not read in time");
        const path = posix.join("/", Buffer.from(e.header.name).toString("utf8")), { type, linkname } = e.header;
        if ((type === "symlink" || type === "link") && linkname) links.push({ path, to: type === "link" ? posix.join("/", linkname) : posix.resolve(posix.dirname(path), linkname) });
        if (type !== "file" && type !== "contiguous-file") return;
        const [, folder, inside] = PACKAGE_FILE.exec(path) ?? [];
        if (folder === undefined || inside !== "package.json") { await pieces.add(path, e as AsyncIterable<Buffer>); return; }
        const bytes = await body(e as AsyncIterable<Buffer>, MAX_JSON) ?? failed("a package.json is too long");
        const m = packageOf(bytes);
        if (m !== null) manifests.set(folder, m);
        await pieces.add(path, Readable.from([bytes]));
      });
    }
    if (pieces.tooMuch) {
      const big = (check: string): ScanResult => result(check, [{ rule: "image_too_large", file: CONFIG, line: null, object: null }]);
      return { image: big("F1-2"), bundle: big("F1-3") };
    }
    await pieces.end();

    const { files, found } = pieces, served = bundleOf(files, links), named = files.filter((f) => f.names.size > 0 && served(f.path));
    const known = await published([...new Set([...found.map((f) => files[f.file]!), ...named])], manifests, tools, timeoutMs);
    // A value that a public package holds is public wherever the app's build copied it.
    const publicValues = new Set(found.filter((f) => known.has(files[f.file]!)).map((f) => f.secret));
    const secrets = new Map<string, Finding>(), bundle = new Map<string, Finding>();
    const put = (to: Map<string, Finding>, rule: string, file: string, name = ""): void => void to.set(`${rule} ${name} ${file}`, { rule, file, line: null, object: null, ...(name === "" ? {} : { name }) });
    for (const f of found) {
      const { path } = files[f.file]!;
      if (publicValues.has(f.secret)) continue;
      put(secrets, f.rule, path);
      if (served(path)) put(bundle, f.rule, path);
    }
    for (const f of named) if (!known.has(f)) for (const n of f.names) put(bundle, "server_env_name", f.path, n);
    return { image: result("F1-2", [...secrets.values()]), bundle: result("F1-3", [...bundle.values()]) };
  } catch (e) {
    if (e instanceof ReadinessError) throw e;
    return failed("the image could not be read");
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
