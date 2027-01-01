// Conversation actions: each is a command or request to the Host; failures show the Host's message.
import { randomUUID } from "crypto";
import { Clipboard, signal, untracked } from "nsh";
import { AlertDialog } from "nsh/base";
import type {
  Item,
  ResourceRef,
  ClientCommand,
  MessageQuestionAnswerItem,
  MessageSkillMention,
  ModelSelection,
  PermissionMode,
  ProviderId,
  ProviderSnapshot,
  QueueEntry,
  RuntimeAnswer,
  Thread,
  Turn,
  UiSubmittedActionRef,
} from "@suco/protocol/client";
import { RequestError } from "../../services/connection.ts";
import { connection, describeFailure } from "../../services/host.ts";
import { queueRestoreBatches, resumeQueuePlan, type ResumeQueuePlan } from "../../stores/conversation.ts";
import { conversations } from "../../stores/conversations.ts";
import {
  ACTIVE_TASK_STATUSES,
  requestTarget,
  sameEffectiveModel,
  type RuntimeRequestRecord,
} from "@suco/protocol/client";
import { parseNetworkTurnError } from "../../stores/errors.ts";
import {
  deviceCache,
  liveSessions,
  messageQuestionSessions,
  orchestration,
  orchestrationSync,
  providers,
} from "../../stores/host.ts";
import type { HiddenModel } from "../../stores/hiddenModels.ts";
import { registerManagedCache } from "../../stores/memoryGovernor.ts";
import { selectAutoDefaultModel } from "../../stores/providerCache.ts";
import {
  findProvider,
  isProviderDisabled,
  isProviderReadyForWork,
  providerDirectGoalClear,
  providerDisplayName,
  providerPermissionSupport,
} from "../../stores/providerMeta.ts";
import { nextTurn } from "../../stores/rewind.ts";
import { showToast } from "../../stores/toast.ts";
import { rememberSentDoc } from "../../stores/sentDocs.ts";
import { getWorkspaceTrust, isTrustingWorkspace, workspaceTrustTargetFor } from "../../stores/workspaceTrust.ts";
import {
  buildUiSubmittedActionRef,
  isThreadWritableForUiAction,
  isUiActionSubmittedInProjection,
  PendingUiActionTracker,
  restoreQueueBatchesWithConflictIsolation,
  uiSubmittedActionKey,
  validateUiActionMessageText,
  withdrawQueueEntries,
} from "../../stores/uiActions.ts";
import { openFrozenRestore } from "./rewindActions.ts";
import { canCreate, failureMessage } from "../worktrees/access.ts";
import { acceptsFirstDraft, blockLabels, type createWorktreeIntent, isolatedBinding } from "../../stores/worktrees.ts";
import { openThread } from "../../stores/ui.ts";
import { t, tp } from "../../platform/i18n.ts";

async function run(
  command: ClientCommand,
  failure: string,
  onRefused?: (reason: string | null) => void,
): Promise<boolean> {
  const current = deviceCache.capture();
  try {
    await connection.dispatch(command);
    return true;
  } catch (error) {
    if (error instanceof RequestError && error.code === "command_rejected") onRefused?.(error.reason);
    if (
      current() &&
      error instanceof RequestError &&
      error.reason === "restore_frozen" &&
      "threadId" in command &&
      command.threadId
    ) {
      void openFrozenRestore(command.threadId);
      showToast(t("session.actionFailed", { action: failure, error: describeFailure(error) }), { tone: "error" });
      return false;
    }
    showToast(t("session.actionFailed", { action: failure, error: describeFailure(error) }), { tone: "error" });
    return false;
  }
}

const newId = () => randomUUID();
/** Generates a client message id so callers (e.g. Composer) can correlate sends with live turn anchoring. */
export const newMessageId = newId;

/** What became of a command: done, refused (shown to the user), or unknown (no answer came, so it may be done). */
export type Outcome = "done" | "refused" | "unknown";

/**
 * A command whose outcome matters (a message rides on it): after a lost connection or no answer it goes again with
 * the same id, which the Host answers from what the first one did; still no answer, it is `unknown`.
 */
async function runSurely(
  command: ClientCommand,
  failure: string,
  commandId: string = newId(),
  onRefused?: (reason: string | null) => void,
): Promise<Outcome> {
  const current = deviceCache.capture();
  for (let attempt = 1; ; attempt++) {
    try {
      await connection.dispatch(command, commandId);
      return "done";
    } catch (error) {
      const unknown = error instanceof RequestError && (error.code === "connection_lost" || error.code === "timeout");
      if (!current()) return "unknown";
      if (unknown && attempt < SURE_ATTEMPTS) continue;
      // An earlier attempt might have committed even if the current grant cannot see its receipt.
      if (
        attempt > 1 &&
        error instanceof RequestError &&
        (error.reason === "command_conflict" || error.code === "forbidden")
      )
        return "unknown";
      if (unknown) return "unknown";
      if (error instanceof RequestError) onRefused?.(error.reason);
      showToast(t("session.actionFailed", { action: failure, error: describeFailure(error) }), { tone: "error" });
      return "refused";
    }
  }
}
const SURE_ATTEMPTS = 3;

/** Checks a provider again (its status, models and commands); the new snapshot arrives on the providers stream. */
export async function refreshProvider(provider: ProviderId): Promise<void> {
  try {
    await connection.request("providers.refresh", { provider });
  } catch (error) {
    showToast(t("session.loadCommandsFailed", { error: describeFailure(error) }), { tone: "error" });
  }
}

/** Files for the `@` menu: the thread's folder, or nothing yet for a conversation not created. */
/** `projectId`: where the home page's first message will go (no thread yet). */
export function searchFiles(threadId: string | null, projectId: string | null, query: string, limit: number) {
  return connection.request("files.search", { threadId, projectId: threadId ? null : projectId, query, limit });
}

/** Reads a turn's original permission mode and one-turn base model from its first non-steered user message. */
export function turnRecoveryContext(
  turn: Turn,
  items: ReadonlyMap<string, Item> | undefined,
): { originalPermissionMode: PermissionMode | null; oneTurnBase: ModelSelection | undefined } {
  let message: Extract<Item, { kind: "user_message" }> | undefined;
  if (items) {
    for (const item of items.values()) {
      if (item.turnId === turn.id && item.kind === "user_message" && !item.steered) {
        if (!message || item.ordinal < message.ordinal) message = item;
      }
    }
  }
  return {
    originalPermissionMode: turn.expectedPermissionMode ?? message?.codexRetryPermission ?? null,
    oneTurnBase: message?.oneTurnBase,
  };
}

/** Returns the sendable thread when `turn` is the latest continuable network-failed turn, else `null`. */
export function continuableNetworkThread(turn: Turn): Thread | null {
  const load = conversations().get(turn.threadId);
  if (load?.status !== "ready" || load.state.hasNewer === true) return null;
  const currentTurn = load.state.turns.get(turn.id);
  if (
    !currentTurn ||
    currentTurn.status !== "failed" ||
    // The Host strips native turn IDs from both live events and history. startedAt survives both.
    currentTurn.startedAt === null ||
    currentTurn.requestedBy !== "user" ||
    currentTurn.taskId !== null ||
    currentTurn.guest !== null ||
    currentTurn.undoneAt !== null ||
    currentTurn.handoff?.uncertain === true ||
    parseNetworkTurnError(currentTurn.error) === null ||
    nextTurn(load.state.turns, currentTurn) !== undefined
  ) {
    return null;
  }

  const state = orchestration();
  const thread = state.threads.get(turn.threadId);
  if (!thread || thread.archivedAt !== null || thread.contextClearPending) return null;
  if (thread.origin === "side") {
    const owner = thread.parentThreadId ? state.threads.get(thread.parentThreadId) : undefined;
    if (!owner || owner.archivedAt !== null) return null;
  }

  const workspace = state.workspaces.get(thread.workspaceId);
  if (
    !workspace ||
    currentTurn.workspaceId !== thread.workspaceId ||
    currentTurn.workspaceVersion !== workspace.version ||
    !sameEffectiveModel(currentTurn.model, thread.model)
  ) {
    return null;
  }
  const { originalPermissionMode } = turnRecoveryContext(currentTurn, load.state.items);
  if (originalPermissionMode !== null && originalPermissionMode !== thread.permissionMode) return null;

  if (
    state.activeTurns.has(thread.id) ||
    (state.queues.get(thread.id)?.length ?? 0) > 0 ||
    (state.pendingRequests.get(thread.id)?.length ?? 0) > 0
  ) {
    return null;
  }
  const live = liveSessions().get(thread.id);
  if (live?.stop != null || (live?.messageQuestions?.length ?? 0) > 0) return null;

  if (connection.status().phase !== "ready" || !orchestrationSync().caughtUp) return null;
  const scopes = connection.resourceSession()?.scopes;
  if (connection.capabilities()?.actions.dispatch !== true || !scopes?.includes("write") || !scopes.includes("exec")) {
    return null;
  }

  const snaps = providers();
  if (
    isProviderDisabled(thread.model.provider, state.settings.disabledProviders) ||
    !isProviderReadyForWork(findProvider(snaps, thread.model.provider))
  ) {
    return null;
  }
  const permission = providerPermissionSupport(thread.model.provider, thread.permissionMode, snaps);
  if (permission.state !== "exact" && permission.state !== "stricter") return null;

  const trustTarget = workspaceTrustTargetFor(thread.model.provider, { threadId: thread.id });
  if (trustTarget) {
    if (isTrustingWorkspace(trustTarget.provider, trustTarget.workspaceKey)) return null;
    const trust = getWorkspaceTrust(trustTarget);
    if (trust?.status !== "trusted" && trust?.status !== "not_applicable") return null;
  }

  return thread;
}

/** Sends a plain localized "Continue" message via `sendMessage`, without touching composer draft, attachments, or turn override. */
export async function continueNetworkTurn(turn: Turn): Promise<boolean> {
  const thread = untracked(() => continuableNetworkThread(turn));
  if (!thread) return false;
  return sendMessage(thread.id, t("common.continue"), [], [], undefined, false, null, thread.permissionMode);
}

/**
 * `references`: conversations selected by the user, which the agent may then read. `doc`: the composer's
 * document, remembered once sent so ↑ brings its tags back (`stores/sentDocs.ts`). `steer`: into the running turn,
 * rather than after it.
 */
export async function sendMessage(
  threadId: string,
  text: string,
  resources: ResourceRef[] = [],
  references: string[] = [],
  doc?: unknown,
  steer = false,
  /** Another model that answers this message alone, the conversation's model unchanged. */
  modelOverride: ModelSelection | null = null,
  /** Optional atomic guard: Host rejects if the thread's permissionMode changed. */
  expectedPermissionMode?: PermissionMode,
  /** Explicitly selected skill mentions (`[]` for none; distinguishes new messages from legacy records). */
  skills: readonly MessageSkillMention[] = [],
  /** Optional caller-supplied id to correlate the live `turn.requested` event with post-RPC scroll intent. */
  messageIdOverride?: string,
): Promise<boolean> {
  const current = deviceCache.capture();
  const messageId = messageIdOverride ?? newId();
  const skillList = [...skills];
  const sent = await run(
    {
      type: "thread.sendMessage",
      threadId,
      messageId,
      text,
      resources,
      ...(references.length ? { sessionIds: references } : {}),
      skills: skillList,
      ...(steer ? { steer } : {}),
      ...(modelOverride ? { modelOverride } : {}),
      ...(expectedPermissionMode !== undefined ? { expectedPermissionMode } : {}),
    },
    t("session.sendFailed"),
  );
  if (current() && sent && doc !== undefined) rememberSentDoc(messageId, doc, text, references, skillList);
  return sent;
}

export async function retryCodex(threadId: string, turnId: string, mode: "resume" | "fresh"): Promise<void> {
  const current = deviceCache.capture();
  const thread = orchestration().threads.get(threadId);
  if (!thread) return;
  if (mode === "fresh") {
    const { action } = await AlertDialog.show({
      title: t("message.codexFreshTitle"),
      description: t("message.codexFreshDescription"),
      actions: [
        { id: "continue", label: t("common.continue") },
        { id: "cancel", label: t("common.cancel"), role: "cancel" },
      ],
      closeOnEscape: true,
    });
    if (action !== "continue" || !current()) return;
  }
  await run(
    { type: "thread.retryCodex", threadId, turnId, mode, expectedPermissionMode: thread.permissionMode },
    t("session.sendFailed"),
  );
}

const pendingUiActions = new PendingUiActionTracker();
const pendingUiActionsVersion = signal(0);

function bumpPendingUiActions(): void {
  pendingUiActionsVersion.set(untracked(pendingUiActionsVersion) + 1);
}

registerManagedCache({
  name: "session.uiPendingActions",
  estimatedBytes: () => pendingUiActions.size * 160,
  onThreadDeleted(threadId) {
    if (pendingUiActions.deleteThread(threadId) > 0) bumpPendingUiActions();
  },
  onReset(liveThreadIds) {
    const changed =
      liveThreadIds === undefined ? pendingUiActions.clear() : pendingUiActions.retainThreads(liveThreadIds) > 0;
    if (changed) bumpPendingUiActions();
  },
  onClear() {
    if (pendingUiActions.clear()) bumpPendingUiActions();
  },
});

/** Reactive check for whether a Generative UI submit action currently has an in-flight RPC lock. */
export function isUiActionPending(threadId: string, ref: UiSubmittedActionRef): boolean {
  pendingUiActionsVersion();
  return pendingUiActions.has(threadId, uiSubmittedActionKey(ref));
}

/** Reactive list of in-flight submit `actionId`s belonging to one UI block. */
export function listPendingUiActionIds(
  threadId: string,
  sourceItemId: string,
  source: UiSubmittedActionRef["source"],
  blockIndex: number,
): readonly string[] {
  pendingUiActionsVersion();
  return pendingUiActions.listIdsForBlock(threadId, sourceItemId, source, blockIndex);
}

/**
 * Mode A direct card action submission: validates non-empty visible text, live writable thread, and
 * projection/in-flight deduplication, then dispatches a standard `thread.sendMessage` (`steer: false`)
 * carrying `uiAction` under the thread's current `permissionMode`.
 */
export async function submitUiBlockAction(
  threadId: string,
  uiAction: UiSubmittedActionRef,
  formattedMessage: string,
): Promise<boolean> {
  const textValidation = validateUiActionMessageText(formattedMessage);
  if (textValidation === "empty") {
    showToast(t("errors.reason.empty_message"), { tone: "error" });
    return false;
  }
  if (textValidation === "slash_command") {
    showToast(t("errors.reason.ui_action_invalid"), { tone: "error" });
    return false;
  }
  const validatedRef = buildUiSubmittedActionRef({
    itemId: uiAction.sourceItemId,
    source: uiAction.source,
    blockIndex: uiAction.blockIndex,
    actionId: uiAction.actionId,
  });
  if (!validatedRef) {
    showToast(t("errors.reason.ui_action_invalid"), { tone: "error" });
    return false;
  }
  const state = untracked(orchestration);
  const thread = state.threads.get(threadId);
  if (!isThreadWritableForUiAction(thread)) {
    showToast(thread ? t("errors.reason.thread_archived") : t("errors.reason.thread_not_found"), { tone: "error" });
    return false;
  }
  const load = untracked(conversations).get(threadId);
  const items = load?.status === "ready" ? load.state.items : undefined;
  const queue = state.queues.get(threadId);
  if (isUiActionSubmittedInProjection(items, queue, validatedRef)) return false;

  const actionKey = uiSubmittedActionKey(validatedRef);
  if (!pendingUiActions.begin(threadId, actionKey)) return false;
  bumpPendingUiActions();

  const current = deviceCache.capture();
  try {
    await connection.dispatch({
      type: "thread.sendMessage",
      threadId,
      messageId: newId(),
      text: formattedMessage,
      resources: [],
      references: [],
      skills: [],
      expectedPermissionMode: thread.permissionMode,
      uiAction: validatedRef,
    });
    return true;
  } catch (error) {
    if (current() && error instanceof RequestError && error.reason === "restore_frozen") {
      void openFrozenRestore(threadId);
      showToast(t("session.actionFailed", { action: t("session.sendFailed"), error: describeFailure(error) }), {
        tone: "error",
      });
      return false;
    }
    if (error instanceof RequestError && error.reason === "ui_action_already_submitted") {
      showToast(describeFailure(error));
      return false;
    }
    showToast(t("session.actionFailed", { action: t("session.sendFailed"), error: describeFailure(error) }), {
      tone: "error",
    });
    return false;
  } finally {
    if (current() && pendingUiActions.end(threadId, actionKey)) {
      bumpPendingUiActions();
    }
  }
}

/** The model a new conversation starts with: prefers a visible model from the first ready enabled provider. */
export function defaultModel(
  snapshots: readonly ProviderSnapshot[] | null,
  disabledProviders?: readonly ProviderId[] | null,
  hiddenModels?: readonly HiddenModel[] | null,
): ModelSelection | null {
  return selectAutoDefaultModel(snapshots, disabledProviders, hiddenModels);
}

function isolationFailed(why: string) {
  showToast(t("session.isolationFailed", { reason: why }), { tone: "error" });
  return null;
}

/**
 * The first message of a new conversation (home): creates the thread, opens it, then sends. `onCreated` runs
 * before the thread opens (the draft moves over, so a failed send leaves it there to edit). Resolves with the new
 * thread's id once the message was accepted, `null` otherwise.
 */
export async function startConversation(
  text: string,
  resources: ResourceRef[],
  model: ModelSelection,
  permissionMode: PermissionMode,
  onCreated: (threadId: string) => boolean,
  references: string[] = [],
  projectId: string | null = null,
  doc?: unknown,
  /** Another model that answers the first message alone (a single `@` locked to reply in place). */
  modelOverride: ModelSelection | null = null,
  isolation: ReturnType<typeof createWorktreeIntent> | null = null,
  skills: readonly MessageSkillMention[] = [],
  /** Returns `false` if the user navigated away while creation was in flight and should not be pulled back. */
  shouldOpen: () => boolean = () => true,
): Promise<string | null> {
  const current = deviceCache.capture();
  let binding: { workspaceId: string } | undefined;
  if (isolation) {
    if (!projectId || isolation.projectId !== projectId) return isolationFailed(blockLabels.invalid_workspace);
    if (!canCreate()) return isolationFailed(t("session.noCreateOrSendPermission"));
    try {
      // A request with a lost reply must be replayed verbatim, even after HEAD moved.
      if (!isolation.locked() && isolation.choice) {
        const source = await connection.request("git.branchInfo", { projectId });
        if (!current()) return null;
        if (!canCreate()) return isolationFailed(t("session.noCreateOrSendPermission"));
        if (!source?.atRoot || source.head !== isolation.choice.head || source.branch !== isolation.choice.source)
          return isolationFailed(t("branchPicker.sourceChanged"));
      }
      for (;;) {
        try {
          const { workspace } = await connection.request("worktree.create", isolation.begin(newId, text));
          if (!current()) return null;
          if (!canCreate()) return isolationFailed(t("session.noCreateOrSendPermission"));
          binding = isolatedBinding(workspace, projectId, connection.environmentId);
          break;
        } catch (error) {
          if (!current()) return null;
          if (error instanceof RequestError && error.code === "command_rejected") {
            if (error.reason === "branch_exists" && canCreate() && isolation.retryCollision(newId)) continue;
            if (error.reason !== "command_conflict") isolation.finish(error.code);
            if (error.reason === "branch_exists") return isolationFailed(t("branchPicker.taken"));
          }
          throw error;
        }
      }
    } catch (error) {
      return current() ? isolationFailed(failureMessage(error)) : null;
    }
  }
  const failure = t("session.createSessionFailed");
  let threadId: string;
  let review = false;
  if (isolation && binding) {
    const { command, commandId } = isolation.thread(newId, { ...binding, model, permissionMode });
    threadId = command.threadId;
    const outcome = await runSurely(command, failure, commandId, isolation.onThreadRefused);
    if (!current()) return null;
    if (outcome === "unknown") return isolationFailed(t("branchPicker.uncertain"));
    if (outcome !== "done") return null;
    const bound = orchestration().threads.get(threadId);
    if (
      !acceptsFirstDraft(bound, command) ||
      !bound ||
      orchestration().activeTurns.has(threadId) ||
      orchestration().queues.get(threadId)?.length
    )
      return isolationFailed(t("branchPicker.conflict"));
    review =
      command.permissionMode !== permissionMode ||
      bound.permissionMode !== permissionMode ||
      JSON.stringify(command.model) !== JSON.stringify(model) ||
      bound.model.provider !== model.provider ||
      bound.model.model !== model.model;
  } else {
    threadId = newId();
    if (
      !(await run({ type: "thread.create", threadId, projectId, title: "", model, permissionMode }, failure)) ||
      !current()
    )
      return null;
  }
  const openAfterCreate = shouldOpen();
  if (!onCreated(threadId)) return isolationFailed(t("branchPicker.conflict"));
  isolation?.finish("success");
  if (openAfterCreate) openThread(threadId);
  if (review) {
    showToast(t("branchPicker.review"));
    return null;
  }
  return (await sendMessage(
    threadId,
    text,
    resources,
    references,
    doc,
    false,
    modelOverride,
    isolation ? permissionMode : undefined,
    skills,
  ))
    ? threadId
    : null;
}

/** `/clear`: the next message starts a new provider conversation. */
export const clearContext = (threadId: string) =>
  run({ type: "thread.clearContext", threadId }, t("session.clearContextFailed"));

export async function interruptTurn(threadId: string): Promise<boolean> {
  const state = orchestration();
  const turn = state.activeTurns.get(threadId);
  if (turn) return run({ type: "turn.interrupt", threadId, turnId: turn.id }, t("session.stopFailed"));
  const tasks = [...state.tasks.values()]
    .filter((tsk) => tsk.requesterThreadId === threadId && ACTIVE_TASK_STATUSES.includes(tsk.status))
    .map((tsk) => ({ taskId: tsk.id, generation: tsk.generation }));
  return tasks.length > 0 && run({ type: "tasks.interrupt", threadId, tasks }, t("session.stopFailed"));
}

/** Esc in the side panel stops just the selected turn. */
export async function interruptTurnOnly(threadId: string) {
  const turn = orchestration().activeTurns.get(threadId);
  return (
    turn !== undefined &&
    run({ type: "turn.interrupt", threadId, turnId: turn.id, withTasks: false }, t("session.stopFailed"))
  );
}

/**
 * Reads the conversation's active goal from the Host (`thread.goal.get`). On failure toasts the raw
 * error and returns `null` (`ok: false`) so failures are never masked as "no goal".
 */
export async function readGoal(
  threadId: string,
): Promise<{ ok: true; goal: import("@suco/protocol").ThreadGoal | null } | { ok: false }> {
  try {
    const res = await connection.request("thread.goal.get", { threadId });
    return { ok: true, goal: res.goal };
  } catch (error) {
    showToast(t("session.readGoalFailed", { error: describeFailure(error) }), { tone: "error" });
    return { ok: false };
  }
}

/**
 * Ends the conversation's goal. Providers declaring `directGoalClear` clear it directly via RPC
 * (`thread.goal.clear`); others stop any running turn and send `/goal clear` as a message.
 */
export async function endGoal(threadId: string, provider: ProviderId, running: boolean): Promise<boolean> {
  if (providerDirectGoalClear(provider, providers())) {
    try {
      await connection.request("thread.goal.clear", { threadId });
      return true;
    } catch (error) {
      showToast(t("session.endGoalFailed", { error: describeFailure(error) }), { tone: "error" });
      return false;
    }
  }
  if (running && !(await interruptTurn(threadId))) return false;
  return sendMessage(threadId, "/goal clear");
}

export const respond = (record: RuntimeRequestRecord, answer: RuntimeAnswer) =>
  run(
    { type: "request.respond", threadId: record.threadId, requestId: record.id, ...requestTarget(record), answer },
    t("session.replyFailed"),
  );

/**
 * Replies to one or more active structured questions attached to an assistant message (`sourceItemId`).
 * Strictly dispatches `thread.replyMessageQuestion` using Suco identifiers only — never degrades to
 * `thread.sendMessage` or overrides the target model.
 */
export async function replyMessageQuestion(
  threadId: string,
  sourceItemId: string,
  answers: readonly MessageQuestionAnswerItem[],
): Promise<boolean> {
  if (answers.length === 0) return false;
  const state = untracked(orchestration);
  const thread = state.threads.get(threadId);
  if (!thread || thread.archivedAt !== null) {
    showToast(thread ? t("errors.reason.thread_archived") : t("errors.reason.thread_not_found"), { tone: "error" });
    return false;
  }
  const questionIndices = answers.map((a) => a.questionIndex);
  const messageId = newId();
  if (!messageQuestionSessions.beginDispatch({ messageId, threadId, sourceItemId, questionIndices })) {
    return false;
  }
  const current = deviceCache.capture();
  try {
    await connection.dispatch({
      type: "thread.replyMessageQuestion",
      threadId,
      sourceItemId,
      messageId,
      expectedPermissionMode: thread.permissionMode,
      answers: [...answers],
    });
    return true;
  } catch (error) {
    if (current()) {
      messageQuestionSessions.finishDispatch(messageId, untracked(liveSessions), untracked(orchestration));
    }
    if (current() && error instanceof RequestError && error.reason === "restore_frozen") {
      void openFrozenRestore(threadId);
    }
    showToast(t("session.actionFailed", { action: t("session.replyFailed"), error: describeFailure(error) }), {
      tone: "error",
    });
    return false;
  }
}

/** Explicitly dismisses an uncertain message-question reply queue entry without undo/restore. */
export const dismissUncertainQuestionReply = (threadId: string, messageId: string) => removeQueued(threadId, messageId);

/** Pauses the Host's non-blocking auto-resolve countdown on first user interaction (idempotent, silent on race). */
export async function pauseAutoResolve(threadId: string, requestId: string): Promise<boolean> {
  try {
    const result = await connection.request("request.pauseAutoResolve", { threadId, requestId });
    return result.paused;
  } catch {
    return false;
  }
}

export const removeQueued = (threadId: string, messageId: string) =>
  run({ type: "queue.remove", threadId, messageId }, t("session.deleteFailed"));
export const sendQueuedNow = (threadId: string, messageId: string) =>
  run({ type: "queue.sendNow", threadId, messageId }, t("session.sendNowFailed"));
export const resumeQueue = (threadId: string, plan: ResumeQueuePlan = resumeQueuePlan(orchestration(), threadId)) =>
  run(
    {
      type: "queue.resume",
      threadId,
      entryIds: plan.entryIds,
      releaseMessageId: plan.releaseMessageId,
      ...(plan.expectedPermissionMode !== undefined ? { expectedPermissionMode: plan.expectedPermissionMode } : {}),
    },
    t("session.resumeFailed"),
  );

/** A withdrawn legacy message may only exist in this undo operation. Keep it available until the user decides. */
async function offerWithdrawnText(message: string, texts: readonly string[], current: () => boolean): Promise<void> {
  const description = tp("session.undoLegacyText.one", "session.undoLegacyText.other", texts.length);
  let title = message;
  while (current()) {
    const { action } = await AlertDialog.show({
      title,
      description,
      actions: [
        { id: "copy", label: t("session.copyWithdrawnText") },
        { id: "close", label: t("common.close"), role: "cancel" },
      ],
      closeOnEscape: true,
    });
    if (action !== "copy" || !current()) return;
    const result = await Clipboard.writeText(texts.join("\n\n")).catch(() => "failed");
    if (result !== "failed") return;
    title = t("message.copyFailed");
  }
}

/** Single withdraw and bulk clear share the same receipt and device boundary. */
export async function withdrawQueued(entries: readonly QueueEntry[]): Promise<QueueEntry[]> {
  const current = deviceCache.capture();
  const { removed, uncertainTexts } = await withdrawQueueEntries(entries, current, async (entry, requireReceipt) => {
    const command = { type: "queue.remove", threadId: entry.threadId, messageId: entry.id } as const;
    const failure = t("session.deleteFailed");
    let refused: string | null = null;
    const onRefused = (reason: string | null) => {
      refused = reason;
    };
    if (requireReceipt) {
      const outcome = await runSurely(command, failure, newId(), onRefused);
      return outcome === "refused" ? { refused } : outcome;
    }
    return (await run(command, failure, onRefused)) ? "done" : { refused };
  });
  if (current() && uncertainTexts.length) {
    await offerWithdrawnText(t("session.withdrawUnconfirmed"), uncertainTexts, current);
  }
  return current() ? removed : [];
}

/**
 * Undoes withdrawing or clearing queued messages: back where they were, held ones held (`queue.restore`). An undo
 * too large for one command goes after the others instead, so that its commands cannot decide apart.
 */
export async function restoreQueued(
  threadId: string,
  entries: readonly QueueEntry[],
  atEnd = queueRestoreBatches(entries).length > 1,
): Promise<void> {
  const current = deviceCache.capture();
  const batches = queueRestoreBatches(entries);
  const result = await restoreQueueBatchesWithConflictIsolation({
    batches,
    atEnd,
    isCurrent: current,
    dispatchBatch: async (batch, batchAtEnd) => {
      await connection.dispatch({
        type: "queue.restore",
        threadId,
        entries: [...batch],
        ...(batchAtEnd ? { atEnd: batchAtEnd } : {}),
      });
    },
    getConflictReason: (error) => (error instanceof RequestError ? error.reason : null),
  });
  if (result.status === "aborted" || !current()) return;
  if (result.recoverableLegacyTexts.length || result.skippedConflictCount > 0) {
    const message =
      result.status === "failed"
        ? t("session.undoUnconfirmed")
        : result.restoredCount > 0
          ? tp(
              "session.undoPartialSkippedUiActions.one",
              "session.undoPartialSkippedUiActions.other",
              result.skippedConflictCount,
            )
          : tp("session.undoSkippedUiActions.one", "session.undoSkippedUiActions.other", result.skippedConflictCount);
    if (result.recoverableLegacyTexts.length) {
      await offerWithdrawnText(message, result.recoverableLegacyTexts, current);
      if (!current()) return;
    } else if (result.status === "completed") {
      showToast(message);
    }
  }
  if (result.status === "failed") {
    // What did not come back can still, placed as decided (what did is left as it is).
    const rest = new Set(result.remainingIds);
    const left = entries.filter((e) => rest.has(e.id));
    showToast(t("session.undoFailed", { error: describeFailure(result.error) }), {
      tone: "error",
      action: { label: t("common.retry"), run: () => void restoreQueued(threadId, left, result.retryAtEnd) },
    });
  }
}

/** Keep the same removal command ID across retries when editing or withdrawing a legacy message. */
export const takeQueued = (threadId: string, messageId: string) =>
  runSurely({ type: "queue.remove", threadId, messageId }, t("session.deleteFailed"));

export const setModel = (threadId: string, model: ModelSelection) =>
  run({ type: "thread.setModel", threadId, model }, t("session.switchModelFailed"));
export const setPermissionMode = (threadId: string, permissionMode: PermissionMode) =>
  run({ type: "thread.setPermissionMode", threadId, permissionMode }, t("session.switchPermissionFailed"));

/**
 * "Force stop": stops the turn without waiting for the provider. When that needs the shared provider
 * restarted and other sessions run on it, the user confirms first; the count the Host reports is what they agree
 * to, so a run that grew in between asks again.
 */
export async function forceStop(threadId: string, turnId: string): Promise<void> {
  let confirmed: number | null = null;
  for (;;) {
    let result;
    try {
      result = await connection.request("turn.forceStop", {
        commandId: randomUUID(),
        threadId,
        turnId,
        restartInterrupting: confirmed,
      });
    } catch (error) {
      showToast(t("session.forceStopFailed", { error: describeFailure(error) }), { tone: "error" });
      return;
    }
    if (result.outcome === "stopped") return;
    if (result.outcome === "failed") {
      showToast(t("session.forceStopStillRunning"), { tone: "error" });
      return;
    }
    const name = providerDisplayName(result.provider, providers());
    const { action } = await AlertDialog.show({
      title: t("session.forceStopTitle"),
      description: t("session.forceStopDesc", { name, count: result.othersRunning }),
      actions: [
        { id: "restart", label: t("session.restartAndStop"), role: "destructive" },
        { id: "cancel", label: t("common.cancel"), role: "cancel" },
      ],
      closeOnEscape: true,
    });
    if (action !== "restart") return;
    confirmed = result.othersRunning;
  }
}

/** Stops a delegated task with everything below it. */
export function cancelTask(taskId: string, generation: number): Promise<boolean> {
  return run({ type: "task.cancel", taskId, generation }, t("session.stopTaskFailed"));
}
