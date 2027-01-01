// Layer 2 of the interactive-request architecture: queue scheduling, multi-question stepping,
// non-secret draft management with automatic GC, validation, and dynamic layout sizing.
// Pure (no NSH imports) so node:test covers every transition and edge case.
import type {
  MessageQuestion,
  RuntimeAnswer,
  RuntimeRequest,
  RuntimeRequestRecord,
  Task,
  UserInputQuestion,
  UserInputQuestionAnswer,
} from "@suco/protocol/client";
import { tr } from "./i18n.ts";
import type { OrchestrationState } from "./orchestrationState.ts";
import { activeReturnRootOf, delegatedRequestTask } from "./sidebarModel.ts";
import {
  isRequestBlocking,
  type PromptPane,
  requestComposerHint,
  requestDockPriority,
  requestPendingSurface,
  userInputQuestionText,
} from "./requestSpecs.ts";

export type UserInputRequest = Extract<RuntimeRequest, { kind: "user_input" }>;
export type UserInputAnswer = Extract<RuntimeAnswer, { kind: "user_input" }>;

/** Priority below every `RuntimeRequest` (lowest request priority is 90; non-blocking `user_input` is 100). */
export const EPHEMERAL_DOCK_PRIORITY = 0;

export interface EphemeralMessageQuestionDockItem {
  source: "ephemeral";
  kind: "message_question";
  id: string;
  /** Source thread that owns the assistant message and receives `thread.replyMessageQuestion`. */
  threadId: string;
  sourceItemId: string;
  turnId: string;
  questions: readonly MessageQuestion[];
  delegatedBy?: Task;
  blocking: false;
  priority: number;
  ordinal: number;
}

export type PromptDockItem =
  | {
      source: "request";
      id: string;
      threadId: string;
      record: RuntimeRequestRecord;
      delegatedBy?: Task;
      blocking: boolean;
      priority: number;
      ordinal: number;
    }
  | EphemeralMessageQuestionDockItem;

/** Stable target identity for one message-attached question group. */
export function messageQuestionTargetKey(threadId: string, sourceItemId: string): string {
  return JSON.stringify(["ephemeral", "message_question", threadId, sourceItemId]);
}

/** Selection tracks a request ID. A responder belongs to just one pending revision of it. */
export function promptTargetKey(item: PromptDockItem): string {
  return item.source === "request"
    ? JSON.stringify([item.source, item.id, item.record.runtimeInstanceId, item.record.pendingVersion])
    : messageQuestionTargetKey(item.threadId, item.sourceItemId);
}

/** Per-(pane, targetKey) key for temporary Layer 4 collapse state (default expanded; resets for new/renewed prompts). */
export function promptCollapseKey(pane: PromptPane, item: PromptDockItem): string {
  return `${pane}:${promptTargetKey(item)}`;
}

/** Whether a Layer 4 dock item is currently collapsed in `pane` (default `false` — always starts expanded). */
export function isPromptDockCollapsed(collapsed: ReadonlySet<string>, pane: PromptPane, item: PromptDockItem): boolean {
  return collapsed.has(promptCollapseKey(pane, item));
}

/** Toggles temporary collapsed state for one `(pane, item)` Layer 4 dock prompt. */
export function togglePromptDockCollapsed(
  collapsed: ReadonlySet<string>,
  pane: PromptPane,
  item: PromptDockItem,
): ReadonlySet<string> {
  const key = promptCollapseKey(pane, item);
  const next = new Set(collapsed);
  if (!next.delete(key)) next.add(key);
  return next;
}

/** Drops collapsed entries whose underlying pending request revision or live ephemeral prompt is no longer active. */
export function prunePromptDockCollapsed(
  collapsed: ReadonlySet<string>,
  pending: ReadonlyMap<string, readonly RuntimeRequestRecord[]>,
  activeEphemeralTargets?: ReadonlySet<string>,
): ReadonlySet<string> {
  if (collapsed.size === 0) return collapsed;
  const liveTargets = new Set<string>(activeEphemeralTargets);
  for (const records of pending.values()) {
    for (const record of records) {
      if (record.status !== "pending" || requestPendingSurface(record) !== "dock") continue;
      liveTargets.add(JSON.stringify(["request", record.id, record.runtimeInstanceId, record.pendingVersion]));
    }
  }
  let changed = false;
  const next = new Set<string>();
  for (const key of collapsed) {
    const sep = key.indexOf(":");
    const target = sep >= 0 ? key.slice(sep + 1) : "";
    if (liveTargets.has(target)) next.add(key);
    else changed = true;
  }
  return changed ? next : collapsed;
}

export interface PromptCollapsedSummary {
  tone: "primary" | "warning" | "link";
  badge: string;
  title: string;
}

function firstLineTrimmed(text: string): string {
  const line = text
    .split("\n")
    .map((part) => part.trim())
    .find((part) => part.length > 0);
  return line ?? "";
}

function toolApprovalSummary(request: Extract<RuntimeRequest, { kind: "tool_approval" }>): string {
  const tool = request.tool;
  switch (tool.kind) {
    case "command": {
      const detail = firstLineTrimmed(tool.command);
      const title = tr("dock.toolApproval.command");
      return detail ? tr("dock.collapsedSummaryWithDetail", { title, detail }) : title;
    }
    case "file_change": {
      const title =
        tool.changes.length > 1
          ? tr("dock.toolApproval.fileChangeMany", { count: tool.changes.length })
          : tr("dock.toolApproval.fileChangeOne");
      const firstPath = tool.changes[0]?.path;
      return tool.changes.length === 1 && firstPath
        ? tr("dock.collapsedSummaryWithDetail", { title, detail: firstPath })
        : title;
    }
    case "mcp":
      return tr("dock.collapsedSummaryWithDetail", {
        title: tr("dock.toolApproval.mcp"),
        detail: `${tool.server}.${tool.tool}`,
      });
    case "web_search": {
      const detail = firstLineTrimmed(tool.query);
      const title = tr("dock.toolApproval.webSearch");
      return detail ? tr("dock.collapsedSummaryWithDetail", { title, detail }) : title;
    }
    case "other": {
      const detail = firstLineTrimmed(tool.name);
      const title = tr("dock.toolApproval.other");
      return detail ? tr("dock.collapsedSummaryWithDetail", { title, detail }) : title;
    }
  }
}

export function delegationApprovalTitle(request: Extract<RuntimeRequest, { kind: "delegation_approval" }>): string {
  if (request.extraBillingSpeed) {
    return request.permissionMode === request.requesterMode
      ? tr("dock.delegationBillingTitle")
      : tr("dock.delegationPermissionBillingTitle");
  }
  return request.followup ? tr("dock.delegationFollowupTitle") : tr("dock.delegationTitle");
}

/** Concise high-visibility summary rendered when the user temporarily collapses a Layer 4 dock card. */
export function promptCollapsedSummary(
  record: Pick<RuntimeRequestRecord, "request">,
  questionStepIndex = 0,
): PromptCollapsedSummary {
  const req = record.request;
  switch (req.kind) {
    case "user_input": {
      const idx = Math.max(0, Math.min(questionStepIndex, Math.max(0, req.questions.length - 1)));
      const q = req.questions[idx];
      const title = q ? userInputQuestionText(q) : tr("dock.questionDefaultSingle");
      return { tone: "primary", badge: tr("dock.collapsedBadge.input"), title };
    }
    case "tool_approval":
      return { tone: "warning", badge: tr("dock.collapsedBadge.approval"), title: toolApprovalSummary(req) };
    case "plan_approval":
      return { tone: "warning", badge: tr("dock.collapsedBadge.approval"), title: tr("dock.confirmPlanTitle") };
    case "delegation_approval": {
      const base = delegationApprovalTitle(req);
      const detail = req.title.trim();
      return {
        tone: "warning",
        badge: tr("dock.collapsedBadge.approval"),
        title: detail ? tr("dock.collapsedSummaryWithDetail", { title: base, detail }) : base,
      };
    }
    case "elicitation":
      return {
        tone: "link",
        badge: tr("dock.collapsedBadge.elicitation"),
        title: tr("dock.elicitationTitle", { server: req.server }),
      };
  }
}

/** Concise summary rendered when collapsing any Layer 4 dock item (`request` or `ephemeral`). */
export function promptCollapsedSummaryForItem(item: PromptDockItem, questionStepIndex = 0): PromptCollapsedSummary {
  if (item.source === "request") return promptCollapsedSummary(item.record, questionStepIndex);
  const idx = Math.max(0, Math.min(questionStepIndex, Math.max(0, item.questions.length - 1)));
  const title = item.questions[idx]?.title ?? tr("dock.questionDefaultSingle");
  return { tone: "primary", badge: tr("dock.collapsedBadge.input"), title };
}

/**
 * Selects pending dock-surface requests (and optional ephemeral items) and sorts them:
 * `blocking DESC -> dockPriority DESC -> ordinal ASC`.
 */
export function selectPromptDockQueue(
  pendingRequests: readonly RuntimeRequestRecord[],
  ephemeralItems: readonly EphemeralMessageQuestionDockItem[] = [],
): PromptDockItem[] {
  const items: PromptDockItem[] = [];
  for (const record of pendingRequests) {
    if (record.status !== "pending") continue;
    if (requestPendingSurface(record) !== "dock") continue;
    items.push({
      source: "request",
      id: record.id,
      threadId: record.threadId,
      record,
      blocking: isRequestBlocking(record),
      priority: requestDockPriority(record),
      ordinal: record.ordinal,
    });
  }
  for (const eph of ephemeralItems) items.push(eph);
  return items.toSorted(
    (a, b) => Number(b.blocking) - Number(a.blocking) || b.priority - a.priority || a.ordinal - b.ordinal,
  );
}

/**
 * A side pane always shows only its own prompts. The main pane may also answer hidden
 * delegated turns, but never a user's conversation with the same child or a listed child.
 * Ephemeral prompts always rank strictly below all `RuntimeRequest` items (own and delegated).
 */
export function selectThreadAndDelegatedPrompts(
  state: OrchestrationState,
  threadId: string,
  pane: PromptPane,
  ephemeralItems: readonly EphemeralMessageQuestionDockItem[] = [],
): PromptDockItem[] {
  const ownRequests = selectPromptDockQueue(state.pendingRequests.get(threadId) ?? []);
  const ownEphemeral: EphemeralMessageQuestionDockItem[] = [];
  const delegatedEphemeral: EphemeralMessageQuestionDockItem[] = [];
  for (const item of ephemeralItems) {
    if (item.threadId === threadId) ownEphemeral.push(item);
    else if (pane === "main") delegatedEphemeral.push(item);
  }
  const sortEphemeral = (a: EphemeralMessageQuestionDockItem, b: EphemeralMessageQuestionDockItem) =>
    b.priority - a.priority || a.ordinal - b.ordinal;
  ownEphemeral.sort(sortEphemeral);
  delegatedEphemeral.sort(sortEphemeral);
  if (pane === "side") return ownRequests.concat(ownEphemeral);
  const delegated: RuntimeRequestRecord[] = [];
  const sources = new Map<string, Task>();
  for (const [childId, requests] of state.pendingRequests) {
    if (childId === threadId) continue;
    for (const record of requests) {
      if (record.threadId !== childId || record.status !== "pending" || !isRequestBlocking(record)) continue;
      const task = delegatedRequestTask(state, record);
      if (!task || !activeReturnRootOf(state, task, threadId, true)) continue;
      delegated.push(record);
      sources.set(record.id, task);
    }
  }
  const delegatedRequests = selectPromptDockQueue(delegated).map((item) => ({
    ...item,
    delegatedBy: sources.get(item.id),
  }));
  return [...ownRequests, ...delegatedRequests, ...ownEphemeral, ...delegatedEphemeral];
}

/**
 * Returns true when a newly arrived `RuntimeRequest` enters the queue while the user had manually
 * selected a lower-priority ephemeral item, so the dock actively yields to the new request while
 * keeping ephemeral drafts intact in memory.
 */
export function shouldYieldSelectionToNewRequest(
  prevQueue: readonly PromptDockItem[],
  nextQueue: readonly PromptDockItem[],
  selectedId: string | null | undefined,
): boolean {
  if (!selectedId) return false;
  const selected = nextQueue.find((item) => item.id === selectedId);
  if (!selected || selected.source !== "ephemeral") return false;
  const prevRequestIds = new Set<string>();
  for (const item of prevQueue) {
    if (item.source === "request") prevRequestIds.add(item.id);
  }
  return nextQueue.some((item) => item.source === "request" && !prevRequestIds.has(item.id));
}

/** Resolves the currently displayed dock item & index for a queue and optional manually selected item id. */
export function resolveActiveDockItem(
  queue: readonly PromptDockItem[],
  selectedId: string | null | undefined,
): { index: number; item: PromptDockItem | null } {
  if (queue.length === 0) return { index: -1, item: null };
  if (selectedId) {
    const idx = queue.findIndex((item) => item.id === selectedId);
    if (idx >= 0) return { index: idx, item: queue[idx]! };
  }
  return { index: 0, item: queue[0]! };
}

/**
 * Resolves the soft-yield composer hint matching the currently shown dock item (falling back to the first blocking
 * item if the user switched to a non-blocking item while a blocking one remains in queue; `null` when none blocks).
 */
export function resolveComposerPromptHint(
  queue: readonly PromptDockItem[],
  selectedId: string | null | undefined,
  pane: PromptPane,
): string | null {
  const { item } = resolveActiveDockItem(queue, selectedId);
  if (item && item.blocking && item.source === "request") {
    return requestComposerHint(item.record, pane);
  }
  const firstBlocking = queue.find((entry) => entry.blocking && entry.source === "request");
  if (!firstBlocking || firstBlocking.source !== "request") return null;
  return requestComposerHint(firstBlocking.record, pane);
}

/** Per-question draft state. Secret questions (`isSecret: true`) MUST live in component-local state, never global drafts. */
export interface QuestionDraft {
  readonly optionIds: readonly string[];
  readonly otherSelected: boolean;
  /** Preserved while switching between preset options and "其他" in single-choice mode; omitted from payload unless active. */
  readonly otherText: string;
  /** Free-text draft for `mode === "text"` questions. */
  readonly text: string;
}

export const EMPTY_QUESTION_DRAFT: QuestionDraft = {
  optionIds: [],
  otherSelected: false,
  otherText: "",
  text: "",
};

/** Non-secret draft state for one `user_input` request. */
export interface UserInputDockDraft {
  readonly stepIndex: number;
  readonly byQuestionId: Readonly<Record<string, QuestionDraft>>;
}

export const EMPTY_DOCK_DRAFT: UserInputDockDraft = {
  stepIndex: 0,
  byQuestionId: {},
};

export function questionDraftOf(draft: UserInputDockDraft, questionId: string): QuestionDraft {
  return Object.hasOwn(draft.byQuestionId, questionId) ? draft.byQuestionId[questionId]! : EMPTY_QUESTION_DRAFT;
}

/** Selects a preset option in single-choice mode, preserving any existing `otherText` draft. */
export function selectSingleOption(draft: QuestionDraft, optionId: string): QuestionDraft {
  return {
    ...draft,
    optionIds: [optionId],
    otherSelected: false,
  };
}

/** Activates the "其他" option in single-choice mode, clearing preset selection while restoring `otherText`. */
export function selectSingleOther(draft: QuestionDraft): QuestionDraft {
  return {
    ...draft,
    optionIds: [],
    otherSelected: true,
  };
}

/** Toggles a preset option in multiple-choice mode without duplicating ids. */
export function toggleMultipleOption(draft: QuestionDraft, optionId: string): QuestionDraft {
  const exists = draft.optionIds.includes(optionId);
  return {
    ...draft,
    optionIds: exists ? draft.optionIds.filter((id) => id !== optionId) : [...draft.optionIds, optionId],
  };
}

/** Toggles the "其他" option in multiple-choice mode. */
export function toggleMultipleOther(draft: QuestionDraft, force?: boolean): QuestionDraft {
  return {
    ...draft,
    otherSelected: force ?? !draft.otherSelected,
  };
}

/** Updates custom "其他" text for single or multiple choice; typing activates "其他" (and clears preset in single mode). */
export function setOtherText(draft: QuestionDraft, value: string, mode: "single" | "multiple"): QuestionDraft {
  const hasContent = value.length > 0;
  return {
    ...draft,
    otherText: value,
    otherSelected: hasContent ? true : draft.otherSelected,
    ...(mode === "single" && hasContent ? { optionIds: [] } : {}),
  };
}

/** Updates free-text value for `mode === "text"` questions. */
export function setFreeText(draft: QuestionDraft, value: string): QuestionDraft {
  return {
    ...draft,
    text: value,
  };
}

/** Whether `question` currently has a valid non-empty answer in `draft`. */
export function isQuestionAnswered(question: UserInputQuestion, draft: QuestionDraft): boolean {
  if (question.mode === "text") {
    return draft.text.trim().length > 0;
  }
  if (question.mode === "single") {
    if (draft.otherSelected) return question.allowOther && draft.otherText.trim().length > 0;
    return draft.optionIds.length === 1 && question.options.some((o) => o.id === draft.optionIds[0]);
  }
  const hasValidOption = draft.optionIds.some((id) => question.options.some((o) => o.id === id));
  const hasOther = question.allowOther && draft.otherSelected && draft.otherText.trim().length > 0;
  return hasValidOption || hasOther;
}

/**
 * Whether the full `user_input` request is ready to submit:
 * - Every `required: true` question has a valid answer.
 * - Even if all questions are `required: false`, at least 1 question has a valid answer (otherwise guide user to 跳过/decline).
 */
export function canSubmitUserInput(
  request: UserInputRequest,
  getDraft: (questionId: string) => QuestionDraft,
): boolean {
  let answeredCount = 0;
  for (const q of request.questions) {
    const answered = isQuestionAnswered(q, getDraft(q.id));
    if (q.required && !answered) return false;
    if (answered) answeredCount += 1;
  }
  return answeredCount > 0;
}

/**
 * Builds the `RuntimeAnswer` (`action: "submit"`) from current drafts.
 * Single-choice mode sends ONLY the active choice (never leaking preserved inactive `otherText`).
 */
export function buildUserInputSubmitAnswer(
  request: UserInputRequest,
  getDraft: (questionId: string) => QuestionDraft,
): UserInputAnswer {
  const answers: Record<string, UserInputQuestionAnswer> = {};
  for (const q of request.questions) {
    const draft = getDraft(q.id);
    if (!isQuestionAnswered(q, draft)) continue;
    if (q.mode === "text") {
      answers[q.id] = { optionIds: [], text: draft.text };
    } else if (q.mode === "single") {
      if (draft.otherSelected) {
        answers[q.id] = { optionIds: [], text: draft.otherText };
      } else {
        answers[q.id] = { optionIds: [draft.optionIds[0]!], text: null };
      }
    } else {
      const validIds = draft.optionIds.filter((id) => q.options.some((o) => o.id === id));
      const useOther = q.allowOther && draft.otherSelected && draft.otherText.trim().length > 0;
      answers[q.id] = {
        optionIds: validIds,
        text: useOther ? draft.otherText : null,
      };
    }
  }
  return { kind: "user_input", action: "submit", answers };
}

/**
 * Next step index after selecting a preset single-choice option on a non-last question in a multi-question prompt:
 * prefers the first unanswered question after `currentIndex`, falling back to `currentIndex + 1`.
 * Returns `null` on single-question prompts or when already on the last question (never auto-submits!).
 */
export function nextAutoAdvanceStep(
  request: UserInputRequest,
  currentIndex: number,
  getDraft: (questionId: string) => QuestionDraft,
): number | null {
  const total = request.questions.length;
  if (total <= 1 || currentIndex >= total - 1) return null;
  for (let i = currentIndex + 1; i < total; i++) {
    if (!isQuestionAnswered(request.questions[i]!, getDraft(request.questions[i]!.id))) return i;
  }
  return currentIndex + 1;
}

/** Dynamic scroll body max height in points (never CSS `min()`, which NSH does not support). */
export function questionBodyMaxHeight(pane: PromptPane, winHeight: number, hasOtherDockLayers: boolean): number {
  const cap = pane === "side" ? 188 : 240;
  const ratio = hasOtherDockLayers ? 0.26 : 0.32;
  const h = winHeight > 0 ? winHeight : 800;
  return Math.max(84, Math.min(cap, Math.round(h * ratio)));
}

/** Remaining seconds to show in the final 60 seconds of a non-blocking countdown; `null` outside that window or paused. */
export function nonBlockingCountdownSeconds(
  autoResolveAt: number | null | undefined,
  now: number,
  paused: boolean,
): number | null {
  if (paused || autoResolveAt == null) return null;
  const remaining = Math.ceil((autoResolveAt - now) / 1000);
  return remaining > 0 && remaining <= 60 ? remaining : null;
}

/** Returns trimmed `header` when present and distinct from the resolved question text; otherwise `null`. */
export function distinctQuestionHeader(
  question: Pick<UserInputQuestion, "header" | "question" | "questionFallback">,
): string | null {
  const header = question.header?.trim();
  if (!header) return null;
  return header === userInputQuestionText(question).trim() ? null : header;
}

/** Picks the first non-empty preview text that is not just the localized `Question N` placeholder. */
export function questionStepPreviewTitle(
  candidates: readonly (string | null | undefined)[],
  number: number,
): string | null {
  const placeholder = tr("dock.questionNumber", { number }).trim();
  for (const candidate of candidates) {
    const text = candidate?.trim();
    if (text && text !== placeholder) return text;
  }
  return null;
}

/** Uses compact numeric step labels (`1`, `2`, ...) in the side pane or when there are more than 5 steps. */
export function useCompactQuestionStepNumbers(pane: PromptPane, stepCount: number): boolean {
  return pane === "side" || stepCount > 5;
}

/** Formatted display summary for one question in a settled `SettledQuestionCard`. */
export function formatSettledQuestionAnswer(
  question: UserInputQuestion,
  entry: UserInputQuestionAnswer | undefined,
): { secret: boolean; empty: boolean; text: string } {
  if (question.isSecret) {
    const provided =
      entry !== undefined &&
      (entry.redacted === true || entry.optionIds.length > 0 || (entry.text !== null && entry.text.trim() !== ""));
    return provided
      ? { secret: true, empty: false, text: tr("requests.secretSubmitted") }
      : { secret: false, empty: true, text: tr("requests.notFilled") };
  }
  if (!entry) return { secret: false, empty: true, text: tr("requests.notFilled") };
  const labels = entry.optionIds.map((id) => question.options.find((o) => o.id === id)?.label ?? id);
  const parts = [...labels];
  const freeText = entry.text?.trim() ?? "";
  if (freeText) parts.push(question.mode === "text" ? freeText : tr("requests.otherPrefix", { text: freeText }));
  if (parts.length === 0) return { secret: false, empty: true, text: tr("requests.notFilled") };
  return { secret: false, empty: false, text: parts.join(tr("requests.listJoiner")) };
}

export type ElicitationFieldValue = string | boolean | string[];
export type ElicitationFormDraft = Readonly<Record<string, ElicitationFieldValue>>;

/**
 * Connection-generation-aware auto-resolve pause state for a non-blocking `user_input` prompt.
 * Never marks paused optimistically before Host confirms `paused === true`, allows retries after failure,
 * and drops confirmation when the WebSocket subscription generation bumps (disconnect/reconnect).
 */
export interface AutoResolvePauseState {
  readonly interacted: boolean;
  readonly confirmedGeneration: number | null;
  readonly inFlightGeneration: number | null;
}

export const EMPTY_AUTO_RESOLVE_PAUSE: AutoResolvePauseState = {
  interacted: false,
  confirmedGeneration: null,
  inFlightGeneration: null,
};

export function isAutoResolvePaused(state: AutoResolvePauseState, currentGeneration: number): boolean {
  return state.confirmedGeneration === currentGeneration;
}

export function shouldRequestAutoResolvePause(state: AutoResolvePauseState, currentGeneration: number): boolean {
  return state.confirmedGeneration !== currentGeneration && state.inFlightGeneration !== currentGeneration;
}

export function beginPauseRequest(state: AutoResolvePauseState, currentGeneration: number): AutoResolvePauseState {
  return {
    interacted: true,
    confirmedGeneration: state.confirmedGeneration === currentGeneration ? currentGeneration : null,
    inFlightGeneration: currentGeneration,
  };
}

export function finishPauseRequest(
  state: AutoResolvePauseState,
  requestGeneration: number,
  currentGeneration: number,
  confirmed: boolean,
): AutoResolvePauseState {
  const nextInFlight = state.inFlightGeneration === requestGeneration ? null : state.inFlightGeneration;
  if (confirmed && requestGeneration === currentGeneration) {
    return {
      interacted: true,
      confirmedGeneration: requestGeneration,
      inFlightGeneration: nextInFlight,
    };
  }
  return {
    interacted: state.interacted,
    confirmedGeneration: state.confirmedGeneration === currentGeneration ? currentGeneration : null,
    inFlightGeneration: nextInFlight,
  };
}

/** Inject NSH signals at the runtime boundary so the same state transitions are testable without a renderer. */
type CellFactory = <T>(initial: T) => { (): T; set(value: T): void };
export type DockAction = "once" | "session" | "deny" | "submit" | "skip" | "accept" | "decline" | "cancel";

function createPromptSession(cell: CellFactory) {
  const action = cell<DockAction | null>(null);
  const draft = cell<UserInputDockDraft>(EMPTY_DOCK_DRAFT);
  const form = cell<ElicitationFormDraft>({});
  const pause = cell(EMPTY_AUTO_RESOLVE_PAUSE);
  const owners = cell<ReadonlyMap<string, PromptPane>>(new Map());
  const owner = (id: string) => owners().get(id) ?? null;
  const busy = () => action() !== null;

  function setDraft(request: UserInputRequest, next: UserInputDockDraft) {
    if (busy()) return;
    // Copy only explicitly public questions. No local secret or arbitrary keys can flow into the shared draft.
    const entries = request.questions
      .filter((q) => !q.isSecret && Object.hasOwn(next.byQuestionId, q.id))
      .map((q) => [q.id, next.byQuestionId[q.id]!]);
    draft.set({ stepIndex: next.stepIndex, byQuestionId: Object.fromEntries(entries) });
  }

  function claim(id: string, pane: PromptPane, transfer = false) {
    if (busy()) return false;
    const current = owner(id);
    if (current === pane) return true;
    if (current !== null && !transfer) return false;
    owners.set(new Map(owners()).set(id, pane));
    return true;
  }

  function release(pane: PromptPane) {
    const next = new Map(owners());
    for (const [id, holder] of next) if (holder === pane) next.delete(id);
    if (next.size !== owners().size) owners.set(next);
  }

  /** Claim synchronously before dispatch. On success keep the lock until Host removes the pending request. */
  async function submit(which: DockAction, dispatch: () => Promise<boolean>): Promise<boolean> {
    if (busy()) return false;
    action.set(which);
    let sent = false;
    try {
      sent = await dispatch();
      return sent;
    } finally {
      if (!sent) action.set(null);
    }
  }
  return {
    busy,
    pendingAction: () => action(),
    submit,
    owner,
    claim,
    release,
    pause,
    draft: () => draft(),
    setDraft,
    form: () => form(),
    setForm: (values: ElicitationFormDraft) => {
      if (!busy()) form.set(values);
    },
  };
}

/** One session per pending request, independent of which pane or queue position currently displays it. */
export function createPromptSessions(cell: CellFactory) {
  const sessions = new Map<string, ReturnType<typeof createPromptSession>>();
  function get(id: string) {
    let session = sessions.get(id);
    if (!session) {
      session = createPromptSession(cell);
      sessions.set(id, session);
    }
    return session;
  }

  function prune(pending: ReadonlyMap<string, readonly RuntimeRequestRecord[]>) {
    if (!sessions.size) return;
    const ids = new Set<string>();
    for (const records of pending.values()) {
      for (const r of records) if (r.status === "pending" && requestPendingSurface(r) === "dock") ids.add(r.id);
    }
    for (const id of sessions.keys()) if (!ids.has(id)) sessions.delete(id);
  }
  return { get, prune };
}
