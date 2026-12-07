// The one hidden-text check of @devos/review (M3.4 prompt `rules.md` check and the S9 catalogue check), so the two can
// never drift apart. Not exported from the package. Codex PR398-r3: the pattern itself stays module-private and only a
// function is exported, so no importer can recompile or otherwise change the live RegExp both validators rely on.
/**
 * Any control character but tab, LF and CR, any Unicode format character (BOM, zero-width, bidi marks), U+2028/U+2029,
 * and the variation selectors U+FE00–FE0F and U+E0100–E01EF, which render as nothing and can carry hidden text.
 */
const INVISIBLE = /(?![\t\n\r])[\p{Cc}\p{Cf}\u2028\u2029\uFE00-\uFE0F\u{E0100}-\u{E01EF}]/u;
/** True when `s` holds a control or invisible format character (see above). */
export function hasInvisible(s: string): boolean {
  return INVISIBLE.test(s);
}
