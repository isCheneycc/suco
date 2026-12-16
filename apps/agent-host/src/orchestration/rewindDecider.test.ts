import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { Command, NativeCut } from "@suco/protocol";
import { FORK_TITLE_SUFFIX, FORK_TITLE_SUFFIX_EN } from "@suco/shared";
import { openDatabase, transaction } from "../storage/db.ts";
import { THREAD_DEFAULTS } from "../testing/fixtures.ts";
import { Orchestrator } from "./orchestrator.ts";
import { forkedId, project } from "./projector.ts";
import { ReadModel } from "./readModel.ts";
import { conversationPlans, rollbackScope } from "./rewindDecider.ts";
import { CommandRejected } from "./types.ts";

function setup() {
  const db = openDatabase(":memory:");
  let ids = 0;
  let clock = 1000;
  const orchestrator = new Orchestrator(db, { newId: () => `id${++ids}`, now: () => ++clock });
  let n = 0;
  const run = (command: Command) => orchestrator.dispatch({ commandId: `c${++n}`, command });
  const read = orchestrator.readModel;
  run({ type: "thread.create", threadId: "t1", projectId: null, title: "", ...THREAD_DEFAULTS });
  run({ type: "thread.bindNative", threadId: "t1", provider: "claude", nativeThreadId: "conv-A" });
  /** A whole turn of `threadId`: the message, its start in `conversation`, a reply, its end with an anchor. */
  const turn = (messageId: string, threadId = "t1", conversation = "conv-A") => {
    run({ type: "thread.sendMessage", threadId, messageId, text: messageId });
    const active = read.activeTurn(threadId)!;
    run({ type: "turn.markStarted", threadId, turnId: active.id, nativeTurnId: `n-${messageId}`, conversation });
    run({
      type: "item.record",
      threadId,
      turnId: active.id,
      itemId: `${messageId}:reply`,
      content: { kind: "assistant_message", text: `re ${messageId}` },
    });
    run({
      type: "turn.markCompleted",
      threadId,
      turnId: active.id,
      status: "completed",
      error: null,
      usage: null,
      nativeAnchor: `a-${messageId}`,
    });
    return read.turn(active.id)!;
  };
  const texts = (threadId = "t1") =>
    read.history(threadId, null, 100).items.map((i) => `${i.ordinal}:${"text" in i ? i.text : i.kind}`);
  return { db, orchestrator, run, read, turn, texts };
}

const rejected = (code: string) => (error: unknown) => error instanceof CommandRejected && error.code === code;

describe("rollback (PRD §7.2 D)", () => {
  test("the turns from the one rolled back to go with their messages; the conversation that saw them is cut", () => {
    const h = setup();
    const first = h.turn("m1");
    const second = h.turn("m2");
    h.turn("m3");
    assert.deepEqual(rollbackScope(h.read, "t1", second.id).turns.length, 2);
    const plans = conversationPlans(h.read, "t1", first.ordinal);
    assert.deepEqual(
      plans.map((p) => ({ conversation: p.conversation, kept: p.kept.map((k) => k.anchor), later: p.later })),
      [{ conversation: "conv-A", kept: ["a-m1"], later: true }],
    );
    const cut: NativeCut = {
      provider: "claude",
      guestModel: null,
      from: "conv-A",
      to: "conv-B",
      anchors: [{ turnId: first.id, anchor: "a-m1'" }],
    };
    h.run({ type: "thread.rollBack", threadId: "t1", fromTurnId: second.id, scope: null, conversations: [cut] });
    assert.deepEqual(h.texts(), ["1:m1", "2:re m1"]);
    assert.deepEqual(
      h.read.turnsFrom("t1").map((t) => t.id),
      [first.id],
    );
    assert.equal(h.read.nativeThreadId("t1", "claude"), "conv-B");
    assert.deepEqual(
      h.read.conversationTurns("t1", "conv-B").map((t) => [t.turn.id, t.anchor]),
      [[first.id, "a-m1'"]],
      "the kept turn counts as seen by the copy, at the copy's anchor",
    );
    // The next message never takes a place of what went (a reference to one finds nothing): turn 4, position 7.
    h.run({ type: "thread.sendMessage", threadId: "t1", messageId: "m4", text: "m4" });
    assert.equal(h.read.activeTurn("t1")?.ordinal, 4);
    assert.deepEqual(h.texts(), ["1:m1", "2:re m1", "7:m4"]);
  });

  test("a conversation let go is unbound; one the cut does not name stays as it was", () => {
    const h = setup();
    h.run({ type: "thread.bindNative", threadId: "t1", provider: "codex", nativeThreadId: "codex-X" });
    h.turn("m1");
    const second = h.turn("m2");
    h.run({
      type: "thread.rollBack",
      threadId: "t1",
      fromTurnId: second.id,
      scope: null,
      conversations: [{ provider: "claude", guestModel: null, from: "conv-A", to: null, anchors: [] }],
    });
    assert.equal(h.read.nativeThreadId("t1", "claude"), undefined);
    assert.equal(h.read.nativeThreadId("t1", "codex"), "codex-X");
  });

  test("refused while not idle, for a task's turn, and for a delegation that still runs", () => {
    const h = setup();
    const first = h.turn("m1");
    h.run({ type: "thread.sendMessage", threadId: "t1", messageId: "m2", text: "m2" });
    const running = h.read.activeTurn("t1")!;
    assert.throws(() => rollbackScope(h.read, "t1", first.id), rejected("thread_busy"));
    // The agent delegates while its turn runs; the turn ends, the child still works.
    h.run({
      type: "turn.markStarted",
      threadId: "t1",
      turnId: running.id,
      nativeTurnId: "n-m2",
      conversation: "conv-A",
    });
    h.run({
      type: "task.delegate",
      taskId: "task1",
      threadId: "t1",
      childThreadId: "child",
      title: "look",
      task: "look into it",
      summary: null,
      contextMode: "task_only",
      target: THREAD_DEFAULTS.model,
      permissionMode: "ask",
      projectId: null,
      needsApproval: false,
    });
    h.run({
      type: "turn.markCompleted",
      threadId: "t1",
      turnId: running.id,
      status: "completed",
      error: null,
      usage: null,
    });
    assert.throws(() => rollbackScope(h.read, "t1", running.id), rejected("tasks_running"));
    // The child's task turn cannot be rolled back: the task depends on it.
    const childTurn = h.read.activeTurn("child")!;
    assert.equal(childTurn.taskId, "task1");
    h.run({ type: "turn.markStarted", threadId: "child", turnId: childTurn.id, nativeTurnId: "c1", conversation: "c" });
    h.run({
      type: "turn.markCompleted",
      threadId: "child",
      turnId: childTurn.id,
      status: "completed",
      error: null,
      usage: null,
    });
    assert.throws(() => rollbackScope(h.read, "child", childTurn.id), rejected("turn_locked"));
    // The wake-up is queued (or running) in the requester: busy until it is done.
    assert.throws(() => rollbackScope(h.read, "t1", running.id), rejected("thread_busy"));
  });

  test("a finished delegation goes from the conversation; its child stays, brought into the sidebar", () => {
    const h = setup();
    h.turn("m1");
    h.run({ type: "thread.sendMessage", threadId: "t1", messageId: "m2", text: "m2" });
    const delegating = h.read.activeTurn("t1")!;
    h.run({
      type: "turn.markStarted",
      threadId: "t1",
      turnId: delegating.id,
      nativeTurnId: "n2",
      conversation: "conv-A",
    });
    h.run({
      type: "task.delegate",
      taskId: "task1",
      threadId: "t1",
      childThreadId: "child",
      title: "look",
      task: "look into it",
      summary: null,
      contextMode: "task_only",
      target: THREAD_DEFAULTS.model,
      permissionMode: "ask",
      projectId: null,
      needsApproval: false,
    });
    h.run({ type: "task.cancel", taskId: "task1", generation: 1 });
    h.run({
      type: "turn.markCompleted",
      threadId: "t1",
      turnId: delegating.id,
      status: "completed",
      error: null,
      usage: null,
    });
    assert.equal(h.read.activeTurn("t1"), undefined);
    assert.equal(h.read.tasksRequestedBy("t1").length, 1);
    h.run({ type: "thread.rollBack", threadId: "t1", fromTurnId: delegating.id, scope: null, conversations: [] });
    assert.deepEqual(h.read.tasksRequestedBy("t1"), []);
    const child = h.read.thread("child")!;
    assert.ok(child.promotedAt !== null, "still at hand, in the sidebar");
    assert.equal(child.origin, "delegation");
    assert.equal(h.read.lastTaskNumber("t1"), 1, "its number stays used");

    // A replay from a log of before task numbers: the task, deleted since, comes back as number 0 (`upcast`). The
    // rollback keeps the number it took all the same, so the next delegation does not take #1 again.
    const fresh = openDatabase(":memory:");
    transaction(fresh, () => {
      for (const event of h.orchestrator.events.readAfter(0, 1000)) {
        project(
          fresh,
          event.type === "task.created" ? { ...event, payload: { task: { ...event.payload.task, number: 0 } } } : event,
        );
      }
    });
    assert.equal(new ReadModel(fresh).lastTaskNumber("t1"), 1);
  });

  test("rolling back to the first turn after /clear makes the clear pending again", () => {
    const h = setup();
    h.turn("m1");
    h.run({ type: "thread.clearContext", threadId: "t1" });
    const fresh = h.turn("m2", "t1", "conv-C");
    assert.equal(fresh.freshContext, true);
    assert.equal(h.read.thread("t1")?.contextClearPending, false);
    h.run({ type: "thread.rollBack", threadId: "t1", fromTurnId: fresh.id, scope: null, conversations: [] });
    assert.equal(h.read.thread("t1")?.contextClearPending, true);
    h.run({ type: "thread.sendMessage", threadId: "t1", messageId: "m3", text: "m3" });
    assert.equal(h.read.activeTurn("t1")?.freshContext, true, "the next turn starts anew, after the divider");
  });

  test("a child's parent summary not taken yet stops before what went", () => {
    const h = setup();
    h.turn("m1");
    const second = h.turn("m2");
    h.run({
      type: "thread.create",
      threadId: "kid",
      projectId: null,
      title: "",
      ...THREAD_DEFAULTS,
      parentThreadId: "t1",
      contextMode: "with_summary",
    });
    assert.equal(h.read.thread("kid")?.parentSummaryThrough, 4);
    h.run({ type: "thread.rollBack", threadId: "t1", fromTurnId: second.id, scope: null, conversations: [] });
    assert.deepEqual([h.read.thread("kid")?.parentSummaryAfter, h.read.thread("kid")?.parentSummaryThrough], [0, 2]);
  });
});

describe("fork (PRD §7.2 E)", () => {
  test("a child conversation with a copy of the record through the turn; the source stays as it was", () => {
    const h = setup();
    h.run({ type: "thread.rename", threadId: "t1", title: "支付改版" });
    const first = h.turn("m1");
    const second = h.turn("m2");
    h.turn("m3");
    h.run({
      type: "thread.fork",
      threadId: "f1",
      sourceThreadId: "t1",
      throughTurnId: second.id,
      title: "",
      asChild: true,
      conversations: [
        {
          provider: "claude",
          guestModel: null,
          from: "conv-A",
          to: "conv-F",
          anchors: [
            { turnId: first.id, anchor: "a-m1'" },
            { turnId: second.id, anchor: "a-m2'" },
          ],
        },
      ],
    });
    const fork = h.read.thread("f1")!;
    assert.equal(fork.title, `支付改版${FORK_TITLE_SUFFIX}`);
    assert.deepEqual([fork.parentThreadId, fork.rootThreadId, fork.depth, fork.origin], ["t1", "t1", 0, "user"]);
    assert.deepEqual(h.texts("f1"), ["1:m1", "2:re m1", "3:m2", "4:re m2"]);
    const copied = h.read.turnsFrom("f1");
    assert.deepEqual(
      copied.map((t) => t.id),
      [forkedId("f1", first.id), forkedId("f1", second.id)],
    );
    assert.deepEqual(
      copied.map((t) => [t.nativeTurnId, t.taskId]),
      [
        ["n-m1", null],
        ["n-m2", null],
      ],
    );
    assert.equal(h.read.nativeThreadId("f1", "claude"), "conv-F");
    assert.deepEqual(
      h.read.conversationTurns("f1", "conv-F").map((t) => t.anchor),
      ["a-m1'", "a-m2'"],
    );
    // The source: its three turns, in its own conversation.
    assert.equal(h.read.turnsFrom("t1").length, 3);
    assert.equal(h.read.nativeThreadId("t1", "claude"), "conv-A");
    // The fork's own next message goes after the copy.
    h.run({ type: "thread.sendMessage", threadId: "f1", messageId: "f-m", text: "go on" });
    assert.equal(h.read.activeTurn("f1")?.ordinal, 3);
  });

  test("not from a running turn, nor a conversation with none finished; a top-level fork stands on its own", () => {
    const h = setup();
    // The source is in a sidebar group: a fork starts in none (the user moves it if they want).
    h.run({ type: "group.create", groupId: "g", name: "g" });
    h.run({ type: "thread.setGroup", threadId: "t1", groupId: "g" });
    h.run({ type: "thread.sendMessage", threadId: "t1", messageId: "m1", text: "m1" });
    const running = h.read.activeTurn("t1")!;
    const fork = (throughTurnId: string, asChild = false) =>
      h.run({
        type: "thread.fork",
        threadId: "f1",
        sourceThreadId: "t1",
        throughTurnId,
        title: "own",
        asChild,
        conversations: [],
      });
    assert.throws(() => fork(running.id), rejected("turn_not_finished"));
    h.run({
      type: "turn.markCompleted",
      threadId: "t1",
      turnId: running.id,
      status: "failed",
      error: "x",
      usage: null,
    });
    fork(running.id);
    const f = h.read.thread("f1")!;
    assert.deepEqual([f.title, f.parentThreadId, f.rootThreadId, f.depth, f.groupId], ["own", null, "f1", 0, null]);
    assert.equal(h.read.thread("t1")!.groupId, "g");
    assert.equal(h.read.nativeThreadId("f1", "claude"), undefined, "nothing copied: it starts anew");
  });

  test("replaying the log rebuilds the same projections, copies and cuts included", () => {
    const h = setup();
    const first = h.turn("m1");
    const second = h.turn("m2");
    h.run({
      type: "thread.fork",
      threadId: "f1",
      sourceThreadId: "t1",
      throughTurnId: first.id,
      title: "",
      asChild: false,
      conversations: [
        {
          provider: "claude",
          guestModel: null,
          from: "conv-A",
          to: "conv-F",
          anchors: [{ turnId: first.id, anchor: "x" }],
        },
      ],
    });
    h.run({
      type: "thread.rollBack",
      threadId: "t1",
      fromTurnId: second.id,
      scope: null,
      conversations: [{ provider: "claude", guestModel: null, from: "conv-A", to: "conv-B", anchors: [] }],
    });
    const fresh = openDatabase(":memory:");
    transaction(fresh, () => {
      for (const event of h.orchestrator.events.readAfter(0, 1000)) project(fresh, event);
    });
    const rebuilt = new ReadModel(fresh);
    for (const id of ["t1", "f1"]) {
      const { sequence: _a, ...was } = h.read.history(id, null, 100);
      const { sequence: _b, ...now } = rebuilt.history(id, null, 100);
      assert.deepEqual(now, was);
      assert.deepEqual(rebuilt.conversations(id), h.read.conversations(id));
      assert.deepEqual(
        rebuilt.conversationTurns(id, rebuilt.nativeThreadId(id, "claude")!),
        h.read.conversationTurns(id, h.read.nativeThreadId(id, "claude")!),
      );
    }
    assert.deepEqual(rebuilt.threads(), h.read.threads());
  });

  test("fork generates default title suffix by creation locale while preserving manual and historical titles", () => {
    const h = setup();
    h.run({ type: "thread.rename", threadId: "t1", title: "Release checklist" });
    const first = h.turn("m1");

    // English fork generates " (Fork)" without modifying the source thread's historical title.
    h.run({
      type: "thread.fork",
      threadId: "f-en",
      sourceThreadId: "t1",
      throughTurnId: first.id,
      title: "",
      locale: "en",
      asChild: false,
      conversations: [],
    });
    assert.equal(h.read.thread("f-en")?.title, `Release checklist${FORK_TITLE_SUFFIX_EN}`);
    assert.equal(h.read.thread("t1")?.title, "Release checklist");

    // Manual custom title stays verbatim even when locale is "en".
    h.run({
      type: "thread.fork",
      threadId: "f-manual",
      sourceThreadId: "t1",
      throughTurnId: first.id,
      title: "手工标题（分叉）",
      locale: "en",
      asChild: false,
      conversations: [],
    });
    assert.equal(h.read.thread("f-manual")?.title, "手工标题（分叉）");

    // Forking an existing English fork in zh-CN replaces trailing suffix instead of stacking.
    const enForkTurn = h.read.turnsFrom("f-en")[0]!;
    h.run({
      type: "thread.fork",
      threadId: "f-zh",
      sourceThreadId: "f-en",
      throughTurnId: enForkTurn.id,
      title: "",
      locale: "zh-CN",
      asChild: false,
      conversations: [],
    });
    assert.equal(h.read.thread("f-zh")?.title, `Release checklist${FORK_TITLE_SUFFIX}`);
    assert.equal(h.read.thread("f-en")?.title, `Release checklist${FORK_TITLE_SUFFIX_EN}`);

    // Omitted locale stays backward-compatible with Chinese suffix.
    h.run({
      type: "thread.fork",
      threadId: "f-default",
      sourceThreadId: "t1",
      throughTurnId: first.id,
      title: "",
      asChild: false,
      conversations: [],
    });
    assert.equal(h.read.thread("f-default")?.title, `Release checklist${FORK_TITLE_SUFFIX}`);
  });
});
