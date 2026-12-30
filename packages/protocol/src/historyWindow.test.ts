import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { z } from "zod";
import { getThreadHistorySchema, getViewHistorySchema, parseRpcResult, THREAD_HISTORY_MAX_ITEMS } from "./client.ts";
import { ProviderItemContent, RpcMethods, ThreadHistory, ViewHistory } from "./index.ts";

describe("thread.history bidirectional window protocol contract", () => {
  const paramsSchema = RpcMethods["thread.history"].params;

  test("tool output omission is opt-in and the deferred marker is transient", () => {
    const query = { threadId: "t1", beforeOrdinal: null, limit: 10 };
    for (const toolOutput of ["defer", "full"]) {
      assert.deepEqual(paramsSchema.parse({ ...query, toolOutput }), { ...query, toolOutput });
    }
    assert.throws(() => paramsSchema.parse({ ...query, toolOutput: true }), z.ZodError);
    const content = {
      kind: "tool_call",
      tool: { kind: "command", command: "echo test", cwd: null },
      status: "completed",
      output: null,
      outputDeferred: true,
    };
    const item = { ...content, id: "i", threadId: "t1", turnId: "turn", ordinal: 1, createdAt: 1, updatedAt: 2 };
    const page = { threadId: "t1", turns: [], requests: [], items: [item], hasMore: false };
    assert.deepEqual(parseRpcResult("thread.history", page).items, [item]);
    assert.throws(() => ViewHistory.parse({ ...page, items: [{ ...item, outputDeferred: 1 }] }), z.ZodError);
    assert.equal(Object.hasOwn(ProviderItemContent.parse(content), "outputDeferred"), false);
  });

  test("accepts legacy beforeOrdinal and new mutually exclusive aroundOrdinal / afterOrdinal params", () => {
    assert.deepEqual(paramsSchema.parse({ threadId: "t1", beforeOrdinal: null, limit: 50 }), {
      threadId: "t1",
      beforeOrdinal: null,
      limit: 50,
    });
    assert.deepEqual(paramsSchema.parse({ threadId: "t1", beforeOrdinal: 42, limit: 50 }), {
      threadId: "t1",
      beforeOrdinal: 42,
      limit: 50,
    });
    assert.deepEqual(paramsSchema.parse({ threadId: "t1", beforeOrdinal: null, aroundOrdinal: 25, limit: 50 }), {
      threadId: "t1",
      beforeOrdinal: null,
      aroundOrdinal: 25,
      limit: 50,
    });
    assert.deepEqual(paramsSchema.parse({ threadId: "t1", beforeOrdinal: null, afterOrdinal: 25, limit: 50 }), {
      threadId: "t1",
      beforeOrdinal: null,
      afterOrdinal: 25,
      limit: 50,
    });
  });

  test("rejects conflicting cursors, non-null beforeOrdinal with new cursors, and invalid ordinals", () => {
    for (const invalid of [
      { threadId: "t1", beforeOrdinal: null, aroundOrdinal: 10, afterOrdinal: 10, limit: 20 },
      { threadId: "t1", beforeOrdinal: 5, aroundOrdinal: 10, limit: 20 },
      { threadId: "t1", beforeOrdinal: 5, afterOrdinal: 10, limit: 20 },
      { threadId: "t1", beforeOrdinal: null, aroundOrdinal: 0, limit: 20 },
      { threadId: "t1", beforeOrdinal: null, aroundOrdinal: -3, limit: 20 },
      { threadId: "t1", beforeOrdinal: null, aroundOrdinal: 1.5, limit: 20 },
      { threadId: "t1", beforeOrdinal: null, aroundOrdinal: null, limit: 20 },
      { threadId: "t1", beforeOrdinal: null, afterOrdinal: 0, limit: 20 },
      { threadId: "t1", beforeOrdinal: null, afterOrdinal: -1, limit: 20 },
      { threadId: "t1", beforeOrdinal: null, afterOrdinal: 2.2, limit: 20 },
      { threadId: "t1", beforeOrdinal: null, afterOrdinal: null, limit: 20 },
      { threadId: "t1", beforeOrdinal: null, aroundOrdinal: 10, limit: THREAD_HISTORY_MAX_ITEMS + 1 },
    ]) {
      assert.throws(() => paramsSchema.parse(invalid), z.ZodError, `must reject ${JSON.stringify(invalid)}`);
    }
  });

  test("ViewHistory and ThreadHistory support optional hasNewer and keep sequence off the wire", () => {
    const legacyWire = {
      threadId: "t1",
      turns: [],
      items: [],
      requests: [],
      hasMore: true,
    };
    const parsedLegacy = parseRpcResult("thread.history", legacyWire);
    assert.deepEqual(parsedLegacy, legacyWire);
    assert.equal(Object.hasOwn(parsedLegacy, "hasNewer"), false);
    assert.equal(Object.hasOwn(parsedLegacy, "sequence"), false);

    // Passing `sequence` on the wire is stripped by ViewHistory (never leaked through client decoder).
    const stripped = parseRpcResult("thread.history", { ...legacyWire, sequence: 99, hasNewer: true });
    assert.equal(Object.hasOwn(stripped, "sequence"), false);
    assert.equal(stripped.hasNewer, true);

    for (const hasNewer of [true, false]) {
      const windowWire = { ...legacyWire, hasNewer };
      assert.deepEqual(ViewHistory.parse(windowWire), windowWire);
      assert.deepEqual(getViewHistorySchema().parse(windowWire), windowWire);
      assert.deepEqual(parseRpcResult("thread.history", windowWire), windowWire);

      const internal = { sequence: 12, ...windowWire };
      assert.deepEqual(ThreadHistory.parse(internal), internal);
      assert.deepEqual(getThreadHistorySchema().parse(internal), internal);
    }

    assert.throws(() => parseRpcResult("thread.history", { ...legacyWire, hasNewer: "yes" }), z.ZodError);
    assert.throws(() => ThreadHistory.parse(legacyWire), z.ZodError);
  });
});
