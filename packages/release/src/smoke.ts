// M3.5-c1 (docs/modules/M3.5.md, decisions 8 and 9): whether the app on its preview address is the deployed commit and
// answers as its modules say. DevOS sends every request itself; what comes back is data and is never kept.

export interface SmokeProbe { id: string; requirementIds: string[]; path: string; status: number; contains?: string }
/** What is kept of one request. `status` 0: no answer. */
export interface ProbeResult { id: string; status: number; ok: boolean; ms: number }
/** What the module is asked about: the deploy itself, or one of the two checks every app has. No probe may take these names. */
const OWN = ["deploy", "refused", "health", "ready"];
/** `failed` holds `health`, `ready` or the ids of the probes that failed. */
export interface PreviewCheck { ok: boolean; failed: string[]; results: ProbeResult[] }

export interface PreviewAddressOptions {
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /** Deadline of one request (decision 9). */
  requestMs?: number;
  everyMs?: number;
}

export const MAX_PROBES = 50;
export const MAX_BODY = 64 * 1024;
const REQUEST_MS = 10_000;
const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
/** A path and nothing else: printable ASCII. `//` and a backslash are refused anywhere, so no parser can read a host in it. */
const PATH = /^\/[!-~]{0,499}$/;
/** M3.3's requirement id (decision 2a there). */
const REQUIREMENT = /^(?=.{1,128}$)[A-Z][A-Z0-9]*(?:[-.][A-Z0-9]+)*$/;
const SHA = /^[0-9a-f]{40}$/;
const bad = (why: string): never => { throw new Error(`release-probe-invalid: ${why}`); };

/** Reads the probes a module contract declares. A wrong one is refused as a whole, before any request. */
export function parseProbes(input: unknown): SmokeProbe[] {
  if (!Array.isArray(input) || input.length > MAX_PROBES) return bad(`a list of at most ${MAX_PROBES}`);
  const seen = new Set<string>(OWN);
  return input.map((x: unknown) => {
    const p = (typeof x === "object" && x !== null ? x : {}) as Record<string, unknown>;
    const { id, requirementIds: reqs, path, status, contains } = p;
    if (typeof id !== "string" || !ID.test(id) || seen.has(id)) return bad("id");
    seen.add(id);
    if (typeof path !== "string" || !PATH.test(path) || /\/\/|[\\#]/.test(path)) return bad(`path of ${id}`);
    if (!Array.isArray(reqs) || reqs.length > 20 || !reqs.every((r) => typeof r === "string" && REQUIREMENT.test(r))) return bad(`requirementIds of ${id}`);
    // A redirect is never followed, so it can never be what a probe expects.
    if (!Number.isInteger(status) || (status as number) < 200 || (status as number) > 599 || Math.floor((status as number) / 100) === 3) return bad(`status of ${id}`);
    if (contains !== undefined && (typeof contains !== "string" || contains.length < 1 || contains.length > 200)) return bad(`contains of ${id}`);
    return { id, requirementIds: [...(reqs as string[])], path, status: status as number, ...(contains === undefined ? {} : { contains }) };
  });
}

/** At most `MAX_BODY` bytes of an answer; the rest is not read. */
async function head(res: Response): Promise<string> {
  const reader = res.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (size < MAX_BODY) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value.subarray(0, MAX_BODY - size));
    size += value.byteLength;
  }
  await reader.cancel().catch(() => {});
  return Buffer.concat(chunks).toString("utf8");
}

/** One project's preview address. Only the tailnet address and port DevOS gave the project can be asked (F2). */
export class PreviewAddress {
  private readonly origin: string;
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;
  private readonly requestMs: number;
  private readonly everyMs: number;

  constructor(tailnetIp: string, port: number, o: PreviewAddressOptions = {}) {
    const n = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(tailnetIp)?.slice(1).map(Number) ?? [];
    if (n.length !== 4 || n.some((x) => x > 255) || n[0] !== 100 || (n[1] as number) < 64 || (n[1] as number) > 127) throw new Error("release-address-invalid");
    if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error("release-address-invalid");
    this.origin = `http://${n.join(".")}:${port}`;
    this.fetchImpl = o.fetchImpl ?? fetch;
    this.sleep = o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.now = o.now ?? Date.now;
    this.requestMs = o.requestMs ?? REQUEST_MS;
    this.everyMs = o.everyMs ?? 3_000;
  }

  private async ask(p: Pick<SmokeProbe, "id" | "path" | "status">, judge: (text: string) => boolean): Promise<ProbeResult> {
    const started = this.now();
    let status = 0;
    let ok = false;
    try {
      const url = new URL(p.path, this.origin);
      if (url.origin !== this.origin) throw new Error("release-probe-invalid");
      const res = await this.fetchImpl(url, { method: "GET", redirect: "manual", headers: { accept: "*/*" }, signal: AbortSignal.timeout(this.requestMs) });
      status = res.status;
      const text = await head(res);
      ok = status === p.status && judge(text);
    } catch { /* no answer, or one that broke off: not ok */ }
    return { id: p.id, status, ok, ms: Math.max(0, Math.round(this.now() - started)) };
  }

  private async until(deadline: number, p: Pick<SmokeProbe, "id" | "path" | "status">, judge: (text: string) => boolean): Promise<ProbeResult> {
    for (;;) {
      const r = await this.ask(p, judge);
      if (r.ok || this.now() + this.everyMs >= deadline) return r;
      await this.sleep(this.everyMs);
    }
  }

  /** Waits for `/health` to name `sha` and `/ready` to be 200, at most `waitMs` for both, then asks each probe once. */
  async check(sha: string, probes: readonly SmokeProbe[], waitMs: number): Promise<PreviewCheck> {
    if (!SHA.test(sha)) throw new Error("release-sha-invalid");
    const deadline = this.now() + waitMs;
    const names = (text: string): boolean => {
      try { return (JSON.parse(text) as { sha?: unknown } | null)?.sha === sha; } catch { return false; }
    };
    const results = [await this.until(deadline, { id: "health", path: "/health", status: 200 }, names)];
    // The old container may still answer: nothing else it says is about this commit.
    if (results[0]?.ok) {
      results.push(await this.until(deadline, { id: "ready", path: "/ready", status: 200 }, () => true));
      if (results[1]?.ok) for (const p of probes) results.push(await this.ask(p, (t) => p.contains === undefined || t.includes(p.contains)));
    }
    const failed = results.filter((r) => !r.ok).map((r) => r.id);
    return { ok: failed.length === 0, failed, results };
  }
}
