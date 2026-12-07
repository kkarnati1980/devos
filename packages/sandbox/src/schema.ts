// M3.1-a (docs/modules/M3.1.md, decisions 1 and 4): the launcher's four requests and its catalogue. A request names a
// run, a project, a worktree id and a role, and limits at or under the caps; never an image, a host, a path or a Docker
// argument. Everything else comes from the catalogue, which the installer writes from the repo.
import { SandboxError } from "./errors.js";

/**
 * Design note "No exported value is validation state" (Codex PR342-r4): every check below reads a private value; what
 * is exported is a frozen copy for callers, so changing an export (or its `test` method) changes no decision.
 */
const ROLES_LIST = Object.freeze(["builder", "tester", "architect"] as const);
export const ROLES: readonly ["builder", "tester", "architect"] = Object.freeze([...ROLES_LIST]) as readonly ["builder", "tester", "architect"];
export type SandboxRole = (typeof ROLES_LIST)[number];
export interface Limits { wallMinutes: number; memoryMb: number; cpus: number; pids: number }
export interface StartRequest { op: "start"; runId: string; projectSlug: string; worktree: string; role: SandboxRole; limits?: Partial<Limits> }
export interface RunRequest { op: "cancel" | "status"; runId: string }
export interface ListRequest { op: "list" }
export type SandboxRequest = StartRequest | RunRequest | ListRequest;
export interface Catalogue {
  images: Record<SandboxRole, string>;
  proxyImage: string;
  hosts: Record<SandboxRole, string[]>;
  caps: Limits & { concurrent: number };
  worktreeRoot: string;
  modelKeyFile: string;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const UUID: RegExp = Object.freeze(new RegExp(UUID_RE.source));
/** S4's project slug pattern (packages/isolation SLUG). */
const SLUG_RE = /^[a-z0-9]([a-z0-9-]{0,38}[a-z0-9])?$/;
export const SLUG: RegExp = Object.freeze(new RegExp(SLUG_RE.source));
/** A worktree id is one path segment: no `/`, no `..`, no leading `.`. */
const WORKTREE_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
export const WORKTREE: RegExp = Object.freeze(new RegExp(WORKTREE_RE.source));
/**
 * An image pinned by digest, in Docker's reference grammar (Codex PR282-r1): `/`-separated path components, each
 * `[a-z0-9]+` joined by `.`, `_`, `__` or runs of `-` (no empty component, no leading or trailing separator); an
 * optional tag `[A-Za-z0-9_][A-Za-z0-9._-]{0,127}`; then `@sha256:` and 64 hex digits. Lower case, no registry port.
 */
const COMPONENT = "[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*";
const IMAGE_RE = new RegExp(`^${COMPONENT}(?:/${COMPONENT})+(?::[A-Za-z0-9_][A-Za-z0-9._-]{0,127})?@sha256:[0-9a-f]{64}$`);
export const IMAGE: RegExp = Object.freeze(new RegExp(IMAGE_RE.source));
/**
 * Codex PR282-r2 design note: a catalogue image must already be in Docker's normalised form, so Docker never rewrites
 * it (no `docker.io/` or `library/` prefix is added) and the length checked here is the length Docker checks. That
 * means: the first component is a registry host (it holds a `.`), at least one path component follows, a Docker Hub
 * host (`docker.io`; `index.docker.io` is refused, Docker rewrites it) has at least two path components, and the
 * whole name is at most 255 characters (so the repository path, which is shorter, is too).
 */
const REGISTRY = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/;
/** DEVOS-290 c2-b-ii, design note "Images are pinned by their local id": a full local image id names exactly one image by
 * its content; Docker never normalises or pulls it. Exactly `sha256:` and 64 lower-case hex digits, nothing around it. */
const LOCAL_ID_RE = /^sha256:[0-9a-f]{64}$/;
export function isPinnedImage(v: unknown): v is string {
  if (typeof v === "string" && LOCAL_ID_RE.test(v)) return true;
  if (typeof v !== "string" || !IMAGE_RE.test(v)) return false;
  const name = v.slice(0, v.indexOf("@")).replace(/:[^/]*$/, "");
  if (name.length > 255) return false;
  const [domain = "", ...path] = name.split("/");
  // Codex PR282-r3: the registry is a DNS name in Docker's domain grammar (labels of [a-z0-9-], no `_`), never a path.
  if (!REGISTRY.test(domain) || path.length === 0 || domain === "index.docker.io") return false;
  return domain !== "docker.io" || path.length >= 2;
}
/** An exact DNS name: lower case, at least one dot, no wildcard, not an IP literal (checked separately). */
const HOST_RE = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])?$/;
export const HOST: RegExp = Object.freeze(new RegExp(HOST_RE.source));
/** An absolute path whose segments are plain names (no `.`, `..` or empty segment). */
const ABS = /^(\/[A-Za-z0-9._-]+)+$/;
const absPath = (p: unknown): boolean => typeof p === "string" && ABS.test(p) && !p.split("/").some((seg) => seg === "." || seg === "..");
/** Codex PR279-r1: the ceilings are decision 4's caps for the KVM 4 server; a catalogue may only lower them. */
const CEILING_V: Readonly<Limits & { concurrent: number }> = Object.freeze({ wallMinutes: 45, memoryMb: 2048, cpus: 2, pids: 512, concurrent: 2 });
export const CEILING: Readonly<Limits & { concurrent: number }> = Object.freeze({ ...CEILING_V });
/** Codex PR279-r1: floors Docker and a useful run need (Docker refuses memory under 6 MB). */
const FLOOR_V: Readonly<Limits & { concurrent: number }> = Object.freeze({ wallMinutes: 1, memoryMb: 256, cpus: 1, pids: 64, concurrent: 1 });
export const FLOOR: Readonly<Limits & { concurrent: number }> = Object.freeze({ ...FLOOR_V });
const LIMIT_KEYS = ["wallMinutes", "memoryMb", "cpus", "pids"] as const;

const bad = (m: string): never => { throw new SandboxError("bad_request", m); };
const badCat = (m: string): never => { throw new SandboxError("bad_catalogue", m); };
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const posInt = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v > 0;
/** Codex PR282-r1: the message names only the allowed keys, never the input's key, which could hold a credential (F1). */
function onlyKeys(o: Record<string, unknown>, keys: readonly string[], fail: (m: string) => never): void {
  if (Object.keys(o).some((k) => !keys.includes(k))) fail(`unknown key (allowed: ${keys.join(", ")})`);
}

/** Validates one request against the shape only; `effectiveLimits` compares a start's limits with the catalogue's caps. */
export function parseRequest(v: unknown): SandboxRequest {
  if (!isObj(v)) return bad("request must be an object");
  const op = v.op;
  if (op === "list") { onlyKeys(v, ["op"], bad); return { op }; }
  if (op === "cancel" || op === "status") {
    onlyKeys(v, ["op", "runId"], bad);
    if (typeof v.runId !== "string" || !UUID_RE.test(v.runId)) bad("runId must be a lower-case uuid");
    return { op, runId: v.runId as string };
  }
  if (op !== "start") return bad("op must be start, cancel, status or list");
  onlyKeys(v, ["op", "runId", "projectSlug", "worktree", "role", "limits"], bad);
  if (typeof v.runId !== "string" || !UUID_RE.test(v.runId)) bad("runId must be a lower-case uuid");
  if (typeof v.projectSlug !== "string" || !SLUG_RE.test(v.projectSlug)) bad("projectSlug does not match the project slug pattern");
  if (typeof v.worktree !== "string" || !WORKTREE_RE.test(v.worktree)) bad("worktree must be one plain path segment");
  if (typeof v.role !== "string" || !(ROLES_LIST as readonly string[]).includes(v.role)) bad("role must be builder, tester or architect");
  const out: StartRequest = { op, runId: v.runId as string, projectSlug: v.projectSlug as string, worktree: v.worktree as string, role: v.role as SandboxRole };
  if (v.limits !== undefined) {
    if (!isObj(v.limits)) bad("limits must be an object");
    const l = v.limits as Record<string, unknown>;
    onlyKeys(l, LIMIT_KEYS, bad);
    const limits: Partial<Limits> = {};
    for (const k of LIMIT_KEYS) {
      if (l[k] === undefined) continue;
      // Codex PR279-r2: refused at the socket schema both below the floor and above decision 4's ceiling (no valid
      // catalogue can exceed it); effectiveLimits then compares with this catalogue's own, possibly lower, caps.
      if (!posInt(l[k]) || (l[k] as number) < FLOOR_V[k] || (l[k] as number) > CEILING_V[k]) bad(`limits.${k} must be an integer from ${FLOOR_V[k]} to ${CEILING_V[k]}`);
      limits[k] = l[k] as number;
    }
    out.limits = limits;
  }
  return out;
}

/** The effective limits of a start: the caps, lowered by the request. A request above a cap is refused, never clamped. */
export function effectiveLimits(req: StartRequest, cat: Catalogue): Limits {
  const out = { wallMinutes: cat.caps.wallMinutes, memoryMb: cat.caps.memoryMb, cpus: cat.caps.cpus, pids: cat.caps.pids };
  for (const k of LIMIT_KEYS) {
    const v = req.limits?.[k];
    if (v === undefined) continue;
    if (v > cat.caps[k]) bad(`limits.${k} is above the cap`);
    out[k] = v;
  }
  return out;
}

function hostList(v: unknown, role: string): string[] {
  if (!Array.isArray(v) || v.length > 20) return badCat(`hosts.${role} must be a list of at most 20 names`);
  for (const h of v) if (typeof h !== "string" || !HOST_RE.test(h) || /^[0-9.]+$/.test(h)) badCat(`hosts.${role} holds a name that is not an exact host name`);
  if (new Set(v).size !== v.length) badCat(`hosts.${role} has a duplicate`);
  return [...(v as string[])];
}

export function readCatalogue(v: unknown): Catalogue {
  if (!isObj(v)) return badCat("catalogue must be an object");
  onlyKeys(v, ["images", "proxyImage", "hosts", "caps", "worktreeRoot", "modelKeyFile"], badCat);
  const images = v.images, hosts = v.hosts, caps = v.caps;
  if (!isObj(images) || !isObj(hosts) || !isObj(caps)) return badCat("images, hosts and caps must be objects");
  onlyKeys(images, ROLES_LIST, badCat);
  onlyKeys(hosts, ROLES_LIST, badCat);
  onlyKeys(caps, [...LIMIT_KEYS, "concurrent"], badCat);
  const img = {} as Record<SandboxRole, string>;
  const hs = {} as Record<SandboxRole, string[]>;
  for (const r of ROLES_LIST) {
    const i = images[r];
    if (!isPinnedImage(i)) badCat(`images.${r} must be a local image id or a fully qualified image pinned by an @sha256 digest`);
    img[r] = i as string;
    hs[r] = hostList(hosts[r], r);
  }
  if (!isPinnedImage(v.proxyImage)) badCat("proxyImage must be a local image id or a fully qualified image pinned by an @sha256 digest");
  const c = {} as Limits & { concurrent: number };
  for (const k of [...LIMIT_KEYS, "concurrent"] as const) {
    if (!posInt(caps[k]) || (caps[k] as number) > CEILING_V[k] || (caps[k] as number) < FLOOR_V[k]) badCat(`caps.${k} must be an integer from ${FLOOR_V[k]} to ${CEILING_V[k]}`);
    c[k] = caps[k] as number;
  }
  for (const k of ["worktreeRoot", "modelKeyFile"] as const) {
    if (!absPath(v[k])) badCat(`${k} must be an absolute path of plain segments`);
  }
  return { images: img, proxyImage: v.proxyImage as string, hosts: hs, caps: c, worktreeRoot: v.worktreeRoot as string, modelKeyFile: v.modelKeyFile as string };
}
