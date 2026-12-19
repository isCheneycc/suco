import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ConversationRow } from "./conversation.ts";
import { collectPrefetchMarkdown, collectTailPrefetchMarkdown } from "./messagePrefetch.ts";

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

describe("collectTailPrefetchMarkdown", () => {
  test("selects newest finalized assistant messages first within count and character budgets", () => {
    const items = new Map([
      [
        "u1",
        {
          id: "u1",
          threadId: "t1",
          turnId: "turn1",
          ordinal: 1,
          kind: "user_message" as const,
          text: "ask",
          origin: "user" as const,
          taskId: null,
          references: [],
          resources: [],
          createdAt: 1,
          updatedAt: 1,
        },
      ],
      [
        "a1",
        {
          id: "a1",
          threadId: "t1",
          turnId: "turn1",
          ordinal: 2,
          kind: "assistant_message" as const,
          text: "oldest",
          createdAt: 2,
          updatedAt: 2,
        },
      ],
      [
        "a2",
        {
          id: "a2",
          threadId: "t1",
          turnId: "turn2",
          ordinal: 4,
          kind: "assistant_message" as const,
          text: "second",
          createdAt: 4,
          updatedAt: 4,
        },
      ],
      [
        "a3",
        {
          id: "a3",
          threadId: "t1",
          turnId: "turn3",
          ordinal: 6,
          kind: "assistant_message" as const,
          text: "x".repeat(500),
          createdAt: 6,
          updatedAt: 6,
        },
      ],
      [
        "a4",
        {
          id: "a4",
          threadId: "t1",
          turnId: "turn4",
          ordinal: 8,
          kind: "assistant_message" as const,
          text: "newest",
          createdAt: 8,
          updatedAt: 8,
        },
      ],
      [
        "a5",
        {
          id: "a5",
          threadId: "t1",
          turnId: "turn5",
          ordinal: 9,
          kind: "assistant_message" as const,
          text: "",
          createdAt: 9,
          updatedAt: 9,
        },
      ],
    ]);

    assert.deepEqual(collectTailPrefetchMarkdown({ items }, { maxMessages: 2, maxChars: 20, maxItemChars: 100 }), [
      "newest",
      "second",
    ]);
    assert.deepEqual(collectTailPrefetchMarkdown({ items: new Map() }), []);
  });
});
