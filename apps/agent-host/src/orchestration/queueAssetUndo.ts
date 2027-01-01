import type { Command, FailedAssetBinding, InlineAssetBinding, OrchestrationEvent, QueueEntry } from "@suco/protocol";
import { intentDigest } from "./intentDigest.ts";
import type { ReadModel } from "./readModel.ts";

const DEFAULT_MAX_ENTRIES = 256;

export interface QueueAssetUndoSnapshot {
  readonly inlineAssets?: readonly InlineAssetBinding[];
  readonly failedAssets?: readonly FailedAssetBinding[];
  readonly assetBindingTruncated?: true;
}

export interface QueueAssetUndoOptions {
  readonly maxEntries?: number;
}

export interface QueueAssetUndoLookup {
  lookup(threadId: string, entryId: string, text: string): QueueAssetUndoSnapshot | undefined;
}

interface UndoRecord {
  readonly key: string;
  readonly threadId: string;
  readonly textDigest: string;
  readonly snapshot: QueueAssetUndoSnapshot;
}

function undoKey(threadId: string, entryId: string): string {
  return `${threadId}\0${entryId}`;
}

function digestText(text: string): string {
  return intentDigest(["queue-asset-undo", text]);
}

function putRecord(records: Map<string, UndoRecord>, entry: QueueEntry, maxEntries: number): void {
  if (maxEntries <= 0) return;
  const key = undoKey(entry.threadId, entry.id);
  records.delete(key);
  while (records.size >= maxEntries) {
    const oldestKey = records.keys().next().value;
    if (oldestKey === undefined) break;
    records.delete(oldestKey);
  }
  const snapshot: QueueAssetUndoSnapshot = {
    ...(entry.inlineAssets?.length ? { inlineAssets: entry.inlineAssets.map((b) => ({ ...b })) } : {}),
    ...(entry.failedAssets?.length ? { failedAssets: entry.failedAssets.map((f) => ({ ...f })) } : {}),
    ...(entry.assetBindingTruncated ? { assetBindingTruncated: true as const } : {}),
  };
  records.set(key, {
    key,
    threadId: entry.threadId,
    textDigest: digestText(entry.text),
    snapshot,
  });
}

/**
 * Transaction-scoped staging handle for `QueueAssetUndoStore`.
 * Captures closed inline asset bindings on user-initiated `queue.remove` (and clears), returns them on
 * matching `queue.restore` (verified by `threadId + entryId + text` digest), and discards changes on rollback.
 */
export class QueueAssetUndoTransaction implements QueueAssetUndoLookup {
  readonly #base: ReadonlyMap<string, UndoRecord>;
  readonly #maxEntries: number;
  readonly #onCommit: (next: Map<string, UndoRecord>) => void;
  #working: Map<string, UndoRecord> | null = null;
  #committed = false;

  constructor(
    base: ReadonlyMap<string, UndoRecord>,
    maxEntries: number,
    onCommit: (next: Map<string, UndoRecord>) => void,
  ) {
    this.#base = base;
    this.#maxEntries = maxEntries;
    this.#onCommit = onCommit;
  }

  #current(): ReadonlyMap<string, UndoRecord> {
    return this.#working ?? this.#base;
  }

  #ensureWorking(): Map<string, UndoRecord> {
    if (this.#working === null) this.#working = new Map(this.#base);
    return this.#working;
  }

  lookup(threadId: string, entryId: string, text: string): QueueAssetUndoSnapshot | undefined {
    const record = this.#current().get(undoKey(threadId, entryId));
    if (!record) return undefined;
    return record.textDigest === digestText(text) ? record.snapshot : undefined;
  }

  beforeProject(command: Command, event: OrchestrationEvent, readModel: ReadModel): void {
    if (
      command.type === "queue.remove" &&
      event.type === "queue.removed" &&
      event.payload.threadId === command.threadId &&
      event.payload.entryId === command.messageId
    ) {
      const entry = readModel.queueEntry(event.payload.entryId);
      if (
        entry &&
        entry.threadId === command.threadId &&
        entry.origin === "user" &&
        entry.session?.kind !== "incoming" &&
        (entry.inlineAssets?.length || entry.failedAssets?.length || entry.assetBindingTruncated)
      ) {
        putRecord(this.#ensureWorking(), entry, this.#maxEntries);
      }
    }
  }

  afterProject(command: Command, event: OrchestrationEvent): void {
    if (command.type === "queue.restore" && event.type === "queue.added") {
      const key = undoKey(event.payload.entry.threadId, event.payload.entry.id);
      if (this.#current().has(key)) this.#ensureWorking().delete(key);
      return;
    }
    if (event.type === "thread.deleted") {
      const threadId = event.payload.threadId;
      let working = this.#working;
      for (const [key, record] of this.#current()) {
        if (record.threadId !== threadId) continue;
        working ??= this.#ensureWorking();
        working.delete(key);
      }
    }
  }

  stageClear(): void {
    if (this.#current().size === 0) return;
    this.#working = new Map();
  }

  commit(): void {
    if (this.#committed) return;
    this.#committed = true;
    if (this.#working !== null) this.#onCommit(this.#working);
  }
}

/**
 * Bounded in-memory Host snapshot of closed inline asset bindings for withdrawn user queue entries.
 * Never trusts client-supplied asset bindings and never re-resolves previously unbound short handles on restore.
 */
export class QueueAssetUndoStore {
  readonly #maxEntries: number;
  #records = new Map<string, UndoRecord>();

  constructor(options: QueueAssetUndoOptions = {}) {
    this.#maxEntries = Math.max(0, Math.floor(options.maxEntries ?? DEFAULT_MAX_ENTRIES));
  }

  beginTransaction(): QueueAssetUndoTransaction {
    return new QueueAssetUndoTransaction(this.#records, this.#maxEntries, (next) => {
      this.#records = next;
    });
  }
}
