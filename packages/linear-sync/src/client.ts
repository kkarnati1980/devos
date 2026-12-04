// M2.6 Linear GraphQL client (docs/modules/M2.6.md). One POST endpoint, a timeout on every call (ADR-0011),
// retries only for reads (network error, 429, 5xx) with exponential backoff + jitter, at most 3 attempts.
// Mutations are never retried here: the sync re-reads by idempotency marker before creating again.
// The API key is read through a callback at call time and never logged or put in an error message.

export const LINEAR_ENDPOINT = "https://api.linear.app/graphql";

/**
 * The message an `apiKey` callback throws when no Linear key is stored (DEVOS-97, Codex PR185-r1). The client turns it
 * into `LinearError("no-key")`, so callers can tell "no key set" apart from a broken vault.
 */
export const LINEAR_KEY_NOT_SET = "linear-key-not-set";

/**
 * DEVOS-284: a fixed-form slug naming why Linear refused a call: `refused` (the payload's `success` was false),
 * `graphql-<code>` (the first GraphQL error's `extensions.code`, lowercased, `_` → `-`, kept only when it has the shape
 * of a code), `graphql-other` (a code of another shape) or `graphql-nocode`. Never Linear's own error text.
 */
export function graphqlDetail(code: unknown): string {
  if (code === undefined || code === null || code === "") return "graphql-nocode";
  const slug = typeof code === "string" ? code.toLowerCase().replace(/_/g, "-") : "";
  return /^[a-z0-9]+(-[a-z0-9]+){0,4}$/.test(slug) && slug.length <= 32 ? `graphql-${slug}` : "graphql-other";
}

/**
 * DEVOS-284: the GraphQL error codes that mean Linear refused the request itself (with `userError: true`). Closed list:
 * a code not here is never a refusal. `INVALID_INPUT` is Linear's code for a request it will not carry out.
 */
export const REFUSAL_CODES: ReadonlySet<string> = new Set(["INVALID_INPUT"]);

export class LinearError extends Error {
  constructor(public readonly code: "network" | "timeout" | "http" | "graphql" | "rate-limited" | "bad-response" | "no-key", message: string,
              public readonly status?: number, public readonly retryAfterMs?: number,
              /** DEVOS-284: for a `graphql` error, the fixed-form slug from `graphqlDetail` or `refused`. */
              public readonly detail?: string,
              /**
               * DEVOS-284 (Codex PR325-r1): true only when Linear refused the call itself: `success: false`, or a
               * GraphQL answer whose every error is flagged `extensions.userError: true` (Linear's mark for a refused
               * request) and carries a non-empty code that is not `INTERNAL*`. Anything else (no flag, no code, an
               * internal code, a mix) is false.
               */
              public readonly refusal = false) {
    super(message);
    this.name = "LinearError";
  }
}

export interface LinearClientOptions {
  apiKey: () => Promise<string> | string;
  /** Only LINEAR_ENDPOINT is accepted (Codex PR35-r6, F2): the key is never sent anywhere else. */
  endpoint?: typeof LINEAR_ENDPOINT;
  timeoutMs?: number;
  /** Bound on reading the key from the vault (Codex PR35-r3): key + call stay inside the lock's write margin. */
  keyTimeoutMs?: number;
  maxAttempts?: number;
  baseDelayMs?: number;
  /** Below this many remaining requests, calls fail with rate-limited until the reset time. */
  minRemaining?: number;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

/** Per-call options. `signal` is the caller's budget: once it aborts, the call stops (no further attempt, no backoff
 * wait, the request in flight is cancelled) and fails with LinearError("timeout"). DEVOS-97 (M2.6-b2b3 decision 5). */
export interface LinearCallOptions {
  signal?: AbortSignal;
}

const budgetEnded = () => new LinearError("timeout", "Linear call budget ended");

export class LinearClient {
  private pausedUntil = 0;
  private readonly o: Required<Omit<LinearClientOptions, "apiKey">> & { apiKey: LinearClientOptions["apiKey"] };

  constructor(opts: LinearClientOptions) {
    if (opts.endpoint !== undefined && opts.endpoint !== LINEAR_ENDPOINT) throw new LinearError("bad-response", "Linear endpoint must be https://api.linear.app/graphql");
    this.o = {
      endpoint: LINEAR_ENDPOINT, timeoutMs: 15_000, keyTimeoutMs: 10_000, maxAttempts: 3, baseDelayMs: 500, minRemaining: 50,
      fetchImpl: fetch, sleep: (ms) => new Promise((r) => setTimeout(r, ms)), now: () => Date.now(), ...opts,
    };
  }

  /** A read (GraphQL query): retried on network errors, timeouts, 429 and 5xx. */
  query<T>(query: string, variables: Record<string, unknown> = {}, opts: LinearCallOptions = {}): Promise<T> {
    return this.call<T>(query, variables, true, opts.signal);
  }

  /** A write (GraphQL mutation): never retried; the caller re-reads before trying again. */
  mutate<T>(query: string, variables: Record<string, unknown> = {}, opts: LinearCallOptions = {}): Promise<T> {
    return this.call<T>(query, variables, false, opts.signal);
  }

  private async call<T>(query: string, variables: Record<string, unknown>, retry: boolean, signal?: AbortSignal): Promise<T> {
    const attempts = retry ? this.o.maxAttempts : 1;
    let last: LinearError | undefined;
    for (let i = 0; i < attempts; i++) {
      if (signal?.aborted) throw budgetEnded();
      if (this.o.now() < this.pausedUntil) {
        throw new LinearError("rate-limited", "Linear rate limit headroom is low; paused", 429, this.pausedUntil - this.o.now());
      }
      try {
        return await this.once<T>(query, variables, signal);
      } catch (e) {
        // A real non-transient answer (refused, no key, bad response) keeps its code; only the abort itself is the budget.
        if (signal?.aborted) throw e instanceof LinearError && e.code !== "timeout" && e.code !== "network" ? e : budgetEnded();
        last = e instanceof LinearError ? e : new LinearError("network", "request failed");
        const transient = last.code === "network" || last.code === "timeout" || (last.code === "http" && (last.status === 429 || (last.status ?? 0) >= 500));
        if (!retry || !transient || i === attempts - 1) throw last;
        const backoff = this.o.baseDelayMs * 2 ** i;
        await this.wait(Math.max(last.retryAfterMs ?? 0, backoff / 2 + Math.random() * backoff / 2), signal);
      }
    }
    throw last ?? new LinearError("network", "request failed");
  }

  /** The backoff wait, cut short when the caller's budget ends. */
  private async wait(ms: number, signal?: AbortSignal): Promise<void> {
    if (!signal) return this.o.sleep(ms);
    let onAbort: (() => void) | undefined;
    try {
      await Promise.race([
        this.o.sleep(ms),
        new Promise<void>((_, rej) => { onAbort = () => rej(budgetEnded()); signal.addEventListener("abort", onAbort, { once: true }); }),
      ]);
    } finally { if (onAbort) signal.removeEventListener("abort", onAbort); }
    if (signal.aborted) throw budgetEnded();
  }

  private async once<T>(query: string, variables: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
    let key: string;
    // Bounded (Codex PR35-r3): a stalled vault read must not let a fenced write start after the lock is gone.
    // Worst case for one write: keyTimeoutMs + timeoutMs = 25 s, inside WRITE_MARGIN_MS (60 s).
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      key = await Promise.race([
        Promise.resolve().then(() => this.o.apiKey()),
        new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new Error("key-timeout")), this.o.keyTimeoutMs); }),
      ]);
    } catch (e) {
      const m = (e as Error)?.message;
      throw m === "key-timeout"
        ? new LinearError("timeout", "Linear API key read from the vault timed out")
        : m === LINEAR_KEY_NOT_SET
          ? new LinearError("no-key", "Linear API key is not set")
          : new LinearError("bad-response", "Linear API key is not available from the vault");
    } finally { if (timer) clearTimeout(timer); }
    if (signal?.aborted) throw budgetEnded();
    let res: Response;
    try {
      res = await this.o.fetchImpl(LINEAR_ENDPOINT, {
        method: "POST",
        // Codex PR35-r6: never follow a redirect with the key on it; a 3xx is refused below.
        redirect: "manual",
        headers: { "content-type": "application/json", authorization: key },
        body: JSON.stringify({ query, variables }),
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(this.o.timeoutMs)]) : AbortSignal.timeout(this.o.timeoutMs),
      });
    } catch (e) {
      const name = (e as { name?: string })?.name;
      throw new LinearError(name === "TimeoutError" || name === "AbortError" ? "timeout" : "network", name === "TimeoutError" ? "Linear call timed out" : "Linear call failed");
    }
    if (res.type === "opaqueredirect" || (res.status >= 300 && res.status < 400)) throw new LinearError("bad-response", "Linear answered with a redirect; not followed", res.status);
    const remaining = Number(res.headers.get("x-ratelimit-requests-remaining"));
    const reset = Number(res.headers.get("x-ratelimit-requests-reset"));
    if (Number.isFinite(remaining) && res.headers.has("x-ratelimit-requests-remaining") && remaining < this.o.minRemaining) {
      this.pausedUntil = Number.isFinite(reset) && reset > this.o.now() ? reset : this.o.now() + 60_000;
    }
    if (!res.ok) {
      const ra = Number(res.headers.get("retry-after"));
      // Linear reports rate limiting as a GraphQL error code, possibly on a 4xx: read the code before deciding.
      let code: unknown;
      try { code = ((await res.json()) as { errors?: { extensions?: { code?: string } }[] })?.errors?.[0]?.extensions?.code; } catch { /* not JSON */ }
      const status = code === "RATELIMITED" ? 429 : res.status;
      const retryMs = Number.isFinite(ra) && ra > 0 ? Math.min(ra * 1000, 60_000) : undefined;   // bounded
      throw new LinearError("http", `Linear answered HTTP ${res.status}${code === "RATELIMITED" ? " (rate limited)" : ""}`, status, retryMs);
    }
    // Codex PR35-r8: fetch resolves at the headers, so the body read can still reset or hit the timeout. Those stay
    // network/timeout (reads retry them); only text that arrived whole but is not JSON is bad-response.
    let text: string;
    try { text = await res.text(); } catch (e) {
      const name = (e as { name?: string })?.name;
      throw new LinearError(name === "TimeoutError" || name === "AbortError" ? "timeout" : "network",
        name === "TimeoutError" || name === "AbortError" ? "Linear call timed out while reading the answer" : "Linear answer was cut off");
    }
    let body: { data?: T; errors?: { message?: string; extensions?: { code?: string; userError?: unknown } }[] };
    try { body = JSON.parse(text) as typeof body; } catch { throw new LinearError("bad-response", "Linear answered with invalid JSON"); }
    if (!body || typeof body !== "object") throw new LinearError("bad-response", "Linear answered with invalid JSON");
    if (body.errors?.length) {
      const code = body.errors[0]?.extensions?.code;
      // Codex PR325-r3 (high): a rate limit anywhere in the list makes the whole answer rate limited (transient).
      if (body.errors.some((x) => x?.extensions?.code === "RATELIMITED")) throw new LinearError("http", "Linear rate limited the request", 429);
      // Error text from Linear is data: keep it short and never echo variables (they may hold descriptions).
      // DEVOS-284 design note (Codex PR325-r1..r3): a refusal is an allow-list, never a deny-list. Every error must be
      // flagged userError and carry a code from REFUSAL_CODES; anything else (no flag, no code, an internal or unknown
      // code, a rate limit, a mix) is not a refusal, so no deny rule can be missed.
      const refusal = body.errors.every((x) => x?.extensions?.userError === true && REFUSAL_CODES.has(String(x?.extensions?.code ?? "")));
      throw new LinearError("graphql", `Linear GraphQL error${code ? ` (${String(code).slice(0, 40)})` : ""}`, undefined, undefined, graphqlDetail(code), refusal);
    }
    if (body.data === undefined) throw new LinearError("bad-response", "Linear answered without data");
    return body.data;
  }
}
