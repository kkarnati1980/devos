// M3.1-b2 (docs/modules/M3.1.md, decision 5): the model route's pure checks, with no I/O. What the sandbox may send
// (Goal 1: the API must not fetch or read files for it), which `anthropic-beta` values pass, which response headers are
// passed back, and the design note "The key never crosses back": the key is never handed back in a header or the body.
import { isUtf8 } from "node:buffer";
import type http from "node:http";

/** The model body limit (a quarter of the API's 32 MB, so repeated bodies stay under half the proxy's 512 MB); larger is 413. */
export const MAX_MODEL_BODY = 8 * 2 ** 20;
/** Codex PR360-r1: at most this many JSON values and this nesting depth, checked on the text before it is parsed. */
export const MAX_BODY_VALUES = 200_000;
export const MAX_BODY_DEPTH = 64;
/** Response headers never passed back (hop-by-hop, proxy, cookies); plus any the upstream's `Connection` header names. */
const DROP_RESPONSE = new Set(["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "proxy-connection", "set-cookie", "te", "trailer", "transfer-encoding", "upgrade"]);

/**
 * Codex PR367-r1: the key scan matches the key's literal bytes, so the key must be one JSON and SSE never escape:
 * letters, digits, `-` and `_` (every Anthropic API key has this shape). The proxy refuses any other key before it
 * listens (`proxyConfig`), and the scan refuses to run on one, so an escaped echo can never slip past it.
 */
const MODEL_KEY_RE = /^[A-Za-z0-9_-]{16,512}$/;
/**
 * Codex PR367-r2, design note "No exported value is validation state" (PR342-r4): the checks read the private
 * `MODEL_KEY_RE` through `isModelKey`; the export is a frozen copy, so an importer that changes it changes no decision.
 */
export const MODEL_KEY_SHAPE: RegExp = Object.freeze(new RegExp(MODEL_KEY_RE.source));
export function isModelKey(key: string): boolean {
  return MODEL_KEY_RE.test(key);
}

/**
 * Goal 1: the model route must not become a way to reach hosts off the run's allow-list. A body asking the API to
 * fetch (server tools, MCP servers, URL sources) or read workspace files (`file_id`) is refused with 403. A tool is
 * allowed only when it is a client tool: no `type`, `custom`, or `bash_*`, `text_editor_*`, `computer_*`, `memory_*`.
 */
const CLIENT_TOOL_TYPE = /^(?:custom|bash_[0-9]+|text_editor_[0-9]+|computer_[0-9]+|memory_[0-9]+)$/;
function bodyShapeOk(t: string): boolean {
  let values = 0;
  let depth = 0;
  let inStr = false;
  for (let i = 0; i < t.length; i++) {
    const c = t.charCodeAt(i);
    if (inStr) {
      if (c === 0x5c) i++;
      else if (c === 0x22) inStr = false;
      continue;
    }
    if (c === 0x22) inStr = true;
    else if (c === 0x5b || c === 0x7b) { depth++; values++; if (depth > MAX_BODY_DEPTH) return false; }
    else if (c === 0x5d || c === 0x7d) depth--;
    else if (c === 0x2c || c === 0x3a) values++;
    if (values > MAX_BODY_VALUES) return false;
  }
  return true;
}
/** The value count and depth are bounded on the text, so the parsed graph (and re-serialising it) stays small. */
export function parseModelBody(body: string): { value: Record<string, unknown> } | { refusal: string } {
  if (!bodyShapeOk(body)) return { refusal: "body" };
  let v: unknown;
  try {
    v = JSON.parse(body);
  } catch {
    return { refusal: "body" };
  }
  if (typeof v !== "object" || v === null || Array.isArray(v)) return { refusal: "body" };
  return { value: v as Record<string, unknown> };
}
export function modelBodyRefusal(body: string): string | null {
  const p = parseModelBody(body);
  return "refusal" in p ? p.refusal : valueRefusal(p.value);
}
function valueRefusal(top: Record<string, unknown>): string | null {
  if ("mcp_servers" in top || "container" in top) return "server-side";
  if ("tools" in top) {
    if (!Array.isArray(top.tools)) return "body";
    for (const t of top.tools as unknown[]) {
      if (typeof t !== "object" || t === null || Array.isArray(t)) return "body";
      const type = (t as Record<string, unknown>).type;
      if (type !== undefined && !(typeof type === "string" && CLIENT_TOOL_TYPE.test(type))) return "server-tool";
    }
  }
  // Iterative walk (no recursion) over what the API reads (messages and system, not tool schemas or a tool call's own
  // input): no URL or file source, no file id.
  const stack: unknown[] = [top.messages, top.system];
  while (stack.length > 0) {
    const x = stack.pop();
    if (typeof x !== "object" || x === null) continue;
    if (Array.isArray(x)) { for (const y of x) stack.push(y); continue; }
    const o = x as Record<string, unknown>;
    if (o.type === "tool_use") continue; // its input is the sandbox's own tool arguments, never fetched by the API
    if ("file_id" in o) return "file";
    const src = o.source;
    if (typeof src === "object" && src !== null && !Array.isArray(src)) {
      const st = (src as Record<string, unknown>).type;
      if (st === "url" || st === "file") return "url-source";
    }
    for (const k of Object.keys(o)) stack.push(o[k]);
  }
  return null;
}
/** `anthropic-beta` values that turn on fetching or file access by the API are removed before forwarding. */
const REFUSED_BETAS = /^(?:mcp-client|files-api|web-fetch|web-search|code-execution)/;
export function betaHeader(v: string): string | null {
  const kept = v.split(",").map((x) => x.trim()).filter((x) => x !== "" && !REFUSED_BETAS.test(x));
  return kept.length > 0 ? kept.join(",") : null;
}

/** The checked body to send upstream, or a refusal reason; each stage drops the one before it. */
export function checkedBody(raw: Buffer): Buffer | string {
  if (!isUtf8(raw)) return "body"; // a replacement character would make the text, and what is sent, larger
  const parsed = parseModelBody(raw.toString("utf8"));
  if ("refusal" in parsed) return parsed.refusal;
  const refusal = valueRefusal(parsed.value);
  if (refusal !== null) return refusal;
  // What was checked is exactly what is sent: re-serialised from the parsed value, so a duplicate key cannot slip past.
  const b = Buffer.from(JSON.stringify(parsed.value), "utf8");
  return b.length > MAX_MODEL_BODY ? "too-large" : b;
}

/** Response headers to pass back: hop-by-hop, proxy and cookie headers, and those named by `Connection`, are dropped. */
export function responseHeaders(h: http.IncomingHttpHeaders): Record<string, string | string[]> {
  const drop = new Set(DROP_RESPONSE);
  const named = h.connection;
  if (typeof named === "string") for (const n of named.split(",")) drop.add(n.trim().toLowerCase());
  const out: Record<string, string | string[]> = {};
  for (const [k, v] of Object.entries(h)) if (v !== undefined && !drop.has(k)) out[k] = v;
  return out;
}

/**
 * Design note "The key never crosses back" (Codex PR366-r3): the body passed back to the sandbox is scanned for the key.
 * The last `len(key) - 1` bytes seen are held back until the next chunk or the end, so a key split across chunks is
 * never partly emitted; `push` returns null on a match, and nothing at or after it is emitted.
 */
export class KeyScan {
  // Design note "The key lives in memory no one else can reach" (Codex PR367-r3): the key arrives as a string and is
  // copied into its own unpooled ArrayBuffer (`allocUnsafeSlow`), held in an ES private field. A pooled copy would share
  // its backing memory with other small Buffers, including those this scan returns, whose `.buffer` would expose it.
  readonly #key: Buffer;
  #tail: Buffer = Buffer.alloc(0);
  #stopped = false; // once a match is found the scan stays stopped: nothing at or after it is ever emitted
  constructor(key: string) {
    if (!isModelKey(key)) throw new Error("KeyScan needs a key of letters, digits, - and _");
    const k = Buffer.allocUnsafeSlow(key.length);
    k.write(key, "latin1");
    this.#key = k;
  }
  push(d: Buffer): Buffer | null {
    if (this.#stopped) return null;
    // Design note "The scan hands back only memory it wrote" (Codex PR368-r1): every Buffer the scan returns is a fresh,
    // exact, unpooled allocation holding only released bytes. It is never a view of the caller's chunk (whose backing
    // memory may hold an unchecked key outside the view) nor of the working copy (which also holds the held-back tail).
    const w = Buffer.allocUnsafeSlow(this.#tail.length + d.length);
    this.#tail.copy(w, 0);
    d.copy(w, this.#tail.length);
    this.#tail.fill(0);
    if (w.indexOf(this.#key) !== -1) {
      w.fill(0);
      this.#tail = Buffer.alloc(0);
      this.#stopped = true;
      return null;
    }
    const keep = Math.min(w.length, Math.max(0, this.#key.length - 1));
    const t = Buffer.allocUnsafeSlow(keep);
    w.copy(t, 0, w.length - keep);
    const out = Buffer.allocUnsafeSlow(w.length - keep);
    w.copy(out, 0, 0, w.length - keep);
    w.fill(0);
    this.#tail = t;
    return out;
  }
  end(): Buffer {
    if (this.#stopped) return Buffer.alloc(0);
    const t = this.#tail;
    this.#tail = Buffer.alloc(0);
    return t;
  }
}
// The class and its prototype are frozen, so an importer cannot replace the scan the route runs.
Object.freeze(KeyScan.prototype);
Object.freeze(KeyScan);
/** A response header (name or any value) that carries the key, or a content encoding the scan cannot read. */
export function headersLeakKey(h: http.IncomingHttpHeaders, key: string): boolean {
  if (!isModelKey(key)) return true; // a key the scan cannot match in every encoding fails closed
  const ce = h["content-encoding"];
  if (ce !== undefined && ce.trim().toLowerCase() !== "identity") return true;
  // A transfer coding other than chunked (`gzip, chunked`) is left on the body by Node, so the scan could not read it.
  const te = h["transfer-encoding"];
  if (te !== undefined && te.trim().toLowerCase() !== "chunked") return true;
  const lowerKey = key.toLowerCase(); // Node lower-cases header names
  for (const [k, v] of Object.entries(h)) {
    if (k.includes(lowerKey)) return true;
    for (const x of Array.isArray(v) ? v : [v]) if (typeof x === "string" && x.includes(key)) return true;
  }
  return false;
}
