import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  OrchestrationSnapshot,
  type Command,
  type ModelSelection,
  type PauseReason,
  type ProviderId,
} from "@suco/protocol";
import { openDatabase } from "../storage/db.ts";
import type { CommandAdmission } from "./decider.ts";
import { Orchestrator, type OrchestratorOptions } from "./orchestrator.ts";
import { CommandRejected } from "./types.ts";

const AGY_MODEL: ModelSelection = {
  provider: "antigravity",
  model: "gemini-4-neon",
  effort: null,
  speed: null,
  ultracode: false,
};

const CODEX_MODEL: ModelSelection = {
  provider: "codex",
  model: "gpt-5",
  effort: null,
  speed: null,
  ultracode: false,
};

const GROK_MODEL: ModelSelection = {
  provider: "grok",
  model: "grok-4",
  effort: null,
  speed: null,
  ultracode: false,
};

function setup(options: { providerIdentityChangedSince?: OrchestratorOptions["providerIdentityChangedSince"] } = {}) {
  let clock = 10_000;
  const db = openDatabase(":memory:");
  const orchestrator = new Orchestrator(db, {
    now: () => clock,
    knownProviders: ["antigravity", "codex", "grok"],
    ...(options.providerIdentityChangedSince
      ? { providerIdentityChangedSince: options.providerIdentityChangedSince }
      : {}),
  });
  let seq = 0;
  const run = (command: Command) => orchestrator.dispatch({ commandId: `suco:test:${++seq}`, command });
  const tick = (ms = 10) => {
    clock += ms;
    return clock;
  };
  return { db, orchestrator, read: orchestrator.readModel, run, tick, now: () => clock };
}

function createIdentityTracker() {
  const blocked = new Set<string>();
  const changedAt = new Map<string, number>();
  const providerIdentityChangedSince = (provider: string, since: number) => {
    if (blocked.has(provider)) return true;
    const at = changedAt.get(provider);
    return at !== undefined && since <= at;
  };
  return {
    blocked,
    changedAt,
    providerIdentityChangedSince,
    block: (provider: string) => blocked.add(provider),
    rebound: (provider: string, at: number) => {
      blocked.delete(provider);
      changedAt.set(provider, at);
    },
  };
}

function createBusyThread(
  h: ReturnType<typeof setup>,
  threadId: string,
  model: ModelSelection,
  permissionMode: "ask" | "auto" | "full" = "ask",
) {
  h.run({ type: "thread.create", threadId, projectId: null, title: threadId, model, permissionMode });
  h.run({ type: "thread.sendMessage", threadId, messageId: `${threadId}-first`, text: "initial" });
  const turn = h.read.activeTurn(threadId)!;
  assert.ok(turn, `expected active turn on ${threadId}`);
  h.run({
    type: "turn.markStarted",
    threadId,
    turnId: turn.id,
    nativeTurnId: `native-${turn.id}`,
    conversation: `conv-${threadId}`,
  });
  return turn;
}

describe("queue.pauseForProviderChange", () => {
  test("pauses only entries targeting the changed provider across threads and guest overrides without disrupting unaffected continuous dequeue", (t) => {
    const h = setup();
    t.after(() => h.db.close());

    // Thread 1 (antigravity): running turn + [agy main, codex guest, agy main]
    const agyTurn = createBusyThread(h, "t-agy", AGY_MODEL);
    h.run({ type: "thread.sendMessage", threadId: "t-agy", messageId: "a1", text: "agy follow-up 1" });
    h.run({
      type: "thread.sendMessage",
      threadId: "t-agy",
      messageId: "a-codex-guest",
      text: "ask codex instead",
      modelOverride: CODEX_MODEL,
    });
    h.run({ type: "thread.sendMessage", threadId: "t-agy", messageId: "a2", text: "agy follow-up 2" });

    // Thread 2 (codex): running turn + [codex main, agy guest, agy invite, codex main]
    const codexTurn = createBusyThread(h, "t-codex", CODEX_MODEL);
    h.run({ type: "thread.sendMessage", threadId: "t-codex", messageId: "c1", text: "codex follow-up 1" });
    h.run({
      type: "thread.sendMessage",
      threadId: "t-codex",
      messageId: "c-agy-guest",
      text: "one turn for agy",
      modelOverride: AGY_MODEL,
    });
    h.run({
      type: "thread.invite",
      threadId: "t-codex",
      messageId: "c-agy-invite",
      fromTurnId: codexTurn.id,
      text: "invite agy to reply",
      target: AGY_MODEL,
    });
    h.run({ type: "thread.sendMessage", threadId: "t-codex", messageId: "c2", text: "codex follow-up 2" });

    // Thread 3 (grok): completely unaffected provider
    const grokTurn = createBusyThread(h, "t-grok", GROK_MODEL);
    h.run({ type: "thread.sendMessage", threadId: "t-grok", messageId: "g1", text: "grok next" });

    const pausedAt = h.tick(50);
    const beforeSeq = h.orchestrator.events.headSequence();
    h.run({ type: "queue.pauseForProviderChange", provider: "antigravity" });

    const events = h.orchestrator.events.readAfter(beforeSeq, 20);
    assert.deepEqual(
      events.map((e) =>
        e.type === "queue.paused"
          ? { threadId: e.payload.threadId, entryIds: e.payload.entryIds, reason: e.payload.reason }
          : e.type,
      ),
      [
        { threadId: "t-agy", entryIds: ["a1", "a2"], reason: "provider_changed" },
        { threadId: "t-codex", entryIds: ["c-agy-guest", "c-agy-invite"], reason: "provider_changed" },
      ],
    );

    // Verify projected queue entries and snapshot serialization.
    assert.equal(h.read.queueEntry("a1")?.pauseReason, "provider_changed");
    assert.equal(h.read.queueEntry("a1")?.pausedAt, pausedAt);
    assert.equal(h.read.queueEntry("a-codex-guest")?.pauseReason, null);
    assert.equal(h.read.queueEntry("a2")?.pauseReason, "provider_changed");
    assert.equal(h.read.queueEntry("c1")?.pauseReason, null);
    assert.equal(h.read.queueEntry("c-agy-guest")?.pauseReason, "provider_changed");
    assert.equal(h.read.queueEntry("c-agy-invite")?.pauseReason, "provider_changed");
    assert.equal(h.read.queueEntry("c2")?.pauseReason, null);
    assert.equal(h.read.queueEntry("g1")?.pauseReason, null);
    const snap = OrchestrationSnapshot.parse(h.read.snapshot());
    assert.equal(snap.queue.find((e) => e.id === "a1")?.pauseReason, "provider_changed");

    // Idempotent: repeated call for same provider emits zero events and preserves pausedAt.
    h.tick(50);
    assert.equal(h.run({ type: "queue.pauseForProviderChange", provider: "antigravity" }).sequence, null);
    assert.equal(h.read.queueEntry("a1")?.pausedAt, pausedAt);

    // Completing t-agy's old turn skips paused a1/a2 and runs unaffected codex guest, then goes idle (never auto-runs a1/a2).
    h.run({
      type: "turn.markCompleted",
      threadId: "t-agy",
      turnId: agyTurn.id,
      status: "completed",
      error: null,
      usage: null,
    });
    const nextAgyThreadTurn = h.read.activeTurn("t-agy")!;
    assert.equal(h.read.turnInput(nextAgyThreadTurn.id)?.id, "a-codex-guest");
    assert.equal(nextAgyThreadTurn.model.provider, "codex");
    h.run({
      type: "turn.markCompleted",
      threadId: "t-agy",
      turnId: nextAgyThreadTurn.id,
      status: "completed",
      error: null,
      usage: null,
    });
    assert.equal(h.read.activeTurn("t-agy"), undefined, "paused agy entries must never auto-start");
    assert.deepEqual(
      h.read.queue("t-agy").map((e) => [e.id, e.pauseReason]),
      [
        ["a1", "provider_changed"],
        ["a2", "provider_changed"],
      ],
    );

    // Completing t-codex's turn continuously dequeues c1 -> c2 while skipping paused agy guest/invite.
    h.run({
      type: "turn.markCompleted",
      threadId: "t-codex",
      turnId: codexTurn.id,
      status: "completed",
      error: null,
      usage: null,
    });
    const c1Turn = h.read.activeTurn("t-codex")!;
    assert.equal(h.read.turnInput(c1Turn.id)?.id, "c1");
    h.run({
      type: "turn.markCompleted",
      threadId: "t-codex",
      turnId: c1Turn.id,
      status: "completed",
      error: null,
      usage: null,
    });
    const c2Turn = h.read.activeTurn("t-codex")!;
    assert.equal(h.read.turnInput(c2Turn.id)?.id, "c2");
    h.run({
      type: "turn.markCompleted",
      threadId: "t-codex",
      turnId: c2Turn.id,
      status: "completed",
      error: null,
      usage: null,
    });
    assert.equal(h.read.activeTurn("t-codex"), undefined);
    assert.deepEqual(
      h.read.queue("t-codex").map((e) => [e.id, e.pauseReason]),
      [
        ["c-agy-guest", "provider_changed"],
        ["c-agy-invite", "provider_changed"],
      ],
    );

    // Unaffected grok thread continuously dequeues g1.
    h.run({
      type: "turn.markCompleted",
      threadId: "t-grok",
      turnId: grokTurn.id,
      status: "completed",
      error: null,
      usage: null,
    });
    assert.equal(h.read.turnInput(h.read.activeTurn("t-grok")!.id)?.id, "g1");
  });

  test("tracks actual target provider across thread.setModel and delegated task followupModel", (t) => {
    const h = setup();
    t.after(() => h.db.close());

    // 1. Thread switches from codex to antigravity while plain + pinned guest entries are queued.
    const t1Turn = createBusyThread(h, "t-switch", CODEX_MODEL);
    h.run({ type: "thread.sendMessage", threadId: "t-switch", messageId: "plain-follows-thread", text: "plain" });
    h.run({
      type: "thread.sendMessage",
      threadId: "t-switch",
      messageId: "pinned-codex",
      text: "pinned to codex",
      modelOverride: CODEX_MODEL,
    });
    h.run({ type: "thread.setModel", threadId: "t-switch", model: AGY_MODEL });

    h.run({ type: "queue.pauseForProviderChange", provider: "antigravity" });
    assert.equal(h.read.queueEntry("plain-follows-thread")?.pauseReason, "provider_changed");
    assert.equal(h.read.queueEntry("pinned-codex")?.pauseReason, null);
    assert.ok(t1Turn);

    // 2. Delegated task followup pins followupModel to antigravity even if child thread.model later changes to codex.
    const parentTurn = createBusyThread(h, "t-parent", CODEX_MODEL);
    h.run({
      type: "task.delegate",
      taskId: "task-1",
      threadId: "t-parent",
      childThreadId: "t-child",
      title: "child task",
      task: "do work",
      summary: null,
      contextMode: "task_only",
      target: AGY_MODEL,
      projectId: null,
    });
    const childTurn1 = h.read.activeTurn("t-child")!;
    h.run({
      type: "turn.markStarted",
      threadId: "t-child",
      turnId: childTurn1.id,
      nativeTurnId: "n-child-1",
      conversation: "c-child",
    });
    h.run({
      type: "turn.markCompleted",
      threadId: "t-child",
      turnId: childTurn1.id,
      status: "completed",
      error: null,
      usage: null,
    });
    // Start a user turn on child so the followup stays queued.
    h.run({ type: "thread.sendMessage", threadId: "t-child", messageId: "child-user", text: "hold child busy" });
    h.run({
      type: "task.followup",
      taskId: "task-1",
      messageId: "child-followup",
      message: "more work on agy",
    });
    // Even if child's picker switches to codex, task.followupModel is still antigravity.
    h.run({ type: "thread.setModel", threadId: "t-child", model: CODEX_MODEL });

    h.run({ type: "queue.pauseForProviderChange", provider: "antigravity" });
    assert.equal(h.read.queueEntry("child-followup")?.pauseReason, "provider_changed");
    // Parent's wake-up from childTurn1 targets t-parent (codex), so it is untouched.
    const parentWake = h.read.queue("t-parent").find((e) => e.origin === "system");
    assert.equal(parentWake?.pauseReason, null);
    assert.ok(parentTurn);

    // Resuming child-followup while busy checks pinned followupModel (antigravity), not child's switched codex picker.
    const blockedAgy = recordingAdmission(["antigravity"]);
    assert.throws(
      () =>
        h.orchestrator.dispatch({
          commandId: "resume-followup-busy-blocked",
          command: { type: "queue.resume", threadId: "t-child", entryIds: ["child-followup"] },
          admission: blockedAgy.admission,
        }),
      /provider_rebind_required:antigravity/,
    );
    assert.equal(h.read.queueEntry("child-followup")?.pauseReason, "provider_changed");

    // Once child is idle under tightened "plan" permission, resuming child-followup checks execution target
    // against pinned followupModel (antigravity) and capped grant ("plan"), matching the actually started turn.
    h.run({
      type: "turn.markCompleted",
      threadId: "t-child",
      turnId: h.read.activeTurn("t-child")!.id,
      status: "completed",
      error: null,
      usage: null,
    });
    h.run({ type: "thread.setPermissionMode", threadId: "t-child", permissionMode: "plan" });
    const idleResume = recordingAdmission(["codex"]);
    h.orchestrator.dispatch({
      commandId: "resume-followup-idle",
      command: { type: "queue.resume", threadId: "t-child", entryIds: ["child-followup"] },
      admission: idleResume.admission,
    });
    const startedFollowup = h.read.activeTurn("t-child")!;
    assert.equal(startedFollowup.model.provider, "antigravity");
    assert.equal(startedFollowup.taskId, "task-1");
    assert.deepEqual(idleResume.executionChecks, [{ provider: "antigravity", permissionMode: "plan" }]);
  });

  test("preserves stricter existing pause reasons, in-flight steers, question replies, and permission-change guards", (t) => {
    const h = setup();
    t.after(() => h.db.close());

    const turn = createBusyThread(h, "t-protect", AGY_MODEL, "ask");

    // Record an assistant message with a live question so we can queue a targeted question reply.
    h.run({
      type: "item.record",
      threadId: "t-protect",
      turnId: turn.id,
      itemId: "asst-q",
      content: {
        kind: "assistant_message",
        text: "Proceed?",
        questions: [{ title: "Proceed?", options: ["Yes", "No"] }],
      },
    });
    h.run({
      type: "thread.replyMessageQuestion",
      threadId: "t-protect",
      sourceItemId: "asst-q",
      messageId: "q-reply",
      expectedPermissionMode: "ask",
      answers: [{ questionIndex: 0, kind: "option", optionIndex: 0 }],
    });

    // In-flight normal steer.
    h.run({
      type: "thread.sendMessage",
      threadId: "t-protect",
      messageId: "in-flight-steer",
      text: "steer me",
      steer: true,
    });

    // Existing paused entries of every stricter/prior kind (seeded via DB projection update to keep test concise).
    const existingReasons: PauseReason[] = [
      "stopped",
      "host_restarted",
      "steer_uncertain",
      "archived",
      "permission_changed",
      "skill_unavailable",
      "skill_check_failed",
      "awaiting_release",
    ];
    for (const reason of existingReasons) {
      const id = `existing-${reason}`;
      h.run({ type: "thread.sendMessage", threadId: "t-protect", messageId: id, text: `held ${reason}` });
      h.db.prepare("UPDATE queue_entries SET paused_at = ?, pause_reason = ? WHERE id = ?").run(5_000, reason, id);
    }

    // Legacy unpaused entry carrying a mismatched expectedPermissionMode must pause as permission_changed, not downgrade.
    h.run({
      type: "thread.sendMessage",
      threadId: "t-protect",
      messageId: "legacy-perm-mismatch",
      text: "guarded",
      expectedPermissionMode: "ask",
    });
    h.db.prepare("UPDATE queue_entries SET expected_permission_mode = 'plan' WHERE id = 'legacy-perm-mismatch'").run();

    // Ordinary unpaused entry targeting antigravity -> must pause as provider_changed.
    h.run({
      type: "thread.sendMessage",
      threadId: "t-protect",
      messageId: "normal-agy",
      text: "normal queued",
      expectedPermissionMode: "ask",
    });

    h.tick(100);
    h.run({ type: "queue.pauseForProviderChange", provider: "antigravity" });

    // Every pre-existing pause reason and pausedAt is untouched.
    for (const reason of existingReasons) {
      const entry = h.read.queueEntry(`existing-${reason}`)!;
      assert.equal(entry.pauseReason, reason);
      assert.equal(entry.pausedAt, 5_000);
    }

    // In-flight steer and question reply stay untouched.
    const steerEntry = h.read.queueEntry("in-flight-steer")!;
    assert.equal(steerEntry.steering, true);
    assert.equal(steerEntry.pauseReason, null);
    const qReplyEntry = h.read.queueEntry("q-reply")!;
    assert.equal(qReplyEntry.steering, true);
    assert.equal(qReplyEntry.pauseReason, null);

    // Mismatched expectedPermissionMode gets permission_changed; normal entry gets provider_changed.
    assert.equal(h.read.queueEntry("legacy-perm-mismatch")?.pauseReason, "permission_changed");
    assert.equal(h.read.queueEntry("normal-agy")?.pauseReason, "provider_changed");

    // If the in-flight steer later settles as uncertain, steer_uncertain wins.
    h.run({ type: "queue.markSteerUncertain", threadId: "t-protect", messageId: "in-flight-steer" });
    assert.equal(h.read.queueEntry("in-flight-steer")?.pauseReason, "steer_uncertain");

    // A separate in-flight steer failing cleanly with pauseReason: "provider_changed" respects permission_changed precedence.
    h.run({
      type: "thread.sendMessage",
      threadId: "t-protect",
      messageId: "steer-fail-pc",
      text: "steer fail pc",
      steer: true,
      expectedPermissionMode: "ask",
    });
    h.run({
      type: "queue.markSteerFailed",
      threadId: "t-protect",
      messageId: "steer-fail-pc",
      pauseReason: "provider_changed",
    });
    assert.equal(h.read.queueEntry("steer-fail-pc")?.pauseReason, "provider_changed");

    h.run({
      type: "thread.sendMessage",
      threadId: "t-protect",
      messageId: "steer-fail-perm",
      text: "steer fail perm",
      steer: true,
      expectedPermissionMode: "ask",
    });
    h.run({ type: "thread.setPermissionMode", threadId: "t-protect", permissionMode: "full" });
    h.run({
      type: "queue.markSteerFailed",
      threadId: "t-protect",
      messageId: "steer-fail-perm",
      pauseReason: "provider_changed",
    });
    assert.equal(h.read.queueEntry("steer-fail-perm")?.pauseReason, "permission_changed");
  });

  test("cancels legacy preparing entry for changed provider, ignores stale prepareResolved, and advances unaffected queue entries", (t) => {
    const h = setup();
    t.after(() => h.db.close());

    const turn = createBusyThread(h, "t-prep", AGY_MODEL);
    h.run({ type: "thread.sendMessage", threadId: "t-prep", messageId: "prep-agy", text: "legacy preparing" });
    h.run({
      type: "thread.sendMessage",
      threadId: "t-prep",
      messageId: "next-codex",
      text: "unaffected codex guest",
      modelOverride: CODEX_MODEL,
    });
    h.db.prepare("UPDATE queue_entries SET preparing = 1, prepare_id = 'prep-1' WHERE id = 'prep-agy'").run();
    h.run({
      type: "turn.markCompleted",
      threadId: "t-prep",
      turnId: turn.id,
      status: "completed",
      error: null,
      usage: null,
    });
    assert.equal(h.read.activeTurn("t-prep"), undefined);
    assert.equal(h.read.queueEntry("prep-agy")?.preparing, true);

    const beforeSeq = h.orchestrator.events.headSequence();
    h.run({ type: "queue.pauseForProviderChange", provider: "antigravity" });
    const events = h.orchestrator.events.readAfter(beforeSeq, 20);
    assert.equal(events[0]?.type, "queue.prepareCancelled");
    assert.equal(events[1]?.type, "queue.paused");
    assert.equal(h.read.queueEntry("prep-agy")?.preparing, false);
    assert.equal(h.read.queueEntry("prep-agy")?.pauseReason, "provider_changed");
    assert.equal(h.read.queuePrepareId("prep-agy"), null);

    // Unaffected codex guest behind the cancelled preparing entry started immediately.
    const started = h.read.activeTurn("t-prep")!;
    assert.equal(h.read.turnInput(started.id)?.id, "next-codex");
    assert.equal(started.model.provider, "codex");

    // Late prepareResolved for prep-agy is ignored even after the codex turn completes.
    h.run({
      type: "turn.markCompleted",
      threadId: "t-prep",
      turnId: started.id,
      status: "completed",
      error: null,
      usage: null,
    });
    const ws = h.read.requireWorkspace(h.read.thread("t-prep")!.workspaceId);
    assert.equal(
      h.run({
        type: "queue.prepareResolved",
        threadId: "t-prep",
        entryId: "prep-agy",
        prepareId: "prep-1",
        targetProvider: "antigravity",
        workspaceId: ws.id,
        workspaceVersion: ws.version,
        outcome: "ready",
      }).sequence,
      null,
    );
    assert.equal(h.read.activeTurn("t-prep"), undefined);
    assert.equal(h.read.queueEntry("prep-agy")?.pauseReason, "provider_changed");
  });

  test("allows new messages on the new account while old provider_changed entries stay paused across edits, restore, restart, and require explicit resume", (t) => {
    const h = setup();
    t.after(() => h.db.close());

    const turn1 = createBusyThread(h, "t-resume", AGY_MODEL, "ask");
    h.run({
      type: "thread.sendMessage",
      threadId: "t-resume",
      messageId: "old-1",
      text: "old account prompt",
      expectedPermissionMode: "ask",
    });
    h.run({ type: "queue.pauseForProviderChange", provider: "antigravity" });
    h.run({
      type: "turn.markCompleted",
      threadId: "t-resume",
      turnId: turn1.id,
      status: "completed",
      error: null,
      usage: null,
    });
    assert.equal(h.read.activeTurn("t-resume"), undefined);
    assert.equal(h.read.queueEntry("old-1")?.pauseReason, "provider_changed");

    // New user message after account switch runs immediately; old-1 remains paused even after the new turn ends.
    h.run({ type: "thread.sendMessage", threadId: "t-resume", messageId: "new-1", text: "new account prompt" });
    const newTurn = h.read.activeTurn("t-resume")!;
    assert.equal(h.read.turnInput(newTurn.id)?.id, "new-1");
    h.run({
      type: "turn.markCompleted",
      threadId: "t-resume",
      turnId: newTurn.id,
      status: "completed",
      error: null,
      usage: null,
    });
    assert.equal(h.read.activeTurn("t-resume"), undefined);
    assert.equal(h.read.queueEntry("old-1")?.pauseReason, "provider_changed");

    // Editing keeps it paused; removing + restoring preserves provider_changed without auto-running.
    h.run({ type: "queue.edit", threadId: "t-resume", messageId: "old-1", text: "edited old prompt" });
    assert.equal(h.read.queueEntry("old-1")?.pauseReason, "provider_changed");

    h.run({ type: "queue.remove", threadId: "t-resume", messageId: "old-1" });
    h.run({
      type: "queue.restore",
      threadId: "t-resume",
      entries: [
        {
          messageId: "old-1",
          text: "edited old prompt",
          resources: [],
          references: [],
          position: 1,
          pauseReason: "provider_changed",
          expectedPermissionMode: "ask",
        },
      ],
    });
    assert.equal(h.read.activeTurn("t-resume"), undefined);
    assert.equal(h.read.queueEntry("old-1")?.pauseReason, "provider_changed");

    // Host restart recovery preserves provider_changed instead of overwriting with host_restarted.
    h.run({ type: "host.recover" });
    assert.equal(h.read.queueEntry("old-1")?.pauseReason, "provider_changed");

    // Permission escalation while paused still enforces permission_mode_changed on queue.resume.
    h.run({ type: "thread.setPermissionMode", threadId: "t-resume", permissionMode: "full" });
    assert.throws(
      () => h.run({ type: "queue.resume", threadId: "t-resume" }),
      (err) => err instanceof CommandRejected && err.code === "permission_mode_changed",
    );
    assert.throws(
      () => h.run({ type: "queue.resume", threadId: "t-resume", entryIds: ["old-1"] }),
      (err) => err instanceof CommandRejected && err.code === "permission_mode_changed",
    );

    // Explicit scoped resume with confirmed permission mode starts old-1.
    h.run({
      type: "queue.resume",
      threadId: "t-resume",
      entryIds: ["old-1"],
      expectedPermissionMode: "full",
    });
    const resumedTurn = h.read.activeTurn("t-resume")!;
    assert.equal(h.read.turnInput(resumedTurn.id)?.id, "old-1");
    assert.equal(resumedTurn.expectedPermissionMode, "full");
    assert.equal(h.read.queueEntry("old-1"), undefined);
  });

  test("rejects invalid provider ids without writing events", (t) => {
    const h = setup();
    t.after(() => h.db.close());
    assert.throws(() => h.run({ type: "queue.pauseForProviderChange", provider: "INVALID PROVIDER" as ProviderId }));
    assert.equal(h.orchestrator.events.headSequence(), 0);
  });
});

describe("M1: automatic delegation wake-ups and same-origin delivery identity guards", () => {
  test("cross-provider delegation wake-up stays paused both while requester provider is blocked and after it rebinds to a new account", (t) => {
    for (const mode of ["blocked", "rebound"] as const) {
      const tracker = createIdentityTracker();
      const h = setup({ providerIdentityChangedSince: tracker.providerIdentityChangedSince });
      t.after(() => h.db.close());

      const mainTurn = createBusyThread(h, "t-main", AGY_MODEL);
      h.tick(10);
      h.run({
        type: "task.delegate",
        taskId: "task-1",
        threadId: "t-main",
        childThreadId: "t-child",
        title: "Investigate",
        task: "Inspect logs",
        summary: null,
        contextMode: "task_only",
        target: CODEX_MODEL,
        projectId: null,
      });
      // Parent finishes its turn and waits idly for the child.
      h.run({
        type: "turn.markCompleted",
        threadId: "t-main",
        turnId: mainTurn.id,
        status: "completed",
        error: null,
        usage: null,
      });
      assert.equal(h.read.activeTurn("t-main"), undefined);

      const childTurn = h.read.activeTurn("t-child")!;
      h.run({
        type: "turn.markStarted",
        threadId: "t-child",
        turnId: childTurn.id,
        nativeTurnId: "n-child-1",
        conversation: "c-child",
      });

      // Account change on antigravity while codex child is still running (queue is empty, nothing for pauseForProviderChange).
      const switchedAt = h.tick(50);
      if (mode === "blocked") tracker.block("antigravity");
      else tracker.rebound("antigravity", switchedAt);
      assert.equal(h.run({ type: "queue.pauseForProviderChange", provider: "antigravity" }).sequence, null);

      // Child finishes after identity change -> wake-up on t-main must be paused as provider_changed, never auto-started!
      h.tick(50);
      h.run({
        type: "turn.markCompleted",
        threadId: "t-child",
        turnId: childTurn.id,
        status: "completed",
        error: null,
        usage: null,
      });
      assert.equal(
        h.read.activeTurn("t-main"),
        undefined,
        `${mode}: requester must not auto-start turn on new account`,
      );
      const wakeEntries = h.read.queue("t-main");
      assert.equal(wakeEntries.length, 1);
      assert.equal(wakeEntries[0]?.origin, "system");
      assert.equal(wakeEntries[0]?.pauseReason, "provider_changed");
      assert.ok(wakeEntries[0]?.pausedAt !== null);

      // Explicit user resume starts the wake-up turn once confirmed.
      h.run({ type: "queue.resume", threadId: "t-main" });
      const resumed = h.read.activeTurn("t-main");
      assert.ok(resumed, `${mode}: explicit resume starts wake-up turn`);
      assert.equal(h.read.turnInput(resumed.id)?.id, wakeEntries[0]!.id);
    }
  });

  test("nested delegation preserves generation origin across updatedAt/startedAt resets, guards inner & outer providers, and allows new-account follow-up generation", (t) => {
    const tracker = createIdentityTracker();
    const h = setup({ providerIdentityChangedSince: tracker.providerIdentityChangedSince });
    t.after(() => h.db.close());

    // Root (antigravity) -> Child (codex) -> Grandchild (grok)
    const rootTurn = createBusyThread(h, "t-root", AGY_MODEL);
    h.tick(10);
    h.run({
      type: "task.delegate",
      taskId: "outer",
      threadId: "t-root",
      childThreadId: "t-mid",
      title: "Outer",
      task: "Coordinate",
      summary: null,
      contextMode: "task_only",
      target: CODEX_MODEL,
      projectId: null,
      writeScope: ["src/"],
    });
    h.run({
      type: "turn.markCompleted",
      threadId: "t-root",
      turnId: rootTurn.id,
      status: "completed",
      error: null,
      usage: null,
    });

    const midTurn1 = h.read.activeTurn("t-mid")!;
    h.run({
      type: "turn.markStarted",
      threadId: "t-mid",
      turnId: midTurn1.id,
      nativeTurnId: "n-mid-1",
      conversation: "c-mid",
    });
    h.tick(10);
    h.run({
      type: "task.delegate",
      taskId: "inner",
      threadId: "t-mid",
      childThreadId: "t-leaf",
      title: "Inner",
      task: "Subwork",
      summary: null,
      contextMode: "task_only",
      target: GROK_MODEL,
      projectId: null,
    });
    const leafTurn1 = h.read.activeTurn("t-leaf")!;
    h.run({
      type: "turn.markStarted",
      threadId: "t-leaf",
      turnId: leafTurn1.id,
      nativeTurnId: "n-leaf-1",
      conversation: "c-leaf",
    });

    // Mid pauses active timing waiting for leaf (updates outer.updatedAt & sets startedAt=null).
    h.tick(20);
    h.run({
      type: "turn.markCompleted",
      threadId: "t-mid",
      turnId: midTurn1.id,
      status: "completed",
      error: null,
      usage: null,
    });
    assert.equal(h.read.task("outer")?.status, "running");
    assert.equal(h.read.task("outer")?.startedAt, null);

    // Root's antigravity switches Account A -> B and rebinds BEFORE leaf finishes.
    const agySwitchAt = h.tick(30);
    tracker.rebound("antigravity", agySwitchAt);

    // Leaf finishes -> wakes mid (codex, unaffected!). Mid restarts outer (resets outer.startedAt & updatedAt > agySwitchAt!).
    h.tick(40);
    h.run({
      type: "turn.markCompleted",
      threadId: "t-leaf",
      turnId: leafTurn1.id,
      status: "completed",
      error: null,
      usage: null,
    });
    const midTurn2 = h.read.activeTurn("t-mid")!;
    assert.ok(midTurn2, "unaffected codex child should receive inner wake-up normally");
    assert.ok(
      (h.read.task("outer")?.startedAt ?? 0) > agySwitchAt,
      "outer.startedAt was reset after antigravity switch",
    );

    // Record a scope check (also bumps outer.updatedAt well past agySwitchAt).
    h.tick(20);
    h.run({
      type: "task.recordScopeCheck",
      taskId: "outer",
      turnId: midTurn1.id,
      paths: [],
      more: false,
      error: null,
    });
    assert.ok((h.read.task("outer")?.updatedAt ?? 0) > agySwitchAt);

    // Mid finishes outer -> wake-up on t-root MUST STILL pause as provider_changed (tracked gen 1 origin < agySwitchAt)!
    h.tick(20);
    h.run({
      type: "turn.markCompleted",
      threadId: "t-mid",
      turnId: midTurn2.id,
      status: "completed",
      error: null,
      usage: null,
    });
    assert.equal(h.read.task("outer")?.status, "completed");
    assert.equal(h.read.activeTurn("t-root"), undefined, "outer wake-up must not auto-deliver to new root account");
    assert.equal(h.read.queue("t-root")[0]?.pauseReason, "provider_changed");

    // Remove paused gen 1 wake-up and start a brand-new turn on Account B -> follow-up gen 2 on outer.
    h.tick(50);
    h.run({ type: "thread.sendMessage", threadId: "t-root", messageId: "root-b-1", text: "new turn on account B" });
    const rootTurnB = h.read.activeTurn("t-root")!;
    h.run({
      type: "turn.markStarted",
      threadId: "t-root",
      turnId: rootTurnB.id,
      nativeTurnId: "n-root-b",
      conversation: "c-root-b",
    });
    h.tick(10);
    h.run({
      type: "task.followup",
      taskId: "outer",
      messageId: "outer-gen2-msg",
      message: "follow up from account B",
    });
    h.run({
      type: "turn.markCompleted",
      threadId: "t-root",
      turnId: rootTurnB.id,
      status: "completed",
      error: null,
      usage: null,
    });
    const midGen2Turn = h.read.activeTurn("t-mid")!;
    assert.equal(midGen2Turn.generation, 2);

    // Gen 2 completes without any new antigravity switch -> uses gen 2 origin (not gen 1 createdAt!) -> wakes t-root!
    h.tick(20);
    h.run({
      type: "turn.markCompleted",
      threadId: "t-mid",
      turnId: midGen2Turn.id,
      status: "completed",
      error: null,
      usage: null,
    });
    const rootWakeGen2 = h.read.activeTurn("t-root");
    assert.ok(rootWakeGen2, "gen 2 started on Account B must wake Account B without false pause");
    assert.equal(rootWakeGen2.requestedBy, "system");
    // Old gen 1 wake-up stays paused in queue.
    assert.equal(h.read.queue("t-root")[0]?.pauseReason, "provider_changed");
  });

  test("nested inner provider change pauses inner wake-up and cancellation wake-up on middle child", (t) => {
    const tracker = createIdentityTracker();
    const h = setup({ providerIdentityChangedSince: tracker.providerIdentityChangedSince });
    t.after(() => h.db.close());

    const rootTurn = createBusyThread(h, "t-root", AGY_MODEL);
    h.run({
      type: "task.delegate",
      taskId: "outer",
      threadId: "t-root",
      childThreadId: "t-mid",
      title: "Outer",
      task: "Outer work",
      summary: null,
      contextMode: "task_only",
      target: CODEX_MODEL,
      projectId: null,
    });
    h.run({
      type: "turn.markCompleted",
      threadId: "t-root",
      turnId: rootTurn.id,
      status: "completed",
      error: null,
      usage: null,
    });
    const midTurn = h.read.activeTurn("t-mid")!;
    h.run({
      type: "turn.markStarted",
      threadId: "t-mid",
      turnId: midTurn.id,
      nativeTurnId: "n-mid",
      conversation: "c-mid",
    });
    h.tick(10);
    h.run({
      type: "task.delegate",
      taskId: "inner",
      threadId: "t-mid",
      childThreadId: "t-leaf",
      title: "Inner",
      task: "Inner work",
      summary: null,
      contextMode: "task_only",
      target: GROK_MODEL,
      projectId: null,
    });
    h.run({
      type: "turn.markCompleted",
      threadId: "t-mid",
      turnId: midTurn.id,
      status: "completed",
      error: null,
      usage: null,
    });

    // Middle child's provider (codex) switches accounts while mid waits idly on inner.
    const codexSwitchAt = h.tick(30);
    tracker.rebound("codex", codexSwitchAt);

    // Cancelling inner wakes idle mid -> wake-up must pause as provider_changed (not auto-start on new codex account).
    h.tick(20);
    h.run({ type: "task.cancel", taskId: "inner", generation: 1 });
    assert.equal(h.read.activeTurn("t-mid"), undefined);
    const midQueue = h.read.queue("t-mid");
    assert.equal(midQueue.length, 1);
    assert.equal(midQueue[0]?.origin, "system");
    assert.equal(midQueue[0]?.pauseReason, "provider_changed");
    assert.equal(h.read.task("outer")?.status, "running", "outer stays waiting while inner wake-up is held");
  });

  test("preserves host.recover restart priority (no provider query during startup recovery), approval/denial guards, and reportToParent / deliver / invite priorities", (t) => {
    // 1. host.recover never calls providerIdentityChangedSince (safe before ProviderRegistry assembly) and uses host_restarted.
    let calledDuringRecover = false;
    const hRecover = setup({
      providerIdentityChangedSince: () => {
        calledDuringRecover = true;
        throw new Error("must not be called during host.recover");
      },
    });
    t.after(() => hRecover.db.close());
    hRecover.run({
      type: "thread.create",
      threadId: "t-rec-p",
      projectId: null,
      title: "p",
      model: AGY_MODEL,
      permissionMode: "ask",
    });
    // Directly create a pending_approval or active task via orchestrator without calling providerIdentityChangedSince:
    // Use a separate clean setup where we flip the throw guard on right before host.recover.
    let failOnCheck = false;
    const tracker = createIdentityTracker();
    const h = setup({
      providerIdentityChangedSince: (provider, since) => {
        if (failOnCheck) throw new Error("providerIdentityChangedSince called during host.recover");
        return tracker.providerIdentityChangedSince(provider, since);
      },
    });
    t.after(() => h.db.close());

    const pTurn = createBusyThread(h, "t-p", AGY_MODEL, "ask");
    h.run({
      type: "task.delegate",
      taskId: "t-rec",
      threadId: "t-p",
      childThreadId: "t-rec-c",
      title: "Recoverable",
      task: "Work",
      summary: null,
      contextMode: "task_only",
      target: CODEX_MODEL,
      projectId: null,
    });
    h.run({
      type: "turn.markCompleted",
      threadId: "t-p",
      turnId: pTurn.id,
      status: "completed",
      error: null,
      usage: null,
    });
    failOnCheck = true;
    h.run({ type: "host.recover" });
    failOnCheck = false;
    assert.equal(calledDuringRecover, false);
    assert.equal(h.read.queue("t-p")[0]?.pauseReason, "host_restarted");

    // 2. Pending delegation approval: target provider changes before approval -> child spawns paused, no auto-turn.
    const tAppr = createBusyThread(h, "t-appr", AGY_MODEL, "ask");
    h.tick(10);
    h.run({
      type: "task.delegate",
      taskId: "task-appr",
      threadId: "t-appr",
      childThreadId: "t-appr-child",
      title: "Escalated",
      task: "Needs full",
      summary: null,
      contextMode: "task_only",
      target: CODEX_MODEL,
      permissionMode: "full",
      projectId: null,
    });
    const apprReq = h.read.pendingRequests("t-appr").find((r) => r.request.kind === "delegation_approval")!;
    assert.ok(apprReq);
    const codexSwitchAt = h.tick(30);
    tracker.rebound("codex", codexSwitchAt);

    h.tick(10);
    h.run({
      type: "request.respond",
      threadId: "t-appr",
      requestId: apprReq.id,
      runtimeInstanceId: null,
      pendingVersion: apprReq.pendingVersion,
      answer: { kind: "approve", scope: "once" },
    });
    assert.equal(h.read.activeTurn("t-appr-child"), undefined, "approved task must not auto-run on changed codex");
    assert.equal(h.read.task("task-appr")?.startedAt, null);
    assert.equal(h.read.queue("t-appr-child")[0]?.pauseReason, "provider_changed");

    // Explicit resume on child starts the task and sets startedAt.
    h.run({ type: "queue.resume", threadId: "t-appr-child" });
    assert.ok(h.read.activeTurn("t-appr-child"));
    assert.ok(h.read.task("task-appr")?.startedAt !== null);

    // 3. Pending delegation denial after requester provider changed -> denied wake-up pauses as provider_changed.
    h.run({
      type: "task.delegate",
      taskId: "task-deny",
      threadId: "t-appr",
      childThreadId: "t-deny-child",
      title: "Denied",
      task: "Will be denied",
      summary: null,
      contextMode: "task_only",
      target: GROK_MODEL,
      permissionMode: "full",
      projectId: null,
    });
    h.run({
      type: "turn.markCompleted",
      threadId: "t-appr",
      turnId: tAppr.id,
      status: "completed",
      error: null,
      usage: null,
    });
    const denyReq = h.read.pendingRequests("t-appr").find((r) => r.request.kind === "delegation_approval")!;
    const agySwitchAt = h.tick(30);
    tracker.rebound("antigravity", agySwitchAt);
    h.tick(10);
    h.run({
      type: "request.respond",
      threadId: "t-appr",
      requestId: denyReq.id,
      runtimeInstanceId: null,
      pendingVersion: denyReq.pendingVersion,
      answer: { kind: "deny", message: "declined" },
    });
    assert.equal(h.read.activeTurn("t-appr"), undefined);
    assert.equal(h.read.queue("t-appr")[0]?.pauseReason, "provider_changed");

    // 4. reportToParent & thread.deliver & thread.invite respect provider_changed and preserve stricter priorities.
    h.tick(20);
    h.run({
      type: "thread.create",
      threadId: "t-rep-parent",
      projectId: null,
      title: "Parent",
      model: AGY_MODEL,
      permissionMode: "ask",
    });
    h.run({
      type: "thread.create",
      threadId: "t-rep-child",
      projectId: null,
      title: "Child",
      model: CODEX_MODEL,
      permissionMode: "ask",
      parentThreadId: "t-rep-parent",
    });
    h.run({ type: "thread.sendMessage", threadId: "t-rep-child", messageId: "rc-1", text: "report back" });
    const rcTurn = h.read.activeTurn("t-rep-child")!;
    h.run({
      type: "turn.markStarted",
      threadId: "t-rep-child",
      turnId: rcTurn.id,
      nativeTurnId: "n-rc",
      conversation: "c-rc",
    });
    const agySwitch2 = h.tick(30);
    tracker.rebound("antigravity", agySwitch2);
    h.tick(10);
    h.run({
      type: "thread.reportToParent",
      threadId: "t-rep-child",
      turnId: rcTurn.id,
      message: "Finished checking.",
    });
    assert.equal(h.read.activeTurn("t-rep-parent"), undefined);
    assert.equal(h.read.queue("t-rep-parent")[0]?.pauseReason, "provider_changed");

    // Existing stopped pause on parent keeps priority over provider_changed for reportToParent.
    h.run({
      type: "thread.create",
      threadId: "t-rep-stopped-parent",
      projectId: null,
      title: "Stopped Parent",
      model: AGY_MODEL,
      permissionMode: "ask",
    });
    const spTurn = createBusyThread(h, "t-rep-stopped-child", CODEX_MODEL, "ask");
    h.run({
      type: "thread.create",
      threadId: "t-rep-stopped-child-real",
      projectId: null,
      title: "Child 2",
      model: CODEX_MODEL,
      permissionMode: "ask",
      parentThreadId: "t-rep-stopped-parent",
    });
    h.run({ type: "thread.sendMessage", threadId: "t-rep-stopped-parent", messageId: "sp-1", text: "running" });
    const spParentTurn = h.read.activeTurn("t-rep-stopped-parent")!;
    h.run({ type: "thread.sendMessage", threadId: "t-rep-stopped-parent", messageId: "sp-2", text: "queued" });
    h.run({ type: "turn.interrupt", threadId: "t-rep-stopped-parent", turnId: spParentTurn.id });
    h.run({
      type: "turn.markCompleted",
      threadId: "t-rep-stopped-parent",
      turnId: spParentTurn.id,
      status: "interrupted",
      error: null,
      usage: null,
    });
    assert.equal(h.read.queueEntry("sp-2")?.pauseReason, "stopped");
    h.run({ type: "thread.sendMessage", threadId: "t-rep-stopped-child-real", messageId: "rc-2", text: "report" });
    const rc2Turn = h.read.activeTurn("t-rep-stopped-child-real")!;
    h.run({
      type: "turn.markStarted",
      threadId: "t-rep-stopped-child-real",
      turnId: rc2Turn.id,
      nativeTurnId: "n-rc2",
      conversation: "c-rc2",
    });
    const agySwitch2b = h.tick(20);
    tracker.rebound("antigravity", agySwitch2b);
    h.tick(10);
    h.run({
      type: "thread.reportToParent",
      threadId: "t-rep-stopped-child-real",
      turnId: rc2Turn.id,
      message: "Report while stopped.",
    });
    assert.equal(h.read.queue("t-rep-stopped-parent")[0]?.pauseReason, "stopped");
    assert.ok(spTurn);

    // thread.deliver: provider_changed pauses auto delivery, while hold=true preserves awaiting_release.
    h.tick(20);
    h.run({
      type: "thread.create",
      threadId: "t-del-target",
      projectId: null,
      title: "Target",
      model: AGY_MODEL,
      permissionMode: "ask",
    });
    h.run({
      type: "thread.create",
      threadId: "t-del-sender",
      projectId: null,
      title: "Sender",
      model: CODEX_MODEL,
      permissionMode: "ask",
    });
    h.run({
      type: "thread.sendMessage",
      threadId: "t-del-sender",
      messageId: "ds-1",
      text: "ping [suco-thread:t-del-target]",
      sessionIds: ["t-del-target"],
    });
    const dsTurn = h.read.activeTurn("t-del-sender")!;
    h.run({
      type: "turn.markStarted",
      threadId: "t-del-sender",
      turnId: dsTurn.id,
      nativeTurnId: "n-ds",
      conversation: "c-ds",
    });
    const agySwitch3 = h.tick(30);
    tracker.rebound("antigravity", agySwitch3);
    h.tick(10);
    h.run({
      type: "thread.deliver",
      threadId: "t-del-sender",
      turnId: dsTurn.id,
      targetId: "t-del-target",
      messageId: "del-auto",
      text: "auto message",
      hold: false,
    });
    assert.equal(h.read.activeTurn("t-del-target"), undefined);
    assert.equal(h.read.queueEntry("del-auto")?.pauseReason, "provider_changed");

    h.run({
      type: "thread.deliver",
      threadId: "t-del-sender",
      turnId: dsTurn.id,
      targetId: "t-del-target",
      messageId: "del-held",
      text: "held message",
      hold: true,
    });
    assert.equal(h.read.queueEntry("del-held")?.pauseReason, "awaiting_release");

    // thread.invite: invited provider changed since inviting turn started -> queued paused as provider_changed.
    h.run({
      type: "thread.invite",
      threadId: "t-del-sender",
      messageId: "inv-agy",
      fromTurnId: dsTurn.id,
      text: "agy take over",
      target: AGY_MODEL,
    });
    assert.equal(h.read.queueEntry("inv-agy")?.pauseReason, "provider_changed");
  });
});

function recordingAdmission(blockedIdentities: readonly ProviderId[] = []) {
  const blocked = new Set(blockedIdentities);
  const executionChecks: Array<{ provider: ProviderId; permissionMode: string }> = [];
  const admission: CommandAdmission = {
    checkExecution(provider, permissionMode) {
      executionChecks.push({ provider, permissionMode });
    },
    checkIdentity(provider) {
      if (blocked.has(provider)) {
        throw new Error(`provider_rebind_required:${provider}`);
      }
    },
    checkQuestionReply() {},
  };
  return { admission, executionChecks };
}

function setupS2BusyThread(h: ReturnType<typeof setup>) {
  const turn = createBusyThread(h, "t-s2", CODEX_MODEL, "ask");

  // Seed an assistant question + live questionReply (must never be resumed or checked).
  h.run({
    type: "item.record",
    threadId: "t-s2",
    turnId: turn.id,
    itemId: "s2-q",
    content: { kind: "assistant_message", text: "Choose", questions: [{ title: "Choose", options: ["A"] }] },
  });
  h.run({
    type: "thread.replyMessageQuestion",
    threadId: "t-s2",
    sourceItemId: "s2-q",
    messageId: "s2-qreply",
    expectedPermissionMode: "ask",
    answers: [{ questionIndex: 0, kind: "option", optionIndex: 0 }],
  });

  // Stopped entry targeting antigravity guest
  h.run({
    type: "thread.sendMessage",
    threadId: "t-s2",
    messageId: "e-stopped-agy",
    text: "stopped agy",
    modelOverride: AGY_MODEL,
  });
  h.db.prepare("UPDATE queue_entries SET paused_at = 5000, pause_reason = 'stopped' WHERE id = 'e-stopped-agy'").run();

  // Permission-changed entry targeting grok guest (expectedPermissionMode: plan != ask)
  h.run({
    type: "thread.sendMessage",
    threadId: "t-s2",
    messageId: "e-perm-grok",
    text: "perm grok",
    modelOverride: GROK_MODEL,
    expectedPermissionMode: "ask",
  });
  h.db
    .prepare(
      "UPDATE queue_entries SET paused_at = 5000, pause_reason = 'permission_changed', expected_permission_mode = 'plan' WHERE id = 'e-perm-grok'",
    )
    .run();

  // Incoming awaiting_release entry targeting thread model (codex)
  h.run({ type: "thread.sendMessage", threadId: "t-s2", messageId: "e-release", text: "incoming" });
  h.db
    .prepare(
      `UPDATE queue_entries
       SET paused_at = 5000, pause_reason = 'awaiting_release', origin = 'agent',
           session_context = '{"kind":"incoming","fromId":"other","fromTitle":"Other","fromTurnId":"u0"}'
       WHERE id = 'e-release'`,
    )
    .run();

  // Stale delegated task entry paused as stopped (task does not exist -> queuedTask returns "stale")
  h.run({
    type: "thread.sendMessage",
    threadId: "t-s2",
    messageId: "e-stale-task",
    text: "stale",
    modelOverride: AGY_MODEL,
  });
  h.db
    .prepare(
      "UPDATE queue_entries SET paused_at = 5000, pause_reason = 'stopped', origin = 'agent', task_id = 'gone-task', generation = 1 WHERE id = 'e-stale-task'",
    )
    .run();
  return turn;
}

describe("S2: commit-time admission checks across queue.resume and queue.restore", () => {
  test("queue.resume checks real identity targets of all resumed entries regardless of pauseReason, excludes stale/remaining-paused entries, and preserves canonical rejections", (t) => {
    const h = setup();
    t.after(() => h.db.close());
    setupS2BusyThread(h);

    let seq = 0;
    const runAdmitted = (command: Command, blocked: readonly ProviderId[] = []) => {
      const rec = recordingAdmission(blocked);
      h.orchestrator.dispatch({ commandId: `s2-resume-${++seq}`, command, admission: rec.admission });
      return rec;
    };

    // 1. Canonical rejections (cross-mode mismatch, invalid release, question reply) win before provider identity checks.
    assert.throws(
      () => runAdmitted({ type: "queue.resume", threadId: "t-s2" }, ["antigravity", "grok", "codex"]),
      (err) => err instanceof CommandRejected && err.code === "permission_mode_changed",
    );
    assert.throws(
      () =>
        runAdmitted(
          {
            type: "queue.resume",
            threadId: "t-s2",
            releaseMessageId: "e-release",
            entryIds: ["e-release", "e-stopped-agy"],
            expectedPermissionMode: "ask",
          },
          ["codex", "antigravity"],
        ),
      (err) => err instanceof CommandRejected && err.code === "message_locked",
    );
    assert.throws(
      () => runAdmitted({ type: "queue.resume", threadId: "t-s2", entryIds: ["s2-qreply"] }, ["codex"]),
      (err) => err instanceof CommandRejected && err.code === "message_locked",
    );

    // 2. Scoped resume checks stopped and non-head entries while busy and rolls back atomically on blocked identity.
    const seqBefore = h.orchestrator.events.headSequence();
    assert.throws(
      () => runAdmitted({ type: "queue.resume", threadId: "t-s2", entryIds: ["e-stopped-agy"] }, ["antigravity"]),
      /provider_rebind_required:antigravity/,
    );
    assert.throws(
      () =>
        runAdmitted(
          {
            type: "queue.resume",
            threadId: "t-s2",
            entryIds: ["e-stopped-agy", "e-perm-grok"],
            expectedPermissionMode: "ask",
          },
          ["grok"],
        ),
      /provider_rebind_required:grok/,
    );
    assert.equal(h.orchestrator.events.headSequence(), seqBefore);
    assert.equal(h.read.queueEntry("e-stopped-agy")?.pauseReason, "stopped");
    assert.equal(h.read.queueEntry("e-perm-grok")?.pauseReason, "permission_changed");

    // Unblocked providers resume cleanly without firing execution checks while busy.
    runAdmitted(
      {
        type: "queue.resume",
        threadId: "t-s2",
        entryIds: ["e-stopped-agy", "e-perm-grok"],
        expectedPermissionMode: "ask",
      },
      ["codex"],
    );
    assert.equal(h.read.queueEntry("e-stopped-agy")?.pausedAt, null);
    assert.equal(h.read.queueEntry("e-perm-grok")?.pausedAt, null);

    // 3. Stale task entry is excluded from identity checks even if its provider is blocked.
    runAdmitted({ type: "queue.resume", threadId: "t-s2", entryIds: ["e-stale-task"] }, ["antigravity"]);

    // 4. Releasing awaiting_release checks its real target provider (codex).
    assert.throws(
      () =>
        runAdmitted(
          {
            type: "queue.resume",
            threadId: "t-s2",
            releaseMessageId: "e-release",
            entryIds: ["e-release"],
            expectedPermissionMode: "ask",
          },
          ["codex"],
        ),
      /provider_rebind_required:codex/,
    );
    runAdmitted(
      {
        type: "queue.resume",
        threadId: "t-s2",
        releaseMessageId: "e-release",
        entryIds: ["e-release"],
        expectedPermissionMode: "ask",
      },
      ["antigravity", "grok"],
    );
    assert.equal(h.read.queueEntry("e-release")?.pausedAt, null);
  });

  test("queue.restore checks only newly created unpaused entries and excludes paused, permission-mismatched, duplicate, or archived restores", (t) => {
    const h = setup();
    t.after(() => h.db.close());

    createBusyThread(h, "t-rest", AGY_MODEL, "ask");
    h.run({ type: "thread.sendMessage", threadId: "t-rest", messageId: "already-taken", text: "exists" });

    const restoreCmd: Command = {
      type: "queue.restore",
      threadId: "t-rest",
      entries: [
        // Unpaused main-thread entry -> antigravity INCLUDED
        {
          messageId: "r-runnable-main",
          text: "main runnable",
          resources: [],
          references: [],
          position: 2,
          pauseReason: null,
        },
        // Unpaused guest entry -> grok INCLUDED (even while thread is busy!)
        {
          messageId: "r-runnable-grok",
          text: "grok runnable",
          resources: [],
          references: [],
          position: 3,
          pauseReason: null,
          modelOverride: GROK_MODEL,
        },
        // Explicitly paused entry -> codex EXCLUDED
        {
          messageId: "r-still-paused",
          text: "paused codex",
          resources: [],
          references: [],
          position: 4,
          pauseReason: "provider_changed",
          modelOverride: CODEX_MODEL,
        },
        // Permission-mismatched entry (paused as permission_changed) -> codex EXCLUDED
        {
          messageId: "r-perm-paused",
          text: "mismatched codex",
          resources: [],
          references: [],
          position: 5,
          pauseReason: null,
          expectedPermissionMode: "plan",
          modelOverride: CODEX_MODEL,
        },
        // Already taken messageId -> codex EXCLUDED
        {
          messageId: "already-taken",
          text: "dup",
          resources: [],
          references: [],
          position: 6,
          pauseReason: null,
          modelOverride: CODEX_MODEL,
        },
      ],
    };

    // Blocked non-head runnable guest (grok) rejects the restore with 0 committed events even while busy.
    const seqBefore = h.orchestrator.events.headSequence();
    assert.throws(
      () =>
        h.orchestrator.dispatch({
          commandId: "s2-restore-blocked",
          command: restoreCmd,
          admission: recordingAdmission(["grok"]).admission,
        }),
      /provider_rebind_required:grok/,
    );
    assert.equal(h.orchestrator.events.headSequence(), seqBefore);
    assert.equal(h.read.queueEntry("r-runnable-main"), undefined);

    // Blocked codex (present only in paused / permission-mismatched / duplicate entries) does NOT block restore.
    h.orchestrator.dispatch({
      commandId: "s2-restore-ok",
      command: restoreCmd,
      admission: recordingAdmission(["codex"]).admission,
    });
    assert.equal(h.read.queueEntry("r-runnable-main")?.pausedAt, null);
    assert.equal(h.read.queueEntry("r-runnable-grok")?.pausedAt, null);
    assert.equal(h.read.queueEntry("r-still-paused")?.pauseReason, "provider_changed");
    assert.equal(h.read.queueEntry("r-perm-paused")?.pauseReason, "permission_changed");

    // Archived or missing thread throws canonical thread_archived / thread_not_found before any identity check.
    h.run({ type: "thread.archive", threadId: "t-rest", includeChildren: false });
    assert.throws(
      () =>
        h.orchestrator.dispatch({
          commandId: "s2-restore-arch",
          command: {
            type: "queue.restore",
            threadId: "t-rest",
            entries: [
              { messageId: "r-arch", text: "x", resources: [], references: [], position: 1, pauseReason: null },
            ],
          },
          admission: recordingAdmission(["antigravity"]).admission,
        }),
      (err) => err instanceof CommandRejected && err.code === "thread_archived",
    );
    assert.throws(
      () =>
        h.orchestrator.dispatch({
          commandId: "s2-restore-miss",
          command: {
            type: "queue.restore",
            threadId: "missing-thread",
            entries: [
              { messageId: "r-miss", text: "x", resources: [], references: [], position: 1, pauseReason: null },
            ],
          },
          admission: recordingAdmission(["antigravity"]).admission,
        }),
      (err) => err instanceof CommandRejected && err.code === "thread_not_found",
    );
  });
});

describe("R2 fixes: nested downward delegation back to changed provider & markSteerFailed fallback identity check", () => {
  test("nested agy -> Codex child delegating, following up, or approving back to rebound agy pauses as provider_changed without over-backtracking new Account B work", (t) => {
    const tracker = createIdentityTracker();
    const h = setup({ providerIdentityChangedSince: tracker.providerIdentityChangedSince });
    t.after(() => h.db.close());

    // Exact nested delegation setup: agy -> Codex, parent turn finishes while Codex child turn is still running.
    const rootTurn = createBusyThread(h, "t-root", AGY_MODEL, "ask");
    h.tick(10);
    h.run({
      type: "task.delegate",
      taskId: "outer",
      threadId: "t-root",
      childThreadId: "t-mid",
      title: "Outer",
      task: "Coordinate from Account A",
      summary: null,
      contextMode: "task_only",
      target: CODEX_MODEL,
      projectId: null,
    });
    h.run({
      type: "turn.markCompleted",
      threadId: "t-root",
      turnId: rootTurn.id,
      status: "completed",
      error: null,
      usage: null,
    });

    const midTurn1 = h.read.activeTurn("t-mid")!;
    h.run({
      type: "turn.markStarted",
      threadId: "t-mid",
      turnId: midTurn1.id,
      nativeTurnId: "n-mid-1",
      conversation: "c-mid",
    });

    // Also create a pre-switch completed agy grandchild + a grok subtask so we can test followup and midTurn2 restart.
    h.tick(10);
    h.run({
      type: "task.delegate",
      taskId: "inner-prev-agy",
      threadId: "t-mid",
      childThreadId: "t-leaf-prev-agy",
      title: "Prev Agy",
      task: "Initial agy work",
      summary: null,
      contextMode: "task_only",
      target: AGY_MODEL,
      projectId: null,
    });
    const prevAgyTurn = h.read.activeTurn("t-leaf-prev-agy")!;
    h.run({
      type: "turn.markStarted",
      threadId: "t-leaf-prev-agy",
      turnId: prevAgyTurn.id,
      nativeTurnId: "n-leaf-prev",
      conversation: "c-leaf-prev",
    });
    h.run({
      type: "turn.markCompleted",
      threadId: "t-leaf-prev-agy",
      turnId: prevAgyTurn.id,
      status: "completed",
      error: null,
      usage: null,
    });
    // Also delegate a grok subtask still running while agy rebounds.
    h.run({
      type: "task.delegate",
      taskId: "inner-grok",
      threadId: "t-mid",
      childThreadId: "t-leaf-grok",
      title: "Grok Sub",
      task: "Wait on grok",
      summary: null,
      contextMode: "task_only",
      target: GROK_MODEL,
      projectId: null,
    });
    const grokTurn = h.read.activeTurn("t-leaf-grok")!;
    h.run({
      type: "turn.markStarted",
      threadId: "t-leaf-grok",
      turnId: grokTurn.id,
      nativeTurnId: "n-leaf-grok",
      conversation: "c-leaf-grok",
    });

    // Antigravity switches Account A -> B and rebinds while Codex child is still running.
    const agySwitchAt = h.tick(30);
    tracker.rebound("antigravity", agySwitchAt);
    h.run({ type: "queue.pauseForProviderChange", provider: "antigravity" });
    h.tick(20);

    // 1a. Direct task.delegate back to antigravity must NOT start an activeTurn(antigravity); must pause as provider_changed.
    h.run({
      type: "task.delegate",
      taskId: "inner-direct",
      threadId: "t-mid",
      childThreadId: "t-leaf-direct",
      title: "Direct Agy",
      task: "Send Account A context back to agy",
      summary: null,
      contextMode: "task_only",
      target: AGY_MODEL,
      projectId: null,
    });
    assert.equal(
      h.read.activeTurn("t-leaf-direct"),
      undefined,
      "direct delegate back to rebound agy must not auto-start",
    );
    assert.equal(h.read.task("inner-direct")?.startedAt, null);
    assert.equal(h.read.queue("t-leaf-direct")[0]?.pauseReason, "provider_changed");

    // 1b. Pending-approval task.delegate back to antigravity: approving later must NOT refresh origin or auto-start.
    h.run({
      type: "task.delegate",
      taskId: "inner-appr",
      threadId: "t-mid",
      childThreadId: "t-leaf-appr",
      title: "Approved Agy",
      task: "Escalated agy work",
      summary: null,
      contextMode: "task_only",
      target: AGY_MODEL,
      permissionMode: "full",
      projectId: null,
    });
    const apprReq = h.read
      .pendingRequests("t-mid")
      .find((r) => r.request.kind === "delegation_approval" && r.request.taskId === "inner-appr")!;
    assert.ok(apprReq);
    h.tick(20);
    h.run({
      type: "request.respond",
      threadId: "t-mid",
      requestId: apprReq.id,
      runtimeInstanceId: null,
      pendingVersion: apprReq.pendingVersion,
      answer: { kind: "approve", scope: "once" },
    });
    assert.equal(
      h.read.activeTurn("t-leaf-appr"),
      undefined,
      "approved delegate back to rebound agy must not auto-start",
    );
    assert.equal(h.read.task("inner-appr")?.startedAt, null);
    assert.equal(h.read.queue("t-leaf-appr")[0]?.pauseReason, "provider_changed");

    // 1c. Direct task.followup and pending-approval task.followup from Codex child to rebound antigravity child must pause.
    h.run({
      type: "task.followup",
      taskId: "inner-prev-agy",
      messageId: "fup-direct-agy",
      message: "follow up with Account A context",
    });
    assert.equal(h.read.activeTurn("t-leaf-prev-agy"), undefined, "direct followup to rebound agy must not auto-start");
    assert.equal(h.read.queueEntry("fup-direct-agy")?.pauseReason, "provider_changed");

    // Make child permission looser so next followup requires approval, then approve it -> still pauses as provider_changed.
    h.run({ type: "thread.setPermissionMode", threadId: "t-leaf-prev-agy", permissionMode: "full" });
    h.run({
      type: "task.followup",
      taskId: "inner-prev-agy",
      messageId: "fup-appr-agy",
      message: "escalated follow up with Account A context",
    });
    const fupReq = h.read
      .pendingRequests("t-mid")
      .find((r) => r.request.kind === "delegation_approval" && r.request.taskId === "inner-prev-agy")!;
    assert.ok(fupReq);
    h.tick(20);
    h.run({
      type: "request.respond",
      threadId: "t-mid",
      requestId: fupReq.id,
      runtimeInstanceId: null,
      pendingVersion: fupReq.pendingVersion,
      answer: { kind: "approve", scope: "once" },
    });
    assert.equal(
      h.read.activeTurn("t-leaf-prev-agy"),
      undefined,
      "approved followup to rebound agy must not auto-start",
    );
    assert.equal(h.read.queueEntry("fup-appr-agy")?.pauseReason, "provider_changed");

    // 1d. Even after midTurn1 finishes and grok wakes midTurn2 (createdAt > agySwitchAt!), delegating to agy still inherits outer gen 1 origin!
    h.run({
      type: "turn.markCompleted",
      threadId: "t-mid",
      turnId: midTurn1.id,
      status: "completed",
      error: null,
      usage: null,
    });
    h.tick(20);
    h.run({
      type: "turn.markCompleted",
      threadId: "t-leaf-grok",
      turnId: grokTurn.id,
      status: "completed",
      error: null,
      usage: null,
    });
    const midTurn2 = h.read.activeTurn("t-mid")!;
    assert.ok(midTurn2.createdAt > agySwitchAt, "midTurn2 started after agy rebound");
    h.run({
      type: "turn.markStarted",
      threadId: "t-mid",
      turnId: midTurn2.id,
      nativeTurnId: "n-mid-2",
      conversation: "c-mid",
    });
    h.tick(10);
    h.run({
      type: "task.delegate",
      taskId: "inner-after-wake",
      threadId: "t-mid",
      childThreadId: "t-leaf-after-wake",
      title: "After Wake Agy",
      task: "Still part of outer gen 1",
      summary: null,
      contextMode: "task_only",
      target: AGY_MODEL,
      projectId: null,
    });
    assert.equal(
      h.read.activeTurn("t-leaf-after-wake"),
      undefined,
      "nested outer gen 1 origin must survive midTurn2 wake-up restart",
    );
    assert.equal(h.read.queue("t-leaf-after-wake")[0]?.pauseReason, "provider_changed");

    // 1e. Explicit NEW user turn on Account B (after agySwitchAt) -> Codex -> agy must NOT be over-blocked!
    h.tick(30);
    h.run({ type: "thread.sendMessage", threadId: "t-root", messageId: "root-b-new", text: "new Account B work" });
    const rootTurnB = h.read.activeTurn("t-root")!;
    assert.ok(rootTurnB.createdAt > agySwitchAt);
    h.run({
      type: "turn.markStarted",
      threadId: "t-root",
      turnId: rootTurnB.id,
      nativeTurnId: "n-root-b",
      conversation: "c-root-b",
    });
    h.run({
      type: "task.delegate",
      taskId: "outer-b",
      threadId: "t-root",
      childThreadId: "t-mid-b",
      title: "Outer B",
      task: "Account B outer",
      summary: null,
      contextMode: "task_only",
      target: CODEX_MODEL,
      projectId: null,
    });
    const midBTurn = h.read.activeTurn("t-mid-b")!;
    h.run({
      type: "turn.markStarted",
      threadId: "t-mid-b",
      turnId: midBTurn.id,
      nativeTurnId: "n-mid-b",
      conversation: "c-mid-b",
    });
    h.run({
      type: "task.delegate",
      taskId: "inner-b-agy",
      threadId: "t-mid-b",
      childThreadId: "t-leaf-b-agy",
      title: "Inner B Agy",
      task: "Account B inner agy",
      summary: null,
      contextMode: "task_only",
      target: AGY_MODEL,
      projectId: null,
    });
    assert.ok(
      h.read.activeTurn("t-leaf-b-agy"),
      "explicit new Account B chain must delegate back to antigravity without false pause",
    );
  });

  test("queue.markSteerFailed rechecks fallback target provider identity against entry.createdAt while preserving old sending identity, permission_changed, steer_uncertain, and questionReply semantics", (t) => {
    const tracker = createIdentityTracker();
    const h = setup({ providerIdentityChangedSince: tracker.providerIdentityChangedSince });
    t.after(() => h.db.close());

    // 2a. Exact repro: Codex turn running -> ordinary steer -> thread.setModel(agy) -> agy rebounds ->
    // queue.pauseForProviderChange skips steering -> Codex rejects steer with no pauseReason ->
    // must pause as provider_changed and NOT auto-run on rebound agy when Codex turn completes!
    const codexTurn = createBusyThread(h, "t-steer-repro", CODEX_MODEL, "ask");
    h.tick(10);
    h.run({
      type: "thread.sendMessage",
      threadId: "t-steer-repro",
      messageId: "m-steer",
      text: "ordinary steer while codex runs",
      steer: true,
    });
    assert.equal(h.read.queueEntry("m-steer")?.steering, true);

    h.tick(10);
    h.run({ type: "thread.setModel", threadId: "t-steer-repro", model: AGY_MODEL });
    const agyReboundAt = h.tick(10);
    tracker.rebound("antigravity", agyReboundAt);
    // By design, pauseForProviderChange skips in-flight steering entries.
    h.run({ type: "queue.pauseForProviderChange", provider: "antigravity" });
    assert.equal(h.read.queueEntry("m-steer")?.steering, true);
    assert.equal(h.read.queueEntry("m-steer")?.pauseReason, null);

    // Codex explicitly rejects the steer without supplying a pauseReason.
    h.tick(10);
    h.run({ type: "queue.markSteerFailed", threadId: "t-steer-repro", messageId: "m-steer" });
    assert.equal(h.read.queueEntry("m-steer")?.steering, false);
    assert.equal(h.read.queueEntry("m-steer")?.pauseReason, "provider_changed");
    assert.ok(h.read.queueEntry("m-steer")?.pausedAt !== null);

    // Finishing the Codex turn must NOT auto-dispatch m-steer to the rebound antigravity account!
    h.run({
      type: "turn.markCompleted",
      threadId: "t-steer-repro",
      turnId: codexTurn.id,
      status: "completed",
      error: null,
      usage: null,
    });
    assert.equal(h.read.activeTurn("t-steer-repro"), undefined);
    assert.equal(h.read.queueEntry("m-steer")?.pauseReason, "provider_changed");

    // 2b. permission_changed takes priority over fallback provider_changed.
    const tPerm = createBusyThread(h, "t-steer-perm", CODEX_MODEL, "ask");
    h.tick(10);
    h.run({
      type: "thread.sendMessage",
      threadId: "t-steer-perm",
      messageId: "m-perm-steer",
      text: "guarded steer",
      steer: true,
      expectedPermissionMode: "ask",
    });
    h.run({ type: "thread.setModel", threadId: "t-steer-perm", model: AGY_MODEL });
    h.run({ type: "thread.setPermissionMode", threadId: "t-steer-perm", permissionMode: "full" });
    tracker.rebound("antigravity", h.tick(10));
    h.run({ type: "queue.markSteerFailed", threadId: "t-steer-perm", messageId: "m-perm-steer" });
    assert.equal(h.read.queueEntry("m-perm-steer")?.pauseReason, "permission_changed");
    assert.ok(tPerm);

    // 2c. Old sending identity protection (explicit command.pauseReason="provider_changed") is preserved
    // even if fallback target is an unaffected provider.
    const tOldSend = createBusyThread(h, "t-steer-old-send", AGY_MODEL, "ask");
    h.tick(10);
    h.run({
      type: "thread.sendMessage",
      threadId: "t-steer-old-send",
      messageId: "m-old-send",
      text: "steer on agy before switching to codex",
      steer: true,
    });
    h.run({ type: "thread.setModel", threadId: "t-steer-old-send", model: CODEX_MODEL });
    h.run({
      type: "queue.markSteerFailed",
      threadId: "t-steer-old-send",
      messageId: "m-old-send",
      pauseReason: "provider_changed",
    });
    assert.equal(h.read.queueEntry("m-old-send")?.pauseReason, "provider_changed");
    assert.ok(tOldSend);

    // 2d. Guest override pinning unaffected codex is NOT falsely paused when thread.model switches to rebound agy,
    // and an entry created AFTER agy rebound is NOT falsely paused either.
    const tGuest = createBusyThread(h, "t-steer-guest", CODEX_MODEL, "ask");
    h.tick(10);
    h.run({
      type: "thread.sendMessage",
      threadId: "t-steer-guest",
      messageId: "m-guest-codex",
      text: "pinned codex steer",
      steer: true,
      modelOverride: CODEX_MODEL,
    });
    h.run({ type: "thread.setModel", threadId: "t-steer-guest", model: AGY_MODEL });
    const agySwitch2 = h.tick(10);
    tracker.rebound("antigravity", agySwitch2);
    h.run({ type: "queue.markSteerFailed", threadId: "t-steer-guest", messageId: "m-guest-codex" });
    assert.equal(h.read.queueEntry("m-guest-codex")?.pauseReason, null, "pinned codex fallback target is unaffected");
    h.run({
      type: "turn.markCompleted",
      threadId: "t-steer-guest",
      turnId: tGuest.id,
      status: "completed",
      error: null,
      usage: null,
    });
    assert.equal(h.read.turnInput(h.read.activeTurn("t-steer-guest")!.id)?.id, "m-guest-codex");

    // 2e. Targeted questionReply removal & steer_uncertain remain intact even when fallback provider changed.
    const tQ = createBusyThread(h, "t-steer-q", CODEX_MODEL, "ask");
    h.run({
      type: "item.record",
      threadId: "t-steer-q",
      turnId: tQ.id,
      itemId: "asst-q-r2",
      content: { kind: "assistant_message", text: "Pick", questions: [{ title: "Pick", options: ["Yes", "No"] }] },
    });
    h.run({
      type: "thread.replyMessageQuestion",
      threadId: "t-steer-q",
      sourceItemId: "asst-q-r2",
      messageId: "m-q-reply",
      expectedPermissionMode: "ask",
      answers: [{ questionIndex: 0, kind: "option", optionIndex: 0 }],
    });
    h.run({
      type: "thread.sendMessage",
      threadId: "t-steer-q",
      messageId: "m-unc",
      text: "uncertain steer",
      steer: true,
    });
    h.run({ type: "thread.setModel", threadId: "t-steer-q", model: AGY_MODEL });
    tracker.rebound("antigravity", h.tick(10));
    h.run({ type: "queue.markSteerFailed", threadId: "t-steer-q", messageId: "m-q-reply" });
    assert.equal(h.read.queueEntry("m-q-reply"), undefined, "questionReply is removed on steer_rejected, never paused");
    h.run({ type: "queue.markSteerUncertain", threadId: "t-steer-q", messageId: "m-unc" });
    assert.equal(h.read.queueEntry("m-unc")?.pauseReason, "steer_uncertain");
  });
});
