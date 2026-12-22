// Shared bounded Markdown document parse cache and explicit prefetch registration.
// Decoupled from `Message.tsx` so dialogs, viewers, docks, and delegation cards never depend on session messaging.
import { TextView, type TextViewDocument } from "nsh/base";
import {
  CharBudgetLruCache,
  DOCUMENT_CACHE_MAX_CHARS,
  DOCUMENT_CACHE_MAX_ENTRIES,
  DOCUMENT_CACHE_MAX_ITEM_CHARS,
} from "../../stores/boundedCache.ts";
import { onConversationWarmed } from "../../stores/conversations.ts";
import { transformDocument } from "../../stores/fileLinks.ts";
import { registerManagedCache } from "../../stores/memoryGovernor.ts";
import { collectTailPrefetchMarkdown } from "../../stores/messagePrefetch.ts";

/** Bounded memo cache of parsed + transformed `TextViewDocument` instances constrained by entry count and char budget. */
const documentCache = new CharBudgetLruCache<TextViewDocument>({
  maxEntries: DOCUMENT_CACHE_MAX_ENTRIES,
  maxChars: DOCUMENT_CACHE_MAX_CHARS,
  maxItemChars: DOCUMENT_CACHE_MAX_ITEM_CHARS,
});

registerManagedCache({
  name: "markdown.documents",
  estimatedBytes: () => documentCache.totalChars * 4,
  onClear: () => documentCache.clear(),
  onReset: () => documentCache.clear(),
  trim(level) {
    if (level === "critical") {
      documentCache.clear();
    } else if (level === "high") {
      documentCache.trimTo(
        Math.max(1, Math.floor(DOCUMENT_CACHE_MAX_ENTRIES / 2)),
        Math.max(1, Math.floor(DOCUMENT_CACHE_MAX_CHARS / 2)),
      );
    }
  },
});

export function hasCachedMarkdownDocument(text: string, files: boolean): boolean {
  return documentCache.has(`${files ? "1" : "0"}\0${text}`);
}

export function cachedDocument(key: string, parse: () => TextViewDocument): TextViewDocument {
  return documentCache.getOrCreate(key, key.length, parse);
}

export function cachedMarkdownDocument(text: string, files: boolean): TextViewDocument {
  const key = `${files ? "1" : "0"}\0${text}`;
  return cachedDocument(key, () => transformDocument(TextView.parse(text), { files }));
}

let stopPrefetch: (() => void) | null = null;

/** Explicitly hooks speculative conversation warmups into `documentCache` (called from `App.tsx` at startup). */
export function initMarkdownPrefetch(): () => void {
  if (stopPrefetch) return stopPrefetch;
  const unsub = onConversationWarmed((state) => {
    for (const text of collectTailPrefetchMarkdown(state)) {
      if (!hasCachedMarkdownDocument(text, true)) cachedMarkdownDocument(text, true);
    }
  });
  stopPrefetch = () => {
    unsub();
    stopPrefetch = null;
  };
  return stopPrefetch;
}
