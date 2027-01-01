// S5-c2-b (docs/modules/S5.md, rule 22): the selection loop's model calls. Each is one M1.5 run, tagged
// `standard_selection`: the run engine reserves the budget, writes the telemetry and the cost, and ends the run. Claude is
// asked as the analyst asks it; Codex through the host review service, so no OpenAI key is ever here (M3.4 decision 8).
import type { CapabilityEnvelope } from "@devos/policy";
import { MAX_REQUIREMENTS, ReviewError, parseChallenge, readJsonText, type CallOptions, type ChallengeCallResult, type ChallengeRequest, type ReviewUsage } from "@devos/review";
import { ANALYST_ANSWER_MAX_TOKENS, ANTHROPIC_PRICES, buildAnalystEngine, type MessagesQuery, type MessagesQueryOptions, type RunEngineModule } from "./analyst-adapter.js";
import { ANALYST_MAX_COST_USD, ANALYST_MAX_SECONDS, ANALYST_MODEL, modelRun, type AnalystRunRows, type RunExecutor } from "./analyst-runner.js";
import { costOf, type ReviewPrice } from "./review-run.js";
import type { AskModel, CallCosts, ReviewReader } from "./selector-port.js";

/** M3.4's readers for the selection's driver (rule 20): the caller gives them, because `@devos/selector` never imports `@devos/review`. */
export const reviewReader: ReviewReader = Object.freeze({ readJsonText, parseChallenge, maxRequirements: MAX_REQUIREMENTS, isRefusal: (e: unknown) => e instanceof ReviewError && e.code === "bad_challenge" });

export const SELECTION_TAG = "standard_selection";
/** The first words of every call's task, by which the cost of earlier runs is found (rule 24). */
export const SELECTION_TITLE = "Standard selection: ";
/** How long Codex may take to answer one challenge; the run's own limit leaves room to settle after it. */
export const CHALLENGE_TIMEOUT_MS = 480_000;
export const CHALLENGE_MAX_SECONDS = 540;

export interface CodexCallOptions {
  /** `requestChallenge` on the host service's socket. */
  call: (req: ChallengeRequest, opts: CallOptions) => Promise<ChallengeCallResult>;
  /** The commit the requirements were read at, which the challenge must name. */
  head: string;
  prices: Readonly<Record<string, ReviewPrice>>;
  /** Charged when the model has no price, or when a call that was sent ended without usage. */
  estimateUsd: number;
  timeoutMs?: number;
}

type Usage = Omit<ReviewUsage, "model">;
const ZERO: Usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
type RunResult = { status: "succeeded" | "failed" | "cancelled"; costUsd: number; costEstimated: boolean; usage: Usage; output?: string; error?: { type: string; message: string; retryable: false } };
type Ended = { result: RunResult; usage: ReviewUsage | null };
/** A token count is a whole number of zero or more; anything else is no count at all. */
const isCount = (t: unknown): t is number => typeof t === "number" && Number.isSafeInteger(t) && t >= 0;
/**
 * Design note "The ledger is the only meter" (a): usage is believed only when every count it reports is a count, the
 * output count is present, and the prompt was empty or some of it was counted: uncached, read from the cache or
 * written to it (Codex PR569-r1: a fully cached prompt reports 0 uncached input tokens and is a real, priced call).
 * Codex PR569-r2: a negative, fractional or missing count is not clamped to 0 and priced, which would charge less than
 * the call cost; the whole usage is disbelieved and the call takes the worst-case path. Optional cache counts may be
 * absent (undefined or null, as the Messages API may send them). Codex PR569-r3: the output count must be above 0 too.
 */
function believable(input: readonly unknown[], output: unknown, prompt: string): boolean {
  if (!isCount(output) || !input.every((t) => t === undefined || t === null || isCount(t))) return false;
  // Design note "Reported usage is never smaller than the call" (Codex PR569-r3): a provider that read a prompt and
  // came back counted some input and some output, whatever its stop reason or what text is left after filtering. So a
  // count of 0 on either side is no count, and the call is charged its worst case. This can only over-charge.
  return prompt.length === 0 || (input.some((t) => isCount(t) && t > 0) && output > 0);
}
/** The result `withoutUnreadTurn` gives a call that has no believable usage. */
const NO_USAGE = "sent-without-usage";
/** Set by `withoutUnreadTurn` when it charged a call its worst case, and read by `DenyAllAdapter` of the same run. */
export interface NoUsageMark { charged: boolean }

/** The call ended before its request was written, so nothing was spent. */
const UNSENT: ReadonlySet<string> = new Set(["refused", "not_sent"]);

/**
 * AT-c10: a selection call only answers in text. A run given tools, paths or network was made for something else, so it is
 * refused before anything is sent. Codex PR567-r2: Claude's runs take the same check, not only the Codex adapter's.
 * The refusal is the run's result, not a throw from `start`: M1.5 takes a throw for a crash and charges the whole
 * reservation, but nothing was sent, so the run ends `policy_denied` at no cost.
 */
export function isDenyAll(envelope: CapabilityEnvelope | null): boolean {
  return !!envelope && envelope.tools.length === 0 && envelope.readPaths.length === 0 && envelope.writePaths.length === 0 && !envelope.network;
}
const REFUSED: RunResult = Object.freeze({ status: "failed", costUsd: 0, costEstimated: false, usage: ZERO, error: { type: "policy_denied", message: "selection-envelope-refused", retryable: false } }) as RunResult;

interface Adapter { readonly name: string; start(task: unknown, envelope: CapabilityEnvelope | null): Promise<void>; events(): AsyncIterable<unknown>; cancel(runId: string): Promise<void>; result(): Promise<unknown> }

/** M1.5's Claude adapter, behind the deny-all check: an envelope it would not honour never reaches it. */
export class DenyAllAdapter {
  private refused = false;
  constructor(private readonly inner: Adapter, private readonly mark?: NoUsageMark) {}
  get name(): string { return this.inner.name; }
  async start(task: unknown, envelope: CapabilityEnvelope | null): Promise<void> {
    if (!isDenyAll(envelope)) { this.refused = true; return; }
    return this.inner.start(task, envelope);
  }
  async *events(): AsyncGenerator<unknown> { if (!this.refused) yield* this.inner.events(); }
  async cancel(runId: string): Promise<void> { if (!this.refused) return this.inner.cancel(runId); }
  /**
   * Design note "The ledger is the only meter" (c): a charge made of the worst case is marked estimated. The query's
   * wrapper says so itself (`mark`), so a cancel or a timeout after it, which M1.5 reports as `cancelled`, is marked
   * too (pre-review, low): no message is matched.
   */
  async result(): Promise<unknown> {
    if (this.refused) return REFUSED;
    const r = (await this.inner.result()) as Record<string, unknown> | null;
    return r && this.mark?.charged ? { ...r, costEstimated: true } : r;
  }
}

/** M1.5's `RunAdapter` over one challenge. It is asked once: nothing here repeats a call. */
export class HostChallengeAdapter {
  readonly name = "codex-exec" as const;
  private ended: Promise<Ended> | null = null;
  private stop: (e: Ended) => void = () => {};
  private sent = false;
  private cancelled = false;

  constructor(private readonly o: CodexCallOptions) {}

  async start(task: { prompt: string }, envelope: CapabilityEnvelope | null): Promise<void> {
    if (!isDenyAll(envelope)) { this.ended = Promise.resolve({ usage: null, result: REFUSED }); return; }
    const stopped = new Promise<Ended>((resolve) => { this.stop = resolve; });
    this.ended = Promise.race([this.ask(task.prompt), stopped]);
  }

  private async ask(prompt: string): Promise<Ended> {
    const failed = (type: string, message: string, usd: number, estimated: boolean, usage: ReviewUsage | null = null): Ended =>
      ({ usage, result: { status: "failed", costUsd: usd, costEstimated: estimated, usage: usage ?? ZERO, error: { type, message, retryable: false } } });
    const timeoutMs = this.o.timeoutMs ?? CHALLENGE_TIMEOUT_MS;
    let r: ChallengeCallResult;
    try {
      // With a deadline on the wire, a call the service did not start is told apart from one that was paid for.
      r = await this.o.call({ kind: "challenge", head: this.o.head, prompt }, { timeoutMs, deadlineAt: Date.now() + timeoutMs, beforeSend: async () => { this.sent = !this.cancelled; return this.sent; } });
    } catch (e) {
      const bad = e instanceof ReviewError && e.code === "bad_input" && !this.sent;
      return failed(bad ? "missing_input" : "provider_error", "selection-challenge-failed", bad ? 0 : this.o.estimateUsd, !bad);
    }
    // Design notes "The ledger is the only meter" (a) and "Reported usage is never smaller than the call": a reply that
    // counts no input or no output for a prompt that was sent is no believable count, so it is a call without usage,
    // charged the estimate and marked so, with no turn written.
    const usage = "usage" in r && believable([r.usage.inputTokens, r.usage.cacheReadTokens, r.usage.cacheWriteTokens], r.usage.outputTokens, prompt) ? r.usage : null;
    const priced = usage ? costOf(usage, this.o.prices, Number.NaN) : Number.NaN;
    const estimated = Number.isNaN(priced);
    const usd = estimated ? this.o.estimateUsd : priced;
    if (r.status === "answer") return { usage, result: { status: "succeeded", costUsd: usd, costEstimated: estimated, usage: usage ?? ZERO, output: r.text } };
    if (UNSENT.has(r.reason)) return failed("provider_error", `selection-challenge-${r.reason}`, 0, false);
    return failed(r.reason === "timeout" ? "timeout" : "provider_error", `selection-challenge-${r.reason}`, usd, estimated, usage);
  }

  private get outcome(): Promise<Ended> {
    return this.ended ?? Promise.resolve({ usage: null, result: { status: "failed", costUsd: 0, costEstimated: false, usage: ZERO, error: { type: "internal", message: "selection-not-started", retryable: false } } });
  }

  async *events(): AsyncGenerator<{ type: "usage" | "text"; payload: Record<string, unknown> }> {
    const { usage, result } = await this.outcome;
    if (usage) yield { type: "usage", payload: { turn: 1, ...usage, contextTokens: usage.inputTokens + usage.cacheReadTokens } };
    if (result.output !== undefined) yield { type: "text", payload: { text: result.output } };
  }

  /** The run ends at once. A request already written ends at its own time limit, and is charged the estimate. */
  async cancel(): Promise<void> {
    this.cancelled = true;
    this.stop({ usage: null, result: { status: "cancelled", costUsd: this.sent ? this.o.estimateUsd : 0, costEstimated: this.sent, usage: ZERO, error: { type: "cancelled", message: "cancelled", retryable: false } } });
  }

  async result(): Promise<RunResult> {
    return (await this.outcome).result;
  }
}

/**
 * Codex PR567-r1 (rule 22, design note "A call with no usage is a cost, never a turn"): `messagesQuery` reports a request
 * that was sent and never read as one turn with made-up counts (every byte a token, the whole answer), so that the
 * analyst's run is charged fail-closed. Here that would be a `standard_selection` telemetry row with invented tokens. This
 * wrapper takes that turn out before the adapter sees it: it is the only assistant message that comes before the reply's
 * `system` message, and the query throws right after it. In its place the run gets a failed result whose cost is rule 15's
 * worst case of the request (a token for every 2 bytes sent, the whole answer at the cap), so the ledger holds the
 * estimate and no turn is written. Any other message, and any other error, passes unchanged.
 */
export function withoutUnreadTurn(query: MessagesQuery, mark: NoUsageMark = { charged: false }): MessagesQuery {
  return async function* (args) {
    // The prompt's own bytes, as `selectionCosts` counts them for the reservation, not the escaped request body's.
    // The very formula the port checks the prompt with, so the charge can never round past the reservation (pre-review, low).
    const noUsage = { type: "result", subtype: NO_USAGE, is_error: true, total_cost_usd: claudeWorstCase(Buffer.byteLength(args.prompt, "utf8")) / 1e6 };
    let sawSystem = false;
    let held: { type: string; [k: string]: unknown } | null = null;
    // Design notes "The ledger is the only meter" (a) and "Reported usage is never smaller than the call": a read reply
    // that counts no input or no output for this prompt is no believable count. It is dropped like an unread one, and the reply's result becomes the worst-case charge.
    let unbelievable = false;
    try {
      for await (const msg of query(args)) {
        if (msg.type === "system") sawSystem = true;
        if (msg.type === "assistant" && !sawSystem && held === null) { held = msg; continue; }
        if (held !== null) { yield held; held = null; }
        if (msg.type === "assistant" && sawSystem) {
          const u = (msg.message as { usage?: { input_tokens?: unknown; output_tokens?: unknown; cache_read_input_tokens?: unknown; cache_creation_input_tokens?: unknown } } | undefined)?.usage;
          if (!believable([u?.input_tokens, u?.cache_read_input_tokens, u?.cache_creation_input_tokens], u?.output_tokens, args.prompt)) { unbelievable = true; continue; }
        }
        if (msg.type === "result" && unbelievable) { mark.charged = true; yield noUsage; return; }
        yield msg;
      }
    } catch (e) {
      if (held === null && !unbelievable) throw e;
      mark.charged = true;
      yield noUsage;
      return;
    }
    if (held !== null) yield held;
    if (unbelievable) { mark.charged = true; yield noUsage; }
  };
}

/** The engine of one selection run: its challenges name one commit. */
export function buildSelectionEngine(m: RunEngineModule, db: unknown, policy: unknown, claude: MessagesQueryOptions, codex: CodexCallOptions): RunExecutor {
  // `buildAnalystEngine` makes a run's query and then its adapter in one expression, so the mark made for the query is
  // the one its adapter reads.
  let mark: NoUsageMark = { charged: false };
  const wrap = (q: MessagesQuery): MessagesQuery => { mark = { charged: false }; return withoutUnreadTurn(q, mark); };
  return buildAnalystEngine(m, db, policy, claude, () => new HostChallengeAdapter(codex), wrap, (a) => new DenyAllAdapter(a as Adapter, mark));
}

/**
 * Codex PR567-r2: what the selection and the objections add to a prompt, derived from their own limits, not guessed.
 * 21 modules (18 selectable, 3 opt-in) can each have a row and an objection; a row's reason is at most 500 characters
 * and an objection's at most 2 000 (M3.4); each names at most 20 ids of at most 64 characters (66 bytes quoted, with a
 * comma); 200 bytes a row cover its keys, module, level and the like. Counted at a byte a character, as plain text is,
 * so every round of plain text fits. Text that takes more (non-ASCII letters, escaped quotes) can outgrow it: the
 * port then refuses the call before it is sent (`selectionAsk`), so no call costs more than its reservation. Counting
 * 3 bytes a character instead would price a response for a 50 KB spec over the selector's default cap of $0.50.
 */
const MODULES = 21;
const IDS_BYTES = 20 * 67;
const SELECTION_BYTES = MODULES * (500 + IDS_BYTES + 200);
const OBJECTION_BYTES = MODULES * (2_000 + IDS_BYTES + 200);
/** Our own instructions, the fixed modules and a refusal's reason (at most 1 000 bytes). */
const INSTRUCTION_BYTES = 6_000;
const EVALUATE_BYTES = INSTRUCTION_BYTES;
const ROUND_BYTES = INSTRUCTION_BYTES + SELECTION_BYTES + OBJECTION_BYTES;

/** Rule 15's worst case of one Claude call with this prompt, in micro-dollars (USD per million tokens is micro-dollars per token). */
export function claudeWorstCase(promptBytes: number): number {
  const p = ANTHROPIC_PRICES[ANALYST_MODEL] as { input: number; output: number };
  return Math.ceil((promptBytes / 2) * p.input + ANALYST_ANSWER_MAX_TOKENS * p.output);
}

/** The data every prompt of the loop sends (packages/selector/src/prompts.ts): its three envelopes. */
export interface SelectionData { requirements: string; index: string; requirementIds: readonly string[] }

/**
 * Rule 15's worst case of each call, in micro-dollars. Claude: a token for every 2 bytes sent (English has about 4 to a
 * token) and a whole answer at the token cap. Codex: the estimate, as the host's model need not have a price.
 * Codex PR567-r1: the bytes are those of every envelope the prompt holds, the requirement ids too, taken from the data
 * itself, so no caller can leave one out.
 */
export function selectionCosts(data: SelectionData, codexEstimateUsd: number): CallCosts {
  const bytes = Buffer.byteLength(data.requirements, "utf8") + Buffer.byteLength(data.index, "utf8") + Buffer.byteLength(data.requirementIds.join(" "), "utf8");
  const claude = (more: number): number => claudeWorstCase(bytes + more);
  return { evaluate: claude(EVALUATE_BYTES), challenge: Math.ceil(codexEstimateUsd * 1e6), respond: claude(ROUND_BYTES) };
}

export interface SelectionAskOptions {
  rows: AnalystRunRows;
  engine: RunExecutor;
  projectId: string;
  /** The model the host service runs, as the run row names it. */
  codexModel: string;
  costs: CallCosts;
  now?: () => number;
}

/**
 * S5-c1's port: one call, one run. A run that did not succeed rejects, which ends the selection (rule 20).
 * Design note "The prompt sent is the prompt priced" (Codex PR567-r2): the driver authorises a call by its kind's cost
 * before the prompt exists, so the port checks the prompt itself. A Claude prompt whose worst case is over the cost the
 * driver authorised and the run reserves is refused here, before any run is made, so no call is ever sent above its
 * reservation, and the unread-turn charge, priced on the same bytes, stays inside it.
 */
export function selectionAsk(o: SelectionAskOptions): AskModel {
  return async ({ kind, round, attempt, prompt }) => {
    const codex = kind === "challenge";
    if (!codex && claudeWorstCase(Buffer.byteLength(prompt, "utf8")) > o.costs[kind]) throw new Error("selection-prompt-over-reservation");
    const { output, costUsd } = await modelRun(o.rows, o.engine, {
      projectId: o.projectId, prompt, tag: SELECTION_TAG, title: `${SELECTION_TITLE}${kind}, round ${round}, attempt ${attempt}`,
      provider: codex ? "openai" : "anthropic", model: codex ? o.codexModel : ANALYST_MODEL,
      maxSeconds: codex ? CHALLENGE_MAX_SECONDS : ANALYST_MAX_SECONDS, maxCostUsd: ANALYST_MAX_COST_USD, reserveUsd: o.costs[kind] / 1e6,
    }, o.now);
    // Design note "The ledger is the only meter" (b): the cost is the run's own ledger cost, so the driver never charges a
    // number of its own. A run that settled without one cannot be counted the same twice, so the selection ends.
    if (typeof costUsd !== "number" || !Number.isFinite(costUsd) || costUsd < 0) throw new Error("selection-cost-unknown");
    // Up to the next whole micro-dollar, but not for the last digit of a float.
    return { text: output, usd: Math.ceil(costUsd * 1e6 - 1e-6) };
  };
}
