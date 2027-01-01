import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { isWellFormedText, type LiveItem } from "@suco/protocol";
import type { ConversationRow } from "./conversation.ts";
import { deriveMinimapTurns, formatMinimapPreview, minimapCurrentTurnIndex } from "./turnMinimap.ts";

const itemBase = (id: string, turnId: string, ordinal: number) => ({
  id,
  threadId: "t1",
  turnId,
  ordinal,
  createdAt: ordinal,
  updatedAt: ordinal,
});

const userRow = (
  id: string,
  turnId: string,
  ordinal: number,
  text: string,
  origin: "user" | "agent" | "system" = "user",
): ConversationRow => ({
  kind: "item",
  key: id,
  turn: undefined,
  liveOutput: null,
  item: {
    ...itemBase(id, turnId, ordinal),
    kind: "user_message",
    text,
    resources: [],
    origin,
    taskId: null,
    references: [],
  },
});

const assistantRow = (id: string, turnId: string, ordinal: number, text: string): ConversationRow => ({
  kind: "item",
  key: id,
  turn: undefined,
  liveOutput: null,
  item: {
    ...itemBase(id, turnId, ordinal),
    kind: "assistant_message",
    text,
  },
});

const toolRow = (id: string, turnId: string, ordinal: number): ConversationRow => ({
  kind: "item",
  key: id,
  turn: undefined,
  liveOutput: null,
  item: {
    ...itemBase(id, turnId, ordinal),
    kind: "tool_call",
    tool: { kind: "command", command: "ls", cwd: null },
    status: "completed",
    output: "ok",
  },
});

const liveRow = (
  itemId: string,
  turnId: string,
  text: string,
  kind: LiveItem["kind"] = "assistant_message",
): ConversationRow => ({
  kind: "live",
  key: itemId,
  live: { threadId: "t1", turnId, itemId, kind, text, truncated: false },
});

const episodeRow = (key: string): ConversationRow => ({
  kind: "episode",
  key,
  episodeId: key,
  live: false,
  spinning: false,
  summary: "worked",
  outcomes: [],
  steps: [],
  images: [],
  innerKeys: [],
});

describe("deriveMinimapTurns", () => {
  test("extracts user turns, skips intermediate rows, picks last non-empty persisted or live assistant, and keeps raw text", () => {
    const rawUser1 = "## **First** question";
    const rawFinal1 = "Final reply with [docs](https://example.com)";
    const rawLive3 = "Streaming **answer**";
    const rows: ConversationRow[] = [
      { kind: "divider", key: "div-0" },
      assistantRow("orphan-a", "turn-0", 0, "before first user"),
      userRow("u1", "turn-1", 1, rawUser1),
      toolRow("t1", "turn-1", 2),
      episodeRow("ep-1"),
      assistantRow("a1-draft", "turn-1", 3, "Intermediate narration"),
      assistantRow("a1-final", "turn-1", 4, rawFinal1),
      assistantRow("a1-blank", "turn-1", 5, "   \n\t "),
      userRow("u2", "turn-2", 6, ""),
      episodeRow("ep-2"),
      assistantRow("a2-empty", "turn-2", 7, "   "),
      userRow("u3", "turn-3", 8, "Third turn"),
      liveRow("r3", "turn-3", "thinking...", "reasoning"),
      liveRow("live-a3", "turn-3", rawLive3, "assistant_message"),
      liveRow("live-a3-empty", "turn-3", " \n ", "assistant_message"),
      { kind: "thinking", key: "thinking", turn: null },
    ];

    const turns = deriveMinimapTurns(rows);
    assert.deepEqual(turns, [
      { id: "u1", rowKey: "u1", rowIndex: 2, rawUserText: rawUser1, rawAssistantText: rawFinal1 },
      { id: "u2", rowKey: "u2", rowIndex: 8, rawUserText: "", rawAssistantText: null },
      { id: "u3", rowKey: "u3", rowIndex: 11, rawUserText: "Third turn", rawAssistantText: rawLive3 },
    ]);
  });

  test("excludes system wake messages, prevents their replies from polluting prior turns, and keeps agent messages", () => {
    const rows: ConversationRow[] = [
      userRow("u1", "turn-1", 1, "User question", "user"),
      assistantRow("a1", "turn-1", 2, "Original reply"),
      userRow("sys-wake", "turn-2", 3, "[internal wake] delegation finished", "system"),
      assistantRow("a2-sys", "turn-2", 4, "Post-wake system reply"),
      liveRow("live-sys", "turn-2", "Streaming post-wake reply", "assistant_message"),
      userRow("ag1", "turn-3", 5, "Agent handoff prompt", "agent"),
      assistantRow("a3", "turn-3", 6, "Agent reply"),
    ];

    const turns = deriveMinimapTurns(rows);
    assert.deepEqual(turns, [
      { id: "u1", rowKey: "u1", rowIndex: 0, rawUserText: "User question", rawAssistantText: "Original reply" },
      { id: "ag1", rowKey: "ag1", rowIndex: 5, rawUserText: "Agent handoff prompt", rawAssistantText: "Agent reply" },
    ]);
  });
});

describe("formatMinimapPreview", () => {
  test("strips markdown syntax, preserves link labels and snake_case identifiers, and collapses whitespace", () => {
    const raw = [
      "## Fix `turn_minimap` layout",
      "",
      "Check **bold**, *italic*, __strong__, _emphasis_, and [Suco Guide](https://example.com/docs).",
      "```ts",
      "const user_message = 1;",
      "```",
    ].join("\n");

    assert.equal(
      formatMinimapPreview(raw),
      "Fix turn_minimap layout Check bold, italic, strong, emphasis, and Suco Guide. const user_message = 1;",
    );
  });

  test("returns null for null, blank, or fence-only input", () => {
    assert.equal(formatMinimapPreview(null), null);
    assert.equal(formatMinimapPreview("   \n\t  "), null);
    assert.equal(formatMinimapPreview("```ts\n```"), null);
    assert.equal(formatMinimapPreview("hello", 0), null);
  });

  test("truncates long text without splitting UTF-16 surrogate pairs", () => {
    const emojiText = `prefix ${"🚀".repeat(20)} suffix`;
    for (const maxChars of [8, 9, 10, 11, 12, 13]) {
      const result = formatMinimapPreview(emojiText, maxChars);
      assert.ok(result !== null);
      assert.ok(result.length <= maxChars, `expected length <= ${maxChars}, got ${result.length}`);
      assert.ok(isWellFormedText(result), `expected well-formed UTF-16 for maxChars=${maxChars}`);
      assert.ok(result.endsWith("…"));
    }
  });
});

describe("minimapCurrentTurnIndex", () => {
  test("binary-searches current turn across long replies and falls back to 0 before the first turn", () => {
    const turns = [{ rowIndex: 2 }, { rowIndex: 14 }, { rowIndex: 29 }];
    assert.equal(minimapCurrentTurnIndex([], 0), null);
    assert.equal(minimapCurrentTurnIndex(turns, null), null);
    assert.equal(minimapCurrentTurnIndex(turns, 0), 0);
    assert.equal(minimapCurrentTurnIndex(turns, 1), 0);
    assert.equal(minimapCurrentTurnIndex(turns, 2), 0);
    assert.equal(minimapCurrentTurnIndex(turns, 13), 0);
    assert.equal(minimapCurrentTurnIndex(turns, 14), 1);
    assert.equal(minimapCurrentTurnIndex(turns, 28), 1);
    assert.equal(minimapCurrentTurnIndex(turns, 29), 2);
    assert.equal(minimapCurrentTurnIndex(turns, 99), 2);
  });
});
