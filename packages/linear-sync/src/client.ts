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
 * DEVOS-284 (Codex PR327-r1): the GraphQL error codes DevOS names in a log. A closed list of Linear's documented error
 * codes (plus the standard GraphQL ones): a code-shaped string that is not here could carry an id or a credential, so it
 * is never logged. Keep in step with `LINEAR_DETAIL_CODES` in apps/api/src/teardown-sweep.ts (the api build does not
 * depend on this package); a test in each package pins the same list.
 */
export const KNOWN_GRAPHQL_CODES: readonly string[] = [
  "AUTHENTICATION_ERROR", "BAD_USER_INPUT", "CONFLICT", "ENTITY_NOT_FOUND", "FEATURE_NOT_ACCESSIBLE", "FORBIDDEN",
  "GRAPHQL_ERROR", "GRAPHQL_VALIDATION_FAILED", "INTERNAL", "INTERNAL_SERVER_ERROR", "INVALID_INPUT", "LOCK_TIMEOUT",
  "RATELIMITED", "UNAUTHENTICATED", "USER_ERROR",
];
const KNOWN_SLUGS: ReadonlySet<string> = new Set(KNOWN_GRAPHQL_CODES.map((c) => `graphql-${c.toLowerCase().replace(/_/g, "-")}`));

/**
 * DEVOS-284: a fixed-form slug naming why Linear refused a call: `graphql-<code>` only for a code in
 * `KNOWN_GRAPHQL_CODES` (lowercased, `_` → `-`), `graphql-other` for any other value (an unknown string, a number, an
 * array), or `graphql-nocode`. Never Linear's own text, and never a value DevOS does not already know.
 */
export function graphqlDetail(code: unknown): string {
  if (code === undefined || code === null || code === "") return "graphql-nocode";
  const slug = typeof code === "string" ? `graphql-${code.toLowerCase().replace(/_/g, "-")}` : "";
  return KNOWN_SLUGS.has(slug) && KNOWN_GRAPHQL_CODES.includes(code as string) ? slug : "graphql-other";
}

/** DEVOS-284 (Codex PR327-r1): true for a `detail` slug DevOS may log (`refused`, the fixed fallbacks, a known code). */
export function isKnownDetail(d: unknown): boolean {
  return d === "refused" || d === "graphql-other" || d === "graphql-nocode" || (typeof d === "string" && KNOWN_SLUGS.has(d));
}

/** One GraphQL error as DevOS reads it: only a string code and a strict boolean flag survive. */
interface GraphqlErrorEntry { code?: string; userError: boolean; /** a code was present but not a string */ oddCode?: true;
  /** Codex PR328-r4: the root field the error is on, only when `path` is exactly one non-empty string */ field?: string }

/**
 * DEVOS-284 part b (design note after Codex PR325-r1..r4, docs/modules/M2.6.md decision 2): the ONE typed parser of a
 * GraphQL `errors` value. Every decision about Linear's errors (rate limit, detail slug, refusal) is derived from its
 * output, so no caller reads raw values and nothing is coerced: a code that is not a string is dropped, a flag that is
 * not exactly `true` is false (and false on any entry that is not a well-formed GraphQL error), and a non-array `errors`
 * gives null.
 */
export function readGraphqlErrors(errors: unknown): GraphqlErrorEntry[] | null {
  if (!Array.isArray(errors)) return null;
  const isPlain = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
  return errors.map((x): GraphqlErrorEntry => {
    const ext = isPlain(x) ? x.extensions : undefined;
    const e: { code?: unknown; userError?: unknown } = isPlain(ext) ? ext : {};
    const odd = e.code !== undefined && e.code !== null && typeof e.code !== "string";
    // Codex PR328-r1 (high): only a well-formed GraphQL error (a plain object with a non-empty string `message` and a
    // plain-object `extensions`) can carry the userError flag, so a malformed entry is never part of a refusal.
    const wellFormed = isPlain(x) && typeof x.message === "string" && x.message.length > 0 && isPlain(ext);
    // Codex PR328-r4 (high): an error on the mutation itself has `path` ["<root>"]; a deeper path (e.g. ["projectArchive",
    // "success"]) is a failure resolving the answer, not a refusal. Only a one-string path is kept.
    const path = isPlain(x) ? x.path : undefined;
    const field = Array.isArray(path) && path.length === 1 && typeof path[0] === "string" && path[0].length > 0 ? path[0] : undefined;
    return { ...(typeof e.code === "string" ? { code: e.code } : {}), userError: wellFormed && e.userError === true, ...(odd ? { oddCode: true as const } : {}), ...(field !== undefined ? { field } : {}) };
  });
}

/**
 * DEVOS-284: the GraphQL error codes that mean Linear refused the request itself (with `userError: true`). Closed list:
 * a code not here is never a refusal. `INVALID_INPUT` is Linear's code for a request it will not carry out.
 */
export const REFUSAL_CODES: ReadonlySet<string> = new Set(["INVALID_INPUT"]);

/** What the parser's entries mean: a rate limit anywhere, the first entry's slug, and an explicit refusal. */
export function classifyGraphqlErrors(list: GraphqlErrorEntry[]): { rateLimited: boolean; detail: string; refusal: boolean } {
  const rateLimited = list.some((x) => x.code === "RATELIMITED");
  return {
    rateLimited,
    detail: list[0]?.oddCode ? "graphql-other" : graphqlDetail(list[0]?.code),
    // Allow-list: non-empty, not rate limited, and every entry flagged userError with a code from REFUSAL_CODES.
    refusal: list.length > 0 && !rateLimited && list.every((x) => x.userError && x.code !== undefined && REFUSAL_CODES.has(x.code)),
  };
}

/** DEVOS-284 (Codex PR325-r3/r4): true when any entry of a GraphQL `errors` value is Linear's rate limit. */
export function hasRateLimit(errors: unknown): boolean {
  const list = readGraphqlErrors(errors);
  return list !== null && classifyGraphqlErrors(list).rateLimited;
}

export class LinearError extends Error {
  constructor(public readonly code: "network" | "timeout" | "http" | "graphql" | "rate-limited" | "bad-response" | "no-key", message: string,
              public readonly status?: number, public readonly retryAfterMs?: number,
              /** DEVOS-284: for a `graphql` error, the fixed-form slug from `graphqlDetail` or `refused`. */
              public readonly detail?: string,
              /**
               * DEVOS-284 part b: true only when Linear refused the call itself: `success: false`, or a GraphQL answer
               * (HTTP 2xx) that `classifyGraphqlErrors` reads as a refusal. Always false for any other error.
               */
              public readonly refusal = false,
              /**
               * DEVOS-284 part c (M2.6 decision 9): true only when Linear answered without a result for the named
               * `refusalRoot`: a GraphQL error answer whose `data` is absent, null or exactly `{ [refusalRoot]: null }`,
               * or `success: false`. A partial or malformed `data` is false: the write may have happened.
               */
              public readonly noResult = false) {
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
  /** Codex PR328-r2: the one root field the mutation selects (e.g. `projectArchive`). A GraphQL refusal is reported
   * (`LinearError.refusal`) only for a call that names it, and only when `data` is absent, null, or exactly
   * `{ [refusalRoot]: null }`. Without it no answer is ever a refusal. */
  refusalRoot?: string;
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
    return this.call<T>(query, variables, true, opts.signal, opts.refusalRoot);
  }

  /** A write (GraphQL mutation): never retried; the caller re-reads before trying again. */
  mutate<T>(query: string, variables: Record<string, unknown> = {}, opts: LinearCallOptions = {}): Promise<T> {
    return this.call<T>(query, variables, false, opts.signal, opts.refusalRoot);
  }

  private async call<T>(query: string, variables: Record<string, unknown>, retry: boolean, signal?: AbortSignal, refusalRoot?: string): Promise<T> {
    const attempts = retry ? this.o.maxAttempts : 1;
    let last: LinearError | undefined;
    for (let i = 0; i < attempts; i++) {
      if (signal?.aborted) throw budgetEnded();
      if (this.o.now() < this.pausedUntil) {
        throw new LinearError("rate-limited", "Linear rate limit headroom is low; paused", 429, this.pausedUntil - this.o.now());
      }
      try {
        return await this.once<T>(query, variables, signal, refusalRoot);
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

  private async once<T>(query: string, variables: Record<string, unknown>, signal?: AbortSignal, refusalRoot?: string): Promise<T> {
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
      // Codex PR325-r4 (medium): every error is read, as on a 2xx answer (`hasRateLimit`).
      // DEVOS-284 pre-review: a GraphQL code on a 4xx is kept as the fixed-form `detail` (graphqlDetail), so the stop
      // reason can tell a refusal on HTTP 400 from any other 4xx. Linear's text is never kept.
      let limited = false;
      let detail: string | undefined;
      try {
        const list = readGraphqlErrors(((await res.json()) as { errors?: unknown } | null)?.errors);
        if (list?.length) { const c = classifyGraphqlErrors(list); limited = c.rateLimited; detail = c.detail; }
      } catch { /* not JSON */ }
      const status = limited ? 429 : res.status;
      const retryMs = Number.isFinite(ra) && ra > 0 ? Math.min(ra * 1000, 60_000) : undefined;   // bounded
      throw new LinearError("http", `Linear answered HTTP ${res.status}${limited ? " (rate limited)" : ""}`, status, retryMs, limited ? undefined : detail);
    }
    // Codex PR35-r8: fetch resolves at the headers, so the body read can still reset or hit the timeout. Those stay
    // network/timeout (reads retry them); only text that arrived whole but is not JSON is bad-response.
    let text: string;
    try { text = await res.text(); } catch (e) {
      const name = (e as { name?: string })?.name;
      throw new LinearError(name === "TimeoutError" || name === "AbortError" ? "timeout" : "network",
        name === "TimeoutError" || name === "AbortError" ? "Linear call timed out while reading the answer" : "Linear answer was cut off");
    }
    let body: { data?: T; errors?: { message?: string; extensions?: { code?: unknown } }[] };
    try { body = JSON.parse(text) as typeof body; } catch { throw new LinearError("bad-response", "Linear answered with invalid JSON"); }
    if (!body || typeof body !== "object") throw new LinearError("bad-response", "Linear answered with invalid JSON");
    // DEVOS-284 pre-review: `errors` is read only as an array (as `hasRateLimit` does); any other shape is a bad answer.
    // Codex PR327-r4: `errors: null` is malformed too; only an absent `errors` or an array is accepted.
    if (body.errors !== undefined && !Array.isArray(body.errors)) throw new LinearError("bad-response", "Linear answered with a malformed error list");
    const list = readGraphqlErrors(body.errors);
    if (list?.length) {
      const c = classifyGraphqlErrors(list);
      // Codex PR325-r3 (high): a rate limit anywhere in the list makes the whole answer rate limited (transient).
      if (c.rateLimited) throw new LinearError("http", "Linear rate limited the request", 429);
      // Error text from Linear is data: name only a code from the closed list, and never echo variables.
      const code = list[0]?.code;
      // Pre-review (part b, rounds 1 and 2) and Codex PR328-r2: a refusal needs a clean `data` for the field this call
      // asked for: absent, null, or a plain object whose only key is `refusalRoot`, set to null. A non-null value is a
      // partial answer (the write may have happened); any other key, `{}`, a string, number, boolean or array is a
      // malformed answer. A call that names no `refusalRoot` never gets a refusal. None of these reaches the trash
      // (`noResult` is false for them; M2.6 decision 9).
      const d = body.data as unknown;
      const keys = d !== null && typeof d === "object" && !Array.isArray(d) ? Object.keys(d as object) : undefined;
      const cleanData = refusalRoot !== undefined && (d === undefined || d === null
        || (Object.getPrototypeOf(d) === Object.prototype && keys?.length === 1 && keys[0] === refusalRoot
          && (d as Record<string, unknown>)[refusalRoot] === null));
      // Codex PR328-r4 (high): and every error must sit on that field itself (`path` exactly [refusalRoot]); an error with
      // no path, a deeper path or another field does not prove Linear refused this mutation.
      const onRoot = refusalRoot !== undefined && list.every((x) => x.field === refusalRoot);
      // Codex PR340-r1 (high; M2.6 decision 9, strict read): `noResult` also needs every entry to be a GraphQL error
      // (a plain object with a non-empty string `message`); `[null]` or a message-less entry is a malformed answer.
      const isErr = (x: unknown) => !!x && typeof x === "object" && !Array.isArray(x)
        && typeof (x as { message?: unknown }).message === "string" && ((x as { message: string }).message.length > 0);
      const noResult = cleanData && (body.errors as unknown[]).every(isErr);
      throw new LinearError("graphql", `Linear GraphQL error${code !== undefined && KNOWN_GRAPHQL_CODES.includes(code) ? ` (${code})` : ""}`, undefined, undefined, c.detail, c.refusal && cleanData && onRoot, noResult);
    }
    if (body.data === undefined) throw new LinearError("bad-response", "Linear answered without data");
    return body.data;
  }
}
