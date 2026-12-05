// M3.3-b1 (docs/modules/M3.3.md, decision 7): the secret shapes a test log is checked against. A log that matches any of
// them never goes to the reader model and never gets a receipt. Redaction of the log the model gets is part b2 (design
// note "Linear redaction by token"); this file only detects.

/**
 * Design note "One rule for detection and redaction" (M3.3-b2, Codex PR354-r3): a keyword value is found by one of two
 * sources, and detection (here) and redaction (`redact.ts`) both use exactly these. A keyword (`password`, `passwd`,
 * `secret`, `token`, `api key` with `_`, `-`, a space or nothing) with up to 24 name characters and an optional closing
 * quote is followed either by a separator (`:`, `=`, `%3D`, blanks around it allowed) or, for a `--` flag, by blanks;
 * then any non-blank character starts the value. A value of any length counts (Codex PR354-r3: `password = 12345` was
 * redacted but not detected), so `password: ****` and `tokenizer = new Tokenizer()` count too: over-detection is the
 * safe direction. Each source has no open-ended repeat except blank runs that a match consumes once, so it is linear.
 */
export const KEYWORD_VALUE_SOURCES: readonly (readonly [string, string])[] = Object.freeze([
  Object.freeze(["(?:password|passwd|secret|token|api[ _-]?key)[A-Za-z_-]{0,24}[\"']?\\s*(?:[:=]|%3D)\\s*(?=\\S)", "i"] as const),
  Object.freeze(["--(?:password|passwd|secret|token|api[ _-]?key)[A-Za-z_-]{0,24}[\"']?\\s+(?=\\S)", "i"] as const),
]);

/**
 * Secret shapes (decision 7: the M0.3 redaction pattern `sk-…` of `scripts/review/review-commit.sh`, plus the shapes M1.6
 * refuses in notices, `apps/api/src/notify.ts`). A package cannot import from the API, so the list is kept here.
 * Case-sensitive with no word boundary (a boundary let `key%3Dsk-…` and `\nsk-…` through; a case-insensitive `sk-`
 * would flag "risk-assessment"); only the keyword rule ignores case. Kept from #347: M0.3's `sk-` value holds `.` and
 * `*` (Codex PR347-r1), and M0.3's shape applies verbatim wherever `sk-` is not the tail of a lower-case word (design
 * note "M0.3's shape at a word start", Codex PR347-r2), so a short standalone value such as `sk-abc123` is a secret
 * while `risk-assessment` or `task-list` are not. Over-detection is the safe direction: a hyphenated lower-case word
 * ending in `sk` followed by 16 or more value characters (`task-scheduler-is-fine-today-ok`) counts as a secret.
 *
 * Detection only (pre-review): each shape is written in its shortest detecting form, with no open-ended repeat (`{16}`
 * rather than `{16,}`; a short dotted `sk-` value as `sk-[...]{0,15}[.*]`, since a longer one already matches the
 * 16-character shape), so every shape alone runs in time linear in the log, whatever order `some` tries them in.
 * The keyword rule has no word boundary either (pre-review): `DB_PASSWORD=…`, `GITHUB_TOKEN=…`, a JSON
 * `"password":"…"` and an encoded `password%3D…` are secrets. Codex PR350-r1/r2: a value may be quoted and may start
 * with `-` (`--password -x…`; `--token --verbose` counting too is the safe direction). The keyword's name may hold `-`
 * (`--secret-key=…`, `client-secret-key: …`), and `api key` may be spelt with a space (pre-review). M3.3-b2: the
 * keyword rule is KEYWORD_VALUE_SOURCES (any value length), shared with redaction.
 */
export const SECRET_SOURCES: readonly (readonly [string, string])[] = Object.freeze([
  Object.freeze(["sk-ant-[A-Za-z0-9_*.-]{8}", ""] as const),
  Object.freeze(["sk-[A-Za-z0-9_*.-]{16}", ""] as const),
  Object.freeze(["sk-[A-Za-z0-9_-]{0,15}[.*]", ""] as const),
  Object.freeze(["(?<![a-z])sk-[A-Za-z0-9_*.-]", ""] as const),
  Object.freeze(["gh[pousr]_[A-Za-z0-9]{20}", ""] as const),
  Object.freeze(["github_pat_[A-Za-z0-9_]{20}", ""] as const),
  Object.freeze(["lin_api_[A-Za-z0-9]{16}", ""] as const),
  Object.freeze(["AKIA[0-9A-Z]{16}", ""] as const),
  Object.freeze(["-----BEGIN [A-Z ]*PRIVATE KEY-----", ""] as const),
  // Design note "One rule for detection and redaction" (Codex PR354-r3): the keyword rule is KEYWORD_VALUE_SOURCES,
  // the same two sources b2's redaction uses to find a value, so whatever is redacted is detected and the reverse.
  ...KEYWORD_VALUE_SOURCES,
]);

/**
 * True when the log matches a secret shape: one non-global `test` per shape (fresh RegExp objects per call, so no
 * `lastIndex` is shared between calls). A PEM block is detected by its BEGIN line alone; nothing here scans to its end.
 */
export function looksSecret(log: string): boolean {
  if (typeof log !== "string") return false;
  return SECRET_SOURCES.some(([src, flags]) => new RegExp(src, flags).test(log));
}
