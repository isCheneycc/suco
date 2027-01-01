import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { describe, test } from "node:test";
import {
  UI_BLOCK_TYPE,
  UI_BLOCK_VERSION,
  type Command,
  type ContentBlockEnvelope,
  type Item,
  type ModelSelection,
  type OrchestrationEvent,
  type PermissionMode,
  type QueueEntry,
  type QueueRestoreEntry,
  type ResourceRef,
  type Turn,
  type UiSubmittedActionRef,
} from "@suco/protocol";
import { makeTempDir } from "../temp.ts";
import { openDatabase, transaction } from "../storage/db.ts";
import { confirm, THREAD_DEFAULTS } from "../testing/fixtures.ts";
import { Orchestrator, type OrchestratorOptions } from "./orchestrator.ts";
import { forkedId, project } from "./projector.ts";
import { sideVersion } from "./sideDecider.ts";
import { CommandRejected } from "./types.ts";

function makeLegacyUiCardPayload(actionId: string, label: string, message: string) {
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

function makeLegacyUiCardFence(
  actionId = "confirm_storage",
  label = "Proceed",
  message = "Proceed with SQLite (WAL).",
) {
  return `Choose one below:\n\n\`\`\`suco-ui\n${JSON.stringify(makeLegacyUiCardPayload(actionId, label, message))}\n\`\`\``;
}

function makeLegacyUiBlockEnvelope(
  actionId = "apply_plan",
  label = "Apply Plan",
  message = "Apply plan A",
): ContentBlockEnvelope {
  return {
    type: UI_BLOCK_TYPE,
    version: UI_BLOCK_VERSION,
    payload: makeLegacyUiCardPayload(actionId, label, message),
    fallbackText: `${label}: ${message}`,
  };
}

function makeOpenUiCardFence(actionId = "approve_release", label = "同意发布", message = "同意按当前方案发布"): string {
  return [
    "请确认方案：",
    "```openui",
    "root = Card([header, btn])",
    'header = Title("确认操作", "md")',
    `btn = SubmitButton(${JSON.stringify(label)}, ${JSON.stringify(actionId)}, ${JSON.stringify(message)}, "primary")`,
    "```",
  ].join("\n");
}

/** Matches `apps/client/src/stores/conversation.ts:queueRestoreBatches` exact wire payload for one entry. */
function toRestoreEntry(entry: QueueEntry): QueueRestoreEntry {
  return {
    messageId: entry.id,
    text: entry.text,
    resources: [...entry.resources],
    references: [...entry.references],
    ...(entry.session?.kind === "links" ? { sessionIds: [...entry.session.ids] } : {}),
    ...(entry.skills !== undefined ? { skills: [...entry.skills] } : {}),
    position: entry.position,
    pauseReason: entry.pauseReason,
    ...(entry.guest?.invitedBy === "user" ? { modelOverride: { ...entry.guest.model } } : {}),
    ...(entry.expectedPermissionMode ? { expectedPermissionMode: entry.expectedPermissionMode } : {}),
    ...(entry.uiAction !== undefined ? { uiAction: { ...entry.uiAction } } : {}),
  };
}

function setup(path = ":memory:", options: Pick<OrchestratorOptions, "legacyUiUndo" | "scratchRoot"> = {}) {
  let clock = 1_000;
  let seq = 0;
  const db = openDatabase(path);
  const committed: OrchestrationEvent[] = [];
  const orchestrator = new Orchestrator(db, {
    ...options,
    now: () => (clock += 10),
    newId: () => `id-${++seq}`,
  });
  orchestrator.onCommitted((events) => {
    committed.push(...events);
  });
  let c = 0;
  const run = (command: Command, commandId = `cmd-${++c}`) => orchestrator.dispatch({ commandId, command });
  const advanceClock = (ms: number) => {
    clock += ms;
  };
  const completeTurn = (threadId: string, turnId: string, status: "completed" | "interrupted" = "completed") =>
    run({ type: "turn.markCompleted", threadId, turnId, status, error: null, usage: null });

  const createThreadWithAssistantItem = (
    threadId: string,
    assistantItemId: string,
    itemOptions?: { text?: string; blocks?: ContentBlockEnvelope[]; permissionMode?: PermissionMode },
  ) => {
    run({
      type: "thread.create",
      threadId,
      projectId: null,
      title: threadId,
      ...THREAD_DEFAULTS,
      ...(itemOptions?.permissionMode ? { permissionMode: itemOptions.permissionMode } : {}),
    });
    run({ type: "thread.sendMessage", threadId, messageId: `${threadId}-u1`, text: "Show options" });
    const turn = orchestrator.readModel.activeTurn(threadId)!;
    run({
      type: "item.record",
      threadId,
      turnId: turn.id,
      itemId: assistantItemId,
      content: {
        kind: "assistant_message",
        text: itemOptions?.text ?? makeLegacyUiCardFence(),
        ...(itemOptions?.blocks !== undefined ? { blocks: itemOptions.blocks } : {}),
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

  /**
   * Seeds an already-accepted historical legacy `uiAction` queue entry by appending and projecting a genuine
   * `queue.added` orchestration event (identical to what an older Host wrote before retirement).
   */
  const seedHistoricalQueuedLegacyUiAction = (
    threadId: string,
    params: {
      messageId: string;
      text: string;
      uiAction: UiSubmittedActionRef;
      resources?: ResourceRef[];
      references?: string[];
      session?: QueueEntry["session"];
      skills?: QueueEntry["skills"];
      position?: number;
      pauseReason?: QueueEntry["pauseReason"];
      modelOverride?: ModelSelection | null;
      expectedPermissionMode?: PermissionMode;
      steering?: boolean;
      commandId?: string;
    },
  ): QueueEntry => {
    const now = (clock += 10);
    const existing = orchestrator.readModel.queue(threadId);
    const position = params.position ?? (existing.at(-1)?.position ?? 0) + 1;
    const pauseReason = params.pauseReason ?? null;
    const entry: QueueEntry = {
      id: params.messageId,
      threadId,
      text: params.text,
      resources: params.resources ?? [],
      references: params.references ?? [],
      ...(params.session ? { session: params.session } : {}),
      ...(params.skills !== undefined ? { skills: params.skills } : {}),
      position,
      steering: false,
      preparing: false,
      pausedAt: pauseReason ? now : null,
      pauseReason,
      origin: "user",
      taskId: null,
      generation: null,
      guest: params.modelOverride
        ? {
            model: params.modelOverride,
            invitedBy: "user",
            inviter: null,
            fromTurnId: null,
            chain: 0,
            requestId: null,
            asOf: 0,
          }
        : null,
      ...(params.expectedPermissionMode ? { expectedPermissionMode: params.expectedPermissionMode } : {}),
      uiAction: params.uiAction,
      createdAt: now,
    };
    const commandId = params.commandId ?? `hist-q-${++c}`;
    transaction(db, () => {
      const added = orchestrator.events.append({ type: "queue.added", payload: { entry } }, now, commandId);
      project(db, added);
      let lastSeq = added.sequence;
      if (params.steering) {
        const steerEvt = orchestrator.events.append(
          { type: "queue.steerRequested", payload: { threadId, entryId: entry.id } },
          now,
          commandId,
        );
        project(db, steerEvt);
        lastSeq = steerEvt.sequence;
      }
      const sendCmd: Command = {
        type: "thread.sendMessage",
        threadId,
        messageId: entry.id,
        text: entry.text,
        resources: entry.resources,
        references: entry.references,
        ...(entry.session?.kind === "links" ? { sessionIds: entry.session.ids } : {}),
        ...(entry.skills !== undefined ? { skills: entry.skills } : {}),
        ...(params.steering ? { steer: true } : {}),
        ...(params.modelOverride ? { modelOverride: params.modelOverride } : {}),
        ...(entry.expectedPermissionMode ? { expectedPermissionMode: entry.expectedPermissionMode } : {}),
        uiAction: entry.uiAction,
      };
      const id = orchestrator.identity("host", sendCmd);
      db.prepare(
        "INSERT INTO command_receipts (command_id, command_type, last_sequence, committed_at, delivery_status, actor_id, command_digest, result_json) VALUES (?, ?, ?, ?, NULL, ?, ?, NULL)",
      ).run(commandId, "thread.sendMessage", lastSeq, now, id.actorId, id.digest);
    });
    return orchestrator.readModel.queueEntry(entry.id)!;
  };

  /**
   * Seeds an already-accepted historical legacy `uiAction` direct turn via genuine `turn.requested` event + receipt
   * (identical to what an older Host persisted before retirement).
   */
  const seedHistoricalLegacyTurn = (
    threadId: string,
    params: {
      messageId: string;
      text: string;
      uiAction: UiSubmittedActionRef;
      commandId?: string;
      complete?: boolean;
    },
  ): Turn => {
    const now = (clock += 10);
    const thread = orchestrator.readModel.thread(threadId)!;
    const workspace = orchestrator.readModel.requireWorkspace(thread.workspaceId);
    const turnId = `hist-turn-${++seq}`;
    const turn: Turn = {
      workspaceId: thread.workspaceId,
      workspaceVersion: workspace.version,
      id: turnId,
      threadId,
      ordinal: orchestrator.readModel.nextTurnOrdinal(threadId),
      status: "pending",
      requestedBy: "user",
      model: thread.model,
      freshContext: thread.contextClearPending,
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
      createdAt: now,
      startedAt: null,
      completedAt: null,
    };
    const item: Item = {
      id: params.messageId,
      threadId,
      turnId,
      ordinal: orchestrator.readModel.nextItemOrdinal(threadId),
      createdAt: now,
      updatedAt: now,
      kind: "user_message",
      text: params.text,
      resources: [],
      origin: "user",
      taskId: null,
      references: [],
      uiAction: params.uiAction,
    };
    const commandId = params.commandId ?? `hist-send-${++c}`;
    const sendCmd: Command = {
      type: "thread.sendMessage",
      threadId,
      messageId: params.messageId,
      text: params.text,
      uiAction: params.uiAction,
    };
    const id = orchestrator.identity("host", sendCmd);
    transaction(db, () => {
      const requested = orchestrator.events.append(
        { type: "turn.requested", payload: { turn, message: item } },
        now,
        commandId,
      );
      project(db, requested);
      db.prepare(
        "INSERT INTO command_receipts (command_id, command_type, last_sequence, committed_at, delivery_status, actor_id, command_digest, result_json) VALUES (?, ?, ?, ?, NULL, ?, ?, NULL)",
      ).run(commandId, "thread.sendMessage", requested.sequence, now, id.actorId, id.digest);
    });
    if (params.complete) {
      run({
        type: "turn.markCompleted",
        threadId,
        turnId,
        status: "completed",
        error: null,
        usage: null,
      });
    }
    return orchestrator.readModel.turn(turnId)!;
  };

  return {
    db,
    orchestrator,
    committed,
    read: orchestrator.readModel,
    run,
    advanceClock,
    completeTurn,
    createThreadWithAssistantItem,
    seedHistoricalQueuedLegacyUiAction,
    seedHistoricalLegacyTurn,
  };
}

const rejected = (code: string) => (err: unknown) => err instanceof CommandRejected && err.code === code;
const reverseKeys = <T extends Record<string, unknown>>(obj: T): T =>
  Object.fromEntries(Object.entries(obj).toReversed()) as T;
const restoreItem = (messageId: string, text: string, extra: Partial<QueueRestoreEntry> = {}): QueueRestoreEntry => ({
  messageId,
  text,
  resources: [],
  references: [],
  position: 1,
  pauseReason: "stopped",
  ...extra,
});

describe("Generative UI uiAction retirement, persistence, and deduplication", () => {
  test("thread.sendMessage rejects new legacy fence/block submissions across idle, busy, and steer while preserving empty_message check", () => {
    const h = setup();
    h.createThreadWithAssistantItem("t1", "a1", {
      text: makeLegacyUiCardFence(),
      blocks: [makeLegacyUiBlockEnvelope("apply_plan", "Apply Plan", "Apply plan A")],
    });
    const sources: UiSubmittedActionRef[] = [
      { sourceItemId: "a1", source: "fence", blockIndex: 0, actionId: "confirm_storage" },
      { sourceItemId: "a1", source: "block", blockIndex: 0, actionId: "apply_plan" },
    ];
    const send = (messageId: string, text: string, uiAction: UiSubmittedActionRef, steer?: boolean) =>
      h.run({ type: "thread.sendMessage", threadId: "t1", messageId, text, ...(steer ? { steer } : {}), uiAction });

    assert.throws(() => send("m-empty", " \n\t ", sources[0]!), rejected("empty_message"));
    for (const mode of ["idle", "busy", "steer"] as const) {
      if (mode === "busy") h.run({ type: "thread.sendMessage", threadId: "t1", messageId: "m-busy", text: "Busy" });
      for (const uiAction of sources) {
        assert.throws(
          () => send(`m-${mode}-${uiAction.source}`, "Legacy", uiAction, mode === "steer"),
          rejected("ui_action_invalid"),
        );
        assert.equal(h.read.hasSubmittedUiAction("t1", uiAction), false);
      }
    }
  });

  test("historical committed legacy messages keep receipt idempotency, readable uiAction, and stay closed to new submits after rollback", () => {
    const h = setup();
    h.createThreadWithAssistantItem("t1", "a1");
    const action: UiSubmittedActionRef = {
      sourceItemId: "a1",
      source: "fence",
      blockIndex: 0,
      actionId: "confirm_storage",
    };
    const turn = h.seedHistoricalLegacyTurn("t1", {
      messageId: "m-submit-1",
      text: "Proceed with SQLite (WAL).",
      uiAction: action,
      commandId: "submit-cmd-1",
      complete: true,
    });
    const persisted = h.read.item("m-submit-1");
    assert.ok(persisted && persisted.kind === "user_message");
    assert.deepEqual(persisted.uiAction, action);
    assert.equal(h.read.hasSubmittedUiAction("t1", action), true);

    const retryCmd: Command = {
      type: "thread.sendMessage",
      threadId: "t1",
      messageId: "m-submit-1",
      text: "Proceed with SQLite (WAL).",
      uiAction: action,
    };
    assert.equal(h.run(retryCmd, "submit-cmd-1").duplicate, true);
    assert.throws(() => h.run({ ...retryCmd, messageId: "m-submit-dup" }), rejected("ui_action_invalid"));

    h.run({ type: "thread.rollBack", threadId: "t1", fromTurnId: turn.id, scope: null, conversations: [] });
    const rb = h.committed.findLast((e) => e.type === "thread.rolledBack");
    assert.ok(rb && rb.type === "thread.rolledBack" && rb.payload.clearedQueueUiActionIds === undefined);
    assert.equal(h.read.hasSubmittedUiAction("t1", action), false);
    assert.throws(() => h.run({ ...retryCmd, messageId: "m-submit-after-rb" }), rejected("ui_action_invalid"));
  });

  test("real file-DB reopen preserves historical committed & queued legacy uiAction, queue.edit, host.recover, and queue.resume into message history", () => {
    const dir = makeTempDir("suco-ui-action-reopen-");
    const dbPath = `${dir}/state.sqlite`;
    try {
      const h = setup(dbPath);
      h.createThreadWithAssistantItem("t1", "a1", {
        text: makeLegacyUiCardFence(),
        blocks: [
          makeLegacyUiBlockEnvelope("preview_plan", "Preview", "Preview"),
          makeLegacyUiBlockEnvelope("apply_plan", "Apply", "Apply A"),
        ],
      });
      const committedAction: UiSubmittedActionRef = {
        sourceItemId: "a1",
        source: "fence",
        blockIndex: 0,
        actionId: "confirm_storage",
      };
      const queuedAction: UiSubmittedActionRef = {
        sourceItemId: "a1",
        source: "block",
        blockIndex: 1,
        actionId: "apply_plan",
      };

      h.seedHistoricalLegacyTurn("t1", {
        messageId: "m-hist",
        text: "Proceed.",
        uiAction: committedAction,
        complete: true,
      });
      h.run({ type: "thread.sendMessage", threadId: "t1", messageId: "m-busy", text: "Busy" });
      const activeTurn = h.read.activeTurn("t1")!;
      h.seedHistoricalQueuedLegacyUiAction("t1", { messageId: "m-queued-ui", text: "Apply A", uiAction: queuedAction });

      h.run({ type: "queue.edit", threadId: "t1", messageId: "m-queued-ui", text: "采用 /src/app.ts 方案 (edited)" });
      assert.deepEqual(h.read.queueEntry("m-queued-ui")?.uiAction, queuedAction);
      assert.throws(
        () => h.run({ type: "queue.edit", threadId: "t1", messageId: "m-queued-ui", text: "   " }),
        rejected("empty_message"),
      );
      assert.throws(
        () => h.run({ type: "queue.edit", threadId: "t1", messageId: "m-queued-ui", text: "  /clear" }),
        rejected("ui_action_invalid"),
      );

      h.db.close();
      const reopenedDb = openDatabase(dbPath);
      try {
        const reopened = new Orchestrator(reopenedDb);
        const reloaded = reopened.readModel.item("m-hist");
        assert.ok(reloaded && reloaded.kind === "user_message");
        assert.deepEqual(reloaded.uiAction, committedAction);
        assert.ok(
          reopened.events
            .readAfter(0, 100)
            .some((e) => e.type === "turn.requested" && e.payload.message.id === "m-hist"),
        );
        assert.deepEqual(reopened.readModel.queueEntry("m-queued-ui")?.uiAction, queuedAction);
        assert.throws(
          () =>
            reopened.dispatch({
              commandId: "post-restart",
              command: {
                type: "thread.sendMessage",
                threadId: "t1",
                messageId: "m-after",
                text: "Repeat",
                uiAction: committedAction,
              },
            }),
          rejected("ui_action_invalid"),
        );

        reopened.dispatch({ commandId: "recover-1", command: { type: "host.recover" } });
        assert.equal(reopened.readModel.turn(activeTurn.id)?.status, "interrupted");
        assert.equal(reopened.readModel.queueEntry("m-queued-ui")?.pauseReason, "host_restarted");
        assert.deepEqual(reopened.readModel.queueEntry("m-queued-ui")?.uiAction, queuedAction);

        reopened.dispatch({
          commandId: "resume-1",
          command: { type: "queue.resume", threadId: "t1", entryIds: ["m-queued-ui"] },
        });
        assert.equal(reopened.readModel.queueEntry("m-queued-ui"), undefined);
        const dequeued = reopened.readModel.item("m-queued-ui");
        assert.ok(dequeued && dequeued.kind === "user_message");
        assert.equal(dequeued.text, "采用 /src/app.ts 方案 (edited)");
        assert.deepEqual(dequeued.uiAction, queuedAction);
        assert.equal(reopened.readModel.hasSubmittedUiAction("t1", queuedAction), true);
      } finally {
        reopenedDb.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("legacy undo enforces forgery/tamper rejection, exact restore with full metadata, command replay, and single-use after messageId release", async () => {
    const dir = makeTempDir("suco-ui-action-undo-");
    try {
      const h = setup(":memory:", { scratchRoot: dir });
      h.createThreadWithAssistantItem("t1", "a1", {
        text: makeLegacyUiCardFence("confirm_deploy", "Deploy", "Deploy now"),
        blocks: [makeLegacyUiBlockEnvelope("apply_cfg", "Apply", "Apply config")],
      });
      h.createThreadWithAssistantItem("t-link", "a-link");
      h.createThreadWithAssistantItem("t-other", "a-other");
      h.run({ type: "thread.sendMessage", threadId: "t1", messageId: "m-busy", text: "Running turn" });

      const t1 = h.read.thread("t1")!;
      const staged = await h.orchestrator.resources.save(
        "manifest.txt",
        "text/plain",
        Buffer.from("release-manifest", "utf8"),
      );
      const resource = h.orchestrator.resources.commit(staged, "host", t1.workspaceId, t1.id);
      const fenceAction: UiSubmittedActionRef = {
        sourceItemId: "a1",
        source: "fence",
        blockIndex: 0,
        actionId: "confirm_deploy",
      };
      const blockAction: UiSubmittedActionRef = {
        sourceItemId: "a1",
        source: "block",
        blockIndex: 0,
        actionId: "apply_cfg",
      };
      const guestModel: ModelSelection = {
        provider: "codex",
        model: "gpt-5.4",
        effort: "high",
        speed: null,
        ultracode: false,
      };

      for (const uiAction of [fenceAction, blockAction]) {
        assert.throws(
          () =>
            h.run({
              type: "queue.restore",
              threadId: "t1",
              entries: [restoreItem(`m-forged-${uiAction.source}`, "Forged", { pauseReason: null, uiAction })],
            }),
          rejected("ui_action_invalid"),
        );
      }

      const fenceQueued = h.seedHistoricalQueuedLegacyUiAction("t1", {
        messageId: "m-q-fence",
        text: "Deploy $release using [suco-thread:t-link]",
        resources: [resource],
        session: { kind: "links", ownerId: "t1", ids: ["t-link"] },
        skills: [{ name: "release", start: 7, end: 15 }],
        pauseReason: "stopped",
        modelOverride: guestModel,
        expectedPermissionMode: THREAD_DEFAULTS.permissionMode,
        uiAction: fenceAction,
      });
      const blockQueued = h.seedHistoricalQueuedLegacyUiAction("t1", {
        messageId: "m-q-block",
        text: "Apply /services/cfg now",
        uiAction: blockAction,
      });
      h.run({ type: "queue.edit", threadId: "t1", messageId: "m-q-block", text: "Apply /services/cfg v2 now" });
      const exactFence = toRestoreEntry(fenceQueued);
      const exactBlock = toRestoreEntry(h.read.queueEntry("m-q-block")!);

      h.run({ type: "queue.remove", threadId: "t1", messageId: "m-q-fence" }, "rem-fence-1");
      h.run({ type: "queue.remove", threadId: "t1", messageId: "m-q-block" }, "rem-block-1");

      // Cross-thread & tampered restores reject with ui_action_invalid without consuming undo evidence.
      assert.throws(
        () => h.run({ type: "queue.restore", threadId: "t-other", entries: [exactFence] }),
        rejected("ui_action_invalid"),
      );
      for (const bad of [
        { ...exactFence, text: `${exactFence.text} (tampered)` },
        { ...exactFence, text: "/clear" },
        { ...exactFence, resources: [] },
        { ...exactFence, sessionIds: [] },
        { ...exactFence, skills: [] },
        { ...exactFence, skills: undefined },
        { ...exactFence, pauseReason: null },
        { ...exactFence, modelOverride: null },
        { ...exactFence, expectedPermissionMode: "full" as const },
        { ...exactFence, uiAction: { ...fenceAction, actionId: "other" } },
        { ...exactBlock, text: blockQueued.text },
      ]) {
        assert.throws(
          () => h.run({ type: "queue.restore", threadId: "t1", entries: [bad] }),
          rejected("ui_action_invalid"),
        );
      }

      // Exact restore with reordered nested keys, shifted position & duplicate ID succeeds and preserves metadata.
      const reorderedFence: QueueRestoreEntry = {
        ...exactFence,
        position: 99,
        resources: [reverseKeys(resource)],
        modelOverride: reverseKeys(guestModel),
        uiAction: reverseKeys(fenceAction),
      };
      const restoreFenceCmd: Command = {
        type: "queue.restore",
        threadId: "t1",
        entries: [reorderedFence, { ...exactFence, text: "ignored dup" }],
      };
      assert.equal(h.run(restoreFenceCmd, "restore-fence-1").duplicate, false);
      h.run({ type: "queue.restore", threadId: "t1", entries: [exactBlock] }, "restore-block-1");

      const restoredFence = h.read.queueEntry("m-q-fence")!;
      assert.deepEqual(restoredFence.uiAction, fenceAction);
      assert.equal(restoredFence.pauseReason, "stopped");
      assert.deepEqual(restoredFence.resources, [resource]);
      assert.deepEqual(restoredFence.session, { kind: "links", ownerId: "t1", ids: ["t-link"] });
      assert.deepEqual(restoredFence.skills, [{ name: "release", start: 7, end: 15 }]);
      assert.deepEqual(restoredFence.guest?.model, guestModel);
      assert.equal(restoredFence.expectedPermissionMode, THREAD_DEFAULTS.permissionMode);
      assert.equal(h.read.queueEntry("m-q-block")?.text, "Apply /services/cfg v2 now");
      assert.equal(h.run(restoreFenceCmd, "restore-fence-1").duplicate, true);
      assert.equal(
        h.run({ type: "queue.remove", threadId: "t1", messageId: "m-q-block" }, "rem-block-1").duplicate,
        true,
      );

      // Single-use AFTER messageId release: dequeue m-q-block + roll back its turn so messageId is free;
      // undo token was genuinely consumed by restore-block-1, so re-restoring MUST reject.
      h.completeTurn("t1", h.read.activeTurn("t1")!.id);
      const blockTurn = h.read.activeTurn("t1")!;
      assert.equal(h.read.item("m-q-block")?.turnId, blockTurn.id);
      h.completeTurn("t1", blockTurn.id);
      h.run({ type: "thread.rollBack", threadId: "t1", fromTurnId: blockTurn.id, scope: null, conversations: [] });
      assert.equal(h.read.messageIdTaken("m-q-block"), false);
      assert.equal(h.read.hasSubmittedUiAction("t1", blockAction), false);
      assert.equal(
        h.run({ type: "queue.remove", threadId: "t1", messageId: "m-q-block" }, "rem-block-1").duplicate,
        true,
      );
      assert.throws(
        () => h.run({ type: "queue.restore", threadId: "t1", entries: [exactBlock] }),
        rejected("ui_action_invalid"),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("legacy undo enforces TTL expiry, mixed-batch atomicity, and dispatchAll rollback atomicity", () => {
    const h = setup(":memory:", { legacyUiUndo: { ttlMs: 1_000, maxEntries: 16, maxBytes: 16_384 } });
    h.createThreadWithAssistantItem("t1", "a-mixed", {
      text: [makeLegacyUiCardFence("legacy_1", "L1", "Run 1"), makeOpenUiCardFence("openui_1", "O1", "Run O1")].join(
        "\n\n",
      ),
      blocks: [makeLegacyUiBlockEnvelope("legacy_2", "L2", "Run 2")],
    });
    h.run({ type: "thread.sendMessage", threadId: "t1", messageId: "m-busy", text: "Busy" });

    h.run({ type: "thread.sendMessage", threadId: "t1", messageId: "m-plain", text: "Plain" });
    const plain = h.read.queueEntry("m-plain")!;
    const legacyExpired = h.seedHistoricalQueuedLegacyUiAction("t1", {
      messageId: "m-legacy-expired",
      text: "Run 1",
      uiAction: { sourceItemId: "a-mixed", source: "fence", blockIndex: 0, actionId: "legacy_1" },
    });
    const legacyValid = h.seedHistoricalQueuedLegacyUiAction("t1", {
      messageId: "m-legacy-valid",
      text: "Run 2",
      uiAction: { sourceItemId: "a-mixed", source: "block", blockIndex: 0, actionId: "legacy_2" },
    });
    h.run({
      type: "thread.sendMessage",
      threadId: "t1",
      messageId: "m-openui",
      text: "Run O1",
      uiAction: { sourceItemId: "a-mixed", source: "openuiFence", blockIndex: 0, actionId: "openui_1" },
    });
    const openui = h.read.queueEntry("m-openui")!;

    h.run({ type: "queue.remove", threadId: "t1", messageId: "m-legacy-expired" });
    h.advanceClock(1_500);
    for (const id of ["m-plain", "m-legacy-valid", "m-openui"])
      h.run({ type: "queue.remove", threadId: "t1", messageId: id });

    // Mixed batch fails atomically without mutating queue or consuming legacyValid's undo token.
    const mixed = [plain, legacyValid, legacyExpired, openui].map(toRestoreEntry);
    assert.throws(
      () => h.run({ type: "queue.restore", threadId: "t1", entries: mixed }),
      rejected("ui_action_invalid"),
    );
    assert.equal(h.read.queue("t1").length, 0);
    assert.throws(
      () => h.run({ type: "queue.restore", threadId: "t1", entries: [toRestoreEntry(legacyExpired)] }),
      rejected("ui_action_invalid"),
    );

    // Rolled-back dispatchAll([queue.restore, failingCommand]) preserves legacyValid's undo token.
    assert.throws(
      () =>
        h.orchestrator.dispatchAll([
          {
            commandId: "tx-res-abort",
            command: { type: "queue.restore", threadId: "t1", entries: [toRestoreEntry(legacyValid)] },
          },
          { commandId: "tx-bad", command: { type: "thread.rename", threadId: "missing", title: "x" } },
        ]),
      rejected("thread_not_found"),
    );
    assert.equal(h.read.queueEntry("m-legacy-valid"), undefined);

    h.run({ type: "queue.restore", threadId: "t1", entries: [plain, legacyValid, openui].map(toRestoreEntry) });
    assert.deepEqual(
      h.read.queue("t1").map((e) => e.id),
      ["m-plain", "m-legacy-valid", "m-openui"],
    );
  });

  test("legacy undo enforces maxEntries/maxBytes oldest-entry eviction and rejects oversized records without displacing valid ones", () => {
    const seedAndRemove = (h: ReturnType<typeof setup>, messageId: string, actionId: string) => {
      const entry = h.seedHistoricalQueuedLegacyUiAction("t1", {
        messageId,
        text: `Run ${actionId}`,
        uiAction: { sourceItemId: "a1", source: "fence", blockIndex: 0, actionId },
      });
      h.run({ type: "queue.remove", threadId: "t1", messageId });
      return toRestoreEntry(entry);
    };

    // 1. Exceeding maxEntries evicts only the oldest record.
    const byCount = setup(":memory:", { legacyUiUndo: { ttlMs: 60_000, maxEntries: 2, maxBytes: 16_384 } });
    byCount.createThreadWithAssistantItem("t1", "a1");
    byCount.run({ type: "thread.sendMessage", threadId: "t1", messageId: "m-busy", text: "Busy" });
    const [c1, c2, c3] = [
      seedAndRemove(byCount, "c1", "act_1"),
      seedAndRemove(byCount, "c2", "act_2"),
      seedAndRemove(byCount, "c3", "act_3"),
    ];
    assert.throws(
      () => byCount.run({ type: "queue.restore", threadId: "t1", entries: [c1] }),
      rejected("ui_action_invalid"),
    );
    byCount.run({ type: "queue.restore", threadId: "t1", entries: [c2, c3] });
    assert.deepEqual(
      byCount.read.queue("t1").map((e) => e.id),
      ["c2", "c3"],
    );

    // 2. Exceeding maxBytes (420B fits 2 small ~203B records) evicts oldest; an oversized record (~439B > 420B) is rejected without displacing valid records.
    const byBytes = setup(":memory:", { legacyUiUndo: { ttlMs: 60_000, maxEntries: 16, maxBytes: 420 } });
    byBytes.createThreadWithAssistantItem("t1", "a1");
    byBytes.run({ type: "thread.sendMessage", threadId: "t1", messageId: "m-busy", text: "Busy" });
    const [b1, b2, b3] = [
      seedAndRemove(byBytes, "b1", "act_1"),
      seedAndRemove(byBytes, "b2", "act_2"),
      seedAndRemove(byBytes, "b3", "act_3"),
    ];
    const oversized = seedAndRemove(byBytes, `b-${"x".repeat(118)}`, "act_big");
    assert.throws(
      () => byBytes.run({ type: "queue.restore", threadId: "t1", entries: [b1] }),
      rejected("ui_action_invalid"),
    );
    assert.throws(
      () => byBytes.run({ type: "queue.restore", threadId: "t1", entries: [oversized] }),
      rejected("ui_action_invalid"),
    );
    byBytes.run({ type: "queue.restore", threadId: "t1", entries: [b2, b3] });
    assert.deepEqual(
      byBytes.read.queue("t1").map((e) => e.id),
      ["b2", "b3"],
    );
  });

  test("queue.restore classifies legacy missing-link failures as ui_action_invalid while keeping session_unavailable for ordinary/OpenUI and filtering duplicate/taken IDs", () => {
    const h = setup();
    h.createThreadWithAssistantItem("t1", "a1", {
      text: [makeLegacyUiCardFence("legacy_ok", "L", "Run"), makeOpenUiCardFence("openui_ok", "O", "Run")].join("\n\n"),
      blocks: [makeLegacyUiBlockEnvelope("ok", "Apply", "Apply")],
    });
    h.createThreadWithAssistantItem("t-live", "a-live");
    h.createThreadWithAssistantItem("t-del", "a-del");

    // Ordinary & active OpenUI keep session_unavailable; withdrawn legacy with deleted link classifies as ui_action_invalid.
    for (const entry of [
      restoreItem("m-ord-bad", "See [suco-thread:gone]", { sessionIds: ["gone"] }),
      restoreItem("m-openui-bad", "See [suco-thread:gone]", {
        sessionIds: ["gone"],
        uiAction: { sourceItemId: "a1", source: "openuiFence", blockIndex: 0, actionId: "openui_ok" },
      }),
    ]) {
      assert.throws(
        () => h.run({ type: "queue.restore", threadId: "t1", entries: [entry] }),
        rejected("session_unavailable"),
      );
    }

    const withdrawn = h.seedHistoricalQueuedLegacyUiAction("t1", {
      messageId: "m-legacy-link-lost",
      text: "Check [suco-thread:t-del]",
      session: { kind: "links", ownerId: "t1", ids: ["t-del"] },
      pauseReason: "stopped",
      uiAction: { sourceItemId: "a1", source: "fence", blockIndex: 0, actionId: "legacy_ok" },
    });
    h.run({ type: "queue.remove", threadId: "t1", messageId: "m-legacy-link-lost" });
    h.run({ type: "thread.delete", threadId: "t-del", confirmed: confirm(["t-del"]) });
    const withdrawnRestore = toRestoreEntry(withdrawn);
    assert.throws(
      () =>
        h.run({ type: "queue.restore", threadId: "t1", entries: [restoreItem("m-ord", "plain"), withdrawnRestore] }),
      rejected("ui_action_invalid"),
    );
    assert.throws(
      () => h.run({ type: "queue.restore", threadId: "t1", entries: [{ ...withdrawnRestore, sessionIds: undefined }] }),
      rejected("ui_action_invalid"),
    );

    // Duplicate & already-taken messageIds are filtered once without tainting valid siblings.
    const live = h.seedHistoricalQueuedLegacyUiAction("t1", {
      messageId: "m-dup-first",
      text: "Use [suco-thread:t-live]",
      session: { kind: "links", ownerId: "t1", ids: ["t-live"] },
      pauseReason: "stopped",
      uiAction: { sourceItemId: "a1", source: "block", blockIndex: 0, actionId: "ok" },
    });
    h.run({ type: "queue.remove", threadId: "t1", messageId: "m-dup-first" });
    const liveRestore = toRestoreEntry(live);
    h.run({
      type: "queue.restore",
      threadId: "t1",
      entries: [liveRestore, { ...liveRestore, text: "tampered", sessionIds: ["gone"] }],
    });
    assert.equal(h.read.queueEntry("m-dup-first")?.text, "Use [suco-thread:t-live]");
    h.run({
      type: "queue.restore",
      threadId: "t1",
      entries: [{ ...liveRestore, sessionIds: ["gone"] }, restoreItem("m-ord-taken", "ok", { position: 5 })],
    });
    assert.ok(h.read.queueEntry("m-ord-taken"));
  });

  test("source rollback, side.destroy, and thread.delete clean legacy undo evidence and strip stale paused queue uiAction while preserving text, pauseReason, and expectedPermissionMode", () => {
    const h = setup();
    const turn1Id = h.createThreadWithAssistantItem("t1", "a1");
    h.run({ type: "thread.sendMessage", threadId: "t1", messageId: "m-t2", text: "Generate second card" });
    const turn2 = h.read.activeTurn("t1")!;
    h.run({
      type: "item.record",
      threadId: "t1",
      turnId: turn2.id,
      itemId: "a2",
      content: { kind: "assistant_message", text: makeLegacyUiCardFence("confirm_t2", "T2", "Confirm card 2") },
    });

    const card1Action: UiSubmittedActionRef = {
      sourceItemId: "a1",
      source: "fence",
      blockIndex: 0,
      actionId: "confirm_storage",
    };
    const card2Action: UiSubmittedActionRef = {
      sourceItemId: "a2",
      source: "fence",
      blockIndex: 0,
      actionId: "confirm_t2",
    };
    const permMode = THREAD_DEFAULTS.permissionMode;

    const removedOnA2 = h.seedHistoricalQueuedLegacyUiAction("t1", {
      messageId: "m-rem-a2",
      text: "Removed",
      uiAction: card2Action,
    });
    h.seedHistoricalQueuedLegacyUiAction("t1", {
      messageId: "m-q-keep",
      text: "Keep card 1",
      expectedPermissionMode: permMode,
      uiAction: card1Action,
    });
    h.seedHistoricalQueuedLegacyUiAction("t1", {
      messageId: "m-q-clear",
      text: "Confirm card 2",
      expectedPermissionMode: permMode,
      uiAction: card2Action,
    });
    h.run({ type: "queue.remove", threadId: "t1", messageId: "m-rem-a2" });

    h.run({ type: "turn.interrupt", threadId: "t1", turnId: turn2.id, withTasks: false });
    h.completeTurn("t1", turn2.id, "interrupted");
    h.run({ type: "thread.rollBack", threadId: "t1", fromTurnId: turn2.id, scope: null, conversations: [] });

    // 1. Removed entry targeting rolled-back a2 rejects restore; paused entry loses uiAction but keeps text, pause state & permission.
    assert.throws(
      () => h.run({ type: "queue.restore", threadId: "t1", entries: [toRestoreEntry(removedOnA2)] }),
      rejected("ui_action_invalid"),
    );
    const rb = h.committed.findLast((e) => e.type === "thread.rolledBack");
    assert.ok(rb && rb.type === "thread.rolledBack");
    assert.deepEqual(rb.payload.clearedQueueUiActionIds, ["m-q-clear"]);
    const cleared = h.read.queueEntry("m-q-clear")!;
    assert.equal(cleared.uiAction, undefined);
    assert.equal(cleared.text, "Confirm card 2");
    assert.equal(cleared.pauseReason, "stopped");
    assert.notEqual(cleared.pausedAt, null);
    assert.equal(cleared.expectedPermissionMode, permMode);
    assert.equal(h.read.hasSubmittedUiAction("t1", card2Action), false);
    assert.deepEqual(h.read.queueEntry("m-q-keep")?.uiAction, card1Action);

    h.run({ type: "queue.remove", threadId: "t1", messageId: "m-q-keep" });
    h.run({ type: "queue.resume", threadId: "t1", entryIds: ["m-q-clear"], expectedPermissionMode: permMode });
    const resumed = h.read.item("m-q-clear");
    assert.ok(
      resumed && resumed.kind === "user_message" && resumed.uiAction === undefined && resumed.text === "Confirm card 2",
    );
    h.completeTurn("t1", h.read.activeTurn("t1")!.id);

    // 2. Non-user queue.removed (side.destroy) does NOT grant undo evidence.
    h.run({
      type: "side.open",
      threadId: "t-side-q",
      ownerThreadId: "t1",
      anchor: {
        mainProvider: THREAD_DEFAULTS.model.provider,
        mainNativeId: null,
        throughTurnId: turn1Id,
        claudeMessageUuid: null,
        codexLastTurnId: null,
        throughOrdinal: h.read.nextItemOrdinal("t1") - 1,
        mainTurnRunning: false,
        mainRunningPrompt: null,
        runningTurnId: null,
        mainRunningPartial: null,
        contextAfter: 0,
      },
    });
    h.run({ type: "thread.sendMessage", threadId: "t-side-q", messageId: "side-u1", text: "Side" });
    const sideTurn = h.read.activeTurn("t-side-q")!;
    h.run({
      type: "item.record",
      threadId: "t-side-q",
      turnId: sideTurn.id,
      itemId: "a-side",
      content: { kind: "assistant_message", text: makeLegacyUiCardFence("side_act", "Side", "Run side") },
    });
    const sideQueued = h.seedHistoricalQueuedLegacyUiAction("t-side-q", {
      messageId: "m-side-legacy",
      text: "Run side",
      pauseReason: "stopped",
      uiAction: { sourceItemId: "a-side", source: "fence", blockIndex: 0, actionId: "side_act" },
    });
    h.completeTurn("t-side-q", sideTurn.id);
    h.run({
      type: "side.destroy",
      threadId: "t-side-q",
      expectedVersion: sideVersion(h.read, h.read.thread("t-side-q")!),
    });
    assert.throws(
      () => h.run({ type: "queue.restore", threadId: "t1", entries: [toRestoreEntry(sideQueued)] }),
      rejected("ui_action_invalid"),
    );

    // 3. thread.delete clears legacy undo evidence even if a fresh thread reuses the same IDs.
    const onA1 = h.seedHistoricalQueuedLegacyUiAction("t1", {
      messageId: "m-del-t1",
      text: "Proceed",
      pauseReason: "stopped",
      uiAction: card1Action,
    });
    h.run({ type: "queue.remove", threadId: "t1", messageId: onA1.id });
    h.run({ type: "thread.delete", threadId: "t1", confirmed: confirm(["t1"]) });
    h.createThreadWithAssistantItem("t1", "a1");
    assert.throws(
      () => h.run({ type: "queue.restore", threadId: "t1", entries: [toRestoreEntry(onA1)] }),
      rejected("ui_action_invalid"),
    );
  });

  test("M5: promoting a side chat opened during a running turn marks :partial as partialSnapshot, strips dangling running-turn uiAction, and rejects new submits against :partial", () => {
    const h = setup();
    const turn1Id = h.createThreadWithAssistantItem("t1", "a1");

    const actionOnEarlierTurn: UiSubmittedActionRef = {
      sourceItemId: "a1",
      source: "fence",
      blockIndex: 0,
      actionId: "confirm_storage",
    };
    const runningTurn = h.seedHistoricalLegacyTurn("t1", {
      messageId: "m-run-start",
      text: "Proceed with SQLite (WAL).",
      uiAction: actionOnEarlierTurn,
    });
    const runningCardFence = makeOpenUiCardFence("running_confirm", "Apply Mid-Turn", "Apply mid-turn patch");
    h.run({
      type: "item.record",
      threadId: "t1",
      turnId: runningTurn.id,
      itemId: "a-running",
      content: { kind: "assistant_message", text: runningCardFence },
    });

    const actionOnRunningCard: UiSubmittedActionRef = {
      sourceItemId: "a-running",
      source: "openuiFence",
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

    const side = h.read.thread("t-side")!;
    h.run({
      type: "side.promote",
      sideThreadId: "t-side",
      threadId: "t-promoted",
      title: "Promoted from side",
      conversations: [],
      expectedVersion: sideVersion(h.read, side),
    });

    // 1. Historical legacy user_message referencing earlier finished turn's card retains its rewritten sourceItemId.
    const copiedStartMsg = h.read.item(forkedId("t-promoted", "m-run-start"));
    assert.ok(copiedStartMsg && copiedStartMsg.kind === "user_message");
    assert.deepEqual(copiedStartMsg.uiAction, {
      ...actionOnEarlierTurn,
      sourceItemId: forkedId("t-promoted", "a1"),
    });

    // 2. Steered user_message referencing running-turn card a-running (not copied) has its dangling uiAction stripped.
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

    // 4. Host refuses any new uiAction submission targeting the `:partial` snapshot item (both OpenUI and legacy).
    for (const source of ["openuiFence", "fence"] as const) {
      assert.throws(
        () =>
          h.run({
            type: "thread.sendMessage",
            threadId: "t-promoted",
            messageId: `m-submit-on-partial-${source}`,
            text: "Apply mid-turn patch",
            uiAction: {
              sourceItemId: partialItemId,
              source,
              blockIndex: 0,
              actionId: "running_confirm",
            },
          }),
        (err: unknown) => err instanceof CommandRejected && err.code === "ui_action_invalid",
      );
    }
  });

  test("M3 + S5: rejects empty text, slash commands, cross-thread/missing/non-assistant sources, and allows mid-sentence paths on active OpenUI submits", () => {
    const h = setup();
    h.createThreadWithAssistantItem("t1", "a1", {
      text: makeOpenUiCardFence("path_ok", "Confirm", "采用 /src/app.ts 方案"),
    });
    h.createThreadWithAssistantItem("t2", "a2", {
      text: makeOpenUiCardFence("act1", "Go", "Go"),
    });

    // 1. Whitespace-only text is rejected as empty_message.
    assert.throws(
      () =>
        h.run({
          type: "thread.sendMessage",
          threadId: "t1",
          messageId: "m-empty",
          text: "   \n\t ",
          uiAction: { sourceItemId: "a1", source: "openuiFence", blockIndex: 0, actionId: "path_ok" },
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
            uiAction: { sourceItemId: "a1", source: "openuiFence", blockIndex: 0, actionId: "path_ok" },
          }),
        (err: unknown) => err instanceof CommandRejected && err.code === "ui_action_invalid",
      );
    }

    // 3. Mid-sentence path like "采用 /src/app.ts 方案" IS allowed on OpenUI submit.
    h.run({
      type: "thread.sendMessage",
      threadId: "t1",
      messageId: "m-path-ok",
      text: "采用 /src/app.ts 方案",
      uiAction: { sourceItemId: "a1", source: "openuiFence", blockIndex: 0, actionId: "path_ok" },
    });
    const pathItem = h.read.item("m-path-ok");
    assert.ok(pathItem && pathItem.kind === "user_message");
    assert.equal(pathItem.text, "采用 /src/app.ts 方案");

    // 4. Cross-thread, non-existent, and non-assistant sources are rejected.
    assert.throws(
      () =>
        h.run({
          type: "thread.sendMessage",
          threadId: "t1",
          messageId: "m-cross",
          text: "Cross-thread attempt",
          uiAction: { sourceItemId: "a2", source: "openuiFence", blockIndex: 0, actionId: "act1" },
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
          uiAction: { sourceItemId: "does-not-exist", source: "openuiFence", blockIndex: 0, actionId: "act1" },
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
          uiAction: { sourceItemId: "t1-u1", source: "openuiFence", blockIndex: 0, actionId: "act1" },
        }),
      (err: unknown) => err instanceof CommandRejected && err.code === "ui_action_invalid",
    );
  });

  test("openuiFence: enforces strict AST actionId validation, forbids extra attachments/refs, supports dedup, rollback unlock, queue restore, and fork rewrite", () => {
    const h = setup();
    const validOpenUiText = [
      "请确认发布方案：",
      "```openui",
      "root = Card([header, approveBtn, cancelBtn])",
      'header = Title("发布审批", "md")',
      'approveBtn = SubmitButton("同意发布", "approve_release", "同意按当前方案发布", "primary")',
      'cancelBtn = SubmitButton("暂缓", "defer_release", "暂缓发布", "secondary")',
      "```",
    ].join("\n");
    h.createThreadWithAssistantItem("t-openui", "a-openui", { text: validOpenUiText });

    const approveRef: UiSubmittedActionRef = {
      sourceItemId: "a-openui",
      source: "openuiFence",
      blockIndex: 0,
      actionId: "approve_release",
    };

    // Forged actionId not present in the OpenUI fence is rejected.
    assert.throws(
      () =>
        h.run({
          type: "thread.sendMessage",
          threadId: "t-openui",
          messageId: "m-openui-forged",
          text: "Forged",
          uiAction: { ...approveRef, actionId: "not_in_fence" },
        }),
      (err: unknown) => err instanceof CommandRejected && err.code === "ui_action_invalid",
    );

    // Out-of-bounds blockIndex is rejected.
    assert.throws(
      () =>
        h.run({
          type: "thread.sendMessage",
          threadId: "t-openui",
          messageId: "m-openui-oob",
          text: "OOB",
          uiAction: { ...approveRef, blockIndex: 1 },
        }),
      (err: unknown) => err instanceof CommandRejected && err.code === "ui_action_invalid",
    );

    // Extra references / skills / resources on uiAction send are rejected.
    assert.throws(
      () =>
        h.run({
          type: "thread.sendMessage",
          threadId: "t-openui",
          messageId: "m-openui-extra-ref",
          text: "同意按当前方案发布",
          references: ["other-thread"],
          uiAction: approveRef,
        }),
      (err: unknown) => err instanceof CommandRejected && err.code === "ui_action_invalid",
    );
    assert.throws(
      () =>
        h.run({
          type: "thread.sendMessage",
          threadId: "t-openui",
          messageId: "m-openui-extra-skill",
          text: "同意按当前方案发布",
          skills: [{ name: "skill-1", start: 0, end: 5 }],
          uiAction: approveRef,
        }),
      (err: unknown) => err instanceof CommandRejected && err.code === "ui_action_invalid",
    );
    // M3: sessionIds on sendMessage are also forbidden for OpenUI submits (even with valid [suco-thread:...] text).
    h.createThreadWithAssistantItem("t-other-link", "a-other-link");
    assert.throws(
      () =>
        h.run({
          type: "thread.sendMessage",
          threadId: "t-openui",
          messageId: "m-openui-extra-session",
          text: "同意按当前方案发布 [suco-thread:t-other-link]",
          sessionIds: ["t-other-link"],
          uiAction: approveRef,
        }),
      (err: unknown) => err instanceof CommandRejected && err.code === "ui_action_invalid",
    );

    // Valid openuiFence submission succeeds and locks only approve_release (sibling defer_release remains unlocked).
    h.run({
      type: "thread.sendMessage",
      threadId: "t-openui",
      messageId: "m-openui-ok",
      text: "同意按当前方案发布",
      uiAction: approveRef,
    });
    const turn2 = h.read.activeTurn("t-openui")!;
    assert.equal(h.read.hasSubmittedUiAction("t-openui", approveRef), true);
    assert.equal(h.read.hasSubmittedUiAction("t-openui", { ...approveRef, actionId: "defer_release" }), false);

    // Duplicate approve_release is rejected.
    assert.throws(
      () =>
        h.run({
          type: "thread.sendMessage",
          threadId: "t-openui",
          messageId: "m-openui-dup",
          text: "同意按当前方案发布",
          uiAction: approveRef,
        }),
      (err: unknown) => err instanceof CommandRejected && err.code === "ui_action_already_submitted",
    );

    // Sibling SubmitButton can still be queued while turn 2 runs, cannot add skills via queue.edit (M3), then removed & restored.
    const deferRef: UiSubmittedActionRef = { ...approveRef, actionId: "defer_release" };
    h.run({
      type: "thread.sendMessage",
      threadId: "t-openui",
      messageId: "m-openui-defer-q",
      text: "暂缓发布",
      uiAction: deferRef,
    });
    assert.equal(h.read.hasSubmittedUiAction("t-openui", deferRef), true);
    assert.throws(
      () =>
        h.run({
          type: "queue.edit",
          threadId: "t-openui",
          messageId: "m-openui-defer-q",
          text: "/skill-1 暂缓发布",
          skills: [{ name: "skill-1", start: 0, end: 8 }],
        }),
      (err: unknown) => err instanceof CommandRejected && err.code === "ui_action_invalid",
    );
    assert.throws(
      () =>
        h.run({
          type: "queue.edit",
          threadId: "t-openui",
          messageId: "m-openui-defer-q",
          text: "使用 $skill-1 暂缓发布",
          skills: [{ name: "skill-1", start: 3, end: 11 }],
        }),
      (err: unknown) => err instanceof CommandRejected && err.code === "ui_action_invalid",
    );
    h.run({ type: "queue.remove", threadId: "t-openui", messageId: "m-openui-defer-q" });
    assert.equal(h.read.hasSubmittedUiAction("t-openui", deferRef), false);

    // queue.restore rejects extra references or sessionIds on uiAction, and accepts clean restore.
    assert.throws(
      () =>
        h.run({
          type: "queue.restore",
          threadId: "t-openui",
          entries: [
            {
              messageId: "m-openui-defer-bad-session",
              text: "暂缓发布 [suco-thread:t-other-link]",
              resources: [],
              references: [],
              sessionIds: ["t-other-link"],
              position: 1,
              pauseReason: null,
              uiAction: deferRef,
            },
          ],
        }),
      (err: unknown) => err instanceof CommandRejected && err.code === "ui_action_invalid",
    );
    assert.throws(
      () =>
        h.run({
          type: "queue.restore",
          threadId: "t-openui",
          entries: [
            {
              messageId: "m-openui-defer-bad",
              text: "暂缓发布",
              resources: [],
              references: ["ref-1"],
              position: 1,
              pauseReason: null,
              uiAction: deferRef,
            },
          ],
        }),
      (err: unknown) => err instanceof CommandRejected && err.code === "ui_action_invalid",
    );
    // Batch-level action deduplication: two distinct messageIds carrying the same uiAction in one queue.restore
    // reject atomically with ui_action_already_submitted and leave the queue empty so a single restore still succeeds.
    assert.throws(
      () =>
        h.run({
          type: "queue.restore",
          threadId: "t-openui",
          entries: [
            restoreItem("m-openui-defer-dup-1", "暂缓发布", { position: 1, pauseReason: null, uiAction: deferRef }),
            restoreItem("m-openui-defer-dup-2", "暂缓发布", { position: 2, pauseReason: null, uiAction: deferRef }),
          ],
        }),
      rejected("ui_action_already_submitted"),
    );
    assert.deepEqual(h.read.queue("t-openui"), []);
    assert.equal(h.read.hasSubmittedUiAction("t-openui", deferRef), false);

    h.run({
      type: "queue.restore",
      threadId: "t-openui",
      entries: [
        {
          messageId: "m-openui-defer-q",
          text: "暂缓发布",
          resources: [],
          references: [],
          position: 1,
          pauseReason: null,
          uiAction: deferRef,
        },
      ],
    });
    assert.equal(h.read.hasSubmittedUiAction("t-openui", deferRef), true);
    h.run({ type: "queue.remove", threadId: "t-openui", messageId: "m-openui-defer-q" });

    // Complete turn 2, fork the thread, and verify sourceItemId rewrite preserves openuiFence lock in fork.
    h.run({
      type: "turn.markCompleted",
      threadId: "t-openui",
      turnId: turn2.id,
      status: "completed",
      error: null,
      usage: null,
    });
    h.run({
      type: "thread.fork",
      sourceThreadId: "t-openui",
      throughTurnId: turn2.id,
      threadId: "t-openui-fork",
      title: "Forked OpenUI",
      asChild: false,
      conversations: [],
    });
    const forkedApproveRef: UiSubmittedActionRef = {
      ...approveRef,
      sourceItemId: forkedId("t-openui-fork", "a-openui"),
    };
    assert.equal(h.read.hasSubmittedUiAction("t-openui-fork", forkedApproveRef), true);

    // Roll back turn 2 on the original thread: approve_release unlocks and can be submitted again.
    h.run({
      type: "thread.rollBack",
      threadId: "t-openui",
      fromTurnId: turn2.id,
      scope: null,
      conversations: [],
    });
    assert.equal(h.read.hasSubmittedUiAction("t-openui", approveRef), false);
    h.run({
      type: "thread.sendMessage",
      threadId: "t-openui",
      messageId: "m-openui-resubmit",
      text: "重新同意发布",
      uiAction: approveRef,
    });
    assert.equal(h.read.hasSubmittedUiAction("t-openui", approveRef), true);
  });

  test("openuiFence: rejects unsupported v2 fence, unclosed fence, @Each/dynamic SubmitButton, and shared 4-block overflow", () => {
    const h = setup();

    // Unsupported version v2
    h.createThreadWithAssistantItem("t-v2", "a-v2", {
      text: '```openui v2\nroot = SubmitButton("Go", "act_v2", "Go")\n```',
    });
    assert.throws(
      () =>
        h.run({
          type: "thread.sendMessage",
          threadId: "t-v2",
          messageId: "m-v2",
          text: "Go",
          uiAction: { sourceItemId: "a-v2", source: "openuiFence", blockIndex: 0, actionId: "act_v2" },
        }),
      (err: unknown) => err instanceof CommandRejected && err.code === "ui_action_invalid",
    );

    // Unclosed openui fence
    h.createThreadWithAssistantItem("t-unclosed", "a-unclosed", {
      text: '```openui\nroot = SubmitButton("Go", "act_unclosed", "Go")',
    });
    assert.throws(
      () =>
        h.run({
          type: "thread.sendMessage",
          threadId: "t-unclosed",
          messageId: "m-unclosed",
          text: "Go",
          uiAction: { sourceItemId: "a-unclosed", source: "openuiFence", blockIndex: 0, actionId: "act_unclosed" },
        }),
      (err: unknown) => err instanceof CommandRejected && err.code === "ui_action_invalid",
    );

    // SubmitButton inside @Each or with dynamic actionId
    h.createThreadWithAssistantItem("t-each", "a-each", {
      text: [
        "```openui",
        'rows = ["A", "B"]',
        'root = Stack(@Each(rows, "r", SubmitButton(r, "dup_in_each", r)))',
        "```",
      ].join("\n"),
    });
    assert.throws(
      () =>
        h.run({
          type: "thread.sendMessage",
          threadId: "t-each",
          messageId: "m-each",
          text: "A",
          uiAction: { sourceItemId: "a-each", source: "openuiFence", blockIndex: 0, actionId: "dup_in_each" },
        }),
      (err: unknown) => err instanceof CommandRejected && err.code === "ui_action_invalid",
    );

    // Shared 4-block budget: 3 suco-ui fences + 1 openui fence (budgetIndex 3, ok) + 2nd openui fence (budgetIndex 4, overflow!)
    const sucoUiCard = `\`\`\`suco-ui\n${JSON.stringify({ root: { type: "text", content: "v1" } })}\n\`\`\``;
    const inBudgetOpenUi = '```openui\nroot = SubmitButton("Go", "in_budget", "Go")\n```';
    const overBudgetOpenUi = '```openui\nroot = SubmitButton("Go", "over_budget", "Go")\n```';
    h.createThreadWithAssistantItem("t-budget", "a-budget", {
      text: [sucoUiCard, sucoUiCard, sucoUiCard, inBudgetOpenUi, overBudgetOpenUi].join("\n\n"),
    });
    // openuiFence blockIndex 0 is the 4th native UI block overall -> allowed.
    h.run({
      type: "thread.sendMessage",
      threadId: "t-budget",
      messageId: "m-in-budget",
      text: "Go",
      uiAction: { sourceItemId: "a-budget", source: "openuiFence", blockIndex: 0, actionId: "in_budget" },
    });
    // openuiFence blockIndex 1 is the 5th native UI block overall -> rejected!
    assert.throws(
      () =>
        h.run({
          type: "thread.sendMessage",
          threadId: "t-budget",
          messageId: "m-over-budget",
          text: "Go",
          uiAction: { sourceItemId: "a-budget", source: "openuiFence", blockIndex: 1, actionId: "over_budget" },
        }),
      (err: unknown) => err instanceof CommandRejected && err.code === "ui_action_invalid",
    );
  });
});
