import assert from "node:assert/strict";
import { test } from "node:test";
import { assertNever } from "./index.ts";

test("assertNever throws with the offending value", () => {
  assert.throws(() => assertNever("x" as never, "unknown kind"), /unknown kind: "x"/);
});
