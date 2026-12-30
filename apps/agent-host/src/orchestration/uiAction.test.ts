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
  const peekNextId = () => `id-${seq + 1}`;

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
    peekNextId,
    createThreadWithAssistantItem,
    seedHistoricalQueuedLegacyUiAction,
    seedHistoricalLegacyTurn,
  };
}

describe("Generative UI uiAction retirement, persistence, and deduplication", () => {
  test("thread.sendMessage rejects new legacy fence and block submissions (idle, busy, steer) while preserving empty_message check", () => {
    const h = setup();
    h.createThreadWithAssistantItem("t1", "a1", {
      text: makeLegacyUiCardFence(),
      blocks: [makeLegacyUiBlockEnvelope("apply_plan", "Apply Plan", "Apply plan A")],
    });

    const fenceAction: UiSubmittedActionRef = {
      sourceItemId: "a1",
      source: "fence",
      blockIndex: 0,
      actionId: "confirm_storage",
    };
    const blockAction: UiSubmittedActionRef = {
      sourceItemId: "a1",
      source: "block",
      blockIndex: 0,
      actionId: "apply_plan",
    };

    // Whitespace-only text still rejects with empty_message before source checks.
    assert.throws(
      () =>
        h.run({
          type: "thread.sendMessage",
          threadId: "t1",
          messageId: "m-empty",
          text: "   \n\t ",
          uiAction: fenceAction,
        }),
      (err: unknown) => err instanceof CommandRejected && err.code === "empty_message",
    );

    // Idle direct submissions for both legacy sources are rejected with ui_action_invalid.
    for (const [label, action] of [
      ["fence", fenceAction],
      ["block", blockAction],
    ] as const) {
      assert.throws(
        () =>
          h.run({
            type: "thread.sendMessage",
            threadId: "t1",
            messageId: `m-idle-${label}`,
            text: "Proceed with SQLite (WAL).",
            uiAction: action,
          }),
        (err: unknown) => err instanceof CommandRejected && err.code === "ui_action_invalid",
        `idle legacy ${label} sendMessage should be rejected`,
      );
      assert.equal(h.read.hasSubmittedUiAction("t1", action), false);
    }

    // Busy queued and steer submissions for both legacy sources are also rejected.
    h.run({ type: "thread.sendMessage", threadId: "t1", messageId: "m-busy", text: "Keep working" });
    for (const [label, action] of [
      ["fence", fenceAction],
      ["block", blockAction],
    ] as const) {
      assert.throws(
        () =>
          h.run({
            type: "thread.sendMessage",
            threadId: "t1",
            messageId: `m-busy-${label}`,
            text: "Queued legacy attempt",
            uiAction: action,
          }),
        (err: unknown) => err instanceof CommandRejected && err.code === "ui_action_invalid",
      );
      assert.throws(
        () =>
          h.run({
            type: "thread.sendMessage",
            threadId: "t1",
            messageId: `m-steer-${label}`,
            text: "Steer legacy attempt",
            steer: true,
            uiAction: action,
          }),
        (err: unknown) => err instanceof CommandRejected && err.code === "ui_action_invalid",
      );
    }
  });

  test("historical legacy user_message persists across Host restart, preserves command receipt idempotency, and blocks new submits", () => {
    const dir = makeTempDir("suco-ui-action-legacy-hist-");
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
      h.seedHistoricalLegacyTurn("t1", {
        messageId: "m-submit-1",
        text: "Proceed with SQLite (WAL).",
        uiAction: action,
        commandId: "submit-cmd-1",
      });

      assert.equal(h.read.hasSubmittedUiAction("t1", action), true);
      const persisted = h.read.item("m-submit-1");
      assert.ok(persisted && persisted.kind === "user_message");
      assert.deepEqual(persisted.uiAction, action);

      // Idempotent retry with the same historical commandId succeeds as duplicate without hitting retirement rejection.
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

      // Distinct commandId/messageId is rejected as ui_action_invalid.
      assert.throws(
        () =>
          h.run({
            type: "thread.sendMessage",
            threadId: "t1",
            messageId: "m-submit-dup",
            text: "Proceed with SQLite (WAL).",
            uiAction: action,
          }),
        (err: unknown) => err instanceof CommandRejected && err.code === "ui_action_invalid",
      );

      // Survives DB reopen (cross-restart persistence + event decoding).
      h.db.close();
      const reopenedDb = openDatabase(dbPath);
      try {
        const reopened = new Orchestrator(reopenedDb);
        assert.equal(reopened.readModel.hasSubmittedUiAction("t1", action), true);
        const reloadedItem = reopened.readModel.item("m-submit-1");
        assert.ok(reloadedItem && reloadedItem.kind === "user_message");
        assert.deepEqual(reloadedItem.uiAction, action);
        const events = reopened.events.readAfter(0, 100);
        assert.ok(events.some((e) => e.type === "turn.requested" && e.payload.message.id === "m-submit-1"));
        assert.throws(
          () =>
            reopened.dispatch({
              commandId: "post-restart-legacy",
              command: {
                type: "thread.sendMessage",
                threadId: "t1",
                messageId: "m-submit-after-restart",
                text: "Repeat after restart",
                uiAction: action,
              },
            }),
          (err: unknown) => err instanceof CommandRejected && err.code === "ui_action_invalid",
        );
      } finally {
        reopenedDb.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("already-queued historical legacy block entry supports queue.edit, survives restart + host.recover, resumes, and dequeues preserving uiAction", () => {
    const dir = makeTempDir("suco-ui-action-queue-");
    const dbPath = `${dir}/state.sqlite`;
    try {
      const h = setup(dbPath);
      h.createThreadWithAssistantItem("t1", "a1", {
        text: "Two structured cards attached.",
        blocks: [
          makeLegacyUiBlockEnvelope("preview_plan", "Preview Plan", "Preview plan"),
          makeLegacyUiBlockEnvelope("apply_plan", "Apply Plan", "Apply plan A"),
        ],
      });

      // Start an active turn so the seeded historical legacy queue entry waits behind it.
      h.run({ type: "thread.sendMessage", threadId: "t1", messageId: "m-busy", text: "Keep working" });
      const activeTurn = h.read.activeTurn("t1")!;

      const action: UiSubmittedActionRef = {
        sourceItemId: "a1",
        source: "block",
        blockIndex: 1,
        actionId: "apply_plan",
      };

      h.seedHistoricalQueuedLegacyUiAction("t1", {
        messageId: "m-queued-ui",
        text: "Apply plan A",
        uiAction: action,
      });

      const queued = h.read.queueEntry("m-queued-ui");
      assert.ok(queued);
      assert.deepEqual(queued.uiAction, action);
      assert.equal(h.read.hasSubmittedUiAction("t1", action), true);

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

      // Reopen DB while still queued: queue_entries.ui_action persists across restart; host.recover pauses it,
      // and queue.resume dequeues it into a user_message item preserving uiAction and edited text.
      h.db.close();
      const reopenedDb = openDatabase(dbPath);
      try {
        const reopened = new Orchestrator(reopenedDb);
        assert.deepEqual(reopened.readModel.queueEntry("m-queued-ui")?.uiAction, action);
        assert.equal(reopened.readModel.hasSubmittedUiAction("t1", action), true);

        reopened.dispatch({ commandId: "recover-1", command: { type: "host.recover" } });
        assert.equal(reopened.readModel.turn(activeTurn.id)?.status, "interrupted");
        const recovered = reopened.readModel.queueEntry("m-queued-ui");
        assert.ok(recovered);
        assert.equal(recovered.pauseReason, "host_restarted");
        assert.deepEqual(recovered.uiAction, action);

        reopened.dispatch({
          commandId: "resume-after-restart",
          command: { type: "queue.resume", threadId: "t1", entryIds: ["m-queued-ui"] },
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

  test("steering a historically queued legacy uiAction preserves uiAction onto the steered user_message item", () => {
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

    h.seedHistoricalQueuedLegacyUiAction("t1", {
      messageId: "m-steer-ui",
      text: "Switch to option B",
      uiAction: action,
      steering: true,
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

  test("legacy queue.remove + queue.restore: verifies full context/resources/skills/sessionIds/model/permission, rejects tampering and forgery, enforces single-use and command replay", async () => {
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

      // Stage and commit a real resource so readPinned verifies it cleanly across remove -> restore.
      const thread1 = h.read.thread("t1")!;
      const staged = await h.orchestrator.resources.save(
        "manifest.txt",
        "text/plain",
        Buffer.from("release-manifest", "utf8"),
      );
      const resource = h.orchestrator.resources.commit(staged, "host", thread1.workspaceId, thread1.id);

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

      // 1. Forged queue.restore (never removed via queue.remove) is rejected for both legacy sources.
      for (const action of [fenceAction, blockAction]) {
        assert.throws(
          () =>
            h.run({
              type: "queue.restore",
              threadId: "t1",
              entries: [
                {
                  messageId: `m-forged-${action.source}`,
                  text: "Forged restore",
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
      }

      // 2. Seed rich legacy fence + block entries with resources, sessionIds, skills, modelOverride, expectedPermissionMode, pauseReason.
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

      // Edit block entry BEFORE removing: undo evidence must match the post-edit text, not pre-edit text.
      h.run({
        type: "queue.edit",
        threadId: "t1",
        messageId: "m-q-block",
        text: "Apply /services/cfg v2 now",
      });
      const editedBlockQueued = h.read.queueEntry("m-q-block")!;
      assert.equal(editedBlockQueued.text, "Apply /services/cfg v2 now");

      // Actively remove both entries via queue.remove.
      h.run({ type: "queue.remove", threadId: "t1", messageId: "m-q-fence" }, "rem-fence-1");
      h.run({ type: "queue.remove", threadId: "t1", messageId: "m-q-block" }, "rem-block-1");
      assert.equal(h.read.hasSubmittedUiAction("t1", fenceAction), false);
      assert.equal(h.read.hasSubmittedUiAction("t1", blockAction), false);

      const exactFenceRestore = toRestoreEntry(fenceQueued);
      const exactBlockRestore = toRestoreEntry(editedBlockQueued);

      // 3. Any tampering or cross-thread restore fails with ui_action_invalid WITHOUT consuming the undo record.
      assert.throws(
        () => h.run({ type: "queue.restore", threadId: "t-other", entries: [exactFenceRestore] }),
        (err: unknown) => err instanceof CommandRejected && err.code === "ui_action_invalid",
      );
      for (const badEntry of [
        { ...exactFenceRestore, text: "Deploy $release using [suco-thread:t-link] (tampered)" },
        { ...exactFenceRestore, text: "/clear" },
        { ...exactFenceRestore, resources: [] },
        { ...exactFenceRestore, sessionIds: [] },
        { ...exactFenceRestore, skills: [] },
        { ...exactFenceRestore, skills: undefined },
        { ...exactFenceRestore, pauseReason: null },
        { ...exactFenceRestore, modelOverride: null },
        { ...exactFenceRestore, expectedPermissionMode: "full" as const },
        { ...exactFenceRestore, uiAction: { ...fenceAction, actionId: "other" } },
        { ...exactBlockRestore, text: blockQueued.text }, // pre-edit text must fail
      ]) {
        assert.throws(
          () => h.run({ type: "queue.restore", threadId: "t1", entries: [badEntry] }),
          (err: unknown) => err instanceof CommandRejected && err.code === "ui_action_invalid",
        );
      }

      // 4. Restoring with exact payloads (including reordered nested keys and shifted position) succeeds.
      // Duplicate messageId in command.entries keeps the first occurrence consistently with buildRestoredQueue.
      assert.equal(resource.kind, "user_input");
      const reorderedFenceRestore: QueueRestoreEntry = {
        ...exactFenceRestore,
        position: 99,
        resources: [
          {
            name: resource.name,
            mediaKind: resource.mediaKind,
            size: resource.size,
            mime: resource.mime,
            blobDigest: resource.blobDigest,
            inputId: resource.inputId,
            environmentId: resource.environmentId,
            kind: resource.kind,
          },
        ],
        modelOverride: {
          ultracode: guestModel.ultracode,
          speed: guestModel.speed,
          effort: guestModel.effort,
          model: guestModel.model,
          provider: guestModel.provider,
        },
        uiAction: {
          actionId: fenceAction.actionId,
          blockIndex: fenceAction.blockIndex,
          source: fenceAction.source,
          sourceItemId: fenceAction.sourceItemId,
        },
      };
      const restoreAck = h.run(
        {
          type: "queue.restore",
          threadId: "t1",
          entries: [reorderedFenceRestore, { ...exactFenceRestore, text: "ignored duplicate id" }],
        },
        "restore-fence-1",
      );
      assert.equal(restoreAck.duplicate, false);
      h.run({ type: "queue.restore", threadId: "t1", entries: [exactBlockRestore] }, "restore-block-1");

      const restoredFence = h.read.queueEntry("m-q-fence");
      assert.ok(restoredFence);
      assert.deepEqual(restoredFence.uiAction, fenceAction);
      assert.equal(restoredFence.text, fenceQueued.text);
      assert.equal(restoredFence.pauseReason, "stopped");
      assert.deepEqual(restoredFence.resources, [resource]);
      assert.deepEqual(restoredFence.session, { kind: "links", ownerId: "t1", ids: ["t-link"] });
      assert.deepEqual(restoredFence.skills, [{ name: "release", start: 7, end: 15 }]);
      assert.deepEqual(restoredFence.guest?.model, guestModel);
      assert.equal(restoredFence.expectedPermissionMode, THREAD_DEFAULTS.permissionMode);

      const restoredBlock = h.read.queueEntry("m-q-block");
      assert.ok(restoredBlock);
      assert.deepEqual(restoredBlock.uiAction, blockAction);
      assert.equal(restoredBlock.text, "Apply /services/cfg v2 now");

      // 5. Replaying restore commandId returns duplicate: true; replaying queue.remove commandId returns duplicate: true
      // and must NOT recreate undo evidence after the entry is gone.
      assert.equal(
        h.run(
          {
            type: "queue.restore",
            threadId: "t1",
            entries: [reorderedFenceRestore, { ...exactFenceRestore, text: "ignored duplicate id" }],
          },
          "restore-fence-1",
        ).duplicate,
        true,
      );
      assert.equal(
        h.run({ type: "queue.remove", threadId: "t1", messageId: "m-q-block" }, "rem-block-1").duplicate,
        true,
      );

      // Dequeue m-q-block and roll back its turn so m-q-block is no longer taken or submitted;
      // its undo record was already consumed by restore-block-1, so restoring again MUST be rejected!
      const activeTurn = h.read.activeTurn("t1")!;
      h.run({
        type: "turn.markCompleted",
        threadId: "t1",
        turnId: activeTurn.id,
        status: "completed",
        error: null,
        usage: null,
      });
      const blockTurn = h.read.activeTurn("t1")!;
      assert.equal(h.read.item("m-q-block")?.turnId, blockTurn.id);
      h.run({
        type: "turn.markCompleted",
        threadId: "t1",
        turnId: blockTurn.id,
        status: "completed",
        error: null,
        usage: null,
      });
      h.run({
        type: "thread.rollBack",
        threadId: "t1",
        fromTurnId: blockTurn.id,
        scope: null,
        conversations: [],
      });
      assert.equal(h.read.messageIdTaken("m-q-block"), false);
      assert.equal(h.read.hasSubmittedUiAction("t1", blockAction), false);

      // Replaying rem-block-1 again still does not recreate undo evidence.
      assert.equal(
        h.run({ type: "queue.remove", threadId: "t1", messageId: "m-q-block" }, "rem-block-1").duplicate,
        true,
      );
      assert.throws(
        () => h.run({ type: "queue.restore", threadId: "t1", entries: [exactBlockRestore] }),
        (err: unknown) => err instanceof CommandRejected && err.code === "ui_action_invalid",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("duplicate legacy uiAction in restore batch or against already-submitted item rejects with ui_action_already_submitted", () => {
    const h = setup();
    h.createThreadWithAssistantItem("t1", "a1");
    h.run({ type: "thread.sendMessage", threadId: "t1", messageId: "m-busy", text: "Busy" });

    const action: UiSubmittedActionRef = {
      sourceItemId: "a1",
      source: "fence",
      blockIndex: 0,
      actionId: "confirm_storage",
    };

    // Seed two distinct historical queue entries carrying the same uiAction, then actively withdraw both.
    const q1 = h.seedHistoricalQueuedLegacyUiAction("t1", {
      messageId: "m-dup-1",
      text: "Proceed 1",
      uiAction: action,
    });
    const q2 = h.seedHistoricalQueuedLegacyUiAction("t1", {
      messageId: "m-dup-2",
      text: "Proceed 2",
      uiAction: action,
    });
    h.run({ type: "queue.remove", threadId: "t1", messageId: "m-dup-1" });
    h.run({ type: "queue.remove", threadId: "t1", messageId: "m-dup-2" });

    // Restoring both in one batch rejects with ui_action_already_submitted and leaves both undo records intact.
    assert.throws(
      () =>
        h.run({
          type: "queue.restore",
          threadId: "t1",
          entries: [toRestoreEntry(q1), toRestoreEntry(q2)],
        }),
      (err: unknown) => err instanceof CommandRejected && err.code === "ui_action_already_submitted",
    );

    // Restoring q1 alone succeeds; restoring q2 afterward rejects with ui_action_already_submitted.
    h.run({ type: "queue.restore", threadId: "t1", entries: [toRestoreEntry(q1)] });
    assert.throws(
      () => h.run({ type: "queue.restore", threadId: "t1", entries: [toRestoreEntry(q2)] }),
      (err: unknown) => err instanceof CommandRejected && err.code === "ui_action_already_submitted",
    );
  });

  test("mixed restore batch preserves conflict isolation for plain, valid legacy, invalid/expired legacy, and OpenUI entries", () => {
    const h = setup(":memory:", { legacyUiUndo: { ttlMs: 1_000, maxEntries: 16, maxBytes: 16_384 } });
    h.createThreadWithAssistantItem("t1", "a-mixed", {
      text: [
        makeLegacyUiCardFence("legacy_1", "Legacy 1", "Run legacy 1"),
        makeOpenUiCardFence("openui_1", "OpenUI 1", "Run openui 1"),
      ].join("\n\n"),
      blocks: [makeLegacyUiBlockEnvelope("legacy_2", "Legacy 2", "Run legacy 2")],
    });
    h.run({ type: "thread.sendMessage", threadId: "t1", messageId: "m-busy", text: "Busy" });

    // Queue plain, two legacy, and one OpenUI entry.
    h.run({ type: "thread.sendMessage", threadId: "t1", messageId: "m-plain", text: "Plain queued follow-up" });
    const plainEntry = h.read.queueEntry("m-plain")!;

    const legacyExpiredEntry = h.seedHistoricalQueuedLegacyUiAction("t1", {
      messageId: "m-legacy-expired",
      text: "Run legacy 1",
      uiAction: { sourceItemId: "a-mixed", source: "fence", blockIndex: 0, actionId: "legacy_1" },
    });
    const legacyValidEntry = h.seedHistoricalQueuedLegacyUiAction("t1", {
      messageId: "m-legacy-valid",
      text: "Run legacy 2",
      uiAction: { sourceItemId: "a-mixed", source: "block", blockIndex: 0, actionId: "legacy_2" },
    });
    h.run({
      type: "thread.sendMessage",
      threadId: "t1",
      messageId: "m-openui",
      text: "Run openui 1",
      uiAction: { sourceItemId: "a-mixed", source: "openuiFence", blockIndex: 0, actionId: "openui_1" },
    });
    const openuiEntry = h.read.queueEntry("m-openui")!;

    // Remove legacyExpiredEntry early, let its TTL expire, then remove the other three.
    h.run({ type: "queue.remove", threadId: "t1", messageId: "m-legacy-expired" });
    h.advanceClock(1_500);
    h.run({ type: "queue.remove", threadId: "t1", messageId: "m-plain" });
    h.run({ type: "queue.remove", threadId: "t1", messageId: "m-legacy-valid" });
    h.run({ type: "queue.remove", threadId: "t1", messageId: "m-openui" });

    const mixedEntries = [
      toRestoreEntry(plainEntry),
      toRestoreEntry(legacyValidEntry),
      toRestoreEntry(legacyExpiredEntry),
      toRestoreEntry(openuiEntry),
    ];

    // Combined batch rejects atomically with ui_action_invalid and does NOT consume legacyValidEntry's undo record!
    assert.throws(
      () => h.run({ type: "queue.restore", threadId: "t1", entries: mixedEntries }),
      (err: unknown) => err instanceof CommandRejected && err.code === "ui_action_invalid",
    );
    assert.equal(h.read.queue("t1").length, 0);

    // Client-style conflict isolation retries one by one: plain, valid legacy, and OpenUI all succeed; expired legacy fails.
    const restored: string[] = [];
    const failed: string[] = [];
    for (const entry of mixedEntries) {
      try {
        h.run({ type: "queue.restore", threadId: "t1", entries: [entry], atEnd: true });
        restored.push(entry.messageId);
      } catch (error) {
        assert.ok(error instanceof CommandRejected && error.code === "ui_action_invalid");
        failed.push(entry.messageId);
      }
    }
    assert.deepEqual(restored, ["m-plain", "m-legacy-valid", "m-openui"]);
    assert.deepEqual(failed, ["m-legacy-expired"]);
  });

  test("restoreQueued classifies legacy session_unavailable as ui_action_invalid, preserves ordinary/OpenUI errors, and selects duplicate IDs once", () => {
    const h = setup();
    h.createThreadWithAssistantItem("t1", "a1", {
      text: [
        makeLegacyUiCardFence("legacy_ok", "Legacy", "Run legacy"),
        makeOpenUiCardFence("openui_ok", "OpenUI", "Run openui"),
      ].join("\n\n"),
      blocks: [makeLegacyUiBlockEnvelope("ok", "Apply", "Apply block")],
    });
    h.createThreadWithAssistantItem("t-live", "a-live");
    h.createThreadWithAssistantItem("t-del", "a-del");

    // 1. Idle thread counterexample: mixed batch [ordinary, legacy block with sessionIds: ["gone"]]
    // must classify as ui_action_invalid on dispatch, enabling per-entry isolation so the ordinary entry restores cleanly.
    assert.equal(h.read.activeTurn("t1"), undefined);
    const idleMixedCmd: Extract<Command, { type: "queue.restore" }> = {
      type: "queue.restore",
      threadId: "t1",
      entries: [
        {
          messageId: "ordinary",
          text: "other",
          resources: [],
          references: [],
          position: 1,
          pauseReason: "stopped",
        },
        {
          messageId: "legacy",
          text: "other",
          resources: [],
          references: [],
          sessionIds: ["gone"],
          position: 2,
          pauseReason: "stopped",
          uiAction: { source: "block", sourceItemId: "a1", actionId: "ok", blockIndex: 0 },
        },
      ],
    };
    assert.throws(
      () => h.run(idleMixedCmd),
      (err: unknown) => err instanceof CommandRejected && err.code === "ui_action_invalid",
    );
    // Isolating per entry restores ordinary while rejecting legacy with ui_action_invalid.
    h.run({ type: "queue.restore", threadId: "t1", entries: [idleMixedCmd.entries[0]!], atEnd: true });
    assert.ok(h.read.queueEntry("ordinary"));
    assert.throws(
      () => h.run({ type: "queue.restore", threadId: "t1", entries: [idleMixedCmd.entries[1]!], atEnd: true }),
      (err: unknown) => err instanceof CommandRejected && err.code === "ui_action_invalid",
    );
    h.run({ type: "queue.remove", threadId: "t1", messageId: "ordinary" });

    // 2. Real withdrawn legacy fence entry whose linked thread t-del is later deleted:
    // dispatch returns ui_action_invalid (never swallowing/stripping links).
    h.run({ type: "thread.sendMessage", threadId: "t1", messageId: "m-busy-links", text: "Busy" });
    const busyTurn = h.read.activeTurn("t1")!;
    const withdrawnLegacy = h.seedHistoricalQueuedLegacyUiAction("t1", {
      messageId: "m-legacy-link-lost",
      text: "Check [suco-thread:t-del]",
      session: { kind: "links", ownerId: "t1", ids: ["t-del"] },
      pauseReason: "stopped",
      uiAction: { sourceItemId: "a1", source: "fence", blockIndex: 0, actionId: "legacy_ok" },
    });
    h.run({ type: "queue.remove", threadId: "t1", messageId: "m-legacy-link-lost" });
    h.run({ type: "thread.delete", threadId: "t-del", confirmed: confirm(["t-del"]) });
    h.run({
      type: "turn.markCompleted",
      threadId: "t1",
      turnId: busyTurn.id,
      status: "completed",
      error: null,
      usage: null,
    });
    const withdrawnRestore = toRestoreEntry(withdrawnLegacy);
    const lostLinkMixedCmd: Extract<Command, { type: "queue.restore" }> = {
      type: "queue.restore",
      threadId: "t1",
      entries: [
        {
          messageId: "m-ord-after-del",
          text: "plain survivor",
          resources: [],
          references: [],
          position: 1,
          pauseReason: "stopped",
        },
        withdrawnRestore,
      ],
    };
    assert.throws(
      () => h.run(lostLinkMixedCmd),
      (err: unknown) => err instanceof CommandRejected && err.code === "ui_action_invalid",
    );
    // Stripping sessionIds to try to bypass the lost link is also rejected by the undo digest check.
    assert.throws(
      () =>
        h.run({
          type: "queue.restore",
          threadId: "t1",
          entries: [{ ...withdrawnRestore, sessionIds: undefined }],
        }),
      (err: unknown) => err instanceof CommandRejected && err.code === "ui_action_invalid",
    );
    // Ordinary entry still restores independently.
    h.run({ type: "queue.restore", threadId: "t1", entries: [lostLinkMixedCmd.entries[0]!], atEnd: true });
    assert.ok(h.read.queueEntry("m-ord-after-del"));
    h.run({ type: "queue.remove", threadId: "t1", messageId: "m-ord-after-del" });

    // 3. Ordinary entries and OpenUI entries preserve session_unavailable unchanged.
    const ordBadLinkCmd: Extract<Command, { type: "queue.restore" }> = {
      type: "queue.restore",
      threadId: "t1",
      entries: [
        {
          messageId: "m-ord-bad-link",
          text: "See [suco-thread:gone]",
          resources: [],
          references: [],
          sessionIds: ["gone"],
          position: 1,
          pauseReason: "stopped",
        },
      ],
    };
    assert.throws(
      () => h.run(ordBadLinkCmd),
      (err: unknown) => err instanceof CommandRejected && err.code === "session_unavailable",
    );
    const openUiBadLinkCmd: Extract<Command, { type: "queue.restore" }> = {
      type: "queue.restore",
      threadId: "t1",
      entries: [
        {
          messageId: "m-openui-bad-link",
          text: "Run openui [suco-thread:gone]",
          resources: [],
          references: [],
          sessionIds: ["gone"],
          position: 1,
          pauseReason: "stopped",
          uiAction: { sourceItemId: "a1", source: "openuiFence", blockIndex: 0, actionId: "openui_ok" },
        },
      ],
    };
    assert.throws(
      () => h.run(openUiBadLinkCmd),
      (err: unknown) => err instanceof CommandRejected && err.code === "session_unavailable",
    );

    // 4. Duplicate messageId & already-taken messageId are filtered once:
    // a trailing duplicate entry with broken sessionIds does not taint the selected first entry,
    // and an already-taken legacy entry with broken sessionIds is skipped cleanly.
    const validLiveLegacy = h.seedHistoricalQueuedLegacyUiAction("t1", {
      messageId: "m-dup-first",
      text: "Use [suco-thread:t-live]",
      session: { kind: "links", ownerId: "t1", ids: ["t-live"] },
      pauseReason: "stopped",
      uiAction: { sourceItemId: "a1", source: "block", blockIndex: 0, actionId: "ok" },
    });
    h.run({ type: "queue.remove", threadId: "t1", messageId: "m-dup-first" });
    const validLiveRestore = toRestoreEntry(validLiveLegacy);

    const dupIdCmd: Extract<Command, { type: "queue.restore" }> = {
      type: "queue.restore",
      threadId: "t1",
      entries: [
        validLiveRestore,
        {
          ...validLiveRestore,
          text: "tampered duplicate",
          sessionIds: ["gone"],
        },
      ],
    };
    h.run(dupIdCmd);
    assert.equal(h.read.queueEntry("m-dup-first")?.text, "Use [suco-thread:t-live]");

    // Already-taken m-dup-first (even with broken sessionIds in a repeated restore) is skipped,
    // allowing a sibling ordinary entry in the same command to restore normally.
    const takenSiblingCmd: Extract<Command, { type: "queue.restore" }> = {
      type: "queue.restore",
      threadId: "t1",
      entries: [
        { ...validLiveRestore, sessionIds: ["gone"] },
        {
          messageId: "m-ord-alongside-taken",
          text: "ordinary alongside taken",
          resources: [],
          references: [],
          position: 5,
          pauseReason: "stopped",
        },
      ],
    };
    h.run(takenSiblingCmd);
    assert.ok(h.read.queueEntry("m-ord-alongside-taken"));
  });

  test("Orchestrator.dispatchAll stages legacy undo records and consumptions atomically across rollback, retry, and same-batch dedup", () => {
    const h = setup();
    h.createThreadWithAssistantItem("t1", "a1");
    h.run({ type: "thread.sendMessage", threadId: "t1", messageId: "m-busy", text: "Busy" });

    const action: UiSubmittedActionRef = {
      sourceItemId: "a1",
      source: "fence",
      blockIndex: 0,
      actionId: "confirm_storage",
    };
    const entry = h.seedHistoricalQueuedLegacyUiAction("t1", {
      messageId: "m-tx-1",
      text: "Proceed transactionally",
      uiAction: action,
    });
    const restore = toRestoreEntry(entry);

    // 1. Rolled-back dispatchAll([queue.remove, failingCommand]) leaves queue intact and creates NO undo record.
    assert.throws(
      () =>
        h.orchestrator.dispatchAll([
          { commandId: "tx-rem-abort", command: { type: "queue.remove", threadId: "t1", messageId: "m-tx-1" } },
          { commandId: "tx-bad", command: { type: "thread.rename", threadId: "missing-thread", title: "x" } },
        ]),
      (err: unknown) => err instanceof CommandRejected && err.code === "thread_not_found",
    );
    assert.ok(h.read.queueEntry("m-tx-1"));

    // 2. Commit queue.remove, then fail dispatchAll([queue.restore, failingCommand]) and fail via alsoInTransaction:
    // neither failure may consume the undo record, so a subsequent retry succeeds!
    // A dropped withdrawal response is retried with the original command ID.
    const remove = { type: "queue.remove", threadId: "t1", messageId: "m-tx-1" } as const;
    h.run(remove, "tx-remove");
    assert.equal(h.run(remove, "tx-remove").duplicate, true);
    assert.throws(
      () =>
        h.orchestrator.dispatchAll([
          { commandId: "tx-res-abort-1", command: { type: "queue.restore", threadId: "t1", entries: [restore] } },
          { commandId: "tx-bad-2", command: { type: "thread.rename", threadId: "missing-thread", title: "x" } },
        ]),
      (err: unknown) => err instanceof CommandRejected && err.code === "thread_not_found",
    );
    assert.equal(h.read.queueEntry("m-tx-1"), undefined);

    assert.throws(
      () =>
        h.orchestrator.dispatchAll(
          [{ commandId: "tx-res-abort-2", command: { type: "queue.restore", threadId: "t1", entries: [restore] } }],
          () => {
            throw new Error("simulated outbox failure");
          },
        ),
      /simulated outbox failure/,
    );
    assert.equal(h.read.queueEntry("m-tx-1"), undefined);

    assert.throws(
      () =>
        h.orchestrator.dispatch({
          commandId: "tx-res-admission-denied",
          command: { type: "queue.restore", threadId: "t1", entries: [restore] },
          admission: {
            checkExecution: () => {
              throw new CommandRejected("permission_mode_unsupported", "blocked by admission");
            },
            checkIdentity: () => {
              throw new CommandRejected("permission_mode_unsupported", "blocked by admission");
            },
            checkQuestionReply: () => {},
          },
        }),
      (err: unknown) => err instanceof CommandRejected && err.code === "permission_mode_unsupported",
    );

    // Retry succeeds after rolled-back transactions and admission rejection!
    h.run({ type: "queue.restore", threadId: "t1", entries: [restore] });
    assert.deepEqual(h.read.queueEntry("m-tx-1")?.uiAction, action);

    // 3. Same dispatchAll([queue.edit, queue.remove, queue.restore]) snapshots the post-edit entry before projection
    // and consumes the staged record when restored.
    const editedRestore: QueueRestoreEntry = { ...restore, text: "Proceed transactionally v2" };
    h.orchestrator.dispatchAll([
      {
        commandId: "same-tx-edit",
        command: { type: "queue.edit", threadId: "t1", messageId: "m-tx-1", text: editedRestore.text },
      },
      { commandId: "same-tx-rem", command: { type: "queue.remove", threadId: "t1", messageId: "m-tx-1" } },
      { commandId: "same-tx-res", command: { type: "queue.restore", threadId: "t1", entries: [editedRestore] } },
    ]);
    assert.equal(h.read.queueEntry("m-tx-1")?.text, editedRestore.text);
    assert.deepEqual(h.read.queueEntry("m-tx-1")?.uiAction, action);

    // 4. Same dispatchAll cannot double-restore once consumed (restore -> complete -> rollback -> second restore fails).
    const busyTurn = h.read.activeTurn("t1")!;
    h.run({ type: "queue.remove", threadId: "t1", messageId: "m-tx-1" });
    h.run({
      type: "turn.markCompleted",
      threadId: "t1",
      turnId: busyTurn.id,
      status: "completed",
      error: null,
      usage: null,
    });
    const predictedTurnId = h.peekNextId();
    assert.throws(
      () =>
        h.orchestrator.dispatchAll([
          // Idle thread: restore immediately creates pending turn `predictedTurnId` with item m-tx-1 and consumes undo record.
          { commandId: "dbl-res-1", command: { type: "queue.restore", threadId: "t1", entries: [editedRestore] } },
          // Complete & roll back that turn in the same transaction so m-tx-1 is no longer taken or submitted.
          {
            commandId: "dbl-complete",
            command: {
              type: "turn.markCompleted",
              threadId: "t1",
              turnId: predictedTurnId,
              status: "completed",
              error: null,
              usage: null,
            },
          },
          {
            commandId: "dbl-rollback",
            command: {
              type: "thread.rollBack",
              threadId: "t1",
              fromTurnId: predictedTurnId,
              scope: null,
              conversations: [],
            },
          },
          // Second restore in the same dispatchAll must see the staged consumption and reject with ui_action_invalid!
          { commandId: "dbl-res-2", command: { type: "queue.restore", threadId: "t1", entries: [editedRestore] } },
        ]),
      (err: unknown) => err instanceof CommandRejected && err.code === "ui_action_invalid",
    );
    // Because the 4-command batch rolled back atomically, m-tx-1's undo record was NOT consumed and a single restore succeeds.
    h.run({ type: "queue.restore", threadId: "t1", entries: [editedRestore] });
    const restoredTurn = h.read.activeTurn("t1")!;
    h.run({
      type: "turn.markCompleted",
      threadId: "t1",
      turnId: restoredTurn.id,
      status: "completed",
      error: null,
      usage: null,
    });
    h.run({
      type: "thread.rollBack",
      threadId: "t1",
      fromTurnId: restoredTurn.id,
      scope: null,
      conversations: [],
    });
    // Now that the single restore committed & consumed the record, restoring again is permanently rejected.
    assert.throws(
      () => h.run({ type: "queue.restore", threadId: "t1", entries: [editedRestore] }),
      (err: unknown) => err instanceof CommandRejected && err.code === "ui_action_invalid",
    );
  });

  test("Orchestrator legacyUiUndo maxEntries eviction, resource readPinned failure rollback, and data.clear invalidation", async () => {
    const dir = makeTempDir("suco-ui-action-evict-");
    try {
      const h = setup(":memory:", {
        scratchRoot: dir,
        legacyUiUndo: { ttlMs: 60_000, maxEntries: 2, maxBytes: 16_384 },
      });
      h.createThreadWithAssistantItem("t1", "a1");
      h.run({ type: "thread.sendMessage", threadId: "t1", messageId: "m-busy", text: "Busy" });

      const thread1 = h.read.thread("t1")!;
      const staged = await h.orchestrator.resources.save("r.txt", "text/plain", Buffer.from("res-body", "utf8"));
      const resource = h.orchestrator.resources.commit(staged, "host", thread1.workspaceId, thread1.id);

      const q1 = h.seedHistoricalQueuedLegacyUiAction("t1", {
        messageId: "m-ev-1",
        text: "First",
        uiAction: { sourceItemId: "a1", source: "fence", blockIndex: 0, actionId: "a1" },
      });
      const q2 = h.seedHistoricalQueuedLegacyUiAction("t1", {
        messageId: "m-ev-2",
        text: "Second",
        resources: [resource],
        uiAction: { sourceItemId: "a1", source: "fence", blockIndex: 0, actionId: "a2" },
      });
      const q3 = h.seedHistoricalQueuedLegacyUiAction("t1", {
        messageId: "m-ev-3",
        text: "Third",
        uiAction: { sourceItemId: "a1", source: "fence", blockIndex: 0, actionId: "a3" },
      });

      h.run({ type: "queue.remove", threadId: "t1", messageId: "m-ev-1" });
      h.run({ type: "queue.remove", threadId: "t1", messageId: "m-ev-2" });
      h.run({ type: "queue.remove", threadId: "t1", messageId: "m-ev-3" });

      // q1 was evicted by maxEntries: 2 -> rejected with ui_action_invalid.
      assert.throws(
        () => h.run({ type: "queue.restore", threadId: "t1", entries: [toRestoreEntry(q1)] }),
        (err: unknown) => err instanceof CommandRejected && err.code === "ui_action_invalid",
      );

      // Simulate unavailable committed resource so resources.readPinned fails inside the restore transaction;
      // q2's undo record must NOT be consumed, so restoring the user_inputs row allows retry to succeed.
      assert.equal(resource.kind, "user_input");
      h.db.prepare("UPDATE user_inputs SET state = 'deleted' WHERE id = ?").run(resource.inputId);
      assert.throws(
        () => h.run({ type: "queue.restore", threadId: "t1", entries: [toRestoreEntry(q2)] }),
        (err: unknown) => err instanceof CommandRejected && err.code === "resource_invalid",
      );
      h.db.prepare("UPDATE user_inputs SET state = 'committed' WHERE id = ?").run(resource.inputId);
      h.run({ type: "queue.restore", threadId: "t1", entries: [toRestoreEntry(q2)] });
      assert.ok(h.read.queueEntry("m-ev-2"));

      // Complete busy turn, then run data.clear: clears remaining undo record for q3.
      const busyTurn = h.read.activeTurn("t1")!;
      h.run({
        type: "turn.markCompleted",
        threadId: "t1",
        turnId: busyTurn.id,
        status: "completed",
        error: null,
        usage: null,
      });
      // Complete dequeued q2 turn so no active turns block data.clear.
      const q2Turn = h.read.activeTurn("t1")!;
      h.run({
        type: "turn.markCompleted",
        threadId: "t1",
        turnId: q2Turn.id,
        status: "completed",
        error: null,
        usage: null,
      });
      h.run({
        type: "data.clear",
        environmentId: h.orchestrator.environmentId,
        expectedScope: h.orchestrator.clearScope(),
      });
      // Even if a fresh thread with the same id & assistant item is created after data.clear, q3's undo record is gone.
      h.createThreadWithAssistantItem("t1", "a1");
      assert.throws(
        () => h.run({ type: "queue.restore", threadId: "t1", entries: [toRestoreEntry(q3)] }),
        (err: unknown) => err instanceof CommandRejected && err.code === "ui_action_invalid",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Orchestrator legacyUiUndo enforces maxBytes FIFO eviction and rejects oversized records", () => {
    // Each compact record (~207 bytes) fits twice within 430 bytes; a 3rd evicts the 1st, while an oversized record (~443 bytes) is skipped without evicting live ones.
    const h = setup(":memory:", { legacyUiUndo: { ttlMs: 60_000, maxEntries: 10, maxBytes: 430 } });
    h.createThreadWithAssistantItem("t1", "a1");
    h.run({ type: "thread.sendMessage", threadId: "t1", messageId: "m-busy", text: "Busy" });

    const q1 = h.seedHistoricalQueuedLegacyUiAction("t1", {
      messageId: "m-b1",
      text: "First",
      uiAction: { sourceItemId: "a1", source: "fence", blockIndex: 0, actionId: "b1" },
    });
    const q2 = h.seedHistoricalQueuedLegacyUiAction("t1", {
      messageId: "m-b2",
      text: "Second",
      uiAction: { sourceItemId: "a1", source: "fence", blockIndex: 0, actionId: "b2" },
    });
    const q3 = h.seedHistoricalQueuedLegacyUiAction("t1", {
      messageId: "m-b3",
      text: "Third",
      uiAction: { sourceItemId: "a1", source: "fence", blockIndex: 0, actionId: "b3" },
    });
    const oversized = h.seedHistoricalQueuedLegacyUiAction("t1", {
      messageId: `m-${"x".repeat(120)}`,
      text: "Oversized",
      uiAction: { sourceItemId: "a1", source: "fence", blockIndex: 0, actionId: "b4" },
    });

    for (const id of [q1.id, q2.id, q3.id, oversized.id]) {
      h.run({ type: "queue.remove", threadId: "t1", messageId: id });
    }

    for (const rejected of [q1, oversized]) {
      assert.throws(
        () => h.run({ type: "queue.restore", threadId: "t1", entries: [toRestoreEntry(rejected)] }),
        (err: unknown) => err instanceof CommandRejected && err.code === "ui_action_invalid",
      );
    }
    h.run({ type: "queue.restore", threadId: "t1", entries: [toRestoreEntry(q2), toRestoreEntry(q3)] });
    assert.ok(h.read.queueEntry(q2.id));
    assert.ok(h.read.queueEntry(q3.id));
  });

  test("permission change pauses restored legacy entry as permission_changed and rejects tampered expectedPermissionMode", () => {
    const h = setup();
    h.createThreadWithAssistantItem("t1", "a1", { permissionMode: "ask" });
    h.run({ type: "thread.sendMessage", threadId: "t1", messageId: "m-busy", text: "Busy" });
    const busyTurn = h.read.activeTurn("t1")!;

    const action: UiSubmittedActionRef = {
      sourceItemId: "a1",
      source: "fence",
      blockIndex: 0,
      actionId: "confirm_storage",
    };
    const entry = h.seedHistoricalQueuedLegacyUiAction("t1", {
      messageId: "m-perm",
      text: "Proceed under ask",
      expectedPermissionMode: "ask",
      uiAction: action,
    });
    h.run({ type: "queue.remove", threadId: "t1", messageId: "m-perm" });

    // Complete busy turn and escalate permission mode to "full".
    h.run({
      type: "turn.markCompleted",
      threadId: "t1",
      turnId: busyTurn.id,
      status: "completed",
      error: null,
      usage: null,
    });
    h.run({ type: "thread.setPermissionMode", threadId: "t1", permissionMode: "full" });

    // Tampering expectedPermissionMode to "full" or omitting it is rejected.
    const originalRestore = toRestoreEntry(entry);
    assert.throws(
      () =>
        h.run({
          type: "queue.restore",
          threadId: "t1",
          entries: [{ ...originalRestore, expectedPermissionMode: "full" }],
        }),
      (err: unknown) => err instanceof CommandRejected && err.code === "ui_action_invalid",
    );
    assert.throws(
      () =>
        h.run({
          type: "queue.restore",
          threadId: "t1",
          entries: [{ ...originalRestore, expectedPermissionMode: null }],
        }),
      (err: unknown) => err instanceof CommandRejected && err.code === "ui_action_invalid",
    );

    // Restoring with the original expectedPermissionMode succeeds and pauses the entry instead of auto-running under "full".
    h.run({ type: "queue.restore", threadId: "t1", entries: [originalRestore] });
    assert.equal(h.read.activeTurn("t1"), undefined);
    const restored = h.read.queueEntry("m-perm");
    assert.ok(restored);
    assert.equal(restored.pauseReason, "permission_changed");
    assert.equal(restored.expectedPermissionMode, "ask");
    assert.deepEqual(restored.uiAction, action);
  });

  test("Host restart invalidates previously removed legacy undo records while allowing new withdrawals of surviving queued entries", () => {
    const dir = makeTempDir("suco-ui-action-restart-undo-");
    const dbPath = `${dir}/state.sqlite`;
    try {
      const h = setup(dbPath);
      h.createThreadWithAssistantItem("t1", "a1");
      h.run({ type: "thread.sendMessage", threadId: "t1", messageId: "m-busy", text: "Busy" });

      const removedBeforeRestart = h.seedHistoricalQueuedLegacyUiAction("t1", {
        messageId: "m-removed-before",
        text: "Withdrawn before restart",
        uiAction: { sourceItemId: "a1", source: "fence", blockIndex: 0, actionId: "act_before" },
      });
      h.seedHistoricalQueuedLegacyUiAction("t1", {
        messageId: "m-kept-across",
        text: "Survives restart in queue",
        uiAction: { sourceItemId: "a1", source: "fence", blockIndex: 0, actionId: "act_after" },
      });

      h.run({ type: "queue.remove", threadId: "t1", messageId: "m-removed-before" });
      h.db.close();

      // Reopen DB on a fresh Orchestrator (simulated Host restart).
      const reopenedDb = openDatabase(dbPath);
      try {
        const reopened = new Orchestrator(reopenedDb);
        reopened.dispatch({ commandId: "rec-1", command: { type: "host.recover" } });

        // Removed before restart: undo record does not survive restart -> rejected with ui_action_invalid.
        assert.throws(
          () =>
            reopened.dispatch({
              commandId: "res-before",
              command: {
                type: "queue.restore",
                threadId: "t1",
                entries: [toRestoreEntry(removedBeforeRestart)],
              },
            }),
          (err: unknown) => err instanceof CommandRejected && err.code === "ui_action_invalid",
        );

        // Surviving queued entry withdrawn AFTER restart gets a fresh in-memory undo record and restores cleanly.
        const surviving = reopened.readModel.queueEntry("m-kept-across")!;
        assert.equal(surviving.pauseReason, "host_restarted");
        reopened.dispatch({
          commandId: "rem-after",
          command: { type: "queue.remove", threadId: "t1", messageId: "m-kept-across" },
        });
        reopened.dispatch({
          commandId: "res-after",
          command: {
            type: "queue.restore",
            threadId: "t1",
            entries: [toRestoreEntry(surviving)],
          },
        });
        const restored = reopened.readModel.queueEntry("m-kept-across");
        assert.ok(restored);
        assert.equal(restored.pauseReason, "host_restarted");
        assert.deepEqual(restored.uiAction, surviving.uiAction);
      } finally {
        reopenedDb.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("rolling back source item after queue.remove rejects restore, and non-user queue.removed does not grant undo evidence", () => {
    const h = setup();
    h.createThreadWithAssistantItem("t1", "a1");
    h.run({ type: "thread.sendMessage", threadId: "t1", messageId: "m-t2", text: "Generate second card" });
    const turn2 = h.read.activeTurn("t1")!;
    h.run({
      type: "item.record",
      threadId: "t1",
      turnId: turn2.id,
      itemId: "a2",
      content: { kind: "assistant_message", text: makeLegacyUiCardFence("confirm_t2", "Confirm T2", "Confirm card 2") },
    });

    const entryOnA2 = h.seedHistoricalQueuedLegacyUiAction("t1", {
      messageId: "m-on-a2",
      text: "Confirm card 2",
      uiAction: { sourceItemId: "a2", source: "fence", blockIndex: 0, actionId: "confirm_t2" },
    });
    h.run({ type: "queue.remove", threadId: "t1", messageId: "m-on-a2" });
    h.run({
      type: "turn.markCompleted",
      threadId: "t1",
      turnId: turn2.id,
      status: "completed",
      error: null,
      usage: null,
    });
    // Roll back turn 2 (removes source item a2).
    h.run({
      type: "thread.rollBack",
      threadId: "t1",
      fromTurnId: turn2.id,
      scope: null,
      conversations: [],
    });
    assert.throws(
      () => h.run({ type: "queue.restore", threadId: "t1", entries: [toRestoreEntry(entryOnA2)] }),
      (err: unknown) => err instanceof CommandRejected && err.code === "ui_action_invalid",
    );

    // Non-user queue.removed (e.g. side.destroy clearing side-chat queue) must NOT grant undo evidence.
    const turn1 = h.read.turnsFrom("t1")[0]!;
    h.run({
      type: "side.open",
      threadId: "t-side-q",
      ownerThreadId: "t1",
      anchor: {
        mainProvider: THREAD_DEFAULTS.model.provider,
        mainNativeId: null,
        throughTurnId: turn1.id,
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
    h.run({ type: "thread.sendMessage", threadId: "t-side-q", messageId: "side-u1", text: "Side turn" });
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
    h.run({
      type: "turn.markCompleted",
      threadId: "t-side-q",
      turnId: sideTurn.id,
      status: "completed",
      error: null,
      usage: null,
    });
    // Pause then destroy side chat — emits queue.removed, not user queue.remove.
    const sideThread = h.read.thread("t-side-q")!;
    h.run({ type: "side.destroy", threadId: "t-side-q", expectedVersion: sideVersion(h.read, sideThread) });
    assert.equal(h.read.thread("t-side-q"), undefined);
    // Even against main thread, no undo record exists for m-side-legacy.
    assert.throws(
      () => h.run({ type: "queue.restore", threadId: "t1", entries: [toRestoreEntry(sideQueued)] }),
      (err: unknown) => err instanceof CommandRejected && err.code === "ui_action_invalid",
    );

    // Deleting a thread clears its legacy undo evidence even if a fresh thread reuses the same ids.
    const onA1 = h.seedHistoricalQueuedLegacyUiAction("t1", {
      messageId: "m-del-t1",
      text: "Proceed",
      pauseReason: "stopped",
      uiAction: { sourceItemId: "a1", source: "fence", blockIndex: 0, actionId: "confirm_storage" },
    });
    h.run({ type: "queue.remove", threadId: "t1", messageId: onA1.id });
    h.run({ type: "thread.delete", threadId: "t1", confirmed: confirm(["t1"]) });
    h.createThreadWithAssistantItem("t1", "a1");
    assert.throws(
      () => h.run({ type: "queue.restore", threadId: "t1", entries: [toRestoreEntry(onA1)] }),
      (err: unknown) => err instanceof CommandRejected && err.code === "ui_action_invalid",
    );
  });

  test("S3: rolling back the turn containing the source card clears stale uiAction on paused legacy queue entries while preserving text, pauseReason, and expectedPermissionMode", () => {
    const h = setup();
    // Turn 1: earlier preserved card.
    h.createThreadWithAssistantItem("t1", "a1");
    // Turn 2: running turn that emits card a2 and has historical queued uiAction submissions before interruption.
    h.run({ type: "thread.sendMessage", threadId: "t1", messageId: "m-t2-user", text: "Generate second card" });
    const turn2 = h.read.activeTurn("t1")!;
    h.run({
      type: "item.record",
      threadId: "t1",
      turnId: turn2.id,
      itemId: "a2",
      content: { kind: "assistant_message", text: makeLegacyUiCardFence("confirm_t2", "Confirm T2", "Confirm card 2") },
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

    const permMode = THREAD_DEFAULTS.permissionMode;
    h.seedHistoricalQueuedLegacyUiAction("t1", {
      messageId: "m-q-keep",
      text: "Proceed with card 1",
      expectedPermissionMode: permMode,
      uiAction: actionOnCard1,
    });
    h.seedHistoricalQueuedLegacyUiAction("t1", {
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

  test("rolling back a historical legacy submission turn clears hasSubmittedUiAction without reopening legacy sendMessage", () => {
    const h = setup();
    h.createThreadWithAssistantItem("t1", "a1");
    const action: UiSubmittedActionRef = {
      sourceItemId: "a1",
      source: "fence",
      blockIndex: 0,
      actionId: "pick_db",
    };

    const actionTurn = h.seedHistoricalLegacyTurn("t1", {
      messageId: "m-action",
      text: "Use PostgreSQL",
      uiAction: action,
      complete: true,
    });
    assert.equal(h.read.hasSubmittedUiAction("t1", action), true);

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

    // Retired legacy fence still cannot be submitted anew after rollback.
    assert.throws(
      () =>
        h.run({
          type: "thread.sendMessage",
          threadId: "t1",
          messageId: "m-action-retry",
          text: "Use SQLite instead",
          uiAction: action,
        }),
      (err: unknown) => err instanceof CommandRejected && err.code === "ui_action_invalid",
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

  test("forking a thread rewrites historical legacy uiAction.sourceItemId to the forked assistant item id", () => {
    const h = setup();
    h.createThreadWithAssistantItem("t1", "a1");
    const action: UiSubmittedActionRef = {
      sourceItemId: "a1",
      source: "fence",
      blockIndex: 0,
      actionId: "confirm_choice",
    };
    const turn2 = h.seedHistoricalLegacyTurn("t1", {
      messageId: "m-submit",
      text: "Confirm option A",
      uiAction: action,
      complete: true,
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

  test("ordinary messages without uiAction have zero behavior change", () => {
    const h = setup();
    h.createThreadWithAssistantItem("t1", "a1");
    h.run({ type: "thread.sendMessage", threadId: "t1", messageId: "m-plain", text: "Just normal text" });
    const item = h.read.item("m-plain");
    assert.ok(item && item.kind === "user_message");
    assert.equal(item.uiAction, undefined);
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
