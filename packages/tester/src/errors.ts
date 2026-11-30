// M3.3-a: one error type with a fixed code. Messages never quote the input (it is repo text, i.e. data).
export type TesterErrorCode = "bad_plan" | "bad_result" | "bad_input";
export class TesterError extends Error {
  constructor(readonly code: TesterErrorCode, message: string) {
    super(message);
    this.name = "TesterError";
  }
}
