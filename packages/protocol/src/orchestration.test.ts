import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ActiveMessageQuestionGroup,
  CHECKLIST_EXPLANATION_MAX_LENGTH,
  CHECKLIST_STEP_TITLE_MAX_LENGTH,
  CHECKLIST_STEPS_MAX,
  ClientCommand,
  Command,
  CommandEnvelope,
  CommandRejectionCode,
  CommandScopes,
  ComposerStash,
  cutText,
  decodeOrchestrationEvent,
  GROUP_NAME_MAX_LENGTH,
  InternalCommand,
  isWellFormedText,
  LiveSession,
  MESSAGE_QUESTION_ANSWER_MAX_LENGTH,
  MESSAGE_QUESTION_OPTION_MAX_LENGTH,
  MESSAGE_QUESTION_OPTIONS_MAX,
  MESSAGE_QUESTION_TITLE_MAX_LENGTH,
  MESSAGE_QUESTIONS_MAX,
  MessageQuestions,
  OrchestrationEvent,
  OrchestrationSnapshot,
  PauseReason,
  PersistedAssistantMessageContent,
  PROTOCOL_VERSION,
  QuestionReplyRef,
  QueueEntry,
  QueueRestoreEntry,
  RpcMethods,
  RuntimeAnswer,
  RuntimeRequest,
  STASH_DOC_MAX_BYTES,
  stashDocHasVisibleContent,
  Thread,
  Turn,
  TurnChecklist,
  USER_INPUT_ANSWER_TEXT_MAX_LENGTH,
  USER_INPUT_ID_MAX_LENGTH,
  USER_INPUT_LABEL_MAX_LENGTH,
  USER_INPUT_MAX_BYTES,
  USER_INPUT_OPTIONS_MAX,
  USER_INPUT_QUESTIONS_MAX,
  USER_INPUT_TEXT_MAX_LENGTH,
} from "./index.ts";

const created = {
  sequence: 7,
  eventId: "e7",
  occurredAt: 1,
  commandId: "c1",
  type: "project.deleted",
  payload: { projectId: "p1" },
};

test("known events decode; unknown types keep their sequence so the cursor advances", () => {
  assert.deepEqual(decodeOrchestrationEvent(created), created);
  assert.deepEqual(decodeOrchestrationEvent({ ...created, type: "thread.flavored", payload: { x: 1 } }), {
    sequence: 7,
    type: "unknown",
    rawType: "thread.flavored",
  });
});

test("a malformed known event or a non-event is a protocol error, not an unknown event", () => {
  assert.equal(decodeOrchestrationEvent({ ...created, payload: {} }), null);
  assert.equal(decodeOrchestrationEvent({ type: "project.deleted" }), null);
  assert.equal(decodeOrchestrationEvent("nope"), null);
});

test("commands trim names and titles and refuse blank project names", () => {
  const rename = Command.parse({ type: "thread.rename", threadId: "t", title: "  hi  " });
  assert.equal(rename.type === "thread.rename" && rename.title, "hi");
  assert.equal(Command.safeParse({ type: "project.create", projectId: "p", name: "   ", path: "/x" }).success, false);
  assert.equal(
    Command.safeParse({ type: "thread.create", threadId: "t", title: "" }).success,
    false,
    "projectId required (null for none)",
  );
});

test("lone surrogates are refused in ids, names, titles and paths; paired ones pass", () => {
  const lone = "a\uD800b";
  const paired = "a😀b";
  assert.equal(Command.safeParse({ type: "thread.rename", threadId: "t", title: lone }).success, false);
  assert.equal(Command.safeParse({ type: "thread.rename", threadId: lone, title: "x" }).success, false);
  assert.equal(Command.safeParse({ type: "project.create", projectId: "p", name: lone, path: "/x" }).success, false);
  assert.equal(
    Command.safeParse({ type: "project.create", projectId: "p", name: "n", path: `/x${"\uDC00"}` }).success,
    false,
  );
  assert.equal(Command.safeParse({ type: "thread.rename", threadId: "t", title: paired }).success, true);
});

test("group names are trimmed, required, at most 60 long and well-formed; a thread's group may be cleared", () => {
  const create = Command.parse({ type: "group.create", groupId: "g", name: "  支付改版  " });
  assert.equal(create.type === "group.create" && create.name, "支付改版");
  for (const name of ["", "   ", "a".repeat(GROUP_NAME_MAX_LENGTH + 1), "a\uD800b"]) {
    assert.equal(Command.safeParse({ type: "group.create", groupId: "g", name }).success, false, JSON.stringify(name));
    assert.equal(Command.safeParse({ type: "group.rename", groupId: "g", name }).success, false, JSON.stringify(name));
  }
  assert.equal(
    Command.safeParse({ type: "group.rename", groupId: "g", name: ` ${"a".repeat(GROUP_NAME_MAX_LENGTH)} ` }).success,
    true,
  );
  assert.equal(Command.safeParse({ type: "thread.setGroup", threadId: "t", groupId: null }).success, true);
  assert.equal(Command.safeParse({ type: "thread.setGroup", threadId: "t" }).success, false, "null to leave one");
});

test("threads and snapshots from before groups read as in none", () => {
  const thread = {
    id: "t",
    projectId: null,
    title: "",
    parentThreadId: null,
    workspaceId: "w",
    rootThreadId: "t",
    depth: 0,
    origin: "user",
    model: { provider: "claude", model: "m", effort: null, speed: null, ultracode: false },
    permissionMode: "ask",
    pinnedAt: null,
    archivedAt: null,
    createdAt: 1,
    updatedAt: 1,
  };
  assert.equal(Thread.parse(thread).groupId, null);
  const snapshot = OrchestrationSnapshot.parse({
    sequence: 1,
    workspaces: [],
    projects: [],
    threads: [thread],
    activeTurns: [],
    queue: [],
    pendingRequests: [],
  });
  assert.deepEqual(snapshot.groups, []);
});

test("clients cannot use the Host's internal commandId prefix", () => {
  const command = { type: "thread.unarchive", threadId: "t" };
  assert.equal(CommandEnvelope.safeParse({ commandId: "suco:effect:1:0", command }).success, false);
  assert.equal(CommandEnvelope.safeParse({ commandId: "client-1", command }).success, true);
});

test("cutText never ends in half a surrogate pair, and counts the ellipsis toward the limit", () => {
  assert.equal(cutText("abc", 5, "…"), "abc");
  assert.equal(cutText("abcdef", 4, "…"), "abc…");
  // "a😀" is three units: a cut after two would keep a lone high surrogate.
  assert.equal(cutText("a😀b", 2), "a");
  assert.equal(cutText(`${"a".repeat(498)}😀tail`, 500, "…"), `${"a".repeat(498)}…`);
  assert.ok(isWellFormedText(cutText("😀😀😀", 3)));
});

test("TurnChecklist, turn.setChecklist, and turn.checklistUpdated validate limits, explicit clears, and defaults", () => {
  assert.equal(PROTOCOL_VERSION, 56);

  const parsed = TurnChecklist.parse({
    steps: [
      { title: "  检查协议  ", status: "completed" },
      { title: "实现适配", status: "in_progress" },
      { title: "跳过旧步骤", status: "skipped" },
      { title: "处理错误", status: "failed" },
      { title: "回归测试", status: "pending" },
    ],
    explanation: "第一阶段",
    updatedAt: 1234,
  });
  assert.equal(parsed.steps[0]?.title, "检查协议");
  assert.equal(parsed.explanation, "第一阶段");

  // Explicit clear preserves updatedAt with empty steps and null explanation default.
  const cleared = TurnChecklist.parse({ steps: [], updatedAt: 5678 });
  assert.deepEqual(cleared, { steps: [], explanation: null, updatedAt: 5678 });

  // Rejects blank title, unknown status, lone surrogate, >64 steps, >512 title, >2048 explanation.
  assert.equal(TurnChecklist.safeParse({ steps: [{ title: "   ", status: "pending" }], updatedAt: 1 }).success, false);
  assert.equal(TurnChecklist.safeParse({ steps: [{ title: "ok", status: "done" }], updatedAt: 1 }).success, false);
  assert.equal(
    TurnChecklist.safeParse({ steps: [{ title: "a\uD800b", status: "pending" }], updatedAt: 1 }).success,
    false,
  );
  assert.equal(
    TurnChecklist.safeParse({
      steps: [{ title: "a".repeat(CHECKLIST_STEP_TITLE_MAX_LENGTH + 1), status: "pending" }],
      updatedAt: 1,
    }).success,
    false,
  );
  assert.equal(
    TurnChecklist.safeParse({
      steps: Array.from({ length: CHECKLIST_STEPS_MAX + 1 }, (_, i) => ({ title: `s${i}`, status: "pending" })),
      updatedAt: 1,
    }).success,
    false,
  );
  assert.equal(
    TurnChecklist.safeParse({
      steps: [],
      explanation: "e".repeat(CHECKLIST_EXPLANATION_MAX_LENGTH + 1),
      updatedAt: 1,
    }).success,
    false,
  );

  // Backward-compatible default `checklist: null` on Turn.
  const turn = Turn.parse({
    id: "turn-1",
    threadId: "t1",
    ordinal: 1,
    status: "running",
    workspaceId: "w",
    workspaceVersion: 1,
    requestedBy: "user",
    model: { provider: "codex", model: "m", effort: null, speed: null, ultracode: false },
    nativeTurnId: null,
    interruptRequestedAt: null,
    error: null,
    usage: null,
    createdAt: 1,
    startedAt: 2,
    completedAt: null,
  });
  assert.equal(turn.checklist, null);

  // Internal command + event round-trip.
  const cmd = Command.parse({
    type: "turn.setChecklist",
    threadId: "t1",
    turnId: "turn-1",
    steps: [{ title: " step 1 ", status: "in_progress" }],
    explanation: null,
  });
  assert.equal(cmd.type, "turn.setChecklist");
  assert.equal(cmd.type === "turn.setChecklist" && cmd.steps[0]?.title, "step 1");
  const decoded = decodeOrchestrationEvent({
    sequence: 9,
    eventId: "e9",
    occurredAt: 99,
    commandId: "c9",
    type: "turn.checklistUpdated",
    payload: { threadId: "t1", turnId: "turn-1", checklist: cleared },
  });
  assert.equal(decoded?.type, "turn.checklistUpdated");
});

test("v21 user_input request/answer schemas and request.pauseAutoResolve enforce limits and safety invariants", () => {
  assert.equal(PROTOCOL_VERSION, 56);

  const parsedReq = RuntimeRequest.parse({
    kind: "user_input",
    questions: [
      {
        id: "q1",
        header: "框架",
        question: "用哪个框架？",
        mode: "single",
        options: [
          { id: "a", label: "React", description: "组件化", preview: "<App />" },
          { id: "b", label: "Vue" },
        ],
        allowOther: true,
      },
      {
        id: "q2",
        question: "输入密钥",
        mode: "text",
        isSecret: true,
      },
    ],
    blocking: false,
    autoResolveAt: 123_456,
    promptMessage: "补充说明",
  });
  assert.equal(parsedReq.kind, "user_input");
  if (parsedReq.kind === "user_input") {
    assert.equal(parsedReq.blocking, false);
    assert.equal(parsedReq.questions[0]?.required, true);
    assert.equal(parsedReq.questions[1]?.header, null);
    assert.equal(parsedReq.questions[1]?.isSecret, true);
  }

  // Limits: >16 questions, >32 options, field lengths, duplicate IDs, prototype keys, lone surrogates, >64 KiB.
  assert.equal(RuntimeRequest.safeParse({ kind: "user_input", questions: [] }).success, false);
  assert.equal(
    RuntimeRequest.safeParse({
      kind: "user_input",
      questions: Array.from({ length: USER_INPUT_QUESTIONS_MAX + 1 }, (_, i) => ({
        id: `q${i}`,
        question: "Q",
        mode: "text",
      })),
    }).success,
    false,
  );
  assert.equal(
    RuntimeRequest.safeParse({
      kind: "user_input",
      questions: [
        {
          id: "q1",
          question: "Q",
          mode: "single",
          options: Array.from({ length: USER_INPUT_OPTIONS_MAX + 1 }, (_, i) => ({
            id: `o${i}`,
            label: `L${i}`,
          })),
        },
      ],
    }).success,
    false,
  );
  assert.equal(
    RuntimeRequest.safeParse({
      kind: "user_input",
      questions: [{ id: "a".repeat(USER_INPUT_ID_MAX_LENGTH + 1), question: "Q", mode: "text" }],
    }).success,
    false,
  );
  assert.equal(
    RuntimeRequest.safeParse({
      kind: "user_input",
      questions: [{ id: "q1", header: "h".repeat(USER_INPUT_LABEL_MAX_LENGTH + 1), question: "Q", mode: "text" }],
    }).success,
    false,
  );
  assert.equal(
    RuntimeRequest.safeParse({
      kind: "user_input",
      questions: [{ id: "q1", question: "q".repeat(USER_INPUT_TEXT_MAX_LENGTH + 1), mode: "text" }],
    }).success,
    false,
  );
  // Duplicate question IDs and duplicate option IDs rejected.
  assert.equal(
    RuntimeRequest.safeParse({
      kind: "user_input",
      questions: [
        { id: "q1", question: "A", mode: "text" },
        { id: "q1", question: "B", mode: "text" },
      ],
    }).success,
    false,
  );
  assert.equal(
    RuntimeRequest.safeParse({
      kind: "user_input",
      questions: [
        {
          id: "q1",
          question: "A",
          mode: "single",
          options: [
            { id: "dup", label: "One" },
            { id: "dup", label: "Two" },
          ],
        },
      ],
    }).success,
    false,
  );
  // Prototype keys rejected on question IDs and answer keys.
  for (const key of ["__proto__", "constructor", "prototype"]) {
    assert.equal(
      RuntimeRequest.safeParse({
        kind: "user_input",
        questions: [{ id: key, question: "Q", mode: "text" }],
      }).success,
      false,
    );
    const ansObj = Object.create(null) as Record<string, unknown>;
    ansObj[key] = { optionIds: [], text: "x" };
    assert.equal(
      RuntimeAnswer.safeParse({
        kind: "user_input",
        action: "submit",
        answers: ansObj,
      }).success,
      false,
    );
  }
  // 64 KiB serialized cap on request and answer.
  assert.equal(
    RuntimeRequest.safeParse({
      kind: "user_input",
      questions: Array.from({ length: USER_INPUT_QUESTIONS_MAX }, (_, i) => ({
        id: `q${i}`,
        question: "你".repeat(2000), // 6000 UTF-8 bytes * 16 > 64 KiB
        mode: "text",
      })),
    }).success,
    false,
  );
  const bigAnswers: Record<string, { optionIds: string[]; text: string }> = {};
  for (let i = 0; i < 10; i++) {
    bigAnswers[`q${i}`] = { optionIds: [], text: "x".repeat(7500) }; // > 64 KiB total
  }
  assert.ok(
    Buffer.byteLength(JSON.stringify({ kind: "user_input", action: "submit", answers: bigAnswers })) >
      USER_INPUT_MAX_BYTES,
  );
  assert.equal(
    RuntimeAnswer.safeParse({
      kind: "user_input",
      action: "submit",
      answers: bigAnswers,
    }).success,
    false,
  );
  assert.equal(
    RuntimeAnswer.safeParse({
      kind: "user_input",
      action: "submit",
      answers: { q1: { optionIds: [], text: "x".repeat(USER_INPUT_ANSWER_TEXT_MAX_LENGTH + 1) } },
    }).success,
    false,
  );
  // Lone surrogates rejected.
  assert.equal(
    RuntimeAnswer.safeParse({
      kind: "user_input",
      action: "submit",
      answers: { q1: { optionIds: [], text: "bad\uD800surrogate" } },
    }).success,
    false,
  );

  // Valid answer + request.pauseAutoResolve RPC method.
  const ans = RuntimeAnswer.parse({
    kind: "user_input",
    action: "submit",
    answers: { q1: { optionIds: ["a"], text: null }, q2: { optionIds: [], text: null, redacted: true } },
  });
  assert.equal(ans.kind, "user_input");
  const pauseParams = RpcMethods["request.pauseAutoResolve"].params.parse({
    threadId: "t1",
    requestId: "r1",
  });
  assert.deepEqual(pauseParams, { threadId: "t1", requestId: "r1" });
  const pauseResult = RpcMethods["request.pauseAutoResolve"].result.parse({ paused: true });
  assert.deepEqual(pauseResult, { paused: true });
});

test("v24 requires precise stop, approval, environment clear and side targets", () => {
  const commandId = "operation";
  const valid = (command: unknown) => CommandEnvelope.safeParse({ commandId, command }).success;
  const stop = { type: "turn.interrupt", threadId: "t" };
  assert.ok(!valid(stop));
  assert.ok(valid({ ...stop, turnId: "turn" }));
  const answer = { type: "request.respond", threadId: "t", requestId: "r", answer: { kind: "approve", scope: "once" } };
  assert.ok(!valid(answer));
  assert.ok(!valid({ ...answer, runtimeInstanceId: null, pendingVersion: 0 }));
  assert.ok(valid({ ...answer, runtimeInstanceId: null, pendingVersion: 1 }));
  assert.ok(!valid({ type: "data.clear" }));
  assert.ok(!valid({ type: "side.destroy", threadId: "t" }));
  assert.ok(!RpcMethods["thread.side.open"].params.safeParse({ commandId: "new", threadId: "t", fresh: true }).success);
  assert.ok(
    !RpcMethods["turn.forceStop"].params.safeParse({ commandId: "stop", threadId: "t", restartInterrupting: null })
      .success,
  );
});

test("v42 composer stash schemas enforce document structure, byte cap, well-formed Unicode, and visibility", () => {
  const validDoc = {
    source: false,
    json: {
      type: "doc",
      content: [{ type: "paragraph", content: [{ type: "text", text: "暂存内容" }] }],
    },
  };
  const validSource = {
    kind: "thread" as const,
    threadId: "t1",
    projectId: "p1",
    title: "修复登录",
    workspaceKey: "thread:t1:w1:p1",
  };
  const stash = ComposerStash.parse({
    id: "s1",
    doc: validDoc,
    text: "暂存内容",
    resources: [],
    source: validSource,
    createdAt: 1000,
  });
  assert.equal(stash.id, "s1");
  assert.equal(stashDocHasVisibleContent(stash.doc.json), true);
  assert.equal(stashDocHasVisibleContent({ type: "doc", content: [{ type: "paragraph" }] }), false);
  assert.equal(
    stashDocHasVisibleContent({
      type: "doc",
      content: [{ type: "paragraph", content: [{ type: "tag", attrs: { kind: "skill", text: "$review" } }] }],
    }),
    true,
  );

  // Rejects non-doc root, lone surrogates, and oversized doc JSON.
  assert.equal(
    CommandEnvelope.safeParse({
      commandId: "c1",
      command: {
        type: "stash.create",
        stashId: "s1",
        doc: { source: false, json: { type: "paragraph" } },
        text: "hi",
        source: validSource,
      },
    }).success,
    false,
  );
  assert.equal(
    CommandEnvelope.safeParse({
      commandId: "c2",
      command: {
        type: "stash.create",
        stashId: "s1",
        doc: {
          source: true,
          json: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "bad\uD800" }] }] },
        },
        text: "ok",
        source: validSource,
      },
    }).success,
    false,
  );
  assert.equal(
    CommandEnvelope.safeParse({
      commandId: "c3",
      command: {
        type: "stash.create",
        stashId: "s1",
        doc: {
          source: true,
          json: {
            type: "doc",
            content: [{ type: "paragraph", content: [{ type: "text", text: "a".repeat(STASH_DOC_MAX_BYTES) }] }],
          },
        },
        text: "a",
        source: validSource,
      },
    }).success,
    false,
  );

  // Round-trip create/delete/restore commands and events.
  assert.equal(
    CommandEnvelope.safeParse({
      commandId: "c4",
      command: { type: "stash.create", stashId: "s1", doc: validDoc, text: "hi", source: validSource },
    }).success,
    true,
  );
  assert.equal(
    CommandEnvelope.safeParse({ commandId: "c5", command: { type: "stash.delete", stashId: "s1" } }).success,
    true,
  );
  assert.equal(CommandEnvelope.safeParse({ commandId: "c6", command: { type: "stash.restore", stash } }).success, true);
  const stashCreated = decodeOrchestrationEvent({
    sequence: 1,
    eventId: "e1",
    occurredAt: 1000,
    commandId: "c4",
    type: "stash.created",
    payload: { stash },
  });
  assert.equal(stashCreated?.type, "stash.created");
  const deleted = decodeOrchestrationEvent({
    sequence: 2,
    eventId: "e2",
    occurredAt: 1001,
    commandId: "c5",
    type: "stash.deleted",
    payload: { stashId: "s1" },
  });
  assert.equal(deleted?.type, "stash.deleted");
  assert.equal(deleted?.type === "stash.deleted" && deleted.payload.preserveResources, true);
});

test("v49 message questions, replyMessageQuestion strict schema, LiveSession.messageQuestions, and queue.removed reason", () => {
  assert.equal(PROTOCOL_VERSION, 56);
  assert.deepEqual(CommandScopes["thread.replyMessageQuestion"], ["write", "exec"]);
  for (const code of [
    "question_not_found",
    "question_expired",
    "question_already_answered",
    "question_in_flight",
    "question_reply_uncertain",
  ] as const) {
    assert.equal(CommandRejectionCode.parse(code), code);
  }

  // Neutral questions on assistant_message preserve verbatim text and default options to [].
  const assistant = PersistedAssistantMessageContent.parse({
    kind: "assistant_message",
    text: "Which env?\n- Staging\n- Prod",
    questions: [{ title: "Which env?", options: ["Staging", "Prod"] }, { title: "Any notes?" }],
  });
  assert.deepEqual(assistant.questions, [
    { title: "Which env?", options: ["Staging", "Prod"] },
    { title: "Any notes?", options: [] },
  ]);

  // MessageQuestions rejects empty, blank titles/options, oversized fields, lone surrogates, and >64 KiB payloads.
  assert.equal(MessageQuestions.safeParse([]).success, false);
  assert.equal(MessageQuestions.safeParse([{ title: "   " }]).success, false);
  assert.equal(MessageQuestions.safeParse([{ title: "ok", options: ["  "] }]).success, false);
  assert.equal(MessageQuestions.safeParse([{ title: "bad\uD800" }]).success, false);
  assert.equal(
    MessageQuestions.safeParse([{ title: "a".repeat(MESSAGE_QUESTION_TITLE_MAX_LENGTH + 1) }]).success,
    false,
  );
  assert.equal(
    MessageQuestions.safeParse([{ title: "ok", options: ["a".repeat(MESSAGE_QUESTION_OPTION_MAX_LENGTH + 1)] }])
      .success,
    false,
  );
  assert.equal(
    MessageQuestions.safeParse(Array.from({ length: MESSAGE_QUESTIONS_MAX + 1 }, (_, i) => ({ title: `Q${i}` })))
      .success,
    false,
  );
  assert.equal(
    MessageQuestions.safeParse([
      { title: "ok", options: Array.from({ length: MESSAGE_QUESTION_OPTIONS_MAX + 1 }, (_, i) => `O${i}`) },
    ]).success,
    false,
  );
  assert.equal(
    MessageQuestions.safeParse(Array.from({ length: MESSAGE_QUESTIONS_MAX }, () => ({ title: "你".repeat(2000) })))
      .success,
    false,
  );

  // Strict thread.replyMessageQuestion command validation.
  const validReply = CommandEnvelope.parse({
    commandId: "cmd-q1",
    command: {
      type: "thread.replyMessageQuestion",
      threadId: "t1",
      sourceItemId: "item-1",
      messageId: "m-reply-1",
      expectedPermissionMode: "ask",
      answers: [
        { questionIndex: 0, kind: "option", optionIndex: 1 },
        { questionIndex: 1, kind: "text", text: "Ship after tests" },
      ],
    },
  });
  assert.equal(validReply.command.type, "thread.replyMessageQuestion");

  const baseReply = {
    type: "thread.replyMessageQuestion",
    threadId: "t1",
    sourceItemId: "item-1",
    messageId: "m-reply-2",
    expectedPermissionMode: "ask",
    answers: [{ questionIndex: 0, kind: "option", optionIndex: 0 }],
  };
  for (const invalid of [
    // Empty answers
    { ...baseReply, answers: [] },
    // Missing expectedPermissionMode
    {
      type: "thread.replyMessageQuestion",
      threadId: "t1",
      sourceItemId: "item-1",
      messageId: "m1",
      answers: baseReply.answers,
    },
    // Forged native delivery target or extra fields refused by strictObject
    { ...baseReply, nativeTurnId: "n1" },
    { ...baseReply, nativeItemId: "call_1" },
    { ...baseReply, text: "forged" },
    // Mutual exclusion between kind=option/optionIndex and kind=text/text
    { ...baseReply, answers: [{ questionIndex: 0, kind: "option", optionIndex: 0, text: "both" }] },
    { ...baseReply, answers: [{ questionIndex: 0, kind: "text", text: "hi", optionIndex: 0 }] },
    { ...baseReply, answers: [{ questionIndex: 0, kind: "option" }] },
    { ...baseReply, answers: [{ questionIndex: 0, kind: "text", text: "   " }] },
    {
      ...baseReply,
      answers: [{ questionIndex: 0, kind: "text", text: "a".repeat(MESSAGE_QUESTION_ANSWER_MAX_LENGTH + 1) }],
    },
    { ...baseReply, answers: [{ questionIndex: 0, kind: "text", text: "bad\uDC00" }] },
    // Duplicate questionIndex in one submission
    {
      ...baseReply,
      answers: [
        { questionIndex: 0, kind: "option", optionIndex: 0 },
        { questionIndex: 0, kind: "text", text: "dup" },
      ],
    },
    // Out-of-range indices
    { ...baseReply, answers: [{ questionIndex: -1, kind: "option", optionIndex: 0 }] },
    { ...baseReply, answers: [{ questionIndex: MESSAGE_QUESTIONS_MAX, kind: "option", optionIndex: 0 }] },
    { ...baseReply, answers: [{ questionIndex: 0, kind: "option", optionIndex: MESSAGE_QUESTION_OPTIONS_MAX }] },
  ]) {
    assert.equal(
      CommandEnvelope.safeParse({ commandId: "cmd-bad", command: invalid }).success,
      false,
      `should reject ${JSON.stringify(invalid)}`,
    );
  }

  // QuestionReplyRef rejects duplicates and extra keys; attaches cleanly to QueueEntry.
  assert.deepEqual(QuestionReplyRef.parse({ sourceItemId: "i1", questionIndices: [0, 2] }), {
    sourceItemId: "i1",
    questionIndices: [0, 2],
  });
  assert.equal(QuestionReplyRef.safeParse({ sourceItemId: "i1", questionIndices: [0, 0] }).success, false);
  assert.equal(
    QuestionReplyRef.safeParse({ sourceItemId: "i1", questionIndices: [0], nativeTurnId: "n1" }).success,
    false,
  );

  const queuedReply = QueueEntry.parse({
    id: "m-reply-1",
    threadId: "t1",
    text: "> Which env?\n\nProd",
    resources: [],
    position: 1,
    steering: true,
    pausedAt: null,
    pauseReason: null,
    questionReply: { sourceItemId: "item-1", questionIndices: [0] },
    createdAt: 100,
  });
  assert.deepEqual(queuedReply.questionReply, { sourceItemId: "item-1", questionIndices: [0] });

  // ActiveMessageQuestionGroup and LiveSession.messageQuestions
  const activeGroup = ActiveMessageQuestionGroup.parse({
    sourceItemId: "item-1",
    turnId: "turn-1",
    ordinal: 3,
    questions: [{ title: "Which env?", options: ["Staging"] }],
  });
  assert.deepEqual(activeGroup.answeredIndices, []);
  const liveSess = LiveSession.parse({
    runtimeInstanceId: null,
    threadId: "t1",
    state: "open",
    provider: "codex",
    appliedPermissionMode: "ask",
    mcpServers: null,
    plugins: null,
    suggestion: null,
    messageQuestions: [activeGroup],
  });
  assert.equal(liveSess.messageQuestions?.length, 1);

  // queue.removed supports optional reason: "steer_rejected" while keeping legacy events valid.
  const removedLegacy = decodeOrchestrationEvent({
    sequence: 10,
    eventId: "e10",
    occurredAt: 100,
    commandId: "c10",
    type: "queue.removed",
    payload: { threadId: "t1", entryId: "m1" },
  });
  assert.equal(removedLegacy?.type, "queue.removed");
  const removedRejected = decodeOrchestrationEvent({
    sequence: 11,
    eventId: "e11",
    occurredAt: 101,
    commandId: "c11",
    type: "queue.removed",
    payload: { threadId: "t1", entryId: "m2", reason: "steer_rejected" },
  });
  assert.equal(removedRejected?.type === "queue.removed" ? removedRejected.payload.reason : null, "steer_rejected");
  assert.equal(
    decodeOrchestrationEvent({
      sequence: 12,
      eventId: "e12",
      occurredAt: 102,
      commandId: "c12",
      type: "queue.removed",
      payload: { threadId: "t1", entryId: "m3", reason: "other" },
    }),
    null,
  );
});

test("v51 context_compaction ItemContent and ProviderItemContent validate statuses", () => {
  assert.equal(PROTOCOL_VERSION, 56);
  for (const status of ["running", "completed", "failed", "interrupted"] as const) {
    const cmd = Command.parse({
      type: "item.record",
      threadId: "t1",
      turnId: "u1",
      itemId: `cmp-${status}`,
      content: { kind: "context_compaction", status },
    });
    assert.equal(cmd.type, "item.record");
    assert.deepEqual(cmd.content, { kind: "context_compaction", status });
    const ev = decodeOrchestrationEvent({
      sequence: 1,
      eventId: "e-cmp",
      occurredAt: 100,
      commandId: "c-cmp",
      type: "item.recorded",
      payload: {
        item: {
          id: `cmp-${status}`,
          threadId: "t1",
          turnId: "u1",
          ordinal: 2,
          createdAt: 100,
          updatedAt: 100,
          kind: "context_compaction",
          status,
        },
      },
    });
    assert.ok(ev && ev.type === "item.recorded" && ev.payload.item.kind === "context_compaction");
    assert.equal(ev.payload.item.status, status);
  }
  assert.equal(
    Command.safeParse({
      type: "item.record",
      threadId: "t1",
      turnId: "u1",
      itemId: "cmp-bad",
      content: { kind: "context_compaction", status: "declined" },
    }).success,
    false,
  );
});

test("v56 PauseReason provider_changed and internal-only queue.pauseForProviderChange contract", () => {
  assert.equal(PROTOCOL_VERSION, 56);
  assert.equal(PauseReason.parse("provider_changed"), "provider_changed");

  // Internal-only command accepted by InternalCommand / Command, rejected by ClientCommand / CommandEnvelope.
  const cmd = { type: "queue.pauseForProviderChange", provider: "antigravity" } as const;
  assert.deepEqual(InternalCommand.parse(cmd), cmd);
  assert.deepEqual(Command.parse(cmd), cmd);
  assert.equal(ClientCommand.safeParse(cmd).success, false);
  assert.equal(CommandEnvelope.safeParse({ commandId: "client-1", command: cmd }).success, false);
  assert.equal(Object.hasOwn(CommandScopes, "queue.pauseForProviderChange"), false);

  // Strict validation: invalid provider ids and extra fields are rejected.
  assert.equal(InternalCommand.safeParse({ type: "queue.pauseForProviderChange", provider: "" }).success, false);
  assert.equal(InternalCommand.safeParse({ type: "queue.pauseForProviderChange", provider: "BAD ID" }).success, false);
  assert.equal(
    InternalCommand.safeParse({ type: "queue.pauseForProviderChange", provider: "codex", extra: true }).success,
    false,
  );

  // QueueEntry, QueueRestoreEntry, and queue.paused event accept provider_changed.
  const entry = QueueEntry.parse({
    id: "q1",
    threadId: "t1",
    text: "follow up",
    resources: [],
    position: 1,
    steering: false,
    pausedAt: 1000,
    pauseReason: "provider_changed",
    createdAt: 900,
  });
  assert.equal(entry.pauseReason, "provider_changed");

  const restored = QueueRestoreEntry.parse({
    messageId: "q1",
    text: "follow up",
    resources: [],
    references: [],
    position: 1,
    pauseReason: "provider_changed",
  });
  assert.equal(restored.pauseReason, "provider_changed");

  const pausedEvent = {
    sequence: 15,
    eventId: "e15",
    occurredAt: 1000,
    commandId: "suco:provider-change:1",
    type: "queue.paused",
    payload: { threadId: "t1", entryIds: ["q1"], pausedAt: 1000, reason: "provider_changed" },
  };
  assert.deepEqual(decodeOrchestrationEvent(pausedEvent), OrchestrationEvent.parse(pausedEvent));
});
