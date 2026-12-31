// S5-c2-b (docs/modules/S5.md, rule 22): the selection loop's model calls. Each is one M1.5 run, tagged
// `standard_selection`: the run engine reserves the budget, writes the telemetry and the cost, and ends the run. Claude is
// asked as the analyst asks it; Codex through the host review service, so no OpenAI key is ever here (M3.4 decision 8).
import type { CapabilityEnvelope } from "@devos/policy";
import { MAX_REQUIREMENTS, ReviewError, parseChallenge, readJsonText, type CallOptions, type ChallengeCallResult, type ChallengeRequest, type ReviewUsage } from "@devos/review";
import { ANALYST_ANSWER_MAX_TOKENS, ANTHROPIC_PRICES, buildAnalystEngine, costUsd, type MessagesQuery, type MessagesQueryOptions, type RunEngineModule } from "./analyst-adapter.js";
import { ANALYST_MAX_COST_USD, ANALYST_MAX_SECONDS, ANALYST_MODEL, modelRun, type AnalystRunRows, type RunExecutor } from "./analyst-runner.js";
import { costOf, type ReviewPrice } from "./review-run.js";
import type { AskModel, CallCosts, ReviewReader } from "./selector-port.js";

/** M3.4's readers for the selection's driver (rule 20): the caller gives them, because `@devos/selector` never imports `@devos/review`. */
export const reviewReader: ReviewReader = Object.freeze({ readJsonText, parseChallenge, maxRequirements: MAX_REQUIREMENTS, isRefusal: (e: unknown) => e instanceof ReviewError && e.code === "bad_challenge" });

export const SELECTION_TAG = "standard_selection";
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
/** The call ended before its request was written, so nothing was spent. */
const UNSENT: ReadonlySet<string> = new Set(["refused", "not_sent"]);

/** M1.5's `RunAdapter` over one challenge. It is asked once: nothing here repeats a call. */
export class HostChallengeAdapter {
  readonly name = "codex-exec" as const;
  private ended: Promise<Ended> | null = null;
  private stop: (e: Ended) => void = () => {};
  private sent = false;
  private cancelled = false;

  constructor(private readonly o: CodexCallOptions) {}

  async start(task: { prompt: string }, envelope: CapabilityEnvelope | null): Promise<void> {
    // Codex only answers here: a run that was given tools or paths was made for something else.
    if (!envelope || envelope.tools.length > 0 || envelope.readPaths.length > 0 || envelope.writePaths.length > 0 || envelope.network) throw new Error("selection-envelope-refused");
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
    const usage = "usage" in r ? r.usage : null;
    const priced = usage ? costOf(usage, this.o.prices, Number.NaN) : Number.NaN;
    const estimated = Number.isNaN(priced);
    const usd = estimated ? this.o.estimateUsd : priced;
    if (r.status === "answer") return { usage, result: { status: "succeeded", costUsd: usd, costEstimated: estimated, usage: r.usage, output: r.text } };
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
export function withoutUnreadTurn(query: MessagesQuery): MessagesQuery {
  return async function* (args) {
    let sawSystem = false;
    let held: { type: string; [k: string]: unknown } | null = null;
    try {
      for await (const msg of query(args)) {
        if (msg.type === "system") sawSystem = true;
        if (msg.type === "assistant" && !sawSystem && held === null) { held = msg; continue; }
        if (held !== null) { yield held; held = null; }
        yield msg;
      }
    } catch (e) {
      if (held === null) throw e;
      const m = (held.message ?? {}) as { model?: unknown; usage?: { input_tokens?: unknown } };
      const sent = m.usage?.input_tokens;
      const bytes = typeof sent === "number" && Number.isSafeInteger(sent) && sent > 0 ? sent : 0;
      const usd = costUsd(typeof m.model === "string" ? m.model : args.options.model, { input_tokens: Math.ceil(bytes / 2), output_tokens: ANALYST_ANSWER_MAX_TOKENS });
      yield { type: "result", subtype: "sent-without-usage", is_error: true, total_cost_usd: usd };
      return;
    }
    if (held !== null) yield held;
  };
}

/** The engine of one selection run: its challenges name one commit. */
export function buildSelectionEngine(m: RunEngineModule, db: unknown, policy: unknown, claude: MessagesQueryOptions, codex: CodexCallOptions): RunExecutor {
  return buildAnalystEngine(m, db, policy, claude, () => new HostChallengeAdapter(codex), withoutUnreadTurn);
}

/** Our own words, the selection and the objections around the two files, in bytes: 21 modules, each text at most 500 or 2 000 characters. */
const ROUND_BYTES = 60_000;
const EVALUATE_BYTES = 6_000;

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
  const p = ANTHROPIC_PRICES[ANALYST_MODEL] as { input: number; output: number };
  // USD per million tokens is micro-dollars per token.
  const claude = (more: number): number => Math.ceil(((bytes + more) / 2) * p.input + ANALYST_ANSWER_MAX_TOKENS * p.output);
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

/** S5-c1's port: one call, one run. A run that did not succeed rejects, which ends the selection (rule 20). */
export function selectionAsk(o: SelectionAskOptions): AskModel {
  return async ({ kind, round, attempt, prompt }) => {
    const codex = kind === "challenge";
    const { output, costUsd } = await modelRun(o.rows, o.engine, {
      projectId: o.projectId, prompt, tag: SELECTION_TAG, title: `Standard selection: ${kind}, round ${round}, attempt ${attempt}`,
      provider: codex ? "openai" : "anthropic", model: codex ? o.codexModel : ANALYST_MODEL,
      maxSeconds: codex ? CHALLENGE_MAX_SECONDS : ANALYST_MAX_SECONDS, maxCostUsd: ANALYST_MAX_COST_USD, reserveUsd: o.costs[kind] / 1e6,
    }, o.now);
    // Up to the next whole micro-dollar, but not for the last digit of a float.
    return { text: output, usd: costUsd === undefined ? null : Math.ceil(costUsd * 1e6 - 1e-6) };
  };
}
