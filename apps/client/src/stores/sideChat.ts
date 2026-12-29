// Side chats ("旁聊", `/side` and `/btw`): the composer's command, the reply "带回主对话" takes, what the
// main conversation gets, writable-side auto-send confirmation rules, receiver resolution, and promote draft transfer. Pure.
import type { Item, PermissionMode, ProviderSnapshot, Task, Thread } from "@suco/protocol/client";
import type { DocNode } from "./composerText.ts";
import type { StoredDraft } from "./drafts.ts";
import { providerSupportsSideChat } from "./providerMeta.ts";
import { untitledSession } from "./sidebarModel.ts";

/** `/side 问题` or `/btw 问题` (the whole message): the question, `""` for the command alone; `null`: not one. */
export function parseSideCommand(text: string): string | null {
  return parseSideCommandParts(text)?.question ?? null;
}

/**
 * Parses `/side <question>` or `/btw <question>` together with the exact UTF-16 start offset of `question` inside
 * `text`, so explicit skill spans can be shifted deterministically without common-prefix `/` ambiguity.
 */
export function parseSideCommandParts(text: string): { question: string; offset: number } | null {
  const match = /^(\s*\/(?:side|btw))(?:\s+([\s\S]*?))?\s*$/i.exec(text);
  if (!match) return null;
  const question = match[2] ?? "";
  if (question === "") return { question: "", offset: text.length };
  const afterCmd = match[1]!.length;
  const leadingWs = /^\s+/.exec(text.slice(afterCmd))?.[0].length ?? 0;
  return { question, offset: afterCmd + leadingWs };
}

export type SideAutoSendPlan =
  | { kind: "none" }
  | { kind: "send"; expectedPermissionMode: "plan" }
  | { kind: "confirm"; permissionMode: Exclude<PermissionMode, "plan"> };

/**
 * Decides how `/side` or `/btw` auto-send should proceed once the side chat is open:
 * - Empty text and no attachments: just open, nothing to send.
 * - Read-only (`plan`): send directly with `expectedPermissionMode: "plan"`.
 * - Any writable mode (`ask` / `auto` / `review` / `full`): require explicit user confirmation first.
 */
export function sideAutoSendPlan(
  question: string,
  resourceCount: number,
  permissionMode: PermissionMode,
): SideAutoSendPlan {
  if (question.trim() === "" && resourceCount === 0) return { kind: "none" };
  if (permissionMode === "plan") return { kind: "send", expectedPermissionMode: "plan" };
  return { kind: "confirm", permissionMode };
}

export type SidePostConfirmDecision =
  | { kind: "send"; expectedPermissionMode: PermissionMode }
  | { kind: "aborted_view_changed" }
  | { kind: "aborted_thread_missing" }
  | { kind: "aborted_permission_changed"; currentMode: PermissionMode };

/**
 * Re-checks state right after the user confirms sending to a writable side chat:
 * aborts if the main view switched away, the side chat vanished or no longer matches the owner,
 * or its `permissionMode` changed while the confirmation dialog was open.
 */
export function sidePostConfirmDecision(params: {
  initialMainThreadId: string | null;
  currentMainThreadId: string | null;
  sideMatchesOwner: boolean;
  initialMode: PermissionMode;
  currentMode: PermissionMode | null;
}): SidePostConfirmDecision {
  if (params.currentMainThreadId !== params.initialMainThreadId) return { kind: "aborted_view_changed" };
  if (!params.sideMatchesOwner || params.currentMode === null) return { kind: "aborted_thread_missing" };
  if (params.currentMode !== params.initialMode) {
    return { kind: "aborted_permission_changed", currentMode: params.currentMode };
  }
  return { kind: "send", expectedPermissionMode: params.initialMode };
}

export interface SideTargetInfo {
  ownerId: string | null;
  owner: Thread | null;
  isMain: boolean;
  taskNumber: number | null;
  /** Compact receiver label for narrow surfaces such as tabs (e.g. `#2` for a numbered delegation). */
  shortLabel: string;
  /** Full receiver label (e.g. `#2 Task title`, `#2`, thread title, or localized untitled session). */
  label: string;
  canSend: boolean;
  unavailableReason: "missing" | "archived" | null;
}

/**
 * Resolves the true receiver (owner) of a side chat, distinguishing the active main session from a
 * delegated child session and checking whether the receiver is missing or archived.
 */
export function resolveSideTarget(
  state: { threads: ReadonlyMap<string, Thread>; tasks: ReadonlyMap<string, Task> },
  sideThreadId: string,
  mainThreadId: string | null,
): SideTargetInfo {
  const side = state.threads.get(sideThreadId);
  const ownerId = side?.parentThreadId ?? null;
  const owner = ownerId !== null ? (state.threads.get(ownerId) ?? null) : null;
  let task: Task | undefined;
  if (ownerId !== null) {
    for (const candidate of state.tasks.values()) {
      if (candidate.childThreadId === ownerId) {
        task = candidate;
        break;
      }
    }
  }
  const taskNumber = task && task.number > 0 ? task.number : null;
  const title = (task?.title || owner?.title || "").trim();
  const label =
    taskNumber !== null ? (title ? `#${taskNumber} ${title}` : `#${taskNumber}`) : title || untitledSession();
  const shortLabel = taskNumber !== null ? `#${taskNumber}` : label;
  const isMain = ownerId !== null && mainThreadId !== null && ownerId === mainThreadId;
  const unavailableReason: "missing" | "archived" | null =
    owner === null ? "missing" : owner.archivedAt !== null ? "archived" : null;
  return {
    ownerId,
    owner,
    isMain,
    taskNumber,
    shortLabel,
    label,
    canSend: unavailableReason === null,
    unavailableReason,
  };
}

/** Finds the active (unarchived) side chat belonging to `ownerThreadId`, or `undefined` when none exists. */
export function activeSideChatOf(
  threads: Iterable<Thread> | ReadonlyMap<string, Thread>,
  ownerThreadId: string | null | undefined,
): Thread | undefined {
  if (!ownerThreadId) return undefined;
  const list = threads instanceof Map ? threads.values() : threads;
  for (const candidate of list) {
    if (candidate.origin === "side" && candidate.parentThreadId === ownerThreadId && candidate.archivedAt === null) {
      return candidate;
    }
  }
  return undefined;
}

export type SideChatAvailability =
  | { kind: "reopen"; sideThread: Thread }
  | { kind: "create" }
  | { kind: "unavailable"; reason: "missing" | "side_thread" | "archived" | "provider_unsupported" };

/**
 * Shared availability check for opening or reopening an owner session's side chat across Workbench, Command
 * Palette, Composer, and `openSideChat`:
 * - Reopens an existing active side chat even if the owner later switched to a provider without `plan` support.
 * - Requires `plan` support only when creating a brand-new side chat.
 */
export function resolveOwnerSideChatAvailability(
  owner: Thread | null | undefined,
  threads: Iterable<Thread> | ReadonlyMap<string, Thread>,
  snapshots?: readonly ProviderSnapshot[] | null,
): SideChatAvailability {
  if (!owner) return { kind: "unavailable", reason: "missing" };
  if (owner.origin === "side") return { kind: "unavailable", reason: "side_thread" };
  if (owner.archivedAt !== null) return { kind: "unavailable", reason: "archived" };
  const existing = activeSideChatOf(threads, owner.id);
  if (existing) return { kind: "reopen", sideThread: existing };
  if (providerSupportsSideChat(owner.model.provider, snapshots) === "unsupported") {
    return { kind: "unavailable", reason: "provider_unsupported" };
  }
  return { kind: "create" };
}

export type ReopenSideResolution<T extends { sourceThreadId: string; targetThreadId: string }> =
  | { kind: "reopen"; tab: T; isMain: boolean }
  | { kind: "open_main"; ownerThreadId: string | null };

/**
 * Determines whether workbench "+" should reopen `lastSide` or fall back to opening the main session's side chat.
 * Only reopens `lastSide` when both the side chat and its owner exist and are unarchived.
 */
export function resolveReopenSide<T extends { sourceThreadId: string; targetThreadId: string }>(
  lastSide: T | null | undefined,
  threads: ReadonlyMap<string, Thread>,
  mainThreadId: string | null,
): ReopenSideResolution<T> {
  if (lastSide) {
    const side = threads.get(lastSide.targetThreadId);
    const owner = threads.get(lastSide.sourceThreadId);
    if (
      side?.origin === "side" &&
      side.parentThreadId === lastSide.sourceThreadId &&
      side.archivedAt === null &&
      owner !== undefined &&
      owner.archivedAt === null
    ) {
      return { kind: "reopen", tab: lastSide, isMain: lastSide.sourceThreadId === mainThreadId };
    }
  }
  return { kind: "open_main", ownerThreadId: mainThreadId };
}

export type WorkbenchSideChatAction<T extends { sourceThreadId: string; targetThreadId: string }> =
  | { kind: "reopen_last"; tab: T; isMain: boolean }
  | { kind: "open_main"; availability: SideChatAvailability };

/**
 * Resolves the workbench "+" Side Chat entry: reopens valid `lastSide` when available; otherwise evaluates
 * the main session's real side-chat availability (including reopening an existing main side chat when
 * `lastSide` is absent and the main session switched to a provider without `plan` support).
 */
export function resolveWorkbenchSideChatAction<T extends { sourceThreadId: string; targetThreadId: string }>(
  lastSide: T | null | undefined,
  threads: ReadonlyMap<string, Thread>,
  mainThread: Thread | null | undefined,
  snapshots?: readonly ProviderSnapshot[] | null,
): WorkbenchSideChatAction<T> {
  const plan = resolveReopenSide(lastSide, threads, mainThread?.id ?? null);
  if (plan.kind === "reopen") {
    return { kind: "reopen_last", tab: plan.tab, isMain: plan.isMain };
  }
  return {
    kind: "open_main",
    availability: resolveOwnerSideChatAvailability(mainThread, threads, snapshots),
  };
}

/** The side chat's latest reply with text (what the panel's "带回主对话" takes); `null`: none yet. */
export function latestReply(items: Iterable<Item>): string | null {
  let latest: { ordinal: number; text: string } | null = null;
  for (const item of items) {
    if (item.kind !== "assistant_message" || item.text.trim() === "") continue;
    if (!latest || item.ordinal > latest.ordinal) latest = { ordinal: item.ordinal, text: item.text };
  }
  return latest?.text ?? null;
}

/**
 * What the main conversation gets for a side chat's reply: the user's own message sent to the model.
 * Intentionally locale-independent so changing UI language never alters AI input serialization.
 */
export function bringBackText(reply: string): string {
  return `来自旁聊：\n\n${reply.trim()}`;
}

export interface ComposerDraftTransferState {
  fromHasText: boolean;
  fromAttachmentCount: number;
  toHasText: boolean;
  toAttachmentCount: number;
  maxAttachments: number;
}

export type ComposerDraftTransferPlan = { kind: "noop" } | { kind: "move" } | { kind: "conflict"; canMerge: boolean };

/**
 * Decides how to transfer a side chat's unsent text + attachments as one atomic unit (R1-6).
 * - Empty source: no-op.
 * - Empty target: direct move.
 * - Non-empty target (text or attachments): conflict; merge is offered only when total attachments stay within limit.
 */
export function planComposerDraftTransfer(state: ComposerDraftTransferState): ComposerDraftTransferPlan {
  const fromHasAny = state.fromHasText || state.fromAttachmentCount > 0;
  if (!fromHasAny) return { kind: "noop" };
  const toHasAny = state.toHasText || state.toAttachmentCount > 0;
  if (!toHasAny) return { kind: "move" };
  return {
    kind: "conflict",
    canMerge: state.fromAttachmentCount + state.toAttachmentCount <= state.maxAttachments,
  };
}

/** Merges two non-empty composer drafts by appending `source` blocks after `target` blocks. */
export function mergeDraftDocs(target: StoredDraft, source: StoredDraft): StoredDraft {
  const targetBlocks = Array.isArray(target.doc.json.content) ? target.doc.json.content : [];
  const sourceBlocks = Array.isArray(source.doc.json.content) ? source.doc.json.content : [];
  const json: DocNode = {
    type: "doc",
    content: [...targetBlocks, ...sourceBlocks],
  };
  const text = [target.text, source.text].filter((s) => s.length > 0).join("\n");
  return {
    doc: { source: target.doc.source, json },
    text,
    updatedAt: Math.max(target.updatedAt, source.updatedAt),
  };
}

/**
 * Reconciles unsent drafts from promoted side chats on snapshot load / reconnect BEFORE `pruneDrafts` deletes
 * orphaned thread keys (R1-5).
 */
export async function reconcilePromotedDrafts(
  threads: Iterable<Pick<Thread, "id" | "promotedFromSideId">>,
  hasSourceDraft: (sideThreadId: string) => boolean,
  transfer: (sideThreadId: string, childThreadId: string) => Promise<void>,
): Promise<number> {
  let migrated = 0;
  for (const thread of threads) {
    const sideId = thread.promotedFromSideId;
    if (!sideId || !hasSourceDraft(sideId)) continue;
    await transfer(sideId, thread.id);
    migrated++;
  }
  return migrated;
}

export type PromoteDraftConflictResolution = "keep_new" | "use_side" | "merge" | "defer";

/**
 * Maps the conflict dialog outcome to an explicit resolution (R2-1):
 * only an explicit `"keep_new"` discards the source draft/attachments; closing the dialog (`null`)
 * returns `"defer"` so source text and attachments remain intact and protected from pruning.
 */
export function resolvePromoteDraftConflictAction(
  action: string | null | undefined,
  canMerge: boolean,
): PromoteDraftConflictResolution {
  if (action === "keep_new") return "keep_new";
  if (action === "use_side") return "use_side";
  if (action === "merge" && canMerge) return "merge";
  return "defer";
}

/** Merges live thread IDs with deferred promote-conflict source IDs so `pruneDrafts` never drops unresolved drafts (R2-1). */
export function liveThreadIdsForDraftPrune(
  liveThreadIds: Iterable<string>,
  pendingConflictSourceIds: Iterable<string>,
): Set<string> {
  const kept = new Set<string>(liveThreadIds);
  for (const id of pendingConflictSourceIds) kept.add(id);
  return kept;
}

/**
 * Deduplicates concurrent or repeated `sideThreadId -> threadId` draft transfers (real-time `thread.sidePromoted`
 * event, RPC response callback, and snapshot reconnect) so each settled promotion runs at most once (R1-5).
 * When a conflict dialog is dismissed without choosing (`"deferred"`), clears the settled marker and records
 * `fromThreadId` in `pendingSourceIds()` so future attempts can re-prompt and `pruneDrafts` preserves the source (R2-1).
 */
export function createPromoteTransferDeduper() {
  const seen = new Map<string, Promise<void>>();
  const pendingConflicts = new Set<string>();
  const run = (
    fromThreadId: string,
    toThreadId: string,
    execute: () => Promise<"settled" | "deferred">,
  ): Promise<void> => {
    const key = `${fromThreadId}->${toThreadId}`;
    const existing = seen.get(key);
    if (existing) return existing;
    const task = execute().then(
      (outcome) => {
        if (outcome === "deferred") {
          seen.delete(key);
          pendingConflicts.add(fromThreadId);
        } else {
          pendingConflicts.delete(fromThreadId);
        }
      },
      (error) => {
        seen.delete(key);
        throw error;
      },
    );
    seen.set(key, task);
    return task;
  };
  return Object.assign(run, {
    pendingSourceIds: (): ReadonlySet<string> => pendingConflicts,
  });
}
