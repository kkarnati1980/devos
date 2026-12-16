// M3.4-c3-b-3b (docs/modules/M3.4.md, design note "The service is put together in one place and starts only whole"): what
// the installer writes for the service, read strictly. The three secrets are read by path at the moment of use.

/** `config.json`. It names where the secrets are and never holds one. */
export interface ReviewConfig {
  /** The service's socket. The API's container mounts its directory; the directory's parent is the unit's, root's only. */
  socket: string;
  /** Where commits are checked out; the model's user must be able to reach it, so it is not under /root. */
  root: string;
  concurrency: number;
  codex: { bin: string; model: string; effort: "low" | "medium" | "high"; uid: number; gid: number; keyFile: string };
  opus: { model: string; keyFile: string };
  github: { owner: string; tokenFile: string };
}

/** An absolute path with no `..`, `.` or empty part. */
const PATH = /^(?:\/\.?[A-Za-z0-9_-][A-Za-z0-9._-]*)+$/;
const MODEL = /^[A-Za-z0-9._:-]{1,64}$/;
const OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const path = (v: unknown): v is string => typeof v === "string" && v.length <= 200 && PATH.test(v);
const model = (v: unknown): v is string => typeof v === "string" && MODEL.test(v);
const int = (v: unknown, min: number, max: number): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= min && v <= max;
/** The object with exactly these keys, or null. */
const exact = (v: unknown, keys: readonly string[]): Record<string, unknown> | null =>
  typeof v === "object" && v !== null && !Array.isArray(v) && Object.keys(v).sort().join() === [...keys].sort().join() ? (v as Record<string, unknown>) : null;

/** Throws for anything but a whole, valid configuration: a wrong one stops the start, never a later review. */
export function parseConfig(text: string): ReviewConfig {
  const bad = (what: string): never => { throw new Error(`review-config-${what}`); };
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { return bad("json"); }
  const c = exact(raw, ["socket", "root", "concurrency", "codex", "opus", "github"]) ?? bad("keys");
  const codex = exact(c.codex, ["bin", "model", "effort", "uid", "gid", "keyFile"]) ?? bad("codex");
  const opus = exact(c.opus, ["model", "keyFile"]) ?? bad("opus");
  const github = exact(c.github, ["owner", "tokenFile"]) ?? bad("github");
  if (!path(c.socket) || !path(c.root)) return bad("path");
  if (!int(c.concurrency, 1, 8)) return bad("concurrency");
  // The model's user is never root: root reads every file here.
  if (!int(codex.uid, 1, 0x7fffffff) || !int(codex.gid, 1, 0x7fffffff)) return bad("user");
  if (!path(codex.bin) || !path(codex.keyFile) || !model(codex.model) || !["low", "medium", "high"].includes(codex.effort as string)) return bad("codex");
  if (!path(opus.keyFile) || !model(opus.model)) return bad("opus");
  if (!path(github.tokenFile) || typeof github.owner !== "string" || !OWNER.test(github.owner)) return bad("github");
  return raw as ReviewConfig;
}

// Shared with the scan service (S6-c2-b-3b).
export { githubRemote, readSecret } from "@devos/sandbox";
