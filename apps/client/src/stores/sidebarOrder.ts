// Device-local sidebar ordering policy, data contract, and storage-agnostic port.
// Pure (zero NSH / Node / DOM / Orchestration imports) so sidebarModel, drag controllers, persistence adapters, and node:test share it.
import { isPlainObject } from "./clientStorage.ts";

/** Persisted manual order for sidebar sections and per-container top-level threads. */
export interface SidebarOrder {
  readonly projects: readonly string[];
  readonly groups: readonly string[];
  readonly threads: Readonly<Record<string, readonly string[]>>;
}

export const EMPTY_SIDEBAR_ORDER: SidebarOrder = Object.freeze({
  projects: Object.freeze([]),
  groups: Object.freeze([]),
  threads: Object.freeze({}),
});

/**
 * Persistence-agnostic port for sidebar order (Dependency Inversion boundary).
 * UI and drag controllers depend only on this interface, allowing persistence to move between
 * `suco.ui` local storage and Host-side storage without touching drag or list components.
 */
export interface SidebarOrderStore {
  read(): SidebarOrder;
  reorderProjects(nextIds: readonly string[]): void;
  reorderGroups(nextIds: readonly string[]): void;
  reorderThreads(containerKey: string, nextIds: readonly string[]): void;
}

export type DropSide = "before" | "after";
export type UnlistedPosition = "head" | "tail";

/** Deduplicates non-empty string ids while preserving order. */
function uniqueIds(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || item === "" || seen.has(item)) continue;
    seen.add(item);
    out.push(item);
  }
  return out;
}

function sameList(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function isSidebarOrderEmpty(order: SidebarOrder): boolean {
  return order.projects.length === 0 && order.groups.length === 0 && Object.keys(order.threads).length === 0;
}

/** Parses `sidebarOrder` from `suco.ui`, dropping malformed keys or duplicate ids. */
export function parseSidebarOrder(raw: unknown): SidebarOrder {
  if (!isPlainObject(raw)) return EMPTY_SIDEBAR_ORDER;
  const projects = uniqueIds(raw.projects);
  const groups = uniqueIds(raw.groups);
  const threads: Record<string, readonly string[]> = {};
  if (isPlainObject(raw.threads)) {
    for (const [key, list] of Object.entries(raw.threads)) {
      if (!key) continue;
      const ids = uniqueIds(list);
      if (ids.length > 0) threads[key] = ids;
    }
  }
  if (projects.length === 0 && groups.length === 0 && Object.keys(threads).length === 0) {
    return EMPTY_SIDEBAR_ORDER;
  }
  return { projects, groups, threads };
}

/** Sparse serializer: returns `undefined` when untouched so `suco.ui` omits empty fields. */
export function serializeSidebarOrder(order: SidebarOrder): Record<string, unknown> | undefined {
  if (isSidebarOrderEmpty(order)) return undefined;
  const out: Record<string, unknown> = {};
  if (order.projects.length > 0) out.projects = [...order.projects];
  if (order.groups.length > 0) out.groups = [...order.groups];
  const entries = Object.entries(order.threads).filter(([key, ids]) => key !== "" && ids.length > 0);
  if (entries.length > 0) {
    out.threads = Object.fromEntries(entries.map(([key, ids]) => [key, [...ids]]));
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Sorts items by an optional manual id order, falling back to `fallback` for ties and unlisted items.
 * - `"tail"`: unlisted items (newly added projects/groups) go after manually ordered items.
 * - `"head"`: unlisted items (new/restored/unpinned threads) go before manually ordered items.
 */
export function sortByManualOrder<T extends { readonly id: string }>(
  items: readonly T[],
  manualOrder: readonly string[] | undefined,
  fallback: (a: T, b: T) => number,
  unlistedPosition: UnlistedPosition,
): T[] {
  if (!manualOrder || manualOrder.length === 0) return items.toSorted(fallback);
  const rank = new Map<string, number>();
  for (let i = 0; i < manualOrder.length; i++) {
    const id = manualOrder[i]!;
    if (!rank.has(id)) rank.set(id, i);
  }
  const unlistedRank = unlistedPosition === "head" ? -1 : Number.POSITIVE_INFINITY;
  return items.toSorted((a, b) => {
    const ra = rank.get(a.id) ?? unlistedRank;
    const rb = rank.get(b.id) ?? unlistedRank;
    if (ra !== rb) return ra - rb;
    return fallback(a, b);
  });
}

/**
 * Moves `draggedId` before or after `targetId` within `currentIds`.
 * Returns `currentIds` unchanged when inputs are missing or the move is a no-op.
 */
export function reorderIds(
  currentIds: readonly string[],
  draggedId: string,
  targetId: string,
  side: DropSide,
): readonly string[] {
  if (draggedId === targetId) return currentIds;
  const srcIdx = currentIds.indexOf(draggedId);
  const dstIdx = currentIds.indexOf(targetId);
  if (srcIdx < 0 || dstIdx < 0) return currentIds;
  const next = currentIds.filter((id) => id !== draggedId);
  let insertAt = next.indexOf(targetId);
  if (side === "after") insertAt += 1;
  next.splice(insertAt, 0, draggedId);
  return sameList(currentIds, next) ? currentIds : next;
}

/**
 * Merges a reordered visible subsequence (`nextVisibleIds`) back into `fullIds` at the original slots occupied by
 * visible elements, leaving every hidden element at its original index. Returns `fullIds` unchanged on no-op.
 */
export function mergeVisibleOrder(fullIds: readonly string[], nextVisibleIds: readonly string[]): readonly string[] {
  if (nextVisibleIds.length === 0) return fullIds;
  const fullSet = new Set(fullIds);
  const orderedVisible: string[] = [];
  const visibleSet = new Set<string>();
  for (const id of nextVisibleIds) {
    if (!fullSet.has(id) || visibleSet.has(id)) continue;
    visibleSet.add(id);
    orderedVisible.push(id);
  }
  if (orderedVisible.length === 0) return fullIds;
  let cursor = 0;
  const next = fullIds.map((id) => {
    if (!visibleSet.has(id)) return id;
    const replacement = orderedVisible[cursor];
    if (replacement === undefined) return id;
    cursor += 1;
    return replacement;
  });
  return sameList(fullIds, next) ? fullIds : next;
}

export interface VisibleReorderResult {
  readonly ids: readonly string[];
  /** Minimum local page limit needed to keep all visible items on screen when reordering involved an extra `keepVisible` item. */
  readonly minVisibleLimit: number | null;
}

/**
 * Reorders `draggedId` relative to `targetId` within a paginated container (`allIds`),
 * respecting the currently visible slice (`visibleIds`) and current page `limit`:
 * - When all items fit within `limit`, or both endpoints are within `[0, limit)`, reorders directly in `allIds`
 *   so untouched extra `keepVisible` items and pagination remain undisturbed.
 * - When either endpoint is an extra `keepVisible` item at index `>= limit`, reorders within `visibleIds`,
 *   places the reordered visible items ahead of hidden items (preserving hidden relative order), and reports
 *   `minVisibleLimit` when `limit` must grow to keep every visible item visible.
 */
export function reorderVisibleIds(
  allIds: readonly string[],
  visibleIds: readonly string[],
  limit: number,
  draggedId: string,
  targetId: string,
  side: DropSide,
): VisibleReorderResult {
  if (draggedId === targetId) return { ids: allIds, minVisibleLimit: null };
  const draggedIndex = allIds.indexOf(draggedId);
  const targetIndex = allIds.indexOf(targetId);
  if (draggedIndex < 0 || targetIndex < 0) return { ids: allIds, minVisibleLimit: null };

  const regularMove = allIds.length <= limit || (draggedIndex < limit && targetIndex < limit);
  if (regularMove) {
    return { ids: reorderIds(allIds, draggedId, targetId, side), minVisibleLimit: null };
  }

  const nextVisible = reorderIds(visibleIds, draggedId, targetId, side);
  if (nextVisible === visibleIds) return { ids: allIds, minVisibleLimit: null };
  const visibleSet = new Set(visibleIds);
  const hiddenIds = allIds.filter((id) => !visibleSet.has(id));
  const nextAll = [...nextVisible, ...hiddenIds];
  return {
    ids: sameList(allIds, nextAll) ? allIds : nextAll,
    minVisibleLimit: nextVisible.length > limit ? nextVisible.length : null,
  };
}

export function withProjectOrder(order: SidebarOrder, projectIds: readonly string[]): SidebarOrder {
  const next = uniqueIds(projectIds);
  if (sameList(order.projects, next)) return order;
  return { ...order, projects: next };
}

export function withGroupOrder(order: SidebarOrder, groupIds: readonly string[]): SidebarOrder {
  const next = uniqueIds(groupIds);
  if (sameList(order.groups, next)) return order;
  return { ...order, groups: next };
}

export function withThreadOrder(order: SidebarOrder, containerKey: string, threadIds: readonly string[]): SidebarOrder {
  if (!containerKey) return order;
  const next = uniqueIds(threadIds);
  const prev = order.threads[containerKey];
  if (next.length === 0) {
    if (prev === undefined) return order;
    const threads = { ...order.threads };
    delete threads[containerKey];
    return { ...order, threads };
  }
  if (prev && sameList(prev, next)) return order;
  return { ...order, threads: { ...order.threads, [containerKey]: next } };
}

/** Removes `threadId` from every per-container thread order so re-entering threads land at the top. */
export function forgetThreadOrder(order: SidebarOrder, threadId: string): SidebarOrder {
  let changed = false;
  const threads: Record<string, readonly string[]> = {};
  for (const [key, list] of Object.entries(order.threads)) {
    if (!list.includes(threadId)) {
      threads[key] = list;
      continue;
    }
    changed = true;
    const filtered = list.filter((id) => id !== threadId);
    if (filtered.length > 0) threads[key] = filtered;
  }
  return changed ? { ...order, threads } : order;
}

/**
 * Promotes `threadId` to index 0 of `containerKey` ONLY when `containerKey` already has a manual order.
 * Untouched containers stay sparse and keep Suco's native `createdAt` ordering.
 */
export function promoteThreadInOrderedContainer(
  order: SidebarOrder,
  containerKey: string,
  threadId: string,
  currentContainerIds: readonly string[],
): SidebarOrder {
  if (!containerKey || !threadId || order.threads[containerKey] === undefined) return order;
  const next = [threadId, ...currentContainerIds.filter((id) => id !== threadId)];
  return withThreadOrder(order, containerKey, next);
}

/** Removes a deleted project from `projects` and deletes its per-project thread order. */
export function removeProjectFromOrder(order: SidebarOrder, projectId: string): SidebarOrder {
  if (isSidebarOrderEmpty(order)) return order;
  let next = order;
  if (next.projects.includes(projectId)) {
    next = { ...next, projects: next.projects.filter((p) => p !== projectId) };
  }
  if (next.threads[projectId] !== undefined) {
    const threads = { ...next.threads };
    delete threads[projectId];
    next = { ...next, threads };
  }
  return isSidebarOrderEmpty(next) ? EMPTY_SIDEBAR_ORDER : next;
}

/** Removes a deleted user group from `groups` and deletes its `group:*` thread order. */
export function removeGroupFromOrder(order: SidebarOrder, groupId: string, groupContainerKey: string): SidebarOrder {
  if (isSidebarOrderEmpty(order)) return order;
  let next = order;
  if (next.groups.includes(groupId)) {
    next = { ...next, groups: next.groups.filter((g) => g !== groupId) };
  }
  if (next.threads[groupContainerKey] !== undefined) {
    const threads = { ...next.threads };
    delete threads[groupContainerKey];
    next = { ...next, threads };
  }
  return isSidebarOrderEmpty(next) ? EMPTY_SIDEBAR_ORDER : next;
}
