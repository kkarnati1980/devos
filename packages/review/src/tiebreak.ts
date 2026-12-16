// M3.4-c2-b-2b-3c-1 (docs/modules/M3.4.md, design note "The tie-break asks once and is checked like a verdict"): the API
// side of D1's Opus tie-break call. It goes to the same host review service as a review (decision 8: `kind: tie-break`),
// over the same one exchange (`callService`), and its answer is checked as strictly as a verdict: exactly one ruling per
// disputed finding, each once, for exactly the requested head. Never retried (an Opus call costs money).
import { ReviewError } from "./errors.js";
import { SHA_PATTERN } from "./verdict.js";
import { CONTRACT_PATH_PATTERN, DEADLINE_PASSED, SLUG_PATTERN, parseUsage, type ReviewUsage } from "./client.js";
import { readJsonText } from "./json-text.js";
import { readExact, readFields } from "./strict-read.js";
import { MAX_DISPUTES, REASON_CAP, readDisputes, readList, text, type Dispute } from "./disputes.js";
import { MAX_REPLY_BYTES, callService, checkDeadline, readCallOptions, type CallFailure, type CallOptions } from "./transport.js";

export { FINDING_ID_PATTERN, MAX_DISPUTES, REASON_CAP } from "./disputes.js";
export type { Dispute } from "./disputes.js";

const SLUG_RE = new RegExp(SLUG_PATTERN);
const CONTRACT_RE = new RegExp(CONTRACT_PATH_PATTERN);
const SHA_RE = new RegExp(SHA_PATTERN);

/** The fixed tie-break request. `round` is the 0-based M3.4 round whose disputed findings are ruled on. */
export interface TieBreakRequest { projectSlug: string; base: string; head: string; contract: string; kind: "tie-break"; round: number; disputes: Dispute[]; deadlineAt?: number }
/** Opus's ruling on one disputed finding, with its reason (decision 5). */
export interface TieBreakRuling { finding: string; outcome: "upheld" | "dismissed"; reason: string }
export type TieBreakCallResult =
  | { status: "rulings"; rulings: TieBreakRuling[]; usage: ReviewUsage }
  /** The service ran Opus but its rulings did not check out: the call was paid for, so its usage is kept. */
  | { status: "error"; reason: "bad_rulings"; usage: ReviewUsage }
  | CallFailure
  | { status: "error"; reason: "service_error" };

const KEYS = ["projectSlug", "base", "head", "contract", "kind", "round", "disputes"] as const;

/** Reads the request once into its own copy and checks every field; disputes are distinct finding ids. */
export function parseTieBreakRequest(raw: unknown): TieBreakRequest {
  try {
    const f = readFields(raw, KEYS, "request", ["deadlineAt"]);
    const [projectSlug, base, head, contract, kind, round, disputes] = KEYS.map((k) => f.get(k));
    if (typeof projectSlug !== "string" || !SLUG_RE.test(projectSlug)) throw new ReviewError("bad_input", "bad projectSlug");
    if (typeof base !== "string" || !SHA_RE.test(base)) throw new ReviewError("bad_input", "base must be 40 lower-case hex");
    if (typeof head !== "string" || !SHA_RE.test(head)) throw new ReviewError("bad_input", "head must be 40 lower-case hex");
    if (base === head) throw new ReviewError("bad_input", "base and head are the same commit");
    if (typeof contract !== "string" || !CONTRACT_RE.test(contract)) throw new ReviewError("bad_input", "contract must be docs/modules/<id>.md");
    if (kind !== "tie-break") throw new ReviewError("bad_input", "kind must be tie-break");
    if (typeof round !== "number" || !Number.isSafeInteger(round) || round < 0 || Object.is(round, -0) || round > 199) throw new ReviewError("bad_input", "round must be an integer in 0..199");
    const req: TieBreakRequest = { projectSlug, base, head, contract, kind, round, disputes: readDisputes(disputes, "dispute") };
    if (f.has("deadlineAt")) req.deadlineAt = checkDeadline(f.get("deadlineAt"));
    return req;
  } catch (e) {
    if (e instanceof ReviewError) throw e;
    throw new ReviewError("bad_input", "reading the request threw");
  }
}

/**
 * Checks Opus's rulings against the disputes they answer (pure, no IO): a plain list of exactly one ruling per disputed
 * finding, each once, nothing else; `outcome` `upheld` or `dismissed`; `reason` 1..2000 characters. Returns its own
 * copy in the disputes' order. Anything else throws `ReviewError("bad_verdict")`: a ruling is never guessed or completed.
 */
export function parseRulings(raw: unknown, disputed: readonly string[]): TieBreakRuling[] {
  try {
    const items = readList(raw, MAX_DISPUTES, "rulings");
    const byId = new Map<string, TieBreakRuling>();
    for (const [i, x] of items.entries()) {
      const [finding, outcome, reason] = readExact(x, ["finding", "outcome", "reason"], `ruling ${i + 1}`);
      if (typeof finding !== "string" || !disputed.includes(finding) || byId.has(finding)) throw new ReviewError("bad_verdict", `ruling ${i + 1} is not for a disputed finding, or repeats one`);
      if (outcome !== "upheld" && outcome !== "dismissed") throw new ReviewError("bad_verdict", `ruling ${i + 1} has a bad outcome`);
      if (!text(reason, REASON_CAP)) throw new ReviewError("bad_verdict", `ruling ${i + 1}: reason must be 1..${REASON_CAP} characters`);
      byId.set(finding, { finding, outcome, reason });
    }
    if (byId.size !== disputed.length) throw new ReviewError("bad_verdict", "a disputed finding has no ruling");
    return disputed.map((f) => byId.get(f)!);
  } catch (e) {
    if (e instanceof ReviewError && e.code === "bad_verdict") throw e;
    throw new ReviewError("bad_verdict", "rulings are malformed");
  }
}

/** What Opus writes, `{"rulings":[...]}`: 3 levels, the object, the list and 100 rulings, 99 commas between them and 2 in each. */
const TEXT_BOUNDS = { depth: 3, containers: 2 + MAX_DISPUTES, separators: (MAX_DISPUTES - 1) + 2 * MAX_DISPUTES, length: MAX_REPLY_BYTES } as const;

/**
 * For the host service: the `rulings` value of Opus's own text, read by the same bounded reader as every other M3.4 text
 * (a member named twice has no one reading). One Markdown code fence around the whole object is allowed. Anything else is
 * null; the client's `parseRulings` judges the value.
 */
export function readRulingsText(said: string): unknown {
  try {
    const t = said.trim();
    const v = readJsonText(/^```(?:json)?\n([\s\S]*)\n```$/.exec(t)?.[1] ?? t, TEXT_BOUNDS);
    const [rulings] = readExact(v, ["rulings"], "answer");
    return rulings;
  } catch { return null; }
}

/** The answer's schema sizes: answer, rulings and a ruling are 3 levels; 103 objects and arrays; at most 306 commas. */
const ANSWER_BOUNDS = { depth: 3, containers: 3 + MAX_DISPUTES, separators: 3 + 4 + (MAX_DISPUTES - 1) + 2 * MAX_DISPUTES, length: MAX_REPLY_BYTES } as const;

/** c1's rules for an answer (`readAnswer` in client.ts), with the rulings in the verdict's place. */
function readTieBreakAnswer(line: Buffer, req: TieBreakRequest, hadDeadline: boolean): TieBreakCallResult {
  let v: unknown;
  try { v = readJsonText(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(line), ANSWER_BOUNDS); } catch { return { status: "error", reason: "bad_reply" }; }
  if (typeof v !== "object" || v === null || Array.isArray(v)) return { status: "error", reason: "bad_reply" };
  const a = v as Record<string, unknown>;
  const keys = Object.keys(a).sort().join(",");
  if (a.ok === false && keys === "error,ok" && a.error === DEADLINE_PASSED) return { status: "error", reason: hadDeadline ? "not_sent" : "bad_reply" };
  if (a.ok === false && keys === "error,ok" && typeof a.error === "string") return { status: "error", reason: "service_error" };
  // The answer names the head it ruled on, so a ruling for another commit is never taken for this one.
  if (a.ok !== true || keys !== "head,ok,rulings,usage") return { status: "error", reason: "bad_reply" };
  let usage: ReviewUsage;
  try { usage = parseUsage(a.usage); } catch { return { status: "error", reason: "bad_reply" }; }
  if (a.head !== req.head) return { status: "error", reason: "bad_rulings", usage };
  try { return { status: "rulings", rulings: parseRulings(a.rulings, req.disputes.map((d) => d.finding)), usage }; } catch { return { status: "error", reason: "bad_rulings", usage }; }
}

/**
 * Sends one tie-break request over the shared exchange and reads one answer: `{ok: true, head, rulings, usage}` or
 * `{ok: false, error}`. The options are `requestReview`'s: the send deadline travels on the wire, and `beforeSend` is the
 * last thing awaited before the write. Bad input throws `ReviewError("bad_input")` before anything is sent; every other
 * failure is an `error`, never a retry.
 */
export function requestTieBreak(socketPath: string, raw: unknown, opts: CallOptions = {}): Promise<TieBreakCallResult> {
  const o = readCallOptions(opts);
  const req = parseTieBreakRequest(raw);
  return callService<TieBreakCallResult>(socketPath, req, o, (line, hadDeadline) => readTieBreakAnswer(line, req, hadDeadline));
}
