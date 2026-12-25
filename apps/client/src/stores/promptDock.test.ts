import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { RuntimeRequestRecord, Task, Turn, UserInputQuestion } from "@suco/protocol";
import { EMPTY_STATE } from "./orchestrationState.ts";
import { thread } from "./testFixtures.ts";
import {
  EPHEMERAL_DOCK_PRIORITY,
  type EphemeralMessageQuestionDockItem,
  messageQuestionTargetKey,
  promptCollapsedSummary,
  promptCollapsedSummaryForItem,
  promptTargetKey,
  createPromptSessions,
  isPromptDockCollapsed,
  prunePromptDockCollapsed,
  selectThreadAndDelegatedPrompts,
  shouldYieldSelectionToNewRequest,
  togglePromptDockCollapsed,
  beginPauseRequest,
  buildUserInputSubmitAnswer,
  canSubmitUserInput,
  EMPTY_AUTO_RESOLVE_PAUSE,
  EMPTY_DOCK_DRAFT,
  EMPTY_QUESTION_DRAFT,
  finishPauseRequest,
  formatSettledQuestionAnswer,
  isAutoResolvePaused,
  nextAutoAdvanceStep,
  nonBlockingCountdownSeconds,
  questionBodyMaxHeight,
  questionDraftOf,
  resolveActiveDockItem,
  resolveComposerPromptHint,
  selectPromptDockQueue,
  selectSingleOption,
  selectSingleOther,
  setFreeText,
  setOtherText,
  shouldRequestAutoResolvePause,
  toggleMultipleOption,
  toggleMultipleOther,
  type UserInputRequest,
} from "./promptDock.ts";

function cell<T>(value: T) {
  return Object.assign(() => value, {
    set(next: T) {
      value = next;
    },
  });
}

function makeRecord(
  id: string,
  ordinal: number,
  request: UserInputRequest,
  status: RuntimeRequestRecord["status"] = "pending",
): RuntimeRequestRecord {
  return {
    runtimeInstanceId: null,
    pendingVersion: 1,
    id,
    threadId: "t1",
    turnId: "turn-1",
    ordinal,
    request,
    status,
    answer: null,
    createdAt: ordinal * 1000,
    closedAt: null,
  };
}

const Q_SINGLE: UserInputQuestion = {
  id: "q1",
  header: "框架",
  question: "选框架",
  mode: "single",
  options: [
    { id: "react", label: "React" },
    { id: "vue", label: "Vue" },
  ],
  allowOther: true,
  isSecret: false,
  required: true,
};

const Q_MULTI: UserInputQuestion = {
  id: "q2",
  header: "特性",
  question: "选特性",
  mode: "multiple",
  options: [
    { id: "ssr", label: "SSR" },
    { id: "i18n", label: "i18n" },
  ],
  allowOther: true,
  isSecret: false,
  required: false,
};

const Q_SECRET: UserInputQuestion = {
  id: "q3",
  header: "令牌",
  question: "输入令牌",
  mode: "text",
  options: [],
  allowOther: false,
  isSecret: true,
  required: true,
};

describe("promptDock Layer 2 pure logic", () => {
  test("a pending request retains its selection ID but a renewed version or runtime has a distinct target", () => {
    const record = makeRecord("recovered", 1, { kind: "user_input", blocking: true, questions: [Q_SINGLE] });
    const original = selectPromptDockQueue([record])[0]!;
    const renewed = selectPromptDockQueue([{ ...record, pendingVersion: 2 }])[0]!;
    const rebound = selectPromptDockQueue([
      { ...record, runtimeInstanceId: "294095cf-5f68-4c43-8728-5a111df21caf" },
    ])[0]!;
    assert.equal(renewed.id, original.id);
    assert.notEqual(promptTargetKey(original), promptTargetKey(renewed));
    assert.notEqual(promptTargetKey(original), promptTargetKey(rebound));
    assert.equal(promptTargetKey(original), promptTargetKey(selectPromptDockQueue([{ ...record }])[0]!));
  });
  test("selectPromptDockQueue orders blocking DESC -> dockPriority DESC -> ordinal ASC and filters non-pending", () => {
    const toolApproval: RuntimeRequestRecord = {
      runtimeInstanceId: null,
      pendingVersion: 1,
      id: "r-tool",
      threadId: "t1",
      turnId: "turn-1",
      ordinal: 10,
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
    const delegationApproval: RuntimeRequestRecord = {
      runtimeInstanceId: null,
      pendingVersion: 1,
      id: "r-del",
      threadId: "t1",
      turnId: null,
      ordinal: 9,
      request: {
        kind: "delegation_approval",
        taskId: "task-1",
        title: "t",
        task: "body",
        target: { provider: "codex", model: "sol", effort: null, speed: null, ultracode: false },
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
    const planApproval: RuntimeRequestRecord = {
      runtimeInstanceId: null,
      pendingVersion: 1,
      id: "r-plan",
      threadId: "t1",
      turnId: "turn-1",
      ordinal: 8,
      request: { kind: "plan_approval", plan: "p" },
      status: "pending",
      answer: null,
      createdAt: 1000,
      closedAt: null,
    };
    const elicitation: RuntimeRequestRecord = {
      runtimeInstanceId: null,
      pendingVersion: 1,
      id: "r-eli",
      threadId: "t1",
      turnId: "turn-1",
      ordinal: 1,
      request: {
        kind: "elicitation",
        server: "mcp",
        message: "m",
        schema: {},
        schemaTruncated: false,
        url: null,
      },
      status: "pending",
      answer: null,
      createdAt: 1000,
      closedAt: null,
    };
    const nonBlockingEarly = makeRecord("r-nb", 2, { kind: "user_input", blocking: false, questions: [Q_SINGLE] });
    const blockingLate = makeRecord("r-b2", 5, { kind: "user_input", blocking: true, questions: [Q_SINGLE] });
    const blockingEarly = makeRecord("r-b1", 3, { kind: "user_input", blocking: true, questions: [Q_SINGLE] });
    const answered = makeRecord("r-done", 1, { kind: "user_input", blocking: true, questions: [Q_SINGLE] }, "answered");

    const queue = selectPromptDockQueue([
      elicitation,
      nonBlockingEarly,
      blockingLate,
      planApproval,
      delegationApproval,
      toolApproval,
      blockingEarly,
      answered,
    ]);
    assert.deepEqual(
      queue.map((item) => item.id),
      ["r-tool", "r-del", "r-plan", "r-b1", "r-b2", "r-eli", "r-nb"],
    );
    assert.equal(
      selectPromptDockQueue([nonBlockingEarly]).some((item) => item.blocking),
      false,
    );
    assert.equal(
      selectPromptDockQueue([nonBlockingEarly, toolApproval]).some((item) => item.blocking),
      true,
    );
    assert.equal(
      selectPromptDockQueue([nonBlockingEarly, blockingLate]).some((item) => item.blocking),
      true,
    );
  });

  test("single-choice preserves otherText while switching back to preset and never leaks otherText into submitted answer", () => {
    let d = selectSingleOther(EMPTY_QUESTION_DRAFT);
    d = setOtherText(d, "自定义 Svelte", "single");
    assert.equal(d.otherSelected, true);
    assert.equal(d.otherText, "自定义 Svelte");

    // Switching to preset preserves otherText in draft memory, clears otherSelected.
    d = selectSingleOption(d, "react");
    assert.equal(d.otherSelected, false);
    assert.deepEqual(d.optionIds, ["react"]);
    assert.equal(d.otherText, "自定义 Svelte");

    const req: UserInputRequest = { kind: "user_input", blocking: true, questions: [Q_SINGLE] };
    const built = buildUserInputSubmitAnswer(req, (id) =>
      questionDraftOf({ stepIndex: 0, byQuestionId: { q1: d } }, id),
    );
    // Submitted payload MUST contain only preset optionId, text: null (never leaked otherText!).
    assert.deepEqual(built, {
      kind: "user_input",
      action: "submit",
      answers: { q1: { optionIds: ["react"], text: null } },
    });

    // Switching back to "other" restores the preserved text!
    d = selectSingleOther(d);
    assert.equal(d.otherText, "自定义 Svelte");
    const builtOther = buildUserInputSubmitAnswer(req, (id) =>
      questionDraftOf({ stepIndex: 0, byQuestionId: { q1: d } }, id),
    );
    assert.deepEqual(builtOther, {
      kind: "user_input",
      action: "submit",
      answers: { q1: { optionIds: [], text: "自定义 Svelte" } },
    });
  });

  test("multi-question auto-advance jumps to next unanswered question and never auto-submits the last question", () => {
    const req: UserInputRequest = {
      kind: "user_input",
      blocking: true,
      questions: [Q_SINGLE, Q_MULTI, Q_SECRET],
    };
    // Answered q1 (step 0) -> advances to q2 (step 1).
    const draft1 = { stepIndex: 0, byQuestionId: { q1: selectSingleOption(EMPTY_QUESTION_DRAFT, "react") } };
    assert.equal(
      nextAutoAdvanceStep(req, 0, (id) => questionDraftOf(draft1, id)),
      1,
    );

    // If q2 is already answered, advancing from q1 skips to q3 (step 2).
    const draft2 = {
      stepIndex: 0,
      byQuestionId: {
        q1: selectSingleOption(EMPTY_QUESTION_DRAFT, "react"),
        q2: toggleMultipleOption(EMPTY_QUESTION_DRAFT, "ssr"),
      },
    };
    assert.equal(
      nextAutoAdvanceStep(req, 0, (id) => questionDraftOf(draft2, id)),
      2,
    );

    // On last step (step 2), returns null (never auto-submits!).
    assert.equal(
      nextAutoAdvanceStep(req, 2, (id) => questionDraftOf(draft2, id)),
      null,
    );

    // Single-question request never auto-advances.
    const singleReq: UserInputRequest = { kind: "user_input", blocking: true, questions: [Q_SINGLE] };
    assert.equal(
      nextAutoAdvanceStep(singleReq, 0, (id) => questionDraftOf(draft1, id)),
      null,
    );
  });

  test("all-optional questions prevent empty submission and allow submitting with >= 1 answered", () => {
    const opt1: UserInputQuestion = { ...Q_SINGLE, required: false };
    const opt2: UserInputQuestion = { ...Q_MULTI, required: false };
    const req: UserInputRequest = { kind: "user_input", blocking: true, questions: [opt1, opt2] };

    assert.equal(
      canSubmitUserInput(req, (id) => questionDraftOf(EMPTY_DOCK_DRAFT, id)),
      false,
    );

    // Multiple-choice "other" toggled on with blank text still does not count as answered.
    const blankOther = { stepIndex: 0, byQuestionId: { q2: toggleMultipleOther(EMPTY_QUESTION_DRAFT, true) } };
    assert.equal(
      canSubmitUserInput(req, (id) => questionDraftOf(blankOther, id)),
      false,
    );

    // Filling custom text makes it submittable.
    const valid = {
      stepIndex: 0,
      byQuestionId: { q2: setOtherText(toggleMultipleOther(EMPTY_QUESTION_DRAFT, true), "GraphQL", "multiple") },
    };
    assert.equal(
      canSubmitUserInput(req, (id) => questionDraftOf(valid, id)),
      true,
    );
  });

  test("global non-secret draft store strictly excludes isSecret questions and prunes stale requests on GC", () => {
    const req: UserInputRequest = { kind: "user_input", blocking: true, questions: [Q_SINGLE, Q_SECRET] };
    const sessions = createPromptSessions(cell);
    const main = sessions.get("req-gc-1");
    const side = sessions.get("req-gc-1");
    main.setDraft(req, {
      stepIndex: 0,
      byQuestionId: {
        q1: selectSingleOption(EMPTY_QUESTION_DRAFT, "vue"),
        q3: setFreeText(EMPTY_QUESTION_DRAFT, "TOP-SECRET-VALUE"),
      },
    });

    const stored = side.draft();
    assert.deepEqual(stored.byQuestionId.q1?.optionIds, ["vue"]);
    // Secret question draft MUST NEVER be stored in global draft map!
    assert.equal(stored.byQuestionId.q3, undefined);

    side.setDraft(req, { ...stored, stepIndex: 1 });
    assert.equal(main.draft().stepIndex, 1);
    sessions.prune(new Map([["t1", [makeRecord("req-gc-1", 1, req)]]]));
    assert.equal(sessions.get("req-gc-1").draft().stepIndex, 1);
    sessions.prune(new Map());
    assert.deepEqual(sessions.get("req-gc-1").draft(), EMPTY_DOCK_DRAFT);
  });

  test("secret ownership requires explicit transfer, release is scoped to a pane and a request", () => {
    const sessions = createPromptSessions(cell);
    const main = sessions.get("question");
    const side = sessions.get("question");
    assert.equal(main.claim("q3", "main"), true);
    assert.equal(side.claim("q3", "side"), false);
    assert.equal(side.owner("q3"), "main");
    assert.equal(side.claim("q3", "side", true), true);
    assert.equal(main.claim("q3", "main"), false);
    assert.equal(main.claim("q4", "main"), true);
    main.release("main");
    assert.equal(side.owner("q3"), "side");
    assert.equal(side.owner("q4"), null);
    assert.equal(sessions.get("other").owner("q3"), null);
    side.release("side");
    assert.equal(main.owner("q3"), null);
  });

  test("in-flight responses are mutually exclusive even across remounts, until Host closes or dispatch fails", async () => {
    const sessions = createPromptSessions(cell);
    const main = sessions.get("r");
    const side = sessions.get("r");
    let calls = 0;
    let finish!: (ok: boolean) => void;
    const deferred = new Promise<boolean>((resolve) => {
      finish = resolve;
    });
    const first = main.submit("once", () => {
      calls++;
      return deferred;
    });
    assert.equal(side.pendingAction(), "once");
    assert.equal(
      await side.submit("deny", async () => {
        calls++;
        return true;
      }),
      false,
    );
    assert.equal(calls, 1);
    assert.equal(sessions.get("other").busy(), false);
    finish(false);
    assert.equal(await first, false);
    assert.equal(side.busy(), false);
    await assert.rejects(
      side.submit("session", async () => {
        throw new Error("offline");
      }),
      /offline/,
    );
    assert.equal(main.busy(), false);
    assert.equal(await side.submit("deny", async () => true), true);
    assert.equal(sessions.get("r").busy(), true);
    assert.equal(await main.submit("once", async () => true), false);
    sessions.prune(new Map());
    assert.equal(sessions.get("r").busy(), false);
  });

  test("elicitation draft store persists across unmounts and prunes stale requests on GC", () => {
    const pendingEli: RuntimeRequestRecord = {
      runtimeInstanceId: null,
      pendingVersion: 1,
      id: "eli-keep",
      threadId: "t1",
      turnId: "turn-1",
      ordinal: 1,
      request: {
        kind: "elicitation",
        server: "mcp",
        message: "m",
        schema: {},
        schemaTruncated: false,
        url: null,
      },
      status: "pending",
      answer: null,
      createdAt: 1000,
      closedAt: null,
    };
    const sessions = createPromptSessions(cell);
    const main = sessions.get("eli-keep");
    const side = sessions.get("eli-keep");
    main.setForm({ channel: "staging" });
    assert.deepEqual(side.form(), { channel: "staging" });
    side.setForm({ ...side.form(), confirmed: true });
    sessions.get("eli-stale").setForm({ channel: "old" });
    sessions.prune(new Map([["t1", [pendingEli]]]));
    assert.deepEqual(main.form(), { channel: "staging", confirmed: true });
    assert.deepEqual(sessions.get("eli-stale").form(), {});
  });

  test("R1-2: resolveActiveDockItem & resolveComposerPromptHint stay in sync when switching a mixed queue", () => {
    const toolApproval: RuntimeRequestRecord = {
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
    const elicitation: RuntimeRequestRecord = {
      runtimeInstanceId: null,
      pendingVersion: 1,
      id: "r-eli",
      threadId: "t1",
      turnId: "turn-1",
      ordinal: 2,
      request: {
        kind: "elicitation",
        server: "mcp",
        message: "m",
        schema: {},
        schemaTruncated: false,
        url: null,
      },
      status: "pending",
      answer: null,
      createdAt: 1000,
      closedAt: null,
    };
    const nonBlockingUI = makeRecord("r-nb", 3, { kind: "user_input", blocking: false, questions: [Q_SINGLE] });

    const queue = selectPromptDockQueue([elicitation, toolApproval, nonBlockingUI]);
    // Default (no manual selection): shows tool_approval (index 0) and approval hint.
    assert.equal(resolveActiveDockItem(queue, null).item?.id, "r-tool");
    assert.equal(resolveComposerPromptHint(queue, null, "main"), "先在上方处理审批；在此输入会排到下一回合");

    // Switching to elicitation updates both active item and Composer hint together.
    assert.equal(resolveActiveDockItem(queue, "r-eli").index, 1);
    assert.equal(resolveComposerPromptHint(queue, "r-eli", "main"), "先在上方填写或拒绝表单；在此输入会排到下一回合");
    assert.equal(resolveComposerPromptHint(queue, "r-eli", "side"), "先填写上方表单；此处输入将排队");

    // Switching to a non-blocking item falls back to the first blocking item's hint so soft-yield remains accurate.
    assert.equal(resolveActiveDockItem(queue, "r-nb").index, 2);
    assert.equal(resolveComposerPromptHint(queue, "r-nb", "main"), "先在上方处理审批；在此输入会排到下一回合");

    // Stale selectedId (item resolved/removed) falls back cleanly to index 0.
    assert.equal(resolveActiveDockItem(queue, "r-gone").index, 0);
    assert.equal(resolveComposerPromptHint(queue, "r-gone", "main"), "先在上方处理审批；在此输入会排到下一回合");

    // Queue with only non-blocking items returns null hint.
    assert.equal(resolveComposerPromptHint(selectPromptDockQueue([nonBlockingUI]), null, "main"), null);
  });

  test("questionBodyMaxHeight, nonBlockingCountdownSeconds (<= 60s), and formatSettledQuestionAnswer follow spec", () => {
    assert.equal(questionBodyMaxHeight("main", 900, false), 240);
    assert.equal(questionBodyMaxHeight("main", 900, true), 234); // Math.round(900 * 0.26) = 234
    assert.equal(questionBodyMaxHeight("side", 900, false), 188);
    assert.equal(questionBodyMaxHeight("main", 200, true), 84); // floor 84

    // Countdown only displays in the last 60 seconds, hidden when paused or > 60s remaining.
    assert.equal(nonBlockingCountdownSeconds(100_000, 10_000, false), null); // 90s > 60s
    assert.equal(nonBlockingCountdownSeconds(100_000, 40_000, false), 60);
    assert.equal(nonBlockingCountdownSeconds(100_000, 85_500, false), 15);
    assert.equal(nonBlockingCountdownSeconds(100_000, 85_500, true), null); // paused

    // Settled card answer formatting matches Neon's exact copy.
    assert.deepEqual(formatSettledQuestionAnswer(Q_SINGLE, { optionIds: ["react"], text: null }), {
      text: "React",
      secret: false,
      empty: false,
    });
    assert.deepEqual(formatSettledQuestionAnswer(Q_MULTI, { optionIds: ["ssr"], text: "自定义" }), {
      text: "SSR，其他：自定义",
      secret: false,
      empty: false,
    });
    assert.deepEqual(formatSettledQuestionAnswer(Q_SINGLE, { optionIds: [], text: "只填其他" }), {
      text: "其他：只填其他",
      secret: false,
      empty: false,
    });
    assert.deepEqual(formatSettledQuestionAnswer(Q_MULTI, undefined), {
      text: "未填写",
      secret: false,
      empty: true,
    });
    assert.deepEqual(formatSettledQuestionAnswer(Q_SECRET, { optionIds: [], text: null, redacted: true }), {
      text: "已提交（已隐藏）",
      secret: true,
      empty: false,
    });
  });

  test("R1-6: AutoResolvePauseState waits for Host confirmation, retries on RPC failure, and re-acquires after WS reconnect", () => {
    let s = EMPTY_AUTO_RESOLVE_PAUSE;
    assert.equal(isAutoResolvePaused(s, 1), false);
    assert.equal(shouldRequestAutoResolvePause(s, 1), true);

    // Request starts on gen 1 -> NOT yet paused optimistically, blocks duplicate concurrent request on gen 1.
    s = beginPauseRequest(s, 1);
    assert.equal(s.interacted, true);
    assert.equal(isAutoResolvePaused(s, 1), false);
    assert.equal(shouldRequestAutoResolvePause(s, 1), false);

    // RPC fails (confirmed: false) -> stays unpaused AND allows retry on next edit!
    s = finishPauseRequest(s, 1, 1, false);
    assert.equal(isAutoResolvePaused(s, 1), false);
    assert.equal(shouldRequestAutoResolvePause(s, 1), true);

    // Retry succeeds on gen 1 -> confirmed paused for gen 1!
    s = beginPauseRequest(s, 1);
    s = finishPauseRequest(s, 1, 1, true);
    assert.equal(isAutoResolvePaused(s, 1), true);
    assert.equal(shouldRequestAutoResolvePause(s, 1), false);

    // WS disconnects and reconnects (generation bumps 1 -> 2) -> pause no longer confirmed, must re-acquire!
    assert.equal(isAutoResolvePaused(s, 2), false);
    assert.equal(s.interacted, true);
    assert.equal(shouldRequestAutoResolvePause(s, 2), true);

    // Stale confirmation from gen 1 arriving after gen 2 MUST NOT mark gen 2 paused.
    const stale = finishPauseRequest(beginPauseRequest(EMPTY_AUTO_RESOLVE_PAUSE, 1), 1, 2, true);
    assert.equal(isAutoResolvePaused(stale, 2), false);
    assert.equal(shouldRequestAutoResolvePause(stale, 2), true);
  });
});

describe("selectThreadAndDelegatedPrompts", () => {
  const parent = thread("parent");
  const child = thread("child", { origin: "delegation", parentThreadId: parent.id });
  const grand = thread("grand", { origin: "delegation", parentThreadId: child.id });
  const task = {
    id: "outer",
    generation: 2,
    status: "running",
    childThreadId: "child",
    requesterThreadId: "parent",
    outerTaskId: null,
  } as Task;
  const nested = {
    id: "next",
    generation: 1,
    status: "running",
    childThreadId: "grand",
    requesterThreadId: "child",
    outerTaskId: "outer",
    outerGeneration: 2,
  } as Task;
  const turn = { id: "turn-1", threadId: "child", requestedBy: "agent", taskId: "outer", generation: 2 } as Turn;
  const nextTurn = { ...turn, threadId: "grand", taskId: "next", generation: 1, requestedBy: "system" } as Turn;
  const input = {
    ...makeRecord("question", 7, { kind: "user_input", blocking: true, questions: [Q_SINGLE] }),
    threadId: "child",
  };
  const own = {
    ...makeRecord("own", 20, { kind: "user_input", questions: [Q_SINGLE], blocking: false }),
    threadId: "parent",
  };
  const plan = { ...input, id: "plan", request: { kind: "plan_approval" as const, plan: "plan" } };
  const tool = {
    ...input,
    id: "tool",
    request: {
      kind: "tool_approval" as const,
      tool: { kind: "command" as const, command: "pwd", cwd: null },
      reason: null,
      allowForSession: false,
    },
  };
  const form = {
    ...input,
    id: "form",
    threadId: "grand",
    request: {
      kind: "elicitation" as const,
      server: "mcp",
      message: "m",
      schema: {},
      schemaTruncated: false,
      url: null,
    },
  };
  const state = {
    ...EMPTY_STATE,
    threads: new Map([parent, child, grand].map((t) => [t.id, t])),
    activeTurns: new Map([turn, nextTurn].map((t) => [t.threadId, t])),
    tasks: new Map([task, nested].map((t) => [t.id, t])),
    pendingRequests: new Map<string, RuntimeRequestRecord[]>([
      ["parent", [own]],
      ["child", [input, plan, tool, { ...own, id: "optional", threadId: "child" }]],
      ["grand", [form]],
    ]),
  };
  const ids = (s = state, id = "parent", pane: "main" | "side" = "main") =>
    selectThreadAndDelegatedPrompts(s, id, pane).map((item) => item.id);
  test("own items come first, blocking prompts from active hidden descendants keep priority and source", () => {
    assert.deepEqual(ids(), ["own", "tool", "plan", "question", "form"]);
    assert.deepEqual(ids(state, "parent", "side"), ["own"]);
    assert.deepEqual(ids(state, "child", "side"), ["tool", "plan", "question", "optional"]);
    assert.deepEqual(ids(state, "child"), ["tool", "plan", "question", "optional", "form"]);
    const last = selectThreadAndDelegatedPrompts(state, "parent", "main").at(-1);
    assert.equal(last?.source === "request" && last.delegatedBy?.id, "next");
  });
  test("visible children, stale generations, unrelated turns and user messages do not proxy", () => {
    for (const patch of [{ promotedAt: 1 }, { pinnedAt: 1 }, { archivedAt: 1 }, { origin: "user" as const }]) {
      assert.deepEqual(ids({ ...state, threads: new Map(state.threads).set("child", { ...child, ...patch }) }), [
        "own",
      ]);
    }
    for (const patch of [
      { requestedBy: "user" as const },
      { taskId: null },
      { id: "other" },
      { taskId: "next" },
      { generation: 1 },
    ]) {
      const activeTurns = new Map([["child", { ...turn, ...patch }]]);
      assert.deepEqual(ids({ ...state, activeTurns }), ["own"]);
    }
    for (const patch of [{ outerTaskId: null }, { outerGeneration: 1 }, { outerTaskId: "next" }]) {
      const tasks = new Map(state.tasks).set("next", { ...nested, ...patch });
      assert.deepEqual(ids({ ...state, tasks }), ["own", "tool", "plan", "question"]);
    }
    assert.deepEqual(ids({ ...state, activeTurns: new Map() }), ["own"]);
  });
  test("task-level approvals have no turn id and use the outgoing task's live outer generation", () => {
    const approval = {
      ...input,
      id: "approve",
      turnId: null,
      request: {
        kind: "delegation_approval" as const,
        taskId: "next",
        title: "next",
        task: "task",
        target: child.model,
        permissionMode: "full" as const,
        requesterMode: "ask" as const,
        projectId: null,
        followup: null,
      },
    };
    const waiting = { ...nested, status: "pending_approval" as const };
    const s = {
      ...state,
      activeTurns: new Map<string, Turn>(),
      tasks: new Map(state.tasks).set("next", waiting),
      pendingRequests: new Map<string, RuntimeRequestRecord[]>([["child", [approval]]]),
    };
    assert.deepEqual(ids(s), ["approve"]);
    for (const patch of [{ outerTaskId: null }, { outerGeneration: 1 }, { requesterThreadId: "grand" }]) {
      assert.deepEqual(ids({ ...s, tasks: new Map(s.tasks).set("next", { ...waiting, ...patch }) }), []);
    }
  });
});

describe("promptDock collapsible Layer 4 state & summary", () => {
  test("isolates collapse by (pane, targetKey), resets on renewed revisions, and prunes closed requests", () => {
    const rec1 = makeRecord("req-1", 1, { kind: "user_input", blocking: true, questions: [Q_SINGLE, Q_MULTI] });
    const rec1v2 = { ...rec1, pendingVersion: 2 };
    const rec2 = makeRecord("req-2", 2, { kind: "user_input", blocking: true, questions: [Q_SINGLE] });
    const item1 = selectPromptDockQueue([rec1])[0]!;
    const item1v2 = selectPromptDockQueue([rec1v2])[0]!;
    const item2 = selectPromptDockQueue([rec2])[0]!;

    let collapsed: ReadonlySet<string> = new Set();
    assert.equal(isPromptDockCollapsed(collapsed, "main", item1), false);
    collapsed = togglePromptDockCollapsed(collapsed, "main", item1);
    assert.equal(isPromptDockCollapsed(collapsed, "main", item1), true);
    // Isolated across panes, other requests, and renewed pending revisions.
    assert.equal(isPromptDockCollapsed(collapsed, "side", item1), false);
    assert.equal(isPromptDockCollapsed(collapsed, "main", item2), false);
    assert.equal(isPromptDockCollapsed(collapsed, "main", item1v2), false);

    // Pruning keeps live revisions and drops closed or superseded revisions.
    const kept = prunePromptDockCollapsed(collapsed, new Map([["t1", [rec1, rec2]]]));
    assert.equal(isPromptDockCollapsed(kept, "main", item1), true);
    const pruned = prunePromptDockCollapsed(collapsed, new Map([["t1", [rec1v2, rec2]]]));
    assert.equal(pruned.size, 0);
  });

  test("promptCollapsedSummary produces concise localized badge & title for all 5 request kinds", () => {
    const qRec = makeRecord("q", 1, { kind: "user_input", blocking: true, questions: [Q_SINGLE, Q_MULTI] });
    assert.deepEqual(promptCollapsedSummary(qRec, 0), { tone: "primary", badge: "待回答", title: "选框架" });
    assert.deepEqual(promptCollapsedSummary(qRec, 1), { tone: "primary", badge: "待回答", title: "选特性" });

    const cmdRec: Pick<RuntimeRequestRecord, "request"> = {
      request: {
        kind: "tool_approval",
        tool: { kind: "command", command: "\npnpm check\n--filter client", cwd: null },
        reason: null,
        allowForSession: true,
      },
    };
    assert.deepEqual(promptCollapsedSummary(cmdRec), {
      tone: "warning",
      badge: "待审批",
      title: "运行终端命令 · pnpm check",
    });

    const planRec: Pick<RuntimeRequestRecord, "request"> = {
      request: { kind: "plan_approval", plan: "# Plan" },
    };
    assert.deepEqual(promptCollapsedSummary(planRec), {
      tone: "warning",
      badge: "待审批",
      title: "确认执行计划",
    });

    const delRec: Pick<RuntimeRequestRecord, "request"> = {
      request: {
        kind: "delegation_approval",
        taskId: "t1",
        title: "审查抽屉",
        task: "body",
        target: { provider: "codex", model: "sol", effort: null, speed: null, ultracode: false },
        permissionMode: "full",
        requesterMode: "ask",
        projectId: null,
        followup: null,
      },
    };
    assert.deepEqual(promptCollapsedSummary(delRec), {
      tone: "warning",
      badge: "待审批",
      title: "委派申请更高权限 · 审查抽屉",
    });

    assert.ok(delRec.request.kind === "delegation_approval");
    const billed = { ...delRec.request, extraBillingSpeed: "Fast" };
    assert.equal(promptCollapsedSummary({ request: billed }).title, "确认委派权限与额外计费 · 审查抽屉");
    assert.equal(
      promptCollapsedSummary({ request: { ...billed, permissionMode: billed.requesterMode } }).title,
      "确认委派额外计费 · 审查抽屉",
    );

    const eliRec: Pick<RuntimeRequestRecord, "request"> = {
      request: {
        kind: "elicitation",
        server: "figma",
        message: "Provide key",
        schema: {},
        schemaTruncated: false,
        url: null,
      },
    };
    assert.deepEqual(promptCollapsedSummary(eliRec), {
      tone: "link",
      badge: "待填写",
      title: "figma 请求信息",
    });
  });

  test("ephemeral message questions rank strictly below all RuntimeRequests, yield to new requests, and preserve collapse", () => {
    const nonBlockingInput = makeRecord("nb-input", 50, {
      kind: "user_input",
      blocking: false,
      questions: [Q_SINGLE],
    });
    const blockingApproval: RuntimeRequestRecord = {
      runtimeInstanceId: null,
      pendingVersion: 1,
      id: "req-approve",
      threadId: "t1",
      turnId: "turn-1",
      ordinal: 60,
      request: {
        kind: "tool_approval",
        tool: { kind: "command", command: "ls", cwd: null },
        reason: null,
        allowForSession: true,
      },
      status: "pending",
      answer: null,
      createdAt: 60_000,
      closedAt: null,
    };
    const delegatedApproval: RuntimeRequestRecord = {
      ...blockingApproval,
      id: "req-del-approve",
      threadId: "child",
      turnId: "turn-child",
      ordinal: 70,
    };
    const liveEph1: EphemeralMessageQuestionDockItem = {
      source: "ephemeral",
      kind: "message_question",
      id: "mq:t1:item-1",
      threadId: "t1",
      sourceItemId: "item-1",
      turnId: "turn-1",
      questions: [{ title: "Target env?", options: ["Staging", "Prod"] }],
      blocking: false,
      priority: EPHEMERAL_DOCK_PRIORITY,
      ordinal: 1,
    };
    const liveEph2: EphemeralMessageQuestionDockItem = {
      ...liveEph1,
      id: "mq:t1:item-2",
      sourceItemId: "item-2",
      ordinal: 2,
    };

    // Even with a lower ordinal (1 < 50), ephemeral ranks strictly below non-blocking RuntimeRequest.
    const queue = selectPromptDockQueue([nonBlockingInput, blockingApproval], [liveEph2, liveEph1]);
    assert.deepEqual(
      queue.map((item) => item.id),
      ["req-approve", "nb-input", "mq:t1:item-1", "mq:t1:item-2"],
    );

    // Delegated RuntimeRequest also outranks own ephemeral message question in main pane.
    const mainThread = thread("t1");
    const childThread = thread("child", { origin: "delegation", parentThreadId: "t1", rootThreadId: "t1", depth: 1 });
    const runningTask: Task = {
      id: "task-1",
      requesterThreadId: "t1",
      childThreadId: "child",
      title: "Inspect",
      task: "Inspect",
      context: null,
      projectId: null,
      target: mainThread.model,
      contextMode: "task_only",
      permissionMode: "ask",
      writeScope: null,
      scopeCheck: null,
      source: "agent",
      status: "running",
      summary: null,
      error: null,
      generation: 1,
      outerTaskId: null,
      outerGeneration: null,
      startedAt: 1,
      workMs: 0,
      resultTurnId: null,
      ordinal: 1,
      number: 1,
      waveId: "w1",
      waveTitle: "w1",
      waveStartedAt: 1,
      createdAt: 1,
      updatedAt: 1,
      completedAt: null,
    };
    const childTurn: Turn = {
      workspaceId: "ws-1",
      workspaceVersion: 1,
      id: "turn-child",
      threadId: "child",
      ordinal: 1,
      status: "running",
      requestedBy: "agent",
      model: mainThread.model,
      freshContext: false,
      undoneAt: null,
      handoff: null,
      checklist: null,
      taskId: "task-1",
      generation: 1,
      guest: null,
      nativeTurnId: "n1",
      interruptRequestedAt: null,
      error: null,
      usage: null,
      createdAt: 1,
      startedAt: 1,
      completedAt: null,
    };
    const state = {
      ...EMPTY_STATE,
      threads: new Map([
        ["t1", mainThread],
        ["child", childThread],
      ]),
      tasks: new Map([["task-1", runningTask]]),
      activeTurns: new Map([["child", childTurn]]),
      pendingRequests: new Map<string, readonly RuntimeRequestRecord[]>([["child", [delegatedApproval]]]),
    };
    const mainCombined = selectThreadAndDelegatedPrompts(state, "t1", "main", [liveEph1]);
    assert.deepEqual(
      mainCombined.map((item) => item.id),
      ["req-del-approve", "mq:t1:item-1"],
    );

    // Manual ephemeral selection yields when a brand-new RuntimeRequest enters, but holds when switching manually
    // after the request was already present.
    const prevEphemeralOnly = [liveEph1, liveEph2];
    assert.equal(shouldYieldSelectionToNewRequest(prevEphemeralOnly, queue, liveEph2.id), true);
    assert.equal(shouldYieldSelectionToNewRequest(queue, queue, liveEph2.id), false);
    assert.equal(shouldYieldSelectionToNewRequest(prevEphemeralOnly, queue, blockingApproval.id), false);

    // Collapse pruning retains live ephemeral targets when passed and drops closed ones.
    const collapsed = togglePromptDockCollapsed(new Set(), "main", liveEph1);
    const activeEphemeralTargets = new Set([messageQuestionTargetKey("t1", "item-1")]);
    assert.equal(
      isPromptDockCollapsed(prunePromptDockCollapsed(collapsed, new Map(), activeEphemeralTargets), "main", liveEph1),
      true,
    );
    assert.equal(prunePromptDockCollapsed(collapsed, new Map(), new Set()).size, 0);

    // Collapsed summary for ephemeral message questions uses the live input badge.
    assert.deepEqual(promptCollapsedSummaryForItem(liveEph1, 0), {
      tone: "primary",
      badge: "待回答",
      title: "Target env?",
    });
  });
});
