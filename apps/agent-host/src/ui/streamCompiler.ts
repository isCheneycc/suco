// Host-side throttled streaming Generative UI precompiler (`live.ui`).
// Tracks active streaming `assistant_message` items with an O(1) fence gate, exact UTF-8 byte cap,
// 100ms per-item leading+trailing throttle, block-level `rawHash` reuse, symmetric partial retention/revocation,
// authoritative reconnect hydration (`syncSnapshot`), V8 flat-string detachment, and batch deduplication.

import { isDeepStrictEqual } from "node:util";
import type { LiveDelta, LiveItem, LiveUiUpdate } from "@suco/protocol";
import { precompileStreamingAssistantUiBlocks, type PrecompiledUiBlockEntry } from "@suco/shared";
import { detachPrecompiledUiEntry, HOST_UI_SINGLE_ITEM_MAX_BYTES } from "./compiler.ts";

export const DEFAULT_STREAM_UI_THROTTLE_MS = 100;
export const STREAM_UI_MAX_ACTIVE_ITEMS = 32;
/** Maximum accumulated UTF-8 bytes buffered per streaming item before stopping live UI precompilation. */
export const STREAM_UI_MAX_ITEM_BYTES = 512 * 1024;
/** Backward-compatible alias for `STREAM_UI_MAX_ITEM_BYTES`. */
export const STREAM_UI_MAX_ITEM_CHARS = STREAM_UI_MAX_ITEM_BYTES;

const GATE_TAIL_CHARS = 10;

export interface StreamUiPrecompilerOptions {
  readonly throttleMs?: number;
  readonly maxActiveItems?: number;
  readonly maxItemBytes?: number;
  /** @deprecated Prefer `maxItemBytes` (UTF-8 bytes). */
  readonly maxItemChars?: number;
  readonly maxWireBytes?: number;
  readonly now?: () => number;
  readonly setTimer?: (fn: () => void, ms: number) => unknown;
  readonly clearTimer?: (handle: unknown) => void;
}

interface ActiveStreamItem {
  threadId: string;
  turnId: string;
  readonly itemId: string;
  text: string;
  textBytes: number;
  overflowed: boolean;
  truncated: boolean;
  sawFenceMarker: boolean;
  sawUiTag: boolean;
  gateTail: string;
  prevByHash: Map<string, PrecompiledUiBlockEntry>;
  prevPartialByIndex: Map<number, PrecompiledUiBlockEntry>;
  latestEntries: readonly PrecompiledUiBlockEntry[];
  lastCompiledAt: number | null;
  timer: unknown;
  dirty: boolean;
}

/** Partial JSON changes on every token, often without changing the validated document.
 * Closed fences still need the exact body fingerprint, including the partial → strict handoff. */
function samePreview(previous: PrecompiledUiBlockEntry, next: PrecompiledUiBlockEntry): boolean {
  if (previous.index !== next.index || previous.source !== next.source || previous.partial !== next.partial)
    return false;
  if (previous.rawHash === next.rawHash) return previous.result.ok === next.result.ok;
  if (!next.partial || !previous.result.ok || !next.result.ok) return false;
  // Fallback prose often streams after the root. It isn't displayed in a successful preview.
  const { fallbackText: _previousFallback, ...before } = previous.result.doc;
  const { fallbackText: _nextFallback, ...after } = next.result.doc;
  return isDeepStrictEqual(before, after);
}

/**
 * Incrementally precompiles `suco-ui` fences from live `assistant_message` deltas and emits transient
 * `LiveUiUpdate` payloads. Plain-text items never allocate timers or trigger compilation.
 */
export class StreamUiPrecompiler {
  readonly #emit: (ui: LiveUiUpdate) => void;
  readonly #throttleMs: number;
  readonly #maxActiveItems: number;
  readonly #maxItemBytes: number;
  readonly #maxWireBytes: number;
  readonly #now: () => number;
  readonly #setTimer: (fn: () => void, ms: number) => unknown;
  readonly #clearTimer: (handle: unknown) => void;
  readonly #items = new Map<string, ActiveStreamItem>();

  constructor(emit: (ui: LiveUiUpdate) => void, options: StreamUiPrecompilerOptions = {}) {
    this.#emit = emit;
    this.#throttleMs = Math.max(0, Math.floor(options.throttleMs ?? DEFAULT_STREAM_UI_THROTTLE_MS));
    this.#maxActiveItems = Math.max(1, Math.floor(options.maxActiveItems ?? STREAM_UI_MAX_ACTIVE_ITEMS));
    this.#maxItemBytes = Math.max(
      1024,
      Math.floor(options.maxItemBytes ?? options.maxItemChars ?? STREAM_UI_MAX_ITEM_BYTES),
    );
    this.#maxWireBytes = Math.max(256, Math.floor(options.maxWireBytes ?? HOST_UI_SINGLE_ITEM_MAX_BYTES));
    this.#now = options.now ?? (() => Date.now());
    this.#setTimer =
      options.setTimer ??
      ((fn, ms) => {
        const handle = setTimeout(fn, ms);
        handle.unref?.();
        return handle;
      });
    this.#clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  }

  activeCount(): number {
    return this.#items.size;
  }

  hasActiveItem(itemId: string): boolean {
    return this.#items.has(itemId);
  }

  pendingTimerCount(): number {
    let count = 0;
    for (const item of this.#items.values()) {
      if (item.timer !== null) count += 1;
    }
    return count;
  }

  /**
   * Marks an item as truncated (tail-only snapshot) ONLY when not already tracked with an unbroken online buffer,
   * preventing reconnects after >64 KiB snapshots from emitting misaligned fence indices without harming active watchers.
   */
  markTruncatedIfAbsent(itemId: string, threadId: string, turnId: string): void {
    if (this.#items.has(itemId)) return;
    const entry: ActiveStreamItem = {
      threadId,
      turnId,
      itemId,
      text: "",
      textBytes: 0,
      overflowed: false,
      truncated: true,
      sawFenceMarker: false,
      sawUiTag: false,
      gateTail: "",
      prevByHash: new Map(),
      prevPartialByIndex: new Map(),
      latestEntries: [],
      lastCompiledAt: null,
      timer: null,
      dirty: false,
    };
    this.#items.set(itemId, entry);
    this.#evictOverflow();
  }

  /**
   * Synchronizes an authoritative non-truncated `LiveItem` snapshot for a newly subscribed / reconnected client:
   * - When absent, truncated, or diverged from `item.text`, rebuilds the buffer from `item.text` and compiles now;
   * - When already synced with identical `item.text`:
   *   - if `dirty` (throttle timer pending), cancels the timer and synchronously compiles/emits updates to already-
   *     subscribed watchers first so the new subscriber never receives stale/revoked entries;
   *   - returns the latest compiled entries directly (unblocked by global deduplication) for unicast hydration.
   */
  syncSnapshot(item: LiveItem): LiveUiUpdate | null {
    if (item.kind !== "assistant_message" || item.truncated) return null;

    const existing = this.#items.get(item.itemId);
    if (existing !== undefined && !existing.truncated && !existing.overflowed && existing.text === item.text) {
      this.#items.delete(item.itemId);
      this.#items.set(item.itemId, existing);
      existing.threadId = item.threadId;
      existing.turnId = item.turnId;
      if (existing.dirty) {
        this.#cancelTimer(existing);
        this.#compileAndEmit(existing, this.#now());
      }
      if (existing.latestEntries.length > 0) {
        return {
          threadId: existing.threadId,
          turnId: existing.turnId,
          itemId: existing.itemId,
          entries: [...existing.latestEntries],
        };
      }
      return null;
    }

    const textBytes = Buffer.byteLength(item.text, "utf8");
    const overflowed = textBytes > this.#maxItemBytes;

    if (existing !== undefined) {
      this.#cancelTimer(existing);
      this.#items.delete(item.itemId);
      if (overflowed) {
        this.#revokeIfEmitted(existing);
      }
    }

    const text = overflowed ? "" : item.text;
    const sawFenceMarker = !overflowed && (text.includes("```") || text.includes("~~~"));
    const sawUiTag = !overflowed && /suco-ui/i.test(text);
    const gateTail = overflowed
      ? ""
      : text.length <= GATE_TAIL_CHARS
        ? text
        : text.slice(text.length - GATE_TAIL_CHARS);

    const entry: ActiveStreamItem = {
      threadId: item.threadId,
      turnId: item.turnId,
      itemId: item.itemId,
      text,
      textBytes: overflowed ? 0 : textBytes,
      overflowed,
      truncated: false,
      sawFenceMarker,
      sawUiTag,
      gateTail,
      prevByHash: new Map(),
      prevPartialByIndex: new Map(),
      latestEntries: [],
      lastCompiledAt: null,
      timer: null,
      dirty: false,
    };
    this.#items.set(item.itemId, entry);
    this.#evictOverflow();

    if (overflowed || !sawFenceMarker || !sawUiTag) return null;

    const bounded = this.#compileEntry(entry, this.#now());
    if (bounded.length === 0) return null;

    entry.latestEntries = bounded;
    return {
      threadId: entry.threadId,
      turnId: entry.turnId,
      itemId: entry.itemId,
      entries: [...bounded],
    };
  }

  onDelta(delta: LiveDelta, options?: { readonly isFirstDelta?: boolean }): void {
    if (delta.kind !== "assistant_message" || delta.text.length === 0) return;

    let entry = this.#items.get(delta.itemId);
    if (entry !== undefined) {
      // Refresh LRU recency.
      this.#items.delete(delta.itemId);
      this.#items.set(delta.itemId, entry);
      entry.threadId = delta.threadId;
      entry.turnId = delta.turnId;
    } else {
      // Never restart an already-started stream from an empty buffer (e.g. after LRU eviction or overflow).
      if (options?.isFirstDelta === false) return;
      entry = {
        threadId: delta.threadId,
        turnId: delta.turnId,
        itemId: delta.itemId,
        text: "",
        textBytes: 0,
        overflowed: false,
        truncated: false,
        sawFenceMarker: false,
        sawUiTag: false,
        gateTail: "",
        prevByHash: new Map(),
        prevPartialByIndex: new Map(),
        latestEntries: [],
        lastCompiledAt: null,
        timer: null,
        dirty: false,
      };
      this.#items.set(delta.itemId, entry);
      this.#evictOverflow();
    }

    if (entry.overflowed || entry.truncated) return;

    const deltaBytes = Buffer.byteLength(delta.text, "utf8");
    if (entry.textBytes + deltaBytes > this.#maxItemBytes) {
      this.#cancelTimer(entry);
      entry.overflowed = true;
      entry.dirty = false;
      entry.text = "";
      entry.textBytes = 0;
      entry.gateTail = "";
      entry.prevByHash.clear();
      entry.prevPartialByIndex.clear();
      this.#revokeIfEmitted(entry);
      return;
    }

    entry.text += delta.text;
    entry.textBytes += deltaBytes;

    // O(1)-amortized fast gate: do not allocate timers or invoke fence scanning until a `suco-ui` fence can exist.
    if (!entry.sawFenceMarker || !entry.sawUiTag) {
      const probe = entry.gateTail + delta.text;
      if (!entry.sawFenceMarker && (probe.includes("```") || probe.includes("~~~"))) {
        entry.sawFenceMarker = true;
      }
      if (!entry.sawUiTag && /suco-ui/i.test(probe)) {
        entry.sawUiTag = true;
      }
      entry.gateTail = probe.length <= GATE_TAIL_CHARS ? probe : probe.slice(probe.length - GATE_TAIL_CHARS);
      if (!entry.sawFenceMarker || !entry.sawUiTag) {
        return;
      }
    }

    entry.dirty = true;
    const now = this.#now();

    if (this.#throttleMs === 0 || entry.lastCompiledAt === null || now - entry.lastCompiledAt >= this.#throttleMs) {
      this.#cancelTimer(entry);
      this.#compileAndEmit(entry, now);
      return;
    }

    if (entry.timer === null) {
      const remaining = Math.max(0, this.#throttleMs - (now - entry.lastCompiledAt));
      entry.timer = this.#setTimer(() => {
        entry.timer = null;
        if (!this.#items.has(entry.itemId) || !entry.dirty || entry.overflowed || entry.truncated) return;
        this.#compileAndEmit(entry, this.#now());
      }, remaining);
    }
  }

  clearItem(itemId: string): void {
    const entry = this.#items.get(itemId);
    if (!entry) return;
    this.#cancelTimer(entry);
    this.#items.delete(itemId);
  }

  clearTurn(turnId: string): void {
    for (const [itemId, entry] of this.#items) {
      if (entry.turnId !== turnId) continue;
      this.#cancelTimer(entry);
      this.#items.delete(itemId);
    }
  }

  clearThread(threadId: string): void {
    for (const [itemId, entry] of this.#items) {
      if (entry.threadId !== threadId) continue;
      this.#cancelTimer(entry);
      this.#items.delete(itemId);
    }
  }

  clearAll(): void {
    for (const entry of this.#items.values()) {
      this.#cancelTimer(entry);
    }
    this.#items.clear();
  }

  #evictOverflow(): void {
    while (this.#items.size > this.#maxActiveItems) {
      const oldest = this.#items.entries().next();
      if (oldest.done) break;
      const [key, entry] = oldest.value;
      this.#cancelTimer(entry);
      this.#items.delete(key);
      this.#revokeIfEmitted(entry);
    }
  }

  #revokeIfEmitted(entry: ActiveStreamItem): void {
    if (entry.latestEntries.length === 0) return;
    entry.latestEntries = [];
    this.#emit({
      threadId: entry.threadId,
      turnId: entry.turnId,
      itemId: entry.itemId,
      entries: [],
    });
  }

  #cancelTimer(entry: ActiveStreamItem): void {
    if (entry.timer === null) return;
    const handle = entry.timer;
    entry.timer = null;
    this.#clearTimer(handle);
  }

  #compileEntry(entry: ActiveStreamItem, now: number): PrecompiledUiBlockEntry[] {
    entry.dirty = false;
    entry.lastCompiledAt = now;

    const compiled = precompileStreamingAssistantUiBlocks(entry.text, entry.prevByHash, entry.prevPartialByIndex);
    const detached = compiled.map(detachPrecompiledUiEntry);

    const nextByHash = new Map<string, PrecompiledUiBlockEntry>();
    const nextPartialByIndex = new Map<number, PrecompiledUiBlockEntry>();
    for (const item of detached) {
      nextByHash.set(item.rawHash, item);
      if (item.partial === true) {
        nextPartialByIndex.set(item.index, item);
      }
    }
    entry.prevByHash = nextByHash;
    entry.prevPartialByIndex = nextPartialByIndex;

    if (detached.length === 0) return [];
    return this.#fitWireBudget(entry.threadId, entry.turnId, entry.itemId, detached);
  }

  #compileAndEmit(entry: ActiveStreamItem, now: number): void {
    const bounded = this.#compileEntry(entry, now);

    if (bounded.length === 0) {
      // Explicit revocation when a previously emitted partial block fails a security/visibility gate.
      this.#revokeIfEmitted(entry);
      return;
    }

    const previous = entry.latestEntries;
    // Keep the newest hashes for late subscribers even when existing readers need no redraw.
    entry.latestEntries = bounded;
    if (previous.length === bounded.length && bounded.every((item, i) => samePreview(previous[i]!, item))) return;

    this.#emit({
      threadId: entry.threadId,
      turnId: entry.turnId,
      itemId: entry.itemId,
      entries: [...bounded],
    });
  }

  #fitWireBudget(
    threadId: string,
    turnId: string,
    itemId: string,
    entries: readonly PrecompiledUiBlockEntry[],
  ): PrecompiledUiBlockEntry[] {
    let candidate = [...entries];
    while (candidate.length > 0) {
      const frameBytes = Buffer.byteLength(
        JSON.stringify({
          type: "live.ui",
          ui: { threadId, turnId, itemId, entries: candidate },
        }),
      );
      if (frameBytes <= this.#maxWireBytes) return candidate;
      candidate = candidate.slice(0, candidate.length - 1);
    }
    return [];
  }
}
