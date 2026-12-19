import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ConversationRow } from "./conversation.ts";
import { collectPrefetchMarkdown } from "./messagePrefetch.ts";

function assistantRow(id: string, text: string): ConversationRow {
  return {
    kind: "item",
    key: id,
    turn: undefined,
    liveOutput: null,
    item: {
      id,
      threadId: "t1",
      turnId: "turn1",
      ordinal: 1,
      kind: "assistant_message",
      text,
      createdAt: 1,
      updatedAt: 1,
    },
  };
}

function userRow(id: string, text: string): ConversationRow {
  return {
    kind: "item",
    key: id,
    turn: undefined,
    liveOutput: null,
    item: {
      id,
      threadId: "t1",
      turnId: "turn1",
      ordinal: 1,
      kind: "user_message",
      text,
      origin: "user",
      taskId: null,
      references: [],
      resources: [],
      createdAt: 1,
      updatedAt: 1,
    },
  };
}

describe("collectPrefetchMarkdown", () => {
  test("collects finalized assistant markdown within range and budgets", () => {
    const rows: ConversationRow[] = [
      userRow("u1", "hi"),
      assistantRow("a1", "short answer"),
      assistantRow("a2", "x".repeat(500)),
      assistantRow("a3", "short answer"), // duplicate text
      assistantRow("a4", "another reply"),
    ];
    const slice = { length: rows.length, at: (i: number) => rows[i]! };

    const texts = collectPrefetchMarkdown(slice, 0, 4, {
      maxChars: 30,
      maxItemChars: 100,
    });
    // a2 is skipped (> maxItemChars), a3 deduplicated, a4 fits within remaining char budget.
    assert.deepEqual(texts, ["short answer", "another reply"]);
  });

  test("clamps out-of-bounds and reversed indices cleanly", () => {
    const rows: ConversationRow[] = [assistantRow("a1", "hello")];
    const slice = { length: rows.length, at: (i: number) => rows[i]! };

    assert.deepEqual(collectPrefetchMarkdown(slice, 5, -3), ["hello"]);
    assert.deepEqual(collectPrefetchMarkdown({ length: 0, at: () => rows[0]! }, 0, 5), []);
  });
});
