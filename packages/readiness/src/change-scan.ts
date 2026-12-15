// S6-b-2 (docs/modules/S6.md, decision 13): DevOS's own checks of one commit's dependencies and migrations, read from the
// same bare clone as the source scans. Nothing of the app runs, and its copies of the two template checks are not used.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";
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
  /** For tests: the npm program (default `npm`). */
  npm?: string;
}
export interface DependencyScans {
  /** SM-14-L1 */
  audit: ScanResult;
  /** SM-14-F1, with the report itself: each licence and the packages that state it. */
  licences: ScanResult & { report: Record<string, string[]> };
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => v !== null && typeof v === "object" && !Array.isArray(v);
const REGISTRY = "https://registry.npmjs.org/";
const DEP_FIELDS = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"];
const NAME = /^(?:@[a-z0-9~_-][a-z0-9._~-]*\/)?[a-z0-9~_-][a-z0-9._~-]*$/i;
const VERSION = /^\d{1,16}\.\d{1,16}\.\d{1,16}(?:-[0-9a-z.-]+)?(?:\+[0-9a-z.-]+)?$/i;
/** Manifests and lockfiles that this scan does not read: what they install would go unseen. */
const OTHER_MANIFEST = /^(npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|pnpm-workspace\.yaml|bun\.lockb?|deno\.(jsonc?|lock)|requirements[^/]*\.(txt|in)|setup\.(py|cfg)|pyproject\.toml|poetry\.lock|uv\.lock|pipfile(\.lock)?|go\.mod|cargo\.toml|gemfile|composer\.json|pom\.xml|build\.gradle(\.kts)?)$/i;

const json = (bytes: Buffer | undefined): unknown => { try { return bytes === undefined ? undefined : JSON.parse(bytes.toString("utf8")); } catch { return null; } };

/** npm with nothing of the host's or the app's settings, only DevOS's registry. */
async function npm(tools: DependencyTools, dir: string, args: string[], timeoutMs?: number): Promise<{ code: number; body: unknown }> {
  const { HTTPS_PROXY, https_proxy, NO_PROXY, no_proxy, NODE_EXTRA_CA_CERTS } = process.env;
  const r = await run(tools.npm ?? "npm", [
    ...args, "--json", "--ignore-scripts", `--registry=${REGISTRY}`, `--userconfig=${devNull}`, `--globalconfig=${join(dir, "none")}`, `--cache=${join(dir, "cache")}`, "--no-fund", "--no-update-notifier",
  ], { timeoutMs, cwd: dir, env: { HOME: dir, HTTPS_PROXY, https_proxy, NO_PROXY, no_proxy, NODE_EXTRA_CA_CERTS } });
  return { code: r.code, body: json(r.out) };
}

interface Locked { key: string; name: string; version: string; id: string; entry: Obj }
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

/**
 * What the registry itself says about each package: npm resolves every one of them afresh, under a name of DevOS's, into
 * a lockfile of DevOS's. Null when the registry does not have one of them.
 */
async function fromRegistry(tools: DependencyTools, dir: string, ids: readonly string[], timeoutMs?: number): Promise<Map<string, Obj> | { missing: string }> {
  mkdirSync(dir);
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "devos-scan", version: "0.0.0", private: true, dependencies: Object.fromEntries(ids.map((id, i) => [`p${i}`, `npm:${id}`])) }));
  const r = await npm(tools, dir, ["install", "--package-lock-only", "--force", "--legacy-peer-deps", "--no-audit"], timeoutMs);
  if (r.code !== 0) {
    const error = isObj(r.body) && isObj(r.body.error) ? r.body.error : {};
    const said = `${String(error.summary)}\n${String(error.detail)}`;
    // Only a package of the app's own list is the app's fault; one that npm wanted besides is not.
    const missing = ["ETARGET", "E404"].includes(String(error.code)) ? ids.find((id) => new RegExp(`(^|[\\s'"])${id.replace(/[^\w@/-]/g, "\\$&")}(['"\\s]|\\.?$|\\.\\s)`, "m").test(said)) : undefined;
    return missing === undefined ? failed("npm could not resolve the packages") : { missing };
  }
  const lock = json(readFileSync(join(dir, "package-lock.json")));
  const found = new Map<string, Obj>();
  ids.forEach((id, i) => {
    const e = isObj(lock) && isObj(lock.packages) ? lock.packages[`node_modules/p${i}`] : undefined;
    if (!isObj(e) || `${String(e.name)}@${String(e.version)}` !== id || typeof e.integrity !== "string") return failed("npm resolved another package");
    found.set(id, e);
  });
  return found;
}

const bundles = (e: Obj | undefined): boolean => e?.bundleDependencies === true || (Array.isArray(e?.bundleDependencies) && e.bundleDependencies.length > 0);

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

    const findings: Finding[] = files.filter((f) => OTHER_MANIFEST.test(basename(f.path))).map((f) => at("manifest_not_scanned", f));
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

    const ids = [...new Set(packages.map((p) => p.id))].sort();
    const known = await fromRegistry(tools, join(dir, "registry"), ids, src.timeoutMs);
    if (!(known instanceof Map)) return both([here("not_from_registry", known.missing)]);
    const byKey = new Map(packages.map((p) => [p.key, known.get(p.id)]));
    for (const p of packages) {
      const real = known.get(p.id)!;
      if (p.entry.resolved === real.resolved && p.entry.integrity === real.integrity) continue;
      // A package inside another's archive has no address of its own; the outer one must really carry some.
      let outer = p.key, bundled = false;
      while (p.entry.inBundle === true && p.entry.resolved === undefined && p.entry.integrity === undefined && !bundled && outer.includes("/node_modules/")) {
        outer = outer.slice(0, outer.lastIndexOf("/node_modules/"));
        bundled = bundles(byKey.get(outer));
      }
      if (!bundled) findings.push(here("not_the_registrys", p.id));
    }
    if (findings.length > 0) return both(findings);

    const work = join(dir, "app");
    mkdirSync(work);
    // Only what says which packages there are: no script, setting or engine rule of the app reaches npm.
    const own = pkg as Obj;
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
      const cut = id.lastIndexOf("@"), l = known.get(id)!.license, said = typeof l === "string" && l.trim() !== "" ? l.trim().slice(0, 200) : "none stated";
      (listing[said] ??= []).push({ name: id.slice(0, cut), versions: [id.slice(cut + 1)], license: said });
    }
    const policy = { ...JSON.parse(readFileSync(tools.licencePolicy, "utf8")) as Obj, reviewed: [] };
    const judged = licence.evaluate(listing, policy);
    const approved = (id: string): boolean => (tools.approved ?? []).some((a) => a.versions.some((v) => `${a.name}@${v}` === id) && known.get(id)?.license === a.licence);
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
const results = JSON.parse(readFileSync(dir, "utf8")).map((sql) => {
  const r = checkSql(sql);
  const refused = r.refused.map((x) => x.rule);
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
  const fresh = files.filter((f) => MIGRATIONS.test(f.path) && !BESIDES.test(basename(f.path)) && !before.has(`${f.id} ${f.path}`));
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
