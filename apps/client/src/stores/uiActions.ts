// New submissions use OpenUI. Receipts and queue restoration also handle previously accepted legacy actions.
import {
  isUiActionSlashCommand,
  isUiSubmittedActionRef,
  type Item,
  type QueueEntry,
  type QueueRestoreEntry,
  type Thread,
  type UiSubmittedActionRef,
  type UiSubmittedActionSource,
} from "@suco/protocol/client";

/** OpenUI submission and status access for the client renderer. */
export interface UiBlockActionPort {
  readonly submit: (ref: UiSubmittedActionRef, formattedMessage: string) => void;
  readonly isSubmitted: (ref: UiSubmittedActionRef) => boolean;
  readonly isPending: (ref: UiSubmittedActionRef) => boolean;
  readonly listSubmittedIds?: (
    sourceItemId: string,
    source: UiSubmittedActionSource,
    blockIndex: number,
  ) => readonly string[];
  readonly listPendingIds?: (
    sourceItemId: string,
    source: UiSubmittedActionSource,
    blockIndex: number,
  ) => readonly string[];
}

const EMPTY_SUBMITTED_SET: ReadonlySet<string> = new Set();
const submittedItemsMemo = new WeakMap<object, ReadonlySet<string>>();
const submittedQueueMemo = new WeakMap<object, ReadonlySet<string>>();

/**
 * Canonical deduplication key matching Host `conversationDecider.ts`:
 * `${sourceItemId}\0${source}\0${blockIndex}\0${actionId}`.
 */
export function uiSubmittedActionKey(ref: UiSubmittedActionRef): string {
  return `${ref.sourceItemId}\0${ref.source}\0${ref.blockIndex}\0${ref.actionId}`;
}

/**
 * Collects all submitted UI action keys from a `ConversationState.items` map, memoized by WeakMap on the
 * immutable map reference for O(1) repeated lookups with zero memory retention once evicted or replaced.
 */
export function collectSubmittedUiActionsFromItems(items: ReadonlyMap<string, Item> | undefined): ReadonlySet<string> {
  if (items === undefined || items.size === 0) return EMPTY_SUBMITTED_SET;
  const cached = submittedItemsMemo.get(items);
  if (cached !== undefined) return cached;
  let set: Set<string> | null = null;
  for (const item of items.values()) {
    if (item.kind === "user_message" && item.uiAction !== undefined) {
      set ??= new Set();
      set.add(uiSubmittedActionKey(item.uiAction));
    }
  }
  const result: ReadonlySet<string> = set ?? EMPTY_SUBMITTED_SET;
  submittedItemsMemo.set(items, result);
  return result;
}

/**
 * Collects all submitted UI action keys from a thread's `QueueEntry[]`, memoized by WeakMap on the immutable
 * queue array reference for O(1) repeated lookups with zero stale entries when queued items are withdrawn/restored.
 */
export function collectSubmittedUiActionsFromQueue(queue: readonly QueueEntry[] | undefined): ReadonlySet<string> {
  if (queue === undefined || queue.length === 0) return EMPTY_SUBMITTED_SET;
  const cached = submittedQueueMemo.get(queue);
  if (cached !== undefined) return cached;
  let set: Set<string> | null = null;
  for (const entry of queue) {
    if (entry.uiAction !== undefined) {
      set ??= new Set();
      set.add(uiSubmittedActionKey(entry.uiAction));
    }
  }
  const result: ReadonlySet<string> = set ?? EMPTY_SUBMITTED_SET;
  submittedQueueMemo.set(queue, result);
  return result;
}

/** True when `ref` is already present in either persisted conversation `items` or the thread's pending `queue`. */
export function isUiActionSubmittedInProjection(
  items: ReadonlyMap<string, Item> | undefined,
  queue: readonly QueueEntry[] | undefined,
  ref: UiSubmittedActionRef,
): boolean {
  const key = uiSubmittedActionKey(ref);
  return collectSubmittedUiActionsFromQueue(queue).has(key) || collectSubmittedUiActionsFromItems(items).has(key);
}

/**
 * Lists all submitted `actionId`s belonging to one `(sourceItemId, source, blockIndex)` across
 * persisted conversation `items` and the pending `queue` (sorted, deduplicated) for native OpenUI locking.
 */
export function collectSubmittedUiActionIdsForBlock(
  items: ReadonlyMap<string, Item> | undefined,
  queue: readonly QueueEntry[] | undefined,
  sourceItemId: string,
  source: UiSubmittedActionSource,
  blockIndex: number,
): readonly string[] {
  const prefix = `${sourceItemId}\0${source}\0${blockIndex}\0`;
  const ids = new Set<string>();
  for (const key of collectSubmittedUiActionsFromItems(items)) {
    if (key.startsWith(prefix)) ids.add(key.slice(prefix.length));
  }
  for (const key of collectSubmittedUiActionsFromQueue(queue)) {
    if (key.startsWith(prefix)) ids.add(key.slice(prefix.length));
  }
  return ids.size === 0 ? [] : Array.from(ids).toSorted();
}

/** True when the thread exists and is not archived (writable for Mode A card action submission). */
export function isThreadWritableForUiAction<T extends Pick<Thread, "archivedAt">>(
  thread: T | undefined,
): thread is T & { readonly archivedAt: null } {
  return thread !== undefined && thread.archivedAt === null;
}

export type UiActionMessageValidation = "ok" | "empty" | "slash_command";

/**
 * Validates visible text produced by a Generative UI card submit action:
 * - `"empty"` when blank/whitespace-only
 * - `"slash_command"` when starting with `/` after optional leading whitespace (e.g. `"/goal clear"`)
 * - `"ok"` otherwise (mid-sentence paths such as `"采用 /src/app.ts 方案"` are permitted)
 */
export function validateUiActionMessageText(text: string): UiActionMessageValidation {
  if (text.trim() === "") return "empty";
  if (isUiActionSlashCommand(text)) return "slash_command";
  return "ok";
}

export interface BuildUiSubmittedActionRefParams {
  readonly itemId?: string;
  readonly source: UiSubmittedActionSource;
  readonly blockIndex: number;
  readonly actionId: string;
  readonly streaming?: boolean;
  readonly recordedOnly?: boolean;
}

/** New submissions require a live OpenUI block. Persisted actions from retired sources remain readable. */
export function buildUiSubmittedActionRef(params: BuildUiSubmittedActionRefParams): UiSubmittedActionRef | null {
  if (params.streaming || params.recordedOnly || params.source !== "openuiFence") return null;
  if (typeof params.itemId !== "string") return null;
  const sourceItemId = params.itemId.trim();
  if (!sourceItemId || sourceItemId.includes("\0")) return null;
  const ref = { sourceItemId, source: params.source, blockIndex: params.blockIndex, actionId: params.actionId };
  return isUiSubmittedActionRef(ref) ? ref : null;
}

/** True when a Host `queue.restore` rejection reason indicates a permanent per-entry UI action conflict. */
export function isUiActionRestoreConflictReason(reason: string | null | undefined): boolean {
  return reason === "ui_action_already_submitted" || reason === "ui_action_invalid";
}

function isLegacyAction(entry: Pick<QueueEntry, "uiAction">): boolean {
  return entry.uiAction?.source === "fence" || entry.uiAction?.source === "block";
}

/** Only acknowledged withdrawals can be undone. A lost receipt must not discard the last copy of a legacy message. */
export async function withdrawQueueEntries(
  entries: readonly QueueEntry[],
  isCurrent: () => boolean,
  remove: (entry: QueueEntry, requireReceipt: boolean) => Promise<"done" | "unknown" | { refused: string | null }>,
): Promise<{ removed: QueueEntry[]; uncertainTexts: string[] }> {
  const removed: QueueEntry[] = [];
  const uncertainTexts: string[] = [];
  for (const entry of entries) {
    if (!isCurrent()) break;
    const legacy = isLegacyAction(entry);
    const outcome = await remove(entry, legacy);
    if (outcome === "done") {
      removed.push(entry);
      continue;
    }
    if (outcome === "unknown") {
      if (legacy) uncertainTexts.push(entry.text);
      break;
    }
    // Only an entry-specific race or lock lets us continue. Repeated timeouts can exhaust the undo window.
    const reason = outcome.refused;
    if (reason !== "message_not_found" && reason !== "message_steering" && reason !== "message_locked") break;
  }
  return { removed, uncertainTexts };
}

export interface RestoreQueueBatchesOptions {
  readonly batches: readonly (readonly QueueRestoreEntry[])[];
  readonly atEnd: boolean;
  readonly isCurrent: () => boolean;
  readonly dispatchBatch: (entries: readonly QueueRestoreEntry[], atEnd: boolean) => Promise<void>;
  readonly getConflictReason: (error: unknown) => string | null | undefined;
}

interface RestoreQueueProgress {
  readonly restoredCount: number;
  readonly skippedConflictCount: number;
  /** Withdrawn legacy messages may have no other surviving copy. Preserve their text in queue order. */
  readonly recoverableLegacyTexts: readonly string[];
}

export type RestoreQueueBatchesResult =
  | { readonly status: "aborted" }
  | (RestoreQueueProgress & { readonly status: "completed" })
  | (RestoreQueueProgress & {
      readonly status: "failed";
      readonly error: unknown;
      readonly remainingIds: readonly string[];
      readonly retryAtEnd: boolean;
    });

/**
 * Host restores are atomic per command. Split only item-specific rejections, preserving queue order.
 * Invalid actions are final. Missing links or attachments can recover, so keep these IDs for retry.
 * A transport or permission failure stops dispatch and retains the entire unconfirmed tail.
 */
export async function restoreQueueBatchesWithConflictIsolation(
  options: RestoreQueueBatchesOptions,
): Promise<RestoreQueueBatchesResult> {
  const { batches, isCurrent, dispatchBatch, getConflictReason } = options;
  const pending = batches.toReversed();
  const progress = { restoredCount: 0, skippedConflictCount: 0, recoverableLegacyTexts: [] as string[] };
  const remainingIds: string[] = [];
  let failure: unknown;
  let atEnd = options.atEnd;
  const retain = (entry: QueueRestoreEntry, retry: boolean) => {
    if (retry) remainingIds.push(entry.messageId);
    else progress.skippedConflictCount++;
    if (isLegacyAction(entry)) progress.recoverableLegacyTexts.push(entry.text);
  };

  while (pending.length) {
    if (!isCurrent()) return { status: "aborted" };
    const batch = pending.pop()!;
    if (!batch.length) continue;
    try {
      await dispatchBatch(batch, atEnd);
      progress.restoredCount += batch.length;
    } catch (error) {
      if (!isCurrent()) return { status: "aborted" };
      const reason = getConflictReason(error);
      const conflict = isUiActionRestoreConflictReason(reason);
      if (conflict || reason === "session_unavailable" || reason === "resource_invalid") {
        if (batch.length > 1) {
          atEnd = true;
          for (let i = batch.length - 1; i >= 0; i--) pending.push([batch[i]!]);
        } else {
          if (!conflict) failure ??= error;
          retain(batch[0]!, !conflict);
        }
        continue;
      }
      failure = error;
      pending.push(batch);
      for (const rest of pending.toReversed()) {
        for (const entry of rest) retain(entry, true);
      }
      break;
    }
  }
  if (!isCurrent()) return { status: "aborted" };
  return remainingIds.length
    ? { status: "failed", error: failure, remainingIds, ...progress, retryAtEnd: atEnd }
    : { status: "completed", ...progress };
}

/**
 * Per-thread tracker for in-flight `thread.sendMessage` UI action RPCs (`threadId -> Set<actionKey>`).
 * Prevents rapid double-click duplicate dispatches and integrates with `MemoryGovernor` lifecycle cleanup
 * (`deleteThread` / `retainThreads` / `clear`) without pressure-based trimming of active in-flight locks.
 */
export class PendingUiActionTracker {
  readonly #byThread = new Map<string, Set<string>>();
  #count = 0;

  /** Total number of active in-flight action locks across all threads. */
  get size(): number {
    return this.#count;
  }

  /** Whether `(threadId, actionKey)` is currently in flight. */
  has(threadId: string, actionKey: string): boolean {
    return this.#byThread.get(threadId)?.has(actionKey) ?? false;
  }

  /** Lists all in-flight `actionId`s for one `(threadId, sourceItemId, source, blockIndex)` (sorted). */
  listIdsForBlock(
    threadId: string,
    sourceItemId: string,
    source: UiSubmittedActionSource,
    blockIndex: number,
  ): readonly string[] {
    const set = this.#byThread.get(threadId);
    if (!set || set.size === 0) return [];
    const prefix = `${sourceItemId}\0${source}\0${blockIndex}\0`;
    const ids: string[] = [];
    for (const key of set) {
      if (key.startsWith(prefix)) ids.push(key.slice(prefix.length));
    }
    return ids.length === 0 ? [] : ids.toSorted();
  }

  /** Acquires the in-flight lock for `(threadId, actionKey)`; returns `false` if already locked or invalid. */
  begin(threadId: string, actionKey: string): boolean {
    if (!threadId || !actionKey) return false;
    let set = this.#byThread.get(threadId);
    if (set?.has(actionKey)) return false;
    if (!set) {
      set = new Set();
      this.#byThread.set(threadId, set);
    }
    set.add(actionKey);
    this.#count += 1;
    return true;
  }

  /** Releases the in-flight lock for `(threadId, actionKey)`; returns `true` if a lock was removed. */
  end(threadId: string, actionKey: string): boolean {
    const set = this.#byThread.get(threadId);
    if (!set || !set.delete(actionKey)) return false;
    this.#count -= 1;
    if (set.size === 0) this.#byThread.delete(threadId);
    return true;
  }

  /** Removes all in-flight locks belonging to `threadId`; returns the number of locks removed. */
  deleteThread(threadId: string): number {
    const set = this.#byThread.get(threadId);
    if (!set) return 0;
    const removed = set.size;
    this.#byThread.delete(threadId);
    this.#count -= removed;
    return removed;
  }

  /** Retains only threads in `liveThreadIds` (for `MemoryGovernor.onReset`); returns the number of locks removed. */
  retainThreads(liveThreadIds: ReadonlySet<string>): number {
    let removed = 0;
    for (const [threadId, set] of this.#byThread) {
      if (liveThreadIds.has(threadId)) continue;
      removed += set.size;
      this.#byThread.delete(threadId);
    }
    this.#count -= removed;
    return removed;
  }

  /** Clears all in-flight locks; returns `true` if any locks were removed. */
  clear(): boolean {
    if (this.#count === 0) return false;
    this.#byThread.clear();
    this.#count = 0;
    return true;
  }
}
