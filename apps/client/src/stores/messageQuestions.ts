// Pure client state and business rules for provider-agnostic message-attached structured questions
// (`LiveSession.messageQuestions` + `thread.replyMessageQuestion`). Zero NSH imports so node:test
// covers every lifecycle, ordering, delegation-routing, and expiry transition directly.
import {
  MESSAGE_QUESTION_ANSWER_MAX_LENGTH,
  type ActiveMessageQuestionGroup,
  type LiveSession,
  type MessageQuestion,
  type MessageQuestionAnswerItem,
  type QueueEntry,
  type QuestionReplyRef,
  type Task,
  type UserInputQuestion,
} from "@suco/protocol/client";
import { isQuestionReplyEntry } from "./conversation.ts";
import type { OrchestrationState } from "./orchestrationState.ts";
import {
  EMPTY_QUESTION_DRAFT,
  EPHEMERAL_DOCK_PRIORITY,
  isQuestionAnswered,
  messageQuestionTargetKey,
  type EphemeralMessageQuestionDockItem,
  type QuestionDraft,
} from "./promptDock.ts";
import type { PromptPane } from "./requestSpecs.ts";
import { activeReturnRootOf, isDelegated } from "./sidebarModel.ts";

/** Inject NSH signals at the runtime boundary so state transitions stay testable without a renderer. */
type CellFactory = <T>(initial: T) => { (): T; set(value: T): void };

/** Stable composite key isolating message-question state strictly by `(threadId, sourceItemId)`. */
export function messageQuestionGroupKey(threadId: string, sourceItemId: string): string {
  return JSON.stringify([threadId, sourceItemId]);
}

/** Unique dock queue ID that can never collide with a `RuntimeRequest` UUID. */
export function messageQuestionDockId(threadId: string, sourceItemId: string): string {
  return `mq:${messageQuestionGroupKey(threadId, sourceItemId)}`;
}

/** Stable index-based option ID so duplicate option labels remain completely distinct. */
export function messageQuestionOptionId(optionIndex: number): string {
  return String(optionIndex);
}

/** Parses an option ID back to a valid 0-based index within `[0, optionCount)`, or `null`. */
export function parseMessageQuestionOptionIndex(optionId: string | undefined, optionCount: number): number | null {
  if (optionId === undefined || !/^(?:0|[1-9]\d*)$/.test(optionId)) return null;
  const idx = Number(optionId);
  return Number.isSafeInteger(idx) && idx >= 0 && idx < optionCount ? idx : null;
}

/** Adapts one `MessageQuestion` (at its original 0-based `questionIndex`) to the shared `QuestionFields` shape. */
export function messageQuestionToUserInputQuestion(
  question: MessageQuestion,
  questionIndex: number,
): UserInputQuestion {
  const hasOptions = question.options.length > 0;
  return {
    id: String(questionIndex),
    header: null,
    question: question.title,
    mode: hasOptions ? "single" : "text",
    options: question.options.map((label, optionIndex) => ({
      id: messageQuestionOptionId(optionIndex),
      label,
    })),
    allowOther: hasOptions,
    isSecret: false,
    required: false,
  };
}

/** True when `draft` holds a valid non-empty selection or free-text reply for `question`. */
export function isMessageQuestionDraftEdited(
  question: MessageQuestion | undefined,
  draft: QuestionDraft | undefined,
): boolean {
  if (!question || !draft) return false;
  return isQuestionAnswered(messageQuestionToUserInputQuestion(question, 0), draft);
}

export interface BuiltMessageQuestionAnswers {
  readonly answers: MessageQuestionAnswerItem[];
  /** Original 0-based indices whose trimmed text exceeds `MESSAGE_QUESTION_ANSWER_MAX_LENGTH`. */
  readonly tooLongIndices: number[];
}

/**
 * Builds protocol-valid `MessageQuestionAnswerItem[]` strictly from `openIndices` (never repeating
 * answered, in-flight, or uncertain indices), ordered by ascending original `questionIndex`.
 * In option mode, only the active choice is emitted so inactive preserved `otherText` never leaks.
 */
export function buildMessageQuestionAnswers(
  questions: readonly MessageQuestion[],
  openIndices: readonly number[],
  getDraft: (questionIndex: number) => QuestionDraft,
): BuiltMessageQuestionAnswers {
  const ordered = [...new Set(openIndices)].toSorted((a, b) => a - b);
  const answers: MessageQuestionAnswerItem[] = [];
  const tooLongIndices: number[] = [];

  for (const questionIndex of ordered) {
    const question = questions[questionIndex];
    if (!question) continue;
    const draft = getDraft(questionIndex);
    if (question.options.length === 0) {
      const trimmed = draft.text.trim();
      if (trimmed.length === 0) continue;
      if (trimmed.length > MESSAGE_QUESTION_ANSWER_MAX_LENGTH) {
        tooLongIndices.push(questionIndex);
        continue;
      }
      answers.push({ questionIndex, kind: "text", text: trimmed });
      continue;
    }
    if (draft.otherSelected) {
      const trimmed = draft.otherText.trim();
      if (trimmed.length === 0) continue;
      if (trimmed.length > MESSAGE_QUESTION_ANSWER_MAX_LENGTH) {
        tooLongIndices.push(questionIndex);
        continue;
      }
      answers.push({ questionIndex, kind: "text", text: trimmed });
      continue;
    }
    if (draft.optionIds.length === 1) {
      const optionIndex = parseMessageQuestionOptionIndex(draft.optionIds[0], question.options.length);
      if (optionIndex !== null) {
        answers.push({ questionIndex, kind: "option", optionIndex });
      }
    }
  }

  return { answers, tooLongIndices };
}

function quoteMarkdownLines(value: string): string {
  const lines = value.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
  if (lines.length > 1 && lines.at(-1) === "") lines.pop();
  return lines.map((line) => (line.length > 0 ? `> ${line}` : ">")).join("\n");
}

/**
 * Resolves unsent handwritten text for one message question (free-text reply or active "其他" custom text).
 * Preset option selections and blank/whitespace drafts return `null` so they disappear cleanly on turn end.
 */
export function resolveMessageQuestionTypedDraftText(
  question: MessageQuestion | undefined,
  draft: QuestionDraft | undefined,
): string | null {
  if (!question || !draft) return null;
  if (question.options.length === 0) {
    const trimmed = draft.text.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  if (draft.otherSelected) {
    const trimmed = draft.otherText.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  return null;
}

/**
 * Formats unsent handwritten replies from one ended question group into quoted Markdown blocks in ascending
 * original `questionIndex` order for automatic recovery into the source thread's ordinary composer draft.
 */
export function formatRecoveredMessageQuestionDraft(
  questions: readonly MessageQuestion[],
  byIndex: Readonly<Record<number, QuestionDraft>>,
  includeIndices?: readonly number[],
): string {
  const indices =
    includeIndices !== undefined ? [...new Set(includeIndices)].toSorted((a, b) => a - b) : questions.map((_, i) => i);
  const blocks: string[] = [];
  for (const i of indices) {
    const question = questions[i];
    if (!question) continue;
    const typedText = resolveMessageQuestionTypedDraftText(
      question,
      Object.hasOwn(byIndex, i) ? byIndex[i] : undefined,
    );
    if (typedText === null) continue;
    blocks.push(`${quoteMarkdownLines(question.title)}\n\n${typedText}`);
  }
  return blocks.join("\n\n");
}

/**
 * Resolves the focused original 0-based `questionIndex` among `visibleIndices`:
 * preserves `preferredIndex` if still visible, otherwise picks the first `open` index or first visible index.
 */
export function resolveMessageQuestionStep(
  visibleIndices: readonly number[],
  preferredIndex: number,
  openIndices: readonly number[],
): number {
  if (visibleIndices.includes(preferredIndex)) return preferredIndex;
  for (const idx of openIndices) {
    if (visibleIndices.includes(idx)) return idx;
  }
  return visibleIndices[0] ?? 0;
}

/**
 * Next original `questionIndex` after picking a preset option on a multi-question group:
 * prefers the first unanswered open question after `currentIndex`, falling back to the next open index.
 * Never auto-submits; returns `null` when only 1 open question exists or on the last open question.
 */
export function nextMessageQuestionAdvanceIndex(
  questions: readonly MessageQuestion[],
  openIndices: readonly number[],
  currentIndex: number,
  getDraft: (questionIndex: number) => QuestionDraft,
): number | null {
  const pos = openIndices.indexOf(currentIndex);
  if (openIndices.length <= 1 || pos < 0 || pos >= openIndices.length - 1) return null;
  for (let i = pos + 1; i < openIndices.length; i++) {
    const qIdx = openIndices[i]!;
    if (!isMessageQuestionDraftEdited(questions[qIdx], getDraft(qIdx))) return qIdx;
  }
  return openIndices[pos + 1]!;
}

/** Client-local memory draft for one `(threadId, sourceItemId)` message-question group. */
export interface MessageQuestionGroupDraft {
  readonly threadId: string;
  readonly sourceItemId: string;
  readonly turnId: string;
  readonly ordinal: number;
  readonly questions: readonly MessageQuestion[];
  /** Focused original 0-based `questionIndex`. */
  readonly stepIndex: number;
  /** Drafts keyed strictly by original 0-based `questionIndex`. */
  readonly byIndex: Readonly<Record<number, QuestionDraft>>;
}

/** Local synchronous lock for a `thread.replyMessageQuestion` RPC before orchestration stream catches up. */
export interface PendingMessageQuestionDispatch {
  readonly messageId: string;
  readonly threadId: string;
  readonly sourceItemId: string;
  readonly questionIndices: readonly number[];
}

export interface MessageQuestionStoreSnapshot {
  readonly drafts: ReadonlyMap<string, MessageQuestionGroupDraft>;
  readonly dispatching: ReadonlyMap<string, PendingMessageQuestionDispatch>;
  readonly confirmedAnswered: ReadonlyMap<string, ReadonlySet<number>>;
}

export interface DerivedMessageQuestionStates {
  readonly answered: ReadonlySet<number>;
  readonly inFlight: ReadonlySet<number>;
  readonly uncertain: ReadonlyMap<number, QueueEntry>;
  readonly open: number[];
  /** Original 0-based indices that are not confirmed answered (`open`, `inFlight`, or `uncertain`). */
  readonly visible: number[];
}

/**
 * Derives per-question status directly from authoritative `liveGroup`, `orchestration.queues`, and
 * transient local dispatch/confirmation bridges — never storing duplicate status flags.
 */
export function deriveMessageQuestionStates(input: {
  threadId: string;
  sourceItemId: string;
  questionCount: number;
  liveGroup: ActiveMessageQuestionGroup | undefined;
  queue: readonly QueueEntry[] | undefined;
  dispatching: ReadonlyMap<string, PendingMessageQuestionDispatch>;
  confirmedAnswered: ReadonlyMap<string, ReadonlySet<number>>;
}): DerivedMessageQuestionStates {
  const key = messageQuestionGroupKey(input.threadId, input.sourceItemId);
  const answered = new Set<number>(input.liveGroup?.answeredIndices ?? []);
  const confirmed = input.confirmedAnswered.get(key);
  if (confirmed) {
    for (const idx of confirmed) answered.add(idx);
  }

  const inFlight = new Set<number>();
  const uncertain = new Map<number, QueueEntry>();

  for (const pending of input.dispatching.values()) {
    if (pending.threadId !== input.threadId || pending.sourceItemId !== input.sourceItemId) continue;
    for (const idx of pending.questionIndices) {
      if (!answered.has(idx)) inFlight.add(idx);
    }
  }

  for (const entry of input.queue ?? []) {
    if (!isQuestionReplyEntry(entry) || entry.questionReply!.sourceItemId !== input.sourceItemId) continue;
    for (const idx of entry.questionReply!.questionIndices) {
      if (answered.has(idx)) continue;
      if (entry.steering) {
        inFlight.add(idx);
      } else {
        if (!inFlight.has(idx)) uncertain.set(idx, entry);
      }
    }
  }

  const open: number[] = [];
  const visible: number[] = [];
  for (let i = 0; i < input.questionCount; i++) {
    if (answered.has(i)) continue;
    visible.push(i);
    if (!inFlight.has(i) && !uncertain.has(i)) open.push(i);
  }

  return { answered, inFlight, uncertain, open, visible };
}

/**
 * Resolves the active delegated task owning `childThreadId`'s live message question on `turnId`,
 * enforcing the exact same visibility and authority boundaries as `delegatedRequestTask`.
 */
export function delegatedMessageQuestionTask(
  state: OrchestrationState,
  childThreadId: string,
  turnId: string,
): Task | null {
  const child = state.threads.get(childThreadId);
  if (!child || child.archivedAt !== null || !isDelegated(child)) return null;
  const turn = state.activeTurns.get(child.id);
  if (
    !turn ||
    turn.id !== turnId ||
    turn.status !== "running" ||
    turn.interruptRequestedAt !== null ||
    turn.requestedBy === "user" ||
    !turn.taskId
  ) {
    return null;
  }
  const task = state.tasks.get(turn.taskId);
  if (
    !task ||
    task.status !== "running" ||
    task.childThreadId !== child.id ||
    task.requesterThreadId !== child.parentThreadId
  ) {
    return null;
  }
  return turn.generation != null && turn.generation !== task.generation ? null : task;
}

function findLiveGroup(
  liveSessions: ReadonlyMap<string, LiveSession>,
  threadId: string,
  sourceItemId: string,
): ActiveMessageQuestionGroup | undefined {
  return liveSessions.get(threadId)?.messageQuestions?.find((g) => g.sourceItemId === sourceItemId);
}

function collectQuestionReplyIndices(
  queues: ReadonlyMap<string, readonly QueueEntry[]> | undefined,
): Map<string, Set<number>> {
  const byGroup = new Map<string, Set<number>>();
  if (!queues) return byGroup;
  for (const [threadId, entries] of queues) {
    for (const entry of entries) {
      if (!isQuestionReplyEntry(entry)) continue;
      const key = messageQuestionGroupKey(threadId, entry.questionReply!.sourceItemId);
      let set = byGroup.get(key);
      if (!set) {
        set = new Set();
        byGroup.set(key, set);
      }
      for (const idx of entry.questionReply!.questionIndices) set.add(idx);
    }
  }
  return byGroup;
}

/**
 * Selects live answerable message-question dock items strictly from `liveSessions.messageQuestions`
 * (never from history replay; ended groups disappear immediately while handwritten drafts auto-recover).
 */
export function selectThreadAndDelegatedMessageQuestions(
  state: OrchestrationState,
  threadId: string,
  pane: PromptPane,
  liveSessions: ReadonlyMap<string, LiveSession>,
  snapshot: MessageQuestionStoreSnapshot,
): EphemeralMessageQuestionDockItem[] {
  const items: EphemeralMessageQuestionDockItem[] = [];
  const seenKeys = new Set<string>();

  const pushLiveGroup = (ownerThreadId: string, group: ActiveMessageQuestionGroup, delegatedBy?: Task) => {
    const key = messageQuestionGroupKey(ownerThreadId, group.sourceItemId);
    if (seenKeys.has(key)) return;
    const derived = deriveMessageQuestionStates({
      threadId: ownerThreadId,
      sourceItemId: group.sourceItemId,
      questionCount: group.questions.length,
      liveGroup: group,
      queue: state.queues.get(ownerThreadId),
      dispatching: snapshot.dispatching,
      confirmedAnswered: snapshot.confirmedAnswered,
    });
    if (derived.visible.length === 0) return;
    seenKeys.add(key);
    items.push({
      source: "ephemeral",
      kind: "message_question",
      id: messageQuestionDockId(ownerThreadId, group.sourceItemId),
      threadId: ownerThreadId,
      sourceItemId: group.sourceItemId,
      turnId: group.turnId,
      questions: group.questions,
      ...(delegatedBy ? { delegatedBy } : {}),
      blocking: false,
      priority: EPHEMERAL_DOCK_PRIORITY,
      ordinal: group.ordinal,
    });
  };

  // 1. Own live message questions.
  const ownThread = state.threads.get(threadId);
  if (ownThread && ownThread.archivedAt === null) {
    for (const group of liveSessions.get(threadId)?.messageQuestions ?? []) {
      pushLiveGroup(threadId, group);
    }
  }

  // 2. Delegated live message questions (main pane only, strictly via active hidden return chain).
  if (pane === "main") {
    for (const [childId, session] of liveSessions) {
      if (childId === threadId || !session.messageQuestions?.length) continue;
      for (const group of session.messageQuestions) {
        const task = delegatedMessageQuestionTask(state, childId, group.turnId);
        if (!task || !activeReturnRootOf(state, task, threadId, true)) continue;
        pushLiveGroup(childId, group, task);
      }
    }
  }

  return items;
}

/** Collects target keys of all live message-question groups for collapse-state pruning. */
export function collectActiveMessageQuestionTargetKeys(
  liveSessions: ReadonlyMap<string, LiveSession>,
): ReadonlySet<string> {
  const keys = new Set<string>();
  for (const [threadId, session] of liveSessions) {
    for (const group of session.messageQuestions ?? []) {
      keys.add(messageQuestionTargetKey(threadId, group.sourceItemId));
    }
  }
  return keys;
}

/** Minimal immutable metadata needed to anchor a group draft while live. */
export interface MessageQuestionGroupMeta {
  readonly threadId: string;
  readonly sourceItemId: string;
  readonly turnId: string;
  readonly ordinal: number;
  readonly questions: readonly MessageQuestion[];
}

export interface MessageQuestionStoreOptions {
  /** Called once per source thread when unsent handwritten text auto-recovers after a question group ends. */
  readonly onRecoverDraft?: (threadId: string, text: string) => void;
}

/**
 * Pure signal-backed store owning ONLY client-local message-question memory:
 * - in-memory drafts keyed by `(threadId, sourceItemId, originalQuestionIndex)`
 * - transient synchronous dispatch locks prior to orchestration stream catch-up
 * - transient `turn.steered` confirmation bridge prior to `live.session` update
 */
export function createMessageQuestionStore(cell: CellFactory, options?: MessageQuestionStoreOptions) {
  const drafts = cell<ReadonlyMap<string, MessageQuestionGroupDraft>>(new Map());
  const dispatching = cell<ReadonlyMap<string, PendingMessageQuestionDispatch>>(new Map());
  const confirmedAnswered = cell<ReadonlyMap<string, ReadonlySet<number>>>(new Map());

  function snapshot(): MessageQuestionStoreSnapshot {
    return {
      drafts: drafts(),
      dispatching: dispatching(),
      confirmedAnswered: confirmedAnswered(),
    };
  }

  function draftOf(threadId: string, sourceItemId: string): MessageQuestionGroupDraft | undefined {
    return drafts().get(messageQuestionGroupKey(threadId, sourceItemId));
  }

  function setStepIndex(group: MessageQuestionGroupMeta, questionIndex: number): void {
    const key = messageQuestionGroupKey(group.threadId, group.sourceItemId);
    const prevMap = drafts();
    const prev = prevMap.get(key);
    const clamped = Math.max(0, Math.min(questionIndex, Math.max(0, group.questions.length - 1)));
    if (prev && prev.stepIndex === clamped) return;
    const next = new Map(prevMap);
    next.set(
      key,
      prev
        ? { ...prev, stepIndex: clamped }
        : {
            threadId: group.threadId,
            sourceItemId: group.sourceItemId,
            turnId: group.turnId,
            ordinal: group.ordinal,
            questions: group.questions,
            stepIndex: clamped,
            byIndex: {},
          },
    );
    drafts.set(next);
  }

  function updateDraft(
    group: MessageQuestionGroupMeta,
    questionIndex: number,
    updater: (prev: QuestionDraft) => QuestionDraft,
  ): void {
    if (questionIndex < 0 || questionIndex >= group.questions.length) return;
    const key = messageQuestionGroupKey(group.threadId, group.sourceItemId);
    const prevMap = drafts();
    const prev = prevMap.get(key);
    const prevDraft =
      prev && Object.hasOwn(prev.byIndex, questionIndex) ? prev.byIndex[questionIndex]! : EMPTY_QUESTION_DRAFT;
    const updated = updater(prevDraft);
    const nextMap = new Map(prevMap);
    nextMap.set(key, {
      threadId: group.threadId,
      sourceItemId: group.sourceItemId,
      turnId: group.turnId,
      ordinal: group.ordinal,
      questions: group.questions,
      stepIndex: prev?.stepIndex ?? questionIndex,
      byIndex: { ...prev?.byIndex, [questionIndex]: updated },
    });
    drafts.set(nextMap);
  }

  function deleteDispatching(messageId: string): void {
    const prevMap = dispatching();
    if (!prevMap.has(messageId)) return;
    const nextMap = new Map(prevMap);
    nextMap.delete(messageId);
    dispatching.set(nextMap);
  }

  function removeDraftIndices(key: string, indices: readonly number[]): void {
    if (indices.length === 0) return;
    const prevDrafts = drafts();
    const existing = prevDrafts.get(key);
    if (!existing) return;
    const target = new Set(indices);
    const nextByIndex: Record<number, QuestionDraft> = {};
    let changed = false;
    for (const rawKey of Object.keys(existing.byIndex)) {
      const idx = Number(rawKey);
      if (target.has(idx)) {
        changed = true;
        continue;
      }
      nextByIndex[idx] = existing.byIndex[idx]!;
    }
    if (!changed) return;
    const nextDrafts = new Map(prevDrafts);
    nextDrafts.set(key, { ...existing, byIndex: nextByIndex });
    drafts.set(nextDrafts);
  }

  function beginDispatch(entry: PendingMessageQuestionDispatch): boolean {
    if (entry.questionIndices.length === 0) return false;
    const prevMap = dispatching();
    if (prevMap.has(entry.messageId)) return false;
    const incoming = new Set(entry.questionIndices);
    for (const existing of prevMap.values()) {
      if (existing.threadId !== entry.threadId || existing.sourceItemId !== entry.sourceItemId) continue;
      if (existing.questionIndices.some((idx) => incoming.has(idx))) return false;
    }
    const nextMap = new Map(prevMap);
    nextMap.set(entry.messageId, { ...entry, questionIndices: [...entry.questionIndices] });
    dispatching.set(nextMap);
    return true;
  }

  function reconcile(
    liveSessions: ReadonlyMap<string, LiveSession>,
    state: Pick<OrchestrationState, "threads" | "queues">,
  ): void {
    const curDispatching = dispatching();
    let nextDispatching: Map<string, PendingMessageQuestionDispatch> | null = null;
    for (const [messageId, pending] of curDispatching) {
      const thread = state.threads.get(pending.threadId);
      if (!thread || thread.archivedAt !== null) {
        nextDispatching ??= new Map(curDispatching);
        nextDispatching.delete(messageId);
        continue;
      }
      const liveGroup = findLiveGroup(liveSessions, pending.threadId, pending.sourceItemId);
      if (liveGroup && pending.questionIndices.every((idx) => liveGroup.answeredIndices.includes(idx))) {
        nextDispatching ??= new Map(curDispatching);
        nextDispatching.delete(messageId);
      }
    }
    const effectiveDispatching = nextDispatching ?? curDispatching;
    if (nextDispatching) dispatching.set(nextDispatching);

    const curConfirmed = confirmedAnswered();
    let nextConfirmed: Map<string, ReadonlySet<number>> | null = null;
    for (const [key] of curConfirmed) {
      const [tid, itemId] = JSON.parse(key) as [string, string];
      if (!findLiveGroup(liveSessions, tid, itemId)) {
        nextConfirmed ??= new Map(curConfirmed);
        nextConfirmed.delete(key);
      }
    }
    const effectiveConfirmed = nextConfirmed ?? curConfirmed;
    if (nextConfirmed) confirmedAnswered.set(nextConfirmed);

    const curDrafts = drafts();
    let nextDrafts: Map<string, MessageQuestionGroupDraft> | null = null;
    const ensureNextDrafts = () => (nextDrafts ??= new Map(curDrafts));
    const recoveredGroups: Array<{ threadId: string; ordinal: number; sourceItemId: string; text: string }> = [];

    for (const [key, draft] of curDrafts) {
      const thread = state.threads.get(draft.threadId);
      if (!thread || thread.archivedAt !== null) {
        ensureNextDrafts().delete(key);
        continue;
      }
      const liveGroup = findLiveGroup(liveSessions, draft.threadId, draft.sourceItemId);
      const derived = deriveMessageQuestionStates({
        threadId: draft.threadId,
        sourceItemId: draft.sourceItemId,
        questionCount: liveGroup?.questions.length ?? draft.questions.length,
        liveGroup,
        queue: state.queues.get(draft.threadId),
        dispatching: effectiveDispatching,
        confirmedAnswered: effectiveConfirmed,
      });

      const questions = liveGroup?.questions ?? draft.questions;
      const cleanedByIndex: Record<number, QuestionDraft> = {};
      const recoverableIndices: number[] = [];
      let byIndexChanged = false;
      const indices = Object.keys(draft.byIndex)
        .map(Number)
        .toSorted((a, b) => a - b);

      for (const idx of indices) {
        const value = draft.byIndex[idx]!;
        if (derived.answered.has(idx)) {
          byIndexChanged = true;
          continue;
        }
        if (!liveGroup) {
          if (derived.uncertain.has(idx)) {
            // Uncertain replies remain visible in the timeline queue with an explicit dismiss control.
            byIndexChanged = true;
            continue;
          }
          if (derived.inFlight.has(idx)) {
            // Hold silently until settled by `turn.steered`, `steer_rejected`, `steer_uncertain`, or RPC failure.
            cleanedByIndex[idx] = value;
            continue;
          }
          if (resolveMessageQuestionTypedDraftText(questions[idx], value) !== null) {
            recoverableIndices.push(idx);
          }
          byIndexChanged = true;
          continue;
        }
        cleanedByIndex[idx] = value;
      }

      if (liveGroup) {
        if (derived.visible.length === 0) {
          ensureNextDrafts().delete(key);
          continue;
        }
        if (
          byIndexChanged ||
          draft.turnId !== liveGroup.turnId ||
          draft.ordinal !== liveGroup.ordinal ||
          draft.questions !== liveGroup.questions
        ) {
          ensureNextDrafts().set(key, {
            ...draft,
            turnId: liveGroup.turnId,
            ordinal: liveGroup.ordinal,
            questions: liveGroup.questions,
            byIndex: cleanedByIndex,
          });
        }
        continue;
      }

      if (recoverableIndices.length > 0) {
        const text = formatRecoveredMessageQuestionDraft(questions, draft.byIndex, recoverableIndices);
        if (text.length > 0) {
          recoveredGroups.push({
            threadId: draft.threadId,
            ordinal: draft.ordinal,
            sourceItemId: draft.sourceItemId,
            text,
          });
        }
      }

      if (Object.keys(cleanedByIndex).length > 0) {
        if (byIndexChanged) {
          ensureNextDrafts().set(key, { ...draft, byIndex: cleanedByIndex });
        }
      } else {
        ensureNextDrafts().delete(key);
      }
    }

    if (nextDrafts) drafts.set(nextDrafts);

    if (recoveredGroups.length > 0 && options?.onRecoverDraft) {
      recoveredGroups.sort((a, b) => a.ordinal - b.ordinal || a.sourceItemId.localeCompare(b.sourceItemId));
      const byThread = new Map<string, string[]>();
      for (const entry of recoveredGroups) {
        const list = byThread.get(entry.threadId);
        if (list) list.push(entry.text);
        else byThread.set(entry.threadId, [entry.text]);
      }
      for (const [threadId, blocks] of byThread) {
        options.onRecoverDraft(threadId, blocks.join("\n\n"));
      }
    }
  }

  function finishDispatch(
    messageId: string,
    liveSessions: ReadonlyMap<string, LiveSession>,
    state: Pick<OrchestrationState, "threads" | "queues">,
  ): void {
    deleteDispatching(messageId);
    reconcile(liveSessions, state);
  }

  function onTurnSteered(
    threadId: string,
    messageId: string,
    ref: QuestionReplyRef,
    liveSessions: ReadonlyMap<string, LiveSession>,
    state: Pick<OrchestrationState, "threads" | "queues">,
  ): void {
    deleteDispatching(messageId);

    const key = messageQuestionGroupKey(threadId, ref.sourceItemId);
    if (findLiveGroup(liveSessions, threadId, ref.sourceItemId)) {
      const prevConfirmed = confirmedAnswered();
      const nextSet = new Set(prevConfirmed.get(key));
      for (const idx of ref.questionIndices) nextSet.add(idx);
      const nextConfirmed = new Map(prevConfirmed);
      nextConfirmed.set(key, nextSet);
      confirmedAnswered.set(nextConfirmed);
    }

    removeDraftIndices(key, ref.questionIndices);
    reconcile(liveSessions, state);
  }

  function onQueueRemoved(
    threadId: string,
    entryId: string,
    removedEntry: QueueEntry | undefined,
    reason: "steer_rejected" | undefined,
    liveSessions: ReadonlyMap<string, LiveSession>,
    state: Pick<OrchestrationState, "threads" | "queues">,
  ): void {
    deleteDispatching(entryId);

    // Explicit dismissal (`queue.remove`) of an uncertain reply on an already-ended question drops its draft
    // indices so dismissal never recovers it into the composer; `steer_rejected` preserves drafts so live questions
    // stay editable and ended handwritten answers auto-recover.
    if (reason !== "steer_rejected" && removedEntry?.questionReply) {
      const ref = removedEntry.questionReply;
      if (!findLiveGroup(liveSessions, threadId, ref.sourceItemId)) {
        removeDraftIndices(messageQuestionGroupKey(threadId, ref.sourceItemId), ref.questionIndices);
      }
    }

    reconcile(liveSessions, state);
  }

  function onThreadDeleted(threadId: string): void {
    const prevDrafts = drafts();
    let nextDrafts: Map<string, MessageQuestionGroupDraft> | null = null;
    for (const [key, draft] of prevDrafts) {
      if (draft.threadId === threadId) {
        nextDrafts ??= new Map(prevDrafts);
        nextDrafts.delete(key);
      }
    }
    if (nextDrafts) drafts.set(nextDrafts);

    const prevDispatching = dispatching();
    let nextDispatching: Map<string, PendingMessageQuestionDispatch> | null = null;
    for (const [id, entry] of prevDispatching) {
      if (entry.threadId === threadId) {
        nextDispatching ??= new Map(prevDispatching);
        nextDispatching.delete(id);
      }
    }
    if (nextDispatching) dispatching.set(nextDispatching);

    const prevConfirmed = confirmedAnswered();
    let nextConfirmed: Map<string, ReadonlySet<number>> | null = null;
    for (const [key] of prevConfirmed) {
      const [tid] = JSON.parse(key) as [string, string];
      if (tid === threadId) {
        nextConfirmed ??= new Map(prevConfirmed);
        nextConfirmed.delete(key);
      }
    }
    if (nextConfirmed) confirmedAnswered.set(nextConfirmed);
  }

  function onThreadRolledBack(threadId: string, fromOrdinal: number): void {
    const prevDrafts = drafts();
    let nextDrafts: Map<string, MessageQuestionGroupDraft> | null = null;
    for (const [key, draft] of prevDrafts) {
      if (draft.threadId === threadId && draft.ordinal >= fromOrdinal) {
        nextDrafts ??= new Map(prevDrafts);
        nextDrafts.delete(key);
      }
    }
    if (nextDrafts) drafts.set(nextDrafts);
  }

  function onOrchestrationReset(
    liveSessions: ReadonlyMap<string, LiveSession>,
    state: Pick<OrchestrationState, "threads" | "queues">,
    prevQueues?: ReadonlyMap<string, readonly QueueEntry[]>,
  ): void {
    if (dispatching().size > 0) dispatching.set(new Map());
    if (confirmedAnswered().size > 0) confirmedAnswered.set(new Map());
    if (prevQueues) {
      const prevSubmitted = collectQuestionReplyIndices(prevQueues);
      if (prevSubmitted.size > 0) {
        const nextQueued = collectQuestionReplyIndices(state.queues);
        for (const [key, prevIndices] of prevSubmitted) {
          const stillQueued = nextQueued.get(key);
          const orphaned: number[] = [];
          for (const idx of prevIndices) {
            if (!stillQueued?.has(idx)) orphaned.push(idx);
          }
          if (orphaned.length > 0) removeDraftIndices(key, orphaned);
        }
      }
    }
    reconcile(liveSessions, state);
  }

  function onLiveReset(
    liveSessions: ReadonlyMap<string, LiveSession>,
    state: Pick<OrchestrationState, "threads" | "queues">,
  ): void {
    if (confirmedAnswered().size > 0) confirmedAnswered.set(new Map());
    reconcile(liveSessions, state);
  }

  function clear(): void {
    if (drafts().size > 0) drafts.set(new Map());
    if (dispatching().size > 0) dispatching.set(new Map());
    if (confirmedAnswered().size > 0) confirmedAnswered.set(new Map());
  }

  return {
    drafts: () => drafts(),
    dispatching: () => dispatching(),
    confirmedAnswered: () => confirmedAnswered(),
    snapshot,
    draftOf,
    setStepIndex,
    updateDraft,
    beginDispatch,
    finishDispatch,
    onTurnSteered,
    onQueueRemoved,
    onThreadDeleted,
    onThreadRolledBack,
    onOrchestrationReset,
    onLiveReset,
    reconcile,
    clear,
  };
}
