// Device-local persistence of unsent composer drafts over NSH `Storage` (key `"suco.drafts"`, `schemaVersion: 1`).
import { signal, Storage } from "nsh";
import { showToast } from "../stores/toast.ts";
import { createDraftPersistence, HOME_DRAFT_KEY, threadDraftKey, threadIdFromDraftKey } from "../stores/drafts.ts";
import { flushHomeDrafts } from "./homeDrafts.ts";
import { t } from "./i18n.ts";

export { HOME_DRAFT_KEY, threadDraftKey };

const ERROR_TOAST_COOLDOWN_MS = 15_000;
let lastSaveToastAt = 0;

/** Reactive set of thread IDs that currently have an unsent text draft (updates only on key membership changes). */
export const draftThreadIds = signal<ReadonlySet<string>>(new Set());

export function hasThreadTextDraft(threadId: string): boolean {
  return draftThreadIds().has(threadId);
}

function errorDetail(error: unknown): string {
  if (error instanceof Error && error.message.trim()) return error.message.trim();
  if (typeof error === "string" && error.trim()) return error.trim();
  return t("drafts.storageFallbackError");
}

export const draftStore = createDraftPersistence({
  storage: Storage,
  onKeysChange: (keys) => {
    const ids = new Set<string>();
    for (const key of keys) {
      const id = threadIdFromDraftKey(key);
      if (id) ids.add(id);
    }
    draftThreadIds.set(ids);
  },
  onError: (what, error) => {
    console.warn(`[client] draft ${what} failed:`, error);
    if (what === "save") {
      const now = Date.now();
      if (now - lastSaveToastAt >= ERROR_TOAST_COOLDOWN_MS) {
        lastSaveToastAt = now;
        showToast(t("drafts.saveFailed", { error: errorDetail(error) }), { tone: "error" });
      }
    }
  },
});

export const loadDrafts = () => draftStore.load();
export const flushDrafts = (): Promise<void> => Promise.all([draftStore.flush(), flushHomeDrafts()]).then(() => {});
export const pruneDrafts = (validThreadIds: ReadonlySet<string>) => draftStore.prune(validThreadIds);
