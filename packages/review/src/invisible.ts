// The one hidden-text check of @devos/review (M3.4 prompt `rules.md` check and the S9 catalogue check), so the two can
// never drift apart. Not exported from the package. Codex PR398-r3: the pattern itself stays module-private and only a
// function is exported, so no importer can recompile or otherwise change the live RegExp both validators rely on.
/**
 * Any Unicode default-ignorable code point (renders as nothing: U+034F, Hangul fillers such as U+3164, tag characters;
 * one rule for the whole class, pre-review after Codex PR400-r1), any control character but tab, LF and CR, any Unicode format character (BOM, zero-width, bidi marks), U+2028/U+2029,
 * and the variation selectors U+180B–180D, U+180F (Mongolian, Codex PR400-r1), U+FE00–FE0F and U+E0100–E01EF, which render as nothing and can carry hidden text.
 */
const INVISIBLE = /(?![\t\n\r])[\p{Default_Ignorable_Code_Point}\p{Cc}\p{Cf}\u2028\u2029\u180B-\u180D\u180F\uFE00-\uFE0F\u{E0100}-\u{E01EF}]/u;
/** True when `s` holds a control or invisible format character (see above). */
export function hasInvisible(s: string): boolean {
  return INVISIBLE.test(s);
}
