// src/run-engine-port.ts writes out types of @devos/run-engine; this compiles them against the built package.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const tsc = createRequire(import.meta.url).resolve("typescript/bin/tsc");
const file = fileURLToPath(new URL("./types/run-engine-port.ts", import.meta.url));

test("the run-engine port has the same types as the package", () => {
  try {
    execFileSync(process.execPath, [tsc, "--noEmit", "--strict", "--skipLibCheck", "--target", "ES2022", "--module", "NodeNext", "--moduleResolution", "NodeNext", file], { encoding: "utf8", timeout: 60_000 });
  } catch (e) {
    assert.fail(String(e.stdout || e));
  }
});
