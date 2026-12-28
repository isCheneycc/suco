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
  collectSubmittedUiActionIdsForBlock,
  collectSubmittedUiActionsFromItems,
  collectSubmittedUiActionsFromQueue,
  isThreadWritableForUiAction,
  isUiActionRestoreConflictReason,
  isUiActionSubmittedInProjection,
  PendingUiActionTracker,
  restoreQueueBatchesWithConflictIsolation,
  uiSubmittedActionKey,
  validateUiActionMessageText,
  withdrawQueueEntries,
} from "./uiActions.ts";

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
        source: "openuiFence",
        blockIndex: 0,
        actionId: "apply_plan.v1-ok",
      }),
      {
        sourceItemId: "item-1",
        source: "openuiFence",
        blockIndex: 0,
        actionId: "apply_plan.v1-ok",
      },
    );

    for (const source of ["fence", "block"] as const) {
      assert.equal(buildUiSubmittedActionRef({ itemId: "item-1", source, blockIndex: 0, actionId: "a" }), null);
    }
    assert.notEqual(
      buildUiSubmittedActionRef({ itemId: "item-1", source: "openuiFence", blockIndex: 3, actionId: "a" }),
      null,
    );
    assert.equal(
      buildUiSubmittedActionRef({ itemId: "item-1", source: "openuiFence", blockIndex: 4, actionId: "a" }),
      null,
    );

    // SF-4 & read-only protections: streaming or recordedOnly always return null.
    assert.equal(
      buildUiSubmittedActionRef({
        itemId: "item-1",
        source: "openuiFence",
        blockIndex: 0,
        actionId: "confirm",
        streaming: true,
      }),
      null,
    );
    assert.equal(
      buildUiSubmittedActionRef({
        itemId: "item-1",
        source: "openuiFence",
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
        buildUiSubmittedActionRef({ itemId: "item-1", source: "openuiFence", blockIndex: 0, actionId: forbidden }),
        null,
        `expected reserved actionId "${forbidden}" to be rejected`,
      );
    }

    // Invalid itemId / blockIndex / actionId cases.
    assert.equal(
      buildUiSubmittedActionRef({ itemId: undefined, source: "openuiFence", blockIndex: 0, actionId: "ok" }),
      null,
    );
    assert.equal(
      buildUiSubmittedActionRef({ itemId: "   ", source: "openuiFence", blockIndex: 0, actionId: "ok" }),
      null,
    );
    assert.equal(
      buildUiSubmittedActionRef({ itemId: "bad\0id", source: "openuiFence", blockIndex: 0, actionId: "ok" }),
      null,
    );
    assert.equal(
      buildUiSubmittedActionRef({ itemId: "x".repeat(129), source: "openuiFence", blockIndex: 0, actionId: "ok" }),
      null,
    );
    assert.equal(
      buildUiSubmittedActionRef({ itemId: "item-1", source: "openuiFence", blockIndex: -1, actionId: "ok" }),
      null,
    );
    assert.equal(
      buildUiSubmittedActionRef({ itemId: "item-1", source: "openuiFence", blockIndex: 1.5, actionId: "ok" }),
      null,
    );
    assert.equal(
      buildUiSubmittedActionRef({ itemId: "item-1", source: "openuiFence", blockIndex: Number.NaN, actionId: "ok" }),
      null,
    );
    assert.equal(
      buildUiSubmittedActionRef({ itemId: "item-1", source: "openuiFence", blockIndex: 0, actionId: "" }),
      null,
    );
    assert.equal(
      buildUiSubmittedActionRef({ itemId: "item-1", source: "openuiFence", blockIndex: 0, actionId: "_leading" }),
      null,
    );
    assert.equal(
      buildUiSubmittedActionRef({ itemId: "item-1", source: "openuiFence", blockIndex: 0, actionId: "bad space" }),
      null,
    );
    assert.equal(
      buildUiSubmittedActionRef({ itemId: "item-1", source: "openuiFence", blockIndex: 0, actionId: "a".repeat(65) }),
      null,
    );
    assert.notEqual(
      buildUiSubmittedActionRef({ itemId: "item-1", source: "openuiFence", blockIndex: 0, actionId: "a".repeat(64) }),
      null,
    );
  });
});

test("withdrawal keeps acknowledged entries for undo and unconfirmed legacy text for recovery", async () => {
  const legacy = { sourceItemId: "a", source: "fence", blockIndex: 0, actionId: "send" } as const;
  const plain = queueEntry("plain", 1);
  const confirmed = queueEntry("confirmed", 2, legacy);
  const lost = { ...queueEntry("lost", 3, { ...legacy, source: "block" }), text: "  未确认的正文  " };
  const untouched = queueEntry("untouched", 4, legacy);
  const result = await withdrawQueueEntries(
    [plain, confirmed, lost, untouched],
    () => true,
    async (entry, requireReceipt) => {
      assert.notEqual(entry, untouched);
      assert.equal(requireReceipt, entry !== plain);
      if (entry === lost) return "unknown";
      return "done";
    },
  );
  assert.deepEqual(result, { removed: [plain, confirmed], uncertainTexts: [lost.text] });
});

test("withdrawal skips only entry-level rejections and stops on permission or transport failure", async () => {
  const legacy = { sourceItemId: "a", source: "fence", blockIndex: 0, actionId: "send" } as const;
  for (const refused of [null, "permission_mode_changed", "thread_archived"]) {
    const entries = [
      queueEntry("message_not_found", 1),
      queueEntry("message_steering", 2, legacy),
      queueEntry("message_locked", 3),
      queueEntry("confirmed", 4, legacy),
      queueEntry("blocked", 5, refused === null ? undefined : legacy),
      queueEntry("untouched", 6),
    ];
    const calls: string[] = [];
    const result = await withdrawQueueEntries(
      entries,
      () => true,
      async (entry) => {
        calls.push(entry.id);
        if (entry.id === "confirmed") return "done";
        return { refused: entry.id === "blocked" ? refused : entry.id };
      },
    );
    assert.deepEqual(calls, ["message_not_found", "message_steering", "message_locked", "confirmed", "blocked"]);
    assert.deepEqual(result, { removed: [entries[3]], uncertainTexts: [] });
  }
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
    assert.deepEqual(result, {
      status: "completed",
      restoredCount: 1,
      skippedConflictCount: 1,
      recoverableLegacyTexts: [],
    });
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
    assert.deepEqual(result, {
      status: "completed",
      restoredCount: 2,
      skippedConflictCount: 1,
      recoverableLegacyTexts: [],
    });
    assert.deepEqual(dispatched, [
      { ids: ["p1", "conflict", "p2"], atEnd: false },
      { ids: ["p1"], atEnd: true },
      { ids: ["conflict"], atEnd: true },
      { ids: ["p2"], atEnd: true },
    ]);
  });

  test("retains only rejected legacy text in queue order across split and single restores", async () => {
    const legacy = { sourceItemId: "a1", source: "fence", blockIndex: 0, actionId: "send" } as const;
    const first = { ...restoreEntry("first", 1, legacy), text: "  原文\n第二行  " };
    const other = restoreEntry("open", 2, { ...legacy, source: "openuiFence" });
    const last = restoreEntry("last", 4, { ...legacy, source: "block" });
    const result = await restoreQueueBatchesWithConflictIsolation({
      batches: [[first, other, restoreEntry("ok", 3, legacy)], [last]],
      atEnd: true,
      isCurrent: () => true,
      dispatchBatch: async (entries) => {
        if (entries.some((e) => e.messageId !== "ok")) {
          throw new Error(entries[0] === last ? "ui_action_already_submitted" : "ui_action_invalid");
        }
      },
      getConflictReason: (error) => (error instanceof Error ? error.message : null),
    });
    assert.deepEqual(result, {
      status: "completed",
      restoredCount: 1,
      skippedConflictCount: 3,
      recoverableLegacyTexts: [first.text, last.text],
    });
  });

  test("stops on non-conflict network errors during split fallback and returns exact un-restored non-conflict remainingIds", async () => {
    const networkErr = new Error("connection lost");
    const legacy = restoreEntry("conflict", 2, {
      sourceItemId: "a",
      source: "block",
      blockIndex: 1,
      actionId: "apply",
    });
    const result = await restoreQueueBatchesWithConflictIsolation({
      batches: [[restoreEntry("p1", 1), legacy, restoreEntry("p2", 3)], [restoreEntry("p3", 4)]],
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
      recoverableLegacyTexts: [legacy.text],
      retryAtEnd: true,
    });
  });

  test("a missing ordinary link cannot mask an expired legacy action or block a valid sibling", async () => {
    const legacy = restoreEntry("expired", 1, { sourceItemId: "a", source: "fence", blockIndex: 0, actionId: "go" });
    const bad = { ...restoreEntry("missing", 2), sessionIds: ["gone"] };
    const ok = restoreEntry("ok", 3);
    const restored: string[] = [];
    const missing = new Error("session_unavailable");
    const result = await restoreQueueBatchesWithConflictIsolation({
      batches: [[legacy, bad, ok]],
      atEnd: false,
      isCurrent: () => true,
      dispatchBatch: async (entries) => {
        if (entries.includes(bad)) throw missing;
        if (entries.includes(legacy)) throw new Error("ui_action_invalid");
        restored.push(...entries.map((e) => e.messageId));
      },
      getConflictReason: (e) => (e instanceof Error ? e.message : null),
    });
    assert.deepEqual(restored, ["ok"]);
    assert.deepEqual(result, {
      status: "failed",
      error: missing,
      remainingIds: ["missing"],
      restoredCount: 1,
      skippedConflictCount: 1,
      recoverableLegacyTexts: [legacy.text],
      retryAtEnd: true,
    });
  });

  test("a failed attachment and a lost connection preserve legacy text in order and retry only unresolved entries", async () => {
    const legacy = { sourceItemId: "a", source: "block", blockIndex: 0, actionId: "go" } as const;
    const file = restoreEntry("file", 1, legacy);
    const ok = restoreEntry("ok", 2);
    const interrupted = restoreEntry("interrupted", 3);
    const tail = restoreEntry("tail", 4, { ...legacy, actionId: "later" });
    const lost = new Error("connection_lost");
    const restored: string[] = [];
    const all = [file, ok, interrupted, tail];
    const dispatch = async (entries: readonly QueueRestoreEntry[]) => {
      restored.push(...entries.map((e) => e.messageId));
    };
    const policy = {
      isCurrent: () => true,
      getConflictReason: (e: unknown) => (e instanceof Error ? e.message : null),
    };
    const result = await restoreQueueBatchesWithConflictIsolation({
      ...policy,
      batches: [all.slice(0, 3), [tail]],
      atEnd: true,
      dispatchBatch: async (entries) => {
        if (entries.includes(file)) throw new Error("resource_invalid");
        if (entries.includes(interrupted)) throw lost;
        await dispatch(entries);
      },
    });
    assert.equal(result.status, "failed");
    assert.equal(result.error, lost);
    assert.deepEqual(restored, ["ok"]);
    assert.deepEqual(result.remainingIds, ["file", "interrupted", "tail"]);
    assert.deepEqual(result.recoverableLegacyTexts, [file.text, tail.text]);
    const retry = await restoreQueueBatchesWithConflictIsolation({
      ...policy,
      batches: [all.filter((e) => result.remainingIds.includes(e.messageId))],
      atEnd: result.retryAtEnd,
      dispatchBatch: dispatch,
    });
    assert.equal(retry.status, "completed");
    assert.deepEqual(restored, ["ok", "file", "interrupted", "tail"]);
    assert.deepEqual(retry.recoverableLegacyTexts, []);
  });

  test("a global permission rejection retains the whole batch without isolating or retrying", async () => {
    const legacy = restoreEntry("legacy", 1, { sourceItemId: "a", source: "block", blockIndex: 0, actionId: "go" });
    let attempts = 0;
    const result = await restoreQueueBatchesWithConflictIsolation({
      batches: [[legacy, restoreEntry("ok", 2)]],
      atEnd: false,
      isCurrent: () => true,
      dispatchBatch: async () => {
        attempts++;
        throw new Error("forbidden");
      },
      getConflictReason: () => null,
    });
    assert.equal(attempts, 1);
    assert.equal(result.status, "failed");
    assert.deepEqual(result.remainingIds, ["legacy", "ok"]);
    assert.deepEqual(result.recoverableLegacyTexts, [legacy.text]);
    assert.equal(result.retryAtEnd, false);
  });

  test("aborts cleanly without failing when isCurrent flips false mid-restore", async () => {
    let alive = true;
    const result = await restoreQueueBatchesWithConflictIsolation({
      batches: [[restoreEntry("p1", 1)]],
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

  test("openuiFence refs build within 0..3 bounds and collect submitted/pending actionIds per block", () => {
    const ref0 = buildUiSubmittedActionRef({
      itemId: "a1",
      source: "openuiFence",
      blockIndex: 0,
      actionId: "confirm_shift",
    });
    assert.deepEqual(ref0, {
      sourceItemId: "a1",
      source: "openuiFence",
      blockIndex: 0,
      actionId: "confirm_shift",
    });
    assert.equal(
      buildUiSubmittedActionRef({ itemId: "a1", source: "openuiFence", blockIndex: 4, actionId: "confirm_shift" }),
      null,
    );

    const items = new Map<string, Item>([
      ["u1", userItem("u1", 1, ref0!)],
      [
        "u2",
        userItem("u2", 2, {
          sourceItemId: "a1",
          source: "fence",
          blockIndex: 0,
          actionId: "v1_btn",
        }),
      ],
    ]);
    const queue: QueueEntry[] = [
      queueEntry("q1", 1, {
        sourceItemId: "a1",
        source: "openuiFence",
        blockIndex: 0,
        actionId: "rebalance_shift",
      }),
    ];
    assert.deepEqual(collectSubmittedUiActionIdsForBlock(items, queue, "a1", "openuiFence", 0), [
      "confirm_shift",
      "rebalance_shift",
    ]);
    assert.deepEqual(collectSubmittedUiActionIdsForBlock(items, queue, "a1", "fence", 0), ["v1_btn"]);

    const tracker = new PendingUiActionTracker();
    tracker.begin("t1", uiSubmittedActionKey(ref0!));
    tracker.begin(
      "t1",
      uiSubmittedActionKey({ sourceItemId: "a1", source: "openuiFence", blockIndex: 1, actionId: "other_block" }),
    );
    assert.deepEqual(tracker.listIdsForBlock("t1", "a1", "openuiFence", 0), ["confirm_shift"]);
    assert.deepEqual(tracker.listIdsForBlock("t1", "a1", "openuiFence", 1), ["other_block"]);
  });
});
