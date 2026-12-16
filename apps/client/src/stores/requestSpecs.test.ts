import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { RuntimeRequestRecord, Task, Thread, Turn } from "@suco/protocol";
import { resolveComposerDock } from "./composerDock.ts";
import { thinkingTurn } from "./conversation.ts";
import { delegationEntryOf } from "./delegations.ts";
import { watchActivity } from "./notifications.ts";
import { EMPTY_STATE, type OrchestrationState } from "./orchestrationState.ts";
import { thread as makeFixtureThread } from "./testFixtures.ts";
import { withFallbackLocale } from "./i18n.ts";
import {
  isApprovalRequest,
  isInputRequest,
  isPendingBlockingRequest,
  isRequestBlocking,
  REQUEST_SPECS,
  requestActiveSettledPlacement,
  requestClosedLabel,
  requestComposerHint,
  requestDockPriority,
  requestPendingSurface,
  requestSearchableText,
  userInputQuestionText,
} from "./requestSpecs.ts";
import { buildSidebar } from "./sidebarModel.ts";

const MODEL = { provider: "codex" as const, model: "gpt-6.2-sol", effort: null, speed: null, ultracode: false };

function makeThread(id: string, overrides: Partial<Thread> = {}): Thread {
  return makeFixtureThread(id, {
    title: `Thread ${id}`,
    model: MODEL,
    permissionMode: "ask",
    ...overrides,
  });
}

function makeTurn(id: string, threadId: string, overrides: Partial<Turn> = {}): Turn {
  return {
    id,
    threadId,
    ordinal: 1,
    status: "running",
    workspaceId: "w",
    workspaceVersion: 1,
    requestedBy: "user",
    model: MODEL,
    nativeTurnId: null,
    interruptRequestedAt: null,
    error: null,
    usage: null,
    checklist: null,
    freshContext: false,
    handoff: null,
    guest: null,
    taskId: null,
    generation: null,
    undoneAt: null,
    createdAt: 1000,
    startedAt: 1000,
    completedAt: null,
    ...overrides,
  };
}

function makeTask(id: string, requesterThreadId: string, childThreadId: string): Task {
  return {
    id,
    requesterThreadId,
    childThreadId,
    waveId: "w1",
    number: 1,
    outerTaskId: null,
    outerGeneration: null,
    title: "子任务",
    task: "调研",
    status: "running",
    target: MODEL,
    permissionMode: "ask",
    projectId: null,
    generation: 1,
    workMs: 0,
    createdAt: 1000,
    updatedAt: 1000,
    startedAt: 1000,
    completedAt: null,
  } as Task;
}

function makeUserInputRecord(
  id: string,
  threadId: string,
  overrides: {
    blocking?: boolean;
    status?: RuntimeRequestRecord["status"];
    answer?: RuntimeRequestRecord["answer"];
    isSecret?: boolean;
  } = {},
): RuntimeRequestRecord {
  return {
    runtimeInstanceId: null,
    pendingVersion: 1,
    id,
    threadId,
    turnId: "turn-1",
    ordinal: 2,
    request: {
      kind: "user_input",
      blocking: overrides.blocking ?? true,
      questions: [
        {
          id: "q1",
          header: "语言",
          question: "选择首选语言",
          mode: "single",
          options: [
            { id: "ts", label: "TypeScript" },
            { id: "rs", label: "Rust" },
          ],
          allowOther: true,
          isSecret: overrides.isSecret ?? false,
          required: true,
        },
      ],
    },
    status: overrides.status ?? "pending",
    answer: overrides.answer ?? null,
    createdAt: 1000,
    closedAt: overrides.status && overrides.status !== "pending" ? 2000 : null,
  };
}

function makeState(
  threads: Thread[],
  pending: RuntimeRequestRecord[],
  turns: Turn[] = [],
  tasks: Task[] = [],
): OrchestrationState {
  const threadMap = new Map(threads.map((t) => [t.id, t]));
  const pendingMap = new Map<string, RuntimeRequestRecord[]>();
  for (const r of pending) {
    const list = pendingMap.get(r.threadId) ?? [];
    list.push(r);
    pendingMap.set(r.threadId, list);
  }
  const activeTurns = new Map(turns.map((t) => [t.threadId, t]));
  const taskMap = new Map(tasks.map((k) => [k.id, k]));
  return {
    ...EMPTY_STATE,
    threads: threadMap,
    pendingRequests: pendingMap,
    activeTurns,
    tasks: taskMap,
  };
}

describe("requestSpecs descriptors & 5 isBlocking consumers", () => {
  test("REQUEST_SPECS classifies surfaces, blocking, labels, hints, and excludes secret answers from search text", () => {
    assert.deepEqual(Object.keys(REQUEST_SPECS).toSorted(), [
      "delegation_approval",
      "elicitation",
      "plan_approval",
      "tool_approval",
      "user_input",
    ]);

    const blockingUI = makeUserInputRecord("r1", "t1", { blocking: true });
    const nonBlockingUI = makeUserInputRecord("r2", "t1", { blocking: false });

    assert.equal(isRequestBlocking(blockingUI), true);
    assert.equal(isRequestBlocking(nonBlockingUI), false);
    assert.equal(isPendingBlockingRequest(blockingUI), true);
    assert.equal(isPendingBlockingRequest(nonBlockingUI), false);
    assert.equal(isInputRequest(blockingUI), true);
    assert.equal(isApprovalRequest(blockingUI), false);
    assert.equal(requestPendingSurface(blockingUI), "dock");
    assert.equal(requestActiveSettledPlacement(blockingUI), "visible_outside");
    assert.equal(requestComposerHint(blockingUI, "main"), "先在上方回答或跳过提问；在此输入会排到下一回合");
    assert.equal(requestComposerHint(blockingUI, "side"), "先处理上方提问；此处输入将排队");

    // All approval & elicitation kinds route pending UI to ComposerDock Layer 4 with approval > input priority.
    const toolReq: RuntimeRequestRecord = {
      runtimeInstanceId: null,
      pendingVersion: 1,
      id: "r-tool",
      threadId: "t1",
      turnId: "turn-1",
      ordinal: 1,
      request: {
        kind: "tool_approval",
        tool: { kind: "command", command: "pwd", cwd: null },
        reason: null,
        allowForSession: true,
      },
      status: "pending",
      answer: null,
      createdAt: 1000,
      closedAt: null,
    };
    const delegationReq: RuntimeRequestRecord = {
      runtimeInstanceId: null,
      pendingVersion: 1,
      id: "r-del",
      threadId: "t1",
      turnId: null,
      ordinal: 2,
      request: {
        kind: "delegation_approval",
        taskId: "task-1",
        title: "任务",
        task: "内容",
        target: MODEL,
        permissionMode: "full",
        requesterMode: "ask",
        projectId: null,
        followup: null,
      },
      status: "pending",
      answer: null,
      createdAt: 1000,
      closedAt: null,
    };
    const planReq: RuntimeRequestRecord = {
      runtimeInstanceId: null,
      pendingVersion: 1,
      id: "r-plan",
      threadId: "t1",
      turnId: "turn-1",
      ordinal: 3,
      request: { kind: "plan_approval", plan: "1. step" },
      status: "pending",
      answer: null,
      createdAt: 1000,
      closedAt: null,
    };
    const elicitationReq: RuntimeRequestRecord = {
      runtimeInstanceId: null,
      pendingVersion: 1,
      id: "r-eli",
      threadId: "t1",
      turnId: "turn-1",
      ordinal: 4,
      request: {
        kind: "elicitation",
        server: "mcp-a",
        message: "需要信息",
        schema: {},
        schemaTruncated: false,
        url: null,
      },
      status: "pending",
      answer: null,
      createdAt: 1000,
      closedAt: null,
    };

    for (const r of [toolReq, delegationReq, planReq, elicitationReq]) {
      assert.equal(requestPendingSurface(r), "dock");
      assert.equal(isRequestBlocking(r), true);
    }
    assert.deepEqual(
      [toolReq, delegationReq, planReq, blockingUI, elicitationReq].map(requestDockPriority),
      [130, 120, 110, 100, 90],
    );
    for (const r of [toolReq, delegationReq, planReq]) {
      assert.equal(requestComposerHint(r, "main"), "先在上方处理审批；在此输入会排到下一回合");
      assert.equal(requestComposerHint(r, "side"), "先确认上方审批；此处输入将排队");
    }
    assert.equal(requestComposerHint(elicitationReq, "main"), "先在上方填写或拒绝表单；在此输入会排到下一回合");
    assert.equal(requestComposerHint(elicitationReq, "side"), "先填写上方表单；此处输入将排队");

    // Closed labels for user_input terminal states.
    assert.equal(
      requestClosedLabel(
        makeUserInputRecord("r-sub", "t1", {
          status: "answered",
          answer: { kind: "user_input", action: "submit", answers: { q1: { optionIds: ["ts"], text: null } } },
        }),
      ),
      "已提交",
    );
    assert.equal(
      requestClosedLabel(
        makeUserInputRecord("r-dec", "t1", {
          status: "answered",
          answer: { kind: "user_input", action: "decline", answers: {} },
        }),
      ),
      "已跳过",
    );
    assert.equal(requestClosedLabel(makeUserInputRecord("r-can", "t1", { status: "cancelled" })), "已撤回");
    assert.equal(requestClosedLabel(makeUserInputRecord("r-exp", "t1", { status: "expired" })), "已失效");
    // R1-3: delivery status labels distinguish failed / uncertain / pending from delivered.
    assert.equal(
      requestClosedLabel({
        ...makeUserInputRecord("r-fail", "t1", {
          status: "answered",
          answer: { kind: "user_input", action: "submit", answers: { q1: { optionIds: ["ts"], text: null } } },
        }),
        deliveryStatus: "failed",
      }),
      "发送失败",
    );
    assert.equal(
      requestClosedLabel({
        ...makeUserInputRecord("r-unc", "t1", {
          status: "answered",
          answer: { kind: "user_input", action: "submit", answers: { q1: { optionIds: ["ts"], text: null } } },
        }),
        deliveryStatus: "uncertain",
      }),
      "投递未确认",
    );
    assert.equal(
      requestClosedLabel({
        ...makeUserInputRecord("r-pend", "t1", {
          status: "answered",
          answer: { kind: "user_input", action: "submit", answers: { q1: { optionIds: ["ts"], text: null } } },
        }),
        deliveryStatus: "pending",
      }),
      "发送中…",
    );

    // Searchable text includes public choice labels & free text, and strictly excludes secret answers.
    const publicAnswered = makeUserInputRecord("r-pub", "t1", {
      status: "answered",
      answer: { kind: "user_input", action: "submit", answers: { q1: { optionIds: ["ts"], text: "strict mode" } } },
    });
    assert.ok(requestSearchableText(publicAnswered).includes("TypeScript"));
    assert.ok(requestSearchableText(publicAnswered).includes("strict mode"));

    const secretAnswered = makeUserInputRecord("r-sec", "t1", {
      status: "answered",
      isSecret: true,
      answer: { kind: "user_input", action: "submit", answers: { q1: { optionIds: ["ts"], text: "SECRET-LEAK" } } },
    });
    assert.equal(requestSearchableText(secretAnswered).includes("SECRET-LEAK"), false);
    assert.equal(requestSearchableText(secretAnswered).includes("TypeScript"), false);
  });

  test("consumer 1 (composerDock): blocking prompt sets hasBlockingOverlay; non-blocking prompt does not", () => {
    const thread = makeThread("t1");
    const activeTurn = makeTurn("turn-1", "t1");
    const blockingDock = resolveComposerDock({
      thread,
      activeTurn,
      liveSession: undefined,
      now: 1000,
      hasPrompt: true,
      hasBlockingPrompt: true,
    });
    assert.equal(blockingDock.prompt, true);
    assert.equal(blockingDock.hasBlockingOverlay, true);

    const nonBlockingDock = resolveComposerDock({
      thread,
      activeTurn,
      liveSession: undefined,
      now: 1000,
      hasPrompt: true,
      hasBlockingPrompt: false,
    });
    assert.equal(nonBlockingDock.prompt, true);
    assert.equal(nonBlockingDock.hasBlockingOverlay, false);
  });

  test("consumer 2 (sidebarModel main + ancestor): blocking user_input shows 待输入/子会话待输入; non-blocking stays running/idle", () => {
    const parent = makeThread("p1");
    const child = makeThread("c1", { origin: "delegation", parentThreadId: "p1", depth: 1 });
    const task = makeTask("task-1", "p1", "c1");

    const opts = {
      mode: "grouped" as const,
      collapsedGroups: new Set<string>(),
      expandedThreads: new Set<string>(),
    };

    // Blocking user_input on child -> ancestor p1 surfaces input status ("子会话待输入" / "委派待输入")!
    const stateBlocking = makeState(
      [parent, child],
      [makeUserInputRecord("r-b", "c1", { blocking: true })],
      [makeTurn("turn-1", "c1", { requestedBy: "agent", taskId: task.id, generation: task.generation })],
      [task],
    );
    const rowsBlocking = buildSidebar(stateBlocking, opts);
    const parentRowB = rowsBlocking.find((r) => r.kind === "thread" && r.thread.id === "p1");
    assert.ok(parentRowB && parentRowB.kind === "thread");
    assert.equal(parentRowB.status.kind, "input");
    assert.equal(parentRowB.status.badge, "委派待输入");

    // Direct child thread (origin: "user", not delegation) surfaces "子会话待输入".
    const userChild = makeThread("c2", { origin: "user", parentThreadId: "p1", depth: 1 });
    const stateUserChild = makeState(
      [parent, userChild],
      [makeUserInputRecord("r-uc", "c2", { blocking: true })],
      [makeTurn("t-uc", "c2")],
    );
    const parentRowUC = buildSidebar(stateUserChild, opts).find((r) => r.kind === "thread" && r.thread.id === "p1");
    assert.ok(parentRowUC && parentRowUC.kind === "thread");
    assert.equal(parentRowUC.status.kind, "input");
    assert.equal(parentRowUC.status.badge, "子会话待输入");

    // Non-blocking user_input on child -> NOT treated as input blocking!
    const stateNonBlocking = makeState(
      [parent, child],
      [makeUserInputRecord("r-nb", "c1", { blocking: false })],
      [makeTurn("turn-1", "c1", { requestedBy: "agent", taskId: task.id, generation: task.generation })],
      [task],
    );
    const rowsNonBlocking = buildSidebar(stateNonBlocking, opts);
    const parentRowNB = rowsNonBlocking.find((r) => r.kind === "thread" && r.thread.id === "p1");
    assert.ok(parentRowNB && parentRowNB.kind === "thread");
    assert.notEqual(parentRowNB.status.kind, "input");

    // Direct blocking user_input on main thread -> "待输入".
    const stateMain = makeState(
      [parent],
      [makeUserInputRecord("r-main", "p1", { blocking: true })],
      [makeTurn("t-p", "p1")],
    );
    const rowsMain = buildSidebar(stateMain, opts);
    const mainRow = rowsMain.find((r) => r.kind === "thread" && r.thread.id === "p1");
    assert.ok(mainRow && mainRow.kind === "thread");
    assert.equal(mainRow.status.kind, "input");
    assert.equal(mainRow.status.badge, "待输入");
  });

  test("consumer 3 (notifications): blocking user_input emits 需要你决定 / 等你回答; non-blocking emits nothing", () => {
    const t1 = makeThread("t1", { title: "构建系统" });
    const baseState = makeState([t1], [], [makeTurn("turn-1", "t1")]);
    const initial = watchActivity(
      null,
      {
        threads: baseState.threads,
        activeTurns: baseState.activeTurns,
        pendingRequests: baseState.pendingRequests,
        tasks: baseState.tasks,
      },
      new Map(),
      true,
    );

    // Non-blocking user_input arrives -> 0 notifications.
    const nbPending = new Map([["t1", [makeUserInputRecord("r-nb", "t1", { blocking: false })]]]);
    const stepNB = watchActivity(
      initial.memory,
      {
        threads: baseState.threads,
        activeTurns: baseState.activeTurns,
        pendingRequests: nbPending,
        tasks: baseState.tasks,
      },
      new Map(),
      false,
    );
    assert.equal(stepNB.notes.length, 0);

    // Blocking user_input arrives -> emits decision notification with Neon's exact copy.
    const bPending = new Map([["t1", [makeUserInputRecord("r-b", "t1", { blocking: true })]]]);
    const stepB = watchActivity(
      stepNB.memory,
      {
        threads: baseState.threads,
        activeTurns: baseState.activeTurns,
        pendingRequests: bPending,
        tasks: baseState.tasks,
      },
      new Map(),
      false,
    );
    assert.equal(stepB.notes.length, 1);
    assert.equal(stepB.notes[0]?.kind, "decision");
    assert.equal(stepB.notes[0]?.title, "需要你决定");
    assert.equal(stepB.notes[0]?.body, "构建系统：等你回答");
  });

  test("consumer 4 (delegations): blocking user_input marks waiting=true; non-blocking keeps false", () => {
    const parent = makeThread("p1");
    const child = makeThread("c1", { origin: "delegation", parentThreadId: "p1", depth: 1 });
    const task = makeTask("task-1", "p1", "c1");

    const sBlocking = makeState([parent, child], [makeUserInputRecord("r1", "c1", { blocking: true })], [], [task]);
    assert.equal(delegationEntryOf(sBlocking, task).waiting, true);

    const sNonBlocking = makeState([parent, child], [makeUserInputRecord("r2", "c1", { blocking: false })], [], [task]);
    assert.equal(delegationEntryOf(sNonBlocking, task).waiting, false);
  });

  test("consumer 5 (conversation thinkingTurn): blocking user_input suppresses thinking indicator; non-blocking keeps thinking", () => {
    const turn = makeTurn("turn-1", "t1");
    const conv = {
      threadId: "t1",
      sequence: 1,
      turns: new Map([[turn.id, turn]]),
      items: new Map(),
      requests: new Map(),
      hasMore: false,
      oldestOrdinal: null,
    };
    assert.equal(thinkingTurn(conv, [], [makeUserInputRecord("r1", "t1", { blocking: true })]), null);
    assert.equal(thinkingTurn(conv, [], [makeUserInputRecord("r2", "t1", { blocking: false })]), turn);
  });

  test("userInputQuestionText translates only Host-synthesized fallbacks and keeps model text verbatim", () => {
    const numFallback = {
      id: "q1",
      header: null,
      question: "问题 2",
      questionFallback: { kind: "question_number" as const, number: 2 },
      mode: "single" as const,
      options: [],
      allowOther: false,
      isSecret: false,
      required: true,
    };
    const replyFallback = {
      id: "q2",
      header: null,
      question: "请输入回复",
      questionFallback: { kind: "reply_prompt" as const },
      mode: "text" as const,
      options: [],
      allowOther: false,
      isSecret: false,
      required: true,
    };
    const explicitChinese = {
      id: "q3",
      header: null,
      question: "问题 2",
      mode: "text" as const,
      options: [],
      allowOther: false,
      isSecret: false,
      required: true,
    };

    withFallbackLocale("en", () => {
      assert.equal(userInputQuestionText(numFallback), "Question 2");
      assert.equal(userInputQuestionText(replyFallback), "Please enter your reply");
      assert.equal(userInputQuestionText(explicitChinese), "问题 2");
      const rec: RuntimeRequestRecord = {
        ...makeUserInputRecord("r-fb", "t1"),
        request: { kind: "user_input", blocking: true, questions: [numFallback, replyFallback, explicitChinese] },
      };
      const search = requestSearchableText(rec);
      assert.ok(search.includes("Question 2"));
      assert.ok(search.includes("Please enter your reply"));
      assert.ok(search.includes("问题 2"));
    });

    withFallbackLocale("zh-CN", () => {
      assert.equal(userInputQuestionText(numFallback), "问题 2");
      assert.equal(userInputQuestionText(replyFallback), "请输入回复");
    });
  });
});
