// S5-c2-c2-b (docs/modules/S5.md, rule 23, design note "Redact, don't refuse"): the copy of KK's approved requirements that
// goes into the project's repo. Every secret-like value is replaced by `[redacted by DevOS]`; the stored text keeps the
// original. The rules over-detect on purpose: a requirement such as `Password: minimum 12 characters` loses only its value
// in the repo copy, which is harmless, while a narrow rule that misses one shape would push a secret into git history.
//
// Every rule is linear in the text: the value shapes have no open-ended repeat and run per token, the keyword and scheme
// rules start at a literal and consume each blank run once, and the URL and PEM checks are plain scans.

export const REDACTED_MARK = "[redacted by DevOS]";
/**
 * The longest text the standard selection reads (`MAX_REQUIREMENTS_TEXT` of @devos/selector and of the API's store, which
 * refuses a longer one before KK approves it). Codex PR518-r2: a mark is longer than a short value, so a copy that would
 * pass this limit is made with `SHORT_MARK` instead. That is one character, and every value has at least one, so such a
 * copy is never longer than the text KK approved.
 */
export const MAX_COPY = 200_000;
export const SHORT_MARK = "█";

/**
 * Value shapes, tested on each whitespace-separated token, as stored and as read. A token that matches any of them is
 * replaced whole. Each is in its shortest detecting form (a fixed count, no `+` or `{n,}`), so a long token is scanned
 * once per shape. The provider prefixes of M1.6's notices, the tester's `SECRET_SOURCES` (packages/tester/src/secrets.ts)
 * and gitleaks' default rules. No shape asks for a word start (Codex PR518-r2: `key%3Dsk-…` has a letter before it), but
 * for `sk-`: after a lower-case letter (`risk-assessment`) it counts only with a digit or a capital in what follows.
 */
const VALUE_SHAPES: readonly RegExp[] = [
  /(?:(?<![a-z])|(?<=%[0-9A-Fa-f]{2}))sk-[A-Za-z0-9_*.-]/,
  /sk-[a-z_*.-]{0,40}[A-Z0-9]/,
  /sk-ant-[A-Za-z0-9_-]{8}/,
  /gh[pousr]_[A-Za-z0-9]{20}/,
  /github_pat_[A-Za-z0-9_]{20}/,
  /lin_api_[A-Za-z0-9]{16}/,
  /(?:AKIA|ASIA)[0-9A-Z]{16}/,
  /eyJ[A-Za-z0-9_-]{8}/,
  /[rs]k_(?:live|test)_[A-Za-z0-9]{8}/,
  /xox[abeprs]-[A-Za-z0-9-]{8}/,
  /hooks\.slack\.com\/services\/T/,
  /AIza[0-9A-Za-z_-]{30}/,
  /glpat-[A-Za-z0-9_-]{16}/,
  /npm_[A-Za-z0-9]{30}/,
  /SK[0-9a-f]{32}/,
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

/**
 * A run of 20 or more letters and digits that holds both: no word looks like that and most generated keys do, so a
 * provider that no shape above names is caught too. A hash or a long id in the requirements is lost with it, which is fine.
 */
const RUN = /[A-Za-z0-9]{20,}/g;
const looksRandom = (t: string): boolean => (t.match(RUN) ?? []).some((run) => /[0-9]/.test(run) && /[A-Za-z]/.test(run));

/** The keywords whose value is a secret (the tester's `KEYWORD_VALUE_SOURCES`, widened by pre-review). */
const KEYWORD = "(?:password|passwd|passphrase|passcode|pwd|secret|token|credentials?|(?:api|access|private)[ _.-]?key|authorization)";
/** `:`, `=`, a full-width colon, `->`, `→`, or `=` and `:` as a URL writes them. */
const SEPARATOR = "(?:[:=：→]|->|%3D|%3A)";
/**
 * Where a value starts: each match ends right before its first character, and the value runs to the end of its line.
 * Codex PR518-r2: every rule is searched on its own. In one expression a match of one rule used up the text in which
 * another began (`the token via --token V --region=R` matched from the first `token` to `R` and left V), so a rule could
 * hide a value. On its own, the first rule to start on a line wins, whatever the others match.
 */
const VALUE_STARTS: readonly RegExp[] = [
  // A keyword, then up to 40 characters of the same line that are no separator (`**Password**`, `DB_PASSWORD_2`, `Secret
  // key`, `The admin password (staging)`, `API key for <prod>`), then a separator. `authorization` is a keyword, so a header
  // with any scheme counts. A value of any length and characters counts, and may be on a later line (`API_KEY:`).
  new RegExp(`${KEYWORD}[^\\n:=：→]{0,40}?\\s*${SEPARATOR}\\s*(?=\\S)`, "gi"),
  // `DB_PASS=…`, `pass: …`, not `bypass:`.
  new RegExp(`(?<![a-z])pass["'\`*]{0,3}\\s*${SEPARATOR}\\s*(?=\\S)`, "gi"),
  // A `--` flag and blanks, the keyword anywhere in its name (`--client-secret`, `--github-token`).
  new RegExp(`--[A-Za-z0-9_-]{0,24}?(?:${KEYWORD}|pass)[A-Za-z_-]{0,24}["']?\\s+(?=\\S)`, "gi"),
  // The next cell of a table row that names a keyword at the end of a cell.
  new RegExp(`${KEYWORD}s?["'\`*_)]{0,4}[^\\S\\n]*\\|[^\\S\\n]*(?=[^\\s|])`, "gi"),
  // Credentials named in prose, with no separator: an HTTP `Basic` or `Bearer` scheme, `password`, `passwd`, `passphrase`,
  // `secret (access) key` and an `Authorization header`. Everything from the next token on counts, since a filler word can
  // stand before the secret (`The admin password is …`). On the same line only: `Reset password` at a line end takes nothing.
  /(?:basic|bearer|password|passwd|passphrase|secret(?:[ _-]access)?[ _-]key|authorization["'`]?\s+header["'`]?)(?:[^\S\n]|%20)+(?=\S)/gi,
  // The other keywords are common words in requirements (`the session token is refreshed`), so in prose they count only
  // where `is` and a value with a digit follow (`The API key is abc123`).
  new RegExp(`${KEYWORD}s?["'\`*]{0,3}[^\\S\\n]+(?:is|was|are|were)[^\\S\\n]+(?=\\S{0,200}[0-9])`, "gi"),
];
/** A letter or digit of any script. */
const WORD = /[\p{L}\p{N}]/u;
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
  // Keyword, header and prose values: from the value's first character to the end of its line. The value starts of all
  // rules are taken in order, so each token is dropped at most once. A line with no letter or digit in it holds no value
  // yet (a code fence, YAML's `|`, a shell's `\\`, a table's `---`), so the line after it goes too.
  const valueStarts = VALUE_STARTS.flatMap((re) => [...readText.matchAll(re)]).map((m) => m.index + m[0].length).sort((a, b) => a - b);
  let doneTo = -1;
  for (const v of valueStarts) {
    const k = tokenAt(v);
    if (k <= doneTo || k >= pemFrom) continue;
    const r = reads[k] as { read: string; at: number[] };
    const from = v - (starts[k] as number);
    cutAt(k, r.at[from] as number);
    let some = WORD.test(r.read.slice(from));
    let j = k + 1;
    for (; j < pemFrom; j++) {
      if (j % 2 === 1) {
        if (!(parts[j] as string).includes("\n")) { drop.add(j); continue; }
        if (some || j + 1 >= pemFrom || (parts[j + 1] as string).length === 0) break;
        cutAt(j + 1, 0);
      } else if (!cut.has(j)) drop.add(j);
      if (j % 2 === 0) some ||= WORD.test((reads[j] as { read: string }).read);
    }
    doneTo = j - 1;
  }
  for (let k = 0; k < pemFrom; k += 2) {
    const stored = parts[k] as string;
    if (stored.length === 0) continue;
    const read = (reads[k] as { read: string }).read;
    if (VALUE_SHAPES.some((re) => re.test(stored) || re.test(read)) || urlWithUserinfo(read) || looksRandom(read)) cutAt(k, 0);
  }
  const marked = write(REDACTED_MARK);
  return marked.text.length > MAX_COPY ? write(SHORT_MARK) : marked;

  function write(mark: string): { text: string; lines: number[] } {
    let out = "";
    let line = 1;
    const lines = new Set<number>();
    for (let k = 0; k < parts.length; k++) {
      const p = parts[k] as string;
      if (k === pemFrom) {
        out += mark + (text.endsWith("\n") ? "\n" : "");
        const rest = parts.slice(k).join("");
        const last = line + countNewlines(rest) - (rest.endsWith("\n") ? 1 : 0);
        for (let l = line; l <= last; l++) lines.add(l);
        break;
      }
      const c = cut.get(k);
      if (drop.has(k)) lines.add(line);
      else if (c !== undefined) { out += p.slice(0, c) + mark; lines.add(line); }
      else out += p;
      line += countNewlines(p);
    }
    return { text: out, lines: [...lines].sort((a, b) => a - b) };
  }
}

function countNewlines(s: string): number {
  let n = 0;
  for (let i = s.indexOf("\n"); i !== -1; i = s.indexOf("\n", i + 1)) n++;
  return n;
}
