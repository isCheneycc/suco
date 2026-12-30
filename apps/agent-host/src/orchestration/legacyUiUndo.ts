/**
 * Host-local compatibility support for retired legacy Generative UI (`suco-ui` `fence` / `block`) queue entries.
 *
 * Scope:
 * - New `fence` / `block` submissions are permanently rejected.
 * - Already-queued historical entries may still be explicitly withdrawn (`queue.remove`) and restored once
 *   (`queue.restore`) within a bounded in-memory window (5 min, 256 entries, 256 KiB).
 *
 * Retirement condition: once no supported historical SQLite databases can still hold live `queue_entries` with
 * `uiAction.source` of `"fence"` or `"block"`, this module and its minimal hooks in `Orchestrator` and
 * `conversationDecider` can be removed while keeping persisted read-only `items.uiAction` records intact.
 */
import {
  ModelSelection,
  UI_BLOCK_TYPE,
  UI_BLOCK_VERSION,
  type Command,
  type Item,
  type OrchestrationEvent,
  type QueueEntry,
  type QueueRestoreEntry,
  type UiSubmittedActionRef,
} from "@suco/protocol";
import { intentDigest } from "./intentDigest.ts";
import { isQuestionReplyEntry } from "./messageQuestions.ts";
import type { ReadModel } from "./readModel.ts";
import { CommandRejected } from "./types.ts";

type LegacyUiActionSource = "fence" | "block";

/** True for retired legacy Generative UI sources that no longer accept new submissions. */
export function isLegacyUiActionSource(source: UiSubmittedActionRef["source"]): source is LegacyUiActionSource {
  return source === "fence" || source === "block";
}

/**
 * Classifies `session_unavailable` on retired legacy UI restore entries as `ui_action_invalid` so mixed-batch
 * restore can isolate the legacy entry instead of blocking ordinary entries. Ordinary and OpenUI errors pass through.
 */
export function mapLegacyUiRestoreLinkError(uiAction: UiSubmittedActionRef | undefined, error: unknown): unknown {
  if (
    uiAction !== undefined &&
    isLegacyUiActionSource(uiAction.source) &&
    error instanceof CommandRejected &&
    error.code === "session_unavailable"
  ) {
    return new CommandRejected(
      "ui_action_invalid",
      `legacy UI action ${uiAction.source}:${uiAction.blockIndex}:${uiAction.actionId} on item ${uiAction.sourceItemId} references an unavailable session link`,
    );
  }
  return error;
}

/**
 * Validates restoring an actively withdrawn historical legacy (`fence` / `block`) UI queue entry against its
 * interactive assistant source item and live Host-local undo evidence. Pure: never mutates undo state.
 */
export function validateLegacyUiRestore(
  sourceItem: Extract<Item, { kind: "assistant_message" }>,
  threadId: string,
  entry: QueueRestoreEntry,
  legacyUiUndo: LegacyUiUndoLookup | undefined,
  now: number,
): void {
  const { uiAction } = entry;
  if (uiAction?.source === "fence") {
    if (sourceItem.text.trim().length === 0) {
      throw new CommandRejected(
        "ui_action_invalid",
        `UI action source item ${uiAction.sourceItemId} has no fence text`,
      );
    }
  } else if (uiAction?.source === "block") {
    const block = Array.isArray(sourceItem.blocks) ? sourceItem.blocks[uiAction.blockIndex] : undefined;
    if (!block || block.type !== UI_BLOCK_TYPE || block.version !== UI_BLOCK_VERSION) {
      throw new CommandRejected(
        "ui_action_invalid",
        `UI action source item ${uiAction.sourceItemId} has no ${UI_BLOCK_TYPE} v${UI_BLOCK_VERSION} block at index ${uiAction.blockIndex}`,
      );
    }
  } else {
    throw new CommandRejected("ui_action_invalid", `unsupported legacy UI action source ${uiAction?.source ?? "none"}`);
  }
  if (!legacyUiUndo?.matches(threadId, entry, now)) {
    throw new CommandRejected(
      "ui_action_invalid",
      `legacy UI action ${uiAction.source}:${uiAction.blockIndex}:${uiAction.actionId} on item ${uiAction.sourceItemId} cannot be restored without matching live undo evidence`,
    );
  }
}

/**
 * Default in-memory retention limits for actively withdrawn legacy UI queue entries:
 * - `ttlMs`: 5 minutes — covers undo toast hover/retry/reconnect cycles (>2x the 120s RPC timeout).
 * - `maxEntries`: 256 — covers multiple full `QUEUE_RESTORE_MAX` (50) restore batches across sessions.
 * - `maxBytes`: 256 KiB — estimated capacity budget for retained undo metadata and SHA-256 digests (approximate byte accounting, not exact JS heap measurement).
 */
const DEFAULT_TTL_MS = 5 * 60 * 1000;
const DEFAULT_MAX_ENTRIES = 256;
const DEFAULT_MAX_BYTES = 256 * 1024;
const RECORD_OVERHEAD_BYTES = 128;

export interface LegacyUiUndoOptions {
  readonly ttlMs?: number;
  readonly maxEntries?: number;
  readonly maxBytes?: number;
}

/** Read-only query interface passed to the pure decider (`DecideContext`). */
export interface LegacyUiUndoLookup {
  matches(threadId: string, entry: QueueRestoreEntry, now: number): boolean;
}

function isEligibleLegacyUiUndoEntry(
  entry: QueueEntry,
): entry is QueueEntry & { readonly uiAction: UiSubmittedActionRef & { readonly source: LegacyUiActionSource } } {
  return (
    entry.origin === "user" &&
    !isQuestionReplyEntry(entry) &&
    entry.session?.kind !== "incoming" &&
    entry.uiAction !== undefined &&
    isLegacyUiActionSource(entry.uiAction.source)
  );
}

function isInteractiveAssistantSource(item: Item | undefined, threadId: string): boolean {
  return (
    item !== undefined &&
    item.threadId === threadId &&
    item.kind === "assistant_message" &&
    item.partialSnapshot !== true
  );
}

function normalizeModelOverride(model: ModelSelection | null | undefined): ModelSelection | null {
  if (!model) return null;
  const parsed = ModelSelection.safeParse(model);
  return parsed.success ? parsed.data : { ...model, ultracode: model.ultracode ?? false };
}

function canonicalUndoDigest(
  threadId: string,
  entry: (QueueEntry | QueueRestoreEntry) & { readonly uiAction: UiSubmittedActionRef },
): string {
  const isRestore = "messageId" in entry;
  return intentDigest({
    threadId,
    messageId: isRestore ? entry.messageId : entry.id,
    text: entry.text,
    resources: entry.resources,
    references: entry.references,
    sessionIds: isRestore ? (entry.sessionIds ?? []) : entry.session?.kind === "links" ? entry.session.ids : [],
    skills: entry.skills ?? null,
    pauseReason: entry.pauseReason,
    modelOverride: normalizeModelOverride(
      isRestore ? entry.modelOverride : entry.guest?.invitedBy === "user" ? entry.guest.model : null,
    ),
    expectedPermissionMode: entry.expectedPermissionMode ?? null,
    uiAction: entry.uiAction,
  });
}

interface LegacyUiUndoRecord {
  readonly key: string;
  readonly threadId: string;
  readonly messageId: string;
  readonly sourceItemId: string;
  readonly payloadDigest: string;
  readonly expiresAt: number;
  readonly bytes: number;
}

interface StoreState {
  records: Map<string, LegacyUiUndoRecord>;
  totalBytes: number;
}

interface Limits {
  readonly ttlMs: number;
  readonly maxEntries: number;
  readonly maxBytes: number;
}

function undoKey(threadId: string, messageId: string): string {
  return `${threadId}\0${messageId}`;
}

function estimateRecordBytes(record: Omit<LegacyUiUndoRecord, "bytes">): number {
  return (
    RECORD_OVERHEAD_BYTES +
    Buffer.byteLength(record.key, "utf8") +
    Buffer.byteLength(record.threadId, "utf8") +
    Buffer.byteLength(record.messageId, "utf8") +
    Buffer.byteLength(record.sourceItemId, "utf8") +
    Buffer.byteLength(record.payloadDigest, "utf8")
  );
}

function deleteKey(state: StoreState, key: string): boolean {
  const existing = state.records.get(key);
  if (!existing) return false;
  state.records.delete(key);
  state.totalBytes -= existing.bytes;
  return true;
}

function pruneExpired(state: StoreState, now: number): void {
  for (const [key, record] of state.records) {
    if (record.expiresAt <= now) {
      state.records.delete(key);
      state.totalBytes -= record.bytes;
    }
  }
}

function putRecord(
  state: StoreState,
  entry: QueueEntry & { readonly uiAction: UiSubmittedActionRef },
  now: number,
  limits: Limits,
): void {
  const key = undoKey(entry.threadId, entry.id);
  pruneExpired(state, now);
  deleteKey(state, key);
  if (limits.ttlMs <= 0 || limits.maxEntries <= 0 || limits.maxBytes <= 0) return;
  const base = {
    key,
    threadId: entry.threadId,
    messageId: entry.id,
    sourceItemId: entry.uiAction.sourceItemId,
    payloadDigest: canonicalUndoDigest(entry.threadId, entry),
    expiresAt: now + limits.ttlMs,
  };
  const record: LegacyUiUndoRecord = { ...base, bytes: estimateRecordBytes(base) };
  if (record.bytes > limits.maxBytes) return;
  while (state.records.size >= limits.maxEntries || state.totalBytes + record.bytes > limits.maxBytes) {
    const oldestKey = state.records.keys().next().value;
    if (oldestKey === undefined) break;
    deleteKey(state, oldestKey);
  }
  state.records.set(key, record);
  state.totalBytes += record.bytes;
}

function matchesInState(state: Readonly<StoreState>, threadId: string, entry: QueueRestoreEntry, now: number): boolean {
  if (entry.uiAction === undefined || !isLegacyUiActionSource(entry.uiAction.source)) return false;
  const record = state.records.get(undoKey(threadId, entry.messageId));
  if (!record || record.expiresAt <= now) return false;
  return (
    record.payloadDigest ===
    canonicalUndoDigest(threadId, entry as QueueRestoreEntry & { readonly uiAction: UiSubmittedActionRef })
  );
}

/**
 * Transaction-scoped staging handle for `LegacyUiUndoStore`.
 * Uses lazy copy-on-write on the record map so commands without undo mutations avoid cloning the map,
 * mid-transaction reads see earlier commands in the same `dispatchAll` batch, and rolled-back transactions
 * never mutate committed state.
 */
export class LegacyUiUndoTransaction implements LegacyUiUndoLookup {
  readonly #base: Readonly<StoreState>;
  readonly #limits: Limits;
  readonly #onCommit: (next: StoreState) => void;
  #working: StoreState | null = null;
  #committed = false;

  constructor(base: Readonly<StoreState>, limits: Limits, onCommit: (next: StoreState) => void) {
    this.#base = base;
    this.#limits = limits;
    this.#onCommit = onCommit;
  }

  #current(): Readonly<StoreState> {
    return this.#working ?? this.#base;
  }

  #ensureWorking(): StoreState {
    if (this.#working === null) {
      this.#working = {
        records: new Map(this.#base.records),
        totalBytes: this.#base.totalBytes,
      };
    }
    return this.#working;
  }

  matches(threadId: string, entry: QueueRestoreEntry, now: number): boolean {
    return matchesInState(this.#current(), threadId, entry, now);
  }

  /** Observes an event right before `project()` so explicit `queue.remove` can snapshot the departing entry. */
  beforeProject(command: Command, event: OrchestrationEvent, readModel: ReadModel): void {
    if (
      command.type === "queue.remove" &&
      event.type === "queue.removed" &&
      event.payload.threadId === command.threadId &&
      event.payload.entryId === command.messageId
    ) {
      const entry = readModel.queueEntry(event.payload.entryId);
      if (entry && entry.threadId === command.threadId && isEligibleLegacyUiUndoEntry(entry)) {
        putRecord(this.#ensureWorking(), entry, event.occurredAt, this.#limits);
      }
    }
  }

  /** Observes an event right after `project()` to consume restored entries and prune deleted/rolled-back evidence. */
  afterProject(command: Command, event: OrchestrationEvent, readModel: ReadModel): void {
    if (command.type === "queue.restore" && event.type === "queue.added") {
      const { entry } = event.payload;
      if (entry.uiAction !== undefined && isLegacyUiActionSource(entry.uiAction.source)) {
        const key = undoKey(entry.threadId, entry.id);
        if (this.#current().records.has(key)) deleteKey(this.#ensureWorking(), key);
      }
      return;
    }
    if (event.type === "thread.deleted") {
      this.#deleteWhere((record) => record.threadId === event.payload.threadId);
      return;
    }
    if (event.type === "thread.rolledBack") {
      const { threadId } = event.payload;
      this.#deleteWhere(
        (record) =>
          record.threadId === threadId && !isInteractiveAssistantSource(readModel.item(record.sourceItemId), threadId),
      );
    }
  }

  #deleteWhere(predicate: (record: LegacyUiUndoRecord) => boolean): void {
    let working = this.#working;
    for (const [key, record] of this.#current().records) {
      if (!predicate(record)) continue;
      working ??= this.#ensureWorking();
      deleteKey(working, key);
    }
  }

  stageClear(): void {
    if (this.#current().records.size === 0) return;
    this.#working = { records: new Map(), totalBytes: 0 };
  }

  /** Publishes staged changes into the parent store once SQLite commits. Idempotent and never called on rollback. */
  commit(): void {
    if (this.#committed) return;
    this.#committed = true;
    if (this.#working !== null) {
      this.#onCommit(this.#working);
    }
  }
}

/**
 * Host-local in-memory undo evidence store for retired legacy Generative UI (`fence` / `block`) queue entries.
 * Never persisted to SQLite; cleared automatically on Host restart, `data.clear`, thread deletion, or expiry.
 */
export class LegacyUiUndoStore {
  readonly #limits: Limits;
  #state: StoreState = { records: new Map(), totalBytes: 0 };

  constructor(options: LegacyUiUndoOptions = {}) {
    this.#limits = {
      ttlMs: Math.max(0, Math.floor(options.ttlMs ?? DEFAULT_TTL_MS)),
      maxEntries: Math.max(0, Math.floor(options.maxEntries ?? DEFAULT_MAX_ENTRIES)),
      maxBytes: Math.max(0, Math.floor(options.maxBytes ?? DEFAULT_MAX_BYTES)),
    };
  }

  beginTransaction(): LegacyUiUndoTransaction {
    return new LegacyUiUndoTransaction(this.#state, this.#limits, (next) => {
      this.#state = next;
    });
  }
}
