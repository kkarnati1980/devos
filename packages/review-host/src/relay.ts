// M3.4-c3-b-2b (docs/modules/M3.4.md, design note "Codex never holds a key"): the one way out for a Codex process. A
// loopback server for one run: it takes Codex's model calls with a token that works for that run only, adds the key and
// sends them to the one fixed provider host.
import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type ClientRequest, type IncomingMessage, type ServerResponse } from "node:http";
import https from "node:https";
import type { AddressInfo } from "node:net";
import { ByteBox } from "@devos/review";
import { writeOnceOpen } from "./connect.js";
import { noModelRan } from "./keys.js";

export const CODEX_HOST = "api.openai.com";
/** A review reads files in many short turns; more than this is a run that does not end. */
export const MAX_CALLS = 200;
const MAX_REQUEST_BYTES = 32 * 1_048_576;
/** Tools Codex runs itself. Any other type (a web search, for one) runs at the provider, with a way out we do not see. */
const isLocal = (t: unknown): boolean => {
  if (typeof t !== "object" || t === null) return false;
  const { type, execution, tools } = t as { type?: unknown; execution?: unknown; tools?: unknown };
  if (type === "namespace") return Array.isArray(tools) && tools.every(isLocal);
  // Some models get a search over Codex's own tools; `client` says that Codex runs it.
  return type === "function" || type === "custom" || (type === "tool_search" && execution === "client");
};

export interface RelayOptions {
  key: string;
  model: string;
  /** The checked address of `CODEX_HOST`. */
  address: string;
  signal: AbortSignal;
  /** Asked when the first call is written, with no await in between; false sends nothing. */
  mayStart: () => boolean;
  /** Tests only. */
  open?: (address: string, headers: Record<string, string>) => ClientRequest;
}
export interface Relay {
  baseUrl: string;
  token: string;
  /** True once a call was sent, unless the provider's answer said that no model ran: only then can anything have been paid for. */
  started: () => boolean;
  /** True when a provider's answer held the key: it was cut before those bytes reached Codex (design note "The key never reaches Codex", PR561-r1). */
  leaked: () => boolean;
  /** True when a provider's paid answer was over `MAX_ANSWER_BYTES` or could not be read as an event stream: it was cut, unread by Codex. */
  bad: () => boolean;
  close: () => Promise<void>;
}

/**
 * Codex PR561-r1 (medium, F1): the key in every form a JSON or event-stream writer gives it (plain, `"` and `\` escaped, and
 * also `/` escaped). `isKey` allows only printable ASCII, so no other escape is written by a standard serializer; a provider
 * that spells it in `\u` escapes on purpose is outside this bound (the final `holdsKey` check still reads the answer).
 */
function keyForms(key: string): Buffer[] {
  const json = JSON.stringify(key).slice(1, -1);
  return [...new Set([key, json, json.replaceAll("/", "\\/")])].map((f) => Buffer.from(f));
}

const openRequest = (address: string, headers: Record<string, string>): ClientRequest =>
  https.request({ host: address, port: 443, method: "POST", path: "/v1/responses", headers: { ...headers, host: CODEX_HOST }, servername: CODEX_HOST, agent: false });

/**
 * A call this run may make: its own model, kept by nobody, and no tool but Codex's own, wherever the call names tools.
 * Returns the call written again from what was checked, so a member named twice cannot be read another way at the
 * provider; null when it is refused.
 */
function ourCall(body: Buffer, model: string): Buffer | null {
  try {
    // Fatal UTF-8 (design note "A client leaves once, and its run hears it first", point 3): a bad byte is a refusal.
    const b = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body)) as { model?: unknown; store?: unknown; tools?: unknown; input?: unknown } | null;
    if (typeof b !== "object" || b === null || b.model !== model || b.store !== false) return null;
    const lists = [b.tools, ...(Array.isArray(b.input) ? b.input.map((i: unknown) => (i as { tools?: unknown } | null)?.tools) : [])];
    if (!lists.every((l) => l === undefined || (Array.isArray(l) && l.every(isLocal)))) return null;
    return Buffer.from(JSON.stringify(b));
  } catch { return null; }
}

/** Design note "The answer is judged whole" (PR561-r3): a provider's whole answer is held, never more than this. */
export const MAX_ANSWER_BYTES = 8 * 1_048_576;
/** A string this long that is a piece of the key is refused on its own: halves of the key need not meet to be a leak. */
const KEY_PIECE = 8;

/**
 * Codex PR563-r1 (medium, F3): how deep a provider's event may nest. `JSON.parse` takes any depth within the 8 MiB bound,
 * and a walk over it must not run out of stack, so a deeper value is `bad` (charged, cut), never an exception.
 */
export const MAX_EVENT_DEPTH = 64;
class TooDeep extends Error {}
/**
 * Pre-review (medium, F3; the PR560-r1 class "one bound for what is held, not only for bytes"): how many strings the judge
 * keeps for one answer, counted as it reads them. Each kept string is in several joins, so 8 MiB of short strings would
 * cost hundreds of MB; an answer over this count is `bad` (charged, cut). A review's turn is a few thousand events.
 */
export const MAX_ANSWER_STRINGS = 400_000;

/** Codex PR563-r2: a value the scan refused (a repeated member name); it is `bad`, as is a value that is too deep or too large. */
class Refused extends Error {}
const JSON_STRING = /"(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"/y;
const JSON_SCALAR = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null/y;

/**
 * Design note "Bounded before built" (PR563-r2): the judge never calls `JSON.parse` on text it has not scanned. One pass
 * over the text, holding only the names of the open objects: it counts every token (empty arrays and strings too) against
 * `tally`, which is shared by the whole answer; it stops at `MAX_EVENT_DEPTH`; and it refuses a repeated member name, so no
 * earlier member is lost to `JSON.parse` while the original bytes are passed on. A syntax error is a `SyntaxError`
 * (a string that is not JSON is then text, unless it breaks a bound or repeats a name before its syntax error: then it is refused, which fails closed); every other failure is a refusal.
 */
export function boundedJson(s: string, tally: { n: number }): unknown {
  const stack: (Set<string> | null)[] = [];
  let i = 0;
  let want = true;
  const bad = (): never => { throw new SyntaxError("json"); };
  const skip = (): void => { while (i < s.length && (s[i] === " " || s[i] === "\t" || s[i] === "\n" || s[i] === "\r")) i++; };
  const count = (): void => { if (++tally.n > MAX_ANSWER_STRINGS) throw new TooDeep(); };
  const str = (): string => {
    JSON_STRING.lastIndex = i;
    const m = JSON_STRING.exec(s);
    if (m === null) return bad();
    i += m[0].length;
    count();
    return m[0];
  };
  const member = (): void => {
    skip();
    if (s[i] !== '"') bad();
    const k = JSON.parse(str()) as string;
    const names = stack[stack.length - 1] as Set<string>;
    if (names.has(k)) throw new Refused();
    names.add(k);
    skip();
    if (s[i++] !== ":") bad();
    want = true;
  };
  for (;;) {
    skip();
    if (want) {
      const c = s[i];
      if (c === "{" || c === "[") {
        count();
        if (stack.length >= MAX_EVENT_DEPTH) throw new TooDeep();
        i++;
        skip();
        if (s[i] === (c === "{" ? "}" : "]")) { i++; want = false; } else { stack.push(c === "{" ? new Set() : null); if (c === "{") member(); }
      } else if (c === '"') { str(); want = false; } else {
        JSON_SCALAR.lastIndex = i;
        const m = JSON_SCALAR.exec(s);
        if (m === null) bad();
        i += (m as RegExpExecArray)[0].length;
        count();
        want = false;
      }
    } else if (stack.length === 0) {
      if (i !== s.length) bad();
      return JSON.parse(s);
    } else {
      const c = s[i++];
      const top = stack[stack.length - 1];
      if (c === ",") { if (top) member(); else want = true; } else if ((c === "}" && top) || (c === "]" && !top)) stack.pop(); else bad();
    }
  }
}

/** Every string in a value, names included, in order. Deeper than `MAX_EVENT_DEPTH` throws `TooDeep`. */
function strings(v: unknown, out: string[] = [], depth = 0): string[] {
  if (depth > MAX_EVENT_DEPTH) throw new TooDeep();
  if (typeof v === "string") out.push(v);
  else if (Array.isArray(v)) for (const x of v) strings(x, out, depth + 1);
  else if (typeof v === "object" && v !== null) for (const [k, x] of Object.entries(v)) { out.push(k); strings(x, out, depth + 1); }
  return out;
}

/** Each string value with the name of the field that holds it (array items take their array's name), in order. */
function named(v: unknown, name: string, out: [string, string][], depth = 0): [string, string][] {
  if (depth > MAX_EVENT_DEPTH) throw new TooDeep();
  if (typeof v === "string") out.push([name, v]);
  else if (Array.isArray(v)) for (const x of v) named(x, name, out, depth + 1);
  else if (typeof v === "object" && v !== null) for (const [k, x] of Object.entries(v)) named(x, k, out, depth + 1);
  return out;
}

/** An event-stream line as the standard has it: a field Codex reads, a comment, or the blank line that ends an event. */
const LINE_RE = /^(?:|:.*|data(?::.*)?|event(?::.*)?|id(?::.*)?|retry(?::.*)?)$/s;

/** What the relay makes of a provider's whole 200 answer: passed on, a leak of the key, or an answer it cannot read. */
export type AnswerJudgement = "ok" | "leaked" | "bad";

/**
 * Codex PR561-r3 (F1), design note "The answer is judged whole, as Codex will read it".
 * 1. It is read as an event stream, only one way: fatal UTF-8; lines end in `\n` or `\r\n`, and a `\r` anywhere else is
 *    `bad` (the standard also ends a line at a lone `\r`, so the relay and Codex could split it differently); every line is a
 *    field of the standard or a comment; every `data:` value other than `[DONE]` is one JSON value.
 * 2. It is `leaked` when the raw bytes hold a written form of the key; when any line or any string of any event (names
 *    included) holds it, or is a piece of it of `KEY_PIECE` or more characters; or when one of these joins, in order, holds
 *    it: the strings of one event; the values of one field name, in one event and over the whole answer (the `text` of a
 *    message's parts, say); all `delta` strings; the `delta` strings of one event `type`; and those of one `item_id`,
 *    `output_index`, `content_index` and `summary_index`. A string that is itself JSON (a tool call's `arguments`) is read
 *    once more, as Codex reads it. So halves of the key in two events, two items, two parts of one message, or with other events
 *    between them are met in one string. A provider that scatters the key through unrelated text is outside this bound.
 * 3. Codex PR563-r1: every string and every join is checked against every written form of the key (an escaped form split
 *    into short deltas is met once they are joined); the `delta` strings are also joined for each `item_id`, each
 *    `output_index`, each `content_index` and each `summary_index` on its own, not only for the four together; and an event
 *    deeper than `MAX_EVENT_DEPTH`, or any other failure while judging, is `bad`, never an exception out of the relay.
 */
export function judgeAnswer(bytes: Buffer, forms: readonly Buffer[], key: string): AnswerJudgement {
  try { return judge(bytes, forms, key); } catch { return "bad"; }
}

function judge(bytes: Buffer, forms: readonly Buffer[], key: string): AnswerJudgement {
  if (forms.some((f) => bytes.includes(f))) return "leaked";
  const texts = [...new Set([key, ...forms.map((f) => f.toString("utf8"))])];
  let text: string;
  try { text = new TextDecoder("utf-8", { fatal: true }).decode(bytes); } catch { return "bad"; }
  const piece = (t: string): boolean => texts.some((f) => t.includes(f) || (t.length >= KEY_PIECE && f.includes(t)));
  const joins: string[][] = [];
  const byName = new Map<string, string[]>();
  const byPart = new Map<string, string[]>();
  const byType = new Map<string, string[]>();
  const push = (m: Map<string, string[]>, k: string, v: string): void => { const l = m.get(k) ?? []; l.push(v); m.set(k, l); };
  let leaked = false;
  const tally = { n: 0 };
  let kept = 0;
  const keep = (n: number): boolean => (kept += n) <= MAX_ANSWER_STRINGS;
  for (const raw of text.split("\n")) {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (line.includes("\r") || !LINE_RE.test(line)) return "bad";
    if (piece(line)) leaked = true;
    if (!line.startsWith("data")) continue;
    const data = line.slice(line.startsWith("data: ") ? 6 : 5);
    if (data === "[DONE]") continue;
    let ev: unknown;
    try { ev = boundedJson(data, tally); } catch { return "bad"; }
    // A string that is itself JSON (a tool call's `arguments`) is read too, as Codex will read it once more.
    const all = strings(ev);
    if (!keep(all.length)) return "bad";
    for (const t of [...all]) if (/^\s*[[{"]/.test(t)) {
      let inner: unknown;
      try { inner = boundedJson(t, tally); } catch (e) { if (e instanceof SyntaxError) continue; throw e; } // text, not JSON; too big or repeated names: `bad`
      // Pre-review (medium): JSON held in a string is bounded like the event; a deeper one is `bad` (TooDeep), never text.
      const more = strings(inner);
      if (!keep(more.length)) return "bad";
      for (const x of more) all.push(x);
    }
    if (all.some(piece)) leaked = true;
    joins.push(all);
    const fields = new Map<string, string[]>();
    const pairs = named(ev, "", []);
    if (!keep(pairs.length)) return "bad";
    for (const [k, v] of pairs) { push(fields, k, v); push(byName, k, v); }
    for (const l of fields.values()) joins.push(l);
    if (typeof ev !== "object" || ev === null || Array.isArray(ev)) continue;
    const e = ev as Record<string, unknown>;
    if (typeof e.delta !== "string") continue;
    push(byPart, JSON.stringify([e.item_id ?? null, e.output_index ?? null, e.content_index ?? null, e.summary_index ?? null]), e.delta);
    // Codex PR563-r1 (F1): each identifier on its own too, so one item's parts are joined with other items' deltas between.
    for (const id of ["item_id", "output_index", "content_index", "summary_index"] as const) {
      if (e[id] !== undefined) push(byPart, JSON.stringify([id, e[id]]), e.delta);
    }
    push(byType, JSON.stringify(e.type ?? null), e.delta);
  }
  // Loops, not spreads: the number of names and items is the provider's.
  for (const m of [byName, byPart, byType]) for (const l of m.values()) joins.push(l);
  if (leaked || joins.some((l) => { const j = l.join(""); return texts.some((f) => j.includes(f)); })) return "leaked";
  return "ok";
}

export async function openRelay(o: RelayOptions): Promise<Relay> {
  const token = randomBytes(32).toString("hex");
  const want = Buffer.from(`Bearer ${token}`);
  let paid = 0;
  let calls = 0;
  let closed = false;
  let leaked = false;
  let bad = false;
  const forms = keyForms(o.key);
  /** Asked until a call is paid for: the run has then started. */
  const mayPay = (): boolean => paid > 0 || o.mayStart();
  const server = createServer({ requestTimeout: 60_000 }, (req, res) => {
    const refuse = (status: number): void => {
      if (res.headersSent) return void res.destroy();
      res.writeHead(status, { "content-type": "application/json", connection: "close" }).end("{}");
    };
    res.on("error", () => {});
    req.on("error", () => {});
    const got = Buffer.from(req.headers.authorization ?? "");
    if (got.length !== want.length || !timingSafeEqual(got, want)) return refuse(401);
    if (req.method !== "POST" || req.url !== "/v1/responses") return refuse(404);
    // Design note "The reply has one buffer": one growing buffer, however many pieces the request comes in.
    const box = new ByteBox(MAX_REQUEST_BYTES);
    let over = false;
    req.on("data", (c: Buffer) => {
      if (over) return;
      if (!box.add(c)) { over = true; refuse(413); }
    });
    req.on("end", () => {
      if (over) return;
      const body = ourCall(box.bytes(), o.model);
      if (body === null) return refuse(403);
      if (o.signal.aborted || calls >= MAX_CALLS || !mayPay()) return refuse(403);
      calls += 1;
      forward(body, res, refuse);
    });
  });

  const forward = (body: Buffer, res: ServerResponse, refuse: (status: number) => void): void => {
    let up: ClientRequest;
    // Codex PR561-r1 (medium): an opener that throws sent nothing; it is a refusal, never an exception out of this handler.
    try { up = (o.open ?? openRequest)(o.address, { "content-type": "application/json", accept: "text/event-stream", "content-length": String(body.length), authorization: `Bearer ${o.key}` }); } catch { return refuse(502); }
    const stop = (): void => { up.destroy(); };
    // Set once a 200 answer is being held: from then on a failure cuts Codex's call, as a cut stream, never a refusal.
    let holding = false;
    const fail = (): void => { if (holding) res.destroy(); else if (!res.headersSent) refuse(502); };
    o.signal.addEventListener("abort", stop, { once: true });
    res.on("close", stop); // Codex has gone, or has its whole answer
    up.on("close", () => {
      o.signal.removeEventListener("abort", stop);
      if (!res.headersSent) fail(); // ended with no answer we take (an upgrade, for one), or cut while it was held
    });
    up.on("error", () => { if (!res.headersSent) fail(); }); // an answer that is cut later is ended below
    up.on("response", (r: IncomingMessage) => {
      r.on("error", () => res.destroy());
      // A cut stream must look cut to Codex, never like a finished one.
      r.on("close", () => { if (!r.complete) res.destroy(); });
      const status = r.statusCode ?? 502;
      // An error's text is the provider's and could quote what it was sent; a redirect is never followed.
      if (noModelRan(status)) paid -= 1;
      if (status !== 200) { r.resume(); return refuse(status >= 400 ? status : 502); }
      // Codex PR561-r2 (F1): no header of the provider's is passed on; the answer's type is ours, fixed, and written below.
      // Design note "The answer is read whole" (PR561-r3): nothing of the provider's answer reaches Codex until all of it
      // has been read and checked, so a key cannot be put together from pieces Codex has already been given.
      holding = true;
      const answer = new ByteBox(MAX_ANSWER_BYTES);
      let big = false;
      r.on("data", (c: Buffer) => {
        if (big) return;
        if (!answer.add(c)) { big = true; bad = true; r.destroy(); res.destroy(); }
      });
      r.on("end", () => {
        if (big) return;
        const bytes = answer.bytes();
        const judged = judgeAnswer(bytes, forms, o.key);
        if (judged !== "ok") { if (judged === "leaked") leaked = true; else bad = true; res.destroy(); return; }
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(bytes);
      });
    });
    // Counted when it is written: a provider that cannot be reached was sent nothing.
    writeOnceOpen(up, body, () => {
      if (closed || o.signal.aborted || !mayPay()) { refuse(403); return false; }
      paid += 1;
      return true;
    });
  };

  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  return {
    baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
    token,
    started: () => paid > 0,
    leaked: () => leaked,
    bad: () => bad,
    // `closed` at once: a connection that stands only now must not be written to after `started` was read.
    close: () => new Promise((resolve) => { closed = true; server.close(() => resolve()); server.closeAllConnections(); }),
  };
}
