import {
  ModelSelection,
  type MessageSkillMention,
  type PauseReason,
  type PermissionMode,
  type QueueEntry,
  type QueueRestoreEntry,
  type ResourceRef,
  type UiSubmittedActionRef,
} from "@suco/protocol";
import { intentDigest } from "./intentDigest.ts";
import { isQuestionReplyEntry } from "./messageQuestions.ts";

/** Legacy Generative UI action sources that no longer accept new submissions. */
export type LegacyUiActionSource = "fence" | "block";

export function isLegacyUiActionSource(source: UiSubmittedActionRef["source"]): source is LegacyUiActionSource {
  return source === "fence" || source === "block";
}

/**
 * Default in-memory retention limits for actively withdrawn legacy UI queue entries:
 * - `ttlMs`: 5 minutes — covers undo toast hover/retry/reconnect cycles (>2x the 120s RPC timeout).
 * - `maxEntries`: 256 — covers multiple full `QUEUE_RESTORE_MAX` (50) restore batches across sessions.
 * - `maxBytes`: 256 KiB — estimated capacity budget for retained undo metadata and SHA-256 digests (approximate byte accounting, not exact JS heap measurement).
 */
export const DEFAULT_LEGACY_UI_UNDO_TTL_MS = 5 * 60 * 1000;
export const DEFAULT_LEGACY_UI_UNDO_MAX_ENTRIES = 256;
export const DEFAULT_LEGACY_UI_UNDO_MAX_BYTES = 256 * 1024;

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

/** True when a queued entry being actively removed via `queue.remove` is eligible for legacy UI undo tracking. */
export function isEligibleLegacyUiUndoEntry(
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

interface CanonicalLegacyUiUndoPayload {
  readonly threadId: string;
  readonly messageId: string;
  readonly text: string;
  readonly resources: readonly ResourceRef[];
  readonly references: readonly string[];
  readonly sessionIds: readonly string[];
  readonly skills: readonly MessageSkillMention[] | null;
  readonly pauseReason: PauseReason | null;
  readonly modelOverride: ModelSelection | null;
  readonly expectedPermissionMode: PermissionMode | null;
  readonly uiAction: UiSubmittedActionRef;
}

function normalizeModelOverride(model: ModelSelection | null | undefined): ModelSelection | null {
  if (!model) return null;
  const parsed = ModelSelection.safeParse(model);
  return parsed.success ? parsed.data : { ...model, ultracode: model.ultracode ?? false };
}

function digestPayload(payload: CanonicalLegacyUiUndoPayload): string {
  return intentDigest(payload);
}

/** Canonical digest of a removed `QueueEntry`, aligned with client `queueRestoreBatches` payload fields. */
export function legacyUiUndoDigestFromQueueEntry(
  entry: QueueEntry & { readonly uiAction: UiSubmittedActionRef },
): string {
  return digestPayload({
    threadId: entry.threadId,
    messageId: entry.id,
    text: entry.text,
    resources: entry.resources,
    references: entry.references,
    sessionIds: entry.session?.kind === "links" ? entry.session.ids : [],
    skills: entry.skills === undefined ? null : entry.skills,
    pauseReason: entry.pauseReason,
    modelOverride: normalizeModelOverride(entry.guest?.invitedBy === "user" ? entry.guest.model : null),
    expectedPermissionMode: entry.expectedPermissionMode ?? null,
    uiAction: entry.uiAction,
  });
}

/** Canonical digest of an incoming `queue.restore` entry for exact comparison against the withdrawn original. */
export function legacyUiUndoDigestFromRestoreEntry(
  threadId: string,
  entry: QueueRestoreEntry & { readonly uiAction: UiSubmittedActionRef },
): string {
  return digestPayload({
    threadId,
    messageId: entry.messageId,
    text: entry.text,
    resources: entry.resources,
    references: entry.references,
    sessionIds: entry.sessionIds ?? [],
    skills: entry.skills === undefined ? null : entry.skills,
    pauseReason: entry.pauseReason,
    modelOverride: normalizeModelOverride(entry.modelOverride),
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
    payloadDigest: legacyUiUndoDigestFromQueueEntry(entry),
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
    legacyUiUndoDigestFromRestoreEntry(
      threadId,
      entry as QueueRestoreEntry & { readonly uiAction: UiSubmittedActionRef },
    )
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

  stageRecord(entry: QueueEntry, now: number): void {
    if (!isEligibleLegacyUiUndoEntry(entry)) return;
    putRecord(this.#ensureWorking(), entry, now, this.#limits);
  }

  stageConsume(threadId: string, messageId: string): void {
    const key = undoKey(threadId, messageId);
    if (!this.#current().records.has(key)) return;
    deleteKey(this.#ensureWorking(), key);
  }

  stageDeleteThread(threadId: string): void {
    const current = this.#current();
    let hasMatch = false;
    for (const record of current.records.values()) {
      if (record.threadId === threadId) {
        hasMatch = true;
        break;
      }
    }
    if (!hasMatch) return;
    const state = this.#ensureWorking();
    for (const [key, record] of state.records) {
      if (record.threadId === threadId) deleteKey(state, key);
    }
  }

  stagePruneMissingSources(threadId: string, hasSourceItem: (sourceItemId: string) => boolean): void {
    const current = this.#current();
    let staleKeys: string[] | null = null;
    for (const [key, record] of current.records) {
      if (record.threadId === threadId && !hasSourceItem(record.sourceItemId)) {
        (staleKeys ??= []).push(key);
      }
    }
    if (!staleKeys) return;
    const state = this.#ensureWorking();
    for (const key of staleKeys) deleteKey(state, key);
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
export class LegacyUiUndoStore implements LegacyUiUndoLookup {
  readonly #limits: Limits;
  #state: StoreState = { records: new Map(), totalBytes: 0 };

  constructor(options: LegacyUiUndoOptions = {}) {
    this.#limits = {
      ttlMs: Math.max(0, Math.floor(options.ttlMs ?? DEFAULT_LEGACY_UI_UNDO_TTL_MS)),
      maxEntries: Math.max(0, Math.floor(options.maxEntries ?? DEFAULT_LEGACY_UI_UNDO_MAX_ENTRIES)),
      maxBytes: Math.max(0, Math.floor(options.maxBytes ?? DEFAULT_LEGACY_UI_UNDO_MAX_BYTES)),
    };
  }

  get size(): number {
    return this.#state.records.size;
  }

  get totalBytes(): number {
    return this.#state.totalBytes;
  }

  matches(threadId: string, entry: QueueRestoreEntry, now: number): boolean {
    return matchesInState(this.#state, threadId, entry, now);
  }

  beginTransaction(): LegacyUiUndoTransaction {
    return new LegacyUiUndoTransaction(this.#state, this.#limits, (next) => {
      this.#state = next;
    });
  }
}
