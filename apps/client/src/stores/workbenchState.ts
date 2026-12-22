// NSH bridge. Selection follows the main view synchronously, including before effects run on an owner change.
import { computed, signal, untracked, windowSize } from "nsh";
import { addProtectedConversations, scheduleConversationPrune } from "./conversations.ts";
import { deviceCache } from "./host.ts";
import { notifyTabClosed } from "./memoryGovernor.ts";
import {
  clearAllWorkbenchMediaState,
  deleteMediaStatesForOwner,
  deleteMediaStatesForTab,
} from "./workbenchMediaState.ts";
import { workbenchLayout } from "./workbenchLayout.ts";
import { layout, mainView, SIDEBAR_DRAWER_BELOW } from "./ui.ts";
import {
  activeTab,
  conversationId,
  createWorkbench,
  pruneWorkbench,
  revealActiveFile,
  savePosition,
  type Workbench,
} from "./workbench.ts";

export interface LiveReadingSnapshot {
  readonly targetThreadId: string;
  readonly y: number | null;
  readonly anchor: { readonly key: string; readonly offset: number } | null;
}

const liveReadingSnapshots = new Map<string, () => LiveReadingSnapshot>();
const snapshotKey = (owner: string, tabId: number) => `${owner}\0${tabId}`;

/**
 * Registers a synchronous reader for a live side/child MessageList's current reading position (DIP).
 * Lets tab detachment (`openDelegation(..., true)`) flush the latest scroll anchor into workbench state
 * before `openTab` rebinds the inspecting tab and unmounts the old view.
 */
export function registerWorkbenchReadingSnapshot(
  owner: string,
  tabId: number,
  read: () => LiveReadingSnapshot,
): () => void {
  const key = snapshotKey(owner, tabId);
  liveReadingSnapshots.set(key, read);
  return () => {
    if (liveReadingSnapshots.get(key) === read) liveReadingSnapshots.delete(key);
  };
}

/** Flushes any registered live reading snapshot for `(owner, tabId)` into workbench state immediately. */
export function flushWorkbenchReadingSnapshot(owner: string, tabId: number): void {
  const read = liveReadingSnapshots.get(snapshotKey(owner, tabId));
  if (!read) return;
  const snap = read();
  updateWorkbench((s) => savePosition(s, tabId, snap.targetThreadId, snap.y, snap.anchor), owner);
}

const stacks = signal<ReadonlyMap<string, Workbench>>(new Map());
export const ownerId = computed(() => {
  const view = mainView();
  return view.kind === "thread" ? view.threadId : null;
});
export const workbenchOf = (id: string | null) => (id === null ? null : (stacks().get(id) ?? null));
export const shownTabOf = (id: string | null) => {
  const s = workbenchOf(id);
  return s?.open ? activeTab(s) : undefined;
};
export const workbench = computed(() => workbenchOf(ownerId()));
export const shownTab = computed(() => shownTabOf(ownerId()));
export const panel = computed(() => {
  const l = layout();
  return workbenchLayout(
    workbench(),
    windowSize().width,
    l.sidebarOpen && windowSize().width >= SIDEBAR_DRAWER_BELOW ? l.sidebarWidth : 0,
    l.rightOpen,
    l.rightWidth,
  );
});

export const visibleConversation = computed(() => {
  const tab = shownTab();
  const threadId = conversationId(tab);
  const ownerThreadId = ownerId();
  if (!threadId || !ownerThreadId) return null;
  const kind = tab?.kind === "side" ? "side" : "delegation";
  return { kind, threadId, ownerThreadId } as const;
});

export function updateWorkbench(update: (s: Workbench) => Workbench, owner = untracked(ownerId)) {
  if (owner === null) return;
  const all = untracked(stacks);
  const previous = all.get(owner) ?? createWorkbench(owner);
  const next = update(previous);
  if (previous !== next) {
    const remainingIds = new Set(next.tabs.map((tab) => tab.id));
    for (const tab of previous.tabs) {
      if (!remainingIds.has(tab.id)) {
        deleteMediaStatesForTab(owner, tab.id);
        notifyTabClosed(owner, tab.id);
      }
    }
    stacks.set(new Map(all).set(owner, revealActiveFile(previous, next)));
    if (
      previous.activeTabId !== next.activeTabId ||
      previous.open !== next.open ||
      remainingIds.size < previous.tabs.length
    ) {
      scheduleConversationPrune();
    }
  }
}

export function reconcileWorkbenches(threads: ReadonlyMap<string, unknown>) {
  const all = untracked(stacks);
  const next = new Map(all);
  let changed = false;
  for (const [owner, s] of all) {
    if (!threads.has(owner)) {
      deleteMediaStatesForOwner(owner);
      for (const tab of s.tabs) notifyTabClosed(owner, tab.id);
      next.delete(owner);
      changed = true;
      continue;
    }
    const pruned = pruneWorkbench(s, (id) => threads.has(id));
    if (pruned !== s) {
      const remainingIds = new Set(pruned.tabs.map((tab) => tab.id));
      for (const tab of s.tabs) {
        if (!remainingIds.has(tab.id)) {
          deleteMediaStatesForTab(owner, tab.id);
          notifyTabClosed(owner, tab.id);
        }
      }
      next.set(owner, revealActiveFile(s, pruned));
      changed = true;
    }
  }
  if (changed) {
    stacks.set(next);
    scheduleConversationPrune();
  }
}

// Protect only the currently visible main & side/delegation conversations as `active` (never evicted or trimmed).
// Hidden warm workbench conversation slots are registered as `hot` directly by `WorkbenchPanel` only while resident.
addProtectedConversations(() => {
  const ids: string[] = [];
  const main = untracked(ownerId);
  if (main !== null) ids.push(main);
  const visible = untracked(visibleConversation);
  if (visible) ids.push(visible.threadId);
  return ids;
}, "active");

export function sameWorkbenchFrame(targetThreadId: string): boolean {
  const l = untracked(layout);
  const w = untracked(windowSize).width;
  const sidebarW = l.sidebarOpen && w >= SIDEBAR_DRAWER_BELOW ? l.sidebarWidth : 0;
  const current = untracked(panel);
  const targetStack = untracked(stacks).get(targetThreadId) ?? null;
  const target = workbenchLayout(targetStack, w, sidebarW, l.rightOpen, l.rightWidth);
  return (
    current.docked === target.docked &&
    current.maximized === target.maximized &&
    current.expanded === target.expanded &&
    current.dockedOverview === target.dockedOverview
  );
}

deviceCache.onClear(() => {
  stacks.set(new Map());
  clearAllWorkbenchMediaState();
});
