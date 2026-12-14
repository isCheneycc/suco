// Device-local persistence of unsent composer drafts over NSH `Storage` (key `"suco.drafts.v2"`).
import { Storage } from "nsh";
import { showToast } from "../stores/toast.ts";
import { createDraftPersistence, HOME_DRAFT_KEY, threadDraftKey } from "../stores/drafts.ts";

export { HOME_DRAFT_KEY, threadDraftKey };

const clearListeners = new Set<() => void>();
const ERROR_TOAST_COOLDOWN_MS = 15_000;
let lastSaveToastAt = 0;

function errorDetail(error: unknown): string {
  if (error instanceof Error && error.message.trim()) return error.message.trim();
  if (typeof error === "string" && error.trim()) return error.trim();
  return "本地存储空间不足或不可写";
}

export const draftStore = createDraftPersistence({
  storage: Storage,
  onError: (what, error) => {
    console.warn(`[client] draft ${what} failed:`, error);
    if (what === "save") {
      const now = Date.now();
      if (now - lastSaveToastAt >= ERROR_TOAST_COOLDOWN_MS) {
        lastSaveToastAt = now;
        showToast(`草稿保存失败：${errorDetail(error)}`, { tone: "error" });
      }
    }
  },
});

export function onDraftsCleared(listener: () => void): () => void {
  clearListeners.add(listener);
  return () => clearListeners.delete(listener);
}

export const loadDrafts = () => draftStore.load();
export const flushDrafts = () => draftStore.flush();
export const pruneDrafts = (validThreadIds: ReadonlySet<string>) => draftStore.prune(validThreadIds);
export async function clearDrafts(): Promise<void> {
  await draftStore.clearAll();
  for (const listener of clearListeners) listener();
}
