// Layer 1 of the extensible interactive-request architecture: compile-time exhaustive semantic descriptors
// (`REQUEST_SPECS`) for every `RuntimeRequest["kind"]`. Pure (no NSH imports) so node:test covers every rule.
import type {
  RuntimeRequest,
  RuntimeRequestRecord,
  UserInputQuestion,
  UserInputQuestionAnswer,
} from "@suco/protocol/client";
import { tr } from "./i18n.ts";

/** Localized display text for a `user_input` question: translates only Host-synthesized fallbacks, preserving model text verbatim. */
export function userInputQuestionText(question: Pick<UserInputQuestion, "question" | "questionFallback">): string {
  if (question.questionFallback?.kind === "question_number") {
    return tr("dock.questionNumber", { number: question.questionFallback.number });
  }
  if (question.questionFallback?.kind === "reply_prompt") {
    return tr("dock.questionReplyPrompt");
  }
  return question.question;
}

export type BlockingCategory = "approval" | "input";
export type PendingSurface = "dock" | "inline";
export type ActiveSettledPlacement = "visible_outside" | "timeline_step";
export type PromptPane = "main" | "side";

export type RequestRecordOf<K extends RuntimeRequest["kind"]> = Omit<RuntimeRequestRecord, "request"> & {
  request: Extract<RuntimeRequest, { kind: K }>;
};

export interface RequestSpec<K extends RuntimeRequest["kind"] = RuntimeRequest["kind"]> {
  readonly kind: K;
  readonly blockingCategory: BlockingCategory;
  /** Whether this request actively blocks the turn / needs user attention in sidebar, notifications, dock, etc. */
  readonly isBlocking: (record: Pick<RequestRecordOf<K>, "request">) => boolean;
  /** Where a pending request renders: `"dock"` (ComposerDock Layer 4) or `"inline"` (RequestCard in message list). */
  readonly pendingSurface: PendingSurface;
  /** Higher value wins among same-blocking-class dock items. */
  readonly dockPriority: number;
  /** Where a settled request renders while its episode is still active (`!settled`). */
  readonly activeSettledPlacement: ActiveSettledPlacement;
  /** Short status word appended to system notification bodies (`<thread>：<word>`). */
  readonly notificationWord: string;
  /** Soft-yield composer placeholder hint when this blocking prompt is active; `null` for inline/non-yielding kinds. */
  readonly composerHint: (pane: PromptPane) => string | null;
  /** Linked delegated task id if this request gates a task approval (`delegation_approval`). */
  readonly linkedTaskId: (request: Extract<RuntimeRequest, { kind: K }>) => string | null;
  /** Localized terminal label once the request is no longer pending. */
  readonly closedLabel: (
    record: Pick<RequestRecordOf<K>, "status" | "answer" | "deliveryStatus" | "request">,
  ) => string;
  /** Visible searchable text for ⌘F in-conversation find (never includes `isSecret` answers). */
  readonly searchableText: (
    record: Pick<RequestRecordOf<K>, "status" | "answer" | "deliveryStatus" | "request">,
  ) => string;
}

function deliveryOverrideLabel(record: Pick<RuntimeRequestRecord, "status" | "deliveryStatus">): string | null {
  if (record.status !== "answered") return null;
  if (record.deliveryStatus === "failed") return tr("requests.deliveryFailed");
  if (record.deliveryStatus === "uncertain") return tr("requests.deliveryUncertain");
  if (record.deliveryStatus === "pending") return tr("requests.deliveryPending");
  return null;
}

function approvalClosedLabel(record: Pick<RuntimeRequestRecord, "status" | "answer" | "deliveryStatus">): string {
  if (record.status === "cancelled") return tr("requests.cancelled");
  if (record.status === "expired") return tr("requests.expired");
  const delivery = deliveryOverrideLabel(record);
  if (delivery) return delivery;
  const answer = record.answer;
  if (!answer) return tr("requests.replied");
  if (answer.kind === "approve") {
    return answer.scope === "session" ? tr("requests.approvedSession") : tr("requests.approved");
  }
  if (answer.kind === "deny") return tr("requests.denied");
  return tr("requests.replied");
}

function elicitationClosedLabel(record: Pick<RuntimeRequestRecord, "status" | "answer" | "deliveryStatus">): string {
  if (record.status === "cancelled") return tr("requests.cancelled");
  if (record.status === "expired") return tr("requests.expired");
  const delivery = deliveryOverrideLabel(record);
  if (delivery) return delivery;
  const answer = record.answer;
  if (!answer || answer.kind !== "elicitation") return tr("requests.replied");
  return answer.action === "accept"
    ? tr("requests.submitted")
    : answer.action === "decline"
      ? tr("requests.denied")
      : tr("requests.canceledAction");
}

function userInputClosedLabel(record: Pick<RuntimeRequestRecord, "status" | "answer" | "deliveryStatus">): string {
  if (record.status === "cancelled") return tr("requests.cancelled");
  if (record.status === "expired") return tr("requests.expired");
  const delivery = deliveryOverrideLabel(record);
  if (delivery) return delivery;
  const answer = record.answer;
  if (!answer || answer.kind !== "user_input") return tr("requests.replied");
  return answer.action === "submit" ? tr("requests.submitted") : tr("requests.skipped");
}

/** Shared by the timeline and search. Never expose a secret value or its option label. */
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
  const parts = entry.optionIds.map((id) => question.options.find((o) => o.id === id)?.label ?? id);
  const freeText = entry.text?.trim() ?? "";
  if (freeText) parts.push(question.mode === "text" ? freeText : tr("requests.otherPrefix", { text: freeText }));
  if (parts.length === 0) return { secret: false, empty: true, text: tr("requests.notFilled") };
  return { secret: false, empty: false, text: parts.join(tr("requests.listJoiner")) };
}

function userInputSearchableText(
  record: Pick<RequestRecordOf<"user_input">, "status" | "answer" | "deliveryStatus" | "request">,
): string {
  const parts: string[] = [];
  if (record.request.promptMessage) parts.push(record.request.promptMessage);
  const submitted =
    record.status === "answered" && record.answer?.kind === "user_input" && record.answer.action === "submit";
  const answers = submitted && record.answer?.kind === "user_input" ? record.answer.answers : null;

  for (const q of record.request.questions) {
    if (q.header) parts.push(q.header);
    parts.push(userInputQuestionText(q));
    if (!answers) continue;
    const entry = Object.hasOwn(answers, q.id) ? answers[q.id] : undefined;
    parts.push(formatSettledQuestionAnswer(q, entry).text);
  }

  if (record.status !== "pending" && !submitted) {
    parts.push(userInputClosedLabel(record));
  }
  return parts.join("\n");
}

function approvalComposerHint(pane: PromptPane): string {
  return pane === "side" ? tr("requests.composerHintApprovalSide") : tr("requests.composerHintApprovalMain");
}

function elicitationComposerHint(pane: PromptPane): string {
  return pane === "side" ? tr("requests.composerHintElicitationSide") : tr("requests.composerHintElicitationMain");
}

export const REQUEST_SPECS = {
  tool_approval: {
    kind: "tool_approval",
    blockingCategory: "approval",
    isBlocking: () => true,
    pendingSurface: "dock",
    dockPriority: 130,
    activeSettledPlacement: "timeline_step",
    get notificationWord() {
      return tr("requests.notify.approval");
    },
    composerHint: approvalComposerHint,
    linkedTaskId: () => null,
    closedLabel: approvalClosedLabel,
    searchableText: () => "",
  },
  plan_approval: {
    kind: "plan_approval",
    blockingCategory: "approval",
    isBlocking: () => true,
    pendingSurface: "dock",
    dockPriority: 110,
    activeSettledPlacement: "timeline_step",
    get notificationWord() {
      return tr("requests.notify.planApproval");
    },
    composerHint: approvalComposerHint,
    linkedTaskId: () => null,
    closedLabel: approvalClosedLabel,
    searchableText: (record) => record.request.plan,
  },
  delegation_approval: {
    kind: "delegation_approval",
    blockingCategory: "approval",
    isBlocking: () => true,
    pendingSurface: "dock",
    dockPriority: 120,
    activeSettledPlacement: "timeline_step",
    get notificationWord() {
      return tr("requests.notify.delegationApproval");
    },
    composerHint: approvalComposerHint,
    linkedTaskId: (request) => request.taskId,
    closedLabel: approvalClosedLabel,
    searchableText: () => "",
  },
  elicitation: {
    kind: "elicitation",
    blockingCategory: "input",
    isBlocking: () => true,
    pendingSurface: "dock",
    dockPriority: 90,
    activeSettledPlacement: "timeline_step",
    get notificationWord() {
      return tr("requests.notify.question");
    },
    composerHint: elicitationComposerHint,
    linkedTaskId: () => null,
    closedLabel: elicitationClosedLabel,
    searchableText: () => "",
  },
  user_input: {
    kind: "user_input",
    blockingCategory: "input",
    isBlocking: (record) => record.request.blocking !== false,
    pendingSurface: "dock",
    dockPriority: 100,
    activeSettledPlacement: "visible_outside",
    get notificationWord() {
      return tr("requests.notify.question");
    },
    composerHint: (pane) =>
      pane === "side" ? tr("requests.composerHintQuestionSide") : tr("requests.composerHintQuestionMain"),
    linkedTaskId: () => null,
    closedLabel: userInputClosedLabel,
    searchableText: userInputSearchableText,
  },
} as const satisfies { [K in RuntimeRequest["kind"]]: RequestSpec<K> };

type AnySpec = RequestSpec<RuntimeRequest["kind"]>;

function specFor(request: RuntimeRequest): AnySpec {
  return REQUEST_SPECS[request.kind] as unknown as AnySpec;
}

/** Whether a request's kind/fields classify it as blocking user attention (non-blocking `user_input` returns `false`). */
export function isRequestBlocking(record: Pick<RuntimeRequestRecord, "request">): boolean {
  return specFor(record.request).isBlocking(record);
}

/** Whether a request is pending (tolerates partial test fixtures where `status` may be omitted) AND blocking. */
export function isPendingBlockingRequest(
  record: Pick<RuntimeRequestRecord, "request"> & { status?: RuntimeRequestRecord["status"] },
): boolean {
  return (record.status === undefined || record.status === "pending") && isRequestBlocking(record);
}

export function requestBlockingCategory(request: RuntimeRequest): BlockingCategory {
  return specFor(request).blockingCategory;
}

export function isApprovalRequest(record: Pick<RuntimeRequestRecord, "request">): boolean {
  return requestBlockingCategory(record.request) === "approval";
}

export function isInputRequest(record: Pick<RuntimeRequestRecord, "request">): boolean {
  return requestBlockingCategory(record.request) === "input";
}

export function requestPendingSurface(record: Pick<RuntimeRequestRecord, "request">): PendingSurface {
  return specFor(record.request).pendingSurface;
}

export function requestDockPriority(record: Pick<RuntimeRequestRecord, "request">): number {
  return specFor(record.request).dockPriority;
}

export function requestActiveSettledPlacement(record: Pick<RuntimeRequestRecord, "request">): ActiveSettledPlacement {
  return specFor(record.request).activeSettledPlacement;
}

export function requestNotificationWord(record: Pick<RuntimeRequestRecord, "request">): string {
  return specFor(record.request).notificationWord;
}

export function requestComposerHint(record: Pick<RuntimeRequestRecord, "request">, pane: PromptPane): string | null {
  return specFor(record.request).composerHint(pane);
}

export function requestLinkedTaskId(request: RuntimeRequest): string | null {
  return specFor(request).linkedTaskId(request);
}

export function requestClosedLabel(
  record: Pick<RuntimeRequestRecord, "status" | "answer" | "deliveryStatus" | "request">,
): string {
  return specFor(record.request).closedLabel(record);
}

export function requestSearchableText(
  record: Pick<RuntimeRequestRecord, "status" | "answer" | "deliveryStatus" | "request">,
): string {
  return specFor(record.request).searchableText(record);
}
