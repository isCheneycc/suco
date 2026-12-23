// Pure TS action state derivation, validation, DIP port contract, restore conflict isolation,
// and in-flight RPC lock tracker for Generative UI card submit buttons (`button` with `action.kind === "submit"`).
// Zero NSH imports so `node:test` covers every invariant directly and DIP layers stay acyclic.
import {
  CONTENT_BLOCKS_MAX_PER_MESSAGE,
  isSafeUiActionId,
  isUiActionSlashCommand,
  isWellFormedText,
  PRECOMPILED_UI_MAX_PER_MESSAGE,
  type Item,
  type PrecompiledUiSource,
  type QueueEntry,
  type QueueRestoreEntry,
  type Thread,
  type UiSubmittedActionRef,
} from "@suco/protocol/client";

/** DIP port handed to UI block renderers for Mode A direct action submission and reactive submission status. */
export interface UiBlockActionPort {
  readonly submit: (ref: UiSubmittedActionRef, formattedMessage: string) => void;
  readonly isSubmitted: (ref: UiSubmittedActionRef) => boolean;
  readonly isPending: (ref: UiSubmittedActionRef) => boolean;
}

const MAX_SOURCE_ITEM_ID_LENGTH = 128;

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
  readonly source: PrecompiledUiSource;
  readonly blockIndex: number;
  readonly actionId: string;
  readonly streaming?: boolean;
  readonly recordedOnly?: boolean;
}

/**
 * Builds a protocol-valid `UiSubmittedActionRef`, returning `null` whenever the block is still streaming
 * (closing SF-4 on the submission path), recorded-only, missing a valid `itemId`, outside source block bounds
 * (`fence: 0..3`, `block: 0..7`), or carrying an invalid/reserved `actionId` (excluding all 13 `FORBIDDEN_UI_ACTION_IDS`).
 */
export function buildUiSubmittedActionRef(params: BuildUiSubmittedActionRefParams): UiSubmittedActionRef | null {
  if (params.streaming === true || params.recordedOnly === true) return null;
  if (typeof params.itemId !== "string") return null;
  const sourceItemId = params.itemId.trim();
  if (
    sourceItemId === "" ||
    sourceItemId.length > MAX_SOURCE_ITEM_ID_LENGTH ||
    sourceItemId.includes("\0") ||
    !isWellFormedText(sourceItemId)
  ) {
    return null;
  }
  if (params.source !== "fence" && params.source !== "block") return null;
  if (!Number.isInteger(params.blockIndex) || params.blockIndex < 0) return null;
  const maxIndex = params.source === "fence" ? PRECOMPILED_UI_MAX_PER_MESSAGE : CONTENT_BLOCKS_MAX_PER_MESSAGE;
  if (params.blockIndex >= maxIndex) return null;
  if (!isSafeUiActionId(params.actionId)) return null;
  return {
    sourceItemId,
    source: params.source,
    blockIndex: params.blockIndex,
    actionId: params.actionId,
  };
}

/** True when a Host `queue.restore` rejection reason indicates a permanent per-entry UI action conflict. */
export function isUiActionRestoreConflictReason(reason: string | null | undefined): boolean {
  return reason === "ui_action_already_submitted" || reason === "ui_action_invalid";
}

export interface RestoreQueueBatchesOptions {
  readonly batches: readonly (readonly QueueRestoreEntry[])[];
  readonly atEnd: boolean;
  readonly isCurrent: () => boolean;
  readonly dispatchBatch: (entries: readonly QueueRestoreEntry[], atEnd: boolean) => Promise<void>;
  readonly getConflictReason: (error: unknown) => string | null | undefined;
}

export type RestoreQueueBatchesResult =
  | { readonly status: "aborted" }
  | { readonly status: "completed"; readonly restoredCount: number; readonly skippedConflictCount: number }
  | {
      readonly status: "failed";
      readonly error: unknown;
      readonly remainingIds: readonly string[];
      readonly restoredCount: number;
      readonly skippedConflictCount: number;
      readonly retryAtEnd: boolean;
    };

/**
 * Restores queued message batches while keeping Host `queue.restore` batch atomicity intact:
 * - On `ui_action_already_submitted` / `ui_action_invalid`:
 *   - A 1-entry batch is skipped without retrying and remaining batches proceed.
 *   - A multi-entry batch falls back to per-entry restoration in original order (`atEnd: true` once split
 *     across multiple commands so entries never invert relative order).
 * - Any non-conflict error stops immediately and returns the exact un-restored non-conflict `remainingIds`
 *   for user retry.
 */
export async function restoreQueueBatchesWithConflictIsolation(
  options: RestoreQueueBatchesOptions,
): Promise<RestoreQueueBatchesResult> {
  const { batches, isCurrent, dispatchBatch, getConflictReason } = options;
  let restoredCount = 0;
  let skippedConflictCount = 0;
  let effectiveAtEnd = options.atEnd;

  const remainingFrom = (batchIndex: number, entryIndex: number): string[] => {
    const ids: string[] = [];
    const currentBatch = batches[batchIndex];
    if (currentBatch) {
      for (let j = entryIndex; j < currentBatch.length; j++) {
        ids.push(currentBatch[j]!.messageId);
      }
    }
    for (let k = batchIndex + 1; k < batches.length; k++) {
      for (const entry of batches[k]!) {
        ids.push(entry.messageId);
      }
    }
    return ids;
  };

  for (let i = 0; i < batches.length; i++) {
    if (!isCurrent()) return { status: "aborted" };
    const batch = batches[i]!;
    if (batch.length === 0) continue;
    try {
      await dispatchBatch(batch, effectiveAtEnd);
      restoredCount += batch.length;
    } catch (error) {
      if (!isCurrent()) return { status: "aborted" };
      if (!isUiActionRestoreConflictReason(getConflictReason(error))) {
        return {
          status: "failed",
          error,
          remainingIds: remainingFrom(i, 0),
          restoredCount,
          skippedConflictCount,
          retryAtEnd: effectiveAtEnd,
        };
      }
      if (batch.length === 1) {
        skippedConflictCount += 1;
        continue;
      }
      effectiveAtEnd = true;
      for (let j = 0; j < batch.length; j++) {
        if (!isCurrent()) return { status: "aborted" };
        const entry = batch[j]!;
        try {
          await dispatchBatch([entry], effectiveAtEnd);
          restoredCount += 1;
        } catch (entryError) {
          if (!isCurrent()) return { status: "aborted" };
          if (isUiActionRestoreConflictReason(getConflictReason(entryError))) {
            skippedConflictCount += 1;
            continue;
          }
          return {
            status: "failed",
            error: entryError,
            remainingIds: remainingFrom(i, j),
            restoredCount,
            skippedConflictCount,
            retryAtEnd: effectiveAtEnd,
          };
        }
      }
    }
  }

  return { status: "completed", restoredCount, skippedConflictCount };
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
