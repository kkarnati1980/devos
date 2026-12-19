// M3.4 (docs/modules/M3.4.md, design notes "Presence is an own key, never a value" and "A number is read from its text,
// never from its value"): the one scan of JSON text that every reader of a verdict's text runs before it trusts
// `JSON.parse`. Of this file only `readJsonText` is exported from the package index (S5-c1: the selector reads its models' answers by it). Used by the socket client (`readAnswer`) and by
// `parseVerdict`'s JSON-text branch (Codex PR396-r2), so the two readers of verdict text share one rule.

/**
 * Codex PR394-r2 (medium), design note "Presence is an own key, never a value", applied to the wire: `JSON.parse` keeps
 * the last of two equal member names, so `{"ok":false,"ok":true,...}` would read as one success. The answer is first
 * scanned (it is valid JSON by then, so the scan only tracks strings, nesting and number tokens) and any object that names a member
 * twice, at any depth (the answer or the verdict inside it), makes the answer `bad_reply`. Names are compared decoded,
 * so `"ok"` and `"\u006fk"` are the same name. The same scan also checks every number token outside strings (design
 * note "A number is read from its text, never from its value", below).
 */
export function badWireShape(text: string): boolean {
  const stack: (Set<string> | null)[] = [];
  let i = 0;
  while (i < text.length) {
    const c = text.charAt(i);
    if (c === "{") { stack.push(new Set()); i++; continue; }
    if (c === "[") { stack.push(null); i++; continue; }
    if (c === "}" || c === "]") { stack.pop(); i++; continue; }
    if (c === "\"") {
      let j = i + 1;
      while (text[j] !== "\"") j += text[j] === "\\" ? 2 : 1;
      const top = stack.at(-1);
      // A string directly followed (after whitespace) by a colon is a member name of the innermost object.
      let k = j + 1;
      while (k < text.length && (text[k] === " " || text[k] === "\t" || text[k] === "\n" || text[k] === "\r")) k++;
      if (top && text[k] === ":") {
        const name = JSON.parse(text.slice(i, j + 1)) as string;
        if (top.has(name)) return true;
        top.add(name);
      }
      i = j + 1;
      continue;
    }
    // Design note "A number is read from its text, never from its value" (Codex PR396-r1): JSON.parse turns `-1e-400`
    // into -0 and `1e-400` into 0, values that look like a valid line. The only number M3.4's answer holds is a
    // finding's line, so every number token on the wire must be written as a plain non-negative integer: no sign,
    // fraction, exponent or leading zero. Anything else makes the answer `bad_reply` before its value is ever read.
    if (c === "-" || (c >= "0" && c <= "9")) {
      let j = i;
      while (j < text.length && /[-+.eE0-9]/.test(text.charAt(j))) j++;
      if (!/^(?:0|[1-9][0-9]*)$/.test(text.slice(i, j))) return true;
      i = j;
      continue;
    }
    i++;
  }
  return false;
}

/**
 * Design note "JSON text is bounded before it is parsed" (Codex PR397-r1): the only way any M3.4 reader turns text into a
 * value. Before `JSON.parse` runs, one linear scan that is safe on any input (an unterminated string ends it) measures the
 * nesting of objects and arrays outside strings; text nested deeper than `maxDepth` (the schema's own depth: 4 for the
 * socket answer, 3 for a verdict) is refused without being parsed, so no reply under the byte cap can build a deep tree or
 * one duplicate-name set per level. It also counts every object and array (the schema allows at most 103 in an answer: the
 * answer, the verdict, `findings` and 100 findings; 102 in a verdict) and refuses more, and refuses text that closes more
 * than it opens. Only then is the text parsed, and `badWireShape` checks it before the value is
 * returned. Any failure throws.
 */
export interface JsonBounds { depth: number; containers: number; separators: number; length: number }
export function readJsonText(text: string, b: JsonBounds): unknown {
  // Codex PR397-r2 (medium): every size the schema bounds is checked before parsing: the length, the nesting, the
  // objects and arrays, and every member or entry (each one after the first in its object or array is a comma).
  if (text.length > b.length) throw new SyntaxError("JSON text is longer than its schema allows");
  const maxDepth = b.depth;
  const maxContainers = b.containers;
  let depth = 0;
  let containers = 0;
  let separators = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === 0x22) {
      i++;
      while (i < text.length && text.charCodeAt(i) !== 0x22) i += text.charCodeAt(i) === 0x5c ? 2 : 1;
      if (i >= text.length) throw new SyntaxError("unterminated string");
    } else if (c === 0x7b || c === 0x5b) {
      if (++depth > maxDepth) throw new SyntaxError("JSON nested too deep");
      if (++containers > maxContainers) throw new SyntaxError("JSON holds more objects and arrays than its schema");
    } else if (c === 0x2c) {
      if (++separators > b.separators) throw new SyntaxError("JSON holds more members or entries than its schema");
    } else if (c === 0x7d || c === 0x5d) {
      if (--depth < 0) throw new SyntaxError("JSON closes more than it opens");
    }
  }
  const v: unknown = JSON.parse(text);
  if (badWireShape(text)) throw new SyntaxError("JSON names a member twice or holds a number that is not a plain non-negative integer");
  return v;
}
