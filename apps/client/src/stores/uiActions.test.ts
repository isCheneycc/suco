import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  FORBIDDEN_UI_ACTION_IDS,
  type Item,
  type QueueEntry,
  type QueueRestoreEntry,
  type UiSubmittedActionRef,
} from "@suco/protocol";
import {
  buildUiSubmittedActionRef,
  collectSubmittedUiActionsFromItems,
  collectSubmittedUiActionsFromQueue,
  isThreadWritableForUiAction,
  isUiActionRestoreConflictReason,
  isUiActionSubmittedInProjection,
  PendingUiActionTracker,
  restoreQueueBatchesWithConflictIsolation,
  uiSubmittedActionKey,
  validateUiActionMessageText,
} from "./uiActions.ts";
import {
  compileUiBlockCached,
  createUiBlockStateStore,
  evaluateUiRenderSnapshot,
  formatUiButtonSubmitMessageStrict,
  uiBlockStateKey,
} from "./uiBlockRuntime.ts";

function userItem(id: string, ordinal: number, uiAction?: UiSubmittedActionRef): Item {
  return {
    id,
    threadId: "t1",
    turnId: "turn-1",
    ordinal,
    createdAt: ordinal,
    updatedAt: ordinal,
    kind: "user_message",
    text: "Submit",
    resources: [],
    origin: "user",
    taskId: null,
    references: [],
    ...(uiAction !== undefined ? { uiAction } : {}),
  };
}

function assistantItem(id: string, ordinal: number): Item {
  return {
    id,
    threadId: "t1",
    turnId: "turn-1",
    ordinal,
    createdAt: ordinal,
    updatedAt: ordinal,
    kind: "assistant_message",
    text: "Here is a card",
  };
}

function queueEntry(id: string, position: number, uiAction?: UiSubmittedActionRef): QueueEntry {
  return {
    id,
    threadId: "t1",
    text: "Queued submit",
    resources: [],
    position,
    steering: false,
    preparing: false,
    pausedAt: null,
    pauseReason: null,
    origin: "user",
    taskId: null,
    generation: null,
    references: [],
    guest: null,
    createdAt: position,
    ...(uiAction !== undefined ? { uiAction } : {}),
  };
}

function restoreEntry(id: string, position: number, uiAction?: UiSubmittedActionRef): QueueRestoreEntry {
  return {
    messageId: id,
    text: `msg-${id}`,
    resources: [],
    references: [],
    position,
    pauseReason: null,
    ...(uiAction !== undefined ? { uiAction } : {}),
  };
}

describe("uiActions key & projection queries", () => {
  const refFence0: UiSubmittedActionRef = {
    sourceItemId: "a1",
    source: "fence",
    blockIndex: 0,
    actionId: "confirm",
  };
  const refFence1: UiSubmittedActionRef = {
    sourceItemId: "a1",
    source: "fence",
    blockIndex: 1,
    actionId: "confirm",
  };
  const refBlock0: UiSubmittedActionRef = {
    sourceItemId: "a1",
    source: "block",
    blockIndex: 0,
    actionId: "confirm",
  };

  test("uiSubmittedActionKey matches Host NUL-delimited 4-tuple and distinguishes source/blockIndex", () => {
    assert.equal(uiSubmittedActionKey(refFence0), ["a1", "fence", "0", "confirm"].join("\x00"));
    assert.notEqual(uiSubmittedActionKey(refFence0), uiSubmittedActionKey(refFence1));
    assert.notEqual(uiSubmittedActionKey(refFence0), uiSubmittedActionKey(refBlock0));
  });

  test("collectSubmittedUiActionsFromItems memoizes by immutable Map reference and updates on replacement", () => {
    assert.equal(collectSubmittedUiActionsFromItems(undefined).size, 0);
    assert.equal(collectSubmittedUiActionsFromItems(new Map()).size, 0);

    const map1 = new Map<string, Item>([
      ["a1", assistantItem("a1", 1)],
      ["u1", userItem("u1", 2)],
      ["u2", userItem("u2", 3, refFence0)],
    ]);
    const set1a = collectSubmittedUiActionsFromItems(map1);
    const set1b = collectSubmittedUiActionsFromItems(map1);
    assert.equal(set1a, set1b, "same immutable Map hits WeakMap memoization");
    assert.equal(set1a.has(uiSubmittedActionKey(refFence0)), true);
    assert.equal(set1a.has(uiSubmittedActionKey(refFence1)), false);
    assert.equal(set1a.has(uiSubmittedActionKey(refBlock0)), false);

    // Immutable replacement (e.g. rollback removes u2) immediately produces a fresh Set.
    const mapAfterRollback = new Map<string, Item>([
      ["a1", assistantItem("a1", 1)],
      ["u1", userItem("u1", 2)],
    ]);
    const set2 = collectSubmittedUiActionsFromItems(mapAfterRollback);
    assert.equal(set2.size, 0);
    assert.equal(set2.has(uiSubmittedActionKey(refFence0)), false);
  });

  test("collectSubmittedUiActionsFromQueue memoizes by immutable array reference and reflects queue changes", () => {
    assert.equal(collectSubmittedUiActionsFromQueue(undefined).size, 0);
    assert.equal(collectSubmittedUiActionsFromQueue([]).size, 0);

    const q1: readonly QueueEntry[] = [queueEntry("q1", 1), queueEntry("q2", 2, refBlock0)];
    const s1a = collectSubmittedUiActionsFromQueue(q1);
    const s1b = collectSubmittedUiActionsFromQueue(q1);
    assert.equal(s1a, s1b, "same immutable queue array hits WeakMap memoization");
    assert.equal(s1a.has(uiSubmittedActionKey(refBlock0)), true);
    assert.equal(s1a.has(uiSubmittedActionKey(refFence0)), false);

    // Withdrawing q2 replaces the array and clears submitted status immediately.
    const qAfterWithdraw: readonly QueueEntry[] = [queueEntry("q1", 1)];
    const s2 = collectSubmittedUiActionsFromQueue(qAfterWithdraw);
    assert.equal(s2.size, 0);
  });

  test("isUiActionSubmittedInProjection checks items and queue jointly without cross-block collision", () => {
    const items = new Map<string, Item>([["u1", userItem("u1", 2, refFence0)]]);
    const queue: readonly QueueEntry[] = [queueEntry("q1", 1, refBlock0)];

    assert.equal(isUiActionSubmittedInProjection(items, queue, refFence0), true);
    assert.equal(isUiActionSubmittedInProjection(items, queue, refBlock0), true);
    assert.equal(isUiActionSubmittedInProjection(items, queue, refFence1), false);
    assert.equal(isUiActionSubmittedInProjection(undefined, queue, refBlock0), true);
    assert.equal(isUiActionSubmittedInProjection(items, undefined, refFence0), true);
    assert.equal(isUiActionSubmittedInProjection(undefined, undefined, refFence0), false);
  });
});

describe("uiActions guards", () => {
  test("isThreadWritableForUiAction allows only existing unarchived threads", () => {
    assert.equal(isThreadWritableForUiAction(undefined), false);
    assert.equal(isThreadWritableForUiAction({ archivedAt: null }), true);
    assert.equal(isThreadWritableForUiAction({ archivedAt: 1_700_000_000_000 }), false);
  });

  test("validateUiActionMessageText distinguishes empty, leading slash commands, and mid-sentence paths", () => {
    assert.equal(validateUiActionMessageText(""), "empty");
    assert.equal(validateUiActionMessageText("   \n\t  "), "empty");
    assert.equal(validateUiActionMessageText("/goal clear"), "slash_command");
    assert.equal(validateUiActionMessageText("   /clear"), "slash_command");
    assert.equal(validateUiActionMessageText("\n/side topic"), "slash_command");
    assert.equal(validateUiActionMessageText("采用 /src/app.ts 方案"), "ok");
    assert.equal(validateUiActionMessageText("Deploy to /var/www/app"), "ok");
  });

  test("buildUiSubmittedActionRef enforces streaming, recordedOnly, itemId, source bounds, and all 13 FORBIDDEN_UI_ACTION_IDS", () => {
    assert.deepEqual(
      buildUiSubmittedActionRef({
        itemId: "item-1",
        source: "fence",
        blockIndex: 0,
        actionId: "apply_plan.v1-ok",
      }),
      {
        sourceItemId: "item-1",
        source: "fence",
        blockIndex: 0,
        actionId: "apply_plan.v1-ok",
      },
    );

    // Upper boundary checks: fence allows 0..3, block allows 0..7.
    assert.notEqual(
      buildUiSubmittedActionRef({ itemId: "item-1", source: "fence", blockIndex: 3, actionId: "a" }),
      null,
    );
    assert.equal(buildUiSubmittedActionRef({ itemId: "item-1", source: "fence", blockIndex: 4, actionId: "a" }), null);
    assert.notEqual(
      buildUiSubmittedActionRef({ itemId: "item-1", source: "block", blockIndex: 7, actionId: "a" }),
      null,
    );
    assert.equal(buildUiSubmittedActionRef({ itemId: "item-1", source: "block", blockIndex: 8, actionId: "a" }), null);

    // SF-4 & read-only protections: streaming or recordedOnly always return null.
    assert.equal(
      buildUiSubmittedActionRef({
        itemId: "item-1",
        source: "fence",
        blockIndex: 0,
        actionId: "confirm",
        streaming: true,
      }),
      null,
    );
    assert.equal(
      buildUiSubmittedActionRef({
        itemId: "item-1",
        source: "fence",
        blockIndex: 0,
        actionId: "confirm",
        recordedOnly: true,
      }),
      null,
    );

    // S5: every reserved key in FORBIDDEN_UI_ACTION_IDS (all 13) is rejected.
    assert.equal(FORBIDDEN_UI_ACTION_IDS.size, 13);
    for (const forbidden of FORBIDDEN_UI_ACTION_IDS) {
      assert.equal(
        buildUiSubmittedActionRef({ itemId: "item-1", source: "fence", blockIndex: 0, actionId: forbidden }),
        null,
        `expected reserved actionId "${forbidden}" to be rejected`,
      );
    }

    // Invalid itemId / blockIndex / actionId cases.
    assert.equal(
      buildUiSubmittedActionRef({ itemId: undefined, source: "fence", blockIndex: 0, actionId: "ok" }),
      null,
    );
    assert.equal(buildUiSubmittedActionRef({ itemId: "   ", source: "fence", blockIndex: 0, actionId: "ok" }), null);
    assert.equal(
      buildUiSubmittedActionRef({ itemId: "bad\0id", source: "fence", blockIndex: 0, actionId: "ok" }),
      null,
    );
    assert.equal(
      buildUiSubmittedActionRef({ itemId: "x".repeat(129), source: "fence", blockIndex: 0, actionId: "ok" }),
      null,
    );
    assert.equal(
      buildUiSubmittedActionRef({ itemId: "item-1", source: "fence", blockIndex: -1, actionId: "ok" }),
      null,
    );
    assert.equal(
      buildUiSubmittedActionRef({ itemId: "item-1", source: "fence", blockIndex: 1.5, actionId: "ok" }),
      null,
    );
    assert.equal(
      buildUiSubmittedActionRef({ itemId: "item-1", source: "fence", blockIndex: Number.NaN, actionId: "ok" }),
      null,
    );
    assert.equal(buildUiSubmittedActionRef({ itemId: "item-1", source: "fence", blockIndex: 0, actionId: "" }), null);
    assert.equal(
      buildUiSubmittedActionRef({ itemId: "item-1", source: "fence", blockIndex: 0, actionId: "_leading" }),
      null,
    );
    assert.equal(
      buildUiSubmittedActionRef({ itemId: "item-1", source: "fence", blockIndex: 0, actionId: "bad space" }),
      null,
    );
    assert.equal(
      buildUiSubmittedActionRef({ itemId: "item-1", source: "fence", blockIndex: 0, actionId: "a".repeat(65) }),
      null,
    );
    assert.notEqual(
      buildUiSubmittedActionRef({ itemId: "item-1", source: "fence", blockIndex: 0, actionId: "a".repeat(64) }),
      null,
    );
  });

  test("Stage 3b (M3 + S1): strict submit formatting rejects blank templates and streaming owner=undefined stays local with null stateKey", () => {
    const compiled = compileUiBlockCached(
      JSON.stringify({
        version: 1,
        initialState: { note: "", cmd: "/goal clear", choice: "A" },
        root: {
          type: "stack",
          children: [
            {
              type: "button",
              label: "Blank",
              action: { kind: "submit", actionId: "blank_act", message: "{{note}}", payloadKeys: ["choice"] },
            },
            {
              type: "button",
              label: "Slash",
              action: { kind: "submit", actionId: "slash_act", message: "{{cmd}}" },
            },
            {
              type: "button",
              label: "Valid",
              action: { kind: "submit", actionId: "valid_act", message: "采用 /src/{{choice}}.ts 方案" },
            },
          ],
        },
      }),
    );
    assert.equal(compiled.ok, true);
    if (!compiled.ok) return;
    assert.equal(compiled.doc.root.type, "stack");
    if (compiled.doc.root.type !== "stack") return;
    const [bBlank, bSlash, bValid] = compiled.doc.root.children;
    assert.equal(bBlank?.type, "button");
    assert.equal(bSlash?.type, "button");
    assert.equal(bValid?.type, "button");
    if (bBlank?.type !== "button" || bSlash?.type !== "button" || bValid?.type !== "button") return;
    if (bBlank.action.kind !== "submit" || bSlash.action.kind !== "submit" || bValid.action.kind !== "submit") {
      return;
    }

    const snap = evaluateUiRenderSnapshot(compiled.doc, compiled.doc.initialState);
    assert.equal(formatUiButtonSubmitMessageStrict(bBlank.action, snap, compiled.doc.initialState), "");
    assert.equal(
      validateUiActionMessageText(formatUiButtonSubmitMessageStrict(bBlank.action, snap, compiled.doc.initialState)),
      "empty",
    );
    assert.equal(
      validateUiActionMessageText(formatUiButtonSubmitMessageStrict(bSlash.action, snap, compiled.doc.initialState)),
      "slash_command",
    );
    const validMsg = formatUiButtonSubmitMessageStrict(bValid.action, snap, compiled.doc.initialState);
    assert.equal(validMsg, "采用 /src/A.ts 方案");
    assert.equal(validateUiActionMessageText(validMsg), "ok");

    // S1 (SF-4 closure): streaming fences pass owner=undefined -> stateKey=null, never polluting shared state store.
    const streamingKey = uiBlockStateKey("t1", undefined, "fence", 0);
    assert.equal(streamingKey, null);
    const store = createUiBlockStateStore(8);
    store.set(streamingKey, { choice: "B" }, new Set(["choice"]));
    assert.equal(store.size(), 0);
    const formalKey = uiBlockStateKey("t1", "item-final", "fence", 0);
    assert.ok(formalKey !== null);
    assert.deepEqual(store.load(formalKey, compiled.doc), compiled.doc.initialState);
  });
});

describe("restoreQueueBatchesWithConflictIsolation (S4)", () => {
  test("isUiActionRestoreConflictReason matches only permanent UI action conflict codes", () => {
    assert.equal(isUiActionRestoreConflictReason("ui_action_already_submitted"), true);
    assert.equal(isUiActionRestoreConflictReason("ui_action_invalid"), true);
    assert.equal(isUiActionRestoreConflictReason("connection_lost"), false);
    assert.equal(isUiActionRestoreConflictReason("permission_mode_changed"), false);
    assert.equal(isUiActionRestoreConflictReason(null), false);
    assert.equal(isUiActionRestoreConflictReason(undefined), false);
  });

  test("skips a conflicting single-entry batch and continues later batches", async () => {
    const dispatched: { ids: string[]; atEnd: boolean }[] = [];
    const result = await restoreQueueBatchesWithConflictIsolation({
      batches: [[restoreEntry("c1", 1)], [restoreEntry("ok1", 2)]],
      atEnd: true,
      isCurrent: () => true,
      dispatchBatch: async (entries, atEnd) => {
        dispatched.push({ ids: entries.map((e) => e.messageId), atEnd });
        if (entries.some((e) => e.messageId === "c1")) {
          throw { reason: "ui_action_already_submitted" };
        }
      },
      getConflictReason: (err) => (err as { reason?: string }).reason ?? null,
    });
    assert.deepEqual(result, { status: "completed", restoredCount: 1, skippedConflictCount: 1 });
    assert.deepEqual(dispatched, [
      { ids: ["c1"], atEnd: true },
      { ids: ["ok1"], atEnd: true },
    ]);
  });

  test("splits a conflicting multi-entry batch into per-entry restores in original order with atEnd=true", async () => {
    const dispatched: { ids: string[]; atEnd: boolean }[] = [];
    const result = await restoreQueueBatchesWithConflictIsolation({
      batches: [[restoreEntry("p1", 1), restoreEntry("conflict", 2), restoreEntry("p2", 3)]],
      atEnd: false,
      isCurrent: () => true,
      dispatchBatch: async (entries, atEnd) => {
        dispatched.push({ ids: entries.map((e) => e.messageId), atEnd });
        if (entries.some((e) => e.messageId === "conflict")) {
          throw { reason: "ui_action_invalid" };
        }
      },
      getConflictReason: (err) => (err as { reason?: string }).reason ?? null,
    });
    assert.deepEqual(result, { status: "completed", restoredCount: 2, skippedConflictCount: 1 });
    assert.deepEqual(dispatched, [
      { ids: ["p1", "conflict", "p2"], atEnd: false },
      { ids: ["p1"], atEnd: true },
      { ids: ["conflict"], atEnd: true },
      { ids: ["p2"], atEnd: true },
    ]);
  });

  test("stops on non-conflict network errors during split fallback and returns exact un-restored non-conflict remainingIds", async () => {
    const networkErr = new Error("connection lost");
    const result = await restoreQueueBatchesWithConflictIsolation({
      batches: [[restoreEntry("p1", 1), restoreEntry("conflict", 2), restoreEntry("p2", 3)], [restoreEntry("p3", 4)]],
      atEnd: false,
      isCurrent: () => true,
      dispatchBatch: async (entries) => {
        if (entries.some((e) => e.messageId === "conflict")) {
          throw { reason: "ui_action_already_submitted" };
        }
        if (entries.some((e) => e.messageId === "p2")) {
          throw networkErr;
        }
      },
      getConflictReason: (err) => (err && typeof err === "object" && "reason" in err ? String(err.reason) : null),
    });
    assert.deepEqual(result, {
      status: "failed",
      error: networkErr,
      remainingIds: ["p2", "p3"],
      restoredCount: 1,
      skippedConflictCount: 1,
      retryAtEnd: true,
    });
  });

  test("aborts cleanly without failing when isCurrent flips false mid-restore", async () => {
    let alive = true;
    const result = await restoreQueueBatchesWithConflictIsolation({
      batches: [[restoreEntry("p1", 1)], [restoreEntry("p2", 2)]],
      atEnd: true,
      isCurrent: () => alive,
      dispatchBatch: async () => {
        alive = false;
      },
      getConflictReason: () => null,
    });
    assert.deepEqual(result, { status: "aborted" });
  });
});

describe("PendingUiActionTracker", () => {
  test("manages per-thread locks, prevents duplicates, and supports deleteThread/retainThreads/clear", () => {
    const tracker = new PendingUiActionTracker();
    assert.equal(tracker.size, 0);
    assert.equal(tracker.has("t1", "k1"), false);
    assert.equal(tracker.begin("", "k1"), false);
    assert.equal(tracker.begin("t1", ""), false);

    assert.equal(tracker.begin("t1", "k1"), true);
    assert.equal(tracker.begin("t1", "k1"), false, "duplicate begin is rejected while in flight");
    assert.equal(tracker.begin("t1", "k2"), true);
    assert.equal(tracker.begin("t2", "k1"), true);
    assert.equal(tracker.size, 3);
    assert.equal(tracker.has("t1", "k1"), true);
    assert.equal(tracker.has("t1", "k2"), true);
    assert.equal(tracker.has("t2", "k1"), true);

    assert.equal(tracker.end("t1", "k1"), true);
    assert.equal(tracker.end("t1", "k1"), false);
    assert.equal(tracker.has("t1", "k1"), false);
    assert.equal(tracker.size, 2);

    // Re-acquiring after end succeeds.
    assert.equal(tracker.begin("t1", "k1"), true);
    assert.equal(tracker.size, 3);

    // deleteThread removes only that thread's entries.
    assert.equal(tracker.deleteThread("missing"), 0);
    assert.equal(tracker.deleteThread("t1"), 2);
    assert.equal(tracker.size, 1);
    assert.equal(tracker.has("t1", "k1"), false);
    assert.equal(tracker.has("t2", "k1"), true);

    // retainThreads keeps live threads and drops stale ones.
    assert.equal(tracker.begin("t3", "k3"), true);
    assert.equal(tracker.begin("t4", "k4"), true);
    assert.equal(tracker.retainThreads(new Set(["t2", "t4"])), 1);
    assert.equal(tracker.size, 2);
    assert.equal(tracker.has("t2", "k1"), true);
    assert.equal(tracker.has("t3", "k3"), false);
    assert.equal(tracker.has("t4", "k4"), true);

    // clear resets everything cleanly.
    assert.equal(tracker.clear(), true);
    assert.equal(tracker.clear(), false);
    assert.equal(tracker.size, 0);
    assert.equal(tracker.has("t2", "k1"), false);
  });
});
