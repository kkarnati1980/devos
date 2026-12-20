// S5-a (docs/modules/S5.md): one error type with a fixed code. Messages never quote the input (repo and model text is data).
export type SelectorErrorCode = "bad_catalogue" | "bad_selection" | "bad_input" | "too_large";
export class SelectorError extends Error {
  constructor(readonly code: SelectorErrorCode, message: string) {
    super(message);
    this.name = "SelectorError";
  }
}
