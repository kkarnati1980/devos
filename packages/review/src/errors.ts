// M3.4-a (docs/modules/M3.4.md): one error type with a fixed code; messages never quote reviewed or reviewer text.
export type ReviewErrorCode = "bad_verdict" | "bad_challenge" | "bad_input";
export class ReviewError extends Error {
  constructor(readonly code: ReviewErrorCode, message: string) {
    super(message);
    this.name = "ReviewError";
  }
}
