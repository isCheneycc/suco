// Pure byte-budgeting, contiguous-suffix history trimming, and tiered eviction for client conversation caches.
// No NSH imports so `node:test` verifies every invariant directly.
import type { Item, RuntimeRequestRecord, Turn } from "@suco/protocol/client";
import {
  CONVERSATION_BUDGET_BYTES,
  CONVERSATION_CACHE_LIMIT,
  CONVERSATION_TAIL_MAX_BYTES,
  CONVERSATION_TAIL_MAX_ENTRIES,
  ProtectedLruOrder,
} from "./boundedCache.ts";
import type { ConversationState } from "./conversation.ts";

/**
 * Protection levels for cached conversations (DIP: callers classify ownership/activity without coupling
 * cache mechanics to UI view components).
 * - `active`: currently visible or mutating (`loading`, `loadingOlder`, active `⌘F`/locate) — never evicted or trimmed.
 * - `hot`: mounted in a hidden warm UI slot — kept while mounted, may be trimmed to tail under byte pressure.
 * - `background`: running turn / live session / pending request / queued entry — never evicted, may be trimmed to tail.
 * - `cold`: inactive — evicted oldest-first when count or byte budget is exceeded.
 */
export type ConversationProtectionTier = "active" | "hot" | "background" | "cold";

const TIER_RANK: Record<ConversationProtectionTier, number> = {
  cold: 0,
  background: 1,
  hot: 2,
  active: 3,
};

export function strongerProtectionTier(
  a: ConversationProtectionTier,
  b: ConversationProtectionTier,
): ConversationProtectionTier {
  return TIER_RANK[a] >= TIER_RANK[b] ? a : b;
}

const ITEM_OVERHEAD_BYTES = 160;
const REQUEST_OVERHEAD_BYTES = 256;
const TURN_OVERHEAD_BYTES = 256;

const itemByteMemo = new WeakMap<Item, number>();
const requestByteMemo = new WeakMap<RuntimeRequestRecord, number>();
const turnByteMemo = new WeakMap<Turn, number>();
const stateByteMemo = new WeakMap<ConversationState, number>();
const untrimmableMemo = new WeakMap<ConversationState, Set<string>>();

function stringBytes(value: string | null | undefined): number {
  return value ? value.length * 2 : 0;
}

const MAX_UNKNOWN_PAYLOAD_DEPTH = 32;
/** Conservative penalty charged per nested subtree truncated at `MAX_UNKNOWN_PAYLOAD_DEPTH` (S3). */
const DEPTH_TRUNCATION_PENALTY_BYTES = 1024;

function unknownPayloadBytes(root: unknown): number {
  if (root === null || root === undefined) return 0;
  if (typeof root === "string") return root.length * 2;
  if (typeof root === "number" || typeof root === "boolean") return 8;
  if (typeof root !== "object") return 0;

  let total = 0;
  const active = new Set<object>();
  const stack: ({ kind: "enter"; value: object; depth: number } | { kind: "exit"; obj: object })[] = [
    { kind: "enter", value: root, depth: 0 },
  ];

  while (stack.length > 0) {
    const frame = stack.pop()!;
    if (frame.kind === "exit") {
      active.delete(frame.obj);
      continue;
    }
    const { value, depth } = frame;
    if (active.has(value)) continue;
    if (depth > MAX_UNKNOWN_PAYLOAD_DEPTH) {
      total += DEPTH_TRUNCATION_PENALTY_BYTES;
      continue;
    }
    active.add(value);
    stack.push({ kind: "exit", obj: value });
    if (Array.isArray(value)) {
      total += 32;
      for (let i = value.length - 1; i >= 0; i--) {
        const entry = value[i];
        if (entry === null || entry === undefined) continue;
        if (typeof entry === "string") total += entry.length * 2;
        else if (typeof entry === "number" || typeof entry === "boolean") total += 8;
        else if (typeof entry === "object") {
          if (depth < MAX_UNKNOWN_PAYLOAD_DEPTH) {
            stack.push({ kind: "enter", value: entry, depth: depth + 1 });
          } else {
            total += DEPTH_TRUNCATION_PENALTY_BYTES;
          }
        }
      }
    } else {
      total += 48;
      const keys = Object.keys(value);
      for (let i = keys.length - 1; i >= 0; i--) {
        const k = keys[i]!;
        total += k.length * 2;
        const v = (value as Record<string, unknown>)[k];
        if (v === null || v === undefined) continue;
        if (typeof v === "string") total += v.length * 2;
        else if (typeof v === "number" || typeof v === "boolean") total += 8;
        else if (typeof v === "object") {
          if (depth < MAX_UNKNOWN_PAYLOAD_DEPTH) {
            stack.push({ kind: "enter", value: v, depth: depth + 1 });
          } else {
            total += DEPTH_TRUNCATION_PENALTY_BYTES;
          }
        }
      }
    }
  }
  return total;
}

export function estimateItemBytes(item: Item): number {
  const cached = itemByteMemo.get(item);
  if (cached !== undefined) return cached;
  let bytes = ITEM_OVERHEAD_BYTES;
  switch (item.kind) {
    case "user_message":
      bytes += stringBytes(item.text);
      if (item.resources.length > 0) bytes += unknownPayloadBytes(item.resources);
      if (item.references.length > 0) bytes += unknownPayloadBytes(item.references);
      if (item.skills && item.skills.length > 0) bytes += item.skills.length * 64;
      break;
    case "assistant_message":
      bytes += stringBytes(item.text);
      if (item.resources && item.resources.length > 0) bytes += unknownPayloadBytes(item.resources);
      if (item.assetTargets && item.assetTargets.length > 0) {
        for (const target of item.assetTargets) bytes += stringBytes(target);
      }
      if (item.blocks && item.blocks.length > 0) {
        for (const block of item.blocks) {
          bytes += 96 + stringBytes(block.type) + stringBytes(block.fallbackText) + unknownPayloadBytes(block.payload);
        }
      }
      if (item.openUiSearch && item.openUiSearch.length > 0) {
        for (const entry of item.openUiSearch) {
          bytes += 64 + stringBytes(entry.rawHash) + stringBytes(entry.text);
        }
      }
      break;
    case "reasoning":
      bytes += stringBytes(item.text);
      break;
    case "tool_call":
      bytes += stringBytes(item.output);
      bytes += unknownPayloadBytes(item.tool);
      if (item.resources && item.resources.length > 0) bytes += unknownPayloadBytes(item.resources);
      break;
    case "context_compaction":
      break;
  }
  itemByteMemo.set(item, bytes);
  return bytes;
}

export function estimateRequestBytes(request: RuntimeRequestRecord): number {
  const cached = requestByteMemo.get(request);
  if (cached !== undefined) return cached;
  const bytes = REQUEST_OVERHEAD_BYTES + unknownPayloadBytes(request.request) + unknownPayloadBytes(request.answer);
  requestByteMemo.set(request, bytes);
  return bytes;
}

export function estimateTurnBytes(turn: Turn): number {
  const cached = turnByteMemo.get(turn);
  if (cached !== undefined) return cached;
  let bytes = TURN_OVERHEAD_BYTES + stringBytes(turn.error);
  if (turn.checklist) {
    bytes += stringBytes(turn.checklist.explanation);
    for (const step of turn.checklist.steps) bytes += stringBytes(step.title) + 32;
  }
  turnByteMemo.set(turn, bytes);
  return bytes;
}

/** Memoized raw-payload byte estimate for an immutable `ConversationState`. */
export function estimateConversationBytes(state: ConversationState): number {
  const cached = stateByteMemo.get(state);
  if (cached !== undefined) return cached;
  let total = 256;
  for (const item of state.items.values()) total += estimateItemBytes(item);
  for (const req of state.requests.values()) total += estimateRequestBytes(req);
  for (const turn of state.turns.values()) total += estimateTurnBytes(turn);
  stateByteMemo.set(state, total);
  return total;
}

export interface TrimHistoryOptions {
  /** Maximum entries (items + requests) to retain unless required by `minOrdinal` or active turns/requests. */
  maxEntries?: number;
  /** Soft byte budget for the retained tail unless required by `minOrdinal` or active turns/requests. */
  maxBytes?: number;
  /**
   * Floor ordinal that must remain loaded (e.g. pre-search baseline or reading anchor).
   * Because `ConversationState` is strictly a contiguous suffix `[oldestOrdinal .. latest]`, all entries with
   * `ordinal >= minOrdinal` are retained so no middle gap is ever created.
   */
  minOrdinal?: number | null;
}

type TailEntry =
  | { kind: "item"; ordinal: number; item: Item; turnId: string; bytes: number }
  | { kind: "request"; ordinal: number; request: RuntimeRequestRecord; turnId: string | null; bytes: number };

/**
 * Trims older history entries from `state` while strictly preserving a contiguous suffix `[oldestOrdinal .. latest]`.
 * Never drops items/requests belonging to `pending`/`running` turns or `pending` requests.
 * Returns the exact same `state` reference when nothing is trimmed.
 */
export function trimConversationToTail(state: ConversationState, options: TrimHistoryOptions = {}): ConversationState {
  const maxEntries = Math.max(1, Math.floor(options.maxEntries ?? CONVERSATION_TAIL_MAX_ENTRIES));
  const maxBytes = Math.max(1, Math.floor(options.maxBytes ?? CONVERSATION_TAIL_MAX_BYTES));
  const hasExplicitFloor = options.minOrdinal !== undefined && options.minOrdinal !== null;
  const memoKey = hasExplicitFloor ? null : `${maxEntries}:${maxBytes}`;

  const totalEntries = state.items.size + state.requests.size;
  if (totalEntries <= 1) return state;

  // O(1) fast path: already within count & full byte thresholds (including Turn costs) or previously proved minimal.
  if (!hasExplicitFloor) {
    if (totalEntries <= maxEntries && estimateConversationBytes(state) <= maxBytes) return state;
    if (memoKey !== null && untrimmableMemo.get(state)?.has(memoKey)) return state;
  }

  // Enforce contiguous-suffix monotonicity: when older pages exist, any stray entry below `state.oldestOrdinal`
  // must never pull the pagination boundary backward.
  const suffixFloor = state.hasMore && state.oldestOrdinal !== null ? state.oldestOrdinal : Number.NEGATIVE_INFINITY;

  const combined: TailEntry[] = [
    ...[...state.items.values()]
      .filter((item) => item.ordinal >= suffixFloor)
      .map((item) => ({
        kind: "item" as const,
        ordinal: item.ordinal,
        item,
        turnId: item.turnId,
        bytes: estimateItemBytes(item),
      })),
    ...[...state.requests.values()]
      .filter((request) => request.ordinal >= suffixFloor)
      .map((request) => ({
        kind: "request" as const,
        ordinal: request.ordinal,
        request,
        turnId: request.turnId,
        bytes: estimateRequestBytes(request),
      })),
  ].toSorted((a, b) => b.ordinal - a.ordinal);

  if (combined.length <= 1) return state;

  // Never trim away entries belonging to an active/pending turn or a still-pending request.
  const pinnedTurnIds = new Set<string>();
  for (const turn of state.turns.values()) {
    if (turn.status === "pending" || turn.status === "running") pinnedTurnIds.add(turn.id);
  }

  let requiredFloor = options.minOrdinal ?? Number.POSITIVE_INFINITY;
  for (const entry of combined) {
    const pinned =
      (entry.turnId !== null && pinnedTurnIds.has(entry.turnId)) ||
      (entry.kind === "request" && entry.request.status === "pending");
    if (pinned && entry.ordinal < requiredFloor) {
      requiredFloor = entry.ordinal;
    }
  }

  const countedTurnIds = new Set<string>(pinnedTurnIds);
  let runningBytes = 256;
  for (const turnId of pinnedTurnIds) {
    const turn = state.turns.get(turnId);
    if (turn) runningBytes += estimateTurnBytes(turn);
  }

  const kept: TailEntry[] = [];

  for (const entry of combined) {
    let addedTurnBytes = 0;
    if (entry.turnId !== null && !countedTurnIds.has(entry.turnId)) {
      const turn = state.turns.get(entry.turnId);
      if (turn) addedTurnBytes = estimateTurnBytes(turn);
    }

    const mustKeep = entry.ordinal >= requiredFloor;
    if (mustKeep) {
      kept.push(entry);
      runningBytes += entry.bytes + addedTurnBytes;
      if (entry.turnId !== null) countedTurnIds.add(entry.turnId);
      continue;
    }
    // When caller passed an explicit `minOrdinal` without widening counts/bytes beyond it,
    // stop as soon as we cross below the floor unless tail budgets allow keeping extra entries.
    if (hasExplicitFloor && options.maxEntries === undefined && options.maxBytes === undefined) {
      break;
    }
    if (kept.length > 0 && (kept.length >= maxEntries || runningBytes + entry.bytes + addedTurnBytes > maxBytes)) {
      break;
    }
    kept.push(entry);
    runningBytes += entry.bytes + addedTurnBytes;
    if (entry.turnId !== null) countedTurnIds.add(entry.turnId);
  }

  // Always retain at least the newest entry so a non-empty conversation never becomes empty via trim.
  if (kept.length === 0) {
    kept.push(combined[0]!);
  }

  if (kept.length === totalEntries) {
    if (memoKey !== null) {
      let set = untrimmableMemo.get(state);
      if (!set) {
        set = new Set();
        untrimmableMemo.set(state, set);
      }
      set.add(memoKey);
    }
    return state;
  }

  const items = new Map<string, Item>();
  const requests = new Map<string, RuntimeRequestRecord>();
  const keptTurnIds = new Set<string>(pinnedTurnIds);
  let oldestOrdinal: number | null = null;

  for (let i = kept.length - 1; i >= 0; i--) {
    const entry = kept[i]!;
    if (oldestOrdinal === null || entry.ordinal < oldestOrdinal) oldestOrdinal = entry.ordinal;
    if (entry.kind === "item") {
      items.set(entry.item.id, entry.item);
      keptTurnIds.add(entry.turnId);
    } else {
      requests.set(entry.request.id, entry.request);
      if (entry.turnId) keptTurnIds.add(entry.turnId);
    }
  }

  // Trimming must only move the pagination lower bound forward, never backward.
  if (oldestOrdinal !== null && state.oldestOrdinal !== null && oldestOrdinal < state.oldestOrdinal) {
    oldestOrdinal = state.oldestOrdinal;
  }

  const turns = new Map<string, Turn>();
  for (const [id, turn] of state.turns) {
    if (keptTurnIds.has(id)) turns.set(id, turn);
  }

  return {
    ...state,
    turns,
    items,
    requests,
    hasMore: true,
    oldestOrdinal,
  };
}

export interface ReadyConversationLike {
  readonly status: string;
  readonly state?: ConversationState;
  readonly olderError?: unknown | null;
}

export interface BudgetPruneOptions<T extends ReadyConversationLike> {
  classify: (id: string, value: T) => ConversationProtectionTier;
  replaceState: (value: T, nextState: ConversationState) => T;
  maxUnprotected?: number;
  maxTotalBytes?: number;
  tailMaxEntries?: number;
  tailMaxBytes?: number;
}

export interface BudgetPruneResult<T> {
  next: ReadonlyMap<string, T>;
  evicted: string[];
  trimmed: string[];
}

/**
 * Enforces both unprotected count limit and cumulative raw-payload byte budget across all cached conversations:
 * 1. Evict oldest `cold` conversations down to `maxUnprotected`.
 * 2. While total bytes > `maxTotalBytes`, evict remaining `cold` conversations oldest-first.
 * 3. While total bytes > `maxTotalBytes`, trim `background` conversations oldest-first, then `hot` conversations.
 * 4. Never evict or trim `active` conversations.
 */
export function pruneConversationsWithBudget<T extends ReadyConversationLike>(
  entries: ReadonlyMap<string, T>,
  order: ProtectedLruOrder,
  options: BudgetPruneOptions<T>,
): BudgetPruneResult<T> {
  const maxUnprotected = Math.max(0, Math.floor(options.maxUnprotected ?? CONVERSATION_CACHE_LIMIT));
  const maxTotalBytes = Math.max(0, Math.floor(options.maxTotalBytes ?? CONVERSATION_BUDGET_BYTES));
  const tailMaxEntries = options.tailMaxEntries ?? CONVERSATION_TAIL_MAX_ENTRIES;
  const tailMaxBytes = options.tailMaxBytes ?? CONVERSATION_TAIL_MAX_BYTES;

  // Step 1: enforce unprotected count limit via existing ProtectedLruOrder (also syncs stale/untracked keys).
  const tiers = new Map<string, ConversationProtectionTier>();
  const tierOf = (id: string, value: T) => {
    let tier = tiers.get(id);
    if (tier === undefined) {
      tier = options.classify(id, value);
      tiers.set(id, tier);
    }
    return tier;
  };

  const countPrune = order.prune(entries, (id, value) => tierOf(id, value) !== "cold", maxUnprotected);
  let nextMap: Map<string, T> | null = countPrune.next === entries ? null : new Map(countPrune.next);
  const evicted = [...countPrune.evicted];
  const trimmed: string[] = [];

  const currentMap = (): ReadonlyMap<string, T> => nextMap ?? entries;
  const bytesById = new Map<string, number>();
  let totalBytes = 0;
  for (const [id, value] of currentMap()) {
    if (value.status === "ready" && value.state) {
      const b = estimateConversationBytes(value.state);
      bytesById.set(id, b);
      totalBytes += b;
    }
  }

  if (totalBytes <= maxTotalBytes) {
    return { next: nextMap ?? entries, evicted, trimmed };
  }

  const orderedKeys = [...order.keys()];

  // Step 2: evict remaining `cold` conversations oldest-first until within byte budget.
  for (const id of orderedKeys) {
    if (totalBytes <= maxTotalBytes) break;
    const value = currentMap().get(id);
    if (!value || tierOf(id, value) !== "cold") continue;
    nextMap ??= new Map(entries);
    nextMap.delete(id);
    order.delete(id);
    evicted.push(id);
    totalBytes -= bytesById.get(id) ?? 0;
    bytesById.delete(id);
  }

  // Step 3: trim `background` conversations first, then `hot` conversations, oldest-first.
  for (const targetTier of ["background", "hot"] as const) {
    if (totalBytes <= maxTotalBytes) break;
    for (const id of orderedKeys) {
      if (totalBytes <= maxTotalBytes) break;
      const value = currentMap().get(id);
      if (!value || value.status !== "ready" || !value.state) continue;
      if (tierOf(id, value) !== targetTier) continue;
      const beforeBytes = bytesById.get(id) ?? estimateConversationBytes(value.state);
      const nextState = trimConversationToTail(value.state, {
        maxEntries: tailMaxEntries,
        maxBytes: tailMaxBytes,
      });
      if (nextState === value.state) continue;
      const afterBytes = estimateConversationBytes(nextState);
      nextMap ??= new Map(entries);
      nextMap.set(id, options.replaceState(value, nextState));
      trimmed.push(id);
      bytesById.set(id, afterBytes);
      totalBytes -= beforeBytes - afterBytes;
    }
  }

  return { next: nextMap ?? entries, evicted, trimmed };
}

/**
 * Pure per-thread tracker separating "original pre-search/pre-locate baseline to restore when safe"
 * from "armed to execute once an in-flight `loadOlder` settles" (R2-M3).
 * Ensures re-opening `⌘F`, scrolling up, or starting a new `locate()` pauses execution without
 * forgetting a stronger earlier baseline, and prevents stale in-flight RPCs from trimming active targets.
 */
export class TrimBaselineTracker {
  readonly #entries = new Map<string, { minOrdinal: number; armed: boolean }>();

  /** Records or raises the baseline floor for `threadId` and disarms any pending auto-trim. */
  record(threadId: string, minOrdinal: number): void {
    const existing = this.#entries.get(threadId);
    const nextMin = existing ? Math.max(existing.minOrdinal, minOrdinal) : minOrdinal;
    this.#entries.set(threadId, { minOrdinal: nextMin, armed: false });
  }

  /** Pauses execution (disarms) while preserving any stored baseline floor for later recovery. */
  pause(threadId: string): void {
    const existing = this.#entries.get(threadId);
    if (existing) existing.armed = false;
  }

  /** Returns the stored baseline floor for `threadId`, or `null` if none is tracked. */
  baselineOf(threadId: string): number | null {
    return this.#entries.get(threadId)?.minOrdinal ?? null;
  }

  /**
   * Resolves the effective floor for a trim request.
   * - When `loadingOlder` is `true`, stores `max(existing, requested)` and arms auto-flush on settle.
   * - When `loadingOlder` is `false`, consumes the stored entry and returns the effective floor to trim now.
   */
  request(
    threadId: string,
    requestedMinOrdinal: number | null | undefined,
    loadingOlder: boolean,
  ): { mode: "defer"; minOrdinal: number } | { mode: "now"; minOrdinal: number | null } {
    const existing = this.#entries.get(threadId);
    const hasRequested = requestedMinOrdinal !== undefined && requestedMinOrdinal !== null;
    const effective =
      existing !== undefined
        ? hasRequested
          ? Math.max(existing.minOrdinal, requestedMinOrdinal)
          : existing.minOrdinal
        : hasRequested
          ? requestedMinOrdinal
          : null;

    if (loadingOlder) {
      const stored = effective ?? 0;
      this.#entries.set(threadId, { minOrdinal: stored, armed: true });
      return { mode: "defer", minOrdinal: stored };
    }

    this.#entries.delete(threadId);
    return { mode: "now", minOrdinal: effective !== null && effective > 0 ? effective : null };
  }

  /** If `threadId` is still armed when `loadOlder` settles, returns its floor and consumes it; else `null`. */
  takeArmed(threadId: string): number | null {
    const existing = this.#entries.get(threadId);
    if (!existing || !existing.armed) return null;
    this.#entries.delete(threadId);
    return existing.minOrdinal;
  }

  delete(threadId: string): void {
    this.#entries.delete(threadId);
  }

  clear(): void {
    this.#entries.clear();
  }
}

/** A reader's hard floor takes precedence over the soft search baseline. Do not consume
 * that baseline while any reader still has an unsettled or unknown visible range. */
export function planHistoryTrim(
  baselines: TrimBaselineTracker,
  threadId: string,
  options: TrimHistoryOptions,
  loadingOlder: boolean,
  readerFloors: readonly (number | null)[],
): TrimHistoryOptions | null {
  let protectedFloor = Infinity;
  for (const floor of readerFloors) {
    if (floor === null) return null;
    protectedFloor = Math.min(protectedFloor, floor);
  }
  const decision = baselines.request(threadId, options.minOrdinal, loadingOlder);
  if (decision.mode === "defer") return null;
  // An explicit tail budget may reclaim an already oversized pre-search cache.
  const budgeted = options.maxEntries !== undefined || options.maxBytes !== undefined;
  const target = budgeted ? options.minOrdinal : decision.minOrdinal;
  const minOrdinal = Math.min(target ?? Infinity, protectedFloor);
  return Number.isFinite(minOrdinal) ? { ...options, minOrdinal } : options;
}
