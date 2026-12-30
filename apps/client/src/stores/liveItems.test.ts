import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  isWellFormedText,
  ITEM_TEXT_MAX_LENGTH,
  LIVE_TOOL_OUTPUT_LIMIT,
  type Item,
  type LiveDelta,
  type LiveItem,
  type OrchestrationEvent,
  type Turn,
} from "@suco/protocol/client";
import { applyConversationEvent, conversationRows, fromHistory, orderedEntries } from "./conversation.ts";
import { createRowSourceMemo } from "./messageRows.ts";
import { createLiveItemStore } from "./liveItems.ts";

const MODEL = { provider: "codex", model: "gpt-5.4", effort: null, speed: null, ultracode: false } as const;

const base = (id: string, threadId: string, turnId: string, ordinal: number) => ({
  id,
  threadId,
  turnId,
  ordinal,
  createdAt: ordinal,
  updatedAt: ordinal,
});

const assistant = (
  id: string,
  threadId: string,
  turnId: string,
  ordinal: number,
  text: string,
  extra: Partial<Extract<Item, { kind: "assistant_message" }>> = {},
): Extract<Item, { kind: "assistant_message" }> => ({
  ...base(id, threadId, turnId, ordinal),
  kind: "assistant_message",
  text,
  ...extra,
});

const reasoning = (
  id: string,
  threadId: string,
  turnId: string,
  ordinal: number,
  text: string,
): Extract<Item, { kind: "reasoning" }> => ({
  ...base(id, threadId, turnId, ordinal),
  kind: "reasoning",
  text,
});

const tool = (
  id: string,
  threadId: string,
  turnId: string,
  ordinal: number,
  status: Extract<Item, { kind: "tool_call" }>["status"],
  output: string | null = null,
): Extract<Item, { kind: "tool_call" }> => ({
  ...base(id, threadId, turnId, ordinal),
  kind: "tool_call",
  tool: { kind: "command", command: `cmd-${id}`, cwd: null },
  status,
  output,
});

const user = (id: string, threadId: string, turnId: string, ordinal: number): Item => ({
  ...base(id, threadId, turnId, ordinal),
  kind: "user_message",
  text: "prompt",
  resources: [],
  origin: "user",
  taskId: null,
  references: [],
});

const recorded = (seq: number, item: Item): OrchestrationEvent => ({
  sequence: seq,
  eventId: `e${seq}`,
  commandId: null,
  occurredAt: seq,
  type: "item.recorded",
  payload: { item },
});

const delta = (
  threadId: string,
  turnId: string,
  itemId: string,
  kind: LiveDelta["kind"],
  text: string,
  phase?: LiveDelta["phase"],
): LiveDelta => ({ threadId, turnId, itemId, kind, text, ...(phase !== undefined ? { phase } : {}) });

describe("LiveItemStore tool output bounding & concurrent threads", () => {
  test("bounds concurrent high-output tool streams to 8000 UTF-16 units with Unicode safety and per-thread isolation", () => {
    const store = createLiveItemStore();
    store.applyDelta(delta("t0", "turn0", "t0:reply", "assistant_message", "Stable reply"));
    const t0Snapshot = store.itemsOf("t0");

    // 5 concurrent sessions × 2 tools streaming noisy output with emoji + CJK.
    const pad = "x".repeat(480);
    for (let round = 0; round < 80; round++) {
      const chunk = `line-${round}-日志-😀-${pad}\n`;
      for (let t = 1; t <= 5; t++) {
        const tid = `t${t}`;
        for (let k = 0; k < 2; k++) {
          assert.deepEqual(store.applyDelta(delta(tid, `turn${t}`, `${tid}:tool${k}`, "tool_output", chunk)), [tid]);
        }
      }
    }

    // Unrelated thread keeps identical cached snapshot reference (no global copy).
    assert.strictEqual(store.itemsOf("t0"), t0Snapshot);
    assert.ok(store.estimatedBytes() < 200 * 1024);

    for (let t = 1; t <= 5; t++) {
      for (const item of store.itemsOf(`t${t}`)) {
        assert.ok(item.text.length <= LIVE_TOOL_OUTPUT_LIMIT);
        assert.equal(item.truncated, true);
        assert.equal(isWellFormedText(item.text), true);
      }
    }

    // Exact surrogate-pair boundary cut on single oversized delta + sticky truncated.
    store.applyDelta(delta("t6", "turn6", "t6:emoji", "tool_output", `${"😀".repeat(4000)}!`));
    const emojiItem = store.items.get("t6:emoji")!;
    assert.equal(emojiItem.text, `${"😀".repeat(3999)}!`);
    assert.equal(emojiItem.truncated, true);
    assert.equal(isWellFormedText(emojiItem.text), true);

    // Repeating identical tail past 8000 does not trigger redundant thread notifications.
    const repeat = "z".repeat(LIVE_TOOL_OUTPUT_LIMIT);
    store.applyDelta(delta("t6", "turn6", "t6:rep", "tool_output", repeat));
    assert.deepEqual(store.applyDelta(delta("t6", "turn6", "t6:rep", "tool_output", "z")), ["t6"]);
    assert.deepEqual(store.applyDelta(delta("t6", "turn6", "t6:rep", "tool_output", "z")), []);
  });
});

describe("LiveItemStore completion release & placeholders", () => {
  test("keeps live text on empty placeholders and running tools; releases on matching turnId final records", () => {
    const store = createLiveItemStore();

    // Long reply (>128 KiB) stays untruncated; empty placeholders (with phase or empty blocks) never clear it.
    const longReply = "长回复内容🚀\n".repeat(16_000);
    store.applyDelta(delta("t1", "turn1", "a1", "assistant_message", longReply, "final"));
    assert.deepEqual(store.applyOrchestrationEvent(recorded(1, assistant("a1", "t1", "turn1", 1, ""))), []);
    assert.deepEqual(
      store.applyOrchestrationEvent(recorded(2, assistant("a1", "t1", "turn1", 1, "", { phase: "final", blocks: [] }))),
      [],
    );
    // Mismatched turnId must not release live item.
    assert.deepEqual(store.applyOrchestrationEvent(recorded(3, assistant("a1", "t1", "other-turn", 1, "done"))), []);
    assert.equal(store.items.get("a1")?.text, longReply);
    assert.equal(store.items.get("a1")?.truncated, false);

    // Final non-empty record with matching turnId releases immediately.
    assert.deepEqual(store.applyOrchestrationEvent(recorded(4, assistant("a1", "t1", "turn1", 1, longReply))), ["t1"]);
    assert.equal(store.items.has("a1"), false);
    assert.deepEqual(store.applyOrchestrationEvent(recorded(5, assistant("a1", "t1", "turn1", 1, longReply))), []);

    // Blocks-only completion releases live copy even with empty text; reasoning ignores empty placeholder.
    store.applyDelta(delta("t1", "turn1", "a2", "assistant_message", "streaming"));
    assert.deepEqual(
      store.applyOrchestrationEvent(
        recorded(
          6,
          assistant("a2", "t1", "turn1", 2, "", {
            blocks: [{ type: "ui", version: 1, payload: {}, fallbackText: "x" }],
          }),
        ),
      ),
      ["t1"],
    );
    store.applyDelta(delta("t1", "turn1", "r1", "reasoning", "thinking"));
    assert.deepEqual(store.applyOrchestrationEvent(recorded(7, reasoning("r1", "t1", "turn1", 3, ""))), []);
    assert.deepEqual(store.applyOrchestrationEvent(recorded(8, reasoning("r1", "t1", "turn1", 3, "thinking"))), ["t1"]);

    // Running tool_call keeps tool_output; terminal statuses (matching turnId) release immediately.
    store.applyDelta(delta("t1", "turn1", "c1", "tool_output", "out"));
    assert.deepEqual(store.applyOrchestrationEvent(recorded(9, tool("c1", "t1", "turn1", 4, "running"))), []);
    assert.deepEqual(
      store.applyOrchestrationEvent(recorded(10, tool("c1", "t1", "other-turn", 4, "completed", "ok"))),
      [],
    );
    assert.equal(store.items.has("c1"), true);
    assert.deepEqual(store.applyOrchestrationEvent(recorded(11, tool("c1", "t1", "turn1", 4, "failed", "err"))), [
      "t1",
    ]);
    assert.equal(store.items.size, 0);
  });
});

describe("LiveItemStore authoritative live.reset snapshots", () => {
  test("cold subscribe without local prefix accepts full >64 KiB snapshot and continues appending deltas cleanly", () => {
    const store = createLiveItemStore();
    const initialFull = "首订阅完整流式内容🚀\n".repeat(12_000);
    assert.ok(Buffer.byteLength(initialFull) > 64 * 1024);

    assert.deepEqual(
      store.applyLiveReset([
        {
          threadId: "t1",
          turnId: "turn1",
          itemId: "a1",
          kind: "assistant_message",
          text: initialFull,
          phase: "final",
          truncated: false,
        },
      ]),
      ["t1"],
    );
    const snap = store.items.get("a1")!;
    assert.equal(snap.text, initialFull);
    assert.equal(snap.phase, "final");
    assert.equal(snap.truncated, false);

    // Subsequent live.delta appends cleanly onto the authoritative snapshot without duplicating.
    assert.deepEqual(store.applyDelta(delta("t1", "turn1", "a1", "assistant_message", "后续增量。")), ["t1"]);
    const after = store.items.get("a1")!;
    assert.equal(after.text, `${initialFull}后续增量。`);
    assert.equal(after.phase, "final");
    assert.equal(after.truncated, false);
  });

  test("reconnect after >64 KiB repeated-text growth replaces authoritatively without duplicating and preserves phase", () => {
    const store = createLiveItemStore();
    const beforeDisconnect = "x".repeat(67_536);
    store.applyDelta(delta("t1", "turn1", "a1", "assistant_message", beforeDisconnect, "commentary"));

    // >64 KiB of repeated characters added while disconnected; Host sends full retained text.
    const hostFull = `${beforeDisconnect}${"x".repeat(70_000)}!`;
    assert.deepEqual(
      store.applyLiveReset([
        {
          threadId: "t1",
          turnId: "turn1",
          itemId: "a1",
          kind: "assistant_message",
          text: hostFull,
          truncated: false,
        },
      ]),
      ["t1"],
    );
    const restored = store.items.get("a1")!;
    assert.equal(restored.text.length, 137_537);
    assert.equal(restored.text, hostFull);
    assert.equal(restored.phase, "commentary");
    assert.equal(restored.truncated, false);

    // Normal deltas continue seamlessly after recovery.
    assert.deepEqual(store.applyDelta(delta("t1", "turn1", "a1", "assistant_message", "done")), ["t1"]);
    assert.equal(store.items.get("a1")?.text, `${hostFull}done`);
  });

  test("restores 6 concurrent sessions simultaneously with cross-thread isolation and unchanged-thread dedup", () => {
    const store = createLiveItemStore();
    const unchangedText = "保持不变的长回复内容✅\n".repeat(4000);
    store.applyDelta(delta("t1", "turn1", "t1:a1", "assistant_message", unchangedText, "final"));
    store.applyDelta(delta("t2", "turn2", "t2:a1", "assistant_message", "断线前局部"));
    store.applyDelta(delta("t7", "turn7", "t7:gone", "assistant_message", "已完成的旧会话"));
    const t1Ref = store.itemsOf("t1");

    const sixSnapshots: LiveItem[] = [
      {
        threadId: "t1",
        turnId: "turn1",
        itemId: "t1:a1",
        kind: "assistant_message",
        text: unchangedText,
        phase: "final",
        truncated: false,
      },
      {
        threadId: "t2",
        turnId: "turn2",
        itemId: "t2:a1",
        kind: "assistant_message",
        text: `断线前局部${"新增内容汉字".repeat(12_000)}`,
        truncated: false,
      },
      {
        threadId: "t3",
        turnId: "turn3",
        itemId: "t3:r1",
        kind: "reasoning",
        text: "深度推理过程😀\n".repeat(6000),
        truncated: false,
      },
      {
        threadId: "t4",
        turnId: "turn4",
        itemId: "t4:a1",
        kind: "assistant_message",
        text: "会话四长输出\n".repeat(10_000),
        phase: "commentary",
        truncated: false,
      },
      {
        threadId: "t5",
        turnId: "turn5",
        itemId: "t5:c1",
        kind: "tool_output",
        text: `😀${"q".repeat(LIVE_TOOL_OUTPUT_LIMIT + 50)}`,
        truncated: false,
      },
      {
        threadId: "t6",
        turnId: "turn6",
        itemId: "t6:a1",
        kind: "assistant_message",
        text: "会话六正文\n".repeat(9000),
        truncated: false,
      },
    ];

    const changed = store.applyLiveReset(sixSnapshots);
    // t1 is byte-for-byte unchanged so it keeps its cached itemsOf reference and is omitted from changed.
    assert.deepEqual(new Set(changed), new Set(["t2", "t3", "t4", "t5", "t6", "t7"]));
    assert.strictEqual(store.itemsOf("t1"), t1Ref);
    assert.equal(store.itemsOf("t7").length, 0);

    for (const id of ["t1", "t2", "t3", "t4", "t5", "t6"]) {
      assert.equal(store.itemsOf(id).length, 1);
      assert.equal(store.itemsOf(id)[0]!.threadId, id);
    }
    const toolSnap = store.items.get("t5:c1")!;
    assert.equal(toolSnap.text, "q".repeat(LIVE_TOOL_OUTPUT_LIMIT));
    assert.equal(toolSnap.truncated, true);
    assert.equal(isWellFormedText(toolSnap.text), true);
  });

  test("honestly preserves truncated flag from older Host or limit-capped items without guessing", () => {
    const store = createLiveItemStore();

    // Local has prefix, older Host sends truncated tail: never guesses/stitches, preserves truncated=true.
    store.applyDelta(delta("t1", "turn1", "a1", "assistant_message", "local-prefix-abcdef", "final"));
    assert.deepEqual(
      store.applyLiveReset([
        {
          threadId: "t1",
          turnId: "turn1",
          itemId: "a1",
          kind: "assistant_message",
          text: "cdef-older-host-tail",
          truncated: true,
        },
      ]),
      ["t1"],
    );
    const legacy = store.items.get("a1")!;
    assert.equal(legacy.text, "cdef-older-host-tail");
    assert.equal(legacy.phase, "final");
    assert.equal(legacy.truncated, true);

    // Subsequent delta keeps truncated=true (sticky).
    store.applyDelta(delta("t1", "turn1", "a1", "assistant_message", "+more"));
    assert.equal(store.items.get("a1")?.text, "cdef-older-host-tail+more");
    assert.equal(store.items.get("a1")?.truncated, true);

    // Assistant/reasoning exceeding ITEM_TEXT_MAX_LENGTH (1,000,000 UTF-16) stays bounded, Unicode-safe, truncated=true.
    store.applyDelta(delta("t2", "turn2", "r1", "reasoning", "a".repeat(600_000)));
    assert.equal(store.items.get("r1")?.truncated, false);
    store.applyDelta(delta("t2", "turn2", "r1", "reasoning", `😀${"b".repeat(500_000)}`));
    const capped = store.items.get("r1")!;
    assert.equal(capped.text.length, ITEM_TEXT_MAX_LENGTH);
    assert.equal(capped.truncated, true);
    assert.equal(isWellFormedText(capped.text), true);

    // Reconnect snapshot already carrying truncated=true at Host limit preserves truncated=true.
    store.applyLiveReset([
      {
        threadId: "t2",
        turnId: "turn2",
        itemId: "r1",
        kind: "reasoning",
        text: capped.text,
        truncated: true,
      },
    ]);
    assert.equal(store.items.get("r1")?.truncated, true);
    assert.equal(store.items.get("r1")?.text.length, ITEM_TEXT_MAX_LENGTH);
  });
});

describe("LiveItemStore lifecycle & conversationRows integration", () => {
  test("cleans up on turn.completed, delete, rollback, contextCleared, orchestration.reset, and clear", () => {
    const store = createLiveItemStore();
    const activeReply = "active-line\n".repeat(7000);
    store.applyDelta(delta("t1", "turn1", "t1:a1", "assistant_message", activeReply));
    store.applyDelta(delta("t1", "turn0", "t1:old", "reasoning", "old"));
    store.applyDelta(delta("t2", "turn2", "t2:a1", "tool_output", "logs"));
    store.applyDelta(delta("t3", "turn3", "t3:a1", "assistant_message", "del"));

    // orchestration.reset prunes deleted threads & inactive turns while preserving active turns until live.reset.
    const changed = store.reconcileOrchestrationReset(
      new Map([
        ["t1", {}],
        ["t2", {}],
      ]),
      new Map([
        ["t1", { id: "turn1" }],
        ["t2", { id: "turn2" }],
      ]),
    );
    assert.deepEqual(new Set(changed), new Set(["t1", "t3"]));
    assert.equal(store.items.get("t1:a1")?.text, activeReply);
    assert.equal(store.items.has("t1:old"), false);
    assert.equal(store.itemsOf("t3").length, 0);

    // Subsequent authoritative live.reset updates t1 and leaves unchanged t2 untouched.
    const grown = `${activeReply}tail!\n`;
    assert.deepEqual(
      store.applyLiveReset([
        {
          threadId: "t1",
          turnId: "turn1",
          itemId: "t1:a1",
          kind: "assistant_message",
          text: grown,
          truncated: false,
        },
        { threadId: "t2", turnId: "turn2", itemId: "t2:a1", kind: "tool_output", text: "logs", truncated: false },
      ]),
      ["t1"],
    );
    assert.equal(store.items.get("t1:a1")?.text, grown);
    assert.equal(store.items.get("t1:a1")?.truncated, false);

    // turn.completed / thread.rolledBack / thread.contextCleared / thread.deleted / clear.
    assert.deepEqual(
      store.applyOrchestrationEvent({
        sequence: 1,
        eventId: "e1",
        commandId: null,
        occurredAt: 1,
        type: "turn.completed",
        payload: {
          threadId: "t1",
          turnId: "turn1",
          status: "completed",
          error: null,
          usage: null,
          completedAt: 1,
          nativeAnchor: null,
        },
      }),
      ["t1"],
    );
    assert.deepEqual(
      store.applyOrchestrationEvent({
        sequence: 2,
        eventId: "e2",
        commandId: null,
        occurredAt: 2,
        type: "thread.rolledBack",
        payload: {
          threadId: "t2",
          fromTurnOrdinal: 1,
          fromOrdinal: 1,
          conversations: [],
          contextClearPending: false,
          promoted: [],
          lastTaskNumber: null,
          rolledBackAt: 2,
        },
      }),
      ["t2"],
    );
    store.applyDelta(delta("t4", "turn4", "t4:a1", "assistant_message", "ctx"));
    assert.deepEqual(
      store.applyOrchestrationEvent({
        sequence: 3,
        eventId: "e3",
        commandId: null,
        occurredAt: 3,
        type: "thread.contextCleared",
        payload: { threadId: "t4", clearedAt: 3 },
      }),
      ["t4"],
    );
    store.applyDelta(delta("t5", "turn5", "t5:a1", "assistant_message", "gone"));
    assert.deepEqual(
      store.applyOrchestrationEvent({
        sequence: 4,
        eventId: "e4",
        commandId: null,
        occurredAt: 4,
        type: "thread.deleted",
        payload: { threadId: "t5" },
      }),
      ["t5"],
    );
    store.applyDelta(delta("t6", "turn6", "t6:a1", "assistant_message", "last"));
    assert.deepEqual(store.clear(), ["t6"]);
    assert.equal(store.items.size, 0);
  });

  test("placeholder -> deltas -> full live.reset -> delta -> final item.recorded transitions without duplicate or empty flash", () => {
    const store = createLiveItemStore();
    const memo = createRowSourceMemo();
    const runningTurn: Turn = {
      id: "turn1",
      threadId: "t1",
      ordinal: 1,
      status: "running",
      workspaceId: "w1",
      workspaceVersion: 1,
      requestedBy: "user",
      model: MODEL,
      freshContext: false,
      undoneAt: null,
      handoff: null,
      checklist: null,
      taskId: null,
      generation: null,
      guest: null,
      nativeTurnId: null,
      interruptRequestedAt: null,
      error: null,
      usage: null,
      createdAt: 1,
      startedAt: 1,
      completedAt: null,
    };
    let state = fromHistory({
      sequence: 1,
      threadId: "t1",
      turns: [runningTurn],
      items: [user("u1", "t1", "turn1", 1), tool("c1", "t1", "turn1", 2, "running")],
      requests: [],
      hasMore: false,
    });

    const project = () => {
      const live = store.itemsOf("t1");
      const entries = orderedEntries(state);
      memo([state], state, () => ({ state, entries, tasks: [], pending: [], clearPending: false, queue: [] }), live);
      return conversationRows(state, live, entries, []);
    };

    // Tool streams >8000 chars, then completes and falls back to persisted output.
    store.applyDelta(delta("t1", "turn1", "c1", "tool_output", "log\n".repeat(3000)));
    const toolRow = project().find((r) => r.kind === "item" && r.item.id === "c1");
    assert.equal(toolRow?.kind === "item" ? toolRow.liveOutput?.length : 0, LIVE_TOOL_OUTPUT_LIMIT);

    const toolDone = recorded(2, tool("c1", "t1", "turn1", 2, "completed", "…2k"));
    state = applyConversationEvent(state, toolDone);
    store.applyOrchestrationEvent(toolDone);
    const doneRow = project().find((r) => r.kind === "item" && r.item.id === "c1");
    assert.equal(doneRow?.kind === "item" ? doneRow.liveOutput : "x", null);

    // Assistant streams >64 KiB, empty placeholder arrives, authoritative live.reset + delta continues, final record settles.
    const prefix = "段落内容✨\n".repeat(8000);
    store.applyDelta(delta("t1", "turn1", "a1", "assistant_message", prefix, "final"));
    const placeholder = recorded(3, assistant("a1", "t1", "turn1", 3, "", { phase: "final" }));
    state = applyConversationEvent(state, placeholder);
    assert.deepEqual(store.applyOrchestrationEvent(placeholder), []);

    const afterReset = `${prefix}重连补齐内容。\n`;
    store.applyLiveReset([
      {
        threadId: "t1",
        turnId: "turn1",
        itemId: "a1",
        kind: "assistant_message",
        text: afterReset,
        phase: "final",
        truncated: false,
      },
    ]);
    store.applyDelta(delta("t1", "turn1", "a1", "assistant_message", "收尾。\n"));
    const full = `${afterReset}收尾。\n`;
    const liveRows = project().filter((r) => r.key === "a1");
    assert.equal(liveRows.length, 1);
    assert.equal(liveRows[0]?.kind === "live" ? liveRows[0].live.text : "", full);
    assert.equal(liveRows[0]?.kind === "live" ? liveRows[0].live.truncated : true, false);

    const finalEv = recorded(4, assistant("a1", "t1", "turn1", 3, full, { phase: "final" }));
    state = applyConversationEvent(state, finalEv);
    store.applyOrchestrationEvent(finalEv);
    assert.equal(store.items.size, 0);
    const settled = project().filter((r) => r.key === "a1");
    assert.equal(settled.length, 1);
    assert.equal(
      settled[0]?.kind === "item" && settled[0].item.kind === "assistant_message" ? settled[0].item.text : "",
      full,
    );
  });
});
