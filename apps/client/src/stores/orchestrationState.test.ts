import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  DEFAULT_SETTINGS,
  type FailedAssetBinding,
  type InlineAssetBinding,
  type Item,
  type OrchestrationEvent,
  type QueueEntry,
  type RuntimeRequestRecord,
  type Turn,
} from "@suco/protocol";
import type { Task } from "@suco/protocol";
import {
  threadWorkspacePath,
  applyEvent,
  applyEventWithChange,
  EMPTY_STATE,
  fromSnapshot,
  type OrchestrationState,
} from "./orchestrationState.ts";
import { thread, workspace } from "./testFixtures.ts";
import { collectSubmittedUiActionsFromQueue, uiSubmittedActionKey } from "./uiActions.ts";

const MODEL = { provider: "claude", model: "m", effort: null, speed: null, ultracode: false } as const;

const turn = (id: string, threadId: string, patch: Partial<Turn> = {}): Turn => ({
  id,
  threadId,
  ordinal: 1,
  status: "pending",
  workspaceId: "w",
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
  startedAt: null,
  completedAt: null,
  ...patch,
});

const entry = (id: string, threadId: string, position: number): QueueEntry => ({
  id,
  threadId,
  text: id,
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
  createdAt: 1,
});

const message = (id: string, threadId: string, turnId: string): Item => ({
  id,
  threadId,
  turnId,
  ordinal: 1,
  createdAt: 1,
  updatedAt: 1,
  kind: "user_message",
  text: id,
  resources: [],
  origin: "user",
  taskId: null,
  references: [],
});

/** A user message item from `origin`, written at `at`. */
const from = (origin: "user" | "agent" | "system", id: string, at: number): Item => ({
  ...(message(id, "c", "t") as Extract<Item, { kind: "user_message" }>),
  origin,
  createdAt: at,
});

const request = (id: string, threadId: string, ordinal: number): RuntimeRequestRecord => ({
  runtimeInstanceId: null,
  pendingVersion: 1,
  id,
  threadId,
  turnId: null,
  ordinal,
  request: { kind: "plan_approval", plan: "p" },
  status: "pending",
  answer: null,
  createdAt: 1,
  closedAt: null,
});

type Draft = OrchestrationEvent extends infer E
  ? E extends { type: infer T; payload: infer P }
    ? { type: T; payload: P }
    : never
  : never;

/** Applies drafts as consecutive events. */
function apply(state: OrchestrationState, ...drafts: Draft[]): OrchestrationState {
  return drafts.reduce(
    (s, draft) =>
      applyEvent(s, {
        ...draft,
        sequence: s.sequence + 1,
        eventId: `e${s.sequence + 1}`,
        occurredAt: 1,
        commandId: null,
      } as OrchestrationEvent),
    state,
  );
}

describe("orchestration state", () => {
  test("a snapshot groups queues and requests by thread, in order", () => {
    const state = fromSnapshot({
      sequence: 7,
      settings: DEFAULT_SETTINGS,
      fileConflicts: [],
      composerStashes: [],
      workspaces: [],
      projects: [],
      groups: [],
      threads: [thread("a"), thread("b")],
      activeTurns: [turn("t1", "a")],
      queue: [entry("q2", "a", 2), entry("q1", "a", 1), entry("q3", "b", 1)],
      pendingRequests: [request("r2", "a", 5), request("r1", "a", 3)],
      tasks: [],
    });
    assert.equal(state.sequence, 7);
    assert.deepEqual(
      state.queues.get("a")!.map((e) => e.id),
      ["q1", "q2"],
    );
    assert.deepEqual(
      state.pendingRequests.get("a")!.map((r) => r.id),
      ["r1", "r2"],
    );
    assert.equal(state.activeTurns.get("a")!.id, "t1");
  });

  test("a turn's life: requested takes its message off the queue, started runs it, completed clears it", () => {
    let s = apply(
      EMPTY_STATE,
      { type: "thread.created", payload: { thread: thread("a") } },
      { type: "queue.added", payload: { entry: entry("m1", "a", 1) } },
      { type: "queue.added", payload: { entry: entry("m2", "a", 2) } },
      { type: "turn.requested", payload: { turn: turn("t1", "a"), message: message("m1", "a", "t1") } },
    );
    assert.deepEqual(
      s.queues.get("a")!.map((e) => e.id),
      ["m2"],
    );
    s = apply(s, {
      type: "turn.started",
      payload: {
        threadId: "a",
        turnId: "t1",
        nativeTurnId: "n",
        startedAt: 2,
        conversation: null,
        appliedEffort: "high",
        effortSource: "override_provider",
      },
    });
    assert.equal(s.activeTurns.get("a")!.status, "running");
    assert.equal(s.activeTurns.get("a")!.appliedEffort, "high");
    assert.equal(s.activeTurns.get("a")!.effortSource, "override_provider");
    // A late event for another turn leaves the active one alone.
    s = apply(s, {
      type: "turn.completed",
      payload: {
        threadId: "a",
        turnId: "old",
        status: "completed",
        error: null,
        usage: null,
        completedAt: 3,
        nativeAnchor: null,
      },
    });
    assert.equal(s.activeTurns.get("a")!.id, "t1");
    s = apply(s, {
      type: "turn.completed",
      payload: {
        threadId: "a",
        turnId: "t1",
        status: "completed",
        error: null,
        usage: null,
        completedAt: 3,
        nativeAnchor: null,
      },
    });
    assert.equal(s.activeTurns.has("a"), false);
    assert.equal(s.sequence, 7);
  });

  test("queue edits, steering, pause and resume", () => {
    let s = apply(
      EMPTY_STATE,
      { type: "queue.added", payload: { entry: entry("m1", "a", 1) } },
      { type: "queue.added", payload: { entry: entry("m2", "a", 2) } },
      { type: "queue.edited", payload: { threadId: "a", entryId: "m2", text: "new" } },
      { type: "queue.paused", payload: { threadId: "a", entryIds: ["m1", "m2"], pausedAt: 5, reason: "stopped" } },
      { type: "queue.steerRequested", payload: { threadId: "a", entryId: "m2" } },
    );
    const [m1, m2] = s.queues.get("a")!;
    assert.deepEqual([m1!.pauseReason, m2!.steering, m2!.pausedAt, m2!.text], ["stopped", true, null, "new"]);
    s = apply(
      s,
      { type: "queue.steerFailed", payload: { threadId: "a", entryId: "m2", position: 0 } },
      { type: "queue.resumed", payload: { threadId: "a", entryIds: ["m1"] } },
    );
    assert.deepEqual(
      s.queues.get("a")!.map((e) => [e.id, e.steering, e.pausedAt]),
      [
        ["m2", false, null],
        ["m1", false, null],
      ],
    );
    s = apply(
      s,
      { type: "queue.removed", payload: { threadId: "a", entryId: "m1" } },
      { type: "turn.steered", payload: { threadId: "a", turnId: "t", message: message("m2", "a", "t") } },
    );
    assert.equal(s.queues.has("a"), false, "an emptied queue is dropped");
  });

  test("requests leave the pending list once answered or closed", () => {
    const s = apply(
      EMPTY_STATE,
      { type: "request.opened", payload: { request: request("r1", "a", 1) } },
      { type: "request.opened", payload: { request: request("r2", "a", 2) } },
      {
        type: "request.answered",
        payload: { threadId: "a", requestId: "r1", answer: { kind: "deny", message: null }, answeredAt: 2 },
      },
    );
    assert.deepEqual(
      s.pendingRequests.get("a")!.map((r) => r.id),
      ["r2"],
    );
    const closed = apply(s, {
      type: "request.closed",
      payload: { threadId: "a", requestId: "r2", status: "expired", closedAt: 3 },
    });
    assert.equal(closed.pendingRequests.has("a"), false);
  });

  test("bringing a delegation into the sidebar changes only promotedAt; a /clear drops a summary not yet sent", () => {
    const child = thread("c", { origin: "delegation", parentThreadId: "a", updatedAt: 5 });
    const kid = thread("k", { parentThreadId: "a", parentSummaryAfter: 0, parentSummaryThrough: 4 });
    let s = apply(
      EMPTY_STATE,
      { type: "thread.created", payload: { thread: child } },
      { type: "thread.created", payload: { thread: kid } },
      { type: "thread.promotedSet", payload: { threadId: "c", promotedAt: 9 } },
    );
    assert.deepEqual(s.threads.get("c"), { ...child, promotedAt: 9 });
    s = apply(
      s,
      { type: "thread.promotedSet", payload: { threadId: "c", promotedAt: null } },
      { type: "thread.contextCleared", payload: { threadId: "k", clearedAt: 10 } },
    );
    assert.deepEqual(s.threads.get("c"), child);
    const cleared = s.threads.get("k")!;
    assert.deepEqual([cleared.parentSummaryAfter, cleared.parentSummaryThrough], [null, null]);
  });

  test("thread changes and deletion drop everything the thread had", () => {
    let s = apply(
      EMPTY_STATE,
      { type: "project.created", payload: { project: { id: "p", name: "P", defaultWorkspaceId: "w", createdAt: 1 } } },
      { type: "thread.created", payload: { thread: thread("a", { projectId: "p" }) } },
      { type: "thread.renamed", payload: { threadId: "a", title: "x", updatedAt: 2 } },
      { type: "thread.pinSet", payload: { threadId: "a", pinnedAt: 3, updatedAt: 3 } },
      { type: "thread.archived", payload: { threadId: "a", archivedAt: 4, archivedWith: "root" } },
      { type: "queue.added", payload: { entry: entry("m1", "a", 1) } },
      { type: "request.opened", payload: { request: request("r1", "a", 1) } },
    );
    assert.deepEqual(
      [
        s.threads.get("a")!.title,
        s.threads.get("a")!.pinnedAt,
        s.threads.get("a")!.archivedAt,
        s.threads.get("a")!.archivedWith,
      ],
      ["x", 3, 4, "root"],
    );
    s = apply(
      s,
      { type: "thread.deleted", payload: { threadId: "a" } },
      { type: "project.deleted", payload: { projectId: "p" } },
    );
    assert.deepEqual([s.threads.size, s.queues.size, s.pendingRequests.size, s.projects.size], [0, 0, 0, 0]);
  });

  test("a message the user wrote marks the thread as chatted in, once; a task's or a wake-up's does not", () => {
    let s = apply(
      EMPTY_STATE,
      { type: "thread.created", payload: { thread: thread("c", { origin: "delegation", parentThreadId: "p" }) } },
      {
        type: "turn.requested",
        payload: { turn: turn("t1", "c", { requestedBy: "agent" }), message: from("agent", "m1", 2) },
      },
      { type: "turn.steered", payload: { threadId: "c", turnId: "t1", message: from("system", "m2", 3) } },
    );
    assert.equal(s.threads.get("c")!.userMessagedAt, null);
    s = apply(s, { type: "turn.steered", payload: { threadId: "c", turnId: "t1", message: from("user", "m3", 4) } });
    assert.equal(s.threads.get("c")!.userMessagedAt, 4);
    s = apply(s, { type: "turn.requested", payload: { turn: turn("t2", "c"), message: from("user", "m4", 9) } });
    assert.equal(s.threads.get("c")!.userMessagedAt, 4, "the first time stays");
  });

  test("groups: made, renamed, joined and left; deleting one keeps its conversations, archived ones too", () => {
    const group = { id: "g", name: "支付改版", createdAt: 1, updatedAt: 1 };
    let s = fromSnapshot({
      sequence: 0,
      settings: DEFAULT_SETTINGS,
      fileConflicts: [],
      composerStashes: [],
      workspaces: [],
      projects: [],
      groups: [group],
      threads: [thread("a", { groupId: "g" }), thread("b", { groupId: "g", archivedAt: 3 }), thread("c")],
      activeTurns: [],
      queue: [],
      pendingRequests: [],
      tasks: [],
    });
    assert.deepEqual(s.groups.get("g"), group);
    s = apply(
      s,
      { type: "group.created", payload: { group: { id: "h", name: "调研", createdAt: 2, updatedAt: 2 } } },
      { type: "group.renamed", payload: { groupId: "g", name: "退款", updatedAt: 4 } },
      { type: "thread.groupChanged", payload: { threadId: "c", groupId: "h" } },
    );
    assert.deepEqual(s.groups.get("g"), { ...group, name: "退款", updatedAt: 4 });
    assert.equal(s.threads.get("c")!.groupId, "h");
    assert.equal(s.threads.get("c")!.updatedAt, 1, "moving does not count as activity");
    s = apply(
      s,
      { type: "group.deleted", payload: { groupId: "g" } },
      { type: "thread.groupChanged", payload: { threadId: "c", groupId: null } },
    );
    assert.deepEqual([...s.groups.keys()], ["h"]);
    assert.deepEqual(
      ["a", "b", "c"].map((id) => s.threads.get(id)?.groupId),
      [null, null, null],
      "every conversation stays, out of the group",
    );
    assert.equal(s.threads.get("b")!.archivedAt, 3);
    assert.equal(s.threads.size, 3);
  });

  test("unknown events from a newer Host only move the cursor", () => {
    const s = applyEvent(EMPTY_STATE, { sequence: 1, type: "unknown", rawType: "thread.somethingNew" });
    assert.equal(s.sequence, 1);
    assert.equal(s.threads, EMPTY_STATE.threads);
  });

  test("composer stashes: created and deleted update composerStashes map", () => {
    const stash = {
      id: "s1",
      doc: {
        source: false,
        json: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "hi" }] }] },
      },
      text: "hi",
      resources: [],
      source: { kind: "home" as const, threadId: null, projectId: null, title: "" },
      createdAt: 42,
    };
    let s = apply(EMPTY_STATE, { type: "stash.created", payload: { stash } });
    assert.deepEqual(s.composerStashes.get("s1"), stash);
    s = apply(s, { type: "stash.deleted", payload: { stashId: "s1", preserveResources: true } });
    assert.equal(s.composerStashes.size, 0);
  });
});

const task = (id: string, requester: string, ordinal: number, child: string): Task =>
  ({ id, requesterThreadId: requester, childThreadId: child, ordinal, status: "completed" }) as Task;

describe("rollback and fork (PRD §7.2 D/E)", () => {
  test("a rollback drops the delegation blocks from there on, brings their children in and sets the clear", () => {
    const start: OrchestrationState = {
      ...EMPTY_STATE,
      threads: new Map([
        ["t1", thread("t1")],
        ["c1", thread("c1", { origin: "delegation", parentThreadId: "t1" })],
        ["c2", thread("c2", { origin: "delegation", parentThreadId: "t1" })],
      ]),
      tasks: new Map([
        ["k1", task("k1", "t1", 2, "c1")],
        ["k2", task("k2", "t1", 6, "c2")],
      ]),
    };
    const state = apply(start, {
      type: "thread.rolledBack",
      payload: {
        threadId: "t1",
        fromTurnOrdinal: 2,
        fromOrdinal: 5,
        conversations: [],
        contextClearPending: true,
        promoted: ["c2"],
        lastTaskNumber: null,
        rolledBackAt: 9,
      },
    });
    assert.deepEqual([...state.tasks.keys()], ["k1"]);
    assert.equal(state.threads.get("c2")?.promotedAt, 9);
    assert.equal(state.threads.get("c1")?.promotedAt, null);
    assert.equal(state.threads.get("t1")?.contextClearPending, true);
  });

  test("a fork adds its conversation", () => {
    const fork = thread("f1", { parentThreadId: "t1", rootThreadId: "t1" });
    const state = apply(EMPTY_STATE, {
      type: "thread.forked",
      payload: { thread: fork, sourceThreadId: "t1", throughTurnOrdinal: 2, conversations: [] },
    });
    assert.deepEqual(state.threads.get("f1"), fork);
  });

  test("a side chat turned into a child: its queued messages go with it", () => {
    let state = apply(EMPTY_STATE, {
      type: "thread.sideOpened",
      payload: {
        thread: thread("s1", { parentThreadId: "t1", rootThreadId: "t1", origin: "side" }),
        anchor: {
          mainProvider: "claude",
          mainNativeId: null,
          throughTurnId: null,
          claudeMessageUuid: null,
          codexLastTurnId: null,
          throughOrdinal: 0,
          mainTurnRunning: false,
          mainRunningPrompt: null,
          runningTurnId: null,
          mainRunningPartial: null,
          contextAfter: null,
        },
      },
    });
    state = apply(state, { type: "queue.added", payload: { entry: entry("m2", "s1", 2) } });
    state = apply(state, { type: "queue.added", payload: { entry: entry("m1", "s1", 1) } });
    state = apply(state, { type: "thread.created", payload: { thread: thread("c1", { parentThreadId: "t1" }) } });
    state = apply(state, {
      type: "thread.sidePromoted",
      payload: { sideThreadId: "s1", threadId: "c1", running: null },
    });
    assert.equal(state.queues.get("s1"), undefined);
    assert.deepEqual(
      state.queues.get("c1")?.map((e) => [e.id, e.threadId]),
      [
        ["m1", "c1"],
        ["m2", "c1"],
      ],
    );
  });

  test("turn.checklistUpdated updates the active turn's checklist in place", () => {
    let state = apply(EMPTY_STATE, { type: "thread.created", payload: { thread: thread("t1") } });
    state = apply(state, {
      type: "turn.requested",
      payload: {
        turn: turn("u1", "t1"),
        message: {
          id: "m1",
          threadId: "t1",
          turnId: "u1",
          ordinal: 1,
          createdAt: 1,
          updatedAt: 1,
          kind: "user_message",
          text: "hi",
          resources: [],
          origin: "user",
          taskId: null,
          references: [],
        },
      },
    });
    const checklist = {
      steps: [{ title: "检查状态", status: "in_progress" as const }],
      explanation: "开始",
      updatedAt: 42,
    };
    state = apply(state, {
      type: "turn.checklistUpdated",
      payload: { threadId: "t1", turnId: "u1", checklist },
    });
    assert.deepEqual(state.activeTurns.get("t1")?.checklist, checklist);
  });
});

test("a thread uses its bound workspace even when the project has another default", () => {
  const start = apply(
    EMPTY_STATE,
    { type: "workspace.created", payload: { workspace } },
    { type: "project.created", payload: { project: { id: "p", name: "P", defaultWorkspaceId: "w", createdAt: 1 } } },
    {
      type: "workspace.created",
      payload: { workspace: { ...workspace, id: "other", kind: "worktree", path: "/branch" } },
    },
    { type: "thread.created", payload: { thread: thread("t", { projectId: "p", workspaceId: "other" }) } },
  );
  assert.equal(threadWorkspacePath(start, "t"), "/branch");
  const changed = apply(start, {
    type: "workspace.updated",
    payload: { workspace: { ...workspace, id: "other", kind: "worktree", path: "/moved", version: 2 } },
  });
  assert.equal(threadWorkspacePath(changed, "t"), "/moved");
  const removed = apply(changed, { type: "workspace.removed", payload: { workspaceId: "other" } });
  assert.equal(threadWorkspacePath(removed, "t"), null);
  assert.equal(removed.workspaces.get("w")?.path, "/p");
});

test("F-01: queue.resumed rebinds expectedPermissionMode only on protected entries in entryIds and preserves it on legacy events", () => {
  const protectedEntry: QueueEntry = { ...entry("q-p", "t1", 1), expectedPermissionMode: "plan" };
  const ordinaryEntry: QueueEntry = entry("q-o", "t1", 2);
  const untouchedEntry: QueueEntry = {
    ...entry("q-u", "t1", 3),
    pausedAt: 5,
    pauseReason: "permission_changed",
    expectedPermissionMode: "plan",
  };
  let state = apply(
    EMPTY_STATE,
    { type: "thread.created", payload: { thread: thread("t1", { permissionMode: "plan" }) } },
    { type: "queue.added", payload: { entry: protectedEntry } },
    { type: "queue.added", payload: { entry: ordinaryEntry } },
    { type: "queue.added", payload: { entry: untouchedEntry } },
    {
      type: "queue.paused",
      payload: { threadId: "t1", entryIds: ["q-p", "q-o"], pausedAt: 10, reason: "permission_changed" },
    },
  );

  // Resume with confirmedPermissionMode="ask" for ["q-p", "q-o"] only
  state = apply(state, {
    type: "queue.resumed",
    payload: { threadId: "t1", entryIds: ["q-p", "q-o"], confirmedPermissionMode: "ask" },
  });
  const q1 = state.queues.get("t1")!;
  assert.equal(q1.find((e) => e.id === "q-p")?.pausedAt, null);
  assert.equal(q1.find((e) => e.id === "q-p")?.expectedPermissionMode, "ask");
  assert.equal(q1.find((e) => e.id === "q-o")?.pausedAt, null);
  assert.equal(q1.find((e) => e.id === "q-o")?.expectedPermissionMode, undefined);
  assert.equal(q1.find((e) => e.id === "q-u")?.pausedAt, 5);
  assert.equal(q1.find((e) => e.id === "q-u")?.expectedPermissionMode, "plan");

  // Legacy queue.resumed without confirmedPermissionMode does not erase expectedPermissionMode on q-u
  state = apply(state, {
    type: "queue.resumed",
    payload: { threadId: "t1", entryIds: ["q-u"] },
  });
  const q2 = state.queues.get("t1")!;
  assert.equal(q2.find((e) => e.id === "q-u")?.pausedAt, null);
  assert.equal(q2.find((e) => e.id === "q-u")?.pauseReason, null);
  assert.equal(q2.find((e) => e.id === "q-u")?.expectedPermissionMode, "plan");
});

test("F-01: in-flight steering entry stays untouched on queue.resumed and updates pauseReason to permission_changed on late steer failure", () => {
  const b: QueueEntry = {
    ...entry("B", "t1", 1),
    steering: true,
    pausedAt: 10,
    pauseReason: "stopped",
    expectedPermissionMode: "plan",
  };
  const c: QueueEntry = {
    ...entry("C", "t1", 2),
    steering: false,
    pausedAt: 10,
    pauseReason: "stopped",
  };
  let state = apply(
    EMPTY_STATE,
    { type: "thread.created", payload: { thread: thread("t1", { permissionMode: "full" }) } },
    { type: "queue.added", payload: { entry: b } },
    { type: "queue.added", payload: { entry: c } },
    { type: "queue.resumed", payload: { threadId: "t1", entryIds: ["C"] } },
  );
  let q = state.queues.get("t1")!;
  assert.equal(q.find((e) => e.id === "C")?.pausedAt, null);
  assert.equal(q.find((e) => e.id === "B")?.steering, true);
  assert.equal(q.find((e) => e.id === "B")?.pausedAt, 10);
  assert.equal(q.find((e) => e.id === "B")?.pauseReason, "stopped");
  assert.equal(q.find((e) => e.id === "B")?.expectedPermissionMode, "plan");

  // Late steer failure without permission change keeps original stopped pause
  const sameModeState = apply(state, {
    type: "queue.steerFailed",
    payload: { threadId: "t1", entryId: "B", position: 0 },
  });
  const bSameMode = sameModeState.queues.get("t1")!.find((e) => e.id === "B")!;
  assert.equal(bSameMode.steering, false);
  assert.equal(bSameMode.pausedAt, 10);
  assert.equal(bSameMode.pauseReason, "stopped");
  assert.equal(bSameMode.expectedPermissionMode, "plan");

  // Late steer failure with permission mismatch upgrades pauseReason from stopped to permission_changed
  state = apply(
    state,
    { type: "queue.steerFailed", payload: { threadId: "t1", entryId: "B", position: 0 } },
    { type: "queue.paused", payload: { threadId: "t1", entryIds: ["B"], pausedAt: 20, reason: "permission_changed" } },
  );
  q = state.queues.get("t1")!;
  const bFailed = q.find((e) => e.id === "B")!;
  assert.equal(bFailed.steering, false);
  assert.equal(bFailed.pausedAt, 20);
  assert.equal(bFailed.pauseReason, "permission_changed");
  assert.equal(bFailed.expectedPermissionMode, "plan");
});

describe("applyEventWithChange", () => {
  test("reports changed=false for sequence-only events and changed=true for projected mutations", () => {
    const created = applyEventWithChange(EMPTY_STATE, {
      sequence: 1,
      eventId: "e1",
      occurredAt: 1,
      commandId: null,
      type: "thread.created",
      payload: { thread: thread("t1") },
    } as OrchestrationEvent);
    assert.equal(created.changed, true);
    assert.equal(created.state.sequence, 1);

    const recorded = applyEventWithChange(created.state, {
      sequence: 2,
      eventId: "e2",
      occurredAt: 2,
      commandId: null,
      type: "item.recorded",
      payload: { item: message("m1", "t1", "turn1") },
    } as OrchestrationEvent);
    assert.equal(recorded.changed, false);
    assert.equal(recorded.state.sequence, 2);
    assert.equal(recorded.state.threads, created.state.threads);

    const touched = applyEventWithChange(recorded.state, {
      sequence: 3,
      eventId: "e3",
      occurredAt: 3,
      commandId: null,
      type: "files.touched",
      payload: {
        threadId: "t1",
        projectId: "p1",
        turnId: "turn1",
        source: "tool",
        paths: ["a.ts"],
        touchedAt: 3,
        conflicts: [],
      },
    } as OrchestrationEvent);
    assert.equal(touched.changed, false);
    assert.equal(touched.state.sequence, 3);

    const unknown = applyEventWithChange(touched.state, {
      sequence: 4,
      type: "unknown",
      rawType: "future.event",
    });
    assert.equal(unknown.changed, false);
    assert.equal(unknown.state.sequence, 4);
  });

  test("Stage 3b (S3): thread.rolledBack strips uiAction from clearedQueueUiActionIds while preserving other fields and invalidating WeakMap projection", () => {
    const refKept = { sourceItemId: "a1", source: "fence" as const, blockIndex: 0, actionId: "keep_me" };
    const refCleared = { sourceItemId: "a2", source: "block" as const, blockIndex: 2, actionId: "drop_me" };
    let state = applyEvent(EMPTY_STATE, {
      sequence: 1,
      eventId: "e1",
      occurredAt: 1,
      commandId: "c1",
      type: "thread.created",
      payload: { thread: thread("t1") },
    });
    state = applyEvent(state, {
      sequence: 2,
      eventId: "e2",
      occurredAt: 2,
      commandId: "c2",
      type: "queue.added",
      payload: {
        entry: {
          id: "q-keep",
          threadId: "t1",
          text: "Keep action",
          resources: [],
          position: 1,
          steering: false,
          preparing: false,
          pausedAt: 10,
          pauseReason: "stopped",
          origin: "user",
          taskId: null,
          generation: null,
          references: [],
          guest: null,
          expectedPermissionMode: "ask",
          uiAction: refKept,
          createdAt: 2,
        },
      },
    });
    state = applyEvent(state, {
      sequence: 3,
      eventId: "e3",
      occurredAt: 3,
      commandId: "c3",
      type: "queue.added",
      payload: {
        entry: {
          id: "q-clear",
          threadId: "t1",
          text: "Cleared action keeps text",
          resources: [],
          position: 2,
          steering: false,
          preparing: false,
          pausedAt: 20,
          pauseReason: "permission_changed",
          origin: "user",
          taskId: null,
          generation: null,
          references: [],
          guest: null,
          expectedPermissionMode: "plan",
          uiAction: refCleared,
          createdAt: 3,
        },
      },
    });

    const queueBefore = state.queues.get("t1")!;
    const submittedBefore = collectSubmittedUiActionsFromQueue(queueBefore);
    assert.equal(submittedBefore.has(uiSubmittedActionKey(refKept)), true);
    assert.equal(submittedBefore.has(uiSubmittedActionKey(refCleared)), true);

    const rolled = applyEvent(state, {
      sequence: 4,
      eventId: "e4",
      occurredAt: 4,
      commandId: "c4",
      type: "thread.rolledBack",
      payload: {
        threadId: "t1",
        fromTurnOrdinal: 2,
        fromOrdinal: 5,
        conversations: [],
        contextClearPending: false,
        promoted: [],
        lastTaskNumber: null,
        clearedQueueUiActionIds: ["q-clear"],
        rolledBackAt: 40,
      },
    });

    const queueAfter = rolled.queues.get("t1")!;
    assert.notEqual(queueAfter, queueBefore, "must allocate a new queue array reference to invalidate WeakMap memo");
    const [keptEntry, clearedEntry] = queueAfter;
    assert.deepEqual(keptEntry?.uiAction, refKept);
    assert.equal(clearedEntry?.uiAction, undefined);
    assert.equal(Object.hasOwn(clearedEntry!, "uiAction"), false);
    assert.equal(clearedEntry?.text, "Cleared action keeps text");
    assert.equal(clearedEntry?.pauseReason, "permission_changed");
    assert.equal(clearedEntry?.expectedPermissionMode, "plan");

    const submittedAfter = collectSubmittedUiActionsFromQueue(queueAfter);
    assert.equal(submittedAfter.has(uiSubmittedActionKey(refKept)), true);
    assert.equal(submittedAfter.has(uiSubmittedActionKey(refCleared)), false);

    // Backward compatibility: omitting clearedQueueUiActionIds leaves queue reference untouched.
    const unchanged = applyEvent(rolled, {
      sequence: 5,
      eventId: "e5",
      occurredAt: 5,
      commandId: "c5",
      type: "thread.rolledBack",
      payload: {
        threadId: "t1",
        fromTurnOrdinal: 3,
        fromOrdinal: 9,
        conversations: [],
        contextClearPending: false,
        promoted: [],
        lastTaskNumber: null,
        rolledBackAt: 50,
      },
    });
    assert.equal(unchanged.queues.get("t1"), queueAfter);
  });

  test("M5: queue.edited synchronizes, preserves on omission, and clears inlineAssets / failedAssets / assetBindingTruncated", () => {
    const inlineBinding: InlineAssetBinding = {
      target: "suco://ref/1-3",
      ref: {
        kind: "artifact_revision",
        environmentId: "00000000-0000-4000-8000-000000000001",
        artifactId: "10000000-0000-4000-8000-000000000001",
        revisionId: "20000000-0000-4000-8000-000000000001",
        manifestId: "30000000-0000-4000-8000-000000000001",
        entryPath: "demo.html",
        title: "Demo",
        artifactKind: "html",
        mime: "text/html",
        size: 64,
      },
      interactive: true,
    };
    const failedOutside: FailedAssetBinding = { target: "suco://ref/2-7", reason: "outside_scope" };
    const failedMissing: FailedAssetBinding = { target: "suco://ref/3-1", reason: "resource_missing" };

    let s = apply(
      EMPTY_STATE,
      { type: "queue.added", payload: { entry: entry("q1", "a", 1) } },
      {
        type: "queue.edited",
        payload: {
          threadId: "a",
          entryId: "q1",
          text: "check [demo](suco://ref/1-3) and [bad](suco://ref/2-7)",
          inlineAssets: [inlineBinding],
          failedAssets: [failedOutside],
          assetBindingTruncated: true,
        },
      },
    );
    const edited = s.queues.get("a")![0]!;
    assert.deepEqual(edited.inlineAssets, [inlineBinding]);
    assert.deepEqual(edited.failedAssets, [failedOutside]);
    assert.equal(edited.assetBindingTruncated, true);

    // Legacy queue.edited omitting binding fields keeps existing values intact.
    s = apply(s, {
      type: "queue.edited",
      payload: { threadId: "a", entryId: "q1", text: "text only edit" },
    });
    const preserved = s.queues.get("a")![0]!;
    assert.deepEqual(preserved.inlineAssets, [inlineBinding]);
    assert.deepEqual(preserved.failedAssets, [failedOutside]);
    assert.equal(preserved.assetBindingTruncated, true);

    // Subsequent edit replaces failedAssets with new failures and clears truncation flag.
    s = apply(s, {
      type: "queue.edited",
      payload: {
        threadId: "a",
        entryId: "q1",
        text: "replaced [missing](suco://ref/3-1)",
        failedAssets: [failedMissing],
        assetBindingTruncated: false,
      },
    });
    const replaced = s.queues.get("a")![0]!;
    assert.deepEqual(replaced.inlineAssets, [inlineBinding]);
    assert.deepEqual(replaced.failedAssets, [failedMissing]);
    assert.equal(replaced.assetBindingTruncated, undefined);
    assert.equal(Object.hasOwn(replaced, "assetBindingTruncated"), false);

    // Explicit empty arrays remove inlineAssets and failedAssets cleanly.
    s = apply(s, {
      type: "queue.edited",
      payload: {
        threadId: "a",
        entryId: "q1",
        text: "plain text",
        inlineAssets: [],
        failedAssets: [],
      },
    });
    const cleared = s.queues.get("a")![0]!;
    assert.equal(cleared.inlineAssets, undefined);
    assert.equal(Object.hasOwn(cleared, "inlineAssets"), false);
    assert.equal(cleared.failedAssets, undefined);
    assert.equal(Object.hasOwn(cleared, "failedAssets"), false);
  });
});
