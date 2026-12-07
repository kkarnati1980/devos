// M3.4 (docs/modules/M3.4.md, design notes "Presence is an own key, never a value" and "A number is read from its text,
// never from its value"): the one scan of JSON text that every reader of a verdict's text runs before it trusts
// `JSON.parse`. Internal: not exported from the package index. Used by the socket client (`readAnswer`) and by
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
