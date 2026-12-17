import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { OrchestrationEvent, QueueEntry, Task, Thread, Turn } from "@suco/protocol";
import { applyEvent, EMPTY_STATE, type OrchestrationState } from "./orchestrationState.ts";
import {
  applySidebarActivityEvent,
  EMPTY_SIDEBAR_ACTIVITY,
  markThreadsViewed,
  type SidebarActivityState,
  syncSidebarActivityBaseline,
  visibleThreadIds,
} from "./sidebarActivity.ts";
import { thread } from "./testFixtures.ts";
import { collapse, createWorkbench, openTab, toggleMaximized, type Workbench } from "./workbench.ts";
import { workbenchLayout } from "./workbenchLayout.ts";

const makeTurn = (id: string, threadId: string, patch: Partial<Turn> = {}): Turn =>
  ({
    id,
    threadId,
    status: "pending",
    model: { provider: "claude", model: "sonnet" },
    taskId: null,
    generation: null,
    guest: null,
    nativeTurnId: null,
    interruptRequestedAt: null,
    error: null,
    usage: null,
    createdAt: 1,
    startedAt: null,
    completedAt: null,
    ...patch,
  }) as Turn;

const makeEvent = <T extends OrchestrationEvent["type"]>(
  sequence: number,
  type: T,
  payload: Extract<OrchestrationEvent, { type: T }>["payload"],
): OrchestrationEvent =>
  ({
    sequence,
    timestamp: sequence * 1000,
    type,
    payload,
  }) as unknown as OrchestrationEvent;

const turnRequested = (sequence: number, turn: Turn): OrchestrationEvent =>
  makeEvent(sequence, "turn.requested", {
    turn,
    message: {
      id: `msg-${turn.id}`,
      threadId: turn.threadId,
      turnId: turn.id,
      ordinal: sequence,
      createdAt: sequence * 1000,
      updatedAt: sequence * 1000,
      kind: "user_message",
      text: "hi",
      resources: [],
      origin: "user",
      taskId: turn.taskId,
      references: [],
    },
  });

const turnCompleted = (
  sequence: number,
  threadId: string,
  turnId: string,
  status: "completed" | "interrupted" | "failed" = "completed",
  error: string | null = null,
): OrchestrationEvent =>
  makeEvent(sequence, "turn.completed", {
    threadId,
    turnId,
    status,
    error,
    usage: null,
    nativeAnchor: null,
    completedAt: sequence * 1000,
  });

function baseState(threads: Thread[], tasks: Task[] = [], queue: QueueEntry[] = []): OrchestrationState {
  const queues = new Map<string, QueueEntry[]>();
  for (const e of queue) {
    const list = queues.get(e.threadId);
    if (list) list.push(e);
    else queues.set(e.threadId, [e]);
  }
  return {
    ...EMPTY_STATE,
    threads: new Map(threads.map((t) => [t.id, t])),
    tasks: new Map(tasks.map((t) => [t.id, t])),
    queues,
  };
}

function step(
  state: OrchestrationState,
  activity: SidebarActivityState,
  event: OrchestrationEvent,
  loaded: boolean,
  viewedThreads: ReadonlySet<string> = new Set(),
) {
  const nextState = applyEvent(state, event);
  const nextActivity = applySidebarActivityEvent(activity, event, nextState, { loaded, viewedThreads });
  return { state: nextState, activity: nextActivity };
}

describe("sidebarActivity", () => {
  test("cold-start replay stays silent through the final replayed event at sequence === head, then marks live completions", () => {
    const t1 = thread("t1");
    const t2 = thread("t2");
    let s = baseState([t1, t2]);
    let act = EMPTY_SIDEBAR_ACTIVITY;

    // Events 1..2 are cold-start replay (head = 2); event 2 flips `loaded` to true right before listeners run.
    ({ state: s, activity: act } = step(s, act, turnRequested(1, makeTurn("turn-1", "t1")), false));
    ({ state: s, activity: act } = step(s, act, turnCompleted(2, "t1", "turn-1", "completed"), true));

    assert.equal(act.bootstrapped, true, "bootstrapped flips true after the final cold-start event");
    assert.equal(act.unreadCompleted.size, 0, "final cold-start event at sequence === head must stay silent");
    assert.equal(act.unreadFailed.size, 0);

    // Event 3..4 are live events after bootstrap: t2 finishes in background -> marked unread.
    ({ state: s, activity: act } = step(s, act, turnRequested(3, makeTurn("turn-2", "t2")), true));
    ({ state: s, activity: act } = step(s, act, turnCompleted(4, "t2", "turn-2", "completed"), true));
    assert.equal(act.unreadCompleted.has("t2"), true);
  });

  test("post-bootstrap brief disconnect incremental replay marks background completions past readSeq", () => {
    const t1 = thread("t1");
    const t2 = thread("t2");
    let s = baseState([t1, t2]);
    // Bootstrap via empty DB or snapshot at sequence 10.
    let act = syncSidebarActivityBaseline(EMPTY_SIDEBAR_ACTIVITY, { ...s, sequence: 10 }, true);
    act = markThreadsViewed(act, ["t1"], 10);

    // Client reconnects and replays incremental events 11..14 while `loaded` is already true:
    // t1 completed at seq 9 (before readSeq 10) -> ignored; t2 completed at seq 12 -> marked unread!
    ({ state: s, activity: act } = step(s, act, turnRequested(11, makeTurn("turn-b", "t2")), true));
    ({ state: s, activity: act } = step(s, act, turnCompleted(12, "t2", "turn-b", "completed"), true));
    ({ state: s, activity: act } = step(s, act, turnCompleted(9, "t1", "turn-old", "completed"), true));

    assert.equal(act.unreadCompleted.has("t2"), true);
    assert.equal(act.unreadCompleted.has("t1"), false);
  });

  test("viewing a thread in mainView or visibleConversation prevents and clears unread completed & failed marks", () => {
    const t1 = thread("t1");
    const t2 = thread("t2");
    let s = baseState([t1, t2]);
    let act = syncSidebarActivityBaseline(EMPTY_SIDEBAR_ACTIVITY, s, true);

    // t1 completes while currently viewed -> stays read.
    ({ state: s, activity: act } = step(s, act, turnRequested(1, makeTurn("turn-1", "t1")), true, new Set(["t1"])));
    ({ state: s, activity: act } = step(s, act, turnCompleted(2, "t1", "turn-1", "completed"), true, new Set(["t1"])));
    assert.equal(act.unreadCompleted.has("t1"), false);

    // t2 fails in background -> marked unreadFailed; viewing t2 clears it.
    ({ state: s, activity: act } = step(s, act, turnRequested(3, makeTurn("turn-2", "t2")), true));
    ({ state: s, activity: act } = step(s, act, turnCompleted(4, "t2", "turn-2", "failed", "boom"), true));
    assert.equal(act.unreadFailed.has("t2"), true);

    act = markThreadsViewed(act, ["t2"], 4);
    assert.equal(act.unreadFailed.has("t2"), false);
  });

  test("excludes interrupted/stopped turns, hidden delegation task turns, and intermediate turns yielding to waiting", () => {
    const parent = thread("parent");
    const hiddenDel = thread("hiddenDel", {
      parentThreadId: "parent",
      rootThreadId: "parent",
      origin: "delegation",
      depth: 1,
    });
    const promotedDel = thread("promotedDel", {
      parentThreadId: "parent",
      rootThreadId: "parent",
      origin: "delegation",
      promotedAt: 5,
      depth: 1,
    });
    const activeTask = {
      id: "task-1",
      requesterThreadId: "parent",
      childThreadId: "hiddenDel",
      status: "running",
      outerTaskId: null,
      outerGeneration: null,
    } as Task;

    let s = baseState([parent, hiddenDel, promotedDel], [activeTask]);
    let act = syncSidebarActivityBaseline(EMPTY_SIDEBAR_ACTIVITY, s, true);

    // 1. Parent finishes an intermediate turn right after dispatching `task-1` (now waiting) -> NOT unread completed.
    ({ state: s, activity: act } = step(s, act, turnRequested(1, makeTurn("p-yield", "parent")), true));
    ({ state: s, activity: act } = step(s, act, turnCompleted(2, "parent", "p-yield", "completed"), true));
    assert.equal(act.unreadCompleted.has("parent"), false);

    // 2. Hidden delegation finishes its task turn -> NOT unread completed (not listed in sidebar).
    ({ state: s, activity: act } = step(
      s,
      act,
      turnRequested(3, makeTurn("d-turn", "hiddenDel", { taskId: "task-1" })),
      true,
    ));
    ({ state: s, activity: act } = step(s, act, turnCompleted(4, "hiddenDel", "d-turn", "completed"), true));
    assert.equal(act.unreadCompleted.has("hiddenDel"), false);

    // 3. Promoted delegation finishes its task turn -> listed in sidebar, so it CAN mark unread completed.
    ({ state: s, activity: act } = step(
      s,
      act,
      turnRequested(5, makeTurn("pd-turn", "promotedDel", { taskId: "task-2" })),
      true,
    ));
    ({ state: s, activity: act } = step(s, act, turnCompleted(6, "promotedDel", "pd-turn", "completed"), true));
    assert.equal(act.unreadCompleted.has("promotedDel"), true);

    // 4. Interrupted or user-stopped turn -> NOT unread completed.
    const tStop = thread("tStop");
    s = { ...s, threads: new Map([...s.threads, ["tStop", tStop]]) };
    ({ state: s, activity: act } = step(s, act, turnRequested(7, makeTurn("stop-1", "tStop")), true));
    ({ state: s, activity: act } = step(
      s,
      act,
      makeEvent(8, "turn.interruptRequested", { threadId: "tStop", turnId: "stop-1", requestedAt: 8000 }),
      true,
    ));
    ({ state: s, activity: act } = step(s, act, turnCompleted(9, "tStop", "stop-1", "completed"), true));
    assert.equal(act.unreadCompleted.has("tStop"), false);

    ({ state: s, activity: act } = step(s, act, turnRequested(10, makeTurn("int-1", "tStop")), true));
    ({ state: s, activity: act } = step(s, act, turnCompleted(11, "tStop", "int-1", "interrupted"), true));
    assert.equal(act.unreadCompleted.has("tStop"), false);

    // 5. Non-paused system queue entry waiting on parent also suppresses intermediate completion.
    const tQueued = thread("tQueued");
    const sysEntry = { id: "q1", threadId: "tQueued", origin: "system", pausedAt: null } as QueueEntry;
    s = baseState([tQueued], [], [sysEntry]);
    ({ state: s, activity: act } = step(s, act, turnRequested(12, makeTurn("q-turn", "tQueued")), true));
    ({ state: s, activity: act } = step(s, act, turnCompleted(13, "tQueued", "q-turn", "completed"), true));
    assert.equal(act.unreadCompleted.has("tQueued"), false);
  });

  test("starting a new turn clears previous unread completed or failed state on that thread", () => {
    const t1 = thread("t1");
    let s = baseState([t1]);
    let act = syncSidebarActivityBaseline(EMPTY_SIDEBAR_ACTIVITY, s, true);
    ({ state: s, activity: act } = step(s, act, turnRequested(1, makeTurn("t-1", "t1")), true));
    ({ state: s, activity: act } = step(s, act, turnCompleted(2, "t1", "t-1", "completed"), true));
    assert.equal(act.unreadCompleted.has("t1"), true);

    ({ state: s, activity: act } = step(s, act, turnRequested(3, makeTurn("t-2", "t1")), true));
    assert.equal(act.unreadCompleted.has("t1"), false);
  });

  test("restoring into a narrow drawer keeps main unread until collapse", () => {
    const main = { kind: "thread" as const, threadId: "main" };
    const visible = (s: Workbench) =>
      visibleThreadIds({
        windowOpen: true,
        mainView: main,
        visibleConversation: null,
        mainCovered: workbenchLayout(s, 900, 260, true).coversMain,
      });
    const full = toggleMaximized(openTab(createWorkbench("main"), { kind: "changes", sourceThreadId: "main" }));
    const initial = baseState([thread("main")]);
    const started = step(
      initial,
      syncSidebarActivityBaseline(EMPTY_SIDEBAR_ACTIVITY, initial, true),
      turnRequested(1, makeTurn("t", "main")),
      true,
      visible(full),
    );
    const done = step(started.state, started.activity, turnCompleted(2, "main", "t"), true, visible(full));
    assert.ok(done.activity.unreadCompleted.has("main"));
    const drawer = toggleMaximized(full);
    const unread = markThreadsViewed(done.activity, visible(drawer), done.state.sequence);
    assert.ok(unread.unreadCompleted.has("main"));
    assert.equal(
      markThreadsViewed(unread, visible(collapse(drawer)), done.state.sequence).unreadCompleted.has("main"),
      false,
    );
  });

  test("R1-4: visibleThreadIds excludes main thread when side panel is maximized and excludes all threads when window is closed", () => {
    const main = { kind: "thread" as const, threadId: "main-1" };
    const side = { threadId: "del-1" };

    // Normal open window with docked side panel -> both visible.
    assert.deepEqual(
      [
        ...visibleThreadIds({ windowOpen: true, mainView: main, visibleConversation: side, mainCovered: false }),
      ].toSorted(),
      ["del-1", "main-1"],
    );

    // Maximized side panel hides main view -> only side thread is visible, so main completion marks unread!
    // A maximized changes tab has no conversation to mark, and still covers main.
    const hidden = visibleThreadIds({
      windowOpen: true,
      mainView: main,
      visibleConversation: null,
      mainCovered: true,
    });
    assert.equal(hidden.size, 0);
    assert.deepEqual(
      [...visibleThreadIds({ windowOpen: true, mainView: main, visibleConversation: null, mainCovered: false })],
      [main.threadId],
    );
    const maxVisible = visibleThreadIds({
      windowOpen: true,
      mainView: main,
      visibleConversation: side,
      mainCovered: true,
    });
    assert.deepEqual([...maxVisible], ["del-1"]);

    // Window closed (stayInMenuBar) -> nothing is visible, so both main and side completions mark unread!
    const closedVisible = visibleThreadIds({
      windowOpen: false,
      mainView: main,
      visibleConversation: side,
      mainCovered: false,
    });
    assert.deepEqual([...closedVisible], []);

    // End-to-end check: main finishes while side is maximized -> unreadCompleted set; un-maximizing clears it.
    let s = baseState([thread("main-1"), thread("del-1")]);
    let act = syncSidebarActivityBaseline(EMPTY_SIDEBAR_ACTIVITY, s, true);
    ({ state: s, activity: act } = step(s, act, turnRequested(1, makeTurn("m-1", "main-1")), true, maxVisible));
    ({ state: s, activity: act } = step(s, act, turnCompleted(2, "main-1", "m-1", "completed"), true, maxVisible));
    assert.equal(act.unreadCompleted.has("main-1"), true);

    const restored = visibleThreadIds({
      windowOpen: true,
      mainView: main,
      visibleConversation: side,
      mainCovered: false,
    });
    act = markThreadsViewed(act, restored, s.sequence);
    assert.equal(act.unreadCompleted.has("main-1"), false);
  });
});

test("advancing only a read cursor preserves sidebar unread dependencies", () => {
  const initial = { ...EMPTY_SIDEBAR_ACTIVITY, unreadCompleted: new Set(["other"]) };
  const viewed = markThreadsViewed(initial, ["a"], 12);
  assert.equal(viewed.readSeq.get("a"), 12);
  assert.equal(viewed.unreadCompleted, initial.unreadCompleted);
  assert.equal(viewed.unreadFailed, initial.unreadFailed);
  const cleared = markThreadsViewed(viewed, ["other"], 12);
  assert.notEqual(cleared.unreadCompleted, initial.unreadCompleted);
  assert.equal(cleared.unreadCompleted.size, 0);
});
