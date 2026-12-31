// S5-c2-a (docs/modules/S5.md, rule 21): the API side of S5's selection challenge. It goes to the host review service as a
// review does (M3.4 decision 8, `kind: challenge`), over the same one exchange, and is never retried here. It judges no
// commit: there is no pull request yet, so the request names only the commit the requirements were read at, and the prompt
// S5 made. The answer's text is not judged here: S5's driver reads it with `readJsonText` and `parseChallenge`.
import { ReviewError } from "./errors.js";
import { SHA_PATTERN } from "./verdict.js";
import { DEADLINE_PASSED, parseUsage, type ReviewUsage } from "./client.js";
import { readJsonText } from "./json-text.js";
import { readFields } from "./strict-read.js";
import { MAX_REPLY_BYTES, callService, checkDeadline, readCallOptions, type CallFailure, type CallOptions } from "./transport.js";

const SHA_RE = new RegExp(SHA_PATTERN);

/** Under `MAX_REQUEST_BYTES` also when JSON writes every character as 6 bytes. */
export const MAX_CHALLENGE_PROMPT = 1_000_000;
/** The longest answer S5's driver reads. */
export const MAX_CHALLENGE_TEXT = 200_000;

export interface ChallengeRequest { kind: "challenge"; head: string; prompt: string; deadlineAt?: number }
export type ChallengeCallResult =
  /** `text` is one JSON value, or empty when Codex wrote something else: that was paid for too. */
  | { status: "answer"; text: string; usage: ReviewUsage }
  | CallFailure
  | { status: "error"; reason: "service_error" };

/** Reads the request once into its own copy and checks every field. */
export function parseChallengeRequest(raw: unknown): ChallengeRequest {
  try {
    const f = readFields(raw, ["kind", "head", "prompt"], "request", ["deadlineAt"]);
    const [kind, head, prompt] = ["kind", "head", "prompt"].map((k) => f.get(k));
    if (kind !== "challenge") throw new ReviewError("bad_input", "kind must be challenge");
    if (typeof head !== "string" || !SHA_RE.test(head)) throw new ReviewError("bad_input", "head must be 40 lower-case hex");
    if (typeof prompt !== "string" || prompt.trim() === "" || prompt.length > MAX_CHALLENGE_PROMPT) throw new ReviewError("bad_input", `prompt must be 1..${MAX_CHALLENGE_PROMPT} characters`);
    const req: ChallengeRequest = { kind, head, prompt };
    if (f.has("deadlineAt")) req.deadlineAt = checkDeadline(f.get("deadlineAt"));
    return req;
  } catch (e) {
    if (e instanceof ReviewError) throw e;
    throw new ReviewError("bad_input", "reading the request threw");
  }
}

/** The answer and its usage: 2 objects; 2 commas and the usage's 4. */
const ANSWER_BOUNDS = { depth: 2, containers: 2, separators: 6, length: MAX_REPLY_BYTES } as const;

/** c1's rules for an answer (`readAnswer` in client.ts), with the text in the verdict's place. */
function readChallengeAnswer(line: Buffer, hadDeadline: boolean): ChallengeCallResult {
  let v: unknown;
  try { v = readJsonText(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(line), ANSWER_BOUNDS); } catch { return { status: "error", reason: "bad_reply" }; }
  if (typeof v !== "object" || v === null || Array.isArray(v)) return { status: "error", reason: "bad_reply" };
  const a = v as Record<string, unknown>;
  const keys = Object.keys(a).sort().join(",");
  if (a.ok === false && keys === "error,ok" && a.error === DEADLINE_PASSED) return { status: "error", reason: hadDeadline ? "not_sent" : "bad_reply" };
  if (a.ok === false && keys === "error,ok" && typeof a.error === "string") return { status: "error", reason: "service_error" };
  if (a.ok !== true || keys !== "ok,text,usage" || typeof a.text !== "string" || a.text.length > MAX_CHALLENGE_TEXT) return { status: "error", reason: "bad_reply" };
  try { return { status: "answer", text: a.text, usage: parseUsage(a.usage) }; } catch { return { status: "error", reason: "bad_reply" }; }
}

/**
 * Sends one challenge over the shared exchange and reads one answer: `{ok: true, text, usage}` or `{ok: false, error}`.
 * The options are `requestReview`'s, and `deadlineAt` is required, in the request or in the options. Bad input throws `ReviewError("bad_input")` before anything is sent; every other
 * failure is an `error`, never a retry.
 */
export function requestChallenge(socketPath: string, raw: unknown, opts: CallOptions = {}): Promise<ChallengeCallResult> {
  const o = readCallOptions(opts);
  const req = parseChallengeRequest(raw);
  // Rule 21, "a challenge always carries its deadline" (PR568-r1): the service can say a call did not start only to a request
  // with a deadline, so one without it would turn a call that never started into `service_error`, which reads as maybe paid.
  if (req.deadlineAt === undefined && !o.has("deadlineAt")) throw new ReviewError("bad_input", "a challenge needs deadlineAt");
  return callService<ChallengeCallResult>(socketPath, req, o, readChallengeAnswer);
}
