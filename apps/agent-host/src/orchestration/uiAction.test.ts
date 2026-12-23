import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { describe, test } from "node:test";
import {
  UI_BLOCK_TYPE,
  UI_BLOCK_VERSION,
  type Command,
  type ContentBlockEnvelope,
  type OrchestrationEvent,
  type UiSubmittedActionRef,
} from "@suco/protocol";
import { makeTempDir } from "../temp.ts";
import { openDatabase } from "../storage/db.ts";
import { THREAD_DEFAULTS } from "../testing/fixtures.ts";
import { Orchestrator } from "./orchestrator.ts";
import { forkedId } from "./projector.ts";
import { sideVersion } from "./sideDecider.ts";
import { CommandRejected } from "./types.ts";

function makeUiCardPayload(actionId: string, label: string, message: string) {
  return {
    version: 1,
    title: label,
    fallbackText: `${label}: ${message}`,
    root: {
      type: "button",
      label,
      variant: "primary",
      action: { kind: "submit", actionId, message },
    },
  };
}

function makeUiCardFence(actionId = "confirm_storage", label = "Proceed", message = "Proceed with SQLite (WAL).") {
  return `Choose one below:\n\n\`\`\`suco-ui\n${JSON.stringify(makeUiCardPayload(actionId, label, message))}\n\`\`\``;
}

function makeUiBlockEnvelope(
  actionId = "apply_plan",
  label = "Apply Plan",
  message = "Apply plan A",
): ContentBlockEnvelope {
  return {
    type: UI_BLOCK_TYPE,
    version: UI_BLOCK_VERSION,
    payload: makeUiCardPayload(actionId, label, message),
    fallbackText: `${label}: ${message}`,
  };
}

function setup(path = ":memory:") {
  let clock = 1_000;
  let seq = 0;
  const db = openDatabase(path);
  const committed: OrchestrationEvent[] = [];
  const orchestrator = new Orchestrator(db, {
    now: () => (clock += 10),
    newId: () => `id-${++seq}`,
  });
  orchestrator.onCommitted((events) => {
    committed.push(...events);
  });
  let c = 0;
  const run = (command: Command, commandId = `cmd-${++c}`) => orchestrator.dispatch({ commandId, command });

  const createThreadWithAssistantItem = (
    threadId: string,
    assistantItemId: string,
    options?: { text?: string; blocks?: ContentBlockEnvelope[] },
  ) => {
    run({ type: "thread.create", threadId, projectId: null, title: threadId, ...THREAD_DEFAULTS });
    run({ type: "thread.sendMessage", threadId, messageId: `${threadId}-u1`, text: "Show options" });
    const turn = orchestrator.readModel.activeTurn(threadId)!;
    run({
      type: "item.record",
      threadId,
      turnId: turn.id,
      itemId: assistantItemId,
      content: {
        kind: "assistant_message",
        text: options?.text ?? makeUiCardFence(),
        ...(options?.blocks !== undefined ? { blocks: options.blocks } : {}),
      },
    });
    run({
      type: "turn.markCompleted",
      threadId,
      turnId: turn.id,
      status: "completed",
      error: null,
      usage: null,
    });
    return turn.id;
  };

  return { db, orchestrator, committed, read: orchestrator.readModel, run, createThreadWithAssistantItem };
}

describe("Generative UI uiAction persistence and deduplication", () => {
  test("idle direct send persists uiAction on user_message across Host restart and blocks duplicate submission", () => {
    const dir = makeTempDir("suco-ui-action-idle-");
    const dbPath = `${dir}/state.sqlite`;
    try {
      const h = setup(dbPath);
      h.createThreadWithAssistantItem("t1", "a1");

      const action: UiSubmittedActionRef = {
        sourceItemId: "a1",
        source: "fence",
        blockIndex: 0,
        actionId: "confirm_storage",
      };
      assert.equal(h.read.hasSubmittedUiAction("t1", action), false);

      const ack = h.run(
        {
          type: "thread.sendMessage",
          threadId: "t1",
          messageId: "m-submit-1",
          text: "Proceed with SQLite (WAL).",
          uiAction: action,
        },
        "submit-cmd-1",
      );
      assert.equal(ack.duplicate, false);
      assert.equal(h.read.hasSubmittedUiAction("t1", action), true);

      const persisted = h.read.item("m-submit-1");
      assert.ok(persisted && persisted.kind === "user_message");
      assert.deepEqual(persisted.uiAction, action);

      // Idempotent retry with the same commandId succeeds as duplicate.
      const retry = h.run(
        {
          type: "thread.sendMessage",
          threadId: "t1",
          messageId: "m-submit-1",
          text: "Proceed with SQLite (WAL).",
          uiAction: action,
        },
        "submit-cmd-1",
      );
      assert.equal(retry.duplicate, true);

      // Distinct commandId/messageId for the same (sourceItemId, source, blockIndex, actionId) is rejected.
      assert.throws(
        () =>
          h.run({
            type: "thread.sendMessage",
            threadId: "t1",
            messageId: "m-submit-dup",
            text: "Proceed with SQLite (WAL).",
            uiAction: action,
          }),
        (err: unknown) => err instanceof CommandRejected && err.code === "ui_action_already_submitted",
      );

      // Different actionId / blockIndex / source on the same assistant item remains allowed.
      const otherAction: UiSubmittedActionRef = { ...action, actionId: "cancel_storage" };
      assert.equal(h.read.hasSubmittedUiAction("t1", otherAction), false);

      // Survives DB reopen (cross-restart persistence).
      h.db.close();
      const reopenedDb = openDatabase(dbPath);
      try {
        const reopened = new Orchestrator(reopenedDb);
        assert.equal(reopened.readModel.hasSubmittedUiAction("t1", action), true);
        const reloadedItem = reopened.readModel.item("m-submit-1");
        assert.ok(reloadedItem && reloadedItem.kind === "user_message");
        assert.deepEqual(reloadedItem.uiAction, action);
        assert.throws(
          () =>
            reopened.dispatch({
              commandId: "post-restart-dup",
              command: {
                type: "thread.sendMessage",
                threadId: "t1",
                messageId: "m-submit-after-restart",
                text: "Repeat after restart",
                uiAction: action,
              },
            }),
          (err: unknown) => err instanceof CommandRejected && err.code === "ui_action_already_submitted",
        );
      } finally {
        reopenedDb.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("busy queuing persists uiAction in queue_entries across restart, blocks duplicates, preserves on queue.edit, and transfers to item on dequeue", () => {
    const dir = makeTempDir("suco-ui-action-queue-");
    const dbPath = `${dir}/state.sqlite`;
    try {
      const h = setup(dbPath);
      h.createThreadWithAssistantItem("t1", "a1", {
        text: "Two structured cards attached.",
        blocks: [
          makeUiBlockEnvelope("preview_plan", "Preview Plan", "Preview plan"),
          makeUiBlockEnvelope("apply_plan", "Apply Plan", "Apply plan A"),
        ],
      });

      // Start an active turn so subsequent sendMessage enters queue_entries.
      h.run({ type: "thread.sendMessage", threadId: "t1", messageId: "m-busy", text: "Keep working" });
      const activeTurn = h.read.activeTurn("t1")!;

      const action: UiSubmittedActionRef = {
        sourceItemId: "a1",
        source: "block",
        blockIndex: 1,
        actionId: "apply_plan",
      };

      h.run({
        type: "thread.sendMessage",
        threadId: "t1",
        messageId: "m-queued-ui",
        text: "Apply plan A",
        uiAction: action,
      });

      const queued = h.read.queueEntry("m-queued-ui");
      assert.ok(queued);
      assert.deepEqual(queued.uiAction, action);
      assert.equal(h.read.hasSubmittedUiAction("t1", action), true);

      // Duplicate submission while queued is rejected.
      assert.throws(
        () =>
          h.run({
            type: "thread.sendMessage",
            threadId: "t1",
            messageId: "m-queued-dup",
            text: "Apply plan A again",
            uiAction: action,
          }),
        (err: unknown) => err instanceof CommandRejected && err.code === "ui_action_already_submitted",
      );

      // queue.edit updates text (including mid-sentence paths like `/src/app.ts`) without damaging uiAction,
      // and rejects whitespace-only text or leading slash commands.
      h.run({
        type: "queue.edit",
        threadId: "t1",
        messageId: "m-queued-ui",
        text: "采用 /src/app.ts 方案 (edited)",
      });
      assert.deepEqual(h.read.queueEntry("m-queued-ui")?.uiAction, action);
      assert.equal(h.read.queueEntry("m-queued-ui")?.text, "采用 /src/app.ts 方案 (edited)");

      assert.throws(
        () =>
          h.run({
            type: "queue.edit",
            threadId: "t1",
            messageId: "m-queued-ui",
            text: "   ",
          }),
        (err: unknown) => err instanceof CommandRejected && err.code === "empty_message",
      );
      assert.throws(
        () =>
          h.run({
            type: "queue.edit",
            threadId: "t1",
            messageId: "m-queued-ui",
            text: "  /clear",
          }),
        (err: unknown) => err instanceof CommandRejected && err.code === "ui_action_invalid",
      );

      // Reopen DB while still queued: queue_entries.ui_action persists across restart.
      h.db.close();
      const reopenedDb = openDatabase(dbPath);
      try {
        const reopened = new Orchestrator(reopenedDb);
        assert.deepEqual(reopened.readModel.queueEntry("m-queued-ui")?.uiAction, action);
        assert.equal(reopened.readModel.hasSubmittedUiAction("t1", action), true);

        // Completing the active turn dequeues m-queued-ui into a user_message item preserving uiAction.
        reopened.dispatch({
          commandId: "complete-busy",
          command: {
            type: "turn.markCompleted",
            threadId: "t1",
            turnId: activeTurn.id,
            status: "completed",
            error: null,
            usage: null,
          },
        });
        assert.equal(reopened.readModel.queueEntry("m-queued-ui"), undefined);
        const item = reopened.readModel.item("m-queued-ui");
        assert.ok(item && item.kind === "user_message");
        assert.equal(item.text, "采用 /src/app.ts 方案 (edited)");
        assert.deepEqual(item.uiAction, action);
        assert.equal(reopened.readModel.hasSubmittedUiAction("t1", action), true);
      } finally {
        reopenedDb.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("steering a queued uiAction preserves uiAction onto the steered user_message item", () => {
    const h = setup();
    h.createThreadWithAssistantItem("t1", "a1");
    h.run({ type: "thread.sendMessage", threadId: "t1", messageId: "m-busy", text: "Working..." });
    const activeTurn = h.read.activeTurn("t1")!;
    const action: UiSubmittedActionRef = {
      sourceItemId: "a1",
      source: "fence",
      blockIndex: 0,
      actionId: "steer_choice",
    };

    h.run({
      type: "thread.sendMessage",
      threadId: "t1",
      messageId: "m-steer-ui",
      text: "Switch to option B",
      steer: true,
      uiAction: action,
    });
    assert.equal(h.read.queueEntry("m-steer-ui")?.steering, true);
    assert.deepEqual(h.read.queueEntry("m-steer-ui")?.uiAction, action);

    h.run({ type: "turn.markSteered", threadId: "t1", turnId: activeTurn.id, messageId: "m-steer-ui" });
    const steeredItem = h.read.item("m-steer-ui");
    assert.ok(steeredItem && steeredItem.kind === "user_message");
    assert.equal(steeredItem.steered, true);
    assert.deepEqual(steeredItem.uiAction, action);
    assert.equal(h.read.hasSubmittedUiAction("t1", action), true);
  });

  test("removing a queued uiAction unlocks re-submission, and queue.restore preserves or rejects duplicates and invalid text cleanly", () => {
    const h = setup();
    h.createThreadWithAssistantItem("t1", "a1");
    h.run({ type: "thread.sendMessage", threadId: "t1", messageId: "m-busy", text: "Running turn" });
    const action: UiSubmittedActionRef = {
      sourceItemId: "a1",
      source: "fence",
      blockIndex: 2,
      actionId: "confirm_deploy",
    };

    h.run({
      type: "thread.sendMessage",
      threadId: "t1",
      messageId: "m-q1",
      text: "Deploy now",
      uiAction: action,
    });
    assert.equal(h.read.hasSubmittedUiAction("t1", action), true);

    // Removing the queued entry releases the lock.
    h.run({ type: "queue.remove", threadId: "t1", messageId: "m-q1" });
    assert.equal(h.read.hasSubmittedUiAction("t1", action), false);

    // queue.restore rejects slash-command text carrying uiAction.
    assert.throws(
      () =>
        h.run({
          type: "queue.restore",
          threadId: "t1",
          entries: [
            {
              messageId: "m-q1-slash",
              text: "/clear",
              resources: [],
              references: [],
              position: 1,
              pauseReason: null,
              uiAction: action,
            },
          ],
        }),
      (err: unknown) => err instanceof CommandRejected && err.code === "ui_action_invalid",
    );

    // Restoring the removed queue entry with valid text (even containing mid-sentence `/path`) brings uiAction back.
    h.run({
      type: "queue.restore",
      threadId: "t1",
      entries: [
        {
          messageId: "m-q1",
          text: "Deploy /services/api now",
          resources: [],
          references: [],
          position: 1,
          pauseReason: null,
          uiAction: action,
        },
      ],
    });
    assert.deepEqual(h.read.queueEntry("m-q1")?.uiAction, action);
    assert.equal(h.read.hasSubmittedUiAction("t1", action), true);

    // Remove again, submit anew, then attempting to restore the older entry is rejected as already submitted.
    h.run({ type: "queue.remove", threadId: "t1", messageId: "m-q1" });
    h.run({
      type: "thread.sendMessage",
      threadId: "t1",
      messageId: "m-q2",
      text: "Deploy now (second click)",
      uiAction: action,
    });
    assert.throws(
      () =>
        h.run({
          type: "queue.restore",
          threadId: "t1",
          entries: [
            {
              messageId: "m-q1",
              text: "Deploy now",
              resources: [],
              references: [],
              position: 1,
              pauseReason: null,
              uiAction: action,
            },
          ],
        }),
      (err: unknown) => err instanceof CommandRejected && err.code === "ui_action_already_submitted",
    );
  });

  test("S3: rolling back the turn containing the source card clears stale uiAction on paused queue entries while preserving text, pauseReason, and expectedPermissionMode", () => {
    const h = setup();
    // Turn 1: earlier preserved card.
    h.createThreadWithAssistantItem("t1", "a1");
    // Turn 2: running turn that emits card a2 and gets queued uiAction submissions before interruption.
    h.run({ type: "thread.sendMessage", threadId: "t1", messageId: "m-t2-user", text: "Generate second card" });
    const turn2 = h.read.activeTurn("t1")!;
    h.run({
      type: "item.record",
      threadId: "t1",
      turnId: turn2.id,
      itemId: "a2",
      content: { kind: "assistant_message", text: makeUiCardFence("confirm_t2", "Confirm T2", "Confirm card 2") },
    });

    const actionOnCard1: UiSubmittedActionRef = {
      sourceItemId: "a1",
      source: "fence",
      blockIndex: 0,
      actionId: "confirm_storage",
    };
    const actionOnCard2: UiSubmittedActionRef = {
      sourceItemId: "a2",
      source: "fence",
      blockIndex: 0,
      actionId: "confirm_t2",
    };

    // Queue two entries behind turn 2: one referencing card a1 (kept by rollback) and one referencing card a2 (removed by rollback).
    const permMode = THREAD_DEFAULTS.permissionMode;
    h.run({
      type: "thread.sendMessage",
      threadId: "t1",
      messageId: "m-q-keep",
      text: "Proceed with card 1",
      expectedPermissionMode: permMode,
      uiAction: actionOnCard1,
    });
    h.run({
      type: "thread.sendMessage",
      threadId: "t1",
      messageId: "m-q-clear",
      text: "Confirm card 2",
      expectedPermissionMode: permMode,
      uiAction: actionOnCard2,
    });

    // Interrupt turn 2 so both queued entries pause with `pauseReason: "stopped"`.
    h.run({ type: "turn.interrupt", threadId: "t1", turnId: turn2.id, withTasks: false });
    h.run({
      type: "turn.markCompleted",
      threadId: "t1",
      turnId: turn2.id,
      status: "interrupted",
      error: null,
      usage: null,
    });

    assert.equal(h.read.queueEntry("m-q-clear")?.pauseReason, "stopped");
    assert.deepEqual(h.read.queueEntry("m-q-clear")?.uiAction, actionOnCard2);
    assert.equal(h.read.queueEntry("m-q-clear")?.expectedPermissionMode, permMode);

    // Roll back turn 2 (which removes assistant item a2, while keeping turn 1's item a1).
    h.run({
      type: "thread.rollBack",
      threadId: "t1",
      fromTurnId: turn2.id,
      scope: null,
      conversations: [],
    });

    const rollbackEvent = h.committed.findLast((e) => e.type === "thread.rolledBack");
    assert.ok(rollbackEvent && rollbackEvent.type === "thread.rolledBack");
    assert.deepEqual(rollbackEvent.payload.clearedQueueUiActionIds, ["m-q-clear"]);

    // Paused entry referencing removed card a2 had its uiAction cleared while keeping text, pause state, and permission constraint.
    const clearedEntry = h.read.queueEntry("m-q-clear");
    assert.ok(clearedEntry);
    assert.equal(clearedEntry.uiAction, undefined);
    assert.equal(clearedEntry.text, "Confirm card 2");
    assert.equal(clearedEntry.pauseReason, "stopped");
    assert.notEqual(clearedEntry.pausedAt, null);
    assert.equal(clearedEntry.expectedPermissionMode, permMode);
    assert.equal(h.read.hasSubmittedUiAction("t1", actionOnCard2), false);

    // Paused entry referencing preserved card a1 retains its uiAction intact.
    const keptEntry = h.read.queueEntry("m-q-keep");
    assert.ok(keptEntry);
    assert.deepEqual(keptEntry.uiAction, actionOnCard1);
    assert.equal(h.read.hasSubmittedUiAction("t1", actionOnCard1), true);

    // Remove the card-1 entry and resume the cleared entry: dequeues as a plain user_message with no dangling uiAction.
    h.run({ type: "queue.remove", threadId: "t1", messageId: "m-q-keep" });
    h.run({
      type: "queue.resume",
      threadId: "t1",
      entryIds: ["m-q-clear"],
      expectedPermissionMode: permMode,
    });
    const resumedItem = h.read.item("m-q-clear");
    assert.ok(resumedItem && resumedItem.kind === "user_message");
    assert.equal(resumedItem.text, "Confirm card 2");
    assert.equal(resumedItem.uiAction, undefined);
  });

  test("rolling back only the submission turn while keeping the source card unlocks re-submission cleanly", () => {
    const h = setup();
    h.createThreadWithAssistantItem("t1", "a1");
    const action: UiSubmittedActionRef = {
      sourceItemId: "a1",
      source: "fence",
      blockIndex: 0,
      actionId: "pick_db",
    };

    h.run({
      type: "thread.sendMessage",
      threadId: "t1",
      messageId: "m-action",
      text: "Use PostgreSQL",
      uiAction: action,
    });
    const actionTurn = h.read.activeTurn("t1")!;
    h.run({
      type: "turn.markCompleted",
      threadId: "t1",
      turnId: actionTurn.id,
      status: "completed",
      error: null,
      usage: null,
    });
    assert.equal(h.read.hasSubmittedUiAction("t1", action), true);

    // Roll back from the action turn: the user_message item is deleted, unlocking re-submission on preserved card a1.
    h.run({
      type: "thread.rollBack",
      threadId: "t1",
      fromTurnId: actionTurn.id,
      scope: null,
      conversations: [],
    });
    const rollbackEvent = h.committed.findLast((e) => e.type === "thread.rolledBack");
    assert.ok(rollbackEvent && rollbackEvent.type === "thread.rolledBack");
    assert.equal(rollbackEvent.payload.clearedQueueUiActionIds, undefined);
    assert.equal(h.read.hasSubmittedUiAction("t1", action), false);

    // Re-submission succeeds.
    h.run({
      type: "thread.sendMessage",
      threadId: "t1",
      messageId: "m-action-retry",
      text: "Use SQLite instead",
      uiAction: action,
    });
    assert.equal(h.read.hasSubmittedUiAction("t1", action), true);
  });

  test("M5: promoting a side chat opened during a running turn marks :partial as partialSnapshot, strips dangling running-turn uiAction, and rejects new submits against :partial", () => {
    const h = setup();
    // Turn 1 (finished): contains assistant card a1.
    const turn1Id = h.createThreadWithAssistantItem("t1", "a1");

    // Turn 2 (running): starts with a user message submitting card a1 (valid earlier-turn ref),
    // records an in-turn assistant card a-running, then user steers a submission of a-running into turn 2.
    const actionOnEarlierTurn: UiSubmittedActionRef = {
      sourceItemId: "a1",
      source: "fence",
      blockIndex: 0,
      actionId: "confirm_storage",
    };
    h.run({
      type: "thread.sendMessage",
      threadId: "t1",
      messageId: "m-run-start",
      text: "Proceed with SQLite (WAL).",
      uiAction: actionOnEarlierTurn,
    });
    const runningTurn = h.read.activeTurn("t1")!;
    const runningCardFence = makeUiCardFence("running_confirm", "Apply Mid-Turn", "Apply mid-turn patch");
    h.run({
      type: "item.record",
      threadId: "t1",
      turnId: runningTurn.id,
      itemId: "a-running",
      content: { kind: "assistant_message", text: runningCardFence },
    });

    const actionOnRunningCard: UiSubmittedActionRef = {
      sourceItemId: "a-running",
      source: "fence",
      blockIndex: 0,
      actionId: "running_confirm",
    };
    h.run({
      type: "thread.sendMessage",
      threadId: "t1",
      messageId: "m-run-steered",
      text: "Apply mid-turn patch",
      steer: true,
      uiAction: actionOnRunningCard,
    });
    h.run({
      type: "turn.markSteered",
      threadId: "t1",
      turnId: runningTurn.id,
      messageId: "m-run-steered",
    });

    // Open side chat anchored while turn 2 is running (throughOrdinal includes m-run-steered; partial carries the card).
    const throughOrdinal = h.read.nextItemOrdinal("t1") - 1;
    h.run({
      type: "side.open",
      threadId: "t-side",
      ownerThreadId: "t1",
      anchor: {
        mainProvider: THREAD_DEFAULTS.model.provider,
        mainNativeId: null,
        throughTurnId: turn1Id,
        claudeMessageUuid: null,
        codexLastTurnId: null,
        throughOrdinal,
        mainTurnRunning: true,
        mainRunningPrompt: "Proceed with SQLite (WAL).",
        runningTurnId: runningTurn.id,
        mainRunningPartial: runningCardFence,
        contextAfter: 0,
      },
    });

    // Promote side chat to a child conversation.
    const side = h.read.thread("t-side")!;
    h.run({
      type: "side.promote",
      sideThreadId: "t-side",
      threadId: "t-promoted",
      title: "Promoted from side",
      conversations: [],
      expectedVersion: sideVersion(h.read, side),
    });

    // 1. User message referencing earlier finished turn's card retains its rewritten sourceItemId.
    const copiedStartMsg = h.read.item(forkedId("t-promoted", "m-run-start"));
    assert.ok(copiedStartMsg && copiedStartMsg.kind === "user_message");
    assert.deepEqual(copiedStartMsg.uiAction, {
      ...actionOnEarlierTurn,
      sourceItemId: forkedId("t-promoted", "a1"),
    });

    // 2. Steered user message referencing running-turn card a-running (not copied) has its dangling uiAction stripped!
    const copiedSteeredMsg = h.read.item(forkedId("t-promoted", "m-run-steered"));
    assert.ok(copiedSteeredMsg && copiedSteeredMsg.kind === "user_message");
    assert.equal(copiedSteeredMsg.text, "Apply mid-turn patch");
    assert.equal(copiedSteeredMsg.uiAction, undefined);
    assert.equal(h.read.item(forkedId("t-promoted", "a-running")), undefined);

    // 3. Synthetic `:partial` assistant snapshot carries `partialSnapshot: true`.
    const partialItemId = forkedId("t-promoted", `${runningTurn.id}:partial`);
    const partialItem = h.read.item(partialItemId);
    assert.ok(partialItem && partialItem.kind === "assistant_message");
    assert.equal(partialItem.partialSnapshot, true);
    assert.equal(partialItem.text, runningCardFence);

    // 4. Host refuses any new uiAction submission targeting the `:partial` snapshot item.
    assert.throws(
      () =>
        h.run({
          type: "thread.sendMessage",
          threadId: "t-promoted",
          messageId: "m-submit-on-partial",
          text: "Apply mid-turn patch",
          uiAction: {
            sourceItemId: partialItemId,
            source: "fence",
            blockIndex: 0,
            actionId: "running_confirm",
          },
        }),
      (err: unknown) => err instanceof CommandRejected && err.code === "ui_action_invalid",
    );
  });

  test("forking a thread rewrites uiAction.sourceItemId to the forked assistant item id", () => {
    const h = setup();
    h.createThreadWithAssistantItem("t1", "a1");
    const action: UiSubmittedActionRef = {
      sourceItemId: "a1",
      source: "fence",
      blockIndex: 0,
      actionId: "confirm_choice",
    };
    h.run({
      type: "thread.sendMessage",
      threadId: "t1",
      messageId: "m-submit",
      text: "Confirm option A",
      uiAction: action,
    });
    const turn2 = h.read.activeTurn("t1")!;
    h.run({
      type: "turn.markCompleted",
      threadId: "t1",
      turnId: turn2.id,
      status: "completed",
      error: null,
      usage: null,
    });

    h.run({
      type: "thread.fork",
      threadId: "t-fork",
      sourceThreadId: "t1",
      throughTurnId: turn2.id,
      title: "Forked",
      asChild: false,
      conversations: [],
    });
    const forkedAssistantId = forkedId("t-fork", "a1");
    const forkedUserItem = h.read.item(forkedId("t-fork", "m-submit"));
    assert.ok(forkedUserItem && forkedUserItem.kind === "user_message");
    assert.deepEqual(forkedUserItem.uiAction, { ...action, sourceItemId: forkedAssistantId });
    assert.equal(h.read.hasSubmittedUiAction("t-fork", { ...action, sourceItemId: forkedAssistantId }), true);
  });

  test("M3 + S5: rejects empty text, slash commands, empty fence placeholders, invalid/out-of-bounds blocks, cross-thread/missing/non-assistant sources, and allows mid-sentence paths", () => {
    const h = setup();
    h.createThreadWithAssistantItem("t1", "a1", {
      text: makeUiCardFence(),
      blocks: [
        makeUiBlockEnvelope("blk0", "Block 0", "Block 0"),
        { type: "other.widget", version: 1, payload: {}, fallbackText: "other" },
        { type: UI_BLOCK_TYPE, version: 2, payload: {}, fallbackText: "future v2" },
      ],
    });
    h.createThreadWithAssistantItem("t1-empty-fence", "a-empty-fence", {
      text: "   \n\t ",
      blocks: [makeUiBlockEnvelope("only_blk", "Only Block", "Only block")],
    });
    h.createThreadWithAssistantItem("t2", "a2");

    // 1. Whitespace-only text is rejected as empty_message.
    assert.throws(
      () =>
        h.run({
          type: "thread.sendMessage",
          threadId: "t1",
          messageId: "m-empty",
          text: "   \n\t ",
          uiAction: { sourceItemId: "a1", source: "fence", blockIndex: 0, actionId: "act1" },
        }),
      (err: unknown) => err instanceof CommandRejected && err.code === "empty_message",
    );

    // 2. Leading slash commands (with or without leading whitespace) are rejected as ui_action_invalid.
    for (const slashText of ["/clear", "   /compact", "\n\t/side help"]) {
      assert.throws(
        () =>
          h.run({
            type: "thread.sendMessage",
            threadId: "t1",
            messageId: `m-slash-${slashText.length}`,
            text: slashText,
            uiAction: { sourceItemId: "a1", source: "fence", blockIndex: 0, actionId: "act1" },
          }),
        (err: unknown) => err instanceof CommandRejected && err.code === "ui_action_invalid",
      );
    }

    // 3. Mid-sentence path like "采用 /src/app.ts 方案" IS allowed.
    h.run({
      type: "thread.sendMessage",
      threadId: "t1",
      messageId: "m-path-ok",
      text: "采用 /src/app.ts 方案",
      uiAction: { sourceItemId: "a1", source: "fence", blockIndex: 0, actionId: "path_ok" },
    });
    const pathItem = h.read.item("m-path-ok");
    assert.ok(pathItem && pathItem.kind === "user_message");
    assert.equal(pathItem.text, "采用 /src/app.ts 方案");

    // 4. source === "fence" against a blocks-only / whitespace-text assistant item is rejected.
    assert.throws(
      () =>
        h.run({
          type: "thread.sendMessage",
          threadId: "t1-empty-fence",
          messageId: "m-empty-fence-ref",
          text: "Click empty fence",
          uiAction: { sourceItemId: "a-empty-fence", source: "fence", blockIndex: 0, actionId: "act1" },
        }),
      (err: unknown) => err instanceof CommandRejected && err.code === "ui_action_invalid",
    );

    // 5. source === "block" checks blocks array bounds, type === "suco.ui", and version === 1.
    for (const badBlockIndex of [1, 2, 3]) {
      assert.throws(
        () =>
          h.run({
            type: "thread.sendMessage",
            threadId: "t1",
            messageId: `m-bad-blk-${badBlockIndex}`,
            text: "Bad block target",
            uiAction: { sourceItemId: "a1", source: "block", blockIndex: badBlockIndex, actionId: "act1" },
          }),
        (err: unknown) => err instanceof CommandRejected && err.code === "ui_action_invalid",
        `blockIndex ${badBlockIndex} should be rejected`,
      );
    }
    // source === "block" against an assistant item without blocks is rejected.
    assert.throws(
      () =>
        h.run({
          type: "thread.sendMessage",
          threadId: "t2",
          messageId: "m-no-blocks",
          text: "No blocks present",
          uiAction: { sourceItemId: "a2", source: "block", blockIndex: 0, actionId: "act1" },
        }),
      (err: unknown) => err instanceof CommandRejected && err.code === "ui_action_invalid",
    );
    // Valid suco.ui v1 block at index 0 succeeds.
    h.run({
      type: "thread.sendMessage",
      threadId: "t1-empty-fence",
      messageId: "m-valid-blk-0",
      text: "Only block",
      uiAction: { sourceItemId: "a-empty-fence", source: "block", blockIndex: 0, actionId: "only_blk" },
    });
    assert.equal(
      h.read.hasSubmittedUiAction("t1-empty-fence", {
        sourceItemId: "a-empty-fence",
        source: "block",
        blockIndex: 0,
        actionId: "only_blk",
      }),
      true,
    );

    // 6. Cross-thread, non-existent, and non-assistant sources are rejected.
    assert.throws(
      () =>
        h.run({
          type: "thread.sendMessage",
          threadId: "t1",
          messageId: "m-cross",
          text: "Cross-thread attempt",
          uiAction: { sourceItemId: "a2", source: "fence", blockIndex: 0, actionId: "act1" },
        }),
      (err: unknown) => err instanceof CommandRejected && err.code === "ui_action_invalid",
    );
    assert.throws(
      () =>
        h.run({
          type: "thread.sendMessage",
          threadId: "t1",
          messageId: "m-missing",
          text: "Forged source",
          uiAction: { sourceItemId: "does-not-exist", source: "fence", blockIndex: 0, actionId: "act1" },
        }),
      (err: unknown) => err instanceof CommandRejected && err.code === "ui_action_invalid",
    );
    assert.throws(
      () =>
        h.run({
          type: "thread.sendMessage",
          threadId: "t1",
          messageId: "m-user-src",
          text: "Not an assistant item",
          uiAction: { sourceItemId: "t1-u1", source: "fence", blockIndex: 0, actionId: "act1" },
        }),
      (err: unknown) => err instanceof CommandRejected && err.code === "ui_action_invalid",
    );
  });

  test("ordinary messages without uiAction have zero behavior change", () => {
    const h = setup();
    h.createThreadWithAssistantItem("t1", "a1");
    h.run({ type: "thread.sendMessage", threadId: "t1", messageId: "m-plain", text: "Just normal text" });
    const item = h.read.item("m-plain");
    assert.ok(item && item.kind === "user_message");
    assert.equal(item.uiAction, undefined);
  });
});
