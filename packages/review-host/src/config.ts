// M3.4-c3-b-3b (docs/modules/M3.4.md, design note "The service is put together in one place and starts only whole"): what
// the installer writes for the service, read strictly, and the three secrets, read by path at the moment of use.
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import type { Remote } from "./commit.js";

/** `config.json`. It names where the secrets are and never holds one. */
export interface ReviewConfig {
  /** The socket the API's worker is given (its directory, owner and group are the unit's). */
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

const MAX_SECRET = 4096;
/** The shape of a GitHub token. */
export const isToken = (t: string): boolean => /^[A-Za-z0-9_]{20,500}$/.test(t);
/** One secret from its file: a regular file (no link) of the service's own user, one line. Read at the moment of use, so a new key applies at once. */
export async function readSecret(file: string): Promise<string> {
  const f = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = await f.stat();
    // The service's own, and closed to others: the model's user is one of them.
    if (!st.isFile() || st.uid !== process.getuid?.() || st.size > MAX_SECRET || (st.mode & 0o077) !== 0) throw new Error("review-secret-refused");
    return (await f.readFile("latin1")).replace(/\r?\n$/, "");
  } finally { await f.close(); }
}

/** M2.4 makes every project's repository `<owner>/devos-<slug>`. The token travels in the environment, never in the URL. */
export function githubRemote(o: { owner: string; token: () => Promise<string> }): (slug: string) => Promise<Remote> {
  return async (slug) => {
    const token = await o.token();
    if (!isToken(token)) throw new Error("review-secret-refused");
    return {
      url: `https://github.com/${o.owner}/devos-${slug}.git`,
      env: { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader", GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}` },
    };
  };
}

/** The account the model runs as; the unit's nft rules name it, so the service checks the config's uid against it. */
export const MODEL_USER = "devos-reviewer";
