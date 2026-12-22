// Shared bounded Markdown document parse cache and explicit prefetch registration.
// Decoupled from `Message.tsx` so dialogs, viewers, docks, and delegation cards never depend on session messaging.
import { TextView, type TextViewBlock, type TextViewDocument } from "nsh/base";
import {
  CharBudgetLruCache,
  DOCUMENT_CACHE_MAX_CHARS,
  DOCUMENT_CACHE_MAX_ENTRIES,
  DOCUMENT_CACHE_MAX_ITEM_CHARS,
} from "../../stores/boundedCache.ts";
import { onConversationWarmed } from "../../stores/conversations.ts";
import { countDocumentCustomBlocks, type MarkdownDocument, transformDocument } from "../../stores/fileLinks.ts";
import { registerManagedCache } from "../../stores/memoryGovernor.ts";
import { collectTailPrefetchMarkdown } from "../../stores/messagePrefetch.ts";
import { BLOCK_OCCURRENCE_ATTR, getMarkdownBlockExtensions, markdownExtensionsVersion } from "./nodeRegistry.tsx";

/** Bounded memo cache of parsed + transformed `TextViewDocument` instances constrained by entry count and char budget. */
const documentCache = new CharBudgetLruCache<TextViewDocument>({
  maxEntries: DOCUMENT_CACHE_MAX_ENTRIES,
  maxChars: DOCUMENT_CACHE_MAX_CHARS,
  maxItemChars: DOCUMENT_CACHE_MAX_ITEM_CHARS,
});

const documentIds = new WeakMap<TextViewDocument, number>();
let nextDocumentId = 1;

/** Stable per-object monotonic id for a `TextViewDocument` (used by M6 active-search `<TextView>` re-bind). */
export function documentIdentity(doc: TextViewDocument): number {
  let id = documentIds.get(doc);
  if (id === undefined) {
    id = nextDocumentId++;
    documentIds.set(doc, id);
  }
  return id;
}

/**
 * Stamps sequential 0-based occurrence indices (`__sucoBlockIndex`) on block-level custom extension nodes
 * in document order so finalized `<TextView>` blocks have deterministic per-message indices for budget
 * enforcement (M2) and per-block state isolation (M5), even for duplicate block payloads.
 */
function stampBlockExtensionIndices(doc: TextViewDocument, extensionNames: ReadonlySet<string>): TextViewDocument {
  if (extensionNames.size === 0) return doc;
  const counts = new Map<string, number>();

  const walkBlocks = (blocks: TextViewBlock[]): { blocks: TextViewBlock[]; changed: boolean } => {
    let changed = false;
    const out: TextViewBlock[] = [];
    for (let i = 0; i < blocks.length; i++) {
      const block = blocks[i]!;
      let nextBlock: TextViewBlock = block;
      if (block.type === "custom" && extensionNames.has(block.name)) {
        const idx = counts.get(block.name) ?? 0;
        counts.set(block.name, idx + 1);
        const childRes = block.children ? walkBlocks(block.children) : null;
        nextBlock = {
          ...block,
          attributes: { ...block.attributes, [BLOCK_OCCURRENCE_ATTR]: String(idx) },
          ...(childRes?.changed ? { children: childRes.blocks } : {}),
        };
        changed = true;
      } else if (block.type === "blockquote") {
        const res = walkBlocks(block.children);
        if (res.changed) {
          nextBlock = { ...block, children: res.blocks };
          changed = true;
        }
      } else if (block.type === "list") {
        let itemsChanged = false;
        const nextItems = block.items.map((item) => {
          const res = walkBlocks(item.children);
          if (!res.changed) return item;
          itemsChanged = true;
          return { ...item, children: res.blocks };
        });
        if (itemsChanged) {
          nextBlock = { ...block, items: nextItems };
          changed = true;
        }
      } else if (block.type === "details") {
        const res = walkBlocks(block.children);
        if (res.changed) {
          nextBlock = { ...block, children: res.blocks };
          changed = true;
        }
      } else if (block.type === "custom" && block.children) {
        const res = walkBlocks(block.children);
        if (res.changed) {
          nextBlock = { ...block, children: res.blocks };
          changed = true;
        }
      }
      out.push(nextBlock);
    }
    return { blocks: changed ? out : blocks, changed };
  };

  const mainRes = walkBlocks(doc.blocks);
  let footnotesChanged = false;
  let nextFootnotes = doc.footnotes;
  if (doc.footnotes && doc.footnotes.length > 0) {
    nextFootnotes = doc.footnotes.map((fn) => {
      const res = walkBlocks(fn.children);
      if (!res.changed) return fn;
      footnotesChanged = true;
      return { ...fn, children: res.blocks };
    });
  }
  if (!mainRes.changed && !footnotesChanged) return doc;
  return {
    ...doc,
    blocks: mainRes.blocks,
    ...(footnotesChanged ? { footnotes: nextFootnotes } : {}),
  };
}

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

function markdownDocumentCacheKey(text: string, files: boolean): string {
  const extVer = files ? markdownExtensionsVersion() : 0;
  return `${files ? "1" : "0"}:${extVer}\0${text}`;
}

export function hasCachedMarkdownDocument(text: string, files: boolean): boolean {
  return documentCache.has(markdownDocumentCacheKey(text, files));
}

export function cachedDocument(key: string, parse: () => TextViewDocument): TextViewDocument {
  return documentCache.getOrCreate(key, key.length, parse);
}

export function cachedMarkdownDocument(text: string, files: boolean): TextViewDocument {
  const key = markdownDocumentCacheKey(text, files);
  return cachedDocument(key, () => {
    const extensions = files ? getMarkdownBlockExtensions() : [];
    const parsed = TextView.parse(text, undefined, extensions.length > 0 ? extensions : undefined);
    const transformed = transformDocument(parsed, { files }) as TextViewDocument;
    if (extensions.length === 0) return transformed;
    return stampBlockExtensionIndices(transformed, new Set(extensions.map((ext) => ext.name)));
  });
}

const documentExtensionCounts = new WeakMap<TextViewDocument, Map<string, number>>();

/**
 * Exact count of block-level custom extension nodes named `extensionName` in the finalized Markdown AST (R2-M5).
 * Reuses the cached parsed `TextViewDocument` so `item.blocks` budget deduction agrees 1:1 with what `<TextView>`
 * actually parsed and rendered as extension blocks.
 */
export function cachedDocumentExtensionCount(text: string, extensionName: string): number {
  if (!text.includes("```") && !text.includes("~~~")) return 0;
  const doc = cachedMarkdownDocument(text, true);
  let byName = documentExtensionCounts.get(doc);
  if (!byName) {
    byName = new Map();
    documentExtensionCounts.set(doc, byName);
  }
  const cached = byName.get(extensionName);
  if (cached !== undefined) return cached;
  const count = countDocumentCustomBlocks(doc as MarkdownDocument, extensionName);
  byName.set(extensionName, count);
  return count;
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
