import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  MESSAGE_QUESTION_ANSWER_MAX_LENGTH,
  type ActiveMessageQuestionGroup,
  type LiveSession,
  type MessageQuestion,
  type OrchestrationEvent,
  type QueueEntry,
  type Task,
  type Turn,
} from "@suco/protocol";
import {
  buildMessageQuestionAnswers,
  collectActiveMessageQuestionTargetKeys,
  createMessageQuestionStore,
  deriveMessageQuestionStates,
  formatRecoveredMessageQuestionDraft,
  isMessageQuestionDraftEdited,
  messageQuestionDockId,
  messageQuestionOptionId,
  messageQuestionToUserInputQuestion,
  nextMessageQuestionAdvanceIndex,
  parseMessageQuestionOptionIndex,
  resolveMessageQuestionStep,
  resolveMessageQuestionTypedDraftText,
  selectThreadAndDelegatedMessageQuestions,
} from "./messageQuestions.ts";
import { applyEventWithChange, EMPTY_STATE, type OrchestrationState } from "./orchestrationState.ts";
import {
  EMPTY_QUESTION_DRAFT,
  messageQuestionTargetKey,
  selectSingleOption,
  selectSingleOther,
  setFreeText,
  setOtherText,
} from "./promptDock.ts";
import { thread } from "./testFixtures.ts";

function cell<T>(value: T) {
  return Object.assign(() => value, {
    set(next: T) {
      value = next;
    },
  });
}

function makeLiveSession(threadId: string, groups?: ActiveMessageQuestionGroup[]): LiveSession {
  return {
    runtimeInstanceId: "44d18d09-13ea-4da2-a712-31cf95e4d881",
    threadId,
    state: "open",
    provider: "codex",
    appliedPermissionMode: "ask",
    mcpServers: null,
    plugins: null,
    goal: null,
    suggestion: null,
    stop: null,
    ...(groups ? { messageQuestions: groups } : {}),
  };
}

function makeGroup(
  sourceItemId: string,
  questions: MessageQuestion[],
  overrides: Partial<ActiveMessageQuestionGroup> = {},
): ActiveMessageQuestionGroup {
  return {
    sourceItemId,
    turnId: "turn-1",
    ordinal: 2,
    questions,
    answeredIndices: [],
    ...overrides,
  };
}

function makeQueueReply(
  id: string,
  threadId: string,
  sourceItemId: string,
  questionIndices: number[],
  overrides: Partial<QueueEntry> = {},
): QueueEntry {
  return {
    id,
    threadId,
    text: "> Q\n\nA",
    resources: [],
    references: [],
    position: 1,
    steering: true,
    preparing: false,
    pausedAt: null,
    pauseReason: null,
    origin: "user",
    taskId: null,
    generation: null,
    guest: null,
    questionReply: { sourceItemId, questionIndices },
    createdAt: 100,
    ...overrides,
  };
}

function baseState(queues: ReadonlyMap<string, readonly QueueEntry[]> = new Map()): OrchestrationState {
  return {
    ...EMPTY_STATE,
    threads: new Map([["t1", thread("t1")]]),
    queues,
  };
}

describe("messageQuestions pure conversion and answer building", () => {
  test("preserves distinct optionIndex identity for duplicate option labels and allows custom text", () => {
    const dupQuestion: MessageQuestion = { title: "Pick slot", options: ["Yes", "Yes", "No"] };
    const adapted = messageQuestionToUserInputQuestion(dupQuestion, 2);
    assert.equal(adapted.id, "2");
    assert.equal(adapted.mode, "single");
    assert.equal(adapted.allowOther, true);
    assert.deepEqual(
      adapted.options.map((o) => o.id),
      ["0", "1", "2"],
    );
    assert.equal(parseMessageQuestionOptionIndex(messageQuestionOptionId(1), 3), 1);
    assert.equal(parseMessageQuestionOptionIndex("3", 3), null);
    assert.equal(parseMessageQuestionOptionIndex("-1", 3), null);

    // Selecting the second "Yes" (index 1) after typing inactive "其他" text sends ONLY optionIndex 1.
    let draft = setOtherText(selectSingleOther(EMPTY_QUESTION_DRAFT), "custom note", "single");
    draft = selectSingleOption(draft, messageQuestionOptionId(1));
    assert.equal(isMessageQuestionDraftEdited(dupQuestion, draft), true);

    const built = buildMessageQuestionAnswers([dupQuestion], [0], () => draft);
    assert.deepEqual(built.answers, [{ questionIndex: 0, kind: "option", optionIndex: 1 }]);
    assert.deepEqual(built.tooLongIndices, []);

    // Switching back to "其他" emits custom text without leaking optionIndex.
    const otherDraft = selectSingleOther(draft);
    const builtOther = buildMessageQuestionAnswers([dupQuestion], [0], () => otherDraft);
    assert.deepEqual(builtOther.answers, [{ questionIndex: 0, kind: "text", text: "custom note" }]);

    // Blank "其他" text does not count as edited.
    assert.equal(isMessageQuestionDraftEdited(dupQuestion, selectSingleOther(EMPTY_QUESTION_DRAFT)), false);
  });

  test("handles free-text-only questions, length limits, and original questionIndex ordering", () => {
    const questions: MessageQuestion[] = [
      { title: "Env?", options: ["Staging", "Prod"] },
      { title: "Reason?", options: [] },
      { title: "Owner?", options: [] },
    ];
    const drafts: Record<number, typeof EMPTY_QUESTION_DRAFT> = {
      0: selectSingleOption(EMPTY_QUESTION_DRAFT, "0"),
      1: setFreeText(EMPTY_QUESTION_DRAFT, "  need canary first  "),
      2: setFreeText(EMPTY_QUESTION_DRAFT, "x".repeat(MESSAGE_QUESTION_ANSWER_MAX_LENGTH + 1)),
    };
    // Question 0 is already answered so openIndices only includes [1, 2]; Q0 must never be emitted again.
    const built = buildMessageQuestionAnswers(questions, [2, 1], (idx) => drafts[idx] ?? EMPTY_QUESTION_DRAFT);
    assert.deepEqual(built.answers, [{ questionIndex: 1, kind: "text", text: "need canary first" }]);
    assert.deepEqual(built.tooLongIndices, [2]);

    // Stepper advancement skips already answered open items and never auto-submits on the last question.
    assert.equal(
      nextMessageQuestionAdvanceIndex(questions, [0, 1, 2], 0, (idx) =>
        idx === 1 ? setFreeText(EMPTY_QUESTION_DRAFT, "filled") : EMPTY_QUESTION_DRAFT,
      ),
      2,
    );
    assert.equal(
      nextMessageQuestionAdvanceIndex(questions, [0, 1, 2], 2, () => EMPTY_QUESTION_DRAFT),
      null,
    );
    assert.equal(
      nextMessageQuestionAdvanceIndex(questions, [1], 1, () => EMPTY_QUESTION_DRAFT),
      null,
    );
    assert.equal(resolveMessageQuestionStep([1, 2], 0, [1, 2]), 1);
    assert.equal(resolveMessageQuestionStep([1, 2], 2, [1, 2]), 2);
  });

  test("resolveMessageQuestionTypedDraftText and formatRecoveredMessageQuestionDraft recover only non-empty handwritten text", () => {
    const questions: MessageQuestion[] = [
      { title: "Line 1\nLine 2", options: ["Alpha", "Beta"] },
      { title: "Choice with active other?", options: ["One", "Two"] },
      { title: "Blank other?", options: ["One"] },
      { title: "Notes?", options: [] },
      { title: "Blank notes?", options: [] },
    ];
    // Option selection with stale inactive otherText must NOT recover.
    const optionWithStaleOther = selectSingleOption(setOtherText(EMPTY_QUESTION_DRAFT, "stale other", "single"), "1");
    assert.equal(resolveMessageQuestionTypedDraftText(questions[0], optionWithStaleOther), null);
    // Active "其他" with non-empty text recovers trimmed text.
    const activeOther = setOtherText(
      selectSingleOther(EMPTY_QUESTION_DRAFT),
      "  use custom branch\nwith tests  ",
      "single",
    );
    assert.equal(resolveMessageQuestionTypedDraftText(questions[1], activeOther), "use custom branch\nwith tests");
    // Whitespace-only "其他" or free-text returns null.
    assert.equal(
      resolveMessageQuestionTypedDraftText(
        questions[2],
        setOtherText(selectSingleOther(EMPTY_QUESTION_DRAFT), "  \n ", "single"),
      ),
      null,
    );
    assert.equal(resolveMessageQuestionTypedDraftText(questions[4], setFreeText(EMPTY_QUESTION_DRAFT, "   ")), null);

    const formatted = formatRecoveredMessageQuestionDraft(questions, {
      0: optionWithStaleOther,
      1: activeOther,
      2: setOtherText(selectSingleOther(EMPTY_QUESTION_DRAFT), "   ", "single"),
      3: setFreeText(EMPTY_QUESTION_DRAFT, " ship tomorrow "),
      4: setFreeText(EMPTY_QUESTION_DRAFT, "   "),
    });
    assert.equal(
      formatted,
      "> Choice with active other?\n\nuse custom branch\nwith tests\n\n> Notes?\n\nship tomorrow",
    );

    const multilineQuoted = formatRecoveredMessageQuestionDraft(
      questions,
      { 0: setOtherText(selectSingleOther(EMPTY_QUESTION_DRAFT), "custom alpha", "single") },
      [0],
    );
    assert.equal(multilineQuoted, "> Line 1\n> Line 2\n\ncustom alpha");
  });
});

const Q2: MessageQuestion[] = [
  { title: "Env?", options: ["Staging", "Prod"] },
  { title: "Notes?", options: [] },
];

function setupEndedMixedInFlight(modeA: "handwritten" | "option") {
  const recovered: Array<{ threadId: string; text: string }> = [];
  const store = createMessageQuestionStore(cell, {
    onRecoverDraft(threadId, text) {
      // Store state must already be committed before recovery runs (no re-entrancy / duplicate risk).
      assert.equal(store.draftOf("t1", "item-mix")?.byIndex[1], undefined);
      recovered.push({ threadId, text });
    },
  });
  const group = makeGroup("item-mix", Q2);
  const meta = { threadId: "t1", ...group };
  if (modeA === "handwritten") {
    store.updateDraft(meta, 0, (d) => setOtherText(selectSingleOther(d), "canary cluster", "single"));
  } else {
    store.updateDraft(meta, 0, (d) => selectSingleOption(d, "1"));
  }
  store.updateDraft(meta, 1, (d) => setFreeText(d, "draft B"));
  const entryA = makeQueueReply("mA", "t1", "item-mix", [0], { steering: true });
  const liveEnded = new Map([["t1", makeLiveSession("t1")]]);
  const stateWithA = baseState(new Map([["t1", [entryA]]]));
  store.reconcile(liveEnded, stateWithA);

  // Unsent handwritten B auto-recovers immediately; in-flight A stays silently held (dock is empty).
  assert.deepEqual(recovered, [{ threadId: "t1", text: "> Notes?\n\ndraft B" }]);
  assert.equal(store.draftOf("t1", "item-mix")?.byIndex[1], undefined);
  assert.ok(store.draftOf("t1", "item-mix")?.byIndex[0]);
  assert.deepEqual(selectThreadAndDelegatedMessageQuestions(stateWithA, "t1", "main", liveEnded, store.snapshot()), []);

  // Re-reconciling while A is still in flight must never re-insert B.
  store.reconcile(liveEnded, stateWithA);
  assert.equal(recovered.length, 1);

  return { store, entryA, liveEnded, recovered };
}

describe("messageQuestions store lifecycle, ordering races, and auto-recovery", () => {
  test("double-click lock blocks overlapping indices while allowing disjoint indices in the same group", () => {
    const store = createMessageQuestionStore(cell);
    assert.equal(
      store.beginDispatch({ messageId: "m1", threadId: "t1", sourceItemId: "item-1", questionIndices: [0] }),
      true,
    );
    assert.equal(
      store.beginDispatch({ messageId: "m2", threadId: "t1", sourceItemId: "item-1", questionIndices: [0] }),
      false,
    );
    assert.equal(
      store.beginDispatch({ messageId: "m3", threadId: "t1", sourceItemId: "item-1", questionIndices: [1] }),
      true,
    );
    store.finishDispatch("m1", new Map(), baseState());
    assert.equal(
      store.beginDispatch({ messageId: "m4", threadId: "t1", sourceItemId: "item-1", questionIndices: [0] }),
      true,
    );
  });

  test("handles both turn.steered-before-live.session and live.session-before-turn.steered without spurious recovery", () => {
    // Order 1: turn.steered arrives BEFORE live.session updates answeredIndices.
    const recovered1: Array<{ threadId: string; text: string }> = [];
    const store1 = createMessageQuestionStore(cell, {
      onRecoverDraft: (threadId, text) => recovered1.push({ threadId, text }),
    });
    const group = makeGroup("item-1", Q2);
    const live = new Map([["t1", makeLiveSession("t1", [group])]]);
    const meta = { threadId: "t1", ...group };
    store1.updateDraft(meta, 0, (d) => setOtherText(selectSingleOther(d), "custom env", "single"));
    store1.updateDraft(meta, 1, (d) => setFreeText(d, "later"));
    store1.beginDispatch({ messageId: "m1", threadId: "t1", sourceItemId: "item-1", questionIndices: [0] });

    store1.onTurnSteered("t1", "m1", { sourceItemId: "item-1", questionIndices: [0] }, live, baseState());
    const d1 = deriveMessageQuestionStates({
      threadId: "t1",
      sourceItemId: "item-1",
      questionCount: 2,
      liveGroup: group, // stale liveGroup still has answeredIndices: []
      queue: [],
      dispatching: store1.dispatching(),
      confirmedAnswered: store1.confirmedAnswered(),
    });
    assert.deepEqual([...d1.answered], [0]);
    assert.deepEqual(d1.visible, [1]);
    assert.equal(store1.draftOf("t1", "item-1")?.byIndex[0], undefined);
    assert.equal(store1.draftOf("t1", "item-1")?.byIndex[1]?.text, "later");
    assert.deepEqual(recovered1, []);

    // Order 2: live.session removes group BEFORE turn.steered arrives while handwritten steer is still in flight.
    const recovered2: Array<{ threadId: string; text: string }> = [];
    const store2 = createMessageQuestionStore(cell, {
      onRecoverDraft: (threadId, text) => recovered2.push({ threadId, text }),
    });
    const singleGroup = makeGroup("item-single", [{ title: "Deploy plan?", options: [] }]);
    store2.updateDraft({ threadId: "t1", ...singleGroup }, 0, (d) => setFreeText(d, "ship at midnight"));
    const inFlightQueue = new Map([["t1", [makeQueueReply("m-s", "t1", "item-single", [0], { steering: true })]]]);

    // Live session drops item-single first -> must hold silently without premature composer recovery!
    store2.reconcile(new Map([["t1", makeLiveSession("t1")]]), baseState(inFlightQueue));
    assert.deepEqual(recovered2, []);
    assert.equal(
      selectThreadAndDelegatedMessageQuestions(
        baseState(inFlightQueue),
        "t1",
        "main",
        new Map([["t1", makeLiveSession("t1")]]),
        store2.snapshot(),
      ).length,
      0,
    );

    // Next frame turn.steered arrives -> draft is cleanly deleted with zero composer recovery.
    store2.onTurnSteered(
      "t1",
      "m-s",
      { sourceItemId: "item-single", questionIndices: [0] },
      new Map([["t1", makeLiveSession("t1")]]),
      baseState(),
    );
    assert.equal(store2.draftOf("t1", "item-single"), undefined);
    assert.deepEqual(recovered2, []);
  });

  test("steer_rejected keeps draft while live; when ended, recovers handwritten text and drops option-only", () => {
    const recovered: Array<{ threadId: string; text: string }> = [];
    const store = createMessageQuestionStore(cell, {
      onRecoverDraft: (threadId, text) => recovered.push({ threadId, text }),
    });
    const group = makeGroup("item-1", [{ title: "Env?", options: ["Staging", "Prod"] }]);
    const live = new Map([["t1", makeLiveSession("t1", [group])]]);
    const entry = makeQueueReply("m1", "t1", "item-1", [0], { steering: true });

    // Rejected while still live: option draft stays intact in dock, no recovery.
    store.updateDraft({ threadId: "t1", ...group }, 0, (d) => selectSingleOption(d, "1"));
    store.onQueueRemoved("t1", "m1", entry, "steer_rejected", live, baseState());
    assert.deepEqual(store.draftOf("t1", "item-1")?.byIndex[0]?.optionIds, ["1"]);
    assert.deepEqual(recovered, []);

    // Rejected after turn ended with option-only selection: disappears with zero composer recovery.
    store.onQueueRemoved("t1", "m1", entry, "steer_rejected", new Map([["t1", makeLiveSession("t1")]]), baseState());
    assert.equal(store.draftOf("t1", "item-1"), undefined);
    assert.deepEqual(recovered, []);

    // Rejected after turn ended with active "其他" handwritten text: auto-recovers once into source thread.
    store.updateDraft({ threadId: "t1", ...group }, 0, (d) =>
      setOtherText(selectSingleOther(d), "use eu-west", "single"),
    );
    store.onQueueRemoved("t1", "m1", entry, "steer_rejected", new Map([["t1", makeLiveSession("t1")]]), baseState());
    assert.equal(store.draftOf("t1", "item-1"), undefined);
    assert.deepEqual(recovered, [{ threadId: "t1", text: "> Env?\n\nuse eu-west" }]);
  });

  test("partial in-flight A + handwritten B on turn end: B recovers once; A settles cleanly across confirm, reject, uncertain, and RPC error", () => {
    // Outcome 1: A confirmed via turn.steered -> group deleted cleanly, A not recovered, B never repeats.
    {
      const { store, liveEnded, recovered } = setupEndedMixedInFlight("handwritten");
      store.onTurnSteered("t1", "mA", { sourceItemId: "item-mix", questionIndices: [0] }, liveEnded, baseState());
      assert.equal(store.draftOf("t1", "item-mix"), undefined);
      assert.equal(recovered.length, 1);
    }

    // Outcome 2a: handwritten A definitely rejected via steer_rejected -> A recovers once; B never repeats.
    {
      const { store, entryA, liveEnded, recovered } = setupEndedMixedInFlight("handwritten");
      store.onQueueRemoved("t1", "mA", entryA, "steer_rejected", liveEnded, baseState());
      assert.equal(store.draftOf("t1", "item-mix"), undefined);
      assert.deepEqual(recovered, [
        { threadId: "t1", text: "> Notes?\n\ndraft B" },
        { threadId: "t1", text: "> Env?\n\ncanary cluster" },
      ]);
    }

    // Outcome 2b: option-only A definitely rejected via steer_rejected -> A disappears silently; B never repeats.
    {
      const { store, entryA, liveEnded, recovered } = setupEndedMixedInFlight("option");
      store.onQueueRemoved("t1", "mA", entryA, "steer_rejected", liveEnded, baseState());
      assert.equal(store.draftOf("t1", "item-mix"), undefined);
      assert.deepEqual(recovered, [{ threadId: "t1", text: "> Notes?\n\ndraft B" }]);
    }

    // Outcome 3 (R1): real two-event markSteerUncertain sequence (`queue.steerFailed` then `queue.paused`)
    // must classify the non-steering questionReply entry as uncertain immediately so A is never recovered.
    {
      const { store, entryA, liveEnded, recovered } = setupEndedMixedInFlight("handwritten");
      let state = baseState(new Map([["t1", [entryA]]]));
      const steerFailedEvent: OrchestrationEvent = {
        eventId: "ev-1",
        sequence: 1,
        occurredAt: 250,
        commandId: null,
        type: "queue.steerFailed",
        payload: { threadId: "t1", entryId: entryA.id, position: entryA.position },
      };
      state = applyEventWithChange(state, steerFailedEvent).state;
      // Verify the exact intermediate projection state: steering=false while pausedAt is still null.
      const intermediate = state.queues.get("t1")?.find((e) => e.id === entryA.id);
      assert.ok(intermediate && !intermediate.steering && intermediate.pausedAt === null);
      store.reconcile(liveEnded, state);
      assert.equal(store.draftOf("t1", "item-mix"), undefined);
      assert.deepEqual(recovered, [{ threadId: "t1", text: "> Notes?\n\ndraft B" }]);

      const pausedEvent: OrchestrationEvent = {
        eventId: "ev-2",
        sequence: 2,
        occurredAt: 251,
        commandId: null,
        type: "queue.paused",
        payload: { threadId: "t1", entryIds: [entryA.id], pausedAt: 251, reason: "steer_uncertain" },
      };
      state = applyEventWithChange(state, pausedEvent).state;
      store.reconcile(liveEnded, state);
      assert.equal(store.draftOf("t1", "item-mix"), undefined);
      assert.equal(recovered.length, 1);

      const dismissed = state.queues.get("t1")?.find((e) => e.id === entryA.id);
      const removedEvent: OrchestrationEvent = {
        eventId: "ev-3",
        sequence: 3,
        occurredAt: 260,
        commandId: null,
        type: "queue.removed",
        payload: { threadId: "t1", entryId: entryA.id },
      };
      state = applyEventWithChange(state, removedEvent).state;
      store.onQueueRemoved("t1", entryA.id, dismissed, undefined, liveEnded, state);
      assert.equal(store.draftOf("t1", "item-mix"), undefined);
      assert.equal(recovered.length, 1);
    }

    // Outcome 4: RPC fails (`finishDispatch`) after turn ended before queue entry existed -> handwritten A recovers once.
    {
      const recovered: Array<{ threadId: string; text: string }> = [];
      const store = createMessageQuestionStore(cell, {
        onRecoverDraft: (threadId, text) => recovered.push({ threadId, text }),
      });
      const group = makeGroup("item-rpc", Q2);
      store.updateDraft({ threadId: "t1", ...group }, 1, (d) => setFreeText(d, "typed before rpc error"));
      assert.equal(
        store.beginDispatch({ messageId: "m-rpc", threadId: "t1", sourceItemId: "item-rpc", questionIndices: [1] }),
        true,
      );
      const liveEnded = new Map([["t1", makeLiveSession("t1")]]);
      // Turn ends while RPC is still awaiting response -> silently held, not recovered yet.
      store.reconcile(liveEnded, baseState());
      assert.deepEqual(recovered, []);
      // RPC rejects -> finishDispatch releases lock and recovers handwritten text once.
      store.finishDispatch("m-rpc", liveEnded, baseState());
      assert.equal(store.draftOf("t1", "item-rpc"), undefined);
      assert.deepEqual(recovered, [{ threadId: "t1", text: "> Notes?\n\ntyped before rpc error" }]);
    }
  });

  test("steer_uncertain locks live question until dismissal and never duplicates into composer after restart", () => {
    const recovered: Array<{ threadId: string; text: string }> = [];
    const store = createMessageQuestionStore(cell, {
      onRecoverDraft: (threadId, text) => recovered.push({ threadId, text }),
    });
    const group = makeGroup("item-1", Q2);
    const live = new Map([["t1", makeLiveSession("t1", [group])]]);
    const meta = { threadId: "t1", ...group };
    store.updateDraft(meta, 0, (d) => setOtherText(selectSingleOther(d), "uncertain custom", "single"));
    store.updateDraft(meta, 1, (d) => setFreeText(d, "unsubmitted note"));

    const uncertainEntry = makeQueueReply("m0", "t1", "item-1", [0], {
      steering: false,
      pausedAt: 200,
      pauseReason: "steer_uncertain",
    });
    const stateWithUncertain = baseState(new Map([["t1", [uncertainEntry]]]));
    store.reconcile(live, stateWithUncertain);

    // While live: Q0 is uncertain (locked, not answered, not open), Q1 remains open and editable.
    const derivedLive = deriveMessageQuestionStates({
      threadId: "t1",
      sourceItemId: "item-1",
      questionCount: 2,
      liveGroup: group,
      queue: stateWithUncertain.queues.get("t1"),
      dispatching: store.dispatching(),
      confirmedAnswered: store.confirmedAnswered(),
    });
    assert.equal(derivedLive.answered.has(0), false);
    assert.equal(derivedLive.uncertain.get(0)?.id, "m0");
    assert.deepEqual(derivedLive.open, [1]);

    // Explicit queue.remove while STILL live unlocks Q0 with its draft preserved.
    store.onQueueRemoved("t1", "m0", uncertainEntry, undefined, live, baseState());
    assert.equal(store.draftOf("t1", "item-1")?.byIndex[0]?.otherText, "uncertain custom");
    assert.deepEqual(recovered, []);

    // Simulate Host restart / turn end while Q0 is steer_uncertain and Q1 is unsubmitted handwritten text.
    store.onOrchestrationReset(new Map(), stateWithUncertain, stateWithUncertain.queues);
    store.onLiveReset(new Map(), stateWithUncertain);
    assert.equal(store.draftOf("t1", "item-1"), undefined);
    // Q0 is dropped without composer recovery (visible in timeline queue); Q1 recovers once!
    assert.deepEqual(recovered, [{ threadId: "t1", text: "> Notes?\n\nunsubmitted note" }]);
  });

  test("R2: full orchestration snapshot reset excludes previously queued questionReply indices missing from new snapshot while preserving unsubmitted text and still-queued replies", () => {
    const group = makeGroup("item-1", Q2);
    const liveWithGroup = new Map([["t1", makeLiveSession("t1", [group])]]);
    const liveEnded = new Map([["t1", makeLiveSession("t1")]]);
    const entryA = makeQueueReply("mA", "t1", "item-1", [0], { steering: true });
    const prevState = baseState(new Map([["t1", [entryA]]]));
    const emptyQueueState = baseState();

    // Order 1: orchestration.reset (without entryA) arrives BEFORE live.reset -> A excluded, unsubmitted B recovers.
    {
      const recovered: Array<{ threadId: string; text: string }> = [];
      const store = createMessageQuestionStore(cell, {
        onRecoverDraft: (threadId, text) => recovered.push({ threadId, text }),
      });
      store.updateDraft({ threadId: "t1", ...group }, 0, (d) =>
        setOtherText(selectSingleOther(d), "submitted A", "single"),
      );
      store.updateDraft({ threadId: "t1", ...group }, 1, (d) => setFreeText(d, "unsubmitted B"));

      store.onOrchestrationReset(liveWithGroup, emptyQueueState, prevState.queues);
      // Do not fabricate confirmedAnswered; only drop orphaned submitted draft A while keeping unsubmitted B.
      assert.equal(store.confirmedAnswered().size, 0);
      assert.equal(store.draftOf("t1", "item-1")?.byIndex[0], undefined);
      assert.equal(store.draftOf("t1", "item-1")?.byIndex[1]?.text, "unsubmitted B");
      assert.deepEqual(recovered, []);

      store.onLiveReset(liveEnded, emptyQueueState);
      assert.equal(store.draftOf("t1", "item-1"), undefined);
      assert.deepEqual(recovered, [{ threadId: "t1", text: "> Notes?\n\nunsubmitted B" }]);
    }

    // Order 2: live.reset arrives BEFORE orchestration.reset -> B recovers once on live.reset, A dropped on reset.
    {
      const recovered: Array<{ threadId: string; text: string }> = [];
      const store = createMessageQuestionStore(cell, {
        onRecoverDraft: (threadId, text) => recovered.push({ threadId, text }),
      });
      store.updateDraft({ threadId: "t1", ...group }, 0, (d) =>
        setOtherText(selectSingleOther(d), "submitted A", "single"),
      );
      store.updateDraft({ threadId: "t1", ...group }, 1, (d) => setFreeText(d, "unsubmitted B"));

      store.onLiveReset(liveEnded, prevState);
      assert.deepEqual(recovered, [{ threadId: "t1", text: "> Notes?\n\nunsubmitted B" }]);
      assert.ok(store.draftOf("t1", "item-1")?.byIndex[0]);

      store.onOrchestrationReset(liveEnded, emptyQueueState, prevState.queues);
      assert.equal(store.draftOf("t1", "item-1"), undefined);
      assert.deepEqual(recovered, [{ threadId: "t1", text: "> Notes?\n\nunsubmitted B" }]);
    }

    // Still-queued entry in new snapshot keeps settling normally (e.g. later steer_rejected still recovers handwritten A).
    {
      const recovered: Array<{ threadId: string; text: string }> = [];
      const store = createMessageQuestionStore(cell, {
        onRecoverDraft: (threadId, text) => recovered.push({ threadId, text }),
      });
      store.updateDraft({ threadId: "t1", ...group }, 0, (d) =>
        setOtherText(selectSingleOther(d), "still in flight A", "single"),
      );
      store.updateDraft({ threadId: "t1", ...group }, 1, (d) => setFreeText(d, "unsubmitted B"));

      store.onOrchestrationReset(liveEnded, prevState, prevState.queues);
      assert.deepEqual(recovered, [{ threadId: "t1", text: "> Notes?\n\nunsubmitted B" }]);
      assert.ok(store.draftOf("t1", "item-1")?.byIndex[0]);

      store.onQueueRemoved("t1", entryA.id, entryA, "steer_rejected", liveEnded, emptyQueueState);
      assert.equal(store.draftOf("t1", "item-1"), undefined);
      assert.deepEqual(recovered, [
        { threadId: "t1", text: "> Notes?\n\nunsubmitted B" },
        { threadId: "t1", text: "> Env?\n\nstill in flight A" },
      ]);
    }
  });

  test("multi-group recovery preserves ordinal order; option-only, delete, rollback, archive, and clear never write drafts", () => {
    const recovered: Array<{ threadId: string; text: string }> = [];
    const store = createMessageQuestionStore(cell, {
      onRecoverDraft: (threadId, text) => recovered.push({ threadId, text }),
    });
    const g1 = makeGroup("item-1", [{ title: "First?", options: [] }], { ordinal: 2 });
    const g2 = makeGroup("item-2", [{ title: "Second?", options: ["A", "B"] }], { ordinal: 5 });
    const g3 = makeGroup("item-3", [{ title: "Option only?", options: ["X", "Y"] }], { ordinal: 6 });
    const live = new Map([["t1", makeLiveSession("t1", [g1, g2, g3])]]);

    // Edit g2 BEFORE g1 to prove recovery sorts by ordinal ASC rather than Map insertion order.
    store.updateDraft({ threadId: "t1", ...g2 }, 0, (d) => setOtherText(selectSingleOther(d), "second text", "single"));
    store.updateDraft({ threadId: "t1", ...g1 }, 0, (d) => setFreeText(d, "first text"));
    store.updateDraft({ threadId: "t1", ...g3 }, 0, (d) => selectSingleOption(d, "0"));

    // Active collapse keys only track live groups.
    assert.equal(collectActiveMessageQuestionTargetKeys(live).has(messageQuestionTargetKey("t1", "item-2")), true);
    assert.equal(collectActiveMessageQuestionTargetKeys(new Map()).size, 0);

    // Turn ends: g1 & g2 recover in ordinal order as one combined call; option-only g3 vanishes silently.
    store.reconcile(new Map([["t1", makeLiveSession("t1")]]), baseState());
    assert.equal(store.drafts().size, 0);
    assert.deepEqual(recovered, [{ threadId: "t1", text: "> First?\n\nfirst text\n\n> Second?\n\nsecond text" }]);
    recovered.length = 0;

    // Rollback past ordinal drops draft without recovery; rollback after ordinal leaves it alone.
    store.updateDraft({ threadId: "t1", ...g2 }, 0, (d) =>
      setOtherText(selectSingleOther(d), "keep or drop", "single"),
    );
    store.onThreadRolledBack("t1", 6);
    assert.ok(store.draftOf("t1", "item-2"));
    store.onThreadRolledBack("t1", 5);
    assert.equal(store.draftOf("t1", "item-2"), undefined);
    store.reconcile(new Map(), baseState());
    assert.deepEqual(recovered, []);

    // Archived thread drops drafts without recovery.
    store.updateDraft({ threadId: "t1", ...g1 }, 0, (d) => setFreeText(d, "archived draft"));
    const archivedState: OrchestrationState = {
      ...EMPTY_STATE,
      threads: new Map([["t1", thread("t1", { archivedAt: 500 })]]),
    };
    store.reconcile(new Map(), archivedState);
    assert.equal(store.drafts().size, 0);
    assert.deepEqual(recovered, []);

    // Thread deletion drops drafts without recovery.
    store.updateDraft({ threadId: "t1", ...g1 }, 0, (d) => setFreeText(d, "deleted draft"));
    store.beginDispatch({ messageId: "m1", threadId: "t1", sourceItemId: "item-1", questionIndices: [0] });
    store.onThreadDeleted("t1");
    assert.equal(store.drafts().size, 0);
    assert.equal(store.dispatching().size, 0);
    store.reconcile(new Map(), EMPTY_STATE);
    assert.deepEqual(recovered, []);

    // Device switch / clear drops everything without recovery.
    store.updateDraft({ threadId: "t1", ...g1 }, 0, (d) => setFreeText(d, "other device draft"));
    store.clear();
    assert.equal(store.drafts().size, 0);
    assert.equal(store.confirmedAnswered().size, 0);
    store.onLiveReset(new Map(), EMPTY_STATE);
    assert.deepEqual(recovered, []);
  });

  test("main/side isolation and delegated question routing recover handwritten drafts strictly to child thread", () => {
    const parent = thread("parent");
    const hiddenChild = thread("child-hidden", {
      origin: "delegation",
      parentThreadId: "parent",
      rootThreadId: "parent",
      depth: 1,
    });
    const promotedChild = thread("child-promoted", {
      origin: "delegation",
      parentThreadId: "parent",
      rootThreadId: "parent",
      depth: 1,
      promotedAt: 50,
    });
    const makeTask = (id: string, childThreadId: string, status: Task["status"] = "running"): Task => ({
      id,
      requesterThreadId: "parent",
      childThreadId,
      title: `Task ${id}`,
      task: "work",
      context: null,
      projectId: null,
      target: parent.model,
      contextMode: "task_only",
      permissionMode: "ask",
      writeScope: null,
      scopeCheck: null,
      source: "agent",
      status,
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
      completedAt: status === "completed" ? 20 : null,
    });
    const makeTurn = (
      id: string,
      threadId: string,
      taskId: string,
      requestedBy: Turn["requestedBy"] = "agent",
    ): Turn => ({
      workspaceId: "ws-1",
      workspaceVersion: 1,
      id,
      threadId,
      ordinal: 1,
      status: "running",
      requestedBy,
      model: parent.model,
      freshContext: false,
      undoneAt: null,
      handoff: null,
      checklist: null,
      taskId,
      generation: 1,
      guest: null,
      nativeTurnId: "n1",
      interruptRequestedAt: null,
      error: null,
      usage: null,
      createdAt: 1,
      startedAt: 1,
      completedAt: null,
    });

    const hiddenTask = makeTask("task-h", "child-hidden");
    const promotedTask = makeTask("task-p", "child-promoted");
    const state: OrchestrationState = {
      ...EMPTY_STATE,
      threads: new Map([
        ["parent", parent],
        ["child-hidden", hiddenChild],
        ["child-promoted", promotedChild],
      ]),
      tasks: new Map([
        ["task-h", hiddenTask],
        ["task-p", promotedTask],
      ]),
      activeTurns: new Map([
        ["child-hidden", makeTurn("turn-h", "child-hidden", "task-h")],
        ["child-promoted", makeTurn("turn-p", "child-promoted", "task-p")],
      ]),
    };

    const gHidden = makeGroup("item-h", [{ title: "Hidden Q", options: ["OK"] }], { turnId: "turn-h", ordinal: 2 });
    const gPromoted = makeGroup("item-p", [{ title: "Promoted Q", options: ["OK"] }], { turnId: "turn-p", ordinal: 3 });
    const live = new Map([
      ["child-hidden", makeLiveSession("child-hidden", [gHidden])],
      ["child-promoted", makeLiveSession("child-promoted", [gPromoted])],
    ]);
    const recovered: Array<{ threadId: string; text: string }> = [];
    const store = createMessageQuestionStore(cell, {
      onRecoverDraft: (threadId, text) => recovered.push({ threadId, text }),
    });

    // Main pane sees hidden delegated question (targeting child-hidden, NOT parent), never promoted child's question.
    const mainItems = selectThreadAndDelegatedMessageQuestions(state, "parent", "main", live, store.snapshot());
    assert.equal(mainItems.length, 1);
    assert.equal(mainItems[0]!.id, messageQuestionDockId("child-hidden", "item-h"));
    assert.equal(mainItems[0]!.threadId, "child-hidden");
    assert.equal(mainItems[0]!.delegatedBy?.id, "task-h");

    // Side pane NEVER bubbles delegated children.
    assert.deepEqual(selectThreadAndDelegatedMessageQuestions(state, "parent", "side", live, store.snapshot()), []);
    // Child's own side pane shows its own question without delegatedBy.
    const childSide = selectThreadAndDelegatedMessageQuestions(state, "child-hidden", "side", live, store.snapshot());
    assert.equal(childSide.length, 1);
    assert.equal(childSide[0]!.delegatedBy, undefined);

    // Manual user turn in a hidden child must NOT bubble to parent.
    const manualUserTurnState: OrchestrationState = {
      ...state,
      activeTurns: new Map([["child-hidden", makeTurn("turn-h", "child-hidden", "task-h", "user")]]),
    };
    assert.deepEqual(
      selectThreadAndDelegatedMessageQuestions(manualUserTurnState, "parent", "main", live, store.snapshot()),
      [],
    );

    // When hidden child's turn ends with active "其他" handwritten text, the dock disappears immediately and
    // auto-recovery targets `child-hidden` strictly (NEVER writing to `parent`).
    store.updateDraft({ threadId: "child-hidden", ...gHidden }, 0, (d) =>
      setOtherText(selectSingleOther(d), "child follow-up note", "single"),
    );
    const finishedState: OrchestrationState = {
      ...state,
      tasks: new Map([
        ["task-h", makeTask("task-h", "child-hidden", "completed")],
        ["task-p", promotedTask],
      ]),
      activeTurns: new Map(),
    };
    store.reconcile(new Map(), finishedState);
    assert.deepEqual(
      selectThreadAndDelegatedMessageQuestions(finishedState, "parent", "main", new Map(), store.snapshot()),
      [],
    );
    assert.deepEqual(
      selectThreadAndDelegatedMessageQuestions(finishedState, "child-hidden", "main", new Map(), store.snapshot()),
      [],
    );
    assert.deepEqual(recovered, [{ threadId: "child-hidden", text: "> Hidden Q\n\nchild follow-up note" }]);
  });
});
