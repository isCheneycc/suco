// Pure TS DIP port for imperative Composer operations (zero NSH imports).
// Allows external features (Message, Queued, RewindDialogs, ChangesPanel, FileViewers, CommandPalette, sideChat, App)
// to interact with Composer without importing `features/session/Composer.tsx`, breaking runtime cycles.
import {
  MAX_DELEGATION_DEPTH,
  type Item,
  type ModelInfo,
  type ModelSelection,
  type ProviderId,
  type QueueEntry,
  type Thread,
} from "@suco/protocol/client";
import type { ComposerTag } from "./composerText.ts";

export interface MentionableProvider {
  readonly provider: ProviderId;
  readonly name: string;
  readonly models: readonly ModelInfo[];
}

export interface InsertInComposerOptions {
  /** Whether to focus the mounted composer at the end after inserting (defaults to `true`). */
  readonly focus?: boolean;
  /**
   * When `true` (used by automatic draft recovery), wait for any in-flight ordinary submit
   * preparation or send on the same thread to settle before appending.
   */
  readonly deferWhileSubmitting?: boolean;
}

export interface ComposerPort {
  insertInComposer(threadId: string, text: string, options?: InsertInComposerOptions): void;
  focusComposer(threadId: string | null): void;
  insertModelTag(threadId: string | null, tag: ComposerTag): boolean;
  followUpWith(threadId: string, model: ModelSelection): void;
  transferComposerDraft(fromThreadId: string, toThreadId: string): Promise<void>;
  pendingPromoteConflictIds(): ReadonlySet<string>;
  editQueuedInComposer(entry: QueueEntry): Promise<void>;
  editSentInComposer(
    message: Extract<Item, { kind: "user_message" }>,
    sentTo: ModelSelection | null,
    rollBack: () => Promise<boolean>,
    restoreOnDone?: boolean,
  ): Promise<void>;
  putBackSentInComposer(message: Extract<Item, { kind: "user_message" }>, sentTo: ModelSelection | null): void;
  mentionableProviders(): readonly MentionableProvider[];
}

const EMPTY_CONFLICT_IDS: ReadonlySet<string> = new Set();
const EMPTY_PROVIDERS: readonly MentionableProvider[] = [];

const NOOP_PORT: ComposerPort = {
  insertInComposer() {},
  focusComposer() {},
  insertModelTag: () => false,
  followUpWith() {},
  transferComposerDraft: () => Promise.resolve(),
  pendingPromoteConflictIds: () => EMPTY_CONFLICT_IDS,
  editQueuedInComposer: () => Promise.resolve(),
  editSentInComposer: () => Promise.resolve(),
  putBackSentInComposer() {},
  mentionableProviders: () => EMPTY_PROVIDERS,
};

let activePort: ComposerPort = NOOP_PORT;

/** Registers the concrete Composer runtime port. Returns a safe unregister callback. */
export function registerComposerPort(port: ComposerPort): () => void {
  activePort = port;
  return () => {
    if (activePort === port) activePort = NOOP_PORT;
  };
}

/** Whether a conversation may name models via `@model` (not at delegation limit, not a side chat). */
export function canNameModels(thread: Pick<Thread, "depth" | "origin"> | null): boolean {
  return (thread?.depth ?? 0) < MAX_DELEGATION_DEPTH && thread?.origin !== "side";
}

export function insertInComposer(threadId: string, text: string, options?: InsertInComposerOptions): void {
  activePort.insertInComposer(threadId, text, options);
}

export function focusComposer(threadId: string | null): void {
  activePort.focusComposer(threadId);
}

export function insertModelTag(threadId: string | null, tag: ComposerTag): boolean {
  return activePort.insertModelTag(threadId, tag);
}

export function followUpWith(threadId: string, model: ModelSelection): void {
  activePort.followUpWith(threadId, model);
}

export function transferComposerDraft(fromThreadId: string, toThreadId: string): Promise<void> {
  return activePort.transferComposerDraft(fromThreadId, toThreadId);
}

export function pendingPromoteConflictIds(): ReadonlySet<string> {
  return activePort.pendingPromoteConflictIds();
}

export function editQueuedInComposer(entry: QueueEntry): Promise<void> {
  return activePort.editQueuedInComposer(entry);
}

export function editSentInComposer(
  message: Extract<Item, { kind: "user_message" }>,
  sentTo: ModelSelection | null,
  rollBack: () => Promise<boolean>,
  restoreOnDone?: boolean,
): Promise<void> {
  return activePort.editSentInComposer(message, sentTo, rollBack, restoreOnDone);
}

export function putBackSentInComposer(
  message: Extract<Item, { kind: "user_message" }>,
  sentTo: ModelSelection | null,
): void {
  activePort.putBackSentInComposer(message, sentTo);
}

export function mentionableProviders(): readonly MentionableProvider[] {
  return activePort.mentionableProviders();
}
