// What the user opened (or folded) in the message stream, by a key of its own: a reasoning, a tool's output, a long
// code block, a delegation, or a settled work episode. The list recycles a row's cell as it scrolls away, which makes
// its content again: kept here, a block opened stays open when the user scrolls back, so its height does not jump
// under them.
import { signal } from "nsh";
import { codeBlockKey } from "../../stores/conversation.ts";

export { codeBlockKey };

const toggled = signal<ReadonlySet<string>>(new Set());
/** Explicit user open/close choice on a settled episode fold (`undefined` = follow default/inner-expanded). */
const episodeOpen = signal<ReadonlyMap<string, boolean>>(new Map());

/** Whether the block under `key` is toggled from its default (opened, or folded where open is the default). */
export const isToggled = (key: string): boolean => toggled().has(key);

export function setToggled(key: string, on: boolean): void {
  const current = toggled();
  if (current.has(key) === on) return;
  const next = new Set(current);
  if (on) next.add(key);
  else next.delete(key);
  toggled.set(next);
}

export function setManyToggled(keys: readonly string[], on: boolean): void {
  const current = toggled();
  let changed = false;
  const next = new Set(current);
  for (const key of keys) {
    if (on && !next.has(key)) {
      next.add(key);
      changed = true;
    } else if (!on && next.has(key)) {
      next.delete(key);
      changed = true;
    }
  }
  if (changed) toggled.set(next);
}

/** Explicit user open/close state for a settled episode, or `undefined` when untouched. */
export const episodeOpenOverride = (episodeId: string): boolean | undefined => episodeOpen().get(episodeId);

export function setEpisodeOpen(episodeId: string, open: boolean): void {
  const current = episodeOpen();
  if (current.get(episodeId) === open) return;
  const next = new Map(current);
  next.set(episodeId, open);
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
    if (current.has(`reasoning:${key}`) || current.has(`tool:${key}`) || current.has(`tools:${key}`)) {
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

export function setToolsExpanded(rowKeys: readonly string[], open: boolean): void {
  setManyToggled(
    rowKeys.map((key) => `tools:${key}`),
    open,
  );
}

/** Single source of truth for whether a standalone DelegationBlock is expanded (open by default until folded). */
export function isDelegationExpanded(taskId: string): boolean {
  return !isToggled(`delegation:${taskId}`);
}

/** Whether an episode's `> 3` delegation overflow list is currently expanded (shared by EpisodeRow and ⌘F). */
export function isEpisodeDelegationsExpanded(episodeId: string): boolean {
  return isToggled(`episodeDelegations:${episodeId}`);
}

export function setEpisodeDelegationsOpen(episodeId: string, open: boolean): void {
  setToggled(`episodeDelegations:${episodeId}`, open);
}
