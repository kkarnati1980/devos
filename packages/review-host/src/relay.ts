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
 * Codex PR563-r1 (medium, F3): how deep a provider's event may nest. A walk over a deeper value would run out of stack, so a
 * deeper value is `bad` (charged, cut), never an exception.
 */
export const MAX_EVENT_DEPTH = 64;
/**
 * Design note "One reader, one budget, no joins" (PR563-r3): one budget for the whole answer, charged before each line, each
 * JSON token and each join group exists, so nothing the provider sends is built into a structure before it is counted. An
 * answer over it is `bad` (charged, cut). A review's turn is expected to use about 100 000 to 150 000 units.
 */
export const MAX_ANSWER_STRINGS = 400_000;
/** A number longer than this is refused (`bad`): no real event holds one. */
const MAX_NUMBER_CHARS = 1_024;
/** A join group's key (`item_id`, `type`, a field name) longer than this, or of another kind, is refused (`bad`). */
export const MAX_GROUP_KEY_CHARS = 256;

/** Over the budget, too deep, or a value refused by the scan (a repeated member name, a long number or group key): `bad`. */
class Refused extends Error {}
type Tally = { n: number };
const charge = (tally: Tally): void => { if (++tally.n > MAX_ANSWER_STRINGS) throw new Refused(); };

const isWs = (c: number): boolean => c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d;
/** Fields Codex reads as unsigned integers, among them the join groups' indexes. */
const INDEX_FIELDS_LIST = ["output_index", "content_index", "summary_index", "sequence_number"] as const;
const INDEX_FIELDS: ReadonlySet<string> = new Set(INDEX_FIELDS_LIST);
const isDigit = (c: number): boolean => c >= 0x30 && c <= 0x39;
const isHex = (c: number): boolean => isDigit(c) || (c >= 0x41 && c <= 0x46) || (c >= 0x61 && c <= 0x66);

/**
 * Design note "Bounded before built" (PR563-r2), read with character loops ("One reader, one budget, no joins", point 3: no
 * regex runs over provider-length text): the judge never calls `JSON.parse` on text it has not scanned. One pass over the
 * text, holding only the names of the open objects: it charges every token (empty arrays and strings too) to `tally`, which
 * is shared by the whole answer; it stops at `MAX_EVENT_DEPTH`; it refuses a repeated member name, so no earlier member is
 * lost to `JSON.parse` while the original bytes are passed on, and a number over `MAX_NUMBER_CHARS`. A syntax error is a
 * `SyntaxError` (a string that is not JSON is then text, unless it breaks a bound or repeats a name before its syntax error:
 * then it is refused, which fails closed); every other failure is a refusal.
 */
export function boundedJson(s: string, tally: Tally, visit?: Visit, paths?: Paths): unknown {
  const stack: (Set<string> | null)[] = [];
  /** Codex PR565-r1 (F1): the path id of each open container, for `visit`. */
  const ids: number[] = [];
  let i = 0;
  let want = true;
  /** The name of the member whose value comes next. */
  let name = "";
  const hex4 = (at: number): number => parseInt(s.slice(at, at + 4), 16);
  /** The path id of the value that starts now: the root is 0, a member adds its name, an array item adds `[]`. */
  const here = (): number => {
    if (stack.length === 0 || paths === undefined) return 0;
    const parent = ids[ids.length - 1] as number;
    return intern(paths, stack[stack.length - 1] ? `${parent}.${JSON.stringify(name)}` : `${parent}[]`, tally);
  };
  const bad = (): never => { throw new SyntaxError("json"); };
  const skip = (): void => { while (i < s.length && isWs(s.charCodeAt(i))) i++; };
  /** A string at `i`; returns where it started. */
  const str = (): number => {
    const from = i;
    if (s.charCodeAt(i) !== 0x22) bad();
    i++;
    for (;;) {
      if (i >= s.length) bad();
      const c = s.charCodeAt(i);
      if (c === 0x22) { i++; break; }
      if (c < 0x20) bad();
      if (c !== 0x5c) { i++; continue; }
      const e = s.charCodeAt(i + 1);
      if (e === 0x75) {
        for (let k = 2; k < 6; k++) if (!isHex(s.charCodeAt(i + k))) bad();
        // Design note "Codex drops nothing the relay reads" (pre-review of PR564 r3): a lone surrogate is refused, since
        // Codex's parser rejects it and drops the event, which the relay would otherwise still join.
        const u = hex4(i + 2);
        if (u >= 0xdc00 && u <= 0xdfff) throw new Refused();
        if (u >= 0xd800 && u <= 0xdbff) {
          if (s.charCodeAt(i + 6) !== 0x5c || s.charCodeAt(i + 7) !== 0x75) throw new Refused();
          for (let k = 8; k < 12; k++) if (!isHex(s.charCodeAt(i + k))) bad();
          const l = hex4(i + 8);
          if (l < 0xdc00 || l > 0xdfff) throw new Refused();
          i += 6;
        }
        i += 6;
      } else if (e === 0x22 || e === 0x5c || e === 0x2f || e === 0x62 || e === 0x66 || e === 0x6e || e === 0x72 || e === 0x74) i += 2;
      else bad();
    }
    charge(tally);
    return from;
  };
  // Codex PR564-r3: an index member's value at any depth is a number (checked as a literal in `scalar`); a string, an
  // object or an array there is refused before it is read.
  const indexValue = (): void => { if (stack[stack.length - 1] && INDEX_FIELDS.has(name)) throw new Refused(); };
  const digits = (): void => { if (!isDigit(s.charCodeAt(i))) bad(); while (isDigit(s.charCodeAt(i))) i++; };
  const scalar = (): void => {
    for (const lit of ["true", "false", "null"]) if (s.startsWith(lit, i)) {
      if (stack[stack.length - 1] && INDEX_FIELDS.has(name)) throw new Refused();
      i += lit.length; charge(tally); return;
    }
    const from = i;
    if (s.charCodeAt(i) === 0x2d) i++;
    if (s.charCodeAt(i) === 0x30) i++; else digits();
    if (s.charCodeAt(i) === 0x2e) { i++; digits(); }
    if (s.charCodeAt(i) === 0x65 || s.charCodeAt(i) === 0x45) { i++; if (s.charCodeAt(i) === 0x2b || s.charCodeAt(i) === 0x2d) i++; digits(); }
    if (i - from > MAX_NUMBER_CHARS) throw new Refused();
    // Same note: a number out of range (`1e400`) is `Infinity` here, while Codex's parser rejects it and drops the event.
    if (!Number.isFinite(Number(s.slice(from, i)))) throw new Refused();
    // Same note: an index Codex reads as an unsigned integer is a plain integer literal of at most 2^32 - 1, else refused;
    // `0.0` or `-0` would share a join group with `0` here while Codex drops the event.
    if (stack[stack.length - 1] && INDEX_FIELDS.has(name)) {
      const t = s.slice(from, i);
      if (!/^(0|[1-9][0-9]{0,9})$/.test(t) || Number(t) > 0xffffffff) throw new Refused();
    }
    charge(tally);
  };
  const member = (): void => {
    skip();
    const from = str();
    const k = JSON.parse(s.slice(from, i)) as string;
    // Codex PR565-r1 (low): a field name of an event is held to `MAX_GROUP_KEY_CHARS` whatever its value, not its whole path.
    if (paths !== undefined && k.length > MAX_GROUP_KEY_CHARS) throw new Refused();
    name = k;
    const names = stack[stack.length - 1] as Set<string>;
    if (names.has(k)) throw new Refused();
    names.add(k);
    if (visit) visit(ids[ids.length - 1] as number, k, true);
    skip();
    if (s[i++] !== ":") bad();
    want = true;
  };
  for (;;) {
    skip();
    if (want) {
      const c = s[i];
      if (c === "{" || c === "[") {
        indexValue();
        charge(tally);
        if (stack.length >= MAX_EVENT_DEPTH) throw new Refused();
        i++;
        skip();
        if (s[i] === (c === "{" ? "}" : "]")) { i++; want = false; } else {
          const at = visit ? here() : 0;
          stack.push(c === "{" ? new Set() : null);
          ids.push(at);
          if (c === "{") member();
        }
      } else if (c === '"') {
        indexValue();
        const at = visit ? here() : 0;
        const from = str();
        if (visit) visit(at, JSON.parse(s.slice(from, i)) as string, false);
        want = false;
      } else { scalar(); want = false; }
    } else if (stack.length === 0) {
      if (i !== s.length) bad();
      return JSON.parse(s);
    } else {
      const c = s[i++];
      const top = stack[stack.length - 1];
      if (c === ",") { if (top) member(); else want = true; } else if ((c === "}" && top) || (c === "]" && !top)) { stack.pop(); ids.pop(); } else bad();
    }
  }
}

/**
 * "One reader, one budget, no joins", point 4: every string of a value, visited in place with the id of the field path
 * that holds it; `isName` marks a member name. Nothing is collected.
 * Codex PR564-r2 (F1): the path runs from the event's root (`item.content[].text`); an array item takes its array's path
 * with `[]` added, so the parts of one array share a path, and a nested field of the same name (`item.content[].metadata.text`)
 * has a path of its own and never falls between two of them. Codex PR564-r3 (F1): each name is written as its JSON string
 * (`."part"."text"`), so a member literally named `part.text` can never share a path with a nested one.
 * Codex PR565-r1 (F1), design note "Strings in the order they were written": `boundedJson` calls `visit` during its one
 * scan, so strings arrive in the provider's order. Nothing is read back from the object `JSON.parse` builds, whose members
 * JavaScript reorders (integer-like names first, ascending).
 */
type Visit = (path: number, s: string, isName: boolean) => void;
/** Path ids for one answer: `parentId.name` or `parentId[]` to a small integer, each new id charged. */
type Paths = Map<string, number>;
function intern(paths: Paths, k: string, tally: Tally): number {
  let id = paths.get(k);
  if (id === undefined) { charge(tally); id = paths.size + 1; paths.set(k, id); }
  return id;
}

/** The written forms of the key with their failure tables, built once per answer. */
interface Forms { readonly forms: readonly string[]; readonly fail: readonly Int32Array[] }
function formsOf(texts: readonly string[]): Forms {
  const fail = texts.map((f) => {
    const t = new Int32Array(f.length);
    for (let i = 1, k = 0; i < f.length; i++) {
      while (k > 0 && f.charCodeAt(i) !== f.charCodeAt(k)) k = t[k - 1] as number;
      if (f.charCodeAt(i) === f.charCodeAt(k)) k++;
      t[i] = k;
    }
    return t;
  });
  return { forms: texts, fail };
}

/**
 * "One reader, one budget, no joins", point 5: a join group holds only one integer per written form of the key (a
 * Knuth-Morris-Pratt state), never the provider's text. After any sequence of `feed` calls, `found` equals
 * `pieces.join("").includes(form)` for some form.
 */
export class Join {
  private readonly st: Int32Array;
  found = false;
  constructor(private readonly k: Forms) { this.st = new Int32Array(k.forms.length); }
  feed(s: string): void {
    if (this.found) return;
    for (let j = 0; j < this.k.forms.length; j++) {
      const f = this.k.forms[j] as string;
      const t = this.k.fail[j] as Int32Array;
      let q = this.st[j] as number;
      for (let i = 0; i < s.length; i++) {
        const c = s.charCodeAt(i);
        while (q > 0 && c !== f.charCodeAt(q)) q = t[q - 1] as number;
        if (c === f.charCodeAt(q)) q++;
        if (q === f.length) { this.found = true; return; }
      }
      this.st[j] = q;
    }
  }
}
/** For the table test of `Join` against `join("").includes()`. */
export const joinFor = (texts: readonly string[]): Join => new Join(formsOf(texts));

/** An event-stream field Codex reads; any other field name is `bad`. */
const FIELDS = new Set(["data", "event", "id", "retry"]);
const isStreamLine = (line: string): boolean => {
  if (line === "" || line.charCodeAt(0) === 0x3a) return true;
  const c = line.indexOf(":");
  return FIELDS.has(c < 0 ? line : line.slice(0, c));
};
/** A string Codex will read once more as JSON: its first non-space character opens a value. */
const mayBeJson = (t: string): boolean => {
  let i = 0;
  while (i < t.length && isWs(t.charCodeAt(i))) i++; // pre-review (low): no regex per character
  const c = t[i];
  return c === "[" || c === "{" || c === '"';
};
/** A join group's key as a short string; absent, null, a number or a string of at most `MAX_GROUP_KEY_CHARS`, else refused. */
const groupKey = (v: unknown): string => {
  if (v === undefined || v === null) return "null";
  if (typeof v === "number") return `n${v}`;
  if (typeof v === "string" && v.length <= MAX_GROUP_KEY_CHARS) return `s${v}`;
  throw new Refused();
};

/** What the relay makes of a provider's whole 200 answer: passed on, a leak of the key, or an answer it cannot read. */
export type AnswerJudgement = "ok" | "leaked" | "bad";

/**
 * Codex PR561-r3 (F1), design note "The answer is judged whole, as Codex will read it".
 * 1. It is read as an event stream, only one way: fatal UTF-8; lines end in `\n` or `\r\n`, and a `\r` anywhere else (the
 *    last byte included) is `bad` (the standard also ends a line at a lone `\r`, so the relay and Codex could split it
 *    differently); every line is a field of the standard or a comment; every `data:` value other than `[DONE]` is one JSON value.
 * 2. It is `leaked` when the raw bytes hold a written form of the key; when any line or any string of any event (names
 *    included) holds it, or is a piece of it of `KEY_PIECE` or more characters; or when one of these joins, in order, holds
 *    it: the strings of one event; the values of one field path, in one event and over the whole answer (the `text` of a
 *    message's parts, say); all `delta` strings; the `delta` strings of one event `type`; and those of one `item_id`,
 *    `output_index`, `content_index` and `summary_index`. A string that is itself JSON (a tool call's `arguments`) is read
 *    once more, as Codex reads it; its strings feed the event's join and the piece check. A provider that scatters the key
 *    through unrelated text is outside this bound.
 * 3. Codex PR563-r1: every string and every join is checked against every written form of the key; the `delta` strings are
 *    also joined for each identifier on its own; and an event deeper than `MAX_EVENT_DEPTH`, or any other failure while
 *    judging, is `bad`, never an exception out of the relay.
 * 4. Codex PR563-r3, design note "One reader, one budget, no joins": lines are read with a cursor, one at a time; one budget
 *    (`MAX_ANSWER_STRINGS`) is charged before each line, token and join group exists; joins hold no provider text. A later
 *    `bad` beats an earlier `leaked`.
 * 5. Codex PR564-r2: field joins are keyed by the field's path from the event root, never by its bare name, so a nested
 *    field that shares a name sits in a join of its own; a written form in the raw bytes is noted, and a later `bad` beats it.
 * 6. Codex PR565-r1, design note "Strings in the order they were written": every join is fed during the scan of the event's
 *    text, never from the object `JSON.parse` builds (it reorders integer-like member names); a field name longer than
 *    `MAX_GROUP_KEY_CHARS` is `bad` whatever its value, and a field path is joined by a small id, not by its text.
 *    Codex PR565-r2: a string is read once more as JSON only after a scan has found it to be JSON; nothing from a string
 *    that is not JSON enters a join.
 */
export function judgeAnswer(bytes: Buffer, forms: readonly Buffer[], key: string): AnswerJudgement {
  try { return judge(bytes, forms, key); } catch { return "bad"; }
}

function judge(bytes: Buffer, forms: readonly Buffer[], key: string): AnswerJudgement {
  // Codex PR564-r2 (low): a written form in the raw bytes is noted, not returned, so a later `bad` still beats it.
  let leaked = forms.some((f) => bytes.includes(f));
  const texts = [...new Set([key, ...forms.map((f) => f.toString("utf8"))])];
  const k = formsOf(texts);
  let text: string;
  try { text = new TextDecoder("utf-8", { fatal: true }).decode(bytes); } catch { return "bad"; }
  const piece = (t: string): boolean => texts.some((f) => t.includes(f) || (t.length >= KEY_PIECE && f.includes(t)));
  const tally: Tally = { n: 0 };
  const groups: Join[] = [];
  const join = (m: Map<string, Join>, g: string): Join => {
    let j = m.get(g);
    if (j === undefined) { charge(tally); j = new Join(k); m.set(g, j); groups.push(j); }
    return j;
  };
  const byPath = new Map<string, Join>();
  const paths: Paths = new Map();
  const byPart = new Map<string, Join>();
  const byType = new Map<string, Join>();
  // Codex PR564-r1 (medium, F1): every top-level `delta` string of the answer, and nothing else, in one join; the
  // per-name join also takes nested fields named `delta`, which can fall between two pieces of the key.
  charge(tally);
  const allDeltas = new Join(k);
  groups.push(allDeltas);
  let open = false;
  for (let at = 0; at <= text.length;) {
    charge(tally);
    const nl = text.indexOf("\n", at);
    const end = nl < 0 ? text.length : nl;
    // `\r` is dropped only when `\n` follows; any other `\r`, the answer's last byte included, is `bad`.
    const cut = nl >= 0 && end > at && text.charCodeAt(end - 1) === 0x0d ? end - 1 : end;
    const line = text.slice(at, cut);
    at = nl < 0 ? text.length + 1 : nl + 1;
    if (line.includes("\r") || !isStreamLine(line)) return "bad";
    if (piece(line)) leaked = true;
    // Design note "Codex drops nothing the relay reads": an event is dispatched at a blank line, and the standard joins
    // its `data:` lines with `\n` before Codex parses them once. One `data:` line per event, then, else `bad`.
    if (line === "") { if (nl >= 0) open = false; continue; } // the empty tail after the last `\n` is no blank line
    if (!line.startsWith("data")) continue;
    if (open) return "bad";
    open = true;
    const data = line.slice(line.startsWith("data: ") ? 6 : 5);
    if (data === "[DONE]") continue;
    charge(tally);
    const whole = new Join(k);
    groups.push(whole);
    // Pre-review (low): the values of one event alone too, so member names between pieces hide nothing.
    charge(tally);
    const values = new Join(k);
    groups.push(values);
    const fields = new Map<string, Join>();
    let ev: unknown;
    try {
      // Codex PR565-r1 (F1): the strings come from the scan itself, in the order the provider wrote them.
      ev = boundedJson(data, tally, (path, s, isName) => {
        if (piece(s)) leaked = true;
        whole.feed(s);
        if (isName) return;
        values.feed(s);
        // Codex PR564-r2 (F1): the values of one field path, in this event and over the answer, not of a bare field name.
        join(fields, `p${path}`).feed(s);
        join(byPath, `p${path}`).feed(s);
      }, paths);
    } catch { return "bad"; }
    // A string that is itself JSON is read too, after the event's own strings, as Codex will read it once more. The
    // second scan of the event visits its strings in the same order; its tokens were charged by the first scan.
    boundedJson(data, { n: Number.NEGATIVE_INFINITY }, (_n, t, isName) => {
      // Pre-review of PR565 r3 (low): only values are read once more; Codex never reads a member name as JSON.
      if (isName || !mayBeJson(t)) return;
      // Codex PR565-r2 (F1): a string is read as JSON only once it is known to be JSON. The first scan only checks it (and
      // charges it); a string that is not JSON stays plain text and feeds nothing more. Only then does a second scan feed
      // its strings, in order.
      try { boundedJson(t, tally); } catch (e) { if (e instanceof SyntaxError) return; throw e; } // too big or repeated names: `bad`
      boundedJson(t, { n: Number.NEGATIVE_INFINITY }, (_m, x) => { if (piece(x)) leaked = true; whole.feed(x); });
    });
    if (typeof ev !== "object" || ev === null || Array.isArray(ev)) continue;
    const e = ev as Record<string, unknown>;
    if (typeof e.delta !== "string") continue;
    // Design note "Codex drops nothing the relay reads": a delta event whose `type` is not a string, whose `item_id` is not a string or null, or
    // whose index is not a number, is one Codex drops while the relay would join it, so it is `bad`.
    if (typeof e.type !== "string" || (e.item_id !== undefined && e.item_id !== null && typeof e.item_id !== "string")) return "bad";
    if (INDEX_FIELDS_LIST.some((f) => e[f] !== undefined && typeof e[f] !== "number")) return "bad";
    allDeltas.feed(e.delta);
    const ids = ["item_id", "output_index", "content_index", "summary_index"] as const;
    join(byPart, JSON.stringify(ids.map((id) => groupKey(e[id])))).feed(e.delta);
    // Codex PR563-r1 (F1): each identifier on its own too, so one item's parts are joined with other items' deltas between.
    for (const id of ids) if (e[id] !== undefined) join(byPart, JSON.stringify([id, groupKey(e[id])])).feed(e.delta);
    join(byType, groupKey(e.type)).feed(e.delta);
  }
  // An event the stream never dispatches (no blank line after it) is one Codex never reads.
  if (open) return "bad";
  if (leaked || groups.some((j) => j.found)) return "leaked";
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
