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
 * for `sk-`: after a lower-case letter (`risk-assessment`) it counts only with a digit or a capital within 41 characters.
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
  /[rs]k_(?:live|test|prod)_[A-Za-z0-9]{8}/,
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
  // The other GitLab tokens, a Hugging Face organisation, a Slack legacy workspace, more AWS ids, 1Password, Vault, HubSpot.
  /gl(?:rt|ft|dt|ptt|cbt|imt|agent|soat|oas|ffct)-[A-Za-z0-9_-]{16}/,
  /api_org_[A-Za-z]{20}/,
  /xoxo-[0-9]/,
  /(?:ABIA|ACCA)[0-9A-Z]{16}/,
  /A3-[A-Z0-9]{6}-/,
  /hv[sb]\.[A-Za-z0-9_-]{16}/,
  /pat-[a-z]{2}[0-9]-[0-9a-f]{8}/,
  /dckr_[po]at_[A-Za-z0-9_-]{16}/,
  /glsa_[A-Za-z0-9_]{16}/,
  /ya29\.[A-Za-z0-9_-]{16}/,
];

/**
 * A run of 20 or more letters and digits that holds both: no word looks like that and most generated keys do, so a
 * provider that no shape above names is caught too. A hash or a long id in the requirements is lost with it, which is fine.
 */
const RUN = /[A-Za-z0-9]{20,}/g;
/** The same where `_` and `-` are part of the key: 24 or more, with a digit, a capital and a small letter, so a long hyphenated name in one case is kept. */
const JOINED_RUN = /[A-Za-z0-9_-]{24,}/g;
/** Base64 of 20 or more, where `+` and `/` break the runs above: with a digit, a capital and a small letter, and a `+` in it or a `=` right after, so a path is kept. */
const BASE64_RUN = /[A-Za-z0-9+/]{20,}={0,2}/g;
const looksRandom = (t: string): boolean => (t.match(RUN) ?? []).some((run) => /[0-9]/.test(run) && /[A-Za-z]/.test(run))
  || (t.match(JOINED_RUN) ?? []).some((run) => /[0-9]/.test(run) && /[A-Z]/.test(run) && /[a-z]/.test(run))
  || (t.match(BASE64_RUN) ?? []).some((run) => /[+=]/.test(run) && /[0-9]/.test(run) && /[A-Z]/.test(run) && /[a-z]/.test(run));

/**
 * Between the words of one name (`api key`, `API‑key`, `api__key`, `api%20key`, `apiKey`): up to 4 characters that are no
 * letter, digit or line end. Said by what it is not, as `MARKS` is, because lists of characters kept missing one.
 */
const JOIN = "(?:%20|[^\\p{L}\\p{N}\\n]){0,4}?";
/** The keywords whose value is a secret (the tester's `KEYWORD_VALUE_SOURCES`, widened by pre-review). */
const KEYWORD = `(?:password|passwd|passphrase|passcode|pwd|secret|token|credentials?|(?:api|access|private)${JOIN}key|authorization)`;
/** `pass` in a name (`PGPASS`, `DB_PASS_2`), but not in the words bypass, compass, trespass and surpass. */
const PASS = "(?<!(?<!\\p{L})(?:by|com|tres|sur))pass[0-9_]{0,8}";
/**
 * `pass`, or a name that ends in `key` or `pw`, whatever stands before it (`ENCRYPTION_KEY`, `JWT signing key`, `AccountKey`,
 * `DB_PW`): said by its last word, because a list of the kinds of key kept missing one. Common words too, so they count
 * only where a rule below says so.
 */
const SHORT = `(?:${PASS}|(?:key|pw)[0-9_]{0,8}(?!\\p{L}))`;
/** What may stand between such a name and its separator: a joined suffix (`_PROD`, `-v2`, `.staging`) and one bracket (` (prod)`). Never a plain word, so prose keeps its text. */
const SUFFIX = "(?:[_.\\-‐-―−][\\p{L}\\p{N}_.\\-‐-―−]{0,40})?(?:[^\\S\\n]{0,2}[(\\[][^\\n()\\[\\]]{0,40}[)\\]])?";
/** What ends a name and begins its value: `:`, `=`, a full-width colon, `->`, `→`, `=` and `:` as a URL writes them, or the edge of a table cell (empty cells are passed over). */
const SEPARATOR = "(?:[:=：→]|->|%3D|%3A|\\|(?:[^\\S\\n]*\\|)*)";
/** Up to 40 characters of the same line that are no separator: `**Password**`, `DB_PASSWORD_2`, `The admin password (staging)`, `API key for <prod>`. */
const BRIDGE = "[^\\n:=：→|]{0,40}?";
/** Up to 6 closing marks after a word (quotes of any kind, brackets, emphasis, code): no letter, digit, blank, separator or `,.;?!`, which end a phrase. */
const MARKS = "[^\\p{L}\\p{N}\\s:=：→|,.;?!]{0,6}";
/** A name in code that holds a keyword or `pass`, up to 40 characters after it. */
const NAMED = `(?:${KEYWORD}|${SHORT})[^\\s:=：→|<>()"'\`“‘”’,]{0,40}`;
/** A value in code follows. A placeholder ends its name with a mark (`/reset/<token>/confirm`, `<token>, valid for 1 hour`), so not one of those. */
const CODE_VALUE = "(?=[^\\s<>,.;:?!/()\"'`\\]}])";
/**
 * Where a value starts: each match ends right before its first character, and the value runs to the end of its line.
 * Codex PR518-r2: every rule is searched on its own. In one expression a match of one rule used up the text in which
 * another began (`the token via --token V --region=R` matched from the first `token` to `R` and left V), so a rule could
 * hide a value. On its own, the first rule to start on a line wins, whatever the others match.
 */
/** The index in VALUE_STARTS of the first rule for code (an XML element, a call, a quoted list, any other code). */
const QUOTE_RULES = 3;
const VALUE_STARTS: readonly RegExp[] = [
  // A keyword and a separator. `authorization` is a keyword, so a header with any scheme counts. A value of any length and
  // characters counts, and may be on a later line (`API_KEY:`).
  new RegExp(`${KEYWORD}${BRIDGE}\\s*${SEPARATOR}\\s*(?=\\S)`, "giu"),
  // `pass`, `key`, `pw`, `Basic` and `Bearer` are common words, so they count only right before the separator.
  new RegExp(`(?:${SHORT}${SUFFIX}|basic|bearer)${MARKS}\\s*${SEPARATOR}\\s*(?=\\S)`, "giu"),
  // Credentials named in prose, with no separator: an HTTP `Basic` or `Bearer` scheme, `password`, `passwd`, `passphrase`,
  // `secret (access) key` and an `Authorization header`. Everything from the next token on counts, since a filler word can
  // stand before the secret (`The admin password is …`). On the same line only: `Reset password` at a line end takes nothing.
  new RegExp(`(?:basic|bearer|password|passwd|passphrase|secret(?:${JOIN}access)?${JOIN}key|authorization${JOIN}header)${MARKS}(?:[^\\S\\n]|%20)+(?=\\S)`, "giu"),
  // Design note "An element's text is its value" (Codex PR533-r2: `<clientSecret>!demo42<!-- c --></clientSecret>`): after
  // a tag's `>`, when a `</` follows on its line, the value starts at the first non-blank character, whatever it is, and
  // a `<` before the `</` (a comment, an entity, a nested tag) no longer hides it. A CDATA start is left to its own rule. Only the first mark was ever judged.
  // Code that names a value without a separator: the text of an XML element (`<password>V</password>`, `<token> V </token>`),
  // the first quoted argument of a call (`setPassword(user, "V")`), and the quoted item after a quoted name
  // (`"--token","V"`, `set("Authorization", "V")`).
  new RegExp(`${NAMED}>(?:\\s*<!\\[CDATA\\[|${CODE_VALUE}|[^\\S\\n]{0,200}(?!\\s|</|<!\\[CDATA\\[)(?=[^\\n]{0,200}</))`, "giu"),
  new RegExp(`${NAMED}\\([^\\n()"'\`“‘]{0,80}["'\`“‘”’]${CODE_VALUE}`, "giu"),
  new RegExp(`${NAMED}["'\`”’][^\\S\\n]{0,4},[^\\S\\n]{0,4}["'\`“‘”’]${CODE_VALUE}`, "giu"),
  // Any other code around a name (`<property name="password">V 1</property>`, `setPassword(getUser(), "V 1")`): the first
  // `>` before a `</`, or opening quote, within 80 characters whose text has a digit in its first 60. A digit, because prose
  // quotes words too (`the token uses "JWT"`). `<token>V1` needs no `</`. Codex PR527-r3, design note "A quote is judged by
  // what follows its marks": a value may open with any mark (`"#a1"`, `"! x2"`) and also with up to 6 of `,.;:`
  // (`".demo42"`); those four close the quote when a blank, another quote or the line end follows them (`"--token","V"`,
  // `"token", 1`, `"token".`), and `)` and `>` always, since they close code (`"name">V1</x>` is taken by the `>` above).
  new RegExp(`(?:${KEYWORD}|${PASS})[^\\n]{0,80}?(?:>[^\\S\\n]{0,200}(?!\\s|</|<!\\[CDATA\\[)(?=[^\\n]{0,60}[0-9][^\\n]{0,200}</)|["'\`“‘”’«„](?=[,.;:]{0,6}(?:[0-9]|[^\\s,.;:)>"'\`“‘”’«»„][^\\n"'\`”’»]{0,60}[0-9])))`, "giu"),
  new RegExp(`(?:${KEYWORD}|${PASS})[^\\n]{0,80}?[>"'\`“‘”’«„][^\\S\\n]{0,4}${CODE_VALUE}(?=[^\\s<>"'\`”’»]{0,60}[0-9])`, "giu"),
  // Pre-review: an XML value in CDATA (`<password><![CDATA[V1]]></password>`, `<property name="password"><value><![CDATA[V1]]>`)
  // opens with a `<`, which the rules above take for a tag: it starts after the `<![CDATA[`.
  new RegExp(`(?:${KEYWORD}|${PASS})[^\\n]{0,80}?>\\s*<!\\[CDATA\\[(?=[^\\n]{0,60}[0-9])`, "giu"),
  // The other keywords are common words in requirements (`the session token is refreshed`), so in prose they count only
  // where `is`, `was`, `are` or `were` follows and the word after it has a digit (`The API key (prod) is abc123`).
  new RegExp(`(?:${KEYWORD}|${SHORT})${BRIDGE}[^\\S\\n](?:is|was|are|were)[^\\S\\n]+(?=\\S{0,200}[0-9])`, "giu"),
];
/**
 * Design note "Every quote may open a value" (Codex PR527-r1 to r4, all one class): the regex rules judge a quote by the
 * mark after it, and each fix listed one more mark (`.demo42`, then `)demo42`). Pairing a line's quotes from its start
 * fails too: one stray quote earlier on the line (`a 5" screen`, an escaped `\"`) flips every pair after it. So here no
 * quote is taken for a closer: every quote within 80 characters after a keyword or `pass` on its line is tried as an
 * opener, and the text up to the next quote of its kind is a value, from its first character whatever that is, when it
 * holds a digit in its first 60 characters. A quote with no such closer on its line opens nothing. No quote is skipped,
 * also not a `'` right after a letter or digit (Codex PR532-r1: `r')demo42'`, a Python raw string), nor its typed form `’`
 * or `”`, which Word puts after a letter (pre-review: `r’demo42’`), so prose that quotes
 * one word keeps its text (`the token uses "JWT", valid for 15 minutes`), and prose that quotes two phrases, or holds two
 * apostrophes, with a digit between them after a keyword loses that stretch in the repo copy only. The next closer of each
 * kind is remembered, so a line is read once: linear.
 * Design note "From the first quote" (Codex PR532-r2), replaced by "From the name" (DEADLOCKS after Codex PR532-r4:
 * `PASSWORD'example''7'` kept `example'`, because a quote right after the name was never the first): a quote inside a
 * value, escaped or not, must never decide where the value starts, and no rule over quotes can tell one inside a string
 * from one that opens it (`"exa\"7"` reads as `"exa"7"`). So the start is fixed before any quote is judged: right after
 * the name that the line's first quote follows when that quote is within 80 characters of it, else right after that quote.
 * Every later quote of the line is still tried (also past the 80 characters) but only decides whether there is a value.
 * A value runs to the end of its line, so this only over-redacts: a call or quoted list loses the line from the name on,
 * and prose with a keyword, a quoted word and later a quoted digit loses the rest of its line, in the repo copy only.
 */
const CLOSER: Readonly<Record<string, string>> = { '"': '"', "'": "'", "`": "`", "“": "”", "‘": "’", "”": "”", "’": "’", "«": "»", "„": "“”" };
const NAME_AT = new RegExp(`${KEYWORD}|${PASS}`, "giu");
function quotedValueStarts(text: string, anchors?: Map<number, number>): number[] {
  const out: number[] = [];
  let lineStart = 0;
  for (const line of text.split("\n")) {
    const names: number[] = [];
    for (const m of line.matchAll(NAME_AT)) names.push(m.index + m[0].length);
    if (names.length > 0) {
      let n = 0; // the last name that ends at or before the quote looked at
      // Design note "From the name" (DEADLOCKS, Codex PR532-r4): where the value starts is set once per line, by the first
      // quote after a name, before any quote is judged: right after that name when the quote is within 80 characters of it
      // (also a quote right after the name: `PASSWORD'example''7'`, `"--token","V"`), else right after that quote. No later
      // quote, and no name inside the value (`"pass\"2"`), can move it.
      let anchor = -1;
      const nextClose = new Map<string, number>(); // per kind: the first closer after the last quote of that kind tried (-1: none left)
      for (let i = 0; i < line.length; i++) {
        const c = line[i] as string;
        const close = CLOSER[c];
        if (close === undefined) continue;
        while (n + 1 < names.length && (names[n + 1] as number) <= i) n++;
        const after = names[n] as number;
        if (after > i) continue;
        if (anchor === -1) {
          anchor = i - after < 80 ? after : i + 1;
          anchors?.set(lineStart, lineStart + anchor);
        }
        let j = nextClose.get(c);
        if (j === -1) continue;
        if (j === undefined || j <= i) {
          j = i + 1;
          while (j < line.length && !close.includes(line[j] as string)) j++;
          if (j >= line.length) j = -1;
          nextClose.set(c, j);
          if (j === -1) continue;
        }
        if (/[0-9]/.test(line.slice(i + 1, Math.min(j, i + 61)))) {
          out.push(lineStart + anchor);
          break; // the earliest start on a line decides, and this one cannot move
        }
      }
    }
    lineStart += line.length + 1;
  }
  return out;
}
/**
 * A flag, decided on its whole token (Codex PR518-r3: a list of the characters a name may hold missed `--api.key`): a `--`
 * anywhere in it, or a dash, as typed or as a word processor writes it, that opens it. Its value is the next token when
 * whatever follows the dash holds a keyword or `pass` (`--client-secret`, `--api.key`, `-token`, `--vault:token[0]`).
 */
const FLAG = /--|^[^\p{L}\p{N}‐-―−-]{0,6}[-‐-―−]/u;
/**
 * Codex PR527-r1: `SHORT` asks that no letter follow `key` or `pw` (prose keeps `keyboard`), so `--keyValue V` kept V. Rule 23
 * counts `key` or `pw` anywhere behind a flag's dash, so the flag name has no such guard: a flag is code, and over-detection
 * there (`--keyboard x`) only redacts the repo copy.
 */
const FLAG_NAME = new RegExp(`${KEYWORD}|${PASS}|key|pw`, "iu");
const FLAG_SEPARATOR = /[:=：]|%3D|%3A/i;
/**
 * Where the value of the flag in token `read` starts: right after the first separator behind its keyword when it holds the
 * value itself (`--token=abc`, `--pass-env:prod`; Codex PR518-r4: the next word is then not its value), `"next"` when the
 * next word is the value, or null when the token is no such flag. Three plain searches, so it is linear.
 */
function flagValue(read: string): number | "next" | null {
  const dash = FLAG.exec(read);
  if (dash === null) return null;
  const name = FLAG_NAME.exec(read.slice(dash.index));
  if (name === null) return null;
  const from = dash.index + name.index + name[0].length;
  const sep = FLAG_SEPARATOR.exec(read.slice(from));
  const at = sep === null ? read.length : from + sep.index + sep[0].length;
  return at < read.length ? at : "next";
}
/** What opens a Markdown list item, a heading (`##` or deeper; one `#` is a comment) or the analyst's `Priority:` line: a text of its own, so a line above that showed no value (`Password: ****`) does not take it. */
const ITEM = /^(?:[-*+]|[0-9]{1,9}[.)]|#{2,6}|Priority:)$/;
/** The lines of those that only the analyst writes: a value never starts there, also not right below a bare separator (`- Ask for an API key:`, then the next requirement's heading). */
const OWN_LINE = /^(?:#{2,6}|Priority:)$/;
/** A letter or digit of any script. */
const WORD = /[\p{L}\p{N}]/u;
/**
 * What the rest of a line, read token by token from a value start, has shown so far: `none`, a `value`, or an `opener`,
 * after which nothing on the line is the value: a code fence and whatever names its language, or a comment after a line
 * that had no value yet (`password: | # prod`). YAML's `|2` and `>-`, and a scheme with nothing after it, are no value.
 */
type Seen = "none" | "value" | "opener";
const FENCE = /^(?:`{3,}|~{3,})/;
const NO_VALUE = /^(?:[|>][0-9+-]{0,2}|basic|bearer)$/i;
const see = (t: string, before: Seen, first: boolean): Seen => {
  if (before !== "none") return before;
  if (FENCE.test(t) || (first ? t === "#" : t.startsWith("#"))) return "opener";
  return WORD.test(t) && !NO_VALUE.test(t) ? "value" : "none";
};
/** The analyst's own line in every requirements file (`renderRequirementsMd`): its hash names the spec and is no secret. */
const SPEC_HASH = /^Generated by the DevOS Analyst from spec version [0-9]{1,9} \(SHA-256 (?=`[0-9a-f]{64}`\) on [0-9]{4}-[0-9]{2}-[0-9]{2}\. )/m;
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
 * token alone as the user, a raw `/` or `#` in the password), its slashes escaped as JSON may (`:\/\/`) or not. Over-detects (`https://x/@scope/pkg`), which is harmless.
 */
const urlWithUserinfo = (token: string): boolean => { const t = token.replaceAll("\\/", "/"); const i = t.indexOf("://"); return i !== -1 && t.indexOf("@", i + 3) !== -1; };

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
  // rules are taken in order, so each token is dropped at most once. While a line has shown no value (`Seen`), the line
  // after it goes too.
  // Pre-review of "From the name": a regex rule that starts a value at a quote or a `>` (the code rules, QUOTE_RULES on) must
  // not start it later than the line's anchor either, or a quote inside the value with no closer of its kind
  // (`setPassword(getUser(), "exa\"7`) would decide it again.
  const anchors = new Map<number, number>();
  const quoted = quotedValueStarts(readText, anchors);
  // The line start of a match by binary search over the newlines (pre-review r2: scanning back per match was quadratic).
  const newlines: number[] = [];
  for (let i = readText.indexOf("\n"); i !== -1; i = readText.indexOf("\n", i + 1)) newlines.push(i);
  const toAnchor = (v: number): number => {
    let lo = 0;
    let hi = newlines.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if ((newlines[mid] as number) < v) lo = mid + 1;
      else hi = mid;
    }
    const a = anchors.get(lo === 0 ? 0 : (newlines[lo - 1] as number) + 1);
    return a !== undefined && a < v ? a : v;
  };
  const valueStarts = [...VALUE_STARTS.flatMap((re, r) => [...readText.matchAll(re)].map((m) => (r >= QUOTE_RULES && r < QUOTE_RULES + 6 ? toAnchor(m.index + m[0].length) : m.index + m[0].length)))]
    .concat(quoted)
    .concat(reads.flatMap(({ read }, k) => {
      if (k % 2 === 1) return [];
      const v = flagValue(read);
      if (typeof v === "number") return [(starts[k] as number) + v];
      const onLine = k + 2 < reads.length && (parts[k + 2] as string).length > 0 && !(parts[k + 1] as string).includes("\n");
      return v === "next" && onLine ? [starts[k + 2] as number] : [];
    })).filter((v) => {
      const k = tokenAt(v);
      return !(v === starts[k] && k > 0 && (parts[k - 1] as string).includes("\n") && OWN_LINE.test(parts[k] as string));
    }).sort((a, b) => a - b);
  let doneTo = -1;
  let next = 0; // the first value start not yet passed
  /**
   * What the line has shown once token `j`, from read index `from` on, is passed. Every value start on the line asks for its
   * own value: after a later one (`Token: run deploy --token \\`), only what follows it counts, but never after an `opener`. `first`: a `#…` there may be the
   * value itself (`--token #abc`); at the start of a line below, it is a comment.
   */
  const pass = (j: number, from: number, before: Seen, first = true): Seen => {
    const { read } = reads[j] as { read: string };
    const end = (starts[j] as number) + read.length;
    let last = -1;
    while (next < valueStarts.length && (valueStarts[next] as number) < end) last = valueStarts[next++] as number;
    return last === -1 || before === "opener" ? see(read, before, false) : see(read.slice(Math.max(from, last - (starts[j] as number))), "none", first);
  };
  for (const v of valueStarts) {
    const k = tokenAt(v);
    if (k <= doneTo || k >= pemFrom) continue;
    const r = reads[k] as { read: string; at: number[] };
    const from = v - (starts[k] as number);
    cutAt(k, r.at[from] as number);
    let seen = pass(k, from, "none");
    let opens = false; // token `j` is the first of a line that this value runs over
    let j = k + 1;
    for (; j < pemFrom; j++) {
      if (j % 2 === 1) {
        if (!(parts[j] as string).includes("\n")) { drop.add(j); continue; }
        if (seen === "value" || j + 1 >= pemFrom || (parts[j + 1] as string).length === 0 || ITEM.test(parts[j + 1] as string)) break;
        cutAt(j + 1, 0);
        seen = "none";
        opens = true;
      } else if (!cut.has(j)) drop.add(j);
      if (j % 2 === 0) { seen = pass(j, 0, seen, !opens); opens = false; }
    }
    doneTo = j - 1;
  }
  const own = SPEC_HASH.exec(readText);
  const specHash = own === null ? -1 : tokenAt(own.index + own[0].length);
  for (let k = 0; k < pemFrom; k += 2) {
    const stored = parts[k] as string;
    if (stored.length === 0) continue;
    const read = (reads[k] as { read: string }).read;
    if (VALUE_SHAPES.some((re) => re.test(stored) || re.test(read)) || urlWithUserinfo(read) || (k !== specHash && looksRandom(read))) cutAt(k, 0);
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
