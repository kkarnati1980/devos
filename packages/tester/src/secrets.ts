// M3.3-b1 (docs/modules/M3.3.md, decision 7): the secret shapes a test log is checked against. A log that matches any of
// them never goes to the reader model and never gets a receipt. Redaction of the log the model gets is part b2 (design
// note "Linear redaction by token"); this file only detects.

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
 * `"password":"…"` and an encoded `password%3D…` are secrets. Codex PR350-r1: the value is six non-whitespace
 * characters as M1.6 writes it (quotes included, so `password=abc"def` counts), and a flag value may be quoted.
 * Codex PR350-r2: a flag's value is the same six non-whitespace characters, with no character class special-cased (a
 * leading `-` included), so `--password -x…` counts; `--token --verbose` counting too is the safe direction. The
 * keyword rule's name may hold `-` as the flag rule's does (`--secret-key=…`, `client-secret-key: …`), and `api key`
 * may be spelt with a space (pre-review).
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
  // Pre-review r2: up to 24 name characters may follow the keyword (`AWS_SECRET_ACCESS_KEY=…`, `PASSWORD_HASH=…`;
  // bounded, so the rule stays linear), and a CLI flag takes its value after a space (`--password <value>`).
  Object.freeze(["(?:password|passwd|secret|token|api[ _-]?key)[A-Za-z_-]{0,24}[\"']?\\s*(?:[:=]|%3D)\\s*[\"']?\\S{6}", "i"] as const),
  Object.freeze(["--(?:password|passwd|secret|token|api[ _-]?key)[A-Za-z_-]{0,24}\\s+[\"']?\\S{6}", "i"] as const),
]);

/**
 * True when the log matches a secret shape: one non-global `test` per shape (fresh RegExp objects per call, so no
 * `lastIndex` is shared between calls). A PEM block is detected by its BEGIN line alone; nothing here scans to its end.
 */
export function looksSecret(log: string): boolean {
  if (typeof log !== "string") return false;
  return SECRET_SOURCES.some(([src, flags]) => new RegExp(src, flags).test(log));
}
