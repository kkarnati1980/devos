// S5-c2-c2-b (docs/modules/S5.md, rule 23, design note "Redact, don't refuse"): the copy of KK's approved requirements that
// goes into the project's repo. Every secret-like value is replaced by `[redacted by DevOS]`; the stored text keeps the
// original. The rules over-detect on purpose: a requirement such as `Password: minimum 12 characters` loses only its value
// in the repo copy, which is harmless, while a narrow rule that misses one shape would push a secret into git history.
//
// Every rule is linear in the text: the value shapes have no open-ended repeat and run per token, the keyword and scheme
// rules start at a literal and consume each blank run once, and the URL and PEM checks are plain scans.

import MarkdownIt from "markdown-it";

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
/**
 * Where a value starts: each match ends right before its first character, and the value runs to the end of its line.
 * Codex PR518-r2: every rule is searched on its own. In one expression a match of one rule used up the text in which
 * another began (`the token via --token V --region=R` matched from the first `token` to `R` and left V), so a rule could
 * hide a value. On its own, the first rule to start on a line wins, whatever the others match.
 */
const VALUE_STARTS: readonly RegExp[] = [
  // A keyword and a separator. `authorization` is a keyword, so a header with any scheme counts. A value of any length and
  // characters counts, and may be on a later line (`API_KEY:`).
  new RegExp(`${KEYWORD}${BRIDGE}\\s*${SEPARATOR}\\s*(?=\\S)`, "giu"),
  // `pass`, `key`, `pw`, `Basic` and `Bearer` are common words, so they count only right before the separator.
  new RegExp(`(?:${SHORT}${SUFFIX}|basic|bearer)${MARKS}\\s*${SEPARATOR}\\s*(?=\\S)`, "giu"),
  // Credentials named in prose, with no separator: an HTTP `Basic` or `Bearer` scheme, `password`, `passwd`, `passphrase`,
  // `secret (access) key` and an `Authorization header`. Everything from the next token on counts, since a filler word can
  // stand before the secret (`The admin password is …`, or its `'s`: pre-review of "A code line goes whole"). On the same line only: `Reset password` at a line end takes nothing.
  new RegExp(`(?:basic|bearer|password|passwd|passphrase|secret(?:${JOIN}access)?${JOIN}key|authorization${JOIN}header)${MARKS}(?:['’]s)?(?:[^\\S\\n]|%20)+(?=\\S)`, "giu"),
  // The code forms (an XML element, a call, a quoted list, CDATA, any other code) are no rule here: design note "A code
  // line goes whole" (DEADLOCKS after Codex PR533-r3), in `codeLines` below.
  // The other keywords are common words in requirements (`the session token is refreshed`), so in prose they count only
  // where `is`, `was`, `are`, `were` or the contraction `'s` follows and the word after it has a digit (`The API key (prod)
  // is abc123`, `The token's abc123`).
  new RegExp(`(?:${KEYWORD}|${SHORT})${BRIDGE}(?:[^\\S\\n](?:is|was|are|were)|['’]s)[^\\S\\n]+(?=\\S{0,200}[0-9])`, "giu"),
];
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
/**
 * Pre-review of d62b2083: a comment is not only `#`. `// staging`, `-- prod` (SQL), `; prod` (INI) and `/* prod *\/` after
 * a keyword that has shown no value yet are comments too, so the line below goes as with `#`. On the keyword's own line
 * a bare opener counts (a value may itself start with `#`, `-` or `;`), and a word glued to `//` or `/*`; on a line below,
 * any word that starts with one. Reading too much as a comment only takes one line more.
 */
const COMMENT_ALONE = /^(?:#|\/\/|--|;|\/\*)$/;
const COMMENT_GLUED = /^(?:\/\/|\/\*)/;
const COMMENT_LEAD = /^(?:#|\/\/|--|;|\/\*)/;
const see = (t: string, before: Seen, first: boolean): Seen => {
  if (before !== "none") return before;
  if (FENCE.test(t) || (first ? COMMENT_ALONE.test(t) || COMMENT_GLUED.test(t) : COMMENT_LEAD.test(t))) return "opener";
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
 * Design note "A code line goes whole" (DEADLOCKS after Codex PR533-r3, `setToken ("correcthorse")`): eleven of the last
 * twelve findings were a value in code (a quote, a call, an XML element, CDATA) that a rule judged by the marks around it
 * and missed. No rule judges them now. A line that holds a code mark (any bracket or quote, as read: `&lt;` is `<`) and a
 * name with a keyword, `pass`, `key` or `pw` anywhere in it is replaced whole, its indent and list marker kept, whatever
 * stands before or after the name; so is the rest of its paragraph (up to the next blank line, list item, heading of `##` or
 * deeper or the analyst's `Priority:` line, which are texts of their own) and a following paragraph that opens with an
 * indented line (a call split by a blank line). In a fenced code block that holds such a name anywhere,
 * every line between the fences goes. Cost, accepted: prose with a keyword and a quote or bracket (`The token page shows
 * “Expired”`, `See (token)`) is lost from the repo copy too; the stored text keeps it, and the commit names the line.
 */
// Full-width and CJK brackets and quotes too (pre-review of 447b7fa9: `- token（demo42）`).
const CODE_MARK = /[()<>[\]{}"'`“”‘’«»„‚‹›「」（）［］｛｝＜＞＂＇【】〔〕〈〉《》『』〝〞]/u;
/**
 * An apostrophe of English prose is no code mark: after a letter, before `s`, `t`, `d`, `m`, `re`, `ve` or `ll` that no
 * letter or digit follows (`token's`, `isn’t`). Any other `'` or `’` is one (`PASSWORD'example'`, `r'demo42'`, `'s3cret`).
 */
const PROSE_APOSTROPHE = /(?<=\p{L})['’](?=(?:s|t|d|m|re|ve|ll)(?![\p{L}\p{N}]))/giu;
/** The analyst's own `Generated by …` line (`renderRequirementsMd`), whole: its brackets, its code span and "model pass" are its own. */
const ANALYST_LINE = /^Generated by the DevOS Analyst from spec version [0-9]{1,9} \(SHA-256 `[0-9a-f]{64}`\) on [0-9]{4}-[0-9]{2}-[0-9]{2}\. Spec IDs are kept; IDs marked _assigned_ were added by the Analyst; items marked _proposed_ came from the model pass and cite their spec text\. KK approves this file once\.$/;
const isCode = (read: string): boolean => !ANALYST_LINE.test(read) && CODE_NAME.test(read) && CODE_MARK.test(read.replace(PROSE_APOSTROPHE, ""));
const CODE_NAME = new RegExp(`${KEYWORD}|${PASS}|key|pw`, "iu");
/**
 * A list item, a `##`–`######` heading or the analyst's `Priority:` line, at the start of the line: a block of its own,
 * so it starts a new paragraph. Pre-review of 3f021489 (F1): an indented line never starts one, so a comment, a C block
 * comment's ` * ` line or a `- 1` argument inside a call stays in the code's paragraph; a single `#` is a comment, not a
 * heading (the analyst's only `# ` line is the title, with a blank line after it).
 */
const OWN_LINE_START = /^(?:#{2,6}(?:[^\S\n]|$)|Priority:|(?:[-*+]|[0-9]{1,9}[.)])(?:[^\S\n]|$))/;
/** What may stand before a fence: blanks, list markers and a block quote's `>`, any number of each. */
const FENCE_LEAD = /^(?:[^\S\n]|[-*+>]|[0-9]{1,9}[.)])*/;
/**
 * Design note "The parser says what is code" (Codex PR535-r1 and its pre-review: a fence after a list marker, then a
 * content line `- \`\`\`` or `> \`\`\`` that closed the fence early). Each finding was a fence pairing our own rule
 * judged differently from a CommonMark renderer, so the renderer's own pairing now decides: markdown-it (MIT, CommonMark
 * preset, block rules only) gives the line range of every fenced block, indented code block and HTML block, in lists and
 * block quotes too. A range with a name anywhere goes whole but for its bare fence lines (nothing after the fence run); an info string goes with it. The rule below is kept beside it and
 * only made stricter (a closing fence has nothing but up to 3 blanks before it), and the two are joined: a line either
 * of them calls code goes. Where they disagree, the copy loses more, never less. The parser's lines (a lone `\r` ends one too) are
 * mapped back to the lines split here.
 */
const BLOCKS = new MarkdownIt("commonmark");
BLOCKS.core.ruler.disable(["inline", "text_join"]);
const CODE_BLOCKS = new Set(["fence", "code_block", "html_block"]);
/**
 * The code blocks as the parser sees them, each as the first and last line of `text.split("\n")` it touches. The parser
 * ends a line at `\r\n`, `\r` and `\n` alike (pre-review of ed9adee2: `Note\r` then a fence), so its lines are mapped
 * back to the `\n`-lines that hold them; a `\n`-line that holds any part of a block is judged with it, never less.
 */
function parserCodeRanges(text: string): Array<readonly [number, number]> {
  const lineOf: number[] = [0];
  let nl = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === 13) { if (text.charCodeAt(i + 1) === 10) { i++; nl++; } lineOf.push(nl); }
    else if (c === 10) { nl++; lineOf.push(nl); }
  }
  const out: Array<readonly [number, number]> = [];
  for (const t of BLOCKS.parse(text, {})) {
    if (!CODE_BLOCKS.has(t.type) || t.map === null) continue;
    const last = Math.max(t.map[0], t.map[1] - 1);
    out.push([lineOf[Math.min(t.map[0], lineOf.length - 1)] as number, lineOf[Math.min(last, lineOf.length - 1)] as number]);
  }
  return out;
}
/** A bare fence line: blanks, list markers or `>`, the fence run, then blanks only. Anything else on it (an info string) can hold a value. */
const isBareFence = (read: string): boolean => { const t = read.replace(FENCE_LEAD, ""); const f = FENCE.exec(t); return f !== null && t.slice(f[0].length).trim() === ""; };
/** A closing fence of the rule below: up to 3 blanks, the fence run, then blanks only. */
const CLOSING_LEAD = /^ {0,3}/;
/** What a whole-line mark keeps of a fence line: what stands before the fence run, and the run. */
const FENCE_PREFIX = /^(?:[^\S\n]|[-*+>]|[0-9]{1,9}[.)])*(?:`{3,}|~{3,})/;
/** What a whole-line mark keeps: the indent and a list marker. */
const LINE_PREFIX = /^[^\S\n]*(?:(?:[-*+]|[0-9]{1,9}[.)])[^\S\n]+)?/;
/**
 * The 0-based lines that go whole. Design note "A code paragraph goes whole" (Codex PR535-r3, DEADLOCKS): no mark is
 * counted to judge how far a code line reaches. Outside a fence a code line takes its whole paragraph, every line from
 * the blank line before it to the blank line after it; inside a fence a named line takes the whole block. One pass over
 * the lines, then one over the paragraphs; each test is a plain search, so it is linear.
 */
function codeLines(text: string): number[] {
  const lines = text.split("\n");
  const reads = lines.map((l) => readToken(l).read);
  const out = new Set<number>();
  const codeOutside: boolean[] = lines.map(() => false);
  let fence: { mark: string; from: number; named: boolean } | null = null;
  for (let i = 0; i < lines.length; i++) {
    const read = reads[i] as string;
    const named = CODE_NAME.test(read);
    // Codex PR535-r1: a fence may open after list markers or a quote's `>` (`- ```sh`), so those are passed over first;
    // it closes only on a line with nothing but blanks before it, so a content line `- ```` keeps it open.
    if (fence !== null) {
      const close = FENCE.exec(read.replace(CLOSING_LEAD, ""));
      if (close !== null && close[0][0] === fence.mark[0] && close[0].length >= fence.mark.length && read.replace(CLOSING_LEAD, "").slice(close[0].length).trim() === "") {
        if (fence.named) for (let j = fence.from - 1; j < i; j++) if (j >= fence.from || !isBareFence(reads[j] as string)) out.add(j);
        fence = null;
      } else fence.named ||= named;
      continue;
    }
    const open = FENCE.exec(read.replace(FENCE_LEAD, ""));
    if (open !== null) {
      fence = { mark: open[0], from: i + 1, named };
      if (named) out.add(i);
      continue;
    }
    if (isCode(read)) codeOutside[i] = true;
  }
  // A paragraph with a code line goes whole: from the blank line, list item or heading before it to the next one.
  const blank = (k: number): boolean => (reads[k] as string).trim() === "";
  const starts = (k: number): boolean => OWN_LINE_START.test(reads[k] as string);
  // A paragraph that opens with an indented line (not a list item) right after a paragraph that went whole, with only
  // blank lines between, is that code's continuation (a call split by a blank line), so it goes whole too. No mark is
  // counted: only the indent and the blank lines decide.
  let prevWhole = false;
  for (let i = 0; i < lines.length; ) {
    if (blank(i)) { i++; continue; }
    let j = i;
    let code: boolean = prevWhole && /^[^\S\n]/.test(reads[i] as string) && !starts(i);
    do { if (codeOutside[j]) code = true; j++; } while (j < lines.length && !blank(j) && !starts(j));
    if (code) for (let k = i; k < j; k++) out.add(k);
    prevWhole = code;
    i = j;
  }
  // An unclosed fence runs to the end of the text, as in CommonMark.
  if (fence !== null && fence.named) for (let j = fence.from - 1; j < lines.length; j++) if (j >= fence.from || !isBareFence(reads[j] as string)) out.add(j);
  // Each line is tested once: many parser blocks can share one line (`\r` endings), and the blocks, mapped to lines,
  // overlap only at their ends, so this stays linear.
  const namedLine = reads.map((r) => CODE_NAME.test(r));
  const bareLine = reads.map((r) => isBareFence(r));
  for (const [from, to] of parserCodeRanges(text)) {
    let named = false;
    for (let j = from; j <= to && j < lines.length && !named; j++) named = namedLine[j] as boolean;
    // Bare fence lines stay: they show where the block was and hold nothing. A fence line with an info string goes.
    if (named) for (let j = from; j <= to && j < lines.length; j++) if (!(bareLine[j] as boolean)) out.add(j);
  }
  // A blank line holds nothing, so it is never marked (also the empty last line of a text that ends with a line break).
  return [...out].filter((i) => (reads[i] as string).trim() !== "").sort((x, y) => x - y);
}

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
  // Pre-review of "A code line goes whole": the whole BEGIN line goes, not only from its token, so nothing that stands before
  // it on that line (a value in code, which the analyst puts on the key's line) is kept.
  let pemFrom = pem === null ? parts.length : tokenAt(pem.index);
  while (pem !== null && pemFrom >= 2 && !(parts[pemFrom - 1] as string).includes("\n")) pemFrom -= 2;
  // Keyword, header and prose values: from the value's first character to the end of its line. The value starts of all
  // rules are taken in order, so each token is dropped at most once. While a line has shown no value (`Seen`), the line
  // after it goes too.
  const valueStarts = [...VALUE_STARTS.flatMap((re) => [...readText.matchAll(re)].map((m) => m.index + m[0].length))]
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
    // Codex PR535-r2: a value start that opens a line (the separator took the line end, `password:\n  #staging`) is
    // below its keyword, so a `#` word there is a comment as on any line below one, and the next line goes too.
    let seen = pass(k, from, "none", !(from === 0 && k > 0 && (parts[k - 1] as string).includes("\n")));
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
  const pemLine = pem === null ? Number.POSITIVE_INFINITY : countNewlines(parts.slice(0, pemFrom).join(""));
  const whole = codeLines(text).filter((i) => i < pemLine);
  const marked = wholeLines(write(REDACTED_MARK), REDACTED_MARK);
  return marked.text.length > MAX_COPY ? wholeLines(write(SHORT_MARK), SHORT_MARK) : marked;

  /** Each line of `whole` replaced by its indent and list marker and one mark; the lines of the copy before the PEM line are those of the text. */
  function wholeLines(copy: { text: string; lines: number[] }, mark: string): { text: string; lines: number[] } {
    if (whole.length === 0) return copy;
    const out = copy.text.split("\n");
    const stored = text.split("\n");
    for (const i of whole) {
      const line = stored[i] as string;
      // Codex PR535-r1: with the one-character mark the prefix is kept only where the line is longer than it and the mark,
      // so a marked line is never longer than it was (a line that is only `- ` becomes the mark alone).
      // A fence line keeps its fence run too, so the block still opens and closes where it did; its info string goes.
      const prefix = FENCE_PREFIX.exec(line)?.[0] ?? LINE_PREFIX.exec(line)?.[0] ?? "";
      out[i] = (mark !== SHORT_MARK || prefix.length + mark.length <= line.replace(/\r$/, "").length ? prefix : "") + mark + (line.endsWith("\r") ? "\r" : "");
    }
    return { text: out.join("\n"), lines: [...new Set([...copy.lines, ...whole.map((i) => i + 1)])].sort((x, y) => x - y) };
  }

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
