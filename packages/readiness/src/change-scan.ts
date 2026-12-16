// S6-b-2 (docs/modules/S6.md, decision 13): DevOS's own checks of one commit's dependencies and migrations, read from the
// same bare clone as the source scans. Nothing of the app runs, and its copies of the two template checks are not used.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";
import semver from "semver";
import { ReadinessError } from "./index.js";
import { at, eachBlob, failed, result, run, tree, type Entry, type Finding, type ScanResult, type SourceInput } from "./source-scan.js";

/** Paths of DevOS's own copies; never files of the app. */
export interface DependencyTools {
  /** `templates/golden-path/addons/SM-14/files/scripts/deps-check.mjs` */
  depsCheck: string;
  /** `scripts/security/licence-check.mjs`, and the policy it reads. */
  licenceCheck: string;
  licencePolicy: string;
  /** Copyleft that KK approved for this app (D13): package, versions and the exact licence. */
  approved?: readonly { name: string; versions: readonly string[]; licence: string }[];
  /** For tests: the npm program (default `npm`), and what asks the registry. */
  npm?: string;
  fetch?: typeof fetch;
}
export interface DependencyScans {
  /** SM-14-L1 */
  audit: ScanResult;
  /** SM-14-F1, with the report itself: each licence and the packages that state it. */
  licences: ScanResult & { report: Record<string, string[]> };
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => v !== null && typeof v === "object" && !Array.isArray(v);
export const REGISTRY = "https://registry.npmjs.org/";
const DEP_FIELDS = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"];
export const NAME = /^(?:@[a-z0-9~_-][a-z0-9._~-]*\/)?[a-z0-9~_-][a-z0-9._~-]*$/i;
export const VERSION = /^\d{1,16}\.\d{1,16}\.\d{1,16}(?:-[0-9a-z.-]+)?(?:\+[0-9a-z.-]+)?$/i;
/** Manifests and lockfiles that this scan does not read: what they install would go unseen. */
const OTHER_MANIFEST = /^(npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|pnpm-workspace\.yaml|bun\.lockb?|deno\.(jsonc?|lock)|requirements[^/]*\.(txt|in)|setup\.(py|cfg)|pyproject\.toml|poetry\.lock|uv\.lock|pipfile(\.lock)?|go\.mod|cargo\.toml|gemfile|composer\.json|pom\.xml|build\.gradle(\.kts)?)$/i;

const json = (bytes: Buffer | undefined): unknown => { try { return bytes === undefined ? undefined : JSON.parse(bytes.toString("utf8")); } catch { return null; } };

/** npm with nothing of the host's or the app's settings, only DevOS's registry. */
async function npm(tools: DependencyTools, dir: string, args: string[], timeoutMs?: number): Promise<{ code: number; body: unknown }> {
  const { HTTPS_PROXY, https_proxy, NO_PROXY, no_proxy, NODE_EXTRA_CA_CERTS } = process.env;
  const r = await run(tools.npm ?? "npm", [
    ...args, "--json", `--registry=${REGISTRY}`, `--userconfig=${devNull}`, `--globalconfig=${join(dir, "none")}`, `--cache=${join(dir, "cache")}`, "--no-fund", "--no-update-notifier",
  ], { timeoutMs, cwd: dir, env: { HOME: dir, HTTPS_PROXY, https_proxy, NO_PROXY, no_proxy, NODE_EXTRA_CA_CERTS } });
  return { code: r.code, body: json(r.out) };
}

export interface Locked { key: string; name: string; version: string; id: string; entry: Obj }
/** The packages of a lockfile, and what in it does not say plainly which package of the registry is installed. */
function lockedPackages(lock: Obj): { packages: Locked[]; odd: { rule: string; key: string }[] } {
  const packages: Locked[] = [], odd: { rule: string; key: string }[] = [];
  for (const [key, entry] of Object.entries(isObj(lock.packages) ? lock.packages : {})) {
    if (key === "") continue;
    const own = /^(?:.*\/)?node_modules\/((?:@[^/]+\/)?[^/]+)$/.exec(key)?.[1];
    if (own === undefined || !isObj(entry) || entry.link === true) { odd.push({ rule: "local_package", key }); continue; }
    const name = entry.name ?? own, version = entry.version;
    if (typeof name !== "string" || typeof version !== "string" || !NAME.test(name) || !VERSION.test(version)) { odd.push({ rule: "not_from_registry", key }); continue; }
    packages.push({ key, name, version, id: `${name}@${version}`, entry });
  }
  return { packages, odd };
}

const strings = (v: unknown): Record<string, string> => Object.fromEntries(Object.entries(isObj(v) ? v : {}).filter((e): e is [string, string] => typeof e[1] === "string"));
export interface Published { resolved: string; integrity: string; licence: string; bundled: readonly string[]; needs: Need[] }
export interface Need { name: string; spec: string; peer: boolean }
/** What a manifest says must be installed beside it. An optional package counts too, also one for another platform: a fresh lockfile holds them all. */
function needs(m: Obj): Need[] {
  const meta = isObj(m.peerDependenciesMeta) ? m.peerDependenciesMeta : {};
  const peers = Object.entries(strings(m.peerDependencies)).filter(([n]) => !(isObj(meta[n]) && meta[n].optional === true));
  const own = { ...strings(m.dependencies), ...strings(m.optionalDependencies) };
  return [...Object.entries(own).map(([name, spec]) => ({ name, spec, peer: false })), ...peers.filter(([n]) => own[n] === undefined).map(([name, spec]) => ({ name, spec, peer: true }))];
}
/** `license`, or the older list `licenses`; of several, all must hold, since a list does not say that one may choose. */
function statedLicence(m: Obj): string {
  const own = (l: unknown): string => { const t = isObj(l) ? l.type : l; return typeof t === "string" ? t.trim() : ""; };
  if (m.license !== undefined) return own(m.license);
  const all = (Array.isArray(m.licenses) ? m.licenses : [m.licenses]).map(own);
  return all.includes("") ? "" : all.length === 1 ? all[0]! : all.map((l) => `(${l})`).join(" AND ");
}
const TRIES = 3;
const AT_ONCE = 16;
const MAX_DOCUMENT = 4 * 1024 * 1024;
/**
 * The registry's own document of each `name@version`, or null when it has none. Read one by one, never with
 * `npm install`: that also resolves what those packages depend on, and so clones git repos, runs their `prepare` scripts
 * and fetches any address that a published package names. Here only DevOS's registry is asked.
 */
export async function fromRegistry(tools: Pick<DependencyTools, "fetch">, packages: ReadonlyMap<string, Pick<Locked, "id" | "name" | "version">>, timeoutMs = 5 * 60_000): Promise<Map<string, Published | null>> {
  const get = tools.fetch ?? fetch, deadline = AbortSignal.timeout(timeoutMs), found = new Map<string, Published | null>();
  const one = async ({ id, name, version }: Pick<Locked, "id" | "name" | "version">): Promise<void> => {
    for (let n = 1; ; n += 1) {
      try {
        const res = await get(`${REGISTRY}${name.replace("/", "%2f")}/${encodeURIComponent(version)}`, { redirect: "error", signal: AbortSignal.any([deadline, AbortSignal.timeout(30_000)]) });
        if (res.status === 404 || res.status === 405) { await res.body?.cancel(); found.set(id, null); return; }
        const body = await res.text(); // the registry's own document: npm reads the same one whole
        const m: unknown = res.ok && body.length <= MAX_DOCUMENT ? JSON.parse(body) : undefined;
        const dist = isObj(m) && isObj(m.dist) ? m.dist : undefined;
        if (!isObj(m) || dist === undefined || m.name !== name || m.version !== version || typeof dist.tarball !== "string") throw new Error("no document");
        const l = statedLicence(m), b = m.bundleDependencies ?? m.bundledDependencies;
        found.set(id, {
          resolved: dist.tarball, licence: l === "" ? "none stated" : l.slice(0, 200),
          integrity: typeof dist.integrity === "string" ? dist.integrity : `sha1-${Buffer.from(String(dist.shasum), "hex").toString("base64")}`,
          bundled: b === true ? Object.keys(strings(m.dependencies)) : Array.isArray(b) ? b.filter((x) => typeof x === "string") : [], needs: needs(m),
        });
        return;
      } catch {
        if (n === TRIES || deadline.aborted) failed("the npm registry did not answer");
        await new Promise((done) => { setTimeout(done, 500 * n); });
      }
    }
  };
  const queue = [...packages.values()];
  await Promise.all(Array.from({ length: AT_ONCE }, async () => { for (let p = queue.pop(); p !== undefined; p = queue.pop()) await one(p); }));
  return found;
}

/** The entry that Node finds for `name` from the package at `from` ("" is the app). */
function nearest(byKey: ReadonlyMap<string, Locked>, from: string, name: string): Locked | undefined {
  for (let at = from; ;) {
    const hit = byKey.get(`${at === "" ? "" : `${at}/`}node_modules/${name}`);
    if (hit !== undefined || at === "") return hit;
    const up = at.lastIndexOf("/node_modules/");
    at = up < 0 ? "" : at.slice(0, up);
  }
}
/** Whether a locked package is what a manifest asked for; null when it asks for something that is not in the registry. */
function satisfies(need: Need, p: Locked): boolean | null {
  const alias = /^npm:((?:@[^/@]+\/)?[^@]+)(?:@(.*))?$/s.exec(need.spec);
  const name = alias?.[1], range = (alias ? alias[2] ?? "*" : need.spec).trim();
  const valid = semver.validRange(range, { loose: true });
  if (valid === null && !/^[a-z][\w.-]*$/i.test(range)) return null; // not a range, and not a tag such as `latest`
  // npm itself keeps a peer that does not fit, with a warning: what is locked is what is installed, and it is scanned.
  // Only a spec that names another package asks for that one; else npm takes what sits under the name, if its version fits.
  return need.peer || ((alias === null || p.name === name) && (valid === null || valid === "*" || valid === "" || semver.satisfies(p.version, valid, { loose: true })));
}

interface DepsCheck {
  checkLockfile(pkg: unknown, lock: unknown): string[];
  readAudit(audit: unknown): { findings: string[]; vulnerabilities: Record<string, number> | null };
}
interface LicenceCheck {
  evaluate(listing: Record<string, { name: string; versions: string[]; license: string }[]>, policy: unknown): { failures: { package: string; class: string }[]; report: Record<string, string[]> };
}

/** SM-14-L1 and SM-14-F1. What keeps the packages from being known fails both. */
export async function dependencyScan(src: SourceInput, tools: DependencyTools): Promise<DependencyScans> {
  const files = await tree(src);
  const both = (findings: Finding[]): DependencyScans => ({ audit: result("SM-14-L1", findings), licences: { ...result("SM-14-F1", findings), report: {} } });
  const dir = mkdtempSync(join(tmpdir(), "s6-deps-"));
  try {
    const deps = await import(pathToFileURL(tools.depsCheck).href) as DepsCheck;
    const licence = await import(pathToFileURL(tools.licenceCheck).href) as LicenceCheck;
    const manifests = files.filter((f) => /(^|\/)package\.json$/.test(f.path) && f.path !== "package.json" && f.mode.startsWith("100"));
    const root = (path: string): Entry | undefined => files.find((f) => f.path === path && f.mode.startsWith("100"));
    const pkgFile = root("package.json"), lockFile = root("package-lock.json");
    const bytes = new Map<string, Buffer>();
    await eachBlob(src, [...new Set([pkgFile, lockFile, ...manifests].flatMap((f) => (f ? [f.id] : [])))], (id, b) => { bytes.set(id, Buffer.from(b)); });
    const read = (f: Entry | undefined): unknown => json(f && bytes.get(f.id));

    const findings: Finding[] = files.filter((f) => OTHER_MANIFEST.test(basename(f.path)) || /\/package-lock\.json$/i.test(f.path) || (f.mode === "120000" && basename(f.path) === "package.json")).map((f) => at("manifest_not_scanned", f));
    for (const f of manifests) {
      const p = read(f);
      if (!isObj(p) || DEP_FIELDS.some((d) => p[d] !== undefined && !(isObj(p[d]) && Object.keys(p[d]).length === 0))) findings.push(at("manifest_not_scanned", f));
    }
    const pkg = read(pkgFile), lock = read(lockFile);
    const lockAt = lockFile ?? pkgFile ?? { path: "package-lock.json", id: "" };
    const here = (rule: string, pkgId?: string): Finding => ({ ...at(rule, lockAt), object: lockAt.id || null, ...(pkgId === undefined ? {} : { package: pkgId }) });
    for (const rule of deps.checkLockfile(pkg, lock)) findings.push(here(rule.replace(/-/g, "_")));
    if (isObj(pkg) && pkg.workspaces !== undefined) findings.push(here("local_package"));
    const { packages, odd } = lockedPackages(isObj(lock) ? lock : {});
    for (const o of odd) findings.push(here(o.rule, o.key));
    if (findings.length > 0 || packages.length === 0) return both(findings);

    const byId = new Map(packages.map((p) => [p.id, p])), byKey = new Map(packages.map((p) => [p.key, p]));
    const ids = [...byId.keys()].sort();
    const own = pkg as Obj;
    // Overrides change what the packages ask for. Only the plain form is read: one package, everywhere.
    const overrides = isObj(own.overrides) ? own.overrides : {}, direct = { ...strings(own.peerDependencies), ...strings(own.devDependencies), ...strings(own.dependencies), ...strings(own.optionalDependencies) };
    for (const [name, spec] of Object.entries(overrides)) if (!NAME.test(name) || typeof spec !== "string" || spec === "") findings.push({ ...here("override_not_read", name), ...(pkgFile && { file: "package.json", object: pkgFile.id }) });
    const known = await fromRegistry(tools, byId, src.timeoutMs);
    for (const id of ids) if (known.get(id) === null) findings.push(here("not_from_registry", id));
    if (findings.length > 0) return both(findings);
    for (const p of packages) {
      const real = known.get(p.id)!;
      if (p.entry.resolved === real.resolved && p.entry.integrity === real.integrity) continue;
      // A package inside another's archive has no address of its own; the outer one must really carry some.
      let outer = p.key, bundled = false;
      while (p.entry.inBundle === true && p.entry.resolved === undefined && p.entry.integrity === undefined && !bundled && outer.includes("/node_modules/")) {
        outer = outer.slice(0, outer.lastIndexOf("/node_modules/"));
        bundled = (known.get(byKey.get(outer)?.id ?? "")?.bundled.length ?? 0) > 0;
      }
      if (!bundled) findings.push(here("not_the_registrys", p.id));
    }
    // `npm ci` refuses a lockfile that leaves something out or holds another version; `npm install` quietly installs it.
    // npm goes by what the lockfile says a package needs, so that is read as well as what the registry says.
    const root0 = needs({ ...own, dependencies: { ...strings(own.devDependencies), ...strings(own.dependencies) } });
    for (const [key, id, list] of [["", "the app", root0] as const, ...packages.map((p) => [p.key, p.id, [...known.get(p.id)!.needs, ...needs(p.entry)]] as const)]) {
      for (const need of list) {
        const over = key === "" ? undefined : overrides[need.name];
        const spec = typeof over !== "string" ? need.spec : over.startsWith("$") ? direct[over.slice(1)] ?? over : over;
        const hit = nearest(byKey, key, need.name), fits = hit && satisfies({ ...need, spec }, hit);
        if (!fits) findings.push(here(fits === null ? "not_from_registry" : "lockfile_out_of_sync", `${need.name} for ${id}`));
      }
    }
    if (findings.length > 0) return both([...new Map(findings.map((f) => [`${f.rule} ${f.package}`, f])).values()]);

    const work = join(dir, "app");
    mkdirSync(work);
    // Only what says which packages there are: no script, setting or engine rule of the app reaches npm.
    writeFileSync(join(work, "package.json"), JSON.stringify({ name: "app", version: "0.0.0", private: true, ...Object.fromEntries([...DEP_FIELDS, "peerDependenciesMeta"].filter((f) => isObj(own[f])).map((f) => [f, own[f]])) }));
    writeFileSync(join(work, "package-lock.json"), bytes.get(lockFile!.id)!);
    const { body } = await npm(tools, work, ["audit", "--package-lock-only", "--audit-level=none"], src.timeoutMs);
    const audit = deps.readAudit(body);
    if (audit.vulnerabilities === null) return failed("npm audit gave no report");
    const bad = Object.values((body as { vulnerabilities: Record<string, { name?: unknown; severity: string }> }).vulnerabilities).filter((v) => v.severity === "high" || v.severity === "critical").map((v) => here(`${v.severity}_vulnerability`, String(v.name)));
    if (bad.length === 0) bad.push(...audit.findings.map((f) => here(f.replace(/-/g, "_"))));

    // The registry's word for each licence, not the lockfile's.
    const listing: Record<string, { name: string; versions: string[]; license: string }[]> = Object.create(null);
    for (const id of ids) {
      const cut = id.lastIndexOf("@"), said = known.get(id)!.licence;
      (listing[said] ??= []).push({ name: id.slice(0, cut), versions: [id.slice(cut + 1)], license: said });
    }
    const policy = { ...JSON.parse(readFileSync(tools.licencePolicy, "utf8")) as Obj, reviewed: [] };
    const judged = licence.evaluate(listing, policy);
    const approved = (id: string): boolean => (tools.approved ?? []).some((a) => a.versions.some((v) => `${a.name}@${v}` === id) && known.get(id)?.licence === a.licence);
    const unapproved = judged.failures.filter((f) => !approved(f.package)).map((f) => here(`licence_${f.class}`, f.package));
    return { audit: result("SM-14-L1", bad), licences: { ...result("SM-14-F1", unapproved), report: judged.report } };
  } catch (e) {
    if (e instanceof ReadinessError) throw e;
    return failed("the dependency scan could not run");
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

export interface MigrationScan extends ScanResult {
  /** Contract steps that the app declared. They count as a pass here, and Codex must judge each one. */
  contracts: Finding[];
}
const MIGRATIONS = /(^|\/)migrations\//i;
const BESIDES = /^(readme(\.md)?|\.gitkeep|\.gitignore|migration_lock\.toml)$/i;

/** Runs DevOS's own rules over the files and writes the rules that were hit. `rules` is not the first argument: see source-scan. */
const CHECK = `import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
const [dir, out, check] = process.argv.slice(1);
const { checkSql, statements } = await import(pathToFileURL(check).href);
// To Postgres every character beyond ASCII is a letter of a name; to these rules it is not, so it is spelled in ASCII,
// between more underscores than the file has in a row: no name or tag of the file can then equal a spelled one.
const spelled = (raw) => {
  let most = 0;
  for (const [run] of raw.matchAll(/_+/g)) most = Math.max(most, run.length);
  const mark = "_".repeat(most + 1), many = (raw.match(/[^\\x00-\\x7f]/gu) ?? []).length;
  // Long runs and many such characters together would make a small file take gigabytes.
  if (most > 1000 || (most > 100 && many * mark.length > 4_000_000)) return null;
  return raw.replace(/[^\\x00-\\x7f]/gu, (c) => mark + c.codePointAt(0).toString(16) + mark);
};
const results = JSON.parse(readFileSync(dir, "utf8")).map((raw) => {
  const sql = /[^\\x00-\\x7f]/.test(raw) ? spelled(raw) : raw;
  if (sql === null) return { refused: ["unreadable-quoting"], allowed: [] };
  const r = checkSql(sql);
  const refused = r.refused.map((x) => x.rule);
  // Ways to make Postgres end a quote elsewhere than these rules do. The name \`a$E\` before a quote is no E string.
  if (/\\$E'/i.test(sql) || /standard_conforming_strings(?!\\s*(=|\\bto\\b)\\s*'?(on|true)\\b)/i.test(sql) || (/\\bE'/i.test(sql) && /'[ \\t]*(--[^\\n]*)?\\n\\s*'/.test(sql))) refused.push("unreadable-quoting");
  if (statements(sql).some((s) => /^DO\\b/i.test(s.text))) refused.push("do-block");
  return { refused: [...new Set(refused)], allowed: [...new Set(r.allowed.map((x) => x.rule))] };
});
writeFileSync(out, JSON.stringify(results));`;

/**
 * SM-06-L2: every migration that the last release (`since`, or null when there was none) did not have in the same place
 * with the same bytes. `migrationsCheck` is the path of DevOS's `addons/SM-06/files/src/migrations-check.mjs`.
 */
export async function migrationScan(src: SourceInput, since: string | null, migrationsCheck: string): Promise<MigrationScan> {
  const files = await tree(src);
  const before = new Set((since === null ? [] : await tree({ ...src, sha: since })).map((f) => `${f.id} ${f.path}`));
  const fresh = files.filter((f) => MIGRATIONS.test(f.mode === "120000" ? `${f.path}/` : f.path) && !BESIDES.test(basename(f.path)) && !before.has(`${f.id} ${f.path}`));
  const dir = mkdtempSync(join(tmpdir(), "s6-migrations-"));
  try {
    const findings: Finding[] = [], contracts: Finding[] = [], sqlFiles: Entry[] = [];
    for (const f of fresh) (f.mode.startsWith("100") && /\.sql$/i.test(f.path) ? sqlFiles : { push: (x: Entry) => findings.push(at("not_plain_sql", x)) }).push(f);
    const text = new Map<string, string | null>();
    await eachBlob(src, [...new Set(sqlFiles.map((f) => f.id))], (id, b) => {
      const s = b.toString("utf8");
      // Postgres ends a line comment at a carriage return too.
      text.set(id, Buffer.from(s, "utf8").equals(b) && !s.includes("\0") ? s.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n") : null);
    });
    const readable = sqlFiles.filter((f) => text.get(f.id) != null || (findings.push(at("not_plain_sql", f)), false));
    if (readable.length > 0) {
      const input = join(dir, "in.json"), output = join(dir, "out.json");
      writeFileSync(input, JSON.stringify(readable.map((f) => text.get(f.id))));
      const r = await run(process.execPath, ["--input-type=module", "-e", CHECK, input, output, migrationsCheck], { timeoutMs: src.timeoutMs });
      if (r.code !== 0 || !existsSync(output)) failed("migrations-check did not finish");
      const got = JSON.parse(readFileSync(output, "utf8")) as { refused: string[]; allowed: string[] }[];
      if (got.length !== readable.length) failed("migrations-check left a file out");
      got.forEach((g, i) => {
        for (const rule of g.refused) findings.push(at(rule.replace(/-/g, "_"), readable[i]!));
        // Without a release there is no old shape to drop later.
        for (const rule of g.allowed) (since === null ? findings : contracts).push(at(rule.replace(/-/g, "_"), readable[i]!));
      });
    }
    return { ...result("SM-06-L2", findings), contracts };
  } catch (e) {
    if (e instanceof ReadinessError) throw e;
    return failed("the migrations could not be read");
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
