// M3.1-a (docs/modules/M3.1.md): one error type with a fixed code, so the launcher can answer without echoing input.
export type SandboxErrorCode = "bad_request" | "bad_catalogue" | "bad_plan" | "bad_image";
export class SandboxError extends Error {
  constructor(readonly code: SandboxErrorCode, message: string) {
    super(message);
    this.name = "SandboxError";
  }
}
