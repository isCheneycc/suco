// What the user opened (or folded) in the message stream, by a key of its own: a reasoning, a tool's output, a long
// code block, a delegation, or a settled work episode. The list recycles a row's cell as it scrolls away, which makes
// its content again: kept here, a block opened stays open when the user scrolls back, so its height does not jump
// under them. Bounded by LRU and managed by `MemoryGovernor` so state never grows unbounded across sessions.
import { batch, signal, untracked } from "nsh";
import { touchMapLru, touchSetLru } from "../../stores/boundedCache.ts";
import { codeBlockKey } from "../../stores/conversation.ts";
import { registerManagedCache } from "../../stores/memoryGovernor.ts";

export { codeBlockKey };

const EXPANDED_MAX_ENTRIES = 512;

const toggled = signal<ReadonlySet<string>>(new Set());
/** Explicit user open/close choice on a settled episode fold (`undefined` = follow default/inner-expanded). */
const episodeOpen = signal<ReadonlyMap<string, boolean>>(new Map());
/** Optional thread ownership metadata so deleted threads release their fold overrides cleanly. */
const toggledOwners = new Map<string, string>();
const episodeOwners = new Map<string, string>();

// Nested lists are recycled independently of their parent message row.
// Keep only stable keys and a measured offset, never a chunk or its contents.
interface WorkPosition {
  threadId: string;
  rowKey: string;
  offset: number;
}
const workPositions = new Map<string, WorkPosition>();

export function workPosition(foldKey: string): WorkPosition | undefined {
  return workPositions.get(foldKey);
}

export function rememberWorkPosition(foldKey: string, position: WorkPosition): void {
  touchMapLru(workPositions, foldKey, position, EXPANDED_MAX_ENTRIES);
}

/** Whether the block under `key` is toggled from its default (opened, or folded where open is the default). */
export const isToggled = (key: string): boolean => toggled().has(key);

export function setToggled(key: string, on: boolean, threadId?: string): void {
  const current = untracked(toggled);
  if (current.has(key) === on) {
    if (on && threadId) toggledOwners.set(key, threadId);
    return;
  }
  const next = new Set(current);
  if (on) {
    const evicted = touchSetLru(next, key, EXPANDED_MAX_ENTRIES);
    for (const old of evicted) toggledOwners.delete(old);
    if (threadId) toggledOwners.set(key, threadId);
  } else {
    next.delete(key);
    toggledOwners.delete(key);
  }
  toggled.set(next);
}

export function setManyToggled(keys: readonly string[], on: boolean, threadId?: string): void {
  const current = untracked(toggled);
  let changed = false;
  const next = new Set(current);
  for (const key of keys) {
    if (on && !next.has(key)) {
      const evicted = touchSetLru(next, key, EXPANDED_MAX_ENTRIES);
      for (const old of evicted) toggledOwners.delete(old);
      if (threadId) toggledOwners.set(key, threadId);
      changed = true;
    } else if (!on && next.has(key)) {
      next.delete(key);
      toggledOwners.delete(key);
      changed = true;
    } else if (on && threadId) {
      toggledOwners.set(key, threadId);
    }
  }
  if (changed) toggled.set(next);
}

/** Explicit user open/close state for a settled episode, or `undefined` when untouched. */
export const episodeOpenOverride = (episodeId: string): boolean | undefined => episodeOpen().get(episodeId);

export function setEpisodeOpen(episodeId: string, open: boolean, threadId?: string): void {
  const current = untracked(episodeOpen);
  if (current.get(episodeId) === open) {
    if (threadId) episodeOwners.set(episodeId, threadId);
    return;
  }
  const next = new Map(current);
  const evicted = touchMapLru(next, episodeId, open, EXPANDED_MAX_ENTRIES);
  for (const old of evicted) episodeOwners.delete(old);
  if (threadId) episodeOwners.set(episodeId, threadId);
  episodeOpen.set(next);
}

/**
 * Whether the user has manually expanded any inner reasoning, tool, or tool batch belonging to `innerKeys`
 * (so a settling episode respects their reading state instead of collapsing it away).
 */
export function hasExpandedInner(innerKeys: readonly string[]): boolean {
  const current = toggled();
  if (current.size === 0) return false;
  for (const key of innerKeys) {
    if (
      current.has(`reasoning:${key}`) ||
      current.has(`tool:${key}`) ||
      current.has(`tools:${key}`) ||
      current.has(`cmdgroup:${key}`)
    ) {
      return true;
    }
  }
  return false;
}

/** Single source of truth for whether an episode work fold is currently expanded (shared by EpisodeRow and ⌘F). */
export function isEpisodeExpanded(episodeId: string, innerKeys: readonly string[]): boolean {
  const explicit = episodeOpenOverride(episodeId);
  if (explicit !== undefined) return explicit;
  return hasExpandedInner(innerKeys);
}

/** Single source of truth for whether a ToolGroup fold is currently expanded (shared by ToolGroup and ⌘F). */
export function isToolsExpanded(rowKeys: readonly string[]): boolean {
  return rowKeys.some((key) => isToggled(`tools:${key}`));
}

export function setToolsExpanded(rowKeys: readonly string[], open: boolean, threadId?: string): void {
  setManyToggled(
    rowKeys.map((key) => `tools:${key}`),
    open,
    threadId,
  );
}

/** Single source of truth for whether a standalone DelegationBlock is expanded (open by default until folded). */
export function isDelegationExpanded(taskId: string): boolean {
  return !isToggled(`delegation:${taskId}`);
}

/** Whether a delegation wave's `> 3` overflow list is currently expanded (shared by DelegationsRow and ⌘F). */
export function isEpisodeDelegationsExpanded(groupId: string): boolean {
  return isToggled(`episodeDelegations:${groupId}`);
}

export function setEpisodeDelegationsOpen(groupId: string, open: boolean, threadId?: string): void {
  setToggled(`episodeDelegations:${groupId}`, open, threadId);
}

function clearExpanded(): void {
  batch(() => {
    workPositions.clear();
    toggledOwners.clear();
    episodeOwners.clear();
    if (untracked(toggled).size > 0) toggled.set(new Set());
    if (untracked(episodeOpen).size > 0) episodeOpen.set(new Map());
  });
}

registerManagedCache({
  name: "session.expanded",
  estimatedBytes: () => (untracked(toggled).size + untracked(episodeOpen).size) * 80 + workPositions.size * 512,
  onThreadDeleted(threadId) {
    batch(() => {
      for (const [key, position] of workPositions) {
        if (position.threadId === threadId) workPositions.delete(key);
      }
      const currentToggled = untracked(toggled);
      let toggledChanged = false;
      const nextToggled = new Set(currentToggled);
      for (const [key, owner] of toggledOwners) {
        if (owner !== threadId) continue;
        toggledOwners.delete(key);
        if (nextToggled.delete(key)) toggledChanged = true;
      }
      if (toggledChanged) toggled.set(nextToggled);

      const currentEpisode = untracked(episodeOpen);
      let episodeChanged = false;
      const nextEpisode = new Map(currentEpisode);
      for (const [key, owner] of episodeOwners) {
        if (owner !== threadId) continue;
        episodeOwners.delete(key);
        if (nextEpisode.delete(key)) episodeChanged = true;
      }
      if (episodeChanged) episodeOpen.set(nextEpisode);
    });
  },
  onReset: clearExpanded,
  onClear: clearExpanded,
});
