// S5-c2-c2-b (docs/modules/S5.md, rule 23, design note "Redact, don't refuse"): the copy of KK's approved requirements that
// goes into the project's repo. Every secret-like value is replaced by `[redacted by DevOS]`; the stored text keeps the
// original. The rules over-detect on purpose: a requirement such as `Password: minimum 12 characters` loses only its value
// in the repo copy, which is harmless, while a narrow rule that misses one shape would push a secret into git history.
//
// Every rule is linear in the text: the value shapes have no open-ended repeat and run per token, the keyword and scheme
// rules start at a literal and consume each blank run once, and the URL and PEM checks are plain scans.

export const REDACTED_MARK = "[redacted by DevOS]";

/**
 * Value shapes, tested on each whitespace-separated token, as stored and as read. A token that matches any of them is
 * replaced whole. Each is in its shortest detecting form (a fixed count, no `+` or `{n,}`), so a long token is scanned
 * once per shape. The provider prefixes of M1.6's notices, the tester's `SECRET_SOURCES` (packages/tester/src/secrets.ts)
 * and gitleaks' default rules; `sk-` counts at a word start whatever follows (`risk-assessment` is not a word start).
 */
const VALUE_SHAPES: readonly RegExp[] = [
  /(?<![A-Za-z0-9])sk-[A-Za-z0-9_*.-]/,
  /sk-ant-[A-Za-z0-9_-]{8}/,
  /gh[pousr]_[A-Za-z0-9]{20}/,
  /github_pat_[A-Za-z0-9_]{20}/,
  /lin_api_[A-Za-z0-9]{16}/,
  /(?:AKIA|ASIA)[0-9A-Z]{16}/,
  /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{8}/,
  /[rs]k_(?:live|test)_[A-Za-z0-9]{8}/,
  /xox[abeprs]-[A-Za-z0-9-]{8}/,
  /hooks\.slack\.com\/services\/T/,
  /AIza[0-9A-Za-z_-]{30}/,
  /glpat-[A-Za-z0-9_-]{16}/,
  /npm_[A-Za-z0-9]{30}/,
  /(?<![A-Za-z0-9])SK[0-9a-f]{32}/,
  // Opus pre-review round 5: more of gitleaks' default prefixes (Hugging Face, Shopify, PyPI, DigitalOcean, age, Slack app,
  // Stripe webhook, SendGrid).
  /hf_[A-Za-z0-9]{30}/,
  /shp(?:at|ca|pa|ss)_[a-fA-F0-9]{32}/,
  /pypi-AgE[A-Za-z0-9_-]{16}/,
  /do[opr]_v1_[a-f0-9]{64}/,
  /AGE-SECRET-KEY-1/,
  /xapp-[0-9]-/,
  /whsec_[A-Za-z0-9+/]{16}/,
  /SG\.[A-Za-z0-9_-]{16}/,
];

/** The keywords whose value is a secret (the tester's `KEYWORD_VALUE_SOURCES`, widened by pre-review). */
const KEYWORD = "(?:password|passwd|passphrase|pwd|secret|token|credentials?|api[ _-]?key|private[ _-]?key|authorization)";
/**
 * Rules whose value runs to the end of its line: a keyword, then up to 40 characters of the same line that are not a
 * separator (`**Password**`, `DB_PASSWORD_2`, `Secret key`, `The admin password (staging)`, `Password is`), then `:`,
 * `=`, a full-width colon, `->`, `→` or `%3D`; a `--` flag and blanks, the keyword anywhere in
 * the flag's name (`--client-secret`, `--github-token`; Opus pre-review round 4). `authorization` is a keyword too, so a header with
 * any scheme (`Token …` included) counts, also in prose (`Authorization header: Token …`). A value of any length and any characters counts, and may be on a later line (`API_KEY:` then the
 * value); then that line is redacted. Pre-review: the narrow bridge of the tester (name characters only) let emphasis,
 * a digit in the name and a second word through, so the bridge is any 40 characters but a separator or a line end. A lone `>` or `<` is bridged (`API key for <prod>:`, Opus pre-review round 3); `->` is still
 * found as the separator, as the bridge is lazy.
 */
const LINE_VALUE = new RegExp(
  [
    `${KEYWORD}[^\\n:=：→]{0,40}?\\s*(?:[:=：→]|->|%3D)\\s*(?=\\S)`,
    `--[A-Za-z0-9_-]{0,24}?${KEYWORD}[A-Za-z_-]{0,24}["']?\\s+(?=\\S)`,
  ].map((s) => `(?:${s})`).join("|"),
  "gi",
);
/**
 * Credentials named in prose, with no separator: an HTTP `Basic` or `Bearer` scheme in any case (`Use bearer token abc…`),
 * and `password`, `passwd`, `passphrase` or `secret (access) key` (`The admin password is Hunter2024!`, a table row
 * `| Admin password | … |`), and an `Authorization header` named in prose (``set the `Authorization` header to `Token …` ``). As for a keyword value, everything from the next token to the end of the line is redacted
 * (pre-review round 2: only the next token let a filler word stand in for the secret). A bare "token" in prose is left
 * alone: it is too common in requirements, and a token value is caught by its shape, a separator or a scheme. The value
 * must be on the same line (pre-review round 5: `Reset password` at a line end took the next acceptance criterion).
 */
const NEXT_TOKEN_VALUE = /(?<![A-Za-z0-9])(?:basic|bearer|password|passwd|passphrase|secret(?:[ _-]access)?[ _-]key|authorization["'`]?\s+header["'`]?)[^\S\n]+(?=\S)/gi;
/** A private-key BEGIN line (PEM, OpenSSH, PGP's `… PRIVATE KEY BLOCK-----`): from the token holding it, the rest of the text is redacted (no END line is trusted, as in M3.3). */
const PEM_BEGIN = /-----BEGIN [A-Z ]{0,40}PRIVATE KEY/i;

/**
 * The text as a reader sees it, with a map from each read index to its stored index. The analyst stores inert Markdown
 * (Codex PR514-r2): a backslash before ASCII punctuation is dropped (CommonMark) and `&lt;`, `&gt;`, `&amp;` are
 * entities, so `ghp_…` is stored as `ghp\_…`. Neither ever touches a blank, so it is read token by token.
 */
function readToken(stored: string): { read: string; at: number[] } {
  let read = "";
  const at: number[] = [];
  for (let j = 0; j < stored.length; ) {
    const c = stored[j] as string;
    if (c === "\\" && j + 1 < stored.length && /[!-/:-@[-`{-~]/.test(stored[j + 1] as string)) { read += stored[j + 1]; at.push(j); j += 2; continue; }
    if (c === "&") {
      const ent = stored.startsWith("&lt;", j) ? "<" : stored.startsWith("&gt;", j) ? ">" : stored.startsWith("&amp;", j) ? "&" : null;
      if (ent !== null) { read += ent; at.push(j); j += ent === "&" ? 5 : 4; continue; }
    }
    read += c; at.push(j); j += 1;
  }
  return { read, at };
}

/**
 * A token whose read form may hold URL userinfo: an `@` anywhere after a `://` (`scheme://user:pw@host`, an empty user, a
 * token alone as the user, a raw `/` or `#` in the password). Over-detects (`https://x/@scope/pkg`), which is harmless.
 */
const urlWithUserinfo = (t: string): boolean => { const i = t.indexOf("://"); return i !== -1 && t.indexOf("@", i + 3) !== -1; };

/**
 * The approved text with every secret-like value redacted, and the 1-based lines that changed. A text that has none comes
 * back byte for byte. Deterministic, so a repeated run makes the same blob.
 */
export function redactRequirements(text: string): { text: string; lines: number[] } {
  const parts = text.split(/(\s+)/); // odd indices are blanks, kept unless a value runs over them
  const reads = parts.map((p, i) => (i % 2 === 1 ? { read: p, at: [...p].map((_, k) => k) } : readToken(p)));
  const starts: number[] = [];
  let len = 0;
  for (const r of reads) { starts.push(len); len += r.read.length; }
  const readText = reads.map((r) => r.read).join("");
  const tokenAt = (pos: number): number => {
    let lo = 0, hi = starts.length - 1;
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if ((starts[mid] as number) <= pos) lo = mid; else hi = mid - 1; }
    return lo;
  };
  // cut[k]: the token keeps its stored text before this index, then the mark; drop[k]: the token (blank or not) is removed.
  const cut = new Map<number, number>();
  const drop = new Set<number>();
  const cutAt = (k: number, storedIndex: number): void => { const c = cut.get(k); if (c === undefined || storedIndex < c) cut.set(k, storedIndex); };
  // A PEM BEGIN line ends the repo copy.
  const pem = PEM_BEGIN.exec(readText);
  const pemFrom = pem === null ? parts.length : tokenAt(pem.index);
  // Keyword, header and prose values: from the value's first character to the end of its line. Both rules' value starts
  // are taken in order, so each token is dropped at most once.
  const valueStarts = [...readText.matchAll(LINE_VALUE), ...readText.matchAll(NEXT_TOKEN_VALUE)].map((m) => m.index + m[0].length).sort((a, b) => a - b);
  let doneTo = -1;
  for (const v of valueStarts) {
    const k = tokenAt(v);
    if (k <= doneTo || k >= pemFrom) continue;
    const r = reads[k] as { read: string; at: number[] };
    cutAt(k, r.at[v - (starts[k] as number)] as number);
    let j = k + 1;
    while (j < parts.length && !(j % 2 === 1 && (parts[j] as string).includes("\n"))) { drop.add(j); j++; }
    doneTo = j - 1;
  }
  for (let k = 0; k < pemFrom; k += 2) {
    const stored = parts[k] as string;
    if (stored.length === 0) continue;
    const read = (reads[k] as { read: string }).read;
    if (VALUE_SHAPES.some((re) => re.test(stored) || re.test(read)) || urlWithUserinfo(read)) cutAt(k, 0);
  }
  let out = "";
  let line = 1;
  const lines = new Set<number>();
  for (let k = 0; k < parts.length; k++) {
    const p = parts[k] as string;
    if (k === pemFrom) {
      out += REDACTED_MARK + (text.endsWith("\n") ? "\n" : "");
      const rest = parts.slice(k).join("");
      const last = line + countNewlines(rest) - (rest.endsWith("\n") ? 1 : 0);
      for (let l = line; l <= last; l++) lines.add(l);
      break;
    }
    const c = cut.get(k);
    if (drop.has(k)) lines.add(line);
    else if (c !== undefined) { out += p.slice(0, c) + REDACTED_MARK; lines.add(line); }
    else out += p;
    line += countNewlines(p);
  }
  return { text: out, lines: [...lines].sort((a, b) => a - b) };
}

function countNewlines(s: string): number {
  let n = 0;
  for (let i = s.indexOf("\n"); i !== -1; i = s.indexOf("\n", i + 1)) n++;
  return n;
}
