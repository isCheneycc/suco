import assert from "node:assert/strict";
import { test } from "node:test";
import { formatHostTurnError, HOST_TURN_ERROR_CODES, parseHostTurnError } from "./index.ts";

test("HOST_TURN_ERROR_CODES.network round-trips raw details and rejects unprefixed or malformed text", () => {
  const base = formatHostTurnError(HOST_TURN_ERROR_CODES.network);
  assert.equal(formatHostTurnError(HOST_TURN_ERROR_CODES.network, ""), base);
  assert.deepEqual(parseHostTurnError(base), { code: HOST_TURN_ERROR_CODES.network, detail: "" });

  const detail = "stream closed (EOF)\nline 2";
  assert.deepEqual(parseHostTurnError(formatHostTurnError(HOST_TURN_ERROR_CODES.network, detail)), {
    code: HOST_TURN_ERROR_CODES.network,
    detail,
  });

  for (const raw of [
    "Network connection to the provider failed (502 Bad Gateway)",
    `${base} ()`,
    `${base} (unclosed`,
  ]) {
    assert.equal(parseHostTurnError(raw), null);
  }
});
