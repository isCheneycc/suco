import assert from "node:assert/strict";
import { test } from "node:test";
import { extractCauseNativeIds, NATIVE_THREAD_PLACEHOLDER, redactNativeIds } from "./redact.ts";

test("P2-03: redactNativeIds replaces long IDs at token boundaries while keeping RPC methods, error codes, and prose", () => {
  const input = "thread/resume failed (-32600): thread test-native-locator already has an active writer";
  assert.equal(
    redactNativeIds(input, ["test-native-locator"]),
    `thread/resume failed (-32600): thread ${NATIVE_THREAD_PLACEHOLDER} already has an active writer`,
  );

  // Longer IDs take precedence over shorter substrings.
  const nested = "failed for thr_abc123_extended and thr_abc123";
  assert.equal(
    redactNativeIds(nested, ["thr_abc123", "thr_abc123_extended"]),
    `failed for ${NATIVE_THREAD_PLACEHOLDER} and ${NATIVE_THREAD_PLACEHOLDER}`,
  );

  // Does not match inside a larger alphanumeric identifier.
  const embedded = "prefix_test-native-locator_suffix";
  assert.equal(redactNativeIds(embedded, ["test-native-locator"]), embedded);
});

test("P2-03: redactNativeIds redacts short IDs (<6 chars) only in locator context without corrupting English words", () => {
  const lockMsg = "thread/resume failed (-32600): thread a already has an active writer";
  assert.equal(
    redactNativeIds(lockMsg, ["a"]),
    `thread/resume failed (-32600): thread ${NATIVE_THREAD_PLACEHOLDER} already has an active writer`,
  );

  const quoted = `session "x1" is archived; rollout 'x1' busy`;
  assert.equal(
    redactNativeIds(quoted, ["x1"]),
    `session "${NATIVE_THREAD_PLACEHOLDER}" is archived; rollout '${NATIVE_THREAD_PLACEHOLDER}' busy`,
  );

  // Plain prose mentioning the same short token outside locator context stays intact.
  const prose = "a quick brown fox has a tail";
  assert.equal(redactNativeIds(prose, ["a"]), prose);
});

test("P2-03: extractCauseNativeIds traverses cause chains, AggregateError.errors, and guards cycles", () => {
  const inner = new Error("lookup failed", { cause: { nativeThreadId: "native-inner-123" } });
  const agg = new AggregateError([inner, { nativeThreadId: "native-agg-456" }], "combined", {
    cause: { nativeThreadId: "native-cause-789" },
  });
  const cyclic: Record<string, unknown> = { nativeThreadId: "native-cyclic-000" };
  cyclic.cause = cyclic;
  const outer = new Error("outer", { cause: agg });
  const ids = new Set([...extractCauseNativeIds(outer), ...extractCauseNativeIds(cyclic)]);
  assert.deepEqual(ids, new Set(["native-inner-123", "native-agg-456", "native-cause-789", "native-cyclic-000"]));
});
