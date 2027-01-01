// M3.4-c3-b-2b (docs/modules/M3.4.md, design note "Codex never holds a key"): one Codex run: a review of one checkout, or S5's challenge.
import { chmod, chown, mkdir, writeFile } from "node:fs/promises";
import dns from "node:dns/promises";
import { dirname, join } from "node:path";
import { CHALLENGE_VERDICTS, MAX_CHALLENGE_TEXT, NotStarted, parseVerdict, readJsonText, type ReviewUsage, type RunOptions } from "@devos/review";
import { isBlockedAddress } from "@devos/sandbox";
import type { ReviewedCommit } from "./commit.js";
import { holdsKey, isKey, orStop } from "./keys.js";
import { runProcess } from "./process.js";
import { CODEX_HOST, openRelay, type RelayOptions } from "./relay.js";

export interface CodexOptions {
  bin: string;
  model: string;
  effort: "low" | "medium" | "high";
  apiKey: () => Promise<string>;
  /** The model's own user: no access to the service's files. Always given, and never root (uid or gid 0). */
  user: { readonly uid: number; readonly gid: number };
  lookupAll?: (host: string) => Promise<string[]>;
  open?: RelayOptions["open"];
}

const MAX_EVENTS_BYTES = 64 * 1_048_576;
const MODEL_RE = /^[A-Za-z0-9._:-]{1,64}$/;
const CHECK_MS = 60_000;

/** M0.3's schema, so Codex is held to the shape while it writes; `parseVerdict` decides. */
const SCHEMA = {
  type: "object", additionalProperties: false, required: ["verdict", "sha", "summary", "findings"],
  properties: {
    verdict: { type: "string", enum: ["PASS", "CHANGES_REQUESTED"] }, sha: { type: "string" }, summary: { type: "string" },
    findings: { type: "array", items: {
      type: "object", additionalProperties: false, required: ["severity", "file", "line", "evidence", "consequence"],
      properties: { severity: { type: "string", enum: ["high", "medium", "low"] }, file: { type: "string" }, line: { type: "integer" }, evidence: { type: "string" }, consequence: { type: "string" } },
    } },
  },
};

/** The same for S5's selection challenge; `parseChallenge` decides, in the API. */
const CHALLENGE_SCHEMA = {
  type: "object", additionalProperties: false, required: ["sha", "items"],
  properties: {
    sha: { type: "string" },
    items: { type: "array", items: {
      type: "object", additionalProperties: false, required: ["module", "verdict", "reason", "requirement_ids"],
      properties: { module: { type: "string" }, verdict: { type: "string", enum: [...CHALLENGE_VERDICTS] }, reason: { type: "string" }, requirement_ids: { type: "array", items: { type: "string" } } },
    } },
  },
};

/**
 * The checkout belongs to the service's user, which git refuses to read for another one unless it is told. Codex's own git
 * reads this from its environment; the model's commands get it from the configuration, because they inherit only a few names.
 */
const gitTrust = (dir: string): Record<string, string> => ({ GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "safe.directory", GIT_CONFIG_VALUE_0: dir, GIT_CONFIG_NOSYSTEM: "1", GIT_OPTIONAL_LOCKS: "0" });

/**
 * Codex's whole configuration. The reviewed repository adds nothing to it: no AGENTS.md (`project_doc_max_bytes`), no
 * skills, and no `.codex` folder (the project is not trusted). No web search and no agents of its own, so every token is
 * this run's. No plugins, apps or analytics, which Codex otherwise fetches from and reports to other hosts (F3).
 */
const config = (model: string, effort: string, baseUrl: string, dir: string, idleMs: number): string => `model = "${model}"
model_reasoning_effort = "${effort}"
model_provider = "relay"
approval_policy = "never"
sandbox_mode = "read-only"
web_search = "disabled"
project_doc_max_bytes = 0
allow_login_shell = false
[features]
multi_agent = false
goals = false
plugins = false
apps = false
[agents]
enabled = false
[analytics]
enabled = false
[skills]
include_instructions = false
[shell_environment_policy]
inherit = "core"
exclude = ["RELAY_TOKEN"]
set = { ${Object.entries(gitTrust(dir)).map(([k, v]) => `${k} = ${JSON.stringify(v)}`).join(", ")} }
[model_providers.relay]
name = "relay"
base_url = "${baseUrl}"
env_key = "RELAY_TOKEN"
wire_api = "responses"
request_max_retries = 0
stream_max_retries = 0
stream_idle_timeout_ms = ${idleMs}
`;

/** A user that is not root: whole positive ids, for both the user and its group. */
const isModelUser = (u: unknown): u is { uid: number; gid: number } => {
  if (typeof u !== "object" || u === null) return false;
  const { uid, gid } = u as { uid?: unknown; gid?: unknown };
  return [uid, gid].every((id) => Number.isSafeInteger(id) && (id as number) > 0);
};

const systemLookup = async (host: string): Promise<string[]> => (await dns.lookup(host, { all: true, verbatim: true })).map((a) => a.address);

export type CodexHome = Pick<CodexOptions, "model" | "effort" | "user">;
/** Codex's home for one run: its whole configuration and the answer's schema, readable to its user. Returns the schema's path. */
export async function makeHome(o: CodexHome, home: string, baseUrl: string, dir: string, idleMs: number, answer: object = SCHEMA): Promise<string> {
  const schema = join(home, "answer.schema.json");
  await mkdir(home, { mode: 0o700 });
  await writeFile(join(home, "config.toml"), config(o.model, o.effort, baseUrl, dir, idleMs));
  await writeFile(schema, JSON.stringify(answer));
  for (const f of [join(home, "config.toml"), schema]) await chmod(f, 0o644);
  await chown(home, o.user.uid, o.user.gid);
  return schema;
}
/** The whole environment of Codex's process. */
export const codexEnv = (home: string, dir: string, token: string): Record<string, string> => ({
  PATH: "/usr/local/bin:/usr/bin:/bin", HOME: home, CODEX_HOME: home, LC_ALL: "C.UTF-8", RELAY_TOKEN: token,
  ...gitTrust(dir),
});

/** One Codex review of a checkout. A final text that is not a verdict for this head is `verdict: null` with its usage. */
export function runCodex(o: CodexOptions, c: Pick<ReviewedCommit, "dir" | "head" | "unchanged">, prompt: string, run: RunOptions): Promise<{ usage: ReviewUsage; verdict: unknown }> {
  return askCodex(o, c.dir, prompt, run, SCHEMA, [], async ({ said, usage }) => {
    // Its own signal: a stop after the model has ended does not undo what was paid for.
    if (!(await c.unchanged(AbortSignal.timeout(CHECK_MS)))) throw new Error("codex-checkout-changed");
    let verdict: unknown = null;
    try { verdict = said === null ? null : parseVerdict(said, c.head); } catch { /* not a verdict: paid for, and reported as such */ }
    return { usage, verdict };
  });
}

/** What the largest challenge stays well inside: 21 items, each with at most 20 ids. */
const CHALLENGE_BOUNDS = { length: MAX_CHALLENGE_TEXT, depth: 4, containers: 100, separators: 1_000 };

/**
 * S5's selection challenge (docs/modules/S5.md, rule 21): the prompt holds all there is to judge, so Codex starts in an empty
 * directory. The text given is written again from the JSON that was read, so the check for the key covers it whole; a final
 * text that is not one JSON value is empty, with its usage.
 */
export function challengeCodex(o: CodexOptions, dir: string, prompt: string, run: RunOptions): Promise<{ usage: ReviewUsage; text: string }> {
  return askCodex(o, dir, prompt, run, CHALLENGE_SCHEMA, ["--skip-git-repo-check"], async ({ said, usage }, clean) => {
    let value: unknown;
    try { value = readJsonText(said ?? "", CHALLENGE_BOUNDS); } catch { return { usage, text: "" }; }
    clean(value);
    const text = JSON.stringify(value);
    return { usage, text: text.length > MAX_CHALLENGE_TEXT ? "" : text };
  });
}

type Said = { said: string | null; usage: ReviewUsage };
/**
 * Runs Codex once in `dir` and gives what `read` makes of its last message. It throws `NotStarted` while no model call has
 * left the relay; any later failure is a plain error, charged the estimate. `clean` throws for a value that holds the key;
 * what `read` returns is always checked.
 */
async function askCodex<T>(o: CodexOptions, dir: string, prompt: string, run: RunOptions, answer: object, args: readonly string[], read: (s: Said, clean: (v: unknown) => void) => Promise<T>): Promise<T> {
  if (!MODEL_RE.test(o.model)) throw new NotStarted("bad_model");
  // Codex PR561-r2 (M3.4 c3-b-2b decision 5): a missing or root identity would run the model as the service. Checked at
  // run time too, since a caller in JavaScript is not held by the type.
  if (!isModelUser(o.user)) throw new NotStarted("bad_user");
  let key: string;
  try { key = await orStop(o.apiKey(), run.signal); } catch (e) { throw e instanceof NotStarted ? e : new NotStarted("no_key"); }
  if (!isKey(key)) throw new NotStarted("no_key");
  let addresses: string[];
  try { addresses = await orStop((o.lookupAll ?? systemLookup)(CODEX_HOST), run.signal); } catch (e) { throw e instanceof NotStarted ? e : new NotStarted("no_address"); }
  const address = addresses[0];
  if (address === undefined || addresses.some(isBlockedAddress)) throw new NotStarted("no_address");

  const clean = (v: unknown): void => { if (holdsKey(v, key)) throw new Error("codex-answer-holds-key"); };
  const home = join(dirname(dir), "codex");
  const relay = await openRelay({ key, model: o.model, address, signal: run.signal, mayStart: run.mayStart, ...(o.open ? { open: o.open } : {}) }).catch(() => { throw new NotStarted("no_relay"); });
  try {
    const schema = await makeHome(o, home, relay.baseUrl, dir, Math.max(1, Math.ceil(run.timeoutMs)), answer);
    const r = await runProcess(o.bin, ["exec", "--json", "--ephemeral", "--strict-config", "--sandbox", "read-only", "--output-schema", schema, ...args, "-C", dir, "-"], {
      env: codexEnv(home, dir, relay.token), cwd: dir, input: prompt, signal: run.signal, timeoutMs: run.timeoutMs, maxBytes: MAX_EVENTS_BYTES, user: { uid: o.user.uid, gid: o.user.gid },
    });
    if (!relay.started()) throw new NotStarted(r.end === "aborted" ? "stopped" : r.end === "spawn_failed" ? "codex_missing" : "codex_made_no_call");
    // A paid answer that held the key was cut before Codex read it; the review is charged and reported, never used.
    if (relay.leaked()) throw new Error("codex-answer-holds-key");
    // Design note "The answer is judged whole" (PR561-r3): an answer too big or not an event stream was cut, unread; paid.
    if (relay.bad()) throw new Error("codex-bad-answer");
    if (r.end !== "exit" || r.code !== 0) throw new Error("codex-failed");
    let events: string;
    // Fatal UTF-8: an event stream that is not text is a paid failure, never text with U+FFFD in a finding.
    try { events = new TextDecoder("utf-8", { fatal: true }).decode(r.stdout); } catch { throw new Error("codex-bad-events"); }
    const out = await read(readEvents(events, o.model), clean);
    clean(out);
    return out;
  } catch (e) {
    throw e instanceof NotStarted || relay.started() ? e : new NotStarted("codex_home_failed");
  } finally {
    await relay.close();
  }
}

/** Codex's event stream: the last message is its answer, and the one finished turn holds the tokens of all its calls. */
function readEvents(out: string, model: string): Said {
  let said: string | null = null;
  let used: Record<string, unknown> | null = null;
  for (const line of out.split("\n")) {
    if (line === "") continue;
    let ev: { type?: unknown; item?: { type?: unknown; text?: unknown }; usage?: Record<string, unknown> } | null;
    try { ev = JSON.parse(line) as typeof ev; } catch { throw new Error("codex-bad-events"); }
    if (ev?.type === "turn.failed") throw new Error("codex-failed");
    if (ev?.type === "item.completed" && ev.item?.type === "agent_message" && typeof ev.item.text === "string") said = ev.item.text;
    if (ev?.type === "turn.completed") {
      if (used !== null) throw new Error("codex-bad-events");
      used = ev.usage ?? null;
      if (typeof used !== "object" || used === null) throw new Error("codex-no-usage");
    }
  }
  if (used === null) throw new Error("codex-no-usage");
  // Presence is an own key, never a value (as in `parseUsage`): a count written as `null` is kept, and refused below.
  const cached = Object.hasOwn(used, "cached_input_tokens") ? used.cached_input_tokens : 0;
  const written = Object.hasOwn(used, "cache_write_input_tokens") ? used.cache_write_input_tokens : 0;
  // Only plain counts are subtracted: `null - 0` or `"100" - 0` would pass as a number and understate the input.
  const count = (v: unknown): boolean => Number.isSafeInteger(v) && (v as number) >= 0;
  if (![used.input_tokens, cached, written].every(count)) throw new Error("codex-bad-usage");
  // Codex counts input read from and written to the cache inside its input; M1.5 counts each apart. `parseUsage` (in the service) judges every value.
  const usage = { model, inputTokens: (used.input_tokens as number) - (cached as number) - (written as number), outputTokens: used.output_tokens, cacheReadTokens: cached, cacheWriteTokens: written } as ReviewUsage;
  return { said, usage };
}
